package config

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"
)

// env points the home, data and config directories at fresh ones, and returns the home directory.
func env(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	t.Setenv("XDG_CONFIG_HOME", filepath.Join(home, "config"))
	return home
}

// write writes a config file holding content in a fresh directory, and returns its path.
func write(t *testing.T, content string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "shit.toml")
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestDefault(t *testing.T) {
	home := env(t)
	got, err := Default()
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		DataDir: filepath.Join(home, "data", "shit"),
		Port:    7331,
		Update:  Update{Check: true},
		Edits:   Edits{AgentMergesConflicts: true},
		Guests:  Guests{Approve: true},
		Files: Files{
			Open:  []string{"*"},
			Ask:   []string{"AGENTS.md", "CLAUDE.md", "GEMINI.md", ".*"},
			Allow: []string{},
		},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Default() = %+v, want %+v", got, want)
	}
}

func TestDefaultDataDirIgnoresRelativeXDGDataHome(t *testing.T) {
	env(t)
	t.Setenv("XDG_DATA_HOME", "relative/data")
	got, err := DefaultDataDir()
	if err != nil {
		t.Fatal(err)
	}
	if !filepath.IsAbs(got) {
		t.Errorf("DefaultDataDir() = %q: a relative XDG_DATA_HOME must be ignored", got)
	}
}

func TestLoadEmptyFileIsDefaults(t *testing.T) {
	env(t)
	path := write(t, "")
	got, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	want, err := Default()
	if err != nil {
		t.Fatal(err)
	}
	want.File = path
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Load(empty) = %+v, want %+v", got, want)
	}
}

func TestLoadEveryKey(t *testing.T) {
	home := env(t)
	path := write(t, `
data_dir = "/var/shit-dev"
port = 7332
relay = "https://app.shit.observer"
[update]
check = false
[edits]
agent_merges_conflicts = false
[sharing]
approve_guests = false
[files]
open = ["*.md", "*.PNG"]
ask = []
open_outside = true
allow = ["~/other", "/etc/../srv/notes.md"]
`)
	got, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	want := Config{
		File:     path,
		DataDir:  "/var/shit-dev",
		Port:     7332,
		Relay:    "https://app.shit.observer",
		RelaySet: true,
		Files: Files{
			Open:        []string{"*.md", "*.PNG"},
			Ask:         []string{},
			OpenOutside: true,
			Allow:       []string{filepath.Join(home, "other"), "/srv/notes.md"},
		},
	}
	if !reflect.DeepEqual(got, want) {
		t.Errorf("Load = %+v, want %+v", got, want)
	}
}

func TestLoadEachKeyAlone(t *testing.T) {
	env(t)
	def, err := Default()
	if err != nil {
		t.Fatal(err)
	}
	tests := []struct {
		content string
		set     func(*Config)
	}{
		{`data_dir = "/d"`, func(c *Config) { c.DataDir = "/d" }},
		{`port = 0`, func(c *Config) { c.Port = 0 }},
		{`port = 65535`, func(c *Config) { c.Port = 65535 }},
		{`relay = "https://app.shit.observer"`, func(c *Config) { c.Relay, c.RelaySet = "https://app.shit.observer", true }},
		{`relay = "http://127.0.0.1:7340"`, func(c *Config) { c.Relay, c.RelaySet = "http://127.0.0.1:7340", true }},
		{`relay = "http://[::1]:7340"`, func(c *Config) { c.Relay, c.RelaySet = "http://[::1]:7340", true }},
		{`relay = "none"`, func(c *Config) { c.RelaySet = true }},
		{"[update]\ncheck = false", func(c *Config) { c.Update.Check = false }},
		{"[update]\ncheck = true", func(c *Config) {}},
		{"[edits]\nagent_merges_conflicts = false", func(c *Config) { c.Edits.AgentMergesConflicts = false }},
		{"[edits]\nagent_merges_conflicts = true", func(c *Config) {}},
		{"[owner]\nname = \" Sam \"", func(c *Config) { c.Owner.Name = "Sam" }},
		{"[sharing]\napprove_guests = false", func(c *Config) { c.Guests.Approve = false }},
		{"[sharing]\napprove_guests = true", func(c *Config) {}},
		// A [files] key replaces its own default, and the others keep theirs.
		{"[files]\nopen = [\"*.md\"]", func(c *Config) { c.Files.Open = []string{"*.md"} }},
		{"[files]\nask = [\".*\"]", func(c *Config) { c.Files.Ask = []string{".*"} }},
		{"[files]\nopen_outside = true", func(c *Config) { c.Files.OpenOutside = true }},
		{"[files]\nallow = [\"/srv\"]", func(c *Config) { c.Files.Allow = []string{"/srv"} }},
	}
	for _, tt := range tests {
		path := write(t, tt.content)
		want := def
		want.File = path
		tt.set(&want)
		got, err := Load(path)
		if err != nil {
			t.Errorf("Load(%q): %v", tt.content, err)
			continue
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("Load(%q) = %+v, want %+v", tt.content, got, want)
		}
	}
}

func TestLoadResolvesPaths(t *testing.T) {
	home := env(t)
	tests := []struct {
		value, wantFromFileDir, wantAbs string
	}{
		{value: "~/shit-dev", wantAbs: filepath.Join(home, "shit-dev")},
		{value: "/abs/../shit", wantAbs: "/shit"},
		{value: "rel/shit", wantFromFileDir: "rel/shit"},
		{value: "../bin/shit", wantFromFileDir: "../bin/shit"},
		{value: "./shit", wantFromFileDir: "shit"},
	}
	for _, tt := range tests {
		content := "data_dir = \"" + tt.value + "\""
		path := write(t, content)
		want := tt.wantAbs
		if want == "" {
			want = filepath.Join(filepath.Dir(path), tt.wantFromFileDir)
		}
		c, err := Load(path)
		if err != nil {
			t.Errorf("Load(%q): %v", content, err)
			continue
		}
		if c.DataDir != want {
			t.Errorf("data_dir = %q: %q, want %q", tt.value, c.DataDir, want)
		}
	}
}

// A file named by a relative path resolves its relative paths against its absolute directory.
func TestLoadRelativeFile(t *testing.T) {
	env(t)
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "shit.toml"), []byte(`data_dir = "data"`), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Chdir(dir)
	c, err := Load("shit.toml")
	if err != nil {
		t.Fatal(err)
	}
	if want := filepath.Join(dir, "data"); c.DataDir != want || c.File != filepath.Join(dir, "shit.toml") {
		t.Errorf("Load = %+v, want data dir %q in a file in %s", c, want, dir)
	}
}

func TestLoadErrors(t *testing.T) {
	env(t)
	tests := []struct {
		content string
		// want are what the error must say, besides the file's path.
		want []string
	}{
		{`data_dir = ""`, []string{"data_dir", "empty"}},
		{`data_dir = 3`, []string{"data_dir"}},
		{`port = -1`, []string{"port", "-1"}},
		{`port = 65536`, []string{"port", "65536"}},
		{`port = "7331"`, []string{"port"}},
		{`port = 7331.5`, []string{"port"}},
		{`port = `, []string{"port"}},
		{`relay = 1`, []string{"relay"}},
		{`relay = ""`, []string{"relay"}},
		{`relay = "app.shit.observer"`, []string{"relay", `"app.shit.observer"`}},
		{`relay = "wss://app.shit.observer"`, []string{"relay"}},
		{`relay = "https://"`, []string{"relay"}},
		{`relay = "https://:443"`, []string{"relay"}},
		{`relay = "https://app.shit.observer:"`, []string{"relay"}},
		{`relay = "https://app.shit.observer/"`, []string{"relay"}},
		{`relay = "https://app.shit.observer/relay"`, []string{"relay"}},
		{`relay = "https://app.shit.observer?x=1"`, []string{"relay"}},
		{`relay = "https://app.shit.observer?"`, []string{"relay"}},
		{`relay = "https://app.shit.observer#x"`, []string{"relay"}},
		{`relay = "https://user:pass@app.shit.observer"`, []string{"relay"}},
		{`relay = "None"`, []string{"relay"}},
		{"[update]\ncheck = \"no\"", []string{"update.check"}},
		// A daemon doesn't start with one, so nobody gets in unasked for a value that says neither.
		{"[sharing]\napprove_guests = \"false\"", []string{"sharing.approve_guests"}},
		{"[sharing]\napprove_guests = 0", []string{"sharing.approve_guests"}},
		{"[files]\nopen = [\"[\"]", []string{"files.open", `"["`, "not a valid pattern"}},
		{"[files]\nopen = [\"docs/*.md\"]", []string{"files.open", `"docs/*.md"`, "names"}},
		{"[files]\nask = [\"*.md\", \"a[\"]", []string{"files.ask", `"a["`}},
		{"[files]\nask = [\".claude/*\"]", []string{"files.ask", `".claude/*"`}},
		{"[files]\nask = \".*\"", []string{"files.ask"}},
		{"[files]\nopen_outside = \"yes\"", []string{"files.open_outside"}},
		{"[files]\nallow = [\"notes.md\"]", []string{"files.allow", `"notes.md"`, "full path"}},
		{"[files]\nallow = [\"~other\"]", []string{"files.allow", `"~other"`}},
		{"[files]\nallow = [\"\"]", []string{"files.allow"}},
	}
	for _, tt := range tests {
		path := write(t, tt.content)
		_, err := Load(path)
		if err == nil {
			t.Errorf("Load(%q) succeeded, want an error", tt.content)
			continue
		}
		for _, w := range append(tt.want, path) {
			if !strings.Contains(err.Error(), w) {
				t.Errorf("Load(%q) = %v, want it to say %q", tt.content, err, w)
			}
		}
	}
}

// A key this version doesn't know, such as one a newer version added, is ignored and listed, once for a
// whole table; the keys it knows still apply.
func TestLoadIgnoresUnknownKeys(t *testing.T) {
	env(t)
	tests := []struct {
		content string
		want    []string
	}{
		{"dat_dir = \"/d\"\nport = 7332", []string{"dat_dir"}},
		{"port = 7332\n[update]\nchek = true", []string{"update.chek"}},
		// An older shit's harness table: a harness has none now.
		{"port = 7332\n[claude-code]\nscope = \"local\"\nmarketplace = \"shit-dev\"\ncommand = \"../bin/shit\"", []string{"claude-code"}},
		{"port = 7332\n[transport]\nurl = \"wss://r\"\n[transport.tls]\non = true\n[claude]\nscope = \"user\"", []string{"transport", "claude"}},
		{"port = 7332\n[[hosts]]\nname = \"a\"\n[[hosts]]\nname = \"b\"", []string{"hosts"}},
	}
	for _, tt := range tests {
		c, err := Load(write(t, tt.content))
		if err != nil {
			t.Errorf("Load(%q): %v", tt.content, err)
			continue
		}
		if !reflect.DeepEqual(c.Ignored, tt.want) || c.Port != 7332 {
			t.Errorf("Load(%q) = ignored %q, port %d; want ignored %q, port 7332", tt.content, c.Ignored, c.Port, tt.want)
		}
	}
}

func TestLoadMissingFile(t *testing.T) {
	env(t)
	path := filepath.Join(t.TempDir(), "none.toml")
	_, err := Load(path)
	if !errors.Is(err, fs.ErrNotExist) || !strings.Contains(err.Error(), path) {
		t.Errorf("Load(missing) = %v, want a not-exist error naming %s", err, path)
	}
}

// defaultPath is where DefaultPath must find the default config under env's home and config dir.
func defaultPath(home string) string {
	if runtime.GOOS == "darwin" {
		return filepath.Join(home, "Library", "Application Support", "shit", "config.toml")
	}
	return filepath.Join(home, "config", "shit", "config.toml")
}

func TestLoadDefault(t *testing.T) {
	home := env(t)
	if got, err := DefaultPath(); err != nil || got != defaultPath(home) {
		t.Fatalf("DefaultPath() = %q, %v; want %q", got, err, defaultPath(home))
	}

	got, err := LoadDefault()
	if err != nil {
		t.Fatal(err)
	}
	if want, _ := Default(); !reflect.DeepEqual(got, want) {
		t.Errorf("LoadDefault() without a file = %+v, want the defaults %+v", got, want)
	}

	path := defaultPath(home)
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("port = 0\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err = LoadDefault()
	if err != nil {
		t.Fatal(err)
	}
	if got.Port != 0 || got.File != path {
		t.Errorf("LoadDefault() = %+v, want port 0 from %s", got, path)
	}

	if err := os.WriteFile(path, []byte("port = \n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadDefault(); err == nil || !strings.Contains(err.Error(), path) {
		t.Errorf("LoadDefault() with a broken file = %v, want its error", err)
	}
}
