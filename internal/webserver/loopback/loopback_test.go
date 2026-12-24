package loopback

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/alijdens/shit-observer/internal/webserver"
)

func TestServesOnLoopbackOnly(t *testing.T) {
	line := webserver.LinePath(webserver.Line)
	s, err := New(0, fstest.MapFS{line[1:] + "/index.html": {Data: []byte("<!doctype html><title>app</title>")}})
	if err != nil {
		t.Fatal(err)
	}
	h := s.Hook()
	if err := h.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := h.Stop(context.Background()); err != nil {
			t.Error(err)
		}
	})
	host, port, err := net.SplitHostPort(strings.TrimPrefix(s.Origin(), "http://"))
	if err != nil || host != "127.0.0.1" {
		t.Fatalf("Origin = %q, want http://127.0.0.1:<port>", s.Origin())
	}
	if port == "0" || port != strconv.Itoa(s.Port()) {
		t.Errorf("Origin = %q, Port = %d, want the bound port in both", s.Origin(), s.Port())
	}

	// Loopback sends no notifications, and says so where the app would otherwise get its own page.
	resp, err := http.Get(s.Origin() + "/push/key")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if b, err := io.ReadAll(resp.Body); err != nil || resp.StatusCode != http.StatusOK || string(b) != `{"key":null}` {
		t.Errorf("GET /push/key = %s %q, %v; want 200 {\"key\":null}", resp.Status, b, err)
	}

	// The app reads the line of its server's latest app from /health, which on loopback is its own.
	resp, err = http.Get(s.Origin() + "/health")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var health struct {
		ProtocolVersion uint32 `json:"protocol_version"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil || resp.StatusCode != http.StatusOK || health.ProtocolVersion != webserver.Line {
		t.Errorf("GET /health = %s %+v, %v; want 200 with protocol_version %d", resp.Status, health, err, webserver.Line)
	}

	resp, err = http.Get(s.Origin() + line + "/r/abc")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK || resp.Header.Get("Content-Security-Policy") == "" {
		t.Errorf("GET %s/r/abc = %s, CSP %q; want 200 behind the guards", line, resp.Status, resp.Header.Get("Content-Security-Policy"))
	}

	// The daemon serves its own line's app for any line, and for a page without one.
	noRedirect := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for path, want := range map[string]string{"/v/9999/pair": line + "/pair", "/pair": line + "/pair"} {
		resp, err := noRedirect.Get(s.Origin() + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusTemporaryRedirect || resp.Header.Get("Location") != want {
			t.Errorf("GET %s = %s to %q, want 307 to %q", path, resp.Status, resp.Header.Get("Location"), want)
		}
	}

	// The guard tests of package webserver build their own chain; this one goes through the listener.
	r, err := http.NewRequest(http.MethodGet, s.Origin()+line+"/r/abc", nil)
	if err != nil {
		t.Fatal(err)
	}
	r.Host = "evil.example"
	resp, err = http.DefaultClient.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusMisdirectedRequest {
		t.Errorf("GET with Host evil.example = %s, want 421 from the guard", resp.Status)
	}
}
