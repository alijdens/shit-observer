package codex

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// fake is a codex that logs each call's arguments, but for the probe's `queue --help`. The file at failing
// holds the call that fails.
type fake struct{ path, log, failing string }

// newFake writes a codex in a directory of its own. It answers `plugin list --json` with list as the
// installed plugins, and `queue --help` as a codex with the queue command, or as one without it.
func newFake(t *testing.T, list string, queue bool) fake {
	t.Helper()
	dir := t.TempDir()
	f := fake{path: filepath.Join(dir, "codex"), log: filepath.Join(dir, "calls"), failing: filepath.Join(dir, "failing")}
	help := "Usage: codex [OPTIONS] [PROMPT]"
	if queue {
		help = "Usage: codex queue [OPTIONS] --thread <THREAD> --message <TEXT>"
	}
	script := `#!/bin/sh
if [ "$*" = "queue --help" ]; then echo '` + help + `'; exit 0; fi
echo "$*" >> "` + f.log + `"
echo 'WARNING: some warning' >&2
if [ -f "` + f.failing + `" ] && read -r failing < "` + f.failing + `" && [ "$*" = "$failing" ]; then echo "refused: $*" >&2; exit 1; fi
if [ "$*" = "plugin list --json" ]; then echo '{"installed":` + list + `,"available":[]}'; fi
`
	if err := os.WriteFile(f.path, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	return f
}

// fail makes call, a call's arguments, fail with "refused: <call>" on stderr, and no other.
func (f fake) fail(t *testing.T, call string) {
	t.Helper()
	if err := os.WriteFile(f.failing, []byte(call+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
}

// calls returns the calls since the last time it was asked.
func (f fake) calls(t *testing.T) []string {
	t.Helper()
	b, err := os.ReadFile(f.log)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(f.log); err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

// use makes onPath the codex on PATH and app the desktop app's, each absent when nil.
func use(t *testing.T, onPath, app *fake) {
	t.Helper()
	path := "/usr/bin:/bin"
	if onPath != nil {
		path = filepath.Dir(onPath.path) + ":" + path
	} else {
		path = t.TempDir()
	}
	t.Setenv("PATH", path)
	saved := appCopies
	t.Cleanup(func() { appCopies = saved })
	appCopies = []string{filepath.Join(t.TempDir(), "codex")}
	if app != nil {
		appCopies = append(appCopies, app.path)
	}
}

// onPath puts a current codex on PATH that lists list as the installed plugins.
func onPath(t *testing.T, list string) fake {
	t.Helper()
	f := newFake(t, list, true)
	use(t, &f, nil)
	return f
}

var defaultSettings = Settings{Scope: ScopeUser, Plugin: "shit", Exec: "shit"}

var devSettings = Settings{Scope: ScopeUser, Plugin: "shit-dev", Exec: "/home/me/src/shit/bin/shit", Socket: "/home/me/.local/share/shit-dev/daemon.sock"}

func TestNewSettings(t *testing.T) {
	for _, tt := range []struct {
		in   integrations.Inputs
		want Settings
	}{
		{integrations.Inputs{Executable: "/usr/bin/shit", Project: "/project"}, defaultSettings},
		{integrations.Inputs{Socket: devSettings.Socket, DataDir: "/home/me/.local/share/shit-dev", Executable: devSettings.Exec, Scope: ScopeUser}, devSettings},
	} {
		if got, err := (Harness{}).NewSettings(tt.in); err != nil || got != integrations.Settings(tt.want) {
			t.Errorf("NewSettings(%+v) = %+v, %v, want %+v", tt.in, got, err, tt.want)
		}
	}
	if _, err := (Harness{}).NewSettings(integrations.Inputs{Scope: "project"}); err == nil || !strings.Contains(err.Error(), "its scopes are user") {
		t.Errorf("NewSettings at the project scope = %v, want a refusal listing the user scope", err)
	}
}

func files(t *testing.T, s Settings) map[string][]byte {
	t.Helper()
	f, err := Harness{}.Files("1.2.3", s)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func decode(t *testing.T, b []byte, v any) {
	t.Helper()
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("%v in %q", err, b)
	}
}

// The marketplace, its one plugin, the MCP server and the skill are named after the daemon's plugin name,
// so two daemons' don't clash, and the plugin has nothing else, hooks above all.
func TestFilesAreNamedAfterThePlugin(t *testing.T) {
	onPath(t, "[]")
	for _, s := range []Settings{defaultSettings, devSettings} {
		f := files(t, s)
		var paths []string
		for p := range f {
			paths = append(paths, p)
		}
		slices.Sort(paths)
		if want := []string{".agents/plugins/marketplace.json", s.Plugin + "/.codex-plugin/plugin.json", s.Plugin + "/.mcp.json", s.Plugin + "/skills/" + s.Plugin + "/SKILL.md"}; !slices.Equal(paths, want) {
			t.Errorf("files = %q, want %q", paths, want)
		}
		var market struct {
			Name    string
			Plugins []struct {
				Name   string
				Source struct{ Source, Path string }
			}
		}
		decode(t, f[".agents/plugins/marketplace.json"], &market)
		if market.Name != s.Plugin || len(market.Plugins) != 1 || market.Plugins[0].Name != s.Plugin ||
			market.Plugins[0].Source.Source != "local" || market.Plugins[0].Source.Path != "./"+s.Plugin {
			t.Errorf("marketplace.json = %+v, want %s with its local plugin", market, s.Plugin)
		}
		var manifest map[string]string
		decode(t, f[s.Plugin+"/.codex-plugin/plugin.json"], &manifest)
		if manifest["name"] != s.Plugin || manifest["version"] != "1.2.3" || manifest["skills"] != "./skills/" || manifest["mcpServers"] != "./.mcp.json" {
			t.Errorf("plugin.json = %v, want %s at 1.2.3 with its skills and MCP config", manifest, s.Plugin)
		}
	}
	command := "SHIT_DAEMON=" + devSettings.Socket + " " + devSettings.Exec
	if got, want := files(t, devSettings)["shit-dev/skills/shit-dev/SKILL.md"], integrations.ReviewLoopSkill("shit-dev", command); string(got) != string(want) {
		t.Errorf("SKILL.md = %q, want the shared skill named shit-dev, running %s", got, command)
	}
}

// The MCP server runs the daemon's shit, labels reviews with Codex's session and wakes it with the codex
// found, and gets the environment and the time a wait needs.
func TestFilesMCPConfig(t *testing.T) {
	codex := onPath(t, "[]")
	for _, s := range []Settings{defaultSettings, devSettings} {
		var mcp struct {
			MCPServers map[string]struct {
				Command     string
				Args        []string
				Env         map[string]string
				EnvVars     []string `json:"env_vars"`
				ToolTimeout int      `json:"tool_timeout_sec"`
			}
		}
		decode(t, files(t, s)[s.Plugin+"/.mcp.json"], &mcp)
		server, ok := mcp.MCPServers[s.Plugin]
		if !ok || len(mcp.MCPServers) != 1 {
			t.Fatalf(".mcp.json has servers %v, want only %s", mcp.MCPServers, s.Plugin)
		}
		want := []string{"mcp", "--harness", "codex", "--agent-name", "Codex", "--plugin-version", "1.2.3", "--session-meta", "sessionId",
			"--wake-command", `["` + codex.path + `","queue","--thread","{session}","--message","{notice}"]`}
		if server.Command != s.Exec || !slices.Equal(server.Args, want) {
			t.Errorf("the server runs %s %q, want %s %q", server.Command, server.Args, s.Exec, want)
		}
		if env := server.Env; len(env) != 2 || env["SHIT_DAEMON"] != s.Socket || env["SHIT_HARNESS"] != "codex" {
			t.Errorf("the server's environment = %v, want SHIT_DAEMON=%q and SHIT_HARNESS=codex", env, s.Socket)
		}
		if want := []string{"CODEX_HOME", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"}; !slices.Equal(server.EnvVars, want) {
			t.Errorf("env_vars = %q, want %q", server.EnvVars, want)
		}
		if server.ToolTimeout != 86400 {
			t.Errorf("tool_timeout_sec = %d, want a day", server.ToolTimeout)
		}
	}
}

// The codex used is the first with the queue command, of PATH's and the app's, by the path it was found at.
func TestFind(t *testing.T) {
	current, app, old := newFake(t, "[]", true), newFake(t, "[]", true), newFake(t, "[]", false)
	link := fake{path: filepath.Join(t.TempDir(), "codex")}
	if err := os.Symlink(current.path, link.path); err != nil {
		t.Fatal(err)
	}
	broken := newFake(t, "[]", true)
	if err := os.WriteFile(broken.path, []byte("#!/bin/sh\necho 'node: not found' >&2\nexit 127\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		name        string
		onPath, app *fake
		want        string
		err         error
		says        string
	}{
		{name: "PATH's before the app's", onPath: &current, app: &app, want: current.path},
		{name: "the app's past an old one on PATH", onPath: &old, app: &app, want: app.path},
		{name: "the app's alone", app: &app, want: app.path},
		{name: "a symlink stays unresolved", onPath: &link, want: link.path},
		{name: "none", err: ErrNoCodex, says: "install Codex"},
		{name: "only old ones", onPath: &old, err: ErrOldCodex, says: "update Codex (" + old.path + ": no queue command)"},
		{name: "one that fails to run", onPath: &broken, err: ErrOldCodex, says: "node: not found"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			use(t, tt.onPath, tt.app)
			got, err := find(context.Background())
			if got != tt.want || !errors.Is(err, tt.err) {
				t.Fatalf("find = %q, %v, want %q, %v", got, err, tt.want, tt.err)
			}
			if err != nil && !strings.Contains(err.Error(), tt.says) {
				t.Errorf("find failed with %q, want it to say %q", err, tt.says)
			}
		})
	}
}

func TestInstall(t *testing.T) {
	codex := onPath(t, "[]")
	notes, undo, err := Harness{}.Install(context.Background(), "/data/codex/shit", defaultSettings, json.RawMessage(`{"kept":true}`))
	if err != nil {
		t.Fatal(err)
	}
	if got, want := codex.calls(t), []string{"plugin marketplace add /data/codex/shit", "plugin add shit@shit"}; !slices.Equal(got, want) {
		t.Errorf("codex ran %q, want %q", got, want)
	}
	if len(notes) != 1 || !strings.Contains(notes[0], "sessions started from now on") || !strings.Contains(notes[0], "asks you before the agent's first share") {
		t.Errorf("notes = %q, want which sessions have S.H.I.T. and that Codex asks before the first share", notes)
	}
	if string(undo) != `{"kept":true}` {
		t.Errorf("undo = %s, want the earlier one", undo)
	}
	for _, call := range []string{"plugin marketplace add /data/codex/shit", "plugin add shit@shit"} {
		codex.fail(t, call)
		if _, _, err := (Harness{}).Install(context.Background(), "/data/codex/shit", defaultSettings, nil); err == nil || !strings.Contains(err.Error(), "refused: "+call) {
			t.Errorf("Install when `codex %s` fails = %v, want its error", call, err)
		}
	}
}

// The setup is current when Codex lists the plugin by its id, enabled, at the version, and its copy names
// the codex found now.
func TestCurrent(t *testing.T) {
	const enabled = `[{"pluginId":"other@other","version":"1.2.3","enabled":true},{"pluginId":"shit@shit","version":"1.2.3","enabled":true}]`
	for _, tt := range []struct {
		name, list string
		// copied is the codex the installed copy names, "" for the one on PATH and "none" for no copy.
		copied string
		want   bool
	}{
		{"installed", enabled, "", true},
		{"disabled", `[{"pluginId":"shit@shit","version":"1.2.3","enabled":false}]`, "", false},
		{"another version", `[{"pluginId":"shit@shit","version":"1.2.2","enabled":true}]`, "", false},
		{"another daemon's", `[{"pluginId":"shit-dev@shit-dev","version":"1.2.3","enabled":true}]`, "", false},
		{"none", `[]`, "", false},
		{"a codex that moved", enabled, "/old/codex", false},
		{"no copy", enabled, "none", false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			codex := onPath(t, tt.list)
			home := t.TempDir()
			t.Setenv("CODEX_HOME", home)
			if tt.copied != "none" {
				named := tt.copied
				if named == "" {
					named = codex.path
				}
				config, err := mcpConfig("1.2.3", defaultSettings, named)
				if err != nil {
					t.Fatal(err)
				}
				dir := filepath.Join(home, "plugins/cache/shit/shit/1.2.3")
				if err := os.MkdirAll(dir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(dir, ".mcp.json"), config, 0o600); err != nil {
					t.Fatal(err)
				}
			}
			if got, err := (Harness{}).Current(context.Background(), "1.2.3", defaultSettings); err != nil || got != tt.want {
				t.Errorf("Current = %v, %v, want %v", got, err, tt.want)
			}
		})
	}
}

// A refresh installs the new files over Codex's copy, leaves a plugin the user disabled as it is, saying
// how to update it, and finds out when the user removed it, which leaves the marketplace to remove unless
// they removed that too.
func TestUpdate(t *testing.T) {
	update := func() error { return Harness{}.Update(context.Background(), "/data/codex/shit", defaultSettings) }
	codex := onPath(t, `[{"pluginId":"shit@shit","version":"1.2.2","enabled":true}]`)
	if err := update(); err != nil {
		t.Fatal(err)
	}
	if got, want := codex.calls(t), []string{"plugin list --json", "plugin add shit@shit"}; !slices.Equal(got, want) {
		t.Errorf("codex ran %q, want %q", got, want)
	}
	codex = onPath(t, `[{"pluginId":"shit@shit","version":"1.2.2","enabled":false}]`)
	if err := update(); err == nil || errors.Is(err, integrations.ErrNotInstalled) || !strings.Contains(err.Error(), "run `shit setup codex`") {
		t.Errorf("Update of a disabled plugin = %v, want it to say to run setup", err)
	}
	if got, want := codex.calls(t), []string{"plugin list --json"}; !slices.Equal(got, want) {
		t.Errorf("codex ran %q for a disabled plugin, want %q", got, want)
	}
	codex = onPath(t, `[]`)
	if err := update(); !errors.Is(err, integrations.ErrNotInstalled) {
		t.Errorf("Update of a removed plugin = %v, want ErrNotInstalled", err)
	}
	if got, want := codex.calls(t), []string{"plugin list --json", "plugin marketplace remove shit"}; !slices.Equal(got, want) {
		t.Errorf("codex ran %q for a removed plugin, want %q", got, want)
	}
	codex.fail(t, "plugin marketplace remove shit")
	if err := update(); !errors.Is(err, integrations.ErrNotInstalled) {
		t.Errorf("Update of a removed plugin and marketplace = %v, want ErrNotInstalled", err)
	}
}

func TestUninstall(t *testing.T) {
	codex := onPath(t, `[]`)
	if err := (Harness{}).Uninstall(context.Background(), devSettings, nil); err != nil {
		t.Fatal(err)
	}
	both := []string{"plugin remove shit-dev@shit-dev", "plugin marketplace remove shit-dev"}
	if got := codex.calls(t); !slices.Equal(got, both) {
		t.Errorf("codex ran %q, want %q", got, both)
	}
	for _, call := range both {
		codex.fail(t, call)
		if err := (Harness{}).Uninstall(context.Background(), devSettings, nil); err == nil || !strings.Contains(err.Error(), "refused: "+call) {
			t.Errorf("Uninstall when `codex %s` fails = %v, want its error", call, err)
		}
		if got := codex.calls(t); !slices.Equal(got, both) {
			t.Errorf("codex ran %q when `codex %s` fails, want %q", got, call, both)
		}
	}
	use(t, nil, nil)
	if err := (Harness{}).Uninstall(context.Background(), devSettings, nil); !errors.Is(err, ErrNoCodex) {
		t.Errorf("Uninstall without codex = %v, want ErrNoCodex", err)
	}
}
