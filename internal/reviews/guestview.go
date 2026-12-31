package reviews

import (
	"path/filepath"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/appapi"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// guestView makes what one guest of a review is sent from what the owner's devices are: the snapshot, the
// events it missed and each live one. It builds every message field by field, so whatever is added to one later
// reaches no guest until it is added here too, with why a stranger holding the link may have it.
type guestView struct {
	// ownerName is the owner's name now. A guest gets no earlier one, which an event it asks for may hold.
	ownerName string
	// threads are the threads it gets, and own its own comments, by id.
	threads, own map[uint64]bool
}

// newGuestView is the view of g, where ths are the threads on the review's shared doc.
func newGuestView(g store.Guest, ths []store.Thread, ownerName string) guestView {
	v := guestView{ownerName: ownerName, threads: map[uint64]bool{}, own: map[uint64]bool{}}
	for _, th := range ths {
		if !guestsGet(th) {
			continue
		}
		v.threads[uint64(th.ID)] = true
		for _, c := range th.Comments {
			if c.Guest.ID != "" && c.Guest.ID == g.ID {
				v.own[uint64(c.ID)] = true
			}
		}
	}
	return v
}

// guestsGet is whether a review's guests get th, and may reply in it: one on the shared doc, other than an edit
// conflict, which holds the owner's unsaved words.
func guestsGet(th store.Thread) bool {
	return th.File == store.SharedDoc && (th.Kind == store.CommentThread || th.Kind == store.RenderProblem)
}

// guestDoc is the path of r's shared doc for a guest: within the project, or the file's name alone for a doc
// outside it, whose folders are the owner's.
func guestDoc(r store.Review) string {
	if isOutside(r) {
		return filepath.Base(r.DocPath)
	}
	return ShownDoc(r)
}

func (v guestView) snapshot(in *appv1.ReviewSnapshot, r store.Review) *appv1.ReviewSnapshot {
	out := &appv1.ReviewSnapshot{
		Revision:  in.GetRevision(),
		DocPath:   guestDoc(r),
		Listening: in.GetListening(),
		Ended:     in.GetEnded(),
		AgentName: in.GetAgentName(),
		// Without it the page takes an ended review for one that is read-only.
		StaysOpen: in.GetStaysOpen(),
		Sharing:   v.sharing(),
	}
	if d := in.GetDoc(); d != nil {
		out.Doc = v.docVersion(d)
	}
	if in.GetUnavailable() != nil {
		out.Unavailable = guestUnavailable()
	}
	if b := in.GetBounds(); b != nil {
		out.Bounds = &appv1.ContentBounds{Comment: b.GetComment(), Quote: b.GetQuote()}
	}
	for _, th := range in.GetThreads() {
		if m := v.thread(th); m != nil {
			out.Threads = append(out.Threads, m)
		}
	}
	return out
}

func (v guestView) events(in *appv1.ReviewEvents) *appv1.ReviewEvents {
	out := &appv1.ReviewEvents{Revision: in.GetRevision(), Sharing: v.sharing()}
	for _, ev := range in.GetEvents() {
		m := &appv1.Event{Scope: appapi.Review(ev.GetScope().GetReview()), Revision: ev.GetRevision()}
		// One that can't be read, or packed again, is one the guest doesn't get.
		if payload, err := ev.GetPayload().UnmarshalNew(); err == nil {
			if made := v.event(payload); made != nil {
				m.Payload, _ = anypb.New(made)
			}
		}
		out.Events = append(out.Events, m)
	}
	return out
}

func (v guestView) sharing() *appv1.Sharing {
	return &appv1.Sharing{Guest: true, OwnerName: v.ownerName}
}

// event is what the guest gets of an event with payload, or nil when that is nothing.
func (v guestView) event(payload proto.Message) proto.Message {
	switch in := payload.(type) {
	case *appv1.DocChanged:
		switch in.GetChange().(type) {
		case *appv1.DocChanged_Version:
			return docChanged(v.docVersion(in.GetVersion()))
		case *appv1.DocChanged_Unavailable:
			return &appv1.DocChanged{Change: &appv1.DocChanged_Unavailable{Unavailable: guestUnavailable()}}
		}
	case *appv1.ThreadCreated:
		if th := v.thread(in.GetThread()); th != nil {
			return &appv1.ThreadCreated{Thread: th, Passages: guestPassages(in.GetPassages())}
		}
	case *appv1.ThreadUpdated:
		if v.threads[in.GetThread()] {
			return &appv1.ThreadUpdated{Thread: in.GetThread(), ResolvedBy: in.GetResolvedBy(), ResolvedAt: in.GetResolvedAt()}
		}
	case *appv1.CommentAdded:
		if v.threads[in.GetComment().GetThread()] {
			return &appv1.CommentAdded{Comment: v.comment(in.GetComment()), Passages: guestPassages(in.GetPassages())}
		}
	case *appv1.CommentPickedUp:
		if own := v.ownOf(in.GetComments()); own != nil {
			return &appv1.CommentPickedUp{Comments: own}
		}
	case *appv1.GuestCommentsSent:
		// Its writer is told that they wait, and so that they no longer do.
		if own := v.ownOf(in.GetComments()); own != nil {
			return &appv1.GuestCommentsSent{Comments: own}
		}
	case *appv1.ListeningChanged:
		return &appv1.ListeningChanged{Listening: in.GetListening()}
	case *appv1.ReviewEnded:
		return &appv1.ReviewEnded{}
	case *appv1.ReviewConnected:
		return &appv1.ReviewConnected{}
	case *appv1.OwnerNameChanged:
		return &appv1.OwnerNameChanged{Name: v.ownerName}
	}
	return nil
}

// ownOf is those of comments the guest wrote, nil when none is.
func (v guestView) ownOf(comments []uint64) []uint64 {
	var own []uint64
	for _, id := range comments {
		if v.own[id] {
			own = append(own, id)
		}
	}
	return own
}

// guestUnavailable says that the doc can't be read, and not why: the reason names it by its path on the owner's
// machine.
func guestUnavailable() *appv1.DocUnavailable {
	return &appv1.DocUnavailable{Reason: "It can't be read on the computer it is shared from."}
}

func (v guestView) docVersion(in *appv1.DocVersion) *appv1.DocVersion {
	info := in.GetInfo()
	out := &appv1.DocVersion{
		// Not the browser an owner's version was saved from.
		Info:     &appv1.DocVersionInfo{Number: info.GetNumber(), Hash: info.GetHash(), RecordedAt: info.GetRecordedAt(), Author: info.GetAuthor()},
		Content:  in.GetContent(),
		Passages: guestPassages(in.GetPassages()),
	}
	for _, p := range in.GetPlacements() {
		if v.threads[p.GetThread()] {
			out.Placements = append(out.Placements, guestPlacement(p))
		}
	}
	return out
}

// thread is what the guest gets of a thread on the shared doc, or nil when that is nothing.
func (v guestView) thread(in *appv1.Thread) *appv1.Thread {
	if !v.threads[in.GetId()] {
		return nil
	}
	a := in.GetAnchor()
	out := &appv1.Thread{
		Id:         in.GetId(),
		Anchor:     &appv1.Anchor{Version: a.GetVersion(), Start: a.GetStart(), End: a.GetEnd(), Quote: a.GetQuote()},
		CreatedAt:  in.GetCreatedAt(),
		ResolvedBy: in.GetResolvedBy(),
		ResolvedAt: in.GetResolvedAt(),
		Kind:       in.GetKind(),
	}
	if p := in.GetPlacement(); p != nil {
		out.Placement = guestPlacement(p)
	}
	for _, c := range in.GetComments() {
		out.Comments = append(out.Comments, v.comment(c))
	}
	return out
}

func (v guestView) comment(in *appv1.Comment) *appv1.Comment {
	own := v.own[in.GetId()]
	return &appv1.Comment{
		Id:        in.GetId(),
		Thread:    in.GetThread(),
		Author:    in.GetAuthor(),
		Text:      in.GetText(),
		CreatedAt: in.GetCreatedAt(),
		// Whether the agent has the owner's comments is between the two of them.
		PickedUp: own && in.GetPickedUp(),
		Own:      own,
		// Who wrote what is for everyone in the review to see, and is all a guest typed about themselves.
		GuestName: in.GetGuestName(),
		// Whether the owner sent another guest's comment on is between the two of them.
		Waiting: own && in.GetWaiting(),
	}
}

func guestPlacement(in *appv1.ThreadPlacement) *appv1.ThreadPlacement {
	return &appv1.ThreadPlacement{
		Thread: in.GetThread(), Version: in.GetVersion(), State: in.GetState(), Start: in.GetStart(), End: in.GetEnd(), LostAt: in.LostAt,
	}
}

func guestPassages(in []*appv1.Passage) []*appv1.Passage {
	var out []*appv1.Passage
	for _, p := range in {
		out = append(out, &appv1.Passage{
			Id: p.GetId(), Version: p.GetVersion(), State: p.GetState(), Start: p.GetStart(), End: p.GetEnd(), LostAt: p.LostAt,
		})
	}
	return out
}
