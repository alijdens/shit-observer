package config

import (
	"errors"
	"os"
	"slices"
	"strings"
	"testing"
)

func TestPersonName(t *testing.T) {
	const family = "👩\u200d👩\u200d👧"
	for in, want := range map[string]string{
		"Sam": "Sam", " \tSam Lee\r\n": "Sam Lee", "": "", " \n": "",
		"Zoë 王小明": "Zoë 王小明", "نور": "نور", "true": "true", `"Sam"`: `"Sam"`, family: family,
		strings.Repeat("é", 60): strings.Repeat("é", 60), " " + strings.Repeat("a", 60) + " ": strings.Repeat("a", 60),
	} {
		if got, err := PersonName(in); err != nil || got != want {
			t.Errorf("PersonName(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for in, why := range map[string]string{
		strings.Repeat("é", 61): "at most 60 characters, and this one has 61",
		"Sam\nLee":              "U+000A", "Sam\x1b[31m": "U+001B", "Sam\x00": "U+0000", "Sam\u0085Lee": "U+0085", "Sam\x7f": "U+007F",
		"Sam\u202eeeL": "U+202E", "\u2066Sam": "U+2066", "Sam\u2069": "U+2069", "Sam\u200f": "U+200F", "Sam\u061c": "U+061C",
		"Sam\u2028Lee": "U+2028", "Sam\u2029Lee": "U+2029",
		"Jos\xe9": "UTF-8",
	} {
		if got, err := PersonName(in); err == nil || got != "" || !strings.Contains(err.Error(), why) {
			t.Errorf("PersonName(%q) = %q, %v; want an error saying %q", in, got, err, why)
		}
	}
}

// A shell takes the quotes away, so a name comes bare, also one that reads as another type's value; one with
// the file's quotes is the text in them.
func TestParseSettingTakesABareName(t *testing.T) {
	for in, want := range map[string]string{
		"Sam": "Sam", " Sam Lee ": "Sam Lee", "true": "true", "42": "42", "1979-05-27": "1979-05-27", `["a"]`: `["a"]`, "": "",
		`"Sam"`: "Sam", `'Sam'`: "Sam", `" Sam "`: "Sam", `""`: "", `"Sam" Lee`: `"Sam" Lee`, `O'Brien`: `O'Brien`,
		"\"Sam\"\nport = 1": "\"Sam\"\nport = 1",
	} {
		if got, err := ParseSetting(OwnerName, in); err != nil || got != want {
			t.Errorf("ParseSetting(%q) = %#v, %v; want %q", in, got, err, want)
		}
	}
}

func TestSetTheOwnersName(t *testing.T) {
	l, path := live(t, "# mine\n")
	for _, set := range []struct {
		by   string
		set  func(string, any) error
		name string
		want string
	}{
		{"the terminal", l.SetSetting, " Sam ", "Sam"},
		{"a browser", l.SetBrowserSetting, " Zoë \"Z\" \\ 王", `Zoë "Z" \ 王`},
		{"a browser, taking it away", l.SetBrowserSetting, " ", ""},
	} {
		if err := set.set(OwnerName, set.name); err != nil {
			t.Fatalf("%s: %v", set.by, err)
		}
		literal, _ := Literal(set.want)
		if got, _ := os.ReadFile(path); string(got) != "# mine\n\n[owner]\nname = "+literal+"\n" {
			t.Errorf("%s: file = %q, want the name %s", set.by, got, literal)
		}
		if c, err := Load(path); err != nil || c.Owner.Name != set.want || l.Config().Owner.Name != set.want {
			t.Errorf("%s: the file has %q (%v) and the running config %q, want %q", set.by, c.Owner.Name, err, l.Config().Owner.Name, set.want)
		}
	}
}

// A name that breaks the rules is refused wherever it is set, saying why.
func TestTheOwnersNameIsRefusedEverywhere(t *testing.T) {
	const bad, content = "Sam\u202eLee", "[owner]\nname = \"Sam\"\n"
	l, path := live(t, content)
	_, loading := Load(write(t, "[owner]\nname = \"Sam\\u202eLee\"\n"))
	for by, err := range map[string]error{"the terminal": l.SetSetting(OwnerName, bad), "a browser": l.SetBrowserSetting(OwnerName, bad), "the file": loading} {
		var refused *ValueRefused
		if !errors.As(err, &refused) || refused.Setting != OwnerName || !strings.Contains(err.Error(), "owner.name: a name can't have") {
			t.Errorf("%s: %v, want a refusal saying why", by, err)
		}
	}
	if got, _ := os.ReadFile(path); string(got) != content || l.Config().Owner.Name != "Sam" {
		t.Errorf("file = %q, running name %q: want both unchanged", got, l.Config().Owner.Name)
	}
	if err := l.SetBrowserSetting(OwnerName, true); !errors.Is(err, ErrWrongSettingType) {
		t.Errorf("a browser's true = %v, want ErrWrongSettingType", err)
	}
}

func TestOwnerNameSet(t *testing.T) {
	l, path := live(t, "port = 0\n")
	set := func(content string) bool {
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return l.OwnerNameSet()
	}
	for content, want := range map[string]bool{
		"": false, "[owner]\n": false, "[owner]\nname = \" \"\n": false, "[owner]\nname = 3\n": false, "[owner": false,
		// Written since the daemon started.
		"[owner]\nname = \"Sam\"\n": true,
	} {
		if got := set(content); got != want {
			t.Errorf("OwnerNameSet with the file %q = %v, want %v", content, got, want)
		}
	}
	if l, _ := live(t, "[owner]\nname = \"Sam\"\n"); !l.OwnerNameSet() {
		t.Error("OwnerNameSet = false with a name running")
	}
}

// Whoever changes a setting, what follows it hears once the running value is the new one, and only when it
// changed.
func TestOnChange(t *testing.T) {
	allow := func(l *Live) error { return l.AddToList("files.allow", "/srv") }
	name := func(set func(*Live) func(string, any) error, v string) func(*Live) error {
		return func(l *Live) error { return set(l)(OwnerName, v) }
	}
	browser := func(l *Live) func(string, any) error { return l.SetBrowserSetting }
	terminal := func(l *Live) func(string, any) error { return l.SetSetting }
	l, _ := live(t, "")
	var heard []string
	l.OnChange(func(setting string) {
		// It may read the config, so the lock isn't held.
		heard = append(heard, setting+" "+l.Config().Owner.Name)
	})
	for _, tc := range []struct {
		what   string
		change func(*Live) error
		want   []string
	}{
		{"a browser's name", name(browser, "Sam"), []string{"owner.name Sam"}},
		{"the same name", name(terminal, " Sam "), nil},
		{"the terminal's name", name(terminal, "Ana"), []string{"owner.name Ana"}},
		{"a list", allow, []string{"files.allow Ana"}},
		{"a list that has the value", allow, nil},
	} {
		heard = nil
		if err := tc.change(l); err != nil {
			t.Fatalf("%s: %v", tc.what, err)
		}
		if !slices.Equal(heard, tc.want) {
			t.Errorf("%s: heard %q, want %q", tc.what, heard, tc.want)
		}
	}
	heard = nil
	if err := l.SetSetting(OwnerName, "a\nb"); err == nil || heard != nil {
		t.Errorf("a refused name = %v, heard %q", err, heard)
	}
}
