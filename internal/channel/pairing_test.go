package channel

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"regexp"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

type initiated struct {
	session *Session
	welcome PairingWelcome
	err     error
}

// startPairing runs a browser's side of a pairing handshake over l in the background.
func startPairing(t *testing.T, l *link, browser *ecdh.PrivateKey, link PairingLink) <-chan initiated {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	t.Cleanup(cancel)
	done := make(chan initiated, 1)
	go func() {
		s, w, err := InitiatePairing(ctx, l.device, browser, link, "Firefox on Linux")
		done <- initiated{s, w, err}
	}()
	return done
}

func waitInitiated(t *testing.T, done <-chan initiated) initiated {
	t.Helper()
	select {
	case i := <-done:
		return i
	case <-time.After(waitTimeout):
		t.Fatal("the browser's handshake didn't end")
		return initiated{}
	}
}

func testContext(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	t.Cleanup(cancel)
	return ctx
}

func pairingSecret(b byte) []byte { return bytes.Repeat([]byte{b}, SecretSize) }

// The instance reads the request, holds it as long as it chooses (the browser hears nothing meanwhile),
// then answers.
func TestPairingAnsweredAfterADelay(t *testing.T) {
	browser, key, secret := fixedECDH(t, "browser"), fixedECDH(t, "instance"), pairingSecret(7)
	l := newLink()
	done := startPairing(t, l, browser, PairingLink{key.PublicKey().Bytes(), secret})
	ctx := testContext(t)

	r, err := ReadPairing(ctx, l.instance, key)
	if err != nil {
		t.Fatal(err)
	}
	want := &channelv1.PairingHello{Offer: PairingOfferID(secret), ProtocolVersion: ProtocolVersion, Description: "Firefox on Linux"}
	if !proto.Equal(r.Hello, want) || !bytes.Equal(r.BrowserKey, browser.PublicKey().Bytes()) {
		t.Errorf("request = %v from %x, want %v from the browser's key", r.Hello, r.BrowserKey, want)
	}
	if code := PairingCode(key.PublicKey().Bytes(), browser.PublicKey().Bytes(), secret); r.Code(secret) != code {
		t.Errorf("request's code = %s, want %s", r.Code(secret), code)
	}
	select {
	case i := <-done:
		t.Fatalf("the browser's handshake ended before the answer: %+v", i)
	default:
	}
	if len(l.toDevice) != 0 {
		t.Fatal("the instance sent something before answering")
	}

	s, err := r.Answer(ctx, secret, PairingWelcome{Name: "laptop"})
	if err != nil {
		t.Fatal(err)
	}
	b := waitInitiated(t, done)
	if b.err != nil {
		t.Fatal(b.err)
	}
	if b.welcome != (PairingWelcome{Name: "laptop"}) {
		t.Errorf("welcome = %+v, want the instance's name", b.welcome)
	}
	send(t, b.session, "hello")
	if got, err := receive(t, s); err != nil || got != "hello" {
		t.Errorf("received %q, %v", got, err)
	}
}

func TestPairingClosedWithoutAnswer(t *testing.T) {
	key := fixedECDH(t, "instance")
	l := newLink()
	done := startPairing(t, l, fixedECDH(t, "browser"), PairingLink{key.PublicKey().Bytes(), pairingSecret(7)})
	r, err := ReadPairing(testContext(t), l.instance, key)
	if err != nil {
		t.Fatal(err)
	}
	r.Close()
	if b := waitInitiated(t, done); b.err == nil {
		t.Fatal("the browser's handshake succeeded without an answer")
	}
	if len(l.toDevice) != 0 {
		t.Error("the instance answered")
	}
}

// A link whose secret isn't the offer's fails at the browser, which can't read the answer; one whose
// instance key isn't the instance's fails at the instance, which can't read the request.
func TestPairingRefusesATamperedLink(t *testing.T) {
	browser, key, secret := fixedECDH(t, "browser"), fixedECDH(t, "instance"), pairingSecret(7)

	t.Run("secret", func(t *testing.T) {
		l := newLink()
		done := startPairing(t, l, browser, PairingLink{key.PublicKey().Bytes(), pairingSecret(8)})
		ctx := testContext(t)
		r, err := ReadPairing(ctx, l.instance, key)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := r.Answer(ctx, secret, PairingWelcome{}); err != nil {
			t.Fatal(err)
		}
		if b := waitInitiated(t, done); !errors.Is(b.err, ErrHandshake) {
			t.Errorf("browser = %v, want ErrHandshake", b.err)
		}
	})

	t.Run("instance key", func(t *testing.T) {
		l := newLink()
		done := startPairing(t, l, browser, PairingLink{fixedECDH(t, "other").PublicKey().Bytes(), secret})
		if _, err := ReadPairing(testContext(t), l.instance, key); !errors.Is(err, ErrHandshake) {
			t.Errorf("instance = %v, want ErrHandshake", err)
		}
		if b := waitInitiated(t, done); b.err == nil {
			t.Error("the browser's handshake succeeded")
		}
	})
}

// Ends on different versions refuse to talk, the instance only after answering, so the browser learns
// its version.
func TestPairingRefusesAnotherVersion(t *testing.T) {
	browser, key, e, secret := fixedECDH(t, "browser"), fixedECDH(t, "instance"), fixedECDH(t, "ephemeral"), pairingSecret(7)
	l := newLink()
	ctx := testContext(t)
	done := make(chan error, 1)
	go func() {
		_, _, err := initiatePairing(ctx, l.device, browser, PairingLink{key.PublicKey().Bytes(), secret}, "", e, ProtocolVersion+1)
		done <- err
	}()
	r, err := ReadPairing(ctx, l.instance, key)
	if err != nil {
		t.Fatal(err)
	}
	var instErr, browserErr *VersionError
	if _, err := r.Answer(ctx, secret, PairingWelcome{}); !errors.As(err, &instErr) || *instErr != (VersionError{ProtocolVersion, ProtocolVersion + 1}) {
		t.Errorf("instance = %v, want a VersionError", err)
	}
	if err := <-done; !errors.As(err, &browserErr) || *browserErr != (VersionError{ProtocolVersion + 1, ProtocolVersion}) {
		t.Errorf("browser = %v, want a VersionError", err)
	}
}

func TestPairingFragment(t *testing.T) {
	link := PairingLink{fixedECDH(t, "instance").PublicKey().Bytes(), pairingSecret(7)}
	got, err := ParsePairingFragment(link.Fragment())
	if err != nil || !bytes.Equal(got.InstanceKey, link.InstanceKey) || !bytes.Equal(got.Secret, link.Secret) {
		t.Fatalf("parsed %+v, %v; want %+v", got, err, link)
	}
	f := link.Fragment()
	for name, bad := range map[string]string{
		"empty":         "",
		"short":         PairingLink{link.InstanceKey, link.Secret[1:]}.Fragment(),
		"long":          PairingLink{link.InstanceKey, append(link.Secret, 0)}.Fragment(),
		"padded":        base64.URLEncoding.EncodeToString(append(link.InstanceKey, link.Secret...)),
		"not base64url": strings.Replace(f, f[:1], "+", 1),
	} {
		if _, err := ParsePairingFragment(bad); !errors.Is(err, ErrInvalidLink) {
			t.Errorf("%s fragment: err = %v, want ErrInvalidLink", name, err)
		}
	}
}

func TestShareIDIsItsOwn(t *testing.T) {
	secret := pairingSecret(7)
	want := sha256.Sum256(append([]byte("S.H.I.T. share\x00"), secret...))
	if got := ShareID(secret); !bytes.Equal(got, want[:16]) || bytes.Equal(got, PairingOfferID(secret)) {
		t.Errorf("ShareID = %x, want %x, and never the pairing offer's", got, want[:16])
	}
}

// The tail finds the secret in the link whatever instance's it is, and no other secret's.
func TestSecretTailEndsEveryLinkOfTheSecret(t *testing.T) {
	secret := make([]byte, SecretSize)
	rand.Read(secret)
	tail := SecretTail(secret)
	if len(tail) != 43 {
		t.Errorf("tail %q, want 43 characters", tail)
	}
	for range 8 {
		key, err := ecdh.P256().GenerateKey(rand.Reader)
		if err != nil {
			t.Fatal(err)
		}
		if f := (PairingLink{key.PublicKey().Bytes(), secret}).Fragment(); !strings.HasSuffix(f, tail) {
			t.Errorf("fragment %q doesn't end in %q", f, tail)
		}
	}
	secret[0] ^= 1
	if SecretTail(secret) == tail {
		t.Error("another secret has the same tail")
	}
}

func TestValidInstanceID(t *testing.T) {
	id := InstanceID(fixedECDH(t, "instance").PublicKey().Bytes())
	for _, good := range []string{id, "AZaz09-_AZaz09-_AZaz09"} {
		if !ValidInstanceID(good) {
			t.Errorf("%q isn't valid", good)
		}
	}
	for name, bad := range map[string]string{
		"empty":         "",
		"short":         id[1:],
		"long":          id + "A",
		"padded":        id + "==",
		"not base64url": "+" + id[1:],
		"standard /":    "/" + id[1:],
		"dot":           "." + id[1:],
	} {
		if ValidInstanceID(bad) {
			t.Errorf("%s id %q is valid", name, bad)
		}
	}
}

func TestPairingCode(t *testing.T) {
	instance, browser, secret := fixedECDH(t, "instance").PublicKey().Bytes(), fixedECDH(t, "browser").PublicKey().Bytes(), pairingSecret(7)
	code := PairingCode(instance, browser, secret)
	other := fixedECDH(t, "other").PublicKey().Bytes()
	for name, c := range map[string]string{
		"another instance key": PairingCode(other, browser, secret),
		"another browser key":  PairingCode(instance, other, secret),
		"another secret":       PairingCode(instance, browser, pairingSecret(8)),
	} {
		if c == code {
			t.Errorf("%s yields the same code %s", name, code)
		}
	}

	digits := regexp.MustCompile(`^[0-9]{4}$`)
	leadingZero := false
	for b := range 256 {
		c := PairingCode(instance, browser, pairingSecret(byte(b)))
		if !digits.MatchString(c) {
			t.Fatalf("code %q isn't 4 digits", c)
		}
		leadingZero = leadingZero || c[0] == '0'
	}
	if !leadingZero {
		t.Error("no secret gave a code with a leading zero")
	}
}
