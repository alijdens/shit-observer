package channeltest

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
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
