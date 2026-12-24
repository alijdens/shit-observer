package store

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"
)

var phone = DeviceRef{ID: "dev-1", Description: "Chrome on Android"}

func ownerVersion(t *testing.T, s *Store, handle, content string) DocVersion {
	t.Helper()
	v, isNew, err := s.RecordDocVersion(context.Background(), handle, SharedDoc, []byte(content), OwnerAuthor(phone))
	if err != nil || !isNew {
		t.Fatalf("RecordDocVersion(%q) = %+v, %v, %v; want a new version", content, v, isNew, err)
	}
	return v
}

// recordEdit records the owner's edit that made content from the latest version, over the whole doc.
func recordEdit(t *testing.T, s *Store, handle, content string) DocEdit {
	t.Helper()
	v := ownerVersion(t, s, handle, content)
	e, err := s.RecordDocEdit(context.Background(), handle, NewDocEdit{Before: v.Number - 1, After: v.Number, Start: 0, End: int64(len(content)), NewBytes: int64(len(content))})
	if err != nil {
		t.Fatal(err)
	}
	return e
}

func editIDs(es []DocEdit) []int64 {
	ids := make([]int64, len(es))
	for i, e := range es {
		ids[i] = e.ID
	}
	return ids
}

func TestVersionAuthors(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	r := createReview(t, s)
	recordVersion(t, s, r.Handle, "# A")
	clock.Advance(time.Minute)
	ownerVersion(t, s, r.Handle, "# B")

	// The same content again is the latest version, still the owner's, whoever records it.
	if v, isNew, err := s.RecordDocVersion(ctx, r.Handle, SharedDoc, []byte("# B"), FileAuthor); err != nil || isNew || v.Number != 2 || v.Author != OwnerAuthor(phone) {
		t.Errorf("recording the latest content again = %+v, %v, %v; want version 2, the owner's", v, isNew, err)
	}
	// A file version keeps no device, whatever it is given.
	if v, _, err := s.RecordDocVersion(ctx, r.Handle, SharedDoc, []byte("# C"), VersionAuthor{Kind: ByFile, Device: phone}); err != nil || v.Author != FileAuthor {
		t.Errorf("file version = %+v, %v; want the file's, without a device", v, err)
	}

	want := []VersionAuthor{FileAuthor, OwnerAuthor(phone), FileAuthor}
	list, err := s.DocVersions(ctx, r.Handle, SharedDoc)
	if err != nil || len(list) != len(want) {
		t.Fatalf("DocVersions = %+v, %v; want %d", list, err, len(want))
	}
	for i, v := range list {
		if v.Author != want[i] {
			t.Errorf("version %d listed by %+v, want %+v", v.Number, v.Author, want[i])
		}
		got, err := s.DocVersion(ctx, r.Handle, SharedDoc, v.Number)
		if err != nil || got.Author != want[i] {
			t.Errorf("DocVersion(%d) = %+v, %v; want by %+v", v.Number, got.Author, err, want[i])
		}
	}
	if latest, err := s.LatestDocVersion(ctx, r.Handle, SharedDoc); err != nil || latest.Author != FileAuthor {
		t.Errorf("LatestDocVersion = %+v, %v; want the file's", latest, err)
	}
}

// Recording an owner version and its edit joins the transaction ctx carries, as a command holding the
// recording lock does.
func TestRecordDocEditInTx(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	recordVersion(t, s, r.Handle, "# A")
	err := s.Tx(ctx, func(ctx context.Context) error {
		v, _, err := s.RecordDocVersion(ctx, r.Handle, SharedDoc, []byte("# B"), OwnerAuthor(phone))
		if err != nil {
			return err
		}
		_, err = s.RecordDocEdit(ctx, r.Handle, NewDocEdit{Before: 1, After: v.Number, Start: 2, End: 3, NewBytes: 1})
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	if es, err := s.DocEdits(ctx, r.Handle); err != nil || len(es) != 1 {
		t.Errorf("DocEdits = %+v, %v; want the edit", es, err)
	}

	// A failed transaction leaves neither.
	_ = s.Tx(ctx, func(ctx context.Context) error {
		if _, _, err := s.RecordDocVersion(ctx, r.Handle, SharedDoc, []byte("# C"), OwnerAuthor(phone)); err != nil {
			return err
		}
		if _, err := s.RecordDocEdit(ctx, r.Handle, NewDocEdit{Before: 2, After: 3, Start: 2, End: 3, NewBytes: 1}); err != nil {
			return err
		}
		return errors.New("failed")
	})
	if vs, _ := s.DocVersions(ctx, r.Handle, SharedDoc); len(vs) != 2 {
		t.Errorf("versions after a failed transaction = %d, want 2", len(vs))
	}
	if es, _ := s.DocEdits(ctx, r.Handle); len(es) != 1 {
		t.Errorf("edits after a failed transaction = %d, want 1", len(es))
	}
}

func TestRecordDocEdit(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	recordVersion(t, s, r.Handle, "# A")
	clock.Advance(time.Minute)
	v := ownerVersion(t, s, r.Handle, "# Bé")

	e, err := s.RecordDocEdit(ctx, r.Handle, NewDocEdit{Before: 1, After: 2, Start: 2, End: 4, NewBytes: 3})
	want := DocEdit{ID: e.ID, Before: 1, After: 2, Start: 2, End: 4, NewBytes: 3, Device: phone, SavedAt: v.RecordedAt}
	if err != nil || e != want {
		t.Fatalf("RecordDocEdit = %+v, %v; want %+v", e, err, want)
	}
	if es, err := s.DocEdits(ctx, r.Handle); err != nil || len(es) != 1 || es[0] != want {
		t.Errorf("DocEdits = %+v, %v; want %+v", es, err, want)
	}

	recordVersion(t, s, r.Handle, "# C")
	// Version 4 is the owner's without an edit, so each case below is refused by its own check.
	ownerVersion(t, s, r.Handle, "# D")
	for name, tc := range map[string]struct {
		handle string
		edit   NewDocEdit
		notFnd bool
	}{
		"an unknown review":               {"unknown", NewDocEdit{Before: 1, After: 2}, true},
		"an unknown version":              {r.Handle, NewDocEdit{Before: 2, After: 5}, true},
		"another review's version":        {other.Handle, NewDocEdit{Before: 1, After: 2}, true},
		"a version the file made":         {r.Handle, NewDocEdit{Before: 2, After: 3}, false},
		"a version with an edit":          {r.Handle, NewDocEdit{Before: 1, After: 2}, false},
		"an unknown before version":       {r.Handle, NewDocEdit{Before: 0, After: 4}, false},
		"a before version not earlier":    {r.Handle, NewDocEdit{Before: 4, After: 4}, false},
		"a range ending before it starts": {r.Handle, NewDocEdit{Before: 3, After: 4, Start: 3, End: 2}, false},
	} {
		_, err := s.RecordDocEdit(ctx, tc.handle, tc.edit)
		if err == nil || errors.Is(err, ErrNotFound) != tc.notFnd {
			t.Errorf("an edit of %s = %v, want refused (not found: %v)", name, err, tc.notFnd)
		}
	}
	if es, _ := s.DocEdits(ctx, r.Handle); len(es) != 1 {
		t.Errorf("edits after the refused ones = %d, want 1", len(es))
	}
	if _, err := s.DocEdits(ctx, "unknown"); !errors.Is(err, ErrNotFound) {
		t.Errorf("DocEdits of an unknown review = %v, want ErrNotFound", err)
	}
}

func TestDocEditsWaitUntilPickedUp(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	recordVersion(t, s, r.Handle, "# A")
	recordVersion(t, s, other.Handle, "# A")
	a := recordEdit(t, s, r.Handle, "# B")
	b := recordEdit(t, s, r.Handle, "# C")
	elsewhere := recordEdit(t, s, other.Handle, "# B")

	unread, err := s.DocEditsNotPickedUp(ctx, r.Handle)
	if err != nil || !slices.Equal(editIDs(unread), []int64{a.ID, b.ID}) {
		t.Fatalf("DocEditsNotPickedUp = %+v, %v; want both edits", unread, err)
	}
	// Saved between the agent's read and its mark: it stays unread.
	c := recordEdit(t, s, r.Handle, "# D")
	clock.Advance(time.Minute)
	marked, err := s.MarkDocEditsPickedUp(ctx, r.Handle, append(editIDs(unread), elsewhere.ID, 999))
	if err != nil || !slices.Equal(marked, []int64{a.ID, b.ID}) {
		t.Errorf("MarkDocEditsPickedUp = %v, %v; want the read edits, not another review's or unknown ones", marked, err)
	}
	if marked, err := s.MarkDocEditsPickedUp(ctx, r.Handle, []int64{a.ID}); err != nil || len(marked) != 0 {
		t.Errorf("marking again = %v, %v; want none", marked, err)
	}
	if unread, err := s.DocEditsNotPickedUp(ctx, r.Handle); err != nil || !slices.Equal(editIDs(unread), []int64{c.ID}) {
		t.Errorf("DocEditsNotPickedUp after the mark = %+v, %v; want the later edit", unread, err)
	}
	if unread, err := s.DocEditsNotPickedUp(ctx, other.Handle); err != nil || !slices.Equal(editIDs(unread), []int64{elsewhere.ID}) {
		t.Errorf("the other review's unread edits = %+v, %v; want its own", unread, err)
	}
	all, err := s.DocEdits(ctx, r.Handle)
	if err != nil || len(all) != 3 || !all[0].PickedUpAt.Equal(clock.Now()) || !all[2].PickedUpAt.IsZero() {
		t.Errorf("DocEdits = %+v, %v; want all three, the first two picked up now", all, err)
	}
	if _, err := s.DocEditsNotPickedUp(ctx, "unknown"); !errors.Is(err, ErrNotFound) {
		t.Errorf("DocEditsNotPickedUp of an unknown review = %v, want ErrNotFound", err)
	}
	if _, err := s.MarkDocEditsPickedUp(ctx, "unknown", []int64{c.ID}); !errors.Is(err, ErrNotFound) {
		t.Errorf("MarkDocEditsPickedUp of an unknown review = %v, want ErrNotFound", err)
	}
}

// Tell the agent counts the edits the agent hasn't picked up and the owner hasn't told it about.
func TestDocEditsTold(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	recordVersion(t, s, r.Handle, "# A")
	recordVersion(t, s, other.Handle, "# A")
	untold := func(handle string) int64 {
		t.Helper()
		n, err := s.DocEditsUntold(ctx, handle)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	tell := func(handle string) int64 {
		t.Helper()
		n, err := s.MarkDocEditsTold(ctx, handle)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}

	if n := tell(r.Handle); n != 0 {
		t.Errorf("telling without edits marked %d, want 0", n)
	}
	picked := recordEdit(t, s, r.Handle, "# B")
	if _, err := s.MarkDocEditsPickedUp(ctx, r.Handle, []int64{picked.ID}); err != nil {
		t.Fatal(err)
	}
	a := recordEdit(t, s, r.Handle, "# C")
	recordEdit(t, s, r.Handle, "# D")
	recordEdit(t, s, other.Handle, "# B")
	if n := untold(r.Handle); n != 2 {
		t.Errorf("untold = %d, want 2: the picked-up edit doesn't count", n)
	}
	clock.Advance(time.Minute)
	if n := tell(r.Handle); n != 2 {
		t.Errorf("telling marked %d, want 2", n)
	}
	if n := tell(r.Handle); n != 0 {
		t.Errorf("telling again marked %d, want 0", n)
	}
	if n := untold(r.Handle); n != 0 {
		t.Errorf("untold after telling = %d, want 0", n)
	}
	if n := untold(other.Handle); n != 1 {
		t.Errorf("the other review's untold = %d, want 1", n)
	}
	recordEdit(t, s, r.Handle, "# E")
	if n := untold(r.Handle); n != 1 {
		t.Errorf("untold after a new edit = %d, want 1", n)
	}

	all, err := s.DocEdits(ctx, r.Handle)
	if err != nil || len(all) != 4 {
		t.Fatalf("DocEdits = %+v, %v", all, err)
	}
	if !all[0].ToldAt.IsZero() || !all[1].ToldAt.Equal(clock.Now()) || all[1].ID != a.ID || !all[3].ToldAt.IsZero() {
		t.Errorf("told at %v, %v, %v, %v; want only the second and third now", all[0].ToldAt, all[1].ToldAt, all[2].ToldAt, all[3].ToldAt)
	}
	// Told edits still wait for the agent.
	if unread, err := s.DocEditsNotPickedUp(ctx, r.Handle); err != nil || len(unread) != 3 {
		t.Errorf("DocEditsNotPickedUp = %+v, %v; want the 3 not picked up", unread, err)
	}
	if _, err := s.DocEditsUntold(ctx, "unknown"); !errors.Is(err, ErrNotFound) {
		t.Errorf("DocEditsUntold of an unknown review = %v, want ErrNotFound", err)
	}
	if _, err := s.MarkDocEditsTold(ctx, "unknown"); !errors.Is(err, ErrNotFound) {
		t.Errorf("MarkDocEditsTold of an unknown review = %v, want ErrNotFound", err)
	}
}

// The owner's versions' budget goes by what they take stored: each compressed content once, the file's
// versions not counted.
func TestOwnerVersionBytes(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	stored := func(content string) int64 {
		t.Helper()
		b, err := compress([]byte(content))
		if err != nil {
			t.Fatal(err)
		}
		return int64(len(b))
	}
	bytes := func(handle string) int64 {
		t.Helper()
		n, err := s.OwnerVersionBytes(ctx, handle)
		if err != nil {
			t.Fatal(err)
		}
		return n
	}

	recordVersion(t, s, r.Handle, "# File")
	if n := bytes(r.Handle); n != 0 {
		t.Errorf("without owner versions = %d, want 0", n)
	}
	ownerVersion(t, s, r.Handle, "# Owner")
	ownerVersion(t, s, r.Handle, "# Owner, again")
	// Back to an earlier content, stored once.
	ownerVersion(t, s, r.Handle, "# Owner")
	recordVersion(t, s, r.Handle, "# File, longer than the rest to tell it apart")
	ownerVersion(t, s, other.Handle, "# Elsewhere")
	if n, want := bytes(r.Handle), stored("# Owner")+stored("# Owner, again"); n != want {
		t.Errorf("OwnerVersionBytes = %d, want %d", n, want)
	}
	if _, err := s.OwnerVersionBytes(ctx, "unknown"); !errors.Is(err, ErrNotFound) {
		t.Errorf("OwnerVersionBytes of an unknown review = %v, want ErrNotFound", err)
	}
}

func TestDeleteReviewDeletesItsEdits(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	recordVersion(t, s, r.Handle, "# A")
	recordVersion(t, s, other.Handle, "# A")
	recordEdit(t, s, r.Handle, "# B")
	recordEdit(t, s, other.Handle, "# B")
	if err := s.DeleteReview(ctx, r.Handle); err != nil {
		t.Fatal(err)
	}
	var n int
	if err := s.db.QueryRowContext(ctx, "SELECT count(*) FROM doc_edits").Scan(&n); err != nil || n != 1 {
		t.Errorf("edits left = %d, %v; want the other review's", n, err)
	}
}
