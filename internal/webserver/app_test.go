package webserver

import (
	"compress/gzip"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/alijdens/shit-observer/web"
)

func TestCachePolicy(t *testing.T) {
	for path, want := range map[string]string{
		line + "/assets/index-1.js": "public, max-age=31536000, immutable",
		line + "/":                  "no-cache",
		line + "/r/abc123":          "no-cache",
		line + "/frame.html":        "no-cache",
		"/favicon.svg":              "no-cache",
		// The manifest and the service workers, which a new version changes under the same names.
		"/manifest.webmanifest": "no-cache",
		"/sw.js":                "no-cache",
		line + "/sw.js":         "no-cache",
	} {
		if got := serve(t, request(http.MethodGet, path, nil)).Header().Get("Cache-Control"); got != want {
			t.Errorf("GET %s: Cache-Control = %q, want %q", path, got, want)
		}
	}
}

func TestUnchangedFilesAreNotModified(t *testing.T) {
	for _, path := range []string{line + "/", line + "/r/abc123", line + "/frame.html", line + "/assets/index-1.js", "/sw.js"} {
		t.Run(path, func(t *testing.T) {
			etag := serve(t, request(http.MethodGet, path, nil)).Header().Get("ETag")
			if etag == "" {
				t.Fatal("no ETag")
			}
			if w := serve(t, request(http.MethodGet, path, map[string]string{"If-None-Match": etag})); w.Code != http.StatusNotModified {
				t.Errorf("with its ETag: %d, want 304", w.Code)
			}
			if w := serve(t, request(http.MethodGet, path, map[string]string{"If-None-Match": `"other"`})); w.Code != http.StatusOK {
				t.Errorf("with another ETag: %d, want 200", w.Code)
			}
		})
	}
}

func TestTextIsGzippedForClientsThatAcceptIt(t *testing.T) {
	plain := serve(t, request(http.MethodGet, line+"/assets/big-1.js", nil))
	for _, tt := range []struct {
		acceptEncoding string
		gzipped        bool
	}{
		{"", false},
		{"gzip", true},
	} {
		t.Run(tt.acceptEncoding, func(t *testing.T) {
			w := serve(t, request(http.MethodGet, line+"/assets/big-1.js", map[string]string{"Accept-Encoding": tt.acceptEncoding}))
			if got := w.Header().Get("Vary"); got != "Accept-Encoding" {
				t.Errorf("Vary = %q, want Accept-Encoding", got)
			}
			if got := w.Header().Get("Content-Type"); got != "text/javascript; charset=utf-8" {
				t.Errorf("Content-Type = %q", got)
			}
			body := w.Body.String()
			if tt.gzipped {
				if got := w.Header().Get("Content-Encoding"); got != "gzip" {
					t.Fatalf("Content-Encoding = %q, want gzip", got)
				}
				if w.Header().Get("ETag") == plain.Header().Get("ETag") {
					t.Error("the gzipped file has the plain one's ETag")
				}
				zr, err := gzip.NewReader(w.Body)
				if err != nil {
					t.Fatal(err)
				}
				b, err := io.ReadAll(zr)
				if err != nil {
					t.Fatal(err)
				}
				body = string(b)
			} else if got := w.Header().Get("Content-Encoding"); got != "" {
				t.Errorf("Content-Encoding = %q, want none", got)
			}
			if body != string(bundle[inLine("assets/big-1.js")].Data) {
				t.Error("body isn't the file")
			}
		})
	}
}

// Gzip makes the test bundle's small files bigger, and a font is compressed already.
func TestFilesGzipDoesntShrinkAreSentAsTheyAre(t *testing.T) {
	for _, path := range []string{line + "/assets/index-1.js", line + "/assets/font-1.woff2"} {
		w := serve(t, request(http.MethodGet, path, map[string]string{"Accept-Encoding": "gzip"}))
		if got := w.Header().Get("Content-Encoding") + w.Header().Get("Vary"); got != "" {
			t.Errorf("GET %s: Content-Encoding and Vary = %q, want neither", path, got)
		}
	}
}

func TestAcceptsGzip(t *testing.T) {
	for _, tt := range []struct {
		headers []string
		want    bool
	}{
		{nil, false},
		{[]string{"gzip"}, true},
		{[]string{"GZIP"}, true},
		{[]string{"x-gzip"}, true},
		{[]string{"deflate, br"}, false},
		{[]string{"deflate", "gzip;q=0.5"}, true},
		{[]string{"gzip;q=0"}, false},
		{[]string{"gzip ; q=0.0"}, false},
		{[]string{"gzip;q=x"}, false},
		{[]string{"*"}, true},
		{[]string{"*;q=0"}, false},
		{[]string{"*, gzip;q=0"}, false},
		{[]string{"gzip;q=0, *"}, false},
		{[]string{"br;q=1, *;q=0.1"}, true},
	} {
		if got := acceptsGzip(tt.headers); got != tt.want {
			t.Errorf("acceptsGzip(%q) = %v, want %v", tt.headers, got, tt.want)
		}
	}
}

// Every file under assets/ is served as never changing, so its name must change with its content. Vite
// names them name-<hash>.ext.
func TestTheBundlesAssetsCarryAHash(t *testing.T) {
	hashed := regexp.MustCompile(`^` + inLine(`assets/[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$`))
	assets, err := fs.Glob(web.Dist(), inLine("assets/*"))
	if err != nil {
		t.Fatal(err)
	}
	if len(assets) == 0 {
		t.Fatal("no assets")
	}
	for _, name := range assets {
		if !hashed.MatchString(name) {
			t.Errorf("%s carries no hash", name)
		}
	}
}

func TestTheBundlesIndexShowsTheBusyTextUntilTheAppRenders(t *testing.T) {
	s, err := New(web.Dist())
	if err != nil {
		t.Fatal(err)
	}
	w := httptest.NewRecorder()
	s.mux.ServeHTTP(w, request(http.MethodGet, line+"/", nil))
	want := `<div id="root"><div class="app-loading"><span role="status" class="busy-text"><span class="busy-swipe" aria-hidden="true"></span><span class="busy-label">Opening…</span></span></div></div>`
	if !strings.Contains(w.Body.String(), want) {
		t.Errorf("index.html doesn't hold %s:\n%s", want, w.Body)
	}
}

// A line's app is its line's directory alone, so it can be kept and served as built; the root's own
// files sit beside it, outside any line.
func TestTheBundleKeepsItsLineApartFromTheRoot(t *testing.T) {
	var root []string
	entries, err := fs.ReadDir(web.Dist(), ".")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		root = append(root, e.Name())
	}
	want := []string{"favicon.svg", "icon-192.png", "icon-512.png", "icon-maskable-512.png", "manifest.webmanifest", "sw.js", "v"}
	if !slices.Equal(root, want) {
		t.Errorf("the bundle's root holds %q, want %q", root, want)
	}
	lines, err := fs.ReadDir(web.Dist(), "v")
	if err != nil || len(lines) != 1 || lines[0].Name() != line[len("/v/"):] {
		t.Errorf("the bundle's v/ holds %v, %v; want the line %d alone", lines, err, Line)
	}
	for _, name := range []string{"index.html", "frame.html", "sw.js"} {
		if _, err := fs.Stat(web.Dist(), inLine(name)); err != nil {
			t.Errorf("the line's app: %v", err)
		}
	}
}
