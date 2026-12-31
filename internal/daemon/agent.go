package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"time"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/feedback"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/store"
)

// The agent operations.

// refusal is how the API refuses an agent operation: its status and message.
type refusal struct {
	status  int
	message string
}

// refuse maps the reviews service's refusals; any other error is the daemon's own failure.
func refuse(err error, handle string, thread int64) (refusal, bool) {
	var r *reviews.Refusal
	var waiting reviews.WaitingError
	switch {
	case errors.As(err, &r):
		return refusal{422, r.Error()}, true
	case errors.Is(err, store.ErrNotFound) && thread != 0:
		return refusal{404, fmt.Sprintf("review %s has no thread %d, or there is no such review", handle, thread)}, true
	case errors.Is(err, store.ErrNotFound):
		return refusal{404, fmt.Sprintf("there is no review %s", handle)}, true
	case errors.Is(err, reviews.ErrNotPickedUp), errors.As(err, &waiting):
		return refusal{409, fmt.Sprintf("review %s: %v", handle, err)}, true
	}
	return refusal{}, false
}

func (s *server) WaitForComments(ctx context.Context, req api.WaitForCommentsRequestObject) (api.WaitForCommentsResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	// A pending wait doesn't hold the daemon up when it stops.
	waitCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	defer context.AfterFunc(s.serving, cancel)()
	// The spec's minimum isn't enforced on requests, and an expired context would fail the wait before it
	// reads the comments waiting.
	if t := req.Params.TimeoutMs; t != nil && *t < 1 {
		return api.WaitForComments422JSONResponse{Message: fmt.Sprintf("timeout_ms %d: want at least 1", *t)}, nil
	}
	// Longer than a Duration holds, the wait has no deadline.
	if t := req.Params.TimeoutMs; t != nil && *t <= math.MaxInt64/int64(time.Millisecond) {
		var cancelTimeout context.CancelFunc
		waitCtx, cancelTimeout = context.WithTimeout(waitCtx, time.Duration(*t)*time.Millisecond)
		defer cancelTimeout()
	}
	woken, err := s.reviews.Wait(waitCtx, req.Review)
	switch {
	case err == nil || (errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil && s.serving.Err() == nil):
		res := api.WaitForComments200JSONResponse{NewComments: woken.Comments, FromGuests: some(woken.FromGuests)}
		if len(woken.Edits) > 0 {
			told := make([]api.EditPlace, len(woken.Edits))
			for i, e := range woken.Edits {
				told[i] = editPlace(e.EditView)
			}
			res.ToldEdits = &told
		}
		res.AccessRequests = accessRequests(woken.Access)
		conn, warning, err := s.reviews.ReviewAgent(ctx, req.Review)
		// Deleted since.
		if errors.Is(err, store.ErrNotFound) {
			return res, nil
		}
		if err != nil {
			return nil, err
		}
		res.Warning, res.Notice = optional(warning), s.notice(conn)
		return res, nil
	case s.serving.Err() != nil || errors.Is(err, reviews.ErrStopped):
		return api.WaitForComments503JSONResponse{Message: "the daemon is stopping"}, nil
	}
	if r, ok := refuse(err, req.Review, 0); ok && r.status == 404 {
		return api.WaitForComments404JSONResponse{UnknownReviewJSONResponse: api.UnknownReviewJSONResponse{Message: r.message}}, nil
	}
	return nil, err
}

func (s *server) ListThreads(ctx context.Context, req api.ListThreadsRequestObject) (api.ListThreadsResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	var thread int64
	if req.Params.Thread != nil {
		thread = *req.Params.Thread
		if thread <= 0 {
			return api.ListThreads404JSONResponse{UnknownReviewJSONResponse: api.UnknownReviewJSONResponse{Message: fmt.Sprintf("there is no thread %d", thread)}}, nil
		}
	}
	read, err := s.reviews.AgentThreads(ctx, req.Review, thread)
	if r, ok := refuse(err, req.Review, thread); ok && r.status == 404 {
		return api.ListThreads404JSONResponse{UnknownReviewJSONResponse: api.UnknownReviewJSONResponse{Message: r.message}}, nil
	}
	if err != nil {
		return nil, err
	}
	res := api.ListThreads200JSONResponse{DocPath: read.DocPath, Threads: []api.AgentThread{}, WaitingComments: some(read.WaitingElsewhere)}
	if read.Shared {
		res.Shared = &read.Shared
	}
	for _, th := range read.Threads {
		out := agentThread(th, read.New)
		out.WaitingComments = some(read.Waiting[th.ID])
		if th.File != store.SharedDoc {
			file := read.Files[th.File]
			out.File = &file
		}
		if isNew := read.NewConflicts[th.ID]; isNew {
			out.New = &isNew
		}
		if l, ok := read.Lines[th.ID]; ok && out.Detached {
			out.LostAtLine = &l.First
		} else if ok {
			out.Lines = &api.LineRange{First: l.First, Last: l.Last}
		}
		res.Threads = append(res.Threads, out)
	}
	if len(read.Edits) > 0 {
		edits := make([]api.OwnerEdit, len(read.Edits))
		for i, e := range read.Edits {
			edits[i] = ownerEdit(e)
		}
		res.Edits = &edits
	}
	res.AccessRequests = accessRequests(read.Access)
	res.Listening = s.listening(ctx, req.Review)
	return res, nil
}

// accessRequests are the access requests the agent is told of; nil when there are none.
func accessRequests(rs []reviews.AccessRequest) *[]api.AccessRequest {
	if len(rs) == 0 {
		return nil
	}
	out := make([]api.AccessRequest, len(rs))
	for i, r := range rs {
		out[i] = accessRequest(r)
	}
	return &out
}

func ownerEdit(e reviews.AgentEdit) api.OwnerEdit {
	p := editPlace(e.EditView)
	out := api.OwnerEdit{Id: e.ID, Lines: p.Lines, LostAtLine: p.LostAtLine, OwnerText: e.Owner, Before: e.Before, Changed: e.Changed}
	if e.Lines != nil {
		out.Text = &e.Now
	}
	return out
}

func editPlace(v reviews.EditView) api.EditPlace {
	var p api.EditPlace
	if v.Lines != nil {
		p.Lines = &api.LineRange{First: v.Lines.First, Last: v.Lines.Last}
	}
	p.LostAtLine = v.LostAt
	return p
}

// unreadEdits is where the owner's edits the agent hasn't read are, for the results of what it does
// meanwhile to say the doc changed; nil when there are none.
// A failed read is nil too, as in listening: the operation took effect already.
func (s *server) unreadEdits(ctx context.Context, handle string) *[]api.EditPlace {
	es, err := s.reviews.UnreadEdits(ctx, handle)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return nil
	case err != nil:
		slog.Warn("reading the owner's edits the agent hasn't read", "review", handle, "err", err)
		return nil
	case len(es) == 0:
		return nil
	}
	out := make([]api.EditPlace, len(es))
	for i, e := range es {
		out[i] = editPlace(e.EditView)
	}
	return &out
}

// listening is whether a wait is pending on the review, for the results of what the agent does last
// before it ends its turn to remind it to wait again; nil once the review is gone, where no wait runs.
// A failed read is nil too: it comes after the operation took effect, and failing the result for a
// reminder would hide comments it already marked picked up.
func (s *server) listening(ctx context.Context, handle string) *bool {
	listening, err := s.reviews.AgentListening(ctx, handle)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return nil
	case err != nil:
		slog.Warn("reading whether a wait is pending on a review", "review", handle, "err", err)
		return nil
	}
	return &listening
}

// extended is v as the response type T, which extends v's type with the review's state the agent is told
// of: its listening state, the owner's edits it hasn't read. The round trip through JSON keeps every
// field v's type has, including the ones it gains later.
func extended[T any](v any) (T, error) {
	var out T
	b, err := json.Marshal(v)
	if err != nil {
		return out, err
	}
	err = json.Unmarshal(b, &out)
	return out, err
}

func (s *server) ReplyInThread(ctx context.Context, req api.ReplyInThreadRequestObject) (api.ReplyInThreadResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	posted, err := s.reviews.AgentReply(ctx, req.Review, req.Thread, req.Body.Text)
	if r, ok := refuse(err, req.Review, req.Thread); ok {
		switch r.status {
		case 404:
			return api.ReplyInThread404JSONResponse{UnknownReviewJSONResponse: api.UnknownReviewJSONResponse{Message: r.message}}, nil
		default:
			return api.ReplyInThread422JSONResponse{Message: r.message}, nil
		}
	}
	if err != nil {
		return nil, err
	}
	res, err := extended[api.PostedReply](threadComment(posted.Comment, nil))
	if err != nil {
		return nil, err
	}
	res.Passages = linkedPassages(posted.Passages)
	res.Listening = s.listening(ctx, req.Review)
	res.UnreadEdits = s.unreadEdits(ctx, req.Review)
	return api.ReplyInThread201JSONResponse(res), nil
}

func (s *server) OpenThread(ctx context.Context, req api.OpenThreadRequestObject) (api.OpenThreadResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	line := 0
	if req.Body.Line != nil {
		// The spec's minimum isn't enforced on requests, and 0 is no line to the service.
		if line = *req.Body.Line; line < 1 {
			return api.OpenThread422JSONResponse{Message: fmt.Sprintf("line %d: lines are counted from 1", line)}, nil
		}
	}
	file := ""
	if req.Body.File != nil {
		file = *req.Body.File
	}
	opened, err := s.reviews.AgentFileComment(ctx, req.Review, file, req.Body.Quote, req.Body.Text, line)
	if r, ok := refuse(err, req.Review, 0); ok {
		switch r.status {
		case 404:
			return api.OpenThread404JSONResponse{UnknownReviewJSONResponse: api.UnknownReviewJSONResponse{Message: r.message}}, nil
		default:
			return api.OpenThread422JSONResponse{Message: r.message}, nil
		}
	}
	if err != nil {
		return nil, err
	}
	thread := agentThread(opened.Thread, nil)
	thread.Lines = &api.LineRange{First: opened.Lines.First, Last: opened.Lines.Last}
	if opened.File != "" {
		thread.File = &opened.File
	}
	out, err := extended[api.OpenedThread](thread)
	if err != nil {
		return nil, err
	}
	out.Passages = linkedPassages(opened.Passages)
	out.UnreadEdits = s.unreadEdits(ctx, req.Review)
	return api.OpenThread201JSONResponse(out), nil
}

func linkedPassages(ps []reviews.LinkedPassage) *[]api.LinkedPassage {
	if len(ps) == 0 {
		return nil
	}
	out := make([]api.LinkedPassage, len(ps))
	for i, p := range ps {
		out[i] = api.LinkedPassage{Id: p.ID, Line: p.Line}
	}
	return &out
}

func (s *server) ResolveThread(ctx context.Context, req api.ResolveThreadRequestObject) (api.ResolveThreadResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	th, err := s.reviews.AgentResolve(ctx, req.Review, req.Thread)
	if r, ok := refuse(err, req.Review, req.Thread); ok && r.status == 404 {
		return api.ResolveThread404JSONResponse{UnknownReviewJSONResponse: api.UnknownReviewJSONResponse{Message: r.message}}, nil
	}
	if err != nil {
		return nil, err
	}
	res, err := extended[api.ResolvedThread](agentThread(th, nil))
	if err != nil {
		return nil, err
	}
	res.Listening = s.listening(ctx, req.Review)
	res.UnreadEdits = s.unreadEdits(ctx, req.Review)
	return api.ResolveThread200JSONResponse(res), nil
}

func (s *server) FinishReview(ctx context.Context, req api.FinishReviewRequestObject) (api.FinishReviewResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	discard := req.Params.DiscardGuestComments
	err := s.reviews.Finish(ctx, req.Review, discard != nil && *discard)
	if r, ok := refuse(err, req.Review, 0); ok && r.status == 404 {
		return api.FinishReview404JSONResponse{UnknownReviewJSONResponse: api.UnknownReviewJSONResponse{Message: r.message}}, nil
	} else if ok && r.status == 409 {
		return api.FinishReview409JSONResponse{ConflictJSONResponse: api.ConflictJSONResponse{Message: r.message}}, nil
	}
	if err != nil {
		return nil, err
	}
	return api.FinishReview204Response{}, nil
}

func agentThread(th reviews.Thread, picked map[int64]bool) api.AgentThread {
	out := api.AgentThread{
		Id:       th.ID,
		Kind:     api.AgentThreadKind(th.Kind),
		Quote:    th.Anchor.Quote,
		Detached: th.Placement != nil && th.Placement.State == store.Detached,
		Comments: []api.ThreadComment{},
	}
	if th.ResolvedBy != "" {
		by := api.AgentThreadResolvedBy(th.ResolvedBy)
		out.ResolvedBy = &by
	}
	if c := th.Conflict; c != nil {
		out.Conflict = &api.EditConflict{Base: c.Base, Mine: c.Mine, Theirs: c.Theirs}
	}
	for _, c := range th.Comments {
		out.Comments = append(out.Comments, threadComment(c, picked))
	}
	return out
}

func threadComment(c store.Comment, picked map[int64]bool) api.ThreadComment {
	out := api.ThreadComment{Id: c.ID, Author: api.ThreadCommentAuthor(c.Author), Text: c.Text, CreatedAt: c.CreatedAt, New: picked[c.ID]}
	switch c.Author {
	case store.Device:
		out.Device = &c.Device.Description
	case store.GuestAuthor:
		// In the text, so an agent session older than the daemon, which prints an author it doesn't know as the
		// owner, says it too.
		onArrival := c.SentBy == store.SentOnArrival
		out.Text = feedback.FromGuest(c.Guest.Name, c.Text, onArrival)
		if onArrival {
			out.OnArrival = &onArrival
		}
	}
	return out
}

// some is n, or nil for none.
func some(n int) *int {
	if n == 0 {
		return nil
	}
	return &n
}
