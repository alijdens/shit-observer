package channel

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/sha256"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

var errPipeClosed = errors.New("pipe closed")

// link is an in-memory connection whose frames the test can take, alter and put back.
type link struct {
	toInstance chan []byte
	toDevice   chan []byte
	device     *memTransport
	instance   *memTransport
}

type memTransport struct {
	send   chan<- []byte
	recv   <-chan []byte
	closed chan struct{}
	once   *sync.Once
}

func newLink() *link {
	l := &link{toInstance: make(chan []byte, 16), toDevice: make(chan []byte, 16)}
	closed, once := make(chan struct{}), &sync.Once{}
	l.device = &memTransport{send: l.toInstance, recv: l.toDevice, closed: closed, once: once}
	l.instance = &memTransport{send: l.toDevice, recv: l.toInstance, closed: closed, once: once}
	return l
}

func (m *memTransport) Send(ctx context.Context, frame []byte) error {
	select {
	case <-m.closed:
		return errPipeClosed
	default:
	}
	select {
	case m.send <- append([]byte{}, frame...):
		return nil
	case <-m.closed:
		return errPipeClosed
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Receive returns the frames sent before the link closed before reporting it closed, as a socket does.
func (m *memTransport) Receive(ctx context.Context) ([]byte, error) {
	select {
	case f := <-m.recv:
		return f, nil
	case <-m.closed:
		select {
		case f := <-m.recv:
			return f, nil
		default:
			return nil, errPipeClosed
		}
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Close closes both ends, like a socket.
func (m *memTransport) Close() error {
	m.once.Do(func() { close(m.closed) })
	return nil
}

func (m *memTransport) isClosed() bool {
	select {
	case <-m.closed:
		return true
	default:
		return false
	}
}

func take(t *testing.T, c chan []byte) []byte {
	t.Helper()
	select {
	case f := <-c:
		return f
	case <-time.After(waitTimeout):
		t.Fatal("no frame sent")
		return nil
	}
}

// fixedECDH derives a key from label, so tests and vectors are reproducible.
func fixedECDH(t testing.TB, label string) *ecdh.PrivateKey {
	t.Helper()
	d := sha256.Sum256([]byte("ecdh " + label))
	k, err := ecdh.P256().NewPrivateKey(d[:])
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// paired trusts the devices whose static keys are keys, as an instance trusts the browsers paired with it.
func paired(keys ...*ecdh.PrivateKey) Trusted {
	return func(_ context.Context, deviceKey []byte) error {
		for _, k := range keys {
			if bytes.Equal(k.PublicKey().Bytes(), deviceKey) {
				return nil
			}
		}
		return fmt.Errorf("%w: not paired", ErrUntrusted)
	}
}

type accepted struct {
	session   *Session
	deviceKey []byte
	err       error
}

// connect runs both sides of the handshake over l.
func connect(t *testing.T, l *link, device *ecdh.PrivateKey, pinned *ecdh.PublicKey, instanceKey *ecdh.PrivateKey, trusted Trusted) (*Session, error, accepted) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	done := make(chan accepted, 1)
	go func() {
		s, k, err := Accept(ctx, l.instance, instanceKey, trusted)
		done <- accepted{s, k, err}
	}()
	s, err := Initiate(ctx, l.device, device, pinned)
	return s, err, <-done
}
