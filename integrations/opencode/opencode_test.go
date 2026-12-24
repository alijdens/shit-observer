package opencode

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// devInputs are the dev daemon's, set up in /project.
var devInputs = integrations.Inputs{
	Socket:     "/home/me/.local/share/shit-dev/daemon.sock",
	DataDir:    "/home/me/.local/share/shit-dev",
	Executable: "/home/me/shit/bin/shit",
	Project:    "/project",
}

func newSettings(t *testing.T, in integrations.Inputs) Settings {
	t.Helper()
	s, err := Harness{}.NewSettings(in)
	if err != nil {
		t.Fatal(err)
	}
	return s.(Settings)
}

// TestNewSettingsAtTheGlobalScope finds opencode's global config directory as opencode does, from
// XDG_CONFIG_HOME, else ~/.config, in the daemon's environment.
func TestNewSettingsAtTheGlobalScope(t *testing.T) {
	t.Setenv("HOME", "/home/me")
	t.Setenv("XDG_CONFIG_HOME", "/xdg")
	if got, want := newSettings(t, devInputs), (Settings{
		Scope:     ScopeGlobal,
		ConfigDir: "/xdg/opencode",
		Plugin:    "shit-dev",
		Exec:      "/home/me/shit/bin/shit",
		Socket:    "/home/me/.local/share/shit-dev/daemon.sock",
	}); got != want {
		t.Errorf("got %+v, want %+v", got, want)
	}
	t.Setenv("XDG_CONFIG_HOME", "")
	s := newSettings(t, integrations.Inputs{Executable: "/usr/bin/shit", Project: "/project"})
	if want := (Settings{Scope: ScopeGlobal, ConfigDir: "/home/me/.config/opencode", Plugin: "shit", Exec: "shit"}); s != want {
		t.Errorf("got %+v, want %+v", s, want)
	}
	if got, want := s.pluginDir(), "/home/me/.config/opencode/plugin/shit"; got != want {
		t.Errorf("plugin directory %s, want %s", got, want)
	}
}

func TestNewSettingsAtTheProjectScope(t *testing.T) {
	in := devInputs
	in.Scope = ScopeProject
	s := newSettings(t, in)
	if s.Scope != ScopeProject || s.Project != "/project" || s.ConfigDir != "/project/.opencode" {
		t.Errorf("got %+v, want the project scope in /project/.opencode", s)
	}
	if got, want := s.pluginDir(), "/project/.opencode/plugin/shit-dev"; got != want {
		t.Errorf("plugin directory %s, want %s", got, want)
	}
	if got, want := s.ID(), "shit-dev, project scope in /project"; got != want {
		t.Errorf("ID %q, want %q", got, want)
	}
}

func TestNewSettingsRefusesAnotherScope(t *testing.T) {
	in := devInputs
	in.Scope = "local"
	_, err := Harness{}.NewSettings(in)
	if err == nil || !strings.Contains(err.Error(), "its scopes are global, project") {
		t.Errorf("got %v, want the scopes listed", err)
	}
}

// settingsOf returns the settings line Files wrote into a part.
func settingsOf(t *testing.T, part []byte) map[string]any {
	t.Helper()
	m := regexp.MustCompile(`(?m)^const settings = (.*)$`).FindSubmatch(part)
	if m == nil {
		t.Fatalf("no settings line in\n%s", part)
	}
	var got map[string]any
	if err := json.Unmarshal(m[1], &got); err != nil {
		t.Fatal(err)
	}
	return got
}

// TestFiles writes the server and TUI parts with the daemon's settings and the shared skill named after the
// plugin, and nothing else: the JS tests aren't installed.
func TestFiles(t *testing.T) {
	in := devInputs
	in.Scope = ScopeProject
	files, err := Harness{}.Files("v1.2.0", newSettings(t, in))
	if err != nil {
		t.Fatal(err)
	}
	if got, want := slices.Sorted(maps.Keys(files)), []string{"index.js", "skills/review-loop/SKILL.md", "tui.js"}; !slices.Equal(got, want) {
		t.Fatalf("files %v, want %v", got, want)
	}
	want := map[string]any{
		"plugin":  "shit-dev",
		"command": "/home/me/shit/bin/shit",
		"env":     map[string]any{"SHIT_DAEMON": "/home/me/.local/share/shit-dev/daemon.sock", "SHIT_HARNESS": "opencode"},
		"version": "v1.2.0",
	}
	for _, part := range []string{"index.js", "tui.js"} {
		if got := settingsOf(t, files[part]); !jsonEqual(got, want) {
			t.Errorf("%s: settings %v, want %v", part, got, want)
		}
	}
	if !strings.Contains(string(files["skills/review-loop/SKILL.md"]), "\nname: shit-dev\n") {
		t.Errorf("the skill isn't named shit-dev:\n%s", files["skills/review-loop/SKILL.md"])
	}
	if wait := "`SHIT_DAEMON=/home/me/.local/share/shit-dev/daemon.sock /home/me/shit/bin/shit wait <review>`"; !strings.Contains(string(files["skills/review-loop/SKILL.md"]), wait) {
		t.Errorf("the skill doesn't say %s:\n%s", wait, files["skills/review-loop/SKILL.md"])
	}
}

// TestFilesForTheDefaultDaemon write the repo's parts but for the version: the repo keeps the default
// daemon's settings, which the JS tests run with.
func TestFilesForTheDefaultDaemon(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", "/xdg")
	files, err := Harness{}.Files("v1.2.0", newSettings(t, integrations.Inputs{Executable: "/usr/bin/shit"}))
	if err != nil {
		t.Fatal(err)
	}
	for _, part := range []string{"index.js", "tui.js"} {
		repo, err := os.ReadFile("plugin/" + part)
		if err != nil {
			t.Fatal(err)
		}
		if got, want := string(files[part]), strings.Replace(string(repo), "{{version}}", "v1.2.0", 1); got != want {
			t.Errorf("%s isn't the repo's at v1.2.0:\n%s", part, got)
		}
	}
}

func jsonEqual(a, b any) bool {
	ja, _ := json.Marshal(a)
	jb, _ := json.Marshal(b)
	return string(ja) == string(jb)
}

// staged writes the files of version for s in a directory, as the daemon does before installing them.
func staged(t *testing.T, version string, s Settings) string {
	t.Helper()
	files, err := Harness{}.Files(version, s)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	for name, b := range files {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func current(t *testing.T, version string, s Settings) bool {
	t.Helper()
	ok, err := Harness{}.Current(context.Background(), version, s)
	if err != nil {
		t.Fatal(err)
	}
	return ok
}

// TestInstalledStaleAndMissing installs the plugin directory, which is current at its version only, and not
// once a file in it changes or it is removed.
func TestInstalledStaleAndMissing(t *testing.T) {
	ctx := context.Background()
	in := devInputs
	in.Scope, in.Project = ScopeProject, t.TempDir()
	s := newSettings(t, in)
	if current(t, "v1", s) {
		t.Fatal("current before installing")
	}
	if _, _, err := (Harness{}).Install(ctx, staged(t, "v1", s), s, nil); err != nil {
		t.Fatal(err)
	}
	if !current(t, "v1", s) {
		t.Error("not current once installed")
	}
	if current(t, "v2", s) {
		t.Error("current at another version")
	}
	if entries, _ := os.ReadDir(s.ConfigDir); len(entries) != 1 {
		t.Errorf("the config directory holds %v, want the plugin directory alone", entries)
	}

	extra := filepath.Join(s.pluginDir(), "stray.js")
	if err := os.WriteFile(extra, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if current(t, "v1", s) {
		t.Error("current with a file this version doesn't write")
	}
	if err := (Harness{}).Update(ctx, staged(t, "v2", s), s); err != nil {
		t.Fatal(err)
	}
	if !current(t, "v2", s) {
		t.Error("not current once updated")
	}

	if err := (Harness{}).Uninstall(ctx, s, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(s.pluginDir()); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("the plugin directory is still there: %v", err)
	}
	if current(t, "v2", s) {
		t.Error("current once removed")
	}
	if err := (Harness{}).Update(ctx, staged(t, "v3", s), s); !errors.Is(err, integrations.ErrNotInstalled) {
		t.Errorf("updating a removed plugin directory: got %v, want ErrNotInstalled", err)
	}
	if _, err := os.Stat(s.pluginDir()); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("updating wrote the removed plugin directory: %v", err)
	}
}

// TestRefreshForgetsARemovedPluginDirectory sets the plugin up and removes its directory: a refresh to
// another version drops it from the record, as for Claude Code.
func TestRefreshForgetsARemovedPluginDirectory(t *testing.T) {
	ctx := context.Background()
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	data := t.TempDir()
	h := Harness{}
	s := newSettings(t, integrations.Inputs{Executable: "/usr/bin/shit"})
	if _, _, err := integrations.Setup(ctx, data, h, s, "v1"); err != nil {
		t.Fatal(err)
	}
	mine := func(integrations.Settings) bool { return true }
	if done, err := integrations.Refresh(ctx, data, []integrations.Harness{h}, "v2", mine); err != nil || len(done) != 1 || done[0].Err != nil {
		t.Fatalf("refresh: %v, %+v", err, done)
	}
	if !current(t, "v2", s) {
		t.Error("not current once refreshed")
	}
	if err := os.RemoveAll(s.pluginDir()); err != nil {
		t.Fatal(err)
	}
	if done, err := integrations.Refresh(ctx, data, []integrations.Harness{h}, "v3", mine); err != nil || len(done) != 1 || !errors.Is(done[0].Err, integrations.ErrNotInstalled) {
		t.Fatalf("refresh: %v, %+v", err, done)
	}
	if setups, err := integrations.Setups(data, []integrations.Harness{h}); err != nil || len(setups) != 0 {
		t.Errorf("recorded %+v, %v; want none", setups, err)
	}
}

// TestGlobalSetupsUnderAnotherConfigDirectory are both recorded, so neither plugin directory is left
// unrefreshed and never undone.
func TestGlobalSetupsUnderAnotherConfigDirectory(t *testing.T) {
	ctx := context.Background()
	data := t.TempDir()
	var dirs []string
	for range 2 {
		t.Setenv("XDG_CONFIG_HOME", t.TempDir())
		s := newSettings(t, integrations.Inputs{Executable: "/usr/bin/shit"})
		if _, _, err := integrations.Setup(ctx, data, Harness{}, s, "v1"); err != nil {
			t.Fatal(err)
		}
		dirs = append(dirs, s.pluginDir())
	}
	if _, err := integrations.Undo(ctx, data, []integrations.Harness{Harness{}}); err != nil {
		t.Fatal(err)
	}
	for _, dir := range dirs {
		if _, err := os.Stat(dir); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("undoing left %s: %v", dir, err)
		}
	}
}
