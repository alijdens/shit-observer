package connections

import (
	"context"
	"errors"
	"io"
	"net"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/coder/websocket"

	"github.com/alijdens/shit-observer/internal/channel"
)

// A relay counts a browser's bytes before it passes them on, so those on their way when a guest's connection
// ends are part of the instance's day there. The guest picks that moment, so the instance has the relay end the
// connection and counts what still arrives, rather than drop it.

const (
	// hearOutFor bounds how long the instance waits for the relay to end a guest's connection.
	hearOutFor = 5 * time.Second
	// relayHolds is what the relay may have counted and not passed on when a connection ends: its buffer.
	relayHolds = 32 << 10
	// maxUnheard stands for what was on its way on a connection that broke: about what the sockets between
	// the relay and the instance hold.
	maxUnheard = 4 << 20
	// quietFor is how long a read has to have waited to tell that it was waiting when the connection broke: one
	// that starts on a broken connection fails at once.
	quietFor = time.Second
)

// RelayedTransport is WebSocketTransport for the dial-back c to a relay.
func RelayedTransport(c *websocket.Conn) channel.Transport {
	return relayedTransport{wsTransport{c}}
}

type relayedTransport struct{ wsTransport }

// hearing is a guest's end of a relayedTransport. A read given up on, or close, leaves the socket open for
// hearOut, which the library's own would drop. receive and hearOut are never called concurrently.
type hearing struct {
	ws     wsTransport
	closed context.Context
	close  context.CancelFunc
	// reading gets what the read in progress reads; nil when there is none.
	reading chan heard
	// err is what ended the socket's reads, and quiet whether the socket had nothing for that read for quietFor.
	err   error
	quiet bool
	// broke is whether a write may have been told that the connection broke. The system says so once, to a read
	// or a write, and the reads after it end as if the relay had closed.
	broke atomic.Bool
}

type heard struct {
	frame []byte
	err   error
	quiet bool
}

func newHearing(ws wsTransport) *hearing {
	h := &hearing{ws: ws}
	h.closed, h.close = context.WithCancel(context.Background())
	return h
}

func (h *hearing) send(ctx context.Context, frame []byte) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(h.closed, cancel)()
	return h.wrote(h.ws.Send(ctx, frame))
}

// wrote notes what err, a write's, says of the connection, and returns it.
func (h *hearing) wrote(err error) error {
	// EPIPE comes after the relay closed, or after another call was told that the connection broke. A write given
	// up on may have been told too, and was waiting for a relay that didn't read, whose close is then a reset.
	if err != nil && !errors.Is(err, syscall.EPIPE) {
		h.broke.Store(true)
	}
	return err
}

func (h *hearing) receive(ctx context.Context) ([]byte, error) {
	return h.next(ctx, h.closed.Done())
}

func (h *hearing) next(ctx context.Context, closed <-chan struct{}) ([]byte, error) {
	if h.reading == nil {
		reading := make(chan heard, 1)
		h.reading = reading
		go func() {
			start := time.Now()
			frame, err := h.ws.Receive(context.Background())
			reading <- heard{frame, err, len(frame) == 0 && endedReading(err) && time.Since(start) >= quietFor}
		}()
	}
	select {
	case r := <-h.reading:
		h.reading, h.err, h.quiet = nil, r.err, r.quiet
		return r.frame, r.err
	case <-closed:
		return nil, ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// endedReading reports whether err, a receive's, came of reading the socket. A receive also answers the relay's
// pings, and while an answer waits to be written nothing is read.
func endedReading(err error) bool {
	var op *net.OpError
	return errors.Is(err, io.EOF) || errors.As(err, &op) && op.Op == "read"
}

// hearOut ends the connection, passing count the size of each frame that still arrives until count fails, and
// returns how many more bytes the relay may have counted.
func (h *hearing) hearOut(ctx context.Context, count func(n int) error) (unheard int) {
	defer h.ws.Close()
	ctx, cancel := context.WithTimeout(ctx, hearOutFor)
	defer cancel()
	if h.err == nil {
		unheard = relayHolds
		told := make(chan struct{})
		go func() {
			defer close(told)
			// A relay ends a connection on a text message. The library's Close would tell it to as well, but
			// throws away what arrives after without saying how much.
			h.wrote(h.ws.c.Write(ctx, websocket.MessageText, nil))
		}()
		for h.err == nil && ctx.Err() == nil {
			frame, _ := h.next(ctx, nil)
			if count(len(frame)) != nil {
				return unheard
			}
		}
		// It may be the one told that the connection broke.
		<-told
	}
	return max(unheard, h.lost())
}

// lost returns how many bytes may have been thrown away on their way, once the socket's reads ended or were
// given up on.
func (h *hearing) lost() int {
	switch {
	case websocket.CloseStatus(h.err) != -1:
		return 0
	case !h.broke.Load() && (errors.Is(h.err, io.EOF) || errors.Is(h.err, io.ErrUnexpectedEOF)):
		// The relay closed, in the middle of a frame or not, and all it sent came before.
		return 0
	case h.quiet && !errors.Is(h.err, net.ErrClosed):
		// The instance had read all that reached it. net.ErrClosed is its own end, closed under a write that
		// was given up on.
		return relayHolds
	}
	return maxUnheard
}
