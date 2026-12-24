package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"testing/fstest"
	"time"
)

// withNextMigration is the binary's migrations and one after its last, which a newer shit would have.
func withNextMigration(t *testing.T) (fsys fs.FS, known, next int64) {
	t.Helper()
	embedded := migrations()
	known, err := lastMigration(embedded)
	if err != nil {
		t.Fatal(err)
	}
	m := fstest.MapFS{}
	err = fs.WalkDir(embedded, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		data, err := fs.ReadFile(embedded, p)
		m[p] = &fstest.MapFile{Data: data}
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	next = known + 1
	m[fmt.Sprintf("%05d_next.sql", next)] = &fstest.MapFile{Data: []byte("-- +goose Up\nCREATE TABLE next (id INTEGER PRIMARY KEY);\n")}
	return m, known, next
}

// openMigrated opens the database at path migrated with fsys, as applied by shit at clock's time.
func openMigrated(t *testing.T, path string, fsys fs.FS, shit string, clock *fakeClock) *sql.DB {
	t.Helper()
	if err := ensurePrivate(path); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", dsn(path))
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	if err := migrate(context.Background(), db, fsys, shit, clock.Now); err != nil {
		t.Fatal(err)
	}
	return db
}

type applied struct {
	version   int64
	shit      string
	appliedAt int64
}

func appliedMigrations(t *testing.T, db *sql.DB) []applied {
	t.Helper()
	rows, err := db.Query("SELECT version, shit_version, applied_at FROM applied_migrations ORDER BY version")
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var got []applied
	for rows.Next() {
		var a applied
		if err := rows.Scan(&a.version, &a.shit, &a.appliedAt); err != nil {
			t.Fatal(err)
		}
		got = append(got, a)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return got
}

// Each migration from the one that creates the table on is recorded with the shit that applied it and
// when; those before it aren't.
func TestOpenRecordsWhichShitAppliedEachMigration(t *testing.T) {
	ctx := context.Background()
	clock := newClock()
	path := filepath.Join(t.TempDir(), "shit.db")
	s, err := Open(ctx, path, WithClock(clock.Now), WithShitVersion("0.3.0"))
	if err != nil {
		t.Fatal(err)
	}
	opened := ms(clock.Now())
	s.Close()

	fsys, known, next := withNextMigration(t)
	clock.Advance(time.Hour)
	db := openMigrated(t, path, fsys, "0.4.0", clock)
	defer db.Close()
	var want []applied
	for v := int64(recordedFrom); v <= known; v++ {
		want = append(want, applied{v, "0.3.0", opened})
	}
	want = append(want, applied{next, "0.4.0", ms(clock.Now())})
	if got := appliedMigrations(t, db); !reflect.DeepEqual(got, want) {
		t.Errorf("applied_migrations = %v, want %v", got, want)
	}
}

// dbFiles hashes the database's files, -wal and -shm included, by name.
func dbFiles(t *testing.T, dir string) map[string][32]byte {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	files := map[string][32]byte{}
	for _, e := range entries {
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		files[e.Name()] = sha256.Sum256(data)
	}
	return files
}

// crashCopy copies the files in dir to a new directory, and returns it.
func crashCopy(t *testing.T, dir string) string {
	t.Helper()
	to := t.TempDir()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(to, e.Name()), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return to
}

// A database a newer shit migrated is refused, naming the shit that applied it, and left byte for byte
// as it was: closed cleanly, with no -wal, and as a crashed daemon leaves it, with a -wal holding
// committed writes.
func TestOpenRefusesNewerSchemaAndLeavesItUntouched(t *testing.T) {
	for _, tc := range []struct {
		name string
		// crashed copies the files while the newer shit's connection is open, as a crash leaves them,
		// with its -wal and -shm.
		crashed bool
		// noShm removes the crashed copy's -shm, which reading its -wal needs.
		noShm bool
		// unrecorded drops the record of who applied the newest migration.
		unrecorded bool
		// backup leaves the copy the newer shit took before migrating.
		backup    bool
		appliedBy string
	}{
		{name: "closed", appliedBy: "0.4.0"},
		{name: "with a copy", backup: true, appliedBy: "0.4.0"},
		{name: "crashed", crashed: true, appliedBy: "0.4.0"},
		{name: "crashed without shm", crashed: true, noShm: true, appliedBy: "0.4.0"},
		{name: "unrecorded", unrecorded: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "shit.db")
			fsys, known, next := withNextMigration(t)
			db := openMigrated(t, path, fsys, "0.4.0", newClock())
			if tc.unrecorded {
				if _, err := db.Exec("DELETE FROM applied_migrations WHERE version = ?", next); err != nil {
					t.Fatal(err)
				}
			}
			if tc.crashed {
				dir = crashCopy(t, dir)
				path = filepath.Join(dir, "shit.db")
			}
			if tc.noShm {
				if err := os.Remove(path + "-shm"); err != nil {
					t.Fatal(err)
				}
			}
			db.Close()
			var backup string
			if tc.backup {
				backup = writeBackup(t, path, known, time.Now())
			}
			before := dbFiles(t, dir)
			if _, ok := before["shit.db-wal"]; ok != tc.crashed {
				t.Fatalf("files = %v: the test needs a -wal exactly when the newer shit crashed", before)
			}

			s, err := Open(context.Background(), path)
			if err == nil {
				s.Close()
			}
			var refused *NewerSchemaError
			if !errors.As(err, &refused) {
				t.Fatalf("Open = %v, want a *NewerSchemaError", err)
			}
			if want := (NewerSchemaError{Schema: next, AppliedBy: tc.appliedBy, Known: known, Backup: backup}); *refused != want {
				t.Errorf("refused %+v, want %+v", *refused, want)
			}
			if after := dbFiles(t, dir); !reflect.DeepEqual(after, before) {
				t.Errorf("files after the refusal = %x, want them as before, %x", after, before)
			}
		})
	}
}

// replaceSchemaDSN makes checkSchema's reads use dsn for the rest of the test.
func replaceSchemaDSN(t *testing.T, dsn func(path string) string) {
	t.Helper()
	t.Cleanup(func() { schemaDSN = readOnlyDSN })
	schemaDSN = dsn
}

// Another process's last connection, closing between the schema read's choice of DSN and its open,
// deletes the -wal and -shm the DSN expects: the read is tried again on the files left.
func TestCheckSchemaRetriesWhenTheFilesChange(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "shit.db")
	s, err := Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	known, err := lastMigration(migrations())
	if err != nil {
		t.Fatal(err)
	}
	other, err := sql.Open("sqlite", dsn(path))
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	if _, err := tableExists(ctx, other, "goose_db_version"); err != nil {
		t.Fatal(err)
	}
	reads := 0
	replaceSchemaDSN(t, func(p string) string {
		reads++
		d := readOnlyDSN(p)
		if reads == 1 {
			if !exists(path+"-wal") || !exists(path+"-shm") {
				t.Fatal("the test needs the other connection's -wal and -shm")
			}
			other.Close()
		}
		return d
	})

	schema, existing, err := checkSchema(ctx, path, known)
	if err != nil || !existing || schema != known {
		t.Fatalf("checkSchema = %d, %v, %v, want %d, true, nil", schema, existing, err, known)
	}
	if reads != 2 {
		t.Errorf("read the schema %d times, want 2", reads)
	}
}

// A read that keeps failing to open the database, as a real CANTOPEN does, fails after
// schemaReadAttempts tries.
func TestCheckSchemaGivesUpOnAPermanentFailure(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shit.db")
	if err := ensurePrivate(path); err != nil {
		t.Fatal(err)
	}
	reads := 0
	replaceSchemaDSN(t, func(string) string {
		reads++
		return readOnlyDSN(filepath.Join(t.TempDir(), "missing", "shit.db"))
	})

	if _, _, err := checkSchema(context.Background(), path, 1); !readAgain(err) {
		t.Fatalf("checkSchema = %v, want SQLite's CANTOPEN", err)
	}
	if reads != schemaReadAttempts {
		t.Errorf("read the schema %d times, want %d", reads, schemaReadAttempts)
	}
}
