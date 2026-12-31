package connections

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"

	"github.com/coder/websocket"

	"github.com/alijdens/shit-observer/internal/channel"
)

// maxFrame bounds a frame a device sends. Devices send requests and comments, never a doc, so this is
// far above what they need.
const maxFrame = 1 << 20

// WebSocket serves channels over WebSockets: it upgrades each request and serves the channel on it with
// serve, such as a Registry's Serve. It is the loopback transport, mounted behind the web server's Host
// and Origin guards.
func WebSocket(serve func(channel.Transport) error) http.Handler {
	return WebSocketFrom(func(t channel.Transport, _ string) error { return serve(t) })
}

// WebSocketFrom is WebSocket for serve that also takes the host the connection came from, without the
// port.
func WebSocketFrom(serve func(t channel.Transport, host string) error) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		// Accept also refuses an Origin other than the request's host, on top of the guards.
		c, err := websocket.Accept(w, req, nil)
		if err != nil {
			// Accept has written the response.
			return
		}
		c.SetReadLimit(maxFrame)
		host, _, err := net.SplitHostPort(req.RemoteAddr)
		if err != nil {
			host = req.RemoteAddr
		}
		err = serve(WebSocketTransport(c), host)
		slog.Debug("channel closed", "err", err)
	})
}

// WebSocketTransport carries a channel's frames as binary WebSocket messages.
func WebSocketTransport(c *websocket.Conn) channel.Transport {
	return wsTransport{c}
}

type wsTransport struct{ c *websocket.Conn }

func (t wsTransport) Send(ctx context.Context, frame []byte) error {
	return t.c.Write(ctx, websocket.MessageBinary, frame)
}

func (t wsTransport) Receive(ctx context.Context) ([]byte, error) {
	typ, frame, err := t.c.Read(ctx)
	if err != nil {
		// With what came of the frame, for guestTransport to count.
		return frame, err
	}
	if typ != websocket.MessageBinary {
		return nil, errors.New("text message on a channel: frames are binary")
	}
	return frame, nil
}

// Close drops the connection without a closing handshake, so a refused device learns nothing more.
func (t wsTransport) Close() error {
	return t.c.CloseNow()
}
