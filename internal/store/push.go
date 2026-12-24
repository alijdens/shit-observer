package store

import (
	"context"
	"crypto/ecdh"
	"errors"
	"fmt"
	"net/url"

	"github.com/alijdens/shit-observer/internal/store/internal/instancedb"
)

// PushSubscription is where a paired browser gets its notifications by Web Push.
type PushSubscription struct {
	// Browser is the paired browser's id.
	Browser  string
	Endpoint string
	// P256DH is the subscription's P-256 public key, uncompressed (65 bytes).
	P256DH []byte
	// Auth is the subscription's authentication secret (16 bytes).
	Auth []byte
}

// ErrInvalidPushSubscription means a push subscription's endpoint or keys aren't what Web Push has.
var ErrInvalidPushSubscription = errors.New("invalid push subscription")

const (
	pushAuthSize = 16
	// maxPushEndpoint is far above the push services' endpoints, which are a few hundred bytes.
	maxPushEndpoint = 2048
)

// SetPushSubscription stores sub as its browser's push subscription, replacing the one it had. It returns
// ErrInvalidPushSubscription for an endpoint that isn't https or keys of the wrong length, and
// ErrNotFound when the browser isn't paired.
func (s *Store) SetPushSubscription(ctx context.Context, sub PushSubscription) error {
	if err := checkPushSubscription(sub); err != nil {
		return err
	}
	n, err := s.queries(ctx).instance.UpsertPushSubscription(ctx, instancedb.UpsertPushSubscriptionParams{
		BrowserID: sub.Browser,
		Endpoint:  sub.Endpoint,
		P256dh:    sub.P256DH,
		Auth:      sub.Auth,
		UpdatedAt: ms(s.now()),
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

func checkPushSubscription(sub PushSubscription) error {
	u, err := url.Parse(sub.Endpoint)
	switch {
	case len(sub.Endpoint) > maxPushEndpoint:
		return fmt.Errorf("%w: endpoint longer than %d bytes", ErrInvalidPushSubscription, maxPushEndpoint)
	case err != nil || u.Scheme != "https" || u.Host == "":
		return fmt.Errorf("%w: endpoint isn't an https URL", ErrInvalidPushSubscription)
	case len(sub.Auth) != pushAuthSize:
		return fmt.Errorf("%w: auth is %d bytes, not %d", ErrInvalidPushSubscription, len(sub.Auth), pushAuthSize)
	}
	if _, err := ecdh.P256().NewPublicKey(sub.P256DH); err != nil {
		return fmt.Errorf("%w: p256dh isn't an uncompressed P-256 key", ErrInvalidPushSubscription)
	}
	return nil
}

// RemovePushSubscription removes the push subscription of the browser with id, if it has one.
func (s *Store) RemovePushSubscription(ctx context.Context, browser string) error {
	return s.queries(ctx).instance.DeletePushSubscription(ctx, browser)
}

// RemovePushEndpoint removes the push subscriptions with endpoint, which the push service said is gone,
// and reports whether there were any.
func (s *Store) RemovePushEndpoint(ctx context.Context, endpoint string) (bool, error) {
	n, err := s.queries(ctx).instance.DeletePushSubscriptionsByEndpoint(ctx, endpoint)
	return n > 0, err
}

// PushSubscriptions lists every paired browser's push subscription.
func (s *Store) PushSubscriptions(ctx context.Context) ([]PushSubscription, error) {
	rows, err := s.queries(ctx).instance.ListPushSubscriptions(ctx)
	if err != nil {
		return nil, err
	}
	subs := make([]PushSubscription, 0, len(rows))
	for _, r := range rows {
		subs = append(subs, PushSubscription{Browser: r.BrowserID, Endpoint: r.Endpoint, P256DH: r.P256dh, Auth: r.Auth})
	}
	return subs, nil
}
