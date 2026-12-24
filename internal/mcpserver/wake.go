package mcpserver

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/feedback"
)

// Waking: with a wake command, the server waits on the reviews its sessions name and runs the command
// when one has something for the agent, for a harness that can't wake its agent when a background command
// exits.

const (
	// SessionPlaceholder and NoticePlaceholder stand in the wake command's arguments for the session to
	// wake and what to tell it.
	SessionPlaceholder = "{session}"
	NoticePlaceholder  = "{notice}"
)

// DefaultWakeTimeout is how long one run of the wake command may take.
const DefaultWakeTimeout = 30 * time.Second

// wakeTries is how many times in a row the wake command fails before the server stops waking, wakePause
// apart.
const (
	wakeTries = 3
	wakePause = 3 * time.Second
)

// refusedPause is the pause before waiting again on a review whose wait the daemon refused, which may be
// for good, as when a newer daemon can't serve it.
const refusedPause = 30 * time.Second

// wakeOutput is how much of a failed wake command's output is logged.
const wakeOutput = 2 << 10

// wakes are the server's own waits, one per review. A wait_for_comments call on a review joins its wait
// rather than starting another: the daemon gives a file request to one wait alone, so a wait cancelled
// to make room for the call's could lose one.
type wakes struct {
	conn    *connection
	command []string
	timeout time.Duration
	after   func(time.Duration) <-chan time.Time

	// ctx bounds the waits, which run in loops.
	ctx    context.Context
	cancel context.CancelFunc
	loops  sync.WaitGroup

	mu sync.Mutex
	// changed is closed, and replaced, at each change of what follows.
	changed chan struct{}
	watches map[string]*watch
	// stopped is set once waking kept failing, or the server exits: no wait runs from then on.
	stopped bool
}

// watch is the server's wait on a review. Its fields are guarded by wakes.mu.
type watch struct {
	review string
	// session is the one whose call last named the review, which is woken.
	session string
	// held is what the wait received that no tool result has given the agent.
	held *api.WaitResult
	// told is set once the agent was told of something, until it reads all the threads: the server
	// doesn't wait meanwhile, so several comments wake it once.
	told bool
	// calls and reads count the wait_for_comments calls that joined the wait and the list_threads calls
	// being served: either may give the agent what the wait receives, which then wakes nobody.
	calls, reads int
	// down is why no wait runs, while the daemon is gone; refused is its answer to a wait it can't serve.
	down, refused error
	// ended is the daemon's refusal of a wait on a review that is finished or unknown.
	ended error
}

func newWakes(ctx context.Context, conn *connection, o Options) *wakes {
	s := &wakes{conn: conn, command: o.WakeCommand, timeout: o.WakeTimeout, after: o.After, changed: make(chan struct{}), watches: map[string]*watch{}}
	s.ctx, s.cancel = context.WithCancel(ctx)
	return s
}

// close ends the waits, and the wake commands running, and returns once they did.
func (s *wakes) close() {
	s.mu.Lock()
	s.stop()
	s.mu.Unlock()
	s.loops.Wait()
}

// stop has no wait run from now on, with mu held.
func (s *wakes) stop() {
	s.stopped = true
	s.cancel()
	s.broadcast()
}

// broadcast tells of a change, with mu held.
func (s *wakes) broadcast() {
	close(s.changed)
	s.changed = make(chan struct{})
}

func (s *wakes) working() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.stopped
}

// until returns once cond, called with mu held, is true, or timer fires. It reports whether the waits
// still run.
func (s *wakes) until(cond func() bool, timer <-chan time.Time) bool {
	for {
		s.mu.Lock()
		ok, changed := cond(), s.changed
		s.mu.Unlock()
		if ok {
			return s.ctx.Err() == nil
		}
		select {
		case <-s.ctx.Done():
			return false
		case <-timer:
			return true
		case <-changed:
		}
	}
}

// watch has the server wait on review, unless it does already, and wake session from now on.
func (s *wakes) watch(review, session string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.watching(review, session)
}

// watching is watch with mu held. It returns nil once stopped.
func (s *wakes) watching(review, session string) *watch {
	if s.stopped {
		return nil
	}
	w := s.watches[review]
	if w == nil {
		w = &watch{review: review}
		s.watches[review] = w
		s.loops.Go(func() { s.run(w) })
	}
	w.session = session
	return w
}

// run waits on w's review and wakes its session each time something arrives, until the review is
// finished or the waits stop.
func (s *wakes) run(w *watch) {
	for {
		if !s.until(func() bool { return w.ended != nil || w.held == nil && (!w.told || w.calls > 0) }, nil) {
			return
		}
		s.mu.Lock()
		ended := w.ended != nil
		s.mu.Unlock()
		if ended {
			return
		}
		cl, reached := s.conn.reachable()
		res, err := cl.WaitForCommentsWithResponse(s.ctx, w.review, &api.WaitForCommentsParams{})
		if err == nil && res.JSON200 != nil && hasNews(*res.JSON200) {
			// Kept even when the waits stopped meanwhile: the daemon gives a file request once.
			s.conn.setNotice(res.JSON200.Notice)
			s.mu.Lock()
			w.held = res.JSON200
			s.broadcast()
			s.mu.Unlock()
			if !s.wake(w) {
				return
			}
			continue
		}
		if s.ctx.Err() != nil {
			return
		}
		if err == nil && res.JSON404 != nil {
			s.end(w, refusal(res.JSON404, nil, "", nil))
			return
		}
		var pause <-chan time.Time
		s.mu.Lock()
		switch {
		case err != nil:
			w.down = err
		case res.JSON503 != nil:
			err = errors.New(res.JSON503.Message)
			w.down = err
		default:
			err = unexpected(res.Status(), res.Body)
			w.refused = err
			pause = s.after(refusedPause)
			s.broadcast()
		}
		s.mu.Unlock()
		slog.Warn("the wait on a review ended: waiting again once the daemon is reached, or after a pause if it refused the wait", "review", w.review, "err", err)
		select {
		case <-s.ctx.Done():
			return
		case <-reached:
		case <-pause:
		}
		// Before the loop waits for a reason to wait: a call that joins then would get the old refusal.
		s.mu.Lock()
		w.down, w.refused = nil, nil
		s.mu.Unlock()
	}
}

func hasNews(r api.WaitResult) bool {
	return r.NewComments > 0 || r.ToldEdits != nil || r.AccessRequests != nil
}

// wake runs the wake command for what w holds, unless a call gives it to the agent first. It reports
// whether the waits still run: they stop once the command failed wakeTries times in a row.
func (s *wakes) wake(w *watch) bool {
	given := func() bool { return w.held == nil || w.ended != nil }
	for try := 1; ; try++ {
		if !s.until(func() bool { return given() || w.calls == 0 && w.reads == 0 }, nil) {
			return false
		}
		s.mu.Lock()
		if given() {
			s.mu.Unlock()
			return true
		}
		session, text := w.session, notice(w.review, *w.held)
		s.mu.Unlock()

		err := s.runCommand(session, text)
		if s.ctx.Err() != nil {
			return false
		}
		s.mu.Lock()
		if err == nil {
			// Unless it read all the threads meanwhile.
			w.told = w.told || w.held != nil
			s.mu.Unlock()
			return true
		}
		if try == wakeTries {
			slog.Error("the wake command keeps failing: waking no session from now on", "tries", try, "err", err)
			s.stop()
			s.mu.Unlock()
			return false
		}
		s.mu.Unlock()
		slog.Warn("the wake command failed", "review", w.review, "try", try, "err", err)
		if !s.until(given, s.after(wakePause)) {
			return false
		}
	}
}

// notice tells the session what arrived on review. A harness may show it as the user's own words, so it
// is one of these texts and never holds anything a browser wrote.
// It says whose list_threads to call, since a harness may have a tool of that name too.
func notice(review string, news api.WaitResult) string {
	const (
		from = "Automatic notice from S.H.I.T., not typed by the user: "
		with = " with S.H.I.T.'s list_threads tool."
	)
	switch {
	case news.NewComments > 0:
		return from + "review " + review + " has new comments. Read them" + with
	case news.ToldEdits != nil:
		return from + "the user wants you to look at their edits of the doc in review " + review + ". Read them" + with
	default:
		return from + "review " + review + " has a file waiting for the user's approval. Read which" + with
	}
}

// runCommand runs the wake command once, with its output in the error when it fails.
func (s *wakes) runCommand(session, text string) error {
	ctx, cancel := context.WithTimeout(s.ctx, s.timeout)
	defer cancel()
	// In one pass, so a value that holds a placeholder stays as it is.
	fill := strings.NewReplacer(SessionPlaceholder, session, NoticePlaceholder, text)
	args := make([]string, len(s.command))
	for i, a := range s.command {
		args[i] = fill.Replace(a)
	}
	cmd := exec.CommandContext(ctx, args[0], args[1:]...)
	// A file rather than a pipe, which would hold Wait up, or break when closed, for a process the command
	// leaves running.
	out, err := os.CreateTemp("", "shit-wake-*")
	if err != nil {
		return fmt.Errorf("keeping the wake command's output: %w", err)
	}
	defer out.Close()
	os.Remove(out.Name())
	cmd.Stdout, cmd.Stderr = out, out
	err = cmd.Run()
	if err == nil {
		return nil
	}
	if ctx.Err() == context.DeadlineExceeded {
		err = fmt.Errorf("it ran for more than %v", s.timeout)
	}
	printed, _ := io.ReadAll(io.NewSectionReader(out, 0, wakeOutput))
	return fmt.Errorf("%s: %w: %s", args[0], err, printed)
}

// end ends w, whose review is finished or unknown.
func (s *wakes) end(w *watch, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	w.ended = err
	if s.watches[w.review] == w {
		delete(s.watches, w.review)
	}
	s.broadcast()
}

// finished ends the wait on review, which the agent finished.
func (s *wakes) finished(review string) {
	s.mu.Lock()
	w := s.watches[review]
	s.mu.Unlock()
	if w != nil {
		s.end(w, fmt.Errorf("review %s is finished", review))
	}
}

// unread reports whether something arrived on review since the agent last read all its threads.
func (s *wakes) unread(review string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	w := s.watches[review]
	return w != nil && (w.told || w.held != nil)
}

// reading is called before a list_threads call on review reaches the daemon. What it returns is called
// once the daemon answered: with whether it gave the threads, all of them or one, and returns the file
// requests the server held, for the call's result to give.
func (s *wakes) reading(review string) func(ok, all bool) *[]api.AccessRequest {
	s.mu.Lock()
	defer s.mu.Unlock()
	w := s.watches[review]
	if w == nil {
		return func(bool, bool) *[]api.AccessRequest { return nil }
	}
	w.reads++
	return func(ok, all bool) *[]api.AccessRequest {
		s.mu.Lock()
		defer s.mu.Unlock()
		defer s.broadcast()
		w.reads--
		if !ok {
			return nil
		}
		var requests *[]api.AccessRequest
		if w.held != nil {
			requests = w.held.AccessRequests
			// One thread's result says there is more to read.
			w.told = true
		}
		w.held = nil
		if all {
			w.told = false
		}
		return requests
	}
}

// join has a wait_for_comments call on review take the place of the server's wait, until poll gives it
// something or leave. It returns nil when the call is to wait by itself: once waking stopped, and when
// the call names no session and no wait of the server's runs on review.
func (s *wakes) join(review string, session *string) *watch {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.stopped {
		return nil
	}
	w := s.watches[review]
	if session != nil {
		w = s.watching(review, *session)
	}
	if w == nil {
		return nil
	}
	w.calls++
	s.broadcast()
	return w
}

// errStopped is poll's once waking stopped, and the call is to wait by itself.
var errStopped = errors.New("the server waits no more")

// poll is what a call that joined w returns: what w's wait received, or why it ended. Either way the call
// has left w. With neither, changed is closed once there may be one.
func (s *wakes) poll(w *watch) (news *api.WaitResult, changed <-chan struct{}, err error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	switch {
	case w.held != nil:
		news, w.held, w.told = w.held, nil, true
	case w.ended != nil:
		err = w.ended
	case s.stopped:
		err = errStopped
	case w.refused != nil:
		err = w.refused
	default:
		return nil, s.changed, nil
	}
	w.calls--
	s.broadcast()
	return news, nil, err
}

// leave ends a call that joined w and returns nothing of it, so the server's wait goes on. It returns why
// no wait ran, if so. The call waited, so the agent had nothing left to read.
func (s *wakes) leave(w *watch) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	w.calls--
	w.told = false
	s.broadcast()
	return w.down
}

// takeHeld returns what the server's wait on review received that no call gave the agent.
func (s *wakes) takeHeld(review string) *api.WaitResult {
	s.mu.Lock()
	defer s.mu.Unlock()
	w := s.watches[review]
	if w == nil || w.held == nil {
		return nil
	}
	held := w.held
	w.held, w.told = nil, true
	return held
}

// joinedWait is a wait_for_comments call on a review the server waits on, or starts to: it returns what
// that wait receives.
type joinedWait struct {
	tools
	req      *mcp.CallToolRequest
	c        *api.ClientWithResponses
	review   string
	secs     int64
	deadline time.Time
	// forms has the call ask the owner about pending pairing requests.
	forms bool
	// unpaired has the call return once a browser is paired: it began with none.
	unpaired bool
}

// run fails with errStopped when the call is to wait by itself.
func (j joinedWait) run(ctx context.Context) (*mcp.CallToolResult, error) {
	session := j.sessionLabel(j.req)
	if session == nil {
		j.unpaired = false
	} else if !j.unpaired {
		paired, err := browserPaired(ctx, j.c)
		if err != nil {
			slog.Warn("checking whether a browser is paired", "err", err)
		}
		j.unpaired = err == nil && !paired
	}
	var tick <-chan time.Time
	if j.forms || j.unpaired {
		ticker := time.NewTicker(formPoll)
		defer ticker.Stop()
		tick = ticker.C
	}
	var w *watch
	var timeout <-chan time.Time
	leave := func() error {
		if w == nil {
			return nil
		}
		return j.wakes.leave(w)
	}
	for check := j.forms || j.unpaired; ; {
		var claimed []api.PairingRequest
		if check && j.forms {
			var err error
			if claimed, err = j.tools.forms.claim(ctx, j.c); err != nil {
				slog.Warn("checking the pairing requests to ask about", "err", err)
			}
		}
		if len(claimed) > 0 && j.req.ProtocolVersion() >= multiRoundTrip {
			leave()
			j.named(j.req, j.review)
			return inputRequests(claimed, j.deadline, j.unpaired), nil
		}
		// Joined after the first check, so a call that returns forms at once leaves the wait as it was.
		if w == nil {
			w = j.wakes.join(j.review, session)
		}
		if len(claimed) > 0 {
			j.ask(ctx, claimed)
		}
		if w == nil {
			return nil, errStopped
		}
		if timeout == nil {
			timeout = j.after(time.Until(j.deadline))
		}
		news, changed, err := j.wakes.poll(w)
		switch {
		case err != nil:
			return nil, err
		case news != nil && session == nil:
			return j.text(feedback.Waited(j.command, j.review, *news, true)), nil
		case news != nil:
			return j.text(feedback.WaitedThenWoken(j.command, j.review, *news)), nil
		}
		if check && j.unpaired {
			if paired, err := browserPaired(ctx, j.c); err == nil && paired {
				leave()
				return j.text(fmt.Sprintf("A browser is paired now, so the user can open review %s. End your turn, unless the run ends with it: you're woken when the user comments.\n", j.review)), nil
			}
		}
		check = false
		select {
		case <-ctx.Done():
			leave()
			return nil, ctx.Err()
		case <-timeout:
			if err := leave(); err != nil {
				return nil, fmt.Errorf("waiting on review %s: %w", j.review, err)
			}
			return j.text(j.timedOut(session)), nil
		case <-tick:
			check = true
		case <-changed:
		}
	}
}

// ask sends the forms about rs within the call, and has a call that began unpaired withdraw them once a
// browser is paired another way.
func (j joinedWait) ask(ctx context.Context, rs []api.PairingRequest) {
	if !j.unpaired {
		j.tools.forms.ask(ctx, nil, j.req.Session, j.c, rs)
		return
	}
	asking, answered := context.WithCancel(ctx)
	defer answered()
	paired := make(chan struct{})
	go func() {
		tick := time.NewTicker(formPoll)
		defer tick.Stop()
		for {
			select {
			case <-asking.Done():
				return
			case <-tick.C:
			}
			if ok, err := browserPaired(asking, j.c); err == nil && ok {
				close(paired)
				return
			}
		}
	}()
	j.tools.forms.ask(ctx, paired, j.req.Session, j.c, rs)
}

func (j joinedWait) timedOut(session *string) string {
	switch {
	case session == nil:
		return noComments(j.review, j.secs)
	case j.unpaired:
		return fmt.Sprintf("No browser was paired within %d seconds. End your turn. Once the user opens the link, you can approve their browser yourself. %s\n", j.secs, approveCode(j.command))
	}
	return fmt.Sprintf("No new comments on %s within %d seconds. End your turn, unless the run ends with it: you're woken when the user comments.\n", j.review, j.secs)
}

// noComments is what a wait_for_comments call of an agent nothing wakes returns when it times out.
func noComments(review string, secs int64) string {
	return fmt.Sprintf("No new comments on %s within %d seconds; call wait_for_comments again to keep listening.\n", review, secs)
}
