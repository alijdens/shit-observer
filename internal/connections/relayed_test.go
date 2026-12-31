package connections

import (
	"context"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"syscall"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/relay/relaytest"
)

// copiedBytes is a relay's observer that adds up the bytes the relay counts.
type copiedBytes struct {
	relay.Observer
	mu    sync.Mutex
	total int64
	// more gets a value when total grew.
	more chan struct{}
	// ended gets a value when a browser's connection ended.
	ended chan struct{}
}

func (o *copiedBytes) Connected(c relay.Conn) func() {
	return func() {
		if c.Kind == relay.KindChannel {
			o.ended <- struct{}{}
		}
	}
}

func (o *copiedBytes) Copied(_ relay.Conn, _ bool, size int) {
	o.mu.Lock()
	o.total += int64(size)
	o.mu.Unlock()
	select {
	case o.more <- struct{}{}:
	default:
	}
}

func (o *copiedBytes) Limited(relay.Limit) {}
func (o *copiedBytes) Sockets(int64)       {}

func (o *copiedBytes) sum() int64 {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.total
}

func (o *copiedBytes) waitFor(t *testing.T, bytes int64) {
	t.Helper()
	timeout := time.After(waitTimeout)
	for o.sum() < bytes {
		select {
		case <-o.more:
		case <-timeout:
			t.Fatalf("the relay counted %d bytes, want %d", o.sum(), bytes)
		}
	}
}

// relayedFixture is a limitFixture whose guests come through a relay.
type relayedFixture struct {
	*limitFixture
	url    string
	copied *copiedBytes
	served chan error
	// held is closed to let go of the handler of a message holdUp.
	held chan struct{}
}

// holdUp is a message whose handler keeps the instance from reading on, as one waiting for its turn does.
const holdUp = "hold up"

func (f *relayedFixture) Serve(ctx context.Context, c *GuestConn, m *anypb.Any, id string) (proto.Message, error) {
	f.limitFixture.Serve(ctx, c, m, id)
	var s wrapperspb.StringValue
	if m.UnmarshalTo(&s) == nil && s.GetValue() == holdUp {
		<-f.held
	}
	return nil, nil
}

func newRelayedFixture(t *testing.T) *relayedFixture {
	t.Helper()
	f := &relayedFixture{
		limitFixture: newLimitFixture(t),
		copied:       &copiedBytes{more: make(chan struct{}, 1), ended: make(chan struct{}, 1)},
		served:       make(chan error, 1),
		held:         make(chan struct{}),
	}
	f.reg.guests = f
	r := relaytest.StartWith(t, relay.Options{Observer: f.copied, Limits: relay.DefaultLimits()})
	key, err := f.st.InstanceKey(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	client := relay.NewClient(r.URL, f.reg.Answer, relaytest.DeclineJoins, func(_ relay.Kind, c *websocket.Conn, _ string) {
		f.served <- f.reg.Serve(RelayedTransport(c))
	})
	client.Start(t.Context(), key)
	t.Cleanup(func() { client.Stop(context.Background()) })
	id := channel.InstanceID(f.instance.Bytes())
	// Nothing tells when the relay routes the id to the instance.
	for deadline := time.Now().Add(waitTimeout); ; time.Sleep(time.Millisecond) {
		if _, ok := r.Lookup(id); ok {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the instance didn't register")
		}
	}
	f.url = "ws" + strings.TrimPrefix(r.URL, "http") + "/i/" + id + "/channel"
	return f
}

func TestWhatTheRelayCountedOfAnEndedGuestCounts(t *testing.T) {
	const flood, frame = 2 << 20, 256 << 10
	for name, end := range map[string]func(t *testing.T, f *relayedFixture, ws *websocket.Conn){
		"the instance ends it": func(*testing.T, *relayedFixture, *websocket.Conn) {},
		"the guest drops it": func(t *testing.T, f *relayedFixture, ws *websocket.Conn) {
			ws.CloseNow()
			select {
			case <-f.copied.ended:
			case <-time.After(waitTimeout):
				t.Fatal("the relay didn't see the guest go")
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newRelayedFixture(t)
			ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
			defer cancel()
			ws, _, err := websocket.Dial(ctx, f.url, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer ws.CloseNow()
			s, err := channel.Initiate(ctx, WebSocketTransport(ws), f.guest(t).ECDH, f.instance)
			if err != nil {
				t.Fatal(err)
			}
			send(t, s, holdUp)
			select {
			case <-f.handled:
			case <-ctx.Done():
				t.Fatal("the guest's message wasn't handled")
			}
			// The first of them ends the connection, once the instance reads it.
			for range flood / frame {
				if err := ws.Write(ctx, websocket.MessageBinary, make([]byte, frame)); err != nil {
					t.Fatal(err)
				}
			}
			f.copied.waitFor(t, flood)
			end(t, f, ws)
			close(f.held)
			select {
			case <-f.served:
			case <-ctx.Done():
				t.Fatal("Serve didn't return")
			}
			counted, relayed := f.guestBytes(), f.copied.sum()
			if counted < relayed {
				t.Errorf("%d bytes count, want at least the %d the relay counted", counted, relayed)
			}
			if name == "the instance ends it" && counted > relayed+relayHolds {
				t.Errorf("%d bytes count, want at most a buffer more than the %d the relay counted", counted, relayed)
			}
		})
	}
}

// Guests come and go all day, so leaving, or losing the connection, costs them nothing.
func TestAGuestThatLeavesCountsForNoMoreThanTheRelayCounted(t *testing.T) {
	for name, leave := range map[string]func(ws *websocket.Conn){
		"closing":  func(ws *websocket.Conn) { ws.Close(websocket.StatusNormalClosure, "") },
		"dropping": func(ws *websocket.Conn) { ws.CloseNow() },
	} {
		t.Run(name, func(t *testing.T) {
			f := newRelayedFixture(t)
			ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
			defer cancel()
			ws, _, err := websocket.Dial(ctx, f.url, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer ws.CloseNow()
			s, err := channel.Initiate(ctx, WebSocketTransport(ws), f.guest(t).ECDH, f.instance)
			if err != nil {
				t.Fatal(err)
			}
			send(t, s, "hello")
			select {
			case <-f.handled:
			case <-ctx.Done():
				t.Fatal("the guest's message wasn't handled")
			}
			leave(ws)
			select {
			case <-f.served:
			case <-ctx.Done():
				t.Fatal("Serve didn't return")
			}
			if counted, relayed := f.guestBytes(), f.copied.sum(); counted != relayed {
				t.Errorf("%d bytes count, want the %d the relay counted", counted, relayed)
			}
		})
	}
}

// dialPipe returns both ends of a WebSocket over an in-memory pipe, which a bubble's time waits on.
func dialPipe(t *testing.T) (dialed, accepted *websocket.Conn) {
	t.Helper()
	dialed, accepted, _ = dialBreakable(t)
	return dialed, accepted
}

// breakable is a connection that breaks as a socket does: one call is told why, and the others find it closed.
type breakable struct {
	net.Conn
	mu          sync.Mutex
	read, write error
}

func (c *breakable) breakWith(read, write error) {
	c.mu.Lock()
	c.read, c.write = read, write
	c.mu.Unlock()
	c.Conn.Close()
}

func (c *breakable) Read(p []byte) (int, error) {
	n, err := c.Conn.Read(p)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err != nil && c.read != nil {
		err = c.read
		if err != io.EOF {
			err = &net.OpError{Op: "read", Net: "tcp", Err: err}
		}
	}
	return n, err
}

func (c *breakable) Write(p []byte) (int, error) {
	n, err := c.Conn.Write(p)
	c.mu.Lock()
	broken := c.write
	c.mu.Unlock()
	if err != nil && broken != nil {
		err = &net.OpError{Op: "write", Net: "tcp", Err: broken}
		// What a read that ended with it brings about comes first.
		time.Sleep(time.Millisecond)
	}
	return n, err
}

// dialBreakable is dialPipe, with the connection under dialed.
func dialBreakable(t *testing.T) (dialed, accepted *websocket.Conn, under *breakable) {
	t.Helper()
	pipe, far := net.Pipe()
	near := &breakable{Conn: pipe}
	got := make(chan *websocket.Conn, 1)
	l := &oneConn{conn: make(chan net.Conn, 1), closed: make(chan struct{})}
	l.conn <- far
	srv := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		c, err := websocket.Accept(w, req, nil)
		if err != nil {
			t.Error(err)
		}
		got <- c
	})}
	go srv.Serve(l)
	t.Cleanup(func() { srv.Close() })
	tr := &http.Transport{DialContext: func(context.Context, string, string) (net.Conn, error) { return near, nil }}
	dialed, _, err := websocket.Dial(context.Background(), "ws://pipe.test", &websocket.DialOptions{HTTPClient: &http.Client{Transport: tr}})
	if err != nil {
		t.Fatal(err)
	}
	accepted = <-got
	t.Cleanup(func() {
		dialed.CloseNow()
		accepted.CloseNow()
	})
	return dialed, accepted, near
}

// oneConn is a listener that accepts one connection.
type oneConn struct {
	conn   chan net.Conn
	once   sync.Once
	closed chan struct{}
}

func (l *oneConn) Accept() (net.Conn, error) {
	select {
	case c := <-l.conn:
		return c, nil
	case <-l.closed:
		return nil, io.EOF
	}
}

func (l *oneConn) Close() error {
	l.once.Do(func() { close(l.closed) })
	return nil
}

func (l *oneConn) Addr() net.Addr { return &net.TCPAddr{} }

// A relay that can't pass a guest what the instance sends, since the guest doesn't read, never reads that the
// instance ends the connection.
func TestAGuestTheRelayDoesNotEndCountsForWhatMayBeOnItsWay(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		d := f.guest(t)
		dialed, accepted := dialPipe(t)
		served := make(chan error, 1)
		go func() { served <- f.reg.Serve(RelayedTransport(dialed)) }()
		if _, err := channel.Initiate(context.Background(), WebSocketTransport(accepted), d.ECDH, f.instance); err != nil {
			t.Fatal(err)
		}
		// Nothing reads accepted from here on.
		if err := accepted.Write(context.Background(), websocket.MessageBinary, []byte("junk")); err != nil {
			t.Fatal(err)
		}
		synctest.Wait()
		// It holds one of the relay's connections until it is dropped.
		for range maxConnsPerGuest - 1 {
			f.stall(t, d)
		}
		f.expectTurnedAway(t, d)
		f.expectOwnerServed(t)
		if got := f.guestBytes(); got >= maxUnheard {
			t.Errorf("%d bytes count while the instance waits for the relay", got)
		}

		time.Sleep(hearOutFor)
		synctest.Wait()
		select {
		case <-served:
		default:
			t.Fatalf("the connection is still there after %v", hearOutFor)
		}
		if got := f.guestBytes(); got < maxUnheard {
			t.Errorf("%d bytes count, want at least %d", got, maxUnheard)
		}
		f.stall(t, d)
	})
}

// What a broken connection threw away can't be known, so it counts for what the sockets hold, but only when
// something may have been waiting: guests lose quiet connections all day.
func TestABrokenConnectionCountsForWhatItMayHaveLost(t *testing.T) {
	answer := wrapperspb.String("an answer")
	type losing struct {
		c     *GuestConn
		s     *channel.Session
		guest *websocket.Conn
		under *breakable
	}
	for name, tc := range map[string]struct {
		// held is whether the instance is handling a message, rather than reading, when lose is called.
		held bool
		lose func(t *testing.T, l losing)
		// most is the most that counts for what was lost; 0 when it is maxUnheard, and no less.
		most int64
	}{
		"a write is told, and the instance wasn't reading": {held: true, lose: func(t *testing.T, l losing) {
			l.under.breakWith(io.EOF, syscall.ECONNRESET)
			l.c.Send(context.Background(), answer)
		}},
		"the write that ends it is told": {held: true, lose: func(t *testing.T, l losing) {
			l.under.breakWith(io.EOF, syscall.ECONNRESET)
			l.c.Close()
		}},
		"a read is told, and the instance wasn't reading": {held: true, lose: func(t *testing.T, l losing) {
			l.under.breakWith(syscall.ECONNRESET, syscall.EPIPE)
		}},
		"in the middle of a message": {lose: func(t *testing.T, l losing) {
			w, err := l.guest.Writer(context.Background(), websocket.MessageBinary)
			if err != nil {
				t.Fatal(err)
			}
			// More than the library buffers.
			if _, err := w.Write(make([]byte, 16<<10)); err != nil {
				t.Fatal(err)
			}
			synctest.Wait()
			l.under.breakWith(syscall.ECONNRESET, syscall.EPIPE)
		}},
		"a write is told as a read that just started ends": {lose: func(t *testing.T, l losing) {
			// The guest doesn't read, so it waits.
			l.c.Send(context.Background(), answer)
			send(t, l.s, "again")
			synctest.Wait()
			l.under.breakWith(io.EOF, syscall.ECONNRESET)
		}},
		"after an empty message that took a while to come": {lose: func(t *testing.T, l losing) {
			if err := l.guest.Write(context.Background(), websocket.MessageBinary, nil); err != nil {
				t.Fatal(err)
			}
			// The guest doesn't read, so the relay doesn't end it.
		}},
		"while the answer to a ping waits": {lose: func(t *testing.T, l losing) {
			// The guest doesn't read, so neither the ping's answer nor what ends the connection goes out.
			ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
			defer cancel()
			l.guest.Ping(ctx)
		}},
		"the answer to a ping is told": {lose: func(t *testing.T, l losing) {
			// The guest doesn't read, so the answer waits.
			ctx, cancel := context.WithCancel(context.Background())
			t.Cleanup(cancel)
			go l.guest.Ping(ctx)
			synctest.Wait()
			l.under.breakWith(io.EOF, syscall.ECONNRESET)
		}},
		"the instance gives up on a write": {lose: func(t *testing.T, l losing) {
			// The guest doesn't read.
			l.c.Send(context.Background(), answer)
			synctest.Wait()
			l.c.Close()
		}},
		"the relay had closed it": {held: true, most: relayHolds + 1<<10, lose: func(t *testing.T, l losing) {
			l.under.breakWith(io.EOF, syscall.EPIPE)
			l.c.Send(context.Background(), answer)
		}},
		"a quiet one, and a read is told": {most: relayHolds, lose: func(t *testing.T, l losing) {
			l.under.breakWith(syscall.ECONNRESET, syscall.EPIPE)
		}},
		"a quiet one, and a write is told": {most: relayHolds + 1<<10, lose: func(t *testing.T, l losing) {
			l.under.breakWith(io.EOF, syscall.ETIMEDOUT)
			l.c.Send(context.Background(), answer)
		}},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := &relayedFixture{limitFixture: newLimitFixture(t), held: make(chan struct{})}
				f.reg.guests = f
				dialed, accepted, under := dialBreakable(t)
				served := make(chan error, 1)
				go func() { served <- f.reg.Serve(RelayedTransport(dialed)) }()
				s, err := channel.Initiate(context.Background(), WebSocketTransport(accepted), f.guest(t).ECDH, f.instance)
				if err != nil {
					t.Fatal(err)
				}
				text := "hello"
				if tc.held {
					text = holdUp
				}
				send(t, s, text)
				c := f.expectAt(t, text, 0)
				time.Sleep(quietFor)
				synctest.Wait()
				before := f.guestBytes()

				tc.lose(t, losing{c, s, accepted, under})
				// The writes it brings about end.
				time.Sleep(time.Second)
				synctest.Wait()
				close(f.held)
				<-served
				lost := f.guestBytes() - before
				if tc.most == 0 && lost < maxUnheard {
					t.Errorf("%d bytes count for it, want at least %d", lost, maxUnheard)
				}
				if tc.most != 0 && lost > tc.most {
					t.Errorf("%d bytes count for it, want at most %d", lost, tc.most)
				}
			})
		})
	}
}

// Any other device's connection is dropped at once, as on loopback.
func TestARelayedPairedBrowserIsDroppedAtOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		for name, d := range map[string]channeltest.Browser{"paired": f.owner, "stranger": channeltest.NewBrowser(t)} {
			dialed, accepted := dialPipe(t)
			served := make(chan error, 1)
			go func() { served <- f.reg.Serve(RelayedTransport(dialed)) }()
			start := time.Now()
			if _, err := channel.Initiate(context.Background(), WebSocketTransport(accepted), d.ECDH, f.instance); err == nil {
				if err := accepted.Write(context.Background(), websocket.MessageBinary, []byte("junk")); err != nil {
					t.Fatal(err)
				}
			}
			<-served
			if waited := time.Since(start); waited != 0 {
				t.Errorf("%s: dropped after %v", name, waited)
			}
		}
		if got := f.guestBytes(); got != 0 {
			t.Errorf("%d bytes count as guests'", got)
		}
	})
}
