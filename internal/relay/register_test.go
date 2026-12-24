package relay

import (
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"testing"

	"github.com/alijdens/shit-observer/internal/channel"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
)

func newKey(t *testing.T) *ecdh.PrivateKey {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

func prove(t *testing.T, key *ecdh.PrivateKey, c *relayv1.Challenge) *relayv1.Proof {
	t.Helper()
	p, err := Prove(key, c)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestProofPassesTheRelaysCheckAndNamesTheInstance(t *testing.T) {
	key := newKey(t)
	ch, err := newChallenge()
	if err != nil {
		t.Fatal(err)
	}
	p, err := Prove(key, ch.message(ControlVersion))
	if err != nil {
		t.Fatal(err)
	}
	id, err := ch.verify(p)
	if err != nil {
		t.Fatal(err)
	}
	if want := channel.InstanceID(key.PublicKey().Bytes()); id != want {
		t.Errorf("id %q, want %q", id, want)
	}
	if p.GetControlVersion() != ControlVersion {
		t.Errorf("control version %d, want %d", p.GetControlVersion(), ControlVersion)
	}
}

// The older registration's connection ends after the newer one took the id, which must keep it.
func TestEndOfAReplacedRegistrationKeepsTheNewer(t *testing.T) {
	r := New(Options{})
	older := &Instance{id: "id", done: make(chan struct{})}
	newer := &Instance{id: "id", done: make(chan struct{})}
	r.instances["id"] = newer

	r.unregister(older)
	if inst, _ := r.Lookup("id"); inst != newer {
		t.Error("the newer registration lost the id")
	}
}

func TestRelayRejectsAProofOfAnotherKeyOrChallenge(t *testing.T) {
	key, other := newKey(t), newKey(t)
	ch, err := newChallenge()
	if err != nil {
		t.Fatal(err)
	}
	otherNonce := ch.message(ControlVersion)
	otherNonce.Nonce = make([]byte, nonceSize)
	otherEphemeral, err := newChallenge()
	if err != nil {
		t.Fatal(err)
	}
	otherEphemeral.nonce = ch.nonce

	cases := map[string]func() []byte{
		"MAC made with another key": func() []byte { return prove(t, other, ch.message(ControlVersion)).Mac },
		"MAC over another nonce":    func() []byte { return prove(t, key, otherNonce).Mac },
		"MAC for another ephemeral": func() []byte { return prove(t, key, otherEphemeral.message(ControlVersion)).Mac },
	}
	for name, mac := range cases {
		t.Run(name, func(t *testing.T) {
			p := prove(t, key, ch.message(ControlVersion))
			p.Mac = mac()
			if _, err := ch.verify(p); !errors.Is(err, errBadProof) {
				t.Errorf("verify: %v, want %v", err, errBadProof)
			}
		})
	}

	t.Run("not a P-256 key", func(t *testing.T) {
		p := prove(t, key, ch.message(ControlVersion))
		p.PublicKey = p.PublicKey[:33]
		if _, err := ch.verify(p); !errors.Is(err, errBadProof) {
			t.Errorf("verify: %v, want %v", err, errBadProof)
		}
	})
}
