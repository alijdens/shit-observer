package claudecode

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// fakeClaude puts on PATH a claude that logs each call, as the directory it ran in and its arguments, and
// answers `plugin list --json` with list.
func fakeClaude(t *testing.T, list string) (calls func() []string) {
	t.Helper()
	bin := t.TempDir()
	log := filepath.Join(bin, "calls")
	script := `#!/bin/sh
echo "$(pwd): $*" >> "` + log + `"
case "$*" in
"plugin list --json") echo '` + list + `' ;;
esac
`
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	return func() []string {
		b, err := os.ReadFile(log)
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Remove(log); err != nil {
			t.Fatal(err)
		}
		return strings.Split(strings.TrimSpace(string(b)), "\n")
	}
}

// newSettings are the settings of a setup with in, which must be valid.
func newSettings(in integrations.Inputs) Settings {
	s, err := Harness{}.NewSettings(in)
	if err != nil {
		panic(err)
	}
	return s.(Settings)
}

// defaultSettings are the default daemon's, at the default scope.
var defaultSettings = newSettings(integrations.Inputs{Executable: "/usr/bin/shit", Project: "/project"})

// devInputs are the dev daemon's, set up at the local scope in /project.
var devInputs = integrations.Inputs{
	Socket:     "/home/me/.local/share/shit-dev/daemon.sock",
	DataDir:    "/home/me/.local/share/shit-dev",
	Executable: "/home/me/shit/bin/shit",
	Scope:      ScopeLocal,
	Project:    "/project",
}

var devSettings = Settings{
	Scope:       ScopeLocal,
	Project:     "/project",
	Marketplace: "shit-dev",
	Exec:        "/home/me/shit/bin/shit",
	Socket:      "/home/me/.local/share/shit-dev/daemon.sock",
}

// TestNewSettings builds the default daemon's settings, at the user scope with shit from PATH, and the dev
// daemon's, named after its data dir and running its executable.
func TestNewSettings(t *testing.T) {
	if want := (Settings{Scope: ScopeUser, Marketplace: "shit", Exec: "shit"}); defaultSettings != want {
		t.Errorf("the default daemon's settings = %+v, want %+v", defaultSettings, want)
	}
	if got := newSettings(devInputs); got != devSettings {
		t.Errorf("the dev daemon's settings = %+v, want %+v", got, devSettings)
	}
}

func TestNewSettingsKeepTheDirectoryForProjectScopes(t *testing.T) {
	for scope, project := range map[string]string{ScopeUser: "", ScopeProject: "/p", ScopeLocal: "/p"} {
		s := newSettings(integrations.Inputs{Scope: scope, Project: "/p"})
		if s.Scope != scope || s.Project != project {
			t.Errorf("%s scope: settings = %+v, want project %q", scope, s, project)
		}
	}
}

// TestFilesNameThePluginAfterItsMarketplace writes the files for the dev daemon's settings: everything
// that names the plugin names it shit-dev, and what it runs is the dev daemon's shit, reaching it.
func TestFilesNameThePluginAfterItsMarketplace(t *testing.T) {
	files, err := (Harness{}).Files("1.2.3", devSettings)
	if err != nil {
		t.Fatal(err)
	}
	var market struct {
		Name    string `json:"name"`
		Plugins []struct {
			Name string `json:"name"`
		} `json:"plugins"`
	}
	if err := json.Unmarshal(files[".claude-plugin/marketplace.json"], &market); err != nil {
		t.Fatal(err)
	}
	if market.Name != "shit-dev" || len(market.Plugins) != 1 || market.Plugins[0].Name != "shit-dev" {
		t.Errorf("marketplace.json = %s, want the marketplace and its plugin named shit-dev", files[".claude-plugin/marketplace.json"])
	}
	var manifest struct{ Name, Version string }
	if err := json.Unmarshal(files["plugin/.claude-plugin/plugin.json"], &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.Name != "shit-dev" || manifest.Version != "1.2.3" {
		t.Errorf("plugin.json = %+v, want shit-dev at 1.2.3", manifest)
	}
	for name, want := range map[string]string{
		"plugin/hooks/register.tsx": `atom({ plugin: 'shit-dev', key: 'pairingRequests' }`,
		"plugin/types/index.d.ts":   `'shit-dev': { pairingRequests: PairingRow[] }`,
		"plugin/hooks/daemon.ts": `export const SHIT: string = "/home/me/shit/bin/shit"
export const SHIT_ENV: Record<string, string> = {"SHIT_DAEMON":"/home/me/.local/share/shit-dev/daemon.sock","SHIT_HARNESS":"claude-code"}`,
	} {
		if !strings.Contains(string(files[name]), want) {
			t.Errorf("%s = %s\nwant it to have %s", name, files[name], want)
		}
	}
	var mcp struct {
		MCPServers map[string]struct {
			Command string
			Args    []string
			Env     map[string]string
		} `json:"mcpServers"`
	}
	if err := json.Unmarshal(files["plugin/.mcp.json"], &mcp); err != nil {
		t.Fatal(err)
	}
	server := mcp.MCPServers["shit"]
	wantArgs := []string{"mcp", "--dir", "${CLAUDE_PROJECT_DIR}", "--plugin-version", "1.2.3", "--harness", "claude-code", "--agent-name", "Claude"}
	if server.Command != devSettings.Exec || !slices.Equal(server.Args, wantArgs) || !maps.Equal(server.Env, map[string]string{"SHIT_DAEMON": devSettings.Socket, "SHIT_HARNESS": "claude-code"}) {
		t.Errorf(".mcp.json = %s, want the dev shit reaching the dev daemon", files["plugin/.mcp.json"])
	}
	var hooks struct {
		Hooks map[string][]struct {
			Matcher string
			Hooks   []struct {
				Type, Command string
				Args          []string
			}
		}
	}
	if err := json.Unmarshal(files["plugin/hooks/hooks.json"], &hooks); err != nil {
		t.Fatal(err)
	}
	// Claude Code names a plugin's MCP tools mcp__plugin_<plugin>_<server>__<tool>.
	for event, want := range map[string]struct{ matcher, hook string }{
		"Stop":        {"", "stop"},
		"PostToolUse": {"mcp__plugin_shit-dev_shit__share_doc", "post-share"},
		"SessionEnd":  {"", "session-end"},
	} {
		got := hooks.Hooks[event]
		wantArgs = []string{"SHIT_DAEMON=" + devSettings.Socket, "SHIT_HARNESS=claude-code", devSettings.Exec, "hook", "claude-code", want.hook}
		if len(got) != 1 || got[0].Matcher != want.matcher || len(got[0].Hooks) != 1 || got[0].Hooks[0].Command != "env" || !slices.Equal(got[0].Hooks[0].Args, wantArgs) {
			t.Errorf("hooks.json = %s, want a %s hook matching %q running the dev shit's %s hook reaching the dev daemon", files["plugin/hooks/hooks.json"], event, want.matcher, want.hook)
		}
	}
}

// TestFilesForTheDefaultDaemon writes the files for the default settings: the plugin runs shit from
// PATH, with SHIT_DAEMON set empty, and the mod's module is the repo's, which the mod's tests run.
func TestFilesForTheDefaultDaemon(t *testing.T) {
	got, err := (Harness{}).Files("1.2.3", defaultSettings)
	if err != nil {
		t.Fatal(err)
	}
	want := `{
  "mcpServers": {
    "shit": {
      "command": "shit",
      "args": [
        "mcp",
        "--dir",
        "${CLAUDE_PROJECT_DIR}",
        "--plugin-version",
        "1.2.3",
        "--harness",
        "claude-code",
        "--agent-name",
        "Claude"
      ],
      "env": {
        "SHIT_DAEMON": "",
        "SHIT_HARNESS": "claude-code"
      }
    }
  }
}
`
	if mcp := string(got["plugin/.mcp.json"]); mcp != want {
		t.Errorf(".mcp.json = %s\nwant %s", mcp, want)
	}
	// The repo's, which the plugin's validation and the mod's tests read.
	for _, name := range []string{"plugin/hooks/daemon.ts", "plugin/hooks/hooks.json"} {
		repo, err := files.ReadFile("marketplace/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if string(got[name]) != string(repo) {
			t.Errorf("%s = %s\nwant the repo's %s", name, got[name], repo)
		}
	}
}

// TestFilesCarryTheSharedSkill writes the generic review-loop skill under its own name, which Claude Code
// namespaces by the plugin, with the commands that reach the plugin's daemon.
func TestFilesCarryTheSharedSkill(t *testing.T) {
	for _, tt := range []struct {
		s    Settings
		wait string
	}{
		{defaultSettings, "`shit wait <review>`"},
		{devSettings, "`SHIT_DAEMON=/home/me/.local/share/shit-dev/daemon.sock /home/me/shit/bin/shit wait <review>`"},
	} {
		files, err := (Harness{}).Files("1.2.3", tt.s)
		if err != nil {
			t.Fatal(err)
		}
		got := string(files["plugin/skills/review-loop/SKILL.md"])
		if !strings.HasPrefix(got, "---\nname: review-loop\n") || !strings.Contains(got, tt.wait) {
			t.Errorf("skills/review-loop/SKILL.md for %s = %s\nwant the shared skill under its own name, saying %s", tt.s.Marketplace, got, tt.wait)
		}
	}
}

// TestClaudeRunsAtTheSetupsScope installs, checks and updates the plugin at each scope: the project and
// local scopes run claude in the setup's directory.
func TestClaudeRunsAtTheSetupsScope(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	for _, scope := range []string{ScopeUser, ScopeProject, ScopeLocal} {
		t.Run(scope, func(t *testing.T) {
			project := t.TempDir()
			s := Settings{Scope: scope, Marketplace: "shit-dev", Exec: "shit"}
			if scope != ScopeUser {
				s.Project = project
			}
			calls := fakeClaude(t, `[{"id":"shit-dev@shit-dev","version":"1","scope":"`+scope+`","enabled":true}]`)
			in := project
			if scope == ScopeUser {
				in = wd
			}
			if notes, undo, err := (Harness{}).Install(ctx, "/files", s, nil); err != nil || notes != nil || undo != nil {
				t.Fatalf("Install = %q, %s, %v; want no notes, nothing to undo", notes, undo, err)
			}
			want := []string{
				in + ": plugin marketplace add /files --scope " + scope,
				in + ": plugin install shit-dev@shit-dev --scope " + scope,
				in + ": plugin update shit-dev@shit-dev --scope " + scope,
			}
			if got := calls(); !slices.Equal(got, want) {
				t.Errorf("Install's calls = %q, want %q", got, want)
			}
			if ok, err := (Harness{}).Current(ctx, "1", s); !ok || err != nil {
				t.Errorf("Current = %v, %v; want true", ok, err)
			}
			if got, want := calls(), []string{in + ": plugin list --json"}; !slices.Equal(got, want) {
				t.Errorf("Current's calls = %q, want %q", got, want)
			}
			if err := (Harness{}).Update(ctx, "/files", s); err != nil {
				t.Fatal(err)
			}
			if got, want := calls(), []string{in + ": plugin update shit-dev@shit-dev --scope " + scope}; !slices.Equal(got, want) {
				t.Errorf("Update's calls = %q, want %q", got, want)
			}
		})
	}
}

// TestAnotherDaemonDisablesTheDefaultPlugin installs another daemon's plugin: in a project, with the default
// daemon's plugin enabled there, it disables that one at its scope, says so and records it to undo;
// otherwise it leaves it, and what an earlier install recorded.
func TestAnotherDaemonDisablesTheDefaultPlugin(t *testing.T) {
	const (
		dev            = `{"id":"shit-dev@shit-dev","version":"1","scope":"local","enabled":true}`
		defaultEnabled = `{"id":"shit@shit","version":"1","scope":"user","enabled":true}`
	)
	ctx := context.Background()
	project := t.TempDir()
	inProject := devSettings
	inProject.Project = project
	atUserScope := devSettings
	atUserScope.Scope, atUserScope.Project = ScopeUser, ""
	namedShit := inProject
	namedShit.Marketplace = "shit"
	for _, tc := range []struct {
		name    string
		s       Settings
		list    string
		disable bool
	}{
		{"in a project", inProject, "[" + dev + "," + defaultEnabled + "]", true},
		{"default disabled already", inProject, "[" + dev + `,{"id":"shit@shit","version":"1","scope":"user","enabled":false}]`, false},
		{"the default daemon", defaultSettings, "[" + defaultEnabled + "]", false},
		{"at the user scope", atUserScope, "[" + defaultEnabled + "]", false},
		{"named as the default", namedShit, "[" + defaultEnabled + "]", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := fakeClaude(t, tc.list)
			prior := json.RawMessage(`{"disabled_default":true}`)
			notes, undo, err := (Harness{}).Install(ctx, "/files", tc.s, prior)
			if err != nil {
				t.Fatal(err)
			}
			disable := project + ": plugin disable shit@shit --scope local"
			disabled := slices.Contains(calls(), disable)
			if disabled != tc.disable || (len(notes) == 1) != tc.disable {
				t.Errorf("Install disabled the default plugin: %v, with notes %q; want %v", disabled, notes, tc.disable)
			}
			if string(undo) != string(prior) {
				t.Errorf("Install's undo = %s, want %s", undo, prior)
			}
			if _, undo, err := (Harness{}).Install(ctx, "/files", tc.s, nil); err != nil || tc.disable != (string(undo) == string(prior)) {
				t.Errorf("Install without an earlier undo = %s, %v; want %s: %v", undo, err, prior, tc.disable)
			}
			calls()
			if tc.disable && !strings.HasPrefix(notes[0], "Disabled the default plugin, shit@shit, at the local scope in "+project) {
				t.Errorf("notes = %q, want it to say it disabled shit@shit", notes)
			}
			if tc.s == inProject {
				// Current until the default plugin is enabled there again.
				if ok, err := (Harness{}).Current(ctx, "1", tc.s); ok == tc.disable || err != nil {
					t.Errorf("Current = %v, %v; want %v", ok, err, !tc.disable)
				}
			}
		})
	}
}

// TestHungClaudeEndsAtTheDeadline runs a claude that never exits, nor the child it leaves holding its
// output: the update gives up at its context's deadline.
func TestHungClaudeEndsAtTheDeadline(t *testing.T) {
	bin := t.TempDir()
	pid := filepath.Join(bin, "pid")
	script := "#!/bin/sh\nsleep 30 &\necho $! > " + pid + "\nwait\n"
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	t.Cleanup(func() {
		if b, err := os.ReadFile(pid); err == nil {
			exec.Command("kill", strings.TrimSpace(string(b))).Run()
		}
	})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- (Harness{}).Update(ctx, t.TempDir(), defaultSettings) }()
	select {
	case err := <-done:
		if err == nil {
			t.Error("Update = nil, want it to fail")
		}
	case <-time.After(10 * time.Second):
		t.Fatal("Update still running")
	}
}

// TestCurrentAtAnotherScope lists the plugin installed at another scope than the setup's, or another
// daemon's plugin: neither is the setup's.
func TestCurrentAtAnotherScope(t *testing.T) {
	fakeClaude(t, `[{"id":"shit-dev@shit-dev","version":"1","scope":"user","enabled":true},{"id":"shit@shit","version":"1","scope":"local","enabled":true}]`)
	s := devSettings
	s.Project = t.TempDir()
	if ok, err := (Harness{}).Current(context.Background(), "1", s); ok || err != nil {
		t.Errorf("Current = %v, %v; want false", ok, err)
	}
}

// TestUpdateInAProjectThatIsGone updates a local-scope setup whose project was deleted: it isn't installed
// any more, and claude isn't run.
func TestUpdateInAProjectThatIsGone(t *testing.T) {
	calls := fakeClaude(t, `[]`)
	s := devSettings
	s.Project = filepath.Join(t.TempDir(), "gone")
	if err := (Harness{}).Update(context.Background(), "/files", s); !errors.Is(err, integrations.ErrNotInstalled) {
		t.Errorf("Update = %v, want ErrNotInstalled", err)
	}
	if got := calls(); len(got) != 0 {
		t.Errorf("claude ran: %q", got)
	}
}

// TestUpdateOfAPluginNoLongerInstalled runs a claude whose update fails as Claude Code's does once the
// user uninstalled the plugin, or removed its marketplace.
func TestUpdateOfAPluginNoLongerInstalled(t *testing.T) {
	for _, tc := range []struct {
		name, failure, list string
		notInstalled        bool
	}{
		{"uninstalled", "not_installed", "[]", true},
		{"marketplace removed", "not_found", "[]", true},
		{"still installed", "network", `[{"id":"shit@shit","version":"1","scope":"user","enabled":true}]`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			bin := t.TempDir()
			script := `#!/bin/sh
case "$*" in
"plugin update shit@shit --scope user") echo 'update failed: ` + tc.failure + `' >&2; exit 1 ;;
"plugin list --json") echo '` + tc.list + `' ;;
esac
`
			if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", bin+":/usr/bin:/bin")
			err := (Harness{}).Update(context.Background(), t.TempDir(), defaultSettings)
			if errors.Is(err, integrations.ErrNotInstalled) != tc.notInstalled || err == nil {
				t.Errorf("Update = %v, want an error that is ErrNotInstalled: %v", err, tc.notInstalled)
			}
		})
	}
}

// TestUninstall uninstalls the plugin and removes its marketplace at the setup's scope, in its project for
// the project and local scopes, and enables the default plugin again only where the setup recorded it
// disabled it.
func TestUninstall(t *testing.T) {
	wd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	project := t.TempDir()
	inProject := devSettings
	inProject.Project = project
	atProjectScope := newSettings(integrations.Inputs{Scope: ScopeProject, Project: project})
	for _, tc := range []struct {
		name string
		s    Settings
		undo string
		want []string
	}{
		{"user scope", defaultSettings, "", []string{
			wd + ": plugin uninstall shit@shit --scope user",
			wd + ": plugin marketplace remove shit --scope user",
		}},
		{"project scope", atProjectScope, "", []string{
			project + ": plugin uninstall shit@shit --scope project",
			project + ": plugin marketplace remove shit --scope project",
		}},
		{"disabled the default", inProject, `{"disabled_default":true}`, []string{
			project + ": plugin uninstall shit-dev@shit-dev --scope local",
			project + ": plugin marketplace remove shit-dev --scope local",
			project + ": plugin enable shit@shit --scope local",
		}},
		{"recorded before it said", inProject, "", []string{
			project + ": plugin uninstall shit-dev@shit-dev --scope local",
			project + ": plugin marketplace remove shit-dev --scope local",
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := fakeClaude(t, "[]")
			var undo json.RawMessage
			if tc.undo != "" {
				undo = json.RawMessage(tc.undo)
			}
			if err := (Harness{}).Uninstall(context.Background(), tc.s, undo); err != nil {
				t.Fatal(err)
			}
			if got := calls(); !slices.Equal(got, tc.want) {
				t.Errorf("calls = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestUninstallFailures can't undo a setup without claude or its project, and goes on past a step that
// fails, saying which.
func TestUninstallFailures(t *testing.T) {
	ctx := context.Background()
	t.Run("no claude", func(t *testing.T) {
		t.Setenv("PATH", t.TempDir())
		if err := (Harness{}).Uninstall(ctx, defaultSettings, nil); !errors.Is(err, ErrNoClaude) {
			t.Errorf("Uninstall = %v, want ErrNoClaude", err)
		}
	})
	t.Run("project gone", func(t *testing.T) {
		calls := fakeClaude(t, "[]")
		s := devSettings
		s.Project = filepath.Join(t.TempDir(), "gone")
		if err := (Harness{}).Uninstall(ctx, s, nil); err == nil || err.Error() != "the project "+s.Project+" is gone" {
			t.Errorf("Uninstall = %v, want it to say the project is gone", err)
		}
		if got := calls(); len(got) != 0 {
			t.Errorf("claude ran: %q", got)
		}
	})
	t.Run("a step fails", func(t *testing.T) {
		bin := t.TempDir()
		log := filepath.Join(bin, "calls")
		script := "#!/bin/sh\necho \"$*\" >> " + log + "\ncase \"$*\" in\n\"plugin uninstall \"*) echo 'not installed' >&2; exit 1 ;;\nesac\n"
		if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(script), 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", bin+":/usr/bin:/bin")
		err := (Harness{}).Uninstall(ctx, defaultSettings, nil)
		if err == nil || !strings.Contains(err.Error(), "claude plugin uninstall shit@shit --scope user") || !strings.Contains(err.Error(), "not installed") {
			t.Errorf("Uninstall = %v, want the uninstall's failure", err)
		}
		if b, _ := os.ReadFile(log); !strings.Contains(string(b), "plugin marketplace remove shit --scope user") {
			t.Errorf("calls = %q, want the marketplace removed after the failure", b)
		}
	})
}
