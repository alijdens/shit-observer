package connections

import (
	"context"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
)

// dial opens a WebSocket to an endpoint serving f's registry.
func (f *fixture) dial(t *testing.T) *websocket.Conn {
	t.Helper()
	srv := httptest.NewServer(WebSocket(f.reg.Serve))
	t.Cleanup(srv.Close)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	return ws
}

func (f *fixture) connectWebSocket(t *testing.T, d channeltest.Browser) *channel.Session {
	t.Helper()
	ws := f.dial(t)
	// The device's frames may be as large as the instance accepts.
	ws.SetReadLimit(-1)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, WebSocketTransport(ws), d.ECDH, f.instance)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestWebSocketCarriesTheChannel(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	s := f.connectWebSocket(t, d)
	send(t, s, "hello")
	if got := f.next(t).text; got != "hello" {
		t.Fatalf("handler got %q, want hello", got)
	}
	if err := f.sendTo(t, d, "hi"); err != nil {
		t.Fatal(err)
	}
	expect(t, s, "hi")
}

func TestWebSocketBoundsFrames(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	s := f.connectWebSocket(t, d)
	// Well above the library's default limit, and within ours.
	big := strings.Repeat("x", maxFrame/2)
	send(t, s, big)
	if got := f.next(t).text; got != big {
		t.Fatalf("handler got %d bytes, want %d", len(got), len(big))
	}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	// The send itself may succeed: the instance ends the connection once it reads the frame.
	s.Send(ctx, wrapperspb.String(strings.Repeat("x", maxFrame)))
	if got, err := receive(t, s); err == nil {
		t.Fatalf("the connection is still open after a frame over the limit: received %q", got)
	}
	select {
	case r := <-f.received:
		t.Errorf("handler got %d bytes over the limit", len(r.text))
	default:
	}
}

// textAfterHandshake sends the handshake as binary messages, and later frames as text.
type textAfterHandshake struct {
	channel.Transport
	ws   *websocket.Conn
	text bool
}

func (t *textAfterHandshake) Send(ctx context.Context, frame []byte) error {
	if t.text {
		return t.ws.Write(ctx, websocket.MessageText, frame)
	}
	return t.Transport.Send(ctx, frame)
}

func TestWebSocketRefusesTextMessages(t *testing.T) {
	f := newFixture(t)
	ws := f.dial(t)
	tr := &textAfterHandshake{Transport: WebSocketTransport(ws), ws: ws}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, tr, f.pair(t).ECDH, f.instance)
	if err != nil {
		t.Fatal(err)
	}
	tr.text = true
	send(t, s, "hello")
	if got, err := receive(t, s); err == nil {
		t.Fatalf("the connection is still open after a text message: received %q", got)
	}
	select {
	case r := <-f.received:
		t.Errorf("handler got %q from a text message", r.text)
	default:
	}
}
