package socket

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// ErrLocked is returned by TryLock when another open of the lock file holds it.
var ErrLocked = errors.New("lock held by another daemon")

// LockPath is the lock file of the daemon that listens on socketPath. Whoever holds it is the only
// daemon on that socket.
func LockPath(socketPath string) string {
	return filepath.Join(filepath.Dir(socketPath), "daemon.lock")
}

// Lock is a held lock file.
type Lock struct{ f *os.File }

// TryLock takes the lock file at path without waiting, creating it if needed. The lock is an flock, so
// the kernel releases it when the holder dies, and a crash never leaves it held. The file itself is
// never removed: a process that opened it before the removal could then lock a file nobody else sees.
func TryLock(path string) (*Lock, error) {
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open lock file: %w", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrLocked
		}
		return nil, fmt.Errorf("lock %s: %w", path, err)
	}
	return &Lock{f: f}, nil
}

// Unlock releases the lock.
func (l *Lock) Unlock() error {
	return l.f.Close()
}

// IsLocked tells whether a daemon holds the lock file at path. Checking takes the lock for a moment, so
// a daemon starting at that instant may lose it and exit; callers that start daemons retry.
func IsLocked(path string) (bool, error) {
	l, err := TryLock(path)
	if errors.Is(err, ErrLocked) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	return false, l.Unlock()
}
