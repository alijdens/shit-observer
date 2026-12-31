// Package relaytest runs an in-process relay for other packages' tests: instances register with it and
// dial back, and browsers reach them through it.
package relaytest

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"

	"github.com/alijdens/shit-observer/internal/relay"
)

// DeclineJoins is the relay.Check of an instance that takes no join: it refuses each without an answer.
func DeclineJoins(context.Context, []byte) ([]byte, error) {
	return nil, errors.New("this instance takes no joins")
}

// Server is a relay serving on a loopback port.
type Server struct {
	*relay.Relay
	// URL is the relay's origin, such as http://127.0.0.1:41234.
	URL string

	opts    relay.Options
	mu      sync.Mutex
	handler http.Handler
}

// Start starts a relay, which stops when the test ends.
func Start(t testing.TB) *Server {
	t.Helper()
	return StartWith(t, relay.Options{})
}

// StartWith is Start for a relay configured by o.
func StartWith(t testing.TB, o relay.Options) *Server {
	t.Helper()
	s := &Server{opts: o}
	s.serve(relay.New(o))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		h := s.handler
		s.mu.Unlock()
		h.ServeHTTP(w, r)
	}))
	t.Cleanup(func() {
		s.mu.Lock()
		r := s.Relay
		s.mu.Unlock()
		r.Close()
		srv.Close()
	})
	s.URL = srv.URL
	return s
}

// Restart drops every connection, as the relay's process restarting would, and serves a relay with no
// instance registered at the same URL.
func (s *Server) Restart() {
	s.mu.Lock()
	old := s.Relay
	s.mu.Unlock()
	s.serve(relay.New(s.opts))
	old.Close()
}

func (s *Server) serve(r *relay.Relay) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.Relay, s.handler = r, r.Handler()
}
