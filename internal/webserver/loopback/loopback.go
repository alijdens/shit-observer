// Package loopback serves the daemon's web app on 127.0.0.1, started and stopped with the daemon. It
// keeps the daemon out of package webserver, which the relay shares.
package loopback

import (
	"context"
	"io/fs"
	"net"
	"net/http"
	"net/url"
	"strconv"

	"github.com/alijdens/shit-observer/internal/daemon"
	"github.com/alijdens/shit-observer/internal/webserver"
)

// Server serves the app on 127.0.0.1. The address isn't configurable: only loopback is checked by the
// guards and kept out of reach of other machines.
type Server struct {
	*webserver.Server
	port  int
	bound int
}

// New returns a server for the bundle app, which must hold index.html, on port.
func New(port int, app fs.FS) (*Server, error) {
	s, err := webserver.New(app)
	if err != nil {
		return nil, err
	}
	// Notifications go through the relay alone, so loopback offers none.
	s.Handle(webserver.PushKeyPattern, webserver.PushKey(nil))
	// Its one line is the app's, so the app says nothing about updating shit.
	s.Handle(webserver.HealthPattern, http.HandlerFunc(webserver.Health))
	// The daemon serves one app, of the line its instance speaks.
	s.RedirectOtherLines()
	return &Server{Server: s, port: port}, nil
}

// Port is the port the server listens on, the one bound when New was given 0, once it has started.
func (s *Server) Port() int {
	return s.bound
}

// Hook starts and stops the server with the daemon.
func (s *Server) Hook() daemon.Hook {
	return daemon.Hook{Name: "web", Start: s.start, Stop: s.Stop}
}

func (s *Server) start(context.Context) error {
	ln, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(s.port)))
	if err != nil {
		return err
	}
	s.bound = ln.Addr().(*net.TCPAddr).Port
	if err := s.Start(ln, &url.URL{Scheme: "http", Host: ln.Addr().String()}); err != nil {
		ln.Close()
		return err
	}
	return nil
}
