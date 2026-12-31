package reviews

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"math/big"

	"github.com/alijdens/shit-observer/internal/config"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// A guest's side of joining a shared review. Whoever holds
// the link gets these answers, so only a browser that is in is told anything of the review.

const (
	// maxGuests bounds a share's guests, wherever they stand: the denied are kept, since they can't ask again.
	maxGuests = 50
	// maxWaiting bounds those of them who wait for the owner's answer.
	maxWaiting = 10
)

// ShareSecret returns the secret of the live share a link names linkID, or store.ErrNotFound.
func (s *Service) ShareSecret(ctx context.Context, linkID []byte) ([]byte, error) {
	_, sh, err := s.db().ShareByLinkID(ctx, linkID)
	if err != nil {
		return nil, err
	}
	return sh.Secret, nil
}

// Join returns where the browser with key stands with the share a link names linkID, or store.ErrNotFound when
// that share is no more. With a name that can be a person's, a browser that isn't a guest of the share yet asks to
// be, and one that waits changes the name it asked under. One the owner always lets in is in without asking.
func (s *Service) Join(ctx context.Context, linkID, key []byte, name string) (*channelv1.JoinAnswer, error) {
	name, err := config.PersonName(name)
	if err != nil {
		// The page checks the name before it asks, so only a made-up one gets here.
		name = ""
	}
	a := &channelv1.JoinAnswer{OwnerName: s.ownerName()}
	err = s.change(ctx, func(ctx context.Context, st *store.Store) error {
		a.AsksOwner = s.asksOwner()
		handle, _, err := st.ShareByLinkID(ctx, linkID)
		if err != nil {
			return err
		}
		_, err = st.PairedBrowser(ctx, key)
		if err == nil {
			a.Standing, a.Review = channelv1.JoinAnswer_STANDING_IN, handle
			return nil
		}
		if !errors.Is(err, store.ErrNotFound) {
			return err
		}
		return s.joinAsGuest(ctx, st, handle, key, name, a)
	})
	if err != nil {
		return nil, err
	}
	return a, nil
}

// joinAsGuest sets in a where the browser with key, which isn't paired, stands in the shared review, once it asked
// under name unless that is empty. It runs in the transaction ctx carries, so that a share takes no more guests
// than its limits, and no two with one code.
func (s *Service) joinAsGuest(ctx context.Context, st *store.Store, handle string, key []byte, name string, a *channelv1.JoinAnswer) error {
	guests, err := st.Guests(ctx, handle)
	if err != nil {
		return err
	}
	codes, waiting := map[string]bool{}, 0
	for _, g := range guests {
		if string(g.StaticKey) == string(key) {
			if g.Standing == store.GuestWaiting && name != "" && name != g.Name {
				if g, err = st.SetGuestName(ctx, g.ID, name); err != nil {
					return err
				}
				if err := s.emit(ctx, st, handle, &appv1.GuestAsked{Asking: askingMessage(g)}, nil); err != nil {
					return err
				}
			}
			stands(g, handle, a)
			return nil
		}
		codes[g.Code] = true
		if g.Standing == store.GuestWaiting {
			waiting++
		}
	}
	// Looked up only here, for a browser that proved it holds the share's secret: being always let in gives nothing
	// of a review without its link.
	always, err := alwaysWith(ctx, st, func(l store.AlwaysLetIn) bool { return bytes.Equal(l.StaticKey, key) })
	if err != nil {
		return err
	}
	if always != nil && name == "" {
		name = always.Name
	}
	// Told before it asks too, so that nobody types a name for nothing.
	switch {
	case len(guests) >= maxGuests:
		a.Standing = channelv1.JoinAnswer_STANDING_FULL
		return nil
	case always == nil && a.AsksOwner && waiting >= maxWaiting:
		a.Standing = channelv1.JoinAnswer_STANDING_TOO_MANY_WAITING
		return nil
	case name == "":
		a.Standing = channelv1.JoinAnswer_STANDING_NOT_ASKED
		return nil
	}
	code := s.guestCode()
	for codes[code] {
		code = s.guestCode()
	}
	g, err := st.AddGuest(ctx, handle, key, name, code)
	if err != nil {
		return err
	}
	if always != nil || !a.AsksOwner {
		g, err = s.letIn(ctx, st, handle, g, always)
	} else {
		err = s.emit(ctx, st, handle, &appv1.GuestAsked{Asking: askingMessage(g)}, nil)
		s.active(ctx, st, Activity{Handle: handle, Asked: true})
	}
	if err != nil {
		return err
	}
	stands(g, handle, a)
	return nil
}

// stands sets in a where g, a guest of the review, stands.
func stands(g store.Guest, handle string, a *channelv1.JoinAnswer) {
	switch g.Standing {
	case store.GuestWaiting:
		a.Standing, a.Code = channelv1.JoinAnswer_STANDING_WAITING, g.Code
	case store.GuestIn:
		a.Standing, a.Review = channelv1.JoinAnswer_STANDING_IN, handle
	case store.GuestDenied:
		a.Standing = channelv1.JoinAnswer_STANDING_DENIED
	}
}

// randomCode is 4 random digits.
func randomCode() string {
	n, err := rand.Int(rand.Reader, big.NewInt(10000))
	if err != nil {
		// crypto/rand's Reader never fails.
		panic(err)
	}
	return fmt.Sprintf("%04d", n)
}
