// Package codex is S.H.I.T.'s integration with OpenAI's Codex, in the terminal and in the ChatGPT desktop
// app: a plugin with the MCP server's config and the review-loop skill, whose server wakes the session with
// `codex queue` when comments arrive. Its files are embedded in the binary and installed through
// `codex plugin`, so the plugin always comes from the shit that installed it.
package codex

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/integrations"
	"github.com/alijdens/shit-observer/internal/mcpserver"
)

var (
	// ErrNoCodex means there is no codex on PATH and no ChatGPT desktop app.
	ErrNoCodex = errors.New("codex isn't on PATH and the ChatGPT desktop app isn't installed: install Codex first, or put codex on PATH")
	// ErrOldCodex means every codex found lacks the command that wakes a session.
	ErrOldCodex = errors.New("S.H.I.T. wakes Codex's agent with `codex queue`, which this Codex doesn't have: update Codex")
)

// ScopeUser is the only scope: `codex plugin add` installs a plugin for the user, in CODEX_HOME.
const ScopeUser = "user"

var scopes = []string{ScopeUser}

// appCopies are where the ChatGPT desktop app keeps its codex, which it puts on no PATH. macOS builds have
// had it in either place.
var appCopies = map[string][]string{
	"linux": {"/usr/lib/chatgpt/resources/codex"},
	"darwin": {
		"/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
		"/Applications/ChatGPT.app/Contents/Resources/codex",
	},
}[runtime.GOOS]

// Settings are how the plugin is set up.
type Settings struct {
	Scope string `json:"scope"`
	// Plugin names the plugin, its marketplace, its MCP server and its skill.
	Plugin string `json:"plugin"`
	// Exec is the shit the plugin runs: a bare name, found through PATH, or an absolute path.
	Exec string `json:"command"`
	// Socket is the socket of the daemon the plugin reaches, empty for the default daemon.
	Socket string `json:"socket"`
}

var _ integrations.Settings = Settings{}

func (s Settings) ID() string      { return fmt.Sprintf("%s, %s scope", s.pluginID(), s.Scope) }
func (s Settings) Dir() string     { return s.Plugin }
func (s Settings) Command() string { return s.Exec }

func (s Settings) Target() integrations.Target {
	return integrations.Target{Plugin: s.pluginID(), Scope: s.Scope}
}

// pluginID is the plugin's id in Codex: its name and its marketplace's, which are the same.
func (s Settings) pluginID() string { return s.Plugin + "@" + s.Plugin }

// Harness is Codex, driven through its CLI.
type Harness struct{}

var _ integrations.Harness = Harness{}

func (Harness) Name() string  { return "codex" }
func (Harness) Title() string { return "Codex" }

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
const agentName = "Codex"

// sessionMeta is the key of each MCP call's _meta that Codex gives the session's id in, which `codex queue`
// takes.
const sessionMeta = "sessionId"

// passedEnv are the variables that say where Codex and shit keep their data. Codex starts MCP servers
// without them unless the config lists them.
var passedEnv = []string{"CODEX_HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"}

// toolTimeout is a tool call's, in seconds, over Codex's default of a minute: a wait for comments or a
// pairing form may last long.
const toolTimeout = 86400

// Files are a marketplace's and its one plugin's: the plugin's manifest, MCP config and the shared
// review-loop skill. It has no hooks, which the user would have to trust again after every update.
func (Harness) Files(version string, is integrations.Settings) (map[string][]byte, error) {
	s := is.(Settings)
	codex, err := find(context.Background())
	if err != nil {
		return nil, err
	}
	out := map[string][]byte{
		s.Plugin + "/skills/" + s.Plugin + "/SKILL.md": integrations.ReviewLoopSkill(s.Plugin, cmdline.For(s.Socket, s.Exec)),
	}
	if out[s.Plugin+"/"+mcpConfigFile], err = mcpConfig(version, s, codex); err != nil {
		return nil, err
	}
	if out[s.Plugin+"/.codex-plugin/plugin.json"], err = indent(map[string]string{
		"name":        s.Plugin,
		"version":     version,
		"description": "Review the markdown docs your agent writes in your browser, commenting on exact passages while the agent answers in those threads.",
		"skills":      "./skills/",
		"mcpServers":  "./" + mcpConfigFile,
	}); err != nil {
		return nil, err
	}
	type object = map[string]any
	out[".agents/plugins/marketplace.json"], err = indent(object{
		"name":      s.Plugin,
		"interface": object{"displayName": "S.H.I.T."},
		"plugins": []object{{
			"name":     s.Plugin,
			"source":   object{"source": "local", "path": "./" + s.Plugin},
			"policy":   object{"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
			"category": "Productivity",
		}},
	})
	return out, err
}

const mcpConfigFile = ".mcp.json"

// mcpConfig is the plugin's MCP config, whose server wakes sessions with codex. It passes no --dir: Codex
// starts the server in the session's directory.
func mcpConfig(version string, s Settings, codex string) ([]byte, error) {
	wake, err := json.Marshal([]string{codex, "queue", "--thread", mcpserver.SessionPlaceholder, "--message", mcpserver.NoticePlaceholder})
	if err != nil {
		return nil, err
	}
	type server struct {
		Command     string            `json:"command"`
		Args        []string          `json:"args"`
		Env         map[string]string `json:"env"`
		EnvVars     []string          `json:"env_vars"`
		ToolTimeout int               `json:"tool_timeout_sec"`
	}
	return indent(map[string]map[string]server{"mcpServers": {s.Plugin: {
		Command: s.Exec,
		Args: []string{"mcp", "--harness", Harness{}.Name(), "--agent-name", agentName, "--plugin-version", version,
			"--session-meta", sessionMeta, "--wake-command", string(wake)},
		// SHIT_DAEMON is always set, empty for the default daemon, so one exported in the shell that started
		// Codex never sends the plugin to another daemon.
		Env:         map[string]string{"SHIT_DAEMON": s.Socket, integrations.HarnessEnv: Harness{}.Name()},
		EnvVars:     passedEnv,
		ToolTimeout: toolTimeout,
	}}})
}

func indent(v any) ([]byte, error) {
	b, err := json.MarshalIndent(v, "", "  ")
	return append(b, '\n'), err
}

// Current tells whether Codex has the plugin installed and enabled, at version, with an MCP config that
// names the codex found now: one that moved since can't wake a session.
func (Harness) Current(ctx context.Context, version string, is integrations.Settings) (bool, error) {
	s := is.(Settings)
	codex, err := find(ctx)
	if err != nil {
		return false, err
	}
	p, err := installed(ctx, codex, s)
	if err != nil || p == nil || !p.Enabled || p.Version != version {
		return false, err
	}
	want, err := mcpConfig(version, s, codex)
	if err != nil {
		return false, err
	}
	home, err := codexHome()
	if err != nil {
		return false, err
	}
	// Codex's own copy, as the files setup writes are newer than it when installing them failed. One that
	// can't be read is installed again, which does no harm.
	got, err := os.ReadFile(filepath.Join(home, "plugins", "cache", s.Plugin, s.Plugin, version, mcpConfigFile))
	return err == nil && bytes.Equal(got, want), nil
}

// codexHome is where Codex keeps its config and its copies of plugins.
func codexHome() (string, error) {
	if dir := os.Getenv("CODEX_HOME"); dir != "" {
		return dir, nil
	}
	home, err := os.UserHomeDir()
	return filepath.Join(home, ".codex"), err
}

type plugin struct {
	ID      string `json:"pluginId"`
	Version string `json:"version"`
	Enabled bool   `json:"enabled"`
}

// installed returns the setup's plugin as Codex lists it, or nil when Codex doesn't have it.
func installed(ctx context.Context, codex string, s Settings) (*plugin, error) {
	out, err := run(ctx, codex, "plugin", "list", "--json")
	if err != nil {
		return nil, err
	}
	var plugins struct {
		Installed []plugin `json:"installed"`
	}
	if err := json.Unmarshal(out, &plugins); err != nil {
		return nil, fmt.Errorf("reading `codex plugin list --json`: %w", err)
	}
	for _, p := range plugins.Installed {
		if p.ID == s.pluginID() {
			return &p, nil
		}
	}
	return nil, nil
}

const installedNote = "Codex sessions started from now on have S.H.I.T., in the terminal and in the ChatGPT desktop app. " +
	"Codex asks you before the agent's first share: \"Always allow\" there makes it the only time."

// Install adds the marketplace in dir and installs the plugin from it, which replaces an installed copy and
// enables it.
func (Harness) Install(ctx context.Context, dir string, is integrations.Settings, prior json.RawMessage) ([]string, json.RawMessage, error) {
	codex, err := find(ctx)
	if err != nil {
		return nil, nil, err
	}
	if _, err := run(ctx, codex, "plugin", "marketplace", "add", dir); err != nil {
		return nil, nil, err
	}
	if _, err := run(ctx, codex, "plugin", "add", is.(Settings).pluginID()); err != nil {
		return nil, nil, err
	}
	return []string{installedNote}, prior, nil
}

// Update installs the plugin's new files over Codex's copy, which sessions load it from. It fails for a
// plugin the user disabled, which stays as it is: installing it would enable it, and Codex has no command
// to disable one. When the user removed the plugin, it removes the marketplace left behind.
func (Harness) Update(ctx context.Context, _ string, is integrations.Settings) error {
	s := is.(Settings)
	codex, err := find(ctx)
	if err != nil {
		return err
	}
	p, err := installed(ctx, codex, s)
	if err != nil {
		return err
	}
	if p == nil {
		// Nothing else removes the marketplace once the setup is forgotten, and when its files go too, Codex
		// refuses to list any plugin. It fails when the user removed the marketplace as well.
		_, _ = run(ctx, codex, "plugin", "marketplace", "remove", s.Plugin)
		return integrations.ErrNotInstalled
	}
	if !p.Enabled {
		return fmt.Errorf("the plugin is disabled in Codex, and updating it would enable it: run `%s setup %s` to do both", cmdline.For(s.Socket, s.Exec), Harness{}.Name())
	}
	_, err = run(ctx, codex, "plugin", "add", s.pluginID())
	return err
}

// Uninstall removes the plugin and its marketplace from Codex. A step that fails doesn't stop the other.
func (Harness) Uninstall(ctx context.Context, is integrations.Settings, _ json.RawMessage) error {
	s := is.(Settings)
	codex, err := find(ctx)
	if err != nil {
		return err
	}
	_, err = run(ctx, codex, "plugin", "remove", s.pluginID())
	_, merr := run(ctx, codex, "plugin", "marketplace", "remove", s.Plugin)
	return errors.Join(err, merr)
}

// probeTimeout bounds asking a codex whether it has the queue command.
const probeTimeout = 20 * time.Second

// find returns the absolute path of the first codex that can wake a session, of the one on PATH and the
// desktop app's, so an old one on PATH doesn't hide the app's. Symlinks stay as they are: a package
// manager's link outlives the version it leads to.
func find(ctx context.Context) (string, error) {
	var old []string
	for _, name := range append([]string{"codex"}, appCopies...) {
		path, err := exec.LookPath(name)
		if err != nil {
			continue
		}
		err = hasQueue(ctx, path)
		if err == nil {
			return path, nil
		}
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		old = append(old, fmt.Sprintf("%s: %v", path, err))
	}
	if old == nil {
		return "", ErrNoCodex
	}
	return "", fmt.Errorf("%w (%s)", ErrOldCodex, strings.Join(old, "; "))
}

// hasQueue returns why the codex at path has no queue command, or nil when it has it. The exit status
// doesn't tell: a codex without it answers with its general help, and may exit with 0.
func hasQueue(ctx context.Context, path string) error {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	out, err := run(ctx, path, "queue", "--help")
	if bytes.Contains(out, []byte("--thread")) {
		return nil
	}
	if err != nil {
		return err
	}
	return errors.New("no queue command")
}

// run runs the codex at path with args and returns what it printed on stdout. It never reads stdin.
func run(ctx context.Context, path string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, path, args...)
	// Without it, a child of codex still holding its output would hold the command past ctx's deadline.
	cmd.WaitDelay = time.Second
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		err = fmt.Errorf("codex %s: %w", strings.Join(args, " "), err)
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			err = fmt.Errorf("%w: %s", err, msg)
		}
		return stdout.Bytes(), err
	}
	return stdout.Bytes(), nil
}
