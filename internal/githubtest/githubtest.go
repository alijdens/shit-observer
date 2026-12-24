// Package githubtest stands in for GitHub's downloads of a repo's releases, in tests.
package githubtest

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"
)

// Releases is a repo's releases, laid out as GitHub's: a file of the latest release redirects to the same file
// of its version's, and that one to where it is stored, on another host.
type Releases struct {
	// URL is the page of the releases, https://github.com/<owner>/<repo>/releases on GitHub.
	URL string

	mu       sync.Mutex
	latest   string
	releases map[string]map[string][]byte
	asked    []string
}

// Serve serves a repo with no releases until the test ends.
func Serve(t testing.TB) *Releases {
	t.Helper()
	r := &Releases{releases: map[string]map[string][]byte{}}
	storage := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		version, file, _ := strings.Cut(strings.TrimPrefix(req.URL.Path, "/stored/"), "/")
		b, ok := r.file(version, file)
		if !ok {
			http.NotFound(w, req)
			return
		}
		w.Write(b)
	}))
	t.Cleanup(storage.Close)
	const page = "/owner/repo/releases"
	github := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		path, ok := strings.CutPrefix(req.URL.Path, page+"/")
		if !ok {
			http.NotFound(w, req)
			return
		}
		r.mu.Lock()
		r.asked = append(r.asked, path)
		latest := r.latest
		r.mu.Unlock()
		if file, ok := strings.CutPrefix(path, "latest/download/"); ok && latest != "" {
			http.Redirect(w, req, page+"/download/v"+latest+"/"+file, http.StatusFound)
			return
		}
		tagged, ok := strings.CutPrefix(path, "download/v")
		version, file, _ := strings.Cut(tagged, "/")
		if _, stored := r.file(version, file); !ok || !stored {
			http.NotFound(w, req)
			return
		}
		http.Redirect(w, req, storage.URL+"/stored/"+version+"/"+file, http.StatusFound)
	}))
	t.Cleanup(github.Close)
	r.URL = github.URL + page
	return r
}

// Publish publishes version's release with its files, by name, in place of an earlier one, and marks it the latest.
func (r *Releases) Publish(version string, files map[string][]byte) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.releases[version] = files
	r.latest = version
}

// Asked is the paths under URL asked for so far, in order, those GitHub's own redirects led to included.
func (r *Releases) Asked() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.asked)
}

func (r *Releases) file(version, name string) ([]byte, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	b, ok := r.releases[version][name]
	return b, ok
}
