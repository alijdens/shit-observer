package webserver

import (
	"net/http"
	"net/url"
	"testing"
)

const (
	releasesURL = "https://github.example/owner/repo/releases/download"
	archive     = "shit-1.3.0-linux-amd64.tar.gz"
)

// downloadsHandler is relayHandler's relay, of version, with downloads.
func downloadsHandler(t *testing.T, version string) http.Handler {
	t.Helper()
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.HandleSite(&url.URL{Scheme: "https", Host: siteHost}, siteFiles); err != nil {
		t.Fatal(err)
	}
	s.HandleDownloads(releasesURL, version)
	h, err := s.Handler(&url.URL{Scheme: "https", Host: "app.shit.observer"})
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func TestDownloadsRedirectToTheRelease(t *testing.T) {
	h := downloadsHandler(t, "1.3.0")
	for _, tt := range []struct{ path, want, wantCache string }{
		{"/download/latest/SHA256SUMS", "/v1.3.0/SHA256SUMS", "no-cache"},
		{"/download/latest/" + archive, "/v1.3.0/" + archive, "no-cache"},
		{"/download/1.10.0/SHA256SUMS", "/v1.10.0/SHA256SUMS", "public, max-age=3600"},
		{"/download/1.2.0/shit-1.2.0-darwin-arm64.tar.gz", "/v1.2.0/shit-1.2.0-darwin-arm64.tar.gz", "public, max-age=3600"},
		{"/download/latest/SHA256SUMS?to=//evil.example", "/v1.3.0/SHA256SUMS", "no-cache"},
	} {
		for _, method := range []string{http.MethodGet, http.MethodHead} {
			w := serveOn(t, h, method, siteHost, tt.path)
			if got := w.Header().Get("Location"); w.Code != http.StatusFound || got != releasesURL+tt.want {
				t.Errorf("%s %s = %d to %q, want 302 to %q", method, tt.path, w.Code, got, releasesURL+tt.want)
			}
			if got := w.Header().Get("Cache-Control"); got != tt.wantCache {
				t.Errorf("%s %s: Cache-Control = %q, want %q", method, tt.path, got, tt.wantCache)
			}
		}
	}
}

func TestDownloadsRedirectNothingElse(t *testing.T) {
	h := downloadsHandler(t, "1.3.0")
	for _, path := range []string{
		"/download/",
		"/download/latest",
		"/download/latest/",
		"/download/" + archive,
		"/download//SHA256SUMS",
		"/download/latest/index.html",
		"/download/latest/sha256sums",
		"/download/latest/SHA256SUMS/",
		"/download/latest/SHA256SUMS%0a",
		"/download/latest/xSHA256SUMS",
		"/download/latest/" + archive + ".sig",
		"/download/latest/x" + archive,
		"/download/latest/shit-1.3.0-linux.tar.gz",
		"/download/latest/shit-1.3-linux-amd64.tar.gz",
		"/download/latest/shit-1.3.0-linux-..%2famd64.tar.gz",
		"/download/latest/shit-1.3.0-linux-amd64%3fx.tar.gz",
		"/download/latest/../SHA256SUMS",
		"/download/latest/..%2f..%2fSHA256SUMS",
		"/download/v1.3.0/SHA256SUMS",
		"/download/1.3/SHA256SUMS",
		"/download/01.3.0/SHA256SUMS",
		"/download/1.3.0-rc.1/SHA256SUMS",
		"/download/1.3.0%0a/SHA256SUMS",
		"/download/x1.3.0/SHA256SUMS",
		"/download/..%2f1.3.0/SHA256SUMS",
		"/download/1.3.0/x/SHA256SUMS",
		"/download/1.3.0@evil.example/SHA256SUMS",
		"/download/evil.example/SHA256SUMS",
	} {
		w := serveOn(t, h, http.MethodGet, siteHost, path)
		if got := w.Header().Get("Location"); w.Code != http.StatusNotFound || got != "" {
			t.Errorf("GET %s = %d to %q, want 404", path, w.Code, got)
		}
	}
	if w := serveOn(t, h, http.MethodPost, siteHost, "/download/latest/SHA256SUMS"); w.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST = %d, want 405", w.Code)
	}
	w := serveOn(t, h, http.MethodGet, "app.shit.observer", "/download/latest/SHA256SUMS")
	if got := w.Header().Get("Location"); got == releasesURL+"/v1.3.0/SHA256SUMS" {
		t.Error("the app host redirects downloads")
	}
}

// A local build's version has no release, but another version's path doesn't depend on it.
func TestDownloadsOfABuildThatIsntARelease(t *testing.T) {
	for _, version := range []string{"", "latest", "1.3.0+5.gabc123def456", "dev"} {
		h := downloadsHandler(t, version)
		if w := serveOn(t, h, http.MethodGet, siteHost, "/download/latest/SHA256SUMS"); w.Code != http.StatusNotFound {
			t.Errorf("latest of a relay of version %q = %d, want 404", version, w.Code)
		}
		if w := serveOn(t, h, http.MethodGet, siteHost, "/download/1.3.0/SHA256SUMS"); w.Code != http.StatusFound {
			t.Errorf("1.3.0 of a relay of version %q = %d, want 302", version, w.Code)
		}
	}
}

func TestHandlerRefusesDownloadsWithoutASite(t *testing.T) {
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	s.HandleDownloads(releasesURL, "1.3.0")
	if _, err := s.Handler(&url.URL{Scheme: "https", Host: "app.shit.observer"}); err == nil {
		t.Error("Handler succeeded with downloads and no site")
	}
}
