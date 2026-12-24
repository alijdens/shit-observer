package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Backup is a copy of the database Open took before migrating it, kept for BackupLifetime beside the
// database.
type Backup struct {
	Path string
	// Schema is the database's schema version when it was copied.
	Schema  int64
	TakenAt time.Time
	// partial is a copy a daemon stopped in the middle of, which only the sweep sees.
	partial bool
}

func backupPath(path string, schema int64) string {
	return fmt.Sprintf("%s.schema-%d.bak", path, schema)
}

// backups lists the copies of the database at path, none when its directory doesn't exist.
func backups(path string) ([]Backup, error) {
	dir := filepath.Dir(path)
	entries, err := os.ReadDir(dir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	prefix := filepath.Base(path) + ".schema-"
	var found []Backup
	for _, e := range entries {
		rest, ok := strings.CutPrefix(e.Name(), prefix)
		if !ok || !e.Type().IsRegular() {
			continue
		}
		rest, suffix, ok := strings.Cut(rest, ".bak")
		schema, err := strconv.ParseInt(rest, 10, 64)
		partial := strings.HasPrefix(suffix, ".tmp-")
		if !ok || err != nil || suffix != "" && !partial {
			continue
		}
		info, err := e.Info()
		if errors.Is(err, fs.ErrNotExist) {
			continue
		}
		if err != nil {
			return nil, err
		}
		found = append(found, Backup{Path: filepath.Join(dir, e.Name()), Schema: schema, TakenAt: info.ModTime(), partial: partial})
	}
	return found, nil
}

// LatestBackup returns the copy of the database at path that `shit data restore` brings back, and false
// when there is none.
func LatestBackup(path string) (Backup, bool, error) {
	known, err := lastMigration(migrations())
	if err != nil {
		return Backup{}, false, err
	}
	return latestBackup(path, known)
}

// latestBackup is the copy at the highest schema up to known, the binary's last migration: one a newer
// shit took past it would only be refused once restored.
func latestBackup(path string, known int64) (Backup, bool, error) {
	all, err := backups(path)
	if err != nil {
		return Backup{}, false, err
	}
	var latest Backup
	found := false
	for _, b := range all {
		if !b.partial && b.Schema <= known && (!found || b.Schema > latest.Schema) {
			latest, found = b, true
		}
	}
	return latest, found, nil
}

// takeBackup copies db, the database at path at schema, beside it, replacing a copy at the same schema,
// and returns the copy's path. It copies to a file it creates first, readable only by the current user
// as VACUUM INTO keeps an empty file's mode, and renames it into place once complete.
func takeBackup(ctx context.Context, db *sql.DB, path string, schema int64) (string, error) {
	to := backupPath(path, schema)
	tmp, err := os.CreateTemp(filepath.Dir(path), filepath.Base(to)+".tmp-*")
	if err != nil {
		return "", fmt.Errorf("copy the database before migrating: %w", err)
	}
	tmp.Close()
	defer os.Remove(tmp.Name())
	if _, err := db.ExecContext(ctx, "VACUUM INTO ?", tmp.Name()); err != nil {
		return "", fmt.Errorf("copy the database before migrating: %w", err)
	}
	// VACUUM INTO doesn't sync the copy, and the migration's commit is synced: a power loss could keep
	// the migration and leave an empty copy under a valid name.
	if err := syncFile(tmp.Name()); err != nil {
		return "", fmt.Errorf("copy the database before migrating: %w", err)
	}
	if err := os.Rename(tmp.Name(), to); err != nil {
		return "", fmt.Errorf("copy the database before migrating: %w", err)
	}
	return to, nil
}

func syncFile(path string) error {
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

// DeleteOldBackups deletes the copies of the database taken more than BackupLifetime ago, partial ones
// included, and returns how many.
func (s *Store) DeleteOldBackups(context.Context) (int64, error) {
	all, err := backups(s.path)
	if err != nil {
		return 0, err
	}
	var n int64
	var errs []error
	for _, b := range all {
		if s.now().Sub(b.TakenAt) <= BackupLifetime {
			continue
		}
		if err := os.Remove(b.Path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			errs = append(errs, err)
			continue
		}
		n++
	}
	return n, errors.Join(errs...)
}
