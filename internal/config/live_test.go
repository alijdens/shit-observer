package config

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

const merges = "edits.agent_merges_conflicts"

func live(t *testing.T, content string) (*Live, string) {
	t.Helper()
	path := write(t, content)
	c, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	return NewLive(c), path
}

func TestSetBrowserSettingKeepsTheRestOfTheFile(t *testing.T) {
	for _, tc := range []struct{ name, in, want string }{
		{"an empty file", "", "[edits]\nagent_merges_conflicts = false\n"},
		{"no table: a new one at the end", "port = 0\n[update]\ncheck = false\n",
			"port = 0\n[update]\ncheck = false\n\n[edits]\nagent_merges_conflicts = false\n"},
		{"no table, the last line without a newline", "port = 0", "port = 0\n\n[edits]\nagent_merges_conflicts = false\n"},
		{"the table: after its last key", "[edits]\n# a newer key\nmore = 1\n\n[update]\ncheck = false\n",
			"[edits]\n# a newer key\nmore = 1\nagent_merges_conflicts = false\n\n[update]\ncheck = false\n"},
		{"the table without keys, its header commented", "[edits] # mine\n[update]\n",
			"[edits] # mine\nagent_merges_conflicts = false\n[update]\n"},
		{"the key is replaced where it is, with its comment", "[edits]\n  agent_merges_conflicts=true # yes\nmore = 1\n",
			"[edits]\n  agent_merges_conflicts=false # yes\nmore = 1\n"},
		{"the key in another table isn't the setting", "[other]\nagent_merges_conflicts = true\n[edits]\n",
			"[other]\nagent_merges_conflicts = true\n[edits]\nagent_merges_conflicts = false\n"},
		{"a header in a multi-line string isn't the table", "note = \"\"\"\n[edits]\nagent_merges_conflicts = true\n\"\"\"\n",
			"note = \"\"\"\n[edits]\nagent_merges_conflicts = true\n\"\"\"\n\n[edits]\nagent_merges_conflicts = false\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			l, path := live(t, tc.in)
			if err := l.SetBrowserSetting(merges, false); err != nil {
				t.Fatal(err)
			}
			if got, _ := os.ReadFile(path); string(got) != tc.want {
				t.Errorf("file = %q, want %q", got, tc.want)
			}
			c, err := Load(path)
			if err != nil || c.Edits.AgentMergesConflicts {
				t.Errorf("Load = %+v, %v: want the setting off", c, err)
			}
			if l.Config().Edits.AgentMergesConflicts {
				t.Error("the running config still has it on")
			}
		})
	}
}

// A file the key can't be set in by editing one line is refused, the file and the running config as
// they were, and the owner is told what to write.
func TestSetBrowserSettingWritesNothingWhenItCantEditTheFile(t *testing.T) {
	for _, tc := range []struct{ name, in string }{
		{"a dotted key", "edits.agent_merges_conflicts = true\n"},
		{"an inline table", "edits = { agent_merges_conflicts = true }\n"},
		{"a key that isn't a table", "edits = 1\n"},
		{"a file that isn't TOML", "port = \n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := write(t, tc.in)
			l := NewLive(Config{File: path, Edits: Edits{AgentMergesConflicts: true}})
			err := l.SetBrowserSetting(merges, false)
			if err == nil || !strings.Contains(err.Error(), path) {
				t.Errorf("error = %v, want one naming the file", err)
			}
			if got, _ := os.ReadFile(path); string(got) != tc.in {
				t.Errorf("file = %q, want it unchanged", got)
			}
			if es, _ := os.ReadDir(filepath.Dir(path)); len(es) != 1 {
				t.Errorf("directory has %d files, want only the config", len(es))
			}
			if !l.Config().Edits.AgentMergesConflicts {
				t.Error("the running config has it off")
			}
		})
	}
}

func TestParseSetting(t *testing.T) {
	listSetting(t, nil, nil)
	for _, tc := range []struct {
		name, text string
		want       any
		err        error
	}{
		{merges, "true", true, nil},
		{merges, "false", false, nil},
		{merges, "yes", nil, ErrWrongSettingType},
		{merges, "False", nil, ErrWrongSettingType},
		{merges, `["a"]`, nil, ErrWrongSettingType},
		{"relay", "none", nil, ErrFileSetting},
		{"nope", "none", nil, ErrUnknownSetting},
		{list, `["a", 'b']`, []string{"a", "b"}, nil},
		{list, "[\n  \"a\",\n]", []string{"a"}, nil},
		{list, "[]", []string{}, nil},
		{list, `"a"`, nil, ErrWrongSettingType},
		{list, "a", nil, ErrWrongSettingType},
		{list, `["a", 1]`, nil, ErrWrongSettingType},
		{list, `["a"`, nil, ErrWrongSettingType},
		{list, "[\"a\"]\nmore = 1", nil, ErrWrongSettingType},
	} {
		got, err := ParseSetting(tc.name, tc.text)
		if !reflect.DeepEqual(got, tc.want) || !errors.Is(err, tc.err) {
			t.Errorf("ParseSetting(%q, %q) = %#v, %v; want %#v, %v", tc.name, tc.text, got, err, tc.want, tc.err)
		}
	}
	for name, takes := range map[string]string{merges: merges + " takes true or false", list: list + " takes a list of quoted strings"} {
		if _, err := ParseSetting(name, "{}"); err == nil || !strings.Contains(err.Error(), takes) {
			t.Errorf("ParseSetting(%q) error = %v, want one saying %q", name, err, takes)
		}
	}
}

const list = "test.list"

// declare adds s to the settings for the test's length.
func declare(t *testing.T, s ...setting) {
	t.Helper()
	old := settings
	settings = append(slices.Clip(old), s...)
	t.Cleanup(func() { settings = old })
}

// listSetting declares the browser setting test.list, a list with the default def starting as start, for
// the test's length, and returns what it holds as the running config changes it.
func listSetting(t *testing.T, start, def []string) *[]string {
	t.Helper()
	v := start
	declare(t, setting{
		table: "test", key: "list", kind: listKind, by: byBrowser,
		def:   constant(def),
		field: func(*Config) any { return &v },
	})
	return &v
}

func TestSetBrowserSettingTakesAList(t *testing.T) {
	v := listSetting(t, nil, nil)
	l, path := live(t, "[test]\nlist = [\n  \"x\",\n] # mine\n")
	if err := l.SetBrowserSetting(list, []string{"a", "b"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "[test]\nlist = [\"a\", \"b\"] # mine\n" {
		t.Errorf("file = %q", got)
	}
	if !slices.Equal(*v, []string{"a", "b"}) {
		t.Errorf("running value = %q", *v)
	}
	for name, value := range map[string]any{list: true, merges: []string{"a"}} {
		if err := l.SetBrowserSetting(name, value); !errors.Is(err, ErrWrongSettingType) {
			t.Errorf("SetBrowserSetting(%q, %#v) = %v, want ErrWrongSettingType", name, value, err)
		}
	}
}

func TestAddToListAndRemoveFromList(t *testing.T) {
	v := listSetting(t, []string{"a"}, nil)
	l, path := live(t, "# mine\n[test]\nlist = [\"a\"] # kept\n\n[other]\n")
	step := func(op func(string, string) error, value, want string, running ...string) {
		t.Helper()
		if err := op(list, value); err != nil {
			t.Fatal(err)
		}
		if got, _ := os.ReadFile(path); string(got) != want {
			t.Errorf("file = %q, want %q", got, want)
		}
		if !slices.Equal(*v, running) {
			t.Errorf("running value = %q, want %q", *v, running)
		}
	}
	step(l.AddToList, "b", "# mine\n[test]\nlist = [\"a\", \"b\"] # kept\n\n[other]\n", "a", "b")
	step(l.RemoveFromList, "a", "# mine\n[test]\nlist = [\"b\"] # kept\n\n[other]\n", "b")
	step(l.RemoveFromList, "b", "# mine\n[test]\nlist = [] # kept\n\n[other]\n")
	step(l.AddToList, `~/a "b"`, "# mine\n[test]\nlist = [\"~/a \\\"b\\\"\"] # kept\n\n[other]\n", `~/a "b"`)

	// A change that changes nothing writes nothing, not even the file as the owner edited it since.
	edited := "# edited by hand\n[test]\nlist = [ 'x' ]\n"
	if err := os.WriteFile(path, []byte(edited), 0o600); err != nil {
		t.Fatal(err)
	}
	step(l.AddToList, "x", edited, "x")
	step(l.RemoveFromList, "c", edited, "x")

	for name, want := range map[string]error{merges: ErrWrongSettingType, "relay": ErrFileSetting, "nope": ErrUnknownSetting} {
		if err := l.AddToList(name, "x"); !errors.Is(err, want) {
			t.Errorf("AddToList(%q) = %v, want %v", name, err, want)
		}
		if err := l.RemoveFromList(name, "x"); !errors.Is(err, want) {
			t.Errorf("RemoveFromList(%q) = %v, want %v", name, err, want)
		}
	}
	if got, _ := os.ReadFile(path); string(got) != edited {
		t.Errorf("file = %q, want it unchanged", got)
	}
}

// A change starts from the list in the file, so the owner's hand edit of it stays.
func TestAddToListStartsFromTheFile(t *testing.T) {
	v := listSetting(t, []string{"a"}, []string{"d"})
	l, path := live(t, "[test]\nlist = [\"h\"] # by hand\n")
	if err := l.AddToList(list, "b"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "[test]\nlist = [\"h\", \"b\"] # by hand\n" {
		t.Errorf("file = %q", got)
	}
	if !slices.Equal(*v, []string{"h", "b"}) {
		t.Errorf("running value = %q", *v)
	}

	// Nothing to change in the file writes nothing, and the daemon runs with the file's list.
	edited := "[test]\nlist = [\"h\"]\n"
	if err := os.WriteFile(path, []byte(edited), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := l.RemoveFromList(list, "b"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != edited {
		t.Errorf("file = %q, want it unchanged", got)
	}
	if !slices.Equal(*v, []string{"h"}) {
		t.Errorf("running value = %q", *v)
	}

	notList := "[test]\nlist = \"h\"\n"
	if err := os.WriteFile(path, []byte(notList), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := l.AddToList(list, "b"); err == nil {
		t.Error("AddToList over a string = nil, want an error")
	}
	if got, _ := os.ReadFile(path); string(got) != notList {
		t.Errorf("file = %q, want it unchanged", got)
	}
}

// Without the key in the file, or without the file, a change starts from the setting's default, so the
// values the owner removed with the key don't come back.
func TestAddToListWithoutTheKeyStartsFromTheDefault(t *testing.T) {
	for _, tc := range []struct{ name, edited, want string }{
		{"the key deleted", "# mine\n", "# mine\n\n[test]\nlist = [\"d\", \"b\"]\n"},
		{"the file deleted", "", "[test]\nlist = [\"d\", \"b\"]\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			v := listSetting(t, nil, []string{"d"})
			l, path := live(t, "[test]\nlist = [\"a\"]\n")
			*v = []string{"a"}
			if tc.edited == "" {
				if err := os.Remove(path); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(path, []byte(tc.edited), 0o600); err != nil {
				t.Fatal(err)
			}

			// Nothing to change writes nothing, and the daemon runs with the default.
			if err := l.RemoveFromList(list, "a"); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(*v, []string{"d"}) {
				t.Errorf("running value = %q, want the default", *v)
			}
			if got, err := os.ReadFile(path); string(got) != tc.edited || (tc.edited == "") != errors.Is(err, os.ErrNotExist) {
				t.Errorf("file = %q, %v, want it unchanged", got, err)
			}

			if err := l.AddToList(list, "b"); err != nil {
				t.Fatal(err)
			}
			if got, _ := os.ReadFile(path); string(got) != tc.want {
				t.Errorf("file = %q, want %q", got, tc.want)
			}
			if !slices.Equal(*v, []string{"d", "b"}) {
				t.Errorf("running value = %q", *v)
			}
		})
	}
}

// A terminal setting is set as a browser's is, by SetSetting, and a browser neither sets nor reads it.
func TestTerminalSettingIsTheTerminalsAlone(t *testing.T) {
	v := DeclareTestTerminalSetting(t)
	l, path := live(t, "# mine\n")
	if err := l.SetBrowserSetting(TestTerminalSetting, true); !errors.Is(err, ErrUnknownSetting) {
		t.Errorf("SetBrowserSetting = %v, want ErrUnknownSetting", err)
	}
	if got, _ := os.ReadFile(path); string(got) != "# mine\n" || *v {
		t.Errorf("file = %q, running value %v: want both unchanged", got, *v)
	}
	for _, s := range l.BrowserSettings() {
		if s.Name == TestTerminalSetting {
			t.Error("BrowserSettings lists the terminal setting")
		}
	}

	parsed, err := ParseSetting(TestTerminalSetting, "true")
	if err != nil {
		t.Fatal(err)
	}
	if err := l.SetSetting(TestTerminalSetting, parsed); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "# mine\n\n[test]\nterminal = true\n" || !*v {
		t.Errorf("file = %q, running value %v: want it set in both", got, *v)
	}
	if err := l.SetSetting(TestTerminalSetting, "yes"); !errors.Is(err, ErrWrongSettingType) {
		t.Errorf("SetSetting(a string) = %v, want ErrWrongSettingType", err)
	}
	if err := l.SetSetting("relay", "none"); !errors.Is(err, ErrFileSetting) {
		t.Errorf("SetSetting(relay) = %v, want ErrFileSetting", err)
	}
	// SetSetting takes the browser's too.
	if err := l.SetSetting(merges, false); err != nil || l.Config().Edits.AgentMergesConflicts {
		t.Errorf("SetSetting(%s) = %v, running value %v: want it off", merges, err, l.Config().Edits.AgentMergesConflicts)
	}
}

// The [files] keys are the terminal's: set from it, keeping the rest of the file, and running at once, with
// allow's ~/ expanded. A browser can't set them.
func TestFilesSettings(t *testing.T) {
	home := env(t)
	l, path := live(t, "# mine\n[files]\nask = [\".*\"] # by hand\n\n[edits]\n")
	for name, value := range map[string]any{
		"files.open": []string{"*"}, "files.ask": []string{}, "files.open_outside": true, "files.allow": []string{"/x"},
	} {
		if err := l.SetBrowserSetting(name, value); !errors.Is(err, ErrUnknownSetting) {
			t.Errorf("SetBrowserSetting(%s) = %v, want ErrUnknownSetting", name, err)
		}
	}
	for _, s := range l.BrowserSettings() {
		if strings.HasPrefix(s.Name, "files.") {
			t.Errorf("BrowserSettings lists %s", s.Name)
		}
	}

	for _, set := range []struct{ name, text string }{
		{"files.open_outside", "true"},
		{"files.open", `["*.md", "*.go"]`},
		{"files.ask", `["AGENTS.md"]`},
		{"files.allow", `["~/other", "/srv/a.md"]`},
	} {
		v, err := ParseSetting(set.name, set.text)
		if err != nil {
			t.Fatal(err)
		}
		if err := l.SetSetting(set.name, v); err != nil {
			t.Fatalf("SetSetting(%s) = %v", set.name, err)
		}
	}
	want := "# mine\n[files]\nask = [\"AGENTS.md\"] # by hand\nopen_outside = true\nopen = [\"*.md\", \"*.go\"]\nallow = [\"~/other\", \"/srv/a.md\"]\n\n[edits]\n"
	if got, _ := os.ReadFile(path); string(got) != want {
		t.Errorf("file = %q, want %q", got, want)
	}
	wantFiles := Files{
		Open: []string{"*.md", "*.go"}, Ask: []string{"AGENTS.md"}, OpenOutside: true,
		Allow: []string{filepath.Join(home, "other"), "/srv/a.md"},
	}
	if got := l.Config().Files; !reflect.DeepEqual(got, wantFiles) {
		t.Errorf("running [files] = %+v, want %+v", got, wantFiles)
	}
	if c, err := Load(path); err != nil || !reflect.DeepEqual(c.Files, wantFiles) {
		t.Errorf("Load = %+v, %v, want [files] %+v", c.Files, err, wantFiles)
	}

	// A value the key can't take writes nothing and changes nothing.
	for _, bad := range []struct{ name, value string }{
		{"files.open", "a/b"}, {"files.ask", "["}, {"files.allow", "rel/a.md"},
	} {
		err := l.SetSetting(bad.name, []string{bad.value})
		if err == nil || !strings.Contains(err.Error(), bad.name) {
			t.Errorf("SetSetting(%s, %q) = %v, want an error naming the key", bad.name, bad.value, err)
		}
		if err := l.AddToList(bad.name, bad.value); err == nil {
			t.Errorf("AddToList(%s, %q) = nil, want an error", bad.name, bad.value)
		}
	}
	if got, _ := os.ReadFile(path); string(got) != want {
		t.Errorf("after the refusals, file = %q, want %q", got, want)
	}
	if got := l.Config().Files; !reflect.DeepEqual(got, wantFiles) {
		t.Errorf("after the refusals, running [files] = %+v, want %+v", got, wantFiles)
	}
}

// Always allowing adds to files.allow from its default, an empty list, when the file has no such key.
func TestAddToFilesAllow(t *testing.T) {
	l, path := live(t, "")
	if err := l.AddToList("files.allow", "/srv/a.md"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "[files]\nallow = [\"/srv/a.md\"]\n" {
		t.Errorf("file = %q", got)
	}
	if got := l.Config().Files.Allow; !slices.Equal(got, []string{"/srv/a.md"}) {
		t.Errorf("running allow = %q", got)
	}
}

// A terminal list setting is changed one value at a time, as a browser's is.
func TestAddToListTakesATerminalSetting(t *testing.T) {
	var v []string
	declare(t, setting{
		table: "test", key: "tlist", kind: listKind, by: byTerminal,
		def:   constant([]string{}),
		field: func(*Config) any { return &v },
	})
	l, path := live(t, "")
	if err := l.AddToList("test.tlist", "a"); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "[test]\ntlist = [\"a\"]\n" || !slices.Equal(v, []string{"a"}) {
		t.Errorf("file = %q, running value %q", got, v)
	}
}

// A setting declared without its explanation would leave a gap in `shit help config`, and one only the file
// changes needs an example for the lines to write in it.
func TestEverySettingIsExplained(t *testing.T) {
	seen := map[string]bool{}
	for _, s := range settings {
		if s.about == "" {
			t.Errorf("%s has no about", s.name())
		}
		if s.by == byFile && s.example.value == nil {
			t.Errorf("%s has no example", s.name())
		}
		if seen[s.name()] {
			t.Errorf("%s is declared twice", s.name())
		}
		seen[s.name()] = true
	}
}

// The settings each may change, so opening one to browsers is a change to this test too.
func TestWhoChangesEachSetting(t *testing.T) {
	for _, tc := range []struct {
		who  string
		got  []string
		want []string
	}{
		{"a browser", BrowserSettingNames(), []string{merges, OwnerName}},
		{"the terminal alone", TerminalSettingNames(), []string{ApproveGuests, SendGuestComments, "files.open", "files.ask", "files.open_outside", "files.allow"}},
		{"the file alone", names(byFile), []string{"data_dir", "port", "relay", "update.check"}},
	} {
		if !slices.Equal(tc.got, tc.want) {
			t.Errorf("%s changes %q, want %q", tc.who, tc.got, tc.want)
		}
	}
}

// terminalHelp is what help says of name, a setting of the terminal's, on one line.
func terminalHelp(t *testing.T, name string) string {
	t.Helper()
	for _, h := range TerminalSettingsHelp() {
		if h.Name == name {
			return strings.ReplaceAll(h.About, "\n", " ")
		}
	}
	t.Fatalf("%s isn't in the help", name)
	return ""
}

// The owner is asked about guests unless the terminal or the file says otherwise, and the help says why.
func TestApproveGuestsSetting(t *testing.T) {
	const content = "[sharing]\napprove_guests = true\n"
	l, path := live(t, content)
	if err := l.SetBrowserSetting(ApproveGuests, false); !errors.Is(err, ErrUnknownSetting) {
		t.Errorf("a browser's = %v, want ErrUnknownSetting", err)
	}
	if err := l.SetSetting(ApproveGuests, "no"); !errors.Is(err, ErrWrongSettingType) {
		t.Errorf("a text = %v, want ErrWrongSettingType", err)
	}
	if got, _ := os.ReadFile(path); string(got) != content || !l.Config().Guests.Approve {
		t.Errorf("file = %q, running value %v: want both unchanged", got, l.Config().Guests.Approve)
	}
	if err := l.SetSetting(ApproveGuests, false); err != nil || l.Config().Guests.Approve {
		t.Errorf("SetSetting = %v, running value %v: want it off", err, l.Config().Guests.Approve)
	}
	if c, err := Load(path); err != nil || c.Guests.Approve {
		t.Errorf("the file has %v (%v), want it off", c.Guests.Approve, err)
	}
	if about := terminalHelp(t, ApproveGuests); !strings.Contains(about, "It's on because links get forwarded") {
		t.Errorf("the help is %q, want why it's on", about)
	}
}

// A browser is refused every setting but its own, with a value the setting takes.
func TestABrowserChangesNoSettingButItsOwn(t *testing.T) {
	env(t)
	l, path := live(t, "# mine\n")
	for _, s := range settings {
		if s.by == byBrowser {
			continue
		}
		def, err := s.def()
		if err != nil {
			t.Fatal(err)
		}
		for _, v := range []any{def, s.example.value} {
			if err := l.SetBrowserSetting(s.name(), v); !errors.Is(err, ErrUnknownSetting) {
				t.Errorf("a browser's %s = %v: %v, want ErrUnknownSetting", s.name(), v, err)
			}
		}
	}
	if got, _ := os.ReadFile(path); string(got) != "# mine\n" {
		t.Errorf("file = %q, want it unchanged", got)
	}
}

// Guests' comments wait for the owner unless the terminal or the file says otherwise, and the help says why.
func TestSendGuestCommentsSetting(t *testing.T) {
	l, path := live(t, "")
	if l.Config().Guests.SendComments {
		t.Error("guests' comments are sent on arrival by default")
	}
	if err := l.SetSetting(SendGuestComments, true); err != nil || !l.Config().Guests.SendComments {
		t.Errorf("SetSetting = %v, running value %v: want it on", err, l.Config().Guests.SendComments)
	}
	if c, err := Load(path); err != nil || !c.Guests.SendComments {
		t.Errorf("the file has %v (%v), want it on", c.Guests.SendComments, err)
	}
	if about := terminalHelp(t, SendGuestComments); !strings.Contains(about, "It's off because anyone with a review's link could then steer the agent") {
		t.Errorf("the help is %q, want why it's off", about)
	}
}

// An entry that doesn't say who changes it is the file's alone: neither a browser nor the terminal does.
func TestASettingIsTheFilesUnlessItSaysMore(t *testing.T) {
	var v int
	declare(t, setting{
		table: "test", key: "count", kind: intKind, example: settingExample{3, "count to three"},
		def:   constant(1),
		field: func(*Config) any { return &v },
	})
	l, path := live(t, "[test]\ncount = 2\n")
	if v != 2 {
		t.Errorf("after Load, the value = %d, want the file's", v)
	}
	if err := l.SetBrowserSetting("test.count", 5); !errors.Is(err, ErrUnknownSetting) {
		t.Errorf("SetBrowserSetting = %v, want ErrUnknownSetting", err)
	}
	for _, s := range l.BrowserSettings() {
		if s.Name == "test.count" {
			t.Error("BrowserSettings lists it")
		}
	}
	err := l.SetSetting("test.count", 5)
	if !errors.Is(err, ErrFileSetting) || !strings.Contains(err.Error(), "\n[test]\ncount = 3\n") {
		t.Errorf("SetSetting = %v, want ErrFileSetting with the lines to write", err)
	}
	if got, _ := os.ReadFile(path); string(got) != "[test]\ncount = 2\n" || v != 2 {
		t.Errorf("file = %q, running value %d: want both unchanged", got, v)
	}
}

// A setting of each kind is parsed, saved and read back by its entry alone.
func TestANumberSetting(t *testing.T) {
	var v int
	declare(t, setting{
		table: "test", key: "count", kind: intKind, by: byTerminal,
		def:   constant(1),
		field: func(*Config) any { return &v },
	})
	l, path := live(t, "port = 0\n")
	parsed, err := ParseSetting("test.count", "5")
	if err != nil {
		t.Fatal(err)
	}
	if err := l.SetSetting("test.count", parsed); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "port = 0\n\n[test]\ncount = 5\n" || v != 5 {
		t.Errorf("file = %q, running value %d, want 5 in both", got, v)
	}
	if _, err := ParseSetting("test.count", "5.5"); !errors.Is(err, ErrWrongSettingType) {
		t.Errorf("ParseSetting(5.5) = %v, want ErrWrongSettingType", err)
	}
}

// An example in help is a change to copy, so its setting has to take the value, and the file the lines.
func TestSettingExamplesAreTaken(t *testing.T) {
	env(t)
	for _, s := range settings {
		if s.example.value == nil {
			continue
		}
		c, err := Load(write(t, s.lines()))
		if err != nil {
			t.Errorf("%s's example: %v", s.name(), err)
			continue
		}
		def, err := Default()
		if err != nil {
			t.Fatal(err)
		}
		if c.Ignored != nil || reflect.DeepEqual(s.get(c), s.get(def)) {
			t.Errorf("%s's example %q sets %v, ignoring %q; want it to change the setting", s.name(), s.lines(), s.get(c), c.Ignored)
		}
	}
}

// The help of a setting comes from its declaration.
func TestSettingsHelp(t *testing.T) {
	home := env(t)
	want := []SettingHelp{
		{Name: "test.patterns", About: "What it does.", Takes: listKind.takes(), Default: `["x"]`,
			Example: `["a", "b"]`, ExampleArg: `["a", "b"]`, ExampleLines: "[test]\npatterns = [\"a\", \"b\"]", ExampleDoes: "do it to both"},
		{Name: "test.on", About: "Another.", Takes: "true or false", Default: "true"},
	}
	before := len(TerminalSettingsHelp())
	declare(t, setting{
		table: "test", key: "patterns", kind: listKind, by: byTerminal, about: "What it does.",
		example: settingExample{[]string{"a", "b"}, "do it to both"}, def: constant([]string{"x"}),
	}, setting{table: "test", key: "on", kind: boolKind, by: byTerminal, about: "Another.", def: constant(true)})
	if got := TerminalSettingsHelp()[before:]; !slices.Equal(got, want) {
		t.Errorf("TerminalSettingsHelp() = %+v, want %+v", got, want)
	}

	dataDir := func() SettingHelp { return FileSettingsHelp()[0] }
	if got, want := dataDir().Default, `"`+filepath.Join(home, "data", "shit")+`"`; got != want {
		t.Errorf("data_dir's default = %s, want this machine's, %s", got, want)
	}
	t.Setenv("HOME", "")
	t.Setenv("XDG_DATA_HOME", "")
	if got := dataDir(); got.Name != "data_dir" || got.Default != "" {
		t.Errorf("without a home directory, data_dir's help = %+v, want it without a default", got)
	}
}

// The relay and a setting written one after the other both stay in the file.
func TestLiveKeepsEachWrite(t *testing.T) {
	l, path := live(t, "# mine\n")
	if err := l.SetBrowserSetting(merges, false); err != nil {
		t.Fatal(err)
	}
	if _, err := l.SetRelay(NoRelay); err != nil {
		t.Fatal(err)
	}
	c, err := Load(path)
	if err != nil || c.Edits.AgentMergesConflicts || !c.RelaySet {
		t.Errorf("Load = %+v, %v: want the setting off and the relay set", c, err)
	}
}
