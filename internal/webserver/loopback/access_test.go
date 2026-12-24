package loopback

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/store"
	"github.com/alijdens/shit-observer/internal/webserver"
)

// clock runs the access requests' timers once the test moves the time past them.
type clock struct {
	mu     sync.Mutex
	now    time.Time
	timers []timer
}

type timer struct {
	at time.Time
	f  func()
}

func (c *clock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *clock) AfterFunc(d time.Duration, f func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.timers = append(c.timers, timer{at: c.now.Add(d), f: f})
	return func() bool { return false }
}

func (c *clock) advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	var due []func()
	kept := c.timers[:0]
	for _, tm := range c.timers {
		if tm.at.After(c.now) {
			kept = append(kept, tm)
		} else {
			due = append(due, tm.f)
		}
	}
	c.timers = kept
	c.mu.Unlock()
	for _, f := range due {
		f()
	}
}

// approvals is a daemon with a relay, as far as the approval page goes: a reviews service whose requests'
// pages are on an AccessPort, and a review shared from a project in the owner's home.
type approvals struct {
	svc    *reviews.Service
	port   *AccessPort
	page   *AccessPage
	live   *config.Live
	clock  *clock
	home   string
	review string
}

func newApprovals(t *testing.T) *approvals {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	write := func(name, content string) {
		t.Helper()
		p := filepath.Join(home, name)
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("work/docs/plan.md", "# Plan")
	write("work/AGENTS.md", "# Agents")
	write("work/.private/notes.md", "# Notes")
	write("other/plan.md", "# Other")
	write("other/notes.md", "# Other notes")
	write(".config/shit/config.toml", "")

	a := &approvals{home: home, clock: &clock{now: time.Date(2026, 12, 21, 10, 0, 0, 0, time.UTC)}, port: NewAccessPort()}
	a.live = config.NewLive(config.Config{File: filepath.Join(home, ".config/shit/config.toml"), Files: config.DefaultFiles()})
	bus := appapi.NewBus(connections.New(appapi.NewRouter().Serve))
	a.svc = reviews.New(func(string) string { return "" }, bus,
		reviews.WithClock(a.clock),
		reviews.WithFileRules(func() config.Files { return a.live.Config().Files }),
		reviews.WithFileSettings(a.live),
		reviews.WithAccessWaiting(a.port.Waiting),
		reviews.WithAccessURL(func(id string) string { return webserver.AccessURL(a.port.Origin(), id) }))
	ctx := t.Context()
	st, err := store.Open(ctx, filepath.Join(home, "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if err := a.svc.Start(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.svc.Stop)
	a.page = NewAccessPage(a.svc, a.live.Path)
	a.port.Serve(a.page)
	hook := a.port.Hook()
	t.Cleanup(func() {
		if err := hook.Stop(context.Background()); err != nil {
			t.Error(err)
		}
	})
	sh, err := a.svc.Share(ctx, reviews.Share{WorkingDir: filepath.Join(home, "work"), Path: "docs/plan.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	a.review = sh.Handle
	return a
}

// ask has the browser described as browser ask to open link, from the shared doc, and returns the request
// it waits on.
func (a *approvals) ask(t *testing.T, link, browser string) reviews.AccessRequest {
	t.Helper()
	var w *reviews.Waiting
	_, err := a.svc.OpenFile(t.Context(), a.review, "docs/plan.md", link, store.DeviceRef{ID: browser, Description: browser}, false)
	if !errors.As(err, &w) {
		t.Fatalf("OpenFile(%q) = %v, want it to wait for the owner", link, err)
	}
	return w.Request
}

func (a *approvals) state(t *testing.T, id string) reviews.AccessState {
	t.Helper()
	r, err := a.svc.Access(id)
	if err != nil {
		t.Fatal(err)
	}
	return r.State
}

// send sends req, and returns the answer's status and body.
func send(t *testing.T, req *http.Request) (int, string) {
	t.Helper()
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp.StatusCode, string(b)
}

// post is the page's own form at pageURL, sent as the browser sends it.
func post(t *testing.T, pageURL string, form url.Values) *http.Request {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, pageURL, strings.NewReader(form.Encode()))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	u, _ := url.Parse(pageURL)
	req.Header.Set("Origin", "http://"+u.Host)
	return req
}

func get(t *testing.T, pageURL string) *http.Request {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, pageURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	return req
}

func containsAll(t *testing.T, what, body string, want ...string) {
	t.Helper()
	for _, w := range want {
		if !strings.Contains(body, w) {
			t.Errorf("%s doesn't say %q:\n%s", what, w, body)
		}
	}
}

func TestTheApprovalPageShowsTheRequestAndItsChoices(t *testing.T) {
	a := newApprovals(t)
	open, err := config.ParseSetting("files.open", `["*.md"]`)
	if err != nil {
		t.Fatal(err)
	}
	if err := a.live.SetSetting("files.open", open); err != nil {
		t.Fatal(err)
	}
	write := func(name string) {
		if err := os.WriteFile(filepath.Join(a.home, "work", name), nil, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("main.go")
	config := "in <code>~/.config/shit/config.toml</code>."
	tests := []struct {
		link, browser string
		want          []string
	}{
		{"~/other/plan.md", "Firefox on Linux", []string{
			"<h1><code>~/other/plan.md</code></h1>",
			"Outside the project. Asked by Firefox on Linux, from the review of <code>docs/plan.md</code>.",
			"Always allow this file<small>Adds <code>~/other/plan.md</code> to <code>files.allow</code> " + config,
			"Always allow <code>~/other</code><small>Adds <code>~/other</code> to <code>files.allow</code> " + config,
			`value="outside">`, "Open files outside the project, anywhere on this computer<small>Sets <code>files.open_outside</code> = <code>true</code> " + config,
		}},
		{"../AGENTS.md", "Chrome on Android", []string{
			"Matches AGENTS.md in files.ask. Asked by Chrome on Android",
			`value="ask">`, "Stop asking for <code>AGENTS.md</code><small>Removes <code>AGENTS.md</code> from <code>files.ask</code> " + config,
		}},
		{"../main.go", "Safari on iPhone", []string{
			"Matches no pattern in files.open. Asked by Safari on iPhone",
			`value="type">`, "Open every <code>*.go</code> file<small>Adds <code>*.go</code> to <code>files.open</code> " + config,
		}},
	}
	for _, tt := range tests {
		r := a.ask(t, tt.link, tt.browser)
		req := get(t, r.URL)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		body := string(b)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s = %s", r.URL, resp.Status)
		}
		containsAll(t, "the page of "+tt.link, body, append(tt.want,
			`<input type="radio" name="always" value="once" checked><span>Just this time`,
			`value="file">`, `value="folder">`,
			`<button name="answer" value="approve">Approve</button>`, `<button name="answer" value="deny">Deny</button>`)...)
		if strings.Contains(body, "<script") || strings.Contains(body, "http") {
			t.Errorf("the page of %s has a script or loads something:\n%s", tt.link, body)
		}
		csp := resp.Header.Get("Content-Security-Policy")
		for _, want := range []string{"default-src 'none'", "form-action 'self'", "frame-ancestors 'none'"} {
			if !strings.Contains(csp, want) {
				t.Errorf("Content-Security-Policy %q, want %s", csp, want)
			}
		}
		if strings.Contains(csp, "script-src") || resp.Header.Get("X-Frame-Options") != "DENY" {
			t.Errorf("Content-Security-Policy %q, X-Frame-Options %q: want no script and no framing", csp, resp.Header.Get("X-Frame-Options"))
		}
	}
}

func TestTheApprovalPageAnswers(t *testing.T) {
	a := newApprovals(t)
	outside := a.ask(t, "~/other/plan.md", "Firefox on Linux")
	notes := a.ask(t, "../.private/notes.md", "Firefox on Linux")
	also := a.ask(t, "~/other/notes.md", "Firefox on Linux")

	// A choice that doesn't lift the reason it asked shows the form again, saying why.
	status, body := send(t, post(t, outside.URL, url.Values{"answer": {"approve"}, "always": {"ask"}}))
	if status != http.StatusUnprocessableEntity || a.state(t, outside.ID) != reviews.AccessWaiting {
		t.Errorf("approving with a choice it doesn't offer = %d, %s; want 422 and still waiting", status, a.state(t, outside.ID))
	}
	containsAll(t, "the refusal", body, `role="alert"`, "doesn&#39;t lift", `<button name="answer" value="approve">`)
	if status, _ := send(t, post(t, outside.URL, url.Values{"answer": {"approve"}, "always": {"everything"}})); status != http.StatusBadRequest {
		t.Errorf("approving with an unknown choice = %d, want 400", status)
	}
	if status, _ := send(t, post(t, outside.URL, url.Values{"always": {"file"}})); status != http.StatusBadRequest {
		t.Errorf("posting no answer = %d, want 400", status)
	}

	status, body = send(t, post(t, outside.URL, url.Values{"answer": {"approve"}, "always": {"folder"}}))
	if status != http.StatusOK || a.state(t, outside.ID) != reviews.AccessApproved {
		t.Fatalf("approving = %d, %s; want 200 and approved:\n%s", status, a.state(t, outside.ID), body)
	}
	containsAll(t, "the approval", body, "<h1>Approved</h1>",
		"<code>~/other/plan.md</code> opens in the review of <code>docs/plan.md</code>.",
		"Added <code>~/other</code> to <code>files.allow</code> in <code>~/.config/shit/config.toml</code>.",
		"It also opened <code>~/other/notes.md</code> in the review of <code>docs/plan.md</code>")
	if allow := a.live.Config().Files.Allow; !slices.Equal(allow, []string{filepath.Join(a.home, "other")}) {
		t.Errorf("files.allow = %q, want the folder", allow)
	}
	if a.state(t, also.ID) != reviews.AccessApproved {
		t.Errorf("the other request the folder opens is %s, want approved", a.state(t, also.ID))
	}

	status, body = send(t, post(t, notes.URL, url.Values{"answer": {"deny"}, "always": {"once"}}))
	if status != http.StatusOK || a.state(t, notes.ID) != reviews.AccessDenied {
		t.Errorf("denying = %d, %s; want 200 and denied", status, a.state(t, notes.ID))
	}
	containsAll(t, "the denial", body, "<h1>Denied</h1>", "<code>.private/notes.md</code> stays closed.")
}

// Only the page's own form answers: a request with another Host, as DNS rebinding sends, another site's
// form, or the page framed elsewhere is refused, on the app's port as on a port of its own.
func TestTheApprovalPageTakesAnAnswerFromItsOwnFormOnly(t *testing.T) {
	a := newApprovals(t)
	line := webserver.LinePath(webserver.Line)
	app, err := New(0, fstest.MapFS{line[1:] + "/index.html": {Data: []byte("<!doctype html><title>app</title>")}})
	if err != nil {
		t.Fatal(err)
	}
	app.ServeAccess(a.page)
	hook := app.Hook()
	if err := hook.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { hook.Stop(context.Background()) })

	r := a.ask(t, "../AGENTS.md", "Firefox on Linux")
	pages := map[string]string{"its own port": r.URL, "the app's port": webserver.AccessURL(app.Origin(), r.ID)}
	for where, page := range pages {
		u, _ := url.Parse(page)
		tests := []struct {
			name   string
			req    *http.Request
			change func(*http.Request)
			want   int
		}{
			{"another Host", get(t, page), func(req *http.Request) { req.Host = "attacker.example" }, http.StatusMisdirectedRequest},
			{"localhost as Host", get(t, page), func(req *http.Request) { req.Host = "localhost:" + u.Port() }, http.StatusMisdirectedRequest},
			{"an answer with another Host", post(t, page, url.Values{"answer": {"approve"}}), func(req *http.Request) { req.Host = "attacker.example" }, http.StatusMisdirectedRequest},
			{"another site's form", post(t, page, url.Values{"answer": {"approve"}}), func(req *http.Request) { req.Header.Set("Origin", "http://attacker.example") }, http.StatusForbidden},
			{"a form with no Origin", post(t, page, url.Values{"answer": {"approve"}}), func(req *http.Request) { req.Header.Del("Origin") }, http.StatusForbidden},
			{"a form whose Origin is null", post(t, page, url.Values{"answer": {"approve"}}), func(req *http.Request) { req.Header.Set("Origin", "null") }, http.StatusForbidden},
			{"the page framed", get(t, page), func(req *http.Request) { req.Header.Set("Sec-Fetch-Dest", "iframe") }, http.StatusForbidden},
		}
		for _, tt := range tests {
			tt.change(tt.req)
			if status, body := send(t, tt.req); status != tt.want || strings.Contains(body, "Approve") {
				t.Errorf("%s on %s = %d, want %d and no page", tt.name, where, status, tt.want)
			}
		}
		if a.state(t, r.ID) != reviews.AccessWaiting {
			t.Fatalf("the request is %s after the refusals on %s, want it waiting", a.state(t, r.ID), where)
		}
		if status, _ := send(t, get(t, page)); status != http.StatusOK {
			t.Errorf("the page itself on %s = %d, want 200", where, status)
		}
	}
}

// The id answers once, and the page of an ended request says how it ended.
func TestAnEndedRequestsPageSaysSo(t *testing.T) {
	a := newApprovals(t)
	approved := a.ask(t, "../AGENTS.md", "Firefox on Linux")
	a.clock.advance(5 * time.Minute)
	expired := a.ask(t, "../.private/notes.md", "Firefox on Linux")
	// Keeps the port open after the others end.
	a.clock.advance(4 * time.Minute)
	a.ask(t, "~/other/plan.md", "Firefox on Linux")

	if status, _ := send(t, post(t, approved.URL, url.Values{"answer": {"approve"}})); status != http.StatusOK {
		t.Fatalf("approving = %d", status)
	}
	for _, answer := range []string{"approve", "deny"} {
		status, body := send(t, post(t, approved.URL, url.Values{"answer": {answer}}))
		if status != http.StatusConflict || a.state(t, approved.ID) != reviews.AccessApproved {
			t.Errorf("%s again = %d, %s; want 409 and still approved", answer, status, a.state(t, approved.ID))
		}
		containsAll(t, "answering again", body, "<h1>Approved already</h1>", "<code>AGENTS.md</code> was approved already")
	}
	status, body := send(t, get(t, approved.URL))
	containsAll(t, "the approved request's page", body, "<h1>Approved already</h1>")
	if status != http.StatusOK || strings.Contains(body, "<form") {
		t.Errorf("the approved request's page = %d, want 200 with no form", status)
	}

	a.clock.advance(6 * time.Minute)
	if a.state(t, expired.ID) != reviews.AccessExpired {
		t.Fatalf("the request is %s, want it expired", a.state(t, expired.ID))
	}
	status, body = send(t, post(t, expired.URL, url.Values{"answer": {"approve"}}))
	containsAll(t, "approving the expired request", body, "<h1>Expired</h1>", "The request for <code>.private/notes.md</code> expired unanswered.")
	if status != http.StatusConflict {
		t.Errorf("approving the expired request = %d, want 409", status)
	}

	u, _ := url.Parse(approved.URL)
	status, body = send(t, get(t, "http://"+u.Host+"/access/0123456789abcdef0123456789abcdef"))
	containsAll(t, "an unknown request's page", body, "<h1>No such request</h1>")
	if status != http.StatusNotFound {
		t.Errorf("an unknown request's page = %d, want 404", status)
	}
}

// With a relay the port opens while a request waits and closes once none does, the answer that ended
// the last one written first.
func TestTheApprovalPortIsOpenWhileARequestWaits(t *testing.T) {
	a := newApprovals(t)
	if o := a.port.Origin(); o != "" {
		t.Fatalf("Origin before any request = %q, want the port closed", o)
	}
	first := a.ask(t, "../AGENTS.md", "Firefox on Linux")
	if !strings.HasPrefix(first.URL, "http://127.0.0.1:") || !strings.HasPrefix(first.URL, a.port.Origin()+"/access/") {
		t.Fatalf("URL = %q, Origin = %q, want the page on the open loopback port", first.URL, a.port.Origin())
	}
	second := a.ask(t, "../.private/notes.md", "Firefox on Linux")
	if !strings.HasPrefix(second.URL, a.port.Origin()+"/access/") {
		t.Errorf("a second request's URL = %q, want it on the same port as the first's", second.URL)
	}
	if _, err := a.svc.DenyAccess(t.Context(), reviews.AccessByID(second.ID)); err != nil {
		t.Fatal(err)
	}
	if a.port.Origin() == "" {
		t.Fatal("the port closed with a request waiting")
	}

	status, body := send(t, post(t, first.URL, url.Values{"answer": {"approve"}}))
	if status != http.StatusOK || !strings.Contains(body, "<h1>Approved</h1>") {
		t.Fatalf("approving the last request = %d, want the approval's page:\n%s", status, body)
	}
	if o := a.port.Origin(); o != "" {
		t.Errorf("Origin once none waits = %q, want the port closed", o)
	}
	a.port.closing.Wait()
	if resp, err := http.Get(first.URL); err == nil {
		resp.Body.Close()
		t.Errorf("GET %s once none waits = %s, want the port closed", first.URL, resp.Status)
	}

	again := a.ask(t, "~/other/plan.md", "Firefox on Linux")
	if status, _ := send(t, get(t, again.URL)); status != http.StatusOK {
		t.Errorf("the page of a request made after the port closed = %d, want it open again", status)
	}
	hook := a.port.Hook()
	if err := hook.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	if resp, err := http.Get(again.URL); err == nil {
		resp.Body.Close()
		t.Errorf("GET %s once the daemon stopped = %s, want the port closed", again.URL, resp.Status)
	}
	if _, err := a.svc.DenyAccess(t.Context(), reviews.AccessByID(again.ID)); err != nil {
		t.Fatal(err)
	}
	a.ask(t, "../.private/notes.md", "Chrome on Android")
	if o := a.port.Origin(); o != "" {
		t.Errorf("Origin for a request after the daemon stopped = %q, want the port kept closed", o)
	}
}

// A port that won't open leaves the request waiting, with no URL: the agent's question still answers it.
func TestAPortThatWontOpenLeavesTheRequestWaiting(t *testing.T) {
	a := newApprovals(t)
	a.port.listen = func() (net.Listener, error) { return nil, errors.New("no ports left") }
	r := a.ask(t, "../AGENTS.md", "Firefox on Linux")
	if r.URL != "" || a.state(t, r.ID) != reviews.AccessWaiting {
		t.Errorf("request = %+v, want it waiting with no URL", r)
	}
}
