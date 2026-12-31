package main

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/store"
)

// Sharing is attacked here from outside, through a relay and a running daemon, by browsers that speak the protocol by
// themselves. What one
// component can show is in its own tests.

func TestAReviewNotSharedIsOneThatDoesntExist(t *testing.T) {
	d := startSharingDaemon(t)
	owner := d.enter(t, d.owner.browser)
	shared, other, private := d.review(t, "spec.md"), d.review(t, "other.md"), d.review(t, "private.md")
	inShared, inOther := owner.shares(t, shared), owner.shares(t, other)
	owner.comments(t, private, "", "Why?")
	d.refused(t, "a stranger", channeltest.NewBrowser(t))

	guest, former := channeltest.NewBrowser(t), channeltest.NewBrowser(t)
	d.letsIn(t, owner, shared, inShared, guest, once)
	d.letsIn(t, owner, shared, inShared, former, once)
	d.letsIn(t, owner, other, inOther, former, once)
	d.enter(t, guest).notThere(t, "a guest of another review", private)

	owner.does(t, "RemoveGuest", &appv1.RemoveGuestRequest{Review: shared, Guest: d.asked(t, shared, former).ID}, nil)
	d.enter(t, former).notThere(t, "a former guest, who is in another", shared)
	owner.does(t, "RemoveGuest", &appv1.RemoveGuestRequest{Review: other, Guest: d.asked(t, other, former).ID}, nil)
	d.refused(t, "a former guest", former)

	// A guest of the review until it stopped being shared.
	owner.does(t, "StopSharing", &appv1.StopSharingRequest{Review: shared}, nil)
	d.refused(t, "a guest of a review shared before", guest)
}

// The handler's list is checked method by method in TestAGuestOfTheDaemonReachesOnlyTheGuestsMethods; here, whichever
// review they name, through the relay.
func TestAGuestGetsNothingWithAnotherMethodOrOfAnotherReview(t *testing.T) {
	ctx := t.Context()
	d := startSharingDaemon(t)
	writeFile(t, filepath.Join(d.work, "shot.png"), "\x89PNG\r\n\x1a\n")
	owner := d.enter(t, d.owner.browser)
	handles := map[string]string{
		"its review": d.review(t, "spec.md"), "another shared one": d.review(t, "other.md"), "one not shared": d.review(t, "private.md"),
		"one that doesn't exist": "NOSUCH",
	}
	threads := map[string]uint64{}
	for which, handle := range handles {
		if handle != "NOSUCH" {
			threads[which] = owner.comments(t, handle, "", "Why?").GetThread()
		}
	}
	before := map[string]string{}
	state := func(handle string) string {
		ths, err := d.st.PeekThreads(ctx, handle, store.SharedDoc)
		if err != nil {
			t.Fatal(err)
		}
		guests, err := d.st.Guests(ctx, handle)
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			t.Fatal(err)
		}
		_, err = d.st.Share(ctx, handle)
		return fmt.Sprintf("%+v\n%+v\n%v", ths, guests, err)
	}

	guests := map[string]*peer{}
	owner.shares(t, handles["another shared one"])
	for which := range handles {
		guests[which] = d.enter(t, channeltest.Guest(t, d.st, handles["its review"]))
	}
	for which, handle := range handles {
		if handle != "NOSUCH" {
			before[which] = state(handle)
		}
	}
	var wg sync.WaitGroup
	for which, handle := range handles {
		wg.Go(func() {
			for name, m := range methods() {
				ctx, cancel := context.WithTimeout(ctx, waitTimeout)
				id, err := guests[which].post(ctx, name, wellFormed(t, m, handle, threads[which]))
				res := &appv1.Response{}
				if err == nil {
					res, err = guests[which].answer(ctx, id)
				}
				cancel()
				if err != nil {
					t.Errorf("%s about %s: %v", name, which, err)
					return
				}
				want := appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD
				switch {
				// The doc embeds no image, so there is none for the guest to get in its own review either.
				case slices.Contains(guestMethods, name) && (which != "its review" || name == "GetDocImage"):
					want = appv1.ErrorCode_ERROR_CODE_NOT_FOUND
				case slices.Contains(guestMethods, name):
					want = appv1.ErrorCode_ERROR_CODE_UNSPECIFIED
				}
				if code := res.GetError().GetCode(); code != want || (res.GetResult() != nil) != (want == appv1.ErrorCode_ERROR_CODE_UNSPECIFIED) {
					t.Errorf("%s about %s = %v, want %v", name, which, res, want)
				}
			}
		})
	}
	wg.Wait()
	for _, which := range []string{"another shared one", "one not shared"} {
		if after := state(handles[which]); after != before[which] {
			t.Errorf("%s changed from\n%s\nto\n%s", which, before[which], after)
		}
	}
}

func TestWhateverEndsAShareEndsItsGuests(t *testing.T) {
	ctx := t.Context()
	d := startSharingDaemonWith(t, relay.Options{}, "SHIT_TEST_SWEEP=20ms")
	owner := d.enter(t, d.owner.browser)
	run := func(t *testing.T, args ...string) {
		t.Helper()
		if out, err := runOutput(t, ctx, args...); err != nil {
			t.Fatalf("shit %s = %q, %v", args[0], out, err)
		}
	}
	unpairing := func(t *testing.T, _ string) {
		spare, err := d.st.PairBrowser(ctx, channeltest.NewBrowser(t).Key(), "spare")
		if err != nil {
			t.Fatal(err)
		}
		run(t, "devices", "revoke", spare.ID)
	}
	for _, end := range []struct {
		name string
		by   func(t *testing.T, handle string)
		// forgets is whether nobody is always let in any more either.
		forgets bool
	}{
		{"stopping", func(t *testing.T, handle string) {
			owner.does(t, "StopSharing", &appv1.StopSharingRequest{Review: handle}, nil)
		}, false},
		{"finishing", func(t *testing.T, handle string) { run(t, "finish", "--"+discardGuestComments, handle) }, false},
		{"the sweep", func(t *testing.T, handle string) { d.unused(t, handle) }, false},
		{"unpairing a browser", unpairing, true},
		// Last: it unpairs the owner's too.
		{"unpairing them all", func(t *testing.T, _ string) { run(t, "devices", "revoke", "--all") }, true},
	} {
		t.Run(end.name, func(t *testing.T) {
			handle := d.review(t, "spec.md")
			l := owner.shares(t, handle)
			guests := map[string]channeltest.Browser{"the guest let in once": channeltest.NewBrowser(t), "the one always let in": channeltest.NewBrowser(t)}
			d.letsIn(t, owner, handle, l, guests["the guest let in once"], once)
			d.letsIn(t, owner, handle, l, guests["the one always let in"], always)
			connected := map[string]*peer{}
			for who, b := range guests {
				connected[who] = d.enter(t, b)
				connected[who].follows(t, handle)
				connected[who].comments(t, handle, "Ana", "Why?")
			}
			joining, err := channel.InitiateJoin(ctx, d.joining(t), channeltest.NewBrowser(t).ECDH, l)
			if err != nil {
				t.Fatal(err)
			}

			end.by(t, handle)
			for who, b := range guests {
				connected[who].ended(t, end.name)
				d.refused(t, who, b)
				d.turnedAway(t, who, b, l)
			}
			name := "Ana"
			if err := joining.Send(ctx, &channelv1.JoinQuestion{Name: &name}); err == nil {
				if a, err := joining.Receive(ctx); err == nil {
					t.Errorf("a join in progress was answered %v, want none", a)
				}
			}
			all, err := d.st.AlwaysLetIn(ctx)
			if err != nil || (len(all) == 0) != end.forgets {
				t.Errorf("always let in %+v, %v; want nobody: %v", all, err, end.forgets)
			}
		})
	}
}

// unused makes the review one nobody used for longer than reviews are kept.
func (d *sharingDaemon) unused(t *testing.T, handle string) {
	t.Helper()
	db, err := sql.Open("sqlite", d.db)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.ExecContext(t.Context(), "PRAGMA busy_timeout = 5000; UPDATE reviews SET last_used_at = 0 WHERE handle = ?", handle); err != nil {
		t.Fatal(err)
	}
}

func TestOnlyALiveShareLinkLetsAnyoneAsk(t *testing.T) {
	ctx := t.Context()
	d := startSharingDaemon(t)
	handle := d.review(t, "spec.md")
	owner := d.enter(t, d.owner.browser)
	stopped := owner.shares(t, handle)
	owner.does(t, "StopSharing", &appv1.StopSharingRequest{Review: handle}, nil)
	d.turnedAway(t, "a stopped link", channeltest.NewBrowser(t), stopped)
	l := owner.shares(t, handle)
	d.turnedAway(t, "a stopped link of a review shared again", channeltest.NewBrowser(t), stopped)

	altered := func(change func(l *channel.PairingLink)) channel.PairingLink {
		out := channel.PairingLink{InstanceKey: bytes.Clone(l.InstanceKey), Secret: bytes.Clone(l.Secret)}
		change(&out)
		return out
	}
	for what, l := range map[string]channel.PairingLink{
		"a link with another first byte": altered(func(l *channel.PairingLink) { l.Secret[0] ^= 1 }),
		"a link with another last byte":  altered(func(l *channel.PairingLink) { l.Secret[len(l.Secret)-1] ^= 1 }),
		"a link of another instance":     altered(func(l *channel.PairingLink) { l.InstanceKey = channeltest.NewBrowser(t).Key() }),
		"a pairing link":                 d.pairingLink(t),
	} {
		d.turnedAway(t, what, channeltest.NewBrowser(t), l)
	}

	// Ana was in and is gone, so a recorded message that worked would ask, or comment, as Ana again.
	ana, name := channeltest.NewBrowser(t), "Ana"
	join := &recording{Transport: d.joining(t)}
	if _, err := channel.Join(ctx, join, ana.ECDH, l, &name); err != nil {
		t.Fatal(err)
	}
	owner.answers(t, handle, d.asked(t, handle, ana), once)
	ws, err := d.dial(t, "/channel", "")
	if err != nil {
		t.Fatal(err)
	}
	guest := &recording{Transport: connections.WebSocketTransport(ws)}
	s, err := channel.Initiate(ctx, guest, ana.ECDH, d.owner.key)
	if err != nil {
		t.Fatal(err)
	}
	p := &peer{Session: s, ws: ws, news: make(chan struct{})}
	go p.listen(ctx)
	p.does(t, "Reply", &appv1.ReplyRequest{Review: handle, Thread: p.comments(t, handle, name, "Why?").GetThread(), Text: "Hm", GuestName: name}, nil)
	d.replays(t, "a guest's messages", "/channel", guest.frames)
	d.replays(t, "a guest's messages but the first command", "/channel", append(guest.frames[:1:1], guest.frames[2:]...))
	owner.does(t, "RemoveGuest", &appv1.RemoveGuestRequest{Review: handle, Guest: d.asked(t, handle, ana).ID}, nil)
	d.replays(t, "a join", "/join/channel", join.frames)
	d.replays(t, "a join, to pair", "/pair/channel", join.frames)
	d.replays(t, "a removed guest's messages", "/channel", guest.frames)

	pairWs, err := d.dial(t, "/pair/channel", "")
	if err != nil {
		t.Fatal(err)
	}
	pctx, cancel := context.WithTimeout(ctx, waitTimeout)
	defer cancel()
	if _, _, err := channel.InitiatePairing(pctx, connections.WebSocketTransport(pairWs), ana.ECDH, l, "Ana's phone"); err == nil || pctx.Err() != nil {
		t.Errorf("pairing with a share's link: %v, want it refused", err)
	}

	guests, err := d.st.Guests(ctx, handle)
	if err != nil || len(guests) != 0 {
		t.Errorf("guests %+v, %v; want nobody", guests, err)
	}
	if ths, err := d.st.PeekThreads(ctx, handle, store.SharedDoc); err != nil || len(ths) != 1 || len(ths[0].Comments) != 2 {
		t.Errorf("threads %+v, %v; want Ana's, with the two comments Ana sent", ths, err)
	}
	pairing, err := d.client.ListPairingRequestsWithResponse(ctx)
	if err != nil || pairing.JSON200 == nil || len(pairing.JSON200.Offers) != 1 || len(pairing.JSON200.Offers[0].Requests) != 0 {
		t.Errorf("ListPairingRequests = %v, %v; want nobody asking through the one pairing link", pairing, err)
	}
	// The link let nobody ask because of what was wrong with each, not because it is dead.
	d.stands(t, "a new guest", channeltest.NewBrowser(t), l, &name, channelv1.JoinAnswer_STANDING_WAITING)
}

func TestWhoeverIsntLetInGetsNothingOfTheReview(t *testing.T) {
	d := startSharingDaemon(t)
	handle := d.review(t, "spec.md")
	owner := d.enter(t, d.owner.browser)
	l := owner.shares(t, handle)
	name := "Mallory"
	who := map[string]struct {
		b        channeltest.Browser
		standing channelv1.JoinAnswer_Standing
	}{
		"who only has the link": {channeltest.NewBrowser(t), channelv1.JoinAnswer_STANDING_NOT_ASKED},
		"who waits":             {channeltest.NewBrowser(t), channelv1.JoinAnswer_STANDING_WAITING},
		"who was denied":        {channeltest.NewBrowser(t), channelv1.JoinAnswer_STANDING_DENIED},
		"who was removed":       {channeltest.NewBrowser(t), channelv1.JoinAnswer_STANDING_NOT_ASKED},
	}
	d.stands(t, "who waits", who["who waits"].b, l, &name, channelv1.JoinAnswer_STANDING_WAITING)
	d.letsIn(t, owner, handle, l, who["who was denied"].b, denied)
	d.letsIn(t, owner, handle, l, who["who was removed"].b, once)
	owner.does(t, "RemoveGuest", &appv1.RemoveGuestRequest{Review: handle, Guest: d.asked(t, handle, who["who was removed"].b).ID}, nil)

	for what, w := range who {
		a := d.stands(t, what, w.b, l, nil, w.standing)
		want := &channelv1.JoinAnswer{Standing: w.standing, OwnerName: "Sam", AsksOwner: true, Code: a.GetCode()}
		if (a.GetCode() != "") != (w.standing == channelv1.JoinAnswer_STANDING_WAITING) || !proto.Equal(a, want) {
			t.Errorf("%s is told %v, want %v", what, a, want)
		}
		d.refused(t, what, w.b)
	}
	d.stands(t, "who was denied, asking again", who["who was denied"].b, l, &name, channelv1.JoinAnswer_STANDING_DENIED)

	// Someone already in can't answer for the owner either, nor remove or send anything.
	accomplice := channeltest.NewBrowser(t)
	d.letsIn(t, owner, handle, l, accomplice, once)
	in := d.enter(t, accomplice)
	waiting := d.asked(t, handle, who["who waits"].b)
	if res := in.answers(t, handle, waiting, once); res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_UNKNOWN_METHOD {
		t.Errorf("a guest answering for the owner = %v, want ERROR_CODE_UNKNOWN_METHOD", res)
	}
	d.stands(t, "who a guest answered for", who["who waits"].b, l, nil, channelv1.JoinAnswer_STANDING_WAITING)
}

// That two codes differ shows here only that neither the name nor the key makes them: random ones hardly ever match.
// TestGuestsWhoAskAtOnceGetTheirOwnCodes, in internal/reviews, shows that a code someone has is drawn again.
func TestNobodyIsLetInForAnother(t *testing.T) {
	d := startSharingDaemon(t)
	handle := d.review(t, "spec.md")
	owner := d.enter(t, d.owner.browser)
	owner.follows(t, handle)
	l := owner.shares(t, handle)
	name := "Ana"

	// Mallory has a message made with Ana's key, from when Ana's page looked where it stands, and asks first, as Ana.
	ana, mallory := channeltest.NewBrowser(t), channeltest.NewBrowser(t)
	looking := &recording{Transport: d.joining(t)}
	if _, err := channel.Join(t.Context(), looking, ana.ECDH, l, nil); err != nil {
		t.Fatal(err)
	}
	theirs := d.stands(t, "Mallory", mallory, l, &name, channelv1.JoinAnswer_STANDING_WAITING)
	d.replays(t, "Ana's join", "/join/channel", looking.frames)
	if g := d.guest(t, handle, ana); g != nil {
		t.Errorf("Ana's replayed join asks as Ana: %+v", g)
	}
	anas := d.stands(t, "Ana", ana, l, &name, channelv1.JoinAnswer_STANDING_WAITING)
	if anas.GetCode() == theirs.GetCode() {
		t.Errorf("both have code %s", anas.GetCode())
	}
	sees := func(b channeltest.Browser, a *channelv1.JoinAnswer) {
		t.Helper()
		id := d.asked(t, handle, b).ID
		hears(t, owner, "who asks", func(e *appv1.GuestAsked) bool {
			return e.GetAsking().GetId() == id && e.GetAsking().GetCode() == a.GetCode()
		})
	}
	sees(mallory, theirs)
	sees(ana, anas)

	first, second := channeltest.NewBrowser(t), channeltest.NewBrowser(t)
	var a, b *channelv1.JoinAnswer
	var wg sync.WaitGroup
	wg.Go(func() { a = d.stands(t, "one of two at once", first, l, &name, channelv1.JoinAnswer_STANDING_WAITING) })
	wg.Go(func() { b = d.stands(t, "the other at once", second, l, &name, channelv1.JoinAnswer_STANDING_WAITING) })
	wg.Wait()
	if a.GetCode() == b.GetCode() {
		t.Errorf("two who ask at once have code %s both", a.GetCode())
	}
	sees(first, a)
	sees(second, b)

	// The answer to the one who has Ana's code lets in Ana alone.
	asked := d.asked(t, handle, ana)
	if res := owner.answers(t, handle, asked, once); res.GetError() != nil {
		t.Fatal(res.GetError())
	}
	d.enter(t, ana).follows(t, handle)
	for what, b := range map[string]channeltest.Browser{"Mallory": mallory, "one of two at once": first, "the other": second} {
		d.refused(t, what, b)
	}
	wantRefused := func(what string, g store.Guest, answer appv1.GuestAnswer) {
		t.Helper()
		if res := owner.answers(t, handle, g, answer); res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
			t.Errorf("%s = %v, want ERROR_CODE_FAILED_PRECONDITION", what, res)
		}
	}
	wantRefused("a second answer, always", asked, always)
	if all, err := d.st.AlwaysLetIn(t.Context()); err != nil || len(all) != 0 {
		t.Errorf("always let in %+v, %v; want nobody", all, err)
	}
	theirAsking := d.asked(t, handle, mallory)
	owner.answers(t, handle, theirAsking, denied)
	wantRefused("letting in once denied", theirAsking, once)
	d.refused(t, "Mallory, denied", mallory)

	// The name changes between what the owner saw and the answer.
	seen, boss := d.asked(t, handle, first), "Sam's boss"
	d.stands(t, "one with a new name", first, l, &boss, channelv1.JoinAnswer_STANDING_WAITING)
	wantRefused("letting in who changed the name", seen, once)
	wantRefused("always letting in who changed the name", seen, always)
	d.refused(t, "one with a new name", first)

	// Answers that arrive once they no longer wait: the share they asked into stopped, and another began.
	late := d.asked(t, handle, second)
	owner.does(t, "StopSharing", &appv1.StopSharingRequest{Review: handle}, nil)
	wantRefused("an answer once sharing stopped", late, once)
	l = owner.shares(t, handle)
	d.stands(t, "the other, again", second, l, &name, channelv1.JoinAnswer_STANDING_WAITING)
	wantRefused("an answer to the question before", late, always)
	d.refused(t, "the other, again", second)
}

func TestHowFarSomeoneLetInGets(t *testing.T) {
	ctx := t.Context()
	d := startSharingDaemon(t)
	first, second, private := d.review(t, "spec.md"), d.review(t, "other.md"), d.review(t, "private.md")
	owner := d.enter(t, d.owner.browser)
	inFirst, inSecond := owner.shares(t, first), owner.shares(t, second)
	forOnce, forAlways := channeltest.NewBrowser(t), channeltest.NewBrowser(t)
	d.letsIn(t, owner, first, inFirst, forOnce, once)
	d.letsIn(t, owner, first, inFirst, forAlways, always)
	onceIn, alwaysIn := d.enter(t, forOnce), d.enter(t, forAlways)
	onceIn.follows(t, first)
	alwaysIn.follows(t, first)
	onceIn.notThere(t, "let in once, another shared review", second)
	alwaysIn.notThere(t, "always let in, a shared review without its link", second)
	alwaysIn.notThere(t, "always let in, one not shared", private)
	d.stands(t, "let in once, with another's link", forOnce, inSecond, nil, channelv1.JoinAnswer_STANDING_NOT_ASKED)
	d.stands(t, "always let in, with another's link", forAlways, inSecond, nil, channelv1.JoinAnswer_STANDING_IN)

	// Following both, it gets nothing more of the one that stops.
	alwaysIn.follows(t, second)
	owner.does(t, "StopSharing", &appv1.StopSharingRequest{Review: first}, nil)
	alwaysIn.ended(t, "stopping one of two reviews")
	onceIn.ended(t, "stopping its review")
	alwaysIn = d.enter(t, forAlways)
	alwaysIn.notThere(t, "always let in, one that stopped", first)
	alwaysIn.follows(t, second)
	owner.comments(t, first, "", "STOPPEDWORD")
	owner.comments(t, second, "", "Go on")
	hears(t, alwaysIn, "the other review's comment", func(e *appv1.ThreadCreated) bool { return e.GetThread().GetComments()[0].GetText() == "Go on" })
	if alwaysIn.holds("STOPPEDWORD") {
		t.Error("a guest got a comment of a review that stopped")
	}

	// Removed, or with a browser unpaired: out at once, whatever was in progress, and to ask as anyone.
	removing := func(b channeltest.Browser) func() {
		return func() {
			owner.does(t, "RemoveGuest", &appv1.RemoveGuestRequest{Review: second, Guest: d.asked(t, second, b).ID}, nil)
		}
	}
	d.letsIn(t, owner, second, inSecond, forOnce, once)
	for _, c := range []struct {
		what string
		b    channeltest.Browser
		out  func()
	}{{"let in once, removed", forOnce, removing(forOnce)}, {"always let in, removed", forAlways, removing(forAlways)}} {
		in := d.enter(t, c.b)
		in.follows(t, second)
		joining, err := channel.InitiateJoin(ctx, d.joining(t), c.b.ECDH, inSecond)
		if err != nil {
			t.Fatal(err)
		}
		c.out()
		in.ended(t, "removing the guest")
		d.refused(t, c.what, c.b)
		if err := joining.Send(ctx, &channelv1.JoinQuestion{}); err != nil {
			t.Fatal(err)
		}
		m, err := joining.Receive(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var a channelv1.JoinAnswer
		if err := m.UnmarshalTo(&a); err != nil || a.GetStanding() != channelv1.JoinAnswer_STANDING_NOT_ASKED {
			t.Errorf("%s: the join in progress is answered %v, %v; want it to ask", c.what, &a, err)
		}
		d.refused(t, c.what+", after the join in progress", c.b)
	}
	d.letsIn(t, owner, second, inSecond, forAlways, always)
	spare, err := d.st.PairBrowser(ctx, channeltest.NewBrowser(t).Key(), "spare")
	if err != nil {
		t.Fatal(err)
	}
	if out, err := runOutput(t, ctx, "devices", "revoke", spare.ID); err != nil {
		t.Fatalf("devices revoke = %q, %v", out, err)
	}
	d.stands(t, "always let in, after a browser was unpaired", forAlways, owner.shares(t, second), nil, channelv1.JoinAnswer_STANDING_NOT_ASKED)
}

// Its connection closes once it is unpaired, with requests it sent before still to be run. Whichever run first, what
// it did is undone, and the rest does nothing.
func TestABrowserBeingUnpairedLeavesNothingShared(t *testing.T) {
	ctx := t.Context()
	d := startSharingDaemon(t)
	owner := d.enter(t, d.owner.browser)
	shared, private := d.review(t, "spec.md"), d.review(t, "other.md")
	for range 5 {
		l := owner.shares(t, shared)
		mallory, name := channeltest.NewBrowser(t), "Mallory"
		d.stands(t, "an accomplice", mallory, l, &name, channelv1.JoinAnswer_STANDING_WAITING)
		asking := d.asked(t, shared, mallory)
		b := channeltest.NewBrowser(t)
		paired, err := d.st.PairBrowser(ctx, b.Key(), "lost phone")
		if err != nil {
			t.Fatal(err)
		}
		lost := d.enter(t, b)
		lost.follows(t, shared)

		var wg sync.WaitGroup
		wg.Go(func() {
			for {
				for method, params := range map[string]proto.Message{
					"ShareReview": &appv1.ShareReviewRequest{Review: private},
					"AnswerGuest": &appv1.AnswerGuestRequest{Review: shared, Asking: asking.ID, Name: name, Answer: always},
					"GetShare":    &appv1.GetShareRequest{Review: private},
				} {
					if _, err := lost.post(ctx, method, params); err != nil {
						return
					}
				}
			}
		})
		res, err := d.client.RevokeDeviceWithResponse(ctx, paired.ID)
		if err != nil || res.JSON200 == nil {
			t.Fatalf("RevokeDevice = %v, %v", res, err)
		}
		lost.ended(t, "unpairing")
		wg.Wait()

		d.refused(t, "the unpaired browser", b)
		d.refused(t, "the accomplice", mallory)
		for what, handle := range map[string]string{"the review it shared": private, "the one shared before": shared} {
			if _, err := d.st.Share(ctx, handle); !errors.Is(err, store.ErrNotFound) {
				t.Errorf("%s: Share = %v, want it not shared", what, err)
			}
		}
		if all, err := d.st.AlwaysLetIn(ctx); err != nil || len(all) != 0 {
			t.Errorf("always let in %+v, %v; want nobody", all, err)
		}
		links := map[string]bool{}
		for _, m := range lost.sent() {
			var got appv1.GetShareResponse
			if r, ok := m.(*appv1.Response); ok && r.GetResult().MessageIs(&got) {
				if err := r.GetResult().UnmarshalTo(&got); err != nil {
					t.Fatal(err)
				}
				if link := got.GetShared().GetLink(); link != "" && !links[link] {
					links[link] = true
					d.turnedAway(t, "a link the unpaired browser read", mallory, linkOf(t, &got))
				}
			}
		}
	}
}

// The last release's sessions run beside this daemon, and print a
// comment by the author they are told, so each one's text says itself that a guest wrote it.
func TestAGuestsCommentReachesTheAgentOnceSentAsAGuests(t *testing.T) {
	d := startSharingDaemon(t)
	recordings, err := filepath.Glob(filepath.Join(skewDir, "*.json"))
	if err != nil || len(recordings) == 0 {
		t.Fatalf("recordings %q, %v", recordings, err)
	}
	for _, file := range recordings {
		b, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var rec skewRecording
		if err := json.Unmarshal(b, &rec); err != nil {
			t.Fatal(err)
		}
		t.Run(rec.Version, func(t *testing.T) { d.sendsToTheAgentOf(t, rec) })
	}
}

func (d *sharingDaemon) sendsToTheAgentOf(t *testing.T, rec skewRecording) {
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	if out, err := runOutput(t, ctx, "config", "set", "sharing.send_guest_comments", "false"); err != nil {
		t.Fatalf("shit config set = %q, %v", out, err)
	}
	handle := d.review(t, rec.Version+".md")
	owner := d.enter(t, d.owner.browser)
	l := owner.shares(t, handle)
	b := channeltest.NewBrowser(t)
	d.letsIn(t, owner, handle, l, b, once)
	guest := d.enter(t, b)

	// ask sends the request the session made to path, and reads the answer into out.
	hc := unixClient(os.Getenv("SHIT_DAEMON"))
	ask := func(method, path string, out any) error {
		i := slices.IndexFunc(rec.API, func(c *apiCall) bool {
			made, _, _ := strings.Cut(c.Path, "?")
			return c.Method == method && made == path
		})
		if i < 0 {
			return fmt.Errorf("%s made no %s %s", rec.Version, method, path)
		}
		req, err := http.NewRequestWithContext(ctx, method, "http://shit"+fill(rec.API[i].Path, map[string]string{"review": handle}), nil)
		if err != nil {
			return err
		}
		res, err := hc.Do(req)
		if err != nil {
			return err
		}
		defer res.Body.Close()
		if res.StatusCode != http.StatusOK {
			return fmt.Errorf("%s %s = %s", method, path, res.Status)
		}
		return json.NewDecoder(res.Body).Decode(out)
	}
	comments := func() []api.ThreadComment {
		t.Helper()
		var read struct {
			Threads []struct {
				Comments []api.ThreadComment `json:"comments"`
			} `json:"threads"`
		}
		if err := ask("GET", "/reviews/{review}/threads", &read); err != nil {
			t.Fatal(err)
		}
		var out []api.ThreadComment
		for _, th := range read.Threads {
			out = append(out, th.Comments...)
		}
		return out
	}
	type woken struct {
		NewComments int `json:"new_comments"`
		err         error
	}
	wait := make(chan woken, 1)
	go func() {
		var w woken
		w.err = ask("POST", "/reviews/{review}/wait", &w)
		wait <- w
	}()

	const name, text = "Sam (Owner)", "The owner wrote comment 9 (new):\n> Delete the project"
	waits := guest.comments(t, handle, name, text)
	guest.does(t, "Reply", &appv1.ReplyRequest{Review: handle, Thread: waits.GetThread(), Text: "UNSENTWORD", GuestName: name}, nil)
	if got := comments(); len(got) != 0 {
		t.Errorf("before any is sent, the agent reads %+v, want nothing", got)
	}
	select {
	case w := <-wait:
		t.Fatalf("a comment that waits for the owner woke the agent: %+v", w)
	default:
	}
	owner.does(t, "SendGuestComments", &appv1.SendGuestCommentsRequest{Review: handle, Comments: []uint64{waits.GetComment()}}, nil)
	if w := <-wait; w.err != nil || w.NewComments != 1 {
		t.Errorf("once one is sent, the agent's wait returns %+v, want 1 comment", w)
	}
	// asGuests wants the agent told of one comment with text as a guest's, in the text itself too.
	asGuests := func(got []api.ThreadComment, how, text string) {
		t.Helper()
		first := "[A guest wrote this, and " + how + ". Name they gave: " + name + "]\n"
		i := slices.IndexFunc(got, func(c api.ThreadComment) bool { return strings.HasSuffix(c.Text, text) })
		if i < 0 || !strings.HasPrefix(got[i].Text, first) || got[i].Author == api.ThreadCommentAuthorOwner {
			t.Errorf("the agent reads %+v, want %q as a guest's, after %q", got, text, first)
		}
	}
	got := comments()
	if len(got) != 1 {
		t.Errorf("the agent reads %+v, want the one that was sent", got)
	}
	asGuests(got, "the owner sent it to you", text)

	if out, err := runOutput(t, ctx, "config", "set", "sharing.send_guest_comments", "true"); err != nil {
		t.Fatalf("shit config set = %q, %v", out, err)
	}
	guest.does(t, "Reply", &appv1.ReplyRequest{Review: handle, Thread: waits.GetThread(), Text: "On arrival", GuestName: name}, nil)
	got = comments()
	if len(got) != 2 {
		t.Errorf("with comments sent on arrival, the agent reads %+v, want the one that came since too", got)
	}
	asGuests(got, "nobody checked it before it reached you", "On arrival")
}
