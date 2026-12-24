package push

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"strings"
	"testing"
)

func b64(t *testing.T, s string) []byte {
	t.Helper()
	b, err := base64.RawURLEncoding.DecodeString(strings.Join(strings.Fields(s), ""))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// RFC 8291, section 5 and appendix A.
func TestEncryptMatchesTheRFCExample(t *testing.T) {
	ephemeral, err := ecdh.P256().NewPrivateKey(b64(t, "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
	if err != nil {
		t.Fatal(err)
	}
	got, err := encrypt(
		b64(t, "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
		b64(t, "BTBZMqHH6r4Tts7J_aSIgg"),
		[]byte("When I grow up, I want to be a watermelon"),
		ephemeral,
		b64(t, "DGv6ra1nlYgDCS1FRnbzlw"),
	)
	if err != nil {
		t.Fatal(err)
	}
	want := b64(t, `DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml
		mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT
		pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN`)
	if !bytes.Equal(got, want) {
		t.Errorf("encrypted = %s, want the RFC's %s", base64.RawURLEncoding.EncodeToString(got), base64.RawURLEncoding.EncodeToString(want))
	}
}

// decrypt is the user agent's side of RFC 8291, for a single-record body.
func decrypt(t *testing.T, ua *ecdh.PrivateKey, auth, body []byte) []byte {
	t.Helper()
	salt, rs, idLen := body[:16], binary.BigEndian.Uint32(body[16:20]), int(body[20])
	if rs != MaxBody || idLen != 65 {
		t.Fatalf("header: record size %d, key id of %d bytes, want %d and 65", rs, idLen, MaxBody)
	}
	as, err := ecdh.P256().NewPublicKey(body[21 : 21+idLen])
	if err != nil {
		t.Fatal(err)
	}
	secret, err := ua.ECDH(as)
	if err != nil {
		t.Fatal(err)
	}
	info := append(append([]byte("WebPush: info\x00"), ua.PublicKey().Bytes()...), as.Bytes()...)
	ikm, _ := hkdf.Key(sha256.New, secret, auth, string(info), 32)
	cek, _ := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: aes128gcm\x00", 16)
	nonce, _ := hkdf.Key(sha256.New, ikm, salt, "Content-Encoding: nonce\x00", 12)
	block, _ := aes.NewCipher(cek)
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, nonce, body[21+idLen:], nil)
	if err != nil {
		t.Fatal(err)
	}
	if plain[len(plain)-1] != 2 {
		t.Fatalf("padding delimiter %d, want 2", plain[len(plain)-1])
	}
	return plain[:len(plain)-1]
}

func TestEncryptUsesANewKeyAndSaltEachTime(t *testing.T) {
	ua, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	auth := make([]byte, 16)
	rand.Read(auth)
	payload := []byte(`{"title":"plan.md"}`)
	first, err := Encrypt(ua.PublicKey().Bytes(), auth, payload)
	if err != nil {
		t.Fatal(err)
	}
	second, err := Encrypt(ua.PublicKey().Bytes(), auth, payload)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(first[:16], second[:16]) || bytes.Equal(first[21:86], second[21:86]) {
		t.Error("two encryptions share a salt or an ephemeral key")
	}
	for _, body := range [][]byte{first, second} {
		if got := decrypt(t, ua, auth, body); !bytes.Equal(got, payload) {
			t.Errorf("decrypted %q, want %q", got, payload)
		}
	}
}

func TestEncryptRefusesWhatWebPushDoesnt(t *testing.T) {
	ua, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	key, auth := ua.PublicKey().Bytes(), make([]byte, 16)

	body, err := Encrypt(key, auth, make([]byte, MaxPayload))
	if err != nil {
		t.Fatalf("a payload of MaxPayload bytes: %v", err)
	}
	if len(body) != MaxBody {
		t.Errorf("its body is %d bytes, want %d", len(body), MaxBody)
	}
	if _, err := Encrypt(key, auth, make([]byte, MaxPayload+1)); err == nil {
		t.Error("a payload over MaxPayload was encrypted")
	}
	if _, err := Encrypt(key[:64], auth, nil); err == nil {
		t.Error("a malformed subscription key was accepted")
	}
	if _, err := Encrypt(key, auth[:15], nil); err == nil {
		t.Error("a short auth secret was accepted")
	}
}
