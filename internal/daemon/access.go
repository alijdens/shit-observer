package daemon

import (
	"context"
	"errors"
	"fmt"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/reviews"
)

// Access serves the API's operations on access requests. The local API is the only way to answer one:
// the app API has none.
type Access interface {
	WaitingAccess(review string) []reviews.AccessRequest
	ApproveAccessAlways(ctx context.Context, ref reviews.AccessRef, always reviews.Always) (reviews.Approval, error)
	DenyAccess(ctx context.Context, ref reviews.AccessRef) (reviews.AccessRequest, error)
}

// WithAccess serves the access request operations with a. Without it, they fail.
func WithAccess(a Access) Option {
	return func(d *Daemon) { d.access = a }
}

var errNoAccess = errors.New("access request operations aren't served")

func (s *server) ListAccessRequests(context.Context, api.ListAccessRequestsRequestObject) (api.ListAccessRequestsResponseObject, error) {
	if s.access == nil {
		return nil, errNoAccess
	}
	waiting := s.access.WaitingAccess("")
	res := api.ListAccessRequests200JSONResponse{Requests: make([]api.AccessRequest, len(waiting))}
	for i, r := range waiting {
		res.Requests[i] = accessRequest(r)
	}
	return res, nil
}

func (s *server) ApproveAccess(ctx context.Context, req api.ApproveAccessRequestObject) (api.ApproveAccessResponseObject, error) {
	if s.access == nil {
		return nil, errNoAccess
	}
	ref, err := accessRef(req.Body.Number, req.Body.Id)
	if err != nil {
		return api.ApproveAccess422JSONResponse{Message: err.Error()}, nil
	}
	always := reviews.JustThisTime
	if req.Body.Always != nil {
		var ok bool
		if always, ok = reviews.ParseAlways(string(*req.Body.Always)); !ok || always == reviews.JustThisTime {
			return api.ApproveAccess422JSONResponse{Message: fmt.Sprintf("%.100q isn't a choice an approval takes", *req.Body.Always)}, nil
		}
	}
	a, err := s.access.ApproveAccessAlways(ctx, ref, always)
	var (
		ended    *reviews.AccessEnded
		refused  *reviews.ChoiceRefused
		notSaved *reviews.SettingNotSaved
	)
	switch {
	case errors.Is(err, reviews.ErrNoAccessRequest):
		return api.ApproveAccess404JSONResponse{Message: err.Error()}, nil
	case errors.As(err, &ended):
		return api.ApproveAccess409JSONResponse{Message: err.Error()}, nil
	case errors.As(err, &refused), errors.As(err, &notSaved):
		return api.ApproveAccess422JSONResponse{Message: err.Error()}, nil
	case err != nil:
		return nil, err
	}
	res := api.ApproveAccess200JSONResponse{Request: accessRequest(a.Request), Also: make([]api.AccessRequest, len(a.Also))}
	for i, r := range a.Also {
		res.Also[i] = accessRequest(r)
	}
	if a.Change != nil {
		c := settingChange(*a.Change)
		res.Change, res.ConfigFile = &c, &a.File
	}
	return res, nil
}

func (s *server) DenyAccess(ctx context.Context, req api.DenyAccessRequestObject) (api.DenyAccessResponseObject, error) {
	if s.access == nil {
		return nil, errNoAccess
	}
	ref, err := accessRef(req.Body.Number, req.Body.Id)
	if err != nil {
		return api.DenyAccess422JSONResponse{Message: err.Error()}, nil
	}
	r, err := s.access.DenyAccess(ctx, ref)
	var ended *reviews.AccessEnded
	switch {
	case errors.Is(err, reviews.ErrNoAccessRequest):
		return api.DenyAccess404JSONResponse{Message: err.Error()}, nil
	case errors.As(err, &ended):
		return api.DenyAccess409JSONResponse{Message: err.Error()}, nil
	case err != nil:
		return nil, err
	}
	return api.DenyAccess200JSONResponse(accessRequest(r)), nil
}

// accessRef is the request a body names, by its number or by its id.
func accessRef(number *int, id *string) (reviews.AccessRef, error) {
	hasNumber, hasID := number != nil, id != nil && *id != ""
	switch {
	case hasNumber && hasID:
		return reviews.AccessRef{}, errors.New("name the access request by its number or by its id, not both")
	case hasNumber:
		return reviews.AccessByNumber(*number), nil
	case hasID:
		return reviews.AccessByID(*id), nil
	}
	return reviews.AccessRef{}, errors.New("name the access request by its number or by its id")
}

var accessReasons = map[files.Reason]api.AccessRequestReason{
	files.MatchesAsk: api.AccessRequestReasonMatchesAsk,
	files.Outside:    api.AccessRequestReasonOutside,
	files.NotInOpen:  api.AccessRequestReasonNotInOpen,
}

var settingChangeOps = map[reviews.ChangeOp]api.SettingChangeOp{
	reviews.AddTo:      api.SettingChangeOpAdd,
	reviews.RemoveFrom: api.SettingChangeOpRemove,
	reviews.SetTo:      api.SettingChangeOpSet,
}

func settingChange(c reviews.SettingChange) api.SettingChange {
	return api.SettingChange{Setting: c.Setting, Op: settingChangeOps[c.Op], Value: c.Value}
}

var accessStates = map[reviews.AccessState]api.AccessRequestState{
	reviews.AccessWaiting:  api.AccessRequestStateWaiting,
	reviews.AccessApproved: api.AccessRequestStateApproved,
	reviews.AccessDenied:   api.AccessRequestStateDenied,
	reviews.AccessExpired:  api.AccessRequestStateExpired,
}

func accessRequest(r reviews.AccessRequest) api.AccessRequest {
	out := api.AccessRequest{
		Id:          r.ID,
		Number:      r.Number,
		Review:      r.Review,
		Path:        r.Path,
		Reason:      accessReasons[r.Reason],
		ApprovalUrl: r.URL,
		Browsers:    make([]string, len(r.Browsers)),
		RequestedAt: r.At,
		ExpiresAt:   r.ExpiresAt,
		State:       accessStates[r.State],
	}
	for i, b := range r.Browsers {
		out.Browsers[i] = b.Description
	}
	out.Choices = make([]api.AccessChoice, len(r.Choices))
	for i, c := range r.Choices {
		out.Choices[i] = api.AccessChoice{Always: api.AccessAlways(c.Always.String()), Change: settingChange(c.Change)}
	}
	if r.Pattern != "" {
		out.Pattern = &r.Pattern
	}
	if r.Ext != "" {
		out.Extension = &r.Ext
	}
	return out
}
