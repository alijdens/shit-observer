package store

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/alijdens/shit-observer/internal/store/internal/deliveriesdb"
	"github.com/alijdens/shit-observer/internal/store/internal/sharesdb"
)

// Share is a review shared through a link.
type Share struct {
	// Secret is what the link carries, and LinkID what the link names the share by without telling it.
	Secret, LinkID []byte
	At             time.Time
	// DocVersion is the shared doc's latest version when it was shared, 0 when it had none.
	DocVersion int64
}

// GuestStanding is where a guest stands with the owner.
type GuestStanding string

const (
	GuestWaiting GuestStanding = "waiting"
	GuestIn      GuestStanding = "in"
	GuestDenied  GuestStanding = "denied"
)

// Guest is a browser that asked into a share. Only one that is GuestIn gets anything of the review.
type Guest struct {
	// ID names the asking: random, made anew at each one, and never an AlwaysLetIn's.
	ID string
	// StaticKey is the browser's static ECDH P-256 key, uncompressed (65 bytes), as a PairedBrowser's.
	StaticKey []byte
	// Name is what the guest typed, which proves nothing.
	Name     string
	Standing GuestStanding
	// Code is what the browser and the owner see, which no other guest of the share has.
	Code    string
	AskedAt time.Time
	// LetInAt is zero unless the guest is in.
	LetInAt time.Time
}

// AlwaysLetIn is a browser the owner is no longer asked about. It is in no review by that: only as a Guest of
// one.
type AlwaysLetIn struct {
	// ID is random, and never a Guest's.
	ID        string
	StaticKey []byte
	Name      string
	Since     time.Time
	// CommentedAs is the name they last commented under in any review, empty when they never did.
	CommentedAs string
}

// KeptGuestDeliveries is how many of a guest's latest handled deliveries are remembered, as
// KeptHandledDeliveries is of a paired browser's.
const KeptGuestDeliveries = 1000

// WithKeptGuestDeliveries remembers n handled deliveries per guest instead of KeptGuestDeliveries.
func WithKeptGuestDeliveries(n int64) Option {
	return func(s *Store) { s.keptGuest = n }
}

// AddShare shares the review with a link that carries secret and names the share linkID. A review has one
// share at most.
func (s *Store) AddShare(ctx context.Context, handle string, secret, linkID []byte) (Share, error) {
	var sh sharesdb.Share
	err := s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if err := q.shares.InsertShare(ctx, sharesdb.InsertShareParams{ReviewID: r.ID, Secret: secret, LinkID: linkID, CreatedAt: ms(s.now())}); err != nil {
			return err
		}
		sh, err = q.shares.GetShare(ctx, handle)
		return err
	})
	if err != nil {
		return Share{}, err
	}
	return share(sh), nil
}

// Share returns the review's share, or ErrNotFound when it isn't shared.
func (s *Store) Share(ctx context.Context, handle string) (Share, error) {
	sh, err := s.queries(ctx).shares.GetShare(ctx, handle)
	if errors.Is(err, sql.ErrNoRows) {
		return Share{}, ErrNotFound
	}
	if err != nil {
		return Share{}, err
	}
	return share(sh), nil
}

// ShareByLinkID returns the live share a link names linkID, and the handle of its review, or ErrNotFound.
func (s *Store) ShareByLinkID(ctx context.Context, linkID []byte) (handle string, _ Share, _ error) {
	r, err := s.queries(ctx).shares.GetShareByLinkID(ctx, linkID)
	if errors.Is(err, sql.ErrNoRows) {
		return "", Share{}, ErrNotFound
	}
	if err != nil {
		return "", Share{}, err
	}
	return r.Handle, share(r.Share), nil
}

// ShareSecrets returns the secret of every live share.
func (s *Store) ShareSecrets(ctx context.Context) ([][]byte, error) {
	return s.queries(ctx).shares.ListShareSecrets(ctx)
}

// EndedSharing is what EndSharing ended.
type EndedSharing struct {
	// Reviews are the handles of those that were shared.
	Reviews []string
	// Guests are the keys of their guests, wherever they stood.
	Guests [][]byte
	// AlwaysLetIn is whom the owner is asked about again.
	AlwaysLetIn []AlwaysLetIn
}

// EndSharing ends every review's share, with its guests, and forgets who is always let in. The guests' open
// connections stay open: connections.Registry closes them when it unpairs a browser, which is when sharing ends.
func (s *Store) EndSharing(ctx context.Context) (EndedSharing, error) {
	var out EndedSharing
	err := s.inTx(ctx, func(ctx context.Context, q queries) error {
		var err error
		if out.Reviews, err = q.shares.ListSharedReviews(ctx); err != nil {
			return err
		}
		for _, handle := range out.Reviews {
			keys, err := s.EndShare(ctx, handle)
			if err != nil {
				return err
			}
			out.Guests = append(out.Guests, keys...)
		}
		if out.AlwaysLetIn, err = s.AlwaysLetIn(ctx); err != nil {
			return err
		}
		return q.shares.DeleteAlwaysLetIn(ctx)
	})
	if err != nil {
		return EndedSharing{}, err
	}
	return out, nil
}

// EndShare ends the review's share, with every guest of it, and returns their keys, or ErrNotFound when the
// review isn't shared. Their open connections stay open: connections.Registry.EndShare closes them.
func (s *Store) EndShare(ctx context.Context, handle string) ([][]byte, error) {
	var keys [][]byte
	err := s.tx(ctx, func(q queries) error {
		sh, err := q.shares.GetShare(ctx, handle)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		guests, err := q.shares.ListGuests(ctx, handle)
		if err != nil {
			return err
		}
		for _, g := range guests {
			keys = append(keys, g.StaticKey)
		}
		return q.shares.DeleteShare(ctx, sh.ReviewID)
	})
	if err != nil {
		return nil, err
	}
	return keys, nil
}

// AddGuest records that the browser with key asks into the review's share as name, to wait under code. It
// returns ErrNotFound when the review isn't shared.
func (s *Store) AddGuest(ctx context.Context, handle string, key []byte, name, code string) (Guest, error) {
	var g sharesdb.Guest
	err := s.tx(ctx, func(q queries) error {
		sh, err := q.shares.GetShare(ctx, handle)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		g, err = q.shares.InsertGuest(ctx, sharesdb.InsertGuestParams{
			ID: "ask-" + newLongID(), ReviewID: sh.ReviewID, StaticKey: key, Name: name, Code: code, AskedAt: ms(s.now()),
		})
		return err
	})
	if err != nil {
		return Guest{}, err
	}
	return guest(g), nil
}

// SetGuestStanding changes where the guest with id stands, or returns ErrNotFound.
func (s *Store) SetGuestStanding(ctx context.Context, id string, standing GuestStanding) (Guest, error) {
	p := sharesdb.SetGuestStandingParams{ID: id, Standing: string(standing)}
	if standing == GuestIn {
		p.LetInAt = nullMS(s.now())
	}
	g, err := s.queries(ctx).shares.SetGuestStanding(ctx, p)
	if errors.Is(err, sql.ErrNoRows) {
		return Guest{}, ErrNotFound
	}
	if err != nil {
		return Guest{}, err
	}
	return guest(g), nil
}

// SetGuestName changes the name the guest with id asked under, or returns ErrNotFound.
func (s *Store) SetGuestName(ctx context.Context, id, name string) (Guest, error) {
	g, err := s.queries(ctx).shares.SetGuestName(ctx, sharesdb.SetGuestNameParams{ID: id, Name: name})
	if errors.Is(err, sql.ErrNoRows) {
		return Guest{}, ErrNotFound
	}
	if err != nil {
		return Guest{}, err
	}
	return guest(g), nil
}

// Guests lists who asked into the review's share, wherever they stand, who asked first first.
func (s *Store) Guests(ctx context.Context, handle string) ([]Guest, error) {
	rows, err := s.queries(ctx).shares.ListGuests(ctx, handle)
	if err != nil {
		return nil, err
	}
	out := make([]Guest, len(rows))
	for i, r := range rows {
		out[i] = guest(r)
	}
	return out, nil
}

// ReviewGuest is a guest of the review with handle Review.
type ReviewGuest struct {
	Review string
	Guest
}

// GuestsOfKey lists the guests the browser with key is, of each shared review, wherever they stand.
func (s *Store) GuestsOfKey(ctx context.Context, key []byte) ([]ReviewGuest, error) {
	rows, err := s.queries(ctx).shares.ListGuestsOfKey(ctx, key)
	if err != nil {
		return nil, err
	}
	out := make([]ReviewGuest, len(rows))
	for i, r := range rows {
		out[i] = ReviewGuest{Review: r.Handle, Guest: guest(r.Guest)}
	}
	return out, nil
}

// GuestIn returns the guest the browser with key is of the review, or ErrNotFound unless it is in: for a
// review that doesn't exist or isn't shared, a browser that waits, was denied or never asked, and one always
// let in that didn't ask here. It isn't a use of the review.
func (s *Store) GuestIn(ctx context.Context, key []byte, handle string) (Guest, error) {
	g, err := s.queries(ctx).shares.GetGuestIn(ctx, sharesdb.GetGuestInParams{StaticKey: key, Handle: handle})
	if errors.Is(err, sql.ErrNoRows) {
		return Guest{}, ErrNotFound
	}
	if err != nil {
		return Guest{}, err
	}
	return guest(g), nil
}

// ReviewsGuestIsIn returns the handles of the reviews the browser with key is in, as GuestIn is of one.
func (s *Store) ReviewsGuestIsIn(ctx context.Context, key []byte) ([]string, error) {
	return s.queries(ctx).shares.ListReviewsGuestIsIn(ctx, key)
}

// KeyHolder is whom the instance knows by a static key.
type KeyHolder struct {
	// Paired is the browser paired with the key, nil when none is.
	Paired *PairedBrowser
	// Guest is whether the browser is in, in some share, as GuestIn is of one review.
	Guest bool
}

// KeyHolder returns whom the instance knows by key, as both are at one moment.
func (s *Store) KeyHolder(ctx context.Context, key []byte) (KeyHolder, error) {
	r, err := s.queries(ctx).instance.GetKeyHolder(ctx, key)
	if err != nil {
		return KeyHolder{}, err
	}
	h := KeyHolder{Guest: r.Guest}
	if r.ID.Valid {
		h.Paired = &PairedBrowser{ID: r.ID.String, StaticKey: key, Description: r.Description.String, PairedAt: fromNullMS(r.PairedAt), LastSeen: fromNullMS(r.LastSeenAt)}
	}
	return h, nil
}

// EndGuest ends the guest the browser with key is of the review, or of every review when handle is empty,
// wherever it stands, and reports whether there was one. Its open connections stay open:
// connections.Registry.EndGuest closes them.
func (s *Store) EndGuest(ctx context.Context, key []byte, handle string) (bool, error) {
	q := s.queries(ctx).shares
	var n int64
	var err error
	if handle == "" {
		n, err = q.DeleteGuestsOfKey(ctx, key)
	} else {
		n, err = q.DeleteGuestOfKeyIn(ctx, sharesdb.DeleteGuestOfKeyInParams{StaticKey: key, Handle: handle})
	}
	return n > 0, err
}

// LetInAlways records that the owner isn't asked about the browser with key, whom they answered to as name.
// One already recorded gets the new name.
func (s *Store) LetInAlways(ctx context.Context, key []byte, name string) (AlwaysLetIn, error) {
	a, err := s.queries(ctx).shares.UpsertAlwaysLetIn(ctx, sharesdb.UpsertAlwaysLetInParams{
		ID: "always-" + newLongID(), StaticKey: key, Name: name, Since: ms(s.now()),
	})
	if err != nil {
		return AlwaysLetIn{}, err
	}
	return alwaysLetIn(a), nil
}

// AlwaysLetIn lists whom the owner isn't asked about, oldest first.
func (s *Store) AlwaysLetIn(ctx context.Context) ([]AlwaysLetIn, error) {
	rows, err := s.queries(ctx).shares.ListAlwaysLetIn(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]AlwaysLetIn, len(rows))
	for i, r := range rows {
		out[i] = alwaysLetIn(r)
	}
	return out, nil
}

// ForgetAlwaysLetIn has the owner asked again about the browser with key, and returns what was recorded of it,
// or ErrNotFound. The guests it is stay: EndGuest ends them.
func (s *Store) ForgetAlwaysLetIn(ctx context.Context, key []byte) (AlwaysLetIn, error) {
	a, err := s.queries(ctx).shares.DeleteAlwaysLetInOfKey(ctx, key)
	if errors.Is(err, sql.ErrNoRows) {
		return AlwaysLetIn{}, ErrNotFound
	}
	if err != nil {
		return AlwaysLetIn{}, err
	}
	return alwaysLetIn(a), nil
}

// HandleGuestDelivery is HandleDelivery for a delivery from a guest, whose record is its own even if its key
// was once paired. It keeps the latest KeptGuestDeliveries, until the key is no share's guest: a delivery
// handled after that is handled, and leaves no record.
func (s *Store) HandleGuestDelivery(ctx context.Context, sender []byte, id string, handle func(ctx context.Context) ([]byte, error)) (reply []byte, ran bool, err error) {
	err = s.inTx(ctx, func(ctx context.Context, q queries) error {
		var err error
		reply, err = q.deliveries.GuestDelivery(ctx, deliveriesdb.GuestDeliveryParams{Sender: sender, DeliveryID: id})
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if reply, err = handle(ctx); err != nil {
			return err
		}
		ran = true
		if err := q.deliveries.InsertGuestDelivery(ctx, deliveriesdb.InsertGuestDeliveryParams{Sender: sender, DeliveryID: id, Reply: reply}); err != nil {
			return err
		}
		return q.deliveries.DeleteGuestDeliveriesPastLatest(ctx, deliveriesdb.DeleteGuestDeliveriesPastLatestParams{Sender: sender, Kept: s.keptGuest})
	})
	if err != nil {
		return nil, false, err
	}
	return reply, ran, nil
}

// GuestDeliveryHandled reports whether the delivery id from the guest sender was handled, as
// HandleGuestDelivery would find it.
func (s *Store) GuestDeliveryHandled(ctx context.Context, sender []byte, id string) (bool, error) {
	_, err := s.queries(ctx).deliveries.GuestDelivery(ctx, deliveriesdb.GuestDeliveryParams{Sender: sender, DeliveryID: id})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// newLongID is 26 base32 characters, over 128 random bits, so that no two are ever the same.
func newLongID() string {
	return strings.ToLower(rand.Text())
}

func share(r sharesdb.Share) Share {
	return Share{Secret: r.Secret, LinkID: r.LinkID, At: fromMS(r.CreatedAt), DocVersion: r.DocVersion}
}

func guest(r sharesdb.Guest) Guest {
	return Guest{
		ID:        r.ID,
		StaticKey: r.StaticKey,
		Name:      r.Name,
		Standing:  GuestStanding(r.Standing),
		Code:      r.Code,
		AskedAt:   fromMS(r.AskedAt),
		LetInAt:   fromNullMS(r.LetInAt),
	}
}

func alwaysLetIn(r sharesdb.AlwaysLetIn) AlwaysLetIn {
	return AlwaysLetIn{ID: r.ID, StaticKey: r.StaticKey, Name: r.Name, Since: fromMS(r.Since), CommentedAs: r.CommentedAs.String}
}
