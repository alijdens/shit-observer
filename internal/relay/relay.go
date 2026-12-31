// Package relay is the hosted relay's core: instances register under their id over a control
// connection, proving they hold its key, so browsers anywhere can reach them by id without the relay
// reading a frame.
package relay

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
)

const (
	// controlReadLimit bounds a message on a control connection, either way: the largest are a Push, with
	// a full Web Push payload and its endpoint, and an Incoming with a full first message.
	controlReadLimit = 8 << 10
	// firstMessageLimit bounds a browser's first message, which the relay holds until the instance dials
	// back: a handshake's or a pairing's initiation, a few hundred bytes. firstMessageTimeout bounds how
	// long it takes to come.
	firstMessageLimit   = 4 << 10
	firstMessageTimeout = 5 * time.Second
	// answerLimit bounds the answer an instance hands a browser it declines: the handshake's response
	// saying "not paired", a few hundred bytes.
	answerLimit = 4 << 10
	// registerTimeout bounds how long an instance takes to answer the challenge.
	registerTimeout = 10 * time.Second
	// tokenLife is how long a dial-back token works.
	tokenLife = 10 * time.Second
	// pingInterval keeps every socket under Cloudflare's idle cutoff, and idleTimeout closes one whose
	// peer is gone.
	pingInterval = 25 * time.Second
	idleTimeout  = 60 * time.Second
)

// Relay routes instance ids to the control connections their instances registered, and splices each
// browser connection to an id with the dial-back of the instance registered under it. It keeps all of
// it in memory.
type Relay struct {
	// controlVersion is the control number registration compares, ControlVersion but in tests.
	controlVersion  uint32
	registerTimeout time.Duration
	tokenLife       time.Duration
	pingInterval    time.Duration
	idleTimeout     time.Duration
	observer        Observer
	limiter         *limiter
	sockets         *sockets
	// pusher sends the instances' notifications, or is nil when the relay has no sender key.
	pusher *pusher
	// behindCloudflare takes client IPs from CF-Connecting-IP.
	behindCloudflare bool

	ctx    context.Context
	cancel context.CancelFunc
	// wg counts the connections Handler serves, so Close returns once they're all gone.
	wg sync.WaitGroup

	mu        sync.Mutex
	closed    bool
	instances map[string]*Instance
	// tokens are the instances' answers browsers wait for: a dial-back or a Decline.
	tokens map[string]chan dialed
}

// Options configures a relay.
type Options struct {
	// Observer watches connections, the messages the relay copies, the limits it enforces and the
	// notifications it doesn't deliver. Nil watches nothing.
	Observer Observer
	// Limits bound what each IP and instance takes of the relay.
	Limits Limits
	// BehindCloudflare says the relay is reached through Cloudflare, so a client's IP is the
	// CF-Connecting-IP header Cloudflare sets rather than the connection's address. Without it, the
	// header changes nothing.
	BehindCloudflare bool
	// PushKey is the sender key the relay signs notifications with. Without one, the relay takes no
	// Push, and tells instances so when it registers them.
	PushKey *ecdsa.PrivateKey
	// AppOrigin is the origin the app is reached at, which the relay's signatures name as who push
	// services contact.
	AppOrigin string
	// PushClient posts notifications to push services. Nil is a client with a timeout. The relay never
	// lets it follow a redirect.
	PushClient *http.Client
}

// New returns a relay with no instance registered.
func New(o Options) *Relay {
	ctx, cancel := context.WithCancel(context.Background())
	r := &Relay{
		controlVersion:   ControlVersion,
		registerTimeout:  registerTimeout,
		tokenLife:        tokenLife,
		pingInterval:     pingInterval,
		idleTimeout:      idleTimeout,
		observer:         o.Observer,
		limiter:          newLimiter(o.Limits),
		behindCloudflare: o.BehindCloudflare,
		ctx:              ctx,
		cancel:           cancel,
		instances:        map[string]*Instance{},
		tokens:           map[string]chan dialed{},
	}
	if r.observer == nil {
		r.observer = nopObserver{}
	}
	r.sockets = &sockets{max: o.Limits.MaxConnections, observe: r.observer.Sockets}
	if o.PushKey != nil {
		r.pusher = newPusher(o.PushKey, o.AppOrigin, o.PushClient)
	}
	return r
}

// Handler serves the relay's endpoints: /relay/register, where instances register,
// /relay/accept/<token>, where they dial back, and /i/<id>/channel, /i/<id>/pair/channel and
// /i/<id>/join/channel, where browsers connect to them.
func (r *Relay) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /relay/register", r.serveRegister)
	mux.HandleFunc("GET /relay/accept/{token}", r.serveAccept)
	mux.HandleFunc("GET /i/{id}/channel", r.serveBrowser(KindChannel))
	mux.HandleFunc("GET /i/{id}/pair/channel", r.serveBrowser(KindPairing))
	mux.HandleFunc("GET /i/{id}/join/channel", r.serveBrowser(KindJoin))
	return mux
}

// Close drops every connection the relay serves, and returns once their handlers have returned.
func (r *Relay) Close() {
	r.mu.Lock()
	r.closed = true
	r.mu.Unlock()
	r.cancel()
	r.wg.Wait()
}

// Lookup returns the instance registered under id, if any.
func (r *Relay) Lookup(id string) (*Instance, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	i, ok := r.instances[id]
	return i, ok
}

// Instance is an instance's registration: its control connection, for as long as it holds the id.
type Instance struct {
	id string
	// ip is the address it registered from, whose traffic limits count what its browsers' splices copy.
	ip string
	c  *websocket.Conn
	// mu orders writes on c, so that Registered goes before any Incoming or PushGone.
	mu   sync.Mutex
	done chan struct{}
	end  sync.Once
}

// Send sends the instance an Incoming on its control connection.
func (i *Instance) Send(ctx context.Context, m *relayv1.Incoming) error {
	return i.send(ctx, &relayv1.RelayMessage{Message: &relayv1.RelayMessage_Incoming{Incoming: m}})
}

func (i *Instance) send(ctx context.Context, m *relayv1.RelayMessage) error {
	i.mu.Lock()
	defer i.mu.Unlock()
	return write(ctx, i.c, m)
}

// Done is closed once the registration ends: a newer one replaced it, or its connection closed.
func (i *Instance) Done() <-chan struct{} {
	return i.done
}

func (i *Instance) finish() {
	i.end.Do(func() { close(i.done) })
}

// track counts a connection in r.wg, unless the relay is closed.
func (r *Relay) track() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.closed {
		return false
	}
	r.wg.Add(1)
	return true
}

func (r *Relay) serveRegister(w http.ResponseWriter, req *http.Request) {
	ip, release, ok := r.admit(w, req, KindControl, 1)
	if !ok {
		return
	}
	defer release()
	l, err := accept(w, req)
	if err != nil {
		// Accept has written the response.
		return
	}
	// Its socket is gone before it's given back.
	defer l.CloseNow()
	c := l.Conn
	if !r.track() {
		c.CloseNow()
		return
	}
	defer r.wg.Done()
	defer context.AfterFunc(r.ctx, func() { c.CloseNow() })()
	c.SetReadLimit(controlReadLimit)
	end, ok := r.connected(l, Conn{Kind: KindControl, ClientIP: ip})
	if !ok {
		return
	}
	defer end()

	inst, err := r.register(c, ip)
	if err != nil {
		var ce *closeError
		if errors.As(err, &ce) {
			c.Close(status(ce.code), ce.reason)
		} else {
			c.CloseNow()
		}
		slog.Debug("relay registration failed", "err", err)
		return
	}
	defer r.unregister(inst)
	ctx, cancel := context.WithCancel(r.ctx)
	defer cancel()
	alive := newLiveness()
	go r.keepAlive(ctx, c, alive, func() { closeIdle(c) })

	// Once registered, the instance sends Decline, and Push only to a relay with a sender key, and a newer
	// one of the same control version may send messages added since, which the relay skips. The read runs
	// even when it sends nothing, since the connection handles pongs and the peer's close only while one
	// does.
	for {
		var m relayv1.InstanceMessage
		if err := read(context.Background(), c, &m); err != nil {
			var ce *closeError
			if errors.As(err, &ce) {
				c.Close(status(ce.code), ce.reason)
			}
			return
		}
		alive.touch()
		switch {
		case m.GetDecline() != nil:
			r.decline(m.GetDecline())
		case m.GetPush() != nil && r.pusher != nil:
			r.push(inst, m.GetPush())
		case m.GetMessage() == nil:
			slog.Debug("relay skipped an instance message it doesn't know")
		default:
			c.Close(status(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR), "unexpected message")
			return
		}
	}
}

// admit takes the sockets a connection of kind needs and counts its client's attempt, before the upgrade,
// and returns the client's IP and what gives the sockets back once the connection ends. It returns false
// once it answered 503 for a full relay, or 429 for a flood from the client.
func (r *Relay) admit(w http.ResponseWriter, req *http.Request, kind Kind, sockets int64) (ip string, release func(), ok bool) {
	release, ok = r.sockets.take(sockets)
	if !ok {
		r.observer.Limited(LimitMaxConnections)
		http.Error(w, LimitMaxConnections.reason(), http.StatusServiceUnavailable)
		return "", nil, false
	}
	ip = r.clientIP(req)
	if l := r.limiter.attempted(ip, kind); l != 0 {
		release()
		r.observer.Limited(l)
		http.Error(w, l.reason(), http.StatusTooManyRequests)
		return "", nil, false
	}
	return ip, release, true
}

// leg is an upgraded socket with the connection under it, which closing drops at once, where the
// WebSocket's Close waits for the peer.
type leg struct {
	*websocket.Conn
	net *watchedConn
}

// accept upgrades req.
func accept(w http.ResponseWriter, req *http.Request) (*leg, error) {
	h := &hijacked{ResponseWriter: w}
	c, err := websocket.Accept(h, req, nil)
	if err != nil {
		return nil, err
	}
	return &leg{c, h.conn}, nil
}

// hijacked hands the library the connection the upgrade takes over from the HTTP server, watched.
type hijacked struct {
	http.ResponseWriter
	conn *watchedConn
}

func (h *hijacked) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	c, rw, err := http.NewResponseController(h.ResponseWriter).Hijack()
	if err != nil {
		return nil, nil, err
	}
	h.conn = &watchedConn{Conn: c}
	return h.conn, rw, nil
}

// watchedConn is a connection that remembers whether a read of it failed. The library reads a peer gone
// at a frame's edge as the end of the message it was sending, and this tells the two apart.
type watchedConn struct {
	net.Conn
	failed atomic.Bool
}

func (c *watchedConn) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if err != nil {
		c.failed.Store(true)
	}
	return n, err
}

// refusalLinger is how long a refused connection is kept once its close is written, for the peer to
// answer. The library's Close waits up to 5 s to write it and 5 s more for the answer.
const refusalLinger = time.Second

// refuse closes l with code and reason, and drops it refusalLinger after, whether or not its peer
// answered.
func (l *leg) refuse(code relayv1.CloseCode, reason string) {
	l.closeAndDrop(status(code), reason)
}

func (l *leg) closeAndDrop(code websocket.StatusCode, reason string) {
	drop := time.AfterFunc(refusalLinger, func() { l.net.Close() })
	defer drop.Stop()
	l.Close(code, reason)
}

// connected counts a new connection c, upgraded as ws, and returns what to call once it ends, or false
// once it closed ws for going over a limit.
func (r *Relay) connected(ws *leg, c Conn) (end func(), ok bool) {
	limited, l := r.limiter.connected(c)
	if l != 0 {
		r.observer.Limited(l)
		// The close still says why, so the app can tell the user the relay is limiting them.
		ws.refuse(relayv1.CloseCode_CLOSE_CODE_LIMITED, l.reason())
		return nil, false
	}
	observed := r.observer.Connected(c)
	return func() {
		limited()
		observed()
	}, true
}

// unregister ends inst's registration, and drops it from the routes if no newer one replaced it.
func (r *Relay) unregister(inst *Instance) {
	r.mu.Lock()
	if r.instances[inst.id] == inst {
		delete(r.instances, inst.id)
	}
	r.mu.Unlock()
	inst.finish()
}

// route makes inst the id's registration, replacing any older one, whose connection it closes.
func (r *Relay) route(id string, inst *Instance) {
	r.mu.Lock()
	old := r.instances[id]
	r.instances[id] = inst
	r.mu.Unlock()
	if old != nil {
		old.finish()
		// Close waits for the old instance's answer, which needn't hold up the new registration.
		go old.c.Close(status(relayv1.CloseCode_CLOSE_CODE_REPLACED), "replaced by a newer registration")
	}
}

// closeError is a failure the relay closes a connection for with code.
type closeError struct {
	code   relayv1.CloseCode
	reason string
}

func (e *closeError) Error() string { return e.reason }

func protocolError(reason string) error {
	return &closeError{relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR, reason}
}

func status(code relayv1.CloseCode) websocket.StatusCode {
	return websocket.StatusCode(code)
}

func write(ctx context.Context, c *websocket.Conn, m proto.Message) error {
	b, err := proto.Marshal(m)
	if err != nil {
		return err
	}
	return c.Write(ctx, websocket.MessageBinary, b)
}

func read(ctx context.Context, c *websocket.Conn, m proto.Message) error {
	typ, b, err := c.Read(ctx)
	if err != nil {
		return err
	}
	if typ != websocket.MessageBinary {
		return protocolError("text message: control messages are binary")
	}
	if err := proto.Unmarshal(b, m); err != nil {
		return protocolError("malformed message")
	}
	return nil
}
