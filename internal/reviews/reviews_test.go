package reviews

import (
	"context"
	"crypto/ecdh"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

type fakeClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []*fakeTimer
}

type fakeTimer struct {
	at time.Time
	f  func()
}

func (c *fakeClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *fakeClock) AfterFunc(d time.Duration, f func()) func() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	tm := &fakeTimer{at: c.now.Add(d), f: f}
	c.timers = append(c.timers, tm)
	return func() bool {
		c.mu.Lock()
		defer c.mu.Unlock()
		for i, other := range c.timers {
			if other == tm {
				c.timers = append(c.timers[:i], c.timers[i+1:]...)
				return true
			}
		}
		return false
	}
}

// Advance moves the time on by d, and runs the timers due then, in the caller.
func (c *fakeClock) Advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	var due []*fakeTimer
	kept := c.timers[:0]
	for _, tm := range c.timers {
		if tm.at.After(c.now) {
			kept = append(kept, tm)
		} else {
			due = append(due, tm)
		}
	}
	c.timers = kept
	c.mu.Unlock()
	for _, tm := range due {
		tm.f()
	}
}

type harness struct {
	svc   *Service
	st    *store.Store
	clock *fakeClock
	// reg serves devices' connections, whose requests go to the service's endpoints, which router holds.
	reg      *connections.Registry
	router   *appapi.Router
	instance *ecdh.PublicKey
	dbPath   string
	// work is the agent's working directory, a real path.
	work    string
	outside string
	// ticks drives every watch's polls, and polled reports each poll done.
	ticks   chan time.Time
	polled  chan struct{}
	stopped chan struct{}
	// listened reports each wait that counts as listening.
	listened chan struct{}
	// failRead holds an error the watch's next read of the doc fails with.
	failRead chan error
	// pauseRead holds a channel the next read of the doc, once done, sends on, then waits on again
	// before returning.
	pauseRead chan chan struct{}
	// sharing is what the service start makes shares reviews with; nil for one that shares none.
	sharing *Sharing
}

// newHarness starts a service on a new store, with a registry that browsers paired in the store connect
// to. opts configure the store.
func newHarness(t *testing.T, opts ...store.Option) *harness {
	t.Helper()
	base, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	h := &harness{
		clock:     &fakeClock{now: time.Date(2026, 12, 6, 10, 0, 0, 0, time.UTC)},
		work:      filepath.Join(base, "work"),
		outside:   filepath.Join(base, "outside"),
		ticks:     make(chan time.Time),
		polled:    make(chan struct{}),
		stopped:   make(chan struct{}, 10),
		listened:  make(chan struct{}, 10),
		failRead:  make(chan error, 1),
		pauseRead: make(chan chan struct{}, 1),
	}
	h.start(t, filepath.Join(base, "shit.db"), opts...)
	h.write(t, "docs/spec.md", "# Spec")
	h.write(t, "docs/other.md", "# Other")
	h.write(t, "notes.txt", "notes")
	if err := os.MkdirAll(h.outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(h.outside, "secret.md"), []byte("secret"), 0o644); err != nil {
		t.Fatal(err)
	}
	return h
}

// start opens the store at path and starts the service and the registry on it, as the daemon does, until
// stop or the test's end.
func (h *harness) start(t *testing.T, path string, opts ...store.Option) {
	t.Helper()
	ctx := context.Background()
	opts = append([]store.Option{store.WithClock(h.clock.Now), store.WithReviewsDeleted(func(d []store.DeletedReview) { h.svc.ReviewsDeleted(d) })}, opts...)
	st, err := store.Open(ctx, path, opts...)
	if err != nil {
		t.Fatal(err)
	}
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	h.st, h.instance, h.dbPath = st, key.PublicKey(), path
	router := appapi.NewRouter()
	h.router = router
	guests := appapi.NewGuestRouter()
	h.reg = connections.New(router.Serve, connections.WithGuard(router.Guard), connections.WithGuests(guests))
	h.svc = New(func(handle string) string { return "http://127.0.0.1:7331/r/" + handle }, appapi.NewBus(h.reg), func(s *Service) {
		s.clock = h.clock
		s.sharing = h.sharing
		s.accessURL = func(id string) string { return "http://127.0.0.1:7331/access/" + id }
		s.ticker = func() (<-chan time.Time, func()) { return h.ticks, func() { h.stopped <- struct{}{} } }
		s.polled = func() { h.polled <- struct{}{} }
		s.listened = func() { h.listened <- struct{}{} }
		s.readWatched = func(root, name string) (files.Doc, error) {
			select {
			case err := <-h.failRead:
				return files.Doc{}, err
			default:
			}
			d, err := files.Read(root, name)
			select {
			case paused := <-h.pauseRead:
				paused <- struct{}{}
				<-paused
			default:
			}
			return d, err
		}
	})
	h.svc.RegisterAPI(router)
	h.svc.RegisterGuestAPI(guests)
	h.reg.OnSharingEnded(h.svc.SharingEnded)
	if err := h.svc.Start(ctx, st); err != nil {
		t.Fatal(err)
	}
	if err := h.reg.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(h.stop)
}

// stop stops what start started, as the daemon does. Stopping again does nothing.
func (h *harness) stop() {
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	h.reg.Close(ctx)
	h.svc.Stop()
	h.st.Close()
}

func (h *harness) path(name string) string { return filepath.Join(h.work, name) }

func (h *harness) write(t *testing.T, name, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(h.path(name)), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(h.path(name), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) appendTo(t *testing.T, name, content string) {
	t.Helper()
	f, err := os.OpenFile(h.path(name), os.O_WRONLY|os.O_APPEND, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(content); err != nil {
		t.Fatal(err)
	}
}

func (h *harness) share(t *testing.T, path string) Shared {
	t.Helper()
	sh, err := h.svc.Share(context.Background(), Share{WorkingDir: h.work, Path: path, AgentConnection: "conn-1"})
	if err != nil {
		t.Fatal(err)
	}
	return sh
}

// poll runs one poll of the watch and waits until it is done.
func (h *harness) poll(t *testing.T) {
	t.Helper()
	select {
	case h.ticks <- time.Time{}:
	case <-time.After(waitTimeout):
		t.Fatal("no watch polling")
	}
	select {
	case <-h.polled:
	case <-time.After(waitTimeout):
		t.Fatal("poll not done")
	}
}

// settle runs the polls that see a change and let it settle.
func (h *harness) settle(t *testing.T) {
	t.Helper()
	for range settlePolls + 1 {
		h.poll(t)
	}
}

func (h *harness) watch(t *testing.T, handle string) *Subscription {
	t.Helper()
	sub, err := h.svc.WatchDoc(context.Background(), handle)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(sub.Close)
	return sub
}

func next(t *testing.T, sub *Subscription) DocEvent {
	t.Helper()
	select {
	case ev, ok := <-sub.Events():
		if !ok {
			t.Fatal("events closed")
		}
		return ev
	default:
		t.Fatal("no event")
		return DocEvent{}
	}
}

func noEvent(t *testing.T, sub *Subscription) {
	t.Helper()
	select {
	case ev := <-sub.Events():
		t.Fatalf("event %q %v, want none", ev.Content, ev.Err)
	default:
	}
}

func wantContent(t *testing.T, ev DocEvent, want string) {
	t.Helper()
	if ev.Err != nil || string(ev.Content) != want {
		t.Fatalf("event = %q %v, want %q", ev.Content, ev.Err, want)
	}
}

func TestShare(t *testing.T) {
	h := newHarness(t)
	// The agent may reach its working directory through a symlink; the review keeps the real path.
	alias := filepath.Join(filepath.Dir(h.work), "alias")
	if err := os.Symlink(h.work, alias); err != nil {
		t.Fatal(err)
	}
	sh, err := h.svc.Share(context.Background(), Share{WorkingDir: alias, Path: "docs/../docs/spec.md", AgentConnection: "conn-1"})
	if err != nil {
		t.Fatal(err)
	}
	if sh.Link != "http://127.0.0.1:7331/r/"+sh.Handle {
		t.Errorf("link = %q, want the link of handle %q", sh.Link, sh.Handle)
	}
	r, err := h.st.Review(context.Background(), sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if r.RootDir != h.work || r.DocPath != "docs/spec.md" || r.AgentConnection != "conn-1" || r.Ended() {
		t.Errorf("review = %+v, want root %q, doc docs/spec.md, connection conn-1, open", r, h.work)
	}
}

// handles generates the given handles in order, repeating the last.
func handles(hs ...string) store.Option {
	return store.WithHandles(func() string {
		h := hs[0]
		if len(hs) > 1 {
			hs = hs[1:]
		}
		return h
	})
}

func TestShareWithTakenHandle(t *testing.T) {
	h := newHarness(t, handles("aaaaaaaa", "aaaaaaaa", "bbbbbbbb"))
	for _, want := range []string{"aaaaaaaa", "bbbbbbbb"} {
		if sh := h.share(t, "docs/spec.md"); sh.Handle != want {
			t.Errorf("handle = %q, want %q", sh.Handle, want)
		}
	}
}

func TestShareGivesUpOnTakenHandles(t *testing.T) {
	calls := 0
	h := newHarness(t, store.WithHandles(func() string {
		// A share that never gave up would hang the test.
		if calls++; calls > 100 {
			return "bbbbbbbb"
		}
		return "aaaaaaaa"
	}))
	h.share(t, "docs/spec.md")
	sh, err := h.svc.Share(context.Background(), Share{WorkingDir: h.work, Path: "docs/other.md", AgentConnection: "conn-1"})
	// One handle for the first share, then 5 tries.
	if err == nil || calls != 6 {
		t.Fatalf("Share = %+v, %v after %d handles; want an error after 6", sh, err, calls)
	}
}

// Reviews shared by an earlier release have 26-character handles.
func TestLongHandle(t *testing.T) {
	ctx := context.Background()
	const long = "X57T6PB4OIWW5AFO3HHTFG4FBP"
	h := newHarness(t, handles(long))
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, long)
	d.createThread(t, "th", sh.Handle, redisInV1)
	read, err := h.svc.AgentThreads(ctx, long, 0)
	if err != nil || len(read.Threads) != 1 {
		t.Fatalf("threads = %+v, %v; want the owner's", read, err)
	}
	d.event(t, &appv1.CommentPickedUp{})
	if err := h.svc.Finish(ctx, long, false); err != nil {
		t.Fatal(err)
	}
	d.event(t, &appv1.ReviewDeleted{})
}

func TestShareRefuses(t *testing.T) {
	h := newHarness(t)
	h.write(t, "file", "")
	tests := []struct {
		name  string
		share Share
		want  error
	}{
		{name: "relative working directory", share: Share{WorkingDir: "work", Path: "docs/spec.md", AgentConnection: "c"}},
		{name: "missing working directory", share: Share{WorkingDir: h.path("nope"), Path: "docs/spec.md", AgentConnection: "c"}},
		{name: "working directory is a file", share: Share{WorkingDir: h.path("file"), Path: "spec.md", AgentConnection: "c"}},
		{name: "no agent connection", share: Share{WorkingDir: h.work, Path: "docs/spec.md"}},
		{name: "not markdown", share: Share{WorkingDir: h.work, Path: "notes.txt", AgentConnection: "c"}, want: files.ErrNotMarkdown},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := h.svc.Share(context.Background(), tt.share)
			var refusal *Refusal
			if !errors.As(err, &refusal) {
				t.Fatalf("Share = %v, want a refusal", err)
			}
			if tt.want != nil && !errors.Is(err, tt.want) {
				t.Errorf("Share = %v, want %v", err, tt.want)
			}
		})
	}
}

func TestOpenAndWatchMarkReviewUsed(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	lastUsed := func() time.Time {
		t.Helper()
		r, err := h.st.Review(context.Background(), sh.Handle)
		if err != nil {
			t.Fatal(err)
		}
		return r.LastUsedAt
	}
	h.clock.Advance(time.Hour)
	if _, err := h.svc.OpenLinkedDoc(context.Background(), sh.Handle, "spec.md"); err != nil {
		t.Fatal(err)
	}
	if got := lastUsed(); !got.Equal(h.clock.Now()) {
		t.Errorf("last used after OpenLinkedDoc = %v, want %v", got, h.clock.Now())
	}
	h.clock.Advance(time.Hour)
	h.watch(t, sh.Handle)
	if got := lastUsed(); !got.Equal(h.clock.Now()) {
		t.Errorf("last used after WatchDoc = %v, want %v", got, h.clock.Now())
	}
}

func TestWatchDocChanges(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	sub := h.watch(t, sh.Handle)
	wantContent(t, sub.Current, "# Spec")

	h.write(t, "docs/spec.md", "# Spec v2")
	h.settle(t)
	wantContent(t, next(t, sub), "# Spec v2")

	// An editor saving by renaming a new file over the doc.
	h.write(t, "docs/spec.md.tmp", "# Spec v3")
	if err := os.Rename(h.path("docs/spec.md.tmp"), h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	h.settle(t)
	wantContent(t, next(t, sub), "# Spec v3")

	// Polls that see no change produce no event.
	h.settle(t)
	noEvent(t, sub)
}

func TestWatchDocWaitsForWritesToSettle(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	sub := h.watch(t, sh.Handle)

	h.write(t, "docs/spec.md", "# Spec v2\n")
	h.poll(t)
	h.appendTo(t, "docs/spec.md", "first part\n")
	h.poll(t)
	h.appendTo(t, "docs/spec.md", "second part\n")
	h.poll(t)
	noEvent(t, sub)
	for range settlePolls {
		h.poll(t)
	}
	wantContent(t, next(t, sub), "# Spec v2\nfirst part\nsecond part\n")
	noEvent(t, sub)
}

func TestWatchDocRetriesReadCaughtMidSwap(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	sub := h.watch(t, sh.Handle)

	h.write(t, "docs/spec.md", "# Spec v2")
	h.failRead <- files.ErrChanged
	h.settle(t)
	noEvent(t, sub)
	h.poll(t)
	wantContent(t, next(t, sub), "# Spec v2")
}

func TestWatchDocDeletedOrMoved(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	sub := h.watch(t, sh.Handle)

	if err := os.Remove(h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	h.settle(t)
	if ev := next(t, sub); !errors.Is(ev.Err, files.ErrMissing) || ev.Content != nil {
		t.Fatalf("event after delete = %q %v, want ErrMissing", ev.Content, ev.Err)
	}

	h.write(t, "docs/spec.md", "# Back")
	h.settle(t)
	wantContent(t, next(t, sub), "# Back")

	if err := os.Rename(h.path("docs"), h.path("moved")); err != nil {
		t.Fatal(err)
	}
	h.settle(t)
	if ev := next(t, sub); !errors.Is(ev.Err, files.ErrMissing) {
		t.Fatalf("event after move = %q %v, want ErrMissing", ev.Content, ev.Err)
	}
}

func TestWatchDocRefusesWhatFilesRefuses(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	sub := h.watch(t, sh.Handle)

	if err := os.Remove(h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(h.outside, "secret.md"), h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	h.settle(t)
	if ev := next(t, sub); !errors.Is(ev.Err, files.ErrOutsideRoot) || ev.Content != nil {
		t.Fatalf("event = %q %v, want ErrOutsideRoot", ev.Content, ev.Err)
	}
}

func TestWatchDocDeliversLatestToSlowSubscriber(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	sub := h.watch(t, sh.Handle)

	h.write(t, "docs/spec.md", "# Spec v2")
	h.settle(t)
	h.write(t, "docs/spec.md", "# Spec v3!")
	h.settle(t)
	wantContent(t, next(t, sub), "# Spec v3!")
	noEvent(t, sub)
}

func TestWatchDocSubscribers(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	first := h.watch(t, sh.Handle)

	h.write(t, "docs/spec.md", "# Spec v2")
	h.settle(t)
	// A later subscriber starts from the doc as the watch last read it, and shares its polls.
	second := h.watch(t, sh.Handle)
	wantContent(t, second.Current, "# Spec v2")
	wantContent(t, next(t, first), "# Spec v2")

	first.Close()
	if _, ok := <-first.Events(); ok {
		t.Error("closed subscription still has events")
	}
	h.write(t, "docs/spec.md", "# Spec three")
	h.settle(t)
	wantContent(t, next(t, second), "# Spec three")

	second.Close()
	select {
	case <-h.stopped:
	case <-time.After(waitTimeout):
		t.Fatal("watch still polling without subscribers")
	}
}

func TestWatchDocUnknownReview(t *testing.T) {
	h := newHarness(t)
	if _, err := h.svc.WatchDoc(context.Background(), "unknown"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("WatchDoc = %v, want ErrNotFound", err)
	}
}

func TestStopEndsWatches(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	sub := h.watch(t, sh.Handle)
	h.svc.Stop()
	if _, ok := <-sub.Events(); ok {
		t.Error("events not closed once stopped")
	}
	if _, err := h.svc.WatchDoc(context.Background(), sh.Handle); !errors.Is(err, ErrStopped) {
		t.Errorf("WatchDoc after Stop = %v, want ErrStopped", err)
	}
}
