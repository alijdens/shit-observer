// Package channeltest has an in-memory channel transport for tests.
package channeltest

import (
	"context"
	"errors"
	"sync"
)

// ErrClosed is returned by a closed pipe's Send and Receive.
var ErrClosed = errors.New("pipe closed")

// Transport is one end of a Pipe. It implements channel.Transport.
type Transport struct {
	send   chan<- []byte
	recv   <-chan []byte
	closed chan struct{}
	once   *sync.Once
}

// Pipe returns the two ends of an in-memory connection. Closing either end closes both, like a socket.
func Pipe() (*Transport, *Transport) {
	ab, ba := make(chan []byte, 16), make(chan []byte, 16)
	closed, once := make(chan struct{}), &sync.Once{}
	return &Transport{send: ab, recv: ba, closed: closed, once: once},
		&Transport{send: ba, recv: ab, closed: closed, once: once}
}

func (t *Transport) Send(ctx context.Context, frame []byte) error {
	if t.Closed() {
		return ErrClosed
	}
	select {
	case t.send <- append([]byte{}, frame...):
		return nil
	case <-t.closed:
		return ErrClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Receive returns the frames sent before the pipe closed before reporting it closed, as a socket does.
func (t *Transport) Receive(ctx context.Context) ([]byte, error) {
	select {
	case f := <-t.recv:
		return f, nil
	case <-t.closed:
		select {
		case f := <-t.recv:
			return f, nil
		default:
			return nil, ErrClosed
		}
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (t *Transport) Close() error {
	t.once.Do(func() { close(t.closed) })
	return nil
}

// Closed reports whether the pipe is closed.
func (t *Transport) Closed() bool {
	select {
	case <-t.closed:
		return true
	default:
		return false
	}
}

// Done is closed once the pipe is.
func (t *Transport) Done() <-chan struct{} {
	return t.closed
}
