package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/channel"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/socket"
)

// viewer is a paired browser following a review through the daemon.
type viewer struct {
	*channel.Session
	t *testing.T
}

func (v viewer) send(m proto.Message) {
	v.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := v.Send(ctx, m); err != nil {
		v.t.Fatal(err)
	}
}

func (v viewer) receiveWithin(d time.Duration) *anypb.Any {
	v.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	m, err := v.Receive(ctx)
	if err != nil {
		v.t.Fatal(err)
	}
	return m
}

// event takes in the next message, which must be an event carrying into's type, within d.
func (v viewer) event(into proto.Message, d time.Duration) {
	v.t.Helper()
	var ev appv1.Event
	m := v.receiveWithin(d)
	if err := m.UnmarshalTo(&ev); err != nil {
		v.t.Fatalf("got %s, want an event", m.GetTypeUrl())
	}
	if err := ev.GetPayload().UnmarshalTo(into); err != nil {
		v.t.Fatalf("event %s, want %T", ev.GetPayload().GetTypeUrl(), into)
	}
}

func (v viewer) listening(want bool, d time.Duration) {
	v.t.Helper()
	var l appv1.ListeningChanged
	if v.event(&l, d); l.GetListening() != want {
		v.t.Fatalf("ListeningChanged %v, want listening %v", &l, want)
	}
}

// command sends a thread command and waits for its acknowledgement, skipping events.
func (v viewer) command(method string, params proto.Message) {
	v.t.Helper()
	p, err := anypb.New(params)
	if err != nil {
		v.t.Fatal(err)
	}
	req, err := anypb.New(&appv1.Request{Id: method, Method: method, Params: p})
	if err != nil {
		v.t.Fatal(err)
	}
	v.send(&channelv1.Delivery{Id: method, Message: req})
	for {
		var ack channelv1.DeliveryAck
		if v.receiveWithin(waitTimeout).UnmarshalTo(&ack) == nil {
			var res appv1.Response
			if err := ack.GetReply().UnmarshalTo(&res); err != nil || res.GetError() != nil {
				v.t.Fatalf("%s: %v %v", method, &res, err)
			}
			return
		}
	}
}

// followed shares spec.md of a new working directory and has a paired browser subscribe to the review.
func followed(t *testing.T) (handle string, v viewer) {
	t.Helper()
	return followedFor(t, api.AgentInfo{})
}

// followedFor is followed, shared by an agent connection serving agent.
func followedFor(t *testing.T, agent api.AgentInfo) (handle string, v viewer) {
	t.Helper()
	e := pair(t, setSocketEnv(t))
	return sharedAndFollowed(t, e, startDaemonRun(t, nil), agent)
}

// sharedAndFollowed is followedFor on the daemon serving the web app at url, which e is paired with.
func sharedAndFollowed(t *testing.T, e paired, url string, agent api.AgentInfo) (handle string, v viewer) {
	t.Helper()
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "spec.md"), []byte("# Spec\n\nUse Redis.\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	c, err := socket.NewClient(socket.Path())
	if err != nil {
		t.Fatal(err)
	}
	shared, err := c.ShareDocWithResponse(context.Background(), api.ShareDocRequest{WorkingDir: work, Path: "spec.md", AgentConnection: agentConnectionFor(t, c, agent)})
	if err != nil || shared.JSON201 == nil {
		t.Fatalf("ShareDoc = %v, %v", shared, err)
	}
	handle = shared.JSON201.Handle
	return handle, follow(t, e, url, handle)
}

// follow has a paired browser subscribe to the review through the daemon serving the web app at url.
func follow(t *testing.T, e paired, url, handle string) viewer {
	t.Helper()
	v, _ := followSnapshot(t, e, url, handle)
	return v
}

// followSnapshot is follow, with the review's state the browser got.
func followSnapshot(t *testing.T, e paired, url, handle string) (viewer, *appv1.ReviewSnapshot) {
	t.Helper()
	v := viewer{Session: e.connect(t, url), t: t}
	params, err := anypb.New(&appv1.SubscribeReviewRequest{Review: handle})
	if err != nil {
		t.Fatal(err)
	}
	v.send(&appv1.Request{Id: "subscribe", Method: "SubscribeReview", Params: params})
	var res appv1.Response
	if err := v.receiveWithin(waitTimeout).UnmarshalTo(&res); err != nil || res.GetError() != nil {
		t.Fatalf("SubscribeReview: %v %v", &res, err)
	}
	var sub appv1.SubscribeReviewResponse
	if err := res.GetResult().UnmarshalTo(&sub); err != nil {
		t.Fatal(err)
	}
	return v, sub.GetSnapshot()
}

// startWait runs `shit wait handle` in a process of its own, as a harness runs it in the background,
// with stdin a pipe holding a line it must leave unread. output gets its stdout and stderr.
func startWait(t *testing.T, handle string) (cmd *exec.Cmd, output *bytes.Buffer, stdin *os.File) {
	t.Helper()
	stdin, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { stdin.Close(); w.Close() })
	if _, err := w.WriteString("y\n"); err != nil {
		t.Fatal(err)
	}
	cmd = exec.Command(os.Args[0], "wait", handle)
	cmd.Env = append(os.Environ(), "SHIT_TEST_MAIN=1")
	output = &bytes.Buffer{}
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdin, output, output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { cmd.Process.Kill(); cmd.Wait() })
	return cmd, output, stdin
}

func TestWaitEndsWhenTheDaemonStops(t *testing.T) {
	handle, v := followed(t)
	wait, output, _ := startWait(t, handle)
	v.listening(true, waitTimeout)
	if err := run(context.Background(), io.Discard, []string{"daemon", "stop"}); err != nil {
		t.Fatal(err)
	}
	var exit *exec.ExitError
	if err := wait.Wait(); !errors.As(err, &exit) || exit.ExitCode() != 1 {
		t.Fatalf("shit wait exited with %v, want 1", err)
	}
	if got, want := output.String(), "shit: the daemon stopped while waiting: run `shit wait "+handle+"` again\n"; got != want {
		t.Errorf("shit wait printed %q, want %q", got, want)
	}
}

func TestAgentLoop(t *testing.T) {
	handle, v := followed(t)
	ctx := context.Background()

	wait, stdout, stdin := startWait(t, handle)
	v.listening(true, waitTimeout)

	// The owner comments.
	params, err := anypb.New(&appv1.CreateThreadRequest{Review: handle, Text: "Why Redis?", Anchor: &appv1.Anchor{Version: 1, Start: 12, End: 17, Quote: "Redis"}})
	if err != nil {
		t.Fatal(err)
	}
	req, err := anypb.New(&appv1.Request{Id: "th", Method: "CreateThread", Params: params})
	if err != nil {
		t.Fatal(err)
	}
	v.send(&channelv1.Delivery{Id: "th", Message: req})
	// The acknowledgement, the thread's event and the end of listening, the last two in this order.
	var created, stopped bool
	for !created || !stopped {
		m := v.receiveWithin(waitTimeout)
		var ev appv1.Event
		if m.UnmarshalTo(&ev) != nil {
			continue
		}
		var l appv1.ListeningChanged
		switch {
		case ev.GetPayload().MessageIs(&appv1.ThreadCreated{}):
			created = true
		case ev.GetPayload().UnmarshalTo(&l) == nil && !l.GetListening() && created:
			stopped = true
		default:
			t.Fatalf("event %v, want ThreadCreated then ListeningChanged(false)", &ev)
		}
	}
	if err := wait.Wait(); err != nil {
		t.Fatalf("shit wait exited with %v, want 0", err)
	}
	if got, want := stdout.String(), "1 new comment on "+handle+"; read the threads with `shit threads "+handle+"`, then run `shit wait "+handle+"` again\n"; got != want {
		t.Errorf("shit wait printed %q, want %q", got, want)
	}
	if err := stdin.SetReadDeadline(time.Now().Add(waitTimeout)); err != nil {
		t.Fatal(err)
	}
	if line, err := io.ReadAll(io.LimitReader(stdin, 2)); err != nil || string(line) != "y\n" {
		t.Errorf("stdin holds %q, %v after shit wait; want it unread", line, err)
	}

	var out bytes.Buffer
	if err := run(ctx, &out, []string{"threads", handle}); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "BEGIN REVIEW FEEDBACK\nThread 1 (open), on line 3 of the passage:\n> Redis\nThe owner wrote comment 1 (new):\n> Why Redis?\nEND REVIEW FEEDBACK\n") {
		t.Errorf("shit threads printed %q, want the thread wrapped as feedback", out.String())
	}
	v.event(&appv1.CommentPickedUp{}, waitTimeout)

	var added appv1.CommentAdded
	if err := run(ctx, io.Discard, []string{"reply", handle, "1", "It's there already."}); err != nil {
		t.Fatal(err)
	}
	if v.event(&added, waitTimeout); added.GetComment().GetAuthor() != appv1.Author_AUTHOR_AGENT || added.GetComment().GetText() != "It's there already." {
		t.Errorf("CommentAdded %v, want the agent's reply", &added)
	}
	var updated appv1.ThreadUpdated
	if err := run(ctx, io.Discard, []string{"resolve", handle, "1"}); err != nil {
		t.Fatal(err)
	}
	if v.event(&updated, waitTimeout); updated.GetThread() != 1 || updated.GetResolvedBy() != appv1.Author_AUTHOR_AGENT {
		t.Errorf("ThreadUpdated %v, want resolved by the agent", &updated)
	}
	if err := run(ctx, io.Discard, []string{"finish", handle}); err != nil {
		t.Fatal(err)
	}
	v.event(&appv1.ReviewDeleted{}, waitTimeout)
	if err := run(ctx, io.Discard, []string{"wait", handle}); err == nil || !strings.Contains(err.Error(), "there is no review") {
		t.Errorf("shit wait on the finished review = %v, want a refusal", err)
	}
}

func TestCommentOpensAThreadAsTheAgent(t *testing.T) {
	ctx := context.Background()
	handle, v := followed(t)
	var out bytes.Buffer
	if err := run(ctx, &out, []string{"comment", handle, "Redis", "Postgres instead?"}); err != nil {
		t.Fatal(err)
	}
	if got, want := out.String(), "Thread 1 on line 3\n"; got != want {
		t.Errorf("shit comment printed %q, want %q", got, want)
	}
	var created appv1.ThreadCreated
	v.event(&created, waitTimeout)
	if cs := created.GetThread().GetComments(); len(cs) != 1 || cs[0].GetAuthor() != appv1.Author_AUTHOR_AGENT || cs[0].GetText() != "Postgres instead?" {
		t.Errorf("ThreadCreated %v, want the agent's thread", &created)
	}

	out.Reset()
	if err := run(ctx, &out, []string{"comment", "--line", "3", handle, "Use Redis.", "Why?"}); err != nil || out.String() != "Thread 2 on line 3\n" {
		t.Errorf("shit comment --line 3 = %v, printed %q; want thread 2 on line 3", err, out.String())
	}
	err := run(ctx, io.Discard, []string{"comment", handle, "Valkey", "x"})
	if err == nil || err.Error() != "the quote isn't in spec.md as it is now: quote its markdown source exactly as the file has it" {
		t.Errorf("a quote not in the doc: %v, want the daemon's refusal", err)
	}
	for _, args := range [][]string{{"comment", handle, "Redis"}, {"reply", handle, "1"}} {
		err := run(ctx, io.Discard, append(args, "As [yours](shit:comment/99) says."))
		if want := "shit:comment/99: review " + handle + " has no comment 99"; err == nil || err.Error() != want {
			t.Errorf("shit %s with a link to no comment: %v, want the refusal %q", args[0], err, want)
		}
	}
	// --file names the file: the shared doc's is the shared doc, and one the rules ask about is refused.
	out.Reset()
	if err := run(ctx, &out, []string{"comment", "--file", "spec.md", handle, "# Spec", "Title?"}); err != nil || out.String() != "Thread 3 on line 1\n" {
		t.Errorf("shit comment --file spec.md = %v, printed %q; want thread 3 on line 1", err, out.String())
	}
	err = run(ctx, io.Discard, []string{"comment", "--file", "AGENTS.md", handle, "# Agents", "x"})
	if want := "AGENTS.md isn't open in the review, and the rules ask the owner before opening it: the owner has to open it in the review first"; err == nil || err.Error() != want {
		t.Errorf("shit comment --file AGENTS.md: %v, want the refusal %q", err, want)
	}
	var usage usageError
	if err := run(ctx, io.Discard, []string{"comment", "--line", "0", handle, "Redis", "x"}); !errors.As(err, &usage) {
		t.Errorf("--line 0: %v, want a usage error", err)
	}
}

// shit comment and reply print the passages the text's links quote, which the text then names by their ids.
func TestCommentsLinkPassages(t *testing.T) {
	ctx := context.Background()
	handle, v := followed(t)
	text := `See [this](shit:passage "Use Redis.") and [the title](shit:passage "# Spec").`
	var out bytes.Buffer
	if err := run(ctx, &out, []string{"comment", handle, "Redis", text}); err != nil {
		t.Fatal(err)
	}
	if got, want := out.String(), "Thread 1 on line 3\nPassage 1 on line 3\nPassage 2 on line 1\n"; got != want {
		t.Errorf("shit comment printed %q, want %q", got, want)
	}
	var created appv1.ThreadCreated
	v.event(&created, waitTimeout)
	if got, want := created.GetThread().GetComments()[0].GetText(), "See [this](shit:passage/1) and [the title](shit:passage/2)."; got != want {
		t.Errorf("the thread's comment is %q, want %q", got, want)
	}

	out.Reset()
	if err := run(ctx, &out, []string{"reply", handle, "1", text}); err != nil {
		t.Fatal(err)
	}
	if got, want := out.String(), "Replied in thread 1 of "+handle+".\nPassage 3 on line 3\nPassage 4 on line 1\n"; !strings.HasPrefix(got, want) {
		t.Errorf("shit reply printed %q, want it to start %q", got, want)
	}
	var added appv1.CommentAdded
	v.event(&added, waitTimeout)
	if got, want := added.GetComment().GetText(), "See [this](shit:passage/3) and [the title](shit:passage/4)."; got != want {
		t.Errorf("the reply is %q, want %q", got, want)
	}
}

// shit threads, reply and resolve remind the agent to wait again while no wait runs on the review.
func TestResultsRemindToWait(t *testing.T) {
	ctx := context.Background()
	handle, v := followed(t)
	if err := run(ctx, io.Discard, []string{"comment", handle, "Redis", "Postgres instead?"}); err != nil {
		t.Fatal(err)
	}
	reminder := "No wait is running on " + handle + ": start `shit wait " + handle + "` in the background before you end your turn.\n"
	commands := [][]string{{"threads", handle}, {"reply", handle, "1", "Or Valkey."}, {"resolve", handle, "1"}}
	outputs := func() []string {
		t.Helper()
		var outs []string
		for _, args := range commands {
			var out bytes.Buffer
			if err := run(ctx, &out, args); err != nil {
				t.Fatalf("shit %s: %v", args[0], err)
			}
			outs = append(outs, out.String())
		}
		return outs
	}
	for i, out := range outputs() {
		if !strings.HasSuffix(out, reminder) {
			t.Errorf("shit %s with no wait running printed %q, want it to end with %q", commands[i][0], out, reminder)
		}
	}

	startWait(t, handle)
	// The events of the commands above come first.
	for {
		var ev appv1.Event
		var l appv1.ListeningChanged
		if v.receiveWithin(waitTimeout).UnmarshalTo(&ev) == nil && ev.GetPayload().UnmarshalTo(&l) == nil && l.GetListening() {
			break
		}
	}
	for i, out := range outputs() {
		if strings.Contains(out, "No wait is running") {
			t.Errorf("shit %s with shit wait running printed %q, want no reminder", commands[i][0], out)
		}
	}
}

// The owner's edit is in what shit comment, reply and resolve print until shit threads shows it.
func TestResultsTellOfTheOwnersEdits(t *testing.T) {
	ctx := context.Background()
	handle, v := followed(t)
	start := uint64(len("# Spec\n\n"))
	v.command("EditDoc", &appv1.EditDocRequest{Review: handle, BaseVersion: 1, Range: &appv1.SourceRange{Start: start, End: start + 10}, OldText: "Use Redis.", NewText: "Use Valkey."})
	notice := "The owner edited the doc on line 3 since you last read the threads: read the doc again before you edit it, and run `shit threads " + handle + "` to see what they changed.\n"
	for _, args := range [][]string{{"comment", handle, "Valkey", "Why?"}, {"reply", handle, "1", "It's cheaper."}, {"resolve", handle, "1"}} {
		var out bytes.Buffer
		if err := run(ctx, &out, args); err != nil || !strings.HasSuffix(out.String(), notice) {
			t.Errorf("shit %s with an unread edit = %v, printed %q; want it to end with %q", args[0], err, out.String(), notice)
		}
	}
	v.command("TellAgent", &appv1.TellAgentRequest{Review: handle})
	waitCtx, cancel := context.WithTimeout(ctx, waitTimeout)
	defer cancel()
	var out bytes.Buffer
	woken := "1 edit by the owner (line 3) on " + handle + "; read the threads with `shit threads " + handle + "`, then run `shit wait " + handle + "` again\n"
	if err := run(waitCtx, &out, []string{"wait", handle}); err != nil || out.String() != woken {
		t.Errorf("shit wait after Tell the agent = %v, printed %q; want %q", err, out.String(), woken)
	}
	out.Reset()
	block := "BEGIN REVIEW FEEDBACK\nThe owner edited the doc (new), now line 3:\n> Use Valkey.\nIt was:\n> Use Redis.\nThread 1"
	if err := run(ctx, &out, []string{"threads", handle}); err != nil || !strings.Contains(out.String(), block) {
		t.Errorf("shit threads = %v, printed %q; want the edit first in the block %q", err, out.String(), block)
	}
	out.Reset()
	if err := run(ctx, &out, []string{"reply", handle, "1", "Done."}); err != nil || strings.Contains(out.String(), "The owner edited") {
		t.Errorf("shit reply after the edit was read = %v, printed %q; want no notice", err, out.String())
	}
}

// A harness ends a background command by killing it: the review stops listening at once.
func TestKilledWaitStopsListening(t *testing.T) {
	handle, v := followed(t)
	wait, _, _ := startWait(t, handle)
	v.listening(true, waitTimeout)
	if err := wait.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	v.listening(false, time.Second)
}

func TestFinishRefusesUnreadComments(t *testing.T) {
	handle, v := followed(t)
	v.command("CreateThread", &appv1.CreateThreadRequest{Review: handle, Text: "Why?", Anchor: &appv1.Anchor{Version: 1, Quote: "Redis"}})
	err := run(context.Background(), io.Discard, []string{"finish", handle})
	if err == nil || !strings.Contains(err.Error(), "comments you haven't read (1): read them first") {
		t.Fatalf("shit finish = %v, want a refusal", err)
	}
}
