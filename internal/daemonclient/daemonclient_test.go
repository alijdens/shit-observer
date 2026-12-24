package daemonclient

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/version"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

// TestMain lets TestDetached run this binary as the spawned daemon, which reports how it was started,
// or refuses to run.
func TestMain(m *testing.M) {
	if os.Getenv("DAEMONCLIENT_TEST_CHILD") == "refuse" {
		fmt.Println("level=INFO msg=starting")
		fmt.Fprintln(os.Stderr, "refused: why\n  what to do\n  or else")
		os.Exit(ExitRefused)
	}
	if os.Getenv("DAEMONCLIENT_TEST_CHILD") == "1" {
		// syscall has no Getsid on Linux.
		sid, _, errno := syscall.RawSyscall(syscall.SYS_GETSID, 0, 0, 0)
		if errno != 0 {
			panic(errno)
		}
		wd, err := os.Getwd()
		if err != nil {
			panic(err)
		}
		fmt.Printf("args=%s own-session=%t cwd=%s\n", strings.Join(os.Args[1:], " "), int(sid) == os.Getpid(), wd)
		fmt.Fprintln(os.Stderr, "on stderr")
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// fleet starts in-process daemons on one socket, as Spawn, and stops them when the test ends.
type fleet struct {
	path   string
	ctx    context.Context
	mu     sync.Mutex
	spawns int
	// started counts the daemons that got past the lock.
	started int
	exits   []chan struct{}
}

func newFleet(t *testing.T) *fleet {
	ctx, cancel := context.WithCancel(context.Background())
	f := &fleet{path: filepath.Join(sockettest.TempDir(t), "shit", "daemon.sock"), ctx: ctx}
	t.Cleanup(func() {
		cancel()
		f.mu.Lock()
		exits := f.exits
		f.mu.Unlock()
		for _, e := range exits {
			select {
			case <-e:
			case <-time.After(waitTimeout):
				t.Error("daemon didn't stop")
			}
		}
	})
	return f
}

func (f *fleet) spawn(version string) Spawn {
	return func() (*Process, error) {
		d := daemon.New(f.path, version)
		d.Register(daemon.Hook{Name: "count", Start: func(context.Context) error {
			f.mu.Lock()
			defer f.mu.Unlock()
			f.started++
			return nil
		}})
		exited := make(chan struct{})
		f.mu.Lock()
		f.spawns++
		f.exits = append(f.exits, exited)
		f.mu.Unlock()
		go func() {
			d.Run(f.ctx)
			close(exited)
		}()
		return &Process{Exited: exited}, nil
	}
}

func (f *fleet) counts() (spawns, started int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.spawns, f.started
}

func (f *fleet) options(version string) Options {
	return Options{SocketPath: f.path, Version: version, Spawn: f.spawn(version), Timeout: waitTimeout, LogPath: "/var/log/test.log"}
}

// runDaemon runs a daemon of version with hooks on the fleet's socket, outside of Connect, and returns
// its Run's result channel.
func (f *fleet) runDaemon(t *testing.T, version string, hooks ...daemon.Hook) <-chan error {
	t.Helper()
	d := daemon.New(f.path, version)
	for _, h := range hooks {
		d.Register(h)
	}
	ready := make(chan struct{})
	d.Register(daemon.Hook{Name: "ready", Start: func(context.Context) error { close(ready); return nil }})
	done := make(chan error, 1)
	exited := make(chan struct{})
	f.mu.Lock()
	f.exits = append(f.exits, exited)
	f.mu.Unlock()
	go func() {
		done <- d.Run(f.ctx)
		close(exited)
	}()
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("daemon stopped: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}
	return done
}

func assertVersion(t *testing.T, c *api.ClientWithResponses, want string) {
	t.Helper()
	v, err := c.GetVersionWithResponse(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if v.JSON200 == nil || v.JSON200.Version != want {
		t.Fatalf("GetVersion = %s %s, want version %s", v.Status(), v.Body, want)
	}
}

func TestConnectStartsDaemon(t *testing.T) {
	f := newFleet(t)
	c, err := Connect(context.Background(), f.options("1.0.0"))
	if err != nil {
		t.Fatal(err)
	}
	assertVersion(t, c, "1.0.0")
	if spawns, started := f.counts(); spawns != 1 || started != 1 {
		t.Errorf("spawns, started = %d, %d, want 1, 1", spawns, started)
	}
}

func TestConnectUsesRunningDaemon(t *testing.T) {
	f := newFleet(t)
	f.runDaemon(t, "1.0.0")
	c, err := Connect(context.Background(), f.options("1.0.0"))
	if err != nil {
		t.Fatal(err)
	}
	assertVersion(t, c, "1.0.0")
	if spawns, _ := f.counts(); spawns != 0 {
		t.Errorf("spawns = %d, want 0", spawns)
	}
}

func TestConcurrentConnectsShareOneDaemon(t *testing.T) {
	f := newFleet(t)
	const n = 5
	clients := make([]*api.ClientWithResponses, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := range n {
		wg.Go(func() {
			<-start
			clients[i], errs[i] = Connect(context.Background(), f.options("1.0.0"))
		})
	}
	close(start)
	wg.Wait()
	for i := range n {
		if errs[i] != nil {
			t.Fatalf("Connect %d = %v", i, errs[i])
		}
		assertVersion(t, clients[i], "1.0.0")
	}
	if _, started := f.counts(); started != 1 {
		t.Errorf("%d daemons started, want 1", started)
	}
}

// fakeBudget bounds Connect in place of a real timer: it fires when the test advances it past its
// duration, and signals reset on Reset.
type fakeBudget struct {
	mu         sync.Mutex
	d, elapsed time.Duration
	fire       func()
	reset      chan struct{}
}

func (b *fakeBudget) afterFunc(d time.Duration, f func()) budgetTimer {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.d, b.fire = d, f
	return b
}

func (b *fakeBudget) Reset(d time.Duration) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.d, b.elapsed = d, 0
	select {
	case b.reset <- struct{}{}:
	default:
	}
	return true
}

func (b *fakeBudget) Stop() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.fire = nil
	return true
}

func (b *fakeBudget) advance(dt time.Duration) {
	b.mu.Lock()
	b.elapsed += dt
	fire := b.fire
	if b.elapsed < b.d {
		fire = nil
	}
	b.mu.Unlock()
	if fire != nil {
		fire()
	}
}

func TestConnectReplacesOtherVersion(t *testing.T) {
	f := newFleet(t)
	// The old daemon is slow to stop: its socket is gone while it still holds the lock.
	entered, release := make(chan struct{}), make(chan struct{})
	old := f.runDaemon(t, "9.9.9-fake", daemon.Hook{Name: "slow", Stop: func(context.Context) error {
		close(entered)
		<-release
		return nil
	}})
	t.Cleanup(func() {
		select {
		case <-release:
		default:
			close(release)
		}
	})
	o := f.options("1.0.0")
	budget := &fakeBudget{reset: make(chan struct{}, 1)}
	o.afterFunc = budget.afterFunc
	connected := make(chan error, 1)
	var c *api.ClientWithResponses
	go func() {
		var err error
		c, err = Connect(context.Background(), o)
		connected <- err
	}()
	select {
	case <-entered:
	case <-time.After(waitTimeout):
		t.Fatal("old daemon not asked to stop")
	}
	select {
	case <-budget.reset:
	case <-time.After(waitTimeout):
		t.Fatal("budget not extended for the old daemon's stop")
	}
	// The start's budget runs out while the old daemon stops, which must not fail Connect.
	budget.advance(o.Timeout)
	// The window gives a Connect that doesn't wait for the lock the time to start daemons that can only
	// fail; one that waits starts none.
	time.Sleep(300 * time.Millisecond)
	if spawns, _ := f.counts(); spawns != 0 {
		t.Fatalf("spawns = %d while the old daemon was stopping, want 0", spawns)
	}
	close(release)
	select {
	case err := <-connected:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(waitTimeout):
		t.Fatal("Connect didn't return")
	}
	assertVersion(t, c, "1.0.0")
	select {
	case err := <-old:
		if err != nil {
			t.Errorf("old daemon's Run = %v, want a clean shutdown", err)
		}
	case <-time.After(waitTimeout):
		t.Error("old daemon still running")
	}
	if spawns, started := f.counts(); spawns != 1 || started != 1 {
		t.Errorf("spawns, started = %d, %d, want 1, 1", spawns, started)
	}
}

// A process older than the binary on disk spawns the newer version, and can never get its own.
func TestConnectFailsWhenSpawnStartsOtherVersion(t *testing.T) {
	f := newFleet(t)
	f.runDaemon(t, "2.0.0")
	o := f.options("1.0.0")
	o.Spawn = f.spawn("2.0.0")
	connected := make(chan error, 1)
	go func() {
		_, err := Connect(context.Background(), o)
		connected <- err
	}()
	var err error
	select {
	case err = <-connected:
	case <-time.After(waitTimeout):
		t.Fatal("Connect didn't fail at once")
	}
	if err == nil || !strings.Contains(err.Error(), "the one it started runs 2.0.0: shit was probably upgraded since this process started, restart it") {
		t.Fatalf("Connect = %v, want it to ask for a restart", err)
	}
	if spawns, _ := f.counts(); spawns != 1 {
		t.Errorf("spawns = %d, want 1", spawns)
	}
}

func TestConnectTimesOut(t *testing.T) {
	f := newFleet(t)
	o := f.options("1.0.0")
	o.Spawn = func() (*Process, error) { return &Process{Exited: make(chan struct{})}, nil }
	o.Timeout = 50 * time.Millisecond
	connected := make(chan error, 1)
	go func() {
		_, err := Connect(context.Background(), o)
		connected <- err
	}()
	var err error
	select {
	case err = <-connected:
	case <-time.After(waitTimeout):
		t.Fatal("Connect didn't time out")
	}
	if err == nil || !strings.Contains(err.Error(), "didn't answer within 50ms") || !strings.Contains(err.Error(), "/var/log/test.log") {
		t.Fatalf("Connect = %v, want a timeout naming the log", err)
	}
}

func TestConnectGivesUpOnDaemonExitingAtStart(t *testing.T) {
	f := newFleet(t)
	o := f.options("1.0.0")
	spawns := 0
	o.Spawn = func() (*Process, error) {
		spawns++
		exited := make(chan struct{})
		close(exited)
		return &Process{Exited: exited, Code: 1}, nil
	}
	_, err := Connect(context.Background(), o)
	if err == nil || !strings.Contains(err.Error(), "exited right after starting 3 times") || !strings.Contains(err.Error(), "/var/log/test.log") {
		t.Fatalf("Connect = %v, want it to give up naming the log", err)
	}
	if spawns != maxSpawns {
		t.Errorf("spawns = %d, want %d", spawns, maxSpawns)
	}
}

// A daemon that refuses to run isn't started again, and Connect fails with its reason alone.
func TestConnectFailsAtOnceOnDaemonRefusing(t *testing.T) {
	for _, tc := range []struct {
		name, refusal, want string
	}{
		{name: "with its reason", refusal: "refused: data too new\n  do this", want: "refused: data too new\n  do this"},
		{name: "without", want: "the daemon refused to run; see its log /var/log/test.log"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFleet(t)
			o := f.options("1.0.0")
			spawns := 0
			o.Spawn = func() (*Process, error) {
				spawns++
				exited := make(chan struct{})
				close(exited)
				return &Process{Exited: exited, Code: ExitRefused, Refusal: tc.refusal}, nil
			}
			_, err := Connect(context.Background(), o)
			var refused *RefusedError
			if !errors.As(err, &refused) || err.Error() != tc.want {
				t.Fatalf("Connect = %v, want a *RefusedError %q", err, tc.want)
			}
			if spawns != 1 {
				t.Errorf("spawns = %d, want 1", spawns)
			}
		})
	}
}

// advice ends the errors of a command that something, likely a sandbox, keeps from the daemon at path.
func advice(path string) string {
	return " (a sandbox may be blocking the daemon at " + path + ": run this command outside the sandbox, or have the user run it)"
}

// With no permission to connect to the socket, every call fails at once with the advice and starts no
// daemon.
func TestBlockedSocket(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root connects to any socket")
	}
	f := newFleet(t)
	f.runDaemon(t, "1.0.0")
	if err := os.Chmod(f.path, 0); err != nil {
		t.Fatal(err)
	}
	want := "can't connect to the daemon: permission denied" + advice(f.path)
	ctx := context.Background()
	for _, tc := range []struct {
		name, prefix string
		call         func() error
	}{
		{"Connect", "", func() error { _, err := Connect(ctx, f.options("1.0.0")); return err }},
		{"Reach", "daemon at " + f.path + ": ", func() error { _, err := Reach(ctx, f.path, "1.0.0"); return err }},
		{"Status", "daemon: ", func() error { _, _, err := Status(ctx, f.path); return err }},
		{"Stop", "daemon: ", func() error { _, err := Stop(ctx, f.path); return err }},
	} {
		if err := tc.call(); err == nil || err.Error() != tc.prefix+want {
			t.Errorf("%s = %v, want %q", tc.name, err, tc.prefix+want)
		}
	}
	if spawns, _ := f.counts(); spawns != 0 {
		t.Errorf("spawns = %d, want 0", spawns)
	}
}

// A daemon that can't start because a file can't be written isn't started again, and the advice follows
// the cause.
func TestConnectWhenTheDaemonCantWrite(t *testing.T) {
	exited := make(chan struct{})
	close(exited)
	for _, tc := range []struct {
		name    string
		process *Process
		err     error
		want    string
		advice  bool
	}{
		{name: "read-only file system", err: fmt.Errorf("create log directory: %w", &os.PathError{Op: "mkdir", Path: "/state", Err: syscall.EROFS}),
			want: "start the daemon: create log directory: mkdir /state: read-only file system", advice: true},
		{name: "no permission", err: &os.PathError{Op: "open", Path: "/state/daemon.log", Err: syscall.EACCES},
			want: "start the daemon: open /state/daemon.log: permission denied", advice: true},
		{name: "the daemon's own files", process: &Process{Exited: exited, Code: ExitUnwritable, Refusal: "its cause (its advice)"},
			want: "start the daemon: its cause (its advice)"},
		{name: "another error", err: &os.PathError{Op: "open", Path: "/state/daemon.log", Err: syscall.ENOSPC},
			want: "start the daemon: open /state/daemon.log: no space left on device"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFleet(t)
			o := f.options("1.0.0")
			spawns := 0
			o.Spawn = func() (*Process, error) {
				spawns++
				return tc.process, tc.err
			}
			want := tc.want
			if tc.advice {
				want += advice(f.path)
			}
			if _, err := Connect(context.Background(), o); err == nil || err.Error() != want {
				t.Errorf("Connect = %v, want %q", err, want)
			}
			if spawns != 1 {
				t.Errorf("spawns = %d, want 1", spawns)
			}
		})
	}
}

// The socket's directory and lock are the first of the daemon's files to be written.
func TestConnectWhenTheSocketDirCantBeWritten(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes any directory")
	}
	for _, tc := range []struct {
		name string
		// block takes the permission away, given the socket's directory.
		block func(t *testing.T, dir string)
		cause string
	}{
		{"directory", func(t *testing.T, dir string) {
			parent := filepath.Dir(dir)
			if err := os.Chmod(parent, 0o500); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.Chmod(parent, 0o700) })
		}, "create socket directory: mkdir "},
		{"lock", func(t *testing.T, dir string) {
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dir, "daemon.lock"), nil, 0); err != nil {
				t.Fatal(err)
			}
		}, "open lock file: open "},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFleet(t)
			tc.block(t, filepath.Dir(f.path))
			_, err := Connect(context.Background(), f.options("1.0.0"))
			if err == nil || !strings.HasPrefix(err.Error(), tc.cause) || !strings.HasSuffix(err.Error(), ": permission denied"+advice(f.path)) {
				t.Errorf("Connect = %v, want %q, the cause and the advice", err, tc.cause)
			}
			if spawns, _ := f.counts(); spawns != 0 {
				t.Errorf("spawns = %d, want 0", spawns)
			}
		})
	}
}

func TestConnectRefusesSocketDirOfSomeoneElse(t *testing.T) {
	f := newFleet(t)
	// A symlink stands in for a directory someone else controls (see socket.TestEnsurePrivateDirRefuses).
	if err := os.Symlink(sockettest.TempDir(t), filepath.Dir(f.path)); err != nil {
		t.Fatal(err)
	}
	_, err := Connect(context.Background(), f.options("1.0.0"))
	if err == nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("Connect = %v, want a refusal", err)
	}
	if spawns, _ := f.counts(); spawns != 0 {
		t.Errorf("spawns = %d, want 0", spawns)
	}
}

func TestStatus(t *testing.T) {
	f := newFleet(t)
	if v, running, err := Status(context.Background(), f.path); err != nil || running {
		t.Fatalf("Status without daemon = %+v, %v, %v, want not running", v, running, err)
	}
	if _, err := os.Lstat(filepath.Dir(f.path)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("Status created the socket directory (%v): it must not start a daemon", err)
	}
	commit := version.Commit
	version.Commit = "0123456789ab"
	t.Cleanup(func() { version.Commit = commit })
	f.runDaemon(t, "1.0.0")
	if v, running, err := Status(context.Background(), f.path); err != nil || !running || v.Version != "1.0.0" || v.Commit != "0123456789ab" {
		t.Fatalf("Status = %+v, %v, %v, want running 1.0.0 at 0123456789ab", v, running, err)
	}
}

func TestReach(t *testing.T) {
	f := newFleet(t)
	ctx := context.Background()
	// Started with this shit, as the shit on PATH may be another build.
	exe := cmdline.Quote(cmdline.Executable())
	_, err := Reach(ctx, f.path, "1.0.0")
	if want := "no daemon at " + f.path + ": start it with `" + exe + " daemon run --config <file>`"; err == nil || err.Error() != want {
		t.Fatalf("Reach without daemon = %v, want %q", err, want)
	}
	if _, err := os.Lstat(filepath.Dir(f.path)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("Reach created the socket directory (%v): it must not", err)
	}

	f.runDaemon(t, "1.0.0")
	c, err := Reach(ctx, f.path, "1.0.0")
	if err != nil {
		t.Fatal(err)
	}
	assertVersion(t, c, "1.0.0")

	_, err = Reach(ctx, f.path, "2.0.0")
	if want := "the daemon at " + f.path + " runs 1.0.0, this shit is 2.0.0: restart it with `" + exe + " daemon run --config <file>`"; err == nil || err.Error() != want {
		t.Fatalf("Reach of another version = %v, want %q", err, want)
	}
	assertVersion(t, c, "1.0.0")
	if c, err = Reach(ctx, f.path, ""); err != nil {
		t.Fatalf("Reach of any version = %v, want the daemon of 1.0.0", err)
	}
	assertVersion(t, c, "1.0.0")
	if spawns, _ := f.counts(); spawns != 0 {
		t.Errorf("Reach started %d daemons, want none", spawns)
	}
}

// A process older than the daemon a newer shit started connects to it, and doesn't stop it.
func TestConnectAnyVersionKeepsTheRunningDaemon(t *testing.T) {
	f := newFleet(t)
	done := f.runDaemon(t, "2.0.0")
	o := f.options("1.0.0")
	o.AnyVersion = true
	c, err := Connect(context.Background(), o)
	if err != nil {
		t.Fatal(err)
	}
	assertVersion(t, c, "2.0.0")
	select {
	case err := <-done:
		t.Fatalf("the daemon stopped (%v)", err)
	default:
	}
	if spawns, _ := f.counts(); spawns != 0 {
		t.Errorf("spawns = %d, want 0", spawns)
	}
}

func TestStopWaitsUntilDaemonExits(t *testing.T) {
	f := newFleet(t)
	if stopped, err := Stop(context.Background(), f.path); err != nil || stopped {
		t.Fatalf("Stop without daemon = %v, %v, want not stopped", stopped, err)
	}

	d := daemon.New(f.path, "1.0.0")
	ready, entered, release := make(chan struct{}), make(chan struct{}), make(chan struct{})
	d.Register(daemon.Hook{
		Name:  "slow",
		Start: func(context.Context) error { close(ready); return nil },
		Stop: func(context.Context) error {
			close(entered)
			<-release
			return nil
		},
	})
	done := make(chan error, 1)
	go func() { done <- d.Run(context.Background()) }()
	select {
	case <-ready:
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}

	type result struct {
		stopped bool
		err     error
	}
	stopDone := make(chan result, 1)
	go func() {
		stopped, err := Stop(context.Background(), f.path)
		stopDone <- result{stopped, err}
	}()
	select {
	case <-entered:
	case <-time.After(waitTimeout):
		t.Fatal("daemon not stopping")
	}
	// The window only gives a Stop that doesn't wait the time to return; one that waits never does.
	select {
	case <-stopDone:
		t.Fatal("Stop returned while the daemon was still stopping")
	case <-time.After(100 * time.Millisecond):
	}
	close(release)
	select {
	case r := <-stopDone:
		if r.err != nil || !r.stopped {
			t.Fatalf("Stop = %v, %v, want stopped", r.stopped, r.err)
		}
	case <-time.After(waitTimeout):
		t.Fatal("Stop didn't return")
	}
	if err := <-done; err != nil {
		t.Errorf("Run = %v, want nil", err)
	}
}

func TestDetached(t *testing.T) {
	t.Setenv("DAEMONCLIENT_TEST_CHILD", "1")
	logPath := filepath.Join(t.TempDir(), "state", "shit", "daemon.log")
	if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(logPath, []byte("earlier run\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p := detach(t, logPath)
	if p.Code != 0 {
		t.Errorf("Code = %d, want 0", p.Code)
	}

	out, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	// The earlier run is kept; the child runs `daemon run` in its own session, from /, with stdout and
	// stderr in the log.
	want := "earlier run\nargs=daemon run own-session=true cwd=/\non stderr\n"
	if string(out) != want {
		t.Errorf("log = %q, want %q", out, want)
	}
}

// A refusing daemon's reason is the last of its output: a line and the indented ones continuing it.
func TestDetachedReadsRefusal(t *testing.T) {
	t.Setenv("DAEMONCLIENT_TEST_CHILD", "refuse")
	logPath := filepath.Join(t.TempDir(), "daemon.log")
	if err := os.WriteFile(logPath, []byte("earlier: refused\n  then\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p := detach(t, logPath)
	if want := "refused: why\n  what to do\n  or else"; p.Code != ExitRefused || p.Refusal != want {
		t.Errorf("Code, Refusal = %d, %q, want %d, %q", p.Code, p.Refusal, ExitRefused, want)
	}
}

// detach runs this binary as Detached does, and waits until it exits.
func detach(t *testing.T, logPath string) *Process {
	t.Helper()
	p, err := Detached(os.Args[0], logPath)()
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-p.Exited:
	case <-time.After(waitTimeout):
		t.Fatal("child didn't exit")
	}
	return p
}

func TestStateDir(t *testing.T) {
	tests := []struct {
		name string
		goos string
		env  map[string]string
		want string
	}{
		{"linux state home", "linux", map[string]string{"XDG_STATE_HOME": "/s", "HOME": "/home/u"}, "/s/shit"},
		{"linux default", "linux", map[string]string{"HOME": "/home/u"}, "/home/u/.local/state/shit"},
		{"linux relative state home", "linux", map[string]string{"XDG_STATE_HOME": "s", "HOME": "/home/u"}, "/home/u/.local/state/shit"},
		{"macOS", "darwin", map[string]string{"XDG_STATE_HOME": "/s", "HOME": "/Users/u"}, "/Users/u/Library/Logs/shit"},
		{"no home", "linux", map[string]string{}, ""},
		{"macOS no home", "darwin", map[string]string{"HOME": "u"}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := stateDirFor(tt.goos, func(k string) string { return tt.env[k] })
			if tt.want == "" {
				if err == nil {
					t.Fatalf("stateDirFor = %q, want an error", got)
				}
				return
			}
			if err != nil || got != tt.want {
				t.Fatalf("stateDirFor = %q, %v, want %q", got, err, tt.want)
			}
		})
	}
}
