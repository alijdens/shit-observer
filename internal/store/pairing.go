package store

import (
	"context"
	"crypto/ecdh"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"github.com/alijdens/shit-observer/internal/store/internal/instancedb"
)

// PairedBrowser is a browser paired with this instance, which trusts it by its static key.
type PairedBrowser struct {
	// ID is short and random, for the owner to name the browser by.
	ID string
	// StaticKey is the browser's static ECDH P-256 key, uncompressed (65 bytes).
	StaticKey   []byte
	Description string
	PairedAt    time.Time
	// LastSeen is zero until the browser first connects.
	LastSeen time.Time
}

const (
	maxDescription     = 100
	defaultDescription = "Unknown browser"
)

// PairBrowser pairs the browser with staticKey. A key already paired keeps its id and pairing time and
// gets the new description.
func (s *Store) PairBrowser(ctx context.Context, staticKey []byte, description string) (PairedBrowser, error) {
	if _, err := ecdh.P256().NewPublicKey(staticKey); err != nil {
		return PairedBrowser{}, fmt.Errorf("static key: %w", err)
	}
	row, err := s.queries(ctx).instance.UpsertPairedBrowser(ctx, instancedb.UpsertPairedBrowserParams{
		ID:          newShortID(),
		StaticKey:   staticKey,
		Description: browserDescription(description),
		PairedAt:    ms(s.now()),
	})
	if err != nil {
		return PairedBrowser{}, err
	}
	return pairedBrowser(row), nil
}

// PairedBrowser returns the browser paired with staticKey, or ErrNotFound.
func (s *Store) PairedBrowser(ctx context.Context, staticKey []byte) (PairedBrowser, error) {
	row, err := s.queries(ctx).instance.GetPairedBrowserByKey(ctx, staticKey)
	if errors.Is(err, sql.ErrNoRows) {
		return PairedBrowser{}, ErrNotFound
	}
	if err != nil {
		return PairedBrowser{}, err
	}
	return pairedBrowser(row), nil
}

// PairedBrowsers lists the paired browsers in the order they were first paired.
func (s *Store) PairedBrowsers(ctx context.Context) ([]PairedBrowser, error) {
	rows, err := s.queries(ctx).instance.ListPairedBrowsers(ctx)
	if err != nil {
		return nil, err
	}
	return pairedBrowsers(rows), nil
}

// MarkBrowserSeen records that the paired browser with id connected now, or returns ErrNotFound.
func (s *Store) MarkBrowserSeen(ctx context.Context, id string) error {
	n, err := s.queries(ctx).instance.SetPairedBrowserLastSeen(ctx, instancedb.SetPairedBrowserLastSeenParams{LastSeenAt: nullMS(s.now()), ID: id})
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrNotFound
	}
	return nil
}

// RemovePairedBrowser unpairs the browser with id, drops the deliveries waiting for it, and returns it,
// or returns ErrNotFound. Its open connections stay open: connections.Registry.RemoveBrowser closes them.
func (s *Store) RemovePairedBrowser(ctx context.Context, id string) (PairedBrowser, error) {
	var b PairedBrowser
	err := s.tx(ctx, func(q queries) error {
		row, err := q.instance.DeletePairedBrowser(ctx, id)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		b = pairedBrowser(row)
		return q.deliveries.DeleteOutboundDeliveriesTo(ctx, b.StaticKey)
	})
	if err != nil {
		return PairedBrowser{}, err
	}
	return b, nil
}

// RemovePairedBrowsers unpairs every browser, drops the deliveries waiting for them, and returns them.
// Their open connections stay open: connections.Registry.RemoveBrowsers closes them.
func (s *Store) RemovePairedBrowsers(ctx context.Context) ([]PairedBrowser, error) {
	var bs []PairedBrowser
	err := s.tx(ctx, func(q queries) error {
		rows, err := q.instance.DeletePairedBrowsers(ctx)
		if err != nil {
			return err
		}
		bs = pairedBrowsers(rows)
		return q.deliveries.DeleteOutboundDeliveries(ctx)
	})
	if err != nil {
		return nil, err
	}
	return bs, nil
}

// browserDescription is what the store keeps of the description a browser sent: the browser chooses it,
// and it is shown as plain text, in terminals too.
func browserDescription(d string) string {
	d = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, d))
	if r := []rune(d); len(r) > maxDescription {
		d = string(r[:maxDescription])
	}
	if d == "" {
		return defaultDescription
	}
	return d
}

func pairedBrowser(r instancedb.PairedBrowser) PairedBrowser {
	return PairedBrowser{
		ID:          r.ID,
		StaticKey:   r.StaticKey,
		Description: r.Description,
		PairedAt:    fromMS(r.PairedAt),
		LastSeen:    fromNullMS(r.LastSeenAt),
	}
}

func pairedBrowsers(rows []instancedb.PairedBrowser) []PairedBrowser {
	out := make([]PairedBrowser, len(rows))
	for i, r := range rows {
		out[i] = pairedBrowser(r)
	}
	return out
}
