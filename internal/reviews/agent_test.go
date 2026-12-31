package reviews

import (
	"context"
	"errors"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

type waitResult struct {
	n      int
	edits  []AgentEdit
	access []AccessRequest
	err    error
}

// startWait runs Wait on the review until it returns or cancel is called.
func (h *harness) startWait(handle string) (cancel func(), done <-chan waitResult) {
	ctx, cancel := context.WithCancel(context.Background())
	out := make(chan waitResult, 1)
	go func() {
		w, err := h.svc.Wait(ctx, handle)
		out <- waitResult{w.Comments, w.Edits, w.Access, err}
	}()
	return cancel, out
}

func waited(t *testing.T, done <-chan waitResult) waitResult {
	t.Helper()
	select {
	case r := <-done:
		return r
	case <-time.After(waitTimeout):
		t.Fatal("Wait didn't return")
		return waitResult{}
	}
}

// listening takes in the device's next event, which must be ListeningChanged to want, unless evs, the
// events that came with a command, hold it.
func (d *device) listening(t *testing.T, evs []*appv1.Event, want bool) {
	t.Helper()
	var l appv1.ListeningChanged
	for _, ev := range evs {
		if ev.GetPayload().UnmarshalTo(&l) == nil {
			if l.GetListening() != want {
				t.Fatalf("ListeningChanged %v, want listening %v", &l, want)
			}
			return
		}
	}
	if d.event(t, &l); l.GetListening() != want {
		t.Fatalf("ListeningChanged %v, want listening %v", &l, want)
	}
}

func TestWaitReturnsOnceACommentArrives(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	_, done := h.startWait(sh.Handle)
	d.listening(t, nil, true)
	res, evs := d.command(t, "th", "CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: redisInV1, Text: "Why?"})
	result(t, res, &appv1.CreateThreadResponse{})
	if r := waited(t, done); r.err != nil || r.n != 1 {
		t.Fatalf("Wait = %d, %v; want 1 comment", r.n, r.err)
	}
	if len(evs) == 0 || evs[0].GetPayload().MessageIs(&appv1.ListeningChanged{}) {
		t.Fatalf("events %v, want ThreadCreated first", evs)
	}
	d.listening(t, evs[1:], false)

	// The comment isn't picked up yet: the next wait returns at once, without listening.
	if w, err := h.svc.Wait(context.Background(), sh.Handle); err != nil || w.Comments != 1 {
		t.Fatalf("Wait = %d, %v; want 1 comment at once", w.Comments, err)
	}
	if _, err := h.svc.AgentThreads(context.Background(), sh.Handle, 0); err != nil {
		t.Fatal(err)
	}
	d.event(t, &appv1.CommentPickedUp{})
	d.noEvent(t)
}

// AgentListening is what the owner sees: listening while a wait is pending.
func TestAgentListening(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	want := func(wantListening bool) {
		t.Helper()
		listening, err := h.svc.AgentListening(ctx, sh.Handle)
		if err != nil || listening != wantListening {
			t.Fatalf("AgentListening = %v, %v; want %v", listening, err, wantListening)
		}
	}
	want(false)
	cancel, done := h.startWait(sh.Handle)
	h.waitListening(t)
	want(true)
	cancel()
	waited(t, done)
	want(false)
	if _, err := h.svc.AgentListening(ctx, "r_unknown"); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("AgentListening of an unknown review: %v, want store.ErrNotFound", err)
	}
}

// A wait ends when its harness kills it, and several may wait on one review: the review listens while
// any of them waits.
func TestWaitListensWhileAnyWaits(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	cancel1, done1 := h.startWait(sh.Handle)
	d.listening(t, nil, true)
	h.waitListening(t)
	cancel2, done2 := h.startWait(sh.Handle)
	h.waitListening(t)
	cancel1()
	if r := waited(t, done1); !errors.Is(r.err, context.Canceled) {
		t.Fatalf("canceled Wait = %v, want context.Canceled", r.err)
	}
	d.noEvent(t)
	cancel2()
	waited(t, done2)
	d.listening(t, nil, false)
	if snap := h.connect(t).snapshot(t, sh.Handle); snap.GetListening() {
		t.Error("the review listens with no wait left")
	}
}

// waitListening waits until the next wait counts as listening.
func (h *harness) waitListening(t *testing.T) {
	t.Helper()
	select {
	case <-h.listened:
	case <-time.After(waitTimeout):
		t.Fatal("no wait listening")
	}
}

func TestWaitEnds(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	{
		sh := h.share(t, "docs/spec.md")
		d := h.connect(t)
		d.snapshot(t, sh.Handle)
		_, done := h.startWait(sh.Handle)
		d.listening(t, nil, true)
		h.waitListening(t)
		if err := h.svc.DeleteReview(ctx, sh.Handle); err != nil {
			t.Fatal(err)
		}
		if r := waited(t, done); !errors.Is(r.err, store.ErrNotFound) {
			t.Fatalf("Wait = %d, %v; want store.ErrNotFound", r.n, r.err)
		}
		if _, err := h.svc.Wait(ctx, sh.Handle); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("a new Wait = %v, want store.ErrNotFound", err)
		}
	}
	if _, err := h.svc.Wait(ctx, "unknown"); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("Wait on an unknown review = %v, want store.ErrNotFound", err)
	}

	sh := h.share(t, "docs/spec.md")
	_, done := h.startWait(sh.Handle)
	h.waitListening(t)
	h.svc.Stop()
	if r := waited(t, done); !errors.Is(r.err, ErrStopped) {
		t.Errorf("Wait when the service stops = %v, want ErrStopped", r.err)
	}
}

// Ending a review stops neither a pending wait nor the doc's watch: the owner sees the agent listening
// while the wait runs, then disconnected once it returns.
func TestEndingKeepsAPendingWait(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	_, done := h.startWait(sh.Handle)
	d.listening(t, nil, true)
	h.waitListening(t)

	if err := h.svc.EndReview(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	d.event(t, &appv1.ReviewEnded{})
	h.write(t, "docs/spec.md", specV2)
	h.settle(t)
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1, 2}) {
		t.Errorf("versions %v, want the edit after ending recorded", got)
	}
	d.event(t, &appv1.DocChanged{})
	if snap := h.connect(t).snapshot(t, sh.Handle); !snap.GetEnded() || !snap.GetListening() || !snap.GetStaysOpen() {
		t.Errorf("snapshot ended %v, listening %v, stays open %v; want all three", snap.GetEnded(), snap.GetListening(), snap.GetStaysOpen())
	}

	res, evs := d.command(t, "th", "CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 2, Quote: "the cache"}, Text: "Why?"})
	result(t, res, &appv1.CreateThreadResponse{})
	if r := waited(t, done); r.err != nil || r.n != 1 {
		t.Fatalf("Wait = %d, %v; want 1 comment", r.n, r.err)
	}
	d.listening(t, evs[1:], false)
	if snap := h.connect(t).snapshot(t, sh.Handle); !snap.GetEnded() || snap.GetListening() {
		t.Errorf("snapshot ended %v, listening %v; want disconnected", snap.GetEnded(), snap.GetListening())
	}
}

// Every agent operation but finishing takes an ended review up again, so a resumed session carries on
// in it; the review keeps its connection, whose end ends it again.
func TestAgentOperationsConnectAnEndedReview(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	for _, tt := range []struct {
		name string
		op   func(handle string, thread int64) error
	}{
		{"wait", func(handle string, _ int64) error { _, err := h.svc.Wait(ctx, handle); return err }},
		{"threads", func(handle string, _ int64) error { _, err := h.svc.AgentThreads(ctx, handle, 0); return err }},
		{"a thread", func(handle string, thread int64) error { _, err := h.svc.AgentThreads(ctx, handle, thread); return err }},
		{"comment", func(handle string, _ int64) error {
			_, _, err := h.svc.AgentComment(ctx, handle, "the cache", "x", 0)
			return err
		}},
		{"reply", func(handle string, thread int64) error {
			_, err := h.svc.AgentReply(ctx, handle, thread, "x")
			return err
		}},
		{"resolve", func(handle string, thread int64) error { _, err := h.svc.AgentResolve(ctx, handle, thread); return err }},
	} {
		t.Run(tt.name, func(t *testing.T) {
			sh := h.sharedAs(t, specV1)
			d := h.connect(t)
			d.snapshot(t, sh.Handle)
			// An owner comment, so the wait returns at once.
			th := d.createThread(t, "th", sh.Handle, redisInV1)
			if err := h.svc.EndReview(ctx, sh.Handle); err != nil {
				t.Fatal(err)
			}
			d.event(t, &appv1.ReviewEnded{})
			if err := tt.op(sh.Handle, int64(th.GetThread())); err != nil {
				t.Fatal(err)
			}
			d.event(t, &appv1.ReviewConnected{})
			r, err := h.st.Review(ctx, sh.Handle)
			if err != nil || r.Ended() || r.AgentConnection != "conn-1" {
				t.Errorf("review = %+v, %v; want connected, still of conn-1", r, err)
			}
			if snap := h.connect(t).snapshot(t, sh.Handle); snap.GetEnded() {
				t.Error("snapshot still ended")
			}
		})
	}
	if err := h.svc.connect(ctx, "unknown"); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("connecting an unknown review = %v, want store.ErrNotFound", err)
	}
}

// An owner comment on an ended review waits for an agent to read it.
func TestOwnerCommentOnAnEndedReviewWaitsForAnAgent(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	if err := h.svc.EndReview(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	th := d.createThread(t, "th", sh.Handle, redisInV1)
	snap := h.connect(t).snapshot(t, sh.Handle)
	if cs := snap.GetThreads()[0].GetComments(); len(cs) != 1 || cs[0].GetPickedUp() {
		t.Fatalf("comments %v, want the owner's, not picked up", cs)
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil || !read.New[int64(th.GetComment())] {
		t.Fatalf("AgentThreads = %+v, %v; want the owner's comment new", read, err)
	}
	d.event(t, &appv1.ReviewConnected{})
	d.event(t, &appv1.CommentPickedUp{})
}

func TestEndAgentReviews(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	share := func(conn string) string {
		sh, err := h.svc.Share(ctx, Share{WorkingDir: h.work, Path: "docs/spec.md", AgentConnection: conn})
		if err != nil {
			t.Fatal(err)
		}
		return sh.Handle
	}
	first, second, endedBefore, other := share("conn-1"), share("conn-1"), share("conn-1"), share("conn-2")
	if err := h.svc.EndReview(ctx, endedBefore); err != nil {
		t.Fatal(err)
	}
	if got, err := h.svc.AgentsWithOpenReviews(ctx); err != nil || !slices.Equal(got, []string{"conn-1", "conn-2"}) {
		t.Fatalf("AgentsWithOpenReviews = %q, %v; want both connections", got, err)
	}

	if err := h.svc.EndAgentReviews(ctx, "conn-1"); err != nil {
		t.Fatal(err)
	}
	for handle, want := range map[string]bool{first: true, second: true, endedBefore: true, other: false} {
		r, err := h.st.Review(ctx, handle)
		if err != nil || r.Ended() != want {
			t.Errorf("review of %s ended: %v (%v), want %v", r.AgentConnection, r.Ended(), err, want)
		}
	}
	if got, err := h.svc.AgentsWithOpenReviews(ctx); err != nil || !slices.Equal(got, []string{"conn-2"}) {
		t.Fatalf("AgentsWithOpenReviews = %q, %v; want conn-2 alone", got, err)
	}
	if err := h.svc.EndAgentReviews(ctx, "unknown"); err != nil {
		t.Errorf("EndAgentReviews of a connection without reviews = %v, want nil", err)
	}
}

// Ending a session's reviews ends those labelled with it, whichever connection shared them, each with
// its event, and no other session's.
func TestEndSessionReviews(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	share := func(conn, session string) string {
		sh, err := h.svc.Share(ctx, Share{WorkingDir: h.work, Path: "docs/spec.md", AgentConnection: conn, SessionLabel: session})
		if err != nil {
			t.Fatal(err)
		}
		return sh.Handle
	}
	first, second := share("conn-1", "s1"), share("conn-2", "s1")
	other, unlabelled := share("conn-1", "s2"), share("conn-1", "")
	d := h.connect(t)
	d.snapshot(t, first)

	if err := h.svc.EndSessionReviews(ctx, "s1"); err != nil {
		t.Fatal(err)
	}
	d.event(t, &appv1.ReviewEnded{})
	for handle, want := range map[string]bool{first: true, second: true, other: false, unlabelled: false} {
		r, err := h.st.Review(ctx, handle)
		if err != nil || r.Ended() != want {
			t.Errorf("review labelled %q ended: %v (%v), want %v", r.SessionLabel, r.Ended(), err, want)
		}
	}
	for _, session := range []string{"s1", "unknown", ""} {
		if err := h.svc.EndSessionReviews(ctx, session); err != nil {
			t.Errorf("EndSessionReviews(%q) with no open reviews = %v, want nil", session, err)
		}
	}
	if r, err := h.st.Review(ctx, unlabelled); err != nil || r.Ended() {
		t.Errorf("unlabelled review ended: %v (%v), want open after ending the empty session", r.Ended(), err)
	}
}

// While the agent waits, its edits become versions with no device open.
func TestWaitWatchesTheDoc(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	cancel, done := h.startWait(sh.Handle)
	h.waitListening(t)
	h.write(t, "docs/spec.md", "# Spec, edited")
	h.settle(t)
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1, 2}) {
		t.Errorf("versions %v, want the edit recorded", got)
	}
	cancel()
	waited(t, done)
	h.waitStopped(t, "after the wait")
}

func TestAgentThreads(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	first := d.createThread(t, "1", sh.Handle, redisInV1)
	second := d.createThread(t, "2", sh.Handle, &appv1.Anchor{Version: 1, Quote: "the cache"})
	h.clock.Advance(time.Hour)

	read, err := h.svc.AgentThreads(ctx, sh.Handle, int64(second.GetThread()))
	if err != nil {
		t.Fatal(err)
	}
	secondComment := int64(second.GetComment())
	if len(read.Threads) != 1 || read.Threads[0].ID != int64(second.GetThread()) || !read.New[secondComment] || len(read.New) != 1 || read.DocPath != "docs/spec.md" {
		t.Fatalf("AgentThreads(second) = %+v, want the second thread with its comment new", read)
	}
	var picked appv1.CommentPickedUp
	if d.event(t, &picked); !slices.Equal(picked.GetComments(), []uint64{uint64(secondComment)}) {
		t.Errorf("CommentPickedUp %v, want the second thread's comment", &picked)
	}
	if r, _ := h.st.Review(ctx, sh.Handle); !r.LastUsedAt.Equal(h.clock.Now()) {
		t.Errorf("last used %v, want now", r.LastUsedAt)
	}

	read, err = h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil {
		t.Fatal(err)
	}
	firstComment := int64(first.GetComment())
	if len(read.Threads) != 2 || !read.New[firstComment] || read.New[secondComment] {
		t.Fatalf("AgentThreads = %+v, want both threads, only the first one's comment new", read)
	}
	d.event(t, &appv1.CommentPickedUp{})

	if _, err := h.svc.AgentThreads(ctx, sh.Handle, 99); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("an unknown thread: %v, want store.ErrNotFound", err)
	}
	if _, err := h.svc.AgentThreads(ctx, "unknown", 0); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("an unknown review: %v, want store.ErrNotFound", err)
	}
}

// The agent reads where each thread is in the doc's latest version: its passage's lines, or the line of
// the point where a detached one was lost.
func TestAgentThreadLines(t *testing.T) {
	const (
		v1 = "# Redis\n\nUse Redis\nfor the cache.\n\nDrop this.\n\n- Redis\n"
		// "Drop this." removed: its thread is lost where "- Redis" starts, now on line 6.
		v2 = "# Redis\n\nUse Redis\nfor the cache.\n\n- Redis\n"
	)
	h := newHarness(t)
	sh := h.sharedAs(t, v1)
	d := h.connect(t)
	heading := d.createThread(t, "1", sh.Handle, &appv1.Anchor{Version: 1, Start: 2, End: 7, Quote: "Redis"}).GetThread()
	item := d.createThread(t, "2", sh.Handle, &appv1.Anchor{Version: 1, Start: 49, End: 54, Quote: "Redis"}).GetThread()
	across := d.createThread(t, "3", sh.Handle, &appv1.Anchor{Version: 1, Start: 13, End: 33, Quote: "Redis\nfor the cache."}).GetThread()
	lost := d.createThread(t, "4", sh.Handle, &appv1.Anchor{Version: 1, Start: 35, End: 45, Quote: "Drop this."}).GetThread()
	// Never placed, so detached with no point.
	never := h.neverPlaced(t, sh.Handle, 1, "nowhere")
	h.record(t, sh.Handle, v2)

	read, err := h.svc.AgentThreads(context.Background(), sh.Handle, 0)
	if err != nil {
		t.Fatal(err)
	}
	want := map[int64]Lines{int64(heading): {1, 1}, int64(item): {6, 6}, int64(across): {3, 4}, int64(lost): {6, 6}}
	if !maps.Equal(read.Lines, want) {
		t.Errorf("lines %v, want %v (none for thread %d)", read.Lines, want, never)
	}
}

func TestAgentReplyAndResolve(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	th := d.createThread(t, "th", sh.Handle, redisInV1)
	// Watched: the device's subscription would record the edit itself.
	d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle})
	h.waitStopped(t, "after unsubscribing")
	h.write(t, "docs/spec.md", specV2)
	h.clock.Advance(time.Hour)

	c, err := h.svc.AgentReply(ctx, sh.Handle, int64(th.GetThread()), "Moved it down.")
	if err != nil {
		t.Fatal(err)
	}
	if c.Author != store.Agent || c.Text != "Moved it down." {
		t.Errorf("reply %+v, want the agent's", c)
	}
	// The reply follows the edit it talks about.
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1, 2}) {
		t.Errorf("versions %v, want the edit recorded before the reply", got)
	}
	if r, _ := h.st.Review(ctx, sh.Handle); !r.LastUsedAt.Equal(h.clock.Now()) {
		t.Errorf("last used %v, want now", r.LastUsedAt)
	}

	h.write(t, "docs/spec.md", specV3)
	resolved, err := h.svc.AgentResolve(ctx, sh.Handle, int64(th.GetThread()))
	if err != nil || resolved.ResolvedBy != store.Agent {
		t.Fatalf("AgentResolve = %+v, %v; want resolved by the agent", resolved, err)
	}
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1, 2, 3}) {
		t.Errorf("versions %v, want the edit recorded before resolving", got)
	}

	if _, err := h.svc.AgentReply(ctx, sh.Handle, int64(th.GetThread()), ""); !errors.As(err, new(*Refusal)) {
		t.Errorf("an empty reply: %v, want a refusal", err)
	}
	if _, err := h.svc.AgentReply(ctx, sh.Handle, 99, "x"); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a reply in an unknown thread: %v, want store.ErrNotFound", err)
	}
}

func TestAgentOpensAThread(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	th, lines, err := h.svc.AgentComment(ctx, sh.Handle, "**Redis**", "Postgres instead? It's already deployed.", 0)
	if err != nil {
		t.Fatal(err)
	}
	if th.Kind != store.CommentThread || len(th.Comments) != 1 || th.Comments[0].Author != store.Agent || th.Comments[0].Text != "Postgres instead? It's already deployed." {
		t.Errorf("thread %+v, want a comment thread with the agent's first comment", th)
	}
	if want := (store.Anchor{Version: 1, Start: 15, End: 24, Quote: "**Redis**"}); th.Anchor != want {
		t.Errorf("anchor %+v, want %+v", th.Anchor, want)
	}
	if p := th.Placement; p == nil || *p != (store.Placement{ThreadID: th.ID, Version: 1, Start: 15, End: 24, State: store.Unchanged}) {
		t.Errorf("placement %+v, want unchanged on its passage", p)
	}
	if lines != (Lines{3, 3}) {
		t.Errorf("lines %v, want line 3", lines)
	}
	created := &appv1.ThreadCreated{}
	d.event(t, created)
	if !proto.Equal(created.GetThread(), threadMessage(th)) || created.GetThread().GetComments()[0].GetAuthor() != appv1.Author_AUTHOR_AGENT {
		t.Errorf("ThreadCreated %v, want the agent's thread", created)
	}
	if w, err := h.svc.pending(ctx, sh.Handle); err != nil || w.Comments != 0 {
		t.Errorf("comments not picked up: %d, %v; want none, the agent's own", w.Comments, err)
	}

	// Placed in later versions as any thread.
	h.record(t, sh.Handle, specV2)
	d.event(t, &appv1.DocChanged{})
	ths, err := h.svc.Threads(ctx, sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if p := ths[0].Placement; p == nil || *p != (store.Placement{ThreadID: th.ID, Version: 2, Start: int64(redisInV2[0]), End: int64(redisInV2[1]), State: store.Unchanged}) {
		t.Errorf("placement in version 2 %+v, want it on its passage", p)
	}

	// The doc is recorded first, so the quote is looked for in the agent's latest edit.
	d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle})
	h.waitStopped(t, "after unsubscribing")
	h.write(t, "docs/spec.md", specV3)
	th, lines, err = h.svc.AgentComment(ctx, sh.Handle, "session cache", "Which sessions?", 0)
	if err != nil {
		t.Fatal(err)
	}
	if got := h.versions(t, sh.Handle); !slices.Equal(got, []uint64{1, 2, 3}) {
		t.Errorf("versions %v, want the edit recorded before the thread", got)
	}
	if th.Anchor.Version != 3 || lines != (Lines{5, 5}) {
		t.Errorf("anchor %+v on lines %v, want version 3, line 5", th.Anchor, lines)
	}
}

func TestAgentCommentRefuses(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, "# Spec\n\nUse **Redis** for the cache.\n\nRedis also holds the queues.\nRedis, Redis.\nzzz\n")
	for _, c := range []struct {
		name, quote, text string
		line              int
		want              string
	}{
		{"no text", "cache", "", 0, "a comment needs text"},
		{"no quote", "", "x", 0, "a thread needs a quote of its passage"},
		{"a line under 1", "cache", "x", -1, "line -1: lines are counted from 1"},
		{"a quote not in the doc", "Valkey", "x", 0, "the quote isn't in docs/spec.md as it is now: quote its markdown source exactly as the file has it"},
		{"a quote that occurs more than once", "Redis", "x", 0, "the quote occurs 4 times in docs/spec.md, on lines 3, 5 and 6: give the line of the one you mean"},
		{"a quote not on its line", "Redis", "x", 2, "the quote isn't on line 2 of docs/spec.md; it occurs 4 times, on lines 3, 5 and 6"},
		{"a quote not on its line, once elsewhere", "queues", "x", 2, "the quote isn't on line 2 of docs/spec.md; it occurs once, on line 5"},
		{"a quote more than once on its line", "Redis", "x", 6, "the quote occurs 2 times on line 6 of docs/spec.md: quote more of the passage you mean"},
		{"a quote that overlaps itself", "zz", "x", 0, "the quote occurs 2 times in docs/spec.md, on line 7: give the line of the one you mean"},
	} {
		_, _, err := h.svc.AgentComment(ctx, sh.Handle, c.quote, c.text, c.line)
		if !errors.As(err, new(*Refusal)) || err.Error() != c.want {
			t.Errorf("%s: %v, want the refusal %q", c.name, err, c.want)
		}
	}
	ths, err := h.svc.Threads(ctx, sh.Handle)
	if err != nil || len(ths) != 0 {
		t.Fatalf("threads %+v, %v after refusals; want none", ths, err)
	}

	// A line picks one occurrence, a passage over several lines included.
	for _, c := range []struct {
		quote string
		line  int
		want  Lines
	}{{"Redis", 5, Lines{5, 5}}, {"cache.\n\nRedis", 4, Lines{3, 5}}} {
		if _, lines, err := h.svc.AgentComment(ctx, sh.Handle, c.quote, "x", c.line); err != nil || lines != c.want {
			t.Errorf("%q on line %d: lines %v, %v; want %v", c.quote, c.line, lines, err, c.want)
		}
	}

	// A quote on many lines names the first ten and counts the rest.
	_, err = onlyOccurrence(strings.Repeat("x\n", 500), "x", 0, "plan.md")
	if want := "the quote occurs 500 times in plan.md, on lines 1, 2, 3, 4, 5, 6, 7, 8, 9, 10 and 490 more: give the line of the one you mean"; err == nil || err.Error() != want {
		t.Errorf("a quote on 500 lines: %v, want %q", err, want)
	}

	if _, _, err := h.svc.AgentComment(ctx, "unknown", "cache", "x", 0); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("an unknown review: %v, want store.ErrNotFound", err)
	}
	if err := os.Remove(h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.svc.AgentComment(ctx, sh.Handle, "cache", "x", 0); !errors.As(err, new(*Refusal)) {
		t.Errorf("a doc that can't be read: %v, want a refusal", err)
	}
}

func TestFinish(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	d.createThread(t, "th", sh.Handle, redisInV1)
	h.clock.Advance(time.Hour)

	if err := h.svc.Finish(ctx, sh.Handle, false); !errors.Is(err, ErrNotPickedUp) {
		t.Fatalf("Finish with an unread comment = %v, want ErrNotPickedUp", err)
	}
	if r, err := h.st.Review(ctx, sh.Handle); err != nil || !r.LastUsedAt.Equal(h.clock.Now()) {
		t.Errorf("review %+v, %v after a refused Finish; want it kept, used now", r, err)
	}
	if _, err := h.svc.AgentThreads(ctx, sh.Handle, 0); err != nil {
		t.Fatal(err)
	}
	d.event(t, &appv1.CommentPickedUp{})
	if err := h.svc.Finish(ctx, sh.Handle, false); err != nil {
		t.Fatal(err)
	}
	d.event(t, &appv1.ReviewDeleted{})
	if _, err := h.st.Review(ctx, sh.Handle); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the finished review: %v, want it deleted", err)
	}
	if err := h.svc.Finish(ctx, sh.Handle, false); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("finishing again: %v, want store.ErrNotFound", err)
	}

	ended := h.share(t, "docs/spec.md")
	if err := h.svc.EndReview(ctx, ended.Handle); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.Finish(ctx, ended.Handle, false); err != nil {
		t.Errorf("finishing an ended review: %v", err)
	}
	if _, err := h.st.Review(ctx, ended.Handle); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the finished ended review: %v, want store.ErrNotFound", err)
	}
}

func TestWaitMarksTheReviewUsed(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	h.clock.Advance(time.Hour)
	cancel, done := h.startWait(sh.Handle)
	h.waitListening(t)
	cancel()
	waited(t, done)
	if r, _ := h.st.Review(context.Background(), sh.Handle); !r.LastUsedAt.Equal(h.clock.Now()) {
		t.Errorf("last used %v, want now", r.LastUsedAt)
	}
}
