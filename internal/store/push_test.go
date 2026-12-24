package store

import (
	"bytes"
	"context"
	"errors"
	"strings"
	"testing"
)

func newPushSubscription(t *testing.T, browser, endpoint string) PushSubscription {
	t.Helper()
	return PushSubscription{Browser: browser, Endpoint: endpoint, P256DH: newBrowserKey(t), Auth: bytes.Repeat([]byte{7}, 16)}
}

func pushSubscriptions(t *testing.T, s *Store) map[string]PushSubscription {
	t.Helper()
	subs, err := s.PushSubscriptions(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]PushSubscription{}
	for _, sub := range subs {
		out[sub.Browser] = sub
	}
	return out
}

func samePushSubscription(a, b PushSubscription) bool {
	return a.Browser == b.Browser && a.Endpoint == b.Endpoint && bytes.Equal(a.P256DH, b.P256DH) && bytes.Equal(a.Auth, b.Auth)
}

func TestSetPushSubscriptionReplacesTheBrowsersOwn(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	a := pairBrowser(t, s, newBrowserKey(t), "A")
	b := pairBrowser(t, s, newBrowserKey(t), "B")
	first := newPushSubscription(t, a.ID, "https://push.example/a1")
	other := newPushSubscription(t, b.ID, "https://push.example/b")
	for _, sub := range []PushSubscription{first, other} {
		if err := s.SetPushSubscription(ctx, sub); err != nil {
			t.Fatal(err)
		}
	}
	second := newPushSubscription(t, a.ID, "https://push.example/a2")
	if err := s.SetPushSubscription(ctx, second); err != nil {
		t.Fatal(err)
	}
	got := pushSubscriptions(t, s)
	if len(got) != 2 || !samePushSubscription(got[a.ID], second) || !samePushSubscription(got[b.ID], other) {
		t.Errorf("subscriptions = %+v, want A's second and B's", got)
	}

	if err := s.RemovePushSubscription(ctx, a.ID); err != nil {
		t.Fatal(err)
	}
	if err := s.RemovePushSubscription(ctx, a.ID); err != nil {
		t.Errorf("removing a removed subscription = %v, want nil", err)
	}
	if got := pushSubscriptions(t, s); len(got) != 1 || !samePushSubscription(got[b.ID], other) {
		t.Errorf("subscriptions = %+v, want B's alone", got)
	}
}

func TestSetPushSubscriptionRefuses(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	a := pairBrowser(t, s, newBrowserKey(t), "A")
	for _, tc := range []struct {
		name string
		edit func(*PushSubscription)
	}{
		{"http endpoint", func(sub *PushSubscription) { sub.Endpoint = "http://push.example/a" }},
		{"no scheme", func(sub *PushSubscription) { sub.Endpoint = "push.example/a" }},
		{"no host", func(sub *PushSubscription) { sub.Endpoint = "https:///a" }},
		{"empty endpoint", func(sub *PushSubscription) { sub.Endpoint = "" }},
		{"long endpoint", func(sub *PushSubscription) {
			sub.Endpoint = "https://push.example/" + strings.Repeat("a", maxPushEndpoint)
		}},
		{"short auth", func(sub *PushSubscription) { sub.Auth = sub.Auth[:15] }},
		{"long auth", func(sub *PushSubscription) { sub.Auth = append(sub.Auth, 0) }},
		{"compressed key", func(sub *PushSubscription) { sub.P256DH = append([]byte{2}, sub.P256DH[1:33]...) }},
		{"short key", func(sub *PushSubscription) { sub.P256DH = sub.P256DH[:64] }},
		{"key off the curve", func(sub *PushSubscription) { sub.P256DH[64] ^= 1 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sub := newPushSubscription(t, a.ID, "https://push.example/a")
			tc.edit(&sub)
			if err := s.SetPushSubscription(ctx, sub); !errors.Is(err, ErrInvalidPushSubscription) {
				t.Errorf("SetPushSubscription = %v, want ErrInvalidPushSubscription", err)
			}
		})
	}
	if got := pushSubscriptions(t, s); len(got) != 0 {
		t.Errorf("subscriptions = %+v, want none", got)
	}

	if err := s.SetPushSubscription(ctx, newPushSubscription(t, "unpaired", "https://push.example/a")); !errors.Is(err, ErrNotFound) {
		t.Errorf("subscribing an unpaired browser = %v, want ErrNotFound", err)
	}
}

func TestPushSubscriptionsGoWithTheirBrowser(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	var ids []string
	for _, desc := range []string{"A", "B", "C"} {
		b := pairBrowser(t, s, newBrowserKey(t), desc)
		if err := s.SetPushSubscription(ctx, newPushSubscription(t, b.ID, "https://push.example/"+desc)); err != nil {
			t.Fatal(err)
		}
		ids = append(ids, b.ID)
	}
	if _, err := s.RemovePairedBrowser(ctx, ids[0]); err != nil {
		t.Fatal(err)
	}
	if got := pushSubscriptions(t, s); len(got) != 2 || got[ids[1]].Browser == "" || got[ids[2]].Browser == "" {
		t.Errorf("subscriptions = %+v, want B's and C's", got)
	}
	if _, err := s.RemovePairedBrowsers(ctx); err != nil {
		t.Fatal(err)
	}
	if got := pushSubscriptions(t, s); len(got) != 0 {
		t.Errorf("subscriptions = %+v, want none", got)
	}
}

func TestRemovePushEndpoint(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	a := pairBrowser(t, s, newBrowserKey(t), "A")
	b := pairBrowser(t, s, newBrowserKey(t), "B")
	for _, sub := range []PushSubscription{newPushSubscription(t, a.ID, "https://push.example/a"), newPushSubscription(t, b.ID, "https://push.example/b")} {
		if err := s.SetPushSubscription(ctx, sub); err != nil {
			t.Fatal(err)
		}
	}
	if removed, err := s.RemovePushEndpoint(ctx, "https://push.example/a"); err != nil || !removed {
		t.Fatalf("RemovePushEndpoint = %v, %v, want true", removed, err)
	}
	if got := pushSubscriptions(t, s); len(got) != 1 || got[b.ID].Browser == "" {
		t.Errorf("subscriptions = %+v, want B's alone", got)
	}
	if removed, err := s.RemovePushEndpoint(ctx, "https://push.example/a"); err != nil || removed {
		t.Errorf("removing a gone endpoint again = %v, %v, want false", removed, err)
	}
}
