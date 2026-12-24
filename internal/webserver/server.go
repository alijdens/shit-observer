// Package webserver serves the web app behind the guards every page and endpoint of it relies on: Host
// and Origin checks, and a content security policy. The caller gives it the origin it is reached at and
// the listener, so the daemon on loopback and the relay share it, and the relay also serves the landing
// site on a host of its own.
package webserver

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// Server serves the app and the endpoints registered with Handle, HandleForPrograms and HandleAnyHost.
type Server struct {
	apps   *apps
	mux    *http.ServeMux
	exempt map[string]bool
	origin string
	// What Start and Serve serve on, each listener with its own http.Server.
	listening []listening
	// The site's host and its handler, set by HandleSite.
	siteHost string
	site     http.Handler
	// Set by HandleDownloads, served on the site's host.
	downloads *downloads
	// Endpoints served whatever the Host, set by HandleAnyHost.
	anyHost *http.ServeMux
}

type listening struct {
	srv    *http.Server
	served chan error
}

// New returns a server for the app's build bundle, which must hold the app of Line, its index.html at
// v/<Line>/index.html, and holds the origin's root files at its root (web/embed.go).
func New(bundle fs.FS) (*Server, error) {
	a, err := newApps(bundle)
	if err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	mux.Handle("/", a)
	return &Server{apps: a, mux: mux, exempt: map[string]bool{}, anyHost: http.NewServeMux()}, nil
}

// RedirectOtherLines sends a path under a line the server doesn't have to the same path under its own,
// for a server whose instance speaks its line alone: the daemon's. Otherwise such a path is 404. It is
// called before the server starts.
func (s *Server) RedirectOtherLines() {
	s.apps.redirectOtherLines = true
}

// Keep serves app, the kept app of line, an older line than the server's, under line's path with the
// headers and guards of the server's own, for as long as served says: it is asked on each request, and once
// it says no, line is one the server doesn't have. It is called before
// the server starts.
func (s *Server) Keep(line uint32, app fs.FS, served func() bool) error {
	return s.apps.keep(line, app, served)
}

// Handle registers an endpoint behind the guards. It is called before the server starts.
func (s *Server) Handle(pattern string, h http.Handler) {
	s.mux.Handle(pattern, h)
}

// HandleForPrograms registers an endpoint that programs call, which send no Origin: the guard checks
// its Host but not its Origin. It is called before the server starts.
func (s *Server) HandleForPrograms(pattern string, h http.Handler) {
	s.mux.Handle(pattern, h)
	s.exempt[pattern] = true
}

// HandleAnyHost registers an endpoint served outside the guard, whatever the request's Host, on every host
// but the site's. Only an endpoint whose answer is public and changes nothing belongs here: DNS rebinding
// gets another site nothing from it. It is called before the server starts.
func (s *Server) HandleAnyHost(pattern string, h http.Handler) {
	s.anyHost.Handle(pattern, h)
}

// HandleSite serves the static site, which must hold index.html and a _headers file, on origin's host: its
// files alone, with the headers _headers lists, and none of the app, its endpoints or its headers. The
// site is public and holds no secret, so its host needs no guard. It is called before the server starts.
func (s *Server) HandleSite(origin *url.URL, site fs.FS) error {
	if err := checkOrigin(origin); err != nil {
		return err
	}
	h, err := siteHandler(site)
	if err != nil {
		return err
	}
	s.siteHost, s.site = origin.Host, h
	return nil
}

// checkOrigin wants an http or https URL with a host and nothing else, such as https://app.shit.observer,
// written as browsers send it in Origin (lowercase, no default port), since the guard compares it to
// theirs as is.
func checkOrigin(origin *url.URL) error {
	defaultPort := map[string]string{"http": "80", "https": "443"}[origin.Scheme]
	if defaultPort == "" || origin.Hostname() == "" || origin.Host != strings.ToLower(origin.Host) ||
		origin.Port() == defaultPort || strings.HasSuffix(origin.Host, ":") || origin.String() != origin.Scheme+"://"+origin.Host {
		return fmt.Errorf("origin %q: want http(s)://host[:port] as a browser sends it", origin)
	}
	return nil
}

// Handler serves the app and the endpoints, with the security headers, behind a guard expecting origin,
// and the site on its own host if HandleSite gave one.
func (s *Server) Handler(origin *url.URL) (http.Handler, error) {
	if err := checkOrigin(origin); err != nil {
		return nil, err
	}
	exempt := func(r *http.Request) bool {
		_, pattern := s.mux.Handler(r)
		return s.exempt[pattern]
	}
	guarded := guard(origin, exempt, s.mux)
	app := securityHeaders(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if h, pattern := s.anyHost.Handler(r); pattern != "" {
			h.ServeHTTP(w, r)
			return
		}
		guarded.ServeHTTP(w, r)
	}))
	if s.site == nil {
		if s.downloads != nil {
			return nil, errors.New("downloads are served on the site's host, and there is no site")
		}
		return app, nil
	}
	if s.siteHost == origin.Host {
		return nil, fmt.Errorf("the site and the app share the host %s", origin.Host)
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host == s.siteHost {
			if s.downloads != nil && strings.HasPrefix(r.URL.Path, downloadsPrefix) {
				s.downloads.ServeHTTP(w, r)
				return
			}
			s.site.ServeHTTP(w, r)
			return
		}
		app.ServeHTTP(w, r)
	}), nil
}

// Start serves on ln, reached at origin, until Stop.
func (s *Server) Start(ln net.Listener, origin *url.URL) error {
	h, err := s.Handler(origin)
	if err != nil {
		return err
	}
	s.origin = origin.String()
	s.Serve(ln, h)
	slog.Info("web app listening", "url", s.origin)
	return nil
}

// Serve serves h on ln until Stop, for a caller that builds its own handler with Handler, or serves
// something else on a listener of its own.
func (s *Server) Serve(ln net.Listener, h http.Handler) {
	l := listening{srv: &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}, served: make(chan error, 1)}
	go func() { l.served <- l.srv.Serve(ln) }()
	s.listening = append(s.listening, l)
}

// Origin is the origin given to Start, such as http://127.0.0.1:7331, once the server has started.
func (s *Server) Origin() string {
	return s.origin
}

// Stop shuts down what the server serves on every listener, waiting for its requests within ctx.
func (s *Server) Stop(ctx context.Context) error {
	var err error
	for _, l := range s.listening {
		err = errors.Join(err, l.srv.Shutdown(ctx))
		if served := <-l.served; !errors.Is(served, http.ErrServerClosed) {
			err = errors.Join(err, served)
		}
	}
	return err
}
