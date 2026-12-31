// Package store keeps the daemon's state in SQLite in its data directory, never in a reviewed
// repository: where the instance's key is, the browsers paired with
// the instance, and reviews with their threads and comments.
//
// Its SQL queries are split by data domain, one sqlc package under internal/ each, and every table
// belongs to one domain:
//
//   - instancedb: the instance and the browsers paired with it;
//   - reviewsdb: reviews, their doc contents and versions, and their events;
//   - threadsdb: threads, their placements and comments, and the passages comments link;
//   - sharesdb: the reviews' shares, their guests, and who is always let in;
//   - deliveriesdb: the outbound deliveries and the handled ones.
//
// A query goes in its owner's package: it writes only the owner's tables, and may read other domains'
// in a join. A change that writes several domains calls each one's queries in one transaction. Beside
// goose's version table, applied_migrations is the migrations' own, outside the domains.
package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"github.com/alijdens/shit-observer/internal/store/internal/deliveriesdb"
	"github.com/alijdens/shit-observer/internal/store/internal/instancedb"
	"github.com/alijdens/shit-observer/internal/store/internal/reviewsdb"
	"github.com/alijdens/shit-observer/internal/store/internal/sharesdb"
	"github.com/alijdens/shit-observer/internal/store/internal/threadsdb"
	"github.com/alijdens/shit-observer/internal/version"
)

//go:embed migrations/*.sql
var embeddedMigrations embed.FS

// migrations are the migrations the binary applies.
func migrations() fs.FS {
	fsys, err := fs.Sub(embeddedMigrations, "migrations")
	if err != nil {
		panic(err)
	}
	return fsys
}

// ErrNotFound means the review, or the thread within it, doesn't exist.
var ErrNotFound = errors.New("not found")

// Store is the daemon's database. Its methods are safe for concurrent use.
type Store struct {
	db *sql.DB
	q  queries
	// committing is held from a transaction's commit until its OnCommit functions return, so those of
	// two transactions run in the order they committed, as events must be sent.
	committing sync.Mutex
	// path is the database's file, in dir.
	path string
	// dir is the database's directory, which only the current user can open.
	dir string
	now func() time.Time
	// newHandle generates a new review's handle.
	newHandle func() string
	// swept, when set, runs after each of RunSweeps' sweeps; tests wait on it.
	swept func()
	// reviewsDeleted, when set, gets the reviews DeleteUnusedReviews deleted.
	reviewsDeleted func([]DeletedReview)
	// keptEvents is how many of a review's latest events are kept.
	keptEvents int64
	// keptHandled is how many of a sender's latest handled deliveries are remembered.
	keptHandled int64
	// keptGuest is how many of a guest's are.
	keptGuest int64
	// shitVersion is recorded as the shit that applied the migrations Open applies.
	shitVersion string
	// migrations are applied on open.
	migrations fs.FS
}

// Option configures Open.
type Option func(*Store)

// WithClock makes the store read the time from now instead of the system clock.
func WithClock(now func() time.Time) Option {
	return func(s *Store) { s.now = now }
}

// WithHandles makes the store take new reviews' handles from generate instead of at random.
func WithHandles(generate func() string) Option {
	return func(s *Store) { s.newHandle = generate }
}

// WithShitVersion records version as the shit that applied the migrations Open applies, instead of
// the binary's.
func WithShitVersion(version string) Option {
	return func(s *Store) { s.shitVersion = version }
}

// newShortID is 8 base32 characters, 40 random bits, short enough to type: plenty for the browsers an
// instance pairs and the reviews it keeps.
func newShortID() string {
	return strings.ToLower(rand.Text()[:8])
}

// Path is the database in the data directory dataDir.
func Path(dataDir string) string {
	return filepath.Join(dataDir, "shit.db")
}

// Files are the database in dataDir and every copy of it there, each with its -wal and -shm: the copies
// taken before migrating, partial ones included, and those moved aside by restoring another.
func Files(dataDir string) ([]string, error) {
	entries, err := os.ReadDir(dataDir)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	db := filepath.Base(Path(dataDir))
	var out []string
	for _, e := range entries {
		if n := e.Name(); n == db || strings.HasPrefix(n, db+"-") || strings.HasPrefix(n, db+".") {
			out = append(out, filepath.Join(dataDir, n))
		}
	}
	return out, nil
}

// KeyFiles are the instance key in dataDir, and a new one a run stopped while writing.
func KeyFiles(dataDir string) ([]string, error) {
	var out []string
	if _, err := os.Lstat(filepath.Join(dataDir, instanceKeyFile)); err == nil {
		out = append(out, filepath.Join(dataDir, instanceKeyFile))
	}
	tmp, err := filepath.Glob(filepath.Join(dataDir, instanceKeyTemp))
	return append(out, tmp...), err
}

// Open opens the database at path, creating it and its directory if needed, keeps both readable only
// by the current user, and applies pending migrations, copying an existing database beside it first
// (Backup). It refuses a database newer than the binary's migrations with a *NewerSchemaError, leaving
// it untouched.
func Open(ctx context.Context, path string, opts ...Option) (*Store, error) {
	s := &Store{path: path, dir: filepath.Dir(path), now: time.Now, newHandle: newShortID, keptEvents: KeptReviewEvents, keptHandled: KeptHandledDeliveries, keptGuest: KeptGuestDeliveries, shitVersion: version.Version, migrations: migrations()}
	for _, o := range opts {
		o(s)
	}
	if err := ensurePrivate(path); err != nil {
		return nil, err
	}
	known, err := lastMigration(s.migrations)
	if err != nil {
		return nil, err
	}
	schema, existing, err := checkSchema(ctx, path, known)
	if err != nil {
		return nil, err
	}
	db, err := sql.Open("sqlite", dsn(path))
	if err != nil {
		return nil, err
	}
	// One connection: the daemon's load is tiny, and it keeps writers from waiting on each other.
	db.SetMaxOpenConns(1)
	db.SetConnMaxLifetime(0)
	db.SetConnMaxIdleTime(0)
	if existing && schema < known {
		backup, err := takeBackup(ctx, db, path, schema)
		if err != nil {
			db.Close()
			return nil, err
		}
		slog.Info("migrating data", "from_schema", schema, "to_schema", known, "backup", backup)
	}
	if err := migrate(ctx, db, s.migrations, s.shitVersion, s.now); err != nil {
		db.Close()
		return nil, err
	}
	s.db, s.q = db, newQueries(db)
	return s, nil
}

// Close closes the database.
func (s *Store) Close() error {
	return s.db.Close()
}

// ensurePrivate creates path's directory with mode 0700 and the file with mode 0600, or narrows
// existing ones to those modes. SQLite creates its journal files with the database's mode.
func ensurePrivate(path string) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return fmt.Errorf("create data directory: %w", err)
	}
	info, err := os.Lstat(dir)
	if err != nil {
		return fmt.Errorf("data directory: %w", err)
	}
	if !info.IsDir() {
		return fmt.Errorf("data directory %s is not a directory (%s)", dir, info.Mode().Type())
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return fmt.Errorf("data directory %s can't be made private: %w", dir, err)
	}
	f, err := os.OpenFile(path, os.O_RDONLY|os.O_CREATE, 0o600)
	if err != nil {
		return fmt.Errorf("create database: %w", err)
	}
	f.Close()
	if err := os.Chmod(path, 0o600); err != nil {
		return fmt.Errorf("database %s can't be made private: %w", path, err)
	}
	return nil
}

// dsn builds a modernc.org/sqlite DSN whose pragmas run on every new connection.
func dsn(path string) string {
	q := url.Values{}
	q.Add("_pragma", "journal_mode(WAL)")
	q.Add("_pragma", "foreign_keys(ON)")
	q.Add("_pragma", "busy_timeout(5000)")
	q.Add("_pragma", "synchronous(NORMAL)")
	q.Set("_txlock", "immediate")
	// SQLite decodes percent-escapes in URI filenames, and the driver splits the DSN at the first '?',
	// so the path must be escaped.
	return (&url.URL{Scheme: "file", Opaque: url.PathEscape(path), RawQuery: q.Encode()}).String()
}

// queries are the queries of every domain, on one connection or transaction.
type queries struct {
	instance   *instancedb.Queries
	reviews    *reviewsdb.Queries
	threads    *threadsdb.Queries
	shares     *sharesdb.Queries
	deliveries *deliveriesdb.Queries
}

func newQueries(db *sql.DB) queries {
	return queries{
		instance:   instancedb.New(db),
		reviews:    reviewsdb.New(db),
		threads:    threadsdb.New(db),
		shares:     sharesdb.New(db),
		deliveries: deliveriesdb.New(db),
	}
}

func (q queries) WithTx(tx *sql.Tx) queries {
	return queries{
		instance:   q.instance.WithTx(tx),
		reviews:    q.reviews.WithTx(tx),
		threads:    q.threads.WithTx(tx),
		shares:     q.shares.WithTx(tx),
		deliveries: q.deliveries.WithTx(tx),
	}
}

// txKey is the context key of the transaction a Store's calls join.
type txKey struct{ s *Store }

// txState is a transaction a ctx carries.
type txState struct {
	tx *sql.Tx
	// onCommit runs once tx commits.
	onCommit []func()
}

func (s *Store) txOf(ctx context.Context) *txState {
	t, _ := ctx.Value(txKey{s}).(*txState)
	return t
}

// InTx reports whether ctx carries a transaction of s, which the Store calls made with it join.
func (s *Store) InTx(ctx context.Context) bool {
	return s.txOf(ctx) != nil
}

// Tx runs fn in a write transaction, committed if fn returns nil, which the Store calls fn makes with
// its ctx join. Within a transaction ctx carries, it runs in a savepoint of it instead.
func (s *Store) Tx(ctx context.Context, fn func(ctx context.Context) error) error {
	return s.inTx(ctx, func(ctx context.Context, _ queries) error { return fn(ctx) })
}

// tx runs fn in a write transaction, committed if fn returns nil. Within a transaction ctx carries
// (HandleDelivery's), it runs in a savepoint of it instead, undone if fn fails.
func (s *Store) tx(ctx context.Context, fn func(q queries) error) error {
	return s.inTx(ctx, func(_ context.Context, q queries) error { return fn(q) })
}

// inTx is tx, also passing fn a ctx that carries the transaction.
func (s *Store) inTx(ctx context.Context, fn func(ctx context.Context, q queries) error) error {
	if ts := s.txOf(ctx); ts != nil {
		if _, err := ts.tx.ExecContext(ctx, "SAVEPOINT nested"); err != nil {
			return err
		}
		queued := len(ts.onCommit)
		if err := fn(ctx, s.q.WithTx(ts.tx)); err != nil {
			ts.onCommit = ts.onCommit[:queued]
			_, rerr := ts.tx.ExecContext(ctx, "ROLLBACK TO nested")
			_, perr := ts.tx.ExecContext(ctx, "RELEASE nested")
			return errors.Join(err, rerr, perr)
		}
		_, err := ts.tx.ExecContext(ctx, "RELEASE nested")
		return err
	}
	t, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	ts := &txState{tx: t}
	if err := fn(context.WithValue(ctx, txKey{s}, ts), s.q.WithTx(t)); err != nil {
		return errors.Join(err, t.Rollback())
	}
	// Taken before the commit and held until the OnCommit functions return, so no other transaction
	// commits, and sends its events, in between.
	s.committing.Lock()
	defer s.committing.Unlock()
	if err := t.Commit(); err != nil {
		return err
	}
	for _, f := range ts.onCommit {
		f()
	}
	return nil
}

// OnCommit runs f once the transaction ctx carries commits, or now if ctx carries none. A savepoint
// rolled back drops the functions queued within it, with what they follow. The functions of
// transactions run in the order they committed, the next one's commit waiting for them, so they must
// not use the store.
func (s *Store) OnCommit(ctx context.Context, f func()) {
	if ts := s.txOf(ctx); ts != nil {
		ts.onCommit = append(ts.onCommit, f)
		return
	}
	f()
}

// queries runs its queries in the transaction ctx carries, if any. With a single connection, a query
// outside it would wait for the transaction to end, which waits for the query.
func (s *Store) queries(ctx context.Context) queries {
	if ts := s.txOf(ctx); ts != nil {
		return s.q.WithTx(ts.tx)
	}
	return s.q
}

func ms(t time.Time) int64 { return t.UnixMilli() }

func fromMS(v int64) time.Time { return time.UnixMilli(v) }

// fromNullMS is the zero time for NULL.
func fromNullMS(v sql.NullInt64) time.Time {
	if !v.Valid {
		return time.Time{}
	}
	return fromMS(v.Int64)
}

func nullMS(t time.Time) sql.NullInt64 { return sql.NullInt64{Int64: ms(t), Valid: true} }
