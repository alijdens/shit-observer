package store

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"
)

func recordVersion(t *testing.T, s *Store, handle, content string) (DocVersion, bool) {
	t.Helper()
	v, isNew, err := s.RecordDocVersion(context.Background(), handle, SharedDoc, []byte(content), FileAuthor)
	if err != nil {
		t.Fatal(err)
	}
	return v, isNew
}

func TestRecordDocVersion(t *testing.T) {
	ctx := context.Background()
	path := filepath.Join(t.TempDir(), "shit.db")
	clock := newClock()
	s := open(t, path, clock)
	r := createReview(t, s)

	steps := []struct {
		content string
		want    int64
		isNew   bool
	}{
		{"# A", 1, true},
		{"# A", 1, false},
		{"# B", 2, true},
		// Back to an earlier content: a new version, whose content is stored once.
		{"# A", 3, true},
	}
	for _, st := range steps {
		clock.Advance(time.Minute)
		v, isNew := recordVersion(t, s, r.Handle, st.content)
		if v.Number != st.want || isNew != st.isNew || string(v.Content) != st.content {
			t.Fatalf("recording %q = version %d new %v %q, want version %d new %v", st.content, v.Number, isNew, v.Content, st.want, st.isNew)
		}
	}
	var contents int
	if err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM doc_contents").Scan(&contents); err != nil {
		t.Fatal(err)
	}
	if contents != 2 {
		t.Errorf("stored contents = %d, want 2", contents)
	}

	list, err := s.DocVersions(ctx, r.Handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 3 || list[0].Hash != list[2].Hash || list[0].Hash == list[1].Hash || list[2].Content != nil {
		t.Fatalf("versions = %+v, want 3 without content, the first and last of the same hash", list)
	}
	if sum := sha256.Sum256([]byte("# A")); list[0].Hash != hex.EncodeToString(sum[:]) {
		t.Errorf("hash %q, want the content's SHA-256 in hex", list[0].Hash)
	}
	// Recorded in the third step.
	if !list[1].RecordedAt.Equal(newClock().now.Add(3 * time.Minute)) {
		t.Errorf("version 2 recorded at %v, want the clock's time then", list[1].RecordedAt)
	}

	// Numbers go on from the stored versions after a restart, so they never repeat.
	s.Close()
	s = open(t, path, clock)
	if v, _ := recordVersion(t, s, r.Handle, "# C"); v.Number != 4 {
		t.Errorf("version after reopening = %d, want 4", v.Number)
	}
	for n, want := range map[int64]string{2: "# B", 3: "# A", 4: "# C"} {
		v, err := s.DocVersion(ctx, r.Handle, SharedDoc, n)
		if err != nil || string(v.Content) != want || v.Number != n {
			t.Errorf("DocVersion(%d) = %+v, %v; want %q", n, v, err, want)
		}
	}
	if latest, err := s.LatestDocVersion(ctx, r.Handle, SharedDoc); err != nil || latest.Number != 4 || string(latest.Content) != "# C" {
		t.Errorf("LatestDocVersion = %+v, %v; want version 4", latest, err)
	}
	if _, err := s.DocVersion(ctx, r.Handle, SharedDoc, 5); !errors.Is(err, ErrNotFound) {
		t.Errorf("DocVersion of an unknown version = %v, want ErrNotFound", err)
	}
	if _, err := s.LatestDocVersion(ctx, createReview(t, s).Handle, SharedDoc); !errors.Is(err, ErrNotFound) {
		t.Errorf("LatestDocVersion without versions = %v, want ErrNotFound", err)
	}
}

func TestEndedReviewRecordsDocChanges(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	recordVersion(t, s, r.Handle, "# A")
	if _, err := s.EndReview(ctx, r.Handle); err != nil {
		t.Fatal(err)
	}
	if v, isNew, err := s.RecordDocVersion(ctx, r.Handle, SharedDoc, []byte("# B"), FileAuthor); err != nil || !isNew || v.Number != 2 {
		t.Errorf("RecordDocVersion = %+v, %v, %v; want new version 2", v, isNew, err)
	}
	if changed, err := s.SetDocUnavailable(ctx, r.Handle, SharedDoc, "gone"); err != nil || !changed {
		t.Errorf("SetDocUnavailable = %v, %v; want changed", changed, err)
	}
}

func TestSetDocUnavailable(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	for _, st := range []struct {
		reason  string
		changed bool
	}{
		{"", false},
		{"docs/spec.md: missing", true},
		{"docs/spec.md: missing", false},
		{"docs/spec.md: too large", true},
		{"", true},
	} {
		changed, err := s.SetDocUnavailable(ctx, r.Handle, SharedDoc, st.reason)
		if err != nil || changed != st.changed {
			t.Fatalf("SetDocUnavailable(%q) = %v, %v; want changed %v", st.reason, changed, err, st.changed)
		}
		if got, err := s.Review(ctx, r.Handle); err != nil || got.DocUnavailable != st.reason {
			t.Fatalf("review's DocUnavailable = %q, %v; want %q", got.DocUnavailable, err, st.reason)
		}
	}
}

func TestListening(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	a, b, c := createReview(t, s), createReview(t, s), createReview(t, s)
	for _, st := range []struct {
		handle             string
		listening, changed bool
	}{
		{a.Handle, false, false},
		{a.Handle, true, true},
		{a.Handle, true, false},
		{b.Handle, true, true},
		{c.Handle, true, true},
		{c.Handle, false, true},
	} {
		changed, err := s.SetListening(ctx, st.handle, st.listening)
		if err != nil || changed != st.changed {
			t.Fatalf("SetListening(%v) = %v, %v; want changed %v", st.listening, changed, err, st.changed)
		}
	}
	if got, _ := s.Review(ctx, a.Handle); !got.Listening {
		t.Error("review not listening")
	}
	cleared, err := s.ClearListening(ctx)
	slices.Sort(cleared)
	want := []string{a.Handle, b.Handle}
	slices.Sort(want)
	if err != nil || !slices.Equal(cleared, want) {
		t.Errorf("ClearListening = %v, %v; want %v", cleared, err, want)
	}
	if got, _ := s.Review(ctx, a.Handle); got.Listening {
		t.Error("review still listening")
	}
}

func appendEvent(t *testing.T, s *Store, handle, payload string) int64 {
	t.Helper()
	rev, err := s.AppendReviewEvent(context.Background(), handle, []byte(payload))
	if err != nil {
		t.Fatal(err)
	}
	return rev
}

func TestReviewEvents(t *testing.T) {
	ctx := context.Background()
	clock := newClock()
	s, err := Open(ctx, filepath.Join(t.TempDir(), "shit.db"), WithClock(clock.Now), WithKeptReviewEvents(3))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	r, other := createReview(t, s), createReview(t, s)
	appendEvent(t, s, other.Handle, "other")
	for i, p := range []string{"a", "b", "c"} {
		if rev := appendEvent(t, s, r.Handle, p); rev != int64(i+1) {
			t.Fatalf("revision of event %d = %d, want %d", i+1, rev, i+1)
		}
	}
	since := func(rev int64) ([]string, bool) {
		t.Helper()
		evs, ok, err := s.ReviewEventsSince(ctx, r.Handle, rev)
		if err != nil {
			t.Fatal(err)
		}
		var out []string
		for i, e := range evs {
			if e.Revision != rev+int64(i)+1 {
				t.Fatalf("event %d has revision %d, want %d", i, e.Revision, rev+int64(i)+1)
			}
			out = append(out, string(e.Payload))
		}
		return out, ok
	}
	if got, ok := since(0); !ok || !slices.Equal(got, []string{"a", "b", "c"}) {
		t.Errorf("events since 0 = %v %v, want a b c", got, ok)
	}
	if got, ok := since(3); !ok || len(got) != 0 {
		t.Errorf("events since the current revision = %v %v, want none, all there", got, ok)
	}
	if _, ok := since(4); ok {
		t.Error("events since a revision past the review's are all there")
	}

	// Only the last 3 are kept.
	appendEvent(t, s, r.Handle, "d")
	if _, ok := since(0); ok {
		t.Error("events since 0 all there after the first was dropped")
	}
	if got, ok := since(1); !ok || !slices.Equal(got, []string{"b", "c", "d"}) {
		t.Errorf("events since 1 = %v %v, want b c d", got, ok)
	}
	if got, _ := s.Review(ctx, r.Handle); got.Revision != 4 {
		t.Errorf("review's revision = %d, want 4", got.Revision)
	}
}

func TestDeleteUnusedReviewsReportsThem(t *testing.T) {
	ctx := context.Background()
	clock := newClock()
	var deleted []DeletedReview
	s, err := Open(ctx, filepath.Join(t.TempDir(), "shit.db"), WithClock(clock.Now), WithReviewsDeleted(func(d []DeletedReview) {
		deleted = append(deleted, d...)
	}))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	old := createReview(t, s)
	appendEvent(t, s, old.Handle, "a")
	appendEvent(t, s, old.Handle, "b")
	recordVersion(t, s, old.Handle, "# A")
	shareWith := func(handle, guest string) {
		t.Helper()
		if _, err := s.AddShare(ctx, handle, []byte("secret"), []byte("of "+guest)); err != nil {
			t.Fatal(err)
		}
		if _, err := s.AddGuest(ctx, handle, []byte(guest), "Ana", "1234"); err != nil {
			t.Fatal(err)
		}
	}
	shareWith(old.Handle, "guest")
	clock.Advance(UnusedReviewLifetime + time.Millisecond)
	shareWith(createReview(t, s).Handle, "of the one kept")
	if _, err := s.DeleteUnusedReviews(ctx); err != nil {
		t.Fatal(err)
	}
	if want := []DeletedReview{{Handle: old.Handle, Revision: 2, Guests: [][]byte{[]byte("guest")}}}; !reflect.DeepEqual(deleted, want) {
		t.Errorf("reported %+v, want %+v", deleted, want)
	}
	for _, table := range []string{"review_events", "doc_versions", "doc_contents"} {
		var n int
		if err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM "+table).Scan(&n); err != nil {
			t.Fatal(err)
		}
		if n != 0 {
			t.Errorf("%s rows left = %d, want 0", table, n)
		}
	}
}
