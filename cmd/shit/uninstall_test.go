package main

import (
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/version"
)

// newUninstallEnv is newSetupEnv running a copy of this test's shit installed in a directory of its own,
// which it returns.
func newUninstallEnv(t *testing.T) (setupEnv, string) {
	t.Helper()
	b, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	installed := filepath.Join(t.TempDir(), "shit")
	if err := os.WriteFile(installed, b, 0o755); err != nil {
		t.Fatal(err)
	}
	e := newSetupEnv(t, installed, true)
	// Back for newSetupEnv's cleanup, which stops the daemon with it.
	t.Cleanup(func() {
		if !exists(installed) {
			os.WriteFile(installed, b, 0o755)
		}
	})
	return e, installed
}

// TestUninstall sets Claude Code up for the default daemon, then uninstalls: the setup is undone, its data,
// key, config, logs and the installed shit go, another daemon's data dir is named and left alone, and the
// output ends with the install script of the build's channel.
func TestUninstall(t *testing.T) {
	e, installed := newUninstallEnv(t)
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	e.calls(t)
	logPath := filepath.Join(envValue(e.env, "XDG_STATE_HOME"), "shit", "daemon.log")
	gone := []string{e.dataDir(), filepath.Join(e.dataDir(), "instance.key"), logPath, configPath(e.env), installed}
	for _, path := range gone {
		if !exists(path) {
			t.Fatalf("%s isn't there to remove", path)
		}
	}
	other := filepath.Join(sockettest.TempDir(t), "dev")
	writeData(t, other)
	otherSock := filepath.Join(other, "daemon.sock")
	e.env = append(e.env, "SHIT_DAEMON="+otherSock, "SHIT_TEST_INSTALL_URL=https://shit.example/install.sh")

	out, stderr, err := e.run(t, "", "uninstall", "--yes")
	if err != nil {
		t.Fatalf("uninstall: %v\n%s\n%s", err, out, stderr)
	}
	for _, want := range []string{
		"This removes shit, for good: everything `shit reset` deletes, and the shit binary:\n",
		"  setups    the Claude Code integration (shit@shit, user scope)\n",
		"  binary    " + installed + "\n",
		"Leaves alone the data dir of the daemon at " + otherSock + " (SHIT_DAEMON): " + other + "\n" + warnKey,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("output = %q, want it to list %q", out, want)
		}
	}
	if want := "stopped the daemon; deleted data, key, setups, config, logs; removed " + installed + "\n" +
		"to install shit again, run: curl -fsSL https://shit.example/install.sh | sh\n"; !strings.HasSuffix(out, want) {
		t.Errorf("output = %q, want it to end with %q", out, want)
	}
	want := []string{
		"/: plugin uninstall shit@shit --scope user",
		"/: plugin marketplace remove shit --scope user",
	}
	if got := e.calls(t); !slices.Equal(got, want) {
		t.Errorf("claude calls = %q, want %q", got, want)
	}
	for _, path := range gone {
		if exists(path) {
			t.Errorf("%s is left", path)
		}
	}
	// The socket, data, config and state dirs are all in the test's root, which only their bases are left in.
	var left []string
	filepath.WalkDir(envValue(e.env, "XDG_RUNTIME_DIR"), func(path string, d fs.DirEntry, err error) error {
		if err == nil && (!d.IsDir() || d.Name() == "shit") {
			left = append(left, path)
		}
		return err
	})
	if len(left) > 0 {
		t.Errorf("left of shit: %q", left)
	}
	if got := entries(t, other); !slices.Equal(got, []string{"instance.key", "shit.db", "shit.db-wal"}) {
		t.Errorf("the other daemon's data dir holds %q, want it untouched", got)
	}
}

// TestUninstallConfirms lists what goes, binary included, and without a terminal needs --yes; without it
// nothing changes.
func TestUninstallConfirms(t *testing.T) {
	e, installed := newUninstallEnv(t)
	writeData(t, e.dataDir())
	before := entries(t, e.dataDir())

	out, stderr, err := e.run(t, "", "uninstall")
	if want := "shit: not on a terminal: run `shit uninstall --yes` to go on; nothing changed\n"; exitCode(err) != 1 || stderr != want {
		t.Errorf("uninstall = %v %q, want exit 1 and %q", err, stderr, want)
	}
	if !strings.HasPrefix(out, "This removes shit, for good:") || !strings.Contains(out, "  binary    "+installed+"\n") {
		t.Errorf("output = %q, want it to list what goes, the binary too", out)
	}
	if !strings.HasSuffix(out, warnKey) {
		t.Errorf("output = %q, want it to end with the warning %q", out, warnKey)
	}
	if after := entries(t, e.dataDir()); !slices.Equal(after, before) || !exists(installed) {
		t.Errorf("data dir = %q, binary left: %v; want %q, and the binary", after, exists(installed), before)
	}
}

// TestUninstallUnwritableDirectory resets, then says the binary can't be removed, with its path.
func TestUninstallUnwritableDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes anywhere")
	}
	e, installed := newUninstallEnv(t)
	writeData(t, e.dataDir())
	dir := filepath.Dir(installed)
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(dir, 0o755) })

	out, stderr, err := e.run(t, "", "uninstall", "--yes")
	want := "shit: can't remove " + installed + ": can't write to " + dir + ", where it is: remove it by hand\n"
	if exitCode(err) != 1 || stderr != want {
		t.Errorf("uninstall = %v %q, want exit 1 and %q", err, stderr, want)
	}
	if !strings.HasSuffix(out, "deleted data, key, config\n") || exists(e.dataDir()) || !exists(installed) {
		t.Errorf("output = %q, data dir left: %v, binary left: %v; want the reset done and the binary left", out, exists(e.dataDir()), exists(installed))
	}
}

// TestUninstallResetFails leaves the binary when the reset fails, here on a data dir a daemon still holds.
func TestUninstallResetFails(t *testing.T) {
	e, installed := newUninstallEnv(t)
	writeData(t, e.dataDir())
	lock, err := socket.TryLock(daemon.DataLockPath(e.dataDir()))
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Unlock()

	out, stderr, err := e.run(t, "", "uninstall", "--yes")
	want := "shit: a daemon still runs on " + e.dataDir() + ": stop it and try again; " + installed + " is left\n"
	if exitCode(err) != 1 || stderr != want {
		t.Errorf("uninstall = %v %q, want exit 1 and %q", err, stderr, want)
	}
	if strings.Contains(out, "removed") || !exists(installed) {
		t.Errorf("output = %q, binary left: %v; want the binary left", out, exists(installed))
	}
}

// A local build has no channel to install from again.
func TestInstallAgainLocalBuild(t *testing.T) {
	setBuild(t, "0.8.0+5.gabc123def456", "abc123def456")
	prev := version.InstallURL
	version.InstallURL = ""
	t.Cleanup(func() { version.InstallURL = prev })
	if got, want := installAgain(), "to install shit again, build it again: this one was built locally (0.8.0+5.gabc123def456)\n"; got != want {
		t.Errorf("installAgain = %q, want %q", got, want)
	}
}
