package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/cmdline"
	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/socket/sockettest"
)

// `shit tour` writes the tour here with the settings of the daemon it talks to, prints the agent's
// instructions, and refuses to write it again.
func TestTourWritesWithTheDaemonsSettings(t *testing.T) {
	setSocketEnv(t)
	file := filepath.Join(t.TempDir(), "shit.toml")
	writeFile(t, file, "[files]\nask = []\n")
	cfg, err := config.Load(file)
	if err != nil {
		t.Fatal(err)
	}
	cfg.DataDir = sockettest.TempDir(t)
	startLiveConfigDaemon(t, config.NewLive(cfg))
	work := t.TempDir()
	t.Chdir(work)

	var out bytes.Buffer
	if err := run(t.Context(), &out, []string{"tour"}); err != nil {
		t.Fatal(err)
	}
	if want := tourInstructions(cmdline.Self()); out.String() != want {
		t.Errorf("tour printed %q, want %q", out.String(), want)
	}
	for _, want := range []string{"Share shit-tour/tour.md", "rm -r shit-tour", "config set", "access approve"} {
		if !strings.Contains(out.String(), want) {
			t.Errorf("tour's instructions lack %q", want)
		}
	}
	b, err := os.ReadFile(filepath.Join(work, "shit-tour", "tour.md"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"from `" + file + "`", "[Private notes](.private/notes.md) opens at once with your settings"} {
		if !strings.Contains(string(b), want) {
			t.Errorf("tour.md lacks %q, from the daemon's settings:\n%s", want, b)
		}
	}

	err = run(t.Context(), &bytes.Buffer{}, []string{"tour"})
	if err == nil || !strings.Contains(err.Error(), "shit-tour already exists in "+work) {
		t.Errorf("a second tour = %v, want it refused as existing", err)
	}
}
