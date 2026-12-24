package reviews

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// The emoji makes ranges in UTF-16 code units differ from byte offsets.
const (
	specV1 = "# Spec 🙂\n\nUse **Redis** for the cache.\n"
	// Text inserted before the passage.
	specV2 = "# Spec 🙂\n\nIntro.\n\nUse **Redis** for the cache.\n"
	// A change after it.
	specV3 = "# Spec 🙂\n\nIntro.\n\nUse **Redis** for the session cache.\n"
)

// redisIn is where **Redis** is in specV1, and in specV2 and specV3.
var (
	redisInV1 = &appv1.Anchor{Version: 1, Start: 15, End: 24, Quote: "**Redis**"}
	redisInV2 = [2]uint64{23, 32}
)

const (
	unchanged = appv1.PlacementState_PLACEMENT_STATE_UNCHANGED
	edited    = appv1.PlacementState_PLACEMENT_STATE_EDITED
	rewritten = appv1.PlacementState_PLACEMENT_STATE_REWRITTEN
	moved     = appv1.PlacementState_PLACEMENT_STATE_MOVED
	detached  = appv1.PlacementState_PLACEMENT_STATE_DETACHED
)

// command sends a command as the delivery id and returns its response, from the acknowledgement, and
// the events that came before it.
func (d *device) command(t *testing.T, id, method string, params proto.Message) (*appv1.Response, []*appv1.Event) {
	t.Helper()
	d.sendCommand(t, id, method, params)
	return d.ack(t, id)
}

// sendCommand sends a command as the delivery id.
func (d *device) sendCommand(t *testing.T, id, method string, params proto.Message) {
	t.Helper()
	p, err := anypb.New(params)
	if err != nil {
		t.Fatal(err)
	}
	req, err := anypb.New(&appv1.Request{Id: id, Method: method, Params: p})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := d.Send(ctx, &channelv1.Delivery{Id: id, Message: req}); err != nil {
		t.Fatal(err)
	}
}

// ack returns the response of the command sent as the delivery id, from its acknowledgement, and the
// events that came before it.
func (d *device) ack(t *testing.T, id string) (*appv1.Response, []*appv1.Event) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	var events []*appv1.Event
	for {
		a, err := d.Receive(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var ev appv1.Event
		if a.UnmarshalTo(&ev) == nil {
			events = append(events, &ev)
			continue
		}
		var ack channelv1.DeliveryAck
		if err := a.UnmarshalTo(&ack); err != nil || ack.GetId() != id {
			t.Fatalf("got %s %v, want the acknowledgement of %s", a.GetTypeUrl(), &ack, id)
		}
		var res appv1.Response
		if err := ack.GetReply().UnmarshalTo(&res); err != nil {
			t.Fatalf("acknowledgement %v: %v", &ack, err)
		}
		return &res, events
	}
}

// oneEvent checks that evs is one event at revision, and returns its payload in into.
func oneEvent[M proto.Message](t *testing.T, evs []*appv1.Event, revision uint64, into M) M {
	t.Helper()
	if len(evs) != 1 || evs[0].GetRevision() != revision {
		t.Fatalf("events %v, want one at revision %d", evs, revision)
	}
	if err := evs[0].GetPayload().UnmarshalTo(into); err != nil {
		t.Fatalf("event %v, want %T", evs[0], into)
	}
	return into
}

func placementOf(thread, version uint64, state appv1.PlacementState, r [2]uint64) *appv1.ThreadPlacement {
	return &appv1.ThreadPlacement{Thread: thread, Version: version, State: state, Start: r[0], End: r[1]}
}

// lostAt is a detached placement whose passage was at the point at.
func lostAt(thread, version, at uint64) *appv1.ThreadPlacement {
	return &appv1.ThreadPlacement{Thread: thread, Version: version, State: detached, LostAt: proto.Uint64(at)}
}

func wantPlacements(t *testing.T, what string, got []*appv1.ThreadPlacement, want ...*appv1.ThreadPlacement) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s: placements %v, want %v", what, got, want)
	}
	for i := range got {
		if !proto.Equal(got[i], want[i]) {
			t.Errorf("%s: placements %v, want %v", what, got, want)
		}
	}
}

// sharedAs shares docs/spec.md with content.
func (h *harness) sharedAs(t *testing.T, content string) Shared {
	t.Helper()
	h.write(t, "docs/spec.md", content)
	return h.share(t, "docs/spec.md")
}

// record records content as the shared doc's next version.
func (h *harness) record(t *testing.T, handle, content string) {
	t.Helper()
	h.write(t, "docs/spec.md", content)
	if err := h.svc.RecordDocVersion(context.Background(), handle); err != nil {
		t.Fatal(err)
	}
}

// createThread creates a thread on a as the delivery id, and returns the ids the reply names.
func (d *device) createThread(t *testing.T, id, handle string, a *appv1.Anchor) *appv1.CreateThreadResponse {
	t.Helper()
	res, _ := d.command(t, id, "CreateThread", &appv1.CreateThreadRequest{Review: handle, Anchor: a, Text: "Why?"})
	return result(t, res, &appv1.CreateThreadResponse{})
}

// createdThread creates a thread on a as the delivery id, and returns it as its ThreadCreated event,
// which the device must be subscribed to get, carries it.
func (d *device) createdThread(t *testing.T, id, handle string, a *appv1.Anchor) *appv1.Thread {
	t.Helper()
	res, evs := d.command(t, id, "CreateThread", &appv1.CreateThreadRequest{Review: handle, Anchor: a, Text: "Why?"})
	created := oneEvent(t, evs, result(t, res, &appv1.CreateThreadResponse{}).GetRevision(), &appv1.ThreadCreated{})
	return created.GetThread()
}

// wantReply checks that res is the reply want.
func wantReply(t *testing.T, what string, res *appv1.Response, want proto.Message) {
	t.Helper()
	if got := result(t, res, want.ProtoReflect().New().Interface()); !proto.Equal(got, want) {
		t.Errorf("%s: replied %v, want %v", what, got, want)
	}
}

func TestThreadCommands(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	res, evs := d.command(t, "1", "CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: redisInV1, Text: "Why Redis?"})
	th := oneEvent(t, evs, 1, &appv1.ThreadCreated{}).GetThread()
	first := th.GetComments()
	if !proto.Equal(th.GetAnchor(), redisInV1) || th.GetResolvedBy() != appv1.Author_AUTHOR_UNSPECIFIED || th.GetCreatedAt() == nil ||
		len(first) != 1 || first[0].GetText() != "Why Redis?" || first[0].GetAuthor() != appv1.Author_AUTHOR_OWNER || first[0].GetPickedUp() {
		t.Errorf("created %v, want an open thread on the anchor with the owner's comment, not picked up", th)
	}
	place := placementOf(th.GetId(), 1, unchanged, [2]uint64{15, 24})
	wantPlacements(t, "created", []*appv1.ThreadPlacement{th.GetPlacement()}, place)
	wantReply(t, "CreateThread", res, &appv1.CreateThreadResponse{Thread: th.GetId(), Comment: first[0].GetId(), Revision: 1})

	res, evs = d.command(t, "2", "Reply", &appv1.ReplyRequest{Review: sh.Handle, Thread: th.GetId(), Text: "And?"})
	c := oneEvent(t, evs, 2, &appv1.CommentAdded{}).GetComment()
	if c.GetThread() != th.GetId() || c.GetText() != "And?" || c.GetAuthor() != appv1.Author_AUTHOR_OWNER {
		t.Errorf("reply %v, want the owner's in the thread", c)
	}
	wantReply(t, "Reply", res, &appv1.ReplyResponse{Comment: c.GetId(), Revision: 2})

	res, evs = d.command(t, "3", "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: th.GetId()})
	resolved := oneEvent(t, evs, 3, &appv1.ThreadUpdated{})
	if resolved.GetThread() != th.GetId() || resolved.GetResolvedBy() != appv1.Author_AUTHOR_OWNER || resolved.GetResolvedAt() == nil {
		t.Errorf("resolved %v, want thread %d resolved by the owner", resolved, th.GetId())
	}
	if got := h.thread(t, sh.Handle, th.GetId()); !proto.Equal(got.GetResolvedAt(), resolved.GetResolvedAt()) {
		t.Errorf("snapshot thread resolved at %v, want the event's %v", got.GetResolvedAt(), resolved.GetResolvedAt())
	}
	wantReply(t, "ResolveThread", res, &appv1.ResolveThreadResponse{Revision: 3})

	res, evs = d.command(t, "4", "ReopenThread", &appv1.ReopenThreadRequest{Review: sh.Handle, Thread: th.GetId()})
	if reopened := oneEvent(t, evs, 4, &appv1.ThreadUpdated{}); !proto.Equal(reopened, &appv1.ThreadUpdated{Thread: th.GetId()}) {
		t.Errorf("reopened %v, want thread %d with neither who resolved it nor when", reopened, th.GetId())
	}
	wantReply(t, "ReopenThread", res, &appv1.ReopenThreadResponse{Revision: 4})
	// A command that changes nothing answers with the review's current revision.
	res, evs = d.command(t, "5", "ReopenThread", &appv1.ReopenThreadRequest{Review: sh.Handle, Thread: th.GetId()})
	if len(evs) != 0 {
		t.Errorf("reopening an open thread: events %v, want none", evs)
	}
	wantReply(t, "reopening an open thread", res, &appv1.ReopenThreadResponse{Revision: 4})

	snap := h.connect(t).snapshot(t, sh.Handle)
	if snap.GetRevision() != 4 || len(snap.GetThreads()) != 1 {
		t.Fatalf("snapshot at %d with threads %v, want one at revision 4", snap.GetRevision(), snap.GetThreads())
	}
	if got := snap.GetThreads()[0]; got.GetResolvedBy() != appv1.Author_AUTHOR_UNSPECIFIED || got.GetResolvedAt() != nil || len(got.GetComments()) != 2 {
		t.Errorf("snapshot thread %v, want it open with both comments", got)
	}
	wantPlacements(t, "snapshot", snap.GetDoc().GetPlacements(), place)
}

// A command resent with the same delivery id takes effect once.
func TestThreadCommandsTakeEffectOnce(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	create := &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: redisInV1, Text: "Why?"}
	first, _ := d.command(t, "1", "CreateThread", create)
	th := result(t, first, &appv1.CreateThreadResponse{}).GetThread()
	reply := &appv1.ReplyRequest{Review: sh.Handle, Thread: th, Text: "And?"}
	replied, _ := d.command(t, "2", "Reply", reply)

	for _, sent := range []struct {
		id, method string
		req        proto.Message
		res        *appv1.Response
	}{{"1", "CreateThread", create, first}, {"2", "Reply", reply, replied}} {
		res, evs := d.command(t, sent.id, sent.method, sent.req)
		if len(evs) != 0 || !proto.Equal(res, sent.res) {
			t.Errorf("resent %s: answered %v after events %v, want %v alone", sent.method, res, evs, sent.res)
		}
	}
	threads, err := h.st.Threads(context.Background(), sh.Handle, store.SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	if len(threads) != 1 || len(threads[0].Comments) != 2 {
		t.Errorf("threads %+v, want one with two comments", threads)
	}
}

func TestThreadCommandsRefuse(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	th := d.createThread(t, "th", sh.Handle, redisInV1).GetThread()
	refusals := []struct {
		name   string
		method string
		req    proto.Message
		code   appv1.ErrorCode
	}{
		{"unknown review", "Reply", &appv1.ReplyRequest{Review: "unknown", Thread: th, Text: "x"}, appv1.ErrorCode_ERROR_CODE_NOT_FOUND},
		{"unknown thread", "Reply", &appv1.ReplyRequest{Review: sh.Handle, Thread: 99, Text: "x"}, appv1.ErrorCode_ERROR_CODE_NOT_FOUND},
		{"empty reply", "Reply", &appv1.ReplyRequest{Review: sh.Handle, Thread: th}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"unknown thread to resolve", "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: 99}, appv1.ErrorCode_ERROR_CODE_NOT_FOUND},
		{"empty text", "CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: redisInV1}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"empty quote", "CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 1, End: 1}, Text: "x"}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"unknown version", "CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 2, Start: 15, End: 24, Quote: "**Redis**"}, Text: "x"}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
	}
	for _, r := range refusals {
		res, _ := d.command(t, r.name, r.method, r.req)
		if res.GetError().GetCode() != r.code {
			t.Errorf("%s: %v, want %s", r.name, res, r.code)
		}
	}
	threads, err := h.svc.Threads(ctx, sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if len(threads) != 1 || len(threads[0].Comments) != 1 {
		t.Errorf("threads after refusals %+v, want the first one alone", threads)
	}

}

// The owner keeps working in a review whose agent session ended.
func TestThreadCommandsOnAnEndedReview(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	th := d.createThread(t, "th", sh.Handle, redisInV1).GetThread()
	if err := h.svc.EndReview(context.Background(), sh.Handle); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		method string
		req    proto.Message
	}{
		{"CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: redisInV1, Text: "x"}},
		{"Reply", &appv1.ReplyRequest{Review: sh.Handle, Thread: th, Text: "x"}},
		{"ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: th}},
		{"ReopenThread", &appv1.ReopenThreadRequest{Review: sh.Handle, Thread: th}},
	} {
		d.accepted(t, "ended "+c.method, c.method, c.req)
	}
	if snap := h.connect(t).snapshot(t, sh.Handle); !snap.GetEnded() || len(snap.GetThreads()) != 2 {
		t.Errorf("snapshot ended %v with %d threads, want still ended with both", snap.GetEnded(), len(snap.GetThreads()))
	}
}

func TestCreateThreadPlacesItsAnchor(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	h.record(t, sh.Handle, specV2)
	h.record(t, sh.Handle, specV3)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	for _, tc := range []struct {
		name   string
		anchor *appv1.Anchor
		// ranges is where the thread is in each version.
		ranges [][2]uint64
	}{
		{"on an older version", redisInV1, [][2]uint64{{15, 24}, redisInV2, redisInV2}},
		{"quote elsewhere than its range", &appv1.Anchor{Version: 1, Start: 2, End: 11, Quote: "**Redis**"}, [][2]uint64{{15, 24}, redisInV2, redisInV2}},
		{"range out of the version", &appv1.Anchor{Version: 1, Start: 90, End: 99, Quote: "**Redis**"}, [][2]uint64{{15, 24}, redisInV2, redisInV2}},
	} {
		th := d.createdThread(t, tc.name, sh.Handle, tc.anchor)
		if !proto.Equal(th.GetAnchor(), redisInV1) {
			t.Errorf("%s: anchor %v, want %v", tc.name, th.GetAnchor(), redisInV1)
		}
		for v := uint64(1); v <= 3; v++ {
			want := placementOf(th.GetId(), v, unchanged, tc.ranges[v-1])
			got := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: v}), &appv1.GetDocVersionResponse{}).GetVersion().GetPlacements()
			wantPlacements(t, tc.name, placementsOf(got, th.GetId()), want)
			if v == 3 {
				wantPlacements(t, tc.name+", current", []*appv1.ThreadPlacement{th.GetPlacement()}, want)
			}
		}
	}

	// Watched: the device's subscription would record the edit itself.
	d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle})
	h.waitStopped(t, "after unsubscribing")

	// Stored as never placed, a thread is detached for good, even once its quote is there alone.
	postgres := h.neverPlaced(t, sh.Handle, 3, "Postgres")
	h.record(t, sh.Handle, "Use Postgres.\n")
	got := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 4}), &appv1.GetDocVersionResponse{}).GetVersion().GetPlacements()
	wantPlacements(t, "never placed, in a version with its quote", placementsOf(got, postgres), placementOf(postgres, 4, detached, [2]uint64{}))
}

// neverPlaced stores a thread on quote detached since its creation in version, as the instance created
// one whose quote it couldn't place before it refused them, and returns its id.
func (h *harness) neverPlaced(t *testing.T, handle string, version int64, quote string) uint64 {
	t.Helper()
	ctx := context.Background()
	th, err := h.st.CreateThread(ctx, handle, store.SharedDoc, store.Anchor{Version: version, Quote: quote}, store.Owner, "Why?")
	if err != nil {
		t.Fatal(err)
	}
	if err := h.st.SetPlacement(ctx, handle, store.Placement{ThreadID: th.ID, Version: version, State: store.Detached}); err != nil {
		t.Fatal(err)
	}
	return uint64(th.ID)
}

// A device's thread needs its passage in the version its anchor names: one whose quote is neither at its
// range nor once elsewhere there is refused, and nothing is written.
func TestThreadsNeedTheirPassage(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	h.record(t, sh.Handle, specV2)
	revision := h.connect(t).snapshot(t, sh.Handle).GetRevision()
	d := h.connect(t)
	create := func(a *appv1.Anchor) proto.Message {
		return &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: a, Text: "Why?"}
	}
	for _, tc := range []struct {
		name, method string
		req          proto.Message
	}{
		{"quote more than once", "CreateThread", create(&appv1.Anchor{Version: 1, Start: 0, End: 1, Quote: "e"})},
		{"quote not in the doc", "CreateThread", create(&appv1.Anchor{Version: 1, Start: 15, End: 24, Quote: "Postgres"})},
		{"quote of a later version", "CreateThread", create(&appv1.Anchor{Version: 1, Start: 11, End: 17, Quote: "Intro."})},
		{"report of a block not in the doc", "ReportRenderProblem", &appv1.ReportRenderProblemRequest{
			Review: sh.Handle, Anchor: diagramIn, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID, Error: "Parse error",
		}},
	} {
		res, evs := d.command(t, tc.name, tc.method, tc.req)
		if e := res.GetError(); e.GetCode() != appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || e.GetMessage() != "The passage wasn't found in version 1 of the doc" || len(evs) != 0 {
			t.Errorf("%s: %v after events %v, want FAILED_PRECONDITION saying the passage wasn't found in version 1, alone", tc.name, res, evs)
		}
	}
	if threads, err := h.st.Threads(ctx, sh.Handle, store.SharedDoc); err != nil || len(threads) != 0 {
		t.Errorf("threads %+v, %v; want none", threads, err)
	}
	if got := h.connect(t).snapshot(t, sh.Handle).GetRevision(); got != revision {
		t.Errorf("revision %d after the refusals, want %d", got, revision)
	}
}

// placementsOf is the placements of thread among ps.
func placementsOf(ps []*appv1.ThreadPlacement, thread uint64) []*appv1.ThreadPlacement {
	var out []*appv1.ThreadPlacement
	for _, p := range ps {
		if p.GetThread() == thread {
			out = append(out, p)
		}
	}
	return out
}

func TestThreadsFollowTheDoc(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	id := d.createThread(t, "th", sh.Handle, redisInV1).GetThread()

	for _, step := range []struct {
		content string
		want    *appv1.ThreadPlacement
	}{
		{specV2, placementOf(id, 2, unchanged, redisInV2)},
		// The passage gone: detached, and kept, at the end of the doc, since nothing follows it.
		{"# Spec 🙂\n", lostAt(id, 3, 10)},
		// Back: retried from the last version it was placed in.
		{specV1, placementOf(id, 4, unchanged, [2]uint64{15, 24})},
	} {
		h.record(t, sh.Handle, step.content)
		var dc appv1.DocChanged
		d.event(t, &dc)
		wantPlacements(t, "DocChanged", dc.GetVersion().GetPlacements(), step.want)
	}
	for v, want := range map[uint64]*appv1.ThreadPlacement{
		1: placementOf(id, 1, unchanged, [2]uint64{15, 24}),
		3: lostAt(id, 3, 10),
	} {
		got := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: v}), &appv1.GetDocVersionResponse{}).GetVersion().GetPlacements()
		wantPlacements(t, "GetDocVersion", got, want)
	}
	current := placementOf(id, 4, unchanged, [2]uint64{15, 24})
	snap := h.connect(t).snapshot(t, sh.Handle)
	wantPlacements(t, "snapshot", snap.GetDoc().GetPlacements(), current)
	wantPlacements(t, "snapshot's thread", []*appv1.ThreadPlacement{snap.GetThreads()[0].GetPlacement()}, current)

	// A device that missed several versions gets the latest placements, after the thread's event.
	since := uint64(0)
	evs := h.connect(t).subscribe(t, sh.Handle, &since).GetEvents().GetEvents()
	var dc appv1.DocChanged
	if len(evs) != 2 || evs[0].GetPayload().UnmarshalTo(&appv1.ThreadCreated{}) != nil || evs[1].GetPayload().UnmarshalTo(&dc) != nil {
		t.Fatalf("events since 0 = %v, want ThreadCreated then the folded DocChanged", evs)
	}
	wantPlacements(t, "folded DocChanged", dc.GetVersion().GetPlacements(), current)

	threads, err := h.svc.Threads(ctx, sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if p := threads[0].Placement; p == nil || p.Version != 4 || p.State != store.Unchanged {
		t.Errorf("Threads' placement %+v, want unchanged in version 4", p)
	}
}

// A placement's state says whether its text differs from the quote commented on, not how it fared since
// the previous version, so an edit elsewhere doesn't make a changed passage unchanged.
func TestPlacementStateIsAgainstTheQuote(t *testing.T) {
	h := newHarness(t)
	const (
		sentence = "Use **Redis** for the cache."
		longer   = "Use **Redis** for the session cache."
		other    = "Store sessions in Postgres."
		head     = "# Spec 🙂\n\n"
	)
	sh := h.sharedAs(t, head+sentence+"\n\nKeep it small.\n")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	at := func(text string) [2]uint64 { return [2]uint64{11, 11 + uint64(len(text))} }
	id := d.createThread(t, "th", sh.Handle, &appv1.Anchor{Version: 1, Start: 11, End: 39, Quote: sentence}).GetThread()

	steps := []struct {
		content string
		state   appv1.PlacementState
		r       [2]uint64
		// onLonger is the state of a thread made on version 2, whose quote is the longer sentence.
		onLonger appv1.PlacementState
	}{
		{head + longer + "\n\nKeep it small.\n", edited, at(longer), unchanged},
		// Another paragraph edited: the passage is as it was in version 2, and still not as commented on.
		{head + longer + "\n\nKeep it tiny.\n", edited, at(longer), unchanged},
		{head + other + "\n\nKeep it tiny.\n", rewritten, at(other), rewritten},
		{head + other + "\n\nKeep it small.\n", rewritten, at(other), rewritten},
		// The text commented on is back.
		{head + sentence + "\n\nKeep it small.\n", unchanged, at(sentence), edited},
	}
	for i, step := range steps {
		v := uint64(i + 2)
		want := placementOf(id, v, step.state, step.r)
		h.record(t, sh.Handle, step.content)
		var dc appv1.DocChanged
		d.event(t, &dc)
		wantPlacements(t, fmt.Sprintf("version %d, DocChanged", v), dc.GetVersion().GetPlacements(), want)
		snap := h.connect(t).snapshot(t, sh.Handle)
		wantPlacements(t, fmt.Sprintf("version %d, snapshot", v), snap.GetDoc().GetPlacements(), want)
		wantPlacements(t, fmt.Sprintf("version %d, snapshot's thread", v), []*appv1.ThreadPlacement{snap.GetThreads()[0].GetPlacement()}, want)
	}

	// A comment made on an older version is mapped forward and stated against its own quote.
	r := at(longer)
	older := d.createThread(t, "older", sh.Handle, &appv1.Anchor{Version: 2, Start: r[0], End: r[1], Quote: longer}).GetThread()
	for i, step := range steps {
		v := uint64(i + 2)
		got := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: v}), &appv1.GetDocVersionResponse{}).GetVersion().GetPlacements()
		wantPlacements(t, fmt.Sprintf("version %d, comment on version 2", v), placementsOf(got, older), placementOf(older, v, step.onLonger, step.r))
	}
}

// A passage found elsewhere is moved in the version that moved it, though its text is the quote's, and
// stated against the quote from the next version on.
func TestMovedPlacementLastsOneVersion(t *testing.T) {
	h := newHarness(t)
	const quote, rest = "**Move me please now.**", "Long paragraph with many many words that stays in place for sure."
	sh := h.sharedAs(t, quote+" "+rest+"\n\nEnd.\n")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	id := d.createThread(t, "th", sh.Handle, &appv1.Anchor{Version: 1, End: uint64(len(quote)), Quote: quote}).GetThread()
	r := [2]uint64{uint64(len(rest) + 1), uint64(len(rest) + 1 + len(quote))}
	for i, state := range []appv1.PlacementState{moved, unchanged} {
		h.record(t, sh.Handle, rest+" "+quote+"\n\n"+[]string{"End.", "The end."}[i]+"\n")
		var dc appv1.DocChanged
		d.event(t, &dc)
		wantPlacements(t, "DocChanged", dc.GetVersion().GetPlacements(), placementOf(id, uint64(i+2), state, r))
	}
}

// A new version places each thread from the version it was last placed in, together: one never placed,
// one detached in the previous version, and two placed in it.
func TestThreadsArePlacedTogether(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	never := h.neverPlaced(t, sh.Handle, 1, "Postgres")
	back := d.createThread(t, "back", sh.Handle, redisInV1).GetThread()
	// The Redis line gone, two new passages before the heading.
	h.record(t, sh.Handle, "Intro.\n\nOutro.\n\n# Spec 🙂\n")
	intro := d.createThread(t, "intro", sh.Handle, &appv1.Anchor{Version: 2, Start: 0, End: 6, Quote: "Intro."}).GetThread()
	outro := d.createThread(t, "outro", sh.Handle, &appv1.Anchor{Version: 2, Start: 8, End: 14, Quote: "Outro."}).GetThread()
	wantPlacements(t, "version 2",
		result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 2}), &appv1.GetDocVersionResponse{}).GetVersion().GetPlacements(),
		placementOf(never, 2, detached, [2]uint64{}),
		lostAt(back, 2, 26),
		placementOf(intro, 2, unchanged, [2]uint64{0, 6}),
		placementOf(outro, 2, unchanged, [2]uint64{8, 14}),
	)

	h.record(t, sh.Handle, "Intro.\n\nOutro.\n\n"+specV1)
	want := []*appv1.ThreadPlacement{
		placementOf(never, 3, detached, [2]uint64{}),
		placementOf(back, 3, unchanged, [2]uint64{31, 40}),
		placementOf(intro, 3, unchanged, [2]uint64{0, 6}),
		placementOf(outro, 3, unchanged, [2]uint64{8, 14}),
	}
	var dc appv1.DocChanged
	d.event(t, &dc)
	wantPlacements(t, "DocChanged", dc.GetVersion().GetPlacements(), want...)
	got := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 3}), &appv1.GetDocVersionResponse{}).GetVersion().GetPlacements()
	wantPlacements(t, "GetDocVersion", got, want...)
}

// A detached thread keeps where its passage was, mapped forward one version at a time while it stays
// detached.
func TestDetachedThreadsKeepWhereTheirPassageWas(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	const (
		v1 = "# Spec 🙂\n\nUse **Redis** for the cache.\n\nKeep it small.\n\nShip it.\n"
		// The commented paragraph removed: the point is where "Keep" starts.
		v2 = "# Spec 🙂\n\nKeep it small.\n\nShip it.\n"
		// The paragraph after it removed too: the point moves on to "Ship".
		v3 = "# Spec 🙂\n\nShip it.\n"
	)
	sh := h.sharedAs(t, v1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	id := d.createThread(t, "th", sh.Handle, redisInV1).GetThread()
	h.record(t, sh.Handle, v2)
	var dc appv1.DocChanged
	d.event(t, &dc)
	wantPlacements(t, "DocChanged", dc.GetVersion().GetPlacements(), lostAt(id, 2, 11))
	snap := h.connect(t).snapshot(t, sh.Handle)
	wantPlacements(t, "snapshot", snap.GetDoc().GetPlacements(), lostAt(id, 2, 11))
	wantPlacements(t, "snapshot's thread", []*appv1.ThreadPlacement{snap.GetThreads()[0].GetPlacement()}, lostAt(id, 2, 11))
	stored, err := h.st.Placements(ctx, sh.Handle, store.SharedDoc, 2)
	if err != nil {
		t.Fatal(err)
	}
	if len(stored) != 1 || stored[0].LostAt == nil || *stored[0].LostAt != 11 {
		t.Errorf("stored %+v, want the thread's point 11", stored)
	}

	h.record(t, sh.Handle, v3)
	// "Keep it small." back before the point. Mapped from version 1, where the thread was last placed,
	// the point would be at "Keep" again; mapped from version 3, it stays at "Ship", shifted.
	h.record(t, sh.Handle, v2)
	want := []*appv1.ThreadPlacement{lostAt(id, 2, 11), lostAt(id, 3, 11), lostAt(id, 4, 27)}
	// A comment made on version 1 is mapped forward through the same steps.
	older := d.createThread(t, "older", sh.Handle, redisInV1).GetThread()
	for v := uint64(2); v <= 4; v++ {
		got := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: v}), &appv1.GetDocVersionResponse{}).GetVersion().GetPlacements()
		wantPlacements(t, "GetDocVersion", placementsOf(got, id), want[v-2])
		w := proto.Clone(want[v-2]).(*appv1.ThreadPlacement)
		w.Thread = older
		wantPlacements(t, "GetDocVersion, comment on version 1", placementsOf(got, older), w)
	}
}

// The agent reads threads, picks comments up, replies and resolves.
func TestAgentOperations(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	th := d.createThread(t, "th", sh.Handle, redisInV1)
	owner := int64(th.GetComment())

	marked, _, err := h.svc.MarkPickedUp(ctx, sh.Handle, []int64{owner, 99}, nil)
	if err != nil || len(marked) != 1 || marked[0] != owner {
		t.Fatalf("MarkPickedUp = %v, %v; want the owner's comment", marked, err)
	}
	var picked appv1.CommentPickedUp
	if ev := d.event(t, &picked); ev.GetRevision() != 2 || len(picked.GetComments()) != 1 || picked.GetComments()[0] != uint64(owner) {
		t.Errorf("event %v %v, want CommentPickedUp of the owner's comment at revision 2", ev, &picked)
	}
	if marked, _, err := h.svc.MarkPickedUp(ctx, sh.Handle, []int64{owner}, nil); err != nil || len(marked) != 0 {
		t.Errorf("marking again = %v, %v; want nothing", marked, err)
	}
	d.noEvent(t)

	c, err := h.svc.AddComment(ctx, sh.Handle, int64(th.GetThread()), store.Agent, "Because.")
	if err != nil {
		t.Fatal(err)
	}
	var added appv1.CommentAdded
	if d.event(t, &added); added.GetComment().GetId() != uint64(c.ID) || added.GetComment().GetAuthor() != appv1.Author_AUTHOR_AGENT {
		t.Errorf("CommentAdded %v, want the agent's comment", &added)
	}
	if _, err := h.svc.ResolveThread(ctx, sh.Handle, int64(th.GetThread()), store.Agent); err != nil {
		t.Fatal(err)
	}
	var updated appv1.ThreadUpdated
	ev := d.event(t, &updated)
	if updated.GetThread() != th.GetThread() || updated.GetResolvedBy() != appv1.Author_AUTHOR_AGENT {
		t.Errorf("ThreadUpdated %v, want resolved by the agent", &updated)
	}
	// An owner's resolve arriving after the agent's changes nothing, and names the agent's revision.
	res, evs := d.command(t, "late resolve", "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: th.GetThread()})
	if len(evs) != 0 {
		t.Errorf("resolving again: events %v, want none", evs)
	}
	wantReply(t, "resolving again", res, &appv1.ResolveThreadResponse{Revision: ev.GetRevision()})

	threads, err := h.svc.Threads(ctx, sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if got := threads[0]; len(got.Comments) != 2 || got.Comments[0].PickedUpAt.IsZero() || got.ResolvedBy != store.Agent {
		t.Errorf("threads %+v, want the owner's comment picked up and the agent's reply, resolved by the agent", threads)
	}
	if snap := h.connect(t).snapshot(t, sh.Handle); !snap.GetThreads()[0].GetComments()[0].GetPickedUp() {
		t.Error("the snapshot doesn't show the owner's comment picked up")
	}
	if _, err := h.svc.AddComment(ctx, sh.Handle, int64(th.GetThread()), store.Agent, ""); !errors.As(err, new(*Refusal)) {
		t.Errorf("an empty agent comment: %v, want a refusal", err)
	}
}
