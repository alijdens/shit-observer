package integrations

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

// fakeSettings are a setup named Name, whose files go in Files and hold Value.
type fakeSettings struct {
	Name, Files, Value string
}

func (s fakeSettings) ID() string      { return s.Name }
func (s fakeSettings) Dir() string     { return s.Files }
func (s fakeSettings) Command() string { return "shit" }
func (s fakeSettings) Target() Target  { return Target{Plugin: s.Name} }

type fakeHarness struct {
	// current is what Current reports.
	current   bool
	updateErr error
	updates   int
	// undo is what Install returns to undo besides installing, when not nil; otherwise what it was given.
	undo json.RawMessage
	// uninstallErr is what Uninstall returns for a setup, by name.
	uninstallErr map[string]error
	// onUninstall, when set, is called by Uninstall.
	onUninstall func()
	// calls are the Install, Update and Uninstall calls, each as its method's name, the directory and
	// the settings, and for Uninstall the settings and what to undo.
	calls []string
}

func (*fakeHarness) Name() string  { return "fake" }
func (*fakeHarness) Title() string { return "Fake" }
func (h *fakeHarness) NewSettings(in Inputs) (Settings, error) {
	scope, err := Scope(h, in.Scope, []string{"one", "two"})
	return fakeSettings{Name: in.Plugin(), Files: in.Plugin(), Value: scope}, err
}
func (*fakeHarness) Settings(b json.RawMessage) (Settings, error) {
	var s fakeSettings
	err := json.Unmarshal(b, &s)
	return s, err
}
func (*fakeHarness) Files(v string, s Settings) (map[string][]byte, error) {
	return map[string][]byte{"version": []byte(v), "value": []byte(s.(fakeSettings).Value)}, nil
}
func (h *fakeHarness) Current(context.Context, string, Settings) (bool, error) { return h.current, nil }
func (h *fakeHarness) Install(_ context.Context, dir string, s Settings, undo json.RawMessage) ([]string, json.RawMessage, error) {
	h.calls = append(h.calls, fmt.Sprintf("install %s %v", filepath.Base(dir), s))
	if h.undo != nil {
		undo = h.undo
	}
	return nil, undo, nil
}
func (h *fakeHarness) Uninstall(_ context.Context, s Settings, undo json.RawMessage) error {
	var compact bytes.Buffer
	json.Compact(&compact, undo)
	h.calls = append(h.calls, fmt.Sprintf("uninstall %v %s", s, compact.Bytes()))
	if h.onUninstall != nil {
		h.onUninstall()
	}
	return h.uninstallErr[s.ID()]
}
func (h *fakeHarness) Update(_ context.Context, dir string, s Settings) error {
	h.calls = append(h.calls, fmt.Sprintf("update %s %v", filepath.Base(dir), s))
	h.updates++
	return h.updateErr
}

var one = fakeSettings{Name: "one", Files: "a", Value: "1"}

// all has Refresh refresh every setup, as if each ran this shit.
func all(Settings) bool { return true }

// TestSetupsAreKeptApart sets a harness up twice with different settings, and once again with the first
// one's ID: the record keeps two setups, and a refresh updates each with its own settings.
func TestSetupsAreKeptApart(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	h := &fakeHarness{}
	two := fakeSettings{Name: "two", Files: "b", Value: "2"}
	again := fakeSettings{Name: "one", Files: "a", Value: "1 again"}
	for _, s := range []fakeSettings{one, two, again} {
		if _, _, err := Setup(ctx, dir, h, s, "1"); err != nil {
			t.Fatal(err)
		}
	}
	h.calls = nil
	done, err := Refresh(ctx, dir, []Harness{h}, "2", all)
	if err != nil || len(done) != 2 || done[0].Err != nil || done[1].Err != nil {
		t.Fatalf("Refresh = %v, %v; want two setups updated", done, err)
	}
	if want := []string{"update a {one a 1 again}", "update b {two b 2}"}; !slices.Equal(h.calls, want) {
		t.Errorf("updates = %q, want %q", h.calls, want)
	}
	for files, value := range map[string]string{"a": "1 again", "b": "2"} {
		b, err := os.ReadFile(filepath.Join(dir, "fake", files, "value"))
		if err != nil || string(b) != value {
			t.Errorf("files in %s hold %q, %v; want %q", files, b, err, value)
		}
	}
}

// TestSetupAgainWithOtherSettings sets a harness up again, installed and at the same version: with the same
// settings it does nothing, and with other settings under the same ID it installs and records them.
func TestSetupAgainWithOtherSettings(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	h := &fakeHarness{current: true}
	changed := fakeSettings{Name: "one", Files: "a", Value: "1 changed"}
	for _, step := range []struct {
		s    fakeSettings
		want bool
	}{{one, true}, {one, false}, {changed, true}} {
		if got, _, err := Setup(ctx, dir, h, step.s, "1"); err != nil || got != step.want {
			t.Fatalf("Setup(%v) = %v, %v; want %v", step.s, got, err, step.want)
		}
	}
	if want := []string{"install a {one a 1}", "install a {one a 1 changed}"}; !slices.Equal(h.calls, want) {
		t.Errorf("installs = %q, want %q", h.calls, want)
	}
	rec, err := readRecord(dir)
	if err != nil {
		t.Fatal(err)
	}
	if b, _ := json.Marshal(changed); len(rec["fake"]) != 1 || !sameJSON(rec["fake"][0].Settings, b) {
		t.Errorf("record = %s, want the one setup with %s", rec["fake"], b)
	}
}

// TestUndo sets up two setups, one whose install said what to undo, kept across setting it up again and a
// refresh: Undo uninstalls each with its settings and what to undo, and forgets both, the one it failed
// to undo too, leaving their files.
func TestUndo(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	h := &fakeHarness{undo: json.RawMessage(`{"enabled":"default"}`)}
	two := fakeSettings{Name: "two", Files: "b", Value: "2"}
	if _, _, err := Setup(ctx, dir, h, one, "1"); err != nil {
		t.Fatal(err)
	}
	h.undo = nil
	again := fakeSettings{Name: "one", Files: "a", Value: "1 again"}
	for _, s := range []fakeSettings{again, two} {
		if _, _, err := Setup(ctx, dir, h, s, "1"); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := Refresh(ctx, dir, []Harness{h}, "2", all); err != nil {
		t.Fatal(err)
	}
	listed, err := Setups(dir, []Harness{h})
	if err != nil || len(listed) != 2 || listed[0].Settings != again || listed[1].Settings != two {
		t.Fatalf("Setups = %v, %v; want the two setups", listed, err)
	}
	h.calls, h.uninstallErr = nil, map[string]error{"two": errors.New("no harness")}

	done, err := Undo(ctx, dir, []Harness{h})
	if err != nil || len(done) != 2 || done[0].Err != nil || done[1].Settings != two || done[1].Err == nil {
		t.Fatalf("Undo = %v, %v; want one setup undone, and two failed", done, err)
	}
	if want := []string{`uninstall {one a 1 again} {"enabled":"default"}`, "uninstall {two b 2} "}; !slices.Equal(h.calls, want) {
		t.Errorf("uninstalls = %q, want %q", h.calls, want)
	}
	if listed, err := Setups(dir, []Harness{h}); err != nil || len(listed) != 0 {
		t.Errorf("Setups after Undo = %v, %v; want none", listed, err)
	}
	if _, err := os.Stat(filepath.Join(dir, "fake", "b", "value")); err != nil {
		t.Errorf("the files were deleted (%v), want them left to the caller", err)
	}
}

// TestUndoCutShort cancels Undo while it undoes: it fails, and keeps the record, so it is tried again.
func TestUndoCutShort(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	dir := t.TempDir()
	h := &fakeHarness{onUninstall: cancel}
	if _, _, err := Setup(ctx, dir, h, one, "1"); err != nil {
		t.Fatal(err)
	}
	if _, err := Undo(ctx, dir, []Harness{h}); !errors.Is(err, context.Canceled) {
		t.Errorf("Undo = %v, want it cancelled", err)
	}
	if listed, err := Setups(dir, []Harness{h}); err != nil || len(listed) != 1 {
		t.Errorf("Setups after the cancelled Undo = %v, %v; want the setup kept", listed, err)
	}
}

// TestRefreshWaitsForAnotherRefresh starts a refresh while another shit holds the lock and refreshes the
// same harness: the waiting one finds it done.
func TestRefreshWaitsForAnotherRefresh(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	h := &fakeHarness{}
	if _, _, err := Setup(ctx, dir, h, one, "1"); err != nil {
		t.Fatal(err)
	}
	unlock, err := lock(dir)
	if err != nil {
		t.Fatal(err)
	}
	waiting := make(chan struct{})
	lockWaiting = func() { close(waiting) }
	defer func() { lockWaiting = nil }()
	type result struct {
		done []Refreshed
		err  error
	}
	res := make(chan result)
	go func() {
		done, err := Refresh(ctx, dir, []Harness{h}, "2", all)
		res <- result{done, err}
	}()
	select {
	case <-waiting:
	case <-time.After(waitTimeout):
		t.Fatal("Refresh didn't wait for the lock")
	}
	rec, err := readRecord(dir)
	if err != nil {
		t.Fatal(err)
	}
	rec["fake"][0].Version = "2"
	if err := writeRecord(dir, rec); err != nil {
		t.Fatal(err)
	}
	unlock()
	select {
	case r := <-res:
		if r.err != nil || len(r.done) != 0 || h.updates != 0 {
			t.Errorf("Refresh = %v, %v after %d updates; want nothing done", r.done, r.err, h.updates)
		}
	case <-time.After(waitTimeout):
		t.Fatal("Refresh still running")
	}
}

func TestRefreshForgetsAnIntegrationNoLongerInstalled(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	h := &fakeHarness{updateErr: ErrNotInstalled}
	if _, _, err := Setup(ctx, dir, h, one, "1"); err != nil {
		t.Fatal(err)
	}
	done, err := Refresh(ctx, dir, []Harness{h}, "2", all)
	if err != nil || len(done) != 1 || !errors.Is(done[0].Err, ErrNotInstalled) {
		t.Fatalf("Refresh = %v, %v; want the harness not installed", done, err)
	}
	done, err = Refresh(ctx, dir, []Harness{h}, "3", all)
	if err != nil || len(done) != 0 || h.updates != 1 {
		t.Errorf("Refresh again = %v, %v after %d updates; want nothing done", done, err, h.updates)
	}
}

// blockingHarness's Update waits until its context is done.
type blockingHarness struct{ fakeHarness }

func (*blockingHarness) Update(ctx context.Context, _ string, _ Settings) error {
	<-ctx.Done()
	return ctx.Err()
}

// TestStartGivesUpAtRefreshTimeout starts a service whose setup's update hangs: the refresh fails once
// RefreshTimeout passes, and the status says so.
func TestStartGivesUpAtRefreshTimeout(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	h := &blockingHarness{}
	if _, _, err := Setup(ctx, dir, h, one, "1"); err != nil {
		t.Fatal(err)
	}
	defer func(d time.Duration) { RefreshTimeout = d }(RefreshTimeout)
	RefreshTimeout = 10 * time.Millisecond
	s := NewService(dir, []Harness{h}, "", "", "2")
	s.mine = func(Settings) bool { return true }
	if err := s.Start(ctx); err != nil {
		t.Fatal(err)
	}
	stopped := make(chan error, 1)
	go func() { stopped <- s.Stop(ctx) }()
	select {
	case <-stopped:
	case <-time.After(waitTimeout):
		t.Fatal("the refresh is still running")
	}
	st := s.Status()
	if st.Running || len(st.Refreshed) != 1 || !errors.Is(st.Refreshed[0].Err, context.DeadlineExceeded) {
		t.Errorf("Status = %+v, want the update failed at the deadline", st)
	}
}

// TestRefreshSkipsAnotherShitsSetups refreshes two setups, one of which runs another shit: it is reported
// skipped, and stays recorded with its version.
func TestRefreshSkipsAnotherShitsSetups(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	h := &fakeHarness{}
	two := fakeSettings{Name: "two", Files: "b", Value: "2"}
	for _, s := range []fakeSettings{one, two} {
		if _, _, err := Setup(ctx, dir, h, s, "1"); err != nil {
			t.Fatal(err)
		}
	}
	h.calls = nil
	done, err := Refresh(ctx, dir, []Harness{h}, "2", func(s Settings) bool { return s.ID() == "one" })
	if err != nil || len(done) != 2 || done[0].Skipped || !done[1].Skipped || done[1].Settings.ID() != "two" {
		t.Fatalf("Refresh = %v, %v; want one updated and two skipped", done, err)
	}
	if want := []string{"update a {one a 1}"}; !slices.Equal(h.calls, want) {
		t.Errorf("updates = %q, want %q", h.calls, want)
	}
	rec, err := readRecord(dir)
	if err != nil {
		t.Fatal(err)
	}
	if got := []string{rec["fake"][0].Version, rec["fake"][1].Version}; !slices.Equal(got, []string{"2", "1"}) {
		t.Errorf("recorded versions = %q, want one at 2 and two still at 1", got)
	}
}

func TestPluginName(t *testing.T) {
	if got := PluginName(true, "/home/u/.local/share/shit"); got != "shit" {
		t.Errorf("the default daemon's plugin name = %q, want shit", got)
	}
	for dataDir, want := range map[string]string{
		"/home/u/.local/share/shit-dev": "shit-dev",
		"/srv/work":                     "shit-work",
		"/srv/Dev_2":                    "shit-dev-2",
		"/srv/shit":                     "shit-shit",
	} {
		if got := PluginName(false, dataDir); got != want {
			t.Errorf("PluginName(false, %q) = %q, want %q", dataDir, got, want)
		}
	}
}

func TestInputsCommand(t *testing.T) {
	if got := (Inputs{Executable: "/repo/bin/shit"}).Command(); got != "shit" {
		t.Errorf("the default daemon's command = %q, want shit from PATH", got)
	}
	if got := (Inputs{Socket: "/d/daemon.sock", Executable: "/repo/bin/shit"}).Command(); got != "/repo/bin/shit" {
		t.Errorf("another daemon's command = %q, want its executable", got)
	}
}

// TestSetupRefusesAScopeTheHarnessHasNot asks a service for a scope its harness doesn't have: the error lists
// those it has, and nothing is installed.
func TestSetupRefusesAScopeTheHarnessHasNot(t *testing.T) {
	h := &fakeHarness{}
	s := NewService(t.TempDir(), []Harness{h}, "", "", "1")
	_, err := s.Setup(context.Background(), "fake", "three", t.TempDir())
	if want := `Fake has no scope "three": its scopes are one, two`; err == nil || err.Error() != want {
		t.Errorf("Setup = %v, want %q", err, want)
	}
	if h.calls != nil {
		t.Errorf("calls = %q, want none", h.calls)
	}
}
