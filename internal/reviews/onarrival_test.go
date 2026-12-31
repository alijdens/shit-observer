package reviews

import (
	"context"
	"slices"
	"testing"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// While the owner has it so, a guest's comment is sent to the agent as it is stored, in the one event of its
// arrival. One stored before goes on waiting.
func TestGuestsCommentsSentOnArrival(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	on := false
	h.svc.sendsOnArrival = func() bool { return on }
	sh := h.sharedAs(t, specV1)
	owner := h.connect(t)
	owner.shareReview(t, sh.Handle)
	guest, _ := h.letIn(t, sh.Handle)
	before := guest.guestThread(t, "before", sh.Handle, "Ana", "Before")

	on = true
	if err := h.svc.SendsOnArrivalChanged(ctx); err != nil {
		t.Fatal(err)
	}
	if n := h.waitingIn(t, sh.Handle); n != 1 {
		t.Errorf("%d comments wait once it is on, want the one from before still", n)
	}
	_, done := h.startWait(sh.Handle)
	h.waitListening(t)
	owner.snapshot(t, sh.Handle)
	guest.snapshot(t, sh.Handle)

	since := uint64(h.held(t, sh.Handle).revision)
	reply := result(t, guest.accepted(t, "reply", "Reply", guestReplyReq(sh.Handle, before.GetThread(), "Ana", "Reply")), &appv1.ReplyResponse{})
	if r := waited(t, done); r.err != nil || r.n != 1 {
		t.Errorf("Wait = %d comments, %v; want the reply", r.n, r.err)
	}
	thread := guest.guestThread(t, "thread", sh.Handle, "Ana", "Thread")
	if reply.GetRevision() != since+1 {
		t.Errorf("the reply is at revision %d, want its arrival alone, at %d", reply.GetRevision(), since+1)
	}
	var arrived []uint64
	for _, ev := range owner.events(t) {
		var c *appv1.Comment
		switch p, _ := ev.GetPayload().UnmarshalNew(); p := p.(type) {
		case *appv1.ThreadCreated:
			c = p.GetThread().GetComments()[0]
		case *appv1.CommentAdded:
			c = p.GetComment()
		case *appv1.ListeningChanged:
			continue
		default:
			t.Errorf("the owner's page got %v, want what arrived alone", ev)
			continue
		}
		if arrived = append(arrived, c.GetId()); c.GetWaiting() {
			t.Errorf("the owner's page got %v, want it not waiting", c)
		}
	}
	if want := []uint64{reply.GetComment(), thread.GetComment()}; !slices.Equal(arrived, want) {
		t.Errorf("the owner's page got comments %v, want %v", arrived, want)
	}

	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil {
		t.Fatal(err)
	}
	got := map[uint64]store.SentBy{}
	for _, th := range read.Threads {
		for _, c := range th.Comments {
			if got[uint64(c.ID)] = c.SentBy; c.SentAt.IsZero() {
				t.Errorf("comment %d says it wasn't sent", c.ID)
			}
		}
	}
	if len(got) != 2 || got[reply.GetComment()] != store.SentOnArrival || got[thread.GetComment()] != store.SentOnArrival {
		t.Errorf("the agent reads %v, want comments %d and %d, sent on arrival", got, reply.GetComment(), thread.GetComment())
	}

	on = false
	guest.guestReply(t, "after", sh.Handle, before.GetThread(), "Ana", "After")
	if n := h.waitingIn(t, sh.Handle); n != 2 {
		t.Errorf("%d comments wait once it is off again, want the first and the last", n)
	}
}

// The snapshot and the answer that resumes say whether guests' comments go to the agent on arrival, and the
// devices of every review, shared or not, hear when it changes. A guest is told nothing of it.
func TestDevicesHearWhetherGuestsCommentsAreSentOnArrival(t *testing.T) {
	h := newSharingHarness(t)
	on := false
	h.svc.sendsOnArrival = func() bool { return on }
	first, second := h.share(t, "docs/spec.md"), h.share(t, "docs/other.md")
	d, e := h.connect(t), h.connect(t)
	d.shareReview(t, first.Handle)
	guest, _ := h.letIn(t, first.Handle)
	guest.snapshot(t, first.Handle)
	if snap := d.snapshot(t, first.Handle); snap.GetSharing().GetSendsOnArrival() {
		t.Errorf("snapshot = %v, want it off", snap)
	}
	e.snapshot(t, second.Handle)
	for _, to := range []bool{true, false, true} {
		on = to
		if err := h.svc.SendsOnArrivalChanged(context.Background()); err != nil {
			t.Fatal(err)
		}
		for _, dev := range []*device{d, e} {
			var changed appv1.SendsOnArrivalChanged
			if ev := dev.event(t, &changed); changed.GetSendsOnArrival() != to {
				t.Errorf("event %v, want it %v", ev, to)
			}
		}
	}
	if got := kinds(guest.events(t)); !slices.Equal(got, []string{"-", "-", "-"}) {
		t.Errorf("the guest got %q, want the revisions alone", got)
	}

	snap := h.connect(t).snapshot(t, first.Handle)
	since := snap.GetRevision()
	if !snap.GetSharing().GetSendsOnArrival() {
		t.Errorf("snapshot = %v, want it on", snap)
	}
	if evs := h.connect(t).subscribe(t, first.Handle, &since).GetEvents(); !evs.GetSharing().GetSendsOnArrival() {
		t.Errorf("resuming = %v, want it on", evs)
	}
}
