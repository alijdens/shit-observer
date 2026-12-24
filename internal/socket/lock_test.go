package socket

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestTryLock(t *testing.T) {
	path := filepath.Join(t.TempDir(), "daemon.lock")
	first, err := TryLock(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := TryLock(path); !errors.Is(err, ErrLocked) {
		t.Fatalf("TryLock while held = %v, want ErrLocked", err)
	}
	if locked, err := IsLocked(path); err != nil || !locked {
		t.Fatalf("IsLocked while held = %v, %v, want true", locked, err)
	}
	if err := first.Unlock(); err != nil {
		t.Fatal(err)
	}
	if locked, err := IsLocked(path); err != nil || locked {
		t.Fatalf("IsLocked once released = %v, %v, want false", locked, err)
	}
	second, err := TryLock(path)
	if err != nil {
		t.Fatalf("TryLock once released = %v", err)
	}
	second.Unlock()
}
