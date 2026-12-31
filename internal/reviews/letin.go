package reviews

import (
	"bytes"
	"context"
	"slices"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/alijdens/shit-observer/internal/appapi"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// Who gets into a shared review. Only the owner's answer
// from a paired browser lets someone in, unless the owner turned asking off.
// A browser always let in is in every share it joined, and never
// waits nor stays denied in one.

// maxAlwaysLetIn bounds whom the owner always lets in, for the instance.
const maxAlwaysLetIn = 100

// The owner's answers that are refused, in words that hold nothing a guest typed.
var (
	errNotAsking   = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "They don't wait for an answer any more.")
	errNameChanged = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "They changed their name since: check the new one, and answer again.")
	errAlwaysFull  = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "You always let in %d people, the most there can be. Remove someone first.", maxAlwaysLetIn)
	errDenied      = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "Already answered: they weren't let in.")
	errInOnce      = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "Already answered: they were let in just once.")
	errInAlways    = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "Already answered: they are always let in.")
)

func (s *Service) answerGuest(ctx context.Context, call appapi.Call, req *appv1.AnswerGuestRequest) (*appv1.AnswerGuestResponse, error) {
	handle := req.GetReview()
	rev, err := s.ownersChange(ctx, call, handle, func(ctx context.Context, st *store.Store) error {
		g, err := guestWith(ctx, st, handle, req.GetAsking())
		if err != nil {
			return err
		}
		if g == nil {
			return errNotAsking
		}
		if g.Standing != store.GuestWaiting {
			return answeredAlready(ctx, st, *g)
		}
		answer := req.GetAnswer()
		switch answer {
		case appv1.GuestAnswer_GUEST_ANSWER_ONCE, appv1.GuestAnswer_GUEST_ANSWER_ALWAYS:
			if req.GetName() != g.Name {
				return errNameChanged
			}
		case appv1.GuestAnswer_GUEST_ANSWER_DENIED:
		default:
			return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "no such answer to a guest")
		}
		if answer == appv1.GuestAnswer_GUEST_ANSWER_ALWAYS {
			return s.letInAlways(ctx, st, *g)
		}
		if err := s.emit(ctx, st, handle, &appv1.GuestAnswered{Asking: g.ID, Answer: answer}, nil); err != nil {
			return err
		}
		if answer == appv1.GuestAnswer_GUEST_ANSWER_ONCE {
			_, err = s.letIn(ctx, st, handle, *g, nil)
		} else {
			_, err = st.SetGuestStanding(ctx, g.ID, store.GuestDenied)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	return &appv1.AnswerGuestResponse{Revision: rev}, nil
}

// answeredAlready refuses an answer about g, whom another answer came to first, with what that one was.
func answeredAlready(ctx context.Context, st *store.Store, g store.Guest) error {
	if g.Standing == store.GuestDenied {
		return errDenied
	}
	always, err := alwaysWith(ctx, st, func(a store.AlwaysLetIn) bool { return bytes.Equal(a.StaticKey, g.StaticKey) })
	switch {
	case err != nil:
		return err
	case always != nil:
		return errInAlways
	}
	return errInOnce
}

// letIn puts g, a guest of the review, in it: as always, whom the owner always lets in, or just once when that is
// nil. It tells the review's devices.
func (s *Service) letIn(ctx context.Context, st *store.Store, handle string, g store.Guest, always *store.AlwaysLetIn) (store.Guest, error) {
	g, err := st.SetGuestStanding(ctx, g.ID, store.GuestIn)
	if err != nil {
		return store.Guest{}, err
	}
	m := onceMessage(g, "")
	if always != nil {
		m = alwaysMessage(*always)
	}
	return g, s.emit(ctx, st, handle, &appv1.GuestJoined{Guest: m}, nil)
}

// letInAlways has the owner no longer asked about g's browser, which is in from now on wherever it asked, denied
// there or not, and tells the devices of every review.
func (s *Service) letInAlways(ctx context.Context, st *store.Store, g store.Guest) error {
	all, err := st.AlwaysLetIn(ctx)
	if err != nil {
		return err
	}
	if len(all) >= maxAlwaysLetIn {
		return errAlwaysFull
	}
	always, err := st.LetInAlways(ctx, g.StaticKey, g.Name)
	if err != nil {
		return err
	}
	guests, err := st.GuestsOfKey(ctx, g.StaticKey)
	if err != nil {
		return err
	}
	var in []string
	for _, o := range guests {
		in = append(in, o.Review)
		var ev proto.Message
		switch o.Standing {
		case store.GuestWaiting:
			ev = &appv1.GuestAnswered{Asking: o.ID, Answer: appv1.GuestAnswer_GUEST_ANSWER_ALWAYS}
		case store.GuestIn:
			// Listed under the id of the GuestJoined below from now on.
			ev = &appv1.GuestRemoved{Guest: o.ID}
		}
		if o.Standing != store.GuestIn {
			if _, err := st.SetGuestStanding(ctx, o.ID, store.GuestIn); err != nil {
				return err
			}
		}
		if ev != nil {
			if err := s.emit(ctx, st, o.Review, ev, nil); err != nil {
				return err
			}
		}
	}
	return s.emitToFollowed(ctx, st, &appv1.GuestJoined{Guest: alwaysMessage(always)}, in...)
}

// removeGuest goes by the browser the id stands for now, rather than by the kind of id: a page that hasn't heard
// yet that someone is always let in still has the id they had in this review alone.
func (s *Service) removeGuest(ctx context.Context, call appapi.Call, req *appv1.RemoveGuestRequest) (*appv1.RemoveGuestResponse, error) {
	handle := req.GetReview()
	rev, err := s.ownersChange(ctx, call, handle, func(ctx context.Context, st *store.Store) error {
		g, err := guestWith(ctx, st, handle, req.GetGuest())
		if err != nil {
			return err
		}
		always, err := alwaysWith(ctx, st, func(a store.AlwaysLetIn) bool {
			return a.ID == req.GetGuest() || g != nil && bytes.Equal(a.StaticKey, g.StaticKey)
		})
		if err != nil {
			return err
		}
		switch {
		case always != nil:
			in, err := st.ReviewsGuestIsIn(ctx, always.StaticKey)
			if err != nil {
				return err
			}
			if _, err := s.bus.EndGuest(ctx, always.StaticKey, ""); err != nil {
				return err
			}
			if _, err := st.ForgetAlwaysLetIn(ctx, always.StaticKey); err != nil {
				return err
			}
			return s.emitToFollowed(ctx, st, &appv1.GuestRemoved{Guest: always.ID}, append(in, handle)...)
		case g != nil && g.Standing == store.GuestIn:
			if _, err := s.bus.EndGuest(ctx, g.StaticKey, handle); err != nil {
				return err
			}
			return s.emit(ctx, st, handle, &appv1.GuestRemoved{Guest: g.ID}, nil)
		}
		// Gone already.
		return nil
	})
	if err != nil {
		return nil, err
	}
	return &appv1.RemoveGuestResponse{Revision: rev}, nil
}

// guestWith is the review's guest whose asking has id, wherever it stands, or nil.
func guestWith(ctx context.Context, st *store.Store, handle, id string) (*store.Guest, error) {
	guests, err := st.Guests(ctx, handle)
	if err != nil {
		return nil, err
	}
	i := slices.IndexFunc(guests, func(g store.Guest) bool { return g.ID == id })
	if i < 0 {
		return nil, nil
	}
	return &guests[i], nil
}

// alwaysWith is whom the owner always lets in that is reports true of, or nil.
func alwaysWith(ctx context.Context, st *store.Store, is func(store.AlwaysLetIn) bool) (*store.AlwaysLetIn, error) {
	all, err := st.AlwaysLetIn(ctx)
	if err != nil {
		return nil, err
	}
	i := slices.IndexFunc(all, is)
	if i < 0 {
		return nil, nil
	}
	return &all[i], nil
}

func askingMessage(g store.Guest) *appv1.AskingGuest {
	return &appv1.AskingGuest{Id: g.ID, Name: g.Name, Code: g.Code, Since: timestamppb.New(g.AskedAt)}
}
