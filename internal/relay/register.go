package relay

import (
	"context"
	"crypto/ecdh"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"fmt"
	"time"

	"github.com/coder/websocket"

	"github.com/alijdens/shit-observer/internal/channel"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
)

// An instance registers by proving it holds its key: it answers the relay's fresh ephemeral key and
// nonce with a MAC keyed by their ECDH shared secret. Ids are public, so without the proof anyone could
// take an id's routing over.

const (
	registrationContext = "S.H.I.T. relay registration\x00"
	nonceSize           = 32
)

// ControlVersion is the control connection's number, the only one registration compares: the relay never
// needs to know which line of the app an instance speaks.
const ControlVersion = uint32(relayv1.ControlVersion_CONTROL_VERSION_CURRENT)

var errBadProof = errors.New("the proof doesn't match the instance key")

// Prove answers the relay's challenge for the instance whose static P-256 key is key.
func Prove(key *ecdh.PrivateKey, c *relayv1.Challenge) (*relayv1.Proof, error) {
	ephemeral, err := ecdh.P256().NewPublicKey(c.GetEphemeralKey())
	if err != nil {
		return nil, fmt.Errorf("relay's ephemeral key: %w", err)
	}
	secret, err := key.ECDH(ephemeral)
	if err != nil {
		return nil, err
	}
	pub := key.PublicKey().Bytes()
	return &relayv1.Proof{PublicKey: pub, Mac: proofMAC(secret, c.GetNonce(), pub), ControlVersion: ControlVersion}, nil
}

func proofMAC(secret, nonce, publicKey []byte) []byte {
	m := hmac.New(sha256.New, secret)
	m.Write([]byte(registrationContext))
	m.Write(nonce)
	m.Write(publicKey)
	return m.Sum(nil)
}

// challenge is the relay's side of a challenge: what it sent, and the ephemeral private key.
type challenge struct {
	ephemeral *ecdh.PrivateKey
	nonce     []byte
}

func newChallenge() (challenge, error) {
	e, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return challenge{}, err
	}
	nonce := make([]byte, nonceSize)
	rand.Read(nonce)
	return challenge{e, nonce}, nil
}

func (c challenge) message(version uint32) *relayv1.Challenge {
	return &relayv1.Challenge{EphemeralKey: c.ephemeral.PublicKey().Bytes(), Nonce: c.nonce, ControlVersion: version}
}

// verify checks p answers c, and returns the instance's id.
func (c challenge) verify(p *relayv1.Proof) (string, error) {
	pub, err := ecdh.P256().NewPublicKey(p.GetPublicKey())
	if err != nil {
		return "", fmt.Errorf("%w: %v", errBadProof, err)
	}
	secret, err := c.ephemeral.ECDH(pub)
	if err != nil {
		return "", fmt.Errorf("%w: %v", errBadProof, err)
	}
	if !hmac.Equal(p.GetMac(), proofMAC(secret, c.nonce, pub.Bytes())) {
		return "", errBadProof
	}
	return channel.InstanceID(pub.Bytes()), nil
}

// versionMismatch is what the owner is told when the instance speaks another control version than the
// relay's: which side to update.
func versionMismatch(instance, relay uint32) string {
	if instance < relay {
		return fmt.Sprintf("This instance speaks relay protocol version %d and the relay %d: run `shit update`.", instance, relay)
	}
	return fmt.Sprintf("This instance speaks relay protocol version %d and the relay %d: the relay needs updating.", instance, relay)
}

// register runs the relay's side of a registration on c, from ip, and routes the instance's id to it.
func (r *Relay) register(c *websocket.Conn, ip string) (*Instance, error) {
	// The whole registration runs under the timer: closing with the idle code ends a read or write
	// that's still waiting, where one whose context expires would close with its own code.
	timer := time.AfterFunc(r.registerTimeout, func() {
		c.Close(status(relayv1.CloseCode_CLOSE_CODE_IDLE), "no proof in time")
	})
	defer timer.Stop()
	ctx := context.Background()

	ch, err := newChallenge()
	if err != nil {
		return nil, err
	}
	if err := write(ctx, c, &relayv1.RelayMessage{Message: &relayv1.RelayMessage_Challenge{Challenge: ch.message(r.controlVersion)}}); err != nil {
		return nil, err
	}
	var m relayv1.InstanceMessage
	if err := read(ctx, c, &m); err != nil {
		return nil, err
	}
	p := m.GetProof()
	if p == nil {
		return nil, protocolError("expected a proof")
	}
	if v := p.GetControlVersion(); v != r.controlVersion {
		return nil, refuse(ctx, c, relayv1.Refused_REASON_VERSION_MISMATCH, versionMismatch(v, r.controlVersion))
	}
	id, err := ch.verify(p)
	if err != nil {
		return nil, refuse(ctx, c, relayv1.Refused_REASON_BAD_PROOF, "The relay couldn't verify this instance's key.")
	}

	inst := &Instance{id: id, ip: ip, c: c, done: make(chan struct{})}
	inst.mu.Lock()
	defer inst.mu.Unlock()
	r.route(id, inst)
	if err := write(ctx, c, &relayv1.RelayMessage{Message: &relayv1.RelayMessage_Registered{Registered: &relayv1.Registered{Id: id, Push: r.pusher != nil, Joins: true}}}); err != nil {
		r.unregister(inst)
		return nil, err
	}
	if !timer.Stop() {
		r.unregister(inst)
		return nil, errors.New("no proof in time")
	}
	return inst, nil
}

// refuse tells the instance why its registration is refused, and returns the error to close it with.
func refuse(ctx context.Context, c *websocket.Conn, reason relayv1.Refused_Reason, message string) error {
	m := &relayv1.RelayMessage{Message: &relayv1.RelayMessage_Refused{Refused: &relayv1.Refused{Reason: reason, Message: message}}}
	if err := write(ctx, c, m); err != nil {
		return err
	}
	return &closeError{relayv1.CloseCode_CLOSE_CODE_REFUSED, "registration refused"}
}
