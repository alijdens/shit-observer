package store

import (
	"context"
	"errors"
	"slices"
	"testing"
)

func addFile(t *testing.T, s *Store, handle, path string) int64 {
	t.Helper()
	f, err := s.AddReviewFile(context.Background(), handle, path, "/real/"+path, 50)
	if err != nil {
		t.Fatal(err)
	}
	return f.Ordinal
}

func recordFileVersion(t *testing.T, s *Store, handle string, file int64, content string) DocVersion {
	t.Helper()
	v, _, err := s.RecordDocVersion(context.Background(), handle, file, []byte(content), FileAuthor)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestReviewFiles(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	if plan, notes := addFile(t, s, r.Handle, "docs/plan.md"), addFile(t, s, r.Handle, "~/notes.md"); plan != 1 || notes != 2 {
		t.Errorf("ordinals %d, %d; want 1, 2", plan, notes)
	}
	if again := addFile(t, s, r.Handle, "docs/plan.md"); again != 1 {
		t.Errorf("adding a file again = ordinal %d, want 1", again)
	}
	if shared := addFile(t, s, r.Handle, r.DocPath); shared != SharedDoc {
		t.Errorf("adding the shared doc = ordinal %d, want the shared doc", shared)
	}
	if first := addFile(t, s, other.Handle, "docs/plan.md"); first != 1 {
		t.Errorf("another review's first file = ordinal %d, want 1", first)
	}
	if _, err := s.SetDocUnavailable(ctx, r.Handle, 2, "~/notes.md was deleted"); err != nil {
		t.Fatal(err)
	}
	got, err := s.ReviewFiles(ctx, r.Handle)
	want := []ReviewFile{
		{SharedDoc, "docs/spec.md", "", ""},
		{1, "docs/plan.md", "", "/real/docs/plan.md"},
		{2, "~/notes.md", "~/notes.md was deleted", "/real/~/notes.md"},
	}
	if err != nil || !slices.Equal(got, want) {
		t.Errorf("ReviewFiles = %+v, %v; want %+v", got, err, want)
	}
	if again, err := s.Review(ctx, r.Handle); err != nil || again.DocUnavailable != "" {
		t.Errorf("shared doc unavailable %q, %v; want readable", again.DocUnavailable, err)
	}
	if _, err := s.AddReviewFile(ctx, "unknown", "a.md", "/a.md", 50); !errors.Is(err, ErrNotFound) {
		t.Errorf("AddReviewFile on an unknown review = %v, want ErrNotFound", err)
	}
	if _, err := s.SetDocUnavailable(ctx, r.Handle, 3, "gone"); !errors.Is(err, ErrNotFound) {
		t.Errorf("SetDocUnavailable on a file the review doesn't hold = %v, want ErrNotFound", err)
	}
}

// A file keeps the real path it joined with, and one that joined without (before the store kept it) takes
// the next it opens with.
func TestReviewFileRealPath(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	for _, c := range []struct{ real, want string }{{"", ""}, {"/a/plan.md", "/a/plan.md"}, {"/b/plan.md", "/a/plan.md"}} {
		if f, err := s.AddReviewFile(ctx, r.Handle, "docs/plan.md", c.real, 50); err != nil || f.RealPath != c.want {
			t.Errorf("adding the plan with real path %q = %q, %v; want %q", c.real, f.RealPath, err, c.want)
		}
	}
	if rfs, err := s.ReviewFiles(ctx, r.Handle); err != nil || rfs[1].RealPath != "/a/plan.md" {
		t.Errorf("ReviewFiles = %+v, %v; want the plan at /a/plan.md", rfs, err)
	}
}

// A review holding as many files as it may besides the shared doc adds no other, and still returns the
// ones it holds.
func TestReviewFileLimit(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	add := func(handle, path string) (ReviewFile, error) {
		return s.AddReviewFile(ctx, handle, path, "/real/"+path, 2)
	}
	for _, p := range []string{"a.md", "b.md"} {
		if _, err := add(r.Handle, p); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := add(r.Handle, "c.md"); !errors.Is(err, ErrReviewFull) {
		t.Errorf("adding a third file = %v, want ErrReviewFull", err)
	}
	for _, c := range []struct {
		path string
		want int64
	}{{"b.md", 2}, {r.DocPath, SharedDoc}} {
		if f, err := add(r.Handle, c.path); err != nil || f.Ordinal != c.want {
			t.Errorf("adding %s again = %+v, %v; want ordinal %d", c.path, f, err, c.want)
		}
	}
	if f, err := add(other.Handle, "c.md"); err != nil || f.Ordinal != 1 {
		t.Errorf("another review's first file = %+v, %v; want ordinal 1", f, err)
	}
	if rfs, err := s.ReviewFiles(ctx, r.Handle); err != nil || len(rfs) != 3 {
		t.Errorf("ReviewFiles = %+v, %v; want the shared doc, a.md and b.md", rfs, err)
	}
}

// Versions are numbered per review, and each belongs to one file.
func TestVersionsOfFiles(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	plan := addFile(t, s, r.Handle, "docs/plan.md")
	recordFileVersion(t, s, r.Handle, SharedDoc, "# Spec\n")
	// The shared doc's content is new to the plan.
	if v := recordFileVersion(t, s, r.Handle, plan, "# Spec\n"); v.Number != 2 {
		t.Errorf("the plan's first version = %d, want 2", v.Number)
	}
	if v := recordFileVersion(t, s, r.Handle, SharedDoc, "# Spec 2\n"); v.Number != 3 {
		t.Errorf("the shared doc's second version = %d, want 3", v.Number)
	}
	if v, isNew, err := s.RecordDocVersion(ctx, r.Handle, plan, []byte("# Spec\n"), FileAuthor); err != nil || isNew || v.Number != 2 {
		t.Errorf("recording the plan's latest again = %d, new %v, %v; want 2, not new", v.Number, isNew, err)
	}
	recordFileVersion(t, s, r.Handle, plan, "# Plan\n")

	for file, want := range map[int64][]int64{SharedDoc: {1, 3}, plan: {2, 4}} {
		vs, err := s.DocVersions(ctx, r.Handle, file)
		var got []int64
		for _, v := range vs {
			got = append(got, v.Number)
		}
		if err != nil || !slices.Equal(got, want) {
			t.Errorf("file %d: versions %v, %v; want %v", file, got, err, want)
		}
		if latest, err := s.LatestDocVersion(ctx, r.Handle, file); err != nil || latest.Number != want[1] {
			t.Errorf("file %d: latest %d, %v; want %d", file, latest.Number, err, want[1])
		}
		if prev, err := s.PreviousDocVersion(ctx, r.Handle, file, want[1]); err != nil || prev != want[0] {
			t.Errorf("file %d: before %d, %d, %v; want %d", file, want[1], prev, err, want[0])
		}
		if prev, err := s.PreviousDocVersion(ctx, r.Handle, file, want[0]); err != nil || prev != 0 {
			t.Errorf("file %d: before its first, %d, %v; want 0", file, prev, err)
		}
	}
	if v, err := s.DocVersion(ctx, r.Handle, plan, 4); err != nil || string(v.Content) != "# Plan\n" {
		t.Errorf("the plan's version 4 = %q, %v", v.Content, err)
	}
	if _, err := s.DocVersion(ctx, r.Handle, SharedDoc, 4); !errors.Is(err, ErrNotFound) {
		t.Errorf("the plan's version as the shared doc's = %v, want ErrNotFound", err)
	}
	if _, _, err := s.RecordDocVersion(ctx, r.Handle, 2, []byte("x"), FileAuthor); !errors.Is(err, ErrNotFound) {
		t.Errorf("a version of a file the review doesn't hold = %v, want ErrNotFound", err)
	}
}

func TestThreadsOfFiles(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r := createReview(t, s)
	plan := addFile(t, s, r.Handle, "docs/plan.md")
	recordFileVersion(t, s, r.Handle, SharedDoc, "# Spec\n")
	recordFileVersion(t, s, r.Handle, plan, "# Plan\n")
	recordFileVersion(t, s, r.Handle, SharedDoc, "# Spec 2\n")
	shared, err := s.CreateThread(ctx, r.Handle, SharedDoc, Anchor{Version: 1, Start: 2, End: 6, Quote: "Spec"}, Owner, "a")
	if err != nil {
		t.Fatal(err)
	}
	onPlan, err := s.CreateThread(ctx, r.Handle, plan, Anchor{Version: 2, Start: 2, End: 6, Quote: "Plan"}, Owner, "b")
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range []Placement{
		{ThreadID: shared.ID, Version: 1, Start: 2, End: 6, State: Unchanged},
		{ThreadID: onPlan.ID, Version: 2, Start: 2, End: 6, State: Unchanged},
		{ThreadID: shared.ID, Version: 3, Start: 2, End: 6, State: Unchanged},
	} {
		if err := s.SetPlacement(ctx, r.Handle, p); err != nil {
			t.Fatal(err)
		}
	}

	for file, want := range map[int64]Thread{SharedDoc: shared, plan: onPlan} {
		ths, err := s.Threads(ctx, r.Handle, file)
		if err != nil || len(ths) != 1 || ths[0].ID != want.ID || ths[0].File != file || len(ths[0].Comments) != 1 || ths[0].Comments[0].ID != want.Comments[0].ID {
			t.Errorf("file %d: threads %+v, %v; want thread %d with its comment", file, ths, err, want.ID)
		}
		last, err := s.LastPlacements(ctx, r.Handle, file, 4)
		if err != nil || len(last) != 1 || last[0].ThreadID != want.ID {
			t.Errorf("file %d: last placements %+v, %v; want thread %d's", file, last, err, want.ID)
		}
	}
	// Version 2 is the plan's: the shared doc's threads have no placement in it.
	if ps, err := s.Placements(ctx, r.Handle, SharedDoc, 2); err != nil || len(ps) != 0 {
		t.Errorf("shared doc placements in the plan's version = %+v, %v; want none", ps, err)
	}
	if ps, err := s.Placements(ctx, r.Handle, plan, 2); err != nil || len(ps) != 1 || ps[0].ThreadID != onPlan.ID {
		t.Errorf("plan placements in version 2 = %+v, %v; want thread %d's", ps, err, onPlan.ID)
	}
	if th, err := s.Thread(ctx, r.Handle, onPlan.ID); err != nil || th.File != plan {
		t.Errorf("Thread = file %d, %v; want %d", th.File, err, plan)
	}
	if _, err := s.CreateThread(ctx, r.Handle, 2, Anchor{Version: 2, Quote: "x"}, Owner, "c"); !errors.Is(err, ErrNotFound) {
		t.Errorf("a thread on a file the review doesn't hold = %v, want ErrNotFound", err)
	}

	// What bounds the review, and what its agent picks up, counts every file.
	content, err := s.ReviewContent(ctx, r.Handle)
	if err != nil || content.Threads != 2 {
		t.Errorf("ReviewContent threads = %d, %v; want 2", content.Threads, err)
	}
	pending, err := s.CommentsNotPickedUp(ctx, r.Handle)
	if err != nil || !slices.Equal(commentIDs(pending), []int64{shared.Comments[0].ID, onPlan.Comments[0].ID}) {
		t.Errorf("comments not picked up = %+v, %v; want both files'", pending, err)
	}
}
