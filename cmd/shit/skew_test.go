package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/alijdens/shit-observer/integrations/claudecode"
	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/integrations"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/version"
)

// A running agent session keeps its plugin and its `shit mcp` across an upgrade until it restarts, so the
// calls of the previous release must keep working.
// testdata/skew holds them, a file per release named after its version, recorded
// by TestRecordSkew: the local API requests its `shit mcp` sent for each MCP tool, each hook as its
// plugin runs it, `shit mcp` as Claude Code starts it again when the server is reconnected, and the
// commands its mod runs. TestSkewReplay replays every file against this version. Only one release back
// is kept working, so a release removes the recording it makes more than one release old.

// skewDir holds the recordings.
const skewDir = "testdata/skew"

// Values that differ between a recording and its replay are recorded as placeholders: {dir} is the
// session's working directory, {session} the harness session's id, {connection} the agent connection,
// {device} the paired browser's id, {review} the review's handle, {thread} the owner's thread, {offer}
// the pairing link, {deny} and {approve} the pairing requests the owner answers and {denycode} and
// {approvecode} their codes, and {time} when a browser was paired. The replay binds {dir} and
// {session}, and the others from the output whose recorded value is the placeholder.
const (
	skewSession = "SESSION-skew"
	skewDoc     = "spec.md"
)

type skewRecording struct {
	Version string     `json:"version"`
	API     []*apiCall `json:"api"`
	Hooks   []hookCall `json:"hooks"`
	MCP     mcpCommand `json:"mcp"`
	Mod     modCalls   `json:"mod"`
}

// mcpCommand is `shit mcp` as the plugin's MCP config has Claude Code start it: the arguments after the
// shit it runs, the environment it sets, and the tools the server served.
type mcpCommand struct {
	Args  []string `json:"args"`
	Env   []string `json:"env"`
	Tools []string `json:"tools"`
}

// modCalls are the commands the mod runs while two browsers ask to pair through a link and the owner
// denies the first and approves the second from their rows: its watcher, the lines the watcher printed
// as each request came and ended, and the answers.
type modCalls struct {
	Watch   modCommand        `json:"watch"`
	Watched []json.RawMessage `json:"watched"`
	Deny    modCommand        `json:"deny"`
	Approve modCommand        `json:"approve"`
}

// modCommand is a command as the mod builds it: the arguments after the shit it runs, the environment it
// sets, and, for an answer, what it printed.
type modCommand struct {
	Args   []string `json:"args"`
	Env    []string `json:"env"`
	Stdout string   `json:"stdout,omitempty"`
}

// apiCall is a request `shit mcp` sent to the daemon and the daemon's answer, or a step of the owner's.
type apiCall struct {
	// Owner, when set, is the owner's step at this point instead of a request: "comment" opens a thread
	// on {review} in the browser.
	Owner       string          `json:"owner,omitempty"`
	Method      string          `json:"method,omitempty"`
	Path        string          `json:"path,omitempty"`
	ContentType string          `json:"content_type,omitempty"`
	Body        json.RawMessage `json:"body,omitempty"`
	// Held is set for a request the daemon still held when `shit mcp` exited, such as an attach.
	Held     bool            `json:"held,omitempty"`
	Status   int             `json:"status,omitempty"`
	Response json.RawMessage `json:"response,omitempty"`
}

// hookCall is a hook as the plugin runs it: the arguments after the shit it runs, the environment it
// sets, the harness's input and what the hook printed, while {session} has a review nothing waits on.
type hookCall struct {
	Event  string          `json:"event"`
	Args   []string        `json:"args"`
	Env    []string        `json:"env"`
	Stdin  json.RawMessage `json:"stdin"`
	Stdout json.RawMessage `json:"stdout,omitempty"`
}

// hookInputs are the harness's input to each hook event the plugin has, as Claude Code sends it, with
// {shared} for share_doc's result, as a JSON string.
var hookInputs = map[string]string{
	"PostToolUse": `{"session_id":"{session}","transcript_path":"/tmp/transcript.jsonl","cwd":"{dir}","permission_mode":"default","hook_event_name":"PostToolUse","tool_name":"mcp__plugin_shit_shit__share_doc","tool_input":{"path":"spec.md"},"tool_response":[{"type":"text","text":{shared}}],"tool_use_id":"toolu_01GicQLz2jZggJQaqGSBBmSf"}`,
	"SessionEnd":  `{"session_id":"{session}","transcript_path":"/tmp/transcript.jsonl","cwd":"{dir}","hook_event_name":"SessionEnd","reason":"other"}`,
	"Stop":        `{"session_id":"{session}","transcript_path":"/tmp/transcript.jsonl","cwd":"{dir}","permission_mode":"default","hook_event_name":"Stop","stop_hook_active":false}`,
}

// droppedMCPFlags are the flags an older plugin passes `shit mcp` that this shit no longer takes, which
// get the restart warning instead.
var droppedMCPFlags = []string{"--session-env"}

// unixClient is an HTTP client of the socket at path.
func unixClient(path string) *http.Client {
	var d net.Dialer
	return &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return d.DialContext(ctx, "unix", path)
	}}}
}

// skewWorkDir is a session's working directory with the doc it shares.
func skewWorkDir(t *testing.T) string {
	t.Helper()
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(work, skewDoc), "# Spec\n\nUse Redis.\n")
	return work
}

// pluginFiles are the files of the Claude Code plugin set up for the default daemon at this version.
func pluginFiles(t *testing.T) map[string][]byte {
	t.Helper()
	s, err := claudecode.Harness{}.NewSettings(integrations.Inputs{})
	if err != nil {
		t.Fatal(err)
	}
	files, err := claudecode.Harness{}.Files(version.Version, s)
	if err != nil {
		t.Fatal(err)
	}
	return files
}

// openSessionReview shares the doc in work, with nothing waiting on it, as the hooks are replayed with, and
// returns its handle, the {review} they are given. Its agent connection serves {session} when labelled,
// and no session otherwise.
func openSessionReview(t *testing.T, work string, labelled bool) string {
	t.Helper()
	c, err := socket.NewClient(socket.Path())
	if err != nil {
		t.Fatal(err)
	}
	var agent api.AgentInfo
	if labelled {
		session := skewSession
		agent.Session = &session
	}
	conn := agentConnectionFor(t, c, agent)
	res, err := c.ShareDocWithResponse(context.Background(), api.ShareDocRequest{WorkingDir: work, Path: skewDoc, AgentConnection: conn})
	if err != nil || res.JSON201 == nil {
		t.Fatalf("ShareDoc = %v, %v", res, err)
	}
	return res.JSON201.Handle
}

// runHookCall runs h with this test binary as the shit it runs, on the review shared in work, and returns
// what it printed.
func runHookCall(h hookCall, work, review string) ([]byte, error) {
	bound := map[string]string{"dir": work, "session": skewSession, "review": review}
	cmd := shitCommand(h.Args, h.Env, bound)
	cmd.Stdin = strings.NewReader(fill(string(h.Stdin), bound))
	return runShit(cmd)
}

// shitCommand is this test binary as the shit an integration runs, with args and env added to the test's,
// their placeholders filled from bound.
func shitCommand(args, env []string, bound map[string]string) *exec.Cmd {
	var filled []string
	for _, a := range args {
		filled = append(filled, fill(a, bound))
	}
	cmd := exec.Command(os.Args[0], filled...)
	cmd.Env = os.Environ()
	for _, e := range env {
		cmd.Env = append(cmd.Env, fill(e, bound))
	}
	cmd.Env = append(cmd.Env, "SHIT_TEST_MAIN=1")
	return cmd
}

// runShit runs cmd, and returns what it printed, or its error with what it printed to stderr.
func runShit(cmd *exec.Cmd) ([]byte, error) {
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("%w: %s", err, stderr.String())
	}
	return stdout.Bytes(), nil
}

// ownerComments opens a thread on the review as the owner, in a paired browser.
func ownerComments(t *testing.T, e paired, url, review string) {
	t.Helper()
	v := follow(t, e, url, review)
	v.command("CreateThread", &appv1.CreateThreadRequest{Review: review, Text: "Why Redis?", Anchor: &appv1.Anchor{Version: 1, Start: 12, End: 17, Quote: "Redis"}})
}

var (
	placeholder      = regexp.MustCompile(`\{[a-z]+\}`)
	wholePlaceholder = regexp.MustCompile(`^\{[a-z]+\}$`)
)

// fill replaces the bound placeholders in s.
func fill(s string, bound map[string]string) string {
	return placeholder.ReplaceAllStringFunc(s, func(p string) string {
		if v, ok := bound[p[1:len(p)-1]]; ok {
			return v
		}
		return p
	})
}

func TestSkewReplay(t *testing.T) {
	files, err := filepath.Glob(filepath.Join(skewDir, "*.json"))
	if err != nil || len(files) == 0 {
		t.Fatalf("no recordings in %s (%v): record this version's with TestRecordSkew", skewDir, err)
	}
	for _, file := range files {
		t.Run(filepath.Base(file), func(t *testing.T) {
			b, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			var rec skewRecording
			if err := json.Unmarshal(b, &rec); err != nil {
				t.Fatal(err)
			}
			replaySkew(t, rec)
		})
	}
}

// replaySkew sends rec's requests in order to a daemon of this version, each of which must get the
// recorded status and a response with every field the recorded one has, then runs rec's hooks, which must
// succeed and print what they printed then, field for field, then rec's `shit mcp` and mod commands.
func replaySkew(t *testing.T, rec skewRecording) {
	e := pair(t, setSocketEnv(t))
	url := startDaemonRun(t, nil)
	work := skewWorkDir(t)
	hc := unixClient(socket.Path())
	bound := map[string]string{"dir": work, "session": skewSession}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	type answer struct {
		res *http.Response
		err error
	}
	var held []chan answer

	for i, call := range rec.API {
		if call.Owner != "" {
			ownerComments(t, e, url, bound["review"])
			continue
		}
		what := fmt.Sprintf("request %d, %s %s", i, call.Method, call.Path)
		req, err := http.NewRequestWithContext(ctx, call.Method, "http://shit"+fill(call.Path, bound), strings.NewReader(fill(string(call.Body), bound)))
		if err != nil {
			t.Fatal(err)
		}
		if call.ContentType != "" {
			req.Header.Set("Content-Type", call.ContentType)
		}
		if call.Held {
			done := make(chan answer, 1)
			go func() {
				res, err := hc.Do(req)
				done <- answer{res, err}
			}()
			held = append(held, done)
			continue
		}
		res, err := hc.Do(req)
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		body, err := io.ReadAll(res.Body)
		res.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		if res.StatusCode != call.Status {
			t.Fatalf("%s = %s %s, want %d", what, res.Status, body, call.Status)
		}
		if err := conforms(call.Response, body, bound); err != nil {
			t.Fatalf("%s = %s, want the recorded %s: %v", what, body, call.Response, err)
		}
	}
	// A held request the daemon answered by now, after every later one, isn't held.
	for _, done := range held {
		select {
		case a := <-done:
			if a.err == nil {
				a.res.Body.Close()
			}
			t.Errorf("a request the daemon held was answered: %v %v", a.res, a.err)
		default:
		}
	}
	cancel()

	// With a post-share hook, the review's connection carries no session, so the Stop hook replayed after
	// it finds {review} only if that hook labelled it, from the recorded release's share_doc result.
	postShare := slices.ContainsFunc(rec.Hooks, func(h hookCall) bool { return h.Event == "PostToolUse" })
	review := openSessionReview(t, work, !postShare)
	for _, h := range rec.Hooks {
		out, err := runHookCall(h, work, review)
		if err != nil {
			t.Errorf("the %s hook (%q): %v", h.Event, h.Args, err)
			continue
		}
		if err := conforms(h.Stdout, out, bound); err != nil {
			t.Errorf("the %s hook printed %s, want the recorded %s: %v", h.Event, out, h.Stdout, err)
		}
	}

	replayMCP(t, rec.MCP, bound)
	t.Run("mod", func(t *testing.T) { replayMod(t, rec.Mod) })
}

// replayMCP starts `shit mcp` as m was started, as Claude Code starts it again when its server is
// reconnected, which must serve every tool m served and exit cleanly once closed, or fail with the
// restart warning when m passes a flag this shit dropped.
func replayMCP(t *testing.T, m mcpCommand, bound map[string]string) {
	t.Helper()
	if slices.ContainsFunc(m.Args, func(a string) bool { return slices.Contains(droppedMCPFlags, a) }) {
		want := "shit: " + agents.RestartWarning("", version.Version, claudecode.Harness{}.Name(), "shit")
		cmd := shitCommand(m.Args, m.Env, bound)
		cmd.Dir = t.TempDir()
		if _, err := runShit(cmd); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("shit %q = %v, want the restart warning", m.Args, err)
		}
		return
	}
	cmd := shitCommand(m.Args, m.Env, bound)
	cmd.Dir = t.TempDir()
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	session, err := mcp.NewClient(&mcp.Implementation{Name: "test"}, nil).Connect(ctx, &mcp.CommandTransport{Command: cmd}, nil)
	if err != nil {
		t.Fatalf("shit %q: %v: %s", m.Args, err, stderr.String())
	}
	defer session.Close()
	res, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatalf("shit %q: listing its tools: %v", m.Args, err)
	}
	served := map[string]bool{}
	for _, tool := range res.Tools {
		served[tool.Name] = true
	}
	for _, name := range m.Tools {
		if !served[name] {
			t.Errorf("shit %q serves no %s tool", m.Args, name)
		}
	}
	if err := session.Close(); err != nil || !cmd.ProcessState.Success() {
		t.Errorf("shit %q = %v, %v once closed: %s", m.Args, err, cmd.ProcessState, stderr.String())
	}
}

// replayMod runs m's commands, which must succeed and print what they printed then: the watcher's lines
// field for field, and the answers' text with its placeholders standing for the values they recorded.
// Each fails with the restart warning when given an argument this shit can't parse, as a newer mod's
// would be.
func replayMod(t *testing.T, m modCalls) {
	bound := map[string]string{}
	playMod(t, &m, bound, func(i int, line []byte) error {
		if i >= len(m.Watched) {
			return errors.New("more lines than were recorded")
		}
		return conforms(m.Watched[i], line, bound)
	}, func(c *modCommand, stdout string) error {
		return conformsText(c.Stdout, stdout, bound)
	})

	want := "shit: " + agents.RestartWarning("", version.Version, claudecode.Harness{}.Name(), "shit")
	for _, c := range []modCommand{m.Watch, m.Deny, m.Approve} {
		args := append(slices.Clone(c.Args), "--unknown")
		if _, err := runShit(shitCommand(args, c.Env, bound)); err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("shit %q = %v, want the restart warning", args, err)
		}
	}
}

// playMod runs m's watcher against a pairing daemon of this version while two browsers ask to pair
// through a link, then m's answers: Deny to the first and Approve to the second, with their requests'
// ids from bound. It hands the watcher's next line to watched after each step, and each answer's output
// to answered. The watcher must end cleanly once interrupted.
func playMod(t *testing.T, m *modCalls, bound map[string]string, watched func(i int, line []byte) error, answered func(c *modCommand, stdout string) error) {
	t.Helper()
	d := startPairingDaemon(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()

	watch := shitCommand(m.Watch.Args, m.Watch.Env, bound)
	stdout, err := watch.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	watch.Stderr = &stderr
	if err := watch.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		watch.Process.Kill()
		watch.Wait()
	})
	lines := make(chan []byte, 16)
	go func() {
		defer close(lines)
		s := bufio.NewScanner(stdout)
		for s.Scan() {
			lines <- bytes.Clone(s.Bytes())
		}
	}()
	i := 0
	next := func() {
		t.Helper()
		select {
		case line, ok := <-lines:
			if !ok {
				t.Fatalf("the watcher, shit %q, exited: %s", m.Watch.Args, stderr.String())
			}
			if err := watched(i, line); err != nil {
				t.Fatalf("the watcher, shit %q, printed %s: %v", m.Watch.Args, line, err)
			}
			i++
		case <-ctx.Done():
			t.Fatalf("the watcher, shit %q, printed no line %d", m.Watch.Args, i)
		}
	}

	c, err := connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	created, err := c.CreatePairingOfferWithResponse(ctx)
	if err != nil || created.JSON201 == nil {
		t.Fatalf("creating a link = %v, %v", created, err)
	}
	d.open(t, ctx, created.JSON201.Link, "Chrome on Windows")
	next()
	d.open(t, ctx, created.JSON201.Link, "Firefox on Linux")
	next()
	for _, a := range []*modCommand{&m.Deny, &m.Approve} {
		out, err := runShit(shitCommand(a.Args, a.Env, bound))
		if err != nil {
			t.Fatalf("shit %q: %v", a.Args, err)
		}
		if err := answered(a, string(out)); err != nil {
			t.Fatalf("shit %q printed %q, want the recorded %q: %v", a.Args, out, a.Stdout, err)
		}
		next()
	}

	if err := watch.Process.Signal(os.Interrupt); err != nil {
		t.Fatal(err)
	}
	if err := watch.Wait(); err != nil {
		t.Errorf("the watcher, shit %q = %v once interrupted, want it to end cleanly: %s", m.Watch.Args, err, stderr.String())
	}
}

// conformsText checks got is the text want, in which each placeholder stands for its bound value, or
// for any value, which it binds.
func conformsText(want, got string, bound map[string]string) error {
	pattern := "(?s)^"
	var binds []string
	last := 0
	for _, at := range placeholder.FindAllStringIndex(want, -1) {
		pattern += regexp.QuoteMeta(want[last:at[0]])
		name := want[at[0]+1 : at[1]-1]
		if v, ok := bound[name]; ok {
			pattern += regexp.QuoteMeta(v)
		} else {
			pattern += "(.*?)"
			binds = append(binds, name)
		}
		last = at[1]
	}
	pattern += regexp.QuoteMeta(want[last:]) + "$"
	m := regexp.MustCompile(pattern).FindStringSubmatch(got)
	if m == nil {
		return errors.New("the text differs")
	}
	for i, name := range binds {
		bound[name] = m[i+1]
	}
	return nil
}

// conforms checks got, JSON, has what the recorded JSON want has, binding the placeholders that stand
// for a whole value of want. An empty want takes only an empty got.
func conforms(want json.RawMessage, got []byte, bound map[string]string) error {
	want, got = bytes.TrimSpace(want), bytes.TrimSpace(got)
	if len(want) == 0 || len(got) == 0 {
		if len(want) != 0 || len(got) != 0 {
			return errors.New("one of them is empty")
		}
		return nil
	}
	var w, g any
	if err := json.Unmarshal(want, &w); err != nil {
		return err
	}
	if err := json.Unmarshal(got, &g); err != nil {
		return err
	}
	return conformsValue("", w, g, bound)
}

func conformsValue(at string, want, got any, bound map[string]string) error {
	if s, ok := want.(string); ok && wholePlaceholder.MatchString(s) {
		name := s[1 : len(s)-1]
		var v string
		switch g := got.(type) {
		case string:
			v = g
		case float64:
			v = fmt.Sprint(g)
		default:
			return fmt.Errorf("%s: %v, want a value for %s", at, got, s)
		}
		if b, ok := bound[name]; ok && b != v {
			return fmt.Errorf("%s: %s, want %s's %s", at, v, s, b)
		}
		bound[name] = v
		return nil
	}
	switch w := want.(type) {
	case map[string]any:
		g, ok := got.(map[string]any)
		if !ok {
			return fmt.Errorf("%s: %v, want an object", at, got)
		}
		for k, wv := range w {
			gv, ok := g[k]
			if !ok {
				return fmt.Errorf("%s: no %q", at, k)
			}
			if err := conformsValue(at+"."+k, wv, gv, bound); err != nil {
				return err
			}
		}
	case []any:
		g, ok := got.([]any)
		if !ok || len(g) != len(w) {
			return fmt.Errorf("%s: %v, want %d items", at, got, len(w))
		}
		for i := range w {
			if err := conformsValue(fmt.Sprintf("%s[%d]", at, i), w[i], g[i], bound); err != nil {
				return err
			}
		}
	case nil:
	case string:
		// A string an older client may act on, such as a comment's author, keeps its value.
		if g, ok := got.(string); !ok || (g != w && !perRun[at[strings.LastIndex(at, ".")+1:]]) {
			return fmt.Errorf("%s: %v, want %q", at, got, w)
		}
	default:
		if fmt.Sprintf("%T", want) != fmt.Sprintf("%T", got) {
			return fmt.Errorf("%s: %v, want a %T", at, got, want)
		}
	}
	return nil
}

// perRun are the fields whose strings differ between a recording and its replay.
var perRun = map[string]bool{"version": true, "commit": true, "link": true, "created_at": true, "additionalContext": true, "requested_at": true, "paired_at": true}

// TestRecordSkew records this version's calls into testdata/skew, named after the version, when
// SHIT_RECORD_SKEW is set.
func TestRecordSkew(t *testing.T) {
	if os.Getenv("SHIT_RECORD_SKEW") == "" {
		t.Skip("records only with SHIT_RECORD_SKEW set")
	}
	rec := recordSkew(t)
	b, err := json.MarshalIndent(rec, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(skewDir, version.Version+".json")
	if err := os.MkdirAll(skewDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Logf("recorded %s", path)
}

// TestSkewRecordingReplays replays a recording of this version's calls, so a call whose answer holds a
// value that differs on every run is found when it is added, not when a release's recording fails.
func TestSkewRecordingReplays(t *testing.T) {
	var rec skewRecording
	if !t.Run("record", func(t *testing.T) { rec = recordSkew(t) }) {
		return
	}
	t.Run("replay", func(t *testing.T) { replaySkew(t, rec) })
}

// recordSkew records this version's calls against a daemon of its own.
func recordSkew(t *testing.T) skewRecording {
	t.Helper()
	e := pair(t, setSocketEnv(t))
	url := startDaemonRun(t, nil)
	work := skewWorkDir(t)
	files := pluginFiles(t)
	proxy := filepath.Join(sockettest.TempDir(t), "daemon.sock")
	r := &recorder{upstream: unixClient(socket.Path())}
	ln, err := net.Listen("unix", proxy)
	if err != nil {
		t.Fatal(err)
	}
	srv := &http.Server{Handler: r}
	go srv.Serve(ln)
	t.Cleanup(func() { srv.Close() })

	// The MCP server as the plugin starts it, sent to the recorder.
	server := pluginMCP(t, files)
	bound := map[string]string{"dir": work, "session": skewSession}
	var args, env []string
	for _, a := range server.Args {
		args = append(args, fill(a, bound))
	}
	for _, e := range server.Env {
		env = append(env, fill(e, bound))
	}
	if len(args) == 0 || args[0] != "mcp" {
		t.Fatalf("the plugin runs shit %q, want mcp", args)
	}
	cmd, session := startMCP(t, t.TempDir(), append(env, "SHIT_DAEMON="+proxy), args[1:]...)
	tools, err := session.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, tool := range tools.Tools {
		server.Tools = append(server.Tools, tool.Name)
	}
	slices.Sort(server.Tools)

	call := func(tool string, in map[string]any) string {
		t.Helper()
		res, err := session.CallTool(context.Background(), &mcp.CallToolParams{Name: tool, Arguments: in})
		if err != nil || res.IsError {
			t.Fatalf("%s = %v, %v", tool, res, err)
		}
		return res.Content[0].(*mcp.TextContent).Text
	}
	shared := call("share_doc", map[string]any{"path": skewDoc})
	m := sharedAs.FindStringSubmatch(shared)
	if m == nil {
		t.Fatal("share_doc gave no handle")
	}
	review := m[1]
	r.owner("comment")
	ownerComments(t, e, url, review)
	call("wait_for_comments", map[string]any{"review": review, "timeout": 10})
	call("list_threads", map[string]any{"review": review})
	thread := r.thread(t)
	call("reply", map[string]any{"review": review, "thread": thread, "text": "Redis is already deployed."})
	call("resolve", map[string]any{"review": review, "thread": thread})
	// After the owner's thread is read, so {thread} stays the owner's.
	call("comment", map[string]any{"review": review, "quote": "Redis", "text": "Postgres instead?"})
	call("finish_review", map[string]any{"review": review})
	// Waits for the server to exit, which ends its agent connection.
	if err := session.Close(); err != nil || !cmd.ProcessState.Success() {
		t.Fatalf("shit mcp: %v, %v", err, cmd.ProcessState)
	}

	rec := skewRecording{Version: version.Version, API: r.calls(t), MCP: server}
	replace := map[string]string{work: "{dir}", skewSession: "{session}", review: "{review}"}
	if conn := r.connection(t); conn != "" {
		replace[conn] = "{connection}"
	}
	if device := r.device(t); device != "" {
		replace[device] = "{device}"
	}
	for _, c := range rec.API {
		c.Path = replaceAll(c.Path, replace)
		c.Path = strings.Replace(c.Path, fmt.Sprintf("/threads/%d/", thread), "/threads/{thread}/", 1)
		c.Body = json.RawMessage(replaceAll(string(c.Body), replace))
		c.Response = json.RawMessage(replaceAll(string(c.Response), replace))
		if c.Method == http.MethodGet && strings.Contains(c.Path, "/threads") {
			c.Response = threadPlaceholder(t, c.Response, thread)
		}
	}

	rec.Hooks = recordHooks(t, files, work, replaceAll(shared, replace), replace)
	if !t.Run("mod", func(t *testing.T) { rec.Mod = recordMod(t, files) }) {
		t.FailNow()
	}
	return rec
}

// recordHooks runs each hook of the plugin's hooks config as Claude Code would, while {session} has a
// review nothing waits on, {review}, which shared is share_doc's result for, and records them.
func recordHooks(t *testing.T, files map[string][]byte, work, shared string, replace map[string]string) []hookCall {
	t.Helper()
	var hooks struct {
		Hooks map[string][]struct {
			Hooks []struct {
				Command string   `json:"command"`
				Args    []string `json:"args"`
			} `json:"hooks"`
		} `json:"hooks"`
	}
	if err := json.Unmarshal(files["plugin/hooks/hooks.json"], &hooks); err != nil {
		t.Fatal(err)
	}
	// Labelled, so the recorded Stop hook reminds of {review} whatever the post-share hook does.
	review := openSessionReview(t, work, true)
	quoted, err := json.Marshal(shared)
	if err != nil {
		t.Fatal(err)
	}
	var out []hookCall
	events := slices.Sorted(maps.Keys(hooks.Hooks))
	// SessionEnd last: it ends {session}'s review, which the Stop hook's reminder is recorded of.
	if i := slices.Index(events, "SessionEnd"); i >= 0 {
		events = append(slices.Delete(events, i, i+1), "SessionEnd")
	}
	for _, event := range events {
		input, ok := hookInputs[event]
		if !ok {
			t.Fatalf("no input for the %s hook: add Claude Code's to hookInputs", event)
		}
		input = strings.ReplaceAll(input, "{shared}", string(quoted))
		for _, matcher := range hooks.Hooks[event] {
			for _, h := range matcher.Hooks {
				// env K=V... shit args..., in exec form.
				if h.Command != "env" {
					t.Fatalf("the %s hook runs %s, want env", event, h.Command)
				}
				i := slices.IndexFunc(h.Args, func(a string) bool { return !strings.Contains(a, "=") })
				call := hookCall{Event: event, Env: h.Args[:i], Args: h.Args[i+1:], Stdin: json.RawMessage(input)}
				stdout, err := runHookCall(call, work, review)
				if err != nil {
					t.Fatalf("the %s hook: %v", event, err)
				}
				call.Stdout = json.RawMessage(replaceAll(string(bytes.TrimSpace(stdout)), replace))
				out = append(out, call)
			}
		}
	}
	return out
}

// pluginMCP is `shit mcp` as the plugin's MCP config has Claude Code start it.
func pluginMCP(t *testing.T, files map[string][]byte) mcpCommand {
	t.Helper()
	var config struct {
		MCPServers map[string]struct {
			Args []string          `json:"args"`
			Env  map[string]string `json:"env"`
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(files["plugin/.mcp.json"], &config); err != nil {
		t.Fatal(err)
	}
	server := config.MCPServers["shit"]
	var m mcpCommand
	for _, a := range server.Args {
		m.Args = append(m.Args, strings.ReplaceAll(a, "${CLAUDE_PROJECT_DIR}", "{dir}"))
	}
	for _, k := range slices.Sorted(maps.Keys(server.Env)) {
		m.Env = append(m.Env, k+"="+server.Env[k])
	}
	return m
}

// recordMod runs the commands the plugin's mod runs, as its module builds them, while two browsers ask
// to pair and the owner answers them, and records them.
func recordMod(t *testing.T, files map[string][]byte) modCalls {
	t.Helper()
	m := modArgv(t, files)
	bound := map[string]string{}
	var events []requestEvent
	playMod(t, &m, bound, func(i int, line []byte) error {
		var e requestEvent
		if err := json.Unmarshal(line, &e); err != nil {
			return err
		}
		events = append(events, e)
		m.Watched = append(m.Watched, line)
		switch i {
		case 0:
			bound["deny"] = e.Id
		case 1:
			bound["approve"] = e.Id
		}
		return nil
	}, func(c *modCommand, stdout string) error {
		c.Stdout = stdout
		return nil
	})

	if events[0].Code == events[1].Code {
		t.Fatal("both browsers show the same code, which the replay couldn't tell apart: record again")
	}
	names := map[string]string{
		events[0].Offer: "{offer}",
		events[0].Id:    "{deny}", events[0].Code: "{denycode}",
		events[1].Id: "{approve}", events[1].Code: "{approvecode}",
	}
	for i, line := range m.Watched {
		var v map[string]any
		if err := json.Unmarshal(line, &v); err != nil {
			t.Fatal(err)
		}
		for k, s := range v {
			if p, ok := names[fmt.Sprint(s)]; ok {
				v[k] = p
			}
		}
		b, err := json.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		m.Watched[i] = b
	}
	pairedAt := regexp.MustCompile(`\d{4}-\d{2}-\d{2} \d{2}:\d{2}`)
	for _, c := range []*modCommand{&m.Deny, &m.Approve} {
		c.Stdout = replaceAll(pairedAt.ReplaceAllString(c.Stdout, "{time}"), names)
	}
	return m
}

// modArgv is what the plugin's mod builds: each command it runs, with {deny} and {approve} for the ids
// of the requests it answers. Node runs the plugin's own modules, stripped of their types.
func modArgv(t *testing.T, files map[string][]byte) modCalls {
	t.Helper()
	dir := t.TempDir()
	for name, b := range files {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		writeFile(t, path, string(b))
	}
	const script = `const dir = process.argv[1]
const { watchArgv, answerArgv } = await import(dir + '/hooks/pairing.ts')
const { SHIT, SHIT_ENV } = await import(dir + '/hooks/daemon.ts')
console.log(JSON.stringify({
  shit: SHIT, env: SHIT_ENV, watch: watchArgv(SHIT),
  deny: answerArgv(SHIT, 'deny', '{deny}'), approve: answerArgv(SHIT, 'approve', '{approve}'),
}))`
	cmd := exec.Command("node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script, filepath.Join(dir, "plugin"))
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("node, which reads the mod's commands from its modules: %v: %s", err, stderr.String())
	}
	var built struct {
		Shit                 string
		Env                  map[string]string
		Watch, Deny, Approve []string
	}
	if err := json.Unmarshal(out, &built); err != nil {
		t.Fatal(err)
	}
	var env []string
	for _, k := range slices.Sorted(maps.Keys(built.Env)) {
		env = append(env, k+"="+built.Env[k])
	}
	command := func(argv []string) modCommand {
		if len(argv) == 0 || argv[0] != built.Shit {
			t.Fatalf("the mod runs %q, want %s", argv, built.Shit)
		}
		return modCommand{Args: argv[1:], Env: env}
	}
	return modCalls{Watch: command(built.Watch), Deny: command(built.Deny), Approve: command(built.Approve)}
}

func replaceAll(s string, replace map[string]string) string {
	for from, to := range replace {
		s = strings.ReplaceAll(s, from, to)
	}
	return s
}

// threadPlaceholder records the thread's id in a list of threads as {thread}.
func threadPlaceholder(t *testing.T, res json.RawMessage, thread int64) json.RawMessage {
	t.Helper()
	var v map[string]any
	if err := json.Unmarshal(res, &v); err != nil {
		t.Fatal(err)
	}
	for _, th := range v["threads"].([]any) {
		if m := th.(map[string]any); m["id"] == float64(thread) {
			m["id"] = "{thread}"
		}
	}
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// recorder is the daemon's API, recording each request and response it forwards to upstream.
type recorder struct {
	upstream *http.Client
	mu       sync.Mutex
	recorded []*apiCall
	failed   []string
}

func (r *recorder) owner(step string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.recorded = append(r.recorded, &apiCall{Owner: step})
}

func (r *recorder) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	body, err := io.ReadAll(req.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	c := &apiCall{Method: req.Method, Path: req.URL.RequestURI(), ContentType: req.Header.Get("Content-Type"), Body: body, Held: true}
	r.mu.Lock()
	r.recorded = append(r.recorded, c)
	r.mu.Unlock()

	out, err := http.NewRequestWithContext(req.Context(), req.Method, "http://shit"+req.URL.RequestURI(), bytes.NewReader(body))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	out.Header = req.Header.Clone()
	res, err := r.upstream.Do(out)
	if err != nil {
		// The client went away while the daemon held the request.
		if req.Context().Err() == nil {
			r.fail(fmt.Sprintf("%s %s: %v", req.Method, req.URL, err))
		}
		http.Error(w, err.Error(), http.StatusBadGateway)
		return
	}
	defer res.Body.Close()
	resBody, err := io.ReadAll(res.Body)
	if err != nil {
		r.fail(fmt.Sprintf("%s %s: %v", req.Method, req.URL, err))
		return
	}
	r.mu.Lock()
	c.Held, c.Status, c.Response = false, res.StatusCode, resBody
	r.mu.Unlock()
	if res.StatusCode >= 300 {
		r.fail(fmt.Sprintf("%s %s = %s %s", req.Method, req.URL, res.Status, resBody))
	}
	for k, v := range res.Header {
		w.Header()[k] = v
	}
	w.WriteHeader(res.StatusCode)
	w.Write(resBody)
}

func (r *recorder) fail(msg string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.failed = append(r.failed, msg)
}

// calls are the recorded calls, which must all have succeeded.
func (r *recorder) calls(t *testing.T) []*apiCall {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.failed) > 0 {
		t.Fatalf("recorded calls failed: %q", r.failed)
	}
	return slices.Clone(r.recorded)
}

// connection is the agent connection the recorded registration got.
func (r *recorder) connection(t *testing.T) string {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range r.recorded {
		if c.Method == http.MethodPost && c.Path == "/agents" {
			var res api.RegisteredAgent
			if err := json.Unmarshal(c.Response, &res); err != nil {
				t.Fatal(err)
			}
			return res.Connection
		}
	}
	return ""
}

// device is the id of the browser the recorded lists of paired browsers returned, the one the recording
// paired.
func (r *recorder) device(t *testing.T) string {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range r.recorded {
		if c.Method == http.MethodGet && c.Path == "/devices" {
			var res api.Devices
			if err := json.Unmarshal(c.Response, &res); err != nil {
				t.Fatal(err)
			}
			if len(res.Devices) > 0 {
				return res.Devices[0].Id
			}
		}
	}
	return ""
}

// thread is the id of the first thread the recorded lists of threads returned.
func (r *recorder) thread(t *testing.T) int64 {
	t.Helper()
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, c := range r.recorded {
		if c.Method == http.MethodGet && strings.Contains(c.Path, "/threads") {
			var res api.ThreadList
			if err := json.Unmarshal(c.Response, &res); err == nil && len(res.Threads) > 0 {
				return res.Threads[0].Id
			}
		}
	}
	t.Fatal("no thread listed")
	return 0
}
