package reviews

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"slices"
	"testing"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

func sendReq(handle string, comments ...uint64) *appv1.SendGuestCommentsRequest {
	return &appv1.SendGuestCommentsRequest{Review: handle, Comments: comments}
}

// guestThread has the guest start a thread, and returns it with its comment.
func (d *device) guestThread(t *testing.T, id, handle, name, text string) *appv1.CreateThreadResponse {
	t.Helper()
	return result(t, d.accepted(t, id, "CreateThread", guestThreadReq(handle, redisInV1, name, text)), &appv1.CreateThreadResponse{})
}

// guestReply has the guest reply in thread, and returns its comment.
func (d *device) guestReply(t *testing.T, id, handle string, thread uint64, name, text string) uint64 {
	t.Helper()
	return result(t, d.accepted(t, id, "Reply", guestReplyReq(handle, thread, name, text)), &appv1.ReplyResponse{}).GetComment()
}

func (h *harness) waitingIn(t *testing.T, handle string) int {
	t.Helper()
	n, err := h.st.WaitingComments(context.Background(), handle)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// Several guests' comments go in one revision, which wakes the agent once, and each guest hears of its own.
func TestSendingGuestsComments(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	sh := h.sharedAs(t, specV1)
	owner := h.connect(t)
	owner.shareReview(t, sh.Handle)
	ana, _ := h.letIn(t, sh.Handle)
	bo, _ := h.letIn(t, sh.Handle)
	silent, _ := h.letIn(t, sh.Handle)
	first := ana.guestThread(t, "t", sh.Handle, "Ana", "1")
	second := bo.guestReply(t, "r", sh.Handle, first.GetThread(), "Bo", "2")
	third := ana.guestReply(t, "r", sh.Handle, first.GetThread(), "Ana", "3")
	kept := bo.guestReply(t, "k", sh.Handle, first.GetThread(), "Bo", "4")
	_, done := h.startWait(sh.Handle)
	h.waitListening(t)
	for _, d := range []*device{owner, ana, bo, silent} {
		d.snapshot(t, sh.Handle)
	}
	since := uint64(h.held(t, sh.Handle).revision)

	res, evs := owner.command(t, "s", "SendGuestComments", sendReq(sh.Handle, third, first.GetComment(), second, third))
	sent := result(t, res, &appv1.SendGuestCommentsResponse{})
	if sent.GetSent() != 3 || sent.GetRevision() != since+1 {
		t.Errorf("SendGuestComments = %v, want 3 sent at revision %d", sent, since+1)
	}
	if r := waited(t, done); r.err != nil || r.n != 3 {
		t.Errorf("Wait = %d comments, %v; want the 3 sent", r.n, r.err)
	}
	if w, err := h.svc.pending(ctx, sh.Handle); err != nil || w.Comments != 3 || w.FromGuests != 3 {
		t.Errorf("pending = %+v, %v; want 3 comments, all guests'", w, err)
	}
	// The wait it wakes stops listening, which may be heard before the answer or after it.
	sentIn := func(evs []*appv1.Event) (out []string, comments []uint64) {
		for _, ev := range evs {
			if ev.GetPayload().MessageIs(&appv1.ListeningChanged{}) {
				continue
			}
			var m appv1.GuestCommentsSent
			if ev.GetPayload() != nil {
				if err := ev.GetPayload().UnmarshalTo(&m); err != nil {
					t.Fatal(err)
				}
			}
			out, comments = append(out, kinds([]*appv1.Event{ev})...), append(comments, m.GetComments()...)
			if ev.GetRevision() != since+1 {
				t.Errorf("event %v, want it at revision %d", ev, since+1)
			}
		}
		return out, comments
	}
	for who, c := range map[string]struct {
		evs  []*appv1.Event
		kind string
		want []uint64
	}{
		"the owner":     {evs, "GuestCommentsSent", []uint64{first.GetComment(), second, third}},
		"Ana":           {ana.events(t), "GuestCommentsSent", []uint64{first.GetComment(), third}},
		"Bo":            {bo.events(t), "GuestCommentsSent", []uint64{second}},
		"another guest": {silent.events(t), "-", nil},
	} {
		if kinds, comments := sentIn(c.evs); !slices.Equal(kinds, []string{c.kind}) || !slices.Equal(comments, c.want) {
			t.Errorf("%s got %q with comments %v, want one %s with %v", who, kinds, comments, c.kind, c.want)
		}
	}
	for _, c := range h.connect(t).snapshot(t, sh.Handle).GetThreads()[0].GetComments() {
		if c.GetWaiting() != (c.GetId() == kept) {
			t.Errorf("the owner's page has %v, want only comment %d waiting", c, kept)
		}
	}

	// What was sent already is skipped, and a command of nothing else changes nothing.
	before := h.held(t, sh.Handle)
	if again := result(t, owner.accepted(t, "again", "SendGuestComments", sendReq(sh.Handle, first.GetComment(), second)), &appv1.SendGuestCommentsResponse{}); again.GetSent() != 0 || int64(again.GetRevision()) != before.revision {
		t.Errorf("sending what was sent = %v, want none, at revision %d", again, before.revision)
	}
	if after := h.held(t, sh.Handle); after != before {
		t.Errorf("the review went from %+v to %+v, want it unchanged", before, after)
	}
	result(t, h.connect(t).call(t, "StopSharing", &appv1.StopSharingRequest{Review: sh.Handle}), &appv1.StopSharingResponse{})
	if rest := result(t, owner.accepted(t, "rest", "SendGuestComments", sendReq(sh.Handle, first.GetComment(), kept)), &appv1.SendGuestCommentsResponse{}); rest.GetSent() != 1 {
		t.Errorf("sending the rest once sharing stopped = %v, want 1 sent", rest)
	}
	if n := h.waitingIn(t, sh.Handle); n != 0 {
		t.Errorf("%d comments wait still", n)
	}
}

func TestSendingWhatIsntAGuestsCommentSendsNothing(t *testing.T) {
	h := newSharingHarness(t)
	h.write(t, "docs/other.md", specV1)
	sh, other := h.sharedAs(t, specV1), h.share(t, "docs/other.md")
	owner := h.connect(t)
	owner.shareReview(t, sh.Handle)
	owner.shareReview(t, other.Handle)
	guest, _ := h.letIn(t, sh.Handle)
	elsewhere, _ := h.letIn(t, other.Handle)
	waiting := guest.guestThread(t, "t", sh.Handle, "Ana", "Why?").GetComment()
	owners := result(t, owner.accepted(t, "o", "CreateThread", createReq(sh.Handle, redisInV1, "Hm")), &appv1.CreateThreadResponse{}).GetComment()
	others := elsewhere.guestThread(t, "t", other.Handle, "Bo", "Why?").GetComment()

	before := h.held(t, sh.Handle)
	for what, id := range map[string]uint64{"the owner's": owners, "another review's": others, "none": 999, "past what an id can be": 1 << 63} {
		// The guest's own on either side, so it is refused whichever goes first.
		for _, ids := range [][]uint64{{waiting, id}, {id, waiting}} {
			res, _ := owner.command(t, fmt.Sprint(what, ids), "SendGuestComments", sendReq(sh.Handle, ids...))
			wantError(t, res, appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
		}
	}
	res, _ := owner.command(t, "nowhere", "SendGuestComments", sendReq("nope", waiting))
	wantError(t, res, appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
	if after := h.held(t, sh.Handle); after != before {
		t.Errorf("the review went from %+v to %+v, want it unchanged", before, after)
	}
	if a, b := h.waitingIn(t, sh.Handle), h.waitingIn(t, other.Handle); a != 1 || b != 1 {
		t.Errorf("%d and %d comments wait, want the one in each still", a, b)
	}
}

// The agent reads whose a sent comment is, how many wait where, and whether guests read its answers.
func TestTheAgentReadsSentCommentsAndCountsTheRest(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	sh := h.sharedAs(t, specV1)
	owner := h.connect(t)
	th := threadOf(t, owner.accepted(t, "o", "CreateThread", createReq(sh.Handle, redisInV1, "Why?")))
	read := func(thread uint64) AgentRead {
		t.Helper()
		out, err := h.svc.AgentThreads(ctx, sh.Handle, int64(thread))
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	if got := read(0); got.Shared || len(got.Waiting) != 0 || got.WaitingElsewhere != 0 {
		t.Errorf("before it is shared: %+v, want no sharing and nothing waiting", got)
	}

	owner.shareReview(t, sh.Handle)
	guest, _ := h.letIn(t, sh.Handle)
	sent := guest.guestReply(t, "1", sh.Handle, th, "Ana", "sent")
	guest.guestReply(t, "2", sh.Handle, th, "Ana", "waits")
	hidden := guest.guestThread(t, "3", sh.Handle, "Ana", "waits").GetThread()
	guest.guestReply(t, "4", sh.Handle, hidden, "Ana", "waits")
	owner.accepted(t, "s", "SendGuestComments", sendReq(sh.Handle, sent))

	// The other threads' count comes whichever thread is asked for.
	for _, thread := range []uint64{0, th} {
		got := read(thread)
		if !got.Shared || !maps.Equal(got.Waiting, map[int64]int{int64(th): 1}) || got.WaitingElsewhere != 2 || len(got.Threads) != 1 {
			t.Fatalf("AgentThreads of %d = %+v, want a shared review with 1 waiting in thread %d and 2 elsewhere", thread, got, th)
		}
		cs := got.Threads[0].Comments
		if len(cs) != 2 || cs[1].Author != store.GuestAuthor || cs[1].Guest.Name != "Ana" || cs[1].Text != "sent" {
			t.Errorf("comments = %+v, want the owner's and the one sent, as Ana's", cs)
		}
		if got.New[int64(sent)] != (thread == 0) {
			t.Errorf("AgentThreads of %d: the sent comment new %v, want it new once", thread, got.New[int64(sent)])
		}
	}
}

// Guests' comments nobody sent hold a review up until the agent says to lose them, and nothing makes it lose one
// that was sent and it hasn't read.
func TestFinishingWithGuestsComments(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	sh := h.sharedAs(t, specV1)
	owner := h.connect(t)
	owner.shareReview(t, sh.Handle)
	guest, _ := h.letIn(t, sh.Handle)
	first := guest.guestThread(t, "1", sh.Handle, "Ana", "1")
	guest.guestReply(t, "2", sh.Handle, first.GetThread(), "Ana", "2")

	var waiting WaitingError
	if err := h.svc.Finish(ctx, sh.Handle, false); !errors.As(err, &waiting) || waiting != 2 {
		t.Errorf("Finish with 2 waiting = %v, want them counted", err)
	}
	owner.accepted(t, "s", "SendGuestComments", sendReq(sh.Handle, first.GetComment()))
	for _, discard := range []bool{false, true} {
		if err := h.svc.Finish(ctx, sh.Handle, discard); !errors.Is(err, ErrNotPickedUp) {
			t.Errorf("Finish with one sent and not read, discarding %v = %v; want ErrNotPickedUp", discard, err)
		}
	}
	if _, err := h.svc.AgentThreads(ctx, sh.Handle, 0); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.Finish(ctx, sh.Handle, false); !errors.As(err, &waiting) || waiting != 1 {
		t.Errorf("Finish with 1 waiting = %v, want it counted", err)
	}
	if err := h.svc.Finish(ctx, sh.Handle, true); err != nil {
		t.Errorf("Finish discarding it = %v, want it finished", err)
	}
	if _, err := h.st.Review(ctx, sh.Handle); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the finished review: %v, want it deleted", err)
	}
}
