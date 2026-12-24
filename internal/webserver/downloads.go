package webserver

import (
	"net/http"
	"regexp"
	"strings"
)

const downloadsPrefix = "/download/"

var (
	releaseVersion = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
	// What release/build.sh writes for a release.
	releaseFile = regexp.MustCompile(`^(SHA256SUMS|shit-(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)-[a-z0-9]+-[a-z0-9]+\.tar\.gz)$`)
)

// downloads redirects the paths older copies of shit and of the install script download from to the GitHub
// releases.
type downloads struct {
	releases string
	version  string
}

// HandleDownloads redirects, on the site's host, /download/<version>/<file> to the file of that version's
// release, <releases>/v<version>/<file>, and /download/latest/<file> to version's, the server's own; with a
// version that isn't a release's, latest is 404. It is called before the server starts, with HandleSite.
func (s *Server) HandleDownloads(releases, version string) {
	s.downloads = &downloads{releases: releases, version: version}
}

func (d *downloads) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	version, file, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, downloadsPrefix), "/")
	// An hour rather than for good, so that the releases can move.
	cacheControl := "public, max-age=3600"
	if version == "latest" {
		version, cacheControl = d.version, otherCacheControl
	}
	// The target is made of these two alone, so nothing else of the request reaches it.
	if !releaseVersion.MatchString(version) || !releaseFile.MatchString(file) {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Cache-Control", cacheControl)
	http.Redirect(w, r, d.releases+"/v"+version+"/"+file, http.StatusFound)
}
