package relay_test

import (
	"bytes"
	"context"
	"io"
	"runtime"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"

	relayv1 "github.com/alijdens/shit-observer/internal/protogen/shit/relay/v1"
	"github.com/alijdens/shit-observer/internal/relay"
	"github.com/alijdens/shit-observer/internal/relay/relaytest"
)

// drained is what a leg read until it closed: its messages, and its close code, -1 for none.
type drained struct {
	msgs [][]byte
	code websocket.StatusCode
}

// drain reads c in the background until it closes or ctx ends.
func drain(ctx context.Context, c *websocket.Conn) <-chan drained {
	ch := make(chan drained, 1)
	go func() {
		var d drained
		for {
			_, msg, err := c.Read(ctx)
			if err != nil {
				d.code = websocket.CloseStatus(err)
				ch <- d
				return
			}
			d.msgs = append(d.msgs, msg)
		}
	}()
	return ch
}

// startMessage starts a message on c with b, without ending it, and returns its writer once the relay
// has had b. Something must read c, for the pong of the ping that sends b.
func startMessage(t *testing.T, c *websocket.Conn, b []byte) io.Writer {
	t.Helper()
	w, err := c.Writer(context.Background(), websocket.MessageBinary)
	if err != nil {
		t.Fatal(err)
	}
	sendMore(t, c, w, b)
	return w
}

// sendMore sends b as the next frame of the message w writes on c, and returns once the relay has had
// it.
func sendMore(t *testing.T, c *websocket.Conn, w io.Writer, b []byte) {
	t.Helper()
	if _, err := w.Write(b); err != nil {
		t.Fatal(err)
	}
	// A frame that doesn't end its message waits in c's buffer, and a ping, which ends, sends it.
	go c.Ping(context.Background())
	synctest.Wait()
}

func (o *recorder) copiedBytes() int {
	o.mu.Lock()
	defer o.mu.Unlock()
	n := 0
	for _, c := range o.copied {
		n += c.size
	}
	return n
}

// A message cut off mid-way reaches the receiver as nothing at all, never as the part that passed.
func TestMessageCutOffMidWayReachesNoOne(t *testing.T) {
	limited, idle := status(relayv1.CloseCode_CLOSE_CODE_LIMITED), status(relayv1.CloseCode_CLOSE_CODE_IDLE)
	cases := []struct {
		name   string
		limits relay.Limits
		// deaf drops the browser's pongs, so only the message's bytes show it's there.
		deaf bool
		// cut cuts off the message w started on the browser's leg b.
		cut func(t *testing.T, b *websocket.Conn, w io.Writer)
		// browser and instance are the codes each leg closes with, the browser's unchecked when 0.
		browser, instance websocket.StatusCode
	}{
		{
			name:    "over the message size",
			limits:  relay.Limits{BrowserMessage: 10},
			cut:     func(t *testing.T, b *websocket.Conn, w io.Writer) { sendMore(t, b, w, make([]byte, 5)) },
			browser: limited, instance: limited,
		},
		{
			name:    "over the quota",
			limits:  relay.Limits{BytesPerInstance: 10},
			cut:     func(t *testing.T, b *websocket.Conn, w io.Writer) { sendMore(t, b, w, make([]byte, 5)) },
			browser: limited, instance: limited,
		},
		{
			name:     "the sender gone",
			cut:      func(t *testing.T, b *websocket.Conn, _ io.Writer) { b.CloseNow() },
			instance: -1,
		},
		{
			name:     "the sender closing",
			cut:      func(t *testing.T, b *websocket.Conn, _ io.Writer) { b.Close(4321, "bye") },
			instance: 4321,
		},
		{
			name:    "idle",
			deaf:    true,
			cut:     func(*testing.T, *websocket.Conn, io.Writer) {},
			browser: idle, instance: idle,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			o := newRecorder()
			inBubbleWith(t, relay.Options{Observer: o, Limits: tc.limits}, func(t *testing.T, _ *relay.Relay, origin string) {
				key := newKey(t)
				i := register(t, origin, key)
				var deaf atomic.Bool
				deaf.Store(tc.deaf)
				b := dialWS(t, wsURL(origin, "/i/"+instanceID(key)+"/channel"), deafDialer(&deaf))
				send(t, b, hello)
				d := i.accept(origin)
				browser, inst := drain(pastIdle(t), b), drain(pastIdle(t), d)

				w := startMessage(t, b, make([]byte, 6))
				if n := o.copiedBytes() - len(hello); n != 6 {
					t.Fatalf("%d bytes passed before the cut, want 6", n)
				}
				tc.cut(t, b, w)

				got := <-inst
				if len(got.msgs) != 0 {
					t.Errorf("the instance received %d messages, want none", len(got.msgs))
				}
				if got.code != tc.instance {
					t.Errorf("the instance closed with %v, want %v", got.code, tc.instance)
				}
				if tc.browser != 0 {
					if got := <-browser; got.code != tc.browser {
						t.Errorf("the browser closed with %v, want %v", got.code, tc.browser)
					}
				}
			})
		})
	}
}

func TestMessagesPassWholeWhateverTheirSize(t *testing.T) {
	r := relaytest.Start(t)
	b, d := spliced(t, r.URL)
	for _, size := range []int{0, 1, 32 << 10, 100 << 10} {
		msg := randomBytes(size)
		send(t, b, msg)
		if got := receive(t, d); !bytes.Equal(got, msg) {
			t.Errorf("a message of %d bytes arrived as %d different ones", size, len(got))
		}
	}

	// One message in several frames, of which the relay's buffer splits one.
	parts := [][]byte{randomBytes(10), randomBytes(50 << 10), randomBytes(3)}
	w, err := d.Writer(ctx(t), websocket.MessageBinary)
	if err != nil {
		t.Fatal(err)
	}
	for _, p := range parts {
		if _, err := w.Write(p); err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	if got := receive(t, b); !bytes.Equal(got, bytes.Join(parts, nil)) {
		t.Error("a message sent in frames arrived changed")
	}
}

// liveHeap returns the bytes the heap holds live.
func liveHeap() int64 {
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return int64(m.HeapAlloc)
}

// A dial-back that sends all a message may hold but never ends it pins nothing but the splice's buffers.
func TestUnfinishedMessageSitsNowhere(t *testing.T) {
	inBubbleWith(t, relay.Options{}, func(t *testing.T, r *relay.Relay, origin string) {
		key := newKey(t)
		i := register(t, origin, key)
		b := open(t, origin, "/i/"+instanceID(key)+"/channel")
		d := i.accept(origin)
		go func() {
			for {
				_, msg, err := b.Reader(context.Background())
				if err != nil {
					return
				}
				io.Copy(io.Discard, msg)
			}
		}()
		drain(pastIdle(t), d)
		size := int(relay.DefaultLimits().InstanceMessage) - 1
		chunk := make([]byte, 64<<10)
		synctest.Wait()
		before := liveHeap()

		w, err := d.Writer(context.Background(), websocket.MessageBinary)
		if err != nil {
			t.Fatal(err)
		}
		for sent := 0; sent < size; {
			n := min(len(chunk), size-sent)
			sendMore(t, d, w, chunk[:n])
			sent += n
		}
		if grown := liveHeap() - before; grown >= 1<<20 {
			t.Errorf("the heap grew by %d KiB, want under 1 MiB", grown>>10)
		}
		if got := relay.Charged(r, instanceID(key)); got != int64(size) {
			t.Errorf("charged %d bytes, want the %d sent", got, size)
		}
	})
}

// inUse returns the bytes the heap's spans and the goroutines' stacks take.
func inUse() int64 {
	runtime.GC()
	var m runtime.MemStats
	runtime.ReadMemStats(&m)
	return int64(m.HeapInuse + m.StackInuse)
}

// The memory an idle splice takes, as an upper bound for the relay's socket ceiling: it counts the test's
// clients too.
func TestIdleSpliceMemory(t *testing.T) {
	const splices = 500
	inBubble(t, func(t *testing.T, origin string) {
		key := newKey(t)
		i := register(t, origin, key)
		path := "/i/" + instanceID(key) + "/channel"
		synctest.Wait()
		before := inUse()
		for range splices {
			open(t, origin, path)
			i.accept(origin)
		}
		synctest.Wait()
		per := (inUse() - before) / splices
		t.Logf("%d idle splices: %d KiB of heap and stacks each, %d KiB a relay socket, test clients included", splices, per>>10, per>>11)
		// The default --max-connections, 4,000, assumes a socket takes under 128 KiB of heap.
		if socket := per / 2; socket >= 128<<10 {
			t.Errorf("a relay socket takes %d KiB, want under 128 KiB for 4,000 of them", socket>>10)
		}
	})
}

// A message may take any time to pass while its sender keeps sending it: each part counts as a sign of
// life, since a sender's pongs may not come while it is mid-message.
func TestSlowMessagePassesWhole(t *testing.T) {
	inBubbleWith(t, relay.Options{}, func(t *testing.T, _ *relay.Relay, origin string) {
		key := newKey(t)
		i := register(t, origin, key)
		var deaf atomic.Bool
		deaf.Store(true)
		b := dialWS(t, wsURL(origin, "/i/"+instanceID(key)+"/channel"), deafDialer(&deaf))
		send(t, b, hello)
		d := i.accept(origin)
		drain(pastIdle(t), b)
		received := make(chan drained, 1)
		go func() {
			_, msg, err := d.Read(pastIdle(t))
			received <- drained{msgs: [][]byte{msg}, code: websocket.CloseStatus(err)}
		}()

		parts := [][]byte{randomBytes(6)}
		w := startMessage(t, b, parts[0])
		for range 4 {
			time.Sleep(30 * time.Second)
			parts = append(parts, randomBytes(6))
			sendMore(t, b, w, parts[len(parts)-1])
		}
		if err := w.(io.Closer).Close(); err != nil {
			t.Fatal(err)
		}

		got := <-received
		if got.code != -1 {
			t.Fatalf("the instance closed with %v, want the message", got.code)
		}
		if !bytes.Equal(got.msgs[0], bytes.Join(parts, nil)) {
			t.Error("the message arrived changed")
		}
	})
}
