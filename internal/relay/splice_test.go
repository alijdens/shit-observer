package relay_test

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/connections"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/relay/relaytest"
)

// serve serves r on a loopback port until the test ends, and returns its origin.
func serve(t *testing.T, r *relay.Relay) string {
	t.Helper()
	srv := httptest.NewServer(r.Handler())
	t.Cleanup(func() {
		r.Close()
		srv.Close()
	})
	return srv.URL
}

func wsURL(origin, path string) string {
	return "ws" + origin[len("http"):] + path
}

func instanceID(key *ecdh.PrivateKey) string {
	return channel.InstanceID(key.PublicKey().Bytes())
}

// connect opens a browser's connection to path.
func connect(t *testing.T, origin, path string) *websocket.Conn {
	t.Helper()
	return dialWS(t, wsURL(origin, path), nil)
}

func dialWS(t *testing.T, url string, opts *websocket.DialOptions) *websocket.Conn {
	t.Helper()
	if opts == nil {
		opts = &websocket.DialOptions{HTTPClient: client(nil)}
	}
	c, _, err := websocket.Dial(ctx(t), url, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.CloseNow() })
	c.SetReadLimit(-1)
	return c
}

func (i instance) incoming() *relayv1.Incoming {
	i.t.Helper()
	in := i.receive().GetIncoming()
	if in == nil {
		i.t.Fatal("expected an incoming")
	}
	return in
}

// dialBack is the instance's dial-back for token.
func dialBack(t *testing.T, origin, token string) *websocket.Conn {
	t.Helper()
	return connect(t, origin, "/relay/accept/"+token)
}

// hello is the first message the tests' browsers send, which the relay reads before it tells the
// instance.
var hello = []byte("hello")

// open opens a browser's connection to path and sends hello.
func open(t *testing.T, origin, path string) *websocket.Conn {
	t.Helper()
	b := connect(t, origin, path)
	send(t, b, hello)
	return b
}

// accept dials back for the instance's next incoming connection, and reads hello off the dial-back,
// where the relay writes it before the splice.
func (i instance) accept(origin string) *websocket.Conn {
	i.t.Helper()
	d := dialBack(i.t, origin, i.incoming().GetToken())
	if got := receive(i.t, d); !bytes.Equal(got, hello) {
		i.t.Fatalf("the dial-back's first message is %q, want %q", got, hello)
	}
	return d
}

// spliced returns a browser's channel to a registered instance and the instance's dial-back for it,
// spliced by the relay at origin, the browser's first message passed.
func spliced(t *testing.T, origin string) (b, d *websocket.Conn) {
	t.Helper()
	key := newKey(t)
	i := register(t, origin, key)
	b = open(t, origin, "/i/"+instanceID(key)+"/channel")
	return b, i.accept(origin)
}

func send(t *testing.T, c *websocket.Conn, msg []byte) {
	t.Helper()
	if err := c.Write(ctx(t), websocket.MessageBinary, msg); err != nil {
		t.Fatal(err)
	}
}

func receive(t *testing.T, c *websocket.Conn) []byte {
	t.Helper()
	typ, msg, err := c.Read(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	if typ != websocket.MessageBinary {
		t.Fatalf("message of type %v, want binary", typ)
	}
	return msg
}

// closeCode reads c until it closes, and returns its close code.
func closeCode(t *testing.T, c *websocket.Conn) websocket.StatusCode {
	t.Helper()
	return readClose(ctx(t), c)
}

// readClose reads c until it closes or ctx ends, and returns its close code, -1 for none.
func readClose(ctx context.Context, c *websocket.Conn) websocket.StatusCode {
	for {
		if _, _, err := c.Read(ctx); err != nil {
			return websocket.CloseStatus(err)
		}
	}
}

func randomBytes(n int) []byte {
	b := make([]byte, n)
	rand.Read(b)
	return b
}

func TestBrowserReachesTheInstanceThroughItsDialBack(t *testing.T) {
	cases := []struct {
		path string
		kind relayv1.Incoming_Kind
	}{
		{"/channel", relayv1.Incoming_KIND_CHANNEL},
		{"/pair/channel", relayv1.Incoming_KIND_PAIRING},
		{"/join/channel", relayv1.Incoming_KIND_JOIN},
	}
	for _, tc := range cases {
		t.Run(tc.path, func(t *testing.T) {
			r := relaytest.Start(t)
			key := newKey(t)
			i := register(t, r.URL, key)

			b := connect(t, r.URL, "/i/"+instanceID(key)+tc.path)
			first := randomBytes(64)
			send(t, b, first)
			in := i.incoming()
			if in.GetKind() != tc.kind {
				t.Errorf("kind %v, want %v", in.GetKind(), tc.kind)
			}
			if in.GetClientIp() != "127.0.0.1" {
				t.Errorf("client IP %q, want 127.0.0.1", in.GetClientIp())
			}
			if tok, err := base64.RawURLEncoding.DecodeString(in.GetToken()); err != nil || len(tok) != 32 {
				t.Errorf("token %q isn't 32 bytes as base64url", in.GetToken())
			}
			if !bytes.Equal(in.GetFirstMessage(), first) {
				t.Error("the incoming doesn't carry the browser's first message as it sent it")
			}

			d := dialBack(t, r.URL, in.GetToken())
			if got := receive(t, d); !bytes.Equal(got, first) {
				t.Error("the browser's first message changed on its way")
			}
			back := randomBytes(64)
			send(t, d, back)
			if got := receive(t, b); !bytes.Equal(got, back) {
				t.Error("the instance's message changed on its way")
			}
		})
	}
}

func TestDialBackTokenWorksOnce(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)
	i := register(t, r.URL, key)
	open(t, r.URL, "/i/"+instanceID(key)+"/channel")
	token := i.incoming().GetToken()
	dialBack(t, r.URL, token)

	for name, token := range map[string]string{"used": token, "unknown": base64.RawURLEncoding.EncodeToString(randomBytes(32))} {
		t.Run(name, func(t *testing.T) {
			if _, resp, err := websocket.Dial(ctx(t), wsURL(r.URL, "/relay/accept/"+token), nil); err == nil || resp.StatusCode != http.StatusGone {
				t.Errorf("dial-back: %v, want HTTP %d", err, http.StatusGone)
			}
		})
	}
}

func TestBrowserOfAnUnknownIDIsOffline(t *testing.T) {
	r := relaytest.Start(t)
	b := connect(t, r.URL, "/i/"+instanceID(newKey(t))+"/channel")
	if code := closeCode(t, b); code != status(relayv1.CloseCode_CLOSE_CODE_OFFLINE) {
		t.Errorf("closed with %v, want offline", code)
	}
}

func TestBrowserIsOfflineWhenTheDialBackDoesntComeInTime(t *testing.T) {
	r := relay.New(relay.Options{})
	relay.SetTokenLife(r, 50*time.Millisecond)
	origin := serve(t, r)
	key := newKey(t)
	i := register(t, origin, key)

	b := open(t, origin, "/i/"+instanceID(key)+"/channel")
	token := i.incoming().GetToken()
	if code := closeCode(t, b); code != status(relayv1.CloseCode_CLOSE_CODE_OFFLINE) {
		t.Errorf("closed with %v, want offline", code)
	}
	if _, resp, err := websocket.Dial(ctx(t), wsURL(origin, "/relay/accept/"+token), nil); err == nil || resp.StatusCode != http.StatusGone {
		t.Errorf("late dial-back: %v, want HTTP %d", err, http.StatusGone)
	}
}

func TestReplacedRegistrationDropsItsPendingBrowsers(t *testing.T) {
	r := relay.New(relay.Options{})
	// Outlives the test, so only the replacement closes the browser.
	relay.SetTokenLife(r, time.Minute)
	origin := serve(t, r)
	key := newKey(t)
	older := register(t, origin, key)
	b := open(t, origin, "/i/"+instanceID(key)+"/channel")
	token := older.incoming().GetToken()

	register(t, origin, key)
	if code := closeCode(t, b); code != status(relayv1.CloseCode_CLOSE_CODE_OFFLINE) {
		t.Errorf("closed with %v, want offline", code)
	}
	if _, resp, err := websocket.Dial(ctx(t), wsURL(origin, "/relay/accept/"+token), nil); err == nil || resp.StatusCode != http.StatusGone {
		t.Errorf("dial-back of the replaced registration: %v, want HTTP %d", err, http.StatusGone)
	}
}

func status(c relayv1.CloseCode) websocket.StatusCode {
	return websocket.StatusCode(c)
}

func TestTextMessageClosesBothLegs(t *testing.T) {
	r := relaytest.Start(t)
	for _, fromBrowser := range []bool{true, false} {
		b, d := spliced(t, r.URL)
		from := d
		if fromBrowser {
			from = b
		}
		if err := from.Write(ctx(t), websocket.MessageText, []byte("hello")); err != nil {
			t.Fatal(err)
		}
		for leg, c := range map[string]*websocket.Conn{"browser": b, "instance": d} {
			got := <-drain(ctx(t), c)
			if len(got.msgs) != 0 {
				t.Errorf("text from browser %v: %s received %d messages, want none", fromBrowser, leg, len(got.msgs))
			}
			if got.code != status(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR) {
				t.Errorf("text from browser %v: %s closed with %v, want protocol error", fromBrowser, leg, got.code)
			}
		}
	}
}

func TestEitherSideClosingClosesTheOther(t *testing.T) {
	r := relaytest.Start(t)

	b, d := spliced(t, r.URL)
	b.Close(4321, "bye")
	if code := closeCode(t, d); code != 4321 {
		t.Errorf("browser closed: instance closed with %v, want the browser's code", code)
	}

	b, d = spliced(t, r.URL)
	d.Close(websocket.StatusGoingAway, "")
	if code := closeCode(t, b); code != websocket.StatusGoingAway {
		t.Errorf("instance closed: browser closed with %v, want the instance's code", code)
	}
}

// deafDialer dials WebSockets whose pongs are dropped once deaf is set, as for a peer gone without
// closing, which the relay's pings no longer reach.
func deafDialer(deaf *atomic.Bool) *websocket.DialOptions {
	return &websocket.DialOptions{HTTPClient: client(func(c net.Conn) net.Conn { return deafConn{c, deaf} })}
}

// client is an HTTP client for one dial, which reaches the relays inBubble serves over pipes and others
// over TCP, and wraps its connection with wrap, if set.
func client(wrap func(net.Conn) net.Conn) *http.Client {
	tr := &http.Transport{DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
		var c net.Conn
		var err error
		if l, ok := pipes.Load(addr); ok {
			c, err = l.(*pipeListener).dial(ctx)
		} else {
			c, err = (&net.Dialer{}).DialContext(ctx, network, addr)
		}
		if err != nil || wrap == nil {
			return c, err
		}
		return wrap(c), nil
	}}
	return &http.Client{Transport: tr}
}

type deafConn struct {
	net.Conn
	deaf *atomic.Bool
}

func (c deafConn) Write(b []byte) (int, error) {
	// A client writes each frame whole, and a pong's first byte is FIN and opcode 0xA.
	if c.deaf.Load() && len(b) > 0 && b[0] == 0x8a {
		return len(b), nil
	}
	return c.Conn.Write(b)
}

// pipes maps the address of each relay inBubble serves to its listener.
var (
	pipes   sync.Map
	bubbles atomic.Int64
)

// pipeListener accepts connections over in-memory pipes, which a bubble's fake time waits on, unlike
// TCP.
type pipeListener struct {
	conns  chan net.Conn
	closed chan struct{}
	once   sync.Once
}

func (l *pipeListener) dial(ctx context.Context) (net.Conn, error) {
	c, s := net.Pipe()
	select {
	case l.conns <- s:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.closed:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr{} }

type pipeAddr struct{}

func (pipeAddr) Network() string { return "pipe" }
func (pipeAddr) String() string  { return "pipe" }

// inBubble runs f in a synctest bubble, with a relay at origin served over in-memory pipes. Time in a
// bubble is fake and passes only while every goroutine in it waits, so the relay's pings and idle
// timeouts fire on the spec's intervals however slow the machine is.
func inBubble(t *testing.T, f func(t *testing.T, origin string)) {
	t.Helper()
	inBubbleWith(t, relay.Options{}, func(t *testing.T, _ *relay.Relay, origin string) { f(t, origin) })
}

// inBubbleWith is inBubble with a relay r configured by o.
func inBubbleWith(t *testing.T, o relay.Options, f func(t *testing.T, r *relay.Relay, origin string)) {
	t.Helper()
	synctest.Test(t, func(t *testing.T) {
		addr := fmt.Sprintf("pipe-%d.test:80", bubbles.Add(1))
		l := &pipeListener{conns: make(chan net.Conn), closed: make(chan struct{})}
		pipes.Store(addr, l)
		r := relay.New(o)
		srv := &http.Server{Handler: r.Handler()}
		go srv.Serve(l)
		t.Cleanup(func() {
			pipes.Delete(addr)
			r.Close()
			srv.Close()
		})
		f(t, r, "http://"+addr)
	})
}

// pastIdle bounds a wait in a bubble, on its fake time, to well past the relay's idle timeout.
func pastIdle(t *testing.T) context.Context {
	c, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	t.Cleanup(cancel)
	return c
}

func TestSilentSocketIsClosedIdle(t *testing.T) {
	idle := status(relayv1.CloseCode_CLOSE_CODE_IDLE)
	t.Run("a spliced leg", func(t *testing.T) {
		inBubble(t, func(t *testing.T, origin string) {
			key := newKey(t)
			i := register(t, origin, key)
			var deaf atomic.Bool
			deaf.Store(true)
			b := dialWS(t, wsURL(origin, "/i/"+instanceID(key)+"/channel"), deafDialer(&deaf))
			send(t, b, hello)
			d := i.accept(origin)

			// The instance reads, so it answers the relay's pings: only the browser is silent.
			var wg sync.WaitGroup
			for leg, c := range map[string]*websocket.Conn{"browser": b, "instance": d} {
				bound := pastIdle(t)
				wg.Go(func() {
					if code := readClose(bound, c); code != idle {
						t.Errorf("%s closed with %v, want idle", leg, code)
					}
				})
			}
			wg.Wait()
		})
	})

	t.Run("a control connection", func(t *testing.T) {
		inBubble(t, func(t *testing.T, origin string) {
			var deaf atomic.Bool
			i := instance{t, dialWS(t, wsURL(origin, "/relay/register"), deafDialer(&deaf))}
			i.sendProof(i.prove(newKey(t), i.challenge()))
			i.receive()
			deaf.Store(true)
			if code := readClose(pastIdle(t), i.c); code != idle {
				t.Errorf("closed with %v, want idle", code)
			}
		})
	})
}

func TestPongsKeepASilentSpliceOpen(t *testing.T) {
	inBubble(t, func(t *testing.T, origin string) {
		b, d := spliced(t, origin)
		// Both ends read, so they answer the relay's pings, but send nothing.
		reads := map[*websocket.Conn]chan []byte{b: make(chan []byte), d: make(chan []byte)}
		for c, ch := range reads {
			go func() {
				defer close(ch)
				for {
					_, msg, err := c.Read(context.Background())
					if err != nil {
						return
					}
					ch <- msg
				}
			}()
		}

		// Several idle timeouts of silence.
		time.Sleep(5 * time.Minute)
		msg := randomBytes(16)
		send(t, b, msg)
		select {
		case got, ok := <-reads[d]:
			if !ok || !bytes.Equal(got, msg) {
				t.Error("the splice closed while both ends answered pings")
			}
		case <-ctx(t).Done():
			t.Fatal("no message")
		}
	})
}

// A peer gone without a close frame is passed on the same way, at once, rather than leaving the other
// leg open until its idle timeout.
func TestDroppedLegDropsTheOther(t *testing.T) {
	for _, fromBrowser := range []bool{true, false} {
		name := map[bool]string{true: "the browser drops", false: "the instance drops"}[fromBrowser]
		t.Run(name, func(t *testing.T) {
			inBubble(t, func(t *testing.T, origin string) {
				b, d := spliced(t, origin)
				from, to := d, b
				if fromBrowser {
					from, to = b, d
				}
				start := time.Now()
				from.CloseNow()
				if code := readClose(pastIdle(t), to); code != -1 {
					t.Errorf("closed with %v, want dropped without a close frame", code)
				}
				if waited := time.Since(start); waited != 0 {
					t.Errorf("dropped after %v, want at once", waited)
				}
			})
		})
	}
}

// recorder is an Observer that records what it sees.
type recorder struct {
	mu      sync.Mutex
	conns   []relay.Conn
	copied  []copied
	limited []relay.Limit
	// sockets are the counts of sockets the relay reported, in order.
	sockets []int64
	endedCh chan relay.Conn
	// limitedCh gets each limit hit, as limited does.
	limitedCh chan relay.Limit
	refused   int
	failed    chan pushFailure
}

type copied struct {
	browser     relay.Conn
	fromBrowser bool
	size        int
}

type pushFailure struct {
	service string
	status  int
	err     string
}

// newRecorder returns a recorder with room for the ends of more connections, and more failed pushes,
// than a test makes.
func newRecorder() *recorder {
	return &recorder{endedCh: make(chan relay.Conn, 64), limitedCh: make(chan relay.Limit, 64), failed: make(chan pushFailure, 64)}
}

func (o *recorder) Connected(c relay.Conn) func() {
	o.mu.Lock()
	o.conns = append(o.conns, c)
	o.mu.Unlock()
	return func() { o.endedCh <- c }
}

func (o *recorder) Copied(browser relay.Conn, fromBrowser bool, size int) {
	o.mu.Lock()
	o.copied = append(o.copied, copied{browser, fromBrowser, size})
	o.mu.Unlock()
}

func (o *recorder) Limited(l relay.Limit) {
	o.mu.Lock()
	o.limited = append(o.limited, l)
	o.mu.Unlock()
	select {
	case o.limitedCh <- l:
	default:
	}
}

func (o *recorder) Sockets(open int64) {
	o.mu.Lock()
	o.sockets = append(o.sockets, open)
	o.mu.Unlock()
}

func (o *recorder) PushRefused() {
	o.mu.Lock()
	o.refused++
	o.mu.Unlock()
}

func (o *recorder) PushFailed(service string, status int, err error) {
	f := pushFailure{service: service, status: status}
	if err != nil {
		f.err = err.Error()
	}
	o.failed <- f
}

// pushesRefused returns how many notifications the relay refused so far.
func (o *recorder) pushesRefused() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.refused
}

// limits returns the limits the relay reported hits of so far.
func (o *recorder) limits() []relay.Limit {
	o.mu.Lock()
	defer o.mu.Unlock()
	return slices.Clone(o.limited)
}

func TestObserverSeesConnectionsAndCopiedMessages(t *testing.T) {
	o := newRecorder()
	origin := serve(t, relay.New(relay.Options{Observer: o}))
	key := newKey(t)
	i := register(t, origin, key)
	b := connect(t, origin, "/i/"+instanceID(key)+"/pair/channel")
	send(t, b, make([]byte, 3))
	d := dialBack(t, origin, i.incoming().GetToken())
	receive(t, d)
	send(t, b, make([]byte, 4))
	receive(t, d)
	send(t, d, make([]byte, 5))
	receive(t, b)

	browser := relay.Conn{Kind: relay.KindPairing, ID: instanceID(key), ClientIP: "127.0.0.1"}
	o.mu.Lock()
	wantConns := []relay.Conn{{Kind: relay.KindControl, ClientIP: "127.0.0.1"}, browser}
	if len(o.conns) != 2 || o.conns[0] != wantConns[0] || o.conns[1] != wantConns[1] {
		t.Errorf("connections %v, want %v", o.conns, wantConns)
	}
	// The first message once, though the relay read it before the splice and wrote it to the dial-back.
	wantCopied := []copied{{browser, true, 3}, {browser, true, 4}, {browser, false, 5}}
	if !slices.Equal(o.copied, wantCopied) {
		t.Errorf("copied %v, want %v", o.copied, wantCopied)
	}
	o.mu.Unlock()

	b.Close(websocket.StatusNormalClosure, "")
	closeCode(t, d)
	select {
	case c := <-o.endedCh:
		if c != browser {
			t.Errorf("ended %v, want the browser's connection", c)
		}
	case <-ctx(t).Done():
		t.Fatal("the browser's connection didn't end")
	}
}

// The channel's two ends pair and talk through the relay as over loopback, its handshake and sealed
// frames passing unchanged.
func TestChannelWorksThroughTheRelay(t *testing.T) {
	r := relaytest.Start(t)
	instanceKey, browserKey := newKey(t), newKey(t)
	i := register(t, r.URL, instanceKey)
	id := instanceID(instanceKey)

	type opened struct {
		s   *channel.Session
		err error
	}
	// open connects the browser to path and runs handshake on it, and returns the instance's dial-back.
	open := func(path string, handshake func(channel.Transport) (*channel.Session, error)) (chan opened, channel.Transport) {
		bt := connections.WebSocketTransport(connect(t, r.URL, "/i/"+id+path))
		done := make(chan opened, 1)
		go func() {
			s, err := handshake(bt)
			done <- opened{s, err}
		}()
		return done, connections.WebSocketTransport(dialBack(t, r.URL, i.incoming().GetToken()))
	}
	exchange := func(browser, inst *channel.Session, text string) {
		t.Helper()
		if err := browser.Send(ctx(t), wrapperspb.String(text)); err != nil {
			t.Fatal(err)
		}
		m, err := inst.Receive(ctx(t))
		if err != nil {
			t.Fatal(err)
		}
		var got wrapperspb.StringValue
		if err := m.UnmarshalTo(&got); err != nil || got.GetValue() != text {
			t.Errorf("instance received %v, want %q", m, text)
		}
		if err := inst.Send(ctx(t), wrapperspb.String(text+" back")); err != nil {
			t.Fatal(err)
		}
		if m, err = browser.Receive(ctx(t)); err != nil {
			t.Fatal(err)
		}
		if err := m.UnmarshalTo(&got); err != nil || got.GetValue() != text+" back" {
			t.Errorf("browser received %v, want %q", m, text+" back")
		}
	}

	link := channel.PairingLink{InstanceKey: instanceKey.PublicKey().Bytes(), Secret: randomBytes(channel.SecretSize)}
	pairing, it := open("/pair/channel", func(t channel.Transport) (*channel.Session, error) {
		s, _, err := channel.InitiatePairing(context.Background(), t, browserKey, link, "Firefox on Linux")
		return s, err
	})
	req, err := channel.ReadPairing(ctx(t), it, instanceKey)
	if err != nil {
		t.Fatal(err)
	}
	inst, err := req.Answer(ctx(t), link.Secret, channel.PairingWelcome{Name: "laptop"})
	if err != nil {
		t.Fatal(err)
	}
	p := <-pairing
	if p.err != nil {
		t.Fatal(p.err)
	}
	exchange(p.s, inst, "paired")

	ch, it := open("/channel", func(t channel.Transport) (*channel.Session, error) {
		return channel.Initiate(context.Background(), t, browserKey, instanceKey.PublicKey())
	})
	inst, _, err = channel.Accept(ctx(t), it, instanceKey, func(_ context.Context, key []byte) error {
		if !bytes.Equal(key, req.BrowserKey) {
			return channel.ErrUntrusted
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	c := <-ch
	if c.err != nil {
		t.Fatal(c.err)
	}
	exchange(c.s, inst, "hello")
}
