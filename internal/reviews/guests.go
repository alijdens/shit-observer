package reviews

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// RegisterGuestAPI registers the endpoints guests reach the reviews they are in through.
// Of what they do, only a comment's arrival marks the
// review as used.
func (s *Service) RegisterGuestAPI(r *appapi.GuestRouter) {
	appapi.GuestQuery(r, "SubscribeReview", s.subscribeGuest)
	appapi.GuestQuery(r, "UnsubscribeReview", s.unsubscribeGuest)
	appapi.GuestCommand(r, "CreateThread", s.createGuestThread)
	appapi.GuestCommand(r, "Reply", s.replyAsGuest)
	appapi.GuestQuery(r, "GetDocImage", s.getDocImage)
}

func (s *Service) createGuestThread(ctx context.Context, call appapi.GuestCall, req *appv1.CreateThreadRequest) (*appv1.CreateThreadResponse, error) {
	from, err := commenting(call.Guest, req.GetGuestName())
	if err != nil {
		return nil, err
	}
	var th Thread
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		th, err = s.CreateGuestThread(ctx, req.GetReview(), anchorOf(req.GetAnchor()), from, req.GetText())
		return err
	})
	if err != nil {
		return nil, guestThreadError(err, req.GetReview(), 0)
	}
	return &appv1.CreateThreadResponse{Thread: uint64(th.ID), Comment: uint64(th.Comments[0].ID), Revision: rev}, nil
}

func (s *Service) replyAsGuest(ctx context.Context, call appapi.GuestCall, req *appv1.ReplyRequest) (*appv1.ReplyResponse, error) {
	from, err := commenting(call.Guest, req.GetGuestName())
	if err != nil {
		return nil, err
	}
	var c store.Comment
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		c, err = s.AddGuestComment(ctx, req.GetReview(), int64(req.GetThread()), from, req.GetText())
		return err
	})
	if err != nil {
		return nil, guestThreadError(err, req.GetReview(), req.GetThread())
	}
	return &appv1.ReplyResponse{Comment: uint64(c.ID), Revision: rev}, nil
}

// commenting is g as it comments under name, which it typed.
func commenting(g store.Guest, name string) (store.GuestRef, error) {
	name, err := guestName(name)
	if err != nil {
		return store.GuestRef{}, appapi.GuestErrorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "%v", err)
	}
	return store.GuestRef{ID: g.ID, Name: name}, nil
}

// maxGuestName is the most characters a guest's name has, in UTF-16 code units, as a comment's are counted.
const maxGuestName = 60

// guestName is name as it is shown, without the spaces around it and the characters that would change how the
// text around it reads, or why it can't be one.
func guestName(name string) (string, error) {
	name = strings.TrimSpace(strings.Map(func(r rune) rune {
		if config.ChangesText(r) {
			return -1
		}
		return r
	}, name))
	if name == "" {
		return "", errors.New("A comment needs your name")
	}
	if chars(name) > maxGuestName {
		return "", fmt.Errorf("A name can be at most %d characters", maxGuestName)
	}
	return name, nil
}

// guestThreadError is threadError for a guest. The words of a *Refusal and an *Unmet are about what the guest
// sent and the review's limits, which a guest may read.
func guestThreadError(err error, handle string, thread uint64) error {
	var told *appapi.Error
	if errors.As(threadError(err, handle, thread), &told) {
		return appapi.GuestErrorf(told.Code, "%s", told.Message)
	}
	return err
}

// guestSub is a guest's connection's subscription to a review, which holds a watch on the review's doc.
type guestSub struct {
	guest store.Guest
	watch *Subscription
	// stop is closed when the connection stops following the review, or the review is deleted.
	stop chan struct{}
}

// subscribeGuest leaves the connection following nothing of the review when it fails, even if it followed it
// before.
func (s *Service) subscribeGuest(ctx context.Context, call appapi.GuestCall, req *appv1.SubscribeReviewRequest) (*appv1.SubscribeReviewResponse, error) {
	handle, st := req.GetReview(), s.db()
	r, err := st.Review(ctx, handle)
	if err != nil {
		return nil, guestError(err, handle)
	}
	// Before the transaction below, since a watch that starts records the doc in one of its own.
	w, err := s.watchDoc(ctx, r)
	if err != nil {
		return nil, guestError(err, handle)
	}
	sub := &guestSub{watch: w, stop: make(chan struct{})}
	var res *appv1.SubscribeReviewResponse
	// The guest is looked up again with the read, and follows the review only once both are done. Events are
	// made in transactions too, so none falls between the state and those that follow.
	err = st.Tx(ctx, func(ctx context.Context) error {
		if sub.guest, err = call.Conn.In(ctx, handle); err != nil {
			return err
		}
		if res, err = s.guestState(ctx, st, handle, sub.guest, req.SinceRevision); err != nil {
			return err
		}
		s.follow(call.Conn, handle, sub)
		return nil
	})
	if err != nil {
		w.Close()
		s.unfollow(call.Conn, handle)
		return nil, guestError(err, handle)
	}
	go s.hold(call.Conn.Done(), w, sub.stop, func() {
		if s.guests[handle][call.Conn] == sub {
			drop(s.guests, handle, call.Conn)
		}
	})
	return res, nil
}

func (s *Service) unsubscribeGuest(_ context.Context, call appapi.GuestCall, req *appv1.UnsubscribeReviewRequest) (*appv1.UnsubscribeReviewResponse, error) {
	s.unfollow(call.Conn, req.GetReview())
	return &appv1.UnsubscribeReviewResponse{}, nil
}

// errNoDocImage is the one answer to a link that gives a guest no image, so it tells nothing of the owner's files.
var errNoDocImage = appapi.GuestErrorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "no such image")

// getDocImage answers with an image the shared doc's latest version embeds, if the owner's settings open its file:
// what the owner approved or opened in the review, they did for themselves. It asks nobody, and the file doesn't
// join the review.
func (s *Service) getDocImage(ctx context.Context, call appapi.GuestCall, req *appv1.GetDocImageRequest) (*appv1.GetDocImageResponse, error) {
	handle, st := req.GetReview(), s.db()
	var r store.Review
	var doc store.DocVersion
	err := st.Tx(ctx, func(ctx context.Context) (err error) {
		if _, err = call.Conn.In(ctx, handle); err != nil {
			return err
		}
		if r, err = st.Review(ctx, handle); err != nil {
			return err
		}
		doc, err = st.LatestDocVersion(ctx, handle, store.SharedDoc)
		if errors.Is(err, store.ErrNotFound) {
			// It was never read.
			return errNoDocImage
		}
		return err
	})
	if err != nil {
		return nil, guestError(err, handle)
	}
	if !embeddedImages(doc.Content)[req.GetLink()] {
		return nil, errNoDocImage
	}
	l, err := parseLink(req.GetLink())
	if err != nil {
		return nil, errNoDocImage
	}
	o := s.opener(r, nil)
	o.approved = func(string) (string, bool) { return "", false }
	f, err := o.openLink(l, filepath.Dir(o.sharedDoc))
	if err != nil || f.Kind != files.Image || !files.IsImageName(f.realPath) {
		return nil, errNoDocImage
	}
	return &appv1.GetDocImageResponse{MediaType: f.MediaType, Content: f.Content}, nil
}

// guestError answers a guest about a review that is gone, or that it is no longer in, as about one that never
// existed.
func guestError(err error, handle string) error {
	if errors.Is(err, store.ErrNotFound) {
		return appapi.NoReview(handle)
	}
	return err
}

// follow has c get what sub's guest is sent of the review, in place of any subscription c had to it.
func (s *Service) follow(c *connections.GuestConn, handle string, sub *guestSub) {
	s.bus.SubscribeGuest(c, handle, sub.guest)
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.guests[handle][c]; ok {
		close(old.stop)
	}
	if s.guests[handle] == nil {
		s.guests[handle] = map[*connections.GuestConn]*guestSub{}
	}
	s.guests[handle][c] = sub
}

// unfollow undoes follow.
func (s *Service) unfollow(c *connections.GuestConn, handle string) {
	s.mu.Lock()
	sub, ok := s.guests[handle][c]
	drop(s.guests, handle, c)
	s.mu.Unlock()
	if ok {
		close(sub.stop)
		s.bus.UnsubscribeGuest(c, handle, sub.guest)
	}
}

// guestState is state for the review's guest g, within a transaction ctx carries.
func (s *Service) guestState(ctx context.Context, st *store.Store, handle string, g store.Guest, since *uint64) (*appv1.SubscribeReviewResponse, error) {
	ths, err := st.PeekThreads(ctx, handle, store.SharedDoc)
	if err != nil {
		return nil, err
	}
	v := newGuestView(g, ths, s.ownerName())
	missed, err := s.missed(ctx, st, handle, since)
	if err != nil {
		return nil, err
	}
	if missed != nil {
		return &appv1.SubscribeReviewResponse{State: &appv1.SubscribeReviewResponse_Events{Events: v.events(missed)}}, nil
	}
	r, err := st.Review(ctx, handle)
	if err != nil {
		return nil, err
	}
	snap, err := s.docSnapshot(ctx, st, r, st.PeekThreads)
	if err != nil {
		return nil, err
	}
	return &appv1.SubscribeReviewResponse{State: &appv1.SubscribeReviewResponse_Snapshot{Snapshot: v.snapshot(snap, r)}}, nil
}

// emitToGuests sends each guest following the review what it gets of the event with payload, at revision, once
// the store transaction ctx carries commits. One who starts following before then reads a state with the event
// in it, since it reads it in a later transaction.
func (s *Service) emitToGuests(ctx context.Context, st *store.Store, handle string, revision uint64, payload proto.Message) error {
	guests := map[string]store.Guest{}
	s.mu.Lock()
	for _, sub := range s.guests[handle] {
		guests[sub.guest.ID] = sub.guest
	}
	s.mu.Unlock()
	if len(guests) == 0 {
		return nil
	}
	ths, err := st.PeekThreads(ctx, handle, store.SharedDoc)
	if err != nil {
		return err
	}
	name := s.ownerName()
	for _, g := range guests {
		if err := s.bus.EmitToGuest(ctx, handle, g, revision, newGuestView(g, ths, name).event(payload)); err != nil {
			return err
		}
	}
	return nil
}
