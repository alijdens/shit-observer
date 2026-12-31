package reviews

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/timestamppb"

	"github.com/alijdens/shit-observer/internal/placement"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// Comment threads: each change to a thread is an event in the review's
// revision sequence, and every thread is placed in every doc version from the one it was made on.
// A device's commands run within the transaction that records their
// delivery as handled, whose events are sent once it commits.

// Thread is a thread with where it is in the review's latest doc version.
type Thread struct {
	store.Thread
	// Placement is nil when the thread has none in that version.
	Placement *store.Placement
}

// Threads lists the review's threads, oldest first, and records that the review was used. It returns
// store.ErrNotFound for an unknown review.
func (s *Service) Threads(ctx context.Context, handle string) ([]Thread, error) {
	st := s.db()
	var out []Thread
	err := st.Tx(ctx, func(ctx context.Context) error {
		var err error
		out, err = threads(ctx, st, handle, store.SharedDoc)
		return err
	})
	return out, err
}

// CreateThread starts a thread on the passage of the shared doc a anchors, with the owner's first
// comment, and places it in every version from a's to the latest. When a's quote isn't the text in its
// range in that version, the quote's only exact occurrence in it is taken instead. It refuses an empty
// quote or text, or a version the doc doesn't have, with a *Refusal, a quote found neither way or a
// thread past the review's bounds with an *Unmet.
func (s *Service) CreateThread(ctx context.Context, handle string, a store.Anchor, text string) (Thread, error) {
	return s.newThread(ctx, handle, onSharedDoc, a, nil, text)
}

// CreateGuestThread is CreateThread with the first comment of guest from, which waits for the owner to send it
// unless guests' comments go to the agent on arrival. It takes a passage only from the versions the share gives guests: an earlier one is refused as a quote that
// isn't found is.
func (s *Service) CreateGuestThread(ctx context.Context, handle string, a store.Anchor, from store.GuestRef, text string) (Thread, error) {
	return s.newThread(ctx, handle, onSharedDoc, a, &from, text)
}

func onSharedDoc(context.Context, *store.Store) (store.ReviewFile, error) { return sharedDoc, nil }

// CreateFileThread is CreateThread on the file of the review at path, as OpenFile answered it, other than
// the shared doc. It refuses a path the review holds no such file at with a *Refusal.
func (s *Service) CreateFileThread(ctx context.Context, handle, path string, a store.Anchor, text string) (Thread, error) {
	return s.newThread(ctx, handle, func(ctx context.Context, st *store.Store) (store.ReviewFile, error) {
		f, err := fileAt(ctx, st, handle, path)
		if errors.Is(err, store.ErrNotFound) {
			if _, err := st.Review(ctx, handle); err != nil {
				return f, err
			}
			return f, &Refusal{fmt.Errorf("the review holds no file %q", path)}
		}
		return f, err
	}, a, nil, text)
}

// newThread is CreateThread on the file of the review file finds, in the thread's transaction, or
// CreateGuestThread when from isn't nil.
func (s *Service) newThread(ctx context.Context, handle string, file func(context.Context, *store.Store) (store.ReviewFile, error), a store.Anchor, from *store.GuestRef, text string) (Thread, error) {
	if a.Quote == "" {
		return Thread{}, &Refusal{errors.New("a thread needs a quote of its passage")}
	}
	if text == "" {
		return Thread{}, &Refusal{errors.New("a comment needs text")}
	}
	var out Thread
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		// A guest's is checked with its name, by guestMayAdd.
		if from == nil {
			if err := noShareLinkFrom(ctx, st, store.Owner, text); err != nil {
				return err
			}
		}
		f, err := file(ctx, st)
		if err != nil {
			return err
		}
		// anchorIn keeps the quote, so the bounds can be checked before it searches for one.
		add := addition{newThread: true, text: text, quote: a.Quote, boundQuote: true}
		if from != nil {
			if err := s.guestMayAdd(ctx, st, handle, *from, add); err != nil {
				return err
			}
			if err := sinceShared(ctx, st, handle, a); err != nil {
				return err
			}
		} else if err := s.bounds.room(ctx, st, handle, add); err != nil {
			return err
		}
		v, err := anchorVersion(ctx, st, handle, f.Ordinal, a)
		if err != nil {
			return err
		}
		a, err = anchorIn(string(v.Content), a)
		if err != nil {
			return err
		}
		var th store.Thread
		if from != nil {
			if th, err = st.CreateGuestThread(ctx, handle, f.Ordinal, a, *from, text); err == nil {
				err = s.arrived(ctx, st, handle, &th.Comments[0])
			}
		} else {
			th, err = st.CreateThread(ctx, handle, f.Ordinal, a, store.Owner, text)
		}
		if err != nil {
			return err
		}
		out, err = s.placeNew(ctx, st, handle, th, a, string(v.Content))
		return err
	})
	return out, err
}

// guestMayAdd refuses with an *Unmet what guest from would add to the review past the guests' bounds, or that
// holds a share link, in its text or in the name.
func (s *Service) guestMayAdd(ctx context.Context, st *store.Store, handle string, from store.GuestRef, add addition) error {
	// Apart, so that neither ends what the other starts.
	if err := noShareLinkFrom(ctx, st, store.GuestAuthor, from.Name+"\n"+add.text); err != nil {
		return err
	}
	return s.bounds.guestRoom(ctx, st, handle, from.Name, add)
}

// sinceShared refuses a guest's passage from a version before the one the review was shared at: the owner may
// have taken out of the doc what isn't for guests before sharing it.
func sinceShared(ctx context.Context, st *store.Store, handle string, a store.Anchor) error {
	sh, err := st.Share(ctx, handle)
	if err == nil && a.Version < sh.DocVersion {
		return passageNotFound(a.Version)
	}
	return err
}

// anchorVersion is the version of file a was made on, refusing one the file doesn't have, such as another
// file's.
func anchorVersion(ctx context.Context, st *store.Store, handle string, file int64, a store.Anchor) (store.DocVersion, error) {
	if _, err := st.Review(ctx, handle); err != nil {
		return store.DocVersion{}, err
	}
	v, err := st.DocVersion(ctx, handle, file, a.Version)
	if errors.Is(err, store.ErrNotFound) {
		return store.DocVersion{}, &Refusal{fmt.Errorf("the review has no version %d", a.Version)}
	}
	return v, err
}

// placeNew places a thread just created on a, which anchorIn placed in its version, in every version of
// its file from a's to the latest, and emits ThreadCreated, or FileThreadCreated for a file other than
// the shared doc, with passages, those its first comment made.
func (s *Service) placeNew(ctx context.Context, st *store.Store, handle string, th store.Thread, a store.Anchor, content string, passages ...store.Passage) (Thread, error) {
	at, err := placeOnwards(ctx, st, handle, th.File, a, content)
	if err != nil {
		return Thread{}, err
	}
	var current store.Placement
	for _, p := range at {
		current = threadAt(th.ID, p)
		if err := st.SetPlacement(ctx, handle, current); err != nil {
			return Thread{}, err
		}
	}
	out := Thread{Thread: th, Placement: &current}
	if th.File != store.SharedDoc {
		f, err := fileOf(ctx, st, handle, th.File)
		if err != nil {
			return Thread{}, err
		}
		return out, s.emit(ctx, st, handle, &appv1.FileThreadCreated{Path: f.Path, Thread: threadMessage(out), Passages: passageMessages(passages)}, nil)
	}
	return out, s.emit(ctx, st, handle, &appv1.ThreadCreated{Thread: threadMessage(out), Passages: passageMessages(passages)}, nil)
}

// RenderBlock is a kind of block a device draws that can fail to draw.
type RenderBlock string

const Mermaid RenderBlock = "mermaid"

// renderFailures word a device's report of each kind of block, followed by the renderer's error.
var renderFailures = map[RenderBlock]string{
	Mermaid: "Mermaid couldn't draw this diagram",
}

// maxRenderError bounds the renderer's error kept in a report, in characters.
const maxRenderError = 1000

// Report is a device's render-problem report: its comment, and the thread it opened or was added to.
type Report struct {
	Thread, Comment int64
	Opened          bool
}

// ReportRenderProblem records device d's report that it couldn't draw the block a anchors, which the
// owner sent to the agent. It adds the report to the open
// render-problem thread placed on the same range in a's version, emitting CommentAdded, and otherwise
// opens one on a, placed as CreateThread places a thread. The report is worded from block and errText,
// cut to maxRenderError characters. It refuses an empty quote, an unknown block or a version the review
// doesn't have with a *Refusal, a quote CreateThread wouldn't place or a report past the review's bounds
// with an *Unmet. The quote, the block's whole source,
// has no bound of its own: the review's bytes bound it.
func (s *Service) ReportRenderProblem(ctx context.Context, handle string, a store.Anchor, block RenderBlock, errText string, d store.DeviceRef) (Report, error) {
	if a.Quote == "" {
		return Report{}, &Refusal{errors.New("a render problem needs the block's source")}
	}
	failure, ok := renderFailures[block]
	if !ok {
		return Report{}, &Refusal{fmt.Errorf("unknown block %q", block)}
	}
	report := failure + "."
	if errText = strings.TrimSpace(errText); errText != "" {
		if r := []rune(errText); len(r) > maxRenderError {
			errText = string(r[:maxRenderError]) + "…"
		}
		report = failure + ": " + errText
	}
	var out Report
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		if err := noShareLinkFrom(ctx, st, store.Owner, report); err != nil {
			return err
		}
		v, err := anchorVersion(ctx, st, handle, store.SharedDoc, a)
		if err != nil {
			return err
		}
		a, err = anchorIn(string(v.Content), a)
		if err != nil {
			return err
		}
		id, err := st.OpenRenderProblemAt(ctx, handle, a.Version, a.Start, a.End)
		switch {
		case err == nil:
			if err := s.bounds.room(ctx, st, handle, addition{thread: id, text: report}); err != nil {
				return err
			}
			c, err := st.AddReport(ctx, handle, id, d, report)
			if err != nil {
				return err
			}
			out = Report{Thread: id, Comment: c.ID}
			return s.emit(ctx, st, handle, &appv1.CommentAdded{Comment: commentMessage(c)}, nil)
		case !errors.Is(err, store.ErrNotFound):
			return err
		}
		if err := s.bounds.room(ctx, st, handle, addition{newThread: true, text: report, quote: a.Quote}); err != nil {
			return err
		}
		th, err := st.CreateRenderProblem(ctx, handle, store.SharedDoc, a, d, report)
		if err != nil {
			return err
		}
		out = Report{Thread: th.ID, Comment: th.Comments[0].ID, Opened: true}
		_, err = s.placeNew(ctx, st, handle, th, a, string(v.Content))
		return err
	})
	return out, err
}

// AddComment adds a comment by author to a thread of the review, and emits CommentAdded. It refuses an
// empty text with a *Refusal, and the owner's comment past the review's bounds with an *Unmet. The
// agent's comments are never refused by the bounds. passages are those the comment made (createPassage), of
// the file its thread is on.
func (s *Service) AddComment(ctx context.Context, handle string, thread int64, author store.Author, text string, passages ...store.Passage) (store.Comment, error) {
	if text == "" {
		return store.Comment{}, &Refusal{errors.New("a comment needs text")}
	}
	var c store.Comment
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		if err := noShareLinkFrom(ctx, st, author, text); err != nil {
			return err
		}
		if author != store.Agent {
			if err := s.bounds.room(ctx, st, handle, addition{thread: thread, text: text}); err != nil {
				return err
			}
		}
		var err error
		if c, err = st.AddComment(ctx, handle, thread, author, text); err != nil {
			return err
		}
		if author == store.Agent {
			s.active(ctx, st, Activity{Handle: handle, Thread: thread, Text: text})
		}
		return s.emit(ctx, st, handle, &appv1.CommentAdded{Comment: commentMessage(c), Passages: passageMessages(passages)}, nil)
	})
	return c, err
}

// arrived sends c, a guest's comment just stored in the transaction ctx carries, to the agent when the owner has
// them sent on arrival.
func (s *Service) arrived(ctx context.Context, st *store.Store, handle string, c *store.Comment) error {
	if !s.sendsOnArrival() {
		return nil
	}
	if _, err := st.SendGuestComment(ctx, handle, c.ID, store.SentOnArrival); err != nil {
		return err
	}
	c.SentAt, c.SentBy = c.CreatedAt, store.SentOnArrival
	return nil
}

// AddGuestComment adds the comment of guest from, which waits for the owner to send it unless guests' comments go
// to the agent on arrival, to a thread of the review, and emits CommentAdded. It returns store.ErrNotFound for a
// thread guests don't get, and refuses an empty text with a *Refusal and a comment past the guests' bounds with
// an *Unmet.
func (s *Service) AddGuestComment(ctx context.Context, handle string, thread int64, from store.GuestRef, text string) (store.Comment, error) {
	if text == "" {
		return store.Comment{}, &Refusal{errors.New("a comment needs text")}
	}
	var c store.Comment
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		th, err := st.Thread(ctx, handle, thread)
		if err != nil {
			return err
		}
		if !guestsGet(th) {
			return store.ErrNotFound
		}
		if err := s.guestMayAdd(ctx, st, handle, from, addition{thread: thread, text: text}); err != nil {
			return err
		}
		if c, err = st.AddGuestComment(ctx, handle, thread, from, text); err != nil {
			return err
		}
		if err := s.arrived(ctx, st, handle, &c); err != nil {
			return err
		}
		return s.emit(ctx, st, handle, &appv1.CommentAdded{Comment: commentMessage(c)}, nil)
	})
	return c, err
}

// ResolveThread resolves a thread of the review, recording who did, and emits ThreadUpdated. A resolved
// thread is returned as it is, with no event.
func (s *Service) ResolveThread(ctx context.Context, handle string, thread int64, by store.Author) (Thread, error) {
	return s.updateThread(ctx, handle, thread, func(ctx context.Context, st *store.Store) (bool, error) {
		return st.ResolveThread(ctx, handle, thread, by)
	})
}

// ResolveDrawn resolves a render-problem thread of the review as the device that reported it, because
// the block now draws there, and emits ThreadUpdated. Another device drawing the block proves nothing, as the failure may be that device's own,
// so it refuses another device, or a comment thread, with a
// *Refusal. It also refuses one ever resolved, by whoever, since the device may not have seen the owner
// reopen it.
func (s *Service) ResolveDrawn(ctx context.Context, handle string, thread int64, device string) (Thread, error) {
	return s.updateThread(ctx, handle, thread, func(ctx context.Context, st *store.Store) (bool, error) {
		th, err := st.Thread(ctx, handle, thread)
		if err != nil {
			return false, err
		}
		// A comment thread has no reporter, so no device matches it.
		if th.Reporter.ID != device {
			return false, &Refusal{errors.New("only the device that reported a render problem resolves it because the block draws")}
		}
		if th.ResolvedOnce {
			return false, &Refusal{errors.New("a render problem resolved before stays open until the owner or the agent resolves it")}
		}
		return st.ResolveThread(ctx, handle, thread, store.Device)
	})
}

// ReopenThread reopens a thread of the review, and emits ThreadUpdated. An open thread is returned as it
// is, with no event.
func (s *Service) ReopenThread(ctx context.Context, handle string, thread int64) (Thread, error) {
	return s.updateThread(ctx, handle, thread, func(ctx context.Context, st *store.Store) (bool, error) {
		return st.ReopenThread(ctx, handle, thread)
	})
}

func (s *Service) updateThread(ctx context.Context, handle string, id int64, update func(context.Context, *store.Store) (bool, error)) (Thread, error) {
	var out Thread
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		changed, err := update(ctx, st)
		if err != nil {
			return err
		}
		th, err := st.Thread(ctx, handle, id)
		if err != nil {
			return err
		}
		if out, err = placed(ctx, st, handle, th); err != nil || !changed {
			return err
		}
		ev := &appv1.ThreadUpdated{Thread: uint64(out.ID), ResolvedBy: authors[out.ResolvedBy]}
		if !out.ResolvedAt.IsZero() {
			ev.ResolvedAt = timestamppb.New(out.ResolvedAt)
		}
		return s.emit(ctx, st, handle, ev, nil)
	})
	return out, err
}

// MarkPickedUp records that the review's agent picked up the given owner, device or sent guest comments and
// edit-conflict threads, and emits CommentPickedUp with those it hadn't before, which it returns.
// Ids of other reviews' comments and threads, agent comments,
// waiting ones, threads of other kinds and unknown ids are ignored.
func (s *Service) MarkPickedUp(ctx context.Context, handle string, comments, conflicts []int64) (markedComments, markedConflicts []int64, err error) {
	err = s.change(ctx, func(ctx context.Context, st *store.Store) error {
		var err error
		if markedComments, err = st.MarkPickedUp(ctx, handle, comments); err != nil {
			return err
		}
		if markedConflicts, err = st.MarkConflictsPickedUp(ctx, handle, conflicts); err != nil {
			return err
		}
		if len(markedComments) == 0 && len(markedConflicts) == 0 {
			return nil
		}
		return s.emit(ctx, st, handle, &appv1.CommentPickedUp{Comments: uint64s(markedComments), Threads: uint64s(markedConflicts)}, nil)
	})
	return markedComments, markedConflicts, err
}

func uint64s(ids []int64) []uint64 {
	var out []uint64
	for _, id := range ids {
		out = append(out, uint64(id))
	}
	return out
}

// placeAll places the threads and passages of a file of the review in a new version of it, each from the
// last version it was placed in, before the version's DocChanged is emitted.
func (s *Service) placeAll(ctx context.Context, st *store.Store, handle string, file, version int64) error {
	threads, err := st.LastPlacements(ctx, handle, file, version)
	if err != nil {
		return err
	}
	passages, err := st.Passages(ctx, handle, file)
	if err != nil || len(threads)+len(passages) == 0 {
		return err
	}
	// Versions are numbered per review, so the file's previous version isn't always version-1.
	previous, err := st.PreviousDocVersion(ctx, handle, file, version)
	if err != nil {
		return err
	}
	ps, err := st.Placements(ctx, handle, file, previous)
	if err != nil {
		return err
	}
	lostAt := make(map[int64]*int64, len(ps))
	for _, p := range ps {
		lostAt[p.ThreadID] = p.LostAt
	}
	fs := make([]followed, 0, len(threads)+len(passages))
	for _, th := range threads {
		fs = append(fs, followed{quote: th.Quote, last: positionOf(th.Placement), lostAt: lostAt[th.ThreadID]})
	}
	for _, p := range passages {
		fs = append(fs, followed{quote: p.Quote, last: p.Last, lostAt: p.LostAt})
	}
	at, err := place(ctx, newTexts(st, handle, file), version, previous, fs)
	if err != nil {
		return err
	}
	for i, th := range threads {
		if err := st.SetPlacement(ctx, handle, threadAt(th.ThreadID, at[i])); err != nil {
			return err
		}
	}
	for i, p := range passages {
		if err := st.SetPassagePosition(ctx, handle, p.ID, at[len(threads)+i]); err != nil {
			return err
		}
	}
	return nil
}

// placeOnwards is where the passage a anchors, in content, the text of a's version of a file of the review,
// is in each version of the file from a's to the latest: one made on an older version follows its text
// forward as those there then did.
func placeOnwards(ctx context.Context, st *store.Store, handle string, file int64, a store.Anchor, content string) ([]store.Position, error) {
	vs, err := st.DocVersions(ctx, handle, file)
	if err != nil {
		return nil, err
	}
	texts := newTexts(st, handle, file)
	texts.m[a.Version] = content
	at := store.Position{Version: a.Version, Start: a.Start, End: a.End, State: store.Unchanged}
	out, f := []store.Position{at}, followed{quote: a.Quote, last: at}
	for _, v := range vs {
		if v.Number <= a.Version {
			continue
		}
		ps, err := place(ctx, texts, v.Number, at.Version, []followed{f})
		if err != nil {
			return nil, err
		}
		at = ps[0]
		out = append(out, at)
		if f.lostAt = at.LostAt; at.State != store.Detached {
			f.last = at
		}
	}
	return out, nil
}

// followed is a thread or a passage as place maps it to a new version of its file.
type followed struct {
	quote string
	// last is its latest position with a range, Detached when it never had one.
	last store.Position
	// lostAt is the point it had in the version before the new one, nil when it had none.
	lostAt *int64
}

func positionOf(p store.Placement) store.Position {
	return store.Position{Version: p.Version, Start: p.Start, End: p.End, State: p.State, LostAt: p.LostAt}
}

func threadAt(id int64, at store.Position) store.Placement {
	return store.Placement{ThreadID: id, Version: at.Version, Start: at.Start, End: at.End, State: at.State, LostAt: at.LostAt}
}

// place maps threads and passages to version, whose file's version before it is previous. Each is mapped
// from the last version it was placed in, so a detached one is retried there; one never placed stays
// detached. One that stays detached keeps where its passage was: the point the mapping gives when it was
// placed in the previous version, and otherwise its point there, mapped forward.
func place(ctx context.Context, texts *texts, version, previous int64, fs []followed) ([]store.Position, error) {
	newText, err := texts.get(ctx, version)
	if err != nil {
		return nil, err
	}
	out := make([]store.Position, len(fs))
	from := map[int64][]int{}
	for i, f := range fs {
		out[i] = store.Position{Version: version, State: store.Detached}
		if f.last.State != store.Detached {
			from[f.last.Version] = append(from[f.last.Version], i)
		}
	}
	for v, idx := range from {
		oldText, err := texts.get(ctx, v)
		if err != nil {
			return nil, err
		}
		ranges := make([]placement.Range, len(idx))
		for j, i := range idx {
			ranges[j] = placement.Range{Start: int(fs[i].last.Start), End: int(fs[i].last.End)}
		}
		settings := placement.DefaultSettings()
		for j, p := range placement.Map(oldText, ranges, newText, settings) {
			switch {
			case p.Range != nil:
				out[idx[j]].Start, out[idx[j]].End = int64(p.Range.Start), int64(p.Range.End)
				state := p.State
				// The mapping says how the passage fared since the version mapped from. The state says whether
				// its text differs from what was commented on, however many versions came between.
				if state != placement.Moved {
					state = placement.Compare(fs[idx[j]].quote, p.Text, settings)
				}
				out[idx[j]].State = placementStateOf[state]
			case p.At != nil && v == previous:
				at := int64(*p.At)
				out[idx[j]].LostAt = &at
			}
		}
	}
	if err := mapLostPoints(ctx, texts, previous, fs, out, newText); err != nil {
		return nil, err
	}
	return out, nil
}

// mapLostPoints maps to newText the point each of fs still detached in out had in the previous version: one
// detached for several versions follows each step, not the version it was last placed in.
func mapLostPoints(ctx context.Context, texts *texts, previous int64, fs []followed, out []store.Position, newText string) error {
	var idx []int
	var points []int
	for i, p := range out {
		if p.State == store.Detached && p.LostAt == nil && fs[i].lostAt != nil {
			idx = append(idx, i)
			points = append(points, int(*fs[i].lostAt))
		}
	}
	if len(idx) == 0 {
		return nil
	}
	oldText, err := texts.get(ctx, previous)
	if err != nil {
		return err
	}
	for j, at := range placement.MapPoints(oldText, points, newText) {
		if at != nil {
			v := int64(*at)
			out[idx[j]].LostAt = &v
		}
	}
	return nil
}

var placementStateOf = map[placement.State]store.PlacementState{
	placement.Unchanged: store.Unchanged,
	placement.Edited:    store.Edited,
	placement.Rewritten: store.Rewritten,
	placement.Moved:     store.Moved,
	placement.Detached:  store.Detached,
}

// anchorIn checks a device's anchor a against content, the text of a's version: its quote at its range,
// or else the quote's only exact occurrence in it. With neither, the thread would have no passage, and
// the agent would read any text a device sent as the one commented on, so it refuses with an *Unmet.
func anchorIn(content string, a store.Anchor) (store.Anchor, error) {
	if a.Start < a.End {
		if q, ok := placement.Slice(content, placement.Range{Start: int(a.Start), End: int(a.End)}); ok && q == a.Quote {
			return a, nil
		}
	}
	if i := strings.Index(content, a.Quote); i >= 0 && !strings.Contains(content[i+1:], a.Quote) {
		r := placement.RangeOf(content, i, i+len(a.Quote))
		return store.Anchor{Version: a.Version, Start: int64(r.Start), End: int64(r.End), Quote: a.Quote}, nil
	}
	return store.Anchor{}, passageNotFound(a.Version)
}

func passageNotFound(version int64) error {
	return &Unmet{fmt.Errorf("The passage wasn't found in version %d of the doc", version)}
}

// texts reads the versions of a file of a review as text for placing threads, each once.
type texts struct {
	st     *store.Store
	handle string
	file   int64
	m      map[int64]string
}

func newTexts(st *store.Store, handle string, file int64) *texts {
	return &texts{st: st, handle: handle, file: file, m: map[int64]string{}}
}

func (t *texts) get(ctx context.Context, version int64) (string, error) {
	if s, ok := t.m[version]; ok {
		return s, nil
	}
	v, err := t.st.DocVersion(ctx, t.handle, t.file, version)
	if err != nil {
		return "", err
	}
	t.m[version] = string(v.Content)
	return t.m[version], nil
}

// threads lists the threads on a file of the review, within a transaction ctx carries, and records that the
// review was used.
func threads(ctx context.Context, st *store.Store, handle string, file int64) ([]Thread, error) {
	return threadsBy(ctx, st, handle, file, st.Threads)
}

// threadsBy is threads, reading them with list, which decides whether that is a use of the review.
func threadsBy(ctx context.Context, st *store.Store, handle string, file int64, list listThreads) ([]Thread, error) {
	ths, err := list(ctx, handle, file)
	if err != nil {
		return nil, err
	}
	current, err := currentPlacements(ctx, st, handle, file)
	if err != nil {
		return nil, err
	}
	out := make([]Thread, len(ths))
	for i, th := range ths {
		out[i] = Thread{Thread: th}
		if p, ok := current[th.ID]; ok {
			out[i].Placement = &p
		}
	}
	return out, nil
}

// listThreads is store.Store's Threads or PeekThreads.
type listThreads func(ctx context.Context, handle string, file int64) ([]store.Thread, error)

// placed is th with its placement in its file's latest version.
func placed(ctx context.Context, st *store.Store, handle string, th store.Thread) (Thread, error) {
	current, err := currentPlacements(ctx, st, handle, th.File)
	if err != nil {
		return Thread{}, err
	}
	out := Thread{Thread: th}
	if p, ok := current[th.ID]; ok {
		out.Placement = &p
	}
	return out, nil
}

// currentPlacements are the placements of the threads on a file of the review in its latest version, by
// thread.
func currentPlacements(ctx context.Context, st *store.Store, handle string, file int64) (map[int64]store.Placement, error) {
	latest, err := latestVersion(ctx, st, handle, file)
	if err != nil {
		return nil, err
	}
	ps, err := st.Placements(ctx, handle, file, latest)
	if err != nil {
		return nil, err
	}
	out := make(map[int64]store.Placement, len(ps))
	for _, p := range ps {
		out[p.ThreadID] = p
	}
	return out, nil
}

// latestVersion is the number of the latest version of a file of the review, 0 when it has none.
func latestVersion(ctx context.Context, st *store.Store, handle string, file int64) (int64, error) {
	vs, err := st.DocVersions(ctx, handle, file)
	if err != nil || len(vs) == 0 {
		return 0, err
	}
	return vs[len(vs)-1].Number, nil
}

func threadMessage(th Thread) *appv1.Thread {
	m := &appv1.Thread{
		Id: uint64(th.ID),
		Anchor: &appv1.Anchor{
			Version: uint64(th.Anchor.Version),
			Start:   uint64(th.Anchor.Start),
			End:     uint64(th.Anchor.End),
			Quote:   th.Anchor.Quote,
		},
		CreatedAt:  timestamppb.New(th.CreatedAt),
		ResolvedBy: authors[th.ResolvedBy],
		Kind:       threadKinds[th.Kind],
	}
	if th.Kind == store.RenderProblem {
		m.Reporter = deviceMessage(th.Reporter)
	}
	if c := th.Conflict; c != nil {
		m.Conflict = &appv1.EditConflictTexts{Base: c.Base, Mine: c.Mine, Theirs: c.Theirs}
		m.PickedUp = !th.PickedUpAt.IsZero()
	}
	if th.Placement != nil {
		m.Placement = placementMessage(*th.Placement)
	}
	if !th.ResolvedAt.IsZero() {
		m.ResolvedAt = timestamppb.New(th.ResolvedAt)
	}
	for _, c := range th.Comments {
		m.Comments = append(m.Comments, commentMessage(c))
	}
	return m
}

func commentMessage(c store.Comment) *appv1.Comment {
	m := &appv1.Comment{
		Id:        uint64(c.ID),
		Thread:    uint64(c.ThreadID),
		Author:    authors[c.Author],
		Text:      c.Text,
		CreatedAt: timestamppb.New(c.CreatedAt),
		PickedUp:  !c.PickedUpAt.IsZero(),
	}
	switch c.Author {
	case store.Device:
		m.Device = deviceMessage(c.Device)
	case store.GuestAuthor:
		m.GuestName, m.Waiting = c.Guest.Name, c.Waiting()
	}
	return m
}

func deviceMessage(d store.DeviceRef) *appv1.Device {
	return &appv1.Device{Id: d.ID, Description: d.Description}
}

var authors = map[store.Author]appv1.Author{
	store.Owner:       appv1.Author_AUTHOR_OWNER,
	store.Agent:       appv1.Author_AUTHOR_AGENT,
	store.Device:      appv1.Author_AUTHOR_DEVICE,
	store.GuestAuthor: appv1.Author_AUTHOR_GUEST,
}

var threadKinds = map[store.ThreadKind]appv1.ThreadKind{
	store.CommentThread: appv1.ThreadKind_THREAD_KIND_COMMENT,
	store.RenderProblem: appv1.ThreadKind_THREAD_KIND_RENDER_PROBLEM,
	store.EditConflict:  appv1.ThreadKind_THREAD_KIND_EDIT_CONFLICT,
}

func placementMessage(p store.Placement) *appv1.ThreadPlacement {
	m := &appv1.ThreadPlacement{
		Thread:  uint64(p.ThreadID),
		Version: uint64(p.Version),
		State:   placementStates[p.State],
		Start:   uint64(p.Start),
		End:     uint64(p.End),
	}
	if p.LostAt != nil {
		m.LostAt = proto.Uint64(uint64(*p.LostAt))
	}
	return m
}
