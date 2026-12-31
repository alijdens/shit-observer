package channel

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
)

// The handshake is Noise IK (revision 34) with P-256 for DH, so WebCrypto can run it, and departs from
// Noise in a few places.
const protocolName = "Noise_IK_P256_AESGCM_SHA256"

// prologue binds the handshake to this protocol.
var prologue = []byte("S.H.I.T. channel")

// Pairing's handshake is IKpsk2: IK, with the offer secret mixed into the second message, so only an end
// that holds the link completes it. Its prologue
// tells it apart from the channel's.
const pskProtocolName = "Noise_IKpsk2_P256_AESGCM_SHA256"

var pairingPrologue = []byte("S.H.I.T. pairing")

// A join's handshake is the pairing's with a share's secret and a prologue of its own, so no message of one
// is any use in the other.
var joinPrologue = []byte("S.H.I.T. join")

// pattern is a handshake's variant: the channel's, or a pairing's or a join's, which take a pre-shared key.
type pattern struct {
	name     string
	prologue []byte
	psk      bool
}

var (
	channelPattern = pattern{protocolName, prologue, false}
	pairingPattern = pattern{pskProtocolName, pairingPrologue, true}
	joinPattern    = pattern{pskProtocolName, joinPrologue, true}
)

const (
	pubLen = 65
	tagLen = 16
)

// ErrHandshake means the handshake messages were malformed or failed to decrypt, which is also what a
// device that pinned another instance's key gets.
var ErrHandshake = errors.New("handshake failed")

func newAEAD(key []byte) cipher.AEAD {
	block, err := aes.NewCipher(key)
	if err != nil {
		panic(err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		panic(err)
	}
	return aead
}

// nonce is Noise's AESGCM nonce: 32 zero bits, then n big-endian.
func nonce(n uint64) []byte {
	var b [12]byte
	binary.BigEndian.PutUint64(b[4:], n)
	return b[:]
}

// symmetricState is Noise's SymmetricState. Its CipherState's nonce never passes 1 within a handshake,
// so it can't run out.
type symmetricState struct {
	aead cipher.AEAD
	n    uint64
	ck   []byte
	h    []byte
}

func newSymmetricState(name string) *symmetricState {
	// The protocol names fit in the hash's 32 bytes, so h starts as the name zero-padded.
	h := make([]byte, sha256.Size)
	copy(h, name)
	return &symmetricState{ck: append([]byte{}, h...), h: h}
}

func (s *symmetricState) mixHash(data []byte) {
	h := sha256.New()
	h.Write(s.h)
	h.Write(data)
	s.h = h.Sum(nil)
}

// hkdf2 is Noise's HKDF with two outputs, which is RFC 5869 HKDF with ck as salt and empty info.
func hkdf2(ck, ikm []byte) ([]byte, []byte) {
	out, err := hkdf.Key(sha256.New, ikm, ck, "", 64)
	if err != nil {
		panic(err)
	}
	return out[:32], out[32:]
}

func (s *symmetricState) mixKey(ikm []byte) {
	var k []byte
	s.ck, k = hkdf2(s.ck, ikm)
	s.aead, s.n = newAEAD(k), 0
}

// mixKeyAndHash is Noise's MixKeyAndHash, which a psk token calls: HKDF with three outputs.
func (s *symmetricState) mixKeyAndHash(ikm []byte) {
	out, err := hkdf.Key(sha256.New, ikm, s.ck, "", 96)
	if err != nil {
		panic(err)
	}
	s.ck = out[:32]
	s.mixHash(out[32:64])
	s.aead, s.n = newAEAD(out[64:]), 0
}

func (s *symmetricState) encryptAndHash(plaintext []byte) []byte {
	ct := plaintext
	if s.aead != nil {
		ct = s.aead.Seal(nil, nonce(s.n), plaintext, s.h)
		s.n++
	}
	s.mixHash(ct)
	return ct
}

func (s *symmetricState) decryptAndHash(ct []byte) ([]byte, error) {
	pt := ct
	if s.aead != nil {
		var err error
		if pt, err = s.aead.Open(nil, nonce(s.n), ct, s.h); err != nil {
			return nil, err
		}
		s.n++
	}
	s.mixHash(ct)
	return pt, nil
}

// split returns the initiator's sending key and the responder's.
func (s *symmetricState) split() ([]byte, []byte) {
	return hkdf2(s.ck, nil)
}

// handshake is Noise's HandshakeState for IK, or IKpsk2 when its pattern takes a pre-shared key: the
// initiator (a device) knows the responder's (the instance's) static key beforehand.
//
//	<- s
//	...
//	-> e, es, s, ss
//	<- e, ee, se        (IKpsk2: e, ee, se, psk)
type handshake struct {
	p   pattern
	sym *symmetricState
	s   *ecdh.PrivateKey
	e   *ecdh.PrivateKey
	rs  *ecdh.PublicKey
	re  *ecdh.PublicKey
	// psk is the pre-shared key of an IKpsk2 handshake, which the responder sets once it has read the
	// initiation.
	psk []byte
}

// newInitiator starts the device's side; rs is the instance key it pinned, or the one the pairing link
// carries.
func newInitiator(p pattern, s *ecdh.PrivateKey, rs *ecdh.PublicKey) *handshake {
	hs := &handshake{p: p, sym: newSymmetricState(p.name), s: s, rs: rs}
	hs.sym.mixHash(p.prologue)
	hs.sym.mixHash(rs.Bytes())
	return hs
}

// newResponder starts the instance's side.
func newResponder(p pattern, s *ecdh.PrivateKey) *handshake {
	hs := &handshake{p: p, sym: newSymmetricState(p.name), s: s}
	hs.sym.mixHash(p.prologue)
	hs.sym.mixHash(s.PublicKey().Bytes())
	return hs
}

// mixEphemeral processes an e token: Noise mixes the key into the cipher key too in a psk handshake.
func (hs *handshake) mixEphemeral(pub []byte) {
	hs.sym.mixHash(pub)
	if hs.p.psk {
		hs.sym.mixKey(pub)
	}
}

// mixPSK processes the psk token at the end of the response.
func (hs *handshake) mixPSK() error {
	if !hs.p.psk {
		return nil
	}
	if len(hs.psk) != 32 {
		return fmt.Errorf("%w: pre-shared key of %d bytes, want 32", ErrHandshake, len(hs.psk))
	}
	hs.sym.mixKeyAndHash(hs.psk)
	return nil
}

func (hs *handshake) mixDH(priv *ecdh.PrivateKey, pub *ecdh.PublicKey) error {
	shared, err := priv.ECDH(pub)
	if err != nil {
		return err
	}
	hs.sym.mixKey(shared)
	return nil
}

// writeInitiation is -> e, es, s, ss, with payload.
func (hs *handshake) writeInitiation(e *ecdh.PrivateKey, payload []byte) ([]byte, error) {
	hs.e = e
	msg := e.PublicKey().Bytes()
	hs.mixEphemeral(msg)
	if err := hs.mixDH(hs.e, hs.rs); err != nil {
		return nil, err
	}
	msg = append(msg, hs.sym.encryptAndHash(hs.s.PublicKey().Bytes())...)
	if err := hs.mixDH(hs.s, hs.rs); err != nil {
		return nil, err
	}
	return append(msg, hs.sym.encryptAndHash(payload)...), nil
}

// readInitiation reads -> e, es, s, ss, and returns the payload; hs.rs is then the device's static key.
func (hs *handshake) readInitiation(msg []byte) ([]byte, error) {
	if len(msg) < pubLen+pubLen+tagLen+tagLen {
		return nil, fmt.Errorf("%w: initiation of %d bytes", ErrHandshake, len(msg))
	}
	var err error
	if hs.re, err = parseECDHKey(msg[:pubLen]); err != nil {
		return nil, fmt.Errorf("%w: ephemeral key: %v", ErrHandshake, err)
	}
	hs.mixEphemeral(msg[:pubLen])
	if err := hs.mixDH(hs.s, hs.re); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrHandshake, err)
	}
	msg = msg[pubLen:]
	rs, err := hs.sym.decryptAndHash(msg[:pubLen+tagLen])
	if err != nil {
		// Also what a device that pinned another instance's key gets.
		return nil, fmt.Errorf("%w: static key: %v", ErrHandshake, err)
	}
	if hs.rs, err = parseECDHKey(rs); err != nil {
		return nil, fmt.Errorf("%w: static key: %v", ErrHandshake, err)
	}
	if err := hs.mixDH(hs.s, hs.rs); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrHandshake, err)
	}
	payload, err := hs.sym.decryptAndHash(msg[pubLen+tagLen:])
	if err != nil {
		return nil, fmt.Errorf("%w: payload: %v", ErrHandshake, err)
	}
	return payload, nil
}

// writeResponse is <- e, ee, se (and psk), with payload.
func (hs *handshake) writeResponse(e *ecdh.PrivateKey, payload []byte) ([]byte, error) {
	hs.e = e
	msg := e.PublicKey().Bytes()
	hs.mixEphemeral(msg)
	if err := hs.mixDH(hs.e, hs.re); err != nil {
		return nil, err
	}
	if err := hs.mixDH(hs.e, hs.rs); err != nil {
		return nil, err
	}
	if err := hs.mixPSK(); err != nil {
		return nil, err
	}
	return append(msg, hs.sym.encryptAndHash(payload)...), nil
}

// readResponse reads <- e, ee, se (and psk), and returns the payload.
func (hs *handshake) readResponse(msg []byte) ([]byte, error) {
	if len(msg) < pubLen+tagLen {
		return nil, fmt.Errorf("%w: response of %d bytes", ErrHandshake, len(msg))
	}
	var err error
	if hs.re, err = parseECDHKey(msg[:pubLen]); err != nil {
		return nil, fmt.Errorf("%w: ephemeral key: %v", ErrHandshake, err)
	}
	hs.mixEphemeral(msg[:pubLen])
	if err := hs.mixDH(hs.e, hs.re); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrHandshake, err)
	}
	if err := hs.mixDH(hs.s, hs.re); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrHandshake, err)
	}
	if err := hs.mixPSK(); err != nil {
		return nil, err
	}
	payload, err := hs.sym.decryptAndHash(msg[pubLen:])
	if err != nil {
		return nil, fmt.Errorf("%w: payload: %v", ErrHandshake, err)
	}
	return payload, nil
}

func parseECDHKey(b []byte) (*ecdh.PublicKey, error) {
	// NewPublicKey also takes compressed points; one encoding per key keeps byte comparisons sound.
	if len(b) != pubLen {
		return nil, fmt.Errorf("P-256 public key of %d bytes, want %d (uncompressed)", len(b), pubLen)
	}
	return ecdh.P256().NewPublicKey(b)
}
