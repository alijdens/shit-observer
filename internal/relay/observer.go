package relay

import (
	"net"
	"net/http"
	"net/netip"
)

// Kind is what a connection to the relay is for.
type Kind int

const (
	// KindControl is an instance's control connection, at /relay/register.
	KindControl Kind = iota + 1
	// KindChannel is a browser's channel, at /i/<id>/channel.
	KindChannel
	// KindPairing is a browser's pairing handshake, at /i/<id>/pair/channel.
	KindPairing
	// KindJoin is a browser's join through a share link, at /i/<id>/join/channel.
	KindJoin
)

// Conn is a connection to the relay, as an Observer sees it.
type Conn struct {
	Kind Kind
	// ID is the instance id a browser connects to. It's empty on a control connection, whose id the
	// relay learns only once the instance proves it.
	ID string
	// ClientIP is the address the connection came from.
	ClientIP string
}

// Observer watches the relay's connections, the messages it copies, the limits it enforces and the
// notifications it doesn't deliver, for its totals and log. Its methods are called concurrently.
type Observer interface {
	// Connected is called for each new connection the limits let through, once upgraded: a control
	// connection or a browser's. A dial-back belongs to the browser connection it serves, so it isn't
	// one. It returns what to call once the connection ends.
	Connected(c Conn) (end func())
	// Copied is called for the bytes of a message as the relay takes them from browser's connection or
	// copies them to it, before it passes them on: size bytes, from the browser or to it. A message may
	// come in several calls; the browser's first one comes in one, once the relay read it.
	Copied(browser Conn, fromBrowser bool, size int)
	// Limited is called each time the relay refuses or closes a connection, or drops a notification, for
	// going over l.
	Limited(l Limit)
	// Sockets is called each time the number of WebSockets the relay holds changes, with that number, in
	// the order of the changes. A browser connection counts as two, itself and its dial-back, from its
	// admission until it ends.
	Sockets(open int64)
	// PushRefused is called each time the relay drops a notification it doesn't send: one to an endpoint
	// that isn't a known push service's, or with a payload or topic it can't send as it is.
	PushRefused()
	// PushFailed is called each time a post to the push service the relay names service fails, with the
	// status it answered other than 404 or 410, or the error that kept it from answering. The error names
	// no more of the endpoint than service.
	PushFailed(service string, status int, err error)
}

type nopObserver struct{}

func (nopObserver) Connected(Conn) func()         { return func() {} }
func (nopObserver) Copied(Conn, bool, int)        {}
func (nopObserver) Limited(Limit)                 {}
func (nopObserver) Sockets(int64)                 {}
func (nopObserver) PushRefused()                  {}
func (nopObserver) PushFailed(string, int, error) {}

// ClientIPHeader is the header Cloudflare puts the client's address in.
const ClientIPHeader = "CF-Connecting-IP"

// HeaderClientIP is the client's address in req's ClientIPHeader, or false when it holds none.
func HeaderClientIP(req *http.Request) (netip.Addr, bool) {
	a, err := netip.ParseAddr(req.Header.Get(ClientIPHeader))
	return a, err == nil
}

// clientIP is the address req came from: Cloudflare's CF-Connecting-IP behind it, since the connection
// then comes from Cloudflare, and the connection's address otherwise, so that a client reaching the
// relay directly can't pick the address its limits count against.
func (r *Relay) clientIP(req *http.Request) string {
	if r.behindCloudflare {
		if a, ok := HeaderClientIP(req); ok {
			return a.String()
		}
	}
	host, _, err := net.SplitHostPort(req.RemoteAddr)
	if err != nil {
		return req.RemoteAddr
	}
	return host
}
