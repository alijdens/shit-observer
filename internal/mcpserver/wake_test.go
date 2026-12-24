package mcpserver

import (
	"bufio"
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/feedback"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/store"
)

// wakeFixture is a fixture whose server wakes sessions.
type wakeFixture struct {
	*fixture
	// woken gets "<session>|<notice>" for each run of the wake command.
	woken chan string
	// joined reports each wait_for_comments call that took the place of the server's wait.
	joined chan struct{}
	// expired ends the wait_for_comments calls waiting, as their timeout does, once expire was called.
	expired chan time.Time
	expire  func()
	// pauses gets the pause between two tries of the command, which ends at once.
	pauses chan time.Duration
	// refused reports each wait the daemon refused, and retry, once closed, ends the pause after it.
	refused chan struct{}
	retry   chan time.Time
}

// records is a wake command that appends its session and notice to the returned channel, then runs then.
func records(t *testing.T, then string) ([]string, chan string) {
	t.Helper()
	fifo := filepath.Join(t.TempDir(), "woken")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	// Open for writing too, so reading doesn't end with each run.
	r, err := os.OpenFile(fifo, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { r.Close() })
	woken := make(chan string, 20)
	go func() {
		for lines := bufio.NewScanner(r); lines.Scan(); {
			woken <- lines.Text()
		}
	}()
	return []string{"sh", "-c", `echo "$1" > "$0"; ` + then, fifo, SessionPlaceholder + "|" + NoticePlaceholder}, woken
}

func newWakeFixture(t *testing.T, then string, clientOpts *mcp.ClientOptions, protocol string) *wakeFixture {
	t.Helper()
	command, woken := records(t, then)
	w := &wakeFixture{woken: woken, joined: make(chan struct{}, 20), expired: make(chan time.Time), pauses: make(chan time.Duration, 20), refused: make(chan struct{}, 20), retry: make(chan time.Time)}
	w.expire = sync.OnceFunc(func() { close(w.expired) })
	after := func(d time.Duration) <-chan time.Time {
		switch d {
		case wakePause:
		case refusedPause:
			w.refused <- struct{}{}
			return w.retry
		default:
			w.joined <- struct{}{}
			return w.expired
		}
		w.pauses <- d
		over := make(chan time.Time)
		close(over)
		return over
	}
	w.fixture = formFixture(t, Options{SessionMeta: sessionMeta, WakeCommand: command, After: after}, clientOpts, protocol)
	// A call left waiting would hold up the session's close.
	t.Cleanup(w.expire)
	return w
}

// receive is the next value of ch, which is what the test waits for.
func receive[T any](t *testing.T, ch <-chan T, what string) T {
	t.Helper()
	select {
	case v := <-ch:
		return v
	case <-time.After(waitTimeout):
		t.Fatalf("no %s", what)
		panic("unreachable")
	}
}

// as calls the tool as session, none when empty, and returns its text, or its error's.
func (f *fixture) as(t *testing.T, session, tool string, args map[string]any) string {
	t.Helper()
	return receive(t, f.calling(session, tool, args), "result of "+tool)
}

// calling is as, sending the text once the call returns.
func (f *fixture) calling(session, tool string, args map[string]any) <-chan string {
	p := &mcp.CallToolParams{Name: tool, Arguments: args}
	if session != "" {
		p.Meta = mcp.Meta{sessionMeta: session}
	}
	out := make(chan string, 1)
	go func() {
		res, err := f.session.CallTool(context.Background(), p)
		if err != nil {
			out <- err.Error()
			return
		}
		out <- res.Content[0].(*mcp.TextContent).Text
	}()
	return out
}

func (f *fixture) sharedBy(t *testing.T, session string) string {
	t.Helper()
	return f.shareWithMeta(t, "spec.md", mcp.Meta{sessionMeta: session})
}

func (f *fixture) wantListening(t *testing.T, review string, want bool) {
	t.Helper()
	for deadline := time.Now().Add(waitTimeout); f.review(t, review).Listening != want; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatalf("the review's agent listening = %v, want %v", !want, want)
		}
	}
}

const newComments = " has new comments. Read them with S.H.I.T.'s list_threads tool."

func wokenBy(session, review string) string {
	return session + "|Automatic notice from S.H.I.T., not typed by the user: review " + review + newComments
}

// wantWoken wants the next run of the wake command to be want: a run nobody wanted shows as another one.
func (w *wakeFixture) wantWoken(t *testing.T, want string) {
	t.Helper()
	if got := receive(t, w.woken, "run of the wake command"); got != want {
		t.Fatalf("the wake command ran with %q, want %q", got, want)
	}
}

// Comments wake the session once until it reads all the threads, which it is reminded of meanwhile, and
// the page shows it listening only while the server waits. The session woken is the last that named the
// review.
func TestWakesOnceUntilTheThreadsAreRead(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	review := w.sharedBy(t, "s1")
	w.wantListening(t, review, true)
	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("s1", review))
	w.wantListening(t, review, false)
	w.ownerComments(t, review)

	reminder := feedback.UnreadReminder(review)
	for _, c := range []struct {
		tool string
		args map[string]any
	}{
		{"list_threads", map[string]any{"thread": 1}},
		{"list_threads", map[string]any{"thread": 2}},
		{"reply", map[string]any{"thread": 1, "text": "It's deployed."}},
		{"comment", map[string]any{"quote": "the cache", "text": "Which?"}},
		{"resolve", map[string]any{"thread": 1}},
	} {
		c.args["review"] = review
		if out := w.as(t, "s1", c.tool, c.args); !strings.HasSuffix(out, reminder) {
			t.Errorf("%s before reading all the threads = %q, want it to end with %q", c.tool, out, reminder)
		}
	}
	if w.review(t, review).Listening {
		t.Error("the agent shows as listening before it read all the threads")
	}
	if out := w.as(t, "s1", "list_threads", map[string]any{"review": review}); !strings.HasSuffix(out, "END REVIEW FEEDBACK\n") {
		t.Errorf("list_threads = %q, want no reminder", out)
	}
	w.wantListening(t, review, true)

	if out := w.as(t, "s2", "reply", map[string]any{"review": review, "thread": 2, "text": "Yes."}); out != "Replied in thread 2 of "+review+".\n" {
		t.Errorf("reply while the server waits = %q, want no reminder", out)
	}
	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("s2", review))
}

// A session that names a review it didn't share, as a resumed one does, is woken for it.
func TestWakesASessionForAReviewItNames(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	review := w.shareWithMeta(t, "spec.md", nil)
	w.as(t, "resumed", "list_threads", map[string]any{"review": review})
	w.wantListening(t, review, true)
	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("resumed", review))
}

// A call that names no session starts no wait, and reads as it does without a wake command.
func TestCallsWithNoSessionAreNotWoken(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	out := w.as(t, "", "share_doc", map[string]any{"path": "spec.md"})
	review := sharedAs.FindStringSubmatch(out)[1]
	if want := "start `shit wait " + review + "` as a background command"; !strings.Contains(out, want) {
		t.Errorf("share_doc = %q, want it to say %q", out, want)
	}
	if out := w.as(t, "", "list_threads", map[string]any{"review": review}); !strings.HasSuffix(out, reminder(review)) {
		t.Errorf("list_threads = %q, want it to end with %q", out, reminder(review))
	}
	w.ownerComments(t, review)
	if out, want := w.as(t, "", "wait_for_comments", map[string]any{"review": review}), "1 new comment on "+review+"; read the threads with list_threads, then wait again.\n"; out != want {
		t.Errorf("wait_for_comments = %q, want %q", out, want)
	}
	other := w.sharedBy(t, "s1")
	w.ownerComments(t, other)
	w.wantWoken(t, wokenBy("s1", other))
}

func (f *fixture) asksToOpen(t *testing.T, review, path string) {
	t.Helper()
	var asks *reviews.Waiting
	if _, err := f.daemon.svc.OpenFile(context.Background(), review, "", path, store.DeviceRef{ID: "d1", Description: "Firefox on Linux"}, false); !errors.As(err, &asks) {
		t.Fatalf("OpenFile(%s) = %v, want it waiting", path, err)
	}
}

// The notices are fixed texts that hold the review's handle and nothing a browser wrote, and a file
// request, which the daemon gives the server's wait alone, comes with the next read of the threads.
func TestNoticesHoldNothingABrowserWrote(t *testing.T) {
	const from = "s1|Automatic notice from S.H.I.T., not typed by the user: "
	w := newWakeFixture(t, "", nil, "")
	review := w.sharedBy(t, "s1")

	w.asksToOpen(t, review, ".env")
	w.wantWoken(t, from+"review "+review+" has a file waiting for the user's approval. Read which with S.H.I.T.'s list_threads tool.")
	w.as(t, "s1", "comment", map[string]any{"review": review, "quote": "the cache", "text": "Which?"})
	if out := w.as(t, "s1", "list_threads", map[string]any{"review": review, "thread": 1}); !strings.Contains(out, "Request 1: \".env\"") {
		t.Errorf("list_threads = %q, want the file request", out)
	}
	if out := w.as(t, "s1", "list_threads", map[string]any{"review": review}); strings.Contains(out, "Request 1") {
		t.Errorf("list_threads again = %q, want no file request", out)
	}
	w.wantListening(t, review, true)

	ctx := context.Background()
	edited := strings.Replace(spec, "Redis", "Valkey", 1)
	if err := os.WriteFile(filepath.Join(w.work, "spec.md"), []byte(edited), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, _, err := w.daemon.st.RecordDocVersion(ctx, review, store.SharedDoc, []byte(edited), store.OwnerAuthor(store.DeviceRef{ID: "d1", Description: "Firefox on Linux"})); err != nil {
		t.Fatal(err)
	}
	start := int64(strings.Index(edited, "Use"))
	if _, err := w.daemon.st.RecordDocEdit(ctx, review, store.NewDocEdit{Before: 1, After: 2, Start: start, End: start + 29, NewBytes: 29}); err != nil {
		t.Fatal(err)
	}
	if _, err := w.daemon.svc.TellAgent(ctx, review); err != nil {
		t.Fatal(err)
	}
	w.wantWoken(t, from+"the user wants you to look at their edits of the doc in review "+review+". Read them with S.H.I.T.'s list_threads tool.")
	w.as(t, "s1", "list_threads", map[string]any{"review": review})
	w.wantListening(t, review, true)

	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("s1", review))
}

// A newer shit the server's wait was told of is noticed in the next tool result.
func TestNoticesANewerVersionAWakingWaitWasToldOf(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	review := w.sharedBy(t, "s1")
	w.wantListening(t, review, true)
	w.updates.newer(t)
	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("s1", review))
	if out := w.as(t, "s1", "list_threads", map[string]any{"review": review}); !strings.Contains(out, "Notice: ") {
		t.Errorf("list_threads = %q, want the notice of a newer shit", out)
	}
}

// A wait_for_comments call returns what arrives in place of waking the session, and once it timed out
// the server's wait wakes it again.
func TestWaitForCommentsTakesThePlaceOfWaking(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	review := w.sharedBy(t, "s1")
	args := map[string]any{"review": review}

	out := w.calling("s1", "wait_for_comments", args)
	receive(t, w.joined, "call that joined the wait")
	w.ownerComments(t, review)
	if got, want := receive(t, out, "result of wait_for_comments"), feedback.WaitedThenWoken("shit", review, api.WaitResult{NewComments: 1}); got != want {
		t.Errorf("wait_for_comments = %q, want %q", got, want)
	}
	w.wantListening(t, review, false)
	// What it left unread, it returns again, and still wakes nobody.
	if got := w.as(t, "s1", "wait_for_comments", args); !strings.HasPrefix(got, "1 new comment on "+review) {
		t.Errorf("wait_for_comments again = %q, want the comment", got)
	}
	receive(t, w.joined, "call that joined the wait")
	w.as(t, "s1", "list_threads", args)

	out = w.calling("s2", "wait_for_comments", args)
	receive(t, w.joined, "call that joined the wait")
	w.expire()
	if got, want := receive(t, out, "result of wait_for_comments"), "No new comments on "+review+" within 300 seconds. End your turn, unless the run ends with it: you're woken when the user comments.\n"; got != want {
		t.Errorf("wait_for_comments that timed out = %q, want %q", got, want)
	}
	w.wantListening(t, review, true)
	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("s2", review))
}

// A call that comes once the session was woken takes over what the server's wait received: it returns at
// once with the file request nothing else can give again. The next call finds nothing unread, so nothing
// reminds the agent to read the threads.
func TestWaitForCommentsReturnsAHeldFileRequest(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	review := w.sharedBy(t, "s1")
	w.asksToOpen(t, review, ".env")
	receive(t, w.woken, "run of the wake command")
	out := w.as(t, "s1", "wait_for_comments", map[string]any{"review": review})
	if !strings.HasPrefix(out, "1 file waiting for the user's approval on "+review+"; read the threads with list_threads and ask the user about the file below, then ") || !strings.Contains(out, "Request 1: \".env\"") {
		t.Errorf("wait_for_comments = %q, want the file request", out)
	}
	receive(t, w.joined, "call that joined the wait")

	again := w.calling("s1", "wait_for_comments", map[string]any{"review": review})
	receive(t, w.joined, "call that joined the wait")
	w.expire()
	if got := receive(t, again, "result of wait_for_comments"); !strings.HasPrefix(got, "No new comments on "+review) {
		t.Errorf("wait_for_comments again = %q, want it to time out", got)
	}
	if out := w.as(t, "s1", "comment", map[string]any{"review": review, "quote": "the cache", "text": "Which?"}); strings.Contains(out, feedback.UnreadReminder(review)) {
		t.Errorf("comment after a call found nothing unread = %q, want no reminder", out)
	}
}

// A call on a review whose wait the daemon refuses returns why at once, and the server waits again after
// a pause, with no tool call to have it.
func TestARefusedWaitIsToldAndTriedAgain(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	var refusing, calling atomic.Bool
	refusing.Store(true)
	edit := api.RequestEditorFn(func(_ context.Context, req *http.Request) error {
		switch {
		case !refusing.Load():
		case strings.HasSuffix(req.URL.Path, "/wait"):
			req.URL.RawQuery = "timeout_ms=unreadable"
		case calling.Load() && req.URL.Path == "/devices":
			// The call asks this before it joins the wait, which the daemon refused again by then.
			select {
			case <-w.refused:
			case <-time.After(waitTimeout / 2):
				return errors.New("the server didn't try the wait again")
			}
		}
		return nil
	})
	w.edit.Store(&edit)
	review := w.sharedBy(t, "s1")
	receive(t, w.refused, "refused wait")
	calling.Store(true)
	for range 2 {
		if got := w.as(t, "s1", "wait_for_comments", map[string]any{"review": review}); !strings.Contains(got, "restart the session") {
			t.Errorf("wait_for_comments = %q, want the daemon's refusal", got)
		}
	}
	refusing.Store(false)
	close(w.retry)
	w.wantListening(t, review, true)

	out := w.calling("s1", "wait_for_comments", map[string]any{"review": review})
	for range 3 {
		receive(t, w.joined, "call that joined the wait")
	}
	w.ownerComments(t, review)
	if got := receive(t, out, "result of wait_for_comments"); !strings.HasPrefix(got, "1 new comment on "+review) {
		t.Errorf("wait_for_comments once the daemon serves the wait = %q, want the comment", got)
	}
}

// A session that reads all the threads while the wake command still runs is woken again by the next
// comment.
func TestWakesAgainWhenTheThreadsWereReadDuringTheCommand(t *testing.T) {
	fifo := filepath.Join(t.TempDir(), "finish")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	finish, err := os.OpenFile(fifo, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { finish.Close() })
	w := newWakeFixture(t, "read line < '"+fifo+"'", nil, "")
	review := w.sharedBy(t, "s1")
	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("s1", review))
	w.as(t, "s1", "list_threads", map[string]any{"review": review})
	// A line for this run and one for the next.
	if _, err := finish.WriteString("\n\n"); err != nil {
		t.Fatal(err)
	}
	w.wantListening(t, review, true)
	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("s1", review))
}

// What arrives while a list_threads call is being served wakes nobody if the call gives it.
func TestACallReadingTheThreadsHoldsWakingBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ran := filepath.Join(t.TempDir(), "ran")
		s := newWakes(t.Context(), nil, Options{WakeCommand: []string{"touch", ran}, WakeTimeout: waitTimeout, After: time.After})
		defer s.close()
		w := &watch{review: "k7qm2xbd", session: "s1", held: &api.WaitResult{NewComments: 1}}
		s.watches[w.review] = w
		read := s.reading(w.review)
		going := make(chan bool, 1)
		go func() { going <- s.wake(w) }()
		synctest.Wait()
		read(true, true)
		if !<-going {
			t.Error("the waits stopped")
		}
		if _, err := os.Stat(ran); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("the wake command's file = %v, want it not run", err)
		}
	})
}

// A command that keeps failing is tried three times, a pause apart, and then no more: the page shows
// nobody listening, on another review either, and the agent is told to wait itself, which gives it what
// it wasn't woken for.
func TestStopsWakingWhenTheCommandKeepsFailing(t *testing.T) {
	w := newWakeFixture(t, "exit 1", nil, "")
	review, other := w.sharedBy(t, "s1"), w.sharedBy(t, "s1")
	w.wantListening(t, review, true)
	w.wantListening(t, other, true)
	w.asksToOpen(t, review, ".env")
	const tries = 3
	for range tries {
		if got := receive(t, w.woken, "run of the wake command"); !strings.HasPrefix(got, "s1|") {
			t.Fatalf("the wake command ran with %q", got)
		}
	}
	w.wantListening(t, other, false)
	w.wantListening(t, review, false)
	if got := len(w.pauses); got != tries-1 {
		t.Errorf("%d pauses between %d tries, want one between each", got, tries)
	}

	if out := w.as(t, "s1", "wait_for_comments", map[string]any{"review": review, "timeout": 5}); !strings.Contains(out, "Request 1: \".env\"") || !strings.Contains(out, "then wait again") {
		t.Errorf("wait_for_comments = %q, want the file request the server held, and to wait again", out)
	}
	w.ownerComments(t, other)
	if out := w.as(t, "s1", "wait_for_comments", map[string]any{"review": other, "timeout": 5}); !strings.HasPrefix(out, "1 new comment on "+other) {
		t.Errorf("wait_for_comments = %q, want the comment", out)
	}
	if out := w.as(t, "s1", "list_threads", map[string]any{"review": other}); !strings.HasSuffix(out, "call wait_for_comments before you end your turn.\n") || strings.Contains(out, "shit wait") {
		t.Errorf("list_threads = %q, want it to end with waiting with wait_for_comments alone", out)
	}
	out := w.as(t, "s1", "share_doc", map[string]any{"path": "spec.md"})
	if !strings.Contains(out, "call wait_for_comments with review") || strings.Contains(out, "you're woken") {
		t.Errorf("share_doc = %q, want it to have the agent wait with wait_for_comments", out)
	}
	if len(w.woken) > 0 {
		t.Errorf("the wake command ran again, with %q", <-w.woken)
	}
}

// The server's wait goes on with the next daemon, and ends with the review.
func TestWakesAfterTheDaemonRestarted(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	review := w.sharedBy(t, "s1")
	w.wantListening(t, review, true)
	w.daemon.stop()
	w.fixture.daemon = w.startDaemon(t, true, nil)
	w.wantListening(t, review, true)
	w.ownerComments(t, review)
	w.wantWoken(t, wokenBy("s1", review))
}

// Finishing a review ends the server's wait on it, and a call on it is refused as one that doesn't exist.
func TestWaitsEndWithTheirReview(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	review := w.sharedBy(t, "s1")
	w.wantListening(t, review, true)
	w.as(t, "s1", "finish_review", map[string]any{"review": review})
	if out, want := w.as(t, "s1", "wait_for_comments", map[string]any{"review": review}), "there is no review "+review; out != want {
		t.Errorf("wait_for_comments on a finished review = %q, want %q", out, want)
	}
}

// The server's exit ends its waits first: one still pending would connect the ended reviews again.
func TestExitEndsTheWaits(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	waitEnded := make(chan struct{})
	ended := make(chan bool, 1)
	edit := api.RequestEditorFn(func(ctx context.Context, req *http.Request) error {
		if strings.HasSuffix(req.URL.Path, "/wait") {
			context.AfterFunc(ctx, func() { close(waitEnded) })
		}
		if req.Method == http.MethodDelete {
			select {
			case <-waitEnded:
				ended <- true
			default:
				ended <- false
			}
		}
		return nil
	})
	w.edit.Store(&edit)
	review := w.sharedBy(t, "s1")
	w.wantListening(t, review, true)
	w.session.Close()
	if err := w.exited(); err != nil {
		t.Fatalf("Run = %v", err)
	}
	if !receive(t, ended, "end of the connection") {
		t.Error("the connection ended before the server's wait")
	}
	if !w.review(t, review).Ended() {
		t.Error("the review is open after the server exited, want it ended")
	}
	w.wantListening(t, review, false)
}

// What a server that wakes its sessions says never has the agent start a wait or wait again.
func TestAWokenAgentIsToldToEndItsTurn(t *testing.T) {
	w := newWakeFixture(t, "", nil, "")
	list, err := w.session.ListTools(context.Background(), nil)
	if err != nil {
		t.Fatal(err)
	}
	said := map[string]string{"instructions": w.session.InitializeResult().Instructions}
	for _, tool := range list.Tools {
		said[tool.Name] = tool.Description
	}
	said["share_doc's result"] = w.as(t, "s1", "share_doc", map[string]any{"path": "spec.md"})
	for name, s := range said {
		for _, not := range []string{"start `shit wait", "Prefer `shit wait", "wait again", "wait for comments again", "background command"} {
			if strings.Contains(s, not) {
				t.Errorf("%s: %q, want no %q", name, s, not)
			}
		}
	}
	for _, name := range []string{"instructions", "share_doc", "share_doc's result"} {
		if s := said[name]; !strings.Contains(s, "end your turn") && !strings.Contains(s, "End your turn") || !strings.Contains(s, woken) {
			t.Errorf("%s: %q, want it to say to end the turn and %q", name, s, woken)
		}
	}
}

// With no browser paired, a client that shows forms is sent to wait_for_comments once, which returns as
// soon as a browser is paired, through its form or not; the server's wait then wakes the session.
func TestWaitForCommentsReturnsOnceABrowserIsPaired(t *testing.T) {
	for _, p := range protocols {
		for _, how := range []string{"form", "elsewhere"} {
			t.Run(p.name+"/"+how, func(t *testing.T) {
				answer := answering("accept", "approve")
				if how == "elsewhere" {
					answer = answering("accept", "")
					if p.version != "" {
						// Left open, which only a form sent within the call can be withdrawn from.
						answer = func(context.Context) *mcp.ElicitResult { return nil }
					}
				}
				o := newOwner(answer)
				w := newWakeFixture(t, "", o.client(), p.version)
				if _, err := w.daemon.st.RemovePairedBrowsers(context.Background()); err != nil {
					t.Fatal(err)
				}
				out := w.as(t, "s1", "share_doc", map[string]any{"path": "spec.md"})
				review := sharedAs.FindStringSubmatch(out)[1]
				if want := "call wait_for_comments with review " + review + " once"; !strings.Contains(out, want) {
					t.Errorf("share_doc = %q, want it to say %q", out, want)
				}
				waiting := w.calling("s1", "wait_for_comments", map[string]any{"review": review})
				r := w.pendingRequest(t)
				o.form(t)
				if how == "elsewhere" {
					if res, err := w.client(t).ApprovePairingWithResponse(context.Background(), api.PairingRequestRef{Code: &r.Code}); err != nil || res.JSON200 == nil {
						t.Fatalf("approving by its code = %v %v", res, err)
					}
				}
				if got := receive(t, waiting, "result of wait_for_comments"); !strings.HasPrefix(got, "A browser is paired now") || !strings.Contains(got, "End your turn") {
					t.Errorf("wait_for_comments = %q, want it to say a browser is paired and to end the turn", got)
				}
				w.wantListening(t, review, true)
				w.ownerComments(t, review)
				w.wantWoken(t, wokenBy("s1", review))
			})
		}
	}
}

// The command gets its arguments filled in one pass and no input, isn't held up by a process it leaves
// running, and is stopped, with what it printed in the error, when it takes too long.
func TestWakeCommandRuns(t *testing.T) {
	// A test's own input is empty, so a command that inherited it would read nothing either.
	input, line, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := line.WriteString("a message of the client\n"); err != nil {
		t.Fatal(err)
	}
	stdin := os.Stdin
	os.Stdin = input
	t.Cleanup(func() {
		os.Stdin = stdin
		input.Close()
		line.Close()
	})
	for _, tt := range []struct {
		name    string
		command []string
		timeout time.Duration
		// want is in the error, none when empty.
		want string
	}{
		{name: "arguments", command: []string{"sh", "-c", `[ "$1" = "id={"notice} ] && [ "$2" = "hello; there" ]`, "sh", "id={session}", "{notice}"}},
		{name: "no input", command: []string{"sh", "-c", "! read line"}},
		{name: "leaves a process", command: []string{"sh", "-c", "sleep 30 & echo $! >&2"}},
		{name: "fails", command: []string{"sh", "-c", "echo no such session >&2; exit 3"}, want: "sh: exit status 3: no such session"},
		{name: "is gone", command: []string{"/nowhere/harness"}, want: "no such file"},
		{name: "takes too long", command: []string{"sleep", "60"}, timeout: 50 * time.Millisecond, want: "it ran for more than 50ms"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			timeout := tt.timeout
			if timeout == 0 {
				timeout = waitTimeout
			}
			s := newWakes(context.Background(), nil, Options{WakeCommand: tt.command, WakeTimeout: timeout})
			defer s.close()
			done := make(chan error, 1)
			go func() { done <- s.runCommand("{notice}", "hello; there") }()
			select {
			case err := <-done:
				if tt.want == "" && err != nil || tt.want != "" && (err == nil || !strings.Contains(err.Error(), tt.want)) {
					t.Errorf("runCommand = %v, want %q", err, tt.want)
				}
			case <-time.After(2 * waitTimeout):
				t.Fatal("runCommand didn't return")
			}
		})
	}
}
