package main

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// shareLink shares the review from p, and returns what its link carries.
func (p *page) shareLink(t *testing.T, handle string) channel.PairingLink {
	t.Helper()
	p.ask(t, "ShareReview", &appv1.ShareReviewRequest{Review: handle}, &appv1.ShareReviewResponse{})
	var got appv1.GetShareResponse
	p.ask(t, "GetShare", &appv1.GetShareRequest{Review: handle}, &got)
	_, fragment, _ := strings.Cut(got.GetShared().GetLink(), "#")
	l, err := channel.ParsePairingFragment(fragment)
	if err != nil {
		t.Fatal(err)
	}
	return l
}

// joining opens a socket to the instance's join endpoint at the relay.
func (d *sharingDaemon) joining(t *testing.T) channel.Transport {
	t.Helper()
	ws, err := d.dial(t, "/join/channel", "")
	if err != nil {
		t.Fatal(err)
	}
	return connections.WebSocketTransport(ws)
}

func (d *sharingDaemon) join(t *testing.T, b channeltest.Browser, l channel.PairingLink, name *string) (*channelv1.JoinAnswer, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	return channel.Join(ctx, d.joining(t), b.ECDH, l, name)
}

// stall opens n joins with l that never ask anything.
func (d *sharingDaemon) stall(t *testing.T, l channel.PairingLink, n int) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	for range n {
		if _, err := channel.InitiateJoin(ctx, d.joining(t), channeltest.NewBrowser(t).ECDH, l); err != nil {
			t.Fatal(err)
		}
	}
}

func TestDaemonRunServesJoins(t *testing.T) {
	d := startSharingDaemon(t)
	handle := d.review(t, "spec.md")
	p := d.page(t)
	l := p.shareLink(t, handle)
	b := channeltest.NewBrowser(t)

	a, err := d.join(t, b, l, nil)
	if want := (&channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_NOT_ASKED, OwnerName: "Sam", AsksOwner: true}); err != nil || !proto.Equal(a, want) {
		t.Fatalf("joining = %v, %v; want %v", a, err, want)
	}
	name := "Zebedee"
	if a, err = d.join(t, b, l, &name); err != nil {
		t.Fatal(err)
	}
	guests, err := d.st.Guests(t.Context(), handle)
	if err != nil || len(guests) != 1 || guests[0].Name != name || guests[0].Standing != store.GuestWaiting {
		t.Fatalf("guests %+v, %v; want Zebedee waiting", guests, err)
	}
	if want := (&channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_WAITING, OwnerName: "Sam", AsksOwner: true, Code: guests[0].Code}); !proto.Equal(a, want) {
		t.Errorf("asking = %v, want %v", a, want)
	}
	if a, err = d.join(t, d.owner.browser, l, nil); err != nil || a.GetReview() != handle {
		t.Errorf("the owner's browser joining = %v, %v; want review %s", a, err, handle)
	}

	p.ask(t, "StopSharing", &appv1.StopSharingRequest{Review: handle}, &appv1.StopSharingResponse{})
	a, err = d.join(t, b, l, nil)
	if websocket.CloseStatus(err) != websocket.StatusCode(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR) {
		t.Errorf("joining a stopped share = %v, %v; want it turned away without an answer", a, err)
	}
	if log := d.log.String(); strings.Contains(log, name) || strings.Contains(log, channel.SecretTail(l.Secret)) {
		t.Errorf("the log tells who joined, or the link:\n%s", log)
	}
}

// The owner's page lets a guest in, and without asking only once the terminal says so.
func TestDaemonRunLetsGuestsIn(t *testing.T) {
	d := startSharingDaemon(t)
	handle := d.review(t, "spec.md")
	p := d.page(t)
	l := p.shareLink(t, handle)
	b, name := channeltest.NewBrowser(t), "Ana"
	if a, err := d.join(t, b, l, &name); err != nil || a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING {
		t.Fatalf("asking = %v, %v; want it to wait", a, err)
	}
	var state appv1.SubscribeReviewResponse
	p.ask(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: handle}, &state)
	asking := state.GetSnapshot().GetSharing().GetAsking()
	if len(asking) != 1 {
		t.Fatalf("asking %v, want Ana", asking)
	}
	p.ask(t, "AnswerGuest", &appv1.AnswerGuestRequest{Review: handle, Asking: asking[0].GetId(), Name: name, Answer: appv1.GuestAnswer_GUEST_ANSWER_ONCE}, &appv1.AnswerGuestResponse{})
	if a, err := d.join(t, b, l, nil); err != nil || a.GetReview() != handle {
		t.Errorf("joining once let in = %v, %v; want review %s", a, err, handle)
	}
	guest := d.owner
	guest.browser = b
	g := &page{Session: guest.connect(t, d.relay)}
	g.ask(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: handle}, &appv1.SubscribeReviewResponse{})

	if _, err := runOutput(t, t.Context(), "config", "set", "sharing.approve_guests", "false"); err != nil {
		t.Fatal(err)
	}
	p.event(t, &appv1.AsksOwnerChanged{})
	if a, err := d.join(t, channeltest.NewBrowser(t), l, &name); err != nil || a.GetReview() != handle || a.GetAsksOwner() {
		t.Errorf("asking with the setting off = %v, %v; want it in", a, err)
	}
}

// Whoever stalls joins through one link stops neither another's nor anyone who is in already.
func TestDaemonRunStalledJoinsStopNobodyElse(t *testing.T) {
	d := startSharingDaemon(t)
	handles := []string{d.review(t, "spec.md"), d.review(t, "other.md"), d.review(t, "third.md")}
	p := d.page(t)
	links := make([]channel.PairingLink, len(handles))
	for i, handle := range handles {
		links[i] = p.shareLink(t, handle)
	}
	guest := d.owner
	guest.browser = channeltest.Guest(t, d.st, handles[0])

	d.stall(t, links[0], 3)
	// More than the relay's 8 to an instance, were each held.
	for range 8 {
		if a, err := d.join(t, channeltest.NewBrowser(t), links[0], nil); !errors.Is(err, channel.ErrBusy) {
			t.Fatalf("a 4th join of one share = %v, %v; want ErrBusy", a, err)
		}
	}
	if a, err := d.join(t, channeltest.NewBrowser(t), links[1], nil); err != nil {
		t.Errorf("joining another share = %v, %v; want an answer", a, err)
	}

	d.stall(t, links[1], 3)
	d.stall(t, links[2], 2)
	if a, err := d.join(t, channeltest.NewBrowser(t), links[2], nil); !errors.Is(err, channel.ErrBusy) {
		t.Errorf("a 9th join = %v, %v; want ErrBusy", a, err)
	}
	d.page(t).ask(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: handles[0]}, &appv1.SubscribeReviewResponse{})
	g := &page{Session: guest.connect(t, d.relay)}
	g.ask(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: handles[0]}, &appv1.SubscribeReviewResponse{})
}

// The daemon serves no join where it has no relay: nothing is shared there.
func TestLoopbackServesNoJoin(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), waitTimeout)
	defer cancel()
	env := socketEnv(t)
	e := pair(t, env)
	url := startDaemonRun(t, env)
	ws, _, err := websocket.Dial(ctx, wsURL(url, "/i/"+e.id+"/join/channel"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {url}}})
	if err == nil {
		ws.CloseNow()
		t.Error("the join endpoint opened on loopback")
	}
}
