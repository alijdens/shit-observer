package config

import (
	"path/filepath"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/integrations"
)

// The repo's dev/shit.toml keeps its data out of the repo it reviews, in a data dir that names its plugin
// shit-dev, and has no key this version ignores.
func TestDevConfig(t *testing.T) {
	env(t)
	repo, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatal(err)
	}
	c, err := Load(filepath.Join(repo, "dev", "shit.toml"))
	if err != nil {
		t.Fatal(err)
	}
	if rel, err := filepath.Rel(repo, c.DataDir); err != nil || !strings.HasPrefix(rel, "..") {
		t.Errorf("data_dir = %q, want it outside the repo %s", c.DataDir, repo)
	}
	if got := integrations.PluginName(false, c.DataDir); got != "shit-dev" {
		t.Errorf("plugin name = %q, want shit-dev", got)
	}
	if c.Ignored != nil {
		t.Errorf("ignored keys = %q, want none", c.Ignored)
	}
}
