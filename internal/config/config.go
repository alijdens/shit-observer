// Package config reads a daemon's config file: where it keeps its data, and how browsers reach it.
// A harness has none of its own.
package config

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/BurntSushi/toml"
)

// DefaultPort is the port the web app is served on when the config doesn't name one. A var so the CLI's
// tests can give the daemons they start without a config file a free port, not one the machine's own
// daemon may hold.
var DefaultPort = 7331

// Config is a daemon's settings, every one of them set: what the file left out has its default.
type Config struct {
	// File is the file the config was read from, empty when there was none.
	File string
	// DataDir is the absolute directory the daemon keeps everything it writes in.
	DataDir string
	// Port is the loopback port the web app is served on; 0 is any free port. It's unused with a Relay.
	Port int
	// Relay is the origin of the relay the daemon reaches browsers through, such as
	// https://app.shit.observer, instead of serving the web app on loopback; empty for none.
	Relay string
	// RelaySet is whether the file has a relay key: without one, setup asks which transport to use.
	RelaySet bool
	// Update is the [update] table.
	Update Update
	// Edits is the [edits] table.
	Edits Edits
	// Files is the [files] table.
	Files Files
	// Owner is the [owner] table.
	Owner Owner
	// Guests is the [sharing] table.
	Guests Guests
	// Ignored are the file's keys this version doesn't know, such as a newer one's, in the file's order:
	// a table's, not each of its keys.
	Ignored []string
}

// Update is the [update] table.
type Update struct {
	// Check tells the daemon to ask its channel for a newer shit every day.
	Check bool
}

// Edits is the [edits] table: how the owner's edits of a shared doc are handled.
type Edits struct {
	// AgentMergesConflicts sends an edit that conflicts with the doc's changes to the agent to merge,
	// instead of to the owner.
	AgentMergesConflicts bool
}

// Files is the [files] table: which files a review opens without asking the owner.
// Only the terminal sets it.
type Files struct {
	// Open are the globs of the file names that open.
	Open []string
	// Ask are the globs of the file and folder names that ask.
	Ask []string
	// OpenOutside opens files outside the working directory and the allowed folders without asking.
	OpenOutside bool
	// Allow are the full paths of the files and folders the owner allowed, with ~/ expanded.
	Allow []string
}

// Owner is the [owner] table: who the owner is to the people they share a review with.
type Owner struct {
	// Name is what those people see the owner as, empty while there is none.
	Name string
}

// Guests is the [sharing] table: what the guests of the reviews the owner shares may do without the owner.
// Only the terminal sets it.
type Guests struct {
	// Approve asks the owner about each guest, instead of letting in whoever has a review's link.
	Approve bool
	// SendComments sends a guest's comment to the agent as it arrives, instead of when the owner sends it.
	SendComments bool
}

// Default is the config of a daemon without a config file.
func Default() (Config, error) {
	var c Config
	for _, s := range settings {
		if err := s.setDefault(&c); err != nil {
			return Config{}, err
		}
	}
	return c, nil
}

// DefaultFiles is the [files] table without a config file.
func DefaultFiles() Files {
	var c Config
	for _, s := range settings {
		if s.table == "files" {
			// A [files] default is a constant its own setting takes, which the tests check.
			_ = s.setDefault(&c)
		}
	}
	return c.Files
}

// DefaultDataDir is the current user's data directory for S.H.I.T.: $XDG_DATA_HOME/shit when set, else
// the platform's default.
func DefaultDataDir() (string, error) {
	// A relative value is ignored, as the XDG base directory spec says.
	if d := os.Getenv("XDG_DATA_HOME"); filepath.IsAbs(d) {
		return filepath.Join(d, "shit"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("data directory: %w", err)
	}
	if runtime.GOOS == "darwin" {
		return filepath.Join(home, "Library", "Application Support", "shit"), nil
	}
	return filepath.Join(home, ".local", "share", "shit"), nil
}

// DefaultPath is the default daemon's config file, in the user's config directory.
func DefaultPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", fmt.Errorf("config directory: %w", err)
	}
	return filepath.Join(dir, "shit", "config.toml"), nil
}

// LoadDefault loads the default daemon's config file, or returns the defaults when there is none.
func LoadDefault() (Config, error) {
	path, err := DefaultPath()
	if err != nil {
		return Config{}, err
	}
	c, err := Load(path)
	if errors.Is(err, fs.ErrNotExist) {
		return Default()
	}
	return c, err
}

// Load loads the config file at path. An error names the file and, when it is about one, the key. Keys
// it doesn't know are no error, but listed in Ignored.
func Load(path string) (Config, error) {
	c, err := Default()
	if err != nil {
		return Config{}, err
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return Config{}, err
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return Config{}, fmt.Errorf("config: %w", err)
	}
	f := newFile()
	md, err := toml.Decode(string(b), f.v.Interface())
	if err != nil {
		return Config{}, fmt.Errorf("%s: %w", path, err)
	}
	if err := c.apply(f, filepath.Dir(path)); err != nil {
		return Config{}, fmt.Errorf("%s: %w", path, err)
	}
	c.File = path
	// A key a newer shit added doesn't stop this one, and a typo is still warned about.
	c.Ignored = ignored(md.Undecoded())
	return c, nil
}

// ignored are the undecoded keys, without those inside a table that is itself undecoded, each once.
func ignored(undecoded []toml.Key) []string {
	var out []string
	seen := map[string]bool{}
	for _, k := range undecoded {
		inside := false
		for i := 1; i < len(k); i++ {
			if seen[k[:i].String()] {
				inside = true
				break
			}
		}
		if s := k.String(); !inside && !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out
}

// apply sets the keys f has on c, resolving paths against dir.
func (c *Config) apply(f file, dir string) error {
	for _, s := range settings {
		v, ok := f.value(s)
		if !ok {
			continue
		}
		if err := s.set(c, v, dir); err != nil {
			return err
		}
		if s.given != nil {
			*s.given(c) = true
		}
	}
	return nil
}

// NoRelay is the relay key's value for serving the web app on loopback.
const NoRelay = "none"

// HostedRelay is the hosted relay's origin, which setup offers as the default.
const HostedRelay = "https://app.shit.observer"

// resolve makes p absolute: ~/ is the home directory, and a relative path is relative to dir.
func resolve(p, dir string) (string, error) {
	if p == "" {
		return "", errors.New("empty")
	}
	if rest, ok := strings.CutPrefix(p, "~/"); ok {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", err
		}
		return filepath.Join(home, rest), nil
	}
	if filepath.IsAbs(p) {
		return filepath.Clean(p), nil
	}
	return filepath.Join(dir, p), nil
}
