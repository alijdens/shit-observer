package pairing

import (
	"context"
	"crypto/ecdh"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

// daemon serves pairing on /pair/channel and the paired browsers' channel on /channel, over WebSockets,
// as the daemon does.
func (f *fixture) daemon(t *testing.T) *httptest.Server {
	t.Helper()
	mux := http.NewServeMux()
	mux.Handle("/pair/channel", connections.WebSocketFrom(f.svc.Serve))
	mux.Handle("/channel", connections.WebSocket(f.registry(t).Serve))
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return srv
}

func dial(t *testing.T, ctx context.Context, srv *httptest.Server, path string) channel.Transport {
	t.Helper()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http")+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	return connections.WebSocketTransport(ws)
}

// openLinks opens l from each of bs over srv, and returns their sessions once their requests are pending.
func (f *fixture) openLinks(t *testing.T, ctx context.Context, srv *httptest.Server, o Offer, l channel.PairingLink, bs ...channeltest.Browser) []*channel.Session {
	t.Helper()
	type handshake struct {
		s   *channel.Session
		err error
	}
	dones := make([]chan handshake, len(bs))
	for i, b := range bs {
		dones[i] = make(chan handshake, 1)
		tr := dial(t, ctx, srv, "/pair/channel")
		go func() {
			s, _, err := channel.InitiatePairing(ctx, tr, b.ECDH, l, "Firefox on Linux")
			dones[i] <- handshake{s, err}
		}()
	}
	f.clock.waitTimers(t, AnswerDelay, len(bs))
	f.clock.advance(AnswerDelay)
	sessions := make([]*channel.Session, len(bs))
	for i, done := range dones {
		h := <-done
		if h.err != nil {
			t.Fatal(h.err)
		}
		if err := h.s.Send(ctx, &emptypb.Empty{}); err != nil {
			t.Fatal(err)
		}
		sessions[i] = h.s
	}
	f.waitRequests(t, o, func(rs []Request) bool { return len(rs) == len(bs) })
	return sessions
}

// A browser opens a link over the daemon's WebSocket, and its request is pending with the code it shows.
func TestBrowserOpensALink(t *testing.T) {
	f := newFixture(t)
	srv := f.daemon(t)
	o, l := f.offer(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	b := channeltest.NewBrowser(t)
	f.openLinks(t, ctx, srv, o, l, b)

	rs := f.status(t, o).Requests
	want := Request{Code: channel.PairingCode(l.InstanceKey, b.Key(), l.Secret), Description: "Firefox on Linux", Host: "127.0.0.1"}
	if len(rs) != 1 || rs[0].Code != want.Code || rs[0].Description != want.Description || rs[0].Host != want.Host {
		t.Errorf("pending requests = %+v, want %+v", rs, want)
	}
	if all := f.svc.List(); len(all) != 1 || len(all[0].Requests) != 1 || all[0].Requests[0].Code != want.Code {
		t.Errorf("List = %+v, want the offer with the request", all)
	}
}

// The owner approves a browser by the code it shows: it is paired and opens a channel, and the other
// browser that opened the link is told the link was used.
func TestBrowserPairedByItsCode(t *testing.T) {
	f := newFixture(t)
	srv := f.daemon(t)
	o, l := f.offer(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	owner, other := f.browser(t, l), f.browser(t, l)
	sessions := f.openLinks(t, ctx, srv, o, l, owner, other)

	if _, err := f.svc.Approve(ctx, ByCode(channel.PairingCode(l.InstanceKey, owner.Key(), l.Secret))); err != nil {
		t.Fatal(err)
	}
	told(t, sessions[0], &channelv1.PairingApproved{})
	var r channelv1.PairingRefused
	told(t, sessions[1], &r)
	if r.GetReason() != channelv1.PairingRefused_REASON_USED {
		t.Errorf("other browser's refusal = %v, want used", r.GetReason())
	}

	instance, err := ecdh.P256().NewPublicKey(l.InstanceKey)
	if err != nil {
		t.Fatal(err)
	}
	s, err := channel.Initiate(ctx, dial(t, ctx, srv, "/channel"), owner.ECDH, instance)
	if err != nil {
		t.Fatalf("channel handshake from the paired browser = %v, want it accepted", err)
	}
	s.Close()
}

// A harness denies a browser by its request's id, and the browser is told so.
func TestBrowserDeniedByItsRequestID(t *testing.T) {
	f := newFixture(t)
	srv := f.daemon(t)
	o, l := f.offer(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	sessions := f.openLinks(t, ctx, srv, o, l, f.browser(t, l))

	if _, err := f.svc.Deny(ByID(f.status(t, o).Requests[0].ID)); err != nil {
		t.Fatal(err)
	}
	told(t, sessions[0], &channelv1.PairingDenied{})
}
