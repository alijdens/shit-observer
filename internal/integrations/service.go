package integrations

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

// RefreshTimeout bounds the refresh a daemon runs when it starts, so a harness's CLI that hangs doesn't
// keep it going for long.
var RefreshTimeout = time.Minute

// ErrUnknownHarness means no harness has the name setup was asked for.
var ErrUnknownHarness = errors.New("unknown harness")

// Service sets up and refreshes one daemon's integrations, with its settings, in a directory of its data
// dir. It sets up and refreshes only integrations that run its own executable, so another build that
// runs a daemon never swaps an integration's version back and forth.
type Service struct {
	dir       string
	harnesses []Harness
	// socket and dataDir are the daemon's: its socket, empty for the default daemon, and its data dir.
	socket, dataDir string
	version         string
	// exe is this process's executable, symlinks resolved; empty when it can't be found.
	exe string
	// mine tells whether a setup runs exe, which only then is refreshed.
	mine func(Settings) bool

	mu sync.Mutex
	// running tells the refresh Start began is running.
	running bool
	last    RefreshStatus
	// refreshed is closed once the refresh Start began has ended.
	refreshed chan struct{}
}

// NewService returns the service of the integrations in dir, for hs, of the daemon at socket (empty for the
// default daemon) with its data in dataDir.
func NewService(dir string, hs []Harness, socket, dataDir, version string) *Service {
	s := &Service{dir: dir, harnesses: hs, socket: socket, dataDir: dataDir, version: version}
	if exe, err := os.Executable(); err == nil {
		s.exe, _ = filepath.EvalSymlinks(exe)
	}
	s.mine = func(st Settings) bool {
		path, err := resolve(st.Command())
		return err == nil && s.exe != "" && path == s.exe
	}
	return s
}

// SetupResult is what a setup did.
type SetupResult struct {
	Harness Harness
	Target  Target
	Version string
	// Changed tells whether it installed anything; it doesn't when the setup was current.
	Changed bool
	// Notes are what the harness said it did besides installing.
	Notes []string
	// Refreshed are the other setups it refreshed.
	Refreshed []Refreshed
}

// Setup sets the harness named name up at scope (empty for the harness's default) for a setup run in dir,
// then refreshes the other setups, so one that failed at the start is tried again. It refuses when the
// integration doesn't run this executable.
func (s *Service) Setup(ctx context.Context, name, scope, dir string) (SetupResult, error) {
	i := slices.IndexFunc(s.harnesses, func(h Harness) bool { return h.Name() == name })
	if i < 0 {
		return SetupResult{}, fmt.Errorf("%w %q", ErrUnknownHarness, name)
	}
	h := s.harnesses[i]
	st, err := h.NewSettings(Inputs{Socket: s.socket, DataDir: s.dataDir, Executable: s.exe, Scope: scope, Project: dir})
	if err != nil {
		return SetupResult{}, err
	}
	if err := s.runs(h, st.Command()); err != nil {
		return SetupResult{}, err
	}
	changed, notes, err := Setup(ctx, s.dir, h, st, s.version)
	if err != nil {
		return SetupResult{}, err
	}
	slog.Info("integration set up", "harness", h.Title(), "setup", st.ID(), "version", s.version, "changed", changed)
	return SetupResult{
		Harness:   h,
		Target:    st.Target(),
		Version:   s.version,
		Changed:   changed,
		Notes:     notes,
		Refreshed: s.refresh(ctx),
	}, nil
}

// Undo undoes every setup recorded, whichever executable it runs, and forgets them.
func (s *Service) Undo(ctx context.Context) ([]Recorded, error) {
	done, err := Undo(ctx, s.dir, s.harnesses)
	for _, r := range done {
		args := []any{"harness", r.Harness.Title(), "setup", r.Settings.ID()}
		if r.Err != nil {
			slog.Warn("undoing integration failed, forgotten anyway", append(args, "err", r.Err)...)
		} else {
			slog.Info("integration undone", args...)
		}
	}
	return done, err
}

// Refusal is a setup refused, with why.
type Refusal struct{ msg string }

func (r *Refusal) Error() string { return r.msg }

// runs refuses, with which binary to set h up with, when command isn't this executable.
func (s *Service) runs(h Harness, command string) error {
	if s.exe == "" {
		return &Refusal{"can't tell which binary this daemon runs, to check it is the one the integration runs"}
	}
	path, err := resolve(command)
	if err != nil {
		return &Refusal{fmt.Sprintf("the %s integration runs %s, which isn't found (%v): put it on PATH", h.Title(), command, err)}
	}
	if path == s.exe {
		return nil
	}
	runs := command
	if !strings.ContainsRune(command, '/') {
		runs = fmt.Sprintf("the %s on PATH, %s,", command, path)
	}
	return &Refusal{fmt.Sprintf("the %s integration runs %s and this daemon runs %s: run setup with %s, from a daemon it runs, so the integration comes from the shit it runs", h.Title(), runs, s.exe, path)}
}

// resolve is the executable command names, a bare name through PATH or a path, with symlinks resolved.
func resolve(command string) (string, error) {
	path, err := exec.LookPath(command)
	if err != nil {
		return "", err
	}
	return filepath.EvalSymlinks(path)
}

// RefreshStatus is the outcome of the latest refresh.
type RefreshStatus struct {
	// Running tells a refresh is running, whose outcome replaces this one.
	Running bool
	// Refreshed are the setups the latest refresh updated, failed to update or skipped.
	Refreshed []Refreshed
	// Err is why the latest refresh failed as a whole.
	Err error
}

// Status is the outcome of the latest refresh.
func (s *Service) Status() RefreshStatus {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.last
	st.Running = s.running
	return st
}

// Start refreshes the integrations set up with another version in the background, as a daemon of a new
// version starts, until ctx is done or RefreshTimeout passes. It returns at once when none is.
func (s *Service) Start(ctx context.Context) error {
	s.refreshed = make(chan struct{})
	stale, err := Stale(s.dir, s.harnesses, s.version)
	if err != nil || !stale {
		s.record(nil, err, false)
		close(s.refreshed)
		return nil
	}
	s.mu.Lock()
	s.running = true
	s.mu.Unlock()
	go func() {
		defer close(s.refreshed)
		ctx, cancel := context.WithTimeout(ctx, RefreshTimeout)
		defer cancel()
		done, err := Refresh(ctx, s.dir, s.harnesses, s.version, s.mine)
		s.record(done, err, true)
	}()
	return nil
}

// Stop waits for the refresh Start began, which ends once Start's ctx is done.
func (s *Service) Stop(context.Context) error {
	if s.refreshed != nil {
		<-s.refreshed
	}
	return nil
}

// refresh refreshes the setups done with another version that run this executable, logs the outcome and
// keeps it unless there was nothing to refresh, and returns it.
func (s *Service) refresh(ctx context.Context) []Refreshed {
	done, err := Refresh(ctx, s.dir, s.harnesses, s.version, s.mine)
	if len(done) > 0 || err != nil {
		s.record(done, err, false)
	}
	return done
}

// record keeps the outcome of a refresh, and of the one Start began when started, then logs it: once it is
// logged, Status reports it.
func (s *Service) record(done []Refreshed, err error, started bool) {
	s.mu.Lock()
	s.last = RefreshStatus{Refreshed: done, Err: err}
	if started {
		s.running = false
	}
	s.mu.Unlock()
	for _, r := range done {
		args := []any{"harness", r.Harness.Title(), "setup", r.Settings.ID(), "version", s.version}
		switch {
		case r.Skipped:
			slog.Info("integration not refreshed: it runs another shit", append(args, "command", r.Settings.Command(), "executable", s.exe)...)
		case errors.Is(r.Err, ErrNotInstalled):
			slog.Info("integration not installed any more, forgotten", args...)
		case r.Err != nil:
			slog.Warn("refreshing integration failed, tried again at the next start or setup", append(args, "err", r.Err)...)
		default:
			slog.Info("integration refreshed", args...)
		}
	}
	if err != nil {
		slog.Warn("refreshing the integrations failed, tried again at the next start or setup", "err", err)
	}
}
