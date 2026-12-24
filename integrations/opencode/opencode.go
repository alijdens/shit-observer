// Package opencode is S.H.I.T.'s integration with opencode: one plugin directory whose server part adds
// the MCP server, beside the shared review-loop skill. opencode loads plugin directories from its config
// directories, so setup writes the directory there itself and needs no opencode tooling.
package opencode

import (
	"bytes"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"

	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/integrations"
)

//go:embed plugin
var files embed.FS

// The scopes the plugin is set up at: in opencode's global config directory, or in a project's.
const (
	ScopeGlobal  = "global"
	ScopeProject = "project"
)

// scopes are the scopes setup takes, the default first.
var scopes = []string{ScopeGlobal, ScopeProject}

// Settings are how the plugin is set up.
type Settings struct {
	Scope string `json:"scope"`
	// Project is the directory setup ran in, whose .opencode the project scope sets the plugin up in;
	// empty for the global scope.
	Project string `json:"project,omitempty"`
	// ConfigDir is the opencode config directory the plugin directory is in, the global one resolved from
	// the daemon's environment at setup, so a refresh and an undo find it there whatever their environment.
	ConfigDir string `json:"config_dir"`
	// Plugin names the plugin directory, the plugin, its MCP server and its skill.
	Plugin string `json:"plugin"`
	// Exec is the shit the plugin runs: a bare name, found through PATH, or an absolute path.
	Exec string `json:"command"`
	// Socket is the socket of the daemon the plugin reaches, empty for the default daemon.
	Socket string `json:"socket"`
}

var _ integrations.Settings = Settings{}

// ID names the global scope's config directory too: setups under another XDG_CONFIG_HOME are other setups,
// each refreshed and undone.
func (s Settings) ID() string {
	if s.Project == "" {
		return fmt.Sprintf("%s, %s scope in %s", s.Plugin, s.Scope, s.ConfigDir)
	}
	return fmt.Sprintf("%s, %s scope in %s", s.Plugin, s.Scope, s.Project)
}

func (s Settings) Dir() string     { return s.Plugin }
func (s Settings) Command() string { return s.Exec }

func (s Settings) Target() integrations.Target {
	return integrations.Target{Plugin: s.Plugin, Scope: s.Scope, Project: s.Project}
}

// pluginDir is where opencode loads the plugin directory from.
func (s Settings) pluginDir() string { return filepath.Join(s.ConfigDir, "plugin", s.Plugin) }

// Harness is opencode.
type Harness struct{}

var _ integrations.Harness = Harness{}

func (Harness) Name() string  { return "opencode" }
func (Harness) Title() string { return "opencode" }

// NewSettings set the plugin up, named after the daemon's plugin name, in opencode's global config
// directory or in the .opencode of the directory setup ran in.
func (h Harness) NewSettings(in integrations.Inputs) (integrations.Settings, error) {
	scope, err := integrations.Scope(h, in.Scope, scopes)
	if err != nil {
		return nil, err
	}
	s := Settings{Scope: scope, Plugin: in.Plugin(), Exec: in.Command(), Socket: in.Socket}
	if scope == ScopeProject {
		s.Project = in.Project
		s.ConfigDir = filepath.Join(in.Project, ".opencode")
		return s, nil
	}
	if s.ConfigDir, err = globalConfigDir(); err != nil {
		return nil, err
	}
	return s, nil
}

// globalConfigDir is opencode's global config directory, found as opencode finds it, in this process's
// environment: the setup runs in the daemon, whose environment the harness's sessions share.
func globalConfigDir() (string, error) {
	base := os.Getenv("XDG_CONFIG_HOME")
	if base == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("finding opencode's config directory: %w", err)
		}
		base = filepath.Join(home, ".config")
	}
	return filepath.Join(base, "opencode"), nil
}

func (Harness) Settings(recorded json.RawMessage) (integrations.Settings, error) {
	var s Settings
	err := json.Unmarshal(recorded, &s)
	return s, err
}

// settingsLine is the line of each part (index.js, tui.js) that holds the daemon's settings, which Files
// writes.
var settingsLine = regexp.MustCompile(`(?m)^const settings = .*$`)

// parts are the plugin's modules: the server part and the TUI part.
var parts = []string{"index.js", "tui.js"}

// Files are the plugin directory's: its parts, with the daemon's settings, and the shared review-loop skill,
// which index.js adds named after the plugin, as opencode doesn't namespace skills by plugin.
func (Harness) Files(version string, is integrations.Settings) (map[string][]byte, error) {
	s := is.(Settings)
	line, err := json.Marshal(map[string]any{
		"plugin":  s.Plugin,
		"command": s.Exec,
		// SHIT_DAEMON is always set, empty for the default daemon, so one exported in the shell that started
		// opencode never sends the plugin to another daemon. The harness's name tells shit the plugin ran it,
		// so a command it can't parse returns the restart warning.
		"env":     map[string]string{"SHIT_DAEMON": s.Socket, integrations.HarnessEnv: Harness{}.Name()},
		"version": version,
	})
	if err != nil {
		return nil, err
	}
	out := map[string][]byte{
		"skills/" + integrations.ReviewLoopName + "/SKILL.md": integrations.ReviewLoopSkill(s.Plugin, cmdline.For(s.Socket, s.Exec)),
	}
	for _, name := range parts {
		part, err := files.ReadFile("plugin/" + name)
		if err != nil {
			return nil, err
		}
		if len(settingsLine.FindAll(part, -1)) != 1 {
			return nil, fmt.Errorf("plugin/%s has no single settings line", name)
		}
		out[name] = settingsLine.ReplaceAllLiteral(part, append([]byte("const settings = "), line...))
	}
	return out, nil
}

// Current tells whether the plugin directory holds exactly the files version writes with s: opencode has
// no per-plugin switch, so a plugin directory that is there is enabled.
func (h Harness) Current(_ context.Context, version string, is integrations.Settings) (bool, error) {
	s := is.(Settings)
	want, err := h.Files(version, s)
	if err != nil {
		return false, err
	}
	got, err := read(s.pluginDir())
	if errors.Is(err, fs.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return maps.EqualFunc(got, want, bytes.Equal), nil
}

// read returns the files under dir, by slash-separated path.
func read(dir string) (map[string][]byte, error) {
	out := map[string][]byte{}
	err := filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		rel, err := filepath.Rel(dir, path)
		if err != nil {
			return err
		}
		out[filepath.ToSlash(rel)], err = os.ReadFile(path)
		return err
	})
	return out, err
}

// Install copies the files in dir into the plugin directory, replacing what was there. Nothing else is
// installed, so there is nothing to undo besides.
func (Harness) Install(_ context.Context, dir string, is integrations.Settings, undo json.RawMessage) ([]string, json.RawMessage, error) {
	return nil, undo, install(dir, is.(Settings))
}

// Update rewrites the plugin directory from the files in dir. A removed plugin directory, or a project
// that is gone, isn't installed any more.
func (Harness) Update(_ context.Context, dir string, is integrations.Settings) error {
	s := is.(Settings)
	if _, err := os.Stat(s.pluginDir()); errors.Is(err, fs.ErrNotExist) {
		return integrations.ErrNotInstalled
	}
	return install(dir, s)
}

// install replaces the plugin directory with a copy of dir. The copy is made beside opencode's plugin
// directory, not in it, so opencode never loads a half-written plugin.
func install(dir string, s Settings) error {
	if err := os.MkdirAll(filepath.Dir(s.pluginDir()), 0o700); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(s.ConfigDir, "."+s.Plugin+"-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	if err := os.CopyFS(tmp, os.DirFS(dir)); err != nil {
		return err
	}
	if err := os.RemoveAll(s.pluginDir()); err != nil {
		return err
	}
	return os.Rename(tmp, s.pluginDir())
}

// Uninstall removes the plugin directory.
func (Harness) Uninstall(_ context.Context, is integrations.Settings, _ json.RawMessage) error {
	return os.RemoveAll(is.(Settings).pluginDir())
}
