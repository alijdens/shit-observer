package store

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func newBrowserKey(t *testing.T) []byte {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k.PublicKey().Bytes()
}

func pairBrowser(t *testing.T, s *Store, key []byte, description string) PairedBrowser {
	t.Helper()
	b, err := s.PairBrowser(context.Background(), key, description)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestPairBrowserAndLookUpByKey(t *testing.T) {
	ctx := context.Background()
	clock := newClock()
	path := filepath.Join(t.TempDir(), "shit.db")
	s := open(t, path, clock)
	key := newBrowserKey(t)
	paired := pairBrowser(t, s, key, "Firefox on Linux")
	if len(paired.ID) != 8 || !bytes.Equal(paired.StaticKey, key) || paired.Description != "Firefox on Linux" ||
		!paired.PairedAt.Equal(clock.Now()) || !paired.LastSeen.IsZero() {
		t.Errorf("paired = %+v, want an 8-character id, the key, its description, paired now, never seen", paired)
	}
	s.Close()

	s = open(t, path, clock)
	got, err := s.PairedBrowser(ctx, key)
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != paired.ID || !bytes.Equal(got.StaticKey, key) || got.Description != paired.Description || !got.PairedAt.Equal(paired.PairedAt) {
		t.Errorf("looked up = %+v, want %+v", got, paired)
	}
	if _, err := s.PairedBrowser(ctx, newBrowserKey(t)); !errors.Is(err, ErrNotFound) {
		t.Errorf("looking up an unpaired key = %v, want ErrNotFound", err)
	}
}

func TestPairingAgainUpdatesTheDescriptionOnly(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	key := newBrowserKey(t)
	first := pairBrowser(t, s, key, "Firefox")
	clock.Advance(time.Hour)
	again := pairBrowser(t, s, key, "Firefox 140 on Linux")
	if again.ID != first.ID || !again.PairedAt.Equal(first.PairedAt) || again.Description != "Firefox 140 on Linux" {
		t.Errorf("paired again = %+v, want id %s, paired at %v, the new description", again, first.ID, first.PairedAt)
	}
	all, err := s.PairedBrowsers(ctx)
	if err != nil || len(all) != 1 || all[0].Description != "Firefox 140 on Linux" {
		t.Errorf("paired browsers = %+v, %v; want the one, with the new description", all, err)
	}
}

func TestPairBrowserRefusesKeysThatArentUncompressedP256(t *testing.T) {
	s, _ := newStore(t)
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	x25519, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	notOnCurve := bytes.Clone(k.PublicKey().Bytes())
	notOnCurve[64] ^= 1
	for name, key := range map[string][]byte{
		"empty":        nil,
		"X25519":       x25519.PublicKey().Bytes(),
		"not on curve": notOnCurve,
	} {
		if _, err := s.PairBrowser(context.Background(), key, "x"); err == nil {
			t.Errorf("pairing a key %s succeeded", name)
		}
	}
	if all, _ := s.PairedBrowsers(context.Background()); len(all) != 0 {
		t.Errorf("paired browsers = %+v, want none", all)
	}
}

func TestPairedBrowserDescription(t *testing.T) {
	s, _ := newStore(t)
	long := strings.Repeat("é", 99) + "xyz"
	for _, tc := range []struct{ name, in, want string }{
		{"kept", "Safari on iPhone", "Safari on iPhone"},
		{"control characters removed", "Fire\x1b[2Jfox\r\n on\tLinux\u0085", "Fire[2Jfox onLinux"},
		{"at most 100 characters", long, strings.Repeat("é", 99) + "x"},
		{"empty", "", "Unknown browser"},
		{"blank", " \t ", "Unknown browser"},
		{"only control characters", "\x00\x07", "Unknown browser"},
	} {
		if got := pairBrowser(t, s, newBrowserKey(t), tc.in); got.Description != tc.want {
			t.Errorf("%s: description %q, want %q", tc.name, got.Description, tc.want)
		}
	}
}

func TestListAndMarkPairedBrowsersSeen(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	a := pairBrowser(t, s, newBrowserKey(t), "A")
	clock.Advance(time.Minute)
	b := pairBrowser(t, s, newBrowserKey(t), "B")
	if a.ID == b.ID {
		t.Fatalf("two browsers share id %s", a.ID)
	}
	clock.Advance(time.Minute)
	if err := s.MarkBrowserSeen(ctx, b.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.MarkBrowserSeen(ctx, "unknown"); !errors.Is(err, ErrNotFound) {
		t.Errorf("marking an unknown browser seen = %v, want ErrNotFound", err)
	}
	all, err := s.PairedBrowsers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(all) != 2 || all[0].ID != a.ID || all[1].ID != b.ID {
		t.Fatalf("paired browsers = %+v, want A then B", all)
	}
	if !all[0].LastSeen.IsZero() || !all[1].LastSeen.Equal(clock.Now()) {
		t.Errorf("last seen: A %v, B %v; want A never, B now", all[0].LastSeen, all[1].LastSeen)
	}
}

func TestRemovedBrowserIsNoLongerFound(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	aKey, bKey, cKey := newBrowserKey(t), newBrowserKey(t), newBrowserKey(t)
	a := pairBrowser(t, s, aKey, "A")
	b := pairBrowser(t, s, bKey, "B")
	c := pairBrowser(t, s, cKey, "C")

	removed, err := s.RemovePairedBrowser(ctx, a.ID)
	if err != nil {
		t.Fatal(err)
	}
	if removed.ID != a.ID || !bytes.Equal(removed.StaticKey, aKey) {
		t.Errorf("removed = %+v, want A", removed)
	}
	if _, err := s.PairedBrowser(ctx, aKey); !errors.Is(err, ErrNotFound) {
		t.Errorf("looking up a removed key = %v, want ErrNotFound", err)
	}
	if _, err := s.RemovePairedBrowser(ctx, a.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("removing it again = %v, want ErrNotFound", err)
	}
	if err := s.MarkBrowserSeen(ctx, a.ID); !errors.Is(err, ErrNotFound) {
		t.Errorf("marking a removed browser seen = %v, want ErrNotFound", err)
	}
	if all, _ := s.PairedBrowsers(ctx); len(all) != 2 || all[0].ID != b.ID || all[1].ID != c.ID {
		t.Errorf("paired browsers = %+v, want B and C", all)
	}

	removedAll, err := s.RemovePairedBrowsers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(removedAll) != 2 {
		t.Errorf("removed all = %+v, want B and C", removedAll)
	}
	for _, key := range [][]byte{bKey, cKey} {
		if _, err := s.PairedBrowser(ctx, key); !errors.Is(err, ErrNotFound) {
			t.Errorf("looking up a key after removing all = %v, want ErrNotFound", err)
		}
	}
	if all, _ := s.PairedBrowsers(ctx); len(all) != 0 {
		t.Errorf("paired browsers = %+v, want none", all)
	}
}

func TestRemovingBrowsersDropsTheirDeliveries(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	aKey, bKey, cKey := newBrowserKey(t), newBrowserKey(t), newBrowserKey(t)
	a := pairBrowser(t, s, aKey, "A")
	pairBrowser(t, s, bKey, "B")
	pairBrowser(t, s, cKey, "C")
	for i, key := range [][]byte{aKey, bKey, cKey} {
		if err := s.AddOutboundDelivery(ctx, key, string(rune('a'+i)), []byte("m")); err != nil {
			t.Fatal(err)
		}
	}
	waiting := func(key []byte) int {
		t.Helper()
		ds, err := s.OutboundDeliveries(ctx, key, 0)
		if err != nil {
			t.Fatal(err)
		}
		return len(ds)
	}

	if _, err := s.RemovePairedBrowser(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	if n := waiting(aKey); n != 0 {
		t.Errorf("%d deliveries wait for the removed browser, want none", n)
	}
	if waiting(bKey) != 1 || waiting(cKey) != 1 {
		t.Error("removing a browser dropped another's deliveries")
	}

	if _, err := s.RemovePairedBrowsers(ctx); err != nil {
		t.Fatal(err)
	}
	if waiting(bKey) != 0 || waiting(cKey) != 0 {
		t.Error("removing every browser left deliveries waiting")
	}
}
