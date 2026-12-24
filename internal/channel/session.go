// Package channel is the end-to-end encrypted channel between a paired browser and this instance: the
// Noise IK handshake, and the session that carries typed messages over any transport.
package channel

import (
	"context"
	"crypto/cipher"
	"encoding/binary"
	"errors"
	"fmt"
	"math"
	"sync"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

var (
	// ErrRejected means a received message was altered, replayed or out of order. The session ends.
	ErrRejected = errors.New("message rejected")
	// ErrClosed means the session was closed.
	ErrClosed = errors.New("session closed")
)

// Transport carries frames between the two ends, in order and with their boundaries, such as a
// WebSocket or a relay connection. It needn't protect them: the session does.
type Transport interface {
	Send(ctx context.Context, frame []byte) error
	Receive(ctx context.Context) ([]byte, error)
	Close() error
}

// direction tells the two directions' messages apart in the authenticated data.
type direction byte

const (
	deviceToInstance direction = 1
	instanceToDevice direction = 2
)

// half is one direction of a session.
type half struct {
	aead cipher.AEAD
	dir  direction
	seq  uint64
}

// ad is a message's authenticated data: the connection id, the direction and the sequence number.
func (h *half) ad(connID []byte) []byte {
	ad := append([]byte{}, connID...)
	ad = append(ad, byte(h.dir))
	return binary.BigEndian.AppendUint64(ad, h.seq)
}

// Session is an established channel. Send and Receive may be called concurrently with each other.
// Any error ends the session, closing its transport, since the next message's sequence number would no
// longer match; resending across connections is the job of delivery ids, not of the session.
type Session struct {
	t      Transport
	connID []byte

	sendMu sync.Mutex
	out    half
	recvMu sync.Mutex
	in     half

	mu  sync.Mutex
	err error
}

func newSession(t Transport, hs *handshake, initiator bool) *Session {
	k1, k2 := hs.sym.split()
	s := &Session{t: t, connID: hs.sym.h}
	toInstance := half{aead: newAEAD(k1), dir: deviceToInstance}
	toDevice := half{aead: newAEAD(k2), dir: instanceToDevice}
	if initiator {
		s.out, s.in = toInstance, toDevice
	} else {
		s.out, s.in = toDevice, toInstance
	}
	return s
}

// ConnectionID identifies this connection to both ends: the handshake hash, which no other connection
// shares.
func (s *Session) ConnectionID() []byte {
	return append([]byte{}, s.connID...)
}

// Send sends m as a google.protobuf.Any, so the receiver learns its type.
func (s *Session) Send(ctx context.Context, m proto.Message) error {
	a, err := anypb.New(m)
	if err != nil {
		return err
	}
	return s.SendAny(ctx, a)
}

// SendAny sends a message already wrapped in an Any, as Send does.
func (s *Session) SendAny(ctx context.Context, a *anypb.Any) error {
	pt, err := proto.MarshalOptions{Deterministic: true}.Marshal(a)
	if err != nil {
		return err
	}
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	if err := s.ended(); err != nil {
		return err
	}
	if s.out.seq == math.MaxUint64 {
		return s.end(errors.New("sequence numbers exhausted"))
	}
	frame, err := proto.Marshal(&channelv1.Frame{Kind: &channelv1.Frame_Sealed{Sealed: &channelv1.Sealed{
		Seq:        s.out.seq,
		Ciphertext: s.out.aead.Seal(nil, nonce(s.out.seq), pt, s.out.ad(s.connID)),
	}}})
	// A nonce is never used twice, even when the send fails.
	s.out.seq++
	if err != nil {
		return s.end(err)
	}
	if err := s.t.Send(ctx, frame); err != nil {
		return s.end(err)
	}
	return nil
}

// Receive returns the next message. It rejects any message that isn't the next one the peer sent on
// this connection, unaltered.
func (s *Session) Receive(ctx context.Context) (*anypb.Any, error) {
	s.recvMu.Lock()
	defer s.recvMu.Unlock()
	if err := s.ended(); err != nil {
		return nil, err
	}
	raw, err := s.t.Receive(ctx)
	if err != nil {
		return nil, s.end(err)
	}
	var f channelv1.Frame
	if err := proto.Unmarshal(raw, &f); err != nil {
		return nil, s.end(fmt.Errorf("%w: %v", ErrRejected, err))
	}
	sealed := f.GetSealed()
	if sealed == nil {
		return nil, s.end(fmt.Errorf("%w: not a sealed message", ErrRejected))
	}
	// Checked before decrypting only to tell replays and reordering apart; the nonce and the
	// authenticated data would reject them anyway.
	if sealed.GetSeq() != s.in.seq {
		return nil, s.end(fmt.Errorf("%w: sequence number %d, want %d", ErrRejected, sealed.GetSeq(), s.in.seq))
	}
	pt, err := s.in.aead.Open(nil, nonce(s.in.seq), sealed.GetCiphertext(), s.in.ad(s.connID))
	if err != nil {
		return nil, s.end(fmt.Errorf("%w: %v", ErrRejected, err))
	}
	s.in.seq++
	var a anypb.Any
	if err := proto.Unmarshal(pt, &a); err != nil {
		return nil, s.end(fmt.Errorf("%w: payload: %v", ErrRejected, err))
	}
	return &a, nil
}

// Close ends the session and closes its transport.
func (s *Session) Close() error {
	s.end(ErrClosed)
	return nil
}

func (s *Session) ended() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.err
}

// end records why the session ended, the first time, closes the transport, and returns err.
func (s *Session) end(err error) error {
	s.mu.Lock()
	first := s.err == nil
	if first {
		s.err = err
	}
	s.mu.Unlock()
	if first {
		s.t.Close()
	}
	return err
}
