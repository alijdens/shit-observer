package reviews

import (
	"context"
	"crypto/rand"
	"errors"
	"maps"
	"slices"
	"strings"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// The owner's side of sharing a review:
// making its link, reading it, and all that ends it. Only getShare's
// answer carries the link: it, its secret and the id made from it go in no other answer, event, error or log.

// Sharing is what the service shares reviews with.
type Sharing struct {
	// Link is the share link with fragment.
	Link func(fragment string) string
	// Relay says whether the instance has a relay, and whether that relay carries joins, as it is now.
	Relay func() (has, joins bool)
}

// WithSharing serves the methods that share a review. Without it they are answered as ones the instance lacks.
func WithSharing(sh Sharing) Option {
	return func(s *Service) { s.sharing = &sh }
}

func (s *Service) registerSharing(r *appapi.Router) {
	share, stop, get, send := s.shareReview, s.stopSharing, s.getShare, s.sendGuestComments
	answer, remove := s.answerGuest, s.removeGuest
	if s.sharing == nil {
		share = appapi.Lacking[*appv1.ShareReviewRequest, *appv1.ShareReviewResponse]("ShareReview")
		stop = appapi.Lacking[*appv1.StopSharingRequest, *appv1.StopSharingResponse]("StopSharing")
		get = appapi.Lacking[*appv1.GetShareRequest, *appv1.GetShareResponse]("GetShare")
		send = appapi.Lacking[*appv1.SendGuestCommentsRequest, *appv1.SendGuestCommentsResponse]("SendGuestComments")
		answer = appapi.Lacking[*appv1.AnswerGuestRequest, *appv1.AnswerGuestResponse]("AnswerGuest")
		remove = appapi.Lacking[*appv1.RemoveGuestRequest, *appv1.RemoveGuestResponse]("RemoveGuest")
	}
	// Queries, never commands from the outbox: one resent late would share a review the owner stopped sharing since, or
	// answer for a guest who has moved on.
	appapi.Query(r, "ShareReview", share)
	appapi.Query(r, "StopSharing", stop)
	appapi.Query(r, "GetShare", get)
	appapi.Query(r, "AnswerGuest", answer)
	appapi.Query(r, "RemoveGuest", remove)
	// Sent late, it sends what the owner chose still.
	appapi.Command(r, "SendGuestComments", send)
}

// errUnpaired refuses a request about sharing from a browser that isn't paired any more.
var errUnpaired = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, "only a paired browser shares a review, says who gets in, or sends its guests' comments")

// stillPaired refuses the call unless the browser it came from is paired still, in the transaction ctx carries.
// A connection closes only once its browser's removal commits, so a request sent just before runs after it, and
// would undo what the removal ended.
func (s *Service) stillPaired(ctx context.Context, st *store.Store, call appapi.Call) error {
	if call.Conn == nil {
		return errUnpaired
	}
	was := call.Conn.Browser()
	b, err := st.PairedBrowser(ctx, was.StaticKey)
	if errors.Is(err, store.ErrNotFound) {
		return errUnpaired
	}
	if err != nil {
		return err
	}
	// Unpaired and paired again since.
	if b.ID != was.ID {
		return errUnpaired
	}
	return nil
}

// cannotShare is why the instance can't share a review now; REASON_UNSPECIFIED when it can.
func (s *Service) cannotShare() appv1.CannotShare_Reason {
	switch has, joins := s.sharing.Relay(); {
	case !has:
		return appv1.CannotShare_REASON_NO_RELAY
	case !joins:
		return appv1.CannotShare_REASON_RELAY_WITHOUT_JOINS
	}
	return appv1.CannotShare_REASON_UNSPECIFIED
}

var cannotShareWords = map[appv1.CannotShare_Reason]string{
	appv1.CannotShare_REASON_NO_RELAY:            "This review opens only on this machine, because S.H.I.T. runs without a relay. Ask your agent to set up the hosted relay to share it.",
	appv1.CannotShare_REASON_RELAY_WITHOUT_JOINS: "The relay you use has to be updated before you can share.",
}

// ownersChange runs fn, a change a paired browser asks for about the sharing of the review, in one transaction
// with the check that the browser is paired still, and returns the review's revision after it.
func (s *Service) ownersChange(ctx context.Context, call appapi.Call, handle string, fn func(ctx context.Context, st *store.Store) error) (uint64, error) {
	rev, err := s.revised(ctx, handle, func(ctx context.Context) error {
		st := s.db()
		if err := s.stillPaired(ctx, st, call); err != nil {
			return err
		}
		if _, err := s.review(ctx, handle); err != nil {
			return err
		}
		return fn(ctx, st)
	})
	return rev, unknownReview(err, handle)
}

func (s *Service) shareReview(ctx context.Context, call appapi.Call, req *appv1.ShareReviewRequest) (*appv1.ShareReviewResponse, error) {
	handle := req.GetReview()
	rev, err := s.ownersChange(ctx, call, handle, func(ctx context.Context, st *store.Store) error {
		if _, err := st.Share(ctx, handle); !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if words, ok := cannotShareWords[s.cannotShare()]; ok {
			return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "%s", words)
		}
		if s.ownerName() == "" {
			return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "Set your name first: it's what the people you share with see you as.")
		}
		secret := make([]byte, channel.SecretSize)
		rand.Read(secret)
		if _, err := st.AddShare(ctx, handle, secret, channel.ShareID(secret)); err != nil {
			return err
		}
		return s.emit(ctx, st, handle, &appv1.SharingChanged{Shared: true}, nil)
	})
	if err != nil {
		return nil, err
	}
	return &appv1.ShareReviewResponse{Revision: rev}, nil
}

func (s *Service) stopSharing(ctx context.Context, call appapi.Call, req *appv1.StopSharingRequest) (*appv1.StopSharingResponse, error) {
	handle := req.GetReview()
	rev, err := s.ownersChange(ctx, call, handle, func(ctx context.Context, st *store.Store) error {
		ended, err := s.bus.EndShare(ctx, handle)
		if err != nil || !ended {
			return err
		}
		return s.emit(ctx, st, handle, &appv1.SharingChanged{}, nil)
	})
	if err != nil {
		return nil, err
	}
	return &appv1.StopSharingResponse{Revision: rev}, nil
}

// sendGuestComments has the agent get the guests' comments the owner chose, whether the review is shared still or
// not: they stay once it isn't.
func (s *Service) sendGuestComments(ctx context.Context, call appapi.Call, req *appv1.SendGuestCommentsRequest) (*appv1.SendGuestCommentsResponse, error) {
	handle := req.GetReview()
	var sent []uint64
	// Each once, so a request does no more work than the review has guests' comments.
	ids := slices.Compact(slices.Sorted(slices.Values(req.GetComments())))
	rev, err := s.ownersChange(ctx, call, handle, func(ctx context.Context, st *store.Store) error {
		for _, id := range ids {
			was, err := st.SendGuestComment(ctx, handle, int64(id), store.SentByOwner)
			if errors.Is(err, store.ErrNotFound) {
				return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "review %q has no comment %d of a guest's", handle, id)
			}
			if err != nil {
				return err
			}
			if was {
				sent = append(sent, id)
			}
		}
		if len(sent) == 0 {
			return nil
		}
		return s.emit(ctx, st, handle, &appv1.GuestCommentsSent{Comments: sent}, nil)
	})
	if err != nil {
		return nil, err
	}
	return &appv1.SendGuestCommentsResponse{Revision: rev, Sent: uint32(len(sent))}, nil
}

// getShare answers a review that is shared as such even when the instance couldn't share it now, such as once its
// relay changed: its guests are in still, and the owner has to see them to put them out.
func (s *Service) getShare(ctx context.Context, call appapi.Call, req *appv1.GetShareRequest) (*appv1.GetShareResponse, error) {
	handle := req.GetReview()
	res := &appv1.GetShareResponse{}
	_, err := s.ownersChange(ctx, call, handle, func(ctx context.Context, st *store.Store) error {
		always, err := st.AlwaysLetIn(ctx)
		if err != nil {
			return err
		}
		byKey := map[string]*appv1.Guest{}
		for _, a := range always {
			g := alwaysMessage(a)
			byKey[string(a.StaticKey)] = g
			res.Always = append(res.Always, g)
		}
		sh, err := st.Share(ctx, handle)
		if errors.Is(err, store.ErrNotFound) {
			if reason := s.cannotShare(); reason != appv1.CannotShare_REASON_UNSPECIFIED {
				res.State = &appv1.GetShareResponse_CannotShare{CannotShare: &appv1.CannotShare{Reason: reason}}
			} else {
				res.State = &appv1.GetShareResponse_NotShared{NotShared: &appv1.NotShared{}}
			}
			return nil
		}
		if err != nil {
			return err
		}
		key, err := st.InstanceKey(ctx)
		if err != nil {
			return err
		}
		link := channel.PairingLink{InstanceKey: key.PublicKey().Bytes(), Secret: sh.Secret}
		shared := &appv1.Shared{Link: s.sharing.Link(link.Fragment()), Since: timestamppb.New(sh.At)}
		guests, err := st.Guests(ctx, handle)
		if err != nil {
			return err
		}
		commentedAs, err := st.LastGuestNames(ctx, handle)
		if err != nil {
			return err
		}
		for _, g := range guests {
			if g.Standing != store.GuestIn {
				continue
			}
			m := byKey[string(g.StaticKey)]
			if m == nil {
				m = onceMessage(g, commentedAs[g.ID])
			}
			shared.Guests = append(shared.Guests, m)
		}
		res.State = &appv1.GetShareResponse_Shared{Shared: shared}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return res, nil
}

// alwaysMessage is someone always let in, who is the same guest in every review.
func alwaysMessage(a store.AlwaysLetIn) *appv1.Guest {
	return &appv1.Guest{Id: a.ID, Always: true, Name: a.Name, Since: timestamppb.New(a.Since), CommentedAs: unlessSame(a.CommentedAs, a.Name)}
}

// onceMessage is a guest let in just once, who last commented under commentedAs.
func onceMessage(g store.Guest, commentedAs string) *appv1.Guest {
	return &appv1.Guest{Id: g.ID, Name: g.Name, Since: timestamppb.New(g.LetInAt), CommentedAs: unlessSame(commentedAs, g.Name)}
}

// unlessSame is the name someone last commented under, or none when it is the one they asked with.
func unlessSame(commentedAs, name string) string {
	if commentedAs == name {
		return ""
	}
	return commentedAs
}

// sharingNow is what the review's devices know of its sharing, read in the transaction ctx carries.
func (s *Service) sharingNow(ctx context.Context, st *store.Store, handle string) (*appv1.Sharing, error) {
	out := &appv1.Sharing{OwnerName: s.ownerName(), AsksOwner: s.asksOwner(), SendsOnArrival: s.sendsOnArrival()}
	_, err := st.Share(ctx, handle)
	if err != nil && !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}
	out.Shared = err == nil
	guests, err := st.Guests(ctx, handle)
	if err != nil {
		return nil, err
	}
	for _, g := range guests {
		if g.Standing == store.GuestWaiting {
			out.Asking = append(out.Asking, askingMessage(g))
		}
	}
	return out, nil
}

// AsksOwnerChanged tells the devices of every review whether the owner is asked about each guest, as it is now.
func (s *Service) AsksOwnerChanged(ctx context.Context) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		// Read in the transaction, so the last event of two changes has the last value.
		return s.emitToFollowed(ctx, st, &appv1.AsksOwnerChanged{AsksOwner: s.asksOwner()})
	})
}

// SendsOnArrivalChanged tells the devices of every review whether guests' comments go to the agent on arrival, as
// it is now. A comment that waits already goes on waiting.
func (s *Service) SendsOnArrivalChanged(ctx context.Context) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		// Read in the transaction, so the last event of two changes has the last value.
		return s.emitToFollowed(ctx, st, &appv1.SendsOnArrivalChanged{SendsOnArrival: s.sendsOnArrival()})
	})
}

// SharingEnded tells the devices what ended with a browser's pairing, in the transaction that ended it.
func (s *Service) SharingEnded(ctx context.Context, ended store.EndedSharing) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		for _, handle := range ended.Reviews {
			if err := s.emit(ctx, st, handle, &appv1.SharingChanged{}, nil); err != nil {
				return err
			}
		}
		for _, a := range ended.AlwaysLetIn {
			if err := s.emitToFollowed(ctx, st, &appv1.GuestRemoved{Guest: a.ID}); err != nil {
				return err
			}
		}
		return nil
	})
}

// BrowserPaired ends every guest the browser just paired is, and has it be let in always no more, in the
// transaction that pairs it: it is the owner's now.
func (s *Service) BrowserPaired(ctx context.Context, b store.PairedBrowser) error {
	return s.change(ctx, func(ctx context.Context, st *store.Store) error {
		guests, err := st.GuestsOfKey(ctx, b.StaticKey)
		if err != nil {
			return err
		}
		in, err := st.ReviewsGuestIsIn(ctx, b.StaticKey)
		if err != nil {
			return err
		}
		if _, err := s.bus.EndGuest(ctx, b.StaticKey, ""); err != nil {
			return err
		}
		always, err := st.ForgetAlwaysLetIn(ctx, b.StaticKey)
		wasAlways := err == nil
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
		if wasAlways {
			if err := s.emitToFollowed(ctx, st, &appv1.GuestRemoved{Guest: always.ID}, in...); err != nil {
				return err
			}
		}
		for _, g := range guests {
			var ev proto.Message
			switch {
			case g.Standing == store.GuestWaiting:
				ev = &appv1.GuestAnswered{Asking: g.ID}
			// One always let in is listed under that id alone.
			case g.Standing == store.GuestIn && !wasAlways:
				ev = &appv1.GuestRemoved{Guest: g.ID}
			default:
				continue
			}
			if err := s.emit(ctx, st, g.Review, ev, nil); err != nil {
				return err
			}
		}
		return nil
	})
}

// emitToFollowed emits payload, about what holds in every review, on each that has devices, and on those in also,
// for a device that resumes one of them: the state it gets doesn't say who is let in.
func (s *Service) emitToFollowed(ctx context.Context, st *store.Store, payload proto.Message, also ...string) error {
	s.mu.Lock()
	handles := slices.Collect(maps.Keys(s.devices))
	s.mu.Unlock()
	for _, handle := range also {
		if !slices.Contains(handles, handle) {
			handles = append(handles, handle)
		}
	}
	for _, handle := range handles {
		// A review deleted meanwhile has no devices to tell.
		if err := s.emit(ctx, st, handle, payload, nil); err != nil && !errors.Is(err, store.ErrNotFound) {
			return err
		}
	}
	return nil
}

// errShareLink refuses a text that would hand a share link to the agent, and to whoever reads its session.
var errShareLink = errors.New("The text holds a review's share link, and whoever reads it could ask to join: take the link out")

// noShareLink refuses with errShareLink a text that holds the link of a live share of the instance, or its
// fragment alone, within the transaction ctx carries, if any.
func noShareLink(ctx context.Context, st *store.Store, text string) error {
	secrets, err := st.ShareSecrets(ctx)
	if err != nil || len(secrets) == 0 {
		return err
	}
	// Markdown may escape the punctuation base64url has.
	text = strings.ReplaceAll(text, `\`, "")
	for _, secret := range secrets {
		if strings.Contains(text, channel.SecretTail(secret)) {
			return errShareLink
		}
	}
	return nil
}

// noShareLinkFrom is noShareLink, refusing the agent with a *Refusal and a device with an *Unmet.
func noShareLinkFrom(ctx context.Context, st *store.Store, author store.Author, text string) error {
	err := noShareLink(ctx, st, text)
	switch {
	case !errors.Is(err, errShareLink):
		return err
	case author == store.Agent:
		return &Refusal{err}
	}
	return &Unmet{err}
}
