package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"
)

// lockFile is the schema lock, beside the migrations: each migration's checksum, and the schema all of
// them make. A schema change shows as a diff of it in review, and a stale one fails
// `make check-generated`.
const lockFile = "migrations.lock"

// schemaLock is the lock of the migrations in fsys. The schema comes from migrating a database through
// Open, the path the binary takes.
func schemaLock(t *testing.T, fsys fs.FS) string {
	t.Helper()
	var b strings.Builder
	b.WriteString("# Written by `make generate` from migrations/: don't edit. Each migration's SHA-256, then\n")
	b.WriteString("# the schema all of them make.\n\n")
	names, err := fs.Glob(fsys, "*.sql")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		content, err := fs.ReadFile(fsys, name)
		if err != nil {
			t.Fatal(err)
		}
		sum := sha256.Sum256(content)
		fmt.Fprintf(&b, "%s %s\n", name, hex.EncodeToString(sum[:]))
	}

	s, err := Open(context.Background(), filepath.Join(t.TempDir(), "shit.db"), withMigrations(fsys))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	// Autoindexes have no SQL: their constraints are in their tables'.
	rows, err := s.db.Query(`SELECT sql FROM sqlite_master WHERE sql IS NOT NULL
		ORDER BY tbl_name, type <> 'table', name`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	for rows.Next() {
		var stmt string
		if err := rows.Scan(&stmt); err != nil {
			t.Fatal(err)
		}
		fmt.Fprintf(&b, "\n%s;\n", stmt)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return b.String()
}

// withMigrations makes Open apply the migrations in fsys instead of the binary's.
func withMigrations(fsys fs.FS) Option {
	return func(s *Store) { s.migrations = fsys }
}

// TestSchemaLock checks the committed lock against the migrations, or rewrites it when
// SHIT_WRITE_SCHEMA_LOCK is set, as `make generate` does.
func TestSchemaLock(t *testing.T) {
	want := schemaLock(t, migrations())
	if os.Getenv("SHIT_WRITE_SCHEMA_LOCK") != "" {
		if err := os.WriteFile(lockFile, []byte(want), 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	got, err := os.ReadFile(lockFile)
	if err != nil {
		t.Fatal(err)
	}
	if string(got) != want {
		t.Fatalf("%s is stale: run `make generate`", lockFile)
	}
}

// migrationsWith are the binary's migrations with content appended to the one called name, or added as
// a new one.
func migrationsWith(t *testing.T, name, content string) fs.FS {
	t.Helper()
	m := fstest.MapFS{}
	names, err := fs.Glob(migrations(), "*")
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range names {
		b, err := fs.ReadFile(migrations(), n)
		if err != nil {
			t.Fatal(err)
		}
		m[n] = &fstest.MapFile{Data: b}
	}
	if f, ok := m[name]; ok {
		content = string(f.Data) + content
	}
	m[name] = &fstest.MapFile{Data: []byte(content)}
	return m
}

// TestSchemaLockCatchesMigrationChanges shows that the lock changes, failing TestSchemaLock and
// `make check-generated` until regenerated, when a migration is edited, even outside any statement, or
// added.
func TestSchemaLockCatchesMigrationChanges(t *testing.T) {
	lock := schemaLock(t, migrations())
	for _, tc := range []struct {
		name string
		fsys fs.FS
	}{
		{"edited", migrationsWith(t, "00001_init.sql", "\n-- an edit that leaves the schema as it was\n")},
		{"added", migrationsWith(t, "99999_added.sql", "-- +goose Up\nINSERT INTO instance (id) VALUES (1);\n")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if schemaLock(t, tc.fsys) == lock {
				t.Error("the lock didn't change")
			}
		})
	}
}
