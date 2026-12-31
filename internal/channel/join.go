package channel

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"fmt"

	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

// A share link carries what a pairing link does, with a share's secret. A browser that opened it joins: a
// handshake that proves it holds the secret and its own key, one question and one answer.

// ErrBusy means the instance answered that too many browsers are joining at once.
var ErrBusy = errors.New("too many browsers are joining at once")

// Join runs a browser's side of a join over t, and closes it: key is the browser's static ECDH key, and link
// what the share link carries. It asks to be let in under name, or only where the browser stands when name is
// nil, and returns the answer.
func Join(ctx context.Context, t Transport, key *ecdh.PrivateKey, link PairingLink, name *string) (*channelv1.JoinAnswer, error) {
	s, err := InitiateJoin(ctx, t, key, link)
	if err != nil {
		return nil, err
	}
	defer s.Close()
	if err := s.Send(ctx, &channelv1.JoinQuestion{Name: name}); err != nil {
		return nil, err
	}
	m, err := s.Receive(ctx)
	if err != nil {
		return nil, err
	}
	var a channelv1.JoinAnswer
	if err := m.UnmarshalTo(&a); err != nil {
		return nil, err
	}
	return &a, nil
}

// InitiateJoin runs the handshake alone of Join, and returns the session its question goes on. On failure it
// closes t.
func InitiateJoin(ctx context.Context, t Transport, key *ecdh.PrivateKey, link PairingLink) (*Session, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Close()
		return nil, err
	}
	s, err := initiateJoin(ctx, t, key, link, e, ProtocolVersion)
	if err != nil {
		t.Close()
		return nil, err
	}
	return s, nil
}

// initiateJoin speaks version, which only tests set to another than ProtocolVersion.
func initiateJoin(ctx context.Context, t Transport, key *ecdh.PrivateKey, link PairingLink, e *ecdh.PrivateKey, version uint32) (*Session, error) {
	instance, err := parseECDHKey(link.InstanceKey)
	if err != nil {
		return nil, fmt.Errorf("%w: instance key: %v", ErrInvalidLink, err)
	}
	hs := newInitiator(joinPattern, key, instance)
	hs.psk = link.Secret
	var w channelv1.JoinWelcome
	if err := exchange(ctx, t, hs, e, &channelv1.JoinHello{Share: ShareID(link.Secret), ProtocolVersion: version}, &w); err != nil {
		return nil, err
	}
	if v := w.GetProtocolVersion(); v != version {
		return nil, &VersionError{Own: version, Peer: v}
	}
	if w.GetBusy() {
		return nil, ErrBusy
	}
	return newSession(t, hs, true), nil
}

// JoinRequest is a join whose first message the instance has read and not answered yet.
type JoinRequest struct {
	// BrowserKey is the static ECDH key the browser handshakes with.
	BrowserKey []byte
	Hello      *channelv1.JoinHello

	hs *handshake
}

// ReadJoin reads first, the first frame of a join, with key the instance's static key. As a pairing's, it can be
// a recorded one, and doesn't show that the browser holds the secret: its first sealed message does.
func ReadJoin(key *ecdh.PrivateKey, first []byte) (*JoinRequest, error) {
	var hello channelv1.JoinHello
	hs, err := readHello(joinPattern, key, first, &hello)
	if err != nil {
		return nil, err
	}
	return &JoinRequest{BrowserKey: hs.rs.Bytes(), Hello: &hello, hs: hs}, nil
}

// Busy returns the frame that answers r that too many browsers are joining, which ends the join, with secret
// the share's. r isn't answered again.
func (r *JoinRequest) Busy(secret []byte) ([]byte, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	return r.welcome(secret, e, &channelv1.JoinWelcome{ProtocolVersion: ProtocolVersion, Busy: true})
}

// Answer completes the handshake over t with secret, the secret of the share the browser names, and returns the
// session, whose first message from the browser shows it holds the secret too. On failure it closes t.
func (r *JoinRequest) Answer(ctx context.Context, t Transport, secret []byte) (*Session, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Close()
		return nil, err
	}
	s, err := r.answer(ctx, t, secret, e)
	if err != nil {
		t.Close()
		return nil, err
	}
	return s, nil
}

func (r *JoinRequest) answer(ctx context.Context, t Transport, secret []byte, e *ecdh.PrivateKey) (*Session, error) {
	resp, err := r.welcome(secret, e, &channelv1.JoinWelcome{ProtocolVersion: ProtocolVersion})
	if err != nil {
		return nil, err
	}
	if err := t.Send(ctx, resp); err != nil {
		return nil, err
	}
	// Checked after answering, so the page learns the instance's line and moves to its app.
	if v := r.Hello.GetProtocolVersion(); v != ProtocolVersion {
		return nil, &VersionError{Own: ProtocolVersion, Peer: v}
	}
	return newSession(t, r.hs, false), nil
}

func (r *JoinRequest) welcome(secret []byte, e *ecdh.PrivateKey, w *channelv1.JoinWelcome) ([]byte, error) {
	r.hs.psk = secret
	return writeHello(r.hs, e, w)
}
