package channel

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"fmt"

	"google.golang.org/protobuf/proto"

	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

// ProtocolVersion is the protocol this side speaks, which both hellos carry.
const ProtocolVersion = uint32(channelv1.ProtocolVersion_PROTOCOL_VERSION_CURRENT)

// VersionError means the two ends speak different protocol versions, so they refuse to talk: the
// older one needs updating. The instance tells the device its version, so both ends learn of it.
type VersionError struct {
	Own, Peer uint32
}

func (e *VersionError) Error() string {
	return fmt.Sprintf("protocol version %d, but the other end speaks %d: update shit", e.Own, e.Peer)
}

// ErrUntrusted means the instance doesn't trust the device: every handshake refusal wraps it.
var ErrUntrusted = errors.New("device not trusted")

// ErrNotPaired means the instance answered the device's handshake that it hasn't paired the device.
var ErrNotPaired = errors.New("the instance hasn't paired this device")

// Trusted decides whether the instance accepts the device whose static ECDH key is deviceKey, returning
// an error wrapping ErrUntrusted to refuse it. Any other error means it couldn't tell.
type Trusted func(ctx context.Context, deviceKey []byte) error

// Initiate runs the device's side of the handshake over t, with key the device's static ECDH key, which
// the instance trusts it by, and instance the instance key the device pinned at pairing. On failure
// it closes t; an instance that answers it hasn't paired the device fails it with ErrNotPaired.
func Initiate(ctx context.Context, t Transport, key *ecdh.PrivateKey, instance *ecdh.PublicKey) (*Session, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	s, err := initiate(ctx, t, key, instance, e, ProtocolVersion)
	if err != nil {
		t.Close()
		return nil, err
	}
	return s, nil
}

// initiate speaks version, which only tests set to another than ProtocolVersion.
func initiate(ctx context.Context, t Transport, key *ecdh.PrivateKey, instance *ecdh.PublicKey, e *ecdh.PrivateKey, version uint32) (*Session, error) {
	hs := newInitiator(channelPattern, key, instance)
	var ih channelv1.InstanceHello
	if err := exchange(ctx, t, hs, e, &channelv1.DeviceHello{ProtocolVersion: version}, &ih); err != nil {
		return nil, err
	}
	if v := ih.GetProtocolVersion(); v != version {
		return nil, &VersionError{Own: version, Peer: v}
	}
	if ih.GetNotPaired() {
		return nil, ErrNotPaired
	}
	return newSession(t, hs, true), nil
}

// exchange sends the initiation of hs with hello as its payload over t, and reads the payload of the
// response into welcome.
func exchange(ctx context.Context, t Transport, hs *handshake, e *ecdh.PrivateKey, hello, welcome proto.Message) error {
	payload, err := proto.Marshal(hello)
	if err != nil {
		return err
	}
	msg, err := hs.writeInitiation(e, payload)
	if err != nil {
		return err
	}
	raw, err := proto.Marshal(&channelv1.Frame{Kind: &channelv1.Frame_HandshakeInitiation{HandshakeInitiation: msg}})
	if err != nil {
		return err
	}
	if err := t.Send(ctx, raw); err != nil {
		return err
	}
	if raw, err = t.Receive(ctx); err != nil {
		return err
	}
	f, err := parseFrame(raw)
	if err != nil {
		return err
	}
	resp, ok := f.GetKind().(*channelv1.Frame_HandshakeResponse)
	if !ok {
		return fmt.Errorf("%w: expected the handshake response", ErrHandshake)
	}
	if payload, err = hs.readResponse(resp.HandshakeResponse); err != nil {
		return err
	}
	return readPayload(payload, welcome)
}

// Answer is what the instance, with key its static key, answers first, a device's first frame, with no
// connection. A device
// trusted accepts gets no answer here: its handshake goes on over a connection, through Accept. One
// trusted refuses with an error wrapping ErrUntrusted gets the handshake's response saying it isn't
// paired, a frame returned with that error. Anything else (a frame that isn't an initiation readable
// under key, or trusted failing otherwise) gets no answer, and the error.
func Answer(ctx context.Context, key *ecdh.PrivateKey, first []byte, trusted Trusted) ([]byte, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	_, _, answer, err := answer(ctx, key, trusted, e, ProtocolVersion, first)
	return answer, err
}

// answer is Answer speaking version, with e the ephemeral key of a "not paired" response. For a trusted
// device it returns the handshake, ready for its response, and the device's hello.
func answer(ctx context.Context, key *ecdh.PrivateKey, trusted Trusted, e *ecdh.PrivateKey, version uint32, first []byte) (*handshake, *channelv1.DeviceHello, []byte, error) {
	var hello channelv1.DeviceHello
	hs, err := readHello(channelPattern, key, first, &hello)
	if err != nil {
		return nil, nil, nil, err
	}
	err = trusted(ctx, hs.rs.Bytes())
	if err == nil {
		return hs, &hello, nil, nil
	}
	if !errors.Is(err, ErrUntrusted) {
		return nil, nil, nil, err
	}
	// Only the instance can write a response the device accepts, bound to the ephemeral key of this
	// attempt, so the device unpairs on it alone; the session it would start is never used.
	resp, rerr := writeHello(hs, e, &channelv1.InstanceHello{ProtocolVersion: version, NotPaired: true})
	if rerr != nil {
		return nil, nil, nil, rerr
	}
	return nil, nil, resp, err
}

// readHello reads first, the first frame of a handshake of pattern p with the instance whose static key is key,
// and its payload into hello. It returns the handshake, ready for its response, whose rs is the browser's key.
func readHello(p pattern, key *ecdh.PrivateKey, first []byte, hello proto.Message) (*handshake, error) {
	f, err := parseFrame(first)
	if err != nil {
		return nil, err
	}
	initiation, ok := f.GetKind().(*channelv1.Frame_HandshakeInitiation)
	if !ok {
		return nil, fmt.Errorf("%w: expected the handshake initiation", ErrHandshake)
	}
	hs := newResponder(p, key)
	payload, err := hs.readInitiation(initiation.HandshakeInitiation)
	if err != nil {
		return nil, err
	}
	if err := readPayload(payload, hello); err != nil {
		return nil, err
	}
	return hs, nil
}

func readPayload(payload []byte, into proto.Message) error {
	if err := proto.Unmarshal(payload, into); err != nil {
		return fmt.Errorf("%w: %s: %v", ErrHandshake, into.ProtoReflect().Descriptor().Name(), err)
	}
	return nil
}

// writeHello writes the handshake's response to hs's initiation, with hello as its payload, as a frame.
func writeHello(hs *handshake, e *ecdh.PrivateKey, hello proto.Message) ([]byte, error) {
	payload, err := proto.Marshal(hello)
	if err != nil {
		return nil, err
	}
	msg, err := hs.writeResponse(e, payload)
	if err != nil {
		return nil, err
	}
	return proto.Marshal(&channelv1.Frame{Kind: &channelv1.Frame_HandshakeResponse{HandshakeResponse: msg}})
}

// Accept runs the instance's side of the handshake over t, with key the instance's static key, and
// returns the session and the static key the device handshook with. It accepts only a device trusted
// accepts, failing with its error otherwise. On failure it closes t,
// after answering as Answer does: a device that isn't paired is told so, and nothing else.
func Accept(ctx context.Context, t Transport, key *ecdh.PrivateKey, trusted Trusted) (*Session, []byte, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, nil, err
	}
	s, deviceKey, err := accept(ctx, t, key, trusted, e, ProtocolVersion)
	if err != nil {
		t.Close()
		return nil, nil, err
	}
	return s, deviceKey, nil
}

// accept speaks version, which only tests set to another than ProtocolVersion.
func accept(ctx context.Context, t Transport, key *ecdh.PrivateKey, trusted Trusted, e *ecdh.PrivateKey, version uint32) (*Session, []byte, error) {
	first, err := t.Receive(ctx)
	if err != nil {
		return nil, nil, err
	}
	hs, hello, refusal, err := answer(ctx, key, trusted, e, version, first)
	if refusal != nil {
		if serr := t.Send(ctx, refusal); serr != nil {
			return nil, nil, fmt.Errorf("%w (answering it: %v)", err, serr)
		}
	}
	if err != nil {
		return nil, nil, err
	}
	resp, err := writeHello(hs, e, &channelv1.InstanceHello{ProtocolVersion: version})
	if err != nil {
		return nil, nil, err
	}
	if err := t.Send(ctx, resp); err != nil {
		return nil, nil, err
	}
	// Checked after answering, so the device learns this instance's version and can tell the owner to
	// update.
	if v := hello.GetProtocolVersion(); v != version {
		return nil, nil, &VersionError{Own: version, Peer: v}
	}
	return newSession(t, hs, false), hs.rs.Bytes(), nil
}

func parseFrame(raw []byte) (*channelv1.Frame, error) {
	var f channelv1.Frame
	if err := proto.Unmarshal(raw, &f); err != nil {
		return nil, fmt.Errorf("%w: frame: %v", ErrHandshake, err)
	}
	return &f, nil
}
