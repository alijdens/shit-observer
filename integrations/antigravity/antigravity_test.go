package antigravity

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// fakeAgy puts on PATH an agy that logs each call's arguments, answers `plugin list --json` with list,
// and fails `plugin validate` when failValidate.
func fakeAgy(t *testing.T, list string, failValidate bool) (calls func() []string) {
	t.Helper()
	bin := t.TempDir()
	log := filepath.Join(bin, "calls")
	validate := ""
	if failValidate {
		validate = `"plugin validate "*) echo 'hooks.json: invalid' >&2; exit 1 ;;`
	}
	script := `#!/bin/sh
echo "$*" >> "` + log + `"
case "$*" in
"plugin list --json") echo '` + list + `' ;;
` + validate + `
esac
`
	if err := os.WriteFile(filepath.Join(bin, "agy"), []byte(script), 0o700); err != nil {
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

func newSettings(t *testing.T, in integrations.Inputs) Settings {
	t.Helper()
	s, err := Harness{}.NewSettings(in)
	if err != nil {
		t.Fatal(err)
	}
	return s.(Settings)
}

var defaultSettings = Settings{Scope: ScopeUser, Plugin: "shit", Exec: "shit"}

// devSettings are another daemon's, whose executable's path needs quoting in a shell.
var devSettings = Settings{Scope: ScopeUser, Plugin: "shit-dev", Exec: "/home/me/it's mine/bin/shit", Socket: "/home/me/.local/share/shit-dev/daemon.sock"}

// The default daemon's plugin is shit and runs shit from PATH; another daemon's is named after its data
// dir and runs its executable. The user scope is the only one.
func TestNewSettings(t *testing.T) {
	if got := newSettings(t, integrations.Inputs{Executable: "/usr/bin/shit", Project: "/project"}); got != defaultSettings {
		t.Errorf("the default daemon's settings = %+v, want %+v", got, defaultSettings)
	}
	dev := integrations.Inputs{Socket: devSettings.Socket, DataDir: "/home/me/.local/share/shit-dev", Executable: devSettings.Exec, Scope: ScopeUser}
	if got := newSettings(t, dev); got != devSettings {
		t.Errorf("another daemon's settings = %+v, want %+v", got, devSettings)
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

// The plugin is named after the daemon's plugin name, at the version it is written for, and its MCP
// server runs the daemon's shit with the harness's flags and environment, taking the project from the
// client's roots.
func TestFilesManifestAndMCPConfig(t *testing.T) {
	for _, s := range []Settings{defaultSettings, devSettings} {
		f := files(t, s)
		var manifest struct{ Name, Version string }
		if err := json.Unmarshal(f["plugin.json"], &manifest); err != nil {
			t.Fatal(err)
		}
		if manifest.Name != s.Plugin || manifest.Version != "1.2.3" {
			t.Errorf("plugin.json names %s at %s, want %s at 1.2.3", manifest.Name, manifest.Version, s.Plugin)
		}
		var mcp struct {
			MCPServers map[string]struct {
				Command string
				Args    []string
				Env     map[string]string
			}
		}
		if err := json.Unmarshal(f["mcp_config.json"], &mcp); err != nil {
			t.Fatal(err)
		}
		server, ok := mcp.MCPServers[s.Plugin]
		if !ok || len(mcp.MCPServers) != 1 {
			t.Fatalf("mcp_config.json has servers %v, want only %s", mcp.MCPServers, s.Plugin)
		}
		want := []string{"mcp", "--plugin-version", "1.2.3", "--harness", "antigravity", "--agent-name", "Antigravity",
			"--session-meta", "antigravity.google/conversation_id"}
		if server.Command != s.Exec || !slices.Equal(server.Args, want) {
			t.Errorf("the server runs %s %q, want %s %q", server.Command, server.Args, s.Exec, want)
		}
		if env := server.Env; len(env) != 2 || env["SHIT_DAEMON"] != s.Socket || env["SHIT_HARNESS"] != "antigravity" {
			t.Errorf("the server's environment = %v, want SHIT_DAEMON=%q and SHIT_HARNESS=antigravity", env, s.Socket)
		}
	}
}

// The skill is the shared one, named after the plugin: agy shares skill names between plugins. Its
// commands reach the plugin's daemon.
func TestFilesCarryTheSharedSkill(t *testing.T) {
	f := files(t, devSettings)
	wait := `SHIT_DAEMON=/home/me/.local/share/shit-dev/daemon.sock '/home/me/it'\''s mine/bin/shit' wait <review>`
	if got, want := f["skills/shit-dev/SKILL.md"], integrations.ReviewLoopSkill("shit-dev", strings.TrimSuffix(wait, " wait <review>")); string(got) != string(want) || !strings.Contains(string(got), "`"+wait+"`") {
		t.Errorf("skills/shit-dev/SKILL.md = %q, want the shared skill named shit-dev, saying %s", got, wait)
	}
}

// The Stop hook's command, which agy runs through sh -c with no environment of its own, runs the daemon's
// shit with the daemon's environment, however its path is written.
func TestFilesStopHookRunsShit(t *testing.T) {
	dir := t.TempDir()
	exe := filepath.Join(dir, "it's my shit")
	log := filepath.Join(dir, "ran")
	script := "#!/bin/sh\n{ echo \"$SHIT_DAEMON|$SHIT_HARNESS\"; printf '%s\\n' \"$@\"; } > '" + log + "'\n"
	if err := os.WriteFile(exe, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	s := devSettings
	s.Exec = exe
	var hooks map[string]map[string][]struct {
		Type, Command string
		Timeout       int
	}
	if err := json.Unmarshal(files(t, s)["hooks.json"], &hooks); err != nil {
		t.Fatal(err)
	}
	stop := hooks["shit-dev"]["Stop"]
	if len(hooks) != 1 || len(hooks["shit-dev"]) != 1 || len(stop) != 1 || stop[0].Type != "command" || stop[0].Timeout != hookTimeout {
		t.Fatalf("hooks.json = %+v, want one Stop command hook named shit-dev", hooks)
	}
	cmd := exec.Command("sh", "-c", stop[0].Command)
	cmd.Env = append(os.Environ(), "SHIT_DAEMON=/elsewhere.sock")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%s: %v: %s", stop[0].Command, err, out)
	}
	got, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	if want := s.Socket + "|antigravity\nhook\nantigravity\nstop\n"; string(got) != want {
		t.Errorf("the hook ran with %q, want %q", got, want)
	}
}

// Installing checks the plugin, installs it and enables it, which agy keeps off otherwise when the user
// disabled it, and says what headless runs need; a plugin agy finds invalid isn't installed.
func TestInstall(t *testing.T) {
	calls := fakeAgy(t, "[]", false)
	notes, undo, err := Harness{}.Install(context.Background(), "/data/antigravity/shit", defaultSettings, json.RawMessage(`{"kept":true}`))
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"plugin validate /data/antigravity/shit", "plugin install /data/antigravity/shit", "plugin enable shit"}
	if got := calls(); !slices.Equal(got, want) {
		t.Errorf("agy ran %q, want %q", got, want)
	}
	if len(notes) != 1 || !strings.Contains(notes[0], "`mcp(*)`") {
		t.Errorf("notes = %q, want the permission headless runs need", notes)
	}
	if string(undo) != `{"kept":true}` {
		t.Errorf("undo = %s, want the earlier one", undo)
	}

	calls = fakeAgy(t, "[]", true)
	if _, _, err := (Harness{}).Install(context.Background(), "/data/antigravity/shit", defaultSettings, nil); err == nil || !strings.Contains(err.Error(), "hooks.json: invalid") {
		t.Errorf("Install of an invalid plugin = %v, want agy's finding", err)
	}
	if got := calls(); !slices.Equal(got, want[:1]) {
		t.Errorf("agy ran %q, want only the validation", got)
	}
}

// The plugin is current when agy lists it by its name, enabled, at the version.
func TestCurrent(t *testing.T) {
	for _, tt := range []struct {
		name, list string
		want       bool
	}{
		{"installed", `[{"name":"other","version":"1.2.3","enabled":true},{"name":"shit","version":"1.2.3","enabled":true}]`, true},
		{"disabled", `[{"name":"shit","version":"1.2.3","enabled":false}]`, false},
		{"another version", `[{"name":"shit","version":"1.2.2","enabled":true}]`, false},
		{"another daemon's", `[{"name":"shit-dev","version":"1.2.3","enabled":true}]`, false},
		{"none", `[]`, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			fakeAgy(t, tt.list, false)
			if got, err := (Harness{}).Current(context.Background(), "1.2.3", defaultSettings); err != nil || got != tt.want {
				t.Errorf("Current = %v, %v, want %v", got, err, tt.want)
			}
		})
	}
}

// A refresh installs the new files over agy's copy without enabling a plugin the user disabled, and finds
// out when the user removed it.
func TestUpdate(t *testing.T) {
	calls := fakeAgy(t, `[{"name":"shit","version":"1.2.2","enabled":false}]`, false)
	if err := (Harness{}).Update(context.Background(), "/data/antigravity/shit", defaultSettings); err != nil {
		t.Fatal(err)
	}
	want := []string{"plugin list --json", "plugin validate /data/antigravity/shit", "plugin install /data/antigravity/shit"}
	if got := calls(); !slices.Equal(got, want) {
		t.Errorf("agy ran %q, want %q", got, want)
	}
	calls = fakeAgy(t, `[]`, false)
	if err := (Harness{}).Update(context.Background(), "/data/antigravity/shit", defaultSettings); !errors.Is(err, integrations.ErrNotInstalled) {
		t.Errorf("Update of a removed plugin = %v, want ErrNotInstalled", err)
	}
	if got := calls(); !slices.Equal(got, want[:1]) {
		t.Errorf("agy ran %q, want only the listing", got)
	}
}

func TestUninstall(t *testing.T) {
	calls := fakeAgy(t, `[]`, false)
	if err := (Harness{}).Uninstall(context.Background(), devSettings, nil); err != nil {
		t.Fatal(err)
	}
	if got, want := calls(), []string{"plugin uninstall shit-dev"}; !slices.Equal(got, want) {
		t.Errorf("agy ran %q, want %q", got, want)
	}
	t.Setenv("PATH", t.TempDir())
	if err := (Harness{}).Uninstall(context.Background(), devSettings, nil); !errors.Is(err, ErrNoAgy) {
		t.Errorf("Uninstall without agy = %v, want ErrNoAgy", err)
	}
}
