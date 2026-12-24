package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path/filepath"
	"time"

	"github.com/pressly/goose/v3"
	"github.com/pressly/goose/v3/database"
	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

// recordedFrom is the migration that creates applied_migrations, the first one recorded there.
const recordedFrom = 2

// NewerSchemaError is Open's refusal of a database a newer shit migrated past this binary's last
// migration, which it neither reads nor writes.
type NewerSchemaError struct {
	// Schema is the database's schema version.
	Schema int64
	// AppliedBy is the shit version that applied it, or empty when that wasn't recorded.
	AppliedBy string
	// Known is the binary's last schema version.
	Known int64
	// Backup is the copy `shit data restore` would bring back (LatestBackup), or empty when there is none.
	Backup string
}

func (e *NewerSchemaError) Error() string {
	by := ""
	if e.AppliedBy != "" {
		by = " by shit " + e.AppliedBy
	}
	return fmt.Sprintf("the database is at schema %d, applied%s, and this binary knows up to schema %d", e.Schema, by, e.Known)
}

// checkSchema returns the schema version of the database at path, and false when it is a new one, and
// refuses it when its schema is newer than known, the binary's last migration. It reads on a connection
// of its own, before goose or the store's queries touch the database, and writes nothing: an older shit
// never touches data a newer one wrote.
//
// Other processes using the database get in the way of a read now and then, and a read they got in the
// way of is tried again (readAgain).
func checkSchema(ctx context.Context, path string, known int64) (schema int64, existing bool, err error) {
	for attempt := 1; ; attempt++ {
		schema, existing, err = readSchema(ctx, path, known)
		if attempt == schemaReadAttempts || !readAgain(err) {
			return schema, existing, err
		}
		select {
		case <-ctx.Done():
			return 0, false, ctx.Err()
		case <-time.After(10 * time.Millisecond):
		}
	}
}

const schemaReadAttempts = 10

// readAgain reports whether err is a read another process got in the way of, which a later try gets
// past:
//   - How the read opens the database depends on whether the -wal and -shm exist, and other processes
//     create them on opening and delete them on closing. A read that missed one it expected fails:
//     SQLite can't open a read-only database in WAL mode without its -wal.
//   - Writers and readers in other processes change the -shm as they go, and some states a read meets
//     are ones only a connection that writes the -shm gets past, which a later try finds gone. A read
//     that meets the -shm's header mid-change fails with SQLITE_READONLY_RECOVERY, where it would
//     rebuild it. A read whose last frame, taken from the header, is older than every read mark,
//     because another process committed and moved the marks past it in between, fails with
//     SQLITE_READONLY_CANTINIT, where it would set a mark of its own.
func readAgain(err error) bool {
	if errors.Is(err, fs.ErrNotExist) {
		return true
	}
	var e *sqlite.Error
	if !errors.As(err, &e) {
		return false
	}
	switch e.Code() {
	case sqlite3.SQLITE_READONLY_RECOVERY, sqlite3.SQLITE_READONLY_CANTINIT:
		return true
	}
	return e.Code()&0xff == sqlite3.SQLITE_CANTOPEN
}

// readSchema is one try of checkSchema.
func readSchema(ctx context.Context, path string, known int64) (schema int64, existing bool, err error) {
	read := path
	if exists(path+"-wal") && !exists(path+"-shm") {
		// Reading the -wal takes a -shm, which isn't created beside the database: the copy gets it.
		tmp, err := os.MkdirTemp("", "shit-schema-")
		if err != nil {
			return 0, false, err
		}
		defer os.RemoveAll(tmp)
		if err := copyFile(path, filepath.Join(tmp, "shit.db")); err != nil {
			return 0, false, err
		}
		if err := copyFile(path+"-wal", filepath.Join(tmp, "shit.db-wal")); err != nil {
			return 0, false, err
		}
		read = filepath.Join(tmp, "shit.db")
	}
	db, err := sql.Open("sqlite", schemaDSN(read))
	if err != nil {
		return 0, false, err
	}
	defer db.Close()
	found, err := tableExists(ctx, db, goose.DefaultTablename)
	if err != nil || !found {
		return 0, false, err
	}
	var version sql.NullInt64
	// Not goose's status calls, which create the version table.
	if err := db.QueryRowContext(ctx, "SELECT MAX(version_id) FROM goose_db_version").Scan(&version); err != nil {
		return 0, false, fmt.Errorf("read the schema version: %w", err)
	}
	if version.Int64 <= known {
		return version.Int64, true, nil
	}
	refused := &NewerSchemaError{Schema: version.Int64, Known: known}
	found, err = tableExists(ctx, db, "applied_migrations")
	if err == nil && found {
		err = db.QueryRowContext(ctx, "SELECT shit_version FROM applied_migrations WHERE version = ?", version.Int64).Scan(&refused.AppliedBy)
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return 0, false, errors.Join(refused, err)
	}
	backup, ok, err := latestBackup(path, known)
	if err != nil {
		return 0, false, errors.Join(refused, err)
	}
	if ok {
		refused.Backup = backup.Path
	}
	return 0, false, refused
}

// schemaDSN is readOnlyDSN, which tests replace to change the files between its choice and the read,
// as another process can.
var schemaDSN = readOnlyDSN

// readOnlyDSN opens path without writing to it or to its -wal and -shm, and without the pragmas of dsn,
// which write. Without a -wal, the database file alone holds its content, and immutable opens it
// without creating either. With one, as a crash leaves it, the -wal holds committed writes: mode=ro
// reads them, and readonly_shm keeps it from rebuilding an existing -shm. Its busy timeout, a setting of
// the connection that writes nothing, waits out another process's lock on the -shm.
func readOnlyDSN(path string) string {
	q := url.Values{}
	q.Add("_pragma", "busy_timeout(5000)")
	if exists(path + "-wal") {
		q.Set("mode", "ro")
		if exists(path + "-shm") {
			q.Set("readonly_shm", "1")
		}
	} else {
		q.Set("immutable", "1")
	}
	return (&url.URL{Scheme: "file", Opaque: url.PathEscape(path), RawQuery: q.Encode()}).String()
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func copyFile(from, to string) error {
	data, err := os.ReadFile(from)
	if err != nil {
		return err
	}
	return os.WriteFile(to, data, 0o600)
}

func tableExists(ctx context.Context, db *sql.DB, name string) (bool, error) {
	var n int
	if err := db.QueryRowContext(ctx, "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?", name).Scan(&n); err != nil {
		return false, fmt.Errorf("read the schema: %w", err)
	}
	return n > 0, nil
}

// lastMigration is the version of fsys's last migration.
func lastMigration(fsys fs.FS) (int64, error) {
	names, err := fs.Glob(fsys, "*.sql")
	if err != nil {
		return 0, err
	}
	var last int64
	for _, n := range names {
		v, err := goose.NumericComponent(n)
		if err != nil {
			return 0, fmt.Errorf("migrations: %w", err)
		}
		last = max(last, v)
	}
	return last, nil
}

// migrate applies fsys's pending migrations to db, recording that shit applied them at now.
func migrate(ctx context.Context, db *sql.DB, fsys fs.FS, shit string, now func() time.Time) error {
	base, err := database.NewStore(database.DialectSQLite3, goose.DefaultTablename)
	if err != nil {
		return fmt.Errorf("migrations: %w", err)
	}
	p, err := goose.NewProvider(goose.DialectCustom, db, fsys, goose.WithStore(recordingStore{Store: base, shit: shit, now: now}))
	if err != nil {
		return fmt.Errorf("migrations: %w", err)
	}
	if _, err := p.Up(ctx); err != nil {
		return fmt.Errorf("migrations: %w", err)
	}
	return nil
}

// recordingStore is goose's store, also recording which shit applied each migration in goose's
// transaction, which holds while no migration opts out of its transaction. Those before recordedFrom,
// and goose's version 0, are inserted before the table exists.
type recordingStore struct {
	database.Store
	shit string
	now  func() time.Time
}

var _ database.StoreExtender = recordingStore{}

func (r recordingStore) Insert(ctx context.Context, db database.DBTxConn, req database.InsertRequest) error {
	if err := r.Store.Insert(ctx, db, req); err != nil {
		return err
	}
	if req.Version < recordedFrom {
		return nil
	}
	_, err := db.ExecContext(ctx, "INSERT INTO applied_migrations (version, shit_version, applied_at) VALUES (?, ?, ?)", req.Version, r.shit, ms(r.now()))
	return err
}

func (r recordingStore) TableExists(ctx context.Context, db database.DBTxConn) (bool, error) {
	if e, ok := r.Store.(database.StoreExtender); ok {
		return e.TableExists(ctx, db)
	}
	return false, errors.ErrUnsupported
}
