package relay_test

import (
	"bufio"
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
)

// limitedRelay serves a relay with limits l behind Cloudflare, so that each dial says the IP it comes
// from, and returns its origin and what it reports.
func limitedRelay(t *testing.T, l relay.Limits) (string, *recorder) {
	t.Helper()
	o := newRecorder()
	return serve(t, relay.New(relay.Options{Observer: o, Limits: l, BehindCloudflare: true})), o
}

// from dials path at origin, from ip as Cloudflare's header says.
func from(t *testing.T, origin, path, ip string) *websocket.Conn {
	t.Helper()
	h := http.Header{}
	h.Set("CF-Connecting-IP", ip)
	return dialWS(t, wsURL(origin, path), &websocket.DialOptions{HTTPClient: client(nil), HTTPHeader: h})
}

// registerFrom registers key over a new control connection from ip.
func registerFrom(t *testing.T, origin string, key *ecdh.PrivateKey, ip string) instance {
	t.Helper()
	i := instance{t, from(t, origin, "/relay/register", ip)}
	i.sendProof(i.prove(key, i.challenge()))
	if i.receive().GetRegistered() == nil {
		t.Fatal("not registered")
	}
	return i
}

// splicedFrom returns a browser's channel from ip to the instance i registered under key, and the
// instance's dial-back for it, the browser's first message, hello, passed.
func splicedFrom(t *testing.T, origin string, i instance, key *ecdh.PrivateKey, ip string) (b, d *websocket.Conn) {
	t.Helper()
	b = from(t, origin, "/i/"+instanceID(key)+"/channel", ip)
	send(t, b, hello)
	return b, i.accept(origin)
}

// dialledBackFrom is splicedFrom for a dial-back the relay may refuse: it reads nothing off it.
func dialledBackFrom(t *testing.T, origin string, i instance, key *ecdh.PrivateKey, ip string) (b, d *websocket.Conn) {
	t.Helper()
	b = from(t, origin, "/i/"+instanceID(key)+"/channel", ip)
	send(t, b, hello)
	return b, dialBack(t, origin, i.incoming().GetToken())
}

// wantClosed checks c closes with code.
func wantClosed(t *testing.T, c *websocket.Conn, code relayv1.CloseCode) {
	t.Helper()
	if got := closeCode(t, c); got != status(code) {
		t.Errorf("closed with %v, want %v", got, status(code))
	}
}

// wantLimited checks the connections close with the limited code, and that the relay reported l as
// the last limit hit.
func wantLimited(t *testing.T, o *recorder, l relay.Limit, cs ...*websocket.Conn) {
	t.Helper()
	for _, c := range cs {
		wantClosed(t, c, relayv1.CloseCode_CLOSE_CODE_LIMITED)
	}
	if got := o.limits(); len(got) == 0 || got[len(got)-1] != l {
		t.Errorf("limits hit %v, want %v last", got, l)
	}
}

// offlineID is an id no instance registers.
func offlineID(t *testing.T) string {
	return instanceID(newKey(t))
}

// waitEnded waits until the relay ended c, and with it what its limits counted.
func waitEnded(t *testing.T, o *recorder, c relay.Conn) {
	t.Helper()
	for {
		select {
		case got := <-o.endedCh:
			if got == c {
				return
			}
		case <-ctx(t).Done():
			t.Fatalf("%v didn't end", c)
		}
	}
}

func TestConnectionsOpenPerIPAreLimited(t *testing.T) {
	origin, o := limitedRelay(t, relay.Limits{ConnectionsPerIP: 2})
	// The relay counts a connection after its upgrade, which the dial returns at, and sends its challenge
	// once it counted it: until then the next dial could be counted first.
	held := func() *websocket.Conn {
		i := instance{t, from(t, origin, "/relay/register", "192.0.2.1")}
		i.challenge()
		return i.c
	}
	first := held()
	held()
	wantLimited(t, o, relay.LimitConnectionsPerIP, from(t, origin, "/i/"+offlineID(t)+"/channel", "192.0.2.1"))
	wantClosed(t, from(t, origin, "/i/"+offlineID(t)+"/channel", "192.0.2.2"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)

	first.Close(websocket.StatusNormalClosure, "")
	waitEnded(t, o, relay.Conn{Kind: relay.KindControl, ClientIP: "192.0.2.1"})
	wantClosed(t, from(t, origin, "/i/"+offlineID(t)+"/channel", "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
}

func TestNewConnectionsPerIPAreLimitedPerMinute(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{NewConnectionsPerIP: 2}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		offline := "/i/" + offlineID(t) + "/channel"
		for range 2 {
			wantClosed(t, from(t, origin, offline, "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
		}
		wantLimited(t, o, relay.LimitNewConnectionsPerIP, from(t, origin, offline, "192.0.2.1"))
		wantClosed(t, from(t, origin, offline, "192.0.2.2"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)

		time.Sleep(time.Minute)
		wantClosed(t, from(t, origin, offline, "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
	})
}

func TestPairingConnectionsPerIPAreLimitedPerMinute(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{PairingsPerIP: 1}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		id := offlineID(t)
		wantClosed(t, from(t, origin, "/i/"+id+"/pair/channel", "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
		wantLimited(t, o, relay.LimitPairingsPerIP, from(t, origin, "/i/"+id+"/pair/channel", "192.0.2.1"))
		// Channels aren't pairing attempts, and another IP has its own.
		wantClosed(t, from(t, origin, "/i/"+id+"/channel", "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
		wantClosed(t, from(t, origin, "/i/"+id+"/pair/channel", "192.0.2.2"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)

		time.Sleep(time.Minute)
		wantClosed(t, from(t, origin, "/i/"+id+"/pair/channel", "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
	})
}

// rawFrom upgrades path at the relay inBubble serves at origin, from ip, over a connection the test
// reads by hand, so nothing answers the relay's close as a WebSocket client would.
func rawFrom(t *testing.T, origin, path, ip string) (net.Conn, *bufio.Reader) {
	t.Helper()
	u, err := url.Parse(origin)
	if err != nil {
		t.Fatal(err)
	}
	l, _ := pipes.Load(u.Host)
	c, err := l.(*pipeListener).dial(ctx(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	req, err := http.NewRequest(http.MethodGet, origin+path, nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Upgrade", "websocket")
	req.Header.Set("Connection", "Upgrade")
	req.Header.Set("Sec-WebSocket-Version", "13")
	req.Header.Set("Sec-WebSocket-Key", base64.StdEncoding.EncodeToString(randomBytes(16)))
	req.Header.Set("CF-Connecting-IP", ip)
	if err := req.Write(c); err != nil {
		t.Fatal(err)
	}
	r := bufio.NewReader(c)
	resp, err := http.ReadResponse(r, req)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("answered %d, want an upgrade", resp.StatusCode)
	}
	return c, r
}

// readCloseFrame reads the server's next frame by hand, which must be a close, and returns its code.
func readCloseFrame(t *testing.T, r *bufio.Reader) websocket.StatusCode {
	t.Helper()
	b0, p := readFrame(t, r)
	if b0 != 0x88 {
		t.Fatalf("frame starts %#x, want a close", b0)
	}
	return websocket.StatusCode(binary.BigEndian.Uint16(p))
}

// readFrame reads the server's next frame by hand, of at most 64 KiB, and returns its first byte, its
// FIN bit and opcode, and its payload.
func readFrame(t *testing.T, r *bufio.Reader) (byte, []byte) {
	t.Helper()
	h := make([]byte, 2)
	if _, err := io.ReadFull(r, h); err != nil {
		t.Fatal(err)
	}
	// A server's frames are unmasked.
	n := int(h[1])
	if n == 126 {
		ext := make([]byte, 2)
		if _, err := io.ReadFull(r, ext); err != nil {
			t.Fatal(err)
		}
		n = int(binary.BigEndian.Uint16(ext))
	}
	p := make([]byte, n)
	if _, err := io.ReadFull(r, p); err != nil {
		t.Fatal(err)
	}
	return h[0], p
}

func TestRefusedConnectionIsDroppedASecondAfterItsCloseUnanswered(t *testing.T) {
	for name, path := range map[string]string{"a browser": "/i/" + offlineID(t) + "/channel", "a registration": "/relay/register"} {
		t.Run(name, func(t *testing.T) {
			o := newRecorder()
			inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{NewConnectionsPerIP: 1}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
				from(t, origin, path, "192.0.2.1")
				// The relay counts a connection after upgrading it: this one goes first.
				synctest.Wait()
				_, r := rawFrom(t, origin, path, "192.0.2.1")
				if code := readCloseFrame(t, r); code != status(relayv1.CloseCode_CLOSE_CODE_LIMITED) {
					t.Errorf("closed with %v, want limited", code)
				}
				written := time.Now()
				if _, err := r.ReadByte(); err != io.EOF {
					t.Errorf("read %v after the close, want the end of the connection", err)
				}
				if d := time.Since(written); d > time.Second {
					t.Errorf("dropped %v after the close, want at most 1s", d)
				}
				if got := o.limits(); !slices.Equal(got, []relay.Limit{relay.LimitNewConnectionsPerIP}) {
					t.Errorf("limits hit %v, want %v", got, relay.LimitNewConnectionsPerIP)
				}
			})
		})
	}
}

// statusFrom dials path at origin from ip, which the relay must answer without upgrading, and returns
// the HTTP status it answered.
func statusFrom(t *testing.T, origin, path, ip string) int {
	t.Helper()
	h := http.Header{}
	h.Set("CF-Connecting-IP", ip)
	c, resp, err := websocket.Dial(ctx(t), wsURL(origin, path), &websocket.DialOptions{HTTPClient: client(nil), HTTPHeader: h})
	if err == nil {
		c.CloseNow()
		t.Fatal("upgraded, want an HTTP answer")
	}
	if resp == nil {
		t.Fatal(err)
	}
	return resp.StatusCode
}

func TestFloodFromAnAddressGets429BeforeTheUpgrade(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{NewConnectionsPerIP: 2}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		offline := "/i/" + offlineID(t) + "/channel"
		for range 2 {
			wantClosed(t, from(t, origin, offline, "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
		}
		// The refused attempts count too: they make twice the limit.
		for range 2 {
			wantLimited(t, o, relay.LimitNewConnectionsPerIP, from(t, origin, offline, "192.0.2.1"))
		}
		for _, path := range []string{offline, "/relay/register"} {
			if got := statusFrom(t, origin, path, "192.0.2.1"); got != http.StatusTooManyRequests {
				t.Errorf("%s answered %d, want 429", path, got)
			}
		}
		if got := o.limits(); len(got) != 4 || got[3] != relay.LimitNewConnectionsPerIP {
			t.Errorf("limits hit %v, want the 429s reported as %v", got, relay.LimitNewConnectionsPerIP)
		}
		wantClosed(t, from(t, origin, offline, "192.0.2.2"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)

		time.Sleep(time.Minute)
		wantClosed(t, from(t, origin, offline, "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
	})
}

// A registration takes one socket of the ceiling, and a browser connection two from its admission, the
// second for its dial-back, which the relay takes at the ceiling.
func TestConnectionsPastTheCeilingGet503BeforeTheUpgrade(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{MaxConnections: 3}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		key := newKey(t)
		channel := "/i/" + instanceID(key) + "/channel"
		i := registerFrom(t, origin, key, "192.0.2.1")
		other := registerFrom(t, origin, newKey(t), "192.0.2.2")
		if got := statusFrom(t, origin, channel, "192.0.2.3"); got != http.StatusServiceUnavailable {
			t.Errorf("a browser with one socket free answered %d, want 503", got)
		}
		other.c.Close(websocket.StatusNormalClosure, "")
		synctest.Wait()

		b, d := splicedFrom(t, origin, i, key, "192.0.2.3")
		send(t, b, []byte("hello"))
		if got := receive(t, d); string(got) != "hello" {
			t.Errorf("the dial-back at the ceiling got %q, want hello", got)
		}
		for _, path := range []string{channel, "/i/" + instanceID(key) + "/pair/channel", "/relay/register"} {
			if got := statusFrom(t, origin, path, "192.0.2.4"); got != http.StatusServiceUnavailable {
				t.Errorf("%s at the ceiling answered %d, want 503", path, got)
			}
		}
		if got := o.limits(); len(got) != 4 || slices.ContainsFunc(got, func(l relay.Limit) bool { return l != relay.LimitMaxConnections }) {
			t.Errorf("limits hit %v, want each 503 reported as %v", got, relay.LimitMaxConnections)
		}

		// Closing the browser gives back both its sockets.
		b.Close(websocket.StatusNormalClosure, "")
		closeCode(t, d)
		synctest.Wait()
		b, d = splicedFrom(t, origin, i, key, "192.0.2.3")
		send(t, d, []byte("hi"))
		if got := receive(t, b); string(got) != "hi" {
			t.Errorf("the browser connected again got %q, want hi", got)
		}
		o.mu.Lock()
		defer o.mu.Unlock()
		if got := slices.Max(o.sockets); got != 3 {
			t.Errorf("the relay reported at most %d sockets open, want 3", got)
		}
	})
}

// A full relay answers 503 to an address it would answer 429 to.
func TestCeilingIsCheckedBeforeAFlood(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{MaxConnections: 2, NewConnectionsPerIP: 1}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		from(t, origin, "/relay/register", "192.0.2.1")
		wantLimited(t, o, relay.LimitNewConnectionsPerIP, from(t, origin, "/relay/register", "192.0.2.1"))
		synctest.Wait()
		if got := statusFrom(t, origin, "/relay/register", "192.0.2.1"); got != http.StatusTooManyRequests {
			t.Fatalf("a flood answered %d, want 429", got)
		}
		from(t, origin, "/relay/register", "192.0.2.2")
		synctest.Wait()
		if got := statusFrom(t, origin, "/relay/register", "192.0.2.1"); got != http.StatusServiceUnavailable {
			t.Errorf("a flood at the ceiling answered %d, want 503", got)
		}
	})
}

// Browsers retrying a full relay aren't kept off it once it frees up.
func TestA503IsNoAttemptOfTheAddress(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{MaxConnections: 1, NewConnectionsPerIP: 1}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		full := registerFrom(t, origin, newKey(t), "192.0.2.2")
		for range 3 {
			if got := statusFrom(t, origin, "/relay/register", "192.0.2.1"); got != http.StatusServiceUnavailable {
				t.Fatalf("a full relay answered %d, want 503", got)
			}
		}
		full.c.Close(websocket.StatusNormalClosure, "")
		synctest.Wait()
		registerFrom(t, origin, newKey(t), "192.0.2.1")
	})
}

func TestNoFloodIsTurnedAwayWithoutAConnectionLimit(t *testing.T) {
	origin, _ := limitedRelay(t, relay.Limits{})
	offline := "/i/" + offlineID(t) + "/channel"
	for range 10 {
		wantClosed(t, from(t, origin, offline, "192.0.2.1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
	}
}

func TestBrowserConnectionsPerInstanceAreLimited(t *testing.T) {
	origin, o := limitedRelay(t, relay.Limits{BrowsersPerInstance: 1})
	key := newKey(t)
	id := instanceID(key)
	i := registerFrom(t, origin, key, "198.51.100.1")
	b, d := splicedFrom(t, origin, i, key, "192.0.2.1")
	// A browser the instance turns away never meets the limit, and gets the instance's answer.
	declined := from(t, origin, "/i/"+id+"/channel", "192.0.2.2")
	send(t, declined, hello)
	i.decline(i.incoming().GetToken(), []byte("not paired"))
	if got := receive(t, declined); string(got) != "not paired" {
		t.Errorf("the declined browser got %q, want the instance's answer", got)
	}
	if code := closeCode(t, declined); code != websocket.StatusNormalClosure {
		t.Errorf("the declined browser closed with %v, want a normal close", code)
	}
	// One it dials back for does, and both its legs close.
	nb, nd := dialledBackFrom(t, origin, i, key, "192.0.2.2")
	wantLimited(t, o, relay.LimitBrowsersPerInstance, nb, nd)
	wantClosed(t, from(t, origin, "/i/"+offlineID(t)+"/channel", "192.0.2.2"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)

	b.Close(websocket.StatusNormalClosure, "")
	// Nothing reads the dial-back, which would answer the close the relay passes on.
	d.CloseNow()
	waitEnded(t, o, relay.Conn{Kind: relay.KindChannel, ID: id, ClientIP: "192.0.2.1"})
	splicedFrom(t, origin, i, key, "192.0.2.2")
}

// The instance dials back for every pairing connection, so they have slots of their own, counted from
// the dial-back, and take none of the browsers'.
func TestPairingConnectionsPerInstanceAreLimited(t *testing.T) {
	origin, o := limitedRelay(t, relay.Limits{PairingsPerInstance: 2, BrowsersPerInstance: 1})
	key := newKey(t)
	id := instanceID(key)
	pairing := "/i/" + id + "/pair/channel"
	i := registerFrom(t, origin, key, "198.51.100.1")
	pair := func(ip string) (b, d *websocket.Conn) {
		t.Helper()
		b = from(t, origin, pairing, ip)
		send(t, b, hello)
		return b, i.accept(origin)
	}
	waiting := from(t, origin, pairing, "192.0.2.1")
	send(t, waiting, hello)
	late := i.incoming()
	b, d := pair("192.0.2.2")
	pair("192.0.2.3")
	// The one that waited takes a slot only once the instance dials back for it, and none is left.
	wantLimited(t, o, relay.LimitPairingsPerInstance, waiting, dialBack(t, origin, late.GetToken()))

	// The instance's one browser slot is free.
	splicedFrom(t, origin, i, key, "192.0.2.4")
	cb, cd := dialledBackFrom(t, origin, i, key, "192.0.2.5")
	wantLimited(t, o, relay.LimitBrowsersPerInstance, cb, cd)

	b.Close(websocket.StatusNormalClosure, "")
	// Nothing reads the dial-back, which would answer the close the relay passes on.
	d.CloseNow()
	waitEnded(t, o, relay.Conn{Kind: relay.KindPairing, ID: id, ClientIP: "192.0.2.2"})
	pair("192.0.2.6")
}

// A pairing splice carries so many bytes in all, both ways and the first message included, which count
// against the addresses but not the instance's day.
func TestPairingSpliceBytesAreLimited(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{PairingBytes: 20, BytesPerInstance: 10}, BehindCloudflare: true}, func(t *testing.T, r *relay.Relay, origin string) {
		key := newKey(t)
		id := instanceID(key)
		pairing := "/i/" + id + "/pair/channel"
		i := registerFrom(t, origin, key, "198.51.100.1")
		pair := func(ip string) (b, d *websocket.Conn) {
			t.Helper()
			b = from(t, origin, pairing, ip)
			send(t, b, hello)
			return b, i.accept(origin)
		}
		b, d := pair("192.0.2.1")
		send(t, b, make([]byte, 10))
		receive(t, d)
		send(t, d, make([]byte, 5))
		receive(t, b)
		if got := relay.Charged(r, id); got != 0 {
			t.Errorf("the instance was charged %d bytes, want none", got)
		}
		if got := relay.ChargedIP(r, "192.0.2.1"); got != 20 {
			t.Errorf("the browser's address was charged %d bytes, want 20", got)
		}
		if got := relay.ChargedIP(r, "198.51.100.1"); got != 15 {
			t.Errorf("the instance's address was charged %d bytes, want 15", got)
		}
		send(t, d, make([]byte, 1))
		wantLimited(t, o, relay.LimitPairingBytes, b, d)

		// Each pairing has its own, and the instance's day is whole.
		b, d = pair("192.0.2.2")
		send(t, b, make([]byte, 15))
		receive(t, d)
		cb, cd := splicedFrom(t, origin, i, key, "192.0.2.3")
		send(t, cb, make([]byte, 5))
		receive(t, cd)
		if got := o.limits(); !slices.Equal(got, []relay.Limit{relay.LimitPairingBytes}) {
			t.Errorf("limits hit %v, want only %v", got, relay.LimitPairingBytes)
		}
	})
}

// Someone holding only an instance's id can't use up its limits.
func TestConnectionsTheInstanceDoesntAcceptCostItNothing(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{BrowsersPerInstance: 2, BytesPerInstance: 4 << 10}, BehindCloudflare: true}, func(t *testing.T, r *relay.Relay, origin string) {
		key := newKey(t)
		id := instanceID(key)
		path := "/i/" + id + "/channel"
		i := registerFrom(t, origin, key, "198.51.100.1")
		// Ten times the slots, held open sending nothing.
		for n := range 20 {
			from(t, origin, path, fmt.Sprintf("192.0.2.%d", n+1))
		}
		// And as many again, each sending the instance's day in its first message, refused.
		for n := range 20 {
			b := from(t, origin, path, fmt.Sprintf("203.0.113.%d", n+1))
			send(t, b, randomBytes(4<<10))
			i.decline(i.incoming().GetToken(), nil)
			wantClosed(t, b, relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR)
		}
		if got := relay.Charged(r, id); got != 0 {
			t.Errorf("the instance was charged %d bytes, want none", got)
		}

		b, d := splicedFrom(t, origin, i, key, "192.0.2.100")
		send(t, b, []byte("paired"))
		if got := receive(t, d); string(got) != "paired" {
			t.Errorf("the paired browser's instance got %q, want its message", got)
		}
		if got := o.limits(); len(got) != 0 {
			t.Errorf("limits hit %v, want none", got)
		}
	})
}

// At most so many channel connections wait for one instance's answer, from the moment the relay tells
// the instance until it dials back, declines or the time runs out.
func TestChannelConnectionsWaitingForAnInstanceAreLimited(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{WaitingPerInstance: 2}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		key := newKey(t)
		id := instanceID(key)
		i := registerFrom(t, origin, key, "198.51.100.1")
		// ask opens a channel from ip that sends its first message, and returns the incoming the
		// instance got for it, which must be its.
		ask := func(path, ip string) (*websocket.Conn, *relayv1.Incoming) {
			t.Helper()
			b := from(t, origin, path, ip)
			send(t, b, hello)
			in := i.incoming()
			if got := in.GetClientIp(); got != ip {
				t.Fatalf("the instance was told of %s, want %s", got, ip)
			}
			return b, in
		}
		channel := "/i/" + id + "/channel"

		// Silent connections wait for nothing.
		for n := range 3 {
			from(t, origin, channel, fmt.Sprintf("192.0.2.%d", n+1))
		}
		_, first := ask(channel, "192.0.2.10")
		second, _ := ask(channel, "192.0.2.11")
		over := from(t, origin, channel, "192.0.2.12")
		send(t, over, hello)
		_, _, err := over.Read(ctx(t))
		var ce websocket.CloseError
		if !errors.As(err, &ce) || ce.Code != status(relayv1.CloseCode_CLOSE_CODE_LIMITED) {
			t.Fatalf("the connection over the limit read %v, want a limited close", err)
		}
		if strings.Contains(ce.Reason, "instance") {
			t.Errorf("the close reason %q tells of the instance", ce.Reason)
		}
		if got := o.limits(); !slices.Equal(got, []relay.Limit{relay.LimitWaitingPerInstance}) {
			t.Errorf("limits hit %v, want %v", got, relay.LimitWaitingPerInstance)
		}
		// Pairing connections aren't among them.
		if _, in := ask("/i/"+id+"/pair/channel", "192.0.2.13"); in.GetKind() != relayv1.Incoming_KIND_PAIRING {
			t.Errorf("the instance was told of a %v, want a pairing", in.GetKind())
		}

		// A dial-back ends a wait, and so does a Decline.
		receive(t, dialBack(t, origin, first.GetToken()))
		thirdB, third := ask(channel, "192.0.2.14")
		i.decline(third.GetToken(), nil)
		// The wait ends before the relay turns the browser away.
		wantClosed(t, thirdB, relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR)
		ask(channel, "192.0.2.15")
		// And the time running out.
		if code := readClose(pastIdle(t), second); code != status(relayv1.CloseCode_CLOSE_CODE_OFFLINE) {
			t.Errorf("the browser left waiting closed with %v, want offline", code)
		}
		ask(channel, "192.0.2.16")
	})
}

// The sweep forgets no id with connections waiting, which would let more wait than the limit.
func TestSweepKeepsTheConnectionsWaiting(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{WaitingPerInstance: 1}, BehindCloudflare: true}, func(t *testing.T, r *relay.Relay, origin string) {
		// The wait outlasts the sweep's interval.
		relay.SetTokenLife(r, 5*time.Minute)
		key := newKey(t)
		channel := "/i/" + instanceID(key) + "/channel"
		i := registerFrom(t, origin, key, "198.51.100.1")
		send(t, from(t, origin, channel, "192.0.2.1"), hello)
		i.incoming()
		// Reading answers the relay's pings, so the instance stays registered.
		go readClose(context.Background(), i.c)

		time.Sleep(time.Minute + time.Second)
		from(t, origin, "/relay/register", "203.0.113.1").CloseNow()

		over := from(t, origin, channel, "192.0.2.2")
		send(t, over, hello)
		wantLimited(t, o, relay.LimitWaitingPerInstance, over)
	})
}

func TestMessageSizeIsLimitedPerLeg(t *testing.T) {
	origin, o := limitedRelay(t, relay.Limits{BrowserMessage: 10, InstanceMessage: 20})
	cases := map[string]struct {
		limit       int
		fromBrowser bool
	}{
		"from a browser":   {10, true},
		"from an instance": {20, false},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			b, d := spliced(t, origin)
			from, to := d, b
			if tc.fromBrowser {
				from, to = b, d
			}
			send(t, from, make([]byte, tc.limit))
			if got := receive(t, to); len(got) != tc.limit {
				t.Errorf("received %d bytes, want %d", len(got), tc.limit)
			}
			send(t, from, make([]byte, tc.limit+1))
			wantLimited(t, o, relay.LimitMessageSize, from, to)
		})
	}
}

func TestMessageSizesDefaultToTheStartingLimits(t *testing.T) {
	limit := int(relay.DefaultLimits().BrowserMessage)
	o := newRecorder()
	b, d := spliced(t, serve(t, relay.New(relay.Options{Observer: o})))
	send(t, b, make([]byte, limit))
	receive(t, d)
	send(t, b, make([]byte, limit+1))
	wantLimited(t, o, relay.LimitMessageSize, b, d)
}

func TestBytesPerInstanceAreLimitedPerDay(t *testing.T) {
	o := newRecorder()
	inBubbleWith(t, relay.Options{Observer: o, Limits: relay.Limits{BytesPerInstance: 10}, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		key := newKey(t)
		i := registerFrom(t, origin, key, "198.51.100.1")
		b, d := splicedFrom(t, origin, i, key, "192.0.2.1")
		send(t, b, make([]byte, 6))
		receive(t, d)
		send(t, d, make([]byte, 4))
		receive(t, b)
		send(t, b, make([]byte, 1))
		wantLimited(t, o, relay.LimitBytesPerInstance, b, d)
		// The day's bytes are used up for whoever the instance dials back for, and another instance has
		// its own.
		b, d = dialledBackFrom(t, origin, i, key, "192.0.2.2")
		wantLimited(t, o, relay.LimitBytesPerInstance, b, d)
		other := newKey(t)
		b, d = splicedFrom(t, origin, registerFrom(t, origin, other, "198.51.100.1"), other, "192.0.2.1")
		send(t, b, make([]byte, 10))
		receive(t, d)

		time.Sleep(24 * time.Hour)
		i = registerFrom(t, origin, key, "198.51.100.1")
		b, d = splicedFrom(t, origin, i, key, "192.0.2.1")
		send(t, b, make([]byte, 10))
		receive(t, d)
	})
}

func TestBytesPerIPAreLimitedPerDayForBrowsersAndInstances(t *testing.T) {
	cases := map[string]struct {
		path   string
		limits relay.Limits
		hit    relay.Limit
	}{
		"channels": {"/channel", relay.Limits{BytesPerIP: 20}, relay.LimitBytesPerIP},
		"joins":    {"/join/channel", relay.Limits{JoinBytesPerIP: 20}, relay.LimitJoinBytesPerIP},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			o := newRecorder()
			inBubbleWith(t, relay.Options{Observer: o, Limits: tc.limits, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
				x, y := newKey(t), newKey(t)
				ix := registerFrom(t, origin, x, "198.51.100.1")
				iy := registerFrom(t, origin, y, "198.51.100.2")
				spliced := func(i instance, key *ecdh.PrivateKey, ip string) (b, d *websocket.Conn) {
					t.Helper()
					b = from(t, origin, "/i/"+instanceID(key)+tc.path, ip)
					send(t, b, hello)
					return b, i.accept(origin)
				}

				// A browser's IP counts what all its connections copy, their first messages (5 bytes) included.
				b, d := spliced(ix, x, "192.0.2.1")
				send(t, b, make([]byte, 6))
				receive(t, d)
				b, d = spliced(iy, y, "192.0.2.1")
				send(t, d, make([]byte, 4))
				receive(t, b)
				send(t, b, make([]byte, 1))
				wantLimited(t, o, tc.hit, b, d)
				wantLimited(t, o, tc.hit, from(t, origin, "/i/"+instanceID(x)+tc.path, "192.0.2.1"))

				// So does an instance's, whichever browsers it serves, but for their first messages: x's has
				// copied 6.
				b, d = spliced(ix, x, "192.0.2.2")
				send(t, b, make([]byte, 14))
				receive(t, d)
				send(t, b, make([]byte, 1))
				wantLimited(t, o, tc.hit, b, d)

				time.Sleep(24 * time.Hour)
				ix = registerFrom(t, origin, x, "198.51.100.1")
				b, d = spliced(ix, x, "192.0.2.1")
				send(t, b, make([]byte, 10))
				receive(t, d)
			})
		})
	}
}

// A client reaching the relay directly can't pick the IP its limits count against, nor the one the
// instance is told.
func TestClientIPIsCloudflaresHeaderOnlyBehindCloudflare(t *testing.T) {
	for _, behind := range []bool{false, true} {
		o := newRecorder()
		origin := serve(t, relay.New(relay.Options{Observer: o, Limits: relay.Limits{ConnectionsPerIP: 2}, BehindCloudflare: behind}))
		key := newKey(t)
		i := registerFrom(t, origin, key, "198.51.100.1")
		send(t, from(t, origin, "/i/"+instanceID(key)+"/channel", "192.0.2.1"), hello)
		want := "127.0.0.1"
		if behind {
			want = "192.0.2.1"
		}
		if got := i.incoming().GetClientIp(); got != want {
			t.Errorf("behind Cloudflare %v: the instance was told %q, want %q", behind, got, want)
		}
		// Not behind Cloudflare, every connection here comes from 127.0.0.1, whatever its header says.
		c := from(t, origin, "/i/"+offlineID(t)+"/channel", "192.0.2.2")
		if behind {
			wantClosed(t, c, relayv1.CloseCode_CLOSE_CODE_OFFLINE)
		} else {
			wantLimited(t, o, relay.LimitConnectionsPerIP, c)
		}
	}
}

// One host often holds a whole IPv6 /64, so it is what an IPv6 address's limits count against.
func TestIPv6AddressesCountTheirSlash64(t *testing.T) {
	origin, o := limitedRelay(t, relay.Limits{NewConnectionsPerIP: 1})
	offline := "/i/" + offlineID(t) + "/channel"
	for _, ips := range [][2]string{{"2001:db8::1", "2001:db8::ffff:1"}, {"192.0.2.1", "::ffff:192.0.2.1"}} {
		wantClosed(t, from(t, origin, offline, ips[0]), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
		wantLimited(t, o, relay.LimitNewConnectionsPerIP, from(t, origin, offline, ips[1]))
	}
	wantClosed(t, from(t, origin, offline, "2001:db8:0:1::1"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
}

func TestCountersAreForgottenOnceTheirWindowPasses(t *testing.T) {
	inBubbleWith(t, relay.Options{Limits: relay.DefaultLimits(), BehindCloudflare: true}, func(t *testing.T, r *relay.Relay, origin string) {
		want := func(ips, ids int) {
			t.Helper()
			synctest.Wait()
			if gotIPs, gotIDs := relay.Counted(r); gotIPs != ips || gotIDs != ids {
				t.Errorf("counters for %d IPs and %d ids, want %d and %d", gotIPs, gotIDs, ips, ids)
			}
		}
		key := newKey(t)
		i := registerFrom(t, origin, key, "198.51.100.1")
		b, d := splicedFrom(t, origin, i, key, "192.0.2.1")
		send(t, b, make([]byte, 5))
		receive(t, d)
		wantClosed(t, from(t, origin, "/i/"+offlineID(t)+"/channel", "192.0.2.2"), relayv1.CloseCode_CLOSE_CODE_OFFLINE)
		for _, c := range []*websocket.Conn{b, i.c} {
			c.Close(websocket.StatusNormalClosure, "")
		}
		// An offline id counts nothing: only a browser its instance accepted does.
		want(3, 1)

		// The IP that only connected is forgotten after a minute, the ones that copied bytes after a
		// day. A new connection sweeps them.
		time.Sleep(2 * time.Minute)
		from(t, origin, "/relay/register", "203.0.113.1").CloseNow()
		want(3, 1)
		time.Sleep(24 * time.Hour)
		from(t, origin, "/relay/register", "203.0.113.2").CloseNow()
		want(1, 0)
	})
}
