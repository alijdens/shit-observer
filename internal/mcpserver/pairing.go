package mcpserver

import (
	"context"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/alijdens/shit-observer/internal/api"
)

// Pairing forms: where the client shows forms, a wait_for_comments call asks the owner about each pending
// pairing request as one, which the harness shows the owner and never the model. It is a second way,
// beside `shit approve` and a harness's own prompt.

// DefaultFormTimeout is how long a pairing form counts: an answer after it is dropped, and the request is
// left to the other ways, and to another server once the daemon's claim on it ends too.
const DefaultFormTimeout = 2 * time.Minute

// formPoll is how often a wait checks for pairing requests, as `shit pair --requests` does.
const formPoll = 250 * time.Millisecond

// multiRoundTrip is the protocol version from which a server sends no request of its own, a form
// included: the tool call returns it as an input request, and the client calls again with the answer.
const multiRoundTrip = "2026-07-28"

// formKey prefixes a request's id in a call's input requests.
const formKey = "pairing-"

const formAnswer = "answer"

// formSchema's answer is required: a client may accept a form with nothing required without asking.
var formSchema = map[string]any{
	"type": "object",
	"properties": map[string]any{
		formAnswer: map[string]any{"type": "string", "title": "Answer", "enum": []string{"approve", "deny"}},
	},
	"required": []string{formAnswer},
}

// requestText words a request as the integrations' own prompts do.
// The description is the browser's, cleaned by the daemon, and shown as text.
func requestText(r api.PairingRequest) string {
	return fmt.Sprintf("%s (%s) wants to pair, code %s", r.Description, r.Address, r.Code)
}

type forms struct {
	timeout time.Duration
	now     func() time.Time
	after   func(time.Duration) <-chan time.Time

	mu sync.Mutex
	// sent holds until when each form this server sent counts, by its request's id, while the request
	// is pending: a server asks about a request once, so a form the owner dismissed doesn't come back.
	sent map[string]time.Time
}

// declaresForms reports whether the calling client declared form elicitation. An elicitation capability
// naming neither mode means forms, as before modes existed.
func declaresForms(req *mcp.CallToolRequest) bool {
	caps := req.ClientCapabilities()
	if caps == nil || caps.Elicitation == nil {
		return false
	}
	return caps.Elicitation.Form != nil || caps.Elicitation.URL == nil
}

// claim returns the pending requests this server hasn't asked about that the daemon let it claim, so
// that of the servers connected to the daemon one asks about a request at a time.
func (f *forms) claim(ctx context.Context, c *api.ClientWithResponses) ([]api.PairingRequest, error) {
	res, err := c.ListPairingRequestsWithResponse(ctx)
	if err != nil {
		return nil, err
	}
	if res.JSON200 == nil {
		return nil, unexpected(res.Status(), res.Body)
	}
	var pending []api.PairingRequest
	for _, o := range res.JSON200.Offers {
		if o.State == api.PairingOfferStatusStateOpen {
			pending = append(pending, o.Requests...)
		}
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	for id := range f.sent {
		if !hasRequest(pending, id) {
			delete(f.sent, id)
		}
	}
	var claimed []api.PairingRequest
	for _, r := range pending {
		if _, ok := f.sent[r.Id]; ok {
			continue
		}
		asked, err := c.AskPairingWithResponse(ctx, api.PairingAsk{Id: r.Id, ForMs: f.timeout.Milliseconds()})
		if err != nil {
			return claimed, err
		}
		// Another server asks about it, or it just ended.
		if asked.JSON200 == nil {
			continue
		}
		f.sent[r.Id] = f.now().Add(f.timeout)
		claimed = append(claimed, asked.JSON200.Request)
	}
	return claimed, nil
}

func hasRequest(rs []api.PairingRequest, id string) bool {
	for _, r := range rs {
		if r.Id == id {
			return true
		}
	}
	return false
}

func formParams(r api.PairingRequest) *mcp.ElicitParams {
	return &mcp.ElicitParams{Mode: "form", Message: requestText(r), RequestedSchema: formSchema}
}

// answer approves or denies the request with id as the owner chose in its form. A form dismissed or left
// empty leaves the request pending, and so does one answered after it stopped counting, which another
// server may be asking about by then.
func (f *forms) answer(ctx context.Context, c *api.ClientWithResponses, id string, res *mcp.ElicitResult) {
	f.mu.Lock()
	until, ok := f.sent[id]
	f.mu.Unlock()
	if !ok || !f.now().Before(until) {
		slog.Info("dropping the answer to a pairing form that no longer counts", "request", id)
		return
	}
	if res.Action != "accept" {
		return
	}
	ref := api.PairingRequestRef{Id: &id}
	switch res.Content[formAnswer] {
	case "approve":
		r, err := c.ApprovePairingWithResponse(ctx, ref)
		if err == nil && r.JSON200 == nil {
			err = unexpected(r.Status(), r.Body)
		}
		if err != nil {
			slog.Warn("approving the pairing request the owner approved in its form", "request", id, "err", err)
		}
	case "deny":
		r, err := c.DenyPairingWithResponse(ctx, ref)
		if err == nil && r.JSON200 == nil {
			err = unexpected(r.Status(), r.Body)
		}
		if err != nil {
			slog.Warn("denying the pairing request the owner denied in its form", "request", id, "err", err)
		}
	}
}

// answerAll applies the answers a call carries to the forms a previous call returned.
func (f *forms) answerAll(ctx context.Context, c *api.ClientWithResponses, responses mcp.InputResponseMap) {
	for key, r := range responses {
		id, ok := strings.CutPrefix(key, formKey)
		res, isForm := r.(*mcp.ElicitResult)
		if ok && isForm {
			f.answer(ctx, c, id, res)
		}
	}
}

// ask sends the forms about rs within the call, for a client of a protocol before multiRoundTrip, and
// applies their answers. Each is withdrawn once it stops counting, or withdraw is closed.
func (f *forms) ask(ctx context.Context, withdraw <-chan struct{}, ss *mcp.ServerSession, c *api.ClientWithResponses, rs []api.PairingRequest) {
	var wg sync.WaitGroup
	for _, r := range rs {
		f.mu.Lock()
		until := f.sent[r.Id]
		f.mu.Unlock()
		wg.Go(func() {
			formCtx, cancel := context.WithCancel(ctx)
			defer cancel()
			go func() {
				select {
				case <-f.after(until.Sub(f.now())):
					cancel()
				case <-withdraw:
					cancel()
				case <-formCtx.Done():
				}
			}()
			res, err := ss.Elicit(formCtx, formParams(r))
			if err != nil {
				slog.Info("the pairing form got no answer", "request", r.Id, "err", err)
				return
			}
			f.answer(ctx, c, r.Id, res)
		})
	}
	wg.Wait()
}

// inputRequests returns the forms about rs as a call's input requests, for a client of multiRoundTrip or
// later, which calls again with the answers and state: the wait's deadline, and whether it began unpaired.
func inputRequests(rs []api.PairingRequest, deadline time.Time, unpaired bool) *mcp.CallToolResult {
	reqs := mcp.InputRequestMap{}
	for _, r := range rs {
		reqs[formKey+r.Id] = formParams(r)
	}
	state := strconv.FormatInt(deadline.UnixMilli(), 10)
	if unpaired {
		state += unpairedState
	}
	return &mcp.CallToolResult{InputRequests: reqs, RequestState: state}
}

// unpairedState ends the state of a wait that began with no browser paired.
const unpairedState = "-unpaired"

// parseState is the end of the wait a call's state carries, so a wait the forms interrupted ends when it
// would have, and whether it began with no browser paired.
func parseState(state string) (deadline time.Time, unpaired, ok bool) {
	state, unpaired = strings.CutSuffix(state, unpairedState)
	ms, err := strconv.ParseInt(state, 10, 64)
	if err != nil {
		return time.Time{}, false, false
	}
	return time.UnixMilli(ms), unpaired, true
}

// waitOrClaim waits on review until deadline, unless forms: then it stops waiting as soon as it claims
// pending pairing requests to ask about, and returns them instead.
func (t tools) waitOrClaim(ctx context.Context, c *api.ClientWithResponses, review string, deadline time.Time, forms bool) (*api.WaitForCommentsResponse, []api.PairingRequest, error) {
	ms := max(time.Until(deadline).Milliseconds(), 1)
	if !forms {
		res, err := c.WaitForCommentsWithResponse(ctx, review, &api.WaitForCommentsParams{TimeoutMs: &ms})
		return res, nil, err
	}
	waitCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	type waited struct {
		res *api.WaitForCommentsResponse
		err error
	}
	var done chan waited
	tick := time.NewTicker(formPoll)
	defer tick.Stop()
	for {
		claimed, err := t.forms.claim(ctx, c)
		if err != nil {
			// The wait reports a daemon that is gone; the forms are no reason to fail it.
			slog.Warn("checking the pairing requests to ask about", "err", err)
		}
		if len(claimed) > 0 {
			if done != nil {
				cancel()
				<-done
			}
			return nil, claimed, nil
		}
		// Started once the first check found nothing to ask about: a wait cancelled as it connects leaves
		// a connection that holds up the daemon's stop for seconds.
		if done == nil {
			done = make(chan waited, 1)
			go func() {
				res, err := c.WaitForCommentsWithResponse(waitCtx, review, &api.WaitForCommentsParams{TimeoutMs: &ms})
				done <- waited{res, err}
			}()
		}
		select {
		case w := <-done:
			return w.res, nil, w.err
		case <-tick.C:
		}
	}
}
