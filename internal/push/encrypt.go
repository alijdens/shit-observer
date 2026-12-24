package push

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
)

const (
	// MaxBody is the largest push message body every push service takes (RFC 8030, section 7.2).
	MaxBody = 4096
	// headerSize is the aes128gcm header: salt, record size, key id length, and the 65-byte key id.
	headerSize = 16 + 4 + 1 + 65
	// MaxPayload is the largest payload Encrypt takes: MaxBody less the header, the padding delimiter and
	// the AES-GCM tag (RFC 8291, section 4).
	MaxPayload = MaxBody - headerSize - 1 - 16
)

// Encrypt encrypts payload to the push subscription with the public key p256dh and the authentication
// secret auth, as Web Push requires (RFC 8291): one aes128gcm record, under a new ephemeral key and salt.
// The result is the push message's body. It refuses a payload over MaxPayload.
func Encrypt(p256dh, auth, payload []byte) ([]byte, error) {
	ephemeral, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	return encrypt(p256dh, auth, payload, ephemeral, salt)
}

// encrypt is Encrypt with the ephemeral key and the salt given, which the RFC's worked example fixes.
func encrypt(p256dh, auth, payload []byte, ephemeral *ecdh.PrivateKey, salt []byte) ([]byte, error) {
	if len(payload) > MaxPayload {
		return nil, fmt.Errorf("push payload of %d bytes is over Web Push's %d", len(payload), MaxPayload)
	}
	ua, err := ecdh.P256().NewPublicKey(p256dh)
	if err != nil {
		return nil, fmt.Errorf("push subscription key: %w", err)
	}
	if len(auth) != 16 {
		return nil, fmt.Errorf("push subscription auth is %d bytes, not 16", len(auth))
	}
	secret, err := ephemeral.ECDH(ua)
	if err != nil {
		return nil, err
	}
	as := ephemeral.PublicKey().Bytes()
	// RFC 8291, section 3.4.
	keyInfo := append(append([]byte("WebPush: info\x00"), p256dh...), as...)
	ikm, err := hkdf.Key(sha256.New, secret, auth, string(keyInfo), 32)
	if err != nil {
		return nil, err
	}
	// RFC 8188, section 2.2 and 2.3.
	cek, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, err
	}
	nonce, err := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	body := make([]byte, 0, headerSize+len(payload)+1+gcm.Overhead())
	body = append(body, salt...)
	body = binary.BigEndian.AppendUint32(body, MaxBody)
	body = append(body, byte(len(as)))
	body = append(body, as...)
	// A single record, so the last: its padding delimiter is 2.
	plain := append(append(make([]byte, 0, len(payload)+1), payload...), 2)
	return gcm.Seal(body, nonce, plain, nil), nil
}
