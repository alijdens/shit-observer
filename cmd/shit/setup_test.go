package main

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

// fakeClaude is a claude CLI that logs its calls, one per line as the directory it ran in and its
// arguments, and remembers the marketplace, the plugin's version and the plugins disabled as adding,
// installing, updating and disabling them, and removing, uninstalling and enabling them, would: at the
// user scope for the user, at the project and local scopes for the directory it ran in.
const fakeClaude = `#!/bin/sh
echo "$(pwd): $*" >> "$FAKE_CLAUDE/calls"
state() { if [ "$1" = user ]; then echo "$FAKE_CLAUDE/user"; else echo "$FAKE_CLAUDE/$1$(pwd | tr / _)"; fi; }
plugin_version() { sed -n 's/.*"version": "\(.*\)".*/\1/p' "$(cat "$1/marketplace")/plugin/.claude-plugin/plugin.json"; }
case "$*" in
"plugin marketplace add "*) mkdir -p "$(state "$6")" && echo "$4" > "$(state "$6")/marketplace" ;;
"plugin install "*|"plugin update "*)
  if [ -e "$FAKE_CLAUDE/fail" ]; then echo "no network" >&2; exit 1; fi
  printf '{"id":"%s","version":"%s","scope":"%s","enabled":true}\n' "$3" "$(plugin_version "$(state "$5")")" "$5" > "$(state "$5")/plugin" ;;
"plugin disable "*)
  if grep -qx "$3" "$(state "$5")/disabled" 2>/dev/null; then echo "already disabled" >&2; exit 1; fi
  mkdir -p "$(state "$5")" && echo "$3" >> "$(state "$5")/disabled" ;;
"plugin marketplace remove "*) rm -f "$(state "$6")/marketplace" ;;
"plugin uninstall "*) rm -f "$(state "$5")/plugin" ;;
"plugin enable "*) f="$(state "$5")/disabled"; grep -vx "$3" "$f" > "$f.tmp"; mv "$f.tmp" "$f" ;;
"plugin list --json")
  list=$(cat "$(state user)/plugin" "$(state project)/plugin" "$(state local)/plugin" 2>/dev/null)
  for id in $(cat "$(state project)/disabled" "$(state local)/disabled" 2>/dev/null); do
    list=$(echo "$list" | sed "/\"id\":\"$id\"/s/\"enabled\":true/\"enabled\":false/")
  done
  echo "[$(echo "$list" | paste -sd, -)]" ;;
esac
`

type setupEnv struct {
	// bin is on PATH, with shit in it.
	bin string
	// claude is the fake claude's directory.
	claude string
	// wd is the directory shit runs in.
	wd  string
	env []string
}

// newSetupEnv gives the test its own data, config and state directories, and a PATH with only the system's
// tools, shit as a link to shitBin and, withClaude, the fake claude. Commands reach the default daemon,
// which is stopped when the test ends.
func newSetupEnv(t *testing.T, shitBin string, withClaude bool) setupEnv {
	t.Helper()
	e := setupEnv{bin: t.TempDir(), claude: t.TempDir(), wd: t.TempDir()}
	if err := os.Symlink(shitBin, filepath.Join(e.bin, "shit")); err != nil {
		t.Fatal(err)
	}
	if withClaude {
		if err := os.WriteFile(filepath.Join(e.bin, "claude"), []byte(fakeClaude), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	e.env = socketEnv(t)
	e.env = append(e.env, "XDG_STATE_HOME="+filepath.Join(filepath.Dir(envValue(e.env, "XDG_DATA_HOME")), "state"),
		"PATH="+e.bin+":/usr/bin:/bin", "FAKE_CLAUDE="+e.claude, "SHIT_TEST_MAIN=1", "SHIT_DAEMON=",
		// Setup takes the owner's name from git, never the developer's.
		"GIT_CONFIG_GLOBAL="+os.DevNull)
	stop := e
	t.Cleanup(func() {
		if _, stderr, err := stop.run(t, "", "daemon", "stop"); err != nil {
			t.Errorf("daemon stop: %v\n%s", err, stderr)
		}
	})
	return e
}

// run runs bin, shit on PATH when empty.
func (e setupEnv) run(t *testing.T, bin string, args ...string) (stdout, stderr string, err error) {
	t.Helper()
	if bin == "" {
		bin = filepath.Join(e.bin, "shit")
	}
	cmd := exec.Command(bin, args...)
	cmd.Dir = e.wd
	cmd.Env = append(os.Environ(), e.env...)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err = cmd.Run()
	return out.String(), errOut.String(), err
}

// calls returns the fake claude's calls since the last time, and forgets them.
func (e setupEnv) calls(t *testing.T) []string {
	t.Helper()
	path := filepath.Join(e.claude, "calls")
	b, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

// dataDir is the default daemon's data dir.
func (e setupEnv) dataDir() string {
	return filepath.Join(envValue(e.env, "XDG_DATA_HOME"), "shit")
}

// pluginDir is the marketplace's directory in dataDir, for the default marketplace's name.
func pluginDir(dataDir string) string {
	return filepath.Join(dataDir, "integrations", "claude-code", "shit")
}

func pluginVersion(t *testing.T, dir string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, "plugin", ".claude-plugin", "plugin.json"))
	if err != nil {
		t.Fatal(err)
	}
	_, v, _ := strings.Cut(string(b), `"version": "`)
	v, _, _ = strings.Cut(v, `"`)
	return v
}

// setVersion records every setup in dataDir as done by version, as if that version had set them up.
func setVersion(t *testing.T, dataDir, version string) {
	t.Helper()
	path := filepath.Join(dataDir, "integrations", "setup.json")
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Contains(b, []byte(`"version": "dev"`)) {
		t.Fatalf("record = %s, want setups at version dev", b)
	}
	if err := os.WriteFile(path, bytes.ReplaceAll(b, []byte(`"version": "dev"`), []byte(`"version": "`+version+`"`)), 0o600); err != nil {
		t.Fatal(err)
	}
}

// recorded reports whether the record in dataDir has a setup at version.
func recorded(t *testing.T, dataDir, version string) bool {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dataDir, "integrations", "setup.json"))
	if err != nil {
		t.Fatal(err)
	}
	return bytes.Contains(b, []byte(`"version": "`+version+`"`))
}

// runningDaemon is a daemon a test started, with its log.
type runningDaemon struct {
	cmd   *exec.Cmd
	lines chan string
	seen  []string
}

// startDaemon runs `bin daemon run args...` in e's environment and directory until stop or the end of the
// test, and returns once it listens.
func (e setupEnv) startDaemon(t *testing.T, bin string, args ...string) *runningDaemon {
	t.Helper()
	if bin == "" {
		bin = filepath.Join(e.bin, "shit")
	}
	d := &runningDaemon{cmd: exec.Command(bin, append([]string{"daemon", "run"}, args...)...), lines: make(chan string)}
	d.cmd.Dir = e.wd
	d.cmd.Env = append(os.Environ(), e.env...)
	stderr, err := d.cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := d.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() {
		defer close(d.lines)
		s := bufio.NewScanner(stderr)
		for s.Scan() {
			d.lines <- s.Text()
		}
		io.Copy(io.Discard, stderr)
	}()
	t.Cleanup(func() { d.stop(t) })
	d.expect(t, "daemon listening")
	return d
}

// expect waits until the daemon has logged a line containing s.
func (d *runningDaemon) expect(t *testing.T, s string) {
	t.Helper()
	if slices.ContainsFunc(d.seen, func(l string) bool { return strings.Contains(l, s) }) {
		return
	}
	timeout := time.After(waitTimeout)
	for {
		select {
		case l, ok := <-d.lines:
			if !ok {
				t.Fatalf("the daemon exited without logging %q:\n%s", s, strings.Join(d.seen, "\n"))
			}
			d.seen = append(d.seen, l)
			if strings.Contains(l, s) {
				return
			}
		case <-timeout:
			t.Fatalf("the daemon didn't log %q:\n%s", s, strings.Join(d.seen, "\n"))
		}
	}
}

func (d *runningDaemon) stop(t *testing.T) {
	if d.cmd.ProcessState != nil {
		return
	}
	d.cmd.Process.Signal(syscall.SIGTERM)
	go func() {
		for range d.lines {
		}
	}()
	d.cmd.Wait()
}

func TestSetupClaudeCode(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	// The default daemon, started on demand, runs in /.
	out, stderr, err := e.run(t, "", "setup", "claude-code")
	if err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	if want := "Set up the Claude Code integration (shit@shit, user scope), version dev: restart your Claude Code sessions to use it.\n"; out != want {
		t.Errorf("output = %q, want %q", out, want)
	}
	dir := pluginDir(e.dataDir())
	want := []string{
		"/: plugin marketplace add " + dir + " --scope user",
		"/: plugin install shit@shit --scope user",
		"/: plugin update shit@shit --scope user",
	}
	if got := e.calls(t); !slices.Equal(got, want) {
		t.Errorf("claude calls = %q, want %q", got, want)
	}
	if v := pluginVersion(t, dir); v != "dev" {
		t.Errorf("plugin version = %q, want dev", v)
	}
	mcp, err := os.ReadFile(filepath.Join(dir, "plugin", ".mcp.json"))
	if err != nil || !bytes.Contains(mcp, []byte(`"command": "shit"`)) || !bytes.Contains(mcp, []byte(`"SHIT_DAEMON": ""`)) {
		t.Errorf("plugin's .mcp.json = %s, %v; want shit as its command, with SHIT_DAEMON empty", mcp, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "plugin", "skills", "review-loop", "SKILL.md")); err != nil {
		t.Error(err)
	}

	out, stderr, err = e.run(t, "", "setup", "claude-code")
	if err != nil {
		t.Fatalf("setup again: %v\n%s", err, stderr)
	}
	if want := "The Claude Code integration (shit@shit, user scope) is set up already, at version dev.\n"; out != want {
		t.Errorf("output again = %q, want %q", out, want)
	}
	list := "/: plugin list --json"
	if got := e.calls(t); !slices.Equal(got, []string{list}) {
		t.Errorf("claude calls again = %q, want %q", got, list)
	}

	// The record has the version, but the user disabled the plugin: setup installs it again.
	if err := os.WriteFile(filepath.Join(e.claude, "user", "plugin"), []byte(`{"id":"shit@shit","version":"dev","scope":"user","enabled":false}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, stderr, err = e.run(t, "", "setup", "claude-code"); err != nil || !strings.HasPrefix(out, "Set up the Claude Code integration") {
		t.Fatalf("setup with the plugin disabled = %v %q\n%s", err, out, stderr)
	}
	if got := e.calls(t); !slices.Equal(got, append([]string{list}, want...)) {
		t.Errorf("claude calls with the plugin disabled = %q, want the list and %q", got, want)
	}
}

// TestSetupInTwoProjects sets Claude Code up with --scope local in two projects: the record keeps both, with
// their scope, and a refresh updates each at that scope in its project.
func TestSetupInTwoProjects(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	projects := []string{t.TempDir(), t.TempDir()}
	marketplace := pluginDir(e.dataDir())
	for _, p := range projects {
		e.wd = p
		out, stderr, err := e.run(t, "", "setup", "--scope", "local", "claude-code")
		if err != nil {
			t.Fatalf("setup in %s: %v\n%s", p, err, stderr)
		}
		if want := "Set up the Claude Code integration (shit@shit, local scope in " + p + "), version dev: restart your Claude Code sessions to use it.\n"; out != want {
			t.Errorf("output = %q, want %q", out, want)
		}
		calls := []string{
			p + ": plugin marketplace add " + marketplace + " --scope local",
			p + ": plugin install shit@shit --scope local",
			p + ": plugin update shit@shit --scope local",
		}
		if got := e.calls(t); !slices.Equal(got, calls) {
			t.Errorf("claude calls in %s = %q, want %q", p, got, calls)
		}
	}
	mcp, err := os.ReadFile(filepath.Join(marketplace, "plugin", ".mcp.json"))
	if err != nil || !bytes.Contains(mcp, []byte(`"command": "shit"`)) || !bytes.Contains(mcp, []byte(`"SHIT_DAEMON": ""`)) {
		t.Errorf("plugin's .mcp.json = %s, %v; want shit as its command, with SHIT_DAEMON empty", mcp, err)
	}

	// Another version of shit set both up.
	if _, stderr, err := e.run(t, "", "daemon", "stop"); err != nil {
		t.Fatalf("daemon stop: %v\n%s", err, stderr)
	}
	setVersion(t, e.dataDir(), "old")
	d := e.startDaemon(t, "")
	d.expect(t, "integration refreshed harness=\"Claude Code\" setup=\"shit@shit, local scope in "+projects[0])
	d.expect(t, "integration refreshed harness=\"Claude Code\" setup=\"shit@shit, local scope in "+projects[1])
	want := []string{projects[0] + ": plugin update shit@shit --scope local", projects[1] + ": plugin update shit@shit --scope local"}
	if got := e.calls(t); !slices.Equal(got, want) {
		t.Errorf("claude calls = %q, want %q", got, want)
	}
}

// TestSetupRefusesAnotherExecutable sets the default daemon's Claude Code up, which runs shit from PATH, from
// a daemon of another executable than that shit, or with no shit on PATH: the daemon refuses, saying which
// binary to set it up with, so a checkout's build never pins the default plugin to itself.
func TestSetupRefusesAnotherExecutable(t *testing.T) {
	exe, err := filepath.EvalSymlinks(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	if exe, err = filepath.Abs(exe); err != nil {
		t.Fatal(err)
	}
	for name, tc := range map[string]struct {
		// other runs the daemon, a copy of this shit, instead of the shit on PATH.
		other bool
		// emptyPath runs setup, and the daemon it starts, with only an empty directory on PATH.
		emptyPath bool
		refusal   string
	}{
		"another on PATH": {other: true, refusal: "the Claude Code integration runs the shit on PATH, EXE, and this daemon runs OTHER: run setup with EXE, from a daemon it runs"},
		"not found":       {emptyPath: true, refusal: "the Claude Code integration runs shit, which isn't found"},
	} {
		t.Run(name, func(t *testing.T) {
			e := newSetupEnv(t, os.Args[0], true)
			other := filepath.Join(t.TempDir(), "shit")
			b, err := os.ReadFile(os.Args[0])
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(other, b, 0o700); err != nil {
				t.Fatal(err)
			}
			bin, run := "", e
			if tc.other {
				bin = other
			}
			if tc.emptyPath {
				run.env = append(slices.Clone(e.env), "PATH="+t.TempDir())
			}
			// The daemon is started on demand, from the executable setup runs.
			_, stderr, err := run.run(t, bin, "setup", "claude-code")
			var exit *exec.ExitError
			if want := "shit: setup: " + strings.NewReplacer("OTHER", other, "EXE", exe).Replace(tc.refusal); !errors.As(err, &exit) || exit.ExitCode() != 1 || !strings.HasPrefix(stderr, want) {
				t.Errorf("setup = %v %q, want exit status 1 saying %q", err, stderr, want)
			}
			if strings.Contains(stderr, "config") {
				t.Errorf("setup = %q, want it to name no config", stderr)
			}
			if got := e.calls(t); got != nil {
				t.Errorf("claude calls = %q, want none", got)
			}
		})
	}
}

// TestSetupRefusesAScopeTheHarnessHasNot asks for a scope Claude Code doesn't have: the daemon refuses it,
// listing those it has, as an error of the setup, not of the command's usage.
func TestSetupRefusesAScopeTheHarnessHasNot(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	_, stderr, err := e.run(t, "", "setup", "--scope", "global", "claude-code")
	var exit *exec.ExitError
	if want := "shit: setup: Claude Code has no scope \"global\": its scopes are user, project, local\n"; !errors.As(err, &exit) || exit.ExitCode() != 1 || stderr != want {
		t.Errorf("setup = %v %q, want exit status 1 saying %q", err, stderr, want)
	}
	if got := e.calls(t); got != nil {
		t.Errorf("claude calls = %q, want none", got)
	}
}

func TestSetupWithoutClaude(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], false)
	_, stderr, err := e.run(t, "", "setup", "claude-code")
	var exit *exec.ExitError
	if !errors.As(err, &exit) || exit.ExitCode() != 1 || !strings.Contains(stderr, "claude isn't on PATH") {
		t.Errorf("setup = %v %q, want exit status 1 saying claude isn't on PATH", err, stderr)
	}
}

func TestSetupUsesConfiguredDataDir(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	dataDir := filepath.Join(t.TempDir(), "elsewhere")
	writeConfig(t, e.env, fmt.Sprintf("data_dir = %q\nport = 0\nrelay = \"none\"\n", dataDir))
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	if _, err := os.Stat(filepath.Join(pluginDir(dataDir), "plugin", ".mcp.json")); err != nil {
		t.Errorf("plugin isn't in the configured data dir: %v", err)
	}
	if _, err := os.Stat(pluginDir(e.dataDir())); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the default data dir has the plugin (%v), want none", err)
	}
}

// devDaemonConfig writes the config of a daemon beside the default one, with its data in a dir named dev, so
// its plugin is shit-dev, and returns it with its data dir and socket.
func (e setupEnv) devDaemonConfig(t *testing.T) (file, dataDir, sock string) {
	t.Helper()
	file, dataDir = devConfig(t)
	writeFile(t, file, fmt.Sprintf("data_dir = %q\nport = 0\nrelay = \"none\"\n", dataDir))
	return file, dataDir, filepath.Join(dataDir, "daemon.sock")
}

// TestSetupWithAnotherDaemon sets the default daemon's plugin up, then a daemon run with --config sets its
// own up with --scope local in a project: it is named after the daemon's data dir, runs the daemon's
// executable, disables the default plugin there, and reaches its daemon.
func TestSetupWithAnotherDaemon(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup of the default daemon: %v\n%s", err, stderr)
	}
	e.calls(t)
	file, dataDir, sock := e.devDaemonConfig(t)
	e.startDaemon(t, "", "--config", file)
	e.env = append(e.env, "SHIT_DAEMON="+sock)
	exe, err := filepath.EvalSymlinks(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	if exe, err = filepath.Abs(exe); err != nil {
		t.Fatal(err)
	}

	out, stderr, err := e.run(t, "", "setup", "--scope", "local", "claude-code")
	if err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	p := e.wd
	want := "Set up the Claude Code integration (shit-dev@shit-dev, local scope in " + p + "), version dev: restart your Claude Code sessions to use it.\n" +
		"Disabled the default plugin, shit@shit, at the local scope in " + p + ", so sessions there use only shit-dev@shit-dev: `claude plugin enable shit@shit --scope local` there enables it again.\n"
	if out != want {
		t.Errorf("output = %q, want %q", out, want)
	}
	marketplace := filepath.Join(dataDir, "integrations", "claude-code", "shit-dev")
	calls := []string{
		p + ": plugin marketplace add " + marketplace + " --scope local",
		p + ": plugin install shit-dev@shit-dev --scope local",
		p + ": plugin update shit-dev@shit-dev --scope local",
		p + ": plugin list --json",
		p + ": plugin disable shit@shit --scope local",
	}
	if got := e.calls(t); !slices.Equal(got, calls) {
		t.Errorf("claude calls = %q, want %q", got, calls)
	}
	mcp, err := os.ReadFile(filepath.Join(marketplace, "plugin", ".mcp.json"))
	if err != nil || !bytes.Contains(mcp, []byte(`"command": "`+exe+`"`)) || !bytes.Contains(mcp, []byte(`"SHIT_DAEMON": "`+sock+`"`)) {
		t.Errorf("plugin's .mcp.json = %s, %v; want the daemon's executable %s as its command, with SHIT_DAEMON %s", mcp, err, exe, sock)
	}
	if b, err := os.ReadFile(filepath.Join(e.dataDir(), "integrations", "setup.json")); err != nil || bytes.Contains(b, []byte("shit-dev")) {
		t.Errorf("the default daemon's record = %s, %v; want it without the other daemon's setup", b, err)
	}

	// The default plugin stays disabled there, so the setup is current.
	out, stderr, err = e.run(t, "", "setup", "--scope", "local", "claude-code")
	if want := "The Claude Code integration (shit-dev@shit-dev, local scope in " + p + ") is set up already, at version dev.\n"; err != nil || out != want {
		t.Errorf("setup again = %v %q, want %q\n%s", err, out, want, stderr)
	}
}

// TestRefreshAtStart starts the default daemon with its integration set up by another version: it updates
// it, or fails to and tries again at the next start or setup; and a daemon of another executable leaves it.
func TestRefreshAtStart(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	if _, stderr, err := e.run(t, "", "daemon", "stop"); err != nil {
		t.Fatalf("daemon stop: %v\n%s", err, stderr)
	}
	e.calls(t)
	setVersion(t, e.dataDir(), "old")
	config := func() string {
		t.Helper()
		out, stderr, err := e.run(t, "", "config")
		if err != nil {
			t.Fatalf("config: %v\n%s", err, stderr)
		}
		_, refresh, _ := strings.Cut(out, "\nrefresh      ")
		refresh, _, _ = strings.Cut(refresh, "\nfiles ")
		return refresh
	}

	// A daemon whose executable isn't the shit on PATH leaves it.
	other := filepath.Join(t.TempDir(), "shit")
	b, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(other, b, 0o700); err != nil {
		t.Fatal(err)
	}
	d := e.startDaemon(t, other)
	d.expect(t, "integration not refreshed: it runs another shit")
	if got, want := config(), "left the Claude Code integration (shit@shit, user scope) at its version: it runs shit, which isn't this daemon's executable\n"; got != want {
		t.Errorf("config's refresh = %q, want %q", got, want)
	}
	d.stop(t)
	if got := e.calls(t); got != nil {
		t.Errorf("claude calls = %q, want none", got)
	}
	if !recorded(t, e.dataDir(), "old") {
		t.Error("the setup isn't recorded at its old version any more")
	}

	// A failed update is said, and tried again at the next start.
	if err := os.WriteFile(filepath.Join(e.claude, "fail"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	d = e.startDaemon(t, "")
	d.expect(t, "refreshing integration failed")
	if got, want := config(), "failed to update the Claude Code integration (shit@shit, user scope) to version dev, tried again at the next start or setup: claude plugin update shit@shit --scope user: exit status 1: no network\n"; got != want {
		t.Errorf("config's refresh = %q, want %q", got, want)
	}
	d.stop(t)
	if err := os.Remove(filepath.Join(e.claude, "fail")); err != nil {
		t.Fatal(err)
	}
	e.calls(t)
	d = e.startDaemon(t, "")
	d.expect(t, "integration refreshed")
	if got, want := config(), "updated the Claude Code integration (shit@shit, user scope) to version dev: restart your Claude Code sessions to use it\n"; got != want {
		t.Errorf("config's refresh = %q, want %q", got, want)
	}
	if got, want := e.calls(t), []string{e.wd + ": plugin update shit@shit --scope user"}; !slices.Equal(got, want) {
		t.Errorf("claude calls = %q, want %q", got, want)
	}
	if !recorded(t, e.dataDir(), "dev") {
		t.Error("the setup isn't recorded at the daemon's version")
	}
	d.stop(t)

	// Nothing to update at the next start.
	d = e.startDaemon(t, "")
	if got := config(); got != "nothing to update\n" {
		t.Errorf("config's refresh = %q, want nothing to update", got)
	}
	if got := e.calls(t); got != nil {
		t.Errorf("claude calls = %q, want none", got)
	}
}

// TestRefreshAtSetup has the daemon fail to refresh a setup when it starts, then sets another up: the setup
// tries the refresh again.
func TestRefreshAtSetup(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	if _, stderr, err := e.run(t, "", "daemon", "stop"); err != nil {
		t.Fatalf("daemon stop: %v\n%s", err, stderr)
	}
	setVersion(t, e.dataDir(), "old")
	if err := os.WriteFile(filepath.Join(e.claude, "fail"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	d := e.startDaemon(t, "")
	d.expect(t, "refreshing integration failed")
	if err := os.Remove(filepath.Join(e.claude, "fail")); err != nil {
		t.Fatal(err)
	}
	e.calls(t)
	out, stderr, err := e.run(t, "", "setup", "--scope", "local", "claude-code")
	want := "Set up the Claude Code integration (shit@shit, local scope in " + e.wd + "), version dev: restart your Claude Code sessions to use it.\n" +
		"Also updated the Claude Code integration (shit@shit, user scope) to version dev: restart your Claude Code sessions to use it.\n"
	if err != nil || out != want {
		t.Errorf("setup = %v %q, want %q\n%s", err, out, want, stderr)
	}
	if got := e.calls(t); !slices.Contains(got, e.wd+": plugin update shit@shit --scope user") {
		t.Errorf("claude calls = %q, want the user scope's plugin updated", got)
	}
}

// TestTwoDaemonsSetUpSideBySide sets Claude Code up with the default daemon and with one run with --config,
// both by another version: each daemon refreshes only its own when it starts.
func TestTwoDaemonsSetUpSideBySide(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	if _, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup of the default daemon: %v\n%s", err, stderr)
	}
	if _, stderr, err := e.run(t, "", "daemon", "stop"); err != nil {
		t.Fatalf("daemon stop: %v\n%s", err, stderr)
	}
	file, dataDir, sock := e.devDaemonConfig(t)
	dev := e.startDaemon(t, "", "--config", file)
	devEnv := e
	devEnv.env = append(slices.Clone(e.env), "SHIT_DAEMON="+sock)
	if _, stderr, err := devEnv.run(t, "", "setup", "--scope", "local", "claude-code"); err != nil {
		t.Fatalf("setup of the other daemon: %v\n%s", err, stderr)
	}
	dev.stop(t)
	setVersion(t, e.dataDir(), "old")
	setVersion(t, dataDir, "old")
	e.calls(t)

	dev = e.startDaemon(t, "", "--config", file)
	dev.expect(t, "integration refreshed")
	if got, want := e.calls(t), []string{e.wd + ": plugin update shit-dev@shit-dev --scope local"}; !slices.Equal(got, want) {
		t.Errorf("claude calls of the other daemon = %q, want %q", got, want)
	}
	if !recorded(t, e.dataDir(), "old") {
		t.Error("the other daemon refreshed the default daemon's setup")
	}

	def := e.startDaemon(t, "")
	def.expect(t, "integration refreshed")
	if got, want := e.calls(t), []string{e.wd + ": plugin update shit@shit --scope user"}; !slices.Equal(got, want) {
		t.Errorf("claude calls of the default daemon = %q, want %q", got, want)
	}
	if !recorded(t, e.dataDir(), "dev") || !recorded(t, dataDir, "dev") {
		t.Error("each daemon's setup isn't recorded at its version")
	}
}

// setupConfig is the default daemon's config in e, with the relay key as given (none when empty) and a
// comment and a table setup has to keep.
func (e setupEnv) setupConfig(t *testing.T, relayLine string) string {
	t.Helper()
	content := "# mine\nport = 0\n" + relayLine + "\n[update]\ncheck = false # here\n"
	writeConfig(t, e.env, content)
	return content
}

// Without a terminal, setup with no relay key in the config changes nothing, starts no integration and
// tells the agent what to explain and which command to run.
func TestSetupWithoutATerminalAsksTheAgentToChoose(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	before := e.setupConfig(t, "")
	_, stderr, err := e.run(t, "", "setup", "claude-code")
	if err == nil {
		t.Fatal("setup succeeded, want it to fail until the relay is chosen")
	}
	for _, want := range []string{"app.shit.observer", "phone", "end-to-end encrypted", "none", "Recommend the hosted relay", "`shit setup --relay hosted claude-code`", "`shit setup --relay none claude-code`"} {
		if !strings.Contains(stderr, want) {
			t.Errorf("stderr lacks %q:\n%s", want, stderr)
		}
	}
	if got, _ := os.ReadFile(configPath(e.env)); string(got) != before {
		t.Errorf("config = %q, want it unchanged", got)
	}
	if calls := e.calls(t); len(calls) != 0 {
		t.Errorf("claude calls = %q, want none", calls)
	}
}

// --relay answers without asking, rewrites the key in place keeping the file's other keys and comments, and
// restarts the default daemon, which uses it from then on, also when the config has a key already.
func TestSetupRelayFlagSavesTheChoice(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	e.setupConfig(t, `relay = "http://127.0.0.1:1" # was`)
	// The default daemon connects out to the relay, which isn't there.
	out, stderr, err := e.run(t, "", "setup", "--relay", "none", "claude-code")
	if err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	for _, want := range []string{"Saved relay = \"none\" in " + configPath(e.env), "Restarted the daemon", "Set up the Claude Code integration"} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q:\n%s", want, out)
		}
	}
	want := "# mine\nport = 0\nrelay = \"none\" # was\n[update]\ncheck = false # here\n"
	if got, _ := os.ReadFile(configPath(e.env)); string(got) != want {
		t.Errorf("config = %q, want %q", got, want)
	}
	if cfg, stderr, err := e.run(t, "", "config"); err != nil || !strings.Contains(cfg, "relay        none\n") {
		t.Errorf("config = %q, %v\n%s, want the daemon on loopback with no relay", cfg, err, stderr)
	}
	// With the key set, setup asks nothing and changes nothing.
	if out, stderr, err := e.run(t, "", "setup", "claude-code"); err != nil || strings.Contains(out, "Saved") {
		t.Errorf("setup = %q, %v\n%s, want it to ask nothing", out, err, stderr)
	}
	if got, _ := os.ReadFile(configPath(e.env)); string(got) != want {
		t.Errorf("config = %q, want it unchanged", got)
	}
}

// A choice that is the transport the daemon runs already is saved without restarting it.
func TestSetupRelayFlagKeepsTheDaemonWhenNothingChanges(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	e.setupConfig(t, "")
	out, stderr, err := e.run(t, "", "setup", "--relay", "none", "claude-code")
	if err != nil || !strings.Contains(out, "Saved relay = \"none\"") || strings.Contains(out, "Restarted") {
		t.Errorf("setup = %q, %v\n%s, want the key saved and the daemon kept", out, err, stderr)
	}
}

func TestSetupRelayFlagIsHostedOrNone(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	_, stderr, err := e.run(t, "", "setup", "--relay", "https://example.org", "claude-code")
	if err == nil || !strings.Contains(stderr, "--relay is hosted or none") {
		t.Errorf("setup = %v\n%s, want a usage error", err, stderr)
	}
}

// A daemon started by hand isn't restarted: setup saves the key in its file and says it takes effect at its
// next start, and still sets the integration up.
func TestSetupRelayOfAnotherDaemon(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	file, _, sock := e.devDaemonConfig(t)
	before, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, file, strings.Replace(string(before), "relay = \"none\"", "relay = \"http://127.0.0.1:1\"", 1))
	e.startDaemon(t, "", "--config", file)
	e.env = append(e.env, "SHIT_DAEMON="+sock)
	out, stderr, err := e.run(t, "", "setup", "--relay", "none", "claude-code")
	if err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	for _, want := range []string{"Saved relay = \"none\" in " + file, "uses it from its next start", "Set up the Claude Code integration"} {
		if !strings.Contains(out, want) {
			t.Errorf("output lacks %q:\n%s", want, out)
		}
	}
	if got, _ := os.ReadFile(file); string(got) != string(before) {
		t.Errorf("file = %q, want the key set back to none: %q", got, before)
	}
}

// handStartedWithoutRelay starts a daemon by hand whose config has no relay key, and returns its file, its
// socket, and the file setup should leave when it saves the hosted relay: its keys and comment kept. Setup
// doesn't restart that daemon, so nothing dials the hosted relay.
func (e setupEnv) handStartedWithoutRelay(t *testing.T) (file, sock, want string) {
	t.Helper()
	file, _, sock = e.devDaemonConfig(t)
	b, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	const keys = "port = 0\nrelay = \"none\"\n"
	writeFile(t, file, strings.Replace(string(b), keys, "port = 0 # mine\n", 1))
	want = strings.Replace(string(b), keys, "port = 0 # mine\nrelay = \"https://app.shit.observer\"\n", 1)
	e.startDaemon(t, "", "--config", file)
	return file, sock, want
}

func TestSetupRelayFlagSavesTheHostedRelay(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	file, sock, want := e.handStartedWithoutRelay(t)
	e.env = append(e.env, "SHIT_DAEMON="+sock)
	if out, stderr, err := e.run(t, "", "setup", "--relay", "hosted", "claude-code"); err != nil || !strings.Contains(out, "Saved relay = \"https://app.shit.observer\" in "+file) {
		t.Fatalf("setup = %q, %v\n%s, want the hosted relay saved", out, err, stderr)
	}
	if got, _ := os.ReadFile(file); string(got) != want {
		t.Errorf("file = %q, want %q", got, want)
	}
}

// Enter on the terminal picks the hosted relay, and saves it.
func TestSetupEnterSavesTheHostedRelay(t *testing.T) {
	e := newSetupEnv(t, os.Args[0], true)
	file, sock, want := e.handStartedWithoutRelay(t)
	t.Setenv("SHIT_DAEMON", sock)
	fakeTerminalInput(t, "\n", true)
	c, err := connect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if _, _, err := chooseRelay(context.Background(), &out, c, "claude-code", ""); err != nil {
		t.Fatalf("chooseRelay: %v\n%s", err, &out)
	}
	if got, _ := os.ReadFile(file); string(got) != want {
		t.Errorf("file = %q, want %q", got, want)
	}
}

// fakeTerminalInput makes the owner's terminal read input, and fail the test if it is asked when it isn't
// meant to be.
func fakeTerminalInput(t *testing.T, input string, wantAsked bool) {
	t.Helper()
	prev := terminal
	asked := false
	terminal = func() (io.Reader, bool) { asked = true; return strings.NewReader(input), true }
	t.Cleanup(func() {
		terminal = prev
		if asked != wantAsked {
			t.Errorf("terminal asked = %v, want %v", asked, wantAsked)
		}
	})
}

// On a terminal, setup with no relay key explains the choice and saves the answer.
func TestSetupAsksOnATerminal(t *testing.T) {
	env := setSocketEnv(t)
	t.Setenv("SHIT_TEST_MAIN", "1")
	t.Setenv("SHIT_DAEMON", "")
	t.Cleanup(func() { _ = run(context.Background(), io.Discard, []string{"daemon", "stop"}) })
	writeConfig(t, env, "# mine\nport = 0\n")
	fakeTerminalInput(t, "banana\nnone\n", true)
	c, err := connect(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if _, _, err := chooseRelay(context.Background(), &out, c, "claude-code", ""); err != nil {
		t.Fatalf("chooseRelay: %v\n%s", err, &out)
	}
	for _, want := range []string{"app.shit.observer", "phone", "remote machine", "ciphertext", "this machine only", "Type hosted or none.", "Saved relay = \"none\""} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("output lacks %q:\n%s", want, &out)
		}
	}
	if got, _ := os.ReadFile(configPath(env)); string(got) != "# mine\nport = 0\nrelay = \"none\"\n" {
		t.Errorf("config = %q", got)
	}
}

func TestAskRelay(t *testing.T) {
	for _, tc := range []struct{ in, want, err string }{
		{"\n", "hosted", ""},
		{"hosted\n", "hosted", ""},
		{" None \n", "none", ""},
		{"hosted", "hosted", ""},
		{"", "", "no answer"},
	} {
		var out bytes.Buffer
		got, err := askRelay(&out, strings.NewReader(tc.in))
		if got != tc.want || (err == nil) != (tc.err == "") || (err != nil && !strings.Contains(err.Error(), tc.err)) {
			t.Errorf("askRelay(%q) = %q, %v; want %q, %q", tc.in, got, err, tc.want, tc.err)
		}
	}
}
