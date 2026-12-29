package reviews

import (
	"context"
	"errors"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// RegisterAPI registers the endpoints devices reach reviews through.
// Each marks the review as used, but for a visibility report, which only
// concerns a review the connection already follows.
func (s *Service) RegisterAPI(r *appapi.Router) {
	appapi.Query(r, "SubscribeReview", s.subscribeReview)
	appapi.Query(r, "UnsubscribeReview", s.unsubscribeReview)
	// A query, never a command from the outbox: a late report would be wrong by then.
	appapi.Query(r, "SetReviewVisibility", s.setReviewVisibility)
	appapi.Query(r, "ListDocVersions", s.listDocVersions)
	appapi.Query(r, "GetDocVersion", s.getDocVersion)
	appapi.Query(r, "ListFileVersions", s.listFileVersions)
	appapi.Query(r, "GetFileVersion", s.getFileVersion)
	appapi.Query(r, "OpenLinkedDoc", s.openLinkedDoc)
	appapi.Query(r, "OpenFile", s.openFile)
	appapi.Command(r, "CreateThread", s.createThread)
	appapi.Command(r, "CreateFileThread", s.createFileThread)
	appapi.Command(r, "Reply", s.reply)
	appapi.Command(r, "ReportRenderProblem", s.reportRenderProblem)
	appapi.Command(r, "ResolveThread", s.resolveThread)
	appapi.Command(r, "ReopenThread", s.reopenThread)
	commandWritingDoc(s, r, "EditDoc", (*appv1.EditDocRequest).GetReview, s.editDoc)
	appapi.Command(r, "TellAgent", s.tellAgent)
}

// unknownReview turns store.ErrNotFound into the device's error for an unknown review.
func unknownReview(err error, handle string) error {
	if errors.Is(err, store.ErrNotFound) {
		return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "no review %q", handle)
	}
	return err
}

// errNoConnection refuses a subscription that didn't come on a device's connection.
var errNoConnection = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, "only a device's connection subscribes")

// errNoDevice refuses a device's report or resolve that didn't come on a device's connection, which
// names the device.
var errNoDevice = appapi.Errorf(appv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, "only a device's connection speaks as the device")

// subscribeReview needs no trust check of its own: only devices the instance trusts get a connection
// (connections.Registry).
func (s *Service) subscribeReview(ctx context.Context, call appapi.Call, req *appv1.SubscribeReviewRequest) (*appv1.SubscribeReviewResponse, error) {
	if call.Conn == nil {
		return nil, errNoConnection
	}
	r, err := s.review(ctx, req.GetReview())
	if err != nil {
		return nil, unknownReview(err, req.GetReview())
	}
	// Subscribed before reading the state, so no event falls between the two; the device drops those
	// the state already has, by revision.
	if err := s.subscribe(ctx, call.Conn, r); err != nil {
		return nil, unknownReview(err, req.GetReview())
	}
	res, err := s.state(ctx, r.Handle, req.SinceRevision)
	return res, unknownReview(err, req.GetReview())
}

func (s *Service) unsubscribeReview(ctx context.Context, call appapi.Call, req *appv1.UnsubscribeReviewRequest) (*appv1.UnsubscribeReviewResponse, error) {
	if call.Conn == nil {
		return nil, errNoConnection
	}
	if _, err := s.review(ctx, req.GetReview()); err != nil {
		return nil, unknownReview(err, req.GetReview())
	}
	if err := s.unsubscribe(call.Conn, req.GetReview()); err != nil {
		return nil, err
	}
	return &appv1.UnsubscribeReviewResponse{}, nil
}

func (s *Service) setReviewVisibility(_ context.Context, call appapi.Call, req *appv1.SetReviewVisibilityRequest) (*appv1.SetReviewVisibilityResponse, error) {
	if call.Conn == nil {
		return nil, errNoConnection
	}
	s.setVisible(call.Conn, req.GetReview(), req.GetVisible())
	return &appv1.SetReviewVisibilityResponse{}, nil
}

func (s *Service) listDocVersions(ctx context.Context, _ appapi.Call, req *appv1.ListDocVersionsRequest) (*appv1.ListDocVersionsResponse, error) {
	if _, err := s.review(ctx, req.GetReview()); err != nil {
		return nil, unknownReview(err, req.GetReview())
	}
	vs, err := s.db().DocVersions(ctx, req.GetReview(), store.SharedDoc)
	if err != nil {
		return nil, unknownReview(err, req.GetReview())
	}
	res := &appv1.ListDocVersionsResponse{}
	for _, v := range vs {
		res.Versions = append(res.Versions, versionInfo(v))
	}
	return res, nil
}

func (s *Service) getDocVersion(ctx context.Context, _ appapi.Call, req *appv1.GetDocVersionRequest) (*appv1.GetDocVersionResponse, error) {
	if _, err := s.review(ctx, req.GetReview()); err != nil {
		return nil, unknownReview(err, req.GetReview())
	}
	st := s.db()
	v, err := st.DocVersion(ctx, req.GetReview(), store.SharedDoc, int64(req.GetVersion()))
	if errors.Is(err, store.ErrNotFound) {
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "review %q has no version %d", req.GetReview(), req.GetVersion())
	}
	if err != nil {
		return nil, err
	}
	dv, err := s.docVersion(ctx, st, req.GetReview(), store.SharedDoc, v)
	if err != nil {
		return nil, err
	}
	return &appv1.GetDocVersionResponse{Version: dv}, nil
}

// reviewFile is the file of the review at path, other than the shared doc, refusing an unknown review or
// file as NOT_FOUND.
func (s *Service) reviewFile(ctx context.Context, handle, path string) (store.ReviewFile, error) {
	if _, err := s.review(ctx, handle); err != nil {
		return store.ReviewFile{}, unknownReview(err, handle)
	}
	f, err := fileAt(ctx, s.db(), handle, path)
	if errors.Is(err, store.ErrNotFound) {
		return f, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "review %q holds no file %q", handle, path)
	}
	return f, err
}

func (s *Service) listFileVersions(ctx context.Context, _ appapi.Call, req *appv1.ListFileVersionsRequest) (*appv1.ListFileVersionsResponse, error) {
	f, err := s.reviewFile(ctx, req.GetReview(), req.GetPath())
	if err != nil {
		return nil, err
	}
	vs, err := s.db().DocVersions(ctx, req.GetReview(), f.Ordinal)
	if err != nil {
		return nil, unknownReview(err, req.GetReview())
	}
	res := &appv1.ListFileVersionsResponse{}
	for _, v := range vs {
		res.Versions = append(res.Versions, versionInfo(v))
	}
	return res, nil
}

func (s *Service) getFileVersion(ctx context.Context, _ appapi.Call, req *appv1.GetFileVersionRequest) (*appv1.GetFileVersionResponse, error) {
	f, err := s.reviewFile(ctx, req.GetReview(), req.GetPath())
	if err != nil {
		return nil, err
	}
	st := s.db()
	v, err := st.DocVersion(ctx, req.GetReview(), f.Ordinal, int64(req.GetVersion()))
	if errors.Is(err, store.ErrNotFound) {
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "%s has no version %d", req.GetPath(), req.GetVersion())
	}
	if err != nil {
		return nil, err
	}
	dv, err := s.docVersion(ctx, st, req.GetReview(), f.Ordinal, v)
	if err != nil {
		return nil, err
	}
	return &appv1.GetFileVersionResponse{Version: dv}, nil
}

var refusalReasons = []struct {
	err    error
	reason appv1.LinkedDocRefusal_Reason
}{
	{files.ErrMissing, appv1.LinkedDocRefusal_REASON_MISSING},
	{files.ErrOutsideRoot, appv1.LinkedDocRefusal_REASON_OUTSIDE_ROOT},
	{files.ErrNotMarkdown, appv1.LinkedDocRefusal_REASON_NOT_MARKDOWN},
	{files.ErrFolder, appv1.LinkedDocRefusal_REASON_NOT_REGULAR},
	{files.ErrNotRegular, appv1.LinkedDocRefusal_REASON_NOT_REGULAR},
	{files.ErrTooLarge, appv1.LinkedDocRefusal_REASON_TOO_LARGE},
	// Untested here: only files' test hook can swap a file mid-read.
	{files.ErrChanged, appv1.LinkedDocRefusal_REASON_UNREADABLE},
	{files.ErrUnreadable, appv1.LinkedDocRefusal_REASON_UNREADABLE},
	{errReloadToAsk, appv1.LinkedDocRefusal_REASON_NEEDS_APPROVAL},
}

func (s *Service) openLinkedDoc(ctx context.Context, _ appapi.Call, req *appv1.OpenLinkedDocRequest) (*appv1.OpenLinkedDocResponse, error) {
	doc, err := s.OpenLinkedDoc(ctx, req.GetReview(), req.GetPath())
	if errors.Is(err, store.ErrNotFound) {
		return nil, unknownReview(err, req.GetReview())
	}
	if err != nil {
		for _, r := range refusalReasons {
			if errors.Is(err, r.err) {
				refusal := &appv1.LinkedDocRefusal{Reason: r.reason, Message: err.Error()}
				return &appv1.OpenLinkedDocResponse{Outcome: &appv1.OpenLinkedDocResponse_Refusal{Refusal: refusal}}, nil
			}
		}
		return nil, err
	}
	linked := &appv1.LinkedDoc{Path: doc.Path, Content: doc.Content, SharedDoc: doc.IsReviewDoc}
	return &appv1.OpenLinkedDocResponse{Outcome: &appv1.OpenLinkedDocResponse_Doc{Doc: linked}}, nil
}

var openFileRefusals = []struct {
	err    error
	reason appv1.OpenFileRefusal_Reason
}{
	{files.ErrMissing, appv1.OpenFileRefusal_REASON_MISSING},
	{files.ErrFolder, appv1.OpenFileRefusal_REASON_FOLDER},
	{files.ErrTooLarge, appv1.OpenFileRefusal_REASON_TOO_LARGE},
	{files.ErrBinary, appv1.OpenFileRefusal_REASON_BINARY},
	{files.ErrUnreadable, appv1.OpenFileRefusal_REASON_UNREADABLE},
	{files.ErrUnresolvable, appv1.OpenFileRefusal_REASON_UNREADABLE},
	// Untested here: a FIFO or a device, a file swapped mid-read, a base swapped for a symlink.
	{files.ErrNotRegular, appv1.OpenFileRefusal_REASON_UNREADABLE},
	{files.ErrChanged, appv1.OpenFileRefusal_REASON_UNREADABLE},
	{files.ErrOutsideRoot, appv1.OpenFileRefusal_REASON_UNREADABLE},
	{files.ErrLeadsElsewhere, appv1.OpenFileRefusal_REASON_UNREADABLE},
	{ErrTooManyRequests, appv1.OpenFileRefusal_REASON_TOO_MANY_REQUESTS},
	{ErrNeedsApproval, appv1.OpenFileRefusal_REASON_NEEDS_APPROVAL},
}

// openFile answers a file that asks with its access request, which only the daemon's local API answers:
// the app API has no way to.
func (s *Service) openFile(ctx context.Context, call appapi.Call, req *appv1.OpenFileRequest) (*appv1.OpenFileResponse, error) {
	var by store.DeviceRef
	if call.Conn != nil {
		by = connDevice(call)
	}
	f, err := s.OpenFile(ctx, req.GetReview(), req.GetFrom(), req.GetLink(), by, req.GetNoRequest())
	refuse := func(reason appv1.OpenFileRefusal_Reason, path string) (*appv1.OpenFileResponse, error) {
		refusal := &appv1.OpenFileRefusal{Reason: reason, Message: err.Error(), Path: path}
		return &appv1.OpenFileResponse{Outcome: &appv1.OpenFileResponse_Refusal{Refusal: refusal}}, nil
	}
	var waiting *Waiting
	var refusal *Refusal
	switch {
	case errors.Is(err, store.ErrNotFound):
		return nil, unknownReview(err, req.GetReview())
	case errors.As(err, &refusal):
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "%v", refusal)
	case errors.As(err, &waiting):
		return &appv1.OpenFileResponse{Outcome: &appv1.OpenFileResponse_Waiting{Waiting: accessMessage(waiting.Request)}}, nil
	case err != nil:
		var p *openFileError
		path := ""
		if errors.As(err, &p) {
			path = p.path
		}
		for _, r := range openFileRefusals {
			if errors.Is(err, r.err) {
				return refuse(r.reason, path)
			}
		}
		return nil, err
	}
	if f.Kind == files.Image {
		image := &appv1.ImageFile{Path: f.Path, MediaType: f.MediaType, Content: f.Content}
		return &appv1.OpenFileResponse{Outcome: &appv1.OpenFileResponse_Image{Image: image}}, nil
	}
	var (
		version    *appv1.DocVersionInfo
		placements []*appv1.ThreadPlacement
	)
	if f.Version != nil {
		version = versionInfo(*f.Version)
	}
	for _, p := range f.Placements {
		placements = append(placements, placementMessage(p))
	}
	passages := passageMessages(f.Passages)
	if f.Kind == files.Text {
		text := &appv1.TextFile{Path: f.Path, Content: string(f.Content), Line: uint32(f.Line), Version: version, Placements: placements, Passages: passages}
		return &appv1.OpenFileResponse{Outcome: &appv1.OpenFileResponse_Text{Text: text}}, nil
	}
	md := &appv1.MarkdownFile{
		Path: f.Path, Content: f.Content, SharedDoc: f.SharedDoc, Fragment: f.Fragment, Line: uint32(f.Line),
		Version: version, Placements: placements, Passages: passages,
	}
	return &appv1.OpenFileResponse{Outcome: &appv1.OpenFileResponse_Markdown{Markdown: md}}, nil
}

// threadCommand marks the review of a thread command as used.
func (s *Service) threadCommand(ctx context.Context, handle string) error {
	if _, err := s.review(ctx, handle); err != nil {
		return unknownReview(err, handle)
	}
	return nil
}

// threadError turns the errors of the thread operations into the device's.
func threadError(err error, handle string, thread uint64) error {
	var refusal *Refusal
	var unmet *Unmet
	switch {
	case errors.As(err, &refusal):
		return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "%v", refusal)
	case errors.As(err, &unmet):
		return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "%v", unmet)
	case errors.Is(err, store.ErrNotFound):
		return appapi.Errorf(appv1.ErrorCode_ERROR_CODE_NOT_FOUND, "review %q has no thread %d", handle, thread)
	}
	return err
}

// revised runs a device's command and reads the review's revision in one transaction, the delivery's, so
// the reply names the revision the command's change landed at, or the current one when it changed
// nothing. The content travels as that revision's events, never in the reply, which the instance keeps
// with the delivery's record.
func (s *Service) revised(ctx context.Context, handle string, fn func(ctx context.Context) error) (uint64, error) {
	var rev int64
	err := s.change(ctx, func(ctx context.Context, st *store.Store) error {
		if err := fn(ctx); err != nil {
			return err
		}
		r, err := st.Review(ctx, handle)
		rev = r.Revision
		return err
	})
	return uint64(rev), err
}

func (s *Service) createThread(ctx context.Context, call appapi.Call, req *appv1.CreateThreadRequest) (*appv1.CreateThreadResponse, error) {
	if err := s.threadCommand(ctx, req.GetReview()); err != nil {
		return nil, err
	}
	a := req.GetAnchor()
	var th Thread
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		th, err = s.CreateThread(ctx, req.GetReview(), store.Anchor{
			Version: int64(a.GetVersion()),
			Start:   int64(a.GetStart()),
			End:     int64(a.GetEnd()),
			Quote:   a.GetQuote(),
		}, req.GetText())
		return err
	})
	if err != nil {
		return nil, threadError(err, req.GetReview(), 0)
	}
	return &appv1.CreateThreadResponse{Thread: uint64(th.ID), Comment: uint64(th.Comments[0].ID), Revision: rev}, nil
}

func (s *Service) createFileThread(ctx context.Context, call appapi.Call, req *appv1.CreateFileThreadRequest) (*appv1.CreateFileThreadResponse, error) {
	if err := s.threadCommand(ctx, req.GetReview()); err != nil {
		return nil, err
	}
	a := req.GetAnchor()
	var th Thread
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		th, err = s.CreateFileThread(ctx, req.GetReview(), req.GetPath(), store.Anchor{
			Version: int64(a.GetVersion()),
			Start:   int64(a.GetStart()),
			End:     int64(a.GetEnd()),
			Quote:   a.GetQuote(),
		}, req.GetText())
		return err
	})
	if err != nil {
		return nil, threadError(err, req.GetReview(), 0)
	}
	return &appv1.CreateFileThreadResponse{Thread: uint64(th.ID), Comment: uint64(th.Comments[0].ID), Revision: rev}, nil
}

func (s *Service) reply(ctx context.Context, call appapi.Call, req *appv1.ReplyRequest) (*appv1.ReplyResponse, error) {
	if err := s.threadCommand(ctx, req.GetReview()); err != nil {
		return nil, err
	}
	var c store.Comment
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		c, err = s.AddComment(ctx, req.GetReview(), int64(req.GetThread()), store.Owner, req.GetText())
		return err
	})
	if err != nil {
		return nil, threadError(err, req.GetReview(), req.GetThread())
	}
	return &appv1.ReplyResponse{Comment: uint64(c.ID), Revision: rev}, nil
}

var renderBlocks = map[appv1.RenderBlock]RenderBlock{
	appv1.RenderBlock_RENDER_BLOCK_MERMAID: Mermaid,
}

func (s *Service) reportRenderProblem(ctx context.Context, call appapi.Call, req *appv1.ReportRenderProblemRequest) (*appv1.ReportRenderProblemResponse, error) {
	if err := s.threadCommand(ctx, req.GetReview()); err != nil {
		return nil, err
	}
	block, ok := renderBlocks[req.GetBlock()]
	if !ok {
		return nil, appapi.Errorf(appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "unknown block %s", req.GetBlock())
	}
	if call.Conn == nil {
		return nil, errNoDevice
	}
	a := req.GetAnchor()
	var r Report
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		r, err = s.ReportRenderProblem(ctx, req.GetReview(), store.Anchor{
			Version: int64(a.GetVersion()),
			Start:   int64(a.GetStart()),
			End:     int64(a.GetEnd()),
			Quote:   a.GetQuote(),
		}, block, req.GetError(), connDevice(call))
		return err
	})
	if err != nil {
		return nil, threadError(err, req.GetReview(), 0)
	}
	return &appv1.ReportRenderProblemResponse{Thread: uint64(r.Thread), Comment: uint64(r.Comment), Opened: r.Opened, Revision: rev}, nil
}

// connDevice is the paired browser the call came from, never a field of the request, so a device can't
// claim to be another.
func connDevice(call appapi.Call) store.DeviceRef {
	b := call.Conn.Browser()
	return store.DeviceRef{ID: b.ID, Description: b.Description}
}

func (s *Service) resolveThread(ctx context.Context, call appapi.Call, req *appv1.ResolveThreadRequest) (*appv1.ResolveThreadResponse, error) {
	if err := s.threadCommand(ctx, req.GetReview()); err != nil {
		return nil, err
	}
	if req.GetBlockDraws() && call.Conn == nil {
		return nil, errNoDevice
	}
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) (err error) {
		if req.GetBlockDraws() {
			_, err = s.ResolveDrawn(ctx, req.GetReview(), int64(req.GetThread()), connDevice(call).ID)
		} else {
			_, err = s.ResolveThread(ctx, req.GetReview(), int64(req.GetThread()), store.Owner)
		}
		return err
	})
	if err != nil {
		return nil, threadError(err, req.GetReview(), req.GetThread())
	}
	return &appv1.ResolveThreadResponse{Revision: rev}, nil
}

func (s *Service) reopenThread(ctx context.Context, call appapi.Call, req *appv1.ReopenThreadRequest) (*appv1.ReopenThreadResponse, error) {
	if err := s.threadCommand(ctx, req.GetReview()); err != nil {
		return nil, err
	}
	rev, err := s.revised(ctx, req.GetReview(), func(ctx context.Context) error {
		_, err := s.ReopenThread(ctx, req.GetReview(), int64(req.GetThread()))
		return err
	})
	if err != nil {
		return nil, threadError(err, req.GetReview(), req.GetThread())
	}
	return &appv1.ReopenThreadResponse{Revision: rev}, nil
}
