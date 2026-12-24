package webserver

import (
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"reflect"
	"strings"
	"testing"
	"testing/fstest"
)

var siteFiles = fstest.MapFS{
	"index.html":      {Data: []byte("<!doctype html><title>site</title>")},
	"demo.html":       {Data: []byte("<!doctype html><title>demo</title>")},
	"frame.html":      {Data: []byte("<!doctype html><title>demo frame</title>")},
	"assets/demo.js":  {Data: []byte("demo()")},
	"docs/index.html": {Data: []byte("<!doctype html><title>docs</title>")},
	"_headers": {Data: []byte(`# Written by make site.
/assets/*
  Access-Control-Allow-Origin: *

/frame.html
  Content-Security-Policy: sandbox allow-scripts; default-src 'none'
	X-Frame-Options: SAMEORIGIN
/docs/
  X-Docs: yes
`)},
}

const siteHost = "shit.observer"

// relayHandler is what a relay serves: the app at https://app.shit.observer, with /ws, /relay/accept/{token}
// for programs and /health on any host, and the site at https://shit.observer.
func relayHandler(t *testing.T) http.Handler {
	t.Helper()
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	endpoint := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "endpoint") })
	s.Handle("/ws", endpoint)
	s.HandleForPrograms("/relay/accept/{token}", endpoint)
	s.HandleAnyHost("GET /health", endpoint)
	if err := s.HandleSite(&url.URL{Scheme: "https", Host: siteHost}, siteFiles); err != nil {
		t.Fatal(err)
	}
	h, err := s.Handler(&url.URL{Scheme: "https", Host: "app.shit.observer"})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func serveOn(t *testing.T, h http.Handler, method, host, path string) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, path, nil)
	r.Host = host
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w
}

func TestSiteServesItsFilesWithTheirHeaders(t *testing.T) {
	h := relayHandler(t)
	for _, tt := range []struct {
		path, wantBody string
		wantHeader     http.Header
	}{
		{"/", "<!doctype html><title>site</title>", http.Header{}},
		{"/demo.html", "<!doctype html><title>demo</title>", http.Header{}},
		{"/assets/demo.js", "demo()", http.Header{"Access-Control-Allow-Origin": {"*"}}},
		{"/frame.html", "<!doctype html><title>demo frame</title>", http.Header{
			"Content-Security-Policy": {"sandbox allow-scripts; default-src 'none'"},
			"X-Frame-Options":         {"SAMEORIGIN"},
		}},
		{"/docs/", "<!doctype html><title>docs</title>", http.Header{"X-Docs": {"yes"}}},
	} {
		t.Run(tt.path, func(t *testing.T) {
			w := serveOn(t, h, http.MethodGet, siteHost, tt.path)
			if w.Code != http.StatusOK || w.Body.String() != tt.wantBody {
				t.Fatalf("= %d %q, want 200 %q", w.Code, w.Body, tt.wantBody)
			}
			got := http.Header{}
			for _, k := range []string{"Access-Control-Allow-Origin", "Content-Security-Policy", "X-Frame-Options", "X-Docs"} {
				if v := w.Header().Values(k); v != nil {
					got[k] = v
				}
			}
			if !reflect.DeepEqual(got, tt.wantHeader) {
				t.Errorf("headers = %v, want %v", got, tt.wantHeader)
			}
		})
	}
}

// The site host serves the site's files and nothing else: not the app, its endpoints or the headers
// file, and the app host serves none of the site's files.
func TestSiteAndAppKeepToTheirHosts(t *testing.T) {
	h := relayHandler(t)
	for _, tt := range []struct {
		name, method, host, path string
		wantCode                 int
		wantBody                 string
	}{
		{"an app page on the site", http.MethodGet, siteHost, line + "/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG", 404, ""},
		{"an app page without a line on the site", http.MethodGet, siteHost, "/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG", 404, ""},
		{"the app's root files on the site", http.MethodGet, siteHost, "/sw.js", 404, ""},
		{"an endpoint on the site", http.MethodGet, siteHost, "/ws", 404, ""},
		{"a program endpoint on the site", http.MethodGet, siteHost, "/relay/accept/t0k3n", 404, ""},
		{"an any-host endpoint on the site", http.MethodGet, siteHost, "/health", 404, ""},
		{"the headers file", http.MethodGet, siteHost, "/_headers", 404, ""},
		{"a directory without an index", http.MethodGet, siteHost, "/assets/", 404, ""},
		{"a directory as a file", http.MethodGet, siteHost, "/docs", 404, ""},
		{"a write to the site", http.MethodPost, siteHost, "/", 405, ""},
		{"a site page on the app", http.MethodGet, "app.shit.observer", "/demo.html", 404, ""},
		{"a site page under the app's line", http.MethodGet, "app.shit.observer", line + "/demo.html", 200, "<!doctype html><title>app</title>"},
		{"the frame on the app", http.MethodGet, "app.shit.observer", line + "/frame.html", 200, "<!doctype html><title>frame</title>"},
		{"another host", http.MethodGet, "evil.example", "/", http.StatusMisdirectedRequest, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			w := serveOn(t, h, tt.method, tt.host, tt.path)
			if w.Code != tt.wantCode || (tt.wantBody != "" && w.Body.String() != tt.wantBody) {
				t.Errorf("%s %s on %s = %d %q, want %d %q", tt.method, tt.path, tt.host, w.Code, w.Body, tt.wantCode, tt.wantBody)
			}
		})
	}
}

func TestHandleSiteNeedsAnIndexAHeadersFileAndAnOrigin(t *testing.T) {
	without := func(name string) fstest.MapFS {
		fs := fstest.MapFS{}
		for k, v := range siteFiles {
			if k != name {
				fs[k] = v
			}
		}
		return fs
	}
	site := &url.URL{Scheme: "https", Host: siteHost}
	for _, tt := range []struct {
		name   string
		origin *url.URL
		files  fstest.MapFS
	}{
		{"no index.html", site, without("index.html")},
		{"no _headers", site, without("_headers")},
		{"a bad _headers", site, fstest.MapFS{"index.html": {}, "_headers": {Data: []byte("  X-A: b\n")}}},
		{"an origin with a path", &url.URL{Scheme: "https", Host: siteHost, Path: "/site"}, siteFiles},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s, err := New(bundle)
			if err != nil {
				t.Fatal(err)
			}
			if err := s.HandleSite(tt.origin, tt.files); err == nil {
				t.Error("HandleSite succeeded")
			}
		})
	}
}

func TestHandlerRefusesASiteOnTheAppsHost(t *testing.T) {
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	app := &url.URL{Scheme: "https", Host: "app.shit.observer"}
	if err := s.HandleSite(app, siteFiles); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Handler(app); err == nil {
		t.Error("Handler succeeded with the site on the app's host")
	}
}

func TestParseHeaders(t *testing.T) {
	rules, err := parseHeaders("/a\n  X-One: 1\n  X-One: 2\n\n# a comment\n/b/*\n\tX-Two: two: parts\n")
	if err != nil {
		t.Fatal(err)
	}
	want := []headerRule{
		{"/a", http.Header{"X-One": {"1", "2"}}},
		{"/b/*", http.Header{"X-Two": {"two: parts"}}},
	}
	if !reflect.DeepEqual(rules, want) {
		t.Errorf("rules = %v, want %v", rules, want)
	}

	for _, bad := range []string{
		"  X-A: b\n",     // a header before any path
		"a.html\n",       // not a path
		"/a/*/b\n",       // a * before the end
		"/a\n  X-A\n",    // no colon
		"/a\n  : b\n",    // no name
		"/a\n  X A: b\n", // a space in the name
	} {
		if _, err := parseHeaders(bad); err == nil || !strings.Contains(err.Error(), "line") {
			t.Errorf("parseHeaders(%q) = %v, want an error naming the line", bad, err)
		}
	}
}
