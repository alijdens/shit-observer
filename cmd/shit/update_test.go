package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/githubtest"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/update"
)

// fakeShit is a shit that only says it is version %s, as a release's would.
const fakeShit = "#!/bin/sh\necho 'shit %s (0123456789ab)'\n"

// updateEnv is a copy of this test's shit installed in a directory of its own and run through a link in
// another, as SHIT_TEST_VERSION, with a fake channel to update from. Its socket, data and config are the
// test's own, set in the test's environment too.
type updateEnv struct {
	// installed is the copy, and link the link to it that runs.
	installed, link string
	// before is installed's file before any update.
	before os.FileInfo
	// channel is the releases it updates from, at url.
	channel *githubtest.Releases
	url     string
	env     []string
}

func newUpdateEnv(t *testing.T) updateEnv {
	t.Helper()
	e := updateEnv{installed: filepath.Join(t.TempDir(), "shit"), link: filepath.Join(t.TempDir(), "shit"), channel: githubtest.Serve(t)}
	b, err := os.ReadFile(os.Args[0])
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(e.installed, b, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(e.installed, e.link); err != nil {
		t.Fatal(err)
	}
	if e.before, err = os.Stat(e.installed); err != nil {
		t.Fatal(err)
	}
	e.url = e.channel.URL
	e.env = append(setSocketEnv(t), "SHIT_TEST_MAIN=1", "SHIT_TEST_CHANNEL="+e.url, "SHIT_DAEMON=")
	return e
}

// publish publishes bin in the channel as this machine's shit at version, alone.
func (e updateEnv) publish(t *testing.T, version string, bin []byte) {
	t.Helper()
	e.channel.Publish(version, releaseFiles(t, version, bin))
}

// releaseFiles is version's archive for this machine, holding bin, and its SHA256SUMS.
func releaseFiles(t *testing.T, version string, bin []byte) map[string][]byte {
	t.Helper()
	var archive bytes.Buffer
	gz := gzip.NewWriter(&archive)
	tw := tar.NewWriter(gz)
	// A release's archive holds the notices too, here first, the harder order for what looks for the binary.
	for _, f := range []struct {
		name    string
		content []byte
	}{{"LICENSE", []byte("a licence\n")}, {"NOTICE", []byte("a notice\n")}, {"THIRD_PARTY_NOTICES.txt", []byte("notices\n")}, {"shit", bin}} {
		if err := tw.WriteHeader(&tar.Header{Name: f.name, Mode: 0o755, Size: int64(len(f.content)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		tw.Write(f.content)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	gz.Close()
	name := fmt.Sprintf("shit-%s-%s-%s.tar.gz", version, runtime.GOOS, runtime.GOARCH)
	return map[string][]byte{name: archive.Bytes(), "SHA256SUMS": fmt.Appendf(nil, "%x  %s\n", sha256.Sum256(archive.Bytes()), name)}
}

// run runs the link to the installed shit at running, the version it says it is, with env added.
func (e updateEnv) run(t *testing.T, running string, env []string, args ...string) (stdout, stderr string, err error) {
	t.Helper()
	cmd := exec.Command(e.link, args...)
	cmd.Env = append(append(append(os.Environ(), e.env...), "SHIT_TEST_VERSION="+running), env...)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err = cmd.Run()
	return out.String(), errOut.String(), err
}

// unchanged fails the test unless the installed shit is still the copy, alone in its directory.
func (e updateEnv) unchanged(t *testing.T) {
	t.Helper()
	now, err := os.Stat(e.installed)
	if err != nil || !os.SameFile(now, e.before) || now.Size() != e.before.Size() {
		t.Errorf("the installed shit was replaced (%v)", err)
	}
	if got := entries(t, filepath.Dir(e.installed)); !slices.Equal(got, []string{"shit"}) {
		t.Errorf("the install directory holds %q, want shit alone", got)
	}
}

// noDaemon fails the test if a daemon was started.
func noDaemon(t *testing.T) {
	t.Helper()
	if _, err := os.Lstat(socket.Path()); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("a daemon was started (%v)", err)
	}
}

func exitCode(err error) int {
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return exit.ExitCode()
	}
	if err != nil {
		return -1
	}
	return 0
}

func TestUpdateCheck(t *testing.T) {
	e := newUpdateEnv(t)
	for _, tc := range []struct{ running, latest, want string }{
		{"0.7.2", "0.7.3", "shit 0.7.3 is available (you run 0.7.2), from " + e.url + "\n"},
		{"0.7.2", "0.8.0", "shit 0.8.0 is available (you run 0.7.2), from " + e.url + "\n0.8.0 is a breaking release: your browsers and agent sessions need it too\n"},
		{"0.8.0-rc.1", "0.8.0", "shit 0.8.0 is available (you run 0.8.0-rc.1), from " + e.url + "\n"},
		{"0.8.0", "0.8.0", "shit 0.8.0 is the latest, from " + e.url + "\n"},
		{"0.8.1", "0.8.0", "you run 0.8.1, newer than the channel's 0.8.0, from " + e.url + "\n"},
	} {
		e.publish(t, tc.latest, fmt.Appendf(nil, fakeShit, tc.latest))
		out, stderr, err := e.run(t, tc.running, nil, "update", "--check")
		if err != nil || out != tc.want {
			t.Errorf("%s with %s in the channel: update --check = %v %q\n%s; want %q", tc.running, tc.latest, err, out, stderr, tc.want)
		}
	}
	e.unchanged(t)
	noDaemon(t)
}

// A channel that can't be read fails both forms, and a malformed version leaves the old shit in place
// (internal/update's tests cover the channel's errors).
func TestUpdateChannelErrors(t *testing.T) {
	e := newUpdateEnv(t)
	for _, tc := range []struct {
		args       []string
		sums, want string
	}{
		{[]string{"update", "--check"}, "", "shit: can't download " + e.url + "/latest/download/SHA256SUMS: 404 Not Found\n"},
		{[]string{"update"}, sha256Hex + "  shit-0.8.0;rm -rf-" + runtime.GOOS + "-" + runtime.GOARCH + ".tar.gz\n",
			"shit: the channel " + e.url + " lists a shit for " + runtime.GOOS + "/" + runtime.GOARCH + " whose version isn't a release's\n"},
	} {
		if tc.sums != "" {
			e.channel.Publish("0.8.0", map[string][]byte{"SHA256SUMS": []byte(tc.sums)})
		}
		out, stderr, err := e.run(t, "0.7.2", nil, tc.args...)
		if exitCode(err) != 1 || out != "" || stderr != tc.want {
			t.Errorf("%q = %v %q %q, want exit 1 and %q", tc.args, err, out, stderr, tc.want)
		}
	}
	e.unchanged(t)
}

const sha256Hex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// An update replaces the file the link leads to, and starts no daemon when none runs. A daemon given with
// SHIT_DAEMON keeps the old shit.
func TestUpdate(t *testing.T) {
	for _, tc := range []struct {
		latest   string
		breaking bool
	}{{"0.7.3", false}, {"0.8.0", true}} {
		t.Run(tc.latest, func(t *testing.T) {
			e := newUpdateEnv(t)
			bin := fmt.Appendf(nil, fakeShit, tc.latest)
			e.publish(t, tc.latest, bin)
			other := filepath.Join(t.TempDir(), "daemon.sock")
			out, stderr, err := e.run(t, "0.7.2", []string{"SHIT_DAEMON=" + other}, "update")
			if err != nil {
				t.Fatalf("update: %v\n%s", err, stderr)
			}
			want := fmt.Sprintf("downloading shit %s from %s/tag/v%[1]s\n", tc.latest, e.url) +
				fmt.Sprintf("shit %s for %s/%s: checksum OK\nupdated %s: 0.7.2 → %s\n", tc.latest, runtime.GOOS, runtime.GOARCH, e.installed, tc.latest)
			if tc.breaking {
				want += tc.latest + " is a breaking release: your browsers and agent sessions need it too\n"
			}
			want += fmt.Sprintf("the daemon at %s (SHIT_DAEMON) still runs 0.7.2: restart it by hand to run %s\n", other, tc.latest)
			if out != want {
				t.Errorf("update = %q, want %q", out, want)
			}
			if got, err := os.ReadFile(e.installed); err != nil || !bytes.Equal(got, bin) {
				t.Errorf("installed shit = %q, %v; want the channel's", got, err)
			}
			if got := entries(t, filepath.Dir(e.installed)); !slices.Equal(got, []string{"shit"}) {
				t.Errorf("the install directory holds %q, want shit alone", got)
			}
			if fi, err := os.Lstat(e.link); err != nil || fi.Mode()&os.ModeSymlink == 0 {
				t.Errorf("the link isn't a link any more (%v)", err)
			}
			noDaemon(t)
		})
	}
}

func TestUpdateNothingNewer(t *testing.T) {
	e := newUpdateEnv(t)
	e.publish(t, "0.8.0", fmt.Appendf(nil, fakeShit, "0.8.0"))
	for running, want := range map[string]string{
		"0.8.0": "shit 0.8.0 is the latest, from " + e.url + "\n",
		"0.8.1": "you run 0.8.1, newer than the channel's 0.8.0, from " + e.url + "\n",
	} {
		if out, stderr, err := e.run(t, running, nil, "update"); err != nil || out != want {
			t.Errorf("update at %s = %v %q\n%s; want %q", running, err, out, stderr, want)
		}
	}
	e.unchanged(t)
	noDaemon(t)
}

// A step that fails leaves the old shit in place, and says why (a malformed version: TestUpdateChannelErrors).
func TestUpdateLeavesTheOldShit(t *testing.T) {
	for _, tc := range []struct {
		name string
		// publish publishes 0.8.0 in e.
		publish func(t *testing.T, e updateEnv)
		want    string
	}{
		{"bad checksum", func(t *testing.T, e updateEnv) {
			files := releaseFiles(t, "0.8.0", fmt.Appendf(nil, fakeShit, "0.8.0"))
			files["SHA256SUMS"] = append([]byte(sha256Hex), files["SHA256SUMS"][64:]...)
			e.channel.Publish("0.8.0", files)
		}, fmt.Sprintf("shit-0.8.0-%s-%s.tar.gz doesn't match its checksum in ", runtime.GOOS, runtime.GOARCH)},
		{"not a program", func(t *testing.T, e updateEnv) {
			e.publish(t, "0.8.0", []byte("not a program"))
		}, "shit 0.8.0 doesn't run on this machine: "},
		{"fails to run", func(t *testing.T, e updateEnv) {
			e.publish(t, "0.8.0", []byte("#!/bin/sh\nexit 1\n"))
		}, "shit 0.8.0 doesn't run on this machine: exit status 1"},
		{"another version", func(t *testing.T, e updateEnv) {
			e.publish(t, "0.8.0", fmt.Appendf(nil, fakeShit, "0.9.0"))
		}, "the download of shit 0.8.0 says it is another version"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := newUpdateEnv(t)
			tc.publish(t, e)
			_, stderr, err := e.run(t, "0.7.2", nil, "update")
			if exitCode(err) != 1 || !strings.Contains(stderr, tc.want) {
				t.Errorf("update = %v %q, want exit 1 saying %q", err, stderr, tc.want)
			}
			e.unchanged(t)
		})
	}
}

func TestUpdateUnwritableDirectory(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes anywhere")
	}
	e := newUpdateEnv(t)
	e.publish(t, "0.8.0", fmt.Appendf(nil, fakeShit, "0.8.0"))
	dir := filepath.Dir(e.installed)
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.Chmod(dir, 0o755) })
	_, stderr, err := e.run(t, "0.7.2", nil, "update")
	want := "shit: can't write to " + dir + ", where shit is: install it again to a directory you can write to, with SHIT_INSTALL_DIR set to it: nothing updated\n"
	if exitCode(err) != 1 || stderr != want {
		t.Errorf("update = %v %q, want exit 1 and %q", err, stderr, want)
	}
	e.unchanged(t)
}

// A build with no channel refuses before asking anything.
func TestUpdateLocalBuild(t *testing.T) {
	setBuild(t, "0.8.0+5.gabc123def456", "abc123def456")
	for _, args := range [][]string{{"update"}, {"update", "--check"}} {
		err := run(context.Background(), io.Discard, args)
		var u usageError
		if want := "this shit was built locally (0.8.0+5.gabc123def456): it doesn't update itself"; err == nil || err.Error() != want || errors.As(err, &u) {
			t.Errorf("%q = %v, want %q, exiting 1", args, err, want)
		}
	}
}

// A refresh still running after refreshWait is said, and not waited for.
func TestUpdateRefreshTimeout(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"refresh": {"running": true, "setups": []}}`)
	}))
	t.Cleanup(srv.Close)
	c, err := api.NewClientWithResponses(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer func(d time.Duration) { refreshWait = d }(refreshWait)
	refreshWait = 0
	// Bounds a wait that would never end.
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	v, _ := update.Parse("0.8.0")
	var out strings.Builder
	if err := printRefresh(ctx, &out, c, v); err != nil {
		t.Fatal(err)
	}
	if want := "refresh      still running after 0s: `shit config` shows how it ends\n"; out.String() != want {
		t.Errorf("output = %q, want %q", out.String(), want)
	}
}

// An update restarts the default daemon from the new file, which refreshes the integrations, and prints
// how that went. The new shit is a real build: a copy of this test would say the old version, and a
// script's daemon would run another executable than the integration, and leave it.
func TestUpdateRestartsTheDaemon(t *testing.T) {
	if testing.Short() {
		t.Skip("builds the CLI")
	}
	e := newUpdateEnv(t)
	s := newSetupEnv(t, e.link, true)
	// e's directories replace s's, so the daemon is the one e's environment reaches.
	s.env = append(append(s.env, e.env...), "SHIT_TEST_VERSION=0.7.2")
	t.Cleanup(func() {
		if _, stderr, err := s.run(t, "", "daemon", "stop"); err != nil {
			t.Errorf("daemon stop: %v\n%s", err, stderr)
		}
	})
	if _, stderr, err := s.run(t, "", "setup", "claude-code"); err != nil {
		t.Fatalf("setup: %v\n%s", err, stderr)
	}
	s.calls(t)
	bin, err := os.ReadFile(buildCLI(t, t.TempDir(), "shit", "-ldflags", "-X github.com/alijdens/shit-observer/internal/version.Version=0.8.0"))
	if err != nil {
		t.Fatal(err)
	}
	e.publish(t, "0.8.0", bin)
	// A daemon given with SHIT_DAEMON is left at the old version.
	file, _ := devConfig(t)
	other, _, _ := startDaemonRunConfig(t, append(slices.Clip(e.env), "SHIT_TEST_VERSION=0.7.2"), file)

	withOther := s
	withOther.env = append(slices.Clip(s.env), "SHIT_DAEMON="+other)
	out, stderr, err := withOther.run(t, "", "update")
	if err != nil {
		t.Fatalf("update: %v\n%s", err, stderr)
	}
	want := "restarted the daemon at 0.8.0\nrefresh      updated the Claude Code integration (shit@shit, user scope) to version 0.8.0: restart your Claude Code sessions to use it\n" +
		"the daemon at " + other + " (SHIT_DAEMON) still runs 0.7.2: restart it by hand to run 0.8.0\n"
	if !strings.HasSuffix(out, want) {
		t.Errorf("update = %q, want it to end with %q", out, want)
	}
	// The daemon runs in /, detached from the command that started it.
	if got, want := s.calls(t), []string{"/: plugin update shit@shit --scope user"}; !slices.Equal(got, want) {
		t.Errorf("claude calls = %q, want %q", got, want)
	}
	if out, stderr, err := s.run(t, "", "daemon", "status"); err != nil || out != "running, version 0.8.0\n" {
		t.Errorf("daemon status = %v %q\n%s; want the new version running", err, out, stderr)
	}
	if out, stderr, err := withOther.run(t, "", "daemon", "status"); err != nil || out != "running, version 0.7.2\n" {
		t.Errorf("SHIT_DAEMON's daemon status = %v %q\n%s; want the old version running", err, out, stderr)
	}
}
