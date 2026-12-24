package socket

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"

	"github.com/alijdens/shit-observer/internal/socket/sockettest"
)

func TestDirFor(t *testing.T) {
	tests := []struct {
		name string
		goos string
		env  map[string]string
		want string
	}{
		{"linux runtime dir", "linux", map[string]string{"XDG_RUNTIME_DIR": "/run/user/1000"}, "/run/user/1000/shit"},
		{"linux without runtime dir", "linux", nil, "/tmp/shit-1000"},
		{"linux relative runtime dir", "linux", map[string]string{"XDG_RUNTIME_DIR": "run"}, "/tmp/shit-1000"},
		{"linux ignores TMPDIR", "linux", map[string]string{"TMPDIR": "/var/tmp"}, "/tmp/shit-1000"},
		{"macOS TMPDIR", "darwin", map[string]string{"TMPDIR": "/var/folders/xy/T/", "XDG_RUNTIME_DIR": "/run/user/1000"}, "/var/folders/xy/T/shit"},
		{"macOS without TMPDIR", "darwin", nil, "/tmp/shit-1000"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := dirFor(tt.goos, func(k string) string { return tt.env[k] }, 1000)
			if got != tt.want {
				t.Errorf("dirFor = %q, want %q", got, tt.want)
			}
		})
	}
}

func TestEnsurePrivateDirCreates(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "shit")
	if err := EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	assertMode(t, dir, 0o700)
}

func TestEnsurePrivateDirFixesOwnDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "shit")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, 0o777); err != nil {
		t.Fatal(err)
	}
	if err := EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	assertMode(t, dir, 0o700)
}

func TestEnsurePrivateDirRefuses(t *testing.T) {
	tests := []struct {
		name    string
		setup   func(t *testing.T, dir string)
		uid     int
		wantErr string
	}{
		{
			name:    "owned by someone else",
			setup:   func(t *testing.T, dir string) { mustMkdir(t, dir, 0o755) },
			uid:     os.Getuid() + 1,
			wantErr: "owned by uid",
		},
		{
			name: "symlink to a private dir",
			setup: func(t *testing.T, dir string) {
				target := filepath.Join(t.TempDir(), "target")
				mustMkdir(t, target, 0o700)
				if err := os.Symlink(target, dir); err != nil {
					t.Fatal(err)
				}
			},
			uid:     os.Getuid(),
			wantErr: "not a directory",
		},
		{
			name: "file",
			setup: func(t *testing.T, dir string) {
				if err := os.WriteFile(dir, nil, 0o600); err != nil {
					t.Fatal(err)
				}
			},
			uid:     os.Getuid(),
			wantErr: "not a directory",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			dir := filepath.Join(t.TempDir(), "shit")
			tt.setup(t, dir)
			before, err := os.Lstat(dir)
			if err != nil {
				t.Fatal(err)
			}
			err = ensurePrivateDir(dir, tt.uid)
			if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
				t.Fatalf("ensurePrivateDir error = %v, want one containing %q", err, tt.wantErr)
			}
			after, err := os.Lstat(dir)
			if err != nil {
				t.Fatal(err)
			}
			if after.Mode() != before.Mode() {
				t.Errorf("mode changed from %v to %v", before.Mode(), after.Mode())
			}
		})
	}
}

func TestNewClientRefusesNonPrivateDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "shit")
	mustMkdir(t, dir, 0o755)
	_, err := NewClient(filepath.Join(dir, "daemon.sock"))
	if err == nil || !strings.Contains(err.Error(), "not private") {
		t.Fatalf("NewClient error = %v, want a refusal", err)
	}
}

func TestNotRunning(t *testing.T) {
	t.Run("no directory", func(t *testing.T) {
		_, err := NewClient(filepath.Join(t.TempDir(), "missing", "daemon.sock"))
		if !IsNotRunning(err) {
			t.Fatalf("NewClient error = %v, want not running", err)
		}
	})
	t.Run("no socket", func(t *testing.T) {
		dir := filepath.Join(sockettest.TempDir(t), "shit")
		mustMkdir(t, dir, 0o700)
		c, err := NewClient(filepath.Join(dir, "daemon.sock"))
		if err != nil {
			t.Fatal(err)
		}
		_, err = c.GetVersionWithResponse(context.Background())
		if !IsNotRunning(err) {
			t.Fatalf("GetVersion error = %v, want not running", err)
		}
	})
}

// A sandbox refuses the connection with EPERM or EACCES; any other failure is as the dialer has it.
func TestBlockedConnection(t *testing.T) {
	path := filepath.Join(sockettest.TempDir(t), "shit", "daemon.sock")
	mustMkdir(t, filepath.Dir(path), 0o700)
	advice := " (a sandbox may be blocking the daemon at " + path + ": run this command outside the sandbox, or have the user run it)"
	for _, tc := range []struct {
		errno syscall.Errno
		want  string
	}{
		{syscall.EPERM, "can't connect to the daemon: operation not permitted" + advice},
		{syscall.EACCES, "can't connect to the daemon: permission denied" + advice},
		{syscall.ECONNRESET, ""},
	} {
		t.Run(tc.errno.Error(), func(t *testing.T) {
			c, err := newClient(path, func(context.Context, string, string) (net.Conn, error) {
				return nil, &net.OpError{Op: "dial", Net: "unix", Err: os.NewSyscallError("connect", tc.errno)}
			})
			if err != nil {
				t.Fatal(err)
			}
			_, err = c.GetVersionWithResponse(context.Background())
			got := ""
			if blocked := (*BlockedError)(nil); errors.As(err, &blocked) {
				got = blocked.Error()
			}
			if got != tc.want || !errors.Is(err, tc.errno) {
				t.Errorf("GetVersion error = %v, want a *BlockedError %q", err, tc.want)
			}
		})
	}
}

func mustMkdir(t *testing.T, dir string, mode os.FileMode) {
	t.Helper()
	if err := os.Mkdir(dir, mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(dir, mode); err != nil {
		t.Fatal(err)
	}
}

func assertMode(t *testing.T, dir string, want os.FileMode) {
	t.Helper()
	info, err := os.Lstat(dir)
	if err != nil {
		t.Fatal(err)
	}
	if !info.IsDir() || info.Mode().Perm() != want {
		t.Errorf("%s mode = %v, want directory with %04o", dir, info.Mode(), want)
	}
}
