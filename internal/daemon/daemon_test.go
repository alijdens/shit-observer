package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/agents"
	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/reviews"
	"github.com/alijdens/shit-observer/internal/socket"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
	"github.com/alijdens/shit-observer/internal/store"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

type harness struct {
	d     *Daemon
	path  string
	ready chan struct{}
	done  chan error
	mu    sync.Mutex
	calls []string
}

// newHarness returns a daemon whose socket is in a fresh directory, with a last hook that signals ready.
func newHarness(t *testing.T, opts ...Option) *harness {
	path := filepath.Join(sockettest.TempDir(t), "shit", "daemon.sock")
	return &harness{d: New(path, "1.2.3-test", opts...), path: path, ready: make(chan struct{}), done: make(chan error, 1)}
}

func (h *harness) record(call string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.calls = append(h.calls, call)
}

func (h *harness) recorded() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return slices.Clone(h.calls)
}

func (h *harness) hook(name string, startErr error) Hook {
	return Hook{
		Name: name,
		Start: func(context.Context) error {
			h.record("start " + name)
			return startErr
		},
		Stop: func(context.Context) error {
			h.record("stop " + name)
			return nil
		},
	}
}

func (h *harness) run(t *testing.T, ctx context.Context) {
	t.Helper()
	h.d.Register(Hook{Name: "ready", Start: func(context.Context) error { close(h.ready); return nil }})
	go func() { h.done <- h.d.Run(ctx) }()
	select {
	case <-h.ready:
	case err := <-h.done:
		t.Fatalf("Run returned before ready: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("daemon not ready")
	}
}

// runUntilCleanup runs the daemon until the test ends.
func (h *harness) runUntilCleanup(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	h.run(t, ctx)
	t.Cleanup(func() {
		cancel()
		h.wait(t)
	})
}

func (h *harness) wait(t *testing.T) error {
	t.Helper()
	select {
	case err := <-h.done:
		return err
	case <-time.After(waitTimeout):
		t.Fatal("Run didn't return")
		return nil
	}
}

func (h *harness) client(t *testing.T) *api.ClientWithResponses {
	t.Helper()
	c, err := socket.NewClient(h.path)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func assertNoSocket(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("socket %s still there: %v", path, err)
	}
}

func TestVersionAndShutdown(t *testing.T) {
	h := newHarness(t)
	h.d.Register(h.hook("store", nil))
	h.d.Register(h.hook("web", nil))
	h.run(t, context.Background())

	info, err := os.Lstat(h.path)
	if err != nil {
		t.Fatal(err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Errorf("socket mode = %v, want 0600", info.Mode())
	}

	c := h.client(t)
	v, err := c.GetVersionWithResponse(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if v.JSON200 == nil || v.JSON200.Version != "1.2.3-test" {
		t.Fatalf("GetVersion = %s %s, want version 1.2.3-test", v.Status(), v.Body)
	}

	s, err := c.ShutdownWithResponse(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if s.StatusCode() != http.StatusAccepted {
		t.Fatalf("Shutdown = %s, want 202", s.Status())
	}
	if err := h.wait(t); err != nil {
		t.Fatalf("Run = %v, want nil", err)
	}
	if got, want := h.recorded(), []string{"start store", "start web", "stop web", "stop store"}; !slices.Equal(got, want) {
		t.Errorf("hook calls = %q, want %q", got, want)
	}
	assertNoSocket(t, h.path)
}

func TestStopsWhenContextCanceled(t *testing.T) {
	h := newHarness(t)
	h.d.Register(h.hook("store", nil))
	var life context.Context
	h.d.Register(Hook{Name: "life", Start: func(ctx context.Context) error { life = ctx; return nil }})
	ctx, cancel := context.WithCancel(context.Background())
	h.run(t, ctx)
	if life.Err() != nil {
		t.Fatal("hook context canceled while running")
	}

	cancel()
	if err := h.wait(t); err != nil {
		t.Fatalf("Run = %v, want nil", err)
	}
	if life.Err() == nil {
		t.Error("hook context not canceled once stopped")
	}
	if got, want := h.recorded(), []string{"start store", "stop store"}; !slices.Equal(got, want) {
		t.Errorf("hook calls = %q, want %q", got, want)
	}
	assertNoSocket(t, h.path)
}

func TestStartHookFailure(t *testing.T) {
	h := newHarness(t)
	h.d.Register(h.hook("store", nil))
	h.d.Register(h.hook("web", errors.New("port taken")))
	h.d.Register(h.hook("connections", nil))

	err := h.d.Run(context.Background())
	if err == nil || !strings.Contains(err.Error(), "start web: port taken") {
		t.Fatalf("Run = %v, want the web hook's error", err)
	}
	if got, want := h.recorded(), []string{"start store", "start web", "stop store"}; !slices.Equal(got, want) {
		t.Errorf("hook calls = %q, want %q", got, want)
	}
	assertNoSocket(t, h.path)
}

func TestSecondDaemonRefused(t *testing.T) {
	// One data dir too, as two default daemons have: the socket's lock refuses the second first.
	cfg := WithConfig(config.NewLive(config.Config{DataDir: sockettest.TempDir(t)}), true, func() int { return 0 })
	h := newHarness(t, cfg)
	h.runUntilCleanup(t)

	second := New(h.path, "other", cfg)
	// Failing makes a second daemon that gets past the lock return at once instead of running.
	second.Register(Hook{Name: "store", Start: func(context.Context) error { return errors.New("second daemon started") }})
	err := second.Run(context.Background())
	if !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("second Run = %v, want ErrAlreadyRunning", err)
	}

	v, err := h.client(t).GetVersionWithResponse(context.Background())
	if err != nil {
		t.Fatalf("first daemon stopped answering: %v", err)
	}
	if v.JSON200 == nil || v.JSON200.Version != "1.2.3-test" {
		t.Fatalf("GetVersion = %s %s, want the first daemon's version", v.Status(), v.Body)
	}
}

func TestDataDirLock(t *testing.T) {
	dataDir := filepath.Join(sockettest.TempDir(t), "parent", "data")
	cfg := config.Config{DataDir: dataDir}
	port := func() int { return 0 }
	h := newHarness(t, WithConfig(config.NewLive(cfg), false, port))
	h.runUntilCleanup(t)
	for _, dir := range []string{dataDir, filepath.Dir(dataDir)} {
		info, err := os.Stat(dir)
		if err != nil {
			t.Fatalf("Run didn't create the data dir and its parents: %v", err)
		}
		if perm := info.Mode().Perm(); perm != 0o700 {
			t.Errorf("%s mode = %04o, want 0700", dir, perm)
		}
	}

	// On another socket, so only the data dir's lock stops it.
	second := New(filepath.Join(sockettest.TempDir(t), "shit", "daemon.sock"), "other", WithConfig(config.NewLive(cfg), true, port))
	second.Register(Hook{Name: "store", Start: func(context.Context) error { return errors.New("second daemon started") }})
	err := second.Run(context.Background())
	if !errors.Is(err, ErrDataDirInUse) || !strings.Contains(err.Error(), dataDir) {
		t.Fatalf("second Run = %v, want ErrDataDirInUse naming %s", err, dataDir)
	}
}

func TestGetConfig(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", "/config")
	t.Setenv("HOME", "/home")
	defaultPath, err := config.DefaultPath()
	if err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		name      string
		file      string
		isDefault bool
		wantFile  string
		wantFound bool
		ignored   []string
	}{
		{"default without a file", "", true, defaultPath, false, nil},
		{"from a file", "/repo/dev/shit.toml", false, "/repo/dev/shit.toml", true, []string{"relay"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			dataDir := sockettest.TempDir(t)
			files := config.Files{Open: []string{"*.md"}, Ask: []string{".*"}, OpenOutside: true, Allow: []string{"/srv"}}
			cfg := config.Config{File: tt.file, DataDir: dataDir, Port: 0, Files: files, Ignored: tt.ignored}
			h := newHarness(t, WithConfig(config.NewLive(cfg), tt.isDefault, func() int { return 4242 }))
			h.runUntilCleanup(t)
			res, err := h.client(t).GetConfigWithResponse(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			port := 4242
			want := api.DaemonConfig{Default: tt.isDefault, File: tt.wantFile, FileFound: tt.wantFound, DataDir: dataDir, Socket: h.path,
				Transport: api.DaemonConfigTransportLoopback, Port: &port,
				Files:   api.FilesConfig{Open: files.Open, Ask: files.Ask, OpenOutside: true, Allow: files.Allow},
				Refresh: api.IntegrationsRefresh{Setups: []api.RefreshedSetup{}}, IgnoredKeys: append([]string{}, tt.ignored...)}
			if res.JSON200 == nil || !reflect.DeepEqual(*res.JSON200, want) {
				t.Errorf("GetConfig = %s %s, want %+v", res.Status(), res.Body, want)
			}
		})
	}
}

// The daemon saves the relay key in the file it read, or in the default one when it read none, and the
// config tells whether the file has the key.
func TestSetRelay(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	defaultPath, err := config.DefaultPath()
	if err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(t.TempDir(), "shit.toml")
	if err := os.WriteFile(other, []byte("# mine\nport = 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		name, file, path string
		isDefault        bool
	}{
		{"the default daemon without a file", "", defaultPath, true},
		{"a daemon's file", other, other, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			cfg := config.Config{File: tt.file, DataDir: sockettest.TempDir(t)}
			h := newHarness(t, WithConfig(config.NewLive(cfg), tt.isDefault, func() int { return 0 }))
			h.runUntilCleanup(t)
			c := h.client(t)
			res, err := c.SetRelayWithResponse(context.Background(), api.SetRelayRequest{Relay: config.HostedRelay})
			if err != nil || res.JSON200 == nil || res.JSON200.File != tt.path {
				t.Fatalf("SetRelay = %v, %s, want the file %s", err, res.Body, tt.path)
			}
			loaded, err := config.Load(tt.path)
			if err != nil || loaded.Relay != config.HostedRelay {
				t.Errorf("the file loads as %+v, %v, want the hosted relay", loaded, err)
			}
			if b, _ := os.ReadFile(tt.path); tt.file != "" && !strings.HasPrefix(string(b), "# mine\n") {
				t.Errorf("file = %q, want its comment kept", b)
			}
			// The running daemon keeps its transport.
			got, err := c.GetConfigWithResponse(context.Background())
			if err != nil || got.JSON200 == nil || got.JSON200.Transport != api.DaemonConfigTransportLoopback {
				t.Errorf("GetConfig = %v, %s, want loopback still", err, got.Body)
			}
		})
	}
}

func TestSetRelayRefusesAValueThatIsNoRelay(t *testing.T) {
	file := filepath.Join(t.TempDir(), "shit.toml")
	h := newHarness(t, WithConfig(config.NewLive(config.Config{File: file, DataDir: sockettest.TempDir(t)}), false, func() int { return 0 }))
	h.runUntilCleanup(t)
	res, err := h.client(t).SetRelayWithResponse(context.Background(), api.SetRelayRequest{Relay: "hosted"})
	if err != nil || res.JSON422 == nil {
		t.Fatalf("SetRelay = %v, %s, want a refusal", err, res.Body)
	}
	if _, err := os.Stat(file); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the file exists (%v), want it untouched", err)
	}
}

// A setting a browser may change is saved in the file, keeping the rest of it, and the running daemon
// uses it at once.
func TestSetSettingSavesAndApplies(t *testing.T) {
	file := filepath.Join(t.TempDir(), "shit.toml")
	if err := os.WriteFile(file, []byte("# mine\nport = 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = sockettest.TempDir(t)
	h := newHarness(t, WithConfig(config.NewLive(cfg), false, func() int { return 0 }))
	h.runUntilCleanup(t)
	c := h.client(t)
	res, err := c.SetSettingWithResponse(context.Background(), "edits.agent_merges_conflicts", api.SetSettingRequest{Value: "false"})
	if err != nil || res.JSON200 == nil || res.JSON200.File != file {
		t.Fatalf("SetSetting = %v, %s, want the file %s", err, res.Body, file)
	}
	if b, _ := os.ReadFile(file); string(b) != "# mine\nport = 0\n\n[edits]\nagent_merges_conflicts = false\n" {
		t.Errorf("file = %q, want the key added in its table", b)
	}
	got, err := c.GetConfigWithResponse(context.Background())
	if err != nil || got.JSON200 == nil || got.JSON200.AgentMergesConflicts {
		t.Errorf("GetConfig = %v, %s, want agent_merges_conflicts false", err, got.Body)
	}
}

// The default daemon without a file creates it for a setting, and reports it as the file it runs with.
func TestSetSettingCreatesTheDefaultFile(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("HOME", t.TempDir())
	h := newHarness(t, WithConfig(config.NewLive(config.Config{DataDir: sockettest.TempDir(t)}), true, func() int { return 0 }))
	h.runUntilCleanup(t)
	c := h.client(t)
	if res, err := c.SetSettingWithResponse(context.Background(), "edits.agent_merges_conflicts", api.SetSettingRequest{Value: "false"}); err != nil || res.JSON200 == nil {
		t.Fatalf("SetSetting = %v, %s", err, res.Body)
	}
	got, err := c.GetConfigWithResponse(context.Background())
	if err != nil || got.JSON200 == nil || !got.JSON200.FileFound {
		t.Errorf("GetConfig = %v, %s, want the file found", err, got.Body)
	}
}

// A terminal setting is set through the local API too, and applies at once.
func TestSetSettingTakesATerminalSetting(t *testing.T) {
	value := config.DeclareTestTerminalSetting(t)
	file := filepath.Join(t.TempDir(), "shit.toml")
	h := newHarness(t, WithConfig(config.NewLive(config.Config{File: file, DataDir: sockettest.TempDir(t)}), false, func() int { return 0 }))
	h.runUntilCleanup(t)
	res, err := h.client(t).SetSettingWithResponse(context.Background(), config.TestTerminalSetting, api.SetSettingRequest{Value: "true"})
	if err != nil || res.JSON200 == nil || res.JSON200.File != file {
		t.Fatalf("SetSetting = %v, %s, want the file %s", err, res.Body, file)
	}
	if b, _ := os.ReadFile(file); string(b) != "[test]\nterminal = true\n" || !*value {
		t.Errorf("file = %q, running value %v: want it set in both", b, *value)
	}
}

// Only settings of either kind are set, with values of their type, and a refusal writes nothing.
func TestSetSettingRefuses(t *testing.T) {
	file := filepath.Join(t.TempDir(), "shit.toml")
	h := newHarness(t, WithConfig(config.NewLive(config.Config{File: file, DataDir: sockettest.TempDir(t)}), false, func() int { return 0 }))
	h.runUntilCleanup(t)
	for _, tt := range []struct{ name, value string }{
		{"relay", "none"},
		{"data_dir", "/tmp"},
		{"edits.agent_merges_conflicts", "no"},
		{"edits.agent_merges_conflicts", ""},
	} {
		res, err := h.client(t).SetSettingWithResponse(context.Background(), tt.name, api.SetSettingRequest{Value: tt.value})
		if err != nil || res.JSON422 == nil {
			t.Errorf("SetSetting(%q, %q) = %v, %s, want a refusal", tt.name, tt.value, err, res.Body)
		}
	}
	if _, err := os.Stat(file); !errors.Is(err, fs.ErrNotExist) {
		t.Errorf("the file exists (%v), want it untouched", err)
	}
}

type fakeRelay relay.ClientState

func (r fakeRelay) State() relay.ClientState { return relay.ClientState(r) }

// With a relay, the config reports it and its client's state, and no port, since the daemon opens none.
func TestGetConfigWithARelay(t *testing.T) {
	const origin = "https://app.shit.observer"
	mismatch := "This instance speaks relay protocol version 2 and the relay 3: run `shit update`."
	for _, tt := range []struct {
		name  string
		state relay.ClientState
		want  api.RelayStatus
	}{
		{"connected", relay.ClientState{Connected: true}, api.RelayStatus{Url: origin, Connected: true}},
		{"refused", relay.ClientState{Refusal: mismatch}, api.RelayStatus{Url: origin, Refusal: &mismatch}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			cfg := config.Config{DataDir: sockettest.TempDir(t), Relay: origin}
			h := newHarness(t, WithConfig(config.NewLive(cfg), true, func() int { return 4242 }), WithRelay(fakeRelay(tt.state)))
			h.runUntilCleanup(t)
			res, err := h.client(t).GetConfigWithResponse(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if res.JSON200 == nil {
				t.Fatalf("GetConfig = %s %s", res.Status(), res.Body)
			}
			got := res.JSON200
			if got.Transport != api.DaemonConfigTransportRelay || got.Port != nil || got.Relay == nil || !reflect.DeepEqual(*got.Relay, tt.want) {
				t.Errorf("GetConfig = %s, want the relay transport with no port and the relay %+v", res.Body, tt.want)
			}
		})
	}
}

// fakeIntegrations sets up the harness "fake" and refuses the others, and reports status.
type fakeIntegrations struct {
	status integrations.RefreshStatus
	// setups are the scopes and directories asked for, as "<scope> in <dir>".
	setups []string
}

type fakeHarness struct{ integrations.Harness }

func (fakeHarness) Name() string  { return "fake" }
func (fakeHarness) Title() string { return "Fake" }

type fakeSettings struct {
	integrations.Settings
	plugin string
}

func (s fakeSettings) Target() integrations.Target {
	return integrations.Target{Plugin: s.plugin, Scope: "local", Project: "/p"}
}
func (fakeSettings) Command() string { return "shit" }

func (f *fakeIntegrations) Setup(_ context.Context, harness, scope, dir string) (integrations.SetupResult, error) {
	f.setups = append(f.setups, scope+" in "+dir)
	switch harness {
	case "fake":
		return integrations.SetupResult{Harness: fakeHarness{}, Target: fakeSettings{plugin: "p@p"}.Target(), Version: "1.2.3-test", Changed: true,
			Notes: []string{"a note"}, Refreshed: f.status.Refreshed}, nil
	case "refused":
		return integrations.SetupResult{}, errors.New("not this shit")
	default:
		return integrations.SetupResult{}, fmt.Errorf("%w %q", integrations.ErrUnknownHarness, harness)
	}
}

func (f *fakeIntegrations) Status() integrations.RefreshStatus { return f.status }

// Undo undoes a setup, and fails to undo another.
func (f *fakeIntegrations) Undo(context.Context) ([]integrations.Recorded, error) {
	return []integrations.Recorded{
		{Harness: fakeHarness{}, Settings: fakeSettings{plugin: "undone@p"}},
		{Harness: fakeHarness{}, Settings: fakeSettings{plugin: "failed@p"}, Err: errors.New("no claude")},
	}, nil
}

// blockingIntegrations' Setup says it started, then waits until its context is done.
type blockingIntegrations struct {
	fakeIntegrations
	started chan struct{}
}

func (b *blockingIntegrations) Setup(ctx context.Context, _, _, _ string) (integrations.SetupResult, error) {
	close(b.started)
	<-ctx.Done()
	return integrations.SetupResult{}, ctx.Err()
}

// TestSetupHarnessEndsWhenTheDaemonStops stops the daemon during a setup: the setup's context ends, and the
// client is told why.
func TestSetupHarnessEndsWhenTheDaemonStops(t *testing.T) {
	ints := &blockingIntegrations{started: make(chan struct{})}
	h := newHarness(t, WithIntegrations(ints))
	ctx, cancel := context.WithCancel(context.Background())
	h.run(t, ctx)
	type result struct {
		res *api.SetupHarnessResponse
		err error
	}
	done := make(chan result, 1)
	go func() {
		res, err := h.client(t).SetupHarnessWithResponse(context.Background(), "fake", api.SetupHarnessJSONRequestBody{Dir: "/work"})
		done <- result{res, err}
	}()
	select {
	case <-ints.started:
	case <-time.After(waitTimeout):
		t.Fatal("setup didn't start")
	}
	cancel()
	select {
	case r := <-done:
		if r.err != nil || r.res.JSON422 == nil || !strings.Contains(r.res.JSON422.Message, "the daemon stopped during the setup") {
			t.Errorf("SetupHarness = %v %v, want the daemon stopping", r.err, r.res)
		}
	case <-time.After(waitTimeout):
		t.Fatal("setup still running")
	}
	if err := h.wait(t); err != nil {
		t.Errorf("Run = %v, want nil", err)
	}
}

// TestSetupHarnessAndRefresh sets harnesses up through the API, and reads the refresh in the config.
func TestSetupHarnessAndRefresh(t *testing.T) {
	cfg := config.Config{DataDir: sockettest.TempDir(t)}
	ints := &fakeIntegrations{status: integrations.RefreshStatus{Refreshed: []integrations.Refreshed{
		{Harness: fakeHarness{}, Settings: fakeSettings{plugin: "updated@p"}},
		{Harness: fakeHarness{}, Settings: fakeSettings{plugin: "failed@p"}, Err: errors.New("no network")},
		{Harness: fakeHarness{}, Settings: fakeSettings{plugin: "removed@p"}, Err: fmt.Errorf("gone: %w", integrations.ErrNotInstalled)},
		{Harness: fakeHarness{}, Settings: fakeSettings{plugin: "skipped@p"}, Skipped: true},
	}}}
	h := newHarness(t, WithConfig(config.NewLive(cfg), true, func() int { return 0 }), WithIntegrations(ints))
	h.runUntilCleanup(t)
	c := h.client(t)
	ctx := context.Background()

	project := "/p"
	refreshed := func(plugin string, outcome api.RefreshedSetupOutcome, msg *string) api.RefreshedSetup {
		return api.RefreshedSetup{Harness: "fake", Title: "Fake", Command: "shit", Outcome: outcome, Error: msg,
			Target: api.IntegrationTarget{Plugin: plugin, Scope: "local", Project: &project}}
	}
	noNetwork := "no network"
	wantRefreshed := []api.RefreshedSetup{
		refreshed("updated@p", api.RefreshedSetupOutcomeUpdated, nil),
		refreshed("failed@p", api.RefreshedSetupOutcomeFailed, &noNetwork),
		refreshed("removed@p", api.RefreshedSetupOutcomeRemoved, nil),
		refreshed("skipped@p", api.RefreshedSetupOutcomeSkipped, nil),
	}
	res, err := c.SetupHarnessWithResponse(ctx, "fake", api.SetupHarnessJSONRequestBody{Dir: "/work"})
	if err != nil {
		t.Fatal(err)
	}
	want := api.HarnessSetup{Title: "Fake", Target: api.IntegrationTarget{Plugin: "p@p", Scope: "local", Project: &project},
		Version: "1.2.3-test", Changed: true, Notes: []string{"a note"}, Refreshed: wantRefreshed}
	if res.JSON200 == nil || !reflect.DeepEqual(api.HarnessSetup(*res.JSON200), want) {
		t.Errorf("SetupHarness = %s %s, want %+v", res.Status(), res.Body, want)
	}
	local := "local"
	if _, err := c.SetupHarnessWithResponse(ctx, "fake", api.SetupHarnessJSONRequestBody{Dir: "/work", Scope: &local}); err != nil {
		t.Fatal(err)
	}
	if want := []string{" in /work", "local in /work"}; !slices.Equal(ints.setups, want) {
		t.Errorf("setups = %q, want %q: the default scope, then the one asked for", ints.setups, want)
	}
	for harness, status := range map[string]int{"refused": http.StatusUnprocessableEntity, "other": http.StatusNotFound} {
		res, err := c.SetupHarnessWithResponse(ctx, harness, api.SetupHarnessJSONRequestBody{Dir: "/work"})
		if err != nil || res.StatusCode() != status {
			t.Errorf("SetupHarness(%s) = %v %s, want %d", harness, err, res.Status(), status)
		}
	}
	res, err = c.SetupHarnessWithResponse(ctx, "fake", api.SetupHarnessJSONRequestBody{Dir: "work"})
	if err != nil || res.JSON422 == nil {
		t.Errorf("SetupHarness in a relative directory = %v %s, want a refusal", err, res.Status())
	}

	cres, err := c.GetConfigWithResponse(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if cres.JSON200 == nil || !reflect.DeepEqual(cres.JSON200.Refresh, api.IntegrationsRefresh{Setups: wantRefreshed}) {
		t.Errorf("GetConfig = %s %s, want the refresh %+v", cres.Status(), cres.Body, wantRefreshed)
	}
}

// TestUndoSetups undoes the setups through the API: each with its target, and why it couldn't be undone.
func TestUndoSetups(t *testing.T) {
	h := newHarness(t, WithIntegrations(&fakeIntegrations{}))
	h.runUntilCleanup(t)
	res, err := h.client(t).UndoSetupsWithResponse(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	project, noClaude := "/p", "no claude"
	want := api.UndoneSetups{Setups: []api.UndoneSetup{
		{Harness: "fake", Title: "Fake", Target: api.IntegrationTarget{Plugin: "undone@p", Scope: "local", Project: &project}},
		{Harness: "fake", Title: "Fake", Target: api.IntegrationTarget{Plugin: "failed@p", Scope: "local", Project: &project}, Error: &noClaude},
	}}
	if res.JSON200 == nil || !reflect.DeepEqual(*res.JSON200, want) {
		t.Errorf("UndoSetups = %s %s, want %+v", res.Status(), res.Body, want)
	}
}

func TestLockReleasedWhenStopped(t *testing.T) {
	h := newHarness(t)
	ctx, cancel := context.WithCancel(context.Background())
	h.run(t, ctx)
	cancel()
	if err := h.wait(t); err != nil {
		t.Fatalf("Run = %v, want nil", err)
	}
	if locked, err := socket.IsLocked(socket.LockPath(h.path)); err != nil || locked {
		t.Errorf("IsLocked = %v, %v after stopping, want false", locked, err)
	}
}

func TestRemovesStaleSocket(t *testing.T) {
	h := newHarness(t)
	if err := socket.EnsurePrivateDir(filepath.Dir(h.path)); err != nil {
		t.Fatal(err)
	}
	// What a crashed daemon leaves: a socket nobody listens on.
	ln, err := net.Listen("unix", h.path)
	if err != nil {
		t.Fatal(err)
	}
	ln.(*net.UnixListener).SetUnlinkOnClose(false)
	ln.Close()
	if _, err := h.client(t).GetVersion(context.Background()); !errors.Is(err, syscall.ECONNREFUSED) {
		t.Fatalf("GetVersion on the stale socket = %v, want connection refused", err)
	}

	h.runUntilCleanup(t)
	v, err := h.client(t).GetVersionWithResponse(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if v.JSON200 == nil || v.JSON200.Version != "1.2.3-test" {
		t.Fatalf("GetVersion = %s %s, want version 1.2.3-test", v.Status(), v.Body)
	}
}

func TestRefusesSocketDirOfSomeoneElse(t *testing.T) {
	h := newHarness(t)
	// A symlink stands in for a directory someone else controls, which a test can't create
	// (socket.TestEnsurePrivateDirRefuses covers the other cases).
	target := sockettest.TempDir(t)
	if err := os.Symlink(target, filepath.Dir(h.path)); err != nil {
		t.Fatal(err)
	}
	h.d.Register(h.hook("store", nil))

	err := h.d.Run(context.Background())
	if err == nil || !strings.Contains(err.Error(), "not a directory") {
		t.Fatalf("Run = %v, want a refusal", err)
	}
	if got := h.recorded(); len(got) != 0 {
		t.Errorf("hook calls = %q, want none", got)
	}
	assertNoSocket(t, filepath.Join(target, "daemon.sock"))
}

type fakeReviews struct {
	got    reviews.Share
	shared reviews.Shared
	err    error
	// wait, when set, is Wait.
	wait func(ctx context.Context) (int, error)
	// told are the edits Wait returns, when wait is unset.
	told []reviews.AgentEdit
	// guests is how many of the comments it returns then are guests'.
	guests int
	read   reviews.AgentRead
	// warning is every review's agent warning; open are the open reviews of each session label.
	warning string
	open    map[string][]store.Review
	// listening is every review's state; listeningErr fails reading it.
	listening    bool
	listeningErr error
	// unread are every review's edits the agent hasn't read; unreadErr fails reading them.
	unread    []reviews.AgentEdit
	unreadErr error
	// called records each agent operation's arguments.
	called []string
}

// ReviewAgent says every review belongs to the connection "C".
func (f *fakeReviews) ReviewAgent(_ context.Context, handle string) (string, string, error) {
	return "C", f.warning, f.err
}

func (f *fakeReviews) AgentListening(context.Context, string) (bool, error) {
	return f.listening, f.listeningErr
}

func (f *fakeReviews) UnreadEdits(context.Context, string) ([]reviews.AgentEdit, error) {
	return f.unread, f.unreadErr
}

func (f *fakeReviews) SetAgentWarning(_ context.Context, conn, warning string) error {
	f.call("SetAgentWarning %s %q", conn, warning)
	return f.err
}

func (f *fakeReviews) OpenSessionReviews(_ context.Context, session string) ([]store.Review, error) {
	return f.open[session], f.err
}

func (f *fakeReviews) LabelReview(_ context.Context, handle, label string) error {
	f.call("LabelReview %s %q", handle, label)
	return f.err
}

func (f *fakeReviews) EndSessionReviews(_ context.Context, session string) error {
	f.call("EndSessionReviews %q", session)
	return f.err
}

func (f *fakeReviews) Share(_ context.Context, sh reviews.Share) (reviews.Shared, error) {
	f.got = sh
	return f.shared, f.err
}

func (f *fakeReviews) call(format string, args ...any) {
	f.called = append(f.called, fmt.Sprintf(format, args...))
}

func (f *fakeReviews) Wait(ctx context.Context, handle string) (reviews.Woken, error) {
	f.call("Wait %s", handle)
	if f.wait != nil {
		n, err := f.wait(ctx)
		return reviews.Woken{Comments: n}, err
	}
	return reviews.Woken{Comments: 2, FromGuests: f.guests, Edits: f.told}, f.err
}

func (f *fakeReviews) AgentThreads(_ context.Context, handle string, thread int64) (reviews.AgentRead, error) {
	f.call("AgentThreads %s %d", handle, thread)
	return f.read, f.err
}

func (f *fakeReviews) AgentFileComment(_ context.Context, handle, file, quote, text string, line int) (reviews.AgentOpened, error) {
	f.call("AgentFileComment %s %q %q %s %d", handle, file, quote, text, line)
	th := store.Thread{ID: 9, Kind: store.CommentThread, Anchor: store.Anchor{Quote: quote}, Comments: []store.Comment{{ID: 10, Author: store.Agent, Text: text}}}
	return reviews.AgentOpened{Thread: reviews.Thread{Thread: th, Placement: &store.Placement{State: store.Unchanged}}, File: file, Lines: reviews.Lines{First: 42, Last: 42}}, f.err
}

func (f *fakeReviews) AgentReply(_ context.Context, handle string, thread int64, text string) (reviews.AgentPosted, error) {
	f.call("AgentReply %s %d %s", handle, thread, text)
	return reviews.AgentPosted{Comment: store.Comment{ID: 7, Author: store.Agent, Text: text}}, f.err
}

func (f *fakeReviews) AgentResolve(_ context.Context, handle string, thread int64) (reviews.Thread, error) {
	f.call("AgentResolve %s %d", handle, thread)
	return reviews.Thread{Thread: store.Thread{ID: thread, ResolvedBy: store.Agent}}, f.err
}

func (f *fakeReviews) Finish(_ context.Context, handle string, discardWaiting bool) error {
	f.call("Finish %s %v", handle, discardWaiting)
	return f.err
}

func TestAgentOperations(t *testing.T) {
	fake := &fakeReviews{read: reviews.AgentRead{
		DocPath: "docs/spec.md",
		Threads: []reviews.Thread{{
			Thread: store.Thread{ID: 3, Kind: store.CommentThread, Anchor: store.Anchor{Quote: "**Redis**"}, Comments: []store.Comment{
				{ID: 4, Author: store.Owner, Text: "Why?"},
				{ID: 5, Author: store.Owner, Text: "And?"},
			}},
			Placement: &store.Placement{State: store.Moved},
		}, {
			Thread: store.Thread{ID: 6, File: 2, Kind: store.CommentThread, ResolvedBy: store.Owner},
		}, {
			Thread: store.Thread{ID: 8, Kind: store.RenderProblem, ResolvedBy: store.Device, Comments: []store.Comment{
				{ID: 9, Author: store.Device, Device: store.DeviceRef{ID: "d1", Description: "Chrome on Android"}, Text: "Mermaid couldn't draw this diagram."},
			}},
			Placement: &store.Placement{State: store.Detached},
		}, {
			Thread: store.Thread{ID: 10, Kind: store.EditConflict, Anchor: store.Anchor{Quote: "eight"},
				Conflict: &store.ConflictTexts{Base: "nine", Mine: "ten", Theirs: "eight"}},
		}, {
			Thread: store.Thread{ID: 11, Kind: store.EditConflict, Anchor: store.Anchor{Quote: "b"},
				Conflict: &store.ConflictTexts{Base: "a", Mine: "c", Theirs: "b"}},
		}},
		New:          map[int64]bool{5: true, 9: true},
		NewConflicts: map[int64]bool{10: true},
		Files:        map[int64]string{2: "docs/plan.md"},
		Lines:        map[int64]reviews.Lines{3: {First: 3, Last: 4}, 8: {First: 7, Last: 7}},
	}}
	h := newHarness(t, WithReviews(fake))
	h.runUntilCleanup(t)
	c := h.client(t)
	ctx := context.Background()

	wait, err := c.WaitForCommentsWithResponse(ctx, "R", &api.WaitForCommentsParams{})
	if err != nil || wait.JSON200 == nil || wait.JSON200.NewComments != 2 || wait.JSON200.Warning != nil {
		t.Fatalf("WaitForComments = %v, %v; want 2 new comments, without warning", wait, err)
	}
	lostLine := 7
	fake.told = []reviews.AgentEdit{
		{ID: 1, Told: true, EditView: reviews.EditView{Lines: &reviews.Lines{First: 12, Last: 13}}},
		{ID: 2, Told: true, EditView: reviews.EditView{LostAt: &lostLine}},
	}
	wait, err = c.WaitForCommentsWithResponse(ctx, "R", &api.WaitForCommentsParams{})
	wantTold := []api.EditPlace{{Lines: &api.LineRange{First: 12, Last: 13}}, {LostAtLine: &lostLine}}
	if err != nil || wait.JSON200 == nil || wait.JSON200.NewComments != 2 || !reflect.DeepEqual(wait.JSON200.ToldEdits, &wantTold) {
		t.Fatalf("WaitForComments = %s, %v; want the told edits' places", wait.Body, err)
	}
	fake.told = nil
	fake.warning = "the S.H.I.T. plugin in this session is from 1.0.0"
	wait, err = c.WaitForCommentsWithResponse(ctx, "R", &api.WaitForCommentsParams{})
	if err != nil || wait.JSON200 == nil || wait.JSON200.Warning == nil || *wait.JSON200.Warning != fake.warning {
		t.Fatalf("WaitForComments = %s, %v; want the review's agent warning", wait.Body, err)
	}
	thread := int64(3)
	list, err := c.ListThreadsWithResponse(ctx, "R", &api.ListThreadsParams{Thread: &thread})
	if err != nil || list.JSON200 == nil {
		t.Fatalf("ListThreads = %v, %v", list, err)
	}
	owner, device, chrome, lostAt, listening, isNew, plan := api.AgentThreadResolvedByOwner, api.AgentThreadResolvedByDevice, "Chrome on Android", 7, false, true, "docs/plan.md"
	want := api.ThreadList{DocPath: "docs/spec.md", Listening: &listening, Threads: []api.AgentThread{
		{Id: 3, Kind: api.AgentThreadKindComment, Quote: "**Redis**", Lines: &api.LineRange{First: 3, Last: 4}, Comments: []api.ThreadComment{
			{Id: 4, Author: api.ThreadCommentAuthorOwner, Text: "Why?"},
			{Id: 5, Author: api.ThreadCommentAuthorOwner, Text: "And?", New: true},
		}},
		// With no placement, it waits to be placed: not detached. It names its file, which isn't the shared doc.
		{Id: 6, Kind: api.AgentThreadKindComment, File: &plan, ResolvedBy: &owner, Comments: []api.ThreadComment{}},
		{Id: 8, Kind: api.AgentThreadKindRenderProblem, Detached: true, LostAtLine: &lostAt, ResolvedBy: &device, Comments: []api.ThreadComment{
			{Id: 9, Author: api.ThreadCommentAuthorDevice, Device: &chrome, Text: "Mermaid couldn't draw this diagram.", New: true},
		}},
		{Id: 10, Kind: api.AgentThreadKindEditConflict, Quote: "eight", New: &isNew, Comments: []api.ThreadComment{},
			Conflict: &api.EditConflict{Base: "nine", Mine: "ten", Theirs: "eight"}},
		{Id: 11, Kind: api.AgentThreadKindEditConflict, Quote: "b", Comments: []api.ThreadComment{},
			Conflict: &api.EditConflict{Base: "a", Mine: "c", Theirs: "b"}},
	}}
	if got, _ := json.Marshal(list.JSON200); string(got) != mustJSON(t, want) {
		t.Errorf("ListThreads = %s, want %s", got, mustJSON(t, want))
	}
	line := 42
	opened, err := c.OpenThreadWithResponse(ctx, "R", api.OpenThreadRequest{Quote: "Redis", Text: "Postgres instead?", Line: &line})
	wantOpened := api.AgentThread{Id: 9, Kind: api.AgentThreadKindComment, Quote: "Redis", Lines: &api.LineRange{First: 42, Last: 42}, Comments: []api.ThreadComment{
		{Id: 10, Author: api.ThreadCommentAuthorAgent, Text: "Postgres instead?"},
	}}
	if err != nil || opened.JSON201 == nil {
		t.Fatalf("OpenThread = %v, %v", opened, err)
	}
	if got, _ := json.Marshal(opened.JSON201); string(got) != mustJSON(t, wantOpened) {
		t.Errorf("OpenThread = %s, want %s", got, mustJSON(t, wantOpened))
	}
	opened, err = c.OpenThreadWithResponse(ctx, "R", api.OpenThreadRequest{File: &plan, Quote: "cache", Text: "Which?"})
	if err != nil || opened.JSON201 == nil || opened.JSON201.File == nil || *opened.JSON201.File != plan {
		t.Fatalf("OpenThread on docs/plan.md = %v, %v; want the thread naming its file", opened, err)
	}
	reply, err := c.ReplyInThreadWithResponse(ctx, "R", 3, api.ReplyRequest{Text: "Because."})
	if err != nil || reply.JSON201 == nil || reply.JSON201.Id != 7 || reply.JSON201.Author != api.PostedReplyAuthorAgent || reply.JSON201.Text != "Because." {
		t.Fatalf("ReplyInThread = %v, %v; want the agent's comment", reply, err)
	}
	resolved, err := c.ResolveThreadWithResponse(ctx, "R", 3)
	if err != nil || resolved.JSON200 == nil || resolved.JSON200.Id != 3 || *resolved.JSON200.ResolvedBy != api.ResolvedThreadResolvedByAgent {
		t.Fatalf("ResolveThread = %v, %v; want resolved by the agent", resolved, err)
	}
	discard := true
	for _, params := range []*api.FinishReviewParams{nil, {DiscardGuestComments: &discard}} {
		finished, err := c.FinishReviewWithResponse(ctx, "R", params)
		if err != nil || finished.StatusCode() != http.StatusNoContent {
			t.Fatalf("FinishReview = %v, %v; want 204", finished, err)
		}
	}
	wantCalls := []string{"Wait R", "Wait R", "Wait R", "AgentThreads R 3", `AgentFileComment R "" "Redis" Postgres instead? 42`, `AgentFileComment R "docs/plan.md" "cache" Which? 0`, "AgentReply R 3 Because.", "AgentResolve R 3", "Finish R false", "Finish R true"}
	if !slices.Equal(fake.called, wantCalls) {
		t.Errorf("calls %q, want %q", fake.called, wantCalls)
	}
}

// What says that a comment is a guest's is in its text, which an agent session older than the daemon prints too.
func TestAGuestsCommentSaysSoInItsText(t *testing.T) {
	ctx := context.Background()
	fake := &fakeReviews{guests: 1, read: reviews.AgentRead{
		DocPath: "docs/spec.md",
		Threads: []reviews.Thread{{Thread: store.Thread{ID: 3, Kind: store.CommentThread, Comments: []store.Comment{
			{ID: 4, Author: store.Owner, Text: "Why?"},
			{ID: 5, Author: store.GuestAuthor, Guest: store.GuestRef{ID: "ask-1", Name: "Ana"}, Text: "And how?\nBy when?", SentBy: store.SentByOwner},
			{ID: 8, Author: store.GuestAuthor, Guest: store.GuestRef{ID: "ask-1", Name: "Ana"}, Text: "Soon?", SentBy: store.SentOnArrival},
		}}}, {Thread: store.Thread{ID: 6, Kind: store.CommentThread, Comments: []store.Comment{{ID: 7, Author: store.Owner, Text: "Hm"}}}}},
		Shared: true, Waiting: map[int64]int{3: 2}, WaitingElsewhere: 4,
	}}
	h := newHarness(t, WithReviews(fake))
	h.runUntilCleanup(t)
	c := h.client(t)

	res, err := c.ListThreadsWithResponse(ctx, "R", &api.ListThreadsParams{})
	if err != nil || res.JSON200 == nil {
		t.Fatalf("ListThreads = %v, %v", res, err)
	}
	l := res.JSON200
	want := "[A guest wrote this, and the owner sent it to you. Name they gave: Ana]\nAnd how?\nBy when?"
	cs := l.Threads[0].Comments
	if cs[0].Text != "Why?" || cs[1].Text != want || cs[1].Author != api.ThreadCommentAuthorGuest {
		t.Errorf("comments = %+v, want the guest's alone starting with whose it is", cs)
	}
	want = "[A guest wrote this, and nobody checked it before it reached you. Name they gave: Ana]\nSoon?"
	if cs[2].Text != want || cs[2].OnArrival == nil || !*cs[2].OnArrival || cs[0].OnArrival != nil || cs[1].OnArrival != nil {
		t.Errorf("comments = %s, want the last alone said to be unchecked", res.Body)
	}
	if bytes.Contains(res.Body, []byte("ask-1")) {
		t.Errorf("the threads name the guest by its id: %s", res.Body)
	}
	if n := l.Threads[0].WaitingComments; n == nil || *n != 2 || l.Threads[1].WaitingComments != nil {
		t.Errorf("threads = %s, want 2 comments waiting in the first alone", res.Body)
	}
	if n := l.WaitingComments; n == nil || *n != 4 || l.Shared == nil || !*l.Shared {
		t.Errorf("threads = %s, want 4 comments waiting in others, in a shared review", res.Body)
	}

	wait, err := c.WaitForCommentsWithResponse(ctx, "R", &api.WaitForCommentsParams{})
	if err != nil || wait.JSON200 == nil || wait.JSON200.NewComments != 2 || wait.JSON200.FromGuests == nil || *wait.JSON200.FromGuests != 1 {
		t.Errorf("WaitForComments = %s, %v; want 2 comments, 1 of them a guest's", wait.Body, err)
	}
}

// The results of what the agent does last before it ends its turn say whether a wait is pending on the
// review, so it can be reminded to wait again. A failed read of it says nothing and fails no result:
// the threads it lists are picked up already.
func TestAgentResultsSayWhetherAWaitIsPending(t *testing.T) {
	fake := &fakeReviews{read: reviews.AgentRead{Threads: []reviews.Thread{{Thread: store.Thread{ID: 3, Kind: store.CommentThread,
		Comments: []store.Comment{{ID: 4, Author: store.Owner, Text: "Why?"}}}}}, New: map[int64]bool{4: true}}}
	h := newHarness(t, WithReviews(fake))
	h.runUntilCleanup(t)
	c := h.client(t)
	ctx := context.Background()
	results := func(t *testing.T) (threads, reply, resolve *bool) {
		t.Helper()
		list, err := c.ListThreadsWithResponse(ctx, "R", &api.ListThreadsParams{})
		if err != nil || list.JSON200 == nil || len(list.JSON200.Threads) != 1 {
			t.Fatalf("ListThreads = %v, %v; want thread 3", list, err)
		}
		posted, err := c.ReplyInThreadWithResponse(ctx, "R", 3, api.ReplyRequest{Text: "Because."})
		if err != nil || posted.JSON201 == nil {
			t.Fatalf("ReplyInThread = %v, %v", posted, err)
		}
		resolved, err := c.ResolveThreadWithResponse(ctx, "R", 3)
		if err != nil || resolved.JSON200 == nil {
			t.Fatalf("ResolveThread = %v, %v", resolved, err)
		}
		return list.JSON200.Listening, posted.JSON201.Listening, resolved.JSON200.Listening
	}
	str := func(b *bool) string {
		if b == nil {
			return "absent"
		}
		return strconv.FormatBool(*b)
	}
	for _, tt := range []struct {
		name      string
		listening bool
		err       error
		want      string
	}{
		{"a wait pending", true, nil, "true"},
		{"no wait pending", false, nil, "false"},
		{"a failed read", true, errors.New("disk on fire"), "absent"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake.listening, fake.listeningErr = tt.listening, tt.err
			threads, reply, resolve := results(t)
			if str(threads) != tt.want || str(reply) != tt.want || str(resolve) != tt.want {
				t.Errorf("listening of threads, reply, resolve = %s, %s, %s; want %s", str(threads), str(reply), str(resolve), tt.want)
			}
		})
	}
}

// The results of what the agent does between reads of the threads say where the owner's edits it
// hasn't read are. A failed read of them says nothing and fails no result: the operation took effect.
func TestAgentResultsSayWhereTheOwnersEditsAre(t *testing.T) {
	fake := &fakeReviews{}
	h := newHarness(t, WithReviews(fake))
	h.runUntilCleanup(t)
	c := h.client(t)
	ctx := context.Background()
	results := func(t *testing.T) []string {
		t.Helper()
		opened, err := c.OpenThreadWithResponse(ctx, "R", api.OpenThreadRequest{Quote: "Redis", Text: "Why?"})
		if err != nil || opened.JSON201 == nil {
			t.Fatalf("OpenThread = %v, %v", opened, err)
		}
		posted, err := c.ReplyInThreadWithResponse(ctx, "R", 3, api.ReplyRequest{Text: "Because."})
		if err != nil || posted.JSON201 == nil {
			t.Fatalf("ReplyInThread = %v, %v", posted, err)
		}
		resolved, err := c.ResolveThreadWithResponse(ctx, "R", 3)
		if err != nil || resolved.JSON200 == nil {
			t.Fatalf("ResolveThread = %v, %v", resolved, err)
		}
		return []string{mustJSON(t, opened.JSON201.UnreadEdits), mustJSON(t, posted.JSON201.UnreadEdits), mustJSON(t, resolved.JSON200.UnreadEdits)}
	}
	lost := 9
	for _, tt := range []struct {
		name   string
		unread []reviews.AgentEdit
		err    error
		want   string
	}{
		{"edits unread", []reviews.AgentEdit{{ID: 1, EditView: reviews.EditView{Lines: &reviews.Lines{First: 12, Last: 13}}}, {ID: 2, EditView: reviews.EditView{LostAt: &lost}}},
			nil, `[{"lines":{"first":12,"last":13}},{"lost_at_line":9}]`},
		{"none", nil, nil, "null"},
		{"a failed read", []reviews.AgentEdit{{ID: 1}}, errors.New("disk on fire"), "null"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake.unread, fake.unreadErr = tt.unread, tt.err
			for i, got := range results(t) {
				if got != tt.want {
					t.Errorf("unread edits of result %d = %s, want %s", i, got, tt.want)
				}
			}
		})
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestAgentOperationRefusals(t *testing.T) {
	ctx := context.Background()
	tests := []struct {
		name       string
		err        error
		do         func(c *api.ClientWithResponses) (int, []byte, error)
		wantStatus int
		wantBody   string
	}{
		{"wait on an unknown review", store.ErrNotFound, func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.WaitForCommentsWithResponse(ctx, "R", &api.WaitForCommentsParams{})
			return r.StatusCode(), r.Body, err
		}, http.StatusNotFound, "there is no review R"},
		{"an unknown thread", store.ErrNotFound, func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.ReplyInThreadWithResponse(ctx, "R", 9, api.ReplyRequest{Text: "x"})
			return r.StatusCode(), r.Body, err
		}, http.StatusNotFound, "review R has no thread 9"},
		{"an empty reply", &reviews.Refusal{Err: errors.New("a comment needs text")}, func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.ReplyInThreadWithResponse(ctx, "R", 9, api.ReplyRequest{})
			return r.StatusCode(), r.Body, err
		}, http.StatusUnprocessableEntity, "a comment needs text"},
		{"a thread on an unknown review", store.ErrNotFound, func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.OpenThreadWithResponse(ctx, "R", api.OpenThreadRequest{Quote: "x", Text: "x"})
			return r.StatusCode(), r.Body, err
		}, http.StatusNotFound, "there is no review R"},
		{"a thread the quote doesn't place", &reviews.Refusal{Err: errors.New("the quote occurs 2 times in docs/spec.md, on lines 3 and 5")}, func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.OpenThreadWithResponse(ctx, "R", api.OpenThreadRequest{Quote: "x", Text: "x"})
			return r.StatusCode(), r.Body, err
		}, http.StatusUnprocessableEntity, "on lines 3 and 5"},
		{"a thread on line 0", nil, func(c *api.ClientWithResponses) (int, []byte, error) {
			line := 0
			r, err := c.OpenThreadWithResponse(ctx, "R", api.OpenThreadRequest{Quote: "x", Text: "x", Line: &line})
			return r.StatusCode(), r.Body, err
		}, http.StatusUnprocessableEntity, "line 0: lines are counted from 1"},
		{"finish with unread comments", fmt.Errorf("%w (1): read them first", reviews.ErrNotPickedUp), func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.FinishReviewWithResponse(ctx, "R", nil)
			return r.StatusCode(), r.Body, err
		}, http.StatusConflict, "comments you haven't read (1): read them first"},
		{"finish with guests' comments waiting", reviews.WaitingError(2), func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.FinishReviewWithResponse(ctx, "R", nil)
			return r.StatusCode(), r.Body, err
		}, http.StatusConflict, "2 comments from guests wait for the owner to send them to you, and finishing deletes them: ask the user in your conversation"},
		{"list threads of an unknown review", store.ErrNotFound, func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.ListThreadsWithResponse(ctx, "R", &api.ListThreadsParams{})
			return r.StatusCode(), r.Body, err
		}, http.StatusNotFound, "there is no review R"},
		{"a failure", errors.New("disk full"), func(c *api.ClientWithResponses) (int, []byte, error) {
			r, err := c.FinishReviewWithResponse(ctx, "R", nil)
			return r.StatusCode(), r.Body, err
		}, http.StatusInternalServerError, "disk full"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			h := newHarness(t, WithReviews(&fakeReviews{err: tt.err}))
			h.runUntilCleanup(t)
			status, body, err := tt.do(h.client(t))
			if err != nil {
				t.Fatal(err)
			}
			if status != tt.wantStatus || !strings.Contains(string(body), tt.wantBody) {
				t.Fatalf("got %d %s, want %d with %q", status, body, tt.wantStatus, tt.wantBody)
			}
		})
	}
}

// A call the daemon can't serve, as an older `shit mcp` may make, is answered with the restart warning as
// a 400 refusal, never a bare failure.
func TestCallsItCantServe(t *testing.T) {
	h := newHarness(t, WithReviews(&fakeReviews{}))
	h.runUntilCleanup(t)
	var d net.Dialer
	hc := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return d.DialContext(ctx, "unix", h.path)
	}}}
	want := agents.RestartWarning("", "1.2.3-test", "", "shit")
	for _, tt := range []struct{ name, method, path, body string }{
		{"an unknown operation", "POST", "/reviews/R/frobnicate", "{}"},
		{"an operation's path with another method", "PATCH", "/reviews/R", "{}"},
		{"a body it can't parse", "POST", "/reviews/R/threads/1/comments", `{"text": 3}`},
		{"a path argument it can't parse", "POST", "/reviews/R/threads/first/resolve", ""},
		{"a query argument it can't parse", "POST", "/reviews/R/wait?timeout_ms=soon", ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			req, err := http.NewRequest(tt.method, "http://shit"+tt.path, strings.NewReader(tt.body))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Content-Type", "application/json")
			res, err := hc.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			var refusal api.Refusal
			if err := json.NewDecoder(res.Body).Decode(&refusal); err != nil || res.StatusCode != http.StatusBadRequest || refusal.Message != want {
				t.Errorf("%s %s = %s %+v (%v), want 400 with %q", tt.method, tt.path, res.Status, refusal, err, want)
			}
		})
	}
}

func TestWaitForCommentsTimesOut(t *testing.T) {
	fake := &fakeReviews{wait: func(ctx context.Context) (int, error) {
		if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > time.Millisecond {
			return 0, fmt.Errorf("deadline %v, want within the timeout", deadline)
		}
		return 0, context.DeadlineExceeded
	}}
	h := newHarness(t, WithReviews(fake))
	h.runUntilCleanup(t)
	c := h.client(t)
	timeout := int64(1)
	res, err := c.WaitForCommentsWithResponse(context.Background(), "R", &api.WaitForCommentsParams{TimeoutMs: &timeout})
	if err != nil || res.JSON200 == nil || res.JSON200.NewComments != 0 {
		t.Fatalf("WaitForComments = %v %s, %v; want 0 new comments once the timeout passed", res.Status(), res.Body, err)
	}

	for _, bad := range []int64{0, -1} {
		res, err := c.WaitForCommentsWithResponse(context.Background(), "R", &api.WaitForCommentsParams{TimeoutMs: &bad})
		if err != nil || res.JSON422 == nil {
			t.Errorf("WaitForComments with timeout_ms %d = %v %s, %v; want 422", bad, res.Status(), res.Body, err)
		}
	}

	// Past what a Duration holds, the wait has no deadline.
	fake.wait = func(ctx context.Context) (int, error) {
		if _, ok := ctx.Deadline(); ok {
			return 0, errors.New("a deadline")
		}
		return 1, nil
	}
	huge := int64(math.MaxInt64)
	res, err = c.WaitForCommentsWithResponse(context.Background(), "R", &api.WaitForCommentsParams{TimeoutMs: &huge})
	if err != nil || res.JSON200 == nil || res.JSON200.NewComments != 1 {
		t.Fatalf("WaitForComments with the largest timeout_ms = %v %s, %v; want a wait without deadline", res.Status(), res.Body, err)
	}
}

// A pending wait doesn't hold up stopping the daemon: it is told the daemon stops.
func TestWaitForCommentsEndsWhenTheDaemonStops(t *testing.T) {
	waiting := make(chan struct{})
	fake := &fakeReviews{wait: func(ctx context.Context) (int, error) {
		close(waiting)
		<-ctx.Done()
		return 0, ctx.Err()
	}}
	h := newHarness(t, WithReviews(fake))
	ctx, cancel := context.WithCancel(context.Background())
	h.run(t, ctx)
	type response struct {
		res *api.WaitForCommentsResponse
		err error
	}
	done := make(chan response, 1)
	go func() {
		res, err := h.client(t).WaitForCommentsWithResponse(context.Background(), "R", &api.WaitForCommentsParams{})
		done <- response{res, err}
	}()
	<-waiting
	cancel()
	if err := h.wait(t); err != nil {
		t.Fatalf("Run = %v, want nil", err)
	}
	r := <-done
	if r.err != nil || r.res.StatusCode() != http.StatusServiceUnavailable {
		t.Fatalf("WaitForComments = %v, %v; want 503", r.res, r.err)
	}
}

// registered registers an agent connection with the daemon h runs, and returns it.
func registered(t *testing.T, h *harness) string {
	t.Helper()
	res, err := h.client(t).RegisterAgentWithResponse(context.Background(), api.AgentInfo{})
	if err != nil || res.JSON201 == nil {
		t.Fatalf("RegisterAgent = %v, %v", res, err)
	}
	return res.JSON201.Connection
}

func TestShareDoc(t *testing.T) {
	fake := &fakeReviews{shared: reviews.Shared{Handle: "H", Link: "http://127.0.0.1:7331/r/H"}}
	h := newHarness(t, WithReviews(fake), WithAgents(agents.New(time.Hour, endNothing)))
	h.runUntilCleanup(t)
	conn := registered(t, h)

	req := api.ShareDocRequest{WorkingDir: "/work", Path: "docs/spec.md", AgentConnection: conn}
	res, err := h.client(t).ShareDocWithResponse(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	if res.JSON201 == nil || res.JSON201.Handle != "H" || res.JSON201.Link != "http://127.0.0.1:7331/r/H" {
		t.Fatalf("ShareDoc = %s %s, want 201 with the handle and link", res.Status(), res.Body)
	}
	if want := (reviews.Share{WorkingDir: "/work", Path: "docs/spec.md", AgentConnection: conn}); fake.got != want {
		t.Errorf("shared %+v, want %+v", fake.got, want)
	}
}

// A share is labelled with the session it says, or, saying none, with the session its connection gave.
func TestShareDocLabelsTheReviewWithItsSession(t *testing.T) {
	ptr := func(s string) *string { return &s }
	for _, tt := range []struct {
		name          string
		conn, request *string
		want          string
	}{
		{name: "the request's", conn: ptr("conn-session"), request: ptr("meta-session"), want: "meta-session"},
		{name: "the connection's", conn: ptr("conn-session"), want: "conn-session"},
		{name: "the connection's for an empty one", conn: ptr("conn-session"), request: ptr(""), want: "conn-session"},
		{name: "none", want: ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := &fakeReviews{shared: reviews.Shared{Handle: "H"}}
			h := newHarness(t, WithReviews(fake), WithAgents(agents.New(time.Hour, endNothing)))
			h.runUntilCleanup(t)
			reg, err := h.client(t).RegisterAgentWithResponse(context.Background(), api.AgentInfo{Session: tt.conn})
			if err != nil || reg.JSON201 == nil {
				t.Fatalf("RegisterAgent = %v, %v", reg, err)
			}
			req := api.ShareDocRequest{WorkingDir: "/work", Path: "spec.md", AgentConnection: reg.JSON201.Connection, SessionLabel: tt.request}
			if res, err := h.client(t).ShareDocWithResponse(context.Background(), req); err != nil || res.JSON201 == nil {
				t.Fatalf("ShareDoc = %v, %v", res, err)
			}
			if fake.got.SessionLabel != tt.want {
				t.Errorf("shared with label %q, want %q", fake.got.SessionLabel, tt.want)
			}
		})
	}
}

// Labelling a review replaces its label, an empty one removing it; an unknown review is 404.
func TestLabelReview(t *testing.T) {
	for _, tt := range []struct {
		name, label string
		err         error
		wantStatus  int
	}{
		{name: "labelled", label: "s1", wantStatus: http.StatusNoContent},
		{name: "unlabelled", label: "", wantStatus: http.StatusNoContent},
		{name: "unknown review", label: "s1", err: store.ErrNotFound, wantStatus: http.StatusNotFound},
		{name: "failure", label: "s1", err: errors.New("disk full"), wantStatus: http.StatusInternalServerError},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := &fakeReviews{err: tt.err}
			h := newHarness(t, WithReviews(fake))
			h.runUntilCleanup(t)
			res, err := h.client(t).LabelReviewWithResponse(context.Background(), "R", api.SessionLabel{SessionLabel: tt.label})
			if err != nil {
				t.Fatal(err)
			}
			if res.StatusCode() != tt.wantStatus {
				t.Fatalf("LabelReview = %s %s, want %d", res.Status(), res.Body, tt.wantStatus)
			}
			if tt.wantStatus == http.StatusNotFound && !strings.Contains(res.JSON404.Message, "no review R") {
				t.Errorf("404 = %q, want it to name the review", res.JSON404.Message)
			}
			if want := []string{fmt.Sprintf("LabelReview R %q", tt.label)}; !slices.Equal(fake.called, want) {
				t.Errorf("called %q, want %q", fake.called, want)
			}
		})
	}
}

// Ending a session's reviews takes the session from the path, whatever characters it has.
func TestEndSessionReviews(t *testing.T) {
	for _, tt := range []struct {
		name       string
		err        error
		wantStatus int
	}{
		{name: "ended", wantStatus: http.StatusNoContent},
		{name: "failure", err: errors.New("disk full"), wantStatus: http.StatusInternalServerError},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fake := &fakeReviews{err: tt.err}
			h := newHarness(t, WithReviews(fake))
			h.runUntilCleanup(t)
			res, err := h.client(t).EndSessionReviewsWithResponse(context.Background(), "a/b ?#%")
			if err != nil {
				t.Fatal(err)
			}
			if res.StatusCode() != tt.wantStatus {
				t.Fatalf("EndSessionReviews = %s %s, want %d", res.Status(), res.Body, tt.wantStatus)
			}
			if want := []string{`EndSessionReviews "a/b ?#%"`}; !slices.Equal(fake.called, want) {
				t.Errorf("called %q, want %q", fake.called, want)
			}
		})
	}
}

// A review belongs to a connection the daemon follows, so sharing with any other is refused.
func TestShareDocRefusesUnregisteredConnection(t *testing.T) {
	fake := &fakeReviews{}
	h := newHarness(t, WithReviews(fake), WithAgents(agents.New(time.Hour, endNothing)))
	h.runUntilCleanup(t)
	res, err := h.client(t).ShareDocWithResponse(context.Background(), api.ShareDocRequest{WorkingDir: "/work", Path: "spec.md", AgentConnection: "made-up"})
	if err != nil {
		t.Fatal(err)
	}
	if res.JSON404 == nil || !strings.Contains(res.JSON404.Message, "no agent connection made-up") {
		t.Fatalf("ShareDoc = %s %s, want 404 naming the connection", res.Status(), res.Body)
	}
	if fake.got != (reviews.Share{}) {
		t.Errorf("shared %+v, want nothing", fake.got)
	}
}

func TestShareDocErrors(t *testing.T) {
	tests := []struct {
		name       string
		err        error
		wantStatus int
		wantBody   string
	}{
		{
			name:       "refusal",
			err:        &reviews.Refusal{Err: errors.New("x.txt: not a markdown (.md) file")},
			wantStatus: http.StatusUnprocessableEntity,
			wantBody:   `{"message":"x.txt: not a markdown (.md) file"}`,
		},
		{name: "failure", err: errors.New("disk full"), wantStatus: http.StatusInternalServerError, wantBody: "disk full"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			fake := &fakeReviews{err: tt.err}
			h := newHarness(t, WithReviews(fake), WithAgents(agents.New(time.Hour, endNothing)))
			h.runUntilCleanup(t)
			res, err := h.client(t).ShareDocWithResponse(context.Background(), api.ShareDocRequest{WorkingDir: "/work", Path: "x.txt", AgentConnection: registered(t, h)})
			if err != nil {
				t.Fatal(err)
			}
			if res.StatusCode() != tt.wantStatus || !strings.Contains(string(res.Body), tt.wantBody) {
				t.Fatalf("ShareDoc = %s %s, want %d with %q", res.Status(), res.Body, tt.wantStatus, tt.wantBody)
			}
		})
	}
}
