package daemon

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/reviews"
)

// The agent connections reviews are shared through, whose end ends them.

// Agents serves the API's agent connection operations.
type Agents interface {
	Register(info agents.Info) (string, error)
	Update(conn string, info agents.Info) error
	Info(conn string) (agents.Info, bool)
	Attach(ctx context.Context, conn string) error
	End(ctx context.Context, conn string) error
	Notify(conn, version string) bool
}

// WithAgents serves the agent connection operations with a; sharing a doc needs it too. Without it,
// they fail.
func WithAgents(a Agents) Option {
	return func(d *Daemon) { d.agents = a }
}

var errNoAgents = errors.New("agent connection operations aren't served")

func unknownAgent(conn string) api.UnknownAgentJSONResponse {
	return api.UnknownAgentJSONResponse{Message: fmt.Sprintf("there is no agent connection %s: it ended, or was never registered", conn)}
}

// handler serves the API with s. A call it can't serve, an unknown operation or arguments it can't
// parse, is taken for one from a running agent session whose `shit mcp` is older than this daemon, and
// answered with the restart warning rather than a bare failure.
// It is a 400, which no operation answers otherwise, so no older client
// takes it for an answer it acts on, such as a forgotten connection's 404.
func handler(s *server) http.Handler {
	cantServe := func(w http.ResponseWriter, r *http.Request, err error) {
		slog.Warn("refusing a call this version can't serve, from an older client", "method", r.Method, "path", r.URL.Path, "err", err)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusBadRequest)
		json.NewEncoder(w).Encode(api.Refusal{Message: agents.RestartWarning("", s.version, "", s.command)})
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		cantServe(w, r, errors.New("unknown operation"))
	})
	strict := api.NewStrictHandlerWithOptions(s, nil, api.StrictHTTPServerOptions{
		RequestErrorHandlerFunc: cantServe,
		ResponseErrorHandlerFunc: func(w http.ResponseWriter, _ *http.Request, err error) {
			http.Error(w, err.Error(), http.StatusInternalServerError)
		},
	})
	return api.HandlerWithOptions(strict, api.StdHTTPServerOptions{BaseRouter: mux, ErrorHandlerFunc: cantServe})
}

func agentInfo(b *api.AgentInfo) agents.Info {
	if b == nil {
		return agents.Info{}
	}
	deref := func(s *string) string {
		if s == nil {
			return ""
		}
		return *s
	}
	return agents.Info{PluginVersion: deref(b.PluginVersion), Harness: deref(b.Harness), Session: deref(b.Session), Name: agents.Name(deref(b.AgentName))}
}

func optional(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (s *server) RegisterAgent(_ context.Context, req api.RegisterAgentRequestObject) (api.RegisterAgentResponseObject, error) {
	if s.agents == nil {
		return nil, errNoAgents
	}
	info := agentInfo(req.Body)
	id, err := s.agents.Register(info)
	if err != nil {
		return nil, err
	}
	return api.RegisterAgent201JSONResponse{Connection: id, Warning: optional(info.Warning(s.version, s.command)), Notice: s.notice(id)}, nil
}

func (s *server) UpdateAgent(ctx context.Context, req api.UpdateAgentRequestObject) (api.UpdateAgentResponseObject, error) {
	if s.agents == nil {
		return nil, errNoAgents
	}
	if s.reviews == nil {
		return nil, errNoReviews
	}
	info := agentInfo(req.Body)
	if errors.Is(s.agents.Update(req.Connection, info), agents.ErrUnknown) {
		return api.UpdateAgent404JSONResponse{UnknownAgentJSONResponse: unknownAgent(req.Connection)}, nil
	}
	warning := info.Warning(s.version, s.command)
	if err := s.reviews.SetAgentWarning(ctx, req.Connection, warning); err != nil {
		return nil, err
	}
	return api.UpdateAgent200JSONResponse{Warning: optional(warning), Notice: s.notice(req.Connection)}, nil
}

func (s *server) ListSessionReviews(ctx context.Context, req api.ListSessionReviewsRequestObject) (api.ListSessionReviewsResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	rs, err := s.reviews.OpenSessionReviews(ctx, req.Session)
	if err != nil {
		return nil, err
	}
	res := api.ListSessionReviews200JSONResponse{Reviews: []api.SessionReview{}}
	for _, r := range rs {
		res.Reviews = append(res.Reviews, api.SessionReview{Handle: r.Handle, DocPath: reviews.ShownDoc(r), Listening: r.Listening})
	}
	return res, nil
}

func (s *server) EndSessionReviews(ctx context.Context, req api.EndSessionReviewsRequestObject) (api.EndSessionReviewsResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	if err := s.reviews.EndSessionReviews(ctx, req.Session); err != nil {
		return nil, err
	}
	return api.EndSessionReviews204Response{}, nil
}

func (s *server) LabelReview(ctx context.Context, req api.LabelReviewRequestObject) (api.LabelReviewResponseObject, error) {
	if s.reviews == nil {
		return nil, errNoReviews
	}
	err := s.reviews.LabelReview(ctx, req.Review, req.Body.SessionLabel)
	if r, ok := refuse(err, req.Review, 0); ok && r.status == 404 {
		return api.LabelReview404JSONResponse{UnknownReviewJSONResponse: api.UnknownReviewJSONResponse{Message: r.message}}, nil
	}
	if err != nil {
		return nil, err
	}
	return api.LabelReview204Response{}, nil
}

func (s *server) AttachAgent(ctx context.Context, req api.AttachAgentRequestObject) (api.AttachAgentResponseObject, error) {
	if s.agents == nil {
		return nil, errNoAgents
	}
	// An attach doesn't hold the daemon up when it stops, and a stopping daemon doesn't count down the
	// connection's grace period: the next one does.
	attachCtx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)
	defer context.AfterFunc(s.serving, func() { cancel(agents.ErrClosed) })()
	err := s.agents.Attach(attachCtx, req.Connection)
	if errors.Is(err, agents.ErrUnknown) {
		return api.AttachAgent404JSONResponse{UnknownAgentJSONResponse: unknownAgent(req.Connection)}, nil
	}
	// The daemon is stopping, or the agent is gone and reads no answer.
	return api.AttachAgent503JSONResponse{Message: "the daemon is stopping"}, nil
}

func (s *server) EndAgent(ctx context.Context, req api.EndAgentRequestObject) (api.EndAgentResponseObject, error) {
	if s.agents == nil {
		return nil, errNoAgents
	}
	err := s.agents.End(ctx, req.Connection)
	if errors.Is(err, agents.ErrUnknown) {
		return api.EndAgent404JSONResponse{UnknownAgentJSONResponse: unknownAgent(req.Connection)}, nil
	}
	if err != nil {
		return nil, err
	}
	return api.EndAgent204Response{}, nil
}
