package files

import (
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/alijdens/shit-observer/internal/config"
)

// Reason is why a Decision opens or asks.
type Reason int

const (
	// AllowedFile is a file listed in files.allow: it opens.
	AllowedFile Reason = iota + 1
	// MatchesOpen is a name matching files.open: it opens.
	MatchesOpen
	// MatchesAsk is a name, or a folder on the path, matching files.ask: it asks.
	MatchesAsk
	// Outside is a file outside the working directory and every allowed folder, with
	// files.open_outside off: it asks.
	Outside
	// NotInOpen is a name matching no files.open pattern: it asks.
	NotInOpen
)

// Decision is whether a file opens without the owner, and why.
type Decision struct {
	Opens  bool
	Reason Reason
	// Pattern is the files.ask pattern that matched, for MatchesAsk.
	Pattern string
	// Ext is the file's extension, with its dot, for NotInOpen; empty when it has none.
	Ext string
	// Path is the absolute path decided on: the real path, or the cleaned one when Err is set.
	Path string
	// Base is the real path of the folder the file may be read from: the deepest of the working
	// directory and the allowed folders that holds Path, or Path's own folder when none does. A read
	// goes through an os.Root opened there, so a file swapped after the decision can't lead outside it.
	Base string
	// Err wraps ErrUnresolvable when Path's symlinks couldn't be followed. It is set only when the
	// decision opens: a file that asks reveals nothing about where its path leads before approval.
	Err error
}

// Decide says whether the file at name opens in a review whose working directory is workdir, under
// rules, or asks the owner. name is absolute or relative to
// workdir. Every path that serves a file other than the shared doc goes through it, and so does sharing a
// doc outside workdir; a doc shared from inside it goes through Read alone. Base isn't the root of a review
// of an outside doc: it can be the doc's own folder, whose other files the rules may not open.
//
// It decides on the real path, so neither a symlink nor .. gets around the rules: the longest existing
// prefix is resolved through symlinks and the rest appended and cleaned. It reads nothing but names
// and links, and the caller reads the file through an os.Root at Base.
func Decide(rules config.Files, workdir, name string) Decision {
	if !filepath.IsAbs(name) {
		// Not filepath.Join, which would clean a .. before the symlink ahead of it is followed.
		name = workdir + "/" + name
	}
	real, err := resolve(name)
	if err != nil {
		real = filepath.Clean(name)
	}
	d := decide(rules, workdir, real)
	if d.Opens {
		d.Err = err
	}
	return d
}

func decide(rules config.Files, workdir, real string) Decision {
	dirs := []string{realOrClean(workdir)}
	var allowedFiles []string
	for _, entry := range rules.Allow {
		if !filepath.IsAbs(entry) {
			continue
		}
		p, err := resolve(entry)
		if err != nil {
			continue
		}
		info, err := os.Stat(p)
		switch {
		case err != nil:
		case info.IsDir():
			dirs = append(dirs, p)
		default:
			allowedFiles = append(allowedFiles, p)
		}
	}

	d := Decision{Path: real, Base: filepath.Dir(real)}
	inBase := false
	for _, dir := range dirs {
		if within(dir, real) && (!inBase || len(dir) > len(d.Base)) {
			d.Base, inBase = dir, true
		}
	}

	for _, f := range allowedFiles {
		if f == real {
			d.Opens, d.Reason = true, AllowedFile
			return d
		}
	}
	// Inside a base only the path from there counts, so a project under a dot folder doesn't ask for
	// every file.
	from := strings.TrimPrefix(real, "/")
	if inBase {
		from, _ = filepath.Rel(d.Base, real)
	}
	for _, elem := range strings.Split(from, "/") {
		if elem == "." || elem == "" {
			continue
		}
		if p, ok := match(rules.Ask, elem); ok {
			d.Reason, d.Pattern = MatchesAsk, p
			return d
		}
	}
	if !inBase && !rules.OpenOutside {
		d.Reason = Outside
		return d
	}
	if _, ok := match(rules.Open, filepath.Base(real)); ok {
		d.Opens, d.Reason = true, MatchesOpen
		return d
	}
	d.Reason, d.Ext = NotInOpen, filepath.Ext(real)
	return d
}

// match returns the first of patterns that name matches, case-insensitively.
func match(patterns []string, name string) (string, bool) {
	name = strings.ToLower(name)
	for _, p := range patterns {
		// The config refuses invalid patterns when it loads.
		if ok, _ := path.Match(strings.ToLower(p), name); ok {
			return p, true
		}
	}
	return "", false
}

func within(dir, p string) bool {
	rel, err := filepath.Rel(dir, p)
	return err == nil && filepath.IsLocal(rel)
}

func realOrClean(p string) string {
	if real, err := resolve(p); err == nil {
		return real
	}
	return filepath.Clean(p)
}

// maxLinks is how many symlinks resolve follows before taking the path for a loop, as
// filepath.EvalSymlinks does.
const maxLinks = 255

// resolve returns the absolute path p with the symlinks of its longest existing prefix followed, and
// the names past that prefix appended and cleaned. Unlike filepath.EvalSymlinks, it follows a dangling
// symlink to where it points, and a .. after a missing name leads back into the existing prefix, whose
// symlinks are then followed again. The error wraps ErrUnresolvable.
func resolve(p string) (string, error) {
	dest := "/"
	var missing []string
	links := 0
	for rest := p; rest != ""; {
		var name string
		name, rest, _ = strings.Cut(rest, "/")
		switch {
		case name == "" || name == ".":
			continue
		case name == ".." && len(missing) > 0:
			missing = missing[:len(missing)-1]
			continue
		case name == "..":
			dest = filepath.Dir(dest)
			continue
		case len(missing) > 0:
			missing = append(missing, name)
			continue
		}
		next := filepath.Join(dest, name)
		info, err := os.Lstat(next)
		if err != nil {
			if errors.Is(resolveError(err), ErrMissing) {
				missing = append(missing, name)
				continue
			}
			return "", unresolvable(err)
		}
		if info.Mode()&os.ModeSymlink == 0 {
			dest = next
			continue
		}
		if links++; links > maxLinks {
			return "", fmt.Errorf("%w: too many levels of symbolic links", ErrUnresolvable)
		}
		target, err := os.Readlink(next)
		if err != nil {
			return "", unresolvable(err)
		}
		if filepath.IsAbs(target) {
			dest = "/"
		}
		rest = target + "/" + rest
	}
	return filepath.Join(append([]string{dest}, missing...)...), nil
}
