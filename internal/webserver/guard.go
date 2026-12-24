package webserver

import (
	"net/http"
	"net/url"
	"path"
	"strings"
)

// guard refuses requests a browser makes on another site's behalf: any whose Host isn't origin's host,
// which DNS rebinding produces, and upgrades or state-changing requests whose Origin isn't origin, which
// other sites send, unless exempt says the request is for an endpoint programs call. Review links carry
// no secret, so these checks are what keeps other sites out locally.
func guard(origin *url.URL, exempt func(*http.Request) bool, next http.Handler) http.Handler {
	want := origin.String()
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != origin.Host {
			http.Error(w, "unexpected Host", http.StatusMisdirectedRequest)
			return
		}
		safe := r.Method == http.MethodGet || r.Method == http.MethodHead
		if (!safe || r.Header.Get("Upgrade") != "") && r.Header.Get("Origin") != want && !exempt(r) {
			http.Error(w, "cross-origin request refused", http.StatusForbidden)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// The app's own scripts, styles and fonts only, the doc frame, and the app's manifest; script-src covers
// its service worker.
const contentSecurityPolicy = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; " +
	"font-src 'self'; connect-src 'self'; frame-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; " +
	"frame-ancestors 'none'"

// framePath is the page docs render in, under each line's path, framed by the app alone. Its policy
// sandboxes it (no origin of its own, so no access to the app's storage, cookies or keys), allows no
// network and runs only the app's bundled scripts, never a doc's own: no policy keeps a script from
// reaching the network through WebRTC.
const framePath = "/frame.html"

const frameContentSecurityPolicy = "sandbox allow-scripts; default-src 'none'; script-src 'self'; " +
	"style-src 'self' 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; base-uri 'none'; " +
	"form-action 'none'; frame-ancestors 'self'"

func securityHeaders(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		// Whatever line the path is under, so each line served gets the same headers.
		var inLine string
		if m := underLine.FindStringSubmatch(path.Clean(r.URL.Path)); m != nil {
			inLine = m[2]
		}
		if inLine == framePath {
			h.Set("Content-Security-Policy", frameContentSecurityPolicy)
			h.Set("X-Frame-Options", "SAMEORIGIN")
			h.Set("X-DNS-Prefetch-Control", "off")
		} else {
			h.Set("Content-Security-Policy", contentSecurityPolicy)
			// For browsers that predate frame-ancestors.
			h.Set("X-Frame-Options", "DENY")
		}
		// The frame, whose origin is opaque, loads the bundle's scripts and styles as CORS requests.
		// The bundle is public.
		if strings.HasPrefix(inLine, "/assets/") {
			h.Set("Access-Control-Allow-Origin", "*")
		}
		next.ServeHTTP(w, r)
	})
}
