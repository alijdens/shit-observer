package reviews

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/placement"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// linked has the agent reply in thread with a link to the passage at r in a version of the thread's file.
func (h *harness) linked(t *testing.T, handle string, thread uint64, file, version int64, r [2]uint64) store.Passage {
	t.Helper()
	var p store.Passage
	err := h.svc.change(context.Background(), func(ctx context.Context, st *store.Store) (err error) {
		if p, err = h.svc.createPassage(ctx, st, handle, file, version, placement.Range{Start: int(r[0]), End: int(r[1])}); err != nil {
			return err
		}
		_, err = h.svc.AddComment(ctx, handle, int64(thread), store.Agent, fmt.Sprintf("See [this](shit:passage/%d).", p.ID), p)
		return err
	})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// passageAt is p as the devices get it, where at says a thread is.
func passageAt(p store.Passage, at *appv1.ThreadPlacement) *appv1.Passage {
	return &appv1.Passage{Id: uint64(p.ID), Version: at.GetVersion(), State: at.GetState(), Start: at.GetStart(), End: at.GetEnd(), LostAt: at.LostAt}
}

func wantPassages(t *testing.T, what string, got []*appv1.Passage, want ...*appv1.Passage) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: passages %v, want %v", what, got, want)
	}
	for i := range got {
		if !proto.Equal(got[i], want[i]) {
			t.Errorf("%s: passages %v, want %v", what, got, want)
		}
	}
}

// openedPassages are the passages an OpenFile answer carries.
func openedPassages(t *testing.T, res *appv1.Response) []*appv1.Passage {
	t.Helper()
	o := openedFile(t, res)
	return append(o.GetMarkdown().GetPassages(), o.GetText().GetPassages()...)
}

// A passage follows its text through each version of its file, and is where a thread on the same text is.
func TestPassagesFollowTheirText(t *testing.T) {
	const (
		intro = "Intro.\n\n"
		redis = "Use **Redis** for the cache.\n\n"
		tail  = "Keep it small.\n\nShip it.\n"
	)
	at := func(version uint64, state appv1.PlacementState, start, end uint64) *appv1.ThreadPlacement {
		return placementOf(0, version, state, [2]uint64{start, end})
	}
	// The versions after the first, "Use **Redis** for the cache." linked in it.
	steps := []struct {
		name, content string
		want          func(version uint64) *appv1.ThreadPlacement
	}{
		{"text before it", intro + redis + tail, func(v uint64) *appv1.ThreadPlacement { return at(v, unchanged, 8, 36) }},
		{"edited", intro + "Use **Redis** for the session cache.\n\n" + tail, func(v uint64) *appv1.ThreadPlacement { return at(v, edited, 8, 44) }},
		{"rewritten", intro + "Store sessions in Postgres.\n\n" + tail, func(v uint64) *appv1.ThreadPlacement { return at(v, rewritten, 8, 35) }},
		{"back as it was", intro + redis + tail, func(v uint64) *appv1.ThreadPlacement { return at(v, unchanged, 8, 36) }},
		{"removed", intro + tail, func(v uint64) *appv1.ThreadPlacement { return lostAt(0, v, 8) }},
		// The point follows the text after it, one version at a time.
		{"still removed", tail, func(v uint64) *appv1.ThreadPlacement { return lostAt(0, v, 0) }},
		{"found again", redis + tail, func(v uint64) *appv1.ThreadPlacement { return at(v, unchanged, 0, 28) }},
	}
	linkedAt := [2]uint64{0, 28}

	t.Run("on the shared doc", func(t *testing.T) {
		h := newHarness(t)
		sh := h.sharedAs(t, redis+tail)
		d := h.connect(t)
		d.snapshot(t, sh.Handle)
		th := d.createThread(t, "th", sh.Handle, &appv1.Anchor{Version: 1, Start: linkedAt[0], End: linkedAt[1], Quote: "Use **Redis** for the cache."}).GetThread()
		p := h.linked(t, sh.Handle, th, store.SharedDoc, 1, linkedAt)
		d.event(t, &appv1.CommentAdded{})
		for i, step := range steps {
			h.record(t, sh.Handle, step.content)
			var dc appv1.DocChanged
			d.event(t, &dc)
			want := step.want(uint64(i + 2))
			wantPassages(t, step.name, dc.GetVersion().GetPassages(), passageAt(p, want))
			want.Thread = th
			wantPlacements(t, step.name+", the thread", dc.GetVersion().GetPlacements(), want)
		}
	})

	t.Run("on another file", func(t *testing.T) {
		h := newHarness(t)
		h.write(t, "docs/plan.md", redis+tail)
		sh := h.share(t, "docs/spec.md")
		d := h.connect(t)
		d.snapshot(t, sh.Handle)
		opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
		d.event(t, &appv1.FileChanged{})
		res, _ := d.command(t, "th", "CreateFileThread", &appv1.CreateFileThreadRequest{
			Review: sh.Handle, Path: "docs/plan.md", Anchor: &appv1.Anchor{Version: 2, Quote: "Use **Redis** for the cache."}, Text: "Why?",
		})
		th := result(t, res, &appv1.CreateFileThreadResponse{}).GetThread()
		p := h.linked(t, sh.Handle, th, 1, 2, linkedAt)
		d.event(t, &appv1.CommentAdded{})
		for i, step := range steps {
			h.write(t, "docs/plan.md", step.content)
			h.settle(t)
			var fc appv1.FileChanged
			d.event(t, &fc)
			want := step.want(uint64(i + 3))
			wantPassages(t, step.name, fileChangedOf(t, &fc, "docs/plan.md").GetVersion().GetPassages(), passageAt(p, want))
			wantPassages(t, step.name+", opened", openedPassages(t, h.openFile(t, sh.Handle, "", "docs/plan.md")), passageAt(p, want))
			want.Thread = th
			wantPlacements(t, step.name+", the thread", fc.GetVersion().GetPlacements(), want)
		}
	})
}

// A passage made on an older version is where its text is now, and one whose text is gone by then is found
// again from the last version that had it.
func TestPassageOnAnOlderVersion(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	th := d.createThread(t, "th", sh.Handle, redisInV1).GetThread()
	r := [2]uint64{redisInV1.GetStart(), redisInV1.GetEnd()}

	h.record(t, sh.Handle, specV2)
	d.event(t, &appv1.DocChanged{})
	p := h.linked(t, sh.Handle, th, store.SharedDoc, 1, r)
	var added appv1.CommentAdded
	d.event(t, &added)
	wantPassages(t, "moved down since", added.GetPassages(), passageAt(p, placementOf(0, 2, unchanged, redisInV2)))

	h.record(t, sh.Handle, "# Spec 🙂\n")
	d.event(t, &appv1.DocChanged{})
	gone := h.linked(t, sh.Handle, th, store.SharedDoc, 1, r)
	d.event(t, &added)
	wantPassages(t, "gone since", added.GetPassages(), passageAt(gone, lostAt(0, 3, 10)))
	if want := (store.Position{Version: 2, Start: int64(redisInV2[0]), End: int64(redisInV2[1])}); gone.Last != want {
		t.Errorf("gone since: last placed at %+v, want %+v", gone.Last, want)
	}

	h.record(t, sh.Handle, specV1)
	var dc appv1.DocChanged
	d.event(t, &dc)
	back := placementOf(0, 4, unchanged, r)
	wantPassages(t, "back", dc.GetVersion().GetPassages(), passageAt(p, back), passageAt(gone, back))
}

// A device gets every passage of the review, each with its file, whichever way it learns of the file.
func TestDevicesGetPassages(t *testing.T) {
	h := newHarness(t)
	h.write(t, "docs/plan.md", planV1)
	h.write(t, "main.go", "package main\n")
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	since := d.snapshot(t, sh.Handle).GetRevision()
	opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
	d.event(t, &appv1.FileChanged{})
	opened(t, h.openFile(t, sh.Handle, "", "main.go"))
	d.event(t, &appv1.FileChanged{})
	const plan, code = 1, 2

	// open starts a thread as the agent, whose first comment links the passage at r.
	open := func(file, version int64, r [2]uint64) (th Thread, p store.Passage) {
		t.Helper()
		err := h.svc.change(context.Background(), func(ctx context.Context, st *store.Store) (err error) {
			if p, err = h.svc.createPassage(ctx, st, sh.Handle, file, version, placement.Range{Start: int(r[0]), End: int(r[1])}); err != nil {
				return err
			}
			v, err := st.DocVersion(ctx, sh.Handle, file, version)
			if err != nil {
				return err
			}
			a := store.Anchor{Version: version, Start: int64(r[0]), End: int64(r[1]), Quote: p.Quote}
			created, err := st.CreateThread(ctx, sh.Handle, file, a, store.Agent, "Look here.")
			if err != nil {
				return err
			}
			th, err = h.svc.placeNew(ctx, st, sh.Handle, created, a, string(v.Content), p)
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		return th, p
	}

	inSpec := [2]uint64{redisInV1.GetStart(), redisInV1.GetEnd()}
	specThread, first := open(store.SharedDoc, 1, inSpec)
	wantFirst := passageAt(first, placementOf(0, 1, unchanged, inSpec))
	var tc appv1.ThreadCreated
	d.event(t, &tc)
	wantPassages(t, "ThreadCreated", tc.GetPassages(), wantFirst)

	_, onPlan := open(plan, 2, redisInPlan)
	wantOnPlan := passageAt(onPlan, placementOf(0, 2, unchanged, redisInPlan))
	var ftc appv1.FileThreadCreated
	d.event(t, &ftc)
	wantPassages(t, "FileThreadCreated", ftc.GetPassages(), wantOnPlan)

	heading := [2]uint64{0, 9}
	second := h.linked(t, sh.Handle, uint64(specThread.ID), store.SharedDoc, 1, heading)
	wantSecond := passageAt(second, placementOf(0, 1, unchanged, heading))
	var added appv1.CommentAdded
	d.event(t, &added)
	wantPassages(t, "CommentAdded", added.GetPassages(), wantSecond)

	_, onCode := open(code, 3, [2]uint64{8, 12})
	wantOnCode := passageAt(onCode, placementOf(0, 3, unchanged, [2]uint64{8, 12}))
	d.event(t, &ftc)

	snap := h.connect(t).snapshot(t, sh.Handle)
	wantPassages(t, "snapshot's doc", snap.GetDoc().GetPassages(), wantFirst, wantSecond)
	wantPassages(t, "snapshot's plan", snap.GetFiles()[0].GetPassages(), wantOnPlan)
	wantPassages(t, "snapshot's code", snap.GetFiles()[1].GetPassages(), wantOnCode)
	for link, want := range map[string][]*appv1.Passage{"docs/plan.md": {wantOnPlan}, "main.go": {wantOnCode}, "docs/spec.md": {wantFirst, wantSecond}} {
		wantPassages(t, "opening "+link, openedPassages(t, h.openFile(t, sh.Handle, "", link)), want...)
	}

	// A resuming device gets them where they are now, with the folded change that follows their comments.
	h.record(t, sh.Handle, specV2)
	d.event(t, &appv1.DocChanged{})
	evs := h.connect(t).subscribe(t, sh.Handle, &since).GetEvents().GetEvents()
	var dc appv1.DocChanged
	if len(evs) == 0 || evs[len(evs)-1].GetPayload().UnmarshalTo(&dc) != nil {
		t.Fatalf("resumed events %v, want the DocChanged last", evs)
	}
	now := []*appv1.Passage{passageAt(first, placementOf(0, 4, unchanged, redisInV2)), passageAt(second, placementOf(0, 4, unchanged, heading))}
	wantPassages(t, "folded DocChanged", dc.GetVersion().GetPassages(), now...)

	// Only the latest version has them.
	for v, want := range map[uint64][]*appv1.Passage{1: nil, 4: now} {
		got := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: v}), &appv1.GetDocVersionResponse{}).GetVersion()
		wantPassages(t, fmt.Sprintf("GetDocVersion %d", v), got.GetPassages(), want...)
	}
}

func TestPassagesBelongToTheirReview(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	a, b := h.sharedAs(t, specV1), h.sharedAs(t, specV1)
	d := h.connect(t)
	r := [2]uint64{redisInV1.GetStart(), redisInV1.GetEnd()}
	inA := h.linked(t, a.Handle, d.createThread(t, "a", a.Handle, redisInV1).GetThread(), store.SharedDoc, 1, r)
	inB := h.linked(t, b.Handle, d.createThread(t, "b", b.Handle, redisInV1).GetThread(), store.SharedDoc, 1, r)
	if inB.ID != inA.ID+1 {
		t.Errorf("ids %d then %d in another review, want them in sequence", inA.ID, inB.ID)
	}
	if p, err := h.st.Passage(ctx, a.Handle, inA.ID); err != nil || p.ID != inA.ID || p.Quote != "**Redis**" {
		t.Errorf("the passage in its review = %+v, %v; want it", p, err)
	}
	if _, err := h.st.Passage(ctx, b.Handle, inA.ID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the passage in another review = %v, want ErrNotFound", err)
	}

	if _, err := h.svc.AgentThreads(ctx, a.Handle, 0); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.Finish(ctx, a.Handle, false); err != nil {
		t.Fatal(err)
	}
	if _, err := h.st.Passage(ctx, a.Handle, inA.ID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the passage of a finished review = %v, want ErrNotFound", err)
	}
	if _, err := h.st.Passage(ctx, b.Handle, inB.ID); err != nil {
		t.Errorf("the other review's passage = %v, want it kept", err)
	}
}

func TestPassageRefusals(t *testing.T) {
	h := newHarness(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.sharedAs(t, specV1)
	opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
	for _, tt := range []struct {
		name    string
		version int64
		r       placement.Range
	}{
		{"another file's version", 2, placement.Range{Start: 12, End: 21}},
		{"an empty range", 1, placement.Range{Start: 15, End: 15}},
		{"a range past the text", 1, placement.Range{Start: 15, End: 1000}},
	} {
		err := h.svc.change(context.Background(), func(ctx context.Context, st *store.Store) error {
			_, err := h.svc.createPassage(ctx, st, sh.Handle, store.SharedDoc, tt.version, tt.r)
			return err
		})
		if !errors.As(err, new(*Refusal)) {
			t.Errorf("%s: %v, want a refusal", tt.name, err)
		}
	}
	if ps, err := h.st.Passages(context.Background(), sh.Handle, store.SharedDoc); err != nil || len(ps) != 0 {
		t.Errorf("passages after the refusals %v, %v; want none", ps, err)
	}
}
