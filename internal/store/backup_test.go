package store

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"reflect"
	"testing"
	"time"
)

// schemaOf is the schema version of the database at path.
func schemaOf(t *testing.T, path string) int64 {
	t.Helper()
	db, err := sql.Open("sqlite", readOnlyDSN(path))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var v int64
	if err := db.QueryRow("SELECT MAX(version_id) FROM goose_db_version").Scan(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

// Opening a database with pending migrations copies it first, at its schema and readable only by the
// owner; opening a new database, or one with nothing pending, doesn't.
func TestOpenBacksUpBeforeMigrating(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	path := filepath.Join(dir, "shit.db")
	s := open(t, path, newClock())
	review := createReview(t, s)
	s.Close()
	s = open(t, path, newClock())
	s.Close()
	if got, _ := filepath.Glob(filepath.Join(dir, "*.bak")); got != nil {
		t.Fatalf("copies %v without a pending migration, want none", got)
	}

	fsys, known, next := withNextMigration(t)
	s, err := Open(ctx, path, withMigrations(fsys))
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	backup := backupPath(path, known)
	if got, _ := filepath.Glob(filepath.Join(dir, "*.bak*")); !reflect.DeepEqual(got, []string{backup}) {
		t.Fatalf("files after migrating = %v, want the copy %s alone", got, backup)
	}
	info, err := os.Stat(backup)
	if err != nil {
		t.Fatal(err)
	}
	if mode := info.Mode().Perm(); mode != 0o600 {
		t.Errorf("copy mode = %v, want 0600", mode)
	}
	if got := schemaOf(t, backup); got != known {
		t.Errorf("copy at schema %d, want %d", got, known)
	}
	if got := schemaOf(t, path); got != next {
		t.Errorf("database at schema %d, want %d", got, next)
	}
	copied := open(t, backup, newClock())
	if _, err := copied.Review(ctx, review.Handle); err != nil {
		t.Errorf("the copy lacks the review: %v", err)
	}
}

// A copy that fails stops Open before anything is migrated.
func TestOpenMigratesNothingWhenTheCopyFails(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "shit.db")
	open(t, path, newClock()).Close()
	fsys, known, _ := withNextMigration(t)
	// A directory in the copy's place, so it can't be renamed there.
	if err := os.Mkdir(backupPath(path, known), 0o700); err != nil {
		t.Fatal(err)
	}

	s, err := Open(context.Background(), path, withMigrations(fsys))
	if err == nil {
		s.Close()
		t.Fatal("Open migrated although the copy failed")
	}
	if got := schemaOf(t, path); got != known {
		t.Errorf("database at schema %d after a failed copy, want %d", got, known)
	}
	if got, _ := filepath.Glob(filepath.Join(dir, "*.tmp-*")); got != nil {
		t.Errorf("the failed copy left %v", got)
	}
}

// writeBackup writes an empty copy of the database at path, at schema, taken at takenAt.
func writeBackup(t *testing.T, path string, schema int64, takenAt time.Time) string {
	t.Helper()
	b := backupPath(path, schema)
	if err := os.WriteFile(b, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(b, takenAt, takenAt); err != nil {
		t.Fatal(err)
	}
	return b
}

func TestDeleteOldBackups(t *testing.T) {
	s, clock := newStore(t)
	old := writeBackup(t, s.path, 1, clock.Now().Add(-BackupLifetime-time.Second))
	recent := writeBackup(t, s.path, 2, clock.Now().Add(-BackupLifetime+time.Second))
	// Left by a daemon killed while copying.
	partial := writeBackup(t, s.path, 3, clock.Now().Add(-BackupLifetime-time.Second))
	if err := os.Rename(partial, partial+".tmp-1"); err != nil {
		t.Fatal(err)
	}
	// Moved aside by `shit data restore`, which `shit reset` deletes.
	aside := s.path + ".replaced-20261201-101010.bak"
	if err := os.WriteFile(aside, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(aside, time.Time{}, clock.Now().Add(-30*BackupLifetime)); err != nil {
		t.Fatal(err)
	}

	n, err := s.DeleteOldBackups(context.Background())
	if err != nil || n != 2 {
		t.Fatalf("DeleteOldBackups = %d, %v; want 2 deleted", n, err)
	}
	for _, gone := range []string{old, partial + ".tmp-1"} {
		if _, err := os.Stat(gone); !os.IsNotExist(err) {
			t.Errorf("%s, older than a day, is still there: %v", gone, err)
		}
	}
	for _, kept := range []string{recent, aside} {
		if _, err := os.Stat(kept); err != nil {
			t.Errorf("%s was deleted: %v", kept, err)
		}
	}
}

// The copy to restore is the one at the highest schema the binary knows: a newer shit's copy past it
// would be refused.
func TestLatestBackup(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shit.db")
	if err := os.WriteFile(backupPath(path, 3)+".tmp-1", nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, ok, err := latestBackup(path, 4); ok || err != nil {
		t.Fatalf("latestBackup with a partial copy alone = %v, %v; want none", ok, err)
	}
	takenAt := time.Date(2026, 12, 1, 10, 0, 0, 0, time.UTC)
	writeBackup(t, path, 2, takenAt)
	want := writeBackup(t, path, 4, takenAt)
	writeBackup(t, path, 5, takenAt)
	got, ok, err := latestBackup(path, 4)
	if err != nil || !ok {
		t.Fatalf("latestBackup = %v, %v", ok, err)
	}
	if got.Path != want || got.Schema != 4 || !got.TakenAt.Equal(takenAt) {
		t.Errorf("latestBackup = %+v, want %s at schema 4 taken at %v", got, want, takenAt)
	}
}
