package reviews

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/store"
)

// Opened is a file OpenFile serves.
type Opened struct {
	files.File
	// Path is the file as the owner sees it: the link resolved
	// before symlinks, from the review's root inside it, ~/… or absolute outside, with slashes.
	Path string
	// SharedDoc tells whether it is the review's shared doc.
	SharedDoc bool
	// Line is the line the link names, from 1; 0 for none.
	Line int
	// Fragment is the link's #fragment, percent-decoded, without the #; empty for none or a line.
	Fragment string
	// Version is the file's latest version, Content's, once it joined the review; nil for an image.
	Version *store.DocVersion
	// Placements are the placements of the file's threads in Version.
	Placements []store.Placement
	// Passages are the file's passages, each where it is in Version.
	Passages []store.Passage
	// realPath is the file's real path, which the browser never gets, as needsApproval's.
	realPath string
}

// needsApproval is a file that asks the owner, whether or not it exists, which OpenFile turns into an
// access request.
type needsApproval struct {
	review string
	// doc is the review's shared doc, as the owner sees it.
	doc string
	// path is the file as the owner sees it, as Opened's.
	path string
	// decision is why it asks, and the base an approval reads it through. Its Path is the real path,
	// which the browser never gets: it would reveal where a symlink points.
	decision files.Decision
}

func (e *needsApproval) Error() string { return e.path + ": waits for the owner's approval" }

// ErrNeedsApproval refuses a file that waits for the owner's approval when OpenFile is to make no request.
var ErrNeedsApproval = errors.New("it waits for the owner's approval")

// openFileError is OpenFile's refusal of the file at path, shown as the owner sees it.
type openFileError struct {
	path string
	err  error
}

func (e *openFileError) Error() string { return e.path + ": " + e.err.Error() }
func (e *openFileError) Unwrap() error { return e.err }

// OpenFile opens the file a link names, written in the file from: link as
// written, and from as the review or an earlier OpenFile answered its path. A relative link is tried
// from from's folder, then from the review's root when the first doesn't exist and opens, and the
// second opens. An empty from stands for the shared doc. Any other from's folder is used whatever the
// decision on from itself, so a reload of a file that asks reaches it again, and the answer, about the
// file the link names alone, reveals nothing about from. Every file
// but the shared doc goes through files.Decide on its real path, and opens only if the decision says so, the
// owner approved it in this review or it is a file of the review. Any other is a *Waiting, with the
// access request it made for by, the browser asking, or joined; or ErrTooManyRequests, when by has as
// many waiting as it may. With noRequest it makes or joins none, and is refused with ErrNeedsApproval
// instead. The other refusals wrap files' errors, naming the file
// as shown, which an *openFileError holds. A markdown or text file it opens joins the review, and is
// recorded as it was read. It returns store.ErrNotFound for an
// unknown review, and a *Refusal for a link that names no file.
func (s *Service) OpenFile(ctx context.Context, handle, from, link string, by store.DeviceRef, noRequest bool) (Opened, error) {
	r, err := s.review(ctx, handle)
	if err != nil {
		return Opened{}, err
	}
	l, err := parseLink(link)
	if err != nil {
		return Opened{}, &Refusal{err}
	}
	o, err := s.reviewOpener(ctx, r)
	if err != nil {
		return Opened{}, err
	}

	dir := filepath.Dir(o.sharedDoc)
	if from != "" {
		if p, ok := o.abs(from, r.RootDir); ok {
			dir = filepath.Dir(filepath.Clean(p))
		}
	}
	f, err := o.openLink(l, dir)
	var asks *needsApproval
	if errors.As(err, &asks) && noRequest {
		return Opened{}, &openFileError{asks.path, ErrNeedsApproval}
	}
	if errors.As(err, &asks) {
		req, err := s.askAccess(asks, by)
		if err != nil {
			return Opened{}, &openFileError{asks.path, err}
		}
		return Opened{}, &Waiting{req}
	}
	if err != nil {
		return Opened{}, err
	}
	f.Line = l.line
	if f.Kind == files.Markdown {
		f.Fragment = l.fragment
	}
	return s.join(ctx, r, f)
}

// opener opens the files of a review's links.
type opener struct {
	review store.Review
	rules  config.Files
	// sharedDoc is the shared doc's path: its real path when it was shared.
	sharedDoc string
	// joined are the real paths the review's other files joined with, which open whatever the rules say.
	joined map[string]bool
	// home is the owner's home folder, empty when unknown.
	home string
	// approved returns the folder a file the owner approved in the review is read through, by its real
	// path, and whether they did.
	approved func(real string) (base string, ok bool)
}

// opener opens the files of r's links under the rules in use and the owner's approvals, joined being the
// real paths r's other files joined with.
func (s *Service) opener(r store.Review, joined map[string]bool) opener {
	o := opener{review: r, rules: s.fileRules(), sharedDoc: docFile(r), joined: joined}
	o.approved = func(real string) (string, bool) { return s.approvedBase(r.Handle, real) }
	// Without a home, ~ leads nowhere.
	o.home, _ = os.UserHomeDir()
	return o
}

// openLink opens the file l names, written in a file in the folder dir: a relative one from dir, then from the
// review's root when the first doesn't exist and opens, and the second opens.
func (o opener) openLink(l fileLink, dir string) (Opened, error) {
	p, ok := o.abs(l.path, dir)
	if !ok {
		return Opened{}, &openFileError{l.path, files.ErrMissing}
	}
	f, err := o.open(p)
	if errors.Is(err, files.ErrMissing) && !filepath.IsAbs(l.path) && !isHome(l.path) {
		var asks *needsApproval
		second, err2 := o.open(o.review.RootDir + "/" + l.path)
		if !errors.Is(err2, files.ErrMissing) && !errors.As(err2, &asks) {
			return second, err2
		}
	}
	return f, err
}

// open opens the file at p, absolute and not cleaned, so files.Decide follows its symlinks before its
// ..s.
func (o opener) open(p string) (Opened, error) {
	return o.openDecided(o.shown(filepath.Clean(p)), files.Decide(o.rules, o.review.RootDir, p))
}

// openDecided opens the file d decided on, shown to the owner as shown.
func (o opener) openDecided(shown string, d files.Decision) (Opened, error) {
	base := d.Base
	approvedBase, approved := o.approved(d.Path)
	switch {
	case d.Path == o.sharedDoc:
		// The agent shared it, so it doesn't go through the decision again.
		base, _ = docAt(o.review)
	case isOutside(o.review) && shown == o.shown(o.sharedDoc):
		// Its path is the shared doc's, so what it leads to now would show in the doc's place.
		return Opened{}, &openFileError{shown, files.ErrLeadsElsewhere}
	case !d.Opens && approved:
		// Read through the base of the decision the owner approved. A missing file is told only now.
		base = approvedBase
	case !d.Opens && o.joined[d.Path]:
		// A file of the review opened or the owner approved it at this real path when it joined, and it
		// stays openable while the review exists, past the daemon's memory of the approval, read from its
		// own folder. A shown path that now leads elsewhere is decided again.
		base = filepath.Dir(d.Path)
	case !d.Opens:
		return Opened{}, &needsApproval{review: o.review.Handle, doc: o.shown(o.sharedDoc), path: shown, decision: d}
	case d.Err != nil:
		return Opened{}, &openFileError{shown, d.Err}
	}
	f, err := files.Open(base, d.Path)
	if err != nil {
		return Opened{}, &openFileError{shown, err}
	}
	return Opened{File: f, Path: shown, SharedDoc: d.Path == o.sharedDoc, realPath: d.Path}, nil
}

// abs is the path p as a link or an answer writes it, made absolute without cleaning it: ~ and ~/… in
// the home folder, a relative path in dir. It's false for ~ without a home.
func (o opener) abs(p, dir string) (string, bool) {
	switch {
	case filepath.IsAbs(p):
		return p, true
	case isHome(p):
		return o.home + strings.TrimPrefix(p, "~"), o.home != ""
	}
	return dir + "/" + p, true
}

func isHome(p string) bool { return p == "~" || strings.HasPrefix(p, "~/") }

// shown is the clean absolute path p as the owner sees it.
func (o opener) shown(p string) string { return shownPath(o.review.RootDir, o.home, p) }

// shownPath is the clean absolute path p as the owner of the home folder home, empty when unknown, sees it in
// a review rooted at root.
func shownPath(root, home, p string) string {
	if rel, err := filepath.Rel(root, p); err == nil && filepath.IsLocal(rel) {
		return filepath.ToSlash(rel)
	}
	if home != "" {
		if rel, err := filepath.Rel(home, p); err == nil && filepath.IsLocal(rel) {
			return filepath.ToSlash(filepath.Join("~", rel))
		}
	}
	return filepath.ToSlash(p)
}

// fileLink is a link to a file, parsed.
type fileLink struct {
	// path is percent-decoded, without the line, query or fragment.
	path     string
	line     int
	fragment string
}

var (
	lineSuffix   = regexp.MustCompile(`^(.+):([1-9][0-9]{0,8})$`)
	lineFragment = regexp.MustCompile(`^L([1-9][0-9]{0,8})(?:-L?[0-9]+)?$`)
)

// parseLink reads a link to a file: its path, then :<line>, ?<query> (ignored), and #L<line>,
// #L<line>-L<line> or #<fragment>.
func parseLink(link string) (fileLink, error) {
	rest, fragment, _ := strings.Cut(link, "#")
	rest, _, _ = strings.Cut(rest, "?")
	var l fileLink
	if m := lineFragment.FindStringSubmatch(fragment); m != nil {
		l.line, _ = strconv.Atoi(m[1])
	} else {
		l.fragment = unescape(fragment)
	}
	if m := lineSuffix.FindStringSubmatch(rest); m != nil {
		rest = m[1]
		if l.line == 0 {
			l.line, _ = strconv.Atoi(m[2])
		}
	}
	l.path = unescape(rest)
	if l.path == "" {
		return fileLink{}, fmt.Errorf("the link %q names no file", link)
	}
	return l, nil
}

// unescape percent-decodes s, or keeps it as it is when it isn't, such as a name with a % of its own.
func unescape(s string) string {
	if u, err := url.PathUnescape(s); err == nil {
		return u
	}
	return s
}
