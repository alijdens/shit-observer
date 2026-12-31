package channel

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"errors"
	"testing"

	"google.golang.org/protobuf/proto"

	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

// startJoin runs initiate, a browser's side of a handshake over l, in the background, and returns the first
// message it sent and how the handshake ends.
func startJoin(t *testing.T, l *link, initiate func(ctx context.Context, t Transport) (*Session, error)) ([]byte, <-chan initiated) {
	t.Helper()
	ctx := testContext(t)
	done := make(chan initiated, 1)
	go func() {
		s, err := initiate(ctx, l.device)
		done <- initiated{session: s, err: err}
	}()
	return take(t, l.toInstance), done
}

func joining(browser *ecdh.PrivateKey, link PairingLink) func(context.Context, Transport) (*Session, error) {
	return func(ctx context.Context, t Transport) (*Session, error) { return InitiateJoin(ctx, t, browser, link) }
}

func TestJoinHandshake(t *testing.T) {
	browser, key, secret := fixedECDH(t, "browser"), fixedECDH(t, "instance"), pairingSecret(7)
	l := newLink()
	first, done := startJoin(t, l, joining(browser, PairingLink{key.PublicKey().Bytes(), secret}))
	r, err := ReadJoin(key, first)
	if err != nil {
		t.Fatal(err)
	}
	want := &channelv1.JoinHello{Share: ShareID(secret), ProtocolVersion: ProtocolVersion}
	if !proto.Equal(r.Hello, want) || !bytes.Equal(r.BrowserKey, browser.PublicKey().Bytes()) {
		t.Errorf("request = %v from %x, want %v from the browser's key", r.Hello, r.BrowserKey, want)
	}
	s, err := r.Answer(testContext(t), l.instance, secret)
	if err != nil {
		t.Fatal(err)
	}
	b := waitInitiated(t, done)
	if b.err != nil {
		t.Fatal(b.err)
	}
	send(t, b.session, "hello")
	if got, err := receive(t, s); err != nil || got != "hello" {
		t.Errorf("received %q, %v", got, err)
	}
}

func TestJoinToldTheInstanceIsBusy(t *testing.T) {
	key, secret := fixedECDH(t, "instance"), pairingSecret(7)
	l := newLink()
	first, done := startJoin(t, l, joining(fixedECDH(t, "browser"), PairingLink{key.PublicKey().Bytes(), secret}))
	r, err := ReadJoin(key, first)
	if err != nil {
		t.Fatal(err)
	}
	busy, err := r.Busy(secret)
	if err != nil {
		t.Fatal(err)
	}
	if err := l.instance.Send(testContext(t), busy); err != nil {
		t.Fatal(err)
	}
	if b := waitInitiated(t, done); !errors.Is(b.err, ErrBusy) {
		t.Errorf("browser = %v, want ErrBusy", b.err)
	}
}

// A browser that holds another secret can't read the answer, so it never gets to ask.
func TestJoinRefusesAnotherSecret(t *testing.T) {
	key := fixedECDH(t, "instance")
	l := newLink()
	first, done := startJoin(t, l, joining(fixedECDH(t, "browser"), PairingLink{key.PublicKey().Bytes(), pairingSecret(8)}))
	r, err := ReadJoin(key, first)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := r.Answer(testContext(t), l.instance, pairingSecret(7)); err != nil {
		t.Fatal(err)
	}
	if b := waitInitiated(t, done); !errors.Is(b.err, ErrHandshake) {
		t.Errorf("browser = %v, want ErrHandshake", b.err)
	}
}

func TestJoinRefusesAnotherVersion(t *testing.T) {
	browser, key, secret := fixedECDH(t, "browser"), fixedECDH(t, "instance"), pairingSecret(7)
	l := newLink()
	first, done := startJoin(t, l, func(ctx context.Context, tr Transport) (*Session, error) {
		return initiateJoin(ctx, tr, browser, PairingLink{key.PublicKey().Bytes(), secret}, fixedECDH(t, "ephemeral"), ProtocolVersion+1)
	})
	r, err := ReadJoin(key, first)
	if err != nil {
		t.Fatal(err)
	}
	var instErr, browserErr *VersionError
	if _, err := r.Answer(testContext(t), l.instance, secret); !errors.As(err, &instErr) || *instErr != (VersionError{ProtocolVersion, ProtocolVersion + 1}) {
		t.Errorf("instance = %v, want a VersionError", err)
	}
	if b := waitInitiated(t, done); !errors.As(b.err, &browserErr) || *browserErr != (VersionError{ProtocolVersion + 1, ProtocolVersion}) {
		t.Errorf("browser = %v, want a VersionError", b.err)
	}
}

// The first message of one kind of handshake can't be read as another's, even with the same secret.
func TestHandshakesDontReadEachOthersMessages(t *testing.T) {
	browser, key := fixedECDH(t, "browser"), fixedECDH(t, "instance")
	link := PairingLink{key.PublicKey().Bytes(), pairingSecret(7)}
	firsts := map[string]func(context.Context, Transport) (*Session, error){
		"join": joining(browser, link),
		"pairing": func(ctx context.Context, tr Transport) (*Session, error) {
			s, _, err := InitiatePairing(ctx, tr, browser, link, "")
			return s, err
		},
		"channel": func(ctx context.Context, tr Transport) (*Session, error) {
			return Initiate(ctx, tr, browser, key.PublicKey())
		},
	}
	reads := map[string]func(first []byte) error{
		"join": func(first []byte) error {
			_, err := ReadJoin(key, first)
			return err
		},
		"pairing": func(first []byte) error {
			l := newLink()
			l.toInstance <- first
			_, err := ReadPairing(testContext(t), l.instance, key)
			return err
		},
		"channel": func(first []byte) error {
			_, err := Answer(testContext(t), key, first, paired(browser))
			return err
		},
	}
	for sent, initiate := range firsts {
		l := newLink()
		first, done := startJoin(t, l, initiate)
		l.device.Close()
		waitInitiated(t, done)
		for as, read := range reads {
			if err := read(first); (err == nil) != (as == sent) || err != nil && !errors.Is(err, ErrHandshake) {
				t.Errorf("a %s's first message read as a %s's: %v", sent, as, err)
			}
		}
	}
}
