package reviews

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/placement"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
	"github.com/alijdens/shit-observer/internal/wordmerge"
)

// Edit is the owner's edit of a passage of the shared doc.
type Edit struct {
	// Base is the version the owner edited, and Start and End the passage's range in its source, in
	// UTF-16 code units as anchors are.
	Base       int64
	Start, End int64
	// OldText is the passage's text in Base, and NewText what the owner wrote in its place.
	OldText, NewText string
	// Resolves is the edit-conflict thread the edit settles (keep mine, merge by hand), resolved by the
	// owner with it; 0 for none.
	Resolves int64
}

// Edited is an edit's outcome.
type Edited struct {
	// Version is the version the edit made, or the latest one when it changed nothing or Conflict is set.
	Version int64
	// Conflict says the edit touched words changed since Base, and nothing was written; Start and End
	// are then the passage's range in Version, in UTF-16 code units.
	Conflict   bool
	Start, End int64
	// Thread is the edit-conflict thread the conflict opened for the agent to merge; 0 when it went back
	// to the owner.
	Thread int64
}

// EditDoc merges the owner's edit, saved from device d, word by word into the latest version of the
// review's shared doc, in the transaction of a command
// registered with commandWritingDoc, which recorded the file as it is now. Merged, the result is recorded
// as a version by the owner through d, with its edit, and the file is written last, against the content
// just recorded, so a failed transaction leaves at most a file the watch records as the file's. On a
// conflict nothing is written to the doc: when the owner's setting lets the agent merge it, as it is
// now, the conflict opens an edit-conflict thread for the agent,
// and otherwise it goes back to the owner. An edit that settles a conflict thread, saved or changing
// nothing, resolves it as the owner's; one that conflicts again goes back to the owner, leaving the
// thread open, since the owner is settling it by hand. Every write of the shared doc goes through here.
//
// It refuses with a *Refusal a version the review doesn't have, a range outside it, an old text that
// isn't the range's or a thread to resolve that isn't one of the review's edit conflicts; with an *Unmet
// a doc that can't be read, the result past the doc size limit, the edit or its conflict past the
// review's bounds, or a file that changed since it was recorded or can't be written.
func (s *Service) EditDoc(ctx context.Context, handle string, e Edit, d store.DeviceRef) (Edited, error) {
	var out Edited
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		if err := noShareLinkFrom(ctx, st, store.Owner, e.NewText); err != nil {
			return err
		}
		r, err := st.Review(ctx, handle)
		if err != nil {
			return err
		}
		if r.DocUnavailable != "" {
			return &Unmet{fmt.Errorf("The doc can't be read: %s", r.DocUnavailable)}
		}
		base, err := st.DocVersion(ctx, handle, store.SharedDoc, e.Base)
		if errors.Is(err, store.ErrNotFound) {
			return &Refusal{fmt.Errorf("the review has no version %d", e.Base)}
		}
		if err != nil {
			return err
		}
		bs, be, ok := placement.Bytes(string(base.Content), placement.Range{Start: int(e.Start), End: int(e.End)})
		if !ok {
			return &Refusal{fmt.Errorf("the range %d-%d isn't within version %d", e.Start, e.End, e.Base)}
		}
		if string(base.Content[bs:be]) != e.OldText {
			return &Refusal{fmt.Errorf("the old text isn't version %d's text in the range", e.Base)}
		}
		if e.Resolves != 0 {
			th, err := st.Thread(ctx, handle, e.Resolves)
			if errors.Is(err, store.ErrNotFound) {
				return &Refusal{fmt.Errorf("the review has no thread %d", e.Resolves)}
			}
			if err != nil {
				return err
			}
			if th.Kind != store.EditConflict {
				return &Refusal{fmt.Errorf("thread %d isn't an edit conflict, so no edit settles it", e.Resolves)}
			}
		}
		latest, err := st.LatestDocVersion(ctx, handle, store.SharedDoc)
		if err != nil {
			return err
		}
		res, err := wordmerge.Merge(string(base.Content), string(latest.Content), e.OldText, e.NewText, wordmerge.Range{Start: bs, End: be})
		if err != nil {
			return err
		}
		if res.Conflicts != nil {
			// A thread needs a passage to anchor to, which a doc left with no word doesn't have.
			if e.Resolves == 0 && s.agentMerges() && wordmerge.HasWord(string(latest.Content[res.Widened.Start:res.Widened.End])) {
				id, err := s.openConflict(ctx, st, handle, string(base.Content), latest, e, bs, be, res)
				out = Edited{Version: latest.Number, Conflict: true, Thread: id}
				return err
			}
			rr := placement.RangeOf(string(latest.Content), res.Range.Start, res.Range.End)
			out = Edited{Version: latest.Number, Conflict: true, Start: int64(rr.Start), End: int64(rr.End)}
			return nil
		}
		if res.Text == string(latest.Content) {
			out = Edited{Version: latest.Number}
			return s.settle(ctx, handle, e.Resolves)
		}
		if len(res.Text) > files.MaxSize {
			return &Unmet{fmt.Errorf("The doc can be at most %s", size(files.MaxSize))}
		}
		if err := s.bounds.editFits(ctx, st, handle, e.NewText); err != nil {
			return err
		}
		v, err := s.recordWritten(ctx, handle, []byte(res.Text), store.OwnerAuthor(d))
		if err != nil {
			return err
		}
		if err := s.bounds.ownerVersionsFit(ctx, st, handle); err != nil {
			return err
		}
		rr := placement.RangeOf(res.Text, res.Range.Start, res.Range.End)
		if _, err := st.RecordDocEdit(ctx, handle, store.NewDocEdit{
			Before:   latest.Number,
			After:    v.Number,
			Start:    int64(rr.Start),
			End:      int64(rr.End),
			NewBytes: int64(len(e.NewText)),
		}); err != nil {
			return err
		}
		if err := s.emitUnreadEdits(ctx, st, handle); err != nil {
			return err
		}
		if err := s.settle(ctx, handle, e.Resolves); err != nil {
			return err
		}
		dir, name := docAt(r)
		if err := s.writeDoc(dir, name, []byte(res.Text), sha256.Sum256(latest.Content)); err != nil {
			if errors.Is(err, files.ErrChanged) {
				return &Unmet{errors.New("The doc changed as the edit was saved: save it again")}
			}
			return &Unmet{fmt.Errorf("The doc can't be written: %w", err)}
		}
		out = Edited{Version: v.Number}
		return nil
	})
	return out, err
}

// openConflict opens the edit-conflict thread of e, which conflicted with the changes from base, of
// which bs to be is its range in bytes, to latest, as the merge res found, and emits ThreadCreated. Its
// passage is the edited one in latest, widened to take in the conflicts at its edges, and its texts that
// passage in base, with the owner's change, and in latest.
func (s *Service) openConflict(ctx context.Context, st *store.Store, handle, base string, latest store.DocVersion, e Edit, bs, be int, res wordmerge.Result) (int64, error) {
	p, w := res.Passage, res.Widened
	theirs := string(latest.Content[w.Start:w.End])
	texts := store.ConflictTexts{
		Base:   base[p.Start:p.End],
		Mine:   base[p.Start:bs] + e.NewText + base[be:p.End],
		Theirs: theirs,
	}
	if err := s.bounds.conflictFits(ctx, st, handle, texts); err != nil {
		return 0, err
	}
	rr := placement.RangeOf(string(latest.Content), w.Start, w.End)
	a := store.Anchor{Version: latest.Number, Start: int64(rr.Start), End: int64(rr.End), Quote: theirs}
	th, err := st.CreateEditConflict(ctx, handle, store.SharedDoc, a, texts)
	if err != nil {
		return 0, err
	}
	_, err = s.placeNew(ctx, st, handle, th, a, string(latest.Content))
	return th.ID, err
}

// TellAgent is the owner telling the review's agent about the edits it hasn't picked up: it marks the
// ones it wasn't told about as told, which wakes the agent's wait as a comment does, and returns how many
// those were. With none it does nothing, so telling twice wakes once.
// It returns store.ErrNotFound for an unknown review.
func (s *Service) TellAgent(ctx context.Context, handle string) (int64, error) {
	var n int64
	err := s.change(ctx, func(ctx context.Context, st *store.Store) (err error) {
		if n, err = st.MarkDocEditsTold(ctx, handle); err != nil || n == 0 {
			return err
		}
		return s.emitUnreadEdits(ctx, st, handle)
	})
	return n, err
}

// unreadEditsMessage is the review's unread edits for the devices; nil when there are none.
func unreadEditsMessage(ctx context.Context, st *store.Store, handle string) (*appv1.UnreadEdits, error) {
	unread, untold, err := st.DocEditsUnread(ctx, handle)
	if err != nil || unread == 0 {
		return nil, err
	}
	return &appv1.UnreadEdits{Count: uint32(unread), Told: untold == 0}, nil
}

// emitUnreadEdits emits UnreadEditsChanged with the review's unread edits as they are now.
func (s *Service) emitUnreadEdits(ctx context.Context, st *store.Store, handle string) error {
	u, err := unreadEditsMessage(ctx, st, handle)
	if err != nil {
		return err
	}
	return s.emit(ctx, st, handle, &appv1.UnreadEditsChanged{Edits: u}, nil)
}

func (s *Service) tellAgent(ctx context.Context, _ appapi.Call, req *appv1.TellAgentRequest) (*appv1.TellAgentResponse, error) {
	if err := s.threadCommand(ctx, req.GetReview()); err != nil {
		return nil, err
	}
	var n int64
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		n, err = s.TellAgent(ctx, req.GetReview())
		return err
	})
	if err != nil {
		return nil, unknownReview(err, req.GetReview())
	}
	return &appv1.TellAgentResponse{Revision: rev, Edits: uint32(n)}, nil
}

// settle resolves the edit-conflict thread an edit settled, as the owner, when there is one.
func (s *Service) settle(ctx context.Context, handle string, thread int64) error {
	if thread == 0 {
		return nil
	}
	_, err := s.ResolveThread(ctx, handle, thread, store.Owner)
	return err
}

func (s *Service) editDoc(ctx context.Context, call appapi.Call, req *appv1.EditDocRequest) (*appv1.EditDocResponse, error) {
	if err := s.threadCommand(ctx, req.GetReview()); err != nil {
		return nil, err
	}
	if call.Conn == nil {
		return nil, errNoDevice
	}
	if req.Resolves != nil && req.GetResolves() == 0 {
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "the review has no thread 0")
	}
	var out Edited
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		out, err = s.EditDoc(ctx, req.GetReview(), Edit{
			Base:     int64(req.GetBaseVersion()),
			Start:    int64(req.GetRange().GetStart()),
			End:      int64(req.GetRange().GetEnd()),
			OldText:  req.GetOldText(),
			NewText:  req.GetNewText(),
			Resolves: int64(req.GetResolves()),
		}, connDevice(call))
		return err
	})
	if err != nil {
		return nil, editError(err, req.GetReview())
	}
	res := &appv1.EditDocResponse{Revision: rev}
	switch {
	case out.Thread != 0:
		res.Outcome = &appv1.EditDocResponse_SentToAgent{SentToAgent: &appv1.EditSentToAgent{Thread: uint64(out.Thread)}}
	case out.Conflict:
		res.Outcome = &appv1.EditDocResponse_Conflict{Conflict: &appv1.EditConflict{
			Version: uint64(out.Version),
			Range:   &appv1.SourceRange{Start: uint64(out.Start), End: uint64(out.End)},
		}}
	default:
		res.Outcome = &appv1.EditDocResponse_Saved{Saved: &appv1.EditSaved{Version: uint64(out.Version)}}
	}
	return res, nil
}

// editError turns EditDoc's errors into the device's.
func editError(err error, handle string) error {
	var refusal *Refusal
	var unmet *Unmet
	switch {
	case errors.As(err, &refusal):
		return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "%v", refusal)
	case errors.As(err, &unmet):
		return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "%v", unmet)
	}
	return unknownReview(err, handle)
}
