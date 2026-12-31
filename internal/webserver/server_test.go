package webserver

import (
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"testing/fstest"
)

// line is the path of the app the bundle holds, such as /v/4.
var line = LinePath(Line)

// A build: the app of Line in its line's directory, and the root's own files.
var bundle = fstest.MapFS{
	inLine("index.html"):          {Data: []byte("<!doctype html><title>app</title>")},
	inLine("frame.html"):          {Data: []byte("<!doctype html><title>frame</title>")},
	inLine("sw.js"):               {Data: []byte("precacheAndRoute([])")},
	inLine("assets/index-1.js"):   {Data: []byte("console.log(1)")},
	inLine("assets/index-1.css"):  {Data: []byte("body{}")},
	inLine("assets/big-1.js"):     {Data: bytes.Repeat([]byte("console.log(1);\n"), 100)},
	inLine("assets/font-1.woff2"): {Data: bytes.Repeat([]byte{0}, 1000)},
	"favicon.svg":                 {Data: []byte("<svg/>")},
	"manifest.webmanifest":        {Data: []byte(`{"name":"S.H.I.T."}`)},
	"sw.js":                       {Data: []byte("self.skipWaiting()")},
}

// inLine is the name in a bundle of the file name of Line's app.
func inLine(name string) string {
	return line[1:] + "/" + name
}

const origin = "http://127.0.0.1:7331"

// handlerAt is what the server serves on origin: the app, /ws, /relay/accept/{token} for programs and
// /health on any host.
func handlerAt(t *testing.T, origin string) http.Handler {
	t.Helper()
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	endpoint := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { io.WriteString(w, "endpoint") })
	s.Handle("/ws", endpoint)
	s.HandleForPrograms("/relay/accept/{token}", endpoint)
	s.HandleAnyHost("GET /health", endpoint)
	u, err := url.Parse(origin)
	if err != nil {
		t.Fatal(err)
	}
	h, err := s.Handler(u)
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func serve(t *testing.T, r *http.Request) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	handlerAt(t, origin).ServeHTTP(w, r)
	return w
}

func request(method, path string, header map[string]string) *http.Request {
	r := httptest.NewRequest(method, path, nil)
	r.Host = "127.0.0.1:7331"
	for k, v := range header {
		r.Header.Set(k, v)
	}
	return r
}

func TestGuardRefusesOtherHosts(t *testing.T) {
	for _, host := range []string{"evil.example:7331", "localhost:7331", "127.0.0.1:7332", "127.0.0.1", "[::1]:7331", ""} {
		t.Run(host, func(t *testing.T) {
			r := request(http.MethodGet, line+"/", nil)
			r.Host = host
			if w := serve(t, r); w.Code != http.StatusMisdirectedRequest {
				t.Errorf("GET with Host %q = %d, want 421", host, w.Code)
			}
		})
	}
}

func TestGuardRefusesCrossOriginUpgradesAndWrites(t *testing.T) {
	upgrade := map[string]string{"Connection": "Upgrade", "Upgrade": "websocket"}
	for _, tt := range []struct {
		name   string
		method string
		header map[string]string
	}{
		{"upgrade without Origin", http.MethodGet, upgrade},
		{"upgrade from another site", http.MethodGet, with(upgrade, "Origin", "http://evil.example")},
		{"upgrade from another port", http.MethodGet, with(upgrade, "Origin", "http://127.0.0.1:7332")},
		{"upgrade from an opaque origin", http.MethodGet, with(upgrade, "Origin", "null")},
		{"POST without Origin", http.MethodPost, nil},
		{"POST from another site", http.MethodPost, map[string]string{"Origin": "http://evil.example"}},
		{"DELETE from another site", http.MethodDelete, map[string]string{"Origin": "http://evil.example"}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			if w := serve(t, request(tt.method, "/ws", tt.header)); w.Code != http.StatusForbidden {
				t.Errorf("code = %d, want 403", w.Code)
			}
		})
	}
}

func TestGuardLetsSameOriginThrough(t *testing.T) {
	for _, tt := range []struct {
		name   string
		method string
		header map[string]string
	}{
		{"GET without Origin", http.MethodGet, nil},
		{"upgrade from the app", http.MethodGet, map[string]string{"Connection": "Upgrade", "Upgrade": "websocket", "Origin": origin}},
		{"POST from the app", http.MethodPost, map[string]string{"Origin": origin}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			w := serve(t, request(tt.method, "/ws", tt.header))
			if w.Code != http.StatusOK || w.Body.String() != "endpoint" {
				t.Errorf("= %d %q, want 200 from the endpoint", w.Code, w.Body)
			}
		})
	}
}

func with(m map[string]string, k, v string) map[string]string {
	out := map[string]string{k: v}
	for mk, mv := range m {
		out[mk] = mv
	}
	return out
}

func TestSecurityHeaders(t *testing.T) {
	want := map[string]string{
		"Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
			"font-src 'self'; connect-src 'self'; frame-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; " +
			"frame-ancestors 'none'",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options":        "DENY",
		"Referrer-Policy":        "no-referrer",
	}
	cases := map[string]*http.Request{
		"page":                    request(http.MethodGet, line+"/i/q3JxV0d8pR2kM4tY7wNc9A/r/abc", nil),
		"asset":                   request(http.MethodGet, line+"/assets/index-1.js", nil),
		"refusal":                 request(http.MethodPost, line+"/", nil),
		"frame path in another":   request(http.MethodGet, line+"/r/frame.html", nil),
		"frame path without line": request(http.MethodGet, "/frame.html", nil),
		"redirect to the line":    request(http.MethodGet, "/pair", nil),
		"the root's worker":       request(http.MethodGet, "/sw.js", nil),
		"a line the server lacks": request(http.MethodGet, "/v/9999/", nil),
	}
	for name, r := range cases {
		t.Run(name, func(t *testing.T) {
			w := serve(t, r)
			for k, v := range want {
				if got := w.Header().Get(k); got != v {
					t.Errorf("%s = %q, want %q", k, got, v)
				}
			}
		})
	}
}

// The doc frame is sandboxed without an origin of its own, allows no network, runs only the app's
// scripts, and only the app frames it.
func TestFrameSecurityHeaders(t *testing.T) {
	want := map[string]string{
		"Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; script-src 'self'; " +
			"style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; " +
			"form-action 'none'; frame-ancestors 'self'",
		"X-Content-Type-Options": "nosniff",
		"X-Frame-Options":        "SAMEORIGIN",
		"X-DNS-Prefetch-Control": "off",
		"Referrer-Policy":        "no-referrer",
	}
	w := serve(t, request(http.MethodGet, line+"/frame.html", nil))
	if w.Code != http.StatusOK || w.Body.String() != "<!doctype html><title>frame</title>" {
		t.Fatalf("GET %s/frame.html = %d %q, want the frame page", line, w.Code, w.Body.String())
	}
	for k, v := range want {
		if got := w.Header().Get(k); got != v {
			t.Errorf("%s = %q, want %q", k, got, v)
		}
	}
}

// The frame's opaque origin loads the bundle with CORS requests; nothing else is shared across origins.
func TestOnlyAssetsAllowOtherOrigins(t *testing.T) {
	for path, want := range map[string]string{
		line + "/assets/index-1.js": "*", line + "/assets/index-1.css": "*", line + "/": "", line + "/frame.html": "",
		"/assets/index-1.js": "", "/sw.js": "",
	} {
		r := request(http.MethodGet, path, map[string]string{"Origin": "null"})
		if got := serve(t, r).Header().Get("Access-Control-Allow-Origin"); got != want {
			t.Errorf("GET %s: Access-Control-Allow-Origin = %q, want %q", path, got, want)
		}
	}
}

func TestServesTheApp(t *testing.T) {
	for _, tt := range []struct {
		path, wantType, wantBody string
		wantCode                 int
	}{
		{line + "/", "text/html; charset=utf-8", "<!doctype html><title>app</title>", 200},
		{line + "/r/abc123", "text/html; charset=utf-8", "<!doctype html><title>app</title>", 200},
		{line + "/index.html", "text/html; charset=utf-8", "<!doctype html><title>app</title>", 200},
		{line + "/assets/index-1.js", "text/javascript; charset=utf-8", "console.log(1)", 200},
		{line + "/assets/index-1.css", "text/css; charset=utf-8", "body{}", 200},
		{line + "/sw.js", "text/javascript; charset=utf-8", "precacheAndRoute([])", 200},
		{line + "/assets/missing.js", "", "", 404},
		// A directory is no file: no listing.
		{line + "/assets/", "", "", 404},
		// The root's own files, outside any line.
		{"/favicon.svg", "image/svg+xml", "<svg/>", 200},
		{"/manifest.webmanifest", "application/manifest+json", `{"name":"S.H.I.T."}`, 200},
		{"/sw.js", "text/javascript; charset=utf-8", "self.skipWaiting()", 200},
	} {
		t.Run(tt.path, func(t *testing.T) {
			w := serve(t, request(http.MethodGet, tt.path, nil))
			if w.Code != tt.wantCode {
				t.Fatalf("code = %d, want %d", w.Code, tt.wantCode)
			}
			if tt.wantCode != 200 {
				return
			}
			if got := w.Header().Get("Content-Type"); got != tt.wantType {
				t.Errorf("Content-Type = %q, want %q", got, tt.wantType)
			}
			if got := w.Body.String(); got != tt.wantBody {
				t.Errorf("body = %q, want %q", got, tt.wantBody)
			}
		})
	}
}

func TestAppRefusesOtherMethods(t *testing.T) {
	for _, path := range []string{line + "/", "/", "/sw.js"} {
		if w := serve(t, request(http.MethodPost, path, map[string]string{"Origin": origin})); w.Code != http.StatusMethodNotAllowed {
			t.Errorf("POST %s = %d, want 405", path, w.Code)
		}
	}
}

func TestNewNeedsTheIndexOfItsLine(t *testing.T) {
	for name, b := range map[string]fstest.MapFS{
		"no index":         {inLine("assets/a.js"): {}},
		"an index at root": {"index.html": {}},
		"another line's":   {"v/9999/index.html": {}},
	} {
		if _, err := New(b); err == nil {
			t.Errorf("New with %s succeeded", name)
		}
	}
}

// A page's path without a line leads to the latest, for this request only; other paths outside the
// lines are the root's own files, or nothing.
func TestPathsOutsideTheLine(t *testing.T) {
	const page = "/i/q3JxV0d8pR2kM4tY7wNc9A/r/PUBQAFNG"
	for _, tt := range []struct {
		path, wantLocation string
	}{
		{"/", line + "/"},
		{"/?from=icon", line + "/?from=icon"},
		{"/pair", line + "/pair"},
		{"/pair/", line + "/pair/"},
		{"/join", line + "/join"},
		{"/join/", line + "/join/"},
		{page, line + page},
		{page + "?thread=12", line + page + "?thread=12"},
		{line, line + "/"},
		{"/frame.html", ""},
		{"/index.html", ""},
		{"/assets/index-1.js", ""},
		{"/nope", ""},
		{"/pairing", ""},
		{"/joining", ""},
		{page + "/more", ""},
		{"/v", ""},
		{"/v/", ""},
		{"/v/x/", ""},
		{"/v/0/", ""},
		{"/v/04/", ""},
		{"/v/-4/", ""},
		{"/v/4x/", ""},
		{"/v/99999999999/", ""},
		{"/v/9999/", ""},
		{"/v/9999/pair", ""},
		{"/v/9999", ""},
	} {
		t.Run(tt.path, func(t *testing.T) {
			for _, method := range []string{http.MethodGet, http.MethodHead} {
				w := serve(t, request(method, tt.path, nil))
				if tt.wantLocation == "" {
					if w.Code != http.StatusNotFound {
						t.Errorf("%s = %d, want 404", method, w.Code)
					}
					continue
				}
				if w.Code != http.StatusTemporaryRedirect || w.Header().Get("Location") != tt.wantLocation || w.Header().Get("Cache-Control") != "no-store" {
					t.Errorf("%s = %d to %q, Cache-Control %q; want 307 to %q, no-store",
						method, w.Code, w.Header().Get("Location"), w.Header().Get("Cache-Control"), tt.wantLocation)
				}
			}
		})
	}
}

// A line the relay doesn't serve gets a page saying which side to update, never the latest's app, which
// would move the page back: shit for an older line, the relay for a newer one.
func TestMissingLineSaysWhichSideToUpdate(t *testing.T) {
	const page = "/i/q3JxV0d8pR2kM4tY7wNc9A/r/abc?thread=3"
	for _, tt := range []struct {
		line uint32
		want []string
	}{
		{Line - 1, []string{"<h1>Update shit</h1>", "older version of <code>shit</code>", "Run <code>shit update</code>", "ask your agent"}},
		{Line + 1, []string{"<h1>The relay hasn't been updated yet</h1>", "newer version of <code>shit</code>"}},
	} {
		for _, path := range []string{LinePath(tt.line), LinePath(tt.line) + "/", LinePath(tt.line) + page, LinePath(tt.line) + "/pair"} {
			t.Run(path, func(t *testing.T) {
				w := serve(t, request(http.MethodGet, path, nil))
				body := w.Body.String()
				if w.Code != http.StatusNotFound || w.Header().Get("Content-Type") != "text/html; charset=utf-8" || w.Header().Get("Cache-Control") != "no-store" {
					t.Errorf("GET = %d, %q, Cache-Control %q; want 404, an HTML page, no-store", w.Code, w.Header().Get("Content-Type"), w.Header().Get("Cache-Control"))
				}
				for _, s := range tt.want {
					if !strings.Contains(body, s) {
						t.Errorf("page %q doesn't say %q", body, s)
					}
				}
				if strings.Contains(body, "<script") || strings.Contains(body, "<link") || strings.Contains(body, "style") {
					t.Errorf("page %q loads or runs something besides itself", body)
				}
			})
		}
	}
}

// The daemon serves one app, which its instance speaks the line of.
func TestRedirectOtherLinesSendsThemToItsOwn(t *testing.T) {
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	s.RedirectOtherLines()
	h, err := s.Handler(&url.URL{Scheme: "http", Host: "127.0.0.1:7331"})
	if err != nil {
		t.Fatal(err)
	}
	for path, want := range map[string]string{
		"/v/9999/pair": line + "/pair",
		"/v/9999/i/q3JxV0d8pR2kM4tY7wNc9A/r/a?x=1": line + "/i/q3JxV0d8pR2kM4tY7wNc9A/r/a?x=1",
		"/v/9999":                line + "/",
		"/v/3/assets/index-1.js": line + "/assets/index-1.js",
		"/pair":                  line + "/pair",
	} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, request(http.MethodGet, path, nil))
		if w.Code != http.StatusTemporaryRedirect || w.Header().Get("Location") != want {
			t.Errorf("GET %s = %d to %q, want 307 to %q", path, w.Code, w.Header().Get("Location"), want)
		}
	}
	for _, path := range []string{"/v/04/", "/v/x/", "/frame.html"} {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, request(http.MethodGet, path, nil))
		if w.Code != http.StatusNotFound {
			t.Errorf("GET %s = %d, want 404", path, w.Code)
		}
	}
}

// A kept app is served under its line while it is served, and then its line is one the server lacks.
func TestKeepServesAnOlderLineWhileItIsServed(t *testing.T) {
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	older := LinePath(Line - 1)
	kept := fstest.MapFS{"index.html": {Data: []byte("<!doctype html><title>kept</title>")}}
	served := true
	if err := s.Keep(Line-1, kept, func() bool { return served }); err != nil {
		t.Fatal(err)
	}
	for _, l := range []uint32{Line - 1, Line, Line + 1} {
		if err := s.Keep(l, kept, nil); err == nil {
			t.Errorf("Keep took line %d, which is served or not older than %d", l, Line)
		}
	}
	h, err := s.Handler(&url.URL{Scheme: "http", Host: "127.0.0.1:7331"})
	if err != nil {
		t.Fatal(err)
	}
	get := func(path string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		h.ServeHTTP(w, request(http.MethodGet, path, nil))
		return w
	}
	if w := get(older + "/pair"); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), "kept") ||
		!strings.HasPrefix(w.Header().Get("Content-Security-Policy"), "default-src 'none'") {
		t.Errorf("GET %s/pair = %d %q, CSP %q; want the kept app with the server's policy", older, w.Code, w.Body, w.Header().Get("Content-Security-Policy"))
	}
	if w := get("/pair"); w.Header().Get("Location") != line+"/pair" {
		t.Errorf("GET /pair leads to %q, want the latest line's", w.Header().Get("Location"))
	}
	served = false
	if w := get(older + "/pair"); w.Code != http.StatusNotFound || !strings.Contains(w.Body.String(), "Update shit") {
		t.Errorf("GET %s/pair once it isn't served = %d %q, want 404 saying to update shit", older, w.Code, w.Body)
	}
}

// On a relay the app is reached over https, at a host without a port.
func TestGuardWithHTTPSOrigin(t *testing.T) {
	const app = "https://app.shit.observer"
	upgrade := map[string]string{"Connection": "Upgrade", "Upgrade": "websocket"}
	for _, tt := range []struct {
		name   string
		host   string
		header map[string]string
		want   int
	}{
		{"page", "app.shit.observer", nil, http.StatusOK},
		{"upgrade from the app", "app.shit.observer", with(upgrade, "Origin", app), http.StatusOK},
		{"upgrade from the app over http", "app.shit.observer", with(upgrade, "Origin", "http://app.shit.observer"), http.StatusForbidden},
		{"upgrade from another site", "app.shit.observer", with(upgrade, "Origin", "https://evil.example"), http.StatusForbidden},
		{"another host", "shit.observer", nil, http.StatusMisdirectedRequest},
		{"the host with a port", "app.shit.observer:443", nil, http.StatusMisdirectedRequest},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := request(http.MethodGet, "/ws", tt.header)
			r.Host = tt.host
			w := httptest.NewRecorder()
			handlerAt(t, app).ServeHTTP(w, r)
			if w.Code != tt.want {
				t.Errorf("code = %d, want %d", w.Code, tt.want)
			}
		})
	}
}

// Programs send no Origin, so their endpoints skip that check, and only theirs; Host still holds.
func TestGuardExemptsProgramEndpointsFromOriginOnly(t *testing.T) {
	upgrade := map[string]string{"Connection": "Upgrade", "Upgrade": "websocket"}
	for _, tt := range []struct {
		name   string
		method string
		path   string
		header map[string]string
		host   string
		want   int
	}{
		{"upgrade without Origin", http.MethodGet, "/relay/accept/t0k3n", upgrade, "", http.StatusOK},
		{"upgrade from another site", http.MethodGet, "/relay/accept/t0k3n", with(upgrade, "Origin", "http://evil.example"), "", http.StatusOK},
		{"POST without Origin", http.MethodPost, "/relay/accept/t0k3n", nil, "", http.StatusOK},
		{"another host", http.MethodGet, "/relay/accept/t0k3n", upgrade, "evil.example:7331", http.StatusMisdirectedRequest},
		{"a path the pattern doesn't match", http.MethodGet, "/relay/accept/t0k3n/more", upgrade, "", http.StatusForbidden},
		{"another endpoint", http.MethodGet, "/ws", upgrade, "", http.StatusForbidden},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := request(tt.method, tt.path, tt.header)
			if tt.host != "" {
				r.Host = tt.host
			}
			if w := serve(t, r); w.Code != tt.want {
				t.Errorf("code = %d, want %d", w.Code, tt.want)
			}
		})
	}
}

// Endpoints for any host skip the guard, and only they do, with the security headers still on.
func TestAnyHostEndpointsSkipTheGuard(t *testing.T) {
	for _, tt := range []struct {
		name   string
		method string
		path   string
		host   string
		want   int
	}{
		{"the app's host", http.MethodGet, "/health", "", http.StatusOK},
		{"another host", http.MethodGet, "/health", "evil.example", http.StatusOK},
		{"another method", http.MethodPost, "/health", "evil.example", http.StatusMisdirectedRequest},
		{"another path", http.MethodGet, "/ws", "evil.example", http.StatusMisdirectedRequest},
	} {
		t.Run(tt.name, func(t *testing.T) {
			r := request(tt.method, tt.path, nil)
			if tt.host != "" {
				r.Host = tt.host
			}
			w := serve(t, r)
			if w.Code != tt.want {
				t.Errorf("code = %d, want %d", w.Code, tt.want)
			}
			if got := w.Header().Get("X-Content-Type-Options"); got != "nosniff" {
				t.Errorf("X-Content-Type-Options = %q, want nosniff", got)
			}
		})
	}
}

func TestHandlerRefusesOriginsThatArentOne(t *testing.T) {
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	for _, origin := range []string{
		"app.shit.observer", "ftp://app.shit.observer", "https://", "https://app.shit.observer/",
		"https://app.shit.observer/app", "https://u@app.shit.observer", "https://app.shit.observer?a", "https://app.shit.observer#a",
		// Browsers send none of these in Origin or Host, so the guard would refuse them all.
		"https://App.shit.observer", "https://app.shit.observer:443", "http://127.0.0.1:80", "https://app.shit.observer:", "https://app.shit.observer?",
	} {
		u, err := url.Parse(origin)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := s.Handler(u); err == nil {
			t.Errorf("Handler(%q) succeeded", origin)
		}
	}
}

func TestStopShutsEveryListenerDown(t *testing.T) {
	s, err := New(bundle)
	if err != nil {
		t.Fatal(err)
	}
	app, other := listenLoopback(t), listenLoopback(t)
	if err := s.Start(app, &url.URL{Scheme: "http", Host: app.Addr().String()}); err != nil {
		t.Fatal(err)
	}
	s.Serve(other, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "other") }))
	addrs := []string{app.Addr().String(), other.Addr().String()}
	for _, addr := range addrs {
		resp, err := http.Get("http://" + addr + "/")
		if err != nil {
			t.Fatalf("%s before Stop: %v", addr, err)
		}
		resp.Body.Close()
	}
	if err := s.Stop(context.Background()); err != nil {
		t.Fatal(err)
	}
	for _, addr := range addrs {
		if conn, err := net.Dial("tcp", addr); err == nil {
			conn.Close()
			t.Errorf("%s still takes connections after Stop", addr)
		}
	}
}

func listenLoopback(t *testing.T) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	return ln
}
