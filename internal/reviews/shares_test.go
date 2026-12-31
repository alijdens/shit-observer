package reviews

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

const joinPage = "https://relay.example/v/1/join#"

// sharingHarness is a harness whose owner, Sam, shares reviews through a relay that carries joins.
type sharingHarness struct {
	*harness
	name       string
	has, joins bool
}

func newSharingHarness(t *testing.T) *sharingHarness {
	t.Helper()
	h := &sharingHarness{harness: newHarness(t), name: "Sam", has: true, joins: true}
	h.stop()
	h.sharing = &Sharing{
		Link:  func(fragment string) string { return joinPage + fragment },
		Relay: func() (bool, bool) { return h.has, h.joins },
	}
	h.start(t, h.dbPath)
	h.svc.ownerName = func() string { return h.name }
	return h
}

func (d *device) shareReview(t *testing.T, handle string) *appv1.ShareReviewResponse {
	t.Helper()
	return result(t, d.call(t, "ShareReview", &appv1.ShareReviewRequest{Review: handle}), &appv1.ShareReviewResponse{})
}

func (d *device) getShare(t *testing.T, handle string) *appv1.GetShareResponse {
	t.Helper()
	return result(t, d.call(t, "GetShare", &appv1.GetShareRequest{Review: handle}), &appv1.GetShareResponse{})
}

// sharedLink shares the review and returns its link.
func (d *device) sharedLink(t *testing.T, handle string) string {
	t.Helper()
	d.shareReview(t, handle)
	link := d.getShare(t, handle).GetShared().GetLink()
	if link == "" {
		t.Fatal("no link of a review just shared")
	}
	return link
}

// linkID is the id a browser that opens link names its share by.
func linkID(t *testing.T, link string) []byte {
	t.Helper()
	fragment, ok := strings.CutPrefix(link, joinPage)
	if !ok {
		t.Fatalf("link %q, want one to the join page", link)
	}
	l, err := channel.ParsePairingFragment(fragment)
	if err != nil {
		t.Fatal(err)
	}
	return channel.ShareID(l.Secret)
}

// letIn connects a new browser that is in, in the review.
func (h *sharingHarness) letIn(t *testing.T, handle string) (*device, channeltest.Browser) {
	t.Helper()
	b := channeltest.Guest(t, h.st, handle)
	d, err := h.connectAs(t, b)
	if err != nil {
		t.Fatal(err)
	}
	return d, b
}

// ended waits until the instance closes the connection.
func (d *device) ended(t *testing.T, what string) {
	t.Helper()
	select {
	case <-d.served:
	case <-time.After(waitTimeout):
		t.Fatalf("%s: the guest's connection is still open", what)
	}
}

func sharingChanged(t *testing.T, d *device, revision uint64, shared bool) {
	t.Helper()
	var changed appv1.SharingChanged
	if ev := d.event(t, &changed); changed.GetShared() != shared || ev.GetRevision() != revision {
		t.Errorf("event %v, want shared %v at revision %d", ev, shared, revision)
	}
}

func TestSharingAReview(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	sh := h.share(t, "docs/spec.md")
	d, page := h.connect(t), h.connect(t)
	snap := page.snapshot(t, sh.Handle)
	if !snap.GetTakesShares() || snap.GetSharing().GetShared() {
		t.Errorf("snapshot = %v, want sharing offered, and not shared", snap)
	}
	since := snap.GetRevision()

	first := d.shareReview(t, sh.Handle)
	if first.GetRevision() != since+1 {
		t.Errorf("shared at revision %d, want %d", first.GetRevision(), since+1)
	}
	sharingChanged(t, page, since+1, true)
	got := d.getShare(t, sh.Handle).GetShared()
	key, err := h.st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	l, err := channel.ParsePairingFragment(strings.TrimPrefix(got.GetLink(), joinPage))
	if err != nil || !bytes.Equal(l.InstanceKey, key.PublicKey().Bytes()) {
		t.Errorf("link %q, %v; want the instance's key in it", got.GetLink(), err)
	}
	if at := got.GetSince().AsTime(); !at.Equal(h.clock.Now()) {
		t.Errorf("shared since %v, want %v", at, h.clock.Now())
	}
	if handle, share, err := h.st.ShareByLinkID(ctx, linkID(t, got.GetLink())); err != nil || handle != sh.Handle || !bytes.Equal(share.Secret, l.Secret) {
		t.Errorf("the share the link names is %s's, %v; want %s's", handle, err, sh.Handle)
	}

	// Already shared, it stays as it is, whatever keeps another from being shared.
	h.clock.Advance(time.Hour)
	h.name, h.has = "", false
	if again := d.shareReview(t, sh.Handle); again.GetRevision() != first.GetRevision() {
		t.Errorf("sharing again moved the review to revision %d, want %d", again.GetRevision(), first.GetRevision())
	}
	if again := d.getShare(t, sh.Handle).GetShared(); !proto.Equal(again, got) {
		t.Errorf("shared again = %v, want the same share", again)
	}
	h.name, h.has = "Sam", true
	page.noEvent(t)

	if !h.connect(t).snapshot(t, sh.Handle).GetSharing().GetShared() {
		t.Error("the snapshot of a shared review doesn't say so")
	}
	if evs := h.connect(t).subscribe(t, sh.Handle, &since).GetEvents(); !evs.GetTakesShares() || !evs.GetSharing().GetShared() {
		t.Errorf("resuming = %v, want sharing offered, and shared", evs)
	}

	stopped := result(t, d.call(t, "StopSharing", &appv1.StopSharingRequest{Review: sh.Handle}), &appv1.StopSharingResponse{})
	if stopped.GetRevision() != since+2 {
		t.Errorf("stopped at revision %d, want %d", stopped.GetRevision(), since+2)
	}
	sharingChanged(t, page, since+2, false)
	if s := d.getShare(t, sh.Handle); s.GetNotShared() == nil {
		t.Errorf("GetShare of a stopped share = %v, want not shared", s)
	}
	result(t, d.call(t, "StopSharing", &appv1.StopSharingRequest{Review: sh.Handle}), &appv1.StopSharingResponse{})
	page.noEvent(t)

	anew := d.sharedLink(t, sh.Handle)
	if anew == got.GetLink() {
		t.Error("shared again with the link that was stopped")
	}
	if _, _, err := h.st.ShareByLinkID(ctx, linkID(t, got.GetLink())); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the stopped link names a share still: %v", err)
	}
}

func TestAReviewThatCantBeShared(t *testing.T) {
	h := newSharingHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	for _, c := range []struct {
		name       string
		owner      string
		has, joins bool
		says       string
		reason     appv1.CannotShare_Reason
	}{
		{"no name", "", true, true, "Set your name", appv1.CannotShare_REASON_UNSPECIFIED},
		{"no relay", "Sam", false, false, "without a relay", appv1.CannotShare_REASON_NO_RELAY},
		{"a relay without joins", "Sam", true, false, "relay you use has to be updated", appv1.CannotShare_REASON_RELAY_WITHOUT_JOINS},
	} {
		h.name, h.has, h.joins = c.owner, c.has, c.joins
		res := d.call(t, "ShareReview", &appv1.ShareReviewRequest{Review: sh.Handle})
		if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || !strings.Contains(res.GetError().GetMessage(), c.says) {
			t.Errorf("%s: sharing = %v, want it refused saying %q", c.name, res, c.says)
		}
		if got := d.getShare(t, sh.Handle); got.GetShared() != nil || got.GetCannotShare().GetReason() != c.reason || (got.GetNotShared() != nil) != (c.reason == 0) {
			t.Errorf("%s: GetShare = %v, want the reason %v", c.name, got, c.reason)
		}
	}
	for method, req := range map[string]proto.Message{
		"ShareReview": &appv1.ShareReviewRequest{Review: "nope"},
		"StopSharing": &appv1.StopSharingRequest{Review: "nope"},
		"GetShare":    &appv1.GetShareRequest{Review: "nope"},
	} {
		wantError(t, d.call(t, method, req), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
	}
}

func TestGetShareSaysWhoIsIn(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	sh, other := h.share(t, "docs/spec.md"), h.share(t, "docs/other.md")
	d := h.connect(t)
	elsewhere, err := h.st.LetInAlways(ctx, channeltest.NewBrowser(t).Key(), "Bo")
	if err != nil {
		t.Fatal(err)
	}
	h.has = false
	if got := d.getShare(t, sh.Handle); got.GetCannotShare() == nil || len(got.GetAlways()) != 1 || got.GetAlways()[0].GetName() != "Bo" {
		t.Errorf("GetShare without a relay = %v, want Bo always let in", got)
	}
	h.has = true
	if got := d.getShare(t, sh.Handle); got.GetNotShared() == nil || len(got.GetAlways()) != 1 {
		t.Errorf("GetShare of a review not shared = %v, want Bo always let in", got)
	}

	d.shareReview(t, sh.Handle)
	once := channeltest.NewBrowser(t).Ask(t, h.st, sh.Handle, store.GuestIn)
	channeltest.NewBrowser(t).Ask(t, h.st, sh.Handle, store.GuestWaiting)
	channeltest.NewBrowser(t).Ask(t, h.st, sh.Handle, store.GuestDenied)
	channeltest.NewBrowser(t).Ask(t, h.st, other.Handle, store.GuestIn)
	h.clock.Advance(time.Minute)
	b := channeltest.NewBrowser(t)
	b.Ask(t, h.st, sh.Handle, store.GuestIn)
	here, err := h.st.LetInAlways(ctx, b.Key(), "Cy")
	if err != nil {
		t.Fatal(err)
	}

	got := d.getShare(t, sh.Handle)
	want := []string{
		fmt.Sprintf("%s Ana false %v", once.ID, once.LetInAt.UTC()),
		fmt.Sprintf("%s Cy true %v", here.ID, here.Since.UTC()),
	}
	list := func(gs []*appv1.Guest) (out []string) {
		for _, g := range gs {
			out = append(out, fmt.Sprintf("%s %s %v %v", g.GetId(), g.GetName(), g.GetAlways(), g.GetSince().AsTime()))
		}
		return out
	}
	if guests := list(got.GetShared().GetGuests()); strings.Join(guests, "\n") != strings.Join(want, "\n") {
		t.Errorf("guests = %q, want %q", guests, want)
	}
	want = []string{fmt.Sprintf("%s Bo true %v", elsewhere.ID, elsewhere.Since.UTC()), want[1]}
	if always := list(got.GetAlways()); strings.Join(always, "\n") != strings.Join(want, "\n") {
		t.Errorf("always let in = %q, want %q", always, want)
	}
}

// Whatever ends the share, its guests' connections close.
func TestWhatEndsAShare(t *testing.T) {
	ctx := context.Background()
	for name, end := range map[string]func(h *sharingHarness, handle string) error{
		"stopping": func(h *sharingHarness, handle string) error {
			h.connect(t).call(t, "StopSharing", &appv1.StopSharingRequest{Review: handle})
			return nil
		},
		"finishing": func(h *sharingHarness, handle string) error { return h.svc.Finish(ctx, handle, false) },
		"deleting":  func(h *sharingHarness, handle string) error { return h.svc.DeleteReview(ctx, handle) },
		"the sweep": func(h *sharingHarness, handle string) error {
			h.clock.Advance(store.UnusedReviewLifetime + time.Millisecond)
			_, err := h.st.DeleteUnusedReviews(ctx)
			return err
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newSharingHarness(t)
			sh := h.share(t, "docs/spec.md")
			link := h.connect(t).sharedLink(t, sh.Handle)
			g, b := h.letIn(t, sh.Handle)
			if err := end(h, sh.Handle); err != nil {
				t.Fatal(err)
			}
			g.ended(t, name)
			if _, err := h.connectAs(t, b); err == nil {
				t.Error("the guest connects still")
			}
			if _, _, err := h.st.ShareByLinkID(ctx, linkID(t, link)); !errors.Is(err, store.ErrNotFound) {
				t.Errorf("the link names a share still: %v", err)
			}
		})
	}
}

// Whoever held the browser could have shared a review, or let someone in always.
func TestUnpairingABrowserEndsAllSharing(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	a, b, unshared := h.share(t, "docs/spec.md"), h.share(t, "docs/other.md"), h.share(t, "docs/spec.md")
	d, watchesB := h.connect(t), h.connect(t)
	watches, lost := h.connectNamed(t, "lost phone")
	d.shareReview(t, a.Handle)
	d.shareReview(t, b.Handle)
	g, browser := h.letIn(t, a.Handle)
	always, err := h.st.LetInAlways(ctx, browser.Key(), "Ana")
	if err != nil {
		t.Fatal(err)
	}
	d.snapshot(t, a.Handle)
	watchesB.snapshot(t, unshared.Handle)
	watches.snapshot(t, a.Handle)

	removed, err := h.reg.RemoveBrowser(ctx, lost.ID)
	if err != nil {
		t.Fatal(err)
	}
	if len(removed.Sharing.Reviews) != 2 || len(removed.Sharing.AlwaysLetIn) != 1 {
		t.Errorf("ended %+v, want 2 reviews' sharing and 1 always let in", removed.Sharing)
	}
	g.ended(t, "unpairing")
	sharingChanged(t, d, 2, false)
	for _, dev := range []*device{d, watchesB} {
		var gone appv1.GuestRemoved
		if dev.event(t, &gone); gone.GetGuest() != always.ID {
			t.Errorf("removed guest %q, want %q", gone.GetGuest(), always.ID)
		}
	}
	for _, handle := range []string{a.Handle, b.Handle} {
		if s := d.getShare(t, handle); s.GetNotShared() == nil || len(s.GetAlways()) != 0 {
			t.Errorf("GetShare after unpairing a browser = %v, want not shared, and nobody always let in", s)
		}
	}
}

// Requests a browser sent just before it was unpaired run once that commits, since its connection closes only
// then: they neither share anew what it ended nor give the link another browser made since.
func TestABrowserBeingUnpairedSharesNothing(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	sh := h.share(t, "docs/spec.md")
	owner := h.connect(t)
	stolen := channeltest.NewBrowser(t)
	paired := stolen.Pair(t, h.st)
	d, err := h.connectAs(t, stolen)
	if err != nil {
		t.Fatal(err)
	}
	owner.shareReview(t, sh.Handle)
	guest, _ := h.letIn(t, sh.Handle)
	waiting := result(t, guest.accepted(t, "t", "CreateThread", guestThreadReq(sh.Handle, &appv1.Anchor{Version: 1, Quote: "Spec"}, "Ana", "Why?")), &appv1.CreateThreadResponse{})
	d.snapshot(t, sh.Handle)
	call := appapi.Call{Conn: h.ownersConn(t, sh.Handle)}
	b, asks := channeltest.NewBrowser(t), channeltest.NewBrowser(t)
	in, asking := b.Ask(t, h.st, sh.Handle, store.GuestIn), asks.Ask(t, h.st, sh.Handle, store.GuestWaiting)
	requests := func() map[string]error {
		out := map[string]error{}
		_, out["ShareReview"] = h.svc.shareReview(ctx, call, &appv1.ShareReviewRequest{Review: sh.Handle})
		_, out["GetShare"] = h.svc.getShare(ctx, call, &appv1.GetShareRequest{Review: sh.Handle})
		_, out["StopSharing"] = h.svc.stopSharing(ctx, call, &appv1.StopSharingRequest{Review: sh.Handle})
		_, out["AnswerGuest"] = h.svc.answerGuest(ctx, call, &appv1.AnswerGuestRequest{Review: sh.Handle, Asking: asking.ID, Name: asking.Name, Answer: appv1.GuestAnswer_GUEST_ANSWER_ALWAYS})
		_, out["RemoveGuest"] = h.svc.removeGuest(ctx, call, &appv1.RemoveGuestRequest{Review: sh.Handle, Guest: in.ID})
		_, out["SendGuestComments"] = h.svc.sendGuestComments(ctx, call, sendReq(sh.Handle, waiting.GetComment()))
		return out
	}
	refused := func(when string, errs map[string]error) {
		t.Helper()
		for method, err := range errs {
			var e *appapi.Error
			if !errors.As(err, &e) || e.Code != appv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
				t.Errorf("%s: %s = %v, want it refused", when, method, err)
			}
		}
	}

	answers := make(chan map[string]error, 1)
	h.reg.OnSharingEnded(func(ctx context.Context, ended store.EndedSharing) error {
		// The removal's transaction holds the store, so these wait for it.
		go func() { answers <- requests() }()
		return h.svc.SharingEnded(ctx, ended)
	})
	if _, err := h.reg.RemoveBrowser(ctx, paired.ID); err != nil {
		t.Fatal(err)
	}
	refused("sent while unpairing", <-answers)
	if s := owner.getShare(t, sh.Handle); s.GetNotShared() == nil {
		t.Errorf("GetShare after the browser was unpaired = %v, want not shared", s)
	}

	// Paired again, it is another browser's connection that the key opens.
	stolen.Pair(t, h.st)
	owner.shareReview(t, sh.Handle)
	in, asking = b.Ask(t, h.st, sh.Handle, store.GuestIn), asks.Ask(t, h.st, sh.Handle, store.GuestWaiting)
	refused("of a pairing before", requests())
	if gs, err := h.st.Guests(ctx, sh.Handle); err != nil || len(gs) != 2 || gs[0].Standing != store.GuestIn || gs[1].Standing != store.GuestWaiting {
		t.Errorf("guests %+v, %v; want one in and one waiting still", gs, err)
	}
	if s := owner.getShare(t, sh.Handle); s.GetShared() == nil {
		t.Errorf("GetShare = %v, want the review shared still", s)
	}
	if n := h.waitingIn(t, sh.Handle); n != 1 {
		t.Errorf("%d comments wait, want the guest's still", n)
	}
}

// A browser that is paired is the owner's, and a guest no more.
func TestPairingAGuestsBrowser(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	a, b := h.share(t, "docs/spec.md"), h.share(t, "docs/other.md")
	da, db := h.connect(t), h.connect(t)
	da.shareReview(t, a.Handle)
	da.shareReview(t, b.Handle)
	pair := func(browser channeltest.Browser) {
		t.Helper()
		if err := h.st.Tx(ctx, func(ctx context.Context) error {
			p, err := h.st.PairBrowser(ctx, browser.Key(), "was a guest")
			if err != nil {
				return err
			}
			return h.svc.BrowserPaired(ctx, p)
		}); err != nil {
			t.Fatal(err)
		}
	}
	removed := func(d *device, id string) {
		t.Helper()
		var gone appv1.GuestRemoved
		if d.event(t, &gone); gone.GetGuest() != id {
			t.Errorf("removed guest %q, want %q", gone.GetGuest(), id)
		}
	}
	da.snapshot(t, a.Handle)
	db.snapshot(t, b.Handle)

	// In one review, and waiting in another.
	once := channeltest.NewBrowser(t)
	in, waiting := once.Ask(t, h.st, a.Handle, store.GuestIn), once.Ask(t, h.st, b.Handle, store.GuestWaiting)
	g, err := h.connectAs(t, once)
	if err != nil {
		t.Fatal(err)
	}
	stays, _ := h.letIn(t, a.Handle)
	pair(once)
	g.ended(t, "pairing")
	removed(da, in.ID)
	var answered appv1.GuestAnswered
	if db.event(t, &answered); answered.GetAsking() != waiting.ID || answered.GetAnswer() != appv1.GuestAnswer_GUEST_ANSWER_UNSPECIFIED {
		t.Errorf("answered %v, want %s with no answer", &answered, waiting.ID)
	}

	// Always let in, it is the same one everywhere.
	always := channeltest.NewBrowser(t)
	always.Ask(t, h.st, a.Handle, store.GuestIn)
	rec, err := h.st.LetInAlways(ctx, always.Key(), "Bo")
	if err != nil {
		t.Fatal(err)
	}
	pair(always)
	removed(da, rec.ID)
	removed(db, rec.ID)
	da.noEvent(t)
	db.noEvent(t)

	stays.noEvent(t)
	if s := da.getShare(t, a.Handle); len(s.GetShared().GetGuests()) != 1 || len(s.GetAlways()) != 0 {
		t.Errorf("GetShare = %v, want the other guest alone", s)
	}
}

// What a comment or the doc holds reaches the agent, its session and every guest.
func TestAShareLinkIsRefusedInAText(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	sh, other := h.sharedAs(t, editDoc), h.share(t, "docs/other.md")
	d := h.connect(t)
	d.subscribe(t, sh.Handle, nil)
	th := d.createThread(t, "th", sh.Handle, &appv1.Anchor{Version: 1, Quote: "agent's"})
	// One whose link has what markdown escapes.
	secret := bytes.Repeat([]byte{0xff}, channel.SecretSize)
	if _, err := h.st.AddShare(ctx, other.Handle, secret, channel.ShareID(secret)); err != nil {
		t.Fatal(err)
	}
	link := d.getShare(t, other.Handle).GetShared().GetLink()
	_, fragment, _ := strings.Cut(link, "#")
	escaped := strings.NewReplacer("-", `\-`, "_", `\_`).Replace(link)

	for name, held := range map[string]string{"the link": link, "its fragment": fragment, "escaped": escaped} {
		text := "Send Bo " + held + ", please."
		anchor := &appv1.Anchor{Version: 1, Quote: "opens"}
		for method, req := range map[string]proto.Message{
			"CreateThread":        createReq(sh.Handle, anchor, text),
			"CreateFileThread":    &appv1.CreateFileThreadRequest{Review: sh.Handle, Path: "docs/other.md", Anchor: anchor, Text: text},
			"Reply":               replyReq(sh.Handle, th.GetThread(), text),
			"ReportRenderProblem": reportReq(sh.Handle, anchor, text),
			"EditDoc":             editReq(sh.Handle, 1, editDoc, "The café opens at nine.", text),
		} {
			h.refused(t, d, sh.Handle, name+method, method, req, errShareLink.Error())
		}
		var refusal *Refusal
		if _, err := h.svc.AgentReply(ctx, sh.Handle, int64(th.GetThread()), text); !errors.As(err, &refusal) || err.Error() != errShareLink.Error() {
			t.Errorf("%s: AgentReply = %v, want it refused", name, err)
		}
		for _, file := range []string{"", "docs/other.md"} {
			if _, err := h.svc.AgentFileComment(ctx, sh.Handle, file, "o", text, 1); !errors.As(err, &refusal) || err.Error() != errShareLink.Error() {
				t.Errorf("%s: AgentFileComment on %q = %v, want it refused", name, file, err)
			}
		}
	}
	if files := h.reviewFiles(t, sh.Handle); len(files) > 1 {
		t.Errorf("the review holds %q, want no file joined by a refused comment", files)
	}

	// Another secret's link, such as one that was stopped, lets nobody ask.
	result(t, d.call(t, "StopSharing", &appv1.StopSharingRequest{Review: other.Handle}), &appv1.StopSharingResponse{})
	d.shareReview(t, other.Handle)
	d.accepted(t, "stopped", "Reply", replyReq(sh.Handle, th.GetThread(), link))
}
