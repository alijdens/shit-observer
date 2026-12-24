package agents

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

// clock hands out timers that fire only when the test says.
type clock struct {
	mu      sync.Mutex
	timers  []*fakeTimer
	started chan time.Duration
}

type fakeTimer struct {
	c       *clock
	f       func()
	stopped bool
}

func (c *clock) afterFunc(d time.Duration, f func()) timer {
	c.mu.Lock()
	t := &fakeTimer{c: c, f: f}
	c.timers = append(c.timers, t)
	c.mu.Unlock()
	c.started <- d
	return t
}

func (t *fakeTimer) Stop() bool {
	t.c.mu.Lock()
	defer t.c.mu.Unlock()
	stopped := t.stopped
	t.stopped = true
	return !stopped
}

// fireAll runs every timer handed out, stopped or not, as a timer that fired while being stopped does.
func (c *clock) fireAll() {
	c.mu.Lock()
	ts := slices.Clone(c.timers)
	c.mu.Unlock()
	for _, t := range ts {
		t.f()
	}
}

// fire runs the timers that weren't stopped.
func (c *clock) fire() {
	for _, t := range c.running() {
		t.f()
	}
}

// running returns the timers that weren't stopped, stopping them.
func (c *clock) running() []*fakeTimer {
	c.mu.Lock()
	defer c.mu.Unlock()
	var ts []*fakeTimer
	for _, t := range c.timers {
		if !t.stopped {
			t.stopped = true
			ts = append(ts, t)
		}
	}
	return ts
}

// timerStarted waits for the next grace period to start.
func (c *clock) timerStarted(t *testing.T) {
	t.Helper()
	select {
	case d := <-c.started:
		if d != time.Minute {
			t.Fatalf("grace period %s, want %s", d, time.Minute)
		}
	case <-time.After(waitTimeout):
		t.Fatal("no grace period started")
	}
}

type fixture struct {
	r     *Registry
	clock *clock
	// counted reports each attach the registry counted.
	counted chan struct{}
	mu      sync.Mutex
	ended   []string
}

func newFixture(t *testing.T) *fixture {
	f := &fixture{clock: &clock{started: make(chan time.Duration, 10)}, counted: make(chan struct{}, 10)}
	f.r = New(time.Minute, func(_ context.Context, conn string) error {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.ended = append(f.ended, conn)
		return nil
	})
	f.r.afterFunc = f.clock.afterFunc
	f.r.counted = func() { f.counted <- struct{}{} }
	t.Cleanup(func() { f.r.Close(context.Background()) })
	return f
}

func (f *fixture) endedConns() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return slices.Clone(f.ended)
}

// attach attaches conn until the returned function is called, which returns Attach's error.
func (f *fixture) attach(t *testing.T, conn string) (detach func() error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- f.r.Attach(ctx, conn) }()
	f.waitCounted(t)
	return func() error {
		cancel()
		select {
		case err := <-done:
			return err
		case <-time.After(waitTimeout):
			t.Fatal("Attach didn't return")
			return nil
		}
	}
}

// waitCounted waits until an Attach counted its connection attached: Known can't tell.
func (f *fixture) waitCounted(t *testing.T) {
	t.Helper()
	select {
	case <-f.counted:
	case <-time.After(waitTimeout):
		t.Fatal("not attached")
	}
}

func (f *fixture) attached(conn string) int {
	f.r.mu.Lock()
	defer f.r.mu.Unlock()
	if c, ok := f.r.conns[conn]; ok {
		return c.attached
	}
	return 0
}

func register(t *testing.T, r *Registry) string {
	t.Helper()
	id, err := r.Register(Info{})
	if err != nil {
		t.Fatal(err)
	}
	return id
}

func TestEndsOnceDetachedPastTheGracePeriod(t *testing.T) {
	f := newFixture(t)
	id := register(t, f.r)
	if !f.r.Known(id) {
		t.Fatal("a registered connection is unknown")
	}
	// Registered and never attached, it counts down nothing.
	f.clock.fire()
	if got := f.endedConns(); len(got) != 0 {
		t.Fatalf("ended %q before it was ever attached", got)
	}

	detach := f.attach(t, id)
	if err := detach(); !errors.Is(err, context.Canceled) {
		t.Fatalf("Attach = %v, want its context's error", err)
	}
	f.clock.timerStarted(t)
	if got := f.endedConns(); len(got) != 0 {
		t.Fatalf("ended %q before the grace period passed", got)
	}
	f.clock.fire()
	if got := f.endedConns(); !slices.Equal(got, []string{id}) {
		t.Fatalf("ended %q, want %q", got, id)
	}
	if f.r.Known(id) {
		t.Error("an ended connection is still known")
	}
	if err := f.r.Attach(context.Background(), id); !errors.Is(err, ErrUnknown) {
		t.Errorf("Attach of an ended connection = %v, want ErrUnknown", err)
	}
}

func TestAttachingWithinTheGracePeriodKeepsTheConnection(t *testing.T) {
	f := newFixture(t)
	id := register(t, f.r)
	f.attach(t, id)()
	f.clock.timerStarted(t)

	// The timer fires as the connection attaches again: it is the old one, and ends nothing.
	detach := f.attach(t, id)
	f.clock.fireAll()
	if got := f.endedConns(); len(got) != 0 {
		t.Fatalf("ended %q while attached again", got)
	}

	// Two attaches: the connection stays attached until the last one ends.
	other := f.attach(t, id)
	detach()
	f.clock.fireAll()
	if got := f.endedConns(); len(got) != 0 {
		t.Fatalf("ended %q while one attach remains", got)
	}
	other()
	f.clock.timerStarted(t)
	f.clock.fire()
	if got := f.endedConns(); !slices.Equal(got, []string{id}) {
		t.Fatalf("ended %q, want %q", got, id)
	}
}

func TestOpenGivesKnownConnectionsTheGracePeriod(t *testing.T) {
	f := newFixture(t)
	f.r.Open([]string{"kept", "gone"})
	f.clock.timerStarted(t)
	f.clock.timerStarted(t)
	if !f.r.Known("kept") || !f.r.Known("gone") {
		t.Fatal("opened connections are unknown")
	}
	f.attach(t, "kept")
	f.clock.fire()
	if got := f.endedConns(); !slices.Equal(got, []string{"gone"}) {
		t.Fatalf("ended %q, want only the connection that didn't attach", got)
	}
}

func TestEnd(t *testing.T) {
	f := newFixture(t)
	id := register(t, f.r)
	detach := f.attach(t, id)
	if err := f.r.End(context.Background(), id); err != nil {
		t.Fatal(err)
	}
	if got := f.endedConns(); !slices.Equal(got, []string{id}) {
		t.Fatalf("ended %q, want %q at once", got, id)
	}
	// The attach that outlives the end starts no grace period for the connection it no longer is.
	detach()
	f.clock.fireAll()
	if got := f.endedConns(); len(got) != 1 {
		t.Fatalf("ended %q, want the connection ended once", got)
	}
	if err := f.r.End(context.Background(), id); !errors.Is(err, ErrUnknown) {
		t.Errorf("End of an ended connection = %v, want ErrUnknown", err)
	}
}

// Closing, as when the daemon stops, ends the attaches and counts down no grace period, so the
// connections keep their reviews for the next daemon.
func TestCloseEndsAttachesWithoutEndingConnections(t *testing.T) {
	f := newFixture(t)
	id := register(t, f.r)
	done := make(chan error, 1)
	go func() { done <- f.r.Attach(context.Background(), id) }()
	f.waitCounted(t)
	f.r.Close(context.Background())
	select {
	case err := <-done:
		if !errors.Is(err, ErrClosed) {
			t.Fatalf("Attach = %v, want ErrClosed", err)
		}
	case <-time.After(waitTimeout):
		t.Fatal("Attach didn't return")
	}
	f.clock.fireAll()
	if got := f.endedConns(); len(got) != 0 {
		t.Fatalf("ended %q, want none", got)
	}
	if _, err := f.r.Register(Info{}); !errors.Is(err, ErrClosed) {
		t.Errorf("Register = %v, want ErrClosed", err)
	}
}

// An attach the daemon ends as it stops counts down no grace period.
func TestAttachEndedByStoppingStartsNoGracePeriod(t *testing.T) {
	f := newFixture(t)
	id := register(t, f.r)
	ctx, cancel := context.WithCancelCause(context.Background())
	done := make(chan error, 1)
	go func() { done <- f.r.Attach(ctx, id) }()
	f.waitCounted(t)
	cancel(ErrClosed)
	select {
	case <-done:
	case <-time.After(waitTimeout):
		t.Fatal("Attach didn't return")
	}
	if f.attached(id) != 0 {
		t.Fatal("still attached")
	}
	select {
	case <-f.clock.started:
		t.Fatal("a grace period started")
	default:
	}
}

func TestWarningOnlyForAnotherVersion(t *testing.T) {
	for _, tt := range []struct {
		info Info
		want string
	}{
		{Info{PluginVersion: "1.5.0", Harness: "claude-code"}, ""},
		{Info{Harness: "claude-code"}, ""},
		{Info{PluginVersion: "1.4.0", Harness: "claude-code"},
			"the S.H.I.T. plugin in this session is from 1.4.0 and `shit` is 1.5.0: restart the session, or run `shit setup claude-code` if that doesn't fix it"},
		{Info{PluginVersion: "1.4.0"},
			"the S.H.I.T. plugin in this session is from 1.4.0 and `shit` is 1.5.0: restart the session, or run `shit setup` for your harness if that doesn't fix it"},
	} {
		if got := tt.info.Warning("1.5.0", "shit"); got != tt.want {
			t.Errorf("%+v.Warning(1.5.0) = %q, want %q", tt.info, got, tt.want)
		}
	}
	// Another daemon's plugin is set up again with that daemon's executable.
	info := Info{PluginVersion: "1.4.0", Harness: "claude-code"}
	want := "the S.H.I.T. plugin in this session is from 1.4.0 and `shit` is 1.5.0: restart the session, or run `SHIT_DAEMON=/tmp/d.sock /opt/shit setup claude-code` if that doesn't fix it"
	if got := info.Warning("1.5.0", "SHIT_DAEMON=/tmp/d.sock /opt/shit"); got != want {
		t.Errorf("%+v.Warning(1.5.0) for another daemon = %q, want %q", info, got, want)
	}
}

// The agent's name shows as one short line of text, whatever the integration gives.
func TestName(t *testing.T) {
	for in, want := range map[string]string{
		"Claude":             "Claude",
		"":                   "",
		"  Claude \t Code\n": "Claude Code",
		// A NUL, a zero-width space and an escape.
		"Clau\x00de\xe2\x80\x8b\x1b[31m": "Claude[31m",
		"Cl\xffaude":                     "Claude",
		// A line separator.
		" \xe2\x80\xa8 ":                      "",
		strings.Repeat("é", MaxName+5):        strings.Repeat("é", MaxName),
		strings.Repeat("a", MaxName-1) + " b": strings.Repeat("a", MaxName-1),
	} {
		if got := Name(in); got != want {
			t.Errorf("Name(%q) = %q, want %q", in, got, want)
		}
	}
}

// A connection hears of each version once, and the others hear of it too.
func TestNotifyOncePerConnection(t *testing.T) {
	r := New(Grace, func(context.Context, string) error { return nil })
	a, err := r.Register(Info{})
	if err != nil {
		t.Fatal(err)
	}
	b, err := r.Register(Info{})
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		conn, version string
		want          bool
	}{
		{a, "0.8.0", true},
		{a, "0.8.0", false},
		{b, "0.8.0", true},
		{a, "0.8.1", true},
		{a, "0.8.1", false},
		{"unknown", "0.8.1", false},
	} {
		if got := r.Notify(tt.conn, tt.version); got != tt.want {
			t.Errorf("Notify(%s, %s) = %v, want %v", tt.conn, tt.version, got, tt.want)
		}
	}
}

func TestUpdateNotice(t *testing.T) {
	for _, tt := range []struct {
		breaking, isDefault bool
		want                string
	}{
		{false, true, "shit 0.7.3 is available (this daemon runs 0.7.2). Tell the user, and run `shit update` only once they agree; their agent sessions need a restart after it."},
		{true, true, "shit 0.7.3 is available (this daemon runs 0.7.2), a breaking release. Tell the user, and run `shit update` only once they agree; their agent sessions need a restart after it."},
		// `shit update` restarts only the default daemon.
		{false, false, "shit 0.7.3 is available (this daemon runs 0.7.2). Tell the user, who updates this daemon's build and restarts the daemon by hand; their agent sessions need a restart after it."},
	} {
		if got := UpdateNotice("0.7.3", "0.7.2", tt.breaking, tt.isDefault); got != tt.want {
			t.Errorf("UpdateNotice(breaking %v, default %v) = %q, want %q", tt.breaking, tt.isDefault, got, tt.want)
		}
	}
}

// TestUpdateRecordsWhatAConnectionServes records what a connection says it serves, at registration or
// since, as a connection a previous daemon knew tells this one.
func TestUpdateRecordsWhatAConnectionServes(t *testing.T) {
	f := newFixture(t)
	a, err := f.r.Register(Info{Session: "s1"})
	if err != nil {
		t.Fatal(err)
	}
	b := register(t, f.r)
	if info, _ := f.r.Info(a); info.Session != "s1" {
		t.Errorf("Info(a) = %+v, want what Register recorded", info)
	}
	if err := f.r.Update(b, Info{Session: "s1", PluginVersion: "1.4.0"}); err != nil {
		t.Fatal(err)
	}
	if info, _ := f.r.Info(b); info != (Info{Session: "s1", PluginVersion: "1.4.0"}) {
		t.Errorf("Info(b) = %+v, want what Update recorded", info)
	}
	if err := f.r.Update("nope", Info{}); !errors.Is(err, ErrUnknown) {
		t.Errorf("Update of an unknown connection = %v, want ErrUnknown", err)
	}
}

func TestGraceFromEnv(t *testing.T) {
	for _, tt := range []struct {
		env  string
		want time.Duration
		ok   bool
	}{
		{"", Grace, true},
		{"250ms", 250 * time.Millisecond, true},
		{"0s", 0, false},
		{"-1s", 0, false},
		{"10", 0, false},
	} {
		got, err := GraceFromEnv(func(string) string { return tt.env })
		if (err == nil) != tt.ok || got != tt.want {
			t.Errorf("GraceFromEnv(%q) = %s, %v; want %s, ok %v", tt.env, got, err, tt.want, tt.ok)
		}
	}
}
