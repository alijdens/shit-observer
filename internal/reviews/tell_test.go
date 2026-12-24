package reviews

import (
	"context"
	"errors"
	"testing"

	"google.golang.org/protobuf/proto"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// tell sends TellAgent as the delivery id and returns how many edits it told the agent about, and the
// events that came with it.
func (d *device) tell(t *testing.T, id, handle string) (uint32, []*appv1.Event) {
	t.Helper()
	res, evs := d.command(t, id, "TellAgent", &appv1.TellAgentRequest{Review: handle})
	return result(t, res, &appv1.TellAgentResponse{}).GetEdits(), evs
}

// unreadEditsOf returns the review's unread edits an UnreadEditsChanged among evs says, and whether there
// is one.
func unreadEditsOf(evs []*appv1.Event) (*appv1.UnreadEdits, bool) {
	for _, ev := range evs {
		var c appv1.UnreadEditsChanged
		if ev.GetPayload().MessageIs(&c) && ev.GetPayload().UnmarshalTo(&c) == nil {
			return c.GetEdits(), true
		}
	}
	return nil, false
}

func wantUnreadEdits(t *testing.T, what string, evs []*appv1.Event, want *appv1.UnreadEdits) {
	t.Helper()
	got, ok := unreadEditsOf(evs)
	if !ok || !proto.Equal(got, want) {
		t.Errorf("%s: unread edits %v (event: %v), want %v", what, got, ok, want)
	}
}

// Saving an edit doesn't wake the agent's wait; telling it does, with the edits it told it about.
func TestTellAgentWakesTheWait(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)

	_, done := h.startWait(sh.Handle)
	h.waitListening(t)
	d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))
	if n, told, err := h.svc.pending(ctx, sh.Handle); err != nil || n != 0 || len(told) != 0 {
		t.Errorf("pending after a save = %d comments, told edits %+v, %v; want none", n, told, err)
	}

	if n, _ := d.tell(t, "t1", sh.Handle); n != 1 {
		t.Errorf("TellAgent told %d edits, want 1", n)
	}
	r := waited(t, done)
	if r.err != nil || r.n != 0 || len(r.edits) != 1 || r.edits[0].Lines == nil || *r.edits[0].Lines != (Lines{3, 3}) || !r.edits[0].Told {
		t.Fatalf("Wait = %+v; want the one edit told, on line 3, and no comment", r)
	}

	// Until the agent picks it up, the next wait returns at once, and an edit saved since isn't told.
	d.command(t, "e2", "EditDoc", editReq(sh.Handle, 2, "# Café 😀\n\nThe café opens at ten.\n\nThe agent's paragraph.", "The agent's paragraph.", "The owner's paragraph."))
	if w, err := h.svc.Wait(ctx, sh.Handle); err != nil || w.Comments != 0 || len(w.Edits) != 1 {
		t.Errorf("Wait = %+v, %v; want only the edit told", w, err)
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil || len(read.Edits) != 2 {
		t.Fatalf("AgentThreads = %+v, %v; want both edits", read, err)
	}
	if n, told, err := h.svc.pending(ctx, sh.Handle); err != nil || n != 0 || len(told) != 0 {
		t.Errorf("pending after the read = %d comments, told edits %+v, %v; want none", n, told, err)
	}
}

// A comment wakes the wait with the edits told before it, and the agent's read returns every edit, told or not.
func TestWaitWokenByACommentCarriesOnlyToldEdits(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))

	_, done := h.startWait(sh.Handle)
	h.waitListening(t)
	res, _ := d.command(t, "th", "CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 1, Quote: "agent's"}, Text: "Why?"})
	result(t, res, &appv1.CreateThreadResponse{})
	if r := waited(t, done); r.err != nil || r.n != 1 || len(r.edits) != 0 {
		t.Fatalf("Wait = %+v; want the comment and no edit, since none was told", r)
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil || len(read.Edits) != 1 {
		t.Fatalf("AgentThreads = %+v, %v; want the untold edit with the comment", read, err)
	}
}

// Devices hear of the unread edits in the review's state: how many, and whether the owner told the agent.
func TestUnreadEditsReachTheDevices(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	if got := d.snapshot(t, sh.Handle).GetUnreadEdits(); got != nil {
		t.Errorf("snapshot's unread edits = %v, want none", got)
	}

	_, evs := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, editDoc, "The café opens at nine.", "The café opens at ten."))
	wantUnreadEdits(t, "a save", evs, &appv1.UnreadEdits{Count: 1})
	if got := d.snapshot(t, sh.Handle).GetUnreadEdits(); !proto.Equal(got, &appv1.UnreadEdits{Count: 1}) {
		t.Errorf("snapshot's unread edits = %v, want 1, not told", got)
	}

	v2 := "# Café 😀\n\nThe café opens at ten.\n\nThe agent's paragraph."
	_, evs = d.command(t, "e2", "EditDoc", editReq(sh.Handle, 2, v2, "The agent's paragraph.", "The owner's paragraph."))
	wantUnreadEdits(t, "a second save", evs, &appv1.UnreadEdits{Count: 2})

	n, evs := d.tell(t, "t1", sh.Handle)
	if n != 2 {
		t.Errorf("TellAgent told %d edits, want 2", n)
	}
	wantUnreadEdits(t, "telling", evs, &appv1.UnreadEdits{Count: 2, Told: true})
	if got := d.snapshot(t, sh.Handle).GetUnreadEdits(); !proto.Equal(got, &appv1.UnreadEdits{Count: 2, Told: true}) {
		t.Errorf("snapshot's unread edits = %v, want 2, told", got)
	}

	// Telling again has nothing to tell: no change, so no event and no wake.
	if n, evs := d.tell(t, "t2", sh.Handle); n != 0 || len(evs) != 0 {
		t.Errorf("a second TellAgent told %d edits with events %v, want none", n, evs)
	}

	v3 := "# Café 😀\n\nThe café opens at ten.\n\nThe owner's paragraph."
	_, evs = d.command(t, "e3", "EditDoc", editReq(sh.Handle, 3, v3, "The café opens at ten.", "The café opens at eleven."))
	wantUnreadEdits(t, "a save after telling", evs, &appv1.UnreadEdits{Count: 3})

	rev, err := h.st.Review(ctx, sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.AgentThreads(ctx, sh.Handle, 0); err != nil {
		t.Fatal(err)
	}
	var c appv1.UnreadEditsChanged
	ev := d.event(t, &c)
	if ev.GetRevision() <= uint64(rev.Revision) || c.GetEdits() != nil {
		t.Errorf("UnreadEditsChanged after the agent's read = %v at revision %d, want none, after %d", &c, ev.GetRevision(), rev.Revision)
	}
	if got := d.snapshot(t, sh.Handle).GetUnreadEdits(); got != nil {
		t.Errorf("snapshot's unread edits = %v, want none", got)
	}
}

func TestTellAgentWithNoEditsAndOfAnUnknownReview(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	d.subscribe(t, sh.Handle, nil)
	if n, evs := d.tell(t, "t1", sh.Handle); n != 0 || len(evs) != 0 {
		t.Errorf("TellAgent with no edits told %d with events %v, want nothing", n, evs)
	}
	res, _ := d.command(t, "t2", "TellAgent", &appv1.TellAgentRequest{Review: "unknown"})
	if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Errorf("TellAgent of an unknown review = %v, want NOT_FOUND", res)
	}
	if _, err := h.svc.TellAgent(context.Background(), "unknown"); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("TellAgent of an unknown review = %v, want ErrNotFound", err)
	}
}
