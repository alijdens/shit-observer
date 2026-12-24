package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/store"
)

// accessClock runs the access requests' timers once the test moves the time past them.
type accessClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []accessTimer
}

type accessTimer struct {
	at time.Time
	f  func()
}

func (c *accessClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *accessClock) AfterFunc(d time.Duration, f func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.timers = append(c.timers, accessTimer{at: c.now.Add(d), f: f})
	return func() bool { return false }
}

func (c *accessClock) advance(d time.Duration) {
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

type accessDaemon struct {
	svc    *reviews.Service
	clock  *accessClock
	review string
	work   string
}

// startAccessDaemon runs, until the test ends, a daemon serving access requests with the default
// [files] settings, on a clock the test controls, and shares a doc from a project for browsers to ask
// from.
func startAccessDaemon(t *testing.T) *accessDaemon {
	t.Helper()
	ctx := t.Context()
	dir := t.TempDir()
	setSocketEnv(t)
	cfg, err := config.Default()
	if err != nil {
		t.Fatal(err)
	}
	live := config.NewLive(cfg)
	clock := &accessClock{now: time.Now()}
	bus := appapi.NewBus(connections.New(appapi.NewRouter().Serve))
	svc := newReviews(live, func(string) string { return "" }, bus,
		reviews.WithClock(clock), reviews.WithAccessURL(func(id string) string { return "http://127.0.0.1:7331/access/" + id }))
	st, err := store.Open(ctx, filepath.Join(dir, "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	if err := svc.Start(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Stop)
	work := filepath.Join(dir, "work")
	writeFile(t, filepath.Join(work, "plan.md"), "# Plan")
	writeFile(t, filepath.Join(work, "AGENTS.md"), "# Agents")
	writeFile(t, filepath.Join(work, ".env"), "TOKEN=x")
	writeFile(t, filepath.Join(dir, "other", "plan.md"), "# Other")
	sh, err := svc.Share(ctx, reviews.Share{WorkingDir: work, Path: "plan.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	startLiveConfigDaemon(t, live, daemon.WithAccess(svc), daemon.WithReviews(svc))
	accessNow = clock.Now
	t.Cleanup(func() { accessNow = time.Now })
	return &accessDaemon{svc: svc, clock: clock, review: sh.Handle, work: work}
}

// ask has the browser described as browser ask to open link, which waits, and returns its request.
func (d *accessDaemon) ask(t *testing.T, link, browser string) reviews.AccessRequest {
	t.Helper()
	var w *reviews.Waiting
	_, err := d.svc.OpenFile(t.Context(), d.review, "", link, store.DeviceRef{ID: browser, Description: browser}, false)
	if !errors.As(err, &w) {
		t.Fatalf("OpenFile(%q) = %v, want it to wait for the owner", link, err)
	}
	return w.Request
}

func TestAccessListsTheWaitingRequests(t *testing.T) {
	d := startAccessDaemon(t)
	ctx := t.Context()
	if out, err := runOutput(t, ctx, "access"); err != nil || out != "No file waits for the owner's approval.\n" {
		t.Fatalf("access with none waiting = %q, %v", out, err)
	}
	outside := d.ask(t, filepath.Join(d.work, "..", "other", "plan.md"), "Firefox on Linux")
	d.clock.advance(5 * time.Minute)
	agents := d.ask(t, "AGENTS.md", "Chrome on Android")
	d.ask(t, "AGENTS.md", "Safari on iPhone")
	d.clock.advance(59 * time.Second)

	out, err := runOutput(t, ctx, "access")
	if err != nil {
		t.Fatal(err)
	}
	want := []struct{ prefix, rest string }{
		{fmt.Sprintf("%d  %s", outside.Number, outside.Path), "  outside the project  asked by Firefox on Linux, 5 min ago"},
		{fmt.Sprintf("%d  AGENTS.md", agents.Number), "  matches ask          asked by Chrome on Android and Safari on iPhone, just now"},
	}
	rows := strings.Split(strings.TrimSuffix(out, "\n"), "\n")
	if len(rows) != len(want) {
		t.Fatalf("access = %q, want %d rows", out, len(want))
	}
	for i, w := range want {
		if !strings.HasPrefix(rows[i], w.prefix) || !strings.HasSuffix(rows[i], w.rest) {
			t.Errorf("access row %d = %q, want %q … %q", i, rows[i], w.prefix, w.rest)
		}
	}

	out, err = runOutput(t, ctx, "access", "--json")
	if err != nil {
		t.Fatal(err)
	}
	var got []api.AccessRequest
	dec := json.NewDecoder(strings.NewReader(out))
	for dec.More() {
		var r api.AccessRequest
		if err := dec.Decode(&r); err != nil {
			t.Fatalf("access --json = %q: %v", out, err)
		}
		got = append(got, r)
	}
	if len(got) != 2 || got[0].Number != outside.Number || got[0].Reason != api.AccessRequestReasonOutside ||
		got[1].Number != agents.Number || got[1].Path != "AGENTS.md" || got[1].Pattern == nil || *got[1].Pattern != "AGENTS.md" ||
		len(got[1].Browsers) != 2 || got[1].Review != d.review || got[1].ApprovalUrl == "" {
		t.Errorf("access --json = %q, want both requests as JSON lines", out)
	}
}

func TestAccessApprovesOrDeniesARequest(t *testing.T) {
	d := startAccessDaemon(t)
	ctx := t.Context()
	agents := d.ask(t, "AGENTS.md", "Chrome on Android")
	env := d.ask(t, ".env", "Chrome on Android")

	n := fmt.Sprint(agents.Number)
	want := fmt.Sprintf("Opened AGENTS.md in review %s.\n", d.review)
	if out, err := runOutput(t, ctx, "access", "approve", n); err != nil || out != want {
		t.Fatalf("access approve %s = %q, %v; want %q", n, out, err, want)
	}
	if _, err := d.svc.OpenFile(ctx, d.review, "", "AGENTS.md", store.DeviceRef{ID: "Chrome on Android"}, false); err != nil {
		t.Errorf("OpenFile of the approved AGENTS.md = %v, want it open", err)
	}
	if out, err := runOutput(t, ctx, "access", "deny", fmt.Sprint(env.Number)); err != nil || out != "Denied .env.\n" {
		t.Fatalf("access deny %d = %q, %v", env.Number, out, err)
	}
	if out, err := runOutput(t, ctx, "access"); err != nil || !strings.HasPrefix(out, "No file waits") {
		t.Errorf("access after answering both = %q, %v; want none waiting", out, err)
	}
}

// --always saves the choice's change in the config file, and says what it changed and where, with the
// other requests the change opened.
func TestAccessApproveAlways(t *testing.T) {
	d := startAccessDaemon(t)
	ctx := t.Context()
	home, err := filepath.EvalSymlinks(filepath.Dir(d.work))
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	writeFile(t, filepath.Join(home, "third", "x.md"), "# X")
	writeFile(t, filepath.Join(home, "third", "y.md"), "# Y")
	other := d.ask(t, "~/other/plan.md", "Firefox on Linux")
	x := d.ask(t, "~/third/x.md", "Firefox on Linux")
	y := d.ask(t, "~/third/y.md", "Chrome on Android")
	agents := d.ask(t, "AGENTS.md", "Chrome on Android")
	env := d.ask(t, ".env", "Safari on iPhone")
	cfg, err := config.DefaultPath()
	if err != nil {
		t.Fatal(err)
	}

	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"--always", "folder", fmt.Sprint(other.Number)},
			fmt.Sprintf("Opened ~/other/plan.md in review %s, and added ~/other to files.allow in %s.\n", d.review, cfg)},
		{[]string{"--always", "file", fmt.Sprint(agents.Number)},
			fmt.Sprintf("Opened AGENTS.md in review %s, and added it to files.allow in %s.\n", d.review, cfg)},
		{[]string{"--always", "outside", fmt.Sprint(x.Number)},
			fmt.Sprintf("Opened ~/third/x.md in review %s, and set files.open_outside = true in %s.\nAlso opened ~/third/y.md in review %s, which request %d asked for.\n", d.review, cfg, d.review, y.Number)},
		{[]string{"--always", "ask", fmt.Sprint(env.Number)},
			fmt.Sprintf("Opened .env in review %s, and removed .* from files.ask in %s.\n", d.review, cfg)},
	} {
		args := append([]string{"access", "approve"}, c.args...)
		if out, err := runOutput(t, ctx, args...); err != nil || out != c.want {
			t.Errorf("%s = %q, %v; want %q", strings.Join(args, " "), out, err, c.want)
		}
	}
	got, err := config.Load(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{filepath.Join(home, "other"), filepath.Join(d.work, "AGENTS.md")}; !slices.Equal(got.Files.Allow, want) || !got.Files.OpenOutside || got.Port != 0 {
		t.Errorf("config file = %+v, want files.allow %q, open_outside and its port kept", got, want)
	}
}

// A choice that doesn't lift the reason the request asks is refused with the daemon's reason.
func TestAccessApproveRefusesAChoiceThatDoesntApply(t *testing.T) {
	d := startAccessDaemon(t)
	agents := d.ask(t, "AGENTS.md", "Chrome on Android")
	n := fmt.Sprint(agents.Number)
	want := fmt.Sprintf(`request %d for AGENTS.md asks because it matches "AGENTS.md" in files.ask, which "outside" doesn't lift: it takes file, folder or ask`, agents.Number)
	if out, err := runOutput(t, t.Context(), "access", "approve", "--always", "outside", n); err == nil || err.Error() != want || out != "" {
		t.Errorf("access approve --always outside %s = %q, %v; want the error %q", n, out, err, want)
	}
}

// shit wait returns with a request and the commands that answer it, and shit threads gives one made
// while the agent was busy; each prints a request once.
func TestWaitAndThreadsPrintARequestOnce(t *testing.T) {
	d := startAccessDaemon(t)
	ctx := t.Context()
	agents := d.ask(t, "AGENTS.md", "Chrome on Android")
	out, err := runOutput(t, ctx, "wait", d.review)
	shit := cmdline.Self()
	head := fmt.Sprintf("1 file waiting for the user's approval on %s; ask the user about the file below, then run `%s wait %s` again\n", d.review, shit, d.review) +
		fmt.Sprintf("Files a paired browser asked to open in review %s, which wait for the user's approval:\n", d.review) +
		"Request 1: \"AGENTS.md\", which asks because its name or a folder on its path matches the files.ask pattern \"AGENTS.md\".\n" +
		"  Approval link: " + agents.URL + "\n"
	if err != nil || !strings.HasPrefix(out, head) || !strings.Contains(out, "`"+shit+" access approve --always ask 1` also removes \"AGENTS.md\" from files.ask") {
		t.Errorf("wait = %q, %v; want it to start %q and give the commands", out, err, head)
	}
	if out, err := runOutput(t, ctx, "threads", d.review); err != nil || strings.Contains(out, "Request 1") {
		t.Errorf("threads after the wait = %q, %v; want no request again", out, err)
	}
	d.ask(t, ".env", "Chrome on Android")
	if out, err := runOutput(t, ctx, "threads", d.review); err != nil || !strings.Contains(out, "Request 2: \".env\"") || !strings.Contains(out, "A comment never approves a file") {
		t.Errorf("threads = %q, %v; want request 2 and what to do", out, err)
	}
}

func TestAccessRefusesAnUnknownOrEndedRequest(t *testing.T) {
	d := startAccessDaemon(t)
	ctx := t.Context()
	agents := d.ask(t, "AGENTS.md", "Chrome on Android")
	if _, err := runOutput(t, ctx, "access", "deny", fmt.Sprint(agents.Number)); err != nil {
		t.Fatal(err)
	}
	env := d.ask(t, ".env", "Chrome on Android")
	d.clock.advance(reviews.AccessLifetime)

	unknown := "no access request has the number 99: `" + cmdline.Self() + " access` lists the waiting ones"
	for _, c := range []struct {
		args []string
		want string
	}{
		{[]string{"access", "approve", "99"}, unknown},
		{[]string{"access", "deny", "99"}, unknown},
		{[]string{"access", "approve", fmt.Sprint(agents.Number)}, fmt.Sprintf("request %d for AGENTS.md was denied already", agents.Number)},
		{[]string{"access", "approve", fmt.Sprint(env.Number)}, fmt.Sprintf("request %d for .env expired", env.Number)},
		{[]string{"access", "deny", fmt.Sprint(env.Number)}, fmt.Sprintf("request %d for .env expired", env.Number)},
	} {
		if out, err := runOutput(t, ctx, c.args...); err == nil || err.Error() != c.want || out != "" {
			t.Errorf("%s = %q, %v; want the error %q", strings.Join(c.args, " "), out, err, c.want)
		}
	}
}

func TestAccessUsageErrors(t *testing.T) {
	// A usage error that regressed reaches this daemon, and not the owner's.
	setSocketEnv(t)
	for _, args := range [][]string{
		{"access", "x"},
		{"access", "--json", "x"},
		{"access", "approve"},
		{"access", "approve", "x"},
		{"access", "approve", "0"},
		{"access", "approve", "--always", "never", "1"},
		{"access", "deny", "1", "2"},
	} {
		t.Run(strings.Join(args, " "), func(t *testing.T) {
			var u usageError
			if _, err := runOutput(t, context.Background(), args...); !errors.As(err, &u) {
				t.Errorf("run(%q) = %v, want a usage error", args, err)
			}
		})
	}
}

// The agent reads in the help that only the owner approves a request.
func TestAccessHelpSaysOnlyTheOwnerApproves(t *testing.T) {
	for _, args := range [][]string{{"help", "access"}, {"help", "access", "approve"}} {
		var out bytes.Buffer
		if err := run(context.Background(), &out, args); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), "owner's word") || !strings.Contains(out.String(), "comment") {
			t.Errorf("%s = %q, want it to say only the owner's word approves, never a comment's", strings.Join(args, " "), out.String())
		}
	}
}
