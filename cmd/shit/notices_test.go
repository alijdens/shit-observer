package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/config"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/version"
)

// testChannel is a fake channel whose SHA256SUMS lists shit at a version for this machine, once the test
// opens it.
type testChannel struct {
	url      string
	requests atomic.Int32
	open     func()
}

// newTestChannel serves latest, or fails with a 500 when latest is empty, once open is called, and is
// the channel of this test's daemons, which run as 0.7.2, as this test's CLI does.
func newTestChannel(t *testing.T, latest string) *testChannel {
	t.Helper()
	opened := make(chan struct{})
	var once sync.Once
	c := &testChannel{open: func() { once.Do(func() { close(opened) }) }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c.requests.Add(1)
		select {
		case <-opened:
		case <-r.Context().Done():
			return
		}
		if latest == "" || r.URL.Path != "/latest/download/SHA256SUMS" {
			http.Error(w, "down", http.StatusInternalServerError)
			return
		}
		fmt.Fprintf(w, "%x  shit-%s-%s-%s.tar.gz\n", sha256.Sum256(nil), latest, runtime.GOOS, runtime.GOARCH)
	}))
	t.Cleanup(srv.Close)
	t.Cleanup(c.open)
	c.url = srv.URL
	t.Setenv("SHIT_TEST_VERSION", "0.7.2")
	t.Setenv("SHIT_TEST_CHANNEL", c.url)
	setBuild(t, "0.7.2", "")
	channel := version.Channel
	version.Channel = c.url
	t.Cleanup(func() { version.Channel = channel })
	return c
}

// checked waits until the daemon on the default socket, which writes log, logs that it checked its
// channel, and returns what it found.
func checked(t *testing.T, log *daemonLog) api.UpdateStatus {
	t.Helper()
	log.waitFor(t, "for a newer shit")
	c, err := socket.NewClient(socket.Path())
	if err != nil {
		t.Fatal(err)
	}
	v, err := c.GetVersionWithResponse(context.Background())
	if err != nil || v.JSON200 == nil || v.JSON200.Update == nil || v.JSON200.Update.Checked == nil {
		t.Fatalf("the daemon's version after its check = %v, %v; want when it checked", v, err)
	}
	return *v.JSON200.Update
}

// runCommand runs this test's shit as a command of its own, with env added, and returns its stdout and
// stderr.
func runCommand(t *testing.T, env []string, args ...string) (stdout, stderr string) {
	t.Helper()
	cmd := exec.Command(os.Args[0], args...)
	cmd.Env = append(append(os.Environ(), "SHIT_TEST_MAIN=1"), env...)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	if err := cmd.Run(); err != nil {
		t.Fatalf("shit %s: %v\n%s", strings.Join(args, " "), err, errOut.String())
	}
	return out.String(), errOut.String()
}

// The daemon checks its channel when it starts, `shit version` and `shit config` say what it found, and
// a daemon that starts again knows it at once.
func TestDaemonChecksForANewerVersion(t *testing.T) {
	setSocketEnv(t)
	ch := newTestChannel(t, "0.8.0")
	ch.open()
	_, log := startDaemonRunLog(t, nil)
	if u := checked(t, log); u.Latest == nil || *u.Latest != "0.8.0" || !u.Newer || !u.Breaking || u.Channel != ch.url {
		t.Fatalf("the daemon's check = %+v, want 0.8.0, newer and breaking, from %s", u, ch.url)
	}
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"version"}); err != nil {
		t.Fatal(err)
	}
	if want := "daemon 0.7.2\nlatest 0.8.0 (breaking), run `shit update`\n"; !strings.HasSuffix(out.String(), want) {
		t.Errorf("shit version = %q, want it to end with %q", out.String(), want)
	}
	out.Reset()
	if err := run(context.Background(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	if want := "update       " + ch.url + ", checked "; !strings.Contains(out.String(), want) || !strings.Contains(out.String(), ", latest 0.8.0\n") {
		t.Errorf("shit config = %q, want the line %q... with latest 0.8.0", out.String(), want)
	}

	if err := run(context.Background(), &out, []string{"daemon", "stop"}); err != nil {
		t.Fatal(err)
	}
	startDaemonRun(t, nil)
	out.Reset()
	if err := run(context.Background(), &out, []string{"version"}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "latest 0.8.0") || ch.requests.Load() != 1 {
		t.Errorf("shit version after a restart = %q with %d requests to the channel, want latest 0.8.0 with one", out.String(), ch.requests.Load())
	}
}

// A failed check is no error: the daemon runs, and says when it checked.
func TestDaemonCheckFails(t *testing.T) {
	setSocketEnv(t)
	newTestChannel(t, "").open()
	_, log := startDaemonRunLog(t, nil)
	if u := checked(t, log); u.Latest != nil || u.Newer {
		t.Errorf("the daemon's failed check = %+v, want no version", u)
	}
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"version"}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(out.String(), "latest") {
		t.Errorf("shit version = %q, want no latest version", out.String())
	}
}

// update.check = false turns the daemon's check off, which `shit config` says.
func TestUpdateCheckOff(t *testing.T) {
	env := setSocketEnv(t)
	ch := newTestChannel(t, "0.8.0")
	cfg := config.Config{Update: config.Update{Check: false}}
	if c := updateChecker(cfg); c != nil {
		t.Errorf("updateChecker with update.check = false = %v, want none", c)
	}
	cfg.Update.Check = true
	if c := updateChecker(cfg); c == nil {
		t.Error("updateChecker with update.check = true = nil, want a checker")
	}

	writeConfig(t, env, "port = 0\n[update]\ncheck = false\n")
	startDaemonRun(t, nil)
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	if want := "update       " + ch.url + ", off (update.check = false)\n"; !strings.Contains(out.String(), want) {
		t.Errorf("shit config = %q, want the line %q", out.String(), want)
	}
}

// A local build doesn't check, which `shit config` says.
func TestLocalBuildDoesntCheck(t *testing.T) {
	setSocketEnv(t)
	setBuild(t, "0.7.2+5.gabc123def456", "")
	channel := version.Channel
	version.Channel = ""
	t.Cleanup(func() { version.Channel = channel })
	if c := updateChecker(config.Config{Update: config.Update{Check: true}}); c != nil {
		t.Errorf("updateChecker of a local build = %v, want none", c)
	}
	t.Setenv("SHIT_TEST_VERSION", version.Version)
	startDaemonRun(t, nil)
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	if want := "update       none, this shit was built locally\n"; !strings.Contains(out.String(), want) {
		t.Errorf("shit config = %q, want the line %q", out.String(), want)
	}
}

// The agent's `shit wait` notices a newer version once.
func TestWaitNoticesANewerVersionOnce(t *testing.T) {
	ch := newTestChannel(t, "0.8.0")
	// Found once the agent connection is registered, so registering notices nothing.
	e := pair(t, setSocketEnv(t))
	url, log := startDaemonRunLog(t, nil)
	handle, v := sharedAndFollowed(t, e, url, api.AgentInfo{})
	ch.open()
	checked(t, log)

	v.command("CreateThread", &appv1.CreateThreadRequest{Review: handle, Text: "Why Redis?", Anchor: &appv1.Anchor{Version: 1, Start: 12, End: 17, Quote: "Redis"}})

	want := "Notice: " + agents.UpdateNotice("0.8.0", "0.7.2", true, true) + "\n"
	// The comment stays unread, so each wait returns at once.
	if stdout, _ := runCommand(t, nil, "wait", handle); !strings.HasSuffix(stdout, want) {
		t.Errorf("shit wait = %q, want it to end with %q", stdout, want)
	}
	if stdout, _ := runCommand(t, nil, "wait", handle); strings.Contains(stdout, "Notice") {
		t.Errorf("shit wait again = %q, want no notice", stdout)
	}
}

// A command run on a terminal tells the owner of a newer version once a day, and never when its stderr
// isn't a terminal.
func TestOwnerHearsOfANewerVersionOnTheTerminal(t *testing.T) {
	setSocketEnv(t)
	newTestChannel(t, "0.8.0").open()
	_, log := startDaemonRunLog(t, nil)
	checked(t, log)
	want := "shit 0.8.0 is available (you run 0.7.2), a breaking release: run `shit update`\n"
	if _, stderr := runCommand(t, nil, "config"); stderr != "" {
		t.Errorf("shit config without a terminal printed %q on stderr, want nothing", stderr)
	}
	terminal := []string{"SHIT_TEST_TERMINAL=1"}
	if _, stderr := runCommand(t, terminal, "version"); stderr != "" {
		t.Errorf("shit version printed %q on stderr, want nothing: it says it on stdout", stderr)
	}
	if _, stderr := runCommand(t, terminal, "config"); stderr != want {
		t.Errorf("shit config on a terminal printed %q on stderr, want %q", stderr, want)
	}
	if _, stderr := runCommand(t, terminal, "config"); stderr != "" {
		t.Errorf("shit config on a terminal again printed %q on stderr, want nothing within the day", stderr)
	}
}
