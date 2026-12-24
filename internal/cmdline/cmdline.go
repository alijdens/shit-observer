// Package cmdline is the command line that reaches a daemon, which every text written for the agent gives
// it to run: the agent runs it through its shell, whose SHIT_DAEMON and PATH aren't the integration's.
package cmdline

import (
	"os"
	"path/filepath"
	"strings"
)

// Default is the command line that reaches the default daemon: shit from PATH, as its integration runs it.
const Default = "shit"

// For is the command line that reaches the daemon on socket: Default when socket is empty, the default
// daemon, and executable run with SHIT_DAEMON set to socket for another, as its integration runs it.
func For(socket, executable string) string {
	if socket == "" {
		return Default
	}
	return "SHIT_DAEMON=" + Quote(socket) + " " + Quote(executable)
}

// Self is For this process's SHIT_DAEMON and executable, symlinks resolved, which reach the daemon this
// process talks to.
func Self() string {
	socket := os.Getenv("SHIT_DAEMON")
	if socket == "" {
		return Default
	}
	return For(socket, Executable())
}

// Executable is this process's executable, symlinks resolved, or Default when it can't be found.
func Executable() string {
	exe, err := os.Executable()
	if err != nil {
		return Default
	}
	if resolved, err := filepath.EvalSymlinks(exe); err == nil {
		return resolved
	}
	return exe
}

// Quote quotes s for a POSIX shell when it has more than letters, digits and /._-+, such as the space in
// macOS's Application Support.
func Quote(s string) string {
	if strings.IndexFunc(s, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || strings.ContainsRune("/._-+", r))
	}) < 0 {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
