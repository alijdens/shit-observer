// Package sockettest helps tests that create sockets.
package sockettest

import (
	"os"
	"testing"
)

// TempDir returns a new directory under /tmp, removed when the test ends. macOS limits socket paths to
// about 104 bytes, which t.TempDir() paths there exceed.
func TempDir(t testing.TB) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "shit-test-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	return dir
}
