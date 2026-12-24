package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/integrations"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/version"
)

var sharedAs = regexp.MustCompile(`as review (\S+)\.`)

// mcpShared runs a daemon whose agent connections have grace to attach again, starts `shit mcp` as a
// harness does, in the working directory or, withDir, elsewhere and told the working directory with
// --dir, shares spec.md through it and has a paired browser follow the review.
func mcpShared(t *testing.T, grace string, withDir bool) (mcpCmd *exec.Cmd, session *mcp.ClientSession, review string, v viewer) {
	t.Helper()
	e := pair(t, setSocketEnv(t))
	// A daemon the server starts logs there.
	t.Setenv("XDG_STATE_HOME", sockettest.TempDir(t))
	url := startDaemonRun(t, []string{"SHIT_AGENT_GRACE=" + grace})
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "spec.md"), []byte("# Spec\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if withDir {
		mcpCmd, session = startMCP(t, t.TempDir(), nil, "--dir", work)
	} else {
		mcpCmd, session = startMCP(t, work, nil)
	}
	review, _ = share(t, session)
	labelS1(t, socket.Path(), review)
	return mcpCmd, session, review, follow(t, e, url, review)
}

// labelS1 labels the review with the session S1 through the daemon at sock, as a plugin's hook does
// after a share, so the Stop hook tells whether it ended (sessionReviewEnded).
func labelS1(t *testing.T, sock, review string) {
	t.Helper()
	c, err := socket.NewClient(sock)
	if err != nil {
		t.Fatal(err)
	}
	res, err := c.LabelReviewWithResponse(context.Background(), review, api.SessionLabel{SessionLabel: "S1"})
	if err != nil || res.StatusCode() != 204 {
		t.Fatalf("labelling %s = %v, %v", review, res, err)
	}
}

// startMCP starts `shit mcp args...` in dir as a harness does, with env added to the test's.
func startMCP(t *testing.T, dir string, env []string, args ...string) (*exec.Cmd, *mcp.ClientSession) {
	t.Helper()
	return startMCPClient(t, mcp.NewClient(&mcp.Implementation{Name: "test"}, nil), dir, env, args...)
}

// startMCPClient is startMCP, connected through client.
func startMCPClient(t *testing.T, client *mcp.Client, dir string, env []string, args ...string) (*exec.Cmd, *mcp.ClientSession) {
	t.Helper()
	cmd := exec.Command(os.Args[0], append([]string{"mcp"}, args...)...)
	cmd.Dir = dir
	cmd.Env = append(append(os.Environ(), env...), "SHIT_TEST_MAIN=1")
	session, err := client.Connect(context.Background(), &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { session.Close() })
	return cmd, session
}

// share shares spec.md through session, and returns the review's handle and the tool's result.
func share(t *testing.T, session *mcp.ClientSession) (review, result string) {
	t.Helper()
	res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: "share_doc", Arguments: map[string]any{"path": "spec.md"}})
	if err != nil {
		t.Fatal(err)
	}
	out := res.Content[0].(*mcp.TextContent).Text
	m := sharedAs.FindStringSubmatch(out)
	if res.IsError || m == nil {
		t.Fatalf("share_doc = %q, want the review's handle", out)
	}
	return m[1], out
}

// The agent's name an integration gives the server is the name of the reviews it shares, made fit to
// show, which the browsers following them get.
func TestMCPAgentNameReachesTheReview(t *testing.T) {
	e := pair(t, setSocketEnv(t))
	t.Setenv("XDG_STATE_HOME", sockettest.TempDir(t))
	url := startDaemonRun(t, nil)
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "spec.md"), []byte("# Spec\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, session := startMCP(t, work, nil, "--agent-name", " Claude\n")
	review, _ := share(t, session)
	if _, snap := followSnapshot(t, e, url, review); snap.GetAgentName() != "Claude" {
		t.Errorf("the review's agent name = %q, want %q", snap.GetAgentName(), "Claude")
	}
}

// A server without --dir, started elsewhere as Antigravity starts it in its plugin's directory, shares from
// the project the client lists as its root; one given --dir shares from there whatever the roots say.
func TestMCPSharesFromTheClientsRootsWithoutDir(t *testing.T) {
	e := pair(t, setSocketEnv(t))
	url := startDaemonRun(t, nil)
	dirs := map[string]string{}
	for _, name := range []string{"project", "plugin"} {
		d, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "spec.md"), []byte("# "+name+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
		dirs[name] = d
	}
	for _, tt := range []struct {
		name string
		args []string
		want string
	}{
		{name: "without --dir", want: "project"},
		{name: "with --dir", args: []string{"--dir", dirs["plugin"]}, want: "plugin"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			client := mcp.NewClient(&mcp.Implementation{Name: "test"}, nil)
			client.AddRoots(&mcp.Root{URI: "file://" + dirs["project"]})
			_, session := startMCPClient(t, client, dirs["plugin"], nil, tt.args...)
			review, _ := share(t, session)
			if _, snap := followSnapshot(t, e, url, review); string(snap.GetDoc().GetContent()) != "# "+tt.want+"\n" {
				t.Errorf("the shared doc = %q, want the %s's spec.md", snap.GetDoc().GetContent(), tt.want)
			}
		})
	}
}

// A server told --session-meta labels a share with that key of the call's _meta, by which the Stop hook
// of that session finds the review.
func TestMCPSessionMetaLabelsTheReview(t *testing.T) {
	pair(t, setSocketEnv(t))
	startDaemonRun(t, nil)
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "spec.md"), []byte("# Spec\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, session := startMCP(t, work, nil, "--session-meta", "example.com/session")
	res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Meta: mcp.Meta{"example.com/session": "S7"}, Name: "share_doc", Arguments: map[string]any{"path": "spec.md"}})
	if err != nil {
		t.Fatal(err)
	}
	m := sharedAs.FindStringSubmatch(res.Content[0].(*mcp.TextContent).Text)
	if res.IsError || m == nil {
		t.Fatalf("share_doc = %v, %v; want the review's handle", res, err)
	}
	if got := runStopHook(t, `{"session_id":"S7","stop_hook_active":false}`); !strings.Contains(got, "spec.md (review "+m[1]+")") {
		t.Errorf("the Stop hook of S7 printed %q, want a reminder of %s", got, m[1])
	}
}

// A server told --wake-command runs it, for the session of the call that shared, when the review has
// something for the agent.
func TestMCPWakeCommandRunsWhenACommentArrives(t *testing.T) {
	e := pair(t, setSocketEnv(t))
	url := startDaemonRun(t, nil)
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "spec.md"), []byte("# Spec\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	woken := filepath.Join(t.TempDir(), "woken")
	command, err := json.Marshal([]string{"sh", "-c", `echo "$1" > "$0.part" && mv "$0.part" "$0"`, woken, "{session}: {notice}"})
	if err != nil {
		t.Fatal(err)
	}
	_, session := startMCP(t, work, nil, "--session-meta", "example.com/session", "--wake-command", string(command))
	res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Meta: mcp.Meta{"example.com/session": "S7"}, Name: "share_doc", Arguments: map[string]any{"path": "spec.md"}})
	if err != nil {
		t.Fatal(err)
	}
	m := sharedAs.FindStringSubmatch(res.Content[0].(*mcp.TextContent).Text)
	if res.IsError || m == nil {
		t.Fatalf("share_doc = %v; want the review's handle", res)
	}
	c, err := socket.NewClient(socket.Path())
	if err != nil {
		t.Fatal(err)
	}
	// Else its event may reach the browser while it subscribes.
	for deadline := time.Now().Add(waitTimeout); ; time.Sleep(10 * time.Millisecond) {
		res, err := c.ListSessionReviewsWithResponse(context.Background(), "S7")
		if err != nil || res.JSON200 == nil || len(res.JSON200.Reviews) != 1 {
			t.Fatalf("the reviews of S7 = %v, %v; want the one shared", res, err)
		}
		if res.JSON200.Reviews[0].Listening {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the server doesn't wait on the review")
		}
	}
	v := follow(t, e, url, m[1])
	v.command("CreateThread", &appv1.CreateThreadRequest{Review: m[1], Text: "Why?", Anchor: &appv1.Anchor{Version: 1, Start: 2, End: 6, Quote: "Spec"}})
	for deadline := time.Now().Add(waitTimeout); ; time.Sleep(10 * time.Millisecond) {
		got, err := os.ReadFile(woken)
		if want := "S7: Automatic notice from S.H.I.T., not typed by the user: review " + m[1] + " has new comments. Read them with S.H.I.T.'s list_threads tool.\n"; err == nil && string(got) != want {
			t.Fatalf("the wake command ran with %q, want %q", got, want)
		}
		if err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the wake command didn't run")
		}
	}
}

func TestMCPWakeCommandUsageErrors(t *testing.T) {
	// Else it's the restart warning (TestDeclaredUsageErrorInHarness).
	t.Setenv(integrations.HarnessEnv, "")
	const array, session, notice = "--wake-command takes a JSON array of strings", "--wake-command has no {session}", "--wake-command has no {notice}"
	for _, tc := range []struct{ command, want string }{
		{"", array},
		{"wake {session} {notice}", array},
		{`{"wake":"{session} {notice}"}`, array},
		{`["wake","{session}","{notice}",1]`, array},
		{`["wake","{session}","{notice}",null]`, array},
		{`["wake","{session}","{notice}"] x`, array},
		{`[]`, session},
		{`null`, session},
		{`["wake","{notice}"]`, session},
		{`["wake","{session}"]`, notice},
	} {
		err := run(context.Background(), io.Discard, []string{"mcp", "--session-meta", "example.com/session", "--wake-command", tc.command})
		if u := (usageError{}); !errors.As(err, &u) || !strings.HasPrefix(err.Error(), tc.want) {
			t.Errorf("--wake-command %s = %v, want a usage error starting with %q", tc.command, err, tc.want)
		}
	}
	err := run(context.Background(), io.Discard, []string{"mcp", "--wake-command", `["wake","{session}","{notice}"]`})
	if u := (usageError{}); !errors.As(err, &u) || !strings.HasPrefix(err.Error(), "--wake-command needs --session-meta") {
		t.Errorf("--wake-command without --session-meta = %v, want a usage error", err)
	}
}

// A plugin's server is warned on its tool results about its version. A newer shit's daemon that took the
// socket since keeps running: the server reaches it, and is warned about that one's version.
func TestMCPServerOfAPlugin(t *testing.T) {
	setSocketEnv(t)
	file, _ := devConfig(t)
	grace := "SHIT_AGENT_GRACE=1h"
	sock, _, _ := startDaemonRunConfig(t, []string{grace}, file)
	// A daemon run by hand, which the server never starts, so only the test starts the next one.
	t.Setenv("SHIT_DAEMON", sock)
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "spec.md"), []byte("# Spec\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, session := startMCP(t, work, nil, "--plugin-version", "0.0.1", "--harness", "claude-code")
	// The daemon and the server run this executable, as another daemon's plugin does.
	command := cmdline.For(sock, cmdline.Executable())
	warning := func(daemon string) string {
		return "Warning: the S.H.I.T. plugin in this session is from 0.0.1 and `shit` is " + daemon +
			": restart the session, or run `" + command + " setup claude-code` if that doesn't fix it"
	}

	review, shared := share(t, session)
	if !strings.Contains(shared, warning(version.Version)) {
		t.Errorf("share_doc = %q, want the warning about %s", shared, version.Version)
	}
	if want := "start `" + command + " wait " + review + "` as a background command"; !strings.Contains(shared, want) {
		t.Errorf("share_doc = %q, want it to say %q", shared, want)
	}

	ctx := context.Background()
	if err := run(ctx, io.Discard, []string{"daemon", "stop"}); err != nil {
		t.Fatal(err)
	}
	startDaemonRunConfig(t, []string{grace, "SHIT_TEST_VERSION=2.0.0"}, file)
	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "list_threads", Arguments: map[string]any{"review": review}})
	if err != nil || res.IsError {
		t.Fatalf("list_threads with a daemon of another version = %v, %v", res, err)
	}
	if out := res.Content[0].(*mcp.TextContent).Text; !strings.Contains(out, warning("2.0.0")) {
		t.Errorf("list_threads = %q, want the warning about 2.0.0", out)
	}
	if v, running, err := daemonclient.Status(ctx, sock); err != nil || !running || v.Version != "2.0.0" {
		t.Errorf("daemon status = %q, %v, %v; want 2.0.0 still running", v.Version, running, err)
	}
}

// A server whose SHIT_DAEMON daemon doesn't run serves all the same, its tool calls saying how to start
// that daemon, and connects at the first one once it runs: the review it shares is its connection's,
// which its exit ends.
func TestMCPServerStartsWithoutItsDaemon(t *testing.T) {
	setSocketEnv(t)
	file, dataDir := devConfig(t)
	sock := filepath.Join(dataDir, "daemon.sock")
	t.Setenv("SHIT_DAEMON", sock)
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "spec.md"), []byte("# Spec\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_, session := startMCP(t, work, nil)
	ctx := context.Background()
	tools, err := session.ListTools(ctx, nil)
	if err != nil || len(tools.Tools) == 0 {
		t.Fatalf("tools = %v, %v; want the server's tools", tools, err)
	}

	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "share_doc", Arguments: map[string]any{"path": "spec.md"}})
	if err != nil {
		t.Fatal(err)
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	out := res.Content[0].(*mcp.TextContent).Text
	for _, part := range []string{sock, "started by hand", "`" + exe + " daemon run --config <its config file>`", "call this tool again once it runs"} {
		if !res.IsError || !strings.Contains(out, part) {
			t.Errorf("share_doc with no daemon = %q (error %v), want an error with %q", out, res.IsError, part)
		}
	}

	if got, _, _ := startDaemonRunConfig(t, []string{"SHIT_AGENT_GRACE=1h"}, file); got != sock {
		t.Fatalf("the daemon listens on %s, want %s", got, sock)
	}
	review, _ := share(t, session)
	labelS1(t, sock, review)
	if sessionReviewEnded(t, review) {
		t.Fatal("the review ended before the server exited")
	}
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	if !sessionReviewEnded(t, review) {
		t.Fatal("the review is open after the server exited, want it ended")
	}
}

// The server's reconnect starts the default daemon when none answers, as connect does.
func TestConnectAnyStartsTheDefaultDaemon(t *testing.T) {
	setSocketEnv(t)
	t.Setenv("SHIT_TEST_MAIN", "1")
	t.Setenv("XDG_STATE_HOME", sockettest.TempDir(t))
	ctx := context.Background()
	t.Cleanup(func() { run(ctx, io.Discard, []string{"daemon", "stop"}) })
	if _, err := connectAny(ctx); err != nil {
		t.Fatal(err)
	}
	if _, running, err := daemonclient.Status(ctx, socket.Path()); err != nil || !running {
		t.Errorf("daemon running = %v, %v; want the one connectAny started", running, err)
	}
}

// The server's reconnect keeps the default daemon a newer shit started, which connect would replace.
func TestConnectAnyKeepsTheDefaultDaemonOfAnotherVersion(t *testing.T) {
	setSocketEnv(t)
	// A daemon started in its place would be this binary's, logging there.
	t.Setenv("SHIT_TEST_MAIN", "1")
	t.Setenv("XDG_STATE_HOME", sockettest.TempDir(t))
	startDaemonRun(t, []string{"SHIT_TEST_VERSION=2.0.0"})
	ctx := context.Background()
	t.Cleanup(func() { run(ctx, io.Discard, []string{"daemon", "stop"}) })
	if _, err := connectAny(ctx); err != nil {
		t.Fatal(err)
	}
	if v, running, err := daemonclient.Status(ctx, socket.Path()); err != nil || !running || v.Version != "2.0.0" {
		t.Errorf("daemon status = %q, %v, %v; want 2.0.0 still running", v.Version, running, err)
	}
}

// The server ends its reviews as it exits, with no grace period, when the harness closes its stdin. A
// resumed session's `shit wait` on one connects it again.
func TestMCPServerExitEndsItsReviews(t *testing.T) {
	_, session, review, v := mcpShared(t, "1h", false)
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	v.event(&appv1.ReviewEnded{}, waitTimeout)

	startWait(t, review)
	v.event(&appv1.ReviewConnected{}, waitTimeout)
	v.listening(true, waitTimeout)
}

// sessionReviewEnded tells whether S1's review ended, as the Stop hook lists the session's reviews that
// haven't.
func sessionReviewEnded(t *testing.T, review string) bool {
	t.Helper()
	return !strings.Contains(runStopHook(t, `{"session_id":"S1","stop_hook_active":false}`), review)
}

// A daemon that stops doesn't end the server's reviews: the server starts the next one itself,
// which knows its connection from the reviews it
// stored, and ends them when it exits. The ended review takes every operation, and the first connects
// it again.
func TestMCPServerKeepsItsReviewsAcrossDaemonRestarts(t *testing.T) {
	_, session, review, _ := mcpShared(t, "1h", false)
	ctx := context.Background()
	if err := run(ctx, io.Discard, []string{"daemon", "stop"}); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := run(context.Background(), io.Discard, []string{"daemon", "stop"}); err != nil {
			t.Errorf("daemon stop: %v", err)
		}
	})
	// Nothing but the server starts a daemon before it answers.
	for deadline := time.Now().Add(waitTimeout); ; time.Sleep(10 * time.Millisecond) {
		if _, running, err := daemonclient.Status(ctx, socket.Path()); err == nil && running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the server didn't start a daemon")
		}
	}
	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "list_threads", Arguments: map[string]any{"review": review}})
	if err != nil || res.IsError {
		t.Fatalf("list_threads after the restart = %v, %v", res, err)
	}
	if sessionReviewEnded(t, review) {
		t.Fatal("the review ended with the daemon")
	}
	if err := session.Close(); err != nil {
		t.Fatal(err)
	}
	if !sessionReviewEnded(t, review) {
		t.Fatal("the review is open after the server exited, want it ended")
	}
	if err := run(ctx, io.Discard, []string{"threads", review}); err != nil {
		t.Fatalf("threads of the ended review = %v", err)
	}
	if sessionReviewEnded(t, review) {
		t.Error("the review is ended after threads read it, want it connected again")
	}
	if err := run(ctx, io.Discard, []string{"finish", review}); err != nil {
		t.Fatalf("finish = %v", err)
	}
}

// A server that crashed ends its reviews once the grace period passes without it attaching again.
func TestMCPServerCrashEndsItsReviews(t *testing.T) {
	cmd, _, _, v := mcpShared(t, "50ms", true)
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	v.event(&appv1.ReviewEnded{}, waitTimeout)
}
