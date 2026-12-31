package webserver

import (
	"cmp"
	"fmt"
	"io/fs"
	"net/http"
	"regexp"
	"strconv"
	"strings"

	"github.com/alijdens/shit-observer/internal/channel"
)

// Each line's app is served under a path of its own, /v/<line>/, its line being the protocol number it
// was built with, so that another line's app can be served beside it. A page's path without a line leads
// to the latest.

// Line is the line of the app this binary embeds: the protocol number it speaks.
const Line = channel.ProtocolVersion

// LinePath is the path line's app is served under, without its trailing slash, such as /v/4.
func LinePath(line uint32) string {
	return "/v/" + strconv.FormatUint(uint64(line), 10)
}

// A path under a line, the line written as a number, without a leading zero, and what follows it.
var underLine = regexp.MustCompile(`^/v/([1-9][0-9]*)(/.*)?$`)

// The paths of the app's pages below its line's path, as its router has them (web/src/appPages.ts): the
// home page, the pair page, the page a share link opens and a review.
var pagePath = regexp.MustCompile(`^/(?:(?:pair|join|i/[^/]+/r/[^/]+)/?)?$`)

// apps serves the app of each line it has under the line's path, the root's own files of the latest
// line's build (its manifest, icons and service worker), and redirects a page's path without a line to
// the latest. A path under a line it doesn't have gets a page saying which side to update, and any other
// path is 404.
type apps struct {
	// The one place that maps a line to the app served for it.
	lines  map[uint32]lineApp
	latest uint32
	root   *appFiles
	// Whether a path under a line it doesn't have redirects to the latest rather than being 404: for a
	// server whose instance speaks one line alone.
	redirectOtherLines bool
}

type lineApp struct {
	http.Handler
	// Whether it is served now, asked on each request; nil for always.
	served func() bool
}

// newApps serves bundle, a build of the app holding Line's under v/<Line>/ and the root's files at its
// root.
func newApps(bundle fs.FS) (*apps, error) {
	sub, err := fs.Sub(bundle, strings.TrimPrefix(LinePath(Line), "/"))
	if err != nil {
		return nil, err
	}
	app, err := appHandler(sub)
	if err != nil {
		return nil, fmt.Errorf("the app of line %d: %w", Line, err)
	}
	return &apps{
		lines:  map[uint32]lineApp{Line: {Handler: http.StripPrefix(LinePath(Line), app)}},
		latest: Line,
		root:   &appFiles{fsys: bundle, loaded: map[string]*appFile{}},
	}, nil
}

// keep serves app, the app of line, an older line than the latest, for as long as served says.
func (a *apps) keep(line uint32, app fs.FS, served func() bool) error {
	if line >= a.latest {
		return fmt.Errorf("line %d isn't older than the latest, %d", line, a.latest)
	}
	if _, ok := a.lines[line]; ok {
		return fmt.Errorf("line %d is served already", line)
	}
	h, err := appHandler(app)
	if err != nil {
		return fmt.Errorf("the app of line %d: %w", line, err)
	}
	a.lines[line] = lineApp{Handler: http.StripPrefix(LinePath(line), h), served: served}
	return nil
}

func (a *apps) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	p := r.URL.Path
	if m := underLine.FindStringSubmatch(p); m != nil {
		line, err := strconv.ParseUint(m[1], 10, 32)
		app, ok := a.lines[uint32(line)]
		ok = ok && (app.served == nil || app.served())
		switch rest := m[2]; {
		case err != nil:
			http.NotFound(w, r)
		case !ok && a.redirectOtherLines:
			redirect(w, r, LinePath(a.latest)+cmp.Or(rest, "/"))
		case !ok:
			// A relay that sent a line it lacks to the latest would send a page moving to its instance's
			// line round in a loop.
			serveMissingLine(w, uint32(line), a.latest)
		case rest == "":
			redirect(w, r, p+"/")
		default:
			app.ServeHTTP(w, r)
		}
		return
	}
	if strings.HasPrefix(p, "/v/") {
		http.NotFound(w, r)
		return
	}
	if pagePath.MatchString(p) {
		redirect(w, r, LinePath(a.latest)+p)
		return
	}
	name := strings.TrimPrefix(p, "/")
	if info, err := fs.Stat(a.root.fsys, name); name == "" || strings.Contains(name, "/") || err != nil || !info.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	f, err := a.root.get(name)
	if err != nil {
		http.Error(w, "unreadable file", http.StatusInternalServerError)
		return
	}
	f.serve(w, r, otherCacheControl)
}

// redirect sends r to path with its query, and the fragment the browser keeps, for this request only: a
// page without a line leads to whatever line is the latest at the time.
func redirect(w http.ResponseWriter, r *http.Request, path string) {
	if r.URL.RawQuery != "" {
		path += "?" + r.URL.RawQuery
	}
	w.Header().Set("Cache-Control", "no-store")
	http.Redirect(w, r, path, http.StatusTemporaryRedirect)
}
