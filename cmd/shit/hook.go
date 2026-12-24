package main

import (
	"context"
	"errors"
	"io"
	"net/http"
	"os"
	"slices"
	"time"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/version"
)

// hookTimeout bounds asking the daemon, below the hook's own timeout.
const hookTimeout = 5 * time.Second

// runHook runs `shit hook <harness> <hook>`, which only integrations run: it reads the hook's input on
// stdin and answers on stdout, and never starts a daemon, since with none running no review is open.
func runHook(ctx context.Context, stdout io.Writer, v values) error {
	harness := v.arg("harness")
	i := slices.IndexFunc(harnesses, func(h integrations.Harness) bool { return h.Name() == harness })
	if i < 0 {
		return cantServeHook("")
	}
	h, ok := harnesses[i].(integrations.Hooks)
	if !ok {
		return cantServeHook(harness)
	}
	ctx, cancel := context.WithTimeout(ctx, hookTimeout)
	defer cancel()
	err := h.RunHook(ctx, v.arg("hook"), os.Stdin, stdout, hookReviews{})
	if errors.Is(err, integrations.ErrNoHook) {
		return cantServeHook(harness)
	}
	return err
}

// cantServeHook is the error of a hook this shit doesn't have, taken for an older plugin's in a session
// that hasn't restarted since an upgrade: the restart warning rather than a bare failure.
// It is no usage error, whose exit
// status 2 Claude Code takes for a hook's decision to block.
func cantServeHook(harness string) error {
	return errors.New(agents.RestartWarning("", version.Version, harness, cmdline.Self()))
}

// hookReviews are the reviews of the running daemon, of any version, as hooks see them: none when no
// daemon runs.
type hookReviews struct{}

// SessionReviews returns the open reviews labelled with the harness session.
func (hookReviews) SessionReviews(ctx context.Context, session string) ([]integrations.SessionReview, error) {
	path, _ := daemonSocket()
	c, err := socket.NewClient(path)
	var res *api.ListSessionReviewsResponse
	if err == nil {
		res, err = c.ListSessionReviewsWithResponse(ctx, session)
	}
	if socket.IsNotRunning(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if res.JSON200 == nil {
		return nil, refusal(nil, nil, res.Status(), res.Body)
	}
	var out []integrations.SessionReview
	for _, r := range res.JSON200.Reviews {
		out = append(out, integrations.SessionReview{Handle: r.Handle, DocPath: r.DocPath, Listening: r.Listening})
	}
	return out, nil
}

// EndSessionReviews ends the open reviews labelled with the harness session.
func (hookReviews) EndSessionReviews(ctx context.Context, session string) error {
	path, _ := daemonSocket()
	c, err := socket.NewClient(path)
	var res *api.EndSessionReviewsResponse
	if err == nil {
		res, err = c.EndSessionReviewsWithResponse(ctx, session)
	}
	if socket.IsNotRunning(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if res.StatusCode() == http.StatusNoContent {
		return nil
	}
	return refusal(nil, nil, res.Status(), res.Body)
}

// LabelReview labels the review with the harness session. With no daemon running there is no review
// to label, and a review deleted meanwhile needs none.
func (hookReviews) LabelReview(ctx context.Context, handle, session string) error {
	path, _ := daemonSocket()
	c, err := socket.NewClient(path)
	var res *api.LabelReviewResponse
	if err == nil {
		res, err = c.LabelReviewWithResponse(ctx, handle, api.SessionLabel{SessionLabel: session})
	}
	if socket.IsNotRunning(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if res.StatusCode() == http.StatusNoContent || res.JSON404 != nil {
		return nil
	}
	return refusal(nil, nil, res.Status(), res.Body)
}
