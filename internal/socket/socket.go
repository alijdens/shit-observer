// Package socket locates the daemon's local socket, keeps its directory private to the owner, and
// connects clients to it. The directory's permissions are what make the socket one only the owner can
// open.
package socket

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"syscall"

	"github.com/alijdens/shit-observer/internal/api"
)

// Dir is the directory holding the current user's daemon socket.
func Dir() string {
	return dirFor(runtime.GOOS, os.Getenv, os.Getuid())
}

// Path is the current user's daemon socket.
func Path() string {
	return filepath.Join(Dir(), "daemon.sock")
}

func dirFor(goos string, getenv func(string) string, uid int) string {
	// A relative value is ignored, as the XDG base directory spec says.
	base := ""
	switch goos {
	case "darwin":
		base = getenv("TMPDIR")
	default:
		base = getenv("XDG_RUNTIME_DIR")
	}
	if filepath.IsAbs(base) {
		return filepath.Join(base, "shit")
	}
	// /tmp is shared by every user, hence the uid in the name.
	return "/tmp/shit-" + strconv.Itoa(uid)
}

// EnsurePrivateDir creates dir with mode 0700, or makes an existing one owned by the current user
// 0700. It refuses anything else in its place: a directory owned by someone else, who could then
// replace the socket, a symlink, or a file.
func EnsurePrivateDir(dir string) error {
	return ensurePrivateDir(dir, os.Getuid())
}

func ensurePrivateDir(dir string, uid int) error {
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
		return fmt.Errorf("create socket directory: %w", err)
	}
	info, err := ownDir(dir, uid)
	if err != nil {
		return err
	}
	// Also after Mkdir, which the umask may have narrowed further.
	if info.Mode().Perm() != 0o700 {
		if err := os.Chmod(dir, 0o700); err != nil {
			return fmt.Errorf("socket directory %s can't be made private: %w", dir, err)
		}
	}
	return checkPrivateDir(dir, uid)
}

func checkPrivateDir(dir string, uid int) error {
	info, err := ownDir(dir, uid)
	if err != nil {
		return err
	}
	if perm := info.Mode().Perm(); perm != 0o700 {
		return fmt.Errorf("socket directory %s is not private: mode %04o, want 0700", dir, perm)
	}
	return nil
}

func ownDir(dir string, uid int) (fs.FileInfo, error) {
	info, err := os.Lstat(dir)
	if err != nil {
		return nil, fmt.Errorf("socket directory: %w", err)
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("socket directory %s is not a directory (%s)", dir, info.Mode().Type())
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return nil, fmt.Errorf("socket directory %s: can't read its owner", dir)
	}
	if int(st.Uid) != uid {
		return nil, fmt.Errorf("socket directory %s is owned by uid %d, not by this user (uid %d)", dir, st.Uid, uid)
	}
	return info, nil
}

// NewClient returns a local API client that talks to the daemon over the socket at path. It refuses
// a socket whose directory isn't private to the current user, since whoever controls that directory
// could stand in for the daemon. It doesn't connect: a missing daemon shows on the first request, and
// IsNotRunning tells that error apart. A connection refused for lack of permission fails the request
// with a *BlockedError.
func NewClient(path string) (*api.ClientWithResponses, error) {
	var d net.Dialer
	return newClient(path, d.DialContext)
}

func newClient(path string, dial func(ctx context.Context, network, address string) (net.Conn, error)) (*api.ClientWithResponses, error) {
	if err := checkPrivateDir(filepath.Dir(path), os.Getuid()); err != nil {
		return nil, err
	}
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			c, err := dial(ctx, "unix", path)
			var errno syscall.Errno
			if errors.Is(err, fs.ErrPermission) && errors.As(err, &errno) {
				// The errno alone: the rest names the socket, as BlockedError does.
				return nil, &BlockedError{Socket: path, Err: fmt.Errorf("can't connect to the daemon: %w", errno)}
			}
			return c, err
		},
	}}
	// The host is never resolved: every connection goes to the socket.
	return api.NewClientWithResponses("http://shit", api.WithHTTPClient(hc))
}

// BlockedError is a lack of permission that keeps a command from the daemon, or from starting one. A
// sandbox around a coding agent's commands is the usual cause, since the socket and the daemon's files
// are the user's own.
type BlockedError struct {
	// Socket is the daemon's socket.
	Socket string
	Err    error
}

func (e *BlockedError) Error() string {
	return fmt.Sprintf("%v (a sandbox may be blocking the daemon at %s: run this command outside the sandbox, or have the user run it)", e.Err, e.Socket)
}

func (e *BlockedError) Unwrap() error { return e.Err }

// IsNotRunning tells whether err, from NewClient or a request, means no daemon listens on the socket.
func IsNotRunning(err error) bool {
	return errors.Is(err, fs.ErrNotExist) || errors.Is(err, syscall.ECONNREFUSED)
}
