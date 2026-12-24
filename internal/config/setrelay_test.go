package config

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/BurntSushi/toml"
)

func TestSetRelayKeepsTheRestOfTheFile(t *testing.T) {
	for _, tc := range []struct{ name, in, want string }{
		{"missing key goes after the top-level keys", "# mine\nport = 7332 # loopback\n\n# the check\n[update]\ncheck = false\n",
			"# mine\nport = 7332 # loopback\nrelay = \"none\"\n\n# the check\n[update]\ncheck = false\n"},
		{"no top-level keys: first, set apart from a table", "[update]\ncheck = false\n",
			"relay = \"none\"\n\n[update]\ncheck = false\n"},
		{"last key without a newline", "port = 1", "port = 1\nrelay = \"none\"\n"},
		{"an empty file", "", "relay = \"none\"\n"},
		{"the key is replaced where it is, with its comment", "port = 1\nrelay = \"https://example.org\" # mine\n[update]\ncheck = false\n",
			"port = 1\nrelay = \"none\" # mine\n[update]\ncheck = false\n"},
		{"single quotes", "relay = 'https://example.org'\nport = 1\n", "relay = \"none\"\nport = 1\n"},
		{"a relay key inside a table isn't the daemon's", "port = 1\n[x]\nrelay = \"y\"\n", "port = 1\nrelay = \"none\"\n[x]\nrelay = \"y\"\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := write(t, tc.in)
			if err := SetRelay(path, "none"); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != tc.want {
				t.Errorf("file = %q, want %q", got, tc.want)
			}
			c, err := Load(path)
			if err != nil || !c.RelaySet || c.Relay != "" {
				t.Errorf("Load = %+v, %v: want the relay key set to none", c, err)
			}
		})
	}
}

func TestSetRelayHosted(t *testing.T) {
	path := write(t, "port = 0\n")
	if err := SetRelay(path, HostedRelay); err != nil {
		t.Fatal(err)
	}
	c, err := Load(path)
	if err != nil || c.Relay != HostedRelay || c.Port != 0 {
		t.Errorf("Load = %+v, %v: want the hosted relay and the port kept", c, err)
	}
}

func TestSetRelayCreatesTheFile(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shit", "config.toml")
	if err := SetRelay(path, "none"); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "relay = \"none\"\n" {
		t.Errorf("file = %q, %v", got, err)
	}
}

func TestSetRelayKeepsTheFileMode(t *testing.T) {
	path := write(t, "port = 0\n")
	if err := os.Chmod(path, 0o640); err != nil {
		t.Fatal(err)
	}
	if err := SetRelay(path, "none"); err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o640 {
		t.Errorf("mode = %v, %v: want 0640", fi.Mode(), err)
	}
}

// A config file that is a link, as a dotfiles tool makes, stays one, and the file it points at gets the key.
func TestSetRelayThroughALink(t *testing.T) {
	target := write(t, "port = 0\n")
	link := filepath.Join(t.TempDir(), "config.toml")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	if err := SetRelay(link, "none"); err != nil {
		t.Fatal(err)
	}
	if got, err := os.Readlink(link); err != nil || got != target {
		t.Errorf("link = %q, %v; want it still pointing at %s", got, err, target)
	}
	if got, err := os.ReadFile(target); err != nil || string(got) != "port = 0\nrelay = \"none\"\n" {
		t.Errorf("target = %q, %v; want the key added", got, err)
	}
}

func TestSetRelayWritesNothingOnAFailure(t *testing.T) {
	for _, tc := range []struct{ name, in, value, err string }{
		{"a value that isn't a relay", "port = 0\n", "yes", "not \"none\" or a relay's origin"},
		{"a file that isn't TOML", "port = \n", "none", "shit.toml"},
		{"a second relay key", "\"relay\" = \"https://example.org\"\n", "none", "couldn't set the relay key"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := write(t, tc.in)
			err := SetRelay(path, tc.value)
			if err == nil || !strings.Contains(err.Error(), tc.err) {
				t.Errorf("error = %v, want one with %q", err, tc.err)
			}
			if got, _ := os.ReadFile(path); string(got) != tc.in {
				t.Errorf("file = %q, want it unchanged", got)
			}
			if es, _ := os.ReadDir(filepath.Dir(path)); len(es) != 1 {
				t.Errorf("directory has %d files, want only the config", len(es))
			}
		})
	}
}

func TestSetKeyWritesAList(t *testing.T) {
	value := []string{"~/notes", `a "b"`}
	const literal = `["~/notes", "a \"b\""]`
	for _, tc := range []struct{ name, in, want string }{
		{"an empty file", "", "[t]\nlist = " + literal + "\n"},
		{"a single-line array replaced, with its comment", "[t]\nlist = [\"x\"] # mine\nmore = 1\n",
			"[t]\nlist = " + literal + " # mine\nmore = 1\n"},
		{"a multi-line array replaced", "# top\n[t]\nlist = [\n  \"x\", # first\n  'y]',\n  \"\"\"z\n]\"\"\",\n] # mine\n\nmore = [1]\n",
			"# top\n[t]\nlist = " + literal + " # mine\n\nmore = [1]\n"},
		{"an empty array replaced", "[t]\nlist = []\n", "[t]\nlist = " + literal + "\n"},
		{"added after a multi-line array", "[t]\nother = [\n  \"x\",\n]\n\n[u]\nlist = [\"u\"]\n",
			"[t]\nother = [\n  \"x\",\n]\nlist = " + literal + "\n\n[u]\nlist = [\"u\"]\n"},
		{"a header in another key's array isn't one", "[t]\nother = [\n  [\"u\"],\n]\nlist = [\"x\"]\n",
			"[t]\nother = [\n  [\"u\"],\n]\nlist = " + literal + "\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := write(t, tc.in)
			if err := setKey(path, "t", "list", value); err != nil {
				t.Fatal(err)
			}
			got, err := os.ReadFile(path)
			if err != nil || string(got) != tc.want {
				t.Errorf("file = %q, %v; want %q", got, err, tc.want)
			}
			var c struct{ T struct{ List []string } }
			if _, err := toml.Decode(string(got), &c); err != nil || !slices.Equal(c.T.List, value) {
				t.Errorf("read back %q, %v; want %q", c.T.List, err, value)
			}
		})
	}
}

func TestSetKeyWritesAnEmptyList(t *testing.T) {
	path := write(t, "[t]\nlist = [\n  \"x\",\n]\n")
	if err := setKey(path, "t", "list", []string(nil)); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "[t]\nlist = []\n" {
		t.Errorf("file = %q, %v", got, err)
	}
}

// A list that can't be written by replacing the key's value where it is is refused, the file as it was.
func TestSetKeyWritesNoListItCantPlace(t *testing.T) {
	for _, tc := range []struct{ name, in string }{
		{"a dotted key", "t.list = [\"x\"]\n"},
		{"an inline table", "t = { list = [\"x\"] }\n"},
		{"a quoted key", "[t]\n\"list\" = [\n  \"x\",\n]\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := write(t, tc.in)
			if err := setKey(path, "t", "list", []string{"a"}); err == nil {
				t.Error("no error")
			}
			if got, _ := os.ReadFile(path); string(got) != tc.in {
				t.Errorf("file = %q, want it unchanged", got)
			}
		})
	}
}

func TestLoadRelaySet(t *testing.T) {
	for in, want := range map[string]bool{"port = 0\n": false, "relay = \"none\"\n": true, "relay = \"https://example.org\"\n": true} {
		c, err := Load(write(t, in))
		if err != nil || c.RelaySet != want {
			t.Errorf("Load(%q): RelaySet = %v, %v; want %v", in, c.RelaySet, err, want)
		}
	}
}
