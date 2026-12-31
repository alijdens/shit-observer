package connections

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/alijdens/shit-observer/internal/channel"
)

// Guests share with the owner's browsers the connections and the bytes a day the relay has for the instance,
// and the daemon's store, so what guests take has limits of its own, below those.
// None applies to a paired browser.
const (
	maxGuestConns    = 12
	maxConnsPerGuest = 3
	// maxGuestFrame bounds a message from a guest, as it travels.
	maxGuestFrame = 128 << 10
	// maxGuestBytes bounds the frames to and from guests in any guestBytesWindow, all together.
	maxGuestBytes    = 256 << 20
	guestBytesWindow = 24 * time.Hour
	// guestBytesStep is how finely the window forgets.
	guestBytesStep = 10 * time.Minute
	// expectedFor is how long a connection Answer let through counts before it opens: the relay forgets it by
	// then.
	expectedFor = handshakeTimeout
)

// guestRate is a rate of each guest, and one of a share's guests together.
type guestRate struct{ guest, share rate }

var (
	// guestMessages paces every message a guest sends, whatever it is, and guestCommands the deliveries among
	// them that weren't handled yet. Past a rate they wait, as a paired browser's deliveries do.
	guestMessages = guestRate{guest: rate{time.Second / 5, 30}, share: rate{time.Second / 15, 100}}
	guestCommands = guestRate{guest: rate{time.Second, 10}, share: rate{time.Second / 3, 30}}
)

// errGuestLimit means a guest is over one of the guests' limits. It isn't channel.ErrUntrusted, so a guest
// turned away gets no answer, which its page takes as the instance being out of reach.
var errGuestLimit = errors.New("over the guests' limit")

// guestLimits counts what the guests take, in memory only. Its methods are safe for concurrent use.
type guestLimits struct {
	mu sync.Mutex
	// open is how many connections each guest has, by its key, since the key was looked up.
	open map[string]int
	// expected are the connections Answer let through that didn't open yet, by key: when each stops counting.
	expected map[string][]time.Time
	bytes    byteWindow
	turns    map[turnsOf]*turns
}

// turnsOf names whose turns some are.
type turnsOf struct {
	commands bool
	// share is whether id is a review's handle, whose guests share the turns, rather than a guest's key.
	share bool
	id    string
}

func newGuestLimits() *guestLimits {
	return &guestLimits{open: map[string]int{}, expected: map[string][]time.Time{}, turns: map[turnsOf]*turns{}}
}

// expect counts a connection of the guest with key that the relay is about to be dialled back for, until it
// enters or expectedFor passes, or fails when guests are at a limit.
func (g *guestLimits) expect(key string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	if err := g.room(now, key); err != nil {
		return err
	}
	g.expected[key] = append(g.expected[key], now.Add(expectedFor))
	return nil
}

// enter counts a connection of the guest with key until leave, in the place of one expected if there is one,
// or fails when guests are at a limit.
func (g *guestLimits) enter(key string) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	g.forgetExpected(now)
	due := g.expected[key]
	if len(due) > 0 {
		g.setExpected(key, due[1:])
	}
	if err := g.room(now, key); err != nil {
		return err
	}
	g.open[key]++
	return nil
}

func (g *guestLimits) leave(key string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.open[key]--; g.open[key] == 0 {
		delete(g.open, key)
	}
}

// room fails when the guest with key can't have one more connection. g.mu is held.
func (g *guestLimits) room(now time.Time, key string) error {
	if g.bytes.sum(now) > maxGuestBytes {
		return fmt.Errorf("%w: bytes", errGuestLimit)
	}
	g.forgetExpected(now)
	all := 0
	for _, n := range g.open {
		all += n
	}
	for _, due := range g.expected {
		all += len(due)
	}
	if all >= maxGuestConns || g.open[key]+len(g.expected[key]) >= maxConnsPerGuest {
		return fmt.Errorf("%w: connections", errGuestLimit)
	}
	return nil
}

// forgetExpected stops counting the expected connections that didn't open in time. g.mu is held.
func (g *guestLimits) forgetExpected(now time.Time) {
	for key, due := range g.expected {
		for len(due) > 0 && !due[0].After(now) {
			due = due[1:]
		}
		g.setExpected(key, due)
	}
}

// setExpected keeps no entry for a guest with none expected. g.mu is held.
func (g *guestLimits) setExpected(key string, due []time.Time) {
	if len(due) == 0 {
		delete(g.expected, key)
		return
	}
	g.expected[key] = due
}

// charge counts n bytes to or from a guest, and fails once they are past the limit.
func (g *guestLimits) charge(n int) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	g.bytes.add(now, n)
	if g.bytes.sum(now) > maxGuestBytes {
		return fmt.Errorf("%w: bytes", errGuestLimit)
	}
	return nil
}

// take reserves the next turn, at the given rate, of each of whose, and returns how long until all came, and
// what gives them back.
func (g *guestLimits) take(at rate, whose ...turnsOf) (wait time.Duration, giveBack func()) {
	g.mu.Lock()
	defer g.mu.Unlock()
	now := time.Now()
	// Idle turns are as new ones, so nobody has to say when a guest or a share is gone.
	for of, t := range g.turns {
		if t.idle(now) {
			delete(g.turns, of)
		}
	}
	taken := make([]*turns, len(whose))
	for i, of := range whose {
		t := g.turns[of]
		if t == nil {
			t = &turns{}
			g.turns[of] = t
		}
		wait = max(wait, t.take(now, at))
		taken[i] = t
	}
	return wait, func() {
		for _, t := range taken {
			t.giveBack(at)
		}
	}
}

// byteWindow counts the bytes of the last guestBytesWindow, by steps, each forgotten once all of it is older.
type byteWindow struct {
	steps []byteStep
	total int64
}

type byteStep struct {
	start time.Time
	bytes int64
}

func (w *byteWindow) add(now time.Time, n int) {
	if len(w.steps) == 0 || now.Sub(w.steps[len(w.steps)-1].start) >= guestBytesStep {
		w.steps = append(w.steps, byteStep{start: now})
	}
	w.steps[len(w.steps)-1].bytes += int64(n)
	w.total += int64(n)
}

func (w *byteWindow) sum(now time.Time) int64 {
	for len(w.steps) > 0 && now.Sub(w.steps[0].start) >= guestBytesWindow+guestBytesStep {
		w.total -= w.steps[0].bytes
		w.steps = w.steps[1:]
	}
	return w.total
}

// guestTransport carries a device's frames, and holds the device to the guests' connections, bytes and message
// size from the moment admit is told it is a guest. Another device's frames only pass. admit and leave are
// never called while a frame is sent or received.
type guestTransport struct {
	channel.Transport
	limits *guestLimits
	// past is called when guests are past their bytes.
	past func()
	// key is the guest's while its connection counts, and empty for another device.
	key string
	// before is the bytes received before the device was known for a guest.
	before int
	// relayed is a guest's connection through a relay; nil for any other. It is set by the time another
	// goroutine may call Close.
	relayed *hearing
}

// admit counts the connection as who's kind does, and fails when who is a guest over a limit.
func (t *guestTransport) admit(who caller) error {
	if !who.guest {
		t.leave()
		t.relayed = nil
		return nil
	}
	if t.key != "" {
		return nil
	}
	if err := t.limits.enter(who.key); err != nil {
		return err
	}
	t.key = who.key
	if r, ok := t.Transport.(relayedTransport); ok {
		t.relayed = newHearing(r.wsTransport)
	}
	return t.received(t.before)
}

// leave stops counting the connection, if it counts.
func (t *guestTransport) leave() {
	if t.key != "" {
		t.limits.leave(t.key)
		t.key = ""
	}
}

// end counts what still arrives on a guest's connection that the relay counted, then stops counting the
// connection, which holds one of the relay's until then.
func (t *guestTransport) end(ctx context.Context) {
	if t.relayed != nil {
		t.charge(t.relayed.hearOut(ctx, t.charge))
	}
	t.leave()
}

// Close leaves a guest's connection through a relay for end to close.
func (t *guestTransport) Close() error {
	if t.relayed != nil {
		t.relayed.close()
		return nil
	}
	return t.Transport.Close()
}

func (t *guestTransport) charge(n int) error {
	err := t.limits.charge(n)
	if err != nil {
		t.past()
	}
	return err
}

// received charges a frame of n bytes a guest sent, and fails when it is too large.
func (t *guestTransport) received(n int) error {
	if err := t.charge(n); err != nil {
		return err
	}
	if n > maxGuestFrame {
		return fmt.Errorf("%w: a message of %d bytes", errGuestLimit, n)
	}
	return nil
}

func (t *guestTransport) Send(ctx context.Context, frame []byte) error {
	if t.key != "" {
		if err := t.charge(len(frame)); err != nil {
			return err
		}
	}
	if t.relayed != nil {
		return t.relayed.send(ctx, frame)
	}
	return t.Transport.Send(ctx, frame)
}

// Receive also charges what came of a frame that was cut short, which the relay counted.
func (t *guestTransport) Receive(ctx context.Context) ([]byte, error) {
	receive := t.Transport.Receive
	if t.relayed != nil {
		receive = t.relayed.receive
	}
	frame, err := receive(ctx)
	if t.key == "" {
		t.before += len(frame)
		return frame, err
	}
	if err := t.received(len(frame)); err != nil {
		return nil, err
	}
	return frame, err
}

// messageTurn waits for the turn of the message c just received, whatever it is, as await does.
func (c *GuestConn) messageTurn(ctx context.Context) error {
	if err := c.turn(ctx, guestMessages.guest, turnsOf{id: c.peer.key}); err != nil {
		return err
	}
	// It counts in every share the guest is in, whichever review it names, so none can be got around by naming
	// another. They are read each time: the guest may be let into one more while connected.
	reviews, err := c.st.ReviewsGuestIsIn(ctx, []byte(c.peer.key))
	if err != nil {
		return err
	}
	c.reviews = reviews
	return c.turn(ctx, guestMessages.share, c.sharesTurns(false)...)
}

// commandTurn waits for the turn of the command in the message c just received, once its messageTurn came.
func (c *GuestConn) commandTurn(ctx context.Context) error {
	if err := c.turn(ctx, guestCommands.guest, turnsOf{commands: true, id: c.peer.key}); err != nil {
		return err
	}
	return c.turn(ctx, guestCommands.share, c.sharesTurns(true)...)
}

func (c *GuestConn) turn(ctx context.Context, at rate, whose ...turnsOf) error {
	wait, giveBack := c.r.guestLimits.take(at, whose...)
	return c.await(ctx, wait, giveBack)
}

func (c *GuestConn) sharesTurns(commands bool) []turnsOf {
	out := make([]turnsOf, len(c.reviews))
	for i, review := range c.reviews {
		out[i] = turnsOf{commands: commands, share: true, id: review}
	}
	return out
}
