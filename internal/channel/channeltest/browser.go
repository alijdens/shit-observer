package channeltest

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"testing"

	"github.com/alijdens/shit-observer/internal/store"
)

// Browser is a browser for tests: the static key it handshakes with.
type Browser struct {
	ECDH *ecdh.PrivateKey
}

// NewBrowser returns a browser with a new key, paired with no instance.
func NewBrowser(t testing.TB) Browser {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return Browser{ECDH: k}
}

// Pair returns a new browser paired with the instance st holds.
func Pair(t testing.TB, st *store.Store) Browser {
	t.Helper()
	b := NewBrowser(t)
	b.Pair(t, st)
	return b
}

// Pair pairs b with the instance st holds, and returns its paired browser.
func (b Browser) Pair(t testing.TB, st *store.Store) store.PairedBrowser {
	t.Helper()
	p, err := st.PairBrowser(context.Background(), b.Key(), "test browser")
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// Key is the browser's public static key, which the instance knows it by.
func (b Browser) Key() []byte {
	return b.ECDH.PublicKey().Bytes()
}

// Ask has b ask into review, which it shares first if it isn't shared, and puts it where standing says.
func (b Browser) Ask(t testing.TB, st *store.Store, review string, standing store.GuestStanding) store.Guest {
	t.Helper()
	ctx := context.Background()
	if _, err := st.Share(ctx, review); errors.Is(err, store.ErrNotFound) {
		secret := make([]byte, 32)
		rand.Read(secret)
		if _, err := st.AddShare(ctx, review, secret, secret[:16]); err != nil {
			t.Fatal(err)
		}
	}
	g, err := st.AddGuest(ctx, review, b.Key(), "Ana", rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	if standing == store.GuestWaiting {
		return g
	}
	if g, err = st.SetGuestStanding(ctx, g.ID, standing); err != nil {
		t.Fatal(err)
	}
	return g
}

// Guest returns a new browser that is in, in review.
func Guest(t testing.TB, st *store.Store, review string) Browser {
	t.Helper()
	b := NewBrowser(t)
	b.Ask(t, st, review, store.GuestIn)
	return b
}

// Review returns a new review's handle.
func Review(t testing.TB, st *store.Store) string {
	t.Helper()
	r, err := st.CreateReview(context.Background(), store.NewReview{RootDir: "/work", DocPath: "spec.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	return r.Handle
}
