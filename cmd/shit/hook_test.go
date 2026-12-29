package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/alijdens/shit-observer/internal/api"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/version"
)

// runStopHook runs `shit hook claude-code stop` as Claude Code does, with input on stdin, and returns
// what it printed.
func runStopHook(t *testing.T, input string) string {
	t.Helper()
	return runClaudeCodeHook(t, "stop", input)
}

// runClaudeCodeHook runs `shit hook claude-code <hook>` as Claude Code does, with input on stdin, and
// returns what it printed.
func runClaudeCodeHook(t *testing.T, hook, input string) string {
	t.Helper()
	cmd := exec.Command(os.Args[0], "hook", "claude-code", hook)
	cmd.Env = append(os.Environ(), "SHIT_TEST_MAIN=1")
	cmd.Stdin = strings.NewReader(input)
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		t.Fatalf("shit hook claude-code %s: %v: %s", hook, err, stderr.String())
	}
	return stdout.String()
}

// postShareInput is Claude Code's input to the post-share hook of session after a share_doc call that
// returned result, as recorded with 2.1.346 (integrations/claudecode/testdata).
func postShareInput(t *testing.T, session, result string) string {
	t.Helper()
	b, err := json.Marshal(map[string]any{
		"session_id": session, "hook_event_name": "PostToolUse", "tool_name": "mcp__plugin_shit_shit__share_doc",
		"tool_input": map[string]string{"path": "spec.md"}, "tool_response": []map[string]string{{"type": "text", "text": result}},
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// The plugin's server knows no session, and its post-share hook labels each review with the session
// Claude Code gives the hook. So after /clear, a share through the same server is the new session's,
// which that session's Stop hook finds, and the review shared before stays the old session's.
func TestPostShareLabelsWithTheNewSession(t *testing.T) {
	pair(t, setSocketEnv(t))
	startDaemonRun(t, nil)
	work := skewWorkDir(t)
	server := pluginMCP(t, pluginFiles(t))
	var args []string
	for _, a := range server.Args[1:] {
		args = append(args, fill(a, map[string]string{"dir": work}))
	}
	_, session := startMCP(t, t.TempDir(), server.Env, args...)

	reminds := func(session string) string {
		return runStopHook(t, `{"session_id":"`+session+`","stop_hook_active":false}`)
	}
	before, result := share(t, session)
	if got := runClaudeCodeHook(t, "post-share", postShareInput(t, "S1", result)); got != "" {
		t.Errorf("the post-share hook printed %q, want nothing", got)
	}
	if got := reminds("S1"); !strings.Contains(got, "spec.md (review "+before+")") {
		t.Errorf("the Stop hook of S1 printed %q, want a reminder of %s", got, before)
	}

	// /clear: the same server, a new session.
	after, result := share(t, session)
	runClaudeCodeHook(t, "post-share", postShareInput(t, "S2", result))
	if got := reminds("S2"); !strings.Contains(got, "spec.md (review "+after+")") || strings.Contains(got, before) {
		t.Errorf("the Stop hook of S2 printed %q, want a reminder of %s alone", got, after)
	}
	if got := reminds("S1"); !strings.Contains(got, "spec.md (review "+before+")") || strings.Contains(got, after) {
		t.Errorf("the Stop hook of S1 printed %q, want a reminder of %s alone", got, before)
	}
}

// The agent of a plugin of another version is warned by `shit wait`, and reminded by the Stop hook of
// its review while no `shit wait` runs on it.
func TestWaitWarnsAndTheStopHookReminds(t *testing.T) {
	old, harness, session := "0.0.1", "claude-code", "S1"
	handle, v := followedFor(t, api.AgentInfo{PluginVersion: &old, Harness: &harness, Session: &session})
	stop := `{"session_id":"S1","stop_hook_active":false}`

	var reminder struct {
		HookSpecificOutput struct{ AdditionalContext string }
	}
	printed := runStopHook(t, stop)
	if err := json.Unmarshal([]byte(printed), &reminder); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(reminder.HookSpecificOutput.AdditionalContext, "spec.md (review "+handle+")") {
		t.Errorf("the Stop hook printed %q, want a reminder of %s", printed, handle)
	}

	wait, out, _ := startWait(t, handle)
	v.listening(true, waitTimeout)
	if got := runStopHook(t, stop); got != "" {
		t.Errorf("the Stop hook printed %q while shit wait runs, want nothing", got)
	}

	v.command("CreateThread", &appv1.CreateThreadRequest{Review: handle, Text: "Why Redis?", Anchor: &appv1.Anchor{Version: 1, Start: 12, End: 17, Quote: "Redis"}})
	if err := wait.Wait(); err != nil {
		t.Fatalf("shit wait exited with %v, want 0", err)
	}
	want := "Warning: the S.H.I.T. plugin in this session is from 0.0.1 and `shit` is " + version.Version +
		": restart the session, or run `shit setup claude-code` if that doesn't fix it\n"
	if !strings.HasSuffix(out.String(), want) {
		t.Errorf("shit wait printed %q, want it to end with %q", out.String(), want)
	}
}

// A hook this shit doesn't have, as an older plugin's in a session that hasn't restarted may run, fails
// with the restart warning, and not with a usage error's exit status 2, which Claude Code takes for a
// hook's decision.
func TestHookItCantServe(t *testing.T) {
	setSocketEnv(t)
	anyHarness := "the S.H.I.T. plugin in this session is from another version than `shit`, " + version.Version +
		": restart the session, or run `shit setup` for your harness if that doesn't fix it"
	claudeCode := strings.Replace(anyHarness, "`shit setup` for your harness", "`shit setup claude-code`", 1)
	for _, tt := range []struct {
		args []string
		want string
	}{
		{[]string{"hook", "claude-code"}, anyHarness},
		{[]string{"hook", "claude-code", "stop", "--json"}, anyHarness},
		{[]string{"hook", "no-such-harness", "stop"}, anyHarness},
		{[]string{"hook", "claude-code", "start"}, claudeCode},
	} {
		t.Run(strings.Join(tt.args, " "), func(t *testing.T) {
			cmd := exec.Command(os.Args[0], tt.args...)
			cmd.Env = append(os.Environ(), "SHIT_TEST_MAIN=1")
			cmd.Stdin = strings.NewReader(`{"session_id":"S1","stop_hook_active":false}`)
			var stdout, stderr bytes.Buffer
			cmd.Stdout, cmd.Stderr = &stdout, &stderr
			err := cmd.Run()
			var exit *exec.ExitError
			if !errors.As(err, &exit) || exit.ExitCode() != 1 || stderr.String() != "shit: "+tt.want+"\n" || stdout.Len() > 0 {
				t.Errorf("shit %s = %v, stderr %q, stdout %q; want exit status 1 with the warning %q", strings.Join(tt.args, " "), err, stderr.String(), stdout.String(), tt.want)
			}
		})
	}
}

// A hook labels a review with its session, which its Stop hook then finds it by and the session it had
// doesn't; a review deleted meanwhile needs no label.
func TestHookLabelsAReview(t *testing.T) {
	session := "S1"
	handle, _ := followedFor(t, api.AgentInfo{Session: &session})
	ctx := context.Background()
	if err := (hookReviews{}).LabelReview(ctx, handle, "S2"); err != nil {
		t.Fatal(err)
	}
	if got := runStopHook(t, `{"session_id":"S2","stop_hook_active":false}`); !strings.Contains(got, "spec.md (review "+handle+")") {
		t.Errorf("the Stop hook of S2 printed %q, want a reminder of %s", got, handle)
	}
	if got := runStopHook(t, `{"session_id":"S1","stop_hook_active":false}`); got != "" {
		t.Errorf("the Stop hook of S1 printed %q, want nothing", got)
	}

	if err := run(ctx, io.Discard, []string{"finish", handle}); err != nil {
		t.Fatal(err)
	}
	if err := (hookReviews{}).LabelReview(ctx, handle, "S3"); err != nil {
		t.Errorf("labelling a deleted review = %v, want nothing done", err)
	}
}

// The daemon goes by its config when a doc outside the working directory is shared, as it is then, and the
// agent reads the doc's path as the owner sees it.
func TestShareOutsideDocOnceTheConfigOpensIt(t *testing.T) {
	setSocketEnv(t)
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	writeFile(t, filepath.Join(home, "work", "spec.md"), "# Spec")
	writeFile(t, filepath.Join(home, "other", "plan.md"), "# Plan")
	startDaemonRun(t, nil)
	c, err := socket.NewClient(socket.Path())
	if err != nil {
		t.Fatal(err)
	}
	session := "S1"
	conn := agentConnectionFor(t, c, api.AgentInfo{Session: &session})
	share := func() *api.ShareDocResponse {
		t.Helper()
		res, err := c.ShareDocWithResponse(t.Context(), api.ShareDocRequest{WorkingDir: filepath.Join(home, "work"), Path: "../other/plan.md", AgentConnection: conn})
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	if res := share(); res.JSON422 == nil || !strings.Contains(res.JSON422.Message, "files.open_outside") {
		t.Fatalf("ShareDoc with the defaults = %s %s, want a refusal naming files.open_outside", res.Status(), res.Body)
	}
	if out, err := runOutput(t, t.Context(), "config", "set", "files.open_outside", "true"); err != nil {
		t.Fatalf("config set = %q, %v", out, err)
	}
	res := share()
	if res.JSON201 == nil {
		t.Fatalf("ShareDoc with files.open_outside = %s %s, want it shared", res.Status(), res.Body)
	}
	handle := res.JSON201.Handle

	if got := runStopHook(t, `{"session_id":"S1","stop_hook_active":false}`); !strings.Contains(got, "- ~/other/plan.md (review "+handle+")") {
		t.Errorf("the Stop hook printed %q, want a reminder of ~/other/plan.md", got)
	}
	if out, err := runOutput(t, t.Context(), "threads", handle); err != nil || !strings.Contains(out, "Review "+handle+" of ~/other/plan.md has no threads.") {
		t.Errorf("threads = %q, %v; want none of ~/other/plan.md", out, err)
	}
}

// A hook ends its session's reviews: the owner sees the agent disconnected, and the session's Stop hook
// no longer finds them. Another session's stay.
func TestHookEndsASessionsReviews(t *testing.T) {
	session := "S1"
	handle, v := followedFor(t, api.AgentInfo{Session: &session})
	ctx := context.Background()
	stop := `{"session_id":"S1","stop_hook_active":false}`

	if err := (hookReviews{}).EndSessionReviews(ctx, "S2"); err != nil {
		t.Fatal(err)
	}
	if got := runStopHook(t, stop); !strings.Contains(got, "spec.md (review "+handle+")") {
		t.Errorf("the Stop hook printed %q after ending another session, want a reminder of %s", got, handle)
	}

	if err := (hookReviews{}).EndSessionReviews(ctx, session); err != nil {
		t.Fatal(err)
	}
	v.event(&appv1.ReviewEnded{}, waitTimeout)
	if got := runStopHook(t, stop); got != "" {
		t.Errorf("the Stop hook printed %q after ending its session, want nothing", got)
	}
}

// sessionEndInput is Claude Code's input to the SessionEnd hook, as recorded
// (integrations/claudecode/testdata), and the session it names.
func sessionEndInput(t *testing.T) (input, session string) {
	t.Helper()
	b, err := os.ReadFile("../../integrations/claudecode/testdata/session-end.json")
	if err != nil {
		t.Fatal(err)
	}
	var in struct {
		SessionID string `json:"session_id"`
	}
	if err := json.Unmarshal(b, &in); err != nil {
		t.Fatal(err)
	}
	return string(b), in.SessionID
}

// The plugin's SessionEnd hook disconnects the reviews of the session that ends and no other's.
func TestSessionEndHookEndsItsSessionsReviews(t *testing.T) {
	input, session := sessionEndInput(t)
	other := "S2"
	e := pair(t, setSocketEnv(t))
	url := startDaemonRun(t, nil)
	handle, v := sharedAndFollowed(t, e, url, api.AgentInfo{Session: &session})
	left, _ := sharedAndFollowed(t, e, url, api.AgentInfo{Session: &other})

	if got := runClaudeCodeHook(t, "session-end", input); got != "" {
		t.Errorf("the SessionEnd hook printed %q, want nothing", got)
	}
	v.event(&appv1.ReviewEnded{}, waitTimeout)
	if _, snapshot := followSnapshot(t, e, url, handle); !snapshot.Ended {
		t.Errorf("the ending session's review %s is still connected", handle)
	}
	if _, snapshot := followSnapshot(t, e, url, left); snapshot.Ended {
		t.Errorf("the other session's review %s is disconnected", left)
	}
}

// Claude Code cancels a SessionEnd hook after about 1.5 s, so it asks the daemon once and no more.
func TestSessionEndHookMakesOneCall(t *testing.T) {
	input, session := sessionEndInput(t)
	path := filepath.Join(sockettest.TempDir(t), "daemon.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	var requests []string
	server := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		requests = append(requests, r.Method+" "+r.URL.Path)
		w.WriteHeader(http.StatusNoContent)
	})}
	go server.Serve(listener)
	t.Cleanup(func() { server.Close() })
	t.Setenv("SHIT_DAEMON", path)

	runClaudeCodeHook(t, "session-end", input)
	mu.Lock()
	defer mu.Unlock()
	if want := []string{"POST /sessions/" + session + "/end"}; !slices.Equal(requests, want) {
		t.Errorf("the SessionEnd hook asked the daemon %q, want %q", requests, want)
	}
}

// Without a daemon running, labelling a review or ending a session's starts none and does nothing: no
// review is open.
func TestHookChangesNothingWithoutADaemon(t *testing.T) {
	setSocketEnv(t)
	input, _ := sessionEndInput(t)
	if got := runClaudeCodeHook(t, "session-end", input); got != "" {
		t.Errorf("the SessionEnd hook printed %q, want nothing", got)
	}
	if err := (hookReviews{}).LabelReview(context.Background(), "k7qm2xbd", "S1"); err != nil {
		t.Errorf("LabelReview = %v, want nothing done", err)
	}
	if err := (hookReviews{}).EndSessionReviews(context.Background(), "S1"); err != nil {
		t.Errorf("EndSessionReviews = %v, want nothing done", err)
	}
	var status bytes.Buffer
	if err := run(context.Background(), &status, []string{"daemon", "status"}); err != nil || status.String() != "not running\n" {
		t.Errorf("daemon status = %q, %v; want not running", status.String(), err)
	}
}

// Without a daemon running, the Stop hook starts none: no review is open.
func TestStopHookWithoutADaemon(t *testing.T) {
	setSocketEnv(t)
	if got := runStopHook(t, `{"session_id":"S1","stop_hook_active":false}`); got != "" {
		t.Errorf("the Stop hook printed %q, want nothing", got)
	}
	var status bytes.Buffer
	if err := run(context.Background(), &status, []string{"daemon", "status"}); err != nil || status.String() != "not running\n" {
		t.Errorf("daemon status = %q, %v; want not running", status.String(), err)
	}
}
