package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ecdh"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/connections"
	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/daemonclient"
	"github.com/alijdens/shit-observer/internal/pairing"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/relay/relaytest"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/store"
	"github.com/alijdens/shit-observer/internal/version"
	"github.com/alijdens/shit-observer/internal/webserver"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

// TestMain lets a test run the CLI's main as a subprocess, so it can send it signals, as another version
// with SHIT_TEST_VERSION, with a channel and an install script with SHIT_TEST_CHANNEL and
// SHIT_TEST_INSTALL_URL, taking its stderr for a terminal with SHIT_TEST_TERMINAL=1, and sweeping its store
// every SHIT_TEST_SWEEP. A daemon it runs without a config file, as after a reset, serves on a free port.
func TestMain(m *testing.M) {
	if os.Getenv("SHIT_TEST_MAIN") == "1" {
		config.DefaultPort = 0
		if v := os.Getenv("SHIT_TEST_VERSION"); v != "" {
			version.Version = v
		}
		version.Channel = os.Getenv("SHIT_TEST_CHANNEL")
		version.InstallURL = os.Getenv("SHIT_TEST_INSTALL_URL")
		if os.Getenv("SHIT_TEST_TERMINAL") == "1" {
			stderrIsTerminal = func() bool { return true }
		}
		if v := os.Getenv("SHIT_TEST_SWEEP"); v != "" {
			every, err := time.ParseDuration(v)
			if err != nil {
				panic(err)
			}
			store.SweepInterval = every
		}
		main()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// socketEnv points the socket, the data directory and the config directory at a fresh directory, on
// Linux and macOS alike, so no test reads the developer's config, and writes a config there that serves
// the web app on a free port.
func socketEnv(t *testing.T) []string {
	root := sockettest.TempDir(t)
	env := []string{"XDG_RUNTIME_DIR=" + root, "TMPDIR=" + root, "XDG_DATA_HOME=" + root + "/data", "XDG_CONFIG_HOME=" + root + "/config"}
	// macOS has no XDG config dir: its config dir is in HOME.
	if runtime.GOOS == "darwin" {
		env = append(env, "HOME="+root+"/home")
	}
	// The relay is chosen, as setup asks when it isn't.
	writeConfig(t, env, "port = 0\nrelay = \"none\"\n")
	return env
}

// envValue is key's value in env.
func envValue(env []string, key string) string {
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, key+"="); ok {
			return v
		}
	}
	panic("env has no " + key)
}

// configPath is the default daemon's config file under env's config dir.
func configPath(env []string) string {
	if runtime.GOOS == "darwin" {
		return filepath.Join(envValue(env, "HOME"), "Library", "Application Support", "shit", "config.toml")
	}
	return filepath.Join(envValue(env, "XDG_CONFIG_HOME"), "shit", "config.toml")
}

// writeConfig writes the default daemon's config file under env's config dir.
func writeConfig(t *testing.T, env []string, content string) {
	t.Helper()
	writeFile(t, configPath(env), content)
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

// dbPath is the database a daemon run with env uses.
func dbPath(env []string) string {
	return filepath.Join(envValue(env, "XDG_DATA_HOME"), "shit", "shit.db")
}

// setSocketEnv sets socketEnv's variables in the test's environment, and returns them.
func setSocketEnv(t *testing.T) []string {
	env := socketEnv(t)
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		t.Setenv(k, v)
	}
	return env
}

func TestVersionWithoutDaemon(t *testing.T) {
	setSocketEnv(t)
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"version"}); err != nil {
		t.Fatal(err)
	}
	if got, want := out.String(), "cli dev\n"; got != want {
		t.Errorf("output = %q, want %q", got, want)
	}
	if _, err := os.Lstat(socket.Dir()); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("version created the socket directory (%v): it must not start a daemon", err)
	}
}

func TestVersionFlag(t *testing.T) {
	setSocketEnv(t)
	for _, tc := range []struct{ version, commit, want string }{
		{"dev", "", "shit dev\n"},
		{"0.8.0", "0123456789ab", "shit 0.8.0 (0123456789ab)\n"},
	} {
		setBuild(t, tc.version, tc.commit)
		var out bytes.Buffer
		if err := run(context.Background(), &out, []string{"--version"}); err != nil {
			t.Fatal(err)
		}
		if got := out.String(); got != tc.want {
			t.Errorf("output = %q, want %q", got, tc.want)
		}
	}
}

// setBuild stamps this test's binary with a version and commit, as the Makefile does, until the test ends.
func setBuild(t *testing.T, v, commit string) {
	t.Helper()
	oldVersion, oldCommit := version.Version, version.Commit
	version.Version, version.Commit = v, commit
	t.Cleanup(func() { version.Version, version.Commit = oldVersion, oldCommit })
}

func TestVersionRefusesNonPrivateSocketDir(t *testing.T) {
	setSocketEnv(t)
	if err := os.Mkdir(socket.Dir(), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(socket.Dir(), 0o755); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	err := run(context.Background(), &out, []string{"version"})
	if err == nil || !strings.Contains(err.Error(), "not private") {
		t.Fatalf("run(version) = %v, want a refusal", err)
	}
	if got, want := out.String(), "cli dev\n"; got != want {
		t.Errorf("output = %q, want %q", got, want)
	}
}

func TestVersionWithDaemon(t *testing.T) {
	setSocketEnv(t)
	setBuild(t, "0.8.0", "0123456789ab")
	d := daemon.New(socket.Path(), "9.9.9-fake")
	ready := make(chan struct{})
	d.Register(daemon.Hook{Name: "ready", Start: func(context.Context) error { close(ready); return nil }})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("daemon stopped: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}

	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"version"}); err != nil {
		t.Fatal(err)
	}
	if got, want := out.String(), "cli 0.8.0 (0123456789ab)\ndaemon 9.9.9-fake (0123456789ab)\n"; got != want {
		t.Errorf("output = %q, want %q", got, want)
	}
}

func TestDaemonRunStopsOnSignal(t *testing.T) {
	for _, sig := range []syscall.Signal{syscall.SIGINT, syscall.SIGTERM} {
		t.Run(sig.String(), func(t *testing.T) {
			env := socketEnv(t)
			cmd := exec.Command(os.Args[0], "daemon", "run")
			cmd.Env = append(os.Environ(), append(env, "SHIT_TEST_MAIN=1")...)
			stderr, err := cmd.StderrPipe()
			if err != nil {
				t.Fatal(err)
			}
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { cmd.Process.Kill() })

			listening := make(chan struct{})
			go func() {
				s := bufio.NewScanner(stderr)
				for s.Scan() {
					if strings.Contains(s.Text(), "daemon listening") {
						close(listening)
						break
					}
				}
				// Keeps draining, so the daemon never blocks on a full pipe.
				for s.Scan() {
				}
			}()
			select {
			case <-listening:
			case <-time.After(waitTimeout):
				t.Fatal("daemon not listening")
			}

			if err := cmd.Process.Signal(sig); err != nil {
				t.Fatal(err)
			}
			exited := make(chan error, 1)
			go func() { exited <- cmd.Wait() }()
			select {
			case err := <-exited:
				if err != nil {
					t.Fatalf("daemon exited with %v, want a clean exit", err)
				}
			case <-time.After(waitTimeout):
				t.Fatal("daemon didn't stop")
			}
			root := strings.TrimPrefix(env[0], "XDG_RUNTIME_DIR=")
			entries, err := os.ReadDir(root + "/shit")
			if err != nil {
				t.Fatal(err)
			}
			// The lock file stays: see socket.TryLock.
			if len(entries) != 1 || entries[0].Name() != "daemon.lock" {
				t.Errorf("socket directory holds %v after stopping, want only daemon.lock", entries)
			}
			for path, want := range map[string]os.FileMode{
				root + "/data/shit":              0o700,
				root + "/data/shit/shit.db":      0o600,
				root + "/data/shit/instance.key": 0o600,
			} {
				info, err := os.Stat(path)
				if err != nil {
					t.Errorf("the daemon didn't create its data: %v", err)
					continue
				}
				if got := info.Mode().Perm(); got != want {
					t.Errorf("%s mode = %04o, want %04o", path, got, want)
				}
			}
		})
	}
}

func TestDaemonStatusAndStop(t *testing.T) {
	setSocketEnv(t)
	for _, cmd := range []string{"status", "stop"} {
		var out bytes.Buffer
		if err := run(context.Background(), &out, []string{"daemon", cmd}); err != nil {
			t.Fatal(err)
		}
		if got, want := out.String(), "not running\n"; got != want {
			t.Errorf("daemon %s without daemon = %q, want %q", cmd, got, want)
		}
	}

	d := daemon.New(socket.Path(), "9.9.9-fake")
	ready := make(chan struct{})
	d.Register(daemon.Hook{Name: "ready", Start: func(context.Context) error { close(ready); return nil }})
	done := make(chan error, 1)
	go func() { done <- d.Run(context.Background()) }()
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("daemon stopped: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}

	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"daemon", "status"}); err != nil {
		t.Fatal(err)
	}
	if got, want := out.String(), "running, version 9.9.9-fake\n"; got != want {
		t.Errorf("daemon status = %q, want %q", got, want)
	}
	out.Reset()
	if err := run(context.Background(), &out, []string{"daemon", "stop"}); err != nil {
		t.Fatal(err)
	}
	if got, want := out.String(), "stopped\n"; got != want {
		t.Errorf("daemon stop = %q, want %q", got, want)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("daemon Run = %v, want nil", err)
		}
	case <-time.After(waitTimeout):
		t.Fatal("daemon didn't stop")
	}
}

// TestConnectRecoversFromCrash kills a daemon, so its socket stays behind, then connects: connect starts
// a new daemon in the background, of this CLI's version, logging to the state directory.
func TestConnectRecoversFromCrash(t *testing.T) {
	setSocketEnv(t)
	t.Setenv("XDG_STATE_HOME", sockettest.TempDir(t))
	// The daemon connect starts is this test binary, which runs main with it.
	t.Setenv("SHIT_TEST_MAIN", "1")

	crashed := exec.Command(os.Args[0], "daemon", "run")
	stderr, err := crashed.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := crashed.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { crashed.Process.Kill() })
	s := bufio.NewScanner(stderr)
	for s.Scan() && !strings.Contains(s.Text(), "daemon listening") {
	}
	go func() {
		for s.Scan() {
		}
	}()
	if err := crashed.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	crashed.Wait()
	if _, err := os.Lstat(socket.Path()); err != nil {
		t.Fatalf("the killed daemon's socket is gone (%v): the test needs it stale", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	c, err := connect(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := run(context.Background(), io.Discard, []string{"daemon", "stop"}); err != nil {
			t.Errorf("daemon stop: %v", err)
		}
	})
	v, err := c.GetVersionWithResponse(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if v.JSON200 == nil || v.JSON200.Version != version.Version {
		t.Fatalf("GetVersion = %s %s, want the CLI's version", v.Status(), v.Body)
	}
	logPath, err := daemonclient.LogPath()
	if err != nil {
		t.Fatal(err)
	}
	log, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(log), "removing stale socket") || !strings.Contains(string(log), "daemon listening") {
		t.Errorf("daemon log = %q, want the new daemon removing the stale socket and listening", log)
	}
}

// A command whose daemon can't write its data dir says why, and to run it outside the sandbox, as does the
// daemon run by hand, while help needs no daemon.
func TestCommandWhenTheDaemonCantWriteItsData(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("root writes any directory")
	}
	env := setSocketEnv(t)
	t.Setenv("XDG_STATE_HOME", sockettest.TempDir(t))
	// The daemon the command starts is this test binary, which runs main with it.
	t.Setenv("SHIT_TEST_MAIN", "1")
	dataHome := envValue(env, "XDG_DATA_HOME")
	if err := os.Mkdir(dataHome, 0o500); err != nil {
		t.Fatal(err)
	}

	err := run(context.Background(), io.Discard, []string{"config"})
	want := "create data directory: mkdir " + dataHome + "/shit: permission denied (a sandbox may be blocking the daemon at " +
		socket.Path() + ": run this command outside the sandbox, or have the user run it)"
	if err == nil || err.Error() != "start the daemon: "+want {
		t.Errorf("config = %v, want %q", err, "start the daemon: "+want)
	}
	if err := run(context.Background(), io.Discard, []string{"daemon", "run"}); err == nil || err.Error() != want {
		t.Errorf("daemon run = %v, want %q", err, want)
	}
	if err := run(context.Background(), io.Discard, []string{"help"}); err != nil {
		t.Errorf("help = %v", err)
	}
}

func TestDaemonRunServesWebApp(t *testing.T) {
	url := startDaemonRun(t, socketEnv(t))

	// For any id: the page decides.
	resp, err := http.Get(url + webserver.LinePath(webserver.Line) + "/i/q3JxV0d8pR2kM4tY7wNc9A/r/abc")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `<div id="root">`) {
		t.Errorf("GET a review page = %s %q, want the bundled app's index.html", resp.Status, body)
	}
}

func TestDaemonRunUsesConfig(t *testing.T) {
	env := socketEnv(t)
	dataDir := filepath.Join(sockettest.TempDir(t), "elsewhere")
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	writeConfig(t, env, fmt.Sprintf("data_dir = %q\nport = %d\n", dataDir, port))

	url := startDaemonRun(t, env)
	if want := fmt.Sprintf("http://127.0.0.1:%d", port); url != want {
		t.Errorf("web app at %s, want %s", url, want)
	}
	resp, err := http.Get(url + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("GET / = %s, want the app", resp.Status)
	}
	for _, name := range []string{"shit.db", "instance.key"} {
		if _, err := os.Stat(filepath.Join(dataDir, name)); err != nil {
			t.Errorf("%s isn't in the configured data dir: %v", name, err)
		}
	}
	if _, err := os.Stat(dbPath(env)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the default data dir has a database (%v), want none", err)
	}
}

// paired is a browser paired with the instance before its daemon starts.
type paired struct {
	browser channeltest.Browser
	key     *ecdh.PublicKey
	id      string
}

func pair(t *testing.T, env []string) paired {
	t.Helper()
	return pairIn(t, dbPath(env))
}

// pairIn pairs a browser with the instance whose database is at path.
func pairIn(t *testing.T, path string) paired {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	browser := channeltest.Pair(t, st)
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	return paired{browser: browser, key: key.PublicKey(), id: channel.InstanceID(key.PublicKey().Bytes())}
}

// wsURL is the WebSocket URL of path on the web app at url.
func wsURL(url, path string) string {
	return "ws" + strings.TrimPrefix(url, "http") + path
}

// connect opens a channel from the browser to the daemon serving the web app at url.
func (e paired) connect(t *testing.T, url string) *channel.Session {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, wsURL(url, "/i/"+e.id+"/channel"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {url}}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	s, err := channel.Initiate(ctx, connections.WebSocketTransport(ws), e.browser.ECDH, e.key)
	if err != nil {
		t.Fatalf("handshake: %v", err)
	}
	return s
}

func TestDaemonRunServesChannel(t *testing.T) {
	env := socketEnv(t)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	e := pair(t, env)
	url := startDaemonRun(t, env)
	e.connect(t, url)

	// The WebSocket library would let this one through, since Origin matches Host: only the guards refuse it.
	rebound := &websocket.DialOptions{Host: "evil.example", HTTPHeader: http.Header{"Origin": {"http://evil.example"}}}
	_, resp, err := websocket.Dial(ctx, wsURL(url, "/i/"+e.id+"/channel"), rebound)
	if err == nil || resp == nil || resp.StatusCode != http.StatusMisdirectedRequest {
		t.Errorf("WebSocket under another Host = %v, %v, want the guards' 421", resp, err)
	}

	sameOrigin := &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {url}}}
	for _, path := range []string{"/i/r3JxV0d8pR2kM4tY7wNc9A/channel", "/i/r3JxV0d8pR2kM4tY7wNc9A/pair/channel"} {
		_, resp, err := websocket.Dial(ctx, wsURL(url, path), sameOrigin)
		if err == nil || resp == nil || resp.StatusCode != http.StatusNotFound {
			t.Errorf("WebSocket to another instance's %s = %v, %v, want 404", path, resp, err)
		}
	}
	for _, path := range []string{"/channel", "/pair/channel"} {
		if ws, _, err := websocket.Dial(ctx, wsURL(url, path), sameOrigin); err == nil {
			ws.CloseNow()
			t.Errorf("WebSocket to the old %s opened, want it gone", path)
		}
	}
}

func TestDaemonRunSharesDocs(t *testing.T) {
	env := setSocketEnv(t)
	url := startDaemonRun(t, nil)
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, "spec.md"), []byte("# Spec"), 0o644); err != nil {
		t.Fatal(err)
	}
	c, err := socket.NewClient(socket.Path())
	if err != nil {
		t.Fatal(err)
	}

	res, err := c.ShareDocWithResponse(context.Background(), api.ShareDocRequest{WorkingDir: work, Path: "spec.md", AgentConnection: agentConnection(t, c)})
	if err != nil {
		t.Fatal(err)
	}
	st, err := store.Open(context.Background(), dbPath(env))
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	key, err := st.InstanceKey(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	id := channel.InstanceID(key.PublicKey().Bytes())
	if res.JSON201 == nil || res.JSON201.Link != url+webserver.LinePath(webserver.Line)+"/i/"+id+"/r/"+res.JSON201.Handle {
		t.Fatalf("ShareDoc = %s %s, want a link to the review on %s for instance %s", res.Status(), res.Body, url, id)
	}
}

// agentConnection registers an agent connection with the daemon c reaches, and returns it. It is never
// attached, so its reviews stay open.
func agentConnection(t *testing.T, c *api.ClientWithResponses) string {
	t.Helper()
	return agentConnectionFor(t, c, api.AgentInfo{})
}

// agentConnectionFor is agentConnection for a connection serving agent.
func agentConnectionFor(t *testing.T, c *api.ClientWithResponses, agent api.AgentInfo) string {
	t.Helper()
	res, err := c.RegisterAgentWithResponse(context.Background(), agent)
	if err != nil || res.JSON201 == nil {
		t.Fatalf("RegisterAgent = %v, %v", res, err)
	}
	return res.JSON201.Connection
}

func TestDaemonRunServesLinkedDocs(t *testing.T) {
	e := pair(t, setSocketEnv(t))
	url := startDaemonRun(t, nil)
	work, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string]string{"spec.md": "# Spec", "other.md": "# Other"} {
		if err := os.WriteFile(filepath.Join(work, name), []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	c, err := socket.NewClient(socket.Path())
	if err != nil {
		t.Fatal(err)
	}
	shared, err := c.ShareDocWithResponse(context.Background(), api.ShareDocRequest{WorkingDir: work, Path: "spec.md", AgentConnection: agentConnection(t, c)})
	if err != nil || shared.JSON201 == nil {
		t.Fatalf("ShareDoc = %v, %v", shared, err)
	}

	s := e.connect(t, url)
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	params, err := anypb.New(&appv1.OpenLinkedDocRequest{Review: shared.JSON201.Handle, Path: "other.md"})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Send(ctx, &appv1.Request{Id: "1", Method: "OpenLinkedDoc", Params: params}); err != nil {
		t.Fatal(err)
	}
	m, err := s.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var res appv1.Response
	var doc appv1.OpenLinkedDocResponse
	if err := m.UnmarshalTo(&res); err != nil {
		t.Fatal(err)
	}
	if err := res.GetResult().UnmarshalTo(&doc); err != nil || string(doc.GetDoc().GetContent()) != "# Other" {
		t.Fatalf("OpenLinkedDoc = %v, %v; want other.md", &res, err)
	}
}

// startDaemonRun runs `shit daemon run` with env added to the test's environment until the test ends,
// and returns the web app's URL.
func startDaemonRun(t *testing.T, env []string) string {
	t.Helper()
	url, _ := startDaemonRunLog(t, env)
	return url
}

// startDaemonRunLog is startDaemonRun returning the daemon's log too.
func startDaemonRunLog(t *testing.T, env []string) (string, *daemonLog) {
	t.Helper()
	log := &daemonLog{written: make(chan struct{}, 1)}
	cmd := exec.Command(os.Args[0], "daemon", "run")
	cmd.Env = append(os.Environ(), append(env, "SHIT_TEST_MAIN=1")...)
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cmd.Process.Signal(syscall.SIGTERM)
		cmd.Wait()
	})

	urls := make(chan string, 1)
	go func() {
		s := bufio.NewScanner(stderr)
		for s.Scan() {
			log.Write([]byte(s.Text() + "\n"))
			if _, url, ok := strings.Cut(s.Text(), "web app listening url="); ok {
				urls <- url
			}
		}
	}()
	select {
	case url := <-urls:
		return url, log
	case <-time.After(waitTimeout):
		t.Fatal("web app not listening")
		return "", nil
	}
}

// startDaemonRunConfig runs `shit daemon run --config file` with env added to the test's environment
// until the test ends, and returns the socket and the web app's URL it prints, and the command.
func startDaemonRunConfig(t *testing.T, env []string, file string) (sock, url string, cmd *exec.Cmd) {
	t.Helper()
	sock, where, cmd, _ := startDaemonRunConfigLog(t, env, file)
	url, ok := strings.CutPrefix(where, "serving ")
	if !ok {
		t.Fatalf("daemon run --config is reached %q, want serving the web app", where)
	}
	return sock, url, cmd
}

// startDaemonRunConfigLog is startDaemonRunConfig returning how the daemon says it is reached instead of
// the web app's URL, and its log.
func startDaemonRunConfigLog(t *testing.T, env []string, file string) (sock, where string, cmd *exec.Cmd, log *daemonLog) {
	t.Helper()
	cmd = exec.Command(os.Args[0], "daemon", "run", "--config", file)
	cmd.Env = append(os.Environ(), append(env, "SHIT_TEST_MAIN=1")...)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr := &daemonLog{written: make(chan struct{}, 1)}
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cmd.Process.Signal(syscall.SIGTERM)
		cmd.Wait()
	})
	lines := make(chan []string, 1)
	go func() {
		var got []string
		s := bufio.NewScanner(stdout)
		for len(got) < 2 && s.Scan() {
			got = append(got, s.Text())
		}
		lines <- got
		io.Copy(io.Discard, stdout)
	}()
	var got []string
	select {
	case got = <-lines:
	case <-time.After(waitTimeout):
		t.Fatal("daemon run --config printed nothing")
	}
	if len(got) < 2 {
		cmd.Wait()
		t.Fatalf("daemon run --config printed %q\n%s", got, stderr.String())
	}
	listening, ok := strings.CutPrefix(got[0], "listening on ")
	sock, where, ok2 := strings.Cut(listening, ", ")
	if !ok || !ok2 || got[1] != "use it with: export SHIT_DAEMON="+sock {
		t.Fatalf("daemon run --config printed %q, want the socket, how it is reached and the export line", got)
	}
	return sock, where, cmd, stderr
}

// daemonLog is a daemon's stderr, which a test reads while the daemon writes it.
type daemonLog struct {
	mu      sync.Mutex
	b       bytes.Buffer
	written chan struct{}
}

func (l *daemonLog) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	select {
	case l.written <- struct{}{}:
	default:
	}
	return l.b.Write(p)
}

func (l *daemonLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// waitFor waits until the log says s.
func (l *daemonLog) waitFor(t *testing.T, s string) {
	t.Helper()
	timeout := time.After(waitTimeout)
	for !strings.Contains(l.String(), s) {
		select {
		case <-l.written:
		case <-timeout:
			t.Fatalf("the daemon never logged %q:\n%s", s, l.String())
		}
	}
}

// devConfig writes a config file for a daemon beside the default one, and returns it and its data dir.
func devConfig(t *testing.T) (file, dataDir string) {
	t.Helper()
	root := sockettest.TempDir(t)
	file, dataDir = filepath.Join(root, "repo", "shit.toml"), filepath.Join(root, "nested", "dev")
	writeFile(t, file, fmt.Sprintf("data_dir = %q\nport = 0\n", dataDir))
	return file, dataDir
}

func TestDaemonRunConfig(t *testing.T) {
	env := socketEnv(t)
	file, dataDir := devConfig(t)
	sock, url, _ := startDaemonRunConfig(t, env, file)
	if want := filepath.Join(dataDir, "daemon.sock"); sock != want {
		t.Errorf("socket = %s, want %s", sock, want)
	}
	resp, err := http.Get(url + "/")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Errorf("GET / = %s, want the app", resp.Status)
	}
	for _, path := range []string{filepath.Join(dataDir, "shit.db"), filepath.Join(dataDir, "instance.key")} {
		if _, err := os.Stat(path); err != nil {
			t.Errorf("the daemon didn't keep its data in its data dir: %v", err)
		}
	}
	for _, path := range []string{dbPath(env), filepath.Join(envValue(env, "XDG_RUNTIME_DIR"), "shit")} {
		if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s exists (%v): the default daemon's data and socket must stay untouched", path, err)
		}
	}
}

// relayConfig writes a config file for a daemon using the relay at origin, and returns it and its data dir.
func relayConfig(t *testing.T, origin string) (file, dataDir string) {
	t.Helper()
	root := sockettest.TempDir(t)
	file, dataDir = filepath.Join(root, "shit.toml"), filepath.Join(root, "data")
	writeFile(t, file, fmt.Sprintf("data_dir = %q\nport = 0\nrelay = %q\n", dataDir, origin))
	return file, dataDir
}

func TestDaemonRunThroughARelay(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	r := relaytest.Start(t)
	file, dataDir := relayConfig(t, r.URL)
	e := pairIn(t, store.Path(dataDir))
	sock, where, _, log := startDaemonRunConfigLog(t, socketEnv(t), file)
	if want := "through the relay " + r.URL; where != want {
		t.Errorf("daemon run --config is reached %q, want %q", where, want)
	}
	log.waitFor(t, "relay connected")
	if strings.Contains(log.String(), "web app listening") {
		t.Errorf("the daemon serves the web app with a relay:\n%s", log)
	}
	t.Setenv("SHIT_DAEMON", sock)
	var out bytes.Buffer
	if err := run(ctx, &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	if want := "relay        " + r.URL + ", connected\n"; !strings.Contains(out.String(), want) {
		t.Errorf("config = %q, want the line %q", out.String(), want)
	}

	e.connect(t, r.URL)

	join, _, err := websocket.Dial(ctx, wsURL(r.URL, "/i/"+e.id+"/join/channel"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { join.CloseNow() })
	if err := join.Write(ctx, websocket.MessageBinary, []byte("a join")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := join.Read(ctx); relayv1.CloseCode(websocket.CloseStatus(err)) != relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR {
		t.Errorf("a join read %v, want it declined with no answer", err)
	}

	c, err := socket.NewClient(sock)
	if err != nil {
		t.Fatal(err)
	}
	work := t.TempDir()
	writeFile(t, filepath.Join(work, "spec.md"), "# Spec")
	shared, err := c.ShareDocWithResponse(ctx, api.ShareDocRequest{WorkingDir: work, Path: "spec.md", AgentConnection: agentConnection(t, c)})
	if err != nil {
		t.Fatal(err)
	}
	if shared.JSON201 == nil || shared.JSON201.Link != r.URL+webserver.LinePath(webserver.Line)+"/i/"+e.id+"/r/"+shared.JSON201.Handle {
		t.Errorf("ShareDoc = %s %s, want a link to the review on the relay", shared.Status(), shared.Body)
	}

	offer, err := c.CreatePairingOfferWithResponse(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if offer.JSON201 == nil {
		t.Fatalf("CreatePairingOffer = %s %s", offer.Status(), offer.Body)
	}
	fragment, ok := strings.CutPrefix(offer.JSON201.Link, r.URL+webserver.LinePath(webserver.Line)+"/pair#")
	if !ok {
		t.Fatalf("pairing link %q, want one on the relay", offer.JSON201.Link)
	}
	link, err := channel.ParsePairingFragment(fragment)
	if err != nil {
		t.Fatal(err)
	}
	ws, _, err := websocket.Dial(ctx, wsURL(r.URL, "/i/"+e.id+"/pair/channel"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	s, _, err := channel.InitiatePairing(ctx, connections.WebSocketTransport(ws), channeltest.NewBrowser(t).ECDH, link, "phone")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Send(ctx, &emptypb.Empty{}); err != nil {
		t.Fatal(err)
	}
	// The request is pending once the daemon reads that message, which nothing tells the test but the
	// list `shit pair` polls too.
	for {
		requests, err := c.ListPairingRequestsWithResponse(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if requests.JSON200 == nil || len(requests.JSON200.Offers) != 1 {
			t.Fatalf("pairing requests = %s %s, want the offer's", requests.Status(), requests.Body)
		}
		if got := requests.JSON200.Offers[0].Requests; len(got) > 0 {
			if len(got) != 1 || got[0].Address != "127.0.0.1" {
				t.Errorf("pairing requests %+v, want the browser's, from the address the relay reported", got)
			}
			return
		}
		select {
		case <-ctx.Done():
			t.Fatal("the browser's pairing request never became pending")
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// The instance dials back for every pairing connection, and the relay's starting budget for them leaves
// room for a browser to pair while two offers hold all the requests they take.
func TestDaemonRunPairsThroughARelayWithTwoFullOffers(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	r := relaytest.StartWith(t, relay.Options{Limits: relay.DefaultLimits()})
	file, _ := relayConfig(t, r.URL)
	sock, _, _, log := startDaemonRunConfigLog(t, socketEnv(t), file)
	log.waitFor(t, "relay connected")
	c, err := socket.NewClient(sock)
	if err != nil {
		t.Fatal(err)
	}

	// request asks to pair through link from browser b, as the app does through the relay.
	request := func(link string, b channeltest.Browser) (openedLink, error) {
		fragment, ok := strings.CutPrefix(link, r.URL+webserver.LinePath(webserver.Line)+"/pair#")
		if !ok {
			return openedLink{}, fmt.Errorf("pairing link %q, want one on the relay", link)
		}
		l, err := channel.ParsePairingFragment(fragment)
		if err != nil {
			return openedLink{}, err
		}
		ws, _, err := websocket.Dial(ctx, wsURL(r.URL, "/i/"+channel.InstanceID(l.InstanceKey)+"/pair/channel"), &websocket.DialOptions{HTTPHeader: http.Header{"Origin": {r.URL}}})
		if err != nil {
			return openedLink{}, err
		}
		t.Cleanup(func() { ws.CloseNow() })
		s, _, err := channel.InitiatePairing(ctx, connections.WebSocketTransport(ws), b.ECDH, l, "phone")
		if err != nil {
			return openedLink{}, err
		}
		if err := s.Send(ctx, &emptypb.Empty{}); err != nil {
			return openedLink{}, err
		}
		return openedLink{session: s, code: channel.PairingCode(l.InstanceKey, b.Key(), l.Secret), key: b.Key()}, nil
	}
	browsers := make([]openedLink, 2*pairing.MaxRequests)
	var wg sync.WaitGroup
	for o := range 2 {
		offer, err := c.CreatePairingOfferWithResponse(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if offer.JSON201 == nil {
			t.Fatalf("CreatePairingOffer = %s %s", offer.Status(), offer.Body)
		}
		// At once, since the instance takes a while to answer each.
		for n := range pairing.MaxRequests {
			i, b := o*pairing.MaxRequests+n, channeltest.NewBrowser(t)
			wg.Go(func() {
				var err error
				if browsers[i], err = request(offer.JSON201.Link, b); err != nil {
					t.Errorf("browser %d: %v", i, err)
				}
			})
		}
	}
	wg.Wait()
	if t.Failed() {
		t.FailNow()
	}
	// The requests are pending once the daemon reads their messages, which nothing tells the test but the
	// list `shit pair` polls too.
	for pending := 0; pending != len(browsers); {
		requests, err := c.ListPairingRequestsWithResponse(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if requests.JSON200 == nil {
			t.Fatalf("pairing requests = %s %s", requests.Status(), requests.Body)
		}
		pending = 0
		for _, o := range requests.JSON200.Offers {
			pending += len(o.Requests)
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%d of the %d pairing requests became pending", pending, len(browsers))
		case <-time.After(10 * time.Millisecond):
		}
	}

	approved := browsers[len(browsers)-1]
	res, err := c.ApprovePairingWithResponse(ctx, api.PairingRequestRef{Code: &approved.code})
	if err != nil {
		t.Fatal(err)
	}
	if res.JSON200 == nil {
		t.Fatalf("ApprovePairing = %s %s", res.Status(), res.Body)
	}
	approved.told(t, ctx, &channelv1.PairingApproved{})
}

// The relay is out of reach at first: the daemon starts anyway, and registers once it is up.
func TestDaemonRunStartsWhenTheRelayIsUnreachable(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	ln.Close()
	file, _ := relayConfig(t, "http://"+addr)
	_, _, _, log := startDaemonRunConfigLog(t, socketEnv(t), file)
	log.waitFor(t, "relay connection failed")

	if ln, err = net.Listen("tcp", addr); err != nil {
		t.Fatal(err)
	}
	r := relay.New(relay.Options{})
	srv := &http.Server{Handler: r.Handler()}
	go srv.Serve(ln)
	t.Cleanup(func() {
		r.Close()
		srv.Close()
	})
	log.waitFor(t, "relay connected")
}

// The relay counts what a guest sent before the daemon reads it, so the daemon has the relay end a guest's
// connection rather than drop it.
func TestTheRelayEndsAGuestsConnectionForTheDaemon(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	r := relaytest.Start(t)
	file, dataDir := relayConfig(t, r.URL)
	e := pairIn(t, store.Path(dataDir))
	st, err := store.Open(ctx, store.Path(dataDir))
	if err != nil {
		t.Fatal(err)
	}
	guest := channeltest.Guest(t, st, channeltest.Review(t, st))
	st.Close()
	_, _, _, log := startDaemonRunConfigLog(t, socketEnv(t), file)
	log.waitFor(t, "relay connected")

	ws, _, err := websocket.Dial(ctx, wsURL(r.URL, "/i/"+e.id+"/channel"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	if _, err := channel.Initiate(ctx, connections.WebSocketTransport(ws), guest.ECDH, e.key); err != nil {
		t.Fatal(err)
	}
	if err := ws.Write(ctx, websocket.MessageBinary, []byte("junk")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := ws.Read(ctx); relayv1.CloseCode(websocket.CloseStatus(err)) != relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR {
		t.Errorf("the guest read %v, want the relay's close", err)
	}
}

// Another instance with the daemon's key takes its id at the relay: the daemon logs the relay's reason.
func TestDaemonRunLogsARelayRefusal(t *testing.T) {
	r := relaytest.Start(t)
	file, dataDir := relayConfig(t, r.URL)
	st, err := store.Open(context.Background(), store.Path(dataDir))
	if err != nil {
		t.Fatal(err)
	}
	key, err := st.InstanceKey(context.Background())
	st.Close()
	if err != nil {
		t.Fatal(err)
	}
	_, _, _, log := startDaemonRunConfigLog(t, socketEnv(t), file)
	log.waitFor(t, "relay connected")

	other := relay.NewClient(r.URL, func(context.Context, []byte) ([]byte, error) { return nil, nil }, relaytest.DeclineJoins,
		func(_ relay.Kind, c *websocket.Conn, _ string) { c.CloseNow() })
	other.Start(context.Background(), key)
	t.Cleanup(func() { other.Stop(context.Background()) })
	log.waitFor(t, `relay refused the instance relay=`+r.URL+` message="Another instance with this instance's key`)
}

func TestDaemonRunConfigRefusesDefaultDataDir(t *testing.T) {
	env := setSocketEnv(t)
	file := filepath.Join(sockettest.TempDir(t), "shit.toml")
	writeFile(t, file, fmt.Sprintf("data_dir = %q\nport = 0\n", filepath.Dir(dbPath(env))))
	// Already cancelled, so a daemon that starts anyway stops at once instead of hanging the test.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := run(ctx, io.Discard, []string{"daemon", "run", "--config", file})
	if err == nil || !strings.Contains(err.Error(), "data_dir is the default daemon's data dir") {
		t.Fatalf("daemon run --config = %v, want a refusal of the default data dir", err)
	}
}

// TestDaemonRunRefusesDataDirInUse runs the default daemon with a config naming the data dir of a daemon
// run with --config.
func TestDaemonRunRefusesDataDirInUse(t *testing.T) {
	env := setSocketEnv(t)
	file, dataDir := devConfig(t)
	startDaemonRunConfig(t, nil, file)
	writeConfig(t, env, fmt.Sprintf("data_dir = %q\nport = 0\n", dataDir))
	// Already cancelled, so a daemon that starts anyway stops at once instead of hanging the test.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := run(ctx, io.Discard, []string{"daemon", "run"})
	if err == nil || !strings.Contains(err.Error(), "another daemon uses the data dir "+dataDir) {
		t.Fatalf("daemon run = %v, want a refusal naming the data dir", err)
	}
}

func TestShitDaemonWithoutDaemon(t *testing.T) {
	setSocketEnv(t)
	sock := filepath.Join(sockettest.TempDir(t), "missing", "daemon.sock")
	t.Setenv("SHIT_DAEMON", sock)
	err := run(context.Background(), io.Discard, []string{"config"})
	if want := "no daemon at " + sock + ": start it with `" + cmdline.Quote(cmdline.Executable()) + " daemon run --config <file>`"; err == nil || err.Error() != want {
		t.Errorf("config = %v, want %q", err, want)
	}
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"daemon", "status"}); err != nil || out.String() != "not running\n" {
		t.Errorf("daemon status = %v %q, want not running", err, out.String())
	}
	for _, dir := range []string{filepath.Dir(sock), socket.Dir()} {
		if _, err := os.Lstat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("%s was created (%v): nothing may be started", dir, err)
		}
	}
}

func TestShitDaemonOfAnotherVersion(t *testing.T) {
	setSocketEnv(t)
	sock := filepath.Join(sockettest.TempDir(t), "dev", "daemon.sock")
	d := daemon.New(sock, "9.9.9-fake")
	ready := make(chan struct{})
	d.Register(daemon.Hook{Name: "ready", Start: func(context.Context) error { close(ready); return nil }})
	done := make(chan error, 1)
	go func() { done <- d.Run(context.Background()) }()
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("daemon stopped: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}
	t.Setenv("SHIT_DAEMON", sock)

	err := run(context.Background(), io.Discard, []string{"config"})
	if want := "the daemon at " + sock + " runs 9.9.9-fake, this shit is dev: restart it with `" + cmdline.Quote(cmdline.Executable()) + " daemon run --config <file>`"; err == nil || err.Error() != want {
		t.Errorf("config = %v, want %q", err, want)
	}
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"version"}); err != nil || out.String() != "cli dev\ndaemon 9.9.9-fake\n" {
		t.Errorf("version = %v %q, want SHIT_DAEMON's daemon", err, out.String())
	}
	if _, err := os.Lstat(socket.Dir()); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the default socket directory was created (%v): nothing may be started", err)
	}
	if err := run(context.Background(), io.Discard, []string{"daemon", "stop"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(waitTimeout):
		t.Fatal("daemon stop didn't stop SHIT_DAEMON's daemon")
	}
}

func TestConfigWithoutFile(t *testing.T) {
	setSocketEnv(t)
	cfg, err := config.Default()
	if err != nil {
		t.Fatal(err)
	}
	startConfigDaemon(t, cfg)
	path, err := config.DefaultPath()
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	if want := "config       no file at " + path + ", defaults\n"; !strings.HasPrefix(out.String(), want) {
		t.Errorf("config = %q, want it to start with %q", out.String(), want)
	}
}

// A relay that refused the instance: `shit config` names it instead of a port, with the relay's reason.
func TestConfigWithARefusingRelay(t *testing.T) {
	setSocketEnv(t)
	cfg, err := config.Default()
	if err != nil {
		t.Fatal(err)
	}
	cfg.Relay = "https://app.shit.observer"
	mismatch := "This instance speaks relay protocol version 2 and the relay 3: run `shit update`."
	startConfigDaemon(t, cfg, daemon.WithRelay(fakeRelay{Refusal: mismatch}))
	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	want := "relay        " + cfg.Relay + ", not connected: " + mismatch + "\n"
	if !strings.Contains(out.String(), want) || strings.Contains(out.String(), "\nport ") {
		t.Errorf("config = %q, want the line %q and no port", out.String(), want)
	}
}

type fakeRelay relay.ClientState

func (r fakeRelay) State() relay.ClientState { return relay.ClientState(r) }

// startConfigDaemon runs, until the test ends, a daemon serving only its version and cfg, with the
// loopback port 7331, and points SHIT_DAEMON at it.
func startConfigDaemon(t *testing.T, cfg config.Config, opts ...daemon.Option) {
	t.Helper()
	startLiveConfigDaemon(t, config.NewLive(cfg), opts...)
}

// startLiveConfigDaemon is startConfigDaemon with the config as the daemon changes it.
func startLiveConfigDaemon(t *testing.T, cfg *config.Live, opts ...daemon.Option) {
	t.Helper()
	sock := filepath.Join(sockettest.TempDir(t), "dev", "daemon.sock")
	d := daemon.New(sock, version.Version, append([]daemon.Option{daemon.WithConfig(cfg, true, func() int { return 7331 })}, opts...)...)
	ready := make(chan struct{})
	d.Register(daemon.Hook{Name: "ready", Start: func(context.Context) error { close(ready); return nil }})
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- d.Run(ctx) }()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	select {
	case <-ready:
	case err := <-done:
		t.Fatalf("daemon stopped: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}
	t.Setenv("SHIT_DAEMON", sock)
}

// A config key this version doesn't know, such as a newer version's, doesn't stop the daemon: its log
// and `shit config` name it.
func TestDaemonRunIgnoresUnknownConfigKeys(t *testing.T) {
	setSocketEnv(t)
	dir := sockettest.TempDir(t)
	file := filepath.Join(dir, "shit.toml")
	writeFile(t, file, fmt.Sprintf("data_dir = %q\nport = 0\n[transport]\nurl = \"wss://relay.example\"\n", filepath.Join(dir, "data")))
	cmd := exec.Command(os.Args[0], "daemon", "run", "--config", file)
	cmd.Env = append(os.Environ(), "SHIT_TEST_MAIN=1")
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cmd.Process.Signal(syscall.SIGTERM)
		cmd.Wait()
	})
	// Gets the warning, or the line saying the daemon listens, which it logs after the config's warnings;
	// closed once the daemon's log ends, as when it exits.
	warned := make(chan string, 1)
	go func() {
		defer close(warned)
		s := bufio.NewScanner(stderr)
		for s.Scan() {
			if strings.Contains(s.Text(), "doesn't know") || strings.Contains(s.Text(), "daemon listening") {
				select {
				case warned <- s.Text():
				default:
				}
			}
		}
	}()
	select {
	case line, ok := <-warned:
		if !ok {
			t.Fatal("the daemon exited without a warning about the unknown key")
		}
		if !strings.Contains(line, "doesn't know") || !strings.Contains(line, "key=transport") || !strings.Contains(line, file) {
			t.Errorf("the daemon logged %q first, want a warning naming the key transport and the file", line)
		}
	case <-time.After(waitTimeout):
		t.Fatal("the daemon logged neither a warning nor that it listens")
	}
	s := bufio.NewScanner(stdout)
	if !s.Scan() {
		t.Fatalf("the daemon printed nothing: %v", s.Err())
	}
	listening, _ := strings.CutPrefix(s.Text(), "listening on ")
	sock, _, _ := strings.Cut(listening, ", serving ")
	go io.Copy(io.Discard, stdout)
	t.Setenv("SHIT_DAEMON", sock)

	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	if want := "warning      ignoring key \"transport\", which this version doesn't know\n"; !strings.Contains(out.String(), want) {
		t.Errorf("config = %q, want it to say %q", out.String(), want)
	}
}

// defaultFilesSection is the [files] section `shit config` prints with the built-in defaults, the config
// file's path left to fill in.
const defaultFilesSection = "\nfiles        which files a review opens, changed from the terminal only, in %s\n" +
	"files.open = [\"*\"]\nfiles.ask = [\"AGENTS.md\", \"CLAUDE.md\", \"GEMINI.md\", \".*\"]\nfiles.open_outside = false\nfiles.allow = []\n"

// defaultSharingLines are the lines `shit config` prints about sharing reviews with the built-in defaults.
const defaultSharingLines = "name         none, used only in the reviews you share (owner.name = \"\")\n" +
	"joining      you're asked about each person who opens the link of a review you share (sharing.approve_guests = true)\n" +
	"guests       the agent gets their comments once you send them (sharing.send_guest_comments = false)\n"

// TestTwoDaemons runs the default daemon and one with --config at once: commands reach the second only
// with SHIT_DAEMON.
func TestTwoDaemons(t *testing.T) {
	env := setSocketEnv(t)
	defaultURL := startDaemonRun(t, nil)
	file, dataDir := devConfig(t)
	sock, devURL, devCmd := startDaemonRunConfig(t, nil, file)
	port := func(url string) string { return strings.TrimPrefix(url, "http://127.0.0.1:") }

	var out bytes.Buffer
	if err := run(context.Background(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	want := fmt.Sprintf("config       %s\ndata         %s\nsocket       %s\nport         %s\nrelay        none\nupdate       none, this shit was built locally\n"+
		"edits        the agent merges conflicts (edits.agent_merges_conflicts = true)\n"+defaultSharingLines+"refresh      nothing to update\n"+defaultFilesSection,
		configPath(env), filepath.Dir(dbPath(env)), socket.Path(), port(defaultURL), configPath(env))
	if out.String() != want {
		t.Errorf("config of the default daemon = %q, want %q", out.String(), want)
	}

	t.Setenv("SHIT_DAEMON", sock)
	out.Reset()
	if err := run(context.Background(), &out, []string{"config"}); err != nil {
		t.Fatal(err)
	}
	want = fmt.Sprintf("config       %s\ndata         %s\nsocket       %s\nport         %s\nrelay        none\nupdate       none, this shit was built locally\n"+
		"edits        the agent merges conflicts (edits.agent_merges_conflicts = true)\n"+defaultSharingLines+"refresh      nothing to update\n"+defaultFilesSection,
		file, dataDir, sock, port(devURL), file)
	if out.String() != want {
		t.Errorf("config with SHIT_DAEMON = %q, want %q", out.String(), want)
	}
	out.Reset()
	if err := run(context.Background(), &out, []string{"daemon", "stop"}); err != nil || out.String() != "stopped\n" {
		t.Fatalf("daemon stop with SHIT_DAEMON = %v %q", err, out.String())
	}
	exited := make(chan error, 1)
	go func() { exited <- devCmd.Wait() }()
	select {
	case <-exited:
	case <-time.After(waitTimeout):
		t.Fatal("the --config daemon didn't stop")
	}

	t.Setenv("SHIT_DAEMON", "")
	out.Reset()
	if err := run(context.Background(), &out, []string{"daemon", "status"}); err != nil || out.String() != "running, version dev\n" {
		t.Errorf("daemon status of the default daemon = %v %q, want it still running", err, out.String())
	}
}

func TestDaemonRunRefusesBadConfig(t *testing.T) {
	writeConfig(t, setSocketEnv(t), "port = 70000\n")
	// Already cancelled, so a daemon that starts despite the bad config stops at once instead of hanging the test.
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	err := run(ctx, &bytes.Buffer{}, []string{"daemon", "run"})
	if err == nil || !strings.Contains(err.Error(), "config.toml: port") {
		t.Fatalf("daemon run = %v, want a refusal of the config's port", err)
	}
}

func TestUsageErrors(t *testing.T) {
	// A usage error that regressed reaches this daemon, and not the owner's.
	setSocketEnv(t)
	tests := []struct {
		args []string
		want string
	}{
		{nil, "missing command"},
		{[]string{"frobnicate"}, `unknown command "frobnicate"`},
		{[]string{"daemon"}, "usage: shit daemon <command>"},
		{[]string{"daemon", "run", "now"}, "usage: shit daemon run [--config <file>]"},
		{[]string{"daemon", "run", "--config"}, "usage: shit daemon run [--config <file>]"},
		{[]string{"config", "now"}, "unknown command \"now\"\n\nusage: shit config"},
		{[]string{"config", "set", "edits.agent_merges_conflicts"}, "usage: shit config set <name> <value>"},
		{[]string{"version", "--all"}, "usage: shit version"},
		{[]string{"data", "restore", "now"}, "usage: shit data restore [--delete] [--yes]"},
		{[]string{"mcp", "now"}, "usage: shit mcp [--dir <path>]"},
		{[]string{"mcp", "--port", "1"}, "usage: shit mcp [--dir <path>]"},
	}
	for _, tt := range tests {
		t.Run(strings.Join(tt.args, " "), func(t *testing.T) {
			err := run(context.Background(), &bytes.Buffer{}, tt.args)
			var u usageError
			if !errors.As(err, &u) || !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("run(%q) = %v, want a usage error containing %q", tt.args, err, tt.want)
			}
		})
	}
}
