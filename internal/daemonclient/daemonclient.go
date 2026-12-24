// Package daemonclient connects commands to the daemon, starting it on demand and replacing one of
// another version, and reports or stops a running one.
package daemonclient

import (
	"context"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/socket"
)

const (
	// requestTimeout bounds each request to the daemon while connecting, stopping or reporting.
	requestTimeout = 5 * time.Second
	// StopTimeout bounds waiting for a daemon to exit once asked to; it outlasts the daemon's own
	// bound on stopping.
	StopTimeout = 15 * time.Second
	// minPoll and maxPoll bound the interval between checks while waiting for a daemon to answer or exit.
	minPoll = 10 * time.Millisecond
	maxPoll = 200 * time.Millisecond
	// maxSpawns bounds how often Connect starts a daemon, so one that exits at start isn't restarted in
	// a loop. A daemon that loses the lock to another one exits too, hence more than one.
	maxSpawns = 3
)

// ExitRefused is the exit code of a daemon that refuses to run, as on data a newer shit wrote. The last
// thing it writes is why: a line, and the indented lines that continue it. Connect doesn't start it again.
const ExitRefused = 3

// ExitUnwritable is the exit code of a daemon that couldn't start for lack of permission to write its
// files (CantWrite). It writes a *socket.BlockedError last, as with ExitRefused, and Connect doesn't start
// it again either.
const ExitUnwritable = 4

// Spawn starts a daemon.
type Spawn func() (*Process, error)

// Process is a daemon a Spawn started.
type Process struct {
	// Exited is closed once it has exited, and Code and Refusal are set by then.
	Exited <-chan struct{}
	// Code is its exit code.
	Code int
	// Refusal is why it didn't run, when Code is ExitRefused or ExitUnwritable.
	Refusal string
}

// RefusedError is Connect's error when the daemon it started refused to run. Its text is the daemon's
// reason.
type RefusedError struct{ Reason string }

func (e *RefusedError) Error() string { return e.Reason }

// NotRunningError is Reach's error when no daemon answers on Socket.
type NotRunningError struct {
	Socket string
	// Executable is the shit to start it with, this process's: the shit on PATH may be another build.
	Executable string
}

func (e *NotRunningError) Error() string {
	return fmt.Sprintf("no daemon at %s: start it with `%s daemon run --config <file>`", e.Socket, cmdline.Quote(e.Executable))
}

// Options configure Connect.
type Options struct {
	// SocketPath is the daemon's socket.
	SocketPath string
	// Version is the version the daemon must run; one of another version is asked to shut down.
	Version string
	// AnyVersion accepts a daemon of any version, and never asks one to shut down: a process that ran
	// for a while, like an MCP server, may be older than the daemon a newer shit started, which it must
	// not stop.
	AnyVersion bool
	// Spawn starts a daemon when none answers.
	Spawn Spawn
	// Timeout bounds starting a daemon. Replacing one of another version adds up to StopTimeout for it
	// to exit.
	Timeout time.Duration
	// LogPath, when set, is where the failure message sends the user.
	LogPath string
	// afterFunc, when set, replaces time.AfterFunc for Timeout, so tests can run out the budget.
	afterFunc func(time.Duration, func()) budgetTimer
}

// budgetTimer is the part of *time.Timer that bounds Connect.
type budgetTimer interface {
	Reset(time.Duration) bool
	Stop() bool
}

// Connect returns a client of the daemon on o.SocketPath that runs o.Version, or any version with
// o.AnyVersion. When no daemon answers, it starts one with o.Spawn and waits until it answers; when one
// of another version answers without o.AnyVersion, it asks it to shut down and starts one of o.Version. Each daemon takes the socket's lock before listening,
// so concurrent calls end up with one daemon, which they all connect to. Once it has started a daemon,
// one of another version answering means o.Spawn doesn't start o.Version (the binary was replaced since
// this process started), and Connect fails at once. It also does, with a *socket.BlockedError or
// the text of the daemon's, when it has no permission to connect or to start a daemon.
func Connect(ctx context.Context, o Options) (*api.ClientWithResponses, error) {
	if err := socket.EnsurePrivateDir(filepath.Dir(o.SocketPath)); err != nil {
		return nil, startError(o, err)
	}
	c, err := socket.NewClient(o.SocketPath)
	if err != nil {
		return nil, err
	}
	budget := o.Timeout
	deadline, cancel := context.WithCancel(ctx)
	defer cancel()
	afterFunc := o.afterFunc
	if afterFunc == nil {
		afterFunc = func(d time.Duration, f func()) budgetTimer { return time.AfterFunc(d, f) }
	}
	timer := afterFunc(budget, cancel)
	defer timer.Stop()

	var (
		// proc is nil until this call starts a daemon.
		proc          *Process
		spawns        int
		askedShutdown string
		last          error
		blocked       *socket.BlockedError
	)
	poll := minPoll
	for {
		v, err := getVersion(deadline, c)
		switch {
		case err == nil && (v == o.Version || o.AnyVersion):
			return c, nil
		case err == nil && spawns > 0:
			return nil, fmt.Errorf("this process needs a daemon of version %s, but the one it started runs %s: shit was probably upgraded since this process started, restart it", o.Version, v)
		case err == nil:
			last = fmt.Errorf("a daemon of version %s is running, not %s", v, o.Version)
			if askedShutdown != v {
				if err := shutdown(deadline, c); err != nil {
					last = fmt.Errorf("asking the daemon of version %s to shut down: %w", v, err)
				} else {
					askedShutdown = v
					// It may take up to StopTimeout to exit, which the start's budget doesn't cover.
					budget = StopTimeout + o.Timeout
					timer.Reset(budget)
				}
			}
		case errors.As(err, &blocked):
			return nil, blocked
		default:
			last = err
			if proc != nil && isClosed(proc.Exited) {
				// Starting it again would only fail again.
				switch proc.Code {
				case ExitRefused:
					return nil, refused(o, proc.Refusal)
				case ExitUnwritable:
					return nil, fmt.Errorf("start the daemon: %w", refused(o, proc.Refusal))
				}
			}
			if proc == nil || isClosed(proc.Exited) {
				// A daemon holding the lock is starting or stopping: starting another would only fail.
				locked, err := socket.IsLocked(socket.LockPath(o.SocketPath))
				if err != nil {
					return nil, startError(o, err)
				}
				if !locked {
					if spawns == maxSpawns {
						return nil, withLog(o, fmt.Errorf("the daemon exited right after starting %d times", spawns))
					}
					if proc, err = o.Spawn(); err != nil {
						return nil, startError(o, fmt.Errorf("start the daemon: %w", err))
					}
					spawns++
				}
			}
		}
		select {
		case <-deadline.Done():
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, withLog(o, fmt.Errorf("the daemon didn't answer within %s (last: %w)", budget, last))
		case <-time.After(poll):
		}
		poll = min(2*poll, maxPoll)
	}
}

// Reach returns a client of the daemon on socketPath, which must run version, or any version when it is
// empty. It never starts or replaces a daemon, nor creates the socket's directory: such a daemon is
// started by hand.
func Reach(ctx context.Context, socketPath, version string) (*api.ClientWithResponses, error) {
	c, err := socket.NewClient(socketPath)
	var v string
	if err == nil {
		v, err = getVersion(ctx, c)
	}
	switch {
	case socket.IsNotRunning(err):
		return nil, &NotRunningError{Socket: socketPath, Executable: cmdline.Executable()}
	case err != nil:
		return nil, fmt.Errorf("daemon at %s: %w", socketPath, err)
	case version != "" && v != version:
		return nil, fmt.Errorf("the daemon at %s runs %s, this shit is %s: restart it with `%s daemon run --config <file>`", socketPath, v, version, cmdline.Quote(cmdline.Executable()))
	}
	return c, nil
}

// CantWrite tells whether err is a file that can't be written: a read-only file system, or no permission.
func CantWrite(err error) bool {
	var pe *fs.PathError
	return errors.As(err, &pe) && (errors.Is(pe, fs.ErrPermission) || errors.Is(pe, syscall.EROFS))
}

// startError is err, which keeps a daemon from starting, as a *socket.BlockedError when it's that a file
// can't be written.
func startError(o Options, err error) error {
	if CantWrite(err) {
		return &socket.BlockedError{Socket: o.SocketPath, Err: err}
	}
	return err
}

func withLog(o Options, err error) error {
	if o.LogPath == "" {
		return err
	}
	return fmt.Errorf("%w; see its log %s", err, o.LogPath)
}

func refused(o Options, reason string) error {
	if reason == "" {
		reason = withLog(o, errors.New("the daemon refused to run")).Error()
	}
	return &RefusedError{Reason: reason}
}

func isClosed(c <-chan struct{}) bool {
	select {
	case <-c:
		return true
	default:
		return false
	}
}

func getVersion(ctx context.Context, c *api.ClientWithResponses) (string, error) {
	v, err := getVersionInfo(ctx, c)
	return v.Version, err
}

func getVersionInfo(ctx context.Context, c *api.ClientWithResponses) (api.Version, error) {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	resp, err := c.GetVersionWithResponse(ctx)
	if err != nil {
		return api.Version{}, bareBlocked(err)
	}
	if resp.JSON200 == nil {
		return api.Version{}, fmt.Errorf("version: %s", resp.Status())
	}
	return *resp.JSON200, nil
}

// bareBlocked is a request's error without the request's URL, which means nothing to the user, when it is
// a *socket.BlockedError.
func bareBlocked(err error) error {
	var blocked *socket.BlockedError
	if errors.As(err, &blocked) {
		return blocked
	}
	return err
}

func shutdown(ctx context.Context, c *api.ClientWithResponses) error {
	ctx, cancel := context.WithTimeout(ctx, requestTimeout)
	defer cancel()
	resp, err := c.ShutdownWithResponse(ctx)
	if err != nil {
		return bareBlocked(err)
	}
	if resp.StatusCode() != http.StatusAccepted {
		return fmt.Errorf("shutdown: %s", resp.Status())
	}
	return nil
}

// Status returns the version and commit of the daemon on socketPath, and false when none answers. It
// never starts one.
func Status(ctx context.Context, socketPath string) (v api.Version, running bool, err error) {
	c, err := socket.NewClient(socketPath)
	if err == nil {
		v, err = getVersionInfo(ctx, c)
	}
	if socket.IsNotRunning(err) {
		return api.Version{}, false, nil
	}
	if err != nil {
		return api.Version{}, false, fmt.Errorf("daemon: %w", err)
	}
	return v, true, nil
}

// Stop asks the daemon on socketPath to shut down and waits until it has exited, and returns false
// when none answers.
func Stop(ctx context.Context, socketPath string) (stopped bool, err error) {
	c, err := socket.NewClient(socketPath)
	if err == nil {
		err = shutdown(ctx, c)
	}
	if socket.IsNotRunning(err) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("daemon: %w", err)
	}
	ctx, cancel := context.WithTimeout(ctx, StopTimeout)
	defer cancel()
	// The daemon holds its lock until it has stopped.
	for poll := minPoll; ; poll = min(2*poll, maxPoll) {
		locked, err := socket.IsLocked(socket.LockPath(socketPath))
		if err != nil {
			return false, err
		}
		if !locked {
			return true, nil
		}
		select {
		case <-ctx.Done():
			return false, fmt.Errorf("the daemon didn't stop within %s: %w", StopTimeout, ctx.Err())
		case <-time.After(poll):
		}
	}
}

// Detached returns a Spawn that runs `exe daemon run` in its own session, so it outlives the command
// and the terminal, with its output appended to logPath, where it finds the reason of a daemon that
// didn't run.
func Detached(exe, logPath string) Spawn {
	return func() (*Process, error) {
		if err := os.MkdirAll(filepath.Dir(logPath), 0o700); err != nil {
			return nil, fmt.Errorf("create log directory: %w", err)
		}
		log, err := os.OpenFile(logPath, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0o600)
		if err != nil {
			return nil, fmt.Errorf("open log: %w", err)
		}
		defer log.Close()
		info, err := log.Stat()
		if err != nil {
			return nil, fmt.Errorf("open log: %w", err)
		}
		cmd := exec.Command(exe, "daemon", "run")
		cmd.Stdout, cmd.Stderr = log, log
		// Not the caller's directory, which the daemon would otherwise keep busy.
		cmd.Dir = "/"
		cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
		if err := cmd.Start(); err != nil {
			return nil, err
		}
		exited := make(chan struct{})
		p := &Process{Exited: exited}
		go func() {
			defer close(exited)
			cmd.Wait()
			p.Code = cmd.ProcessState.ExitCode()
			if p.Code == ExitRefused || p.Code == ExitUnwritable {
				p.Refusal = lastMessage(logPath, info.Size())
			}
		}()
		return p, nil
	}
}

// lastMessage is the last line not indented of what was appended to logPath past offset, with the
// indented lines that continue it, or empty if it can't be read.
func lastMessage(logPath string, offset int64) string {
	f, err := os.Open(logPath)
	if err != nil {
		return ""
	}
	defer f.Close()
	out, err := io.ReadAll(io.NewSectionReader(f, offset, math.MaxInt64-offset))
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.TrimRight(string(out), "\n"), "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		if lines[i] != "" && !strings.HasPrefix(lines[i], " ") {
			return strings.Join(lines[i:], "\n")
		}
	}
	return ""
}

// LogPath is the daemon's log file in the current user's state directory.
func LogPath() (string, error) {
	dir, err := stateDirFor(runtime.GOOS, os.Getenv)
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "daemon.log"), nil
}

func stateDirFor(goos string, getenv func(string) string) (string, error) {
	home := getenv("HOME")
	if goos == "darwin" {
		if !filepath.IsAbs(home) {
			return "", errors.New("can't find the state directory: HOME is not set to an absolute path")
		}
		return filepath.Join(home, "Library", "Logs", "shit"), nil
	}
	// A relative value is ignored, as the XDG base directory spec says.
	if base := getenv("XDG_STATE_HOME"); filepath.IsAbs(base) {
		return filepath.Join(base, "shit"), nil
	}
	if !filepath.IsAbs(home) {
		return "", errors.New("can't find the state directory: neither XDG_STATE_HOME nor HOME is set to an absolute path")
	}
	return filepath.Join(home, ".local", "state", "shit"), nil
}
