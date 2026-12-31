package daemon

import (
	"context"
	"crypto/ecdh"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/pairing"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// answerAtOnce answers pairing handshakes without their delay, and never expires an offer.
type answerAtOnce struct{}

func (answerAtOnce) Now() time.Time { return time.Now() }

func (answerAtOnce) AfterFunc(d time.Duration, f func()) func() bool {
	if d == pairing.AnswerDelay {
		go f()
		return func() bool { return false }
	}
	return func() bool { return true }
}

// pairingDaemon is a daemon serving pairing and the paired browsers, whose web server serves the
// pairing handshake and the browsers' channel, as `shit daemon run` does.
type pairingDaemon struct {
	h   *harness
	st  *store.Store
	srv *httptest.Server
	api *api.ClientWithResponses
}

func newPairingDaemon(t *testing.T) *pairingDaemon {
	t.Helper()
	st, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	// Answers every message, so a browser knows its connection is registered.
	conns := connections.New(func(context.Context, *connections.Conn, *anypb.Any, string) (proto.Message, error) {
		return wrapperspb.String("hello"), nil
	})
	pair := pairing.New("laptop", func(fragment string) string { return "http://127.0.0.1:7331/pair#" + fragment }, pairing.WithClock(answerAtOnce{}))
	h := newHarness(t, WithPairings(pair), WithDevices(conns))
	h.d.Register(Hook{Name: "connections", Start: func(ctx context.Context) error { return conns.Open(ctx, st) }, Stop: conns.Close})
	h.d.Register(Hook{Name: "pairing", Start: func(ctx context.Context) error { return pair.Open(ctx, st) }, Stop: pair.Close})
	h.runUntilCleanup(t)
	mux := http.NewServeMux()
	mux.Handle("/pair/channel", connections.WebSocketFrom(pair.Serve))
	mux.Handle("/channel", connections.WebSocket(conns.Serve))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &pairingDaemon{h: h, st: st, srv: srv, api: h.client(t)}
}

func (d *pairingDaemon) dial(t *testing.T, ctx context.Context, path string) channel.Transport {
	t.Helper()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(d.srv.URL, "http")+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	return connections.WebSocketTransport(ws)
}

// offer creates an offer through the API, and returns it with the link it holds.
func (d *pairingDaemon) offer(t *testing.T, ctx context.Context) (api.PairingOffer, channel.PairingLink) {
	t.Helper()
	res, err := d.api.CreatePairingOfferWithResponse(ctx)
	if err != nil || res.JSON201 == nil {
		t.Fatalf("CreatePairingOffer = %v, %v; want 201", res, err)
	}
	_, fragment, _ := strings.Cut(res.JSON201.Link, "#")
	l, err := channel.ParsePairingFragment(fragment)
	if err != nil {
		t.Fatal(err)
	}
	return *res.JSON201, l
}

// request opens l from b, as the pair page does, and returns its session once the API lists its request
// as pending.
func (d *pairingDaemon) request(t *testing.T, ctx context.Context, o api.PairingOffer, l channel.PairingLink, b channeltest.Browser) (*channel.Session, api.PairingRequest) {
	t.Helper()
	s, _, err := channel.InitiatePairing(ctx, d.dial(t, ctx, "/pair/channel"), b.ECDH, l, "Firefox on Linux")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Send(ctx, &emptypb.Empty{}); err != nil {
		t.Fatal(err)
	}
	// Polled, as the CLI does: the request is pending once the instance reads the message just sent.
	for {
		res, err := d.api.ListPairingRequestsWithResponse(ctx)
		if err != nil || res.JSON200 == nil {
			t.Fatalf("ListPairingRequests = %v, %v; want 200", res, err)
		}
		for _, st := range res.JSON200.Offers {
			if st.Id == o.Id && len(st.Requests) > 0 {
				return s, st.Requests[len(st.Requests)-1]
			}
		}
		select {
		case <-ctx.Done():
			t.Fatal("the browser's request isn't pending")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

func receive(t *testing.T, ctx context.Context, s *channel.Session, m proto.Message) {
	t.Helper()
	a, err := s.Receive(ctx)
	if err != nil {
		t.Fatalf("waiting for the instance's message: %v", err)
	}
	if err := a.UnmarshalTo(m); err != nil {
		t.Fatalf("instance's message %s: %v", a.GetTypeUrl(), err)
	}
}

// A browser opens a pairing link, the owner approves it by its code, and it is paired until revoked,
// which closes its channel.
func TestPairApproveListRevoke(t *testing.T) {
	d := newPairingDaemon(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()

	o, l := d.offer(t, ctx)
	if !strings.HasPrefix(o.Link, "http://127.0.0.1:7331/pair#") || !o.ExpiresAt.After(time.Now()) {
		t.Errorf("offer = %+v, want a pair link that expires later", o)
	}
	b := channeltest.NewBrowser(t)
	session, r := d.request(t, ctx, o, l, b)
	code := channel.PairingCode(l.InstanceKey, b.Key(), l.Secret)
	if r.Code != code || r.Description != "Firefox on Linux" || r.Address != "127.0.0.1" || r.Id == "" {
		t.Errorf("pending request = %+v, want code %s from Firefox on Linux at 127.0.0.1", r, code)
	}

	if open, err := d.api.GetPairingOfferWithResponse(ctx, o.Id); err != nil || open.JSON200 == nil || open.JSON200.State != api.PairingOfferStatusStateOpen || open.JSON200.Paired != nil {
		t.Fatalf("GetPairingOffer before approving = %v, %v; want open, with no pairing", open, err)
	}

	approved, err := d.api.ApprovePairingWithResponse(ctx, api.PairingRequestRef{Code: &code})
	if err != nil || approved.JSON200 == nil || approved.JSON200.Description != "Firefox on Linux" || approved.JSON200.LastSeen != nil {
		t.Fatalf("ApprovePairing = %v, %v; want 200 with the browser, never seen", approved, err)
	}
	id := approved.JSON200.Id
	receive(t, ctx, session, &channelv1.PairingApproved{})
	st, err := d.api.GetPairingOfferWithResponse(ctx, o.Id)
	if err != nil || st.JSON200 == nil || st.JSON200.State != api.PairingOfferStatusStateApproved || st.JSON200.Paired == nil || st.JSON200.Paired.Id != id {
		t.Fatalf("GetPairingOffer = %v, %v; want approved, pairing %s", st, err, id)
	}

	instance, err := ecdh.P256().NewPublicKey(l.InstanceKey)
	if err != nil {
		t.Fatal(err)
	}
	ch, err := channel.Initiate(ctx, d.dial(t, ctx, "/channel"), b.ECDH, instance)
	if err != nil {
		t.Fatalf("channel handshake from the paired browser = %v, want it accepted", err)
	}
	if err := ch.Send(ctx, wrapperspb.String("hi")); err != nil {
		t.Fatal(err)
	}
	receive(t, ctx, ch, &wrapperspb.StringValue{})
	list, err := d.api.ListDevicesWithResponse(ctx)
	if err != nil || list.JSON200 == nil || len(list.JSON200.Devices) != 1 {
		t.Fatalf("ListDevices = %v, %v; want the paired browser", list, err)
	}
	if dv := list.JSON200.Devices[0]; dv.Id != id || dv.Description != "Firefox on Linux" || dv.PairedAt.IsZero() || dv.LastSeen == nil {
		t.Errorf("paired browser = %+v, want %s, seen once its channel opened", dv, id)
	}

	revoked, err := d.api.RevokeDeviceWithResponse(ctx, id)
	if err != nil || revoked.JSON200 == nil || len(revoked.JSON200.Devices) != 1 || revoked.JSON200.Devices[0].Id != id {
		t.Fatalf("RevokeDevice = %v, %v; want 200 with the browser", revoked, err)
	}
	if revoked.JSON200.StoppedShares != 0 || revoked.JSON200.ForgottenGuests != 0 {
		t.Errorf("RevokeDevice = %+v, want no sharing ended", *revoked.JSON200)
	}
	if _, err := ch.Receive(ctx); err == nil || ctx.Err() != nil {
		t.Errorf("receiving on the revoked browser's channel = %v, want it closed", err)
	}
	if list, err := d.api.ListDevicesWithResponse(ctx); err != nil || list.JSON200 == nil || len(list.JSON200.Devices) != 0 {
		t.Errorf("ListDevices = %v, %v; want none", list, err)
	}
}

// A harness denies a browser by its request's id, and the browser is told so.
func TestDenyByID(t *testing.T) {
	d := newPairingDaemon(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	o, l := d.offer(t, ctx)
	session, r := d.request(t, ctx, o, l, channeltest.NewBrowser(t))

	denied, err := d.api.DenyPairingWithResponse(ctx, api.PairingRequestRef{Id: &r.Id})
	if err != nil || denied.JSON200 == nil || denied.JSON200.Code != r.Code || denied.JSON200.Description != "Firefox on Linux" {
		t.Fatalf("DenyPairing = %v, %v; want 200 with the request", denied, err)
	}
	receive(t, ctx, session, &channelv1.PairingDenied{})
}

// A caller claims a pending request to ask the owner about it; another's claim is refused while it holds.
func TestAskPairing(t *testing.T) {
	d := newPairingDaemon(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	o, l := d.offer(t, ctx)
	_, r := d.request(t, ctx, o, l, channeltest.NewBrowser(t))

	before := time.Now()
	asked, err := d.api.AskPairingWithResponse(ctx, api.PairingAsk{Id: r.Id, ForMs: 60_000})
	if err != nil || asked.JSON200 == nil || asked.JSON200.Request.Code != r.Code || asked.JSON200.Until.Before(before.Add(time.Minute)) {
		t.Fatalf("AskPairing = %v, %v; want 200 with the request, claimed for a minute", asked, err)
	}
	again, err := d.api.AskPairingWithResponse(ctx, api.PairingAsk{Id: r.Id, ForMs: 60_000})
	if err != nil || again.JSON409 == nil || again.JSON409.Message != pairing.ErrAsked.Error() {
		t.Errorf("AskPairing while claimed = %v, %v; want 409", again, err)
	}
	unknown, err := d.api.AskPairingWithResponse(ctx, api.PairingAsk{Id: "0123456789abcdef", ForMs: 60_000})
	if err != nil || unknown.JSON404 == nil {
		t.Errorf("AskPairing of an unknown request = %v, %v; want 404", unknown, err)
	}
}

func TestRevokeAllDevices(t *testing.T) {
	d := newPairingDaemon(t)
	ctx := context.Background()
	channeltest.Pair(t, d.st)
	channeltest.Pair(t, d.st)
	for range 2 {
		channeltest.Guest(t, d.st, channeltest.Review(t, d.st))
	}
	if _, err := d.st.LetInAlways(ctx, channeltest.NewBrowser(t).Key(), "Ana"); err != nil {
		t.Fatal(err)
	}

	res, err := d.api.RevokeAllDevicesWithResponse(ctx)
	if err != nil || res.JSON200 == nil || len(res.JSON200.Devices) != 2 {
		t.Fatalf("RevokeAllDevices = %v, %v; want the 2 browsers", res, err)
	}
	if res.JSON200.StoppedShares != 2 || res.JSON200.ForgottenGuests != 1 {
		t.Errorf("RevokeAllDevices = %+v, want 2 shares stopped and 1 guest forgotten", *res.JSON200)
	}
	if bs, err := d.st.PairedBrowsers(ctx); err != nil || len(bs) != 0 {
		t.Errorf("paired browsers = %+v, %v; want none", bs, err)
	}
}

// The errors carry a message the CLI shows as it is.
func TestPairingAndDeviceErrors(t *testing.T) {
	d := newPairingDaemon(t)
	ctx := context.Background()
	code, id := "0000", "0123456789abcdef"
	check := func(name string, status int, body []byte, err error, wantStatus int, wantMessage string) {
		t.Helper()
		if err != nil || status != wantStatus || !strings.Contains(string(body), wantMessage) {
			t.Errorf("%s = %d %s, %v; want %d with %q", name, status, body, err, wantStatus, wantMessage)
		}
	}

	a, err := d.api.ApprovePairingWithResponse(ctx, api.PairingRequestRef{Code: &code})
	check("ApprovePairing of an unknown code", a.StatusCode(), a.Body, err, http.StatusNotFound, `{"message":"no pending pairing request with code \"0000\""}`)
	dn, err := d.api.DenyPairingWithResponse(ctx, api.PairingRequestRef{Id: &id})
	check("DenyPairing of an unknown id", dn.StatusCode(), dn.Body, err, http.StatusNotFound, `{"message":"no pending pairing request with id \"0123456789abcdef\""}`)
	a, err = d.api.ApprovePairingWithResponse(ctx, api.PairingRequestRef{Code: &code, Id: &id})
	check("ApprovePairing by code and id", a.StatusCode(), a.Body, err, http.StatusUnprocessableEntity, "not both")
	dn, err = d.api.DenyPairingWithResponse(ctx, api.PairingRequestRef{})
	check("DenyPairing of nothing", dn.StatusCode(), dn.Body, err, http.StatusUnprocessableEntity, "by its code or by its id")
	r, err := d.api.RevokeDeviceWithResponse(ctx, "nope")
	check("RevokeDevice of an unknown id", r.StatusCode(), r.Body, err, http.StatusNotFound, `{"message":"no paired browser with id \"nope\""}`)
	g, err := d.api.GetPairingOfferWithResponse(ctx, "nope")
	check("GetPairingOffer of an unknown offer", g.StatusCode(), g.Body, err, http.StatusNotFound, "")
}
