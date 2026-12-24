package store

import (
	"context"
	"errors"
	"reflect"
	"testing"
)

func TestPassages(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	r, other := createReview(t, s), createReview(t, s)
	plan := addFile(t, s, r.Handle, "docs/plan.md")
	create := func(file int64, a Anchor) Passage {
		t.Helper()
		p, err := s.CreatePassage(ctx, r.Handle, file, a)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	a := create(SharedDoc, Anchor{Version: 1, Start: 2, End: 6, Quote: "Spec"})
	onPlan := create(plan, Anchor{Version: 2, Start: 2, End: 6, Quote: "Plan"})
	if onPlan.ID != a.ID+1 {
		t.Errorf("ids %d then %d, want them in sequence", a.ID, onPlan.ID)
	}

	lost := int64(3)
	first := Position{Version: 1, Start: 2, End: 6, State: Unchanged}
	moved := Position{Version: 3, Start: 9, End: 14, State: Edited}
	for _, step := range []struct {
		name     string
		at, last Position
	}{
		{"placed", moved, moved},
		{"detached with a point", Position{Version: 4, State: Detached, LostAt: &lost}, Position{Version: 3, Start: 9, End: 14}},
		{"detached without one", Position{Version: 5, State: Detached}, Position{Version: 3, Start: 9, End: 14}},
		{"placed again", Position{Version: 6, Start: 1, End: 5, State: Moved}, Position{Version: 6, Start: 1, End: 5, State: Moved}},
	} {
		if err := s.SetPassagePosition(ctx, r.Handle, a.ID, step.at); err != nil {
			t.Fatal(err)
		}
		want := Passage{ID: a.ID, File: SharedDoc, Quote: "Spec", Position: step.at, Last: step.last}
		if got, err := s.Passage(ctx, r.Handle, a.ID); err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %+v, %v; want %+v", step.name, got, err, want)
		}
	}
	// Each file lists its own.
	want := Passage{ID: onPlan.ID, File: plan, Quote: "Plan", Position: Position{Version: 2, Start: 2, End: 6, State: Unchanged}}
	want.Last = want.Position
	if ps, err := s.Passages(ctx, r.Handle, plan); err != nil || !reflect.DeepEqual(ps, []Passage{want}) {
		t.Errorf("the plan's passages %+v, %v; want %+v", ps, err, want)
	}

	// Another review, an unknown one and a file the review doesn't hold have none of it.
	for _, h := range []string{other.Handle, "unknown"} {
		if _, err := s.Passage(ctx, h, a.ID); !errors.Is(err, ErrNotFound) {
			t.Errorf("reading through review %q = %v, want ErrNotFound", h, err)
		}
		for _, at := range []Position{first, {Version: 7, State: Detached}} {
			if err := s.SetPassagePosition(ctx, h, a.ID, at); !errors.Is(err, ErrNotFound) {
				t.Errorf("placing through review %q = %v, want ErrNotFound", h, err)
			}
		}
	}
	if _, err := s.CreatePassage(ctx, r.Handle, 9, Anchor{Version: 1, End: 1, Quote: "x"}); !errors.Is(err, ErrNotFound) {
		t.Errorf("a passage of a file the review doesn't hold = %v, want ErrNotFound", err)
	}

	if err := s.DeleteReview(ctx, r.Handle); err != nil {
		t.Fatal(err)
	}
	if n, err := column[int](ctx, s, `SELECT count(*) FROM passages`); err != nil || n[0] != 0 {
		t.Errorf("passages after deleting the review: %v, %v; want none", n, err)
	}
}
