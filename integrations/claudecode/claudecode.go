// Package claudecode is S.H.I.T.'s integration with Claude Code: a plugin with the MCP server's config,
// a skill that teaches the review loop and a mod that answers pairing requests. Its files are embedded in
// the binary and installed as a local marketplace through the claude CLI, so the plugin always comes from
// the shit that installed it.
package claudecode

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
	"os/exec"
	"slices"
	"strings"
	"time"

	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/integrations"
)

//go:embed all:marketplace
var files embed.FS

// versionMark is replaced with the version the files are written for.
const versionMark = "{{version}}"

// ErrNoClaude means the claude CLI isn't on PATH.
var ErrNoClaude = errors.New("claude isn't on PATH: install Claude Code first, or put claude on PATH")

// The scopes the plugin is installed at, as `claude plugin install --scope` takes them.
const (
	ScopeUser    = "user"
	ScopeProject = "project"
	ScopeLocal   = "local"
)

// scopes are the scopes setup takes, the default first.
var scopes = []string{ScopeUser, ScopeProject, ScopeLocal}

// Settings are how the plugin is set up. A setup recorded by an older shit, from the config's table it had
// then, is read with the same shape.
type Settings struct {
	// Scope is the scope the marketplace and the plugin are installed at: ScopeUser, ScopeProject or
	// ScopeLocal.
	Scope string `json:"scope"`
	// Project is the directory setup ran in, where the claude CLI runs for the project and local scopes;
	// empty for the user scope.
	Project string `json:"project,omitempty"`
	// Marketplace names the marketplace and the plugin both.
	Marketplace string `json:"marketplace"`
	// Exec is the shit the plugin runs: a bare name, found through PATH, or an absolute path.
	Exec string `json:"command"`
	// Socket is the socket of the daemon the plugin reaches, empty for the default daemon.
	Socket string `json:"socket"`
}

var _ integrations.Settings = Settings{}

// Plugin is the plugin's id in Claude Code. The plugin is named after its marketplace, so the plugins of
// two daemons never share a name, nor their skills' names or the mod's state.
func (s Settings) Plugin() string { return s.Marketplace + "@" + s.Marketplace }

func (s Settings) ID() string {
	if s.Project == "" {
		return fmt.Sprintf("%s, %s scope", s.Plugin(), s.Scope)
	}
	return fmt.Sprintf("%s, %s scope in %s", s.Plugin(), s.Scope, s.Project)
}

// Dir is the marketplace's name: Claude Code knows a marketplace by its name, so every setup of one
// marketplace installs from the same directory.
func (s Settings) Dir() string { return s.Marketplace }

func (s Settings) Command() string { return s.Exec }

func (s Settings) Target() integrations.Target {
	return integrations.Target{Plugin: s.Plugin(), Scope: s.Scope, Project: s.Project}
}

// defaultPlugin is the default daemon's plugin.
var defaultPlugin = Settings{Marketplace: integrations.DefaultPlugin}.Plugin()

// shadowsDefault tells whether the setup is another daemon's in a project, where it disables the default
// daemon's plugin, so a session there uses only this one.
func (s Settings) shadowsDefault() bool {
	return s.Socket != "" && s.Project != "" && s.Plugin() != defaultPlugin
}

// Harness is Claude Code, driven through the claude CLI on PATH.
type Harness struct{}

var _ integrations.Harness = Harness{}

func (Harness) Name() string  { return "claude-code" }
func (Harness) Title() string { return "Claude Code" }

// NewSettings install the plugin, named after the daemon's plugin name, at in's scope, and in the directory
// setup ran in for the project and local scopes.
func (h Harness) NewSettings(in integrations.Inputs) (integrations.Settings, error) {
	scope, err := integrations.Scope(h, in.Scope, scopes)
	if err != nil {
		return nil, err
	}
	s := Settings{Scope: scope, Marketplace: in.Plugin(), Exec: in.Command(), Socket: in.Socket}
	if scope != ScopeUser {
		s.Project = in.Project
	}
	return s, nil
}

func (Harness) Settings(recorded json.RawMessage) (integrations.Settings, error) {
	var s Settings
	err := json.Unmarshal(recorded, &s)
	return s, err
}

// names are the files that name the plugin, and how: the repo's files name it shit, and Files names it
// after the marketplace.
var names = map[string]string{
	".claude-plugin/marketplace.json":   `"name": %q`,
	"plugin/.claude-plugin/plugin.json": `"name": %q`,
	"plugin/hooks/register.tsx":         `{ plugin: '%s',`,
	"plugin/types/index.d.ts":           `'%s': {`,
}

// Files are the marketplace's files, the plugin's among them, and the shared review-loop skill.
func (Harness) Files(version string, is integrations.Settings) (map[string][]byte, error) {
	s := is.(Settings)
	out := map[string][]byte{}
	err := fs.WalkDir(files, "marketplace", func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		b, err := files.ReadFile(path)
		if err != nil {
			return err
		}
		name := strings.TrimPrefix(path, "marketplace/")
		b = bytes.ReplaceAll(b, []byte(versionMark), []byte(version))
		if pattern, ok := names[name]; ok {
			from := fmt.Sprintf(pattern, "shit")
			if !bytes.Contains(b, []byte(from)) {
				return fmt.Errorf("%s doesn't name the plugin as %s", path, from)
			}
			b = bytes.ReplaceAll(b, []byte(from), fmt.Appendf(nil, pattern, s.Marketplace))
		}
		out[name] = b
		return nil
	})
	if err != nil {
		return nil, err
	}
	// Claude Code namespaces a plugin's skills by the plugin, as <plugin>:review-loop.
	out["plugin/skills/"+integrations.ReviewLoopName+"/SKILL.md"] = integrations.ReviewLoopSkill(integrations.ReviewLoopName, cmdline.For(s.Socket, s.Exec))
	if out["plugin/.mcp.json"], err = mcpConfig(s, version); err != nil {
		return nil, err
	}
	if out["plugin/hooks/hooks.json"], err = hooksConfig(s); err != nil {
		return nil, err
	}
	out["plugin/hooks/daemon.ts"], err = daemonModule(s)
	return out, err
}

// daemonEnv is the environment everything the plugin runs gets. SHIT_DAEMON is always set, empty for the
// default daemon, so one exported in the shell that started Claude Code never sends the plugin to another
// daemon. The harness's name tells shit that the plugin ran it, so a command it can't parse returns the
// restart warning.
func daemonEnv(s Settings) map[string]string {
	return map[string]string{"SHIT_DAEMON": s.Socket, integrations.HarnessEnv: Harness{}.Name()}
}

// mcpServer is the MCP server's name in the plugin's MCP config.
const mcpServer = "shit"

// shareTool is the name Claude Code gives the plugin's share_doc tool, which hooks match.
func (s Settings) shareTool() string {
	return "mcp__plugin_" + s.Marketplace + "_" + mcpServer + "__share_doc"
}

// agentName is the name the owner sees on the agent's comments. The plugin gives it, since the core
// knows no harness names.
const agentName = "Claude"

func mcpConfig(s Settings, version string) ([]byte, error) {
	type server struct {
		Command string            `json:"command"`
		Args    []string          `json:"args"`
		Env     map[string]string `json:"env"`
	}
	// No session: the server outlives it through /clear and /resume, so the post-share hook labels each
	// review.
	b, err := json.MarshalIndent(map[string]map[string]server{"mcpServers": {mcpServer: {
		Command: s.Exec,
		// Claude Code substitutes the project directory, and doesn't say which directory it starts the
		// server in.
		Args: []string{"mcp", "--dir", "${CLAUDE_PROJECT_DIR}", "--plugin-version", version,
			"--harness", Harness{}.Name(), "--agent-name", agentName},
		Env: daemonEnv(s),
	}}}, "", "  ")
	return append(b, '\n'), err
}

// hooksConfig is the plugin's hooks: the mod's module, a Stop hook that reminds the agent of the
// session's open reviews nothing waits on, a PostToolUse hook after share_doc that labels the review
// with the session, and a SessionEnd hook that ends the session's reviews. The hooks run in exec form,
// with no shell, and hooks take no environment of their own, so env sets daemonEnv.
func hooksConfig(s Settings) ([]byte, error) {
	env := daemonEnv(s)
	var vars []string
	for _, k := range slices.Sorted(maps.Keys(env)) {
		vars = append(vars, k+"="+env[k])
	}
	type hook struct {
		Type    string   `json:"type"`
		Command string   `json:"command"`
		Args    []string `json:"args"`
		Timeout int      `json:"timeout"`
	}
	type matcher struct {
		Matcher string `json:"matcher,omitempty"`
		Hooks   []hook `json:"hooks"`
	}
	run := func(name string) []hook {
		return []hook{{
			Type:    "command",
			Command: "env",
			Args:    append(slices.Clone(vars), s.Exec, "hook", Harness{}.Name(), name),
			Timeout: hookTimeout,
		}}
	}
	b, err := json.MarshalIndent(struct {
		Hooks   map[string][]matcher `json:"hooks"`
		Modules []string             `json:"modules"`
	}{
		Hooks: map[string][]matcher{
			"Stop":        {{Hooks: run(hookStop)}},
			"PostToolUse": {{Matcher: s.shareTool(), Hooks: run(hookPostShare)}},
			"SessionEnd":  {{Hooks: run(hookSessionEnd)}},
		},
		Modules: []string{"./register.tsx"},
	}, "", "  ")
	return append(b, '\n'), err
}

// daemonModuleText is the mod's module that says which shit it runs and with what environment. The repo
// keeps it for the default daemon, for the mod's tests.
const daemonModuleText = `// The shit the mod runs, and the environment it runs it with: shit setup writes this file with the
// daemon's settings, and the repo keeps the default daemon's.
export const SHIT: string = %s
export const SHIT_ENV: Record<string, string> = %s
`

func daemonModule(s Settings) ([]byte, error) {
	cmd, err := json.Marshal(s.Exec)
	if err != nil {
		return nil, err
	}
	env, err := json.Marshal(daemonEnv(s))
	if err != nil {
		return nil, err
	}
	return fmt.Appendf(nil, daemonModuleText, cmd, env), nil
}

// Current tells whether Claude Code has the plugin installed and enabled at the setup's scope, at version,
// and the default daemon's plugin not enabled where the setup disables it.
func (Harness) Current(ctx context.Context, version string, is integrations.Settings) (bool, error) {
	s := is.(Settings)
	plugins, err := list(ctx, s.Project)
	if err != nil {
		return false, err
	}
	p := installed(plugins, s)
	if p == nil || p.Version != version || !p.Enabled {
		return false, nil
	}
	return !s.shadowsDefault() || !defaultEnabled(plugins), nil
}

type plugin struct {
	ID      string `json:"id"`
	Version string `json:"version"`
	Scope   string `json:"scope"`
	Enabled bool   `json:"enabled"`
}

// list returns the plugins Claude Code lists in dir, with whether each is enabled there.
func list(ctx context.Context, dir string) ([]plugin, error) {
	out, err := claude(ctx, dir, "plugin", "list", "--json")
	if err != nil {
		return nil, err
	}
	var plugins []plugin
	if err := json.Unmarshal(out, &plugins); err != nil {
		return nil, fmt.Errorf("reading `claude plugin list --json`: %w", err)
	}
	return plugins, nil
}

// installed returns the setup's plugin in plugins at its scope, or nil when it isn't installed there.
func installed(plugins []plugin, s Settings) *plugin {
	for _, p := range plugins {
		if p.ID == s.Plugin() && p.Scope == s.Scope {
			return &p
		}
	}
	return nil
}

// defaultEnabled tells whether plugins have the default daemon's plugin enabled, at any scope.
func defaultEnabled(plugins []plugin) bool {
	return slices.ContainsFunc(plugins, func(p plugin) bool { return p.ID == defaultPlugin && p.Enabled })
}

// undo is what Uninstall reverses besides installing.
type undo struct {
	// DisabledDefault tells the setup disabled the default daemon's plugin. A setup recorded before this
	// was recorded doesn't say, and nothing is enabled again for it.
	DisabledDefault bool `json:"disabled_default,omitempty"`
}

// Install adds the marketplace in dir, installs the plugin from it, which also enables it, and updates
// it in case an older version was installed. Each step does nothing when it is done already. Another
// daemon's setup in a project then disables the default daemon's plugin at its scope there, if enabled,
// and records that it did.
func (Harness) Install(ctx context.Context, dir string, is integrations.Settings, prior json.RawMessage) ([]string, json.RawMessage, error) {
	s := is.(Settings)
	for _, args := range [][]string{
		{"plugin", "marketplace", "add", dir, "--scope", s.Scope},
		{"plugin", "install", s.Plugin(), "--scope", s.Scope},
		{"plugin", "update", s.Plugin(), "--scope", s.Scope},
	} {
		if _, err := claude(ctx, s.Project, args...); err != nil {
			return nil, nil, err
		}
	}
	if !s.shadowsDefault() {
		return nil, prior, nil
	}
	plugins, err := list(ctx, s.Project)
	if err != nil || !defaultEnabled(plugins) {
		return nil, prior, err
	}
	if _, err := claude(ctx, s.Project, "plugin", "disable", defaultPlugin, "--scope", s.Scope); err != nil {
		return nil, nil, err
	}
	u, err := json.Marshal(undo{DisabledDefault: true})
	return []string{fmt.Sprintf("Disabled the default plugin, %s, at the %s scope in %s, so sessions there use only %s: `claude plugin enable %[1]s --scope %[2]s` there enables it again.",
		defaultPlugin, s.Scope, s.Project, s.Plugin())}, u, err
}

// Uninstall uninstalls the plugin and removes its marketplace at the setup's scope, then enables the
// default daemon's plugin again where the setup disabled it. A step that fails doesn't stop the others.
func (Harness) Uninstall(ctx context.Context, is integrations.Settings, recorded json.RawMessage) error {
	s := is.(Settings)
	var u undo
	if recorded != nil {
		if err := json.Unmarshal(recorded, &u); err != nil {
			return fmt.Errorf("reading what the setup did: %w", err)
		}
	}
	if s.Project != "" {
		if _, err := os.Stat(s.Project); errors.Is(err, fs.ErrNotExist) {
			return fmt.Errorf("the project %s is gone", s.Project)
		}
	}
	if _, err := exec.LookPath("claude"); err != nil {
		return ErrNoClaude
	}
	steps := [][]string{
		{"plugin", "uninstall", s.Plugin(), "--scope", s.Scope},
		{"plugin", "marketplace", "remove", s.Marketplace, "--scope", s.Scope},
	}
	if u.DisabledDefault {
		steps = append(steps, []string{"plugin", "enable", defaultPlugin, "--scope", s.Scope})
	}
	var errs []error
	for _, args := range steps {
		if _, err := claude(ctx, s.Project, args...); err != nil {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// Update has Claude Code copy the plugin's new version from the marketplace into its cache, where
// sessions load it from; rewriting the files alone doesn't update it. A setup whose project is gone
// (deleted or moved) isn't installed any more: claude can't even run there.
func (Harness) Update(ctx context.Context, _ string, is integrations.Settings) error {
	s := is.(Settings)
	if s.Project != "" {
		if _, err := os.Stat(s.Project); errors.Is(err, fs.ErrNotExist) {
			return integrations.ErrNotInstalled
		}
	}
	_, err := claude(ctx, s.Project, "plugin", "update", s.Plugin(), "--scope", s.Scope)
	if err == nil {
		return nil
	}
	// The failure doesn't say it reliably: uninstalling the plugin makes it not_installed, removing its
	// marketplace not_found.
	if plugins, lerr := list(ctx, s.Project); lerr == nil && installed(plugins, s) == nil {
		return integrations.ErrNotInstalled
	}
	return err
}

// claude runs the claude CLI with args in dir (this process's directory when empty) and returns its
// output. It never reads stdin.
func claude(ctx context.Context, dir string, args ...string) ([]byte, error) {
	path, err := exec.LookPath("claude")
	if err != nil {
		return nil, ErrNoClaude
	}
	cmd := exec.CommandContext(ctx, path, args...)
	cmd.Dir = dir
	// Without it, a child of claude still holding its output would hold the command past ctx's deadline.
	cmd.WaitDelay = time.Second
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		return stdout.Bytes(), fmt.Errorf("claude %s: %w: %s", strings.Join(args, " "), err, msg)
	}
	return stdout.Bytes(), nil
}
