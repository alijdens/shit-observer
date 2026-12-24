package main

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/version"
)

// installation is the files of an installation a reset test wrote, by part.
type installation struct {
	dir string
	// parts are each part's files.
	parts map[string][]string
	// stray is a file in the data dir that no part names.
	stray string
}

// writeInstallation writes, for the default daemon of env, a database with its copies, the instance key,
// an integration's files without a record, the config file and a log; and a stray file in the data dir.
func writeInstallation(t *testing.T, env []string) installation {
	t.Helper()
	dir := filepath.Dir(dbPath(env))
	writeData(t, dir)
	in := installation{dir: dir, stray: filepath.Join(dir, "stray"), parts: map[string][]string{
		"key":    {filepath.Join(dir, "instance.key")},
		"setups": {filepath.Join(dir, "integrations")},
		"config": {configPath(env)},
	}}
	// In the order of the directory, as listed.
	for _, name := range []string{"shit.db", "shit.db-wal", "shit.db.replaced-20261207-231530.bak", "shit.db.schema-1.bak"} {
		in.parts["data"] = append(in.parts["data"], filepath.Join(dir, name))
	}
	writeFile(t, in.parts["data"][2], "set aside")
	writeFile(t, in.parts["data"][3], "a copy")
	writeFile(t, filepath.Join(in.parts["setups"][0], "claude-code", "shit", "plugin.json"), "{}")
	writeFile(t, in.stray, "stray")
	logPath, err := daemonclient.LogPath()
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, logPath, "the log")
	in.parts["logs"] = []string{logPath}
	return in
}

// setResetEnv is setSocketEnv with a state dir of the test's own, for the daemon's log.
func setResetEnv(t *testing.T) []string {
	env := setSocketEnv(t)
	t.Setenv("XDG_STATE_HOME", filepath.Join(envValue(env, "XDG_RUNTIME_DIR"), "state"))
	return env
}

const (
	warnData = "Every paired browser has to pair again with `shit pair`.\n"
	warnKey  = "Every paired browser has to pair again with `shit pair`, and browsers reaching this machine through the relay show it as offline until they do.\n"
)

// TestResetParts deletes each part alone, and all of them: only that part's files go, key takes data with
// it, and without --only the data dir goes with everything in it, and the config's and log's directories.
// Deleting the data warns, with --yes too, that the browsers pair again, and deleting the key that the
// relay shows the machine offline until they do.
func TestResetParts(t *testing.T) {
	for _, tc := range []struct {
		only string
		gone []string
		// warning is what it says of the paired browsers, empty for nothing.
		warning string
	}{
		{"data", []string{"data"}, warnData},
		{"key", []string{"key", "data"}, warnKey},
		{"setups", []string{"setups"}, ""},
		{"config", []string{"config"}, ""},
		{"logs", []string{"logs"}, ""},
		{"", resetParts, warnKey},
	} {
		t.Run(tc.only, func(t *testing.T) {
			env := setResetEnv(t)
			in := writeInstallation(t, env)
			dbAtStop := startFakeDaemon(t, socket.Path(), dbPath(env), nil)
			fakeTerminal(t, false)
			args := []string{"reset", "--yes"}
			if tc.only != "" {
				args = append(args, "--only", tc.only)
			}

			var out bytes.Buffer
			if err := run(context.Background(), &out, args); err != nil {
				t.Fatalf("reset = %v\n%s", err, out.String())
			}
			stoppedWithDB(t, dbAtStop)
			var deleted []string
			for _, part := range resetParts {
				gone := slices.Contains(tc.gone, part)
				if gone {
					deleted = append(deleted, part)
				}
				for _, path := range in.parts[part] {
					if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) != gone {
						t.Errorf("%s of %s: gone %v (%v), want %v", path, part, !gone, err, gone)
					}
				}
			}
			if want := "stopped the daemon; deleted " + strings.Join(deleted, ", ") + "\n"; !strings.HasSuffix(out.String(), want) {
				t.Errorf("output = %q, want it to end with %q", out.String(), want)
			}
			if want := "  and the data dir " + in.dir + ", with what else is in it:\n            " + in.stray + "\n"; tc.only == "" && !strings.Contains(out.String(), want) {
				t.Errorf("output = %q, want it to list the stray file: %q", out.String(), want)
			}
			if tc.warning == "" && strings.Contains(out.String(), "pair again") {
				t.Errorf("output = %q, want no warning of pairing again", out.String())
			}
			if want := tc.warning + "stopped the daemon"; tc.warning != "" && !strings.Contains(out.String(), want) {
				t.Errorf("output = %q, want the warning ending the listing: %q", out.String(), want)
			}
			if took := strings.HasPrefix(out.String(), "The key takes the data with it"); took != (tc.only == "key") {
				t.Errorf("output = %q, want it to say the key takes the data: %v", out.String(), tc.only == "key")
			}
			for path, gone := range map[string]bool{
				in.stray:                            tc.only == "",
				in.dir:                              tc.only == "",
				filepath.Dir(in.parts["config"][0]): slices.Contains(tc.gone, "config"),
				filepath.Dir(in.parts["logs"][0]):   slices.Contains(tc.gone, "logs"),
			} {
				if exists(path) == gone {
					t.Errorf("%s exists: %v, want %v", path, !gone, !gone)
				}
			}
		})
	}
}

// TestResetConfirms lists what goes, then needs "reset" typed on a terminal, or --yes; otherwise nothing
// changes, and the daemon keeps running.
func TestResetConfirms(t *testing.T) {
	for _, tc := range []struct {
		name     string
		terminal bool
		typed    string
		// want is the error, empty when it resets.
		want string
	}{
		{name: "typed", terminal: true, typed: "reset\n"},
		{name: "mistyped", terminal: true, typed: "data\n", want: "not confirmed: nothing changed"},
		{name: "without terminal", typed: "reset\n", want: "not on a terminal: run `shit reset --only data,logs --yes` to go on; nothing changed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			env := setResetEnv(t)
			in := writeInstallation(t, env)
			dbAtStop := startFakeDaemon(t, socket.Path(), dbPath(env), nil)
			if w := fakeTerminal(t, tc.terminal); tc.typed != "" {
				go io.WriteString(w, tc.typed)
			}
			before := entries(t, in.dir)

			var out bytes.Buffer
			err := run(context.Background(), &out, []string{"reset", "--only", "logs,data"})
			listing := "This deletes, for good:\n" +
				"  data      every review, thread and comment, the paired browsers and the copies taken before upgrades\n" +
				"            " + strings.Join(in.parts["data"], "\n            ") + "\n" +
				"  logs      " + in.parts["logs"][0] + "\n" +
				warnData
			if !strings.HasPrefix(out.String(), listing) {
				t.Errorf("output = %q, want it to start with %q", out.String(), listing)
			}
			if tc.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				stoppedWithDB(t, dbAtStop)
				if exists(dbPath(env)) || exists(in.parts["logs"][0]) {
					t.Error("the data or the log is left")
				}
				return
			}
			if err == nil || err.Error() != tc.want {
				t.Errorf("reset = %v, want %q", err, tc.want)
			}
			if _, running, err := daemonclient.Status(context.Background(), socket.Path()); !running || err != nil {
				t.Errorf("the daemon was stopped (%v)", err)
			}
			if after := entries(t, in.dir); !slices.Equal(after, before) || !exists(in.parts["logs"][0]) {
				t.Errorf("data dir = %q, want it unchanged, %q, and the log kept", after, before)
			}
		})
	}
}

// entries are the names in dir.
func entries(t *testing.T, dir string) []string {
	t.Helper()
	es, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range es {
		names = append(names, e.Name())
	}
	return names
}

// TestResetNothing skips the parts with nothing to delete, and says there is nothing to reset when none
// has any, without asking.
func TestResetNothing(t *testing.T) {
	setResetEnv(t)
	fakeTerminal(t, false)
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"reset", "--only", "logs,data"}); err != nil {
		t.Fatal(err)
	}
	if want := "Skips data: nothing to delete.\nSkips logs: nothing to delete.\nNothing to reset.\n"; out.String() != want {
		t.Errorf("output = %q, want %q", out.String(), want)
	}
}

// TestResetNoDataNoWarning picks the data where there is none: it deletes the log alone, and says nothing of
// the paired browsers.
func TestResetNoDataNoWarning(t *testing.T) {
	setResetEnv(t)
	logPath, err := daemonclient.LogPath()
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, logPath, "the log")
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"reset", "--only", "logs,data", "--yes"}); err != nil {
		t.Fatalf("reset = %v\n%s", err, out.String())
	}
	if want := "This deletes, for good:\n  logs      " + logPath + "\nSkips data: nothing to delete.\ndeleted logs\n"; out.String() != want {
		t.Errorf("output = %q, want %q", out.String(), want)
	}
}

// TestResetHelpWarns says in the help of reset and uninstall what they cost the paired browsers.
func TestResetHelpWarns(t *testing.T) {
	for _, command := range []string{"reset", "uninstall"} {
		var out bytes.Buffer
		if err := run(context.Background(), &out, []string{"help", command}); err != nil {
			t.Fatal(err)
		}
		for _, want := range []string{"pair again with `shit pair`", "through the relay show it as offline until they do"} {
			if !strings.Contains(out.String(), want) {
				t.Errorf("shit help %s = %q, want it to say %q", command, out.String(), want)
			}
		}
	}
}

func TestResetUnknownPart(t *testing.T) {
	for _, only := range []string{"data,frob", ""} {
		err := run(context.Background(), io.Discard, []string{"reset", "--only=" + only})
		var u usageError
		if !errors.As(err, &u) || !strings.Contains(err.Error(), "unknown part ") || !strings.Contains(err.Error(), "usage: shit reset") {
			t.Errorf("reset --only=%s = %v, want a usage error naming the unknown part", only, err)
		}
	}
}

// TestResetShitDaemon resets SHIT_DAEMON's daemon: its data dir goes, its config and logs are skipped, it
// says nothing restarts it, and the default daemon's installation is left alone.
func TestResetShitDaemon(t *testing.T) {
	env := setResetEnv(t)
	in := writeInstallation(t, env)
	dir := filepath.Join(sockettest.TempDir(t), "dev")
	writeData(t, dir)
	sock := filepath.Join(dir, "daemon.sock")
	dbAtStop := startFakeDaemon(t, sock, filepath.Join(dir, "shit.db"), nil)
	t.Setenv("SHIT_DAEMON", sock)
	fakeTerminal(t, false)

	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"reset", "--yes"}); err != nil {
		t.Fatalf("reset = %v\n%s", err, out.String())
	}
	stoppedWithDB(t, dbAtStop)
	for _, want := range []string{
		"  and the data dir " + dir + "\n" +
			"Skips setups: nothing to delete.\n" +
			"Skips config: SHIT_DAEMON's daemon runs from a config file of your own, which is never deleted.\n" +
			"Skips logs: SHIT_DAEMON's daemon logs to its own stderr, so there is nothing to delete.\n",
		"stopped the daemon; deleted data, key\nnothing restarts the daemon at " + sock + ": start it again with `shit daemon run --config <file>`\n",
	} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("output = %q, want it to say %q", out.String(), want)
		}
	}
	if exists(dir) {
		t.Errorf("%s is left", dir)
	}
	for _, paths := range in.parts {
		for _, path := range paths {
			if !exists(path) {
				t.Errorf("the default daemon's %s is gone", path)
			}
		}
	}
}

// undoingIntegrations count the undos a daemon is asked for; stopped is closed once the daemon stops.
type undoingIntegrations struct {
	undos   atomic.Int32
	stopped chan struct{}
}

func (u *undoingIntegrations) Setup(context.Context, string, string, string) (integrations.SetupResult, error) {
	return integrations.SetupResult{}, errors.New("not served")
}
func (u *undoingIntegrations) Undo(context.Context) ([]integrations.Recorded, error) {
	u.undos.Add(1)
	return nil, nil
}
func (u *undoingIntegrations) Status() integrations.RefreshStatus {
	return integrations.RefreshStatus{}
}

// startUndoingDaemon runs a daemon of this version on sock that counts the undos it is asked for, until
// it is stopped or the test ends.
func startUndoingDaemon(t *testing.T, sock string) *undoingIntegrations {
	t.Helper()
	u := &undoingIntegrations{stopped: make(chan struct{})}
	d := daemon.New(sock, version.Version, daemon.WithIntegrations(u))
	ready := make(chan struct{})
	d.Register(daemon.Hook{Name: "ready", Start: func(context.Context) error { close(ready); return nil },
		Stop: func(context.Context) error { close(u.stopped); return nil }})
	t.Cleanup(func() { daemonclient.Stop(context.Background(), sock) })
	done := make(chan error, 1)
	go func() { done <- d.Run(context.Background()) }()
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("daemon stopped: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}
	return u
}

// TestResetOfTheDaemonGiven resets the default daemon, as shit uninstall does, with SHIT_DAEMON naming
// another: the default daemon undoes its setup and its installation goes, and the other's is left alone.
func TestResetOfTheDaemonGiven(t *testing.T) {
	env := setResetEnv(t)
	in := writeInstallation(t, env)
	writeFile(t, filepath.Join(in.dir, "integrations", "setup.json"),
		`{"claude-code": [{"version": "dev", "settings": {"scope": "user", "marketplace": "shit", "command": "shit", "socket": ""}}]}`)
	def := startUndoingDaemon(t, socket.Path())
	dir := filepath.Join(sockettest.TempDir(t), "dev")
	writeData(t, dir)
	sock := filepath.Join(dir, "daemon.sock")
	other := startUndoingDaemon(t, sock)
	t.Setenv("SHIT_DAEMON", sock)

	p, err := planReset(socket.Path(), false, resetParts)
	if err != nil {
		t.Fatal(err)
	}
	if err := p.run(context.Background(), io.Discard); err != nil {
		t.Fatal(err)
	}
	select {
	case <-def.stopped:
	case <-time.After(waitTimeout):
		t.Error("the default daemon wasn't stopped")
	}
	select {
	case <-other.stopped:
		t.Error("the other daemon was stopped")
	default:
	}
	if def.undos.Load() != 1 || other.undos.Load() != 0 {
		t.Errorf("undos of the default daemon: %d, of the other: %d; want only the default's, once", def.undos.Load(), other.undos.Load())
	}
	if exists(in.dir) || !exists(filepath.Join(dir, "shit.db")) {
		t.Errorf("default data dir left: %v, other daemon's database left: %v; want only the other's", exists(in.dir), exists(filepath.Join(dir, "shit.db")))
	}
}

// TestResetDeletesWhatTheDaemonWrote resets setups with nothing else to delete but the log, once the
// daemon that undoes them has started and written its log: the log goes too.
func TestResetDeletesWhatTheDaemonWrote(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	if _, stderr, err := e.run(t, "", "daemon", "stop"); err != nil {
		t.Fatalf("daemon stop: %v\n%s", err, stderr)
	}
	logPath := filepath.Join(envValue(e.env, "XDG_STATE_HOME"), "shit", "daemon.log")
	if err := os.Remove(logPath); err != nil {
		t.Fatal(err)
	}
	out, stderr, err := e.run(t, "", "reset", "--only", "setups,logs", "--yes")
	if err != nil {
		t.Fatalf("reset: %v\n%s", err, stderr)
	}
	if want := "stopped the daemon; deleted setups, logs\n"; !strings.HasSuffix(out, want) || exists(logPath) {
		t.Errorf("output = %q, log left: %v; want it to end with %q, and no log", out, exists(logPath), want)
	}
}

// TestResetUndoesSetups sets Claude Code up for the default daemon at the user scope, and for another in a
// project, which disables the default plugin there. Resetting the other undoes its setup in the project
// and enables the default plugin again; resetting the default one undoes its own, and the next command
// starts a fresh daemon with a new key and the default config.
func TestResetUndoesSetups(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup of the default daemon: %v\n%s", err, stderr)
	}
	file, dataDir, sock := e.devDaemonConfig(t)
	e.startDaemon(t, "", "--config", file)
	dev := e
	dev.env = append(slices.Clone(e.env), "SHIT_DAEMON="+sock)
	if _, stderr, err := dev.run(t, "", "setup", "--scope", "local", "claude-code"); err != nil {
		t.Fatalf("setup of the other daemon: %v\n%s", err, stderr)
	}
	e.calls(t)

	out, stderr, err := dev.run(t, "", "reset", "--yes")
	if err != nil {
		t.Fatalf("reset of the other daemon: %v\n%s", err, stderr)
	}
	p := e.wd
	if !strings.Contains(out, "  setups    the Claude Code integration (shit-dev@shit-dev, local scope in "+p+")\n") {
		t.Errorf("output = %q, want it to list the setup", out)
	}
	want := []string{
		p + ": plugin uninstall shit-dev@shit-dev --scope local",
		p + ": plugin marketplace remove shit-dev --scope local",
		p + ": plugin enable shit@shit --scope local",
	}
	if got := e.calls(t); !slices.Equal(got, want) {
		t.Errorf("claude calls = %q, want %q", got, want)
	}
	if exists(dataDir) {
		t.Errorf("the other daemon's data dir %s is left", dataDir)
	}

	key, err := os.ReadFile(filepath.Join(e.dataDir(), "instance.key"))
	if err != nil {
		t.Fatal(err)
	}
	logPath := filepath.Join(envValue(e.env, "XDG_STATE_HOME"), "shit", "daemon.log")
	if !exists(logPath) || !exists(configPath(e.env)) {
		t.Fatal("the default daemon has no log or no config file to delete")
	}
	if out, stderr, err = e.run(t, "", "reset", "--yes"); err != nil {
		t.Fatalf("reset of the default daemon: %v\n%s", err, stderr)
	}
	if want := "stopped the daemon; deleted data, key, setups, config, logs\n"; !strings.HasSuffix(out, want) {
		t.Errorf("output = %q, want it to end with %q", out, want)
	}
	want = []string{
		"/: plugin uninstall shit@shit --scope user",
		"/: plugin marketplace remove shit --scope user",
	}
	if got := e.calls(t); !slices.Equal(got, want) {
		t.Errorf("claude calls = %q, want %q", got, want)
	}
	for _, path := range []string{e.dataDir(), logPath, configPath(e.env)} {
		if exists(path) {
			t.Errorf("%s is left", path)
		}
	}

	if out, stderr, err = e.run(t, "", "config"); err != nil || !strings.HasPrefix(out, "config       no file at "+configPath(e.env)+", defaults\n") {
		t.Errorf("config after the reset = %v %q, want the defaults\n%s", err, out, stderr)
	}
	if newKey, err := os.ReadFile(filepath.Join(e.dataDir(), "instance.key")); err != nil || bytes.Equal(newKey, key) {
		t.Errorf("instance key after the reset: %v, the same as before: %v; want a new one", err, bytes.Equal(newKey, key))
	}
}

// TestResetWithoutClaude can't undo a setup without the claude CLI: its record and files are deleted
// anyway, and the output says so.
func TestResetWithoutClaude(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	if err := os.Remove(filepath.Join(e.bin, "claude")); err != nil {
		t.Fatal(err)
	}
	out, stderr, err := e.run(t, "", "reset", "--only", "setups", "--yes")
	if err != nil {
		t.Fatalf("reset: %v\n%s", err, stderr)
	}
	if want := "Couldn't undo the Claude Code integration (shit@shit, user scope), deleted anyway: claude isn't on PATH"; !strings.Contains(out, want) {
		t.Errorf("output = %q, want it to say %q", out, want)
	}
	if exists(filepath.Join(e.dataDir(), "integrations")) || !exists(filepath.Join(e.dataDir(), "shit.db")) {
		t.Error("want the integrations gone, and the data kept")
	}
}
