package relay_test

import (
	"bytes"
	"encoding/binary"
	"io"
	"net"
	"slices"
	"testing"
	"testing/synctest"
	"time"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
)

// sendFrame writes p on c as one final frame of opcode op, 1 for text and 2 for binary, masked as a
// client's are.
func sendFrame(t *testing.T, c net.Conn, op byte, p []byte) {
	t.Helper()
	writeFrame(t, c, 0x80|op, p)
}

// writeFrame writes p on c as one masked frame whose first byte is b0: its FIN bit and opcode.
func writeFrame(t *testing.T, c net.Conn, b0 byte, p []byte) {
	t.Helper()
	h := []byte{b0}
	if len(p) < 126 {
		h = append(h, 0x80|byte(len(p)))
	} else {
		h = binary.BigEndian.AppendUint16(append(h, 0x80|126), uint16(len(p)))
	}
	mask := randomBytes(4)
	h = append(h, mask...)
	for i, b := range p {
		h = append(h, b^mask[i%4])
	}
	if _, err := c.Write(h); err != nil {
		t.Fatal(err)
	}
}

func TestFirstMessageUpToItsLimitReachesTheInstance(t *testing.T) {
	cases := map[string]struct {
		limits relay.Limits
		size   int
	}{
		"4 KiB":                     {relay.Limits{}, 4 << 10},
		"the browser message limit": {relay.Limits{BrowserMessage: 10}, 10},
		"empty":                     {relay.Limits{}, 0},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			origin := serve(t, relay.New(relay.Options{Limits: tc.limits}))
			key := newKey(t)
			i := register(t, origin, key)
			b := connect(t, origin, "/i/"+instanceID(key)+"/channel")
			first := randomBytes(tc.size)
			send(t, b, first)
			in := i.incoming()
			if !bytes.Equal(in.GetFirstMessage(), first) {
				t.Errorf("the incoming carries %d bytes, want the %d the browser sent", len(in.GetFirstMessage()), len(first))
			}
			if got := receive(t, dialBack(t, origin, in.GetToken())); !bytes.Equal(got, first) {
				t.Error("the dial-back's first message isn't the browser's")
			}
		})
	}
}

// A first message the relay won't hold closes the browser with the relay's own code, and the instance
// never hears of it.
func TestFirstMessageRefusals(t *testing.T) {
	binaryOf := func(n int) func(*testing.T, net.Conn) {
		return func(t *testing.T, c net.Conn) { sendFrame(t, c, 2, make([]byte, n)) }
	}
	cases := []struct {
		name   string
		limits relay.Limits
		// first sends the browser's first message, if any.
		first func(*testing.T, net.Conn)
		code  relayv1.CloseCode
		// limit is the limit hit the relay reports, if any.
		limit relay.Limit
	}{
		{"over 4 KiB", relay.Limits{}, binaryOf(4<<10 + 1), relayv1.CloseCode_CLOSE_CODE_LIMITED, relay.LimitMessageSize},
		{"over the browser message limit", relay.Limits{BrowserMessage: 10}, binaryOf(11), relayv1.CloseCode_CLOSE_CODE_LIMITED, relay.LimitMessageSize},
		{"over the address's bytes", relay.Limits{BytesPerIP: 10}, binaryOf(11), relayv1.CloseCode_CLOSE_CODE_LIMITED, relay.LimitBytesPerIP},
		{"late", relay.Limits{}, nil, relayv1.CloseCode_CLOSE_CODE_IDLE, 0},
		{"text", relay.Limits{}, func(t *testing.T, c net.Conn) { sendFrame(t, c, 1, hello) }, relayv1.CloseCode_CLOSE_CODE_PROTOCOL_ERROR, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			o := newRecorder()
			inBubbleWith(t, relay.Options{Observer: o, Limits: tc.limits, BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
				key := newKey(t)
				i := register(t, origin, key)
				path := "/i/" + instanceID(key) + "/channel"
				c, r := rawFrom(t, origin, path, "192.0.2.1")
				start := time.Now()
				if tc.first != nil {
					tc.first(t, c)
				}
				if code := readCloseFrame(t, r); code != status(tc.code) {
					t.Errorf("closed with %v, want %v", code, status(tc.code))
				}
				if waited := time.Since(start); tc.first == nil && waited != 5*time.Second {
					t.Errorf("closed after %v, want 5s", waited)
				}
				written := time.Now()
				if _, err := r.ReadByte(); err != io.EOF {
					t.Errorf("read %v after the close, want the end of the connection", err)
				}
				if d := time.Since(written); d > time.Second {
					t.Errorf("dropped %v after the close, want at most 1s", d)
				}
				var want []relay.Limit
				if tc.limit != 0 {
					want = []relay.Limit{tc.limit}
				}
				if got := o.limits(); !slices.Equal(got, want) {
					t.Errorf("limits hit %v, want %v", got, want)
				}

				// The instance's next incoming is another browser's.
				next := from(t, origin, path, "192.0.2.2")
				send(t, next, []byte("next"))
				if got := i.incoming().GetFirstMessage(); string(got) != "next" {
					t.Errorf("the instance's next incoming carries %q, want the next browser's", got)
				}
			})
		})
	}
}

// A browser that goes away mid-way through its first message never reaches the instance: the part it
// sent isn't a message.
func TestFirstMessageCutOffNeverReachesTheInstance(t *testing.T) {
	inBubbleWith(t, relay.Options{BehindCloudflare: true}, func(t *testing.T, _ *relay.Relay, origin string) {
		key := newKey(t)
		i := register(t, origin, key)
		path := "/i/" + instanceID(key) + "/channel"
		c, _ := rawFrom(t, origin, path, "192.0.2.1")
		writeFrame(t, c, 2, []byte("cut"))
		c.Close()
		synctest.Wait()

		next := from(t, origin, path, "192.0.2.2")
		send(t, next, []byte("next"))
		if got := i.incoming().GetFirstMessage(); string(got) != "next" {
			t.Errorf("the instance's next incoming carries %q, want the next browser's", got)
		}
	})
}

// The relay reads a browser's first message before the instance accepts it, so it counts against the
// browser's address alone, once.
func TestFirstMessageIsChargedOnceToTheBrowsersAddressAlone(t *testing.T) {
	r := relay.New(relay.Options{BehindCloudflare: true})
	origin := serve(t, r)
	key := newKey(t)
	i := registerFrom(t, origin, key, "198.51.100.1")
	b := from(t, origin, "/i/"+instanceID(key)+"/channel", "192.0.2.1")
	send(t, b, make([]byte, 100))
	d := dialBack(t, origin, i.incoming().GetToken())
	receive(t, d)
	send(t, b, make([]byte, 7))
	receive(t, d)

	for _, c := range []struct {
		what      string
		got, want int64
	}{
		{"the browser's address", relay.ChargedIP(r, "192.0.2.1"), 107},
		{"the instance's address", relay.ChargedIP(r, "198.51.100.1"), 7},
		{"the instance", relay.Charged(r, instanceID(key)), 7},
	} {
		if c.got != c.want {
			t.Errorf("%s was charged %d bytes, want %d", c.what, c.got, c.want)
		}
	}
}
