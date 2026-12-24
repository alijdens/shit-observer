package channel

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"

	"google.golang.org/protobuf/proto"

	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

// A pairing link carries the instance's key and a one-time secret in its fragment. The browser
// handshakes with the key as it would with a pinned one, both ends mix the secret into the handshake,
// and the browser shows a 4-digit code derived from both ends' keys and the secret, which the owner
// confirms where the agent runs.

// SecretSize is the size of an offer's secret, which is the handshake's pre-shared key.
const SecretSize = 32

const (
	pairingOfferIDContext = "S.H.I.T. pairing offer\x00"
	pairingCodeContext    = "S.H.I.T. pairing code\x00"
	instanceIDContext     = "S.H.I.T. instance id\x00"
)

// InstanceIDLen is the length of an instance id: 16 bytes as unpadded base64url.
const InstanceIDLen = 22

// ErrInvalidLink means a pairing link's fragment isn't an instance key and a secret.
var ErrInvalidLink = errors.New("invalid pairing link")

// PairingLink is what a pairing link's fragment carries.
type PairingLink struct {
	// InstanceKey is the instance's static ECDH public key, uncompressed.
	InstanceKey []byte
	Secret      []byte
}

// Fragment encodes the link's fragment: the instance key then the secret, as unpadded base64url.
func (l PairingLink) Fragment() string {
	return base64.RawURLEncoding.EncodeToString(append(append([]byte{}, l.InstanceKey...), l.Secret...))
}

// ParsePairingFragment reads a pairing link's fragment, without its '#'.
func ParsePairingFragment(fragment string) (PairingLink, error) {
	raw, err := base64.RawURLEncoding.DecodeString(fragment)
	if err != nil {
		return PairingLink{}, fmt.Errorf("%w: %v", ErrInvalidLink, err)
	}
	if len(raw) != pubLen+SecretSize {
		return PairingLink{}, fmt.Errorf("%w: %d bytes, want %d", ErrInvalidLink, len(raw), pubLen+SecretSize)
	}
	return PairingLink{InstanceKey: raw[:pubLen], Secret: raw[pubLen:]}, nil
}

// PairingOfferID is what a browser names an offer by in the pairing handshake: a hash of its secret,
// which doesn't reveal it.
func PairingOfferID(secret []byte) []byte {
	h := sha256.Sum256(append([]byte(pairingOfferIDContext), secret...))
	return h[:16]
}

// InstanceID names an instance in URLs and at the relay: a hash of its public key, uncompressed.
func InstanceID(publicKey []byte) string {
	h := sha256.Sum256(append([]byte(instanceIDContext), publicKey...))
	return base64.RawURLEncoding.EncodeToString(h[:16])
}

// ValidInstanceID says whether s has an instance id's form: 22 base64url characters.
func ValidInstanceID(s string) bool {
	if len(s) != InstanceIDLen {
		return false
	}
	for _, c := range []byte(s) {
		if !('A' <= c && c <= 'Z' || 'a' <= c && c <= 'z' || '0' <= c && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

// PairingCode is the code a pairing browser shows, from the instance's key, the browser's static ECDH
// key and the offer secret: 4 decimal digits, leading zeros kept. A key swapped by anyone between the
// two ends changes it.
func PairingCode(instanceKey, browserKey, secret []byte) string {
	h := sha256.New()
	h.Write([]byte(pairingCodeContext))
	h.Write(instanceKey)
	h.Write(browserKey)
	h.Write(secret)
	return fmt.Sprintf("%04d", binary.BigEndian.Uint32(h.Sum(nil)[:4])%10000)
}

// PairingWelcome is what the instance tells the browser in a pairing handshake.
type PairingWelcome struct {
	// Name is the instance's name, shown to the owner as text.
	Name string
}

// InitiatePairing runs a browser's side of a pairing handshake over t: key is the browser's static ECDH
// key, link what the pairing link carries and description what the browser says it is. It returns the
// session and what the instance told the browser; the caller sends the first sealed message. On failure
// it closes t.
func InitiatePairing(ctx context.Context, t Transport, key *ecdh.PrivateKey, link PairingLink, description string) (*Session, PairingWelcome, error) {
	return InitiatePairingSpeaking(ctx, t, key, link, description, ProtocolVersion)
}

// InitiatePairingSpeaking is InitiatePairing speaking version, which only tests set to another than
// ProtocolVersion, for a browser of another line.
func InitiatePairingSpeaking(ctx context.Context, t Transport, key *ecdh.PrivateKey, link PairingLink, description string, version uint32) (*Session, PairingWelcome, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, PairingWelcome{}, err
	}
	s, w, err := initiatePairing(ctx, t, key, link, description, e, version)
	if err != nil {
		t.Close()
		return nil, PairingWelcome{}, err
	}
	return s, w, nil
}

// initiatePairing speaks version, which only tests set to another than ProtocolVersion.
func initiatePairing(ctx context.Context, t Transport, key *ecdh.PrivateKey, link PairingLink, description string, e *ecdh.PrivateKey, version uint32) (*Session, PairingWelcome, error) {
	instance, err := parseECDHKey(link.InstanceKey)
	if err != nil {
		return nil, PairingWelcome{}, fmt.Errorf("%w: instance key: %v", ErrInvalidLink, err)
	}
	payload, err := proto.Marshal(&channelv1.PairingHello{
		Offer:           PairingOfferID(link.Secret),
		ProtocolVersion: version,
		Description:     description,
	})
	if err != nil {
		return nil, PairingWelcome{}, err
	}
	hs := newInitiator(pairingPattern, key, instance)
	hs.psk = link.Secret
	msg, err := hs.writeInitiation(e, payload)
	if err != nil {
		return nil, PairingWelcome{}, err
	}
	if err := sendFrame(ctx, t, &channelv1.Frame{Kind: &channelv1.Frame_HandshakeInitiation{HandshakeInitiation: msg}}); err != nil {
		return nil, PairingWelcome{}, err
	}
	f, err := receiveFrame(ctx, t)
	if err != nil {
		return nil, PairingWelcome{}, err
	}
	resp, ok := f.GetKind().(*channelv1.Frame_HandshakeResponse)
	if !ok {
		return nil, PairingWelcome{}, fmt.Errorf("%w: expected the handshake response", ErrHandshake)
	}
	if payload, err = hs.readResponse(resp.HandshakeResponse); err != nil {
		return nil, PairingWelcome{}, err
	}
	var w channelv1.PairingWelcome
	if err := proto.Unmarshal(payload, &w); err != nil {
		return nil, PairingWelcome{}, fmt.Errorf("%w: pairing welcome: %v", ErrHandshake, err)
	}
	if v := w.GetProtocolVersion(); v != version {
		return nil, PairingWelcome{}, &VersionError{Own: version, Peer: v}
	}
	return newSession(t, hs, true), PairingWelcome{Name: w.GetInstanceName()}, nil
}

// PairingRequest is a pairing handshake whose first message the instance has read and not answered
// yet. Before answering, the caller checks the offer the browser names, the code and its limits, and
// chooses when to answer, or closes it without answering.
type PairingRequest struct {
	// BrowserKey is the static ECDH key the browser handshakes with.
	BrowserKey []byte
	Hello      *channelv1.PairingHello

	t  Transport
	hs *handshake
}

// ReadPairing reads the first message of a pairing handshake over t, with key the instance's static key.
// The first message doesn't depend on the secret, so anyone who saw a link, or recorded a browser's
// first message, can make one: the browser shows it holds the secret only with its first sealed message
// after the answer. On failure it closes t.
func ReadPairing(ctx context.Context, t Transport, key *ecdh.PrivateKey) (*PairingRequest, error) {
	r, err := readPairing(ctx, t, key)
	if err != nil {
		t.Close()
		return nil, err
	}
	return r, nil
}

func readPairing(ctx context.Context, t Transport, key *ecdh.PrivateKey) (*PairingRequest, error) {
	f, err := receiveFrame(ctx, t)
	if err != nil {
		return nil, err
	}
	initiation, ok := f.GetKind().(*channelv1.Frame_HandshakeInitiation)
	if !ok {
		return nil, fmt.Errorf("%w: expected the handshake initiation", ErrHandshake)
	}
	hs := newResponder(pairingPattern, key)
	payload, err := hs.readInitiation(initiation.HandshakeInitiation)
	if err != nil {
		return nil, err
	}
	var hello channelv1.PairingHello
	if err := proto.Unmarshal(payload, &hello); err != nil {
		return nil, fmt.Errorf("%w: pairing hello: %v", ErrHandshake, err)
	}
	return &PairingRequest{BrowserKey: hs.rs.Bytes(), Hello: &hello, t: t, hs: hs}, nil
}

// Code is the code the browser shows, if secret is the offer's.
func (r *PairingRequest) Code(secret []byte) string {
	return PairingCode(r.hs.s.PublicKey().Bytes(), r.BrowserKey, secret)
}

// Answer completes the handshake with secret, the secret of the offer the browser names, and w what the
// instance tells the browser. It returns the session, whose first message from the browser shows it
// holds the secret too. On failure it closes the transport.
func (r *PairingRequest) Answer(ctx context.Context, secret []byte, w PairingWelcome) (*Session, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		r.t.Close()
		return nil, err
	}
	s, err := r.answer(ctx, secret, w, e)
	if err != nil {
		r.t.Close()
		return nil, err
	}
	return s, nil
}

func (r *PairingRequest) answer(ctx context.Context, secret []byte, w PairingWelcome, e *ecdh.PrivateKey) (*Session, error) {
	payload, err := proto.Marshal(&channelv1.PairingWelcome{ProtocolVersion: ProtocolVersion, InstanceName: w.Name})
	if err != nil {
		return nil, err
	}
	r.hs.psk = secret
	msg, err := r.hs.writeResponse(e, payload)
	if err != nil {
		return nil, err
	}
	if err := sendFrame(ctx, r.t, &channelv1.Frame{Kind: &channelv1.Frame_HandshakeResponse{HandshakeResponse: msg}}); err != nil {
		return nil, err
	}
	// Checked after answering, so the browser learns this instance's version and can tell the owner to
	// update.
	if v := r.Hello.GetProtocolVersion(); v != ProtocolVersion {
		return nil, &VersionError{Own: ProtocolVersion, Peer: v}
	}
	return newSession(r.t, r.hs, false), nil
}

// Close ends the request without answering it, so the browser learns nothing from the instance.
func (r *PairingRequest) Close() error {
	return r.t.Close()
}
