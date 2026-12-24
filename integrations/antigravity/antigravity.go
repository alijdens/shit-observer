// Package antigravity is S.H.I.T.'s integration with the Antigravity CLI (agy): a plugin with the MCP
// server's config, the review-loop skill and a Stop hook that reminds the agent to wait for comments. Its
// files are embedded in the binary and installed through `agy plugin`, so the plugin always comes from the
// shit that installed it.
package antigravity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os/exec"
	"slices"
	"strings"
	"time"

	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/integrations"
)

// ErrNoAgy means the agy CLI isn't on PATH.
var ErrNoAgy = errors.New("agy isn't on PATH: install the Antigravity CLI first, or put agy on PATH")

// ScopeUser is the only scope: `agy plugin install` installs a plugin for the user, in agy's config.
const ScopeUser = "user"

var scopes = []string{ScopeUser}

// Settings are how the plugin is set up.
type Settings struct {
	Scope string `json:"scope"`
	// Plugin names the plugin, its MCP server, its hook and its skill: agy knows a plugin by the name its
	// manifest gives, and the names of MCP servers and skills are shared by every plugin.
	Plugin string `json:"plugin"`
	// Exec is the shit the plugin runs: a bare name, found through PATH, or an absolute path.
	Exec string `json:"command"`
	// Socket is the socket of the daemon the plugin reaches, empty for the default daemon.
	Socket string `json:"socket"`
}

var _ integrations.Settings = Settings{}

func (s Settings) ID() string      { return fmt.Sprintf("%s, %s scope", s.Plugin, s.Scope) }
func (s Settings) Dir() string     { return s.Plugin }
func (s Settings) Command() string { return s.Exec }

func (s Settings) Target() integrations.Target {
	return integrations.Target{Plugin: s.Plugin, Scope: s.Scope}
}

// Harness is the Antigravity CLI, driven through agy on PATH.
type Harness struct{}

var _ integrations.Harness = Harness{}

func (Harness) Name() string  { return "antigravity" }
func (Harness) Title() string { return "Antigravity" }

// NewSettings install the plugin named after the daemon's plugin name.
func (h Harness) NewSettings(in integrations.Inputs) (integrations.Settings, error) {
	scope, err := integrations.Scope(h, in.Scope, scopes)
	if err != nil {
		return nil, err
	}
	return Settings{Scope: scope, Plugin: in.Plugin(), Exec: in.Command(), Socket: in.Socket}, nil
}

func (Harness) Settings(recorded json.RawMessage) (integrations.Settings, error) {
	var s Settings
	err := json.Unmarshal(recorded, &s)
	return s, err
}

// agentName is the name the owner sees on the agent's comments. The plugin gives it, since the core
// knows no harness names.
const agentName = "Antigravity"

// sessionMeta is the key of each MCP call's _meta that agy gives the conversation's id in, the
// conversationId its hooks get.
const sessionMeta = "antigravity.google/conversation_id"

// Files are the plugin's: its manifest, MCP config, hooks and the shared review-loop skill.
func (Harness) Files(version string, is integrations.Settings) (map[string][]byte, error) {
	s := is.(Settings)
	out := map[string][]byte{
		// agy shares skill names between plugins, so the skills of two daemons' plugins would clash.
		"skills/" + s.Plugin + "/SKILL.md": integrations.ReviewLoopSkill(s.Plugin, cmdline.For(s.Socket, s.Exec)),
	}
	var err error
	if out["plugin.json"], err = indent(map[string]string{
		"name":        s.Plugin,
		"displayName": "S.H.I.T.",
		"description": "Review the markdown docs your agent writes in your browser, commenting on exact passages while the agent answers in those threads.",
		"version":     version,
	}); err != nil {
		return nil, err
	}
	type server struct {
		Command string            `json:"command"`
		Args    []string          `json:"args"`
		Env     map[string]string `json:"env"`
	}
	// No --dir: agy starts the server in the plugin's directory and substitutes no project in its
	// arguments, but lists the conversation's workspace as the client's MCP roots.
	if out["mcp_config.json"], err = indent(map[string]map[string]server{"mcpServers": {s.Plugin: {
		Command: s.Exec,
		Args: []string{"mcp", "--plugin-version", version, "--harness", Harness{}.Name(),
			"--agent-name", agentName, "--session-meta", sessionMeta},
		Env: daemonEnv(s),
	}}}); err != nil {
		return nil, err
	}
	type hook struct {
		Type    string `json:"type"`
		Command string `json:"command"`
		Timeout int    `json:"timeout"`
	}
	out["hooks.json"], err = indent(map[string]map[string][]hook{s.Plugin: {
		"Stop": {{Type: "command", Command: hookCommand(s, hookStop), Timeout: hookTimeout}},
	}})
	return out, err
}

func indent(v any) ([]byte, error) {
	b, err := json.MarshalIndent(v, "", "  ")
	return append(b, '\n'), err
}

// daemonEnv is the environment everything the plugin runs gets. SHIT_DAEMON is always set, empty for the
// default daemon, so one exported in the shell that started agy never sends the plugin to another
// daemon. The harness's name tells shit that the plugin ran it, so a command it can't parse returns the
// restart warning.
func daemonEnv(s Settings) map[string]string {
	return map[string]string{"SHIT_DAEMON": s.Socket, integrations.HarnessEnv: Harness{}.Name()}
}

// hookCommand is the shell command that runs the plugin's hook name: agy runs a hook's command through
// sh -c, with no environment of its own, so the command sets daemonEnv.
func hookCommand(s Settings, name string) string {
	env := daemonEnv(s)
	var words []string
	for _, k := range slices.Sorted(maps.Keys(env)) {
		words = append(words, k+"="+shellQuote(env[k]))
	}
	for _, w := range []string{s.Exec, "hook", Harness{}.Name(), name} {
		words = append(words, shellQuote(w))
	}
	return strings.Join(words, " ")
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// Current tells whether agy has the plugin installed and enabled, at version.
func (Harness) Current(ctx context.Context, version string, is integrations.Settings) (bool, error) {
	p, err := installed(ctx, is.(Settings))
	return err == nil && p != nil && p.Enabled && p.Version == version, err
}

type plugin struct {
	Name    string `json:"name"`
	Version string `json:"version"`
	Enabled bool   `json:"enabled"`
}

// installed returns the setup's plugin as agy lists it, or nil when agy doesn't have it.
func installed(ctx context.Context, s Settings) (*plugin, error) {
	out, err := agy(ctx, "plugin", "list", "--json")
	if err != nil {
		return nil, err
	}
	var plugins []plugin
	if err := json.Unmarshal(out, &plugins); err != nil {
		return nil, fmt.Errorf("reading `agy plugin list --json`: %w", err)
	}
	for _, p := range plugins {
		if p.Name == s.Plugin {
			return &p, nil
		}
	}
	return nil, nil
}

// headless says what setup leaves to the user: integrations never grant the harness's permissions.
const headless = "Headless runs (`agy -p`) can't ask to use S.H.I.T.'s tools: they need the permission rule `mcp(*)`, " +
	"which setup doesn't add. Pass it as `agy --settings '{\"permissions\":{\"allow\":[\"mcp(*)\"]}}' -p ...`."

// Install checks the plugin in dir, installs it, which replaces an installed copy, and enables it, since
// agy keeps a plugin the user disabled disabled through installing it again.
func (Harness) Install(ctx context.Context, dir string, is integrations.Settings, prior json.RawMessage) ([]string, json.RawMessage, error) {
	s := is.(Settings)
	if err := install(ctx, dir); err != nil {
		return nil, nil, err
	}
	if _, err := agy(ctx, "plugin", "enable", s.Plugin); err != nil {
		return nil, nil, err
	}
	return []string{headless}, prior, nil
}

// install has agy check the plugin in dir and copy it into its config, replacing any installed copy.
func install(ctx context.Context, dir string) error {
	if _, err := agy(ctx, "plugin", "validate", dir); err != nil {
		return err
	}
	_, err := agy(ctx, "plugin", "install", dir)
	return err
}

// Update installs the plugin's new files over agy's copy, which sessions load it from: rewriting the
// files alone doesn't update it. A plugin the user disabled stays disabled.
func (Harness) Update(ctx context.Context, dir string, is integrations.Settings) error {
	p, err := installed(ctx, is.(Settings))
	if err != nil {
		return err
	}
	if p == nil {
		return integrations.ErrNotInstalled
	}
	return install(ctx, dir)
}

// Uninstall removes the plugin from agy, which succeeds when agy doesn't have it.
func (Harness) Uninstall(ctx context.Context, is integrations.Settings, _ json.RawMessage) error {
	_, err := agy(ctx, "plugin", "uninstall", is.(Settings).Plugin)
	return err
}

// agy runs the agy CLI with args and returns its output. It never reads stdin: a command blocked on it
// deadlocks agy.
func agy(ctx context.Context, args ...string) ([]byte, error) {
	path, err := exec.LookPath("agy")
	if err != nil {
		return nil, ErrNoAgy
	}
	cmd := exec.CommandContext(ctx, path, args...)
	// Without it, a child of agy still holding its output would hold the command past ctx's deadline.
	cmd.WaitDelay = time.Second
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		return stdout.Bytes(), fmt.Errorf("agy %s: %w: %s", strings.Join(args, " "), err, msg)
	}
	return stdout.Bytes(), nil
}
