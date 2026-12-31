package store

import (
	"context"
	"database/sql"
	"errors"
	"time"

	"github.com/alijdens/shit-observer/internal/store/internal/reviewsdb"
	"github.com/alijdens/shit-observer/internal/store/internal/sharesdb"
	"github.com/alijdens/shit-observer/internal/store/internal/threadsdb"
)

// Author is who wrote a comment or resolved a thread.
type Author string

const (
	Owner Author = "owner"
	Agent Author = "agent"
	// Device is a paired browser reporting a block it couldn't draw, never the owner's words.
	Device Author = "device"
	// GuestAuthor is a Guest of the review, never the owner's words.
	GuestAuthor Author = "guest"
)

// Authors are all there are. Tests hold what tells them apart to each of them, so a new one is never taken for
// the owner.
var Authors = []Author{Owner, Agent, Device, GuestAuthor}

// ThreadKind says what a thread is about.
type ThreadKind string

const (
	// CommentThread is the owner's conversation with the agent about a passage.
	CommentThread ThreadKind = "comment"
	// RenderProblem holds devices' reports of a block they couldn't draw.
	RenderProblem ThreadKind = "render_problem"
	// EditConflict holds the owner's edit that conflicted with a change made meanwhile, for the agent to
	// merge. It starts with no comment.
	EditConflict ThreadKind = "edit_conflict"
)

// ConflictTexts are the texts of an edit conflict.
type ConflictTexts struct {
	// Base is the passage as the owner started editing it, Mine the owner's text, and Theirs the passage
	// when the edit conflicted, which is the thread's quote.
	Base, Mine, Theirs string
}

// DeviceRef is a paired browser as it was when it wrote, kept apart from its pairing so it outlives it.
type DeviceRef struct {
	ID          string
	Description string
}

// GuestRef is a guest as it was when it wrote.
type GuestRef struct {
	// ID is the Guest's, empty once that guest is gone.
	ID string
	// Name is the one the comment came with, which proves nothing.
	Name string
}

// SentBy says how a guest's comment was sent to the agent.
type SentBy string

const (
	SentByOwner   SentBy = "owner"
	SentOnArrival SentBy = "arrival"
)

// Anchor is the passage a thread was made on: a range of a doc version's markdown source, in UTF-16
// code units, and the source text in it.
type Anchor struct {
	Version int64
	Start   int64
	End     int64
	Quote   string
}

// Thread is a conversation about a passage of a file of a review.
type Thread struct {
	ID int64
	// File is the ordinal of the review's file the thread is on.
	File   int64
	Kind   ThreadKind
	Anchor Anchor
	// Reporter is a render problem's device whose report opened it; zero for a comment thread.
	Reporter  DeviceRef
	CreatedAt time.Time
	// ResolvedAt is zero, and ResolvedBy empty, while the thread is open.
	ResolvedAt time.Time
	ResolvedBy Author
	// ResolvedOnce is whether the thread was ever resolved, by whoever, even if reopened since.
	ResolvedOnce bool
	// Conflict is an edit conflict's texts; nil for the other kinds.
	Conflict *ConflictTexts
	// PickedUpAt is when the review's agent picked up an edit conflict; zero until then, and for the
	// other kinds, whose comments are picked up instead.
	PickedUpAt time.Time
	Comments   []Comment
}

// Comment is one message in a thread.
type Comment struct {
	ID        int64
	ThreadID  int64
	Author    Author
	Text      string
	CreatedAt time.Time
	// PickedUpAt is when the review's agent picked up an owner, device or sent guest comment; zero until
	// then, and for agent comments.
	PickedUpAt time.Time
	// Device is a device comment's writer; zero for the others.
	Device DeviceRef
	// Guest is a guest's comment's writer; zero for the others.
	Guest GuestRef
	// SentAt and SentBy say when and how a guest's comment was sent to the agent; zero while it is Waiting,
	// and for the others.
	SentAt time.Time
	SentBy SentBy
}

// Waiting is whether c is a guest's comment the agent wasn't sent, which to the agent doesn't exist.
func (c Comment) Waiting() bool {
	return c.Author == GuestAuthor && c.SentAt.IsZero()
}

// PlacementState says how a thread's passage in a doc version differs from the one the thread was made
// on, or where it went.
type PlacementState string

const (
	Unchanged PlacementState = "unchanged"
	Edited    PlacementState = "edited"
	Rewritten PlacementState = "rewritten"
	Moved     PlacementState = "moved"
	Detached  PlacementState = "detached"
)

// Placement is where a thread is in one doc version. Start and End are zero when it's detached.
type Placement struct {
	ThreadID int64
	Version  int64
	Start    int64
	End      int64
	State    PlacementState
	// LostAt is where a detached thread's passage was in the version, in UTF-16 code units: nil when it's
	// placed, or was detached since its creation.
	LostAt *int64
}

// CreateThread starts a thread on a file of the review with the first comment of author, the owner or
// the agent.
func (s *Store) CreateThread(ctx context.Context, handle string, file int64, a Anchor, author Author, text string) (Thread, error) {
	return s.createThread(ctx, handle, file, CommentThread, a, writer{author: author}, text, nil)
}

// CreateGuestThread starts a thread on a file of the review with the first comment of guest g, which waits.
func (s *Store) CreateGuestThread(ctx context.Context, handle string, file int64, a Anchor, g GuestRef, text string) (Thread, error) {
	return s.createThread(ctx, handle, file, CommentThread, a, writer{author: GuestAuthor, guest: g}, text, nil)
}

// CreateRenderProblem starts a render-problem thread on a file of the review with the report of the
// device that couldn't draw the block a anchors.
func (s *Store) CreateRenderProblem(ctx context.Context, handle string, file int64, a Anchor, d DeviceRef, report string) (Thread, error) {
	return s.createThread(ctx, handle, file, RenderProblem, a, writer{author: Device, device: d}, report, nil)
}

// CreateEditConflict starts an edit-conflict thread on a file of the review, on the passage a anchors when
// the edit conflicted, holding its texts and no comment; a's quote is c.Theirs.
func (s *Store) CreateEditConflict(ctx context.Context, handle string, file int64, a Anchor, c ConflictTexts) (Thread, error) {
	return s.createThread(ctx, handle, file, EditConflict, a, writer{}, "", &c)
}

// createThread starts a thread of kind on file with by's first comment, text, or with none for an
// edit conflict, which holds conflict. It returns ErrNotFound for a file the review doesn't hold.
func (s *Store) createThread(ctx context.Context, handle string, file int64, kind ThreadKind, a Anchor, by writer, text string, conflict *ConflictTexts) (Thread, error) {
	var t Thread
	reporter := by.device
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if err := fileInReview(ctx, q, r.ID, file); err != nil {
			return err
		}
		now := s.now()
		var texts ConflictTexts
		if conflict != nil {
			texts = *conflict
		}
		id, err := q.threads.InsertThread(ctx, threadsdb.InsertThreadParams{
			ReviewID:            r.ID,
			File:                file,
			Kind:                string(kind),
			AnchorVersion:       a.Version,
			AnchorStart:         a.Start,
			AnchorEnd:           a.End,
			AnchorQuote:         a.Quote,
			ReporterID:          nullString(reporter.ID, kind == RenderProblem),
			ReporterDescription: nullString(reporter.Description, kind == RenderProblem),
			CreatedAt:           ms(now),
			ConflictBase:        nullString(texts.Base, conflict != nil),
			ConflictMine:        nullString(texts.Mine, conflict != nil),
			ConflictTheirs:      nullString(texts.Theirs, conflict != nil),
		})
		if err != nil {
			return err
		}
		t = Thread{ID: id, File: file, Kind: kind, Anchor: a, Reporter: reporter, CreatedAt: fromMS(ms(now)), Conflict: conflict}
		if conflict != nil {
			return nil
		}
		c, err := insertComment(ctx, q, id, by, text, now)
		t.Comments = []Comment{c}
		return err
	})
	return t, err
}

// OpenRenderProblemAt returns the open render-problem thread of the review placed on the range from
// start to end in a doc version, the oldest if there are several, or ErrNotFound.
func (s *Store) OpenRenderProblemAt(ctx context.Context, handle string, version, start, end int64) (int64, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return 0, err
	}
	id, err := q.threads.FindOpenRenderProblem(ctx, threadsdb.FindOpenRenderProblemParams{
		ReviewID:   r.ID,
		DocVersion: version,
		RangeStart: sql.NullInt64{Int64: start, Valid: true},
		RangeEnd:   sql.NullInt64{Int64: end, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return 0, ErrNotFound
	}
	return id, err
}

// Threads lists the threads on a file of the review with their comments, oldest first, for a device or an
// agent: it records that the review was used.
func (s *Store) Threads(ctx context.Context, handle string, file int64) ([]Thread, error) {
	return s.listThreads(ctx, handle, file, s.useReview)
}

// PeekThreads is Threads for a guest, whose reading is no use of the review: it records none.
func (s *Store) PeekThreads(ctx context.Context, handle string, file int64) ([]Thread, error) {
	return s.listThreads(ctx, handle, file, getReview)
}

func (s *Store) listThreads(ctx context.Context, handle string, file int64, review func(context.Context, queries, string) (reviewsdb.Review, error)) ([]Thread, error) {
	var (
		rows     []threadsdb.ListThreadsRow
		comments []threadsdb.Comment
	)
	err := s.tx(ctx, func(q queries) error {
		r, err := review(ctx, q, handle)
		if err != nil {
			return err
		}
		if rows, err = q.threads.ListThreads(ctx, threadsdb.ListThreadsParams{ReviewID: r.ID, File: file}); err != nil {
			return err
		}
		comments, err = q.threads.ListFileComments(ctx, threadsdb.ListFileCommentsParams{ReviewID: r.ID, File: file})
		return err
	})
	if err != nil {
		return nil, err
	}
	byThread := map[int64][]threadsdb.Comment{}
	for _, c := range comments {
		byThread[c.ThreadID] = append(byThread[c.ThreadID], c)
	}
	out := make([]Thread, len(rows))
	for i, row := range rows {
		out[i] = thread(row, byThread[row.ID])
	}
	return out, nil
}

// Thread returns a thread of the review with its comments, or ErrNotFound. It doesn't record that the
// review was used: it is read by whoever just changed the thread.
func (s *Store) Thread(ctx context.Context, handle string, id int64) (Thread, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return Thread{}, err
	}
	row, err := q.threads.GetThread(ctx, threadsdb.GetThreadParams{ID: id, ReviewID: r.ID})
	if errors.Is(err, sql.ErrNoRows) {
		return Thread{}, ErrNotFound
	}
	if err != nil {
		return Thread{}, err
	}
	comments, err := q.threads.ListThreadComments(ctx, id)
	if err != nil {
		return Thread{}, err
	}
	return thread(threadsdb.ListThreadsRow(row), comments), nil
}

func thread(row threadsdb.ListThreadsRow, comments []threadsdb.Comment) Thread {
	t := Thread{
		ID:   row.ID,
		File: row.File,
		Kind: ThreadKind(row.Kind),
		Anchor: Anchor{
			Version: row.AnchorVersion,
			Start:   row.AnchorStart,
			End:     row.AnchorEnd,
			Quote:   row.AnchorQuote,
		},
		Reporter:     DeviceRef{ID: row.ReporterID.String, Description: row.ReporterDescription.String},
		CreatedAt:    fromMS(row.CreatedAt),
		ResolvedAt:   fromNullMS(row.ResolvedAt),
		ResolvedBy:   Author(row.ResolvedBy.String),
		ResolvedOnce: row.ResolvedOnce != 0,
		PickedUpAt:   fromNullMS(row.PickedUpAt),
	}
	if row.ConflictBase.Valid {
		t.Conflict = &ConflictTexts{Base: row.ConflictBase.String, Mine: row.ConflictMine.String, Theirs: row.ConflictTheirs.String}
	}
	for _, c := range comments {
		t.Comments = append(t.Comments, comment(c))
	}
	return t
}

// AddComment adds a comment by the owner or the agent to a thread of the review.
func (s *Store) AddComment(ctx context.Context, handle string, threadID int64, author Author, text string) (Comment, error) {
	return s.addComment(ctx, handle, threadID, writer{author: author}, text)
}

// AddGuestComment adds the comment of guest g, which waits, to a thread of the review.
func (s *Store) AddGuestComment(ctx context.Context, handle string, threadID int64, g GuestRef, text string) (Comment, error) {
	return s.addComment(ctx, handle, threadID, writer{author: GuestAuthor, guest: g}, text)
}

// AddReport adds device d's report to a thread of the review.
func (s *Store) AddReport(ctx context.Context, handle string, threadID int64, d DeviceRef, report string) (Comment, error) {
	return s.addComment(ctx, handle, threadID, writer{author: Device, device: d}, report)
}

func (s *Store) addComment(ctx context.Context, handle string, threadID int64, by writer, text string) (Comment, error) {
	var c Comment
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if err := threadInReview(ctx, q, threadID, r.ID); err != nil {
			return err
		}
		c, err = insertComment(ctx, q, threadID, by, text, s.now())
		return err
	})
	return c, err
}

// ResolveThread closes a thread of the review, and reports whether it was open. Resolving a
// resolved thread changes nothing, so it keeps who resolved it first.
func (s *Store) ResolveThread(ctx context.Context, handle string, threadID int64, by Author) (bool, error) {
	return s.setResolved(ctx, handle, threadID, nullMS(s.now()), sql.NullString{String: string(by), Valid: true})
}

// ReopenThread reopens a thread of the review, and reports whether it was resolved.
func (s *Store) ReopenThread(ctx context.Context, handle string, threadID int64) (bool, error) {
	return s.setResolved(ctx, handle, threadID, sql.NullInt64{}, sql.NullString{})
}

func (s *Store) setResolved(ctx context.Context, handle string, threadID int64, at sql.NullInt64, by sql.NullString) (bool, error) {
	changed := false
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		row, err := q.threads.GetThread(ctx, threadsdb.GetThreadParams{ID: threadID, ReviewID: r.ID})
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil || row.ResolvedAt.Valid == at.Valid {
			return err
		}
		changed = true
		_, err = q.threads.SetThreadResolved(ctx, threadsdb.SetThreadResolvedParams{ResolvedAt: at, ResolvedBy: by, ID: threadID, ReviewID: r.ID})
		return err
	})
	return changed, err
}

// CommentsNotPickedUp lists the review's owner, device and sent guest comments its agent hasn't picked up,
// oldest first. It is the agent's read, and records that the review was
// used.
func (s *Store) CommentsNotPickedUp(ctx context.Context, handle string) ([]Comment, error) {
	var rows []threadsdb.Comment
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		rows, err = q.threads.ListCommentsNotPickedUp(ctx, r.ID)
		return err
	})
	if err != nil {
		return nil, err
	}
	out := make([]Comment, len(rows))
	for i, c := range rows {
		out[i] = comment(c)
	}
	return out, nil
}

// MarkPickedUp records that the review's agent picked up the given owner, device or sent guest comments,
// and returns the ids of those that weren't picked up before. Ids of other reviews' comments, agent
// comments, waiting ones and unknown ids are ignored.
func (s *Store) MarkPickedUp(ctx context.Context, handle string, commentIDs []int64) ([]int64, error) {
	var marked []int64
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		now := nullMS(s.now())
		for _, id := range commentIDs {
			n, err := q.threads.MarkCommentPickedUp(ctx, threadsdb.MarkCommentPickedUpParams{PickedUpAt: now, ID: id, ReviewID: r.ID})
			if err != nil {
				return err
			}
			if n > 0 {
				marked = append(marked, id)
			}
		}
		return nil
	})
	return marked, err
}

// SendGuestComment records that a guest's comment of the review was sent to its agent, by the owner or on
// arrival, and reports whether it was waiting: one sent before keeps when and how it was. It returns ErrNotFound
// for an id that isn't a guest's comment of the review.
func (s *Store) SendGuestComment(ctx context.Context, handle string, id int64, by SentBy) (bool, error) {
	sent := false
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		n, err := q.threads.SendGuestComment(ctx, threadsdb.SendGuestCommentParams{SentAt: nullMS(s.now()), SentBy: nullString(string(by), true), ID: id, ReviewID: r.ID})
		if err != nil {
			return err
		}
		if n > 0 {
			sent = true
			return nil
		}
		ok, err := q.threads.GuestCommentInReview(ctx, threadsdb.GuestCommentInReviewParams{ID: id, ReviewID: r.ID})
		if err == nil && !ok {
			return ErrNotFound
		}
		return err
	})
	return sent, err
}

// WaitingComments returns how many guests' comments of the review wait for the owner to send them.
func (s *Store) WaitingComments(ctx context.Context, handle string) (int, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return 0, err
	}
	n, err := q.threads.CountWaitingComments(ctx, r.ID)
	return int(n), err
}

// ConflictsNotPickedUp lists the ids of the review's edit-conflict threads its agent hasn't picked up,
// oldest first. It is the agent's read, and records that the review
// was used.
func (s *Store) ConflictsNotPickedUp(ctx context.Context, handle string) ([]int64, error) {
	var ids []int64
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		ids, err = q.threads.ListConflictsNotPickedUp(ctx, r.ID)
		return err
	})
	return ids, err
}

// MarkConflictsPickedUp records that the review's agent picked up the given edit-conflict threads, and
// returns the ids of those that weren't picked up before. Ids of other reviews' threads, of other kinds
// and unknown ids are ignored.
func (s *Store) MarkConflictsPickedUp(ctx context.Context, handle string, threadIDs []int64) ([]int64, error) {
	var marked []int64
	err := s.tx(ctx, func(q queries) error {
		r, err := s.useReview(ctx, q, handle)
		if err != nil {
			return err
		}
		now := nullMS(s.now())
		for _, id := range threadIDs {
			n, err := q.threads.MarkConflictPickedUp(ctx, threadsdb.MarkConflictPickedUpParams{PickedUpAt: now, ID: id, ReviewID: r.ID})
			if err != nil {
				return err
			}
			if n > 0 {
				marked = append(marked, id)
			}
		}
		return nil
	})
	return marked, err
}

// ReviewContent is how much a review holds, which the bounds on what devices and guests add go by.
type ReviewContent struct {
	// Threads are those a guest didn't open, and GuestThreads those one did.
	Threads, GuestThreads int64
	// DeviceBytes are the UTF-8 bytes of the owner's comments and devices' reports, of the quotes of the
	// threads whose first comment is one of those, of the new texts of the owner's doc edits, and of
	// the texts of edit conflicts.
	DeviceBytes int64
	// GuestBytes are the UTF-8 bytes of guests' comments, of the names they came with and of the quotes of
	// the threads guests opened.
	GuestBytes int64
}

// ReviewContent returns how much the review holds, or ErrNotFound.
func (s *Store) ReviewContent(ctx context.Context, handle string) (ReviewContent, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return ReviewContent{}, err
	}
	var out ReviewContent
	all, err := q.threads.CountReviewThreads(ctx, r.ID)
	if err != nil {
		return ReviewContent{}, err
	}
	if out.GuestThreads, err = q.threads.CountGuestThreads(ctx, r.ID); err != nil {
		return ReviewContent{}, err
	}
	out.Threads = all - out.GuestThreads
	comments, err := q.threads.DeviceCommentBytes(ctx, r.ID)
	if err != nil {
		return ReviewContent{}, err
	}
	quotes, err := q.threads.DeviceQuoteBytes(ctx, r.ID)
	if err != nil {
		return ReviewContent{}, err
	}
	edits, err := q.reviews.DocEditBytes(ctx, r.ID)
	if err != nil {
		return ReviewContent{}, err
	}
	conflicts, err := q.threads.DeviceConflictBytes(ctx, r.ID)
	if err != nil {
		return ReviewContent{}, err
	}
	out.DeviceBytes = comments + quotes + edits + conflicts
	guests, err := q.threads.GuestCommentBytes(ctx, r.ID)
	if err != nil {
		return ReviewContent{}, err
	}
	guestQuotes, err := q.threads.GuestQuoteBytes(ctx, r.ID)
	if err != nil {
		return ReviewContent{}, err
	}
	out.GuestBytes = guests + guestQuotes
	return out, nil
}

// ThreadComments returns how many comments a thread of the review has from guests, and how many from
// everyone else, or ErrNotFound.
func (s *Store) ThreadComments(ctx context.Context, handle string, threadID int64) (guests, others int64, err error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return 0, 0, err
	}
	if err := threadInReview(ctx, q, threadID, r.ID); err != nil {
		return 0, 0, err
	}
	n, err := q.threads.CountThreadComments(ctx, threadID)
	return n.FromGuests, n.FromRest, err
}

// LastGuestNames returns the name each guest of the review last commented under in it, by the guest's ID,
// those who did.
func (s *Store) LastGuestNames(ctx context.Context, handle string) (map[string]string, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return nil, err
	}
	rows, err := q.threads.ListLatestGuestNames(ctx, r.ID)
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(rows))
	for _, g := range rows {
		out[g.GuestID.String] = g.GuestName.String
	}
	return out, nil
}

// SetPlacement stores where a thread of the review is in a doc version, replacing what was stored for
// that version.
func (s *Store) SetPlacement(ctx context.Context, handle string, p Placement) error {
	return s.tx(ctx, func(q queries) error {
		r, err := getReview(ctx, q, handle)
		if err != nil {
			return err
		}
		if err := threadInReview(ctx, q, p.ThreadID, r.ID); err != nil {
			return err
		}
		var start, end, lostAt sql.NullInt64
		if p.State != Detached {
			start = sql.NullInt64{Int64: p.Start, Valid: true}
			end = sql.NullInt64{Int64: p.End, Valid: true}
		} else if p.LostAt != nil {
			lostAt = sql.NullInt64{Int64: *p.LostAt, Valid: true}
		}
		return q.threads.UpsertPlacement(ctx, threadsdb.UpsertPlacementParams{
			ThreadID:   p.ThreadID,
			DocVersion: p.Version,
			RangeStart: start,
			RangeEnd:   end,
			State:      string(p.State),
			LostAt:     lostAt,
		})
	})
}

// Placements lists the placements stored for the threads on a file of the review in a version of it.
func (s *Store) Placements(ctx context.Context, handle string, file, version int64) ([]Placement, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return nil, err
	}
	rows, err := q.threads.ListPlacements(ctx, threadsdb.ListPlacementsParams{ReviewID: r.ID, File: file, DocVersion: version})
	if err != nil {
		return nil, err
	}
	out := make([]Placement, len(rows))
	for i, p := range rows {
		out[i] = Placement{ThreadID: p.ThreadID, Version: p.DocVersion, Start: p.RangeStart.Int64, End: p.RangeEnd.Int64, State: PlacementState(p.State)}
		if p.LostAt.Valid {
			out[i].LostAt = &p.LostAt.Int64
		}
	}
	return out, nil
}

// LastPlacement is where a thread is placed from in a later doc version, with its anchor's quote, which
// its state there is stated against.
type LastPlacement struct {
	Placement
	Quote string
}

// LastPlacements returns, for each of the threads on a file of the review, oldest first, its latest
// placement with a range in a version before the given one, which is where the thread is placed from in
// that version. A thread never placed before it gets a Detached
// placement of version 0.
func (s *Store) LastPlacements(ctx context.Context, handle string, file, before int64) ([]LastPlacement, error) {
	q := s.queries(ctx)
	r, err := getReview(ctx, q, handle)
	if err != nil {
		return nil, err
	}
	rows, err := q.threads.ListLastPlacements(ctx, threadsdb.ListLastPlacementsParams{Before: before, ReviewID: r.ID, File: file})
	if err != nil {
		return nil, err
	}
	out := make([]LastPlacement, len(rows))
	for i, p := range rows {
		out[i] = LastPlacement{Placement{ThreadID: p.ThreadID, State: Detached}, p.AnchorQuote}
		if p.DocVersion.Valid {
			out[i].Placement = Placement{ThreadID: p.ThreadID, Version: p.DocVersion.Int64, Start: p.RangeStart.Int64, End: p.RangeEnd.Int64, State: PlacementState(p.State.String)}
		}
	}
	return out, nil
}

func threadInReview(ctx context.Context, q queries, threadID, reviewID int64) error {
	ok, err := q.threads.ThreadInReview(ctx, threadsdb.ThreadInReviewParams{ID: threadID, ReviewID: reviewID})
	if err != nil {
		return err
	}
	if !ok {
		return ErrNotFound
	}
	return nil
}

// writer is who a comment is from: its author, with the device of a Device and the guest of a GuestAuthor.
type writer struct {
	author Author
	device DeviceRef
	guest  GuestRef
}

// insertComment adds by's comment, and keeps the name of a guest's for LetInAlways's record of them.
func insertComment(ctx context.Context, q queries, threadID int64, by writer, text string, now time.Time) (Comment, error) {
	id, err := q.threads.InsertComment(ctx, threadsdb.InsertCommentParams{
		ThreadID:          threadID,
		Author:            string(by.author),
		Body:              text,
		CreatedAt:         ms(now),
		DeviceID:          nullString(by.device.ID, by.author == Device),
		DeviceDescription: nullString(by.device.Description, by.author == Device),
		GuestID:           nullString(by.guest.ID, by.guest.ID != ""),
		GuestName:         nullString(by.guest.Name, by.guest.Name != ""),
	})
	if err != nil {
		return Comment{}, err
	}
	if by.author == GuestAuthor {
		if err := q.shares.SetAlwaysLetInCommentedAs(ctx, sharesdb.SetAlwaysLetInCommentedAsParams{
			CommentedAs: nullString(by.guest.Name, true), Guest: by.guest.ID,
		}); err != nil {
			return Comment{}, err
		}
	}
	return Comment{ID: id, ThreadID: threadID, Author: by.author, Text: text, CreatedAt: fromMS(ms(now)), Device: by.device, Guest: by.guest}, nil
}

func comment(c threadsdb.Comment) Comment {
	return Comment{
		ID:         c.ID,
		ThreadID:   c.ThreadID,
		Author:     Author(c.Author),
		Text:       c.Body,
		CreatedAt:  fromMS(c.CreatedAt),
		PickedUpAt: fromNullMS(c.PickedUpAt),
		Device:     DeviceRef{ID: c.DeviceID.String, Description: c.DeviceDescription.String},
		Guest:      GuestRef{ID: c.GuestID.String, Name: c.GuestName.String},
		SentAt:     fromNullMS(c.SentAt),
		SentBy:     SentBy(c.SentBy.String),
	}
}

func nullString(s string, valid bool) sql.NullString {
	return sql.NullString{String: s, Valid: valid}
}
