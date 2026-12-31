package relay_test

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/emptypb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	"github.com/alijdens/shit-observer/internal/connections"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/relay/relaytest"
)

// dialedBack is a browser's connection the client handed to its Serve.
type dialedBack struct {
	kind     relay.Kind
	c        *websocket.Conn
	clientIP string
}

// runningClient is a client started for a test, with the states it records and the connections it
// serves.
type runningClient struct {
	*relay.Client
	served chan dialedBack

	mu     sync.Mutex
	states []relay.ClientState
	added  chan struct{}
}

// newClient returns a client of the relay at origin that dials back for every browser, which the test
// starts.
func newClient(t *testing.T, origin string) *runningClient {
	t.Helper()
	return newCheckingClient(t, origin, func(context.Context, []byte) ([]byte, error) { return nil, nil }, relaytest.DeclineJoins)
}

// newCheckingClient returns a client of the relay at origin that checks channel connections with check and
// joins with checkJoin, which the test starts.
func newCheckingClient(t *testing.T, origin string, check, checkJoin relay.Check) *runningClient {
	t.Helper()
	rc := &runningClient{served: make(chan dialedBack), added: make(chan struct{}, 1)}
	// Ends before the client stops, so a connection the test doesn't take doesn't block it.
	done := make(chan struct{})
	rc.Client = relay.NewClient(origin, check, checkJoin, func(kind relay.Kind, c *websocket.Conn, clientIP string) {
		select {
		case rc.served <- dialedBack{kind, c, clientIP}:
		case <-done:
			c.CloseNow()
		}
	})
	relay.OnClientState(rc.Client, func(s relay.ClientState) {
		rc.mu.Lock()
		rc.states = append(rc.states, s)
		rc.mu.Unlock()
		select {
		case rc.added <- struct{}{}:
		default:
		}
	})
	t.Cleanup(func() {
		if err := rc.Stop(ctx(t)); err != nil {
			t.Error(err)
		}
	})
	t.Cleanup(func() { close(done) })
	return rc
}

// startClient starts a client of the relay at origin for key, with backoffs short enough for a test.
func startClient(t *testing.T, origin string, key *ecdh.PrivateKey) *runningClient {
	t.Helper()
	return started(t, newClient(t, origin), key)
}

func started(t *testing.T, rc *runningClient, key *ecdh.PrivateKey) *runningClient {
	t.Helper()
	relay.SetClientBackoff(rc.Client, time.Millisecond, 10*time.Millisecond)
	rc.Start(t.Context(), key)
	return rc
}

// dialedBack waits for the dial-back the client serves next.
func (rc *runningClient) dialedBack(t *testing.T) dialedBack {
	t.Helper()
	select {
	case d := <-rc.served:
		t.Cleanup(func() { d.c.CloseNow() })
		return d
	case <-ctx(t).Done():
		t.Fatal("the client served no dial-back")
		return dialedBack{}
	}
}

// The client checks a channel connection's first message before dialling back:
// a paired browser is dialled back, a key that isn't paired
// gets the instance's answer, and anything else is closed, neither of them with a socket.
func TestClientDialsBackOnlyForAPairedBrowser(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)
	paired := channeltest.NewBrowser(t)
	trusted := func(_ context.Context, deviceKey []byte) error {
		if !bytes.Equal(deviceKey, paired.Key()) {
			return channel.ErrUntrusted
		}
		return nil
	}
	rc := started(t, newCheckingClient(t, r.URL, func(ctx context.Context, first []byte) ([]byte, error) {
		return channel.Answer(ctx, key, first, trusted)
	}, relaytest.DeclineJoins), key)
	rc.waitFor(t, "connected", connected)
	lookup(t, r, key)
	path := "/i/" + instanceID(key)

	// noDialBack fails the test if the client served a dial-back.
	noDialBack := func(t *testing.T) {
		t.Helper()
		select {
		case <-rc.served:
			t.Error("the client dialled back for a browser it refuses")
		default:
		}
	}

	t.Run("garbage", func(t *testing.T) {
		b := connect(t, r.URL, path+"/channel")
		send(t, b, randomBytes(64))
		if code := closeCode(t, b); code != status(relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR) {
			t.Errorf("closed with %v, want a protocol error", code)
		}
		noDialBack(t)
	})

	t.Run("a key that isn't paired", func(t *testing.T) {
		b := connect(t, r.URL, path+"/channel")
		_, err := channel.Initiate(ctx(t), connections.WebSocketTransport(b), channeltest.NewBrowser(t).ECDH, key.PublicKey())
		if !errors.Is(err, channel.ErrNotPaired) {
			t.Errorf("the handshake failed with %v, want the instance's answer that it isn't paired", err)
		}
		noDialBack(t)
	})

	t.Run("a paired browser", func(t *testing.T) {
		b := connect(t, r.URL, path+"/channel")
		initiated := make(chan error, 1)
		var browser *channel.Session
		go func() {
			var err error
			browser, err = channel.Initiate(ctx(t), connections.WebSocketTransport(b), paired.ECDH, key.PublicKey())
			initiated <- err
		}()
		d := rc.dialedBack(t)
		instance, _, err := channel.Accept(ctx(t), connections.WebSocketTransport(d.c), key, trusted)
		if err != nil {
			t.Fatalf("the instance refused the paired browser: %v", err)
		}
		if err := <-initiated; err != nil {
			t.Fatalf("the paired browser's handshake failed: %v", err)
		}
		if err := browser.Send(ctx(t), &emptypb.Empty{}); err != nil {
			t.Fatal(err)
		}
		if _, err := instance.Receive(ctx(t)); err != nil {
			t.Errorf("the instance didn't get the browser's message: %v", err)
		}
	})

	// Pairing has no key to check yet, so its first message isn't checked.
	t.Run("pairing", func(t *testing.T) {
		b := connect(t, r.URL, path+"/pair/channel")
		first := randomBytes(64)
		send(t, b, first)
		if got := receive(t, rc.dialedBack(t).c); !bytes.Equal(got, first) {
			t.Errorf("the dial-back's first message is %q, want the browser's", got)
		}
	})
}

// waitFor takes the client's states, in the order it recorded them, until one matches, and returns it.
func (rc *runningClient) waitFor(t *testing.T, what string, match func(relay.ClientState) bool) relay.ClientState {
	t.Helper()
	bound := ctx(t)
	for {
		rc.mu.Lock()
		for len(rc.states) > 0 {
			s := rc.states[0]
			rc.states = rc.states[1:]
			if match(s) {
				rc.mu.Unlock()
				return s
			}
		}
		rc.mu.Unlock()
		select {
		case <-rc.added:
		case <-bound.Done():
			t.Fatalf("the client never got %s; it is %+v", what, rc.State())
		}
	}
}

func connected(s relay.ClientState) bool    { return s.Connected }
func disconnected(s relay.ClientState) bool { return !s.Connected }

func TestClientRegistersAndServesBrowsersThroughTheRelay(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)
	rc := startClient(t, r.URL, key)
	rc.waitFor(t, "connected", connected)
	lookup(t, r, key)

	for path, kind := range map[string]relay.Kind{"/channel": relay.KindChannel, "/pair/channel": relay.KindPairing} {
		t.Run(path, func(t *testing.T) {
			b := connect(t, r.URL, "/i/"+instanceID(key)+path)
			// The largest the relay takes, whose incoming the client reads within its control limit.
			first := randomBytes(4 << 10)
			send(t, b, first)
			var d dialedBack
			select {
			case d = <-rc.served:
			case <-ctx(t).Done():
				t.Fatal("the client served no dial-back")
			}
			t.Cleanup(func() { d.c.CloseNow() })
			if d.kind != kind || d.clientIP != "127.0.0.1" {
				t.Errorf("served kind %v from %q, want %v from 127.0.0.1", d.kind, d.clientIP, kind)
			}
			if got := receive(t, d.c); string(got) != string(first) {
				t.Errorf("the dial-back's first message is %q, want the browser's", got)
			}
			// Over coder/websocket's default read limit of 32 KiB, as a long comment may be.
			msg := randomBytes(100 << 10)
			send(t, b, msg)
			if got := receive(t, d.c); string(got) != string(msg) {
				t.Error("the browser's message didn't reach the dial-back")
			}
			send(t, d.c, msg)
			if got := receive(t, b); string(got) != string(msg) {
				t.Error("the dial-back's message didn't reach the browser")
			}
		})
	}
	if s := rc.State(); !s.Connected || s.Refusal != "" {
		t.Errorf("state %+v, want connected with no refusal", s)
	}
}

func TestClientReconnectsAfterADrop(t *testing.T) {
	r := relaytest.Start(t)
	key := newKey(t)
	rc := startClient(t, r.URL, key)
	rc.waitFor(t, "connected", connected)

	r.Restart()
	rc.waitFor(t, "the drop", disconnected)
	rc.waitFor(t, "connected again", connected)
	lookup(t, r, key)
}

// waits returns the waits c picks before reconnecting, which the test sets up before starting c.
func waits(c *relay.Client) <-chan time.Duration {
	ch := make(chan time.Duration, 100)
	relay.OnClientWait(c, func(d time.Duration) {
		select {
		case ch <- d:
		default:
		}
	})
	return ch
}

func nextWait(t *testing.T, waits <-chan time.Duration) time.Duration {
	t.Helper()
	select {
	case d := <-waits:
		return d
	case <-ctx(t).Done():
		t.Fatal("the client never waited to reconnect")
		return 0
	}
}

// An instance's line, the app protocol number its pages speak, is on no control message: registration
// compares the control number alone, so one of another line than the relay's latest app registers, and a
// browser's connection reaches it.
func TestInstanceOfAnotherLineRegistersAndBrowsersReachIt(t *testing.T) {
	r := relaytest.Start(t)
	// Both sides' control number is apart from the app's, which registration would refuse were it compared.
	control := channel.ProtocolVersion + 2
	relay.SetControlVersion(r.Relay, control)
	key := newKey(t)
	rc := newClient(t, r.URL)
	relay.SetClientControlVersion(rc.Client, control)
	started(t, rc, key)
	rc.waitFor(t, "connected", connected)
	lookup(t, r, key)

	// The relay reads neither hello: they stand for a page and an instance of that line.
	line := channel.ProtocolVersion + 1
	b := connect(t, r.URL, "/i/"+instanceID(key)+"/channel")
	deviceHello, err := proto.Marshal(&channelv1.DeviceHello{ProtocolVersion: line})
	if err != nil {
		t.Fatal(err)
	}
	send(t, b, deviceHello)
	d := rc.dialedBack(t)
	if got := receive(t, d.c); !bytes.Equal(got, deviceHello) {
		t.Errorf("the instance got %x, want the page's hello", got)
	}
	instanceHello, err := proto.Marshal(&channelv1.InstanceHello{ProtocolVersion: line})
	if err != nil {
		t.Fatal(err)
	}
	send(t, d.c, instanceHello)
	if got := receive(t, b); !bytes.Equal(got, instanceHello) {
		t.Errorf("the page got %x, want the instance's hello", got)
	}
}

func TestClientIgnoresARelayMessageItDoesntKnow(t *testing.T) {
	const endpoint = "https://fcm.googleapis.com/fcm/send/gone"
	done := make(chan struct{})
	origin := fakeRelay(t, func(c *websocket.Conn) {
		if err := c.Write(context.Background(), websocket.MessageBinary, unknownMessage()); err != nil {
			return
		}
		if err := writeProto(c, &relayv1.RelayMessage{Message: &relayv1.RelayMessage_PushGone{PushGone: &relayv1.PushGone{Endpoint: endpoint}}}); err != nil {
			return
		}
		<-done
	})
	t.Cleanup(func() { close(done) })

	rc := newClient(t, origin)
	gone := make(chan string, 1)
	rc.OnPushGone(func(e string) {
		select {
		case gone <- e:
		default:
		}
	})
	started(t, rc, newKey(t))
	select {
	case e := <-gone:
		if e != endpoint {
			t.Errorf("gone %q, want %q", e, endpoint)
		}
	case <-ctx(t).Done():
		t.Fatal("the client didn't handle the message after the unknown one")
	}
	if s := rc.State(); !s.Connected {
		t.Errorf("state %+v, want still connected", s)
	}
}

func TestClientSaysWhetherItsRelayCarriesJoins(t *testing.T) {
	done := make(chan struct{})
	older := fakeRelay(t, func(*websocket.Conn) { <-done })
	t.Cleanup(func() { close(done) })
	for origin, joins := range map[string]bool{relaytest.Start(t).URL: true, older: false} {
		rc := startClient(t, origin, newKey(t))
		if s := rc.waitFor(t, "connected", connected); s.Joins != joins {
			t.Errorf("state %+v, want joins %v", s, joins)
		}
	}
}

func TestClientKeepsRetryingARefusal(t *testing.T) {
	t.Run("a version mismatch", func(t *testing.T) {
		r := relaytest.Start(t)
		rc := newClient(t, r.URL)
		const maxBackoff = 10 * time.Millisecond
		relay.SetClientBackoff(rc.Client, time.Millisecond, maxBackoff)
		relay.SetClientControlVersion(rc.Client, relay.ControlVersion+1)
		waited := waits(rc.Client)
		rc.Start(t.Context(), newKey(t))
		for range 2 {
			s := rc.waitFor(t, "refused", func(s relay.ClientState) bool { return s.Refusal != "" })
			if s.Connected || !strings.Contains(s.Refusal, "the relay needs updating") {
				t.Errorf("state %+v, want disconnected with the relay's message", s)
			}
			// The cap, less its jitter.
			if d := nextWait(t, waited); d < maxBackoff/2 {
				t.Errorf("after a refusal, waited %v, want the cap %v", d, maxBackoff)
			}
		}
	})

	t.Run("another instance with its key", func(t *testing.T) {
		r := relaytest.Start(t)
		key := newKey(t)
		rc := startClient(t, r.URL, key)
		rc.waitFor(t, "connected", connected)

		other := register(t, r.URL, key)
		s := rc.waitFor(t, "replaced", func(s relay.ClientState) bool { return s.Refusal != "" })
		if s.Connected || !strings.Contains(s.Refusal, "Another instance") {
			t.Errorf("state %+v, want disconnected, replaced by another instance", s)
		}
		// Retrying, it takes the id back.
		if s := rc.waitFor(t, "connected again", connected); s.Refusal != "" {
			t.Errorf("state %+v, want the refusal cleared once registered again", s)
		}
		if code := other.closed(); code != relayv1.CloseCode_CLOSE_CODE_REPLACED {
			t.Errorf("the other instance closed with %v, want replaced", code)
		}
	})
}

// fakeRelay starts a relay that registers any instance without checking its proof, then calls
// registered with the control connection, and closes it once registered returns. It returns the relay's
// origin.
func fakeRelay(t *testing.T, registered func(c *websocket.Conn)) string {
	t.Helper()
	ephemeral := newKey(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		c, err := websocket.Accept(w, req, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		ch := &relayv1.Challenge{EphemeralKey: ephemeral.PublicKey().Bytes(), Nonce: randomBytes(32), ControlVersion: relay.ControlVersion}
		if err := writeProto(c, &relayv1.RelayMessage{Message: &relayv1.RelayMessage_Challenge{Challenge: ch}}); err != nil {
			return
		}
		var m relayv1.InstanceMessage
		if err := readProto(c, &m); err != nil {
			return
		}
		id := channel.InstanceID(m.GetProof().GetPublicKey())
		if err := writeProto(c, &relayv1.RelayMessage{Message: &relayv1.RelayMessage_Registered{Registered: &relayv1.Registered{Id: id}}}); err != nil {
			return
		}
		registered(c)
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}

// A relay gone without closing, as after the laptop slept, is dropped once its pings go unanswered.
func TestClientDropsARelayThatStopsAnswering(t *testing.T) {
	registrations := make(chan struct{})
	done := make(chan struct{})
	origin := fakeRelay(t, func(*websocket.Conn) {
		select {
		case registrations <- struct{}{}:
		case <-done:
		}
		// It reads nothing more, so it answers no ping.
		<-done
	})
	t.Cleanup(func() { close(done) })

	rc := newClient(t, origin)
	relay.SetClientBackoff(rc.Client, time.Millisecond, 10*time.Millisecond)
	relay.SetClientLiveness(rc.Client, 10*time.Millisecond, 50*time.Millisecond)
	rc.Start(t.Context(), newKey(t))
	for range 2 {
		select {
		case <-registrations:
		case <-ctx(t).Done():
			t.Fatal("the client didn't register again")
		}
	}
}

// A relay that drops the instance as soon as it registers it is retried with a growing wait, not every
// minimum backoff forever.
func TestClientBacksOffFromARelayThatDropsItRightAway(t *testing.T) {
	origin := fakeRelay(t, func(*websocket.Conn) {})
	rc := newClient(t, origin)
	const minBackoff = time.Millisecond
	relay.SetClientBackoff(rc.Client, minBackoff, time.Second)
	waited := waits(rc.Client)
	rc.Start(t.Context(), newKey(t))
	for range 3 {
		nextWait(t, waited)
	}
	// The fourth wait is 8 times the minimum, less its jitter.
	if d := nextWait(t, waited); d < 4*minBackoff {
		t.Errorf("the fourth wait after a drop right after registering is %v, want it grown from %v", d, minBackoff)
	}
}

func writeProto(c *websocket.Conn, m proto.Message) error {
	b, err := proto.Marshal(m)
	if err != nil {
		return err
	}
	return c.Write(context.Background(), websocket.MessageBinary, b)
}

func readProto(c *websocket.Conn, m proto.Message) error {
	_, b, err := c.Read(context.Background())
	if err != nil {
		return err
	}
	return proto.Unmarshal(b, m)
}
