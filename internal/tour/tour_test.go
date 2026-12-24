package tour

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/internal/config"
)

func defaults() Settings {
	return Settings{Files: config.DefaultFiles(), File: "/home/me/.config/shit/config.toml"}
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// section is the doc's text from the heading named to the next one.
func section(doc, heading string) string {
	_, after, ok := strings.Cut(doc, "\n## "+heading+"\n")
	if !ok {
		return ""
	}
	s, _, _ := strings.Cut(after, "\n## ")
	return s
}

// The tour's files land in shit-tour/ as the binary holds them, the doc with its template filled in.
func TestWriteWritesTheTourFiles(t *testing.T) {
	work := t.TempDir()
	if err := Write(work, defaults()); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{linkedDoc, image, notes} {
		want, err := embedded.ReadFile("files/" + name)
		if err != nil {
			t.Fatal(err)
		}
		if got := read(t, filepath.Join(work, Dir, name)); got != string(want) {
			t.Errorf("%s = %q, want the embedded file", name, got)
		}
	}
	doc := read(t, filepath.Join(work, Dir, Doc))
	if strings.Contains(doc, "{{") || !strings.HasPrefix(doc, "# Welcome to S.H.I.T.\n") {
		t.Errorf("tour.md = %q, want its template filled in", doc)
	}
	for _, link := range []string{"](links.md)", "](how-it-works.svg)", "](.private/notes.md)"} {
		if !strings.Contains(doc, link) {
			t.Errorf("tour.md doesn't link %s", link)
		}
	}
	for _, heading := range []string{"Comment on a passage", "Watch the reply", "See what changed", "Resolve a thread", "Read the source", "Follow the links"} {
		if section(doc, heading) == "" {
			t.Errorf("tour.md has no section %q", heading)
		}
	}
	entries, err := os.ReadDir(filepath.Join(work, Dir))
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 4 {
		t.Errorf("shit-tour/ holds %d entries, want tour.md, links.md, the image and .private", len(entries))
	}
}

// An existing shit-tour/ is left as it is.
func TestWriteRefusesAnExistingTour(t *testing.T) {
	work := t.TempDir()
	mine := filepath.Join(work, Dir, Doc)
	if err := os.MkdirAll(filepath.Dir(mine), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(mine, []byte("mine"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := Write(work, defaults()); !errors.Is(err, ErrExists) {
		t.Fatalf("Write over an existing tour = %v, want ErrExists", err)
	}
	if got := read(t, mine); got != "mine" {
		t.Errorf("tour.md = %q, want it untouched", got)
	}
	if _, err := os.Stat(filepath.Join(work, Dir, linkedDoc)); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("links.md written beside an existing tour (%v)", err)
	}
}

// Under the defaults the settings section says what they open and ask for and where the config file
// would be, and the private notes ask, being in a dot folder.
func TestSettingsSectionUnderTheDefaults(t *testing.T) {
	work := t.TempDir()
	if err := Write(work, defaults()); err != nil {
		t.Fatal(err)
	}
	doc := read(t, filepath.Join(work, Dir, Doc))
	s := section(doc, "Which files open")
	for _, want := range []string{
		"built in, since there is no config file at `/home/me/.config/shit/config.toml` yet",
		"Open at once: names matching `*` (`files.open`)",
		"Ask first: names, or folders on the path, matching `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `.*` (`files.ask`)",
		"Outside this project, every file asks (`files.open_outside = false`).",
		"| `links.md` | Opens: its name matches `files.open`, and nothing on its path matches `files.ask`. |",
		"| `how-it-works.svg` | Opens:",
		"| `.private/notes.md` | Asks: its name or a folder on its path matches `.*` in `files.ask`. |",
	} {
		if !strings.Contains(s, want) {
			t.Errorf("the settings section lacks %q:\n%s", want, s)
		}
	}
	if strings.Contains(s, "files.allow") {
		t.Errorf("the settings section names files.allow, which is empty:\n%s", s)
	}
	if links := section(doc, "Follow the links"); !strings.Contains(links, "[Private notes](.private/notes.md) asks for your approval first") {
		t.Errorf("the links section doesn't say the notes ask:\n%s", links)
	}
}

// Settings that open the private notes make the doc say they open, and why; ones that make the linked
// doc and the image ask say so.
func TestSettingsSectionUnderLoosenedSettings(t *testing.T) {
	work := t.TempDir()
	s := Settings{
		Files: config.Files{Open: []string{"*.txt"}, Ask: []string{}, OpenOutside: true, Allow: []string{"/srv/docs"}},
		File:  "/home/me/shit.toml", Found: true,
	}
	if err := Write(work, s); err != nil {
		t.Fatal(err)
	}
	doc := read(t, filepath.Join(work, Dir, Doc))
	got := section(doc, "Which files open")
	for _, want := range []string{
		"from `/home/me/shit.toml` and the built-in defaults",
		"Nothing asks for its name or folder (`files.ask = []`).",
		"Outside this project, files open by the same names (`files.open_outside = true`).",
		"Allowed by you: `/srv/docs` (`files.allow`). A file listed opens, and a folder listed works like this project.",
		"| `links.md` | Asks: its name matches nothing in `files.open`. |",
		"| `.private/notes.md` | Asks: its name matches nothing in `files.open`. |",
	} {
		if !strings.Contains(got, want) {
			t.Errorf("the settings section lacks %q:\n%s", want, got)
		}
	}
	links := section(doc, "Follow the links")
	for _, want := range []string{
		"[Another doc](links.md) asks for your approval first",
		"With your settings it shows **Show image** instead",
	} {
		if !strings.Contains(links, want) {
			t.Errorf("the links section lacks %q:\n%s", want, links)
		}
	}

	open := filepath.Join(t.TempDir(), "open")
	if err := os.Mkdir(open, 0o755); err != nil {
		t.Fatal(err)
	}
	s.Files = config.Files{Open: []string{"*"}, Ask: []string{".*"}, Allow: []string{filepath.Join(open, Dir, notes)}}
	if err := Write(open, s); err != nil {
		t.Fatal(err)
	}
	doc = read(t, filepath.Join(open, Dir, Doc))
	if want := "| `.private/notes.md` | Opens: it's listed in `files.allow`. |"; !strings.Contains(section(doc, "Which files open"), want) {
		t.Errorf("the settings section lacks %q:\n%s", want, section(doc, "Which files open"))
	}
	if want := "[Private notes](.private/notes.md) opens at once with your settings: it's listed in `files.allow`."; !strings.Contains(section(doc, "Follow the links"), want) {
		t.Errorf("the links section lacks %q:\n%s", want, section(doc, "Follow the links"))
	}
}
