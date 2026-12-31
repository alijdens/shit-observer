package reviews

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/prototext"
	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

const (
	once   = appv1.GuestAnswer_GUEST_ANSWER_ONCE
	always = appv1.GuestAnswer_GUEST_ANSWER_ALWAYS
	denied = appv1.GuestAnswer_GUEST_ANSWER_DENIED
)

// also shares another review, and returns its handle and its link's id.
func (h *joinHarness) also(t *testing.T, doc string) (string, []byte) {
	t.Helper()
	handle := h.share(t, doc).Handle
	return handle, linkID(t, h.owner.sharedLink(t, handle))
}

// joinBy joins through the link with id.
func (h *joinHarness) joinBy(t *testing.T, id []byte, b channeltest.Browser, name string) *channelv1.JoinAnswer {
	t.Helper()
	a, err := h.svc.Join(context.Background(), id, b.Key(), name)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func (h *joinHarness) wantStanding(t *testing.T, what string, id []byte, b channeltest.Browser, want channelv1.JoinAnswer_Standing) {
	t.Helper()
	if a := h.joinBy(t, id, b, ""); a.GetStanding() != want {
		t.Errorf("%s: joining = %v, want %v", what, a, want)
	}
}

// asks has b ask into the review with the link's id, as Ana, and returns the asking the owner sees.
func (h *joinHarness) asks(t *testing.T, handle string, id []byte, b channeltest.Browser) *appv1.AskingGuest {
	t.Helper()
	if a := h.joinBy(t, id, b, "Ana"); a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING {
		t.Fatalf("asking = %v, want it to wait", a)
	}
	asking := h.connect(t).snapshot(t, handle).GetSharing().GetAsking()
	if len(asking) == 0 {
		t.Fatal("the snapshot has nobody asking")
	}
	return asking[len(asking)-1]
}

func answerReq(handle string, asking *appv1.AskingGuest, answer appv1.GuestAnswer) *appv1.AnswerGuestRequest {
	return &appv1.AnswerGuestRequest{Review: handle, Asking: asking.GetId(), Name: asking.GetName(), Answer: answer}
}

func (d *device) answer(t *testing.T, handle string, asking *appv1.AskingGuest, answer appv1.GuestAnswer) {
	t.Helper()
	result(t, d.call(t, "AnswerGuest", answerReq(handle, asking, answer)), &appv1.AnswerGuestResponse{})
}

func (d *device) remove(t *testing.T, handle, id string) {
	t.Helper()
	result(t, d.call(t, "RemoveGuest", &appv1.RemoveGuestRequest{Review: handle, Guest: id}), &appv1.RemoveGuestResponse{})
}

// hears checks that the device's waiting events are these, in order.
func (d *device) hears(t *testing.T, what string, want ...proto.Message) {
	t.Helper()
	wantEvents(t, what, d.events(t), want...)
}

func wantEvents(t *testing.T, what string, evs []*appv1.Event, want ...proto.Message) {
	t.Helper()
	var got []string
	for i, ev := range evs {
		m, err := ev.GetPayload().UnmarshalNew()
		if err != nil {
			t.Fatal(err)
		}
		got = append(got, fmt.Sprint(m))
		if i >= len(want) || !proto.Equal(m, want[i]) {
			t.Errorf("%s: event %d is %T %v", what, i, m, m)
		}
	}
	if len(got) != len(want) {
		t.Errorf("%s: %d events %q, want %v", what, len(got), got, want)
	}
}

// reads is whether b's browser gets the review through the channel.
func (h *joinHarness) reads(t *testing.T, b channeltest.Browser, handle string) bool {
	t.Helper()
	d, err := h.connectAs(t, b)
	if err != nil {
		return false
	}
	// A guest has few connections at once.
	defer d.ended(t, "closed")
	defer d.Close()
	res := d.call(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: handle})
	if res.GetError() != nil {
		wantError(t, res, appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
		return false
	}
	return true
}

// reshare stops sharing the review and shares it again, and returns the new link's id.
func (h *joinHarness) reshare(t *testing.T, handle string) []byte {
	t.Helper()
	result(t, h.owner.call(t, "StopSharing", &appv1.StopSharingRequest{Review: handle}), &appv1.StopSharingResponse{})
	return linkID(t, h.owner.sharedLink(t, handle))
}

func TestLettingAGuestInJustOnce(t *testing.T) {
	h := newJoinHarness(t)
	other, otherLink := h.also(t, "docs/other.md")
	b := channeltest.NewBrowser(t)
	asking := h.asks(t, h.handle, h.link, b)
	page := h.connect(t)
	page.snapshot(t, h.handle)
	if h.reads(t, b, h.handle) {
		t.Error("a guest who waits reads the review")
	}
	h.owner.answer(t, h.handle, asking, once)
	guests := h.owner.getShare(t, h.handle).GetShared().GetGuests()
	if len(guests) != 1 || guests[0].GetId() != asking.GetId() || guests[0].GetAlways() {
		t.Fatalf("guests %v, want Ana, let in once", guests)
	}
	page.hears(t, "let in", &appv1.GuestAnswered{Asking: asking.GetId(), Answer: once}, &appv1.GuestJoined{Guest: guests[0]})

	h.clock.Advance(5 * 24 * time.Hour)
	h.stop()
	h.start(t, h.dbPath)
	h.svc.ownerName = func() string { return h.name }
	h.owner = h.connect(t)
	h.wantStanding(t, "days after", h.link, b, channelv1.JoinAnswer_STANDING_IN)
	if !h.reads(t, b, h.handle) || h.reads(t, b, other) {
		t.Error("want the guest to read this review, days after and after a restart, and no other")
	}
	h.wantStanding(t, "another review", otherLink, b, channelv1.JoinAnswer_STANDING_NOT_ASKED)
	h.wantStanding(t, "shared again", h.reshare(t, h.handle), b, channelv1.JoinAnswer_STANDING_NOT_ASKED)
	if h.reads(t, b, h.handle) {
		t.Error("the guest reads the review shared again")
	}
}

func TestDenyingAGuest(t *testing.T) {
	h := newJoinHarness(t)
	b := channeltest.NewBrowser(t)
	asking := h.asks(t, h.handle, h.link, b)
	page := h.connect(t)
	page.snapshot(t, h.handle)
	h.owner.answer(t, h.handle, asking, denied)
	page.hears(t, "denied", &appv1.GuestAnswered{Asking: asking.GetId(), Answer: denied})
	for _, name := range []string{"", "Ana", "Bea"} {
		if a := h.joinBy(t, h.link, b, name); a.GetStanding() != channelv1.JoinAnswer_STANDING_DENIED {
			t.Errorf("joining as %q = %v, want denied", name, a)
		}
	}
	if h.reads(t, b, h.handle) {
		t.Error("a denied guest reads the review")
	}
	page.hears(t, "joining again")
	h.wantStanding(t, "shared again", h.reshare(t, h.handle), b, channelv1.JoinAnswer_STANDING_NOT_ASKED)
}

// Always spares the question, never the sharing nor the link.
func TestAlwaysLettingAGuestIn(t *testing.T) {
	h := newJoinHarness(t)
	b := channeltest.NewBrowser(t)
	waits, waitsLink := h.also(t, "docs/other.md")
	refused, refusedLink := h.also(t, "docs/spec.md")
	in, inLink := h.also(t, "docs/spec.md")
	unshared := h.share(t, "docs/spec.md").Handle
	later, laterLink := h.also(t, "docs/other.md")
	h.owner.answer(t, refused, h.asks(t, refused, refusedLink, b), denied)
	was := h.asks(t, in, inLink, b)
	h.owner.answer(t, in, was, once)
	elsewhere := h.asks(t, waits, waitsLink, b)
	asking := h.asks(t, h.handle, h.link, b)
	pages := map[string]*device{}
	for _, handle := range []string{h.handle, waits, refused, in, unshared, later} {
		pages[handle] = h.connect(t)
		pages[handle].snapshot(t, handle)
	}

	h.owner.answer(t, h.handle, asking, always)
	all := h.owner.getShare(t, unshared).GetAlways()
	if len(all) != 1 || all[0].GetName() != "Ana" || !all[0].GetAlways() {
		t.Fatalf("always let in %v, want Ana", all)
	}
	joined := &appv1.GuestJoined{Guest: all[0]}
	pages[h.handle].hears(t, "here", &appv1.GuestAnswered{Asking: asking.GetId(), Answer: always}, joined)
	pages[waits].hears(t, "where it waits", &appv1.GuestAnswered{Asking: elsewhere.GetId(), Answer: always}, joined)
	pages[refused].hears(t, "where it was denied", joined)
	pages[in].hears(t, "where it was in once", &appv1.GuestRemoved{Guest: was.GetId()}, joined)
	pages[unshared].hears(t, "a review not shared", joined)
	pages[later].hears(t, "a review it never joined", joined)
	for _, handle := range []string{h.handle, waits, refused, in} {
		if !h.reads(t, b, handle) {
			t.Errorf("the guest doesn't read review %s, where it asked", handle)
		}
		if gs := h.owner.getShare(t, handle).GetShared().GetGuests(); len(gs) != 1 || !proto.Equal(gs[0], all[0]) {
			t.Errorf("the guests of %s are %v, want %v", handle, gs, all[0])
		}
	}

	// A connection open for another review gives it neither.
	for _, handle := range []string{unshared, later} {
		if h.reads(t, b, handle) {
			t.Errorf("the guest reads review %s, whose link it never opened", handle)
		}
	}
	if a := h.joinBy(t, laterLink, b, ""); a.GetStanding() != channelv1.JoinAnswer_STANDING_IN || a.GetReview() != later {
		t.Errorf("joining with the link = %v, want it in", a)
	}
	pages[later].hears(t, "joining with the link", joined)
	if !h.reads(t, b, later) {
		t.Error("the guest doesn't read a review it joined")
	}

	// Alone, with no review it is in.
	for _, handle := range []string{h.handle, waits, refused, in, later} {
		result(t, h.owner.call(t, "StopSharing", &appv1.StopSharingRequest{Review: handle}), &appv1.StopSharingResponse{})
	}
	if _, err := h.connectAs(t, b); err == nil {
		t.Error("a browser always let in connects with nothing shared")
	}
	h.wantStanding(t, "shared again", linkID(t, h.owner.sharedLink(t, h.handle)), b, channelv1.JoinAnswer_STANDING_IN)
}

func TestTheOwnerAlwaysLetsInSoMany(t *testing.T) {
	h := newJoinHarness(t)
	var last string
	for range maxAlwaysLetIn {
		a, err := h.st.LetInAlways(context.Background(), channeltest.NewBrowser(t).Key(), "Bo")
		if err != nil {
			t.Fatal(err)
		}
		last = a.ID
	}
	b := channeltest.NewBrowser(t)
	asking := h.asks(t, h.handle, h.link, b)
	res := h.owner.call(t, "AnswerGuest", answerReq(h.handle, asking, always))
	wantError(t, res, appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
	if !strings.Contains(res.GetError().GetMessage(), "Remove someone first") {
		t.Errorf("refused with %q, want it to say to remove someone", res.GetError().GetMessage())
	}
	h.wantStanding(t, "refused", h.link, b, channelv1.JoinAnswer_STANDING_WAITING)
	h.owner.remove(t, h.handle, last)
	h.owner.answer(t, h.handle, asking, always)
	h.wantStanding(t, "with room", h.link, b, channelv1.JoinAnswer_STANDING_IN)
}

// An answer is to what the owner saw, and to nobody else.
func TestAnAnswerToWhatTheOwnerNoLongerSees(t *testing.T) {
	h := newJoinHarness(t)
	other, otherLink := h.also(t, "docs/other.md")
	b := channeltest.NewBrowser(t)
	page := h.connect(t)
	page.snapshot(t, h.handle)
	refused := func(what, handle string, asking *appv1.AskingGuest, says string, answers ...appv1.GuestAnswer) {
		t.Helper()
		before := h.guests(t)
		page.events(t)
		for _, answer := range answers {
			res := h.owner.call(t, "AnswerGuest", answerReq(handle, asking, answer))
			wantError(t, res, appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
			if !strings.Contains(res.GetError().GetMessage(), says) {
				t.Errorf("%s: %v refused with %q, want %q", what, answer, res.GetError().GetMessage(), says)
			}
		}
		if after := h.guests(t); !slices.EqualFunc(before, after, func(a, b store.Guest) bool { return a.ID == b.ID && a.Standing == b.Standing }) {
			t.Errorf("%s: guests %+v, want %+v still", what, after, before)
		}
		if all, err := h.st.AlwaysLetIn(context.Background()); err != nil || len(all) != 0 {
			t.Errorf("%s: always let in %+v, %v; want nobody", what, all, err)
		}
		page.hears(t, what)
	}

	seen := h.asks(t, h.handle, h.link, b)
	h.joinBy(t, h.link, b, "Bea")
	refused("a name changed since", h.handle, seen, "changed their name", once, always)
	refused("in another review", other, seen, "don't wait", once, always, denied)
	wantError(t, h.owner.call(t, "AnswerGuest", answerReq(h.handle, seen, 0)), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT)
	wantError(t, h.owner.call(t, "AnswerGuest", answerReq(h.handle, seen, 9)), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT)
	wantError(t, h.owner.call(t, "AnswerGuest", answerReq("nope", seen, once)), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
	h.wantStanding(t, "still", h.link, b, channelv1.JoinAnswer_STANDING_WAITING)
	h.owner.answer(t, h.handle, seen, denied)
	refused("denied", h.handle, seen, "weren't let in", once, always, denied)

	c := channeltest.NewBrowser(t)
	first := h.asks(t, h.handle, h.link, c)
	h.owner.answer(t, h.handle, first, once)
	refused("let in", h.handle, first, "just once", once, always, denied)
	h.owner.remove(t, h.handle, first.GetId())
	second := h.asks(t, h.handle, h.link, c)
	refused("a new asking since", h.handle, first, "don't wait", once, always, denied)
	h.link = h.reshare(t, h.handle)
	h.asks(t, h.handle, h.link, c)
	refused("shared again since", h.handle, second, "don't wait", once, always, denied)
	result(t, h.owner.call(t, "StopSharing", &appv1.StopSharingRequest{Review: h.handle}), &appv1.StopSharingResponse{})
	refused("not shared any more", h.handle, second, "don't wait", once, always, denied)

	d := channeltest.NewBrowser(t)
	forever := h.asks(t, other, otherLink, d)
	h.owner.answer(t, other, forever, always)
	if res := h.owner.call(t, "AnswerGuest", answerReq(other, forever, denied)); !strings.Contains(res.GetError().GetMessage(), "always let in") {
		t.Errorf("answering one always let in = %v, want it to say so", res)
	}
}

func TestTwoDevicesAnswerAtOnce(t *testing.T) {
	h := newJoinHarness(t)
	b := channeltest.NewBrowser(t)
	asking := h.asks(t, h.handle, h.link, b)
	devices := map[appv1.GuestAnswer]*device{once: h.connect(t), denied: h.connect(t)}
	type outcome struct {
		answer appv1.GuestAnswer
		res    *appv1.Response
		err    error
	}
	got := make(chan outcome, len(devices))
	for answer, d := range devices {
		go func() {
			res, err := d.tryCall("AnswerGuest", answerReq(h.handle, asking, answer))
			got <- outcome{answer, res, err}
		}()
	}
	var counted []appv1.GuestAnswer
	for range devices {
		o := <-got
		switch {
		case o.err != nil:
			t.Fatal(o.err)
		case o.res.GetError() == nil:
			counted = append(counted, o.answer)
		case !strings.HasPrefix(o.res.GetError().GetMessage(), "Already answered"):
			t.Errorf("the second is told %v, want that it was answered", o.res)
		}
	}
	want := map[appv1.GuestAnswer]store.GuestStanding{once: store.GuestIn, denied: store.GuestDenied}
	if len(counted) != 1 || h.guests(t)[0].Standing != want[counted[0]] {
		t.Errorf("answers %v counted, and the guests are %+v; want one that holds", counted, h.guests(t))
	}
}

func TestRemovingAGuestLetInOnce(t *testing.T) {
	ctx := context.Background()
	h := newJoinHarness(t)
	other, otherLink := h.also(t, "docs/other.md")
	b := channeltest.NewBrowser(t)
	here, there := h.asks(t, h.handle, h.link, b), h.asks(t, other, otherLink, b)
	h.owner.answer(t, h.handle, here, once)
	h.owner.answer(t, other, there, once)
	waiting := h.asks(t, h.handle, h.link, channeltest.NewBrowser(t))
	guest := h.enter(t, b)
	guest.snapshot(t, h.handle)
	guest.accepted(t, "t", "CreateThread", guestThreadReq(h.handle, &appv1.Anchor{Version: 1, Quote: "Spec"}, "Ana", "Why?"))
	page := h.connect(t)
	page.snapshot(t, h.handle)

	for what, id := range map[string]string{"another review's guest": there.GetId(), "one who waits": waiting.GetId(), "nobody": "ask-nope", "no id": ""} {
		h.owner.remove(t, h.handle, id)
		if got := h.guests(t); len(got) != 2 {
			t.Errorf("removing %s: guests %+v, want both still", what, got)
		}
	}
	guest.noEvent(t)
	h.owner.remove(t, h.handle, here.GetId())
	guest.ended(t, "removed")
	page.hears(t, "removed", &appv1.GuestRemoved{Guest: here.GetId()})
	if h.reads(t, b, h.handle) || !h.reads(t, b, other) {
		t.Error("want the guest out of this review, and in the other")
	}
	if ths, err := h.st.PeekThreads(ctx, h.handle, store.SharedDoc); err != nil || len(ths) != 1 || ths[0].Comments[0].Guest.Name != "Ana" {
		t.Errorf("threads %+v, %v; want the guest's still", ths, err)
	}
	h.owner.remove(t, h.handle, here.GetId())
	page.hears(t, "removed again")

	h.wantStanding(t, "removed", h.link, b, channelv1.JoinAnswer_STANDING_NOT_ASKED)
	if again := h.asks(t, h.handle, h.link, b); again.GetId() == here.GetId() {
		t.Error("the new asking has the id of the one before")
	}
}

// A page that hasn't heard yet that they are always let in has the id they had in its review alone.
func TestRemovingAGuestAlwaysLetIn(t *testing.T) {
	for _, by := range []string{"the id always let in under", "the id let in once under"} {
		t.Run(by, func(t *testing.T) {
			ctx := context.Background()
			h := newJoinHarness(t)
			other, otherLink := h.also(t, "docs/other.md")
			unshared := h.share(t, "docs/spec.md").Handle
			b := channeltest.NewBrowser(t)
			stale := h.asks(t, h.handle, h.link, b)
			h.owner.answer(t, h.handle, stale, once)
			h.owner.answer(t, other, h.asks(t, other, otherLink, b), always)
			always := h.owner.getShare(t, h.handle).GetAlways()[0].GetId()
			id := always
			if by != "the id always let in under" {
				id = stale.GetId()
			}
			guest := h.enter(t, b)
			guest.snapshot(t, other)
			var pages []*device
			for _, handle := range []string{h.handle, other, unshared} {
				page := h.connect(t)
				page.snapshot(t, handle)
				pages = append(pages, page)
			}

			h.owner.remove(t, h.handle, id)
			guest.ended(t, "removed")
			for _, page := range pages {
				page.hears(t, "removed", &appv1.GuestRemoved{Guest: always})
			}
			if all, err := h.st.AlwaysLetIn(ctx); err != nil || len(all) != 0 {
				t.Errorf("always let in %+v, %v; want nobody", all, err)
			}
			for handle, link := range map[string][]byte{h.handle: h.link, other: otherLink} {
				if h.reads(t, b, handle) {
					t.Errorf("the guest reads review %s still", handle)
				}
				h.wantStanding(t, "removed", link, b, channelv1.JoinAnswer_STANDING_NOT_ASKED)
			}
			h.asks(t, h.handle, h.link, b)
			h.owner.remove(t, h.handle, id)
			h.wantStanding(t, "removed again", h.link, b, channelv1.JoinAnswer_STANDING_WAITING)
		})
	}
}

// A review that no device follows keeps the events for a page that resumes it, whose state doesn't say who is let in.
func TestAPageAwayHearsOfWhoIsAlwaysLetIn(t *testing.T) {
	ctx := context.Background()
	h := newJoinHarness(t)
	other, _ := h.also(t, "docs/other.md")
	unshared := h.share(t, "docs/spec.md").Handle
	b := channeltest.NewBrowser(t)
	was := b.Ask(t, h.st, other, store.GuestIn)
	since := map[string]uint64{}
	leaves := func(d *device, handle string, revision uint64) {
		t.Helper()
		since[handle] = revision
		result(t, d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: handle}), &appv1.UnsubscribeReviewResponse{})
	}
	for _, handle := range []string{other, unshared} {
		page := h.connect(t)
		leaves(page, handle, page.snapshot(t, handle).GetRevision())
	}
	resumes := func(what, handle string, want ...proto.Message) {
		t.Helper()
		page, from := h.connect(t), since[handle]
		missed := page.subscribe(t, handle, &from).GetEvents()
		if missed == nil {
			t.Fatalf("%s: a snapshot, want the events since", what)
		}
		wantEvents(t, what, missed.GetEvents(), want...)
		leaves(page, handle, missed.GetRevision())
	}
	letIn := func() *appv1.Guest {
		t.Helper()
		h.owner.answer(t, h.handle, h.asks(t, h.handle, h.link, b), always)
		return h.owner.getShare(t, h.handle).GetAlways()[0]
	}

	in := letIn()
	resumes("always let in, in once before", other, &appv1.GuestRemoved{Guest: was.ID}, &appv1.GuestJoined{Guest: in})
	h.owner.remove(t, unshared, in.GetId())
	resumes("removed through another review", other, &appv1.GuestRemoved{Guest: in.GetId()})
	resumes("the review removed through", unshared, &appv1.GuestRemoved{Guest: in.GetId()})

	in = letIn()
	b.Ask(t, h.st, other, store.GuestIn)
	if err := h.st.Tx(ctx, func(ctx context.Context) error {
		p, err := h.st.PairBrowser(ctx, b.Key(), "was a guest")
		if err != nil {
			return err
		}
		return h.svc.BrowserPaired(ctx, p)
	}); err != nil {
		t.Fatal(err)
	}
	resumes("paired", other, &appv1.GuestRemoved{Guest: in.GetId()})
}

// ownersConn is the connection of the one device following the review.
func (h *harness) ownersConn(t *testing.T, handle string) *connections.Conn {
	t.Helper()
	h.svc.mu.Lock()
	defer h.svc.mu.Unlock()
	for c := range h.svc.devices[handle] {
		return c
	}
	t.Fatal("no device follows the review")
	return nil
}

// A join that waits for the store while someone is removed. The store's one connection orders the two, so this doesn't
// tell apart a Join that looks up who is always let in outside the transaction that lets them in.
func TestAJoinInProgressDoesntUndoARemoval(t *testing.T) {
	ctx := context.Background()
	h := newJoinHarness(t)
	b := channeltest.NewBrowser(t)
	asking := h.asks(t, h.handle, h.link, b)
	h.owner.answer(t, h.handle, asking, always)
	h.owner.snapshot(t, h.handle)
	call := appapi.Call{Conn: h.ownersConn(t, h.handle)}
	joined := make(chan *channelv1.JoinAnswer, 1)
	if err := h.st.Tx(ctx, func(ctx context.Context) error {
		_, err := h.svc.removeGuest(ctx, call, &appv1.RemoveGuestRequest{Review: h.handle, Guest: asking.GetId()})
		// It waits for this transaction, which holds the store.
		go func() {
			a, err := h.svc.Join(context.Background(), h.link, b.Key(), "Ana")
			if err != nil {
				t.Error(err)
			}
			joined <- a
		}()
		return err
	}); err != nil {
		t.Fatal(err)
	}
	if a := <-joined; a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING {
		t.Errorf("the join = %v, want it to ask", a)
	}
}

// The owner's devices know who waits, live, with the snapshot and when they resume, and guests nothing of it.
func TestWhoWaitsIsTheOwnersAlone(t *testing.T) {
	h := newJoinHarness(t)
	in := h.guest(t, h.handle)
	in.snapshot(t, h.handle)
	page := h.connect(t)
	snap := page.snapshot(t, h.handle)
	if s := snap.GetSharing(); len(s.GetAsking()) != 0 || !s.GetAsksOwner() {
		t.Errorf("snapshot's sharing = %v, want nobody asking, and the owner asked", s)
	}
	since := snap.GetRevision()

	h.svc.guestCode = func() string { return "CODEWORD" }
	b := channeltest.NewBrowser(t)
	asking := h.asks(t, h.handle, h.link, b)
	if asking.GetName() != "Ana" || asking.GetCode() != "CODEWORD" || !asking.GetSince().AsTime().Equal(h.clock.Now()) {
		t.Errorf("asking %v, want Ana, with the code, since now", asking)
	}
	h.joinBy(t, h.link, b, "Beatriz")
	renamed := proto.CloneOf(asking)
	renamed.Name = "Beatriz"
	// Neither changes anything.
	h.joinBy(t, h.link, b, "Beatriz")
	h.joinBy(t, h.link, b, "")
	page.hears(t, "asking", &appv1.GuestAsked{Asking: asking}, &appv1.GuestAsked{Asking: renamed})
	resumed := h.connect(t).subscribe(t, h.handle, &since).GetEvents().GetSharing()
	if got := resumed.GetAsking(); len(got) != 1 || !proto.Equal(got[0], renamed) || !resumed.GetAsksOwner() {
		t.Errorf("resuming, the sharing = %v, want %v asking, and the owner asked", resumed, renamed)
	}
	h.owner.answer(t, h.handle, renamed, always)
	if got := h.connect(t).snapshot(t, h.handle).GetSharing().GetAsking(); len(got) != 0 {
		t.Errorf("asking %v once answered, want nobody", got)
	}
	joined := h.owner.getShare(t, h.handle).GetAlways()[0]
	h.owner.remove(t, h.handle, joined.GetId())
	h.svc.asksOwner = func() bool { return false }
	if err := h.svc.AsksOwnerChanged(context.Background()); err != nil {
		t.Fatal(err)
	}

	live := in.events(t)
	if got := kinds(live); !slices.Equal(got, []string{"-", "-", "-", "-", "-", "-"}) {
		t.Errorf("a guest got %q, want revisions alone", got)
	}
	missed := h.guest(t, h.handle).subscribe(t, h.handle, &since)
	everything := []proto.Message{missed, h.guest(t, h.handle).snapshot(t, h.handle)}
	for _, ev := range live {
		everything = append(everything, ev)
	}
	for _, m := range everything {
		text := prototext.Format(m)
		for _, secret := range []string{"Ana", "Beatriz", "CODEWORD", asking.GetId(), joined.GetId(), "asks_owner"} {
			if strings.Contains(text, secret) {
				t.Errorf("a guest got %q in %s", secret, text)
			}
		}
	}
}

func TestTheOwnerNotAskedAboutGuests(t *testing.T) {
	ctx := context.Background()
	h := newJoinHarness(t)
	other := h.share(t, "docs/other.md").Handle
	var waiting []channeltest.Browser
	for range maxWaiting {
		b := channeltest.NewBrowser(t)
		h.asks(t, h.handle, h.link, b)
		waiting = append(waiting, b)
	}
	page, elsewhere := h.connect(t), h.connect(t)
	page.snapshot(t, h.handle)
	since := elsewhere.snapshot(t, other).GetRevision()
	set := func(asks bool) {
		t.Helper()
		h.svc.asksOwner = func() bool { return asks }
		if err := h.svc.AsksOwnerChanged(ctx); err != nil {
			t.Fatal(err)
		}
		for _, d := range []*device{page, elsewhere} {
			d.hears(t, fmt.Sprint("asking ", asks), &appv1.AsksOwnerChanged{AsksOwner: asks})
		}
	}

	set(false)
	if h.connect(t).snapshot(t, other).GetSharing().GetAsksOwner() {
		t.Error("the snapshot says that the owner is asked")
	}
	// Whoever waits goes on waiting, and doesn't keep others out.
	if a := h.join(t, waiting[0], "Bea"); a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING || a.GetAsksOwner() {
		t.Errorf("one who waits = %v, want it to wait still, told that the owner isn't asked", a)
	}
	page.events(t)
	b := channeltest.NewBrowser(t)
	h.wantStanding(t, "with no name", h.link, b, channelv1.JoinAnswer_STANDING_NOT_ASKED)
	if a := h.join(t, b, "Cy"); a.GetStanding() != channelv1.JoinAnswer_STANDING_IN || a.GetReview() != h.handle || a.GetCode() != "" {
		t.Errorf("asking = %v, want it in", a)
	}
	guests := h.owner.getShare(t, h.handle).GetShared().GetGuests()
	if len(guests) != 1 || guests[0].GetName() != "Cy" || guests[0].GetAlways() || len(h.owner.getShare(t, h.handle).GetAlways()) != 0 {
		t.Fatalf("guests %v, want Cy, let in once", guests)
	}
	page.hears(t, "let in", &appv1.GuestJoined{Guest: guests[0]})

	set(true)
	if !h.reads(t, b, h.handle) {
		t.Error("turning asking on put out one who was in")
	}
	h.wantStanding(t, "another who waited", h.link, waiting[1], channelv1.JoinAnswer_STANDING_WAITING)

	// Changed while no device heard, as while the instance was down.
	since += 2
	h.svc.asksOwner = func() bool { return false }
	if evs := h.connect(t).subscribe(t, other, &since).GetEvents(); evs == nil || len(evs.GetEvents()) != 0 || evs.GetSharing().GetAsksOwner() {
		t.Errorf("resuming = %v, want no event, and the owner not asked", evs)
	}
}

func TestAnsweringNeedsAPairedBrowser(t *testing.T) {
	h := newJoinHarness(t)
	asking := h.asks(t, h.handle, h.link, channeltest.NewBrowser(t))
	in := h.guest(t, h.handle)
	for method, req := range map[string]proto.Message{
		"AnswerGuest": answerReq(h.handle, asking, once),
		"RemoveGuest": &appv1.RemoveGuestRequest{Review: h.handle, Guest: asking.GetId()},
	} {
		wantError(t, in.call(t, method, req), appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD)
	}
	// As a request that comes on no connection, such as the local API's would.
	ctx := context.Background()
	_, answered := h.svc.answerGuest(ctx, appapi.Call{}, answerReq(h.handle, asking, once))
	_, removed := h.svc.removeGuest(ctx, appapi.Call{}, &appv1.RemoveGuestRequest{Review: h.handle, Guest: asking.GetId()})
	if !errors.Is(answered, errUnpaired) || !errors.Is(removed, errUnpaired) {
		t.Errorf("with no connection: %v and %v, want both refused", answered, removed)
	}
}
