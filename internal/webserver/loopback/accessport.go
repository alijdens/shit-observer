package loopback

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/alijdens/shit-observer/internal/daemon"
)

// ServeAccess serves page's approval pages on the server's own port, as the daemon does without a relay.
// It is called before the server starts.
func (s *Server) ServeAccess(page *AccessPage) {
	s.Handle(AccessPattern, page.Handler(s.Origin))
}

// AccessPort serves the approval pages on a loopback port of their own, open only while a request waits:
// with a relay the daemon opens no other port.
type AccessPort struct {
	page *AccessPage
	// listen opens the port; tests make it fail.
	listen func() (net.Listener, error)

	mu      sync.Mutex
	srv     *http.Server
	origin  string
	stopped bool
	// closing are the servers shutting down, which Stop waits for.
	closing sync.WaitGroup
}

// NewAccessPort returns a port for the approval pages, closed until Waiting opens it.
func NewAccessPort() *AccessPort {
	return &AccessPort{listen: func() (net.Listener, error) { return net.Listen("tcp", "127.0.0.1:0") }}
}

// Serve serves page's approval pages on the port. It is called before the first Waiting.
func (p *AccessPort) Serve(page *AccessPage) {
	p.page = page
}

// Waiting opens the port when a request waits, and closes it once none does, as
// reviews.WithAccessWaiting calls it. The port is any free one, so it may differ each time it opens.
func (p *AccessPort) Waiting(waiting bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	switch {
	case waiting && p.srv == nil && !p.stopped:
		ln, err := p.listen()
		if err != nil {
			// The request still waits, and the agent's question answers it.
			slog.Error("opening the approval page's port", "err", err)
			return
		}
		origin := "http://" + ln.Addr().String()
		mux := http.NewServeMux()
		mux.Handle(AccessPattern, p.page.Handler(func() string { return origin }))
		p.srv = &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
		p.origin = origin
		go p.srv.Serve(ln)
		slog.Info("approval page listening", "url", origin)
	case !waiting && p.srv != nil:
		p.close()
	}
}

// close shuts the server down in the background: the answer that ended the last request is still being
// written on it. p.mu is held.
func (p *AccessPort) close() {
	srv := p.srv
	p.srv, p.origin = nil, ""
	p.closing.Add(1)
	go func() {
		defer p.closing.Done()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := srv.Shutdown(ctx); err != nil {
			srv.Close()
		}
	}()
}

// Origin is the open port's, such as http://127.0.0.1:40213, or "" while it is closed.
func (p *AccessPort) Origin() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.origin
}

// Hook closes the port as the daemon stops, and keeps it closed.
func (p *AccessPort) Hook() daemon.Hook {
	return daemon.Hook{Name: "approval page", Stop: func(context.Context) error {
		p.mu.Lock()
		p.stopped = true
		if p.srv != nil {
			p.close()
		}
		p.mu.Unlock()
		p.closing.Wait()
		return nil
	}}
}
