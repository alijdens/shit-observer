package mcpserver

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/pairing"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/store"
)

// answerAtOnce answers pairing handshakes without their delay, and never expires an offer. Its time is
// the system's, ahead by what the test advanced it.
type answerAtOnce struct {
	mu    sync.Mutex
	ahead time.Duration
}

func (c *answerAtOnce) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return time.Now().Add(c.ahead)
}

func (c *answerAtOnce) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ahead += d
}

func (*answerAtOnce) AfterFunc(d time.Duration, f func()) func() bool {
	if d == pairing.AnswerDelay {
		go f()
		return func() bool { return false }
	}
	return func() bool { return true }
}

type fakeClock struct {
	mu  sync.Mutex
	now time.Time
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}

// owner answers the forms the client shows, as the owner does in the harness.
type owner struct {
	// shown gets each form shown.
	shown chan *mcp.ElicitParams
	// answer answers a form, or holds it until ctx ends when it returns nil.
	answer func(ctx context.Context) *mcp.ElicitResult
}

func newOwner(answer func(ctx context.Context) *mcp.ElicitResult) *owner {
	return &owner{shown: make(chan *mcp.ElicitParams, 10), answer: answer}
}

func (o *owner) client() *mcp.ClientOptions {
	return &mcp.ClientOptions{ElicitationHandler: func(ctx context.Context, req *mcp.ElicitRequest) (*mcp.ElicitResult, error) {
		o.shown <- req.Params
		if a := o.answer(ctx); a != nil {
			return a, nil
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}}
}

func (o *owner) form(t *testing.T) *mcp.ElicitParams {
	t.Helper()
	select {
	case p := <-o.shown:
		return p
	case <-time.After(waitTimeout):
		t.Fatal("no form was shown")
		return nil
	}
}

func (o *owner) noForm(t *testing.T) {
	t.Helper()
	select {
	case p := <-o.shown:
		t.Errorf("form %q shown, want none", p.Message)
	default:
	}
}

func answering(action, answer string) func(context.Context) *mcp.ElicitResult {
	return func(context.Context) *mcp.ElicitResult {
		r := &mcp.ElicitResult{Action: action}
		if answer != "" {
			r.Content = map[string]any{formAnswer: answer}
		}
		return r
	}
}

// formFixture serves o to a client with clientOpts speaking protocol, the latest when empty, on a daemon
// with a browser paired.
func formFixture(t *testing.T, o Options, clientOpts *mcp.ClientOptions, protocol string) *fixture {
	t.Helper()
	f := newDaemonlessFixture(t)
	f.startPaired(t)
	f.clientOpts = clientOpts
	if protocol != "" {
		f.sessionOpts = &mcp.ClientSessionOptions{ProtocolVersion: protocol}
	}
	o.Connect = f.connect
	f.serve(t, o)
	f.conn = f.wantAttached(t)
	return f
}

func (f *fixture) client(t *testing.T) *api.ClientWithResponses {
	t.Helper()
	c, err := socket.NewClient(f.sock)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// pendingRequest makes a browser ask to pair through a new link, as the pair page does, and returns its
// request once pending.
func (f *fixture) pendingRequest(t *testing.T) api.PairingRequest {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	c := f.client(t)
	created, err := c.CreatePairingOfferWithResponse(ctx)
	if err != nil || created.JSON201 == nil {
		t.Fatalf("creating a pairing link: %v %v", created, err)
	}
	_, fragment, _ := strings.Cut(created.JSON201.Link, "#")
	l, err := channel.ParsePairingFragment(fragment)
	if err != nil {
		t.Fatal(err)
	}
	browserT, instanceT := channeltest.Pipe()
	t.Cleanup(func() { browserT.Close() })
	go f.daemon.pair.Serve(instanceT, "127.0.0.1")
	s, _, err := channel.InitiatePairing(ctx, browserT, channeltest.NewBrowser(t).ECDH, l, "Firefox on Linux")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Send(ctx, &emptypb.Empty{}); err != nil {
		t.Fatal(err)
	}
	for {
		if rs := f.pending(t); len(rs) > 0 {
			return rs[0]
		}
		select {
		case <-ctx.Done():
			t.Fatal("the browser's request isn't pending")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// pending is the pending pairing requests.
func (f *fixture) pending(t *testing.T) []api.PairingRequest {
	t.Helper()
	res, err := f.client(t).ListPairingRequestsWithResponse(context.Background())
	if err != nil || res.JSON200 == nil {
		t.Fatalf("listing the pairing requests: %v %v", res, err)
	}
	var rs []api.PairingRequest
	for _, o := range res.JSON200.Offers {
		rs = append(rs, o.Requests...)
	}
	return rs
}

func (f *fixture) paired(t *testing.T) int {
	t.Helper()
	ds, err := f.daemon.st.PairedBrowsers(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	return len(ds)
}

// ownerComments comments on review as the owner, so a wait on it returns at once.
func (f *fixture) ownerComments(t *testing.T, review string) {
	t.Helper()
	start := int64(strings.Index(spec, "**Redis**"))
	if _, err := f.daemon.svc.CreateThread(context.Background(), review, store.Anchor{Version: 1, Start: start, End: start + 9, Quote: "**Redis**"}, "Why?"); err != nil {
		t.Fatal(err)
	}
}

// waitsForTheComment calls wait_for_comments on review, which must return its owner's new comment and
// nothing of the pairing request r.
func (f *fixture) waitsForTheComment(t *testing.T, review string, r api.PairingRequest) {
	t.Helper()
	select {
	case out := <-f.waiting(review):
		wantTheComment(t, review, r, out)
	case <-time.After(waitTimeout):
		t.Fatal("wait_for_comments didn't return")
	}
}

// waiting calls wait_for_comments on review, and sends its result, or the call's error, once it returns.
func (f *fixture) waiting(review string) <-chan string {
	out := make(chan string, 1)
	go func() {
		res, err := f.session.CallTool(context.Background(), &mcp.CallToolParams{Name: "wait_for_comments", Arguments: map[string]any{"review": review}})
		if err != nil {
			out <- err.Error()
			return
		}
		var b strings.Builder
		for _, c := range res.Content {
			b.WriteString(c.(*mcp.TextContent).Text)
		}
		out <- b.String()
	}()
	return out
}

func wantTheComment(t *testing.T, review string, r api.PairingRequest, out string) {
	t.Helper()
	if !strings.HasPrefix(out, "1 new comment on "+review) || strings.Contains(out, r.Code) || strings.Contains(out, "pair") {
		t.Errorf("wait_for_comments = %q, want the new comment, and nothing of the pairing request", out)
	}
}

// protocols are a client that takes forms as a call's input requests and one that is sent them within
// the call.
var protocols = []struct{ name, version string }{{"input requests", ""}, {"within the call", "2025-11-25"}}

// A wait asks the owner about a pending pairing request with a form worded as the Claude Code mod words
// it, with a required choice, and answers the request as the owner chose; a form dismissed or left
// empty leaves it pending, and isn't asked again.
func TestPairingFormAnswersAsTheOwnerChose(t *testing.T) {
	for _, p := range protocols {
		for _, tt := range []struct {
			name          string
			answer        func(context.Context) *mcp.ElicitResult
			paired, ended bool
		}{
			{name: "approve", answer: answering("accept", "approve"), paired: true, ended: true},
			{name: "deny", answer: answering("accept", "deny"), ended: true},
			// With an answer, which only an accepted form's counts.
			{name: "decline", answer: answering("decline", "approve")},
			{name: "cancel", answer: answering("cancel", "approve")},
			{name: "empty", answer: answering("accept", "")},
		} {
			t.Run(p.name+"/"+tt.name, func(t *testing.T) {
				o := newOwner(tt.answer)
				f := formFixture(t, Options{}, o.client(), p.version)
				review := f.share(t, "spec.md")
				r := f.pendingRequest(t)
				f.ownerComments(t, review)

				f.waitsForTheComment(t, review, r)
				form := o.form(t)
				if want := "Firefox on Linux (127.0.0.1) wants to pair, code " + r.Code; form.Message != want {
					t.Errorf("form %q, want %q", form.Message, want)
				}
				if schema, _ := form.RequestedSchema.(map[string]any); !slices.Equal(anyStrings(schema["required"]), []string{formAnswer}) {
					t.Errorf("form schema %v, want the answer required", form.RequestedSchema)
				}
				if got, want := f.paired(t), 1; tt.paired {
					if got != want+1 {
						t.Errorf("%d browsers paired, want the request's too", got)
					}
				} else if got != want {
					t.Errorf("%d browsers paired, want only the one paired before", got)
				}
				pending := slices.ContainsFunc(f.pending(t), func(p api.PairingRequest) bool { return p.Id == r.Id })
				if pending == tt.ended {
					t.Errorf("request pending: %v, want %v", pending, !tt.ended)
				}

				// Once the daemon's claim ended too, the server alone remembers it asked.
				f.daemon.pairClock.advance(DefaultFormTimeout)
				f.ok(t, "list_threads", map[string]any{"review": review})
				f.ownerComments(t, review)
				f.waitsForTheComment(t, review, r)
				o.noForm(t)
			})
		}
	}
}

func anyStrings(v any) []string {
	var out []string
	switch v := v.(type) {
	case []string:
		return v
	case []any:
		for _, s := range v {
			out = append(out, s.(string))
		}
	}
	return out
}

// A form answered after it stopped counting is withdrawn: the request stays pending for the other ways.
func TestPairingFormAnsweredLateIsWithdrawn(t *testing.T) {
	for _, p := range protocols {
		t.Run(p.name, func(t *testing.T) {
			clock := &fakeClock{now: time.Now()}
			o := newOwner(func(context.Context) *mcp.ElicitResult {
				clock.advance(time.Minute)
				return &mcp.ElicitResult{Action: "accept", Content: map[string]any{formAnswer: "approve"}}
			})
			f := formFixture(t, Options{FormTimeout: time.Minute, Now: clock.Now}, o.client(), p.version)
			review := f.share(t, "spec.md")
			r := f.pendingRequest(t)
			f.ownerComments(t, review)

			f.waitsForTheComment(t, review, r)
			o.form(t)
			if got := f.paired(t); got != 1 {
				t.Errorf("%d browsers paired, want the late answer dropped", got)
			}
			res, err := f.client(t).ApprovePairingWithResponse(context.Background(), api.PairingRequestRef{Code: &r.Code})
			if err != nil || res.JSON200 == nil {
				t.Errorf("approving by its code once the form was withdrawn = %v %v, want it paired", res, err)
			}
		})
	}
}

// Sent within the call, a form nobody answers is withdrawn once it stops counting, and the wait goes on.
func TestPairingFormNobodyAnswersIsWithdrawn(t *testing.T) {
	withdrawn := make(chan struct{})
	o := newOwner(func(ctx context.Context) *mcp.ElicitResult {
		select {
		case <-ctx.Done():
			close(withdrawn)
			return nil
		// Bounded, so a form never withdrawn fails the test rather than hanging it.
		case <-time.After(waitTimeout / 2):
			return &mcp.ElicitResult{Action: "cancel"}
		}
	})
	formEnds := make(chan time.Time)
	outFor := make(chan time.Duration, 1)
	clock := &fakeClock{now: time.Now()}
	after := func(d time.Duration) <-chan time.Time { outFor <- d; return formEnds }
	f := formFixture(t, Options{FormTimeout: time.Minute, Now: clock.Now, After: after}, o.client(), "2025-11-25")
	review := f.share(t, "spec.md")
	r := f.pendingRequest(t)
	f.ownerComments(t, review)

	out := f.waiting(review)
	o.form(t)
	select {
	case d := <-outFor:
		if d != time.Minute {
			t.Errorf("the form is out for %v, want the form timeout, %v", d, time.Minute)
		}
	case <-time.After(waitTimeout):
		t.Fatal("the form got no withdrawal timer")
	}
	close(formEnds)
	select {
	case <-withdrawn:
	case <-time.After(waitTimeout):
		t.Fatal("the form wasn't withdrawn")
	}
	select {
	case got := <-out:
		wantTheComment(t, review, r, got)
	case <-time.After(waitTimeout):
		t.Fatal("wait_for_comments didn't return")
	}
	if !slices.ContainsFunc(f.pending(t), func(p api.PairingRequest) bool { return p.Id == r.Id }) {
		t.Error("the request ended, want it pending for the other ways")
	}
}

// A client that didn't declare form elicitation gets no form.
func TestNoPairingFormWithoutFormElicitation(t *testing.T) {
	for _, tt := range []struct {
		name string
		caps *mcp.ClientCapabilities
	}{
		{name: "none", caps: &mcp.ClientCapabilities{}},
		{name: "url only", caps: &mcp.ClientCapabilities{Elicitation: &mcp.ElicitationCapabilities{URL: &mcp.URLElicitationCapabilities{}}}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			o := newOwner(answering("accept", "approve"))
			opts := o.client()
			opts.Capabilities = tt.caps
			if tt.caps.Elicitation == nil {
				opts.ElicitationHandler = nil
			}
			f := formFixture(t, Options{}, opts, "")
			review := f.share(t, "spec.md")
			r := f.pendingRequest(t)
			f.ownerComments(t, review)

			f.waitsForTheComment(t, review, r)
			o.noForm(t)
			if len(f.pending(t)) != 1 {
				t.Error("the request ended, want it pending")
			}
		})
	}
}

// Of several servers on one daemon, one asks about a request at a time, and it is answered once.
func TestOneServerAsksAboutARequest(t *testing.T) {
	release := make(chan struct{})
	first := newOwner(func(ctx context.Context) *mcp.ElicitResult {
		<-release
		return &mcp.ElicitResult{Action: "accept", Content: map[string]any{formAnswer: "approve"}}
	})
	f := formFixture(t, Options{}, first.client(), "")
	second := newOwner(answering("accept", "approve"))
	g := f.another(t, Options{}, second.client())
	refused := make(chan struct{}, 100)
	edit := api.RequestEditorFn(func(_ context.Context, req *http.Request) error {
		if req.URL.Path == "/pairings/ask" {
			refused <- struct{}{}
		}
		return nil
	})
	g.edit.Store(&edit)

	review := f.share(t, "spec.md")
	other := g.share(t, "spec.md")
	r := f.pendingRequest(t)
	f.ownerComments(t, review)
	firstDone := f.waiting(review)
	first.form(t)

	secondDone := g.waiting(other)
	select {
	case <-refused:
	case <-time.After(waitTimeout):
		t.Fatal("the second server didn't try to claim the request")
	}
	g.ownerComments(t, other)
	wantTheComment(t, other, r, <-secondDone)
	second.noForm(t)

	close(release)
	wantTheComment(t, review, r, <-firstDone)
	if got := f.paired(t); got != 2 {
		t.Errorf("%d browsers paired, want the request's paired once", got)
	}
}
