package store

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/fstest"
	"time"
)

// Each release's data must migrate to the current schema and read back intact.
// A release's fixture is a database at its schema,
// testdata/<version>.db, and what the store's API read from it then, testdata/<version>.json. Both are
// written by TestWriteStoreFixture. The .db never changes
// after. The .json is json.Marshal of the API's types, so renaming or retyping one of their fields means
// editing it by hand to the new shape, never changing a value.
const fixtureDir = "testdata"

// fixtureContent is everything the store's API reads from a database.
type fixtureContent struct {
	InstanceKeyRef string
	Browsers       []PairedBrowser
	Push           []PushSubscription
	Reviews        []reviewContent
	Outbound       []outboundContent
	Handled        []handledContent
	Always         []AlwaysLetIn
	GuestHandled   []handledContent
}

type reviewContent struct {
	Review Review
	// Docs are the shared doc's versions, each with its content and the threads' placements in it.
	Docs    []docContent
	Edits   []DocEdit
	Events  []ReviewEvent
	Threads []Thread
	// Passages are the shared doc's.
	Passages []Passage
	// Files are the review's other files, with their versions, threads and passages.
	Files []fileContent
	// Share is nil when the review isn't shared.
	Share  *Share
	Guests []Guest
}

type fileContent struct {
	File     ReviewFile
	Docs     []docContent
	Threads  []Thread
	Passages []Passage
}

type docContent struct {
	Version    DocVersion
	Placements []Placement
}

type outboundContent struct {
	Device     []byte
	Deliveries []OutboundDelivery
}

type handledContent struct {
	Sender []byte
	ID     string
	Reply  []byte
}

// readContent reads everything in s through the store's API. The API can't list reviews or
// deliveries, by design, so their keys come from the current schema's tables.
func readContent(ctx context.Context, s *Store) (fixtureContent, error) {
	var c fixtureContent
	var err error
	if c.InstanceKeyRef, err = s.instanceKeyRef(ctx); err != nil {
		return c, err
	}
	if c.Browsers, err = s.PairedBrowsers(ctx); err != nil {
		return c, err
	}
	if c.Push, err = s.PushSubscriptions(ctx); err != nil {
		return c, err
	}

	handles, err := column[string](ctx, s, `SELECT handle FROM reviews ORDER BY id`)
	if err != nil {
		return c, err
	}
	for _, h := range handles {
		// First: the reads after it record that the review was used.
		r := reviewContent{}
		if r.Review, err = s.Review(ctx, h); err != nil {
			return c, err
		}
		if r.Docs, err = readDocs(ctx, s, h, SharedDoc); err != nil {
			return c, err
		}
		if r.Edits, err = s.DocEdits(ctx, h); err != nil {
			return c, err
		}
		events, complete, err := s.ReviewEventsSince(ctx, h, 0)
		if err != nil {
			return c, err
		}
		if !complete {
			return c, fmt.Errorf("review %s: events missing up to revision %d", h, r.Review.Revision)
		}
		r.Events = events
		if r.Threads, err = s.Threads(ctx, h, SharedDoc); err != nil {
			return c, err
		}
		if r.Passages, err = s.Passages(ctx, h, SharedDoc); err != nil {
			return c, err
		}
		files, err := s.ReviewFiles(ctx, h)
		if err != nil {
			return c, err
		}
		for _, f := range files[1:] {
			fc := fileContent{File: f}
			if fc.Docs, err = readDocs(ctx, s, h, f.Ordinal); err != nil {
				return c, err
			}
			if fc.Threads, err = s.Threads(ctx, h, f.Ordinal); err != nil {
				return c, err
			}
			if fc.Passages, err = s.Passages(ctx, h, f.Ordinal); err != nil {
				return c, err
			}
			r.Files = append(r.Files, fc)
		}
		sh, err := s.Share(ctx, h)
		if err == nil {
			r.Share = &sh
		} else if !errors.Is(err, ErrNotFound) {
			return c, err
		}
		if r.Guests, err = s.Guests(ctx, h); err != nil {
			return c, err
		}
		c.Reviews = append(c.Reviews, r)
	}

	devices, err := column[[]byte](ctx, s, `SELECT DISTINCT device FROM outbound_deliveries ORDER BY device`)
	if err != nil {
		return c, err
	}
	for _, d := range devices {
		o := outboundContent{Device: d}
		if o.Deliveries, err = s.OutboundDeliveries(ctx, d, 0); err != nil {
			return c, err
		}
		c.Outbound = append(c.Outbound, o)
	}

	if c.Handled, err = readHandled(ctx, s, "handled_deliveries", s.HandleDelivery); err != nil {
		return c, err
	}
	if c.Always, err = s.AlwaysLetIn(ctx); err != nil {
		return c, err
	}
	c.GuestHandled, err = readHandled(ctx, s, "guest_deliveries", s.HandleGuestDelivery)
	return c, err
}

// readHandled reads the handled deliveries in table, their replies through handle, as a resend gets them.
func readHandled(ctx context.Context, s *Store, table string,
	handle func(context.Context, []byte, string, func(context.Context) ([]byte, error)) ([]byte, bool, error)) ([]handledContent, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT sender, delivery_id FROM `+table+` ORDER BY sender, delivery_id`)
	if err != nil {
		return nil, err
	}
	var out []handledContent
	for rows.Next() {
		var h handledContent
		if err := rows.Scan(&h.Sender, &h.ID); err != nil {
			rows.Close()
			return nil, err
		}
		out = append(out, h)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i, h := range out {
		reply, ran, err := handle(ctx, h.Sender, h.ID, func(context.Context) ([]byte, error) {
			return nil, errors.New("not handled before")
		})
		if err != nil || ran {
			return nil, fmt.Errorf("handled delivery %s: ran %v, %v", h.ID, ran, err)
		}
		out[i].Reply = reply
	}
	return out, nil
}

// readDocs reads the versions of a file of the review, each with the placements of the file's threads.
func readDocs(ctx context.Context, s *Store, h string, file int64) ([]docContent, error) {
	versions, err := s.DocVersions(ctx, h, file)
	if err != nil {
		return nil, err
	}
	var out []docContent
	for _, v := range versions {
		d := docContent{}
		if d.Version, err = s.DocVersion(ctx, h, file, v.Number); err != nil {
			return nil, err
		}
		if d.Placements, err = s.Placements(ctx, h, file, v.Number); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, nil
}

func column[T any](ctx context.Context, s *Store, query string) ([]T, error) {
	rows, err := s.db.QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []T
	for rows.Next() {
		var v T
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

// upgradeFixture opens a copy of the fixture database with the current binary, migrating it, and reads
// it.
func upgradeFixture(t *testing.T, fixture string, opts ...Option) (fixtureContent, error) {
	t.Helper()
	b, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "shit.db")
	if err := os.WriteFile(path, b, 0o600); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	s, err := Open(ctx, path, append([]Option{WithClock(newClock().Now)}, opts...)...)
	if err != nil {
		return fixtureContent{}, err
	}
	defer s.Close()
	return readContent(ctx, s)
}

// checkUpgrade migrates a copy of the fixture and compares what the API reads to what it read when the
// fixture was written.
func checkUpgrade(t *testing.T, fixture string, opts ...Option) error {
	t.Helper()
	b, err := os.ReadFile(strings.TrimSuffix(fixture, ".db") + ".json")
	if err != nil {
		t.Fatal(err)
	}
	var want any
	if err := json.Unmarshal(b, &want); err != nil {
		t.Fatal(err)
	}
	c, err := upgradeFixture(t, fixture, opts...)
	if err != nil {
		return fmt.Errorf("migrating: %w", err)
	}
	b, err = json.Marshal(c)
	if err != nil {
		t.Fatal(err)
	}
	var got any
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	return contains("", want, got)
}

// contains checks that got holds every value in want. Fields added since the fixture was written are
// in got only, and aren't compared.
func contains(at string, want, got any) error {
	switch w := want.(type) {
	case map[string]any:
		g, ok := got.(map[string]any)
		if !ok {
			return fmt.Errorf("%s: %v, want an object", at, got)
		}
		for k, wv := range w {
			gv, ok := g[k]
			if !ok {
				return fmt.Errorf("%s.%s is missing", at, k)
			}
			if err := contains(at+"."+k, wv, gv); err != nil {
				return err
			}
		}
		return nil
	case []any:
		g, _ := got.([]any)
		if len(g) != len(w) {
			return fmt.Errorf("%s: %d items, want %d", at, len(g), len(w))
		}
		for i := range w {
			if err := contains(fmt.Sprintf("%s[%d]", at, i), w[i], g[i]); err != nil {
				return err
			}
		}
		return nil
	case nil:
		// An empty list may be marshaled either way.
		if g, ok := got.([]any); got == nil || ok && len(g) == 0 {
			return nil
		}
	case string:
		// Times are in the time zone of whoever wrote the fixture.
		if g, ok := got.(string); ok && sameTime(w, g) {
			return nil
		}
	}
	if !reflect.DeepEqual(want, got) {
		return fmt.Errorf("%s: %v, want %v", at, got, want)
	}
	return nil
}

func sameTime(a, b string) bool {
	ta, err := time.Parse(time.RFC3339Nano, a)
	if err != nil {
		return false
	}
	tb, err := time.Parse(time.RFC3339Nano, b)
	return err == nil && ta.Equal(tb)
}

func fixtures(t *testing.T) []string {
	t.Helper()
	paths, err := filepath.Glob(filepath.Join(fixtureDir, "*.db"))
	if err != nil || len(paths) == 0 {
		t.Fatalf("no fixtures in %s (%v): write one with TestWriteStoreFixture", fixtureDir, err)
	}
	return paths
}

// fixturesBefore are the fixtures at a schema older than schema, the ones a migration to it converts.
func fixturesBefore(t *testing.T, schema int64) []string {
	t.Helper()
	var before []string
	for _, f := range fixtures(t) {
		if schemaOf(t, f) < schema {
			before = append(before, f)
		}
	}
	if len(before) == 0 {
		t.Fatalf("no fixture older than schema %d", schema)
	}
	return before
}

func TestUpgradeFromFixtures(t *testing.T) {
	for _, f := range fixtures(t) {
		t.Run(filepath.Base(f), func(t *testing.T) {
			if err := checkUpgrade(t, f); err != nil {
				t.Errorf("%v\nA migration must keep the data. "+
					"If a field of the store's API types was renamed or retyped instead, edit the fixtures' .json "+
					"to the new shape, keeping its values. A migration may drop only what it can't convert without "+
					"significant complexity: it edits them to what remains, and the release notes "+
					"say what it dropped.", err)
			}
		})
	}
}

// A review ended before the upgrade, when ending made it read-only, needs no migration: it reads as
// disconnected and takes operations like any other.
func TestUpgradedEndedReviewTakesOperations(t *testing.T) {
	ctx := context.Background()
	for _, f := range fixtures(t) {
		t.Run(filepath.Base(f), func(t *testing.T) {
			b, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "shit.db")
			if err := os.WriteFile(path, b, 0o600); err != nil {
				t.Fatal(err)
			}
			s := open(t, path, newClock())
			handles, err := column[string](ctx, s, `SELECT handle FROM reviews WHERE ended_at IS NOT NULL ORDER BY id LIMIT 1`)
			if err != nil || len(handles) != 1 {
				t.Fatalf("ended reviews %v, %v; want the fixture's", handles, err)
			}
			h := handles[0]
			threads, err := s.Threads(ctx, h, SharedDoc)
			if err != nil || len(threads) == 0 {
				t.Fatalf("threads %v, %v; want the fixture's", threads, err)
			}
			if _, err := s.AddComment(ctx, h, threads[0].ID, Owner, "Still there?"); err != nil {
				t.Errorf("AddComment = %v", err)
			}
			if connected, err := s.ConnectReview(ctx, h); err != nil || !connected {
				t.Errorf("ConnectReview = %v, %v; want connected", connected, err)
			}
		})
	}
}

// Every version recorded before versions had an author was read from the file. The fixtures' .json
// predate the field, so TestUpgradeFromFixtures doesn't compare it.
func TestUpgradedVersionsAreTheFiles(t *testing.T) {
	for _, f := range fixturesBefore(t, 10) { // 00010_doc_edits.sql

		t.Run(filepath.Base(f), func(t *testing.T) {
			c, err := upgradeFixture(t, f)
			if err != nil {
				t.Fatal(err)
			}
			n := 0
			for _, r := range c.Reviews {
				for _, d := range r.Docs {
					n++
					if d.Version.Author != FileAuthor {
						t.Errorf("review %s version %d: author %+v, want the file", r.Review.Handle, d.Version.Number, d.Version.Author)
					}
				}
				if len(r.Edits) != 0 {
					t.Errorf("review %s: edits %+v, want none", r.Review.Handle, r.Edits)
				}
			}
			if n == 0 {
				t.Error("no doc versions in the fixture")
			}
		})
	}
}

// Every version and thread from before a review held files is its shared doc's.
// The fixtures' .json predate the field, so TestUpgradeFromFixtures
// doesn't compare it.
func TestUpgradedVersionsAndThreadsAreTheSharedDocs(t *testing.T) {
	ctx := context.Background()
	for _, f := range fixturesBefore(t, 12) { // 00012_review_files.sql
		t.Run(filepath.Base(f), func(t *testing.T) {
			b, err := os.ReadFile(f)
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "shit.db")
			if err := os.WriteFile(path, b, 0o600); err != nil {
				t.Fatal(err)
			}
			s := open(t, path, newClock())
			c, err := readContent(ctx, s)
			if err != nil {
				t.Fatal(err)
			}
			var versions, threads int
			for _, r := range c.Reviews {
				versions += len(r.Docs)
				threads += len(r.Threads)
				for _, th := range r.Threads {
					if th.File != SharedDoc {
						t.Errorf("review %s thread %d: file %d, want the shared doc", r.Review.Handle, th.ID, th.File)
					}
				}
				if len(r.Files) != 0 {
					t.Errorf("review %s: other files %+v, want none", r.Review.Handle, r.Files)
				}
			}
			for table, read := range map[string]int{"doc_versions": versions, "threads": threads} {
				n, err := column[int](ctx, s, `SELECT count(*) FROM `+table)
				if err != nil {
					t.Fatal(err)
				}
				if n[0] == 0 || n[0] != read {
					t.Errorf("%s: %d rows, the shared docs' %d; want them all, and some", table, n[0], read)
				}
			}
		})
	}
}

// A thread resolved before the upgrade stays one the device can't resolve again once reopened.
func TestUpgradeMarksResolvedThreadsResolvedOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shit.db")
	old := openBefore(t, path, "00005_threads_resolved_once.sql")
	oldReview(t, old)
	execAll(t, old, `INSERT INTO threads (id, review_id, kind, anchor_version, anchor_start, anchor_end, anchor_quote, created_at, resolved_at, resolved_by)
		VALUES (1, 1, 'comment', 1, 0, 6, '# Spec', 1, 2, 'agent'), (2, 1, 'comment', 1, 0, 6, '# Spec', 1, NULL, NULL)`)
	old.Close()

	threads, err := open(t, path, newClock()).Threads(context.Background(), "R", SharedDoc)
	if err != nil || len(threads) != 2 {
		t.Fatalf("threads %v, %v, want 2", threads, err)
	}
	for _, th := range threads {
		if resolved := !th.ResolvedAt.IsZero(); th.ResolvedOnce != resolved {
			t.Errorf("thread %d: resolved %v, ResolvedOnce %v", th.ID, resolved, th.ResolvedOnce)
		}
	}
}

// A placement detached before the upgrade has no point: where its passage was wasn't recorded then.
func TestUpgradeLeavesDetachedPlacementsWithoutAPoint(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shit.db")
	old := openBefore(t, path, "00006_placement_lost_at.sql")
	oldReview(t, old)
	execAll(t, old, `INSERT INTO threads (id, review_id, kind, anchor_version, anchor_start, anchor_end, anchor_quote, created_at)
		VALUES (1, 1, 'comment', 1, 0, 6, '# Spec', 1)`,
		`INSERT INTO thread_placements (thread_id, doc_version, state) VALUES (1, 2, 'detached')`)
	old.Close()

	ps, err := open(t, path, newClock()).Placements(context.Background(), "R", SharedDoc, 2)
	if err != nil || len(ps) != 1 || ps[0].State != Detached || ps[0].LostAt != nil {
		t.Errorf("placements %v, %v, want one detached without a point", ps, err)
	}
}

// openBefore opens the database at path with the binary's migrations before the one called name, so a
// test can write the data that migration finds. The caller closes it.
func openBefore(t *testing.T, path, name string) *Store {
	t.Helper()
	names, err := fs.Glob(migrations(), "*")
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(names, name) {
		t.Fatalf("no migration %s", name)
	}
	before := fstest.MapFS{}
	for _, n := range names {
		if n >= name {
			continue
		}
		b, err := fs.ReadFile(migrations(), n)
		if err != nil {
			t.Fatal(err)
		}
		before[n] = &fstest.MapFile{Data: b}
	}
	s, err := Open(context.Background(), path, WithClock(newClock().Now), withMigrations(before))
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// oldReview writes review 1, handle R, in the columns every schema has, for a store opened with
// openBefore, whose schema the store's API may not write.
func oldReview(t *testing.T, s *Store) {
	t.Helper()
	execAll(t, s, `INSERT INTO reviews (id, handle, root_dir, doc_path, agent_connection, created_at, last_used_at)
		VALUES (1, 'R', '/work', 'docs/spec.md', 'conn-1', 1, 1)`)
}

func execAll(t *testing.T, s *Store, stmts ...string) {
	t.Helper()
	for _, q := range stmts {
		if _, err := s.db.ExecContext(context.Background(), q); err != nil {
			t.Fatal(err)
		}
	}
}

// A review shared before reviews carried a session label has none, and no session lists it.
func TestUpgradeLeavesReviewsUnlabelled(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "shit.db")
	old := openBefore(t, path, "00009_review_session_label.sql")
	oldReview(t, old)
	old.Close()

	s := open(t, path, newClock())
	if r, err := s.Review(ctx, "R"); err != nil || r.SessionLabel != "" {
		t.Errorf("Review = %+v, %v; want no label", r, err)
	}
	if hs, err := s.OpenReviewsOfSession(ctx, "conn-1"); err != nil || len(hs) != 0 {
		t.Errorf("OpenReviewsOfSession = %v, %v; want none", hs, err)
	}
}

// The upgrade that changed ThreadUpdated's shape drops the stored events, so a device that resumes across
// it gets a snapshot rather than reading an event stored before as the new shape.
func TestUpgradeDropsEventsOfTheOldThreadUpdated(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "shit.db")
	old := openBefore(t, path, "00008_drop_review_events.sql")
	oldReview(t, old)
	execAll(t, old, `INSERT INTO review_events (review_id, revision, payload) VALUES (1, 1, 'a'), (1, 2, 'b')`,
		`UPDATE reviews SET revision = 2 WHERE id = 1`)
	old.Close()

	r := Review{Handle: "R"}
	s := open(t, path, newClock())
	for since := range int64(2) {
		if evs, ok, err := s.ReviewEventsSince(ctx, r.Handle, since); err != nil || ok {
			t.Errorf("events since %d after the upgrade = %v %v %v, want missing", since, evs, ok, err)
		}
	}
	if evs, ok, err := s.ReviewEventsSince(ctx, r.Handle, 2); err != nil || !ok || len(evs) != 0 {
		t.Errorf("events since the current revision = %v %v %v, want none, all there", evs, ok, err)
	}
	appendEvent(t, s, r.Handle, "c")
	if evs, ok, err := s.ReviewEventsSince(ctx, r.Handle, 2); err != nil || !ok || len(evs) != 1 || string(evs[0].Payload) != "c" {
		t.Errorf("events since 2 after a new one = %v %v %v, want c", evs, ok, err)
	}
}

// TestUpgradeCatchesBadMigrations shows that a narrowing change whose migration doesn't fix the rows,
// or a migration that loses rows, breaks the upgrade test.
func TestUpgradeCatchesBadMigrations(t *testing.T) {
	for _, tc := range []struct {
		name, migration string
	}{
		{"closed set loses a value", `
CREATE TABLE comments_new (
    id           INTEGER PRIMARY KEY,
    thread_id    INTEGER NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
    author       TEXT    NOT NULL CHECK (author IN ('owner')),
    body         TEXT    NOT NULL,
    created_at   INTEGER NOT NULL,
    picked_up_at INTEGER
);
INSERT INTO comments_new SELECT * FROM comments;
DROP TABLE comments;
ALTER TABLE comments_new RENAME TO comments;`},
		{"placement states narrowed", `
CREATE TABLE thread_placements_new (
    thread_id   INTEGER NOT NULL REFERENCES threads (id) ON DELETE CASCADE,
    doc_version INTEGER NOT NULL,
    range_start INTEGER,
    range_end   INTEGER,
    state       TEXT    NOT NULL CHECK (state IN ('moved', 'detached')),
    PRIMARY KEY (thread_id, doc_version),
    CHECK ((range_start IS NULL) = (state = 'detached')),
    CHECK ((range_start IS NULL) = (range_end IS NULL))
);
INSERT INTO thread_placements_new SELECT * FROM thread_placements;
DROP TABLE thread_placements;
ALTER TABLE thread_placements_new RENAME TO thread_placements;`},
		{"column becomes NOT NULL", `
CREATE TABLE paired_browsers_new (
    id           TEXT    PRIMARY KEY,
    static_key   BLOB    NOT NULL UNIQUE,
    description  TEXT    NOT NULL,
    paired_at    INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
);
INSERT INTO paired_browsers_new SELECT * FROM paired_browsers;
DROP TABLE paired_browsers;
ALTER TABLE paired_browsers_new RENAME TO paired_browsers;`},
		{"rows dropped", `DELETE FROM comments WHERE author = 'agent';`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			m := migrationsWith(t, "99999_bad.sql", "-- +goose Up\n"+tc.migration+"\n")
			for _, f := range fixtures(t) {
				if err := checkUpgrade(t, f, withMigrations(m)); err == nil {
					t.Errorf("%s upgraded intact", filepath.Base(f))
				} else {
					t.Logf("%s: %v", filepath.Base(f), err)
				}
			}
		})
	}
}

// seedFixture fills s through its API with representative rows: in every table, with each value of every
// closed set (a CHECK ... IN), and with each optional value both set and unset where a review or a
// browser can have either. A value no row has slips past the upgrade test when a migration narrows the
// set, and a release's fixture keeps that gap for good.
func seedFixture(t *testing.T, s *Store, clock *fakeClock) {
	t.Helper()
	ctx := context.Background()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	tick := func() { clock.Advance(time.Minute) }

	must(s.SetInstanceKeyRef(ctx, instanceKeyFile))
	var (
		keys    [2][]byte
		devices [2]DeviceRef
	)
	for i, desc := range []string{"Firefox on Linux", "Safari on iPhone"} {
		k, err := ecdh.P256().GenerateKey(rand.Reader)
		must(err)
		keys[i] = k.PublicKey().Bytes()
		b, err := s.PairBrowser(ctx, keys[i], desc)
		must(err)
		devices[i] = DeviceRef{ID: b.ID, Description: b.Description}
		if i == 0 {
			tick()
			must(s.MarkBrowserSeen(ctx, b.ID))
			push, err := ecdh.P256().GenerateKey(rand.Reader)
			must(err)
			must(s.SetPushSubscription(ctx, PushSubscription{
				Browser: b.ID, Endpoint: "https://fcm.googleapis.com/fcm/send/abc", P256DH: push.PublicKey().Bytes(), Auth: make([]byte, 16),
			}))
		}
		tick()
	}

	// An open review, with a doc in three versions, two open threads and a resolved one, placed in each
	// PlacementState.
	open, err := s.CreateReview(ctx, NewReview{RootDir: "/work", DocPath: "docs/spec.md", AgentConnection: "conn-1", SessionLabel: "session-1"})
	must(err)
	tick()
	_, _, err = s.RecordDocVersion(ctx, open.Handle, SharedDoc, []byte("# Spec\n\nUse **Redis** for the cache.\n"), FileAuthor)
	must(err)
	tick()
	th, err := s.CreateThread(ctx, open.Handle, SharedDoc, Anchor{Version: 1, Start: 12, End: 21, Quote: "**Redis**"}, Owner, "Why not memcached?")
	must(err)
	tick()
	_, err = s.MarkPickedUp(ctx, open.Handle, []int64{th.Comments[0].ID})
	must(err)
	_, err = s.AddComment(ctx, open.Handle, th.ID, Agent, "Redis also holds the queues.")
	must(err)
	tick()
	gone, err := s.CreateThread(ctx, open.Handle, SharedDoc, Anchor{Version: 1, Start: 0, End: 6, Quote: "# Spec"}, Owner, "A better title?")
	must(err)
	tick()
	_, err = s.ResolveThread(ctx, open.Handle, gone.ID, Agent)
	must(err)
	tick()
	cache, err := s.CreateThread(ctx, open.Handle, SharedDoc, Anchor{Version: 1, Start: 26, End: 35, Quote: "the cache"}, Owner, "Only the cache?")
	must(err)
	tick()
	// A render problem two devices reported, the first report picked up, resolved by the device that
	// reported it.
	diagram, err := s.CreateRenderProblem(ctx, open.Handle, SharedDoc, Anchor{Version: 1, Start: 8, End: 35, Quote: "Use **Redis** for the cache"}, devices[0], "Mermaid couldn't draw this diagram: Parse error")
	must(err)
	tick()
	_, err = s.MarkPickedUp(ctx, open.Handle, []int64{diagram.Comments[0].ID})
	must(err)
	_, err = s.AddReport(ctx, open.Handle, diagram.ID, devices[1], "Mermaid couldn't draw this diagram.")
	must(err)
	tick()
	_, err = s.ResolveThread(ctx, open.Handle, diagram.ID, Device)
	must(err)
	tick()
	_, _, err = s.RecordDocVersion(ctx, open.Handle, SharedDoc, []byte("# Cache\n\nWe use **Redis** for the cache and the queues.\n"), FileAuthor)
	must(err)
	must(s.SetPlacement(ctx, open.Handle, Placement{ThreadID: th.ID, Version: 2, Start: 16, End: 25, State: Moved}))
	must(s.SetPlacement(ctx, open.Handle, Placement{ThreadID: gone.ID, Version: 2, State: Detached}))
	must(s.SetPlacement(ctx, open.Handle, Placement{ThreadID: cache.ID, Version: 2, Start: 30, End: 39, State: Unchanged}))
	tick()
	_, _, err = s.RecordDocVersion(ctx, open.Handle, SharedDoc, []byte("# Cache\n\nWe use **Redis 7** for the queues.\n"), FileAuthor)
	must(err)
	must(s.SetPlacement(ctx, open.Handle, Placement{ThreadID: th.ID, Version: 3, Start: 16, End: 27, State: Edited}))
	must(s.SetPlacement(ctx, open.Handle, Placement{ThreadID: cache.ID, Version: 3, Start: 32, End: 42, State: Rewritten}))
	// Detached without a point in version 2, with one in version 3.
	lostAt := int64(9)
	must(s.SetPlacement(ctx, open.Handle, Placement{ThreadID: gone.ID, Version: 3, State: Detached, LostAt: &lostAt}))
	// The owner's edits of the paragraph, versions 4 to 6: the first picked up by the agent, the second
	// told about, the third neither.
	for i, para := range []string{"We use **Redis 7** for the queues only.", "We use **Redis 7** for the job queues only.", "We use **Valkey** for the job queues only."} {
		tick()
		v, _, err := s.RecordDocVersion(ctx, open.Handle, SharedDoc, []byte("# Cache\n\n"+para+"\n"), OwnerAuthor(devices[i%2]))
		must(err)
		e, err := s.RecordDocEdit(ctx, open.Handle, NewDocEdit{Before: v.Number - 1, After: v.Number, Start: 9, End: 9 + int64(len(para)), NewBytes: int64(len(para))})
		must(err)
		switch i {
		case 0:
			_, err = s.MarkDocEditsPickedUp(ctx, open.Handle, []int64{e.ID})
		case 1:
			_, err = s.MarkDocEditsTold(ctx, open.Handle)
		}
		must(err)
	}
	// Passages made on version 5, then in each PlacementState in version 6, detached without a point and
	// with one.
	passage := func(file int64, a Anchor, at Position) {
		t.Helper()
		p, err := s.CreatePassage(ctx, open.Handle, file, a)
		must(err)
		must(s.SetPassagePosition(ctx, open.Handle, p.ID, at))
	}
	passage(SharedDoc, Anchor{Version: 5, Start: 0, End: 7, Quote: "# Cache"}, Position{Version: 6, Start: 0, End: 7, State: Unchanged})
	passage(SharedDoc, Anchor{Version: 5, Start: 9, End: 51, Quote: "We use **Redis 7** for the job queues only."}, Position{Version: 6, Start: 9, End: 50, State: Edited})
	passage(SharedDoc, Anchor{Version: 5, Start: 16, End: 27, Quote: "**Redis 7**"}, Position{Version: 6, Start: 16, End: 26, State: Rewritten})
	passage(SharedDoc, Anchor{Version: 5, Start: 32, End: 46, Quote: "the job queues"}, Position{Version: 6, Start: 31, End: 45, State: Moved})
	passage(SharedDoc, Anchor{Version: 5, Start: 18, End: 25, Quote: "Redis 7"}, Position{Version: 6, State: Detached})
	passage(SharedDoc, Anchor{Version: 5, Start: 24, End: 25, Quote: "7"}, Position{Version: 6, State: Detached, LostAt: &lostAt})
	// Two edit conflicts on the paragraph: one the agent picked up and resolved, one waiting for it.
	tick()
	merged, err := s.CreateEditConflict(ctx, open.Handle, SharedDoc, Anchor{Version: 6, Start: 9, End: 50, Quote: "We use **Valkey** for the job queues only."},
		ConflictTexts{Base: "We use **Redis 7** for the queues only.", Mine: "We use **KeyDB** for the queues only.", Theirs: "We use **Valkey** for the job queues only."})
	must(err)
	_, err = s.MarkConflictsPickedUp(ctx, open.Handle, []int64{merged.ID})
	must(err)
	_, err = s.ResolveThread(ctx, open.Handle, merged.ID, Agent)
	must(err)
	tick()
	_, err = s.CreateEditConflict(ctx, open.Handle, SharedDoc, Anchor{Version: 6, Start: 16, End: 26, Quote: "**Valkey**"},
		ConflictTexts{Base: "**Redis 7**", Mine: "**Redis 8**", Theirs: "**Valkey**"})
	must(err)
	// Two files the owner opened: one in two versions, numbered after the shared doc's, with a thread
	// placed in both; one that can't be read, with none.
	tick()
	plan, err := s.AddReviewFile(ctx, open.Handle, "docs/plan.md", "/work/docs/plan.md", 50)
	must(err)
	_, _, err = s.RecordDocVersion(ctx, open.Handle, plan.Ordinal, []byte("# Plan\n\nShip the cache.\n"), FileAuthor)
	must(err)
	tick()
	step, err := s.CreateThread(ctx, open.Handle, plan.Ordinal, Anchor{Version: 7, Start: 8, End: 22, Quote: "Ship the cache"}, Owner, "When?")
	must(err)
	must(s.SetPlacement(ctx, open.Handle, Placement{ThreadID: step.ID, Version: 7, Start: 8, End: 22, State: Unchanged}))
	tick()
	_, _, err = s.RecordDocVersion(ctx, open.Handle, plan.Ordinal, []byte("# Plan\n\nShip the cache today.\n"), FileAuthor)
	must(err)
	must(s.SetPlacement(ctx, open.Handle, Placement{ThreadID: step.ID, Version: 8, Start: 8, End: 22, State: Unchanged}))
	passage(plan.Ordinal, Anchor{Version: 7, Start: 8, End: 22, Quote: "Ship the cache"}, Position{Version: 8, Start: 8, End: 22, State: Unchanged})
	notes, err := s.AddReviewFile(ctx, open.Handle, "~/notes/cache.md", "/home/owner/notes/cache.md", 50)
	must(err)
	_, err = s.SetDocUnavailable(ctx, open.Handle, notes.Ordinal, "~/notes/cache.md was deleted")
	must(err)
	for _, p := range []string{"event 1", "event 2"} {
		_, err = s.AppendReviewEvent(ctx, open.Handle, []byte(p))
		must(err)
	}
	_, err = s.SetListening(ctx, open.Handle, true)
	must(err)
	_, err = s.SetAgentWarning(ctx, "conn-1", "Restart Claude Code to use shit v0.2.0.")
	must(err)
	_, err = s.SetDocUnavailable(ctx, open.Handle, SharedDoc, "docs/spec.md was deleted")
	must(err)
	tick()

	// An ended review, its thread resolved by the owner.
	ended, err := s.CreateReview(ctx, NewReview{RootDir: "/other", DocPath: "README.md", AgentConnection: "conn-2"})
	must(err)
	_, _, err = s.RecordDocVersion(ctx, ended.Handle, SharedDoc, []byte("# Readme\n"), FileAuthor)
	must(err)
	tick()
	th, err = s.CreateThread(ctx, ended.Handle, SharedDoc, Anchor{Version: 1, Start: 2, End: 8, Quote: "Readme"}, Owner, "Rename it?")
	must(err)
	tick()
	_, err = s.ResolveThread(ctx, ended.Handle, th.ID, Owner)
	must(err)
	tick()
	_, err = s.EndReview(ctx, ended.Handle)
	must(err)
	tick()

	must(s.AddOutboundDelivery(ctx, keys[0], "out-1", []byte("message 1")))
	must(s.AddOutboundDelivery(ctx, keys[0], "out-2", []byte("message 2")))
	must(s.AddOutboundDelivery(ctx, keys[1], "out-3", []byte("message 3")))
	for i, reply := range [][]byte{[]byte("reply 1"), nil} {
		_, _, err = s.HandleDelivery(ctx, keys[i], fmt.Sprintf("in-%d", i+1), func(context.Context) ([]byte, error) { return reply, nil })
		must(err)
	}

	// The open review is shared, with a guest in each standing, the one who is in having sent commands; the
	// ended one isn't.
	_, err = s.AddShare(ctx, open.Handle, make([]byte, 32), make([]byte, 16))
	must(err)
	for i, standing := range []GuestStanding{GuestWaiting, GuestIn, GuestDenied} {
		tick()
		k, err := ecdh.P256().GenerateKey(rand.Reader)
		must(err)
		key := k.PublicKey().Bytes()
		g, err := s.AddGuest(ctx, open.Handle, key, "Ana", fmt.Sprintf("000%d", i))
		must(err)
		if standing == GuestWaiting {
			continue
		}
		tick()
		_, err = s.SetGuestStanding(ctx, g.ID, standing)
		must(err)
		if standing == GuestIn {
			_, err = s.LetInAlways(ctx, key, "Ana")
			must(err)
			// Its comments wait, or were sent to the agent either way, the first of those picked up; one is of a
			// guest who is gone.
			tick()
			from := GuestRef{ID: g.ID, Name: "Ana B."}
			th, err := s.CreateGuestThread(ctx, open.Handle, SharedDoc, Anchor{Version: 6, Start: 0, End: 7, Quote: "# Cache"}, from, "Which cache?")
			must(err)
			for _, by := range []SentBy{SentByOwner, SentOnArrival} {
				tick()
				c, err := s.AddGuestComment(ctx, open.Handle, th.ID, from, "Sent by "+string(by))
				must(err)
				execAll(t, s, fmt.Sprintf(`UPDATE comments SET sent_at = created_at + 1000, sent_by = '%s' WHERE id = %d`, by, c.ID))
				if by == SentByOwner {
					_, err = s.MarkPickedUp(ctx, open.Handle, []int64{c.ID})
					must(err)
				}
			}
			gone, err := ecdh.P256().GenerateKey(rand.Reader)
			must(err)
			left, err := s.AddGuest(ctx, open.Handle, gone.PublicKey().Bytes(), "Bo", "0009")
			must(err)
			_, err = s.AddGuestComment(ctx, open.Handle, th.ID, GuestRef{ID: left.ID, Name: "Bo"}, "Bye.")
			must(err)
			_, err = s.EndGuest(ctx, left.StaticKey, open.Handle)
			must(err)
			for i, reply := range [][]byte{[]byte("reply 1"), nil} {
				_, _, err = s.HandleGuestDelivery(ctx, key, fmt.Sprintf("guest-%d", i+1), func(context.Context) ([]byte, error) { return reply, nil })
				must(err)
			}
		}
	}
}

// writeFixture writes a fixture database at path from the current schema, failing if a table has no
// rows: a table seedFixture doesn't fill yet.
func writeFixture(t *testing.T, path string) {
	t.Helper()
	clock := newClock()
	s := open(t, filepath.Join(t.TempDir(), "shit.db"), clock)
	seedFixture(t, s, clock)
	ctx := context.Background()
	tables, err := column[string](ctx, s, `SELECT name FROM sqlite_master WHERE type = 'table'`)
	if err != nil {
		t.Fatal(err)
	}
	for _, table := range tables {
		var n int
		if err := s.db.QueryRowContext(ctx, `SELECT count(*) FROM "`+table+`"`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n == 0 {
			t.Errorf("table %s has no rows: seedFixture must fill it", table)
		}
	}
	if t.Failed() {
		t.FailNow()
	}
	// One file, without the WAL beside it.
	if _, err := s.db.ExecContext(ctx, `VACUUM INTO ?`, path); err != nil {
		t.Fatal(err)
	}
}

// TestFixtureSeedFillsEveryTable keeps the seed representative as tables are added, before a release
// needs its fixture.
func TestFixtureSeedFillsEveryTable(t *testing.T) {
	writeFixture(t, filepath.Join(t.TempDir(), "fixture.db"))
}

// TestWriteStoreFixture writes the fixture of the version SHIT_STORE_FIXTURE names.
func TestWriteStoreFixture(t *testing.T) {
	version := os.Getenv("SHIT_STORE_FIXTURE")
	if version == "" {
		t.Skip("writes only with SHIT_STORE_FIXTURE set to a version")
	}
	db := filepath.Join(fixtureDir, version+".db")
	if _, err := os.Stat(db); !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("%s exists (%v): a release's fixture database never changes", db, err)
	}
	if err := os.MkdirAll(fixtureDir, 0o755); err != nil {
		t.Fatal(err)
	}
	writeFixture(t, db)
	c, err := upgradeFixture(t, db)
	if err != nil {
		os.Remove(db)
		t.Fatal(err)
	}
	b, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		os.Remove(db)
		t.Fatal(err)
	}
	if err := os.WriteFile(strings.TrimSuffix(db, ".db")+".json", append(b, '\n'), 0o644); err != nil {
		os.Remove(db)
		t.Fatal(err)
	}
}
