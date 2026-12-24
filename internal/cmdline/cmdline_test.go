package cmdline

import (
	"path/filepath"
	"testing"
)

func TestQuote(t *testing.T) {
	for in, want := range map[string]string{
		"/tmp/shit-dev/daemon.sock":                        "/tmp/shit-dev/daemon.sock",
		"/Users/a/Library/Application Support/daemon.sock": "'/Users/a/Library/Application Support/daemon.sock'",
		"/tmp/it's/daemon.sock":                            `'/tmp/it'\''s/daemon.sock'`,
	} {
		if got := Quote(in); got != want {
			t.Errorf("Quote(%q) = %s, want %s", in, got, want)
		}
	}
}

func TestFor(t *testing.T) {
	for _, tt := range []struct{ socket, exe, want string }{
		{"", "/home/a/shit/bin/shit", "shit"},
		{"/tmp/shit-dev/daemon.sock", "/home/a/shit/bin/shit", "SHIT_DAEMON=/tmp/shit-dev/daemon.sock /home/a/shit/bin/shit"},
		{"/Users/a/Library/Application Support/shit-dev/daemon.sock", "/Users/a/my builds/shit",
			"SHIT_DAEMON='/Users/a/Library/Application Support/shit-dev/daemon.sock' '/Users/a/my builds/shit'"},
	} {
		if got := For(tt.socket, tt.exe); got != tt.want {
			t.Errorf("For(%q, %q) = %s, want %s", tt.socket, tt.exe, got, tt.want)
		}
	}
}

func TestSelf(t *testing.T) {
	t.Setenv("SHIT_DAEMON", "")
	if got := Self(); got != "shit" {
		t.Errorf("Self() with SHIT_DAEMON empty = %s, want shit", got)
	}
	t.Setenv("SHIT_DAEMON", "/tmp/shit-dev/daemon.sock")
	if got, want := Self(), "SHIT_DAEMON=/tmp/shit-dev/daemon.sock "+Quote(Executable()); got != want {
		t.Errorf("Self() = %s, want %s", got, want)
	}
	if !filepath.IsAbs(Executable()) {
		t.Errorf("Executable() = %s, want the test binary's path", Executable())
	}
}
