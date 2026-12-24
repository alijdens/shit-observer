// Package tour writes the sample review `shit tour` gives a new owner, whose files ship in the binary and
// whose settings section is filled in from the settings in use.
package tour

import (
	"bytes"
	"embed"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"text/template"

	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/files"
)

// Dir is the folder Write writes, in the directory it's given.
const Dir = "shit-tour"

// Doc is the doc the agent shares, in Dir.
const Doc = "tour.md"

// The files the tour's text says what happens to, in Dir.
const (
	linkedDoc = "links.md"
	image     = "how-it-works.svg"
	notes     = ".private/notes.md"
)

// all: keeps .private, which embed leaves out otherwise.
//
//go:embed all:files
var embedded embed.FS

var doc = template.Must(template.ParseFS(embedded, "files/"+Doc))

// Settings are the [files] settings in use, as the daemon reports them.
type Settings struct {
	Files config.Files
	// File is the config file the daemon read or, when Found is false, where it looks for one.
	File  string
	Found bool
}

// ErrExists is Write's error when Dir is already there.
var ErrExists = errors.New(Dir + " already exists")

// Write writes Dir in workdir, the agent's working directory, which decides what opens in the review: the
// tour's doc, with its settings section filled in from s, and the files it links to. It refuses, with
// ErrExists, when Dir exists.
func Write(workdir string, s Settings) error {
	root := filepath.Join(workdir, Dir)
	if err := os.Mkdir(root, 0o755); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return fmt.Errorf("%w in %s", ErrExists, workdir)
		}
		return err
	}
	err := fs.WalkDir(embedded, "files", func(name string, d fs.DirEntry, err error) error {
		if err != nil || name == "files" || name == "files/"+Doc {
			return err
		}
		to := filepath.Join(root, filepath.FromSlash(strings.TrimPrefix(name, "files/")))
		if d.IsDir() {
			return os.Mkdir(to, 0o755)
		}
		b, err := embedded.ReadFile(name)
		if err != nil {
			return err
		}
		return os.WriteFile(to, b, 0o644)
	})
	if err != nil {
		return err
	}
	// Decided once the files are there, as the daemon decides: an allowed file counts only if it exists.
	var text bytes.Buffer
	if err := doc.Execute(&text, fill(workdir, s)); err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(root, Doc), text.Bytes(), 0o644)
}

type fileRow struct{ Name, What string }

// data is the doc template's: what the settings open, and what happens to each file the doc links to.
type data struct {
	Source              string
	Settings            []string
	Files               []fileRow
	Links, Image, Notes string
}

func fill(workdir string, s Settings) data {
	f := s.Files
	d := data{Source: "built in, since there is no config file at " + code(s.File) + " yet"}
	if s.Found {
		d.Source = "from " + code(s.File) + " and the built-in defaults"
	}
	d.Settings = append(d.Settings, "Open at once: names matching "+patterns(f.Open)+" (`files.open`), in this project and the folders you allowed.")
	if len(f.Ask) > 0 {
		d.Settings = append(d.Settings, "Ask first: names, or folders on the path, matching "+patterns(f.Ask)+" (`files.ask`), even in this project.")
	} else {
		d.Settings = append(d.Settings, "Nothing asks for its name or folder (`files.ask = []`).")
	}
	if f.OpenOutside {
		d.Settings = append(d.Settings, "Outside this project, files open by the same names (`files.open_outside = true`).")
	} else {
		d.Settings = append(d.Settings, "Outside this project, every file asks (`files.open_outside = false`).")
	}
	if len(f.Allow) > 0 {
		d.Settings = append(d.Settings, "Allowed by you: "+patterns(f.Allow)+" (`files.allow`). A file listed opens, and a folder listed works like this project.")
	}

	decide := func(name string) files.Decision { return files.Decide(f, workdir, filepath.Join(Dir, name)) }
	links, img, priv := decide(linkedDoc), decide(image), decide(notes)
	// A | ends a table's cell even in inline code.
	cell := func(d files.Decision) string { return strings.ReplaceAll(what(d), "|", `\|`) }
	d.Files = []fileRow{{linkedDoc, cell(links)}, {image, cell(img)}, {notes, cell(priv)}}
	d.Links = "opens in the review, and takes comments too."
	if !links.Opens {
		d.Links = "asks for your approval first, then opens in the review: " + why(links) + "."
	}
	if !img.Opens {
		d.Image = "With your settings it shows **Show image** instead, which asks for your approval: " + why(img) + "."
	}
	d.Notes = "asks for your approval first: " + why(priv) + ". Approve it where the agent runs, and it opens."
	if priv.Opens {
		d.Notes = "opens at once with your settings: " + why(priv) + ". With the defaults it would ask, being in a dot folder."
	}
	return d
}

// what says whether a file opens, and why.
func what(d files.Decision) string {
	if d.Opens {
		return "Opens: " + why(d) + "."
	}
	return "Asks: " + why(d) + "."
}

// why says why the daemon decided d.
func why(d files.Decision) string {
	switch d.Reason {
	case files.AllowedFile:
		return "it's listed in `files.allow`"
	case files.MatchesOpen:
		return "its name matches `files.open`, and nothing on its path matches `files.ask`"
	case files.MatchesAsk:
		return "its name or a folder on its path matches " + code(d.Pattern) + " in `files.ask`"
	case files.Outside:
		return "it's outside the agent's project, and `files.open_outside` is off"
	case files.NotInOpen:
		return "its name matches nothing in `files.open`"
	}
	return "the daemon couldn't tell"
}

func patterns(ps []string) string {
	if len(ps) == 0 {
		return "nothing"
	}
	quoted := make([]string, len(ps))
	for i, p := range ps {
		quoted[i] = code(p)
	}
	return strings.Join(quoted, ", ")
}

// code writes s as inline code, which a pattern or path never ends early.
func code(s string) string {
	if strings.Contains(s, "`") {
		return "`` " + s + " ``"
	}
	return "`" + s + "`"
}
