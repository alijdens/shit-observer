package connections

import (
	"context"
	"crypto/rand"
	"errors"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/emptypb"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// Most of these tests run in a bubble, as those of turns do, so what waits for no turn takes no time at all.

// limitFixture is a registry with an owner's browser, which records when it handled each text a guest sent.
type limitFixture struct {
	*fixture
	owner channeltest.Browser
	// review is shared.
	review string
	start  time.Time
	// handled gets each text of a guest's, once.
	handled chan handledText
	// conns gets the connection of each text a guest sent.
	conns chan *GuestConn
}

type handledText struct {
	text string
	at   time.Duration
}

func newLimitFixture(t *testing.T) *limitFixture {
	t.Helper()
	f := &limitFixture{fixture: newFixture(t), start: time.Now(), handled: make(chan handledText, 1024), conns: make(chan *GuestConn, 1024)}
	f.reg.guests = f
	f.owner, f.review = f.pair(t), channeltest.Review(t, f.st)
	return f
}

func (f *limitFixture) Serve(_ context.Context, c *GuestConn, m *anypb.Any, _ string) (proto.Message, error) {
	var s wrapperspb.StringValue
	if m.UnmarshalTo(&s) == nil {
		f.conns <- c
		f.handled <- handledText{s.GetValue(), time.Since(f.start)}
	}
	return nil, nil
}

func (f *limitFixture) Guard(ctx context.Context, _ *GuestConn, _ *anypb.Any, handle func(context.Context) error) error {
	return handle(ctx)
}

// guest returns a new browser that is in, in each of reviews, or in f.review.
func (f *limitFixture) guest(t *testing.T, reviews ...string) channeltest.Browser {
	t.Helper()
	if len(reviews) == 0 {
		reviews = []string{f.review}
	}
	b := channeltest.NewBrowser(t)
	for _, r := range reviews {
		b.Ask(t, f.st, r, store.GuestIn)
	}
	return b
}

// expectAt checks that the next text of a guest's handled is text, at the given time since the start.
func (f *limitFixture) expectAt(t *testing.T, text string, want time.Duration) *GuestConn {
	t.Helper()
	select {
	case h := <-f.handled:
		if h.text != text || h.at != want {
			t.Errorf("%q handled at %v, want %q at %v", h.text, h.at, text, want)
		}
		return <-f.conns
	case <-time.After(waitTimeout):
		t.Fatalf("%q wasn't handled", text)
		return nil
	}
}

// stall opens a connection from d that completes the handshake and sends nothing.
func (f *limitFixture) stall(t *testing.T, d channeltest.Browser) conn {
	t.Helper()
	c, err := f.handshake(t, d)
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// enter opens a connection from d, reads what it is sent, and returns once it is registered. It takes a
// message's turn.
func (f *limitFixture) enter(t *testing.T, d channeltest.Browser) conn {
	t.Helper()
	c := f.stall(t, d)
	go func() {
		for {
			if _, err := c.Receive(context.Background()); err != nil {
				return
			}
		}
	}()
	if err := c.Send(context.Background(), &emptypb.Empty{}); err != nil {
		t.Fatal(err)
	}
	synctest.Wait()
	return c
}

func (c conn) hangUp() {
	c.Close()
	<-c.served
}

// expectTurnedAway checks that d gets no answer, not even that it isn't paired, on a connection and before the
// relay is dialled back.
func (f *limitFixture) expectTurnedAway(t *testing.T, d channeltest.Browser) {
	t.Helper()
	c, err := f.handshake(t, d)
	if err == nil {
		c.Close()
	}
	if err == nil || errors.Is(err, channel.ErrNotPaired) {
		t.Errorf("Initiate = %v, want no answer", err)
	}
	if err := <-c.served; !errors.Is(err, errGuestLimit) {
		t.Errorf("Serve = %v, want errGuestLimit", err)
	}
	answered, initiated := f.answer(t, d)
	if !errors.Is(answered, errGuestLimit) || initiated == nil || errors.Is(initiated, channel.ErrNotPaired) {
		t.Errorf("Answer = %v and the handshake %v, want errGuestLimit and no answer", answered, initiated)
	}
}

// expectOwnerServed checks that a paired browser connects, commands and gets events without waiting.
func (f *limitFixture) expectOwnerServed(t *testing.T) {
	t.Helper()
	start := time.Now()
	if answered, _ := f.answer(t, f.owner); answered != nil {
		t.Errorf("Answer for the owner = %v, want none", answered)
	}
	c, instance := f.connect(t, f.owner)
	defer c.hangUp()
	instance.Subscribe("review")
	deliver(t, c, rand.Text(), "a command")
	if r := f.next(t); r.text != "a command" {
		t.Errorf("the owner's handler got %q, want a command", r.text)
	}
	f.reg.Broadcast(context.Background(), "review", wrapperspb.String("an event"))
	expect(t, c.Session, "an event")
	if waited := time.Since(start); waited != 0 {
		t.Errorf("the owner's browser waited %v", waited)
	}
}

func TestOneGuestsConnectionsAreLimitedOverAllItsReviews(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		d := f.guest(t, f.review, channeltest.Review(t, f.st), channeltest.Review(t, f.st), channeltest.Review(t, f.st))
		var open []conn
		// One that only completed its handshake counts as one that is up.
		for i := range maxConnsPerGuest {
			if i == 0 {
				open = append(open, f.enter(t, d))
			} else {
				open = append(open, f.stall(t, d))
			}
		}
		f.expectTurnedAway(t, d)
		f.expectOwnerServed(t)
		f.enter(t, f.guest(t))

		open[0].hangUp()
		f.enter(t, d)
	})
}

func TestGuestsConnectionsAreLimitedTogether(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		for range maxGuestConns / maxConnsPerGuest {
			d := f.guest(t)
			for range maxConnsPerGuest {
				f.stall(t, d)
			}
		}
		late := f.guest(t, channeltest.Review(t, f.st))
		f.expectTurnedAway(t, late)
		f.expectOwnerServed(t)

		// The stalled ones are dropped in time.
		time.Sleep(handshakeTimeout)
		synctest.Wait()
		f.enter(t, late)
	})
}

// What Answer lets through counts before the relay is dialled back, so many at once don't get past the limit.
func TestAGuestsConnectionCountsFromTheAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		var guests []channeltest.Browser
		for range maxGuestConns / maxConnsPerGuest {
			d := f.guest(t)
			guests = append(guests, d)
			for range maxConnsPerGuest {
				if answered, _ := f.answer(t, d); answered != nil {
					t.Fatalf("Answer = %v, want none", answered)
				}
			}
		}
		late := f.guest(t)
		f.expectTurnedAway(t, late)
		f.expectOwnerServed(t)

		// Each takes the place it was given, and no other.
		for range maxConnsPerGuest {
			f.enter(t, guests[0])
		}
		f.expectTurnedAway(t, guests[0])
		// Those that never came stop counting; the ones that did still do.
		time.Sleep(expectedFor)
		f.expectTurnedAway(t, guests[0])
		f.enter(t, guests[1])
		f.enter(t, late)
	})
}

// A key can be paired, or a paired one a guest's, between its handshake and its first message.
func TestAConnectionCountsAsWhatItRegistersAs(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		ctx := context.Background()
		f := newLimitFixture(t)
		d := f.guest(t)
		c := f.stall(t, d)
		paired := d.Pair(t, f.st)
		if _, err := f.reg.EndGuest(ctx, d.Key(), ""); err != nil {
			t.Fatal(err)
		}
		send(t, c.Session, "paired")
		if r := f.next(t); r.text != "paired" {
			t.Fatalf("the owner's handler got %q, want paired", r.text)
		}
		if n := len(f.reg.guestLimits.open); n != 0 {
			t.Errorf("%d guests' connections count, want none: it is a paired browser's", n)
		}

		c = f.stall(t, d)
		if _, err := f.reg.RemoveBrowser(ctx, paired.ID); err != nil {
			t.Fatal(err)
		}
		// Removing it ended all sharing.
		d.Ask(t, f.st, f.review, store.GuestIn)
		send(t, c.Session, "guest")
		f.expectAt(t, "guest", 0)
		for range maxConnsPerGuest - 1 {
			f.stall(t, d)
		}
		f.expectTurnedAway(t, d)
	})
}

func TestEveryMessageOfAGuestTakesATurn(t *testing.T) {
	command, err := anypb.New(wrapperspb.String("command"))
	if err != nil {
		t.Fatal(err)
	}
	for name, m := range map[string]proto.Message{
		"a request":                 wrapperspb.String("request"),
		"a delivery sent again":     &channelv1.Delivery{Id: "d1", Message: command},
		"an acknowledgement":        &channelv1.DeliveryAck{Id: "d1"},
		"a type nobody knows":       &emptypb.Empty{},
		"a delivery nobody can use": &channelv1.Delivery{Id: "d2", Message: &anypb.Any{TypeUrl: "x/y"}},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := newLimitFixture(t)
				// Over all the reviews it is in, and all its connections.
				d := f.guest(t, f.review, channeltest.Review(t, f.st))
				a, b := f.enter(t, d), f.enter(t, d)
				for range guestMessages.guest.burst - 2 {
					if err := a.Send(context.Background(), m); err != nil {
						t.Fatal(err)
					}
				}
				synctest.Wait()
				for len(f.handled) > 0 {
					<-f.handled
					<-f.conns
				}
				send(t, b.Session, "past the burst")
				f.expectOwnerServed(t)
				f.expectAt(t, "past the burst", time.Second/5)
			})
		})
	}
}

func TestAGuestsCommandsWaitTheirTurn(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		d := f.guest(t, f.review, channeltest.Review(t, f.st))
		a, b := f.enter(t, d), f.enter(t, d)
		burst := numbered("c", guestCommands.guest.burst)
		command(t, a, burst...)
		for _, text := range burst {
			f.expectAt(t, text, 0)
		}
		command(t, b, "past the burst")
		f.expectOwnerServed(t)
		// Handled already, it waits for none.
		command(t, a, burst[0])
		send(t, a.Session, "a request")
		f.expectAt(t, "a request", 0)
		f.expectAt(t, "past the burst", time.Second)
	})
}

// A guest counts in every share it is in, whichever its messages are about.
func TestASharesGuestsTakeTurnsTogether(t *testing.T) {
	for name, tt := range map[string]struct {
		send func(t *testing.T, c conn, texts ...string)
		at   guestRate
		want time.Duration
	}{
		"messages": {func(t *testing.T, c conn, texts ...string) {
			for _, text := range texts {
				send(t, c.Session, text)
			}
		}, guestMessages, time.Second / 15},
		"commands": {command, guestCommands, time.Second / 3},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := newLimitFixture(t)
				reviews := []string{f.review, channeltest.Review(t, f.st)}
				elsewhere := f.enter(t, f.guest(t, channeltest.Review(t, f.st)))
				// The message a guest enters with takes a message's turn too.
				entering := 0
				if name == "messages" {
					entering = 1
				}
				use := func(d channeltest.Browser, n int) {
					texts := numbered("t", n-entering)
					tt.send(t, f.enter(t, d), texts...)
					for _, text := range texts {
						f.expectAt(t, text, 0)
					}
				}
				use(f.guest(t, reviews...), tt.at.guest.burst)
				var last []conn
				for _, review := range reviews {
					last = append(last, f.enter(t, f.guest(t, review)))
					for left := tt.at.share.burst - tt.at.guest.burst - entering; left > 0; left -= tt.at.guest.burst {
						use(f.guest(t, review), min(tt.at.guest.burst, left))
					}
				}
				for _, c := range last {
					tt.send(t, c, "past the burst")
				}
				tt.send(t, elsewhere, "in another share")
				f.expectOwnerServed(t)
				f.expectAt(t, "in another share", 0)
				f.expectAt(t, "past the burst", tt.want)
				f.expectAt(t, "past the burst", tt.want)
			})
		})
	}
}

func TestAGuestThatStopsWaitingGivesItsSharesTurnBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		for left := guestCommands.share.burst; left > 0; left -= guestCommands.guest.burst {
			texts := numbered("t", min(guestCommands.guest.burst, left))
			command(t, f.enter(t, f.guest(t)), texts...)
			for _, text := range texts {
				f.expectAt(t, text, 0)
			}
		}
		gone := f.guest(t)
		command(t, f.enter(t, gone), "dropped")
		synctest.Wait()
		for _, c := range f.reg.find(func(c *link) bool { return c.peer == guestPeer(gone.Key()) }) {
			c.Close()
		}
		synctest.Wait()

		command(t, f.enter(t, f.guest(t)), "next")
		f.expectAt(t, "next", time.Second/3)
	})
}

func TestIdleTurnsAreForgotten(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		g := newGuestLimits()
		at := rate{time.Second, 1}
		g.take(at, turnsOf{id: "a"}, turnsOf{share: true, id: "review"})
		g.take(at, turnsOf{id: "b"})
		live := turnsOf{id: "c"}
		g.take(at, live)
		g.take(at, live)
		time.Sleep(time.Second)
		g.take(at, live)
		if len(g.turns) != 1 || g.turns[live] == nil {
			t.Errorf("%d turns kept, want only the live ones", len(g.turns))
		}
	})
}

// command sends each text as a delivery whose id is the text.
func command(t *testing.T, c conn, texts ...string) {
	t.Helper()
	for _, text := range texts {
		a, err := anypb.New(wrapperspb.String(text))
		if err != nil {
			t.Fatal(err)
		}
		if err := c.Send(context.Background(), &channelv1.Delivery{Id: text, Message: a}); err != nil {
			t.Fatal(err)
		}
	}
}

// measured is a device's transport that counts its frames' bytes.
type measured struct {
	channel.Transport
	mu    sync.Mutex
	bytes int64
}

func (m *measured) count(n int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.bytes += int64(n)
}

func (m *measured) total() int64 {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.bytes
}

func (m *measured) Send(ctx context.Context, frame []byte) error {
	m.count(len(frame))
	return m.Transport.Send(ctx, frame)
}

func (m *measured) Receive(ctx context.Context) ([]byte, error) {
	frame, err := m.Transport.Receive(ctx)
	m.count(len(frame))
	return frame, err
}

// measure opens a connection from d whose bytes are counted.
func (f *limitFixture) measure(t *testing.T, d channeltest.Browser) (conn, *measured) {
	t.Helper()
	devT, instT := channeltest.Pipe()
	served := make(chan error, 1)
	go func() { served <- f.reg.Serve(instT) }()
	m := &measured{Transport: devT}
	s, err := channel.Initiate(context.Background(), m, d.ECDH, f.instance)
	if err != nil {
		t.Fatal(err)
	}
	return conn{s, served}, m
}

func (f *limitFixture) guestBytes() int64 {
	f.reg.guestLimits.mu.Lock()
	defer f.reg.guestLimits.mu.Unlock()
	return f.reg.guestLimits.bytes.total
}

func TestGuestsBytesCountBothWaysAsTheyTravel(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		c, m := f.measure(t, f.guest(t))
		send(t, c.Session, strings.Repeat("x", 1000))
		instance := f.expectAt(t, strings.Repeat("x", 1000), 0)
		if err := instance.Send(context.Background(), wrapperspb.String(strings.Repeat("y", 2000))); err != nil {
			t.Fatal(err)
		}
		expect(t, c.Session, strings.Repeat("y", 2000))
		f.expectOwnerServed(t)
		if got, want := f.guestBytes(), m.total(); got != want || want < 3000 {
			t.Errorf("%d bytes count, want the %d the guest sent and got, and none of the owner's", got, want)
		}
	})
}

// The relay counts a message as it passes, so one that never ends counts here too.
func TestAFrameCutShortCounts(t *testing.T) {
	f := newLimitFixture(t)
	served := make(chan error, 1)
	srv := httptest.NewServer(WebSocket(func(tr channel.Transport) error {
		err := f.reg.Serve(tr)
		served <- err
		return err
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(srv.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if _, err := channel.Initiate(ctx, WebSocketTransport(ws), f.guest(t).ECDH, f.instance); err != nil {
		t.Fatal(err)
	}
	w, err := ws.Writer(ctx, websocket.MessageBinary)
	if err != nil {
		t.Fatal(err)
	}
	const sent = 100 << 10
	if _, err := w.Write(make([]byte, sent)); err != nil {
		t.Fatal(err)
	}
	ws.CloseNow()
	<-served
	// The client may hold the last few KiB back.
	if got := f.guestBytes(); got < sent-8<<10 {
		t.Errorf("%d bytes count, want about the %d of the frame", got, sent)
	}
}

func TestPastTheirBytesGuestsAreOutForADay(t *testing.T) {
	const size = 60 << 10
	text := strings.Repeat("x", size)
	for name, exchange := range map[string]func(t *testing.T, device conn, instance *GuestConn) error{
		"from a guest": func(t *testing.T, device conn, _ *GuestConn) error {
			return device.Send(context.Background(), wrapperspb.String(text))
		},
		"to a guest": func(t *testing.T, _ conn, instance *GuestConn) error {
			return instance.Send(context.Background(), wrapperspb.String(text))
		},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				f := newLimitFixture(t)
				d, other := f.guest(t), f.guest(t, channeltest.Review(t, f.st))
				c, idle := f.enter(t, d), f.enter(t, other)
				send(t, c.Session, "hello")
				instance := f.expectAt(t, "hello", 0)
				if err := f.reg.guestLimits.charge(maxGuestBytes - 2*size); err != nil {
					t.Fatal(err)
				}
				if err := exchange(t, c, instance); err != nil {
					t.Fatal(err)
				}
				synctest.Wait()
				select {
				case err := <-c.served:
					t.Fatalf("Serve = %v below the limit", err)
				default:
				}
				if err := exchange(t, c, instance); err != nil {
					t.Fatal(err)
				}
				<-c.served
				<-idle.served
				f.expectTurnedAway(t, d)
				f.expectTurnedAway(t, other)
				f.expectOwnerServed(t)

				time.Sleep(guestBytesWindow - time.Second)
				f.expectTurnedAway(t, d)
				time.Sleep(guestBytesStep + time.Second)
				f.enter(t, d)
			})
		})
	}
}

func TestBytesAreForgottenAsTheyGetOld(t *testing.T) {
	var w byteWindow
	now := time.Now()
	for range 48 {
		w.add(now, 1)
		now = now.Add(time.Hour)
	}
	// Those of the last 24 hours.
	if got := w.sum(now); got != 24 {
		t.Errorf("sum = %d, want 24", got)
	}
	if got := w.sum(now.Add(guestBytesWindow)); got != 0 || len(w.steps) != 0 {
		t.Errorf("sum = %d in %d steps a day later, want none", got, len(w.steps))
	}

	// One is never forgotten early for sharing its step with an older one.
	w.add(now, 1)
	later := now.Add(guestBytesStep - time.Second)
	w.add(later, 1)
	if got := w.sum(later.Add(guestBytesWindow - time.Second)); got != 2 {
		t.Errorf("sum = %d within a day of the last, want 2", got)
	}
}

func TestAGuestsMessageIsAtMost128KiB(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newLimitFixture(t)
		c, m := f.measure(t, f.guest(t))
		// The first message's sequence number, 0, takes no bytes, unlike the next ones'.
		send(t, c.Session, "hello")
		f.expectAt(t, "hello", 0)
		text := strings.Repeat("x", maxGuestFrame/2)
		before := m.total()
		send(t, c.Session, text)
		sealing := int(m.total()-before) - len(text)
		f.expectAt(t, text, 0)

		largest := strings.Repeat("x", 128<<10-sealing)
		send(t, c.Session, largest)
		f.expectAt(t, largest, 0)
		if err := c.Send(context.Background(), wrapperspb.String(largest+"x")); err != nil {
			t.Fatal(err)
		}
		if err := expectEnded(t, c); !errors.Is(err, errGuestLimit) {
			t.Errorf("Serve = %v, want errGuestLimit", err)
		}

		// A paired browser's may be larger.
		o, _ := f.connect(t, f.owner)
		send(t, o.Session, largest+"x")
		if r := f.next(t); len(r.text) != len(largest)+1 {
			t.Errorf("the owner's handler got %d bytes, want %d", len(r.text), len(largest)+1)
		}
		f.expectOwnerServed(t)
	})
}
