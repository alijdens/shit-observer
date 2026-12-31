package connections

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"errors"
	"fmt"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

// waitForClose is a message the fixture's handler handles only once its connection is closed. It gets
// waiting first, once it waits.
const waitForClose, waiting = "wait for close", "waiting"

// pipeFrames is how many frames channeltest.Pipe holds that the other end hasn't read.
const pipeFrames = 16

type received struct {
	conn *Conn
	text string
}

type fixture struct {
	reg      *Registry
	st       *store.Store
	instance *ecdh.PublicKey
	// received gets every message the handler is given.
	received chan received
}

// newFixture opens a registry on a new store, with no browser paired.
func newFixture(t *testing.T) *fixture {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, filepath.Join(t.TempDir(), "shit.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { st.Close() })
	f := &fixture{st: st, received: make(chan received, 64)}
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f.instance = key.PublicKey()
	f.reg = New(func(_ context.Context, c *Conn, m *anypb.Any, _ string) (proto.Message, error) {
		var s wrapperspb.StringValue
		if err := m.UnmarshalTo(&s); err != nil {
			t.Errorf("handler got %s: %v", m.GetTypeUrl(), err)
			return nil, nil
		}
		if s.GetValue() == waitForClose {
			f.received <- received{c, waiting}
			<-c.Done()
		}
		f.received <- received{c, s.GetValue()}
		return nil, nil
	})
	if err := f.reg.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
		defer cancel()
		if err := f.reg.Close(ctx); err != nil {
			t.Error(err)
		}
	})
	return f
}

// pair returns a new browser paired with the instance.
func (f *fixture) pair(t *testing.T) channeltest.Browser {
	t.Helper()
	return channeltest.Pair(t, f.st)
}

// conn is a device's end of a connection, and how Serve ended on the instance's.
type conn struct {
	*channel.Session
	served <-chan error
}

// handshake opens a connection from d over an in-memory pipe and runs the handshake, without sending
// anything yet.
func (f *fixture) handshake(t *testing.T, d channeltest.Browser) (conn, error) {
	t.Helper()
	devT, instT := channeltest.Pipe()
	served := make(chan error, 1)
	go func() { served <- f.reg.Serve(instT) }()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, devT, d.ECDH, f.instance)
	return conn{s, served}, err
}

// connect opens a connection from d and sends a first message, and returns once the registry handled it.
func (f *fixture) connect(t *testing.T, d channeltest.Browser) (conn, *Conn) {
	t.Helper()
	c, err := f.handshake(t, d)
	if err != nil {
		t.Fatal(err)
	}
	send(t, c.Session, "hello")
	r := f.next(t)
	if r.text != "hello" {
		t.Fatalf("handler got %q, want hello", r.text)
	}
	return c, r.conn
}

func (f *fixture) next(t *testing.T) received {
	t.Helper()
	select {
	case r := <-f.received:
		return r
	case <-time.After(waitTimeout):
		t.Fatal("the handler got no message")
		return received{}
	}
}

func send(t *testing.T, s *channel.Session, text string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := s.Send(ctx, wrapperspb.String(text)); err != nil {
		t.Fatal(err)
	}
}

func receive(t *testing.T, s *channel.Session) (string, error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	a, err := s.Receive(ctx)
	if err != nil {
		return "", err
	}
	var v wrapperspb.StringValue
	if err := a.UnmarshalTo(&v); err != nil {
		t.Fatal(err)
	}
	return v.GetValue(), nil
}

func expect(t *testing.T, s *channel.Session, want string) {
	t.Helper()
	got, err := receive(t, s)
	if err != nil {
		t.Fatalf("receive: %v, want %q", err, want)
	}
	if got != want {
		t.Fatalf("received %q, want %q", got, want)
	}
}

// expectEnded checks that the instance ended the connection, and returns why Serve returned. It waits
// on Serve first: a device's receive that times out would close the connection itself.
func expectEnded(t *testing.T, c conn) error {
	t.Helper()
	select {
	case err := <-c.served:
		if got, rerr := receive(t, c.Session); rerr == nil {
			t.Fatalf("Serve returned but the connection is still open: received %q", got)
		}
		return err
	case <-time.After(waitTimeout):
		t.Fatal("the instance didn't end the connection")
		return nil
	}
}

func (f *fixture) sendTo(t *testing.T, d channeltest.Browser, text string) error {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	return f.reg.SendToDevice(ctx, d.Key(), wrapperspb.String(text))
}

func TestServeRegistersOnTheFirstMessage(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	c, err := f.handshake(t, d)
	if err != nil {
		t.Fatal(err)
	}
	// A replayed handshake gets this far too, so the device isn't reachable yet.
	if err := f.sendTo(t, d, "too early"); !errors.Is(err, ErrNotConnected) {
		t.Fatalf("SendToDevice after the handshake = %v, want ErrNotConnected", err)
	}

	send(t, c.Session, "one")
	r := f.next(t)
	if r.text != "one" || !bytes.Equal(r.conn.Browser().StaticKey, d.Key()) {
		t.Fatalf("handler got %q from %x, want one from the browser", r.text, r.conn.Browser().StaticKey)
	}
	if err := f.sendTo(t, d, "hi"); err != nil {
		t.Fatal(err)
	}
	expect(t, c.Session, "hi")
	send(t, c.Session, "two")
	send(t, c.Session, "three")
	for _, want := range []string{"two", "three"} {
		if got := f.next(t).text; got != want {
			t.Fatalf("handler got %q, want %q", got, want)
		}
	}
}

func TestServeMarksTheBrowserSeen(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	f.connect(t, d)
	b, err := f.st.PairedBrowser(context.Background(), d.Key())
	if err != nil {
		t.Fatal(err)
	}
	if b.LastSeen.IsZero() {
		t.Error("the browser's last connection wasn't recorded")
	}
}

// expectRefused checks that the instance refused d's handshake, answering that d isn't paired.
func (f *fixture) expectRefused(t *testing.T, d channeltest.Browser) {
	t.Helper()
	c, err := f.handshake(t, d)
	if !errors.Is(err, channel.ErrNotPaired) {
		if err == nil {
			c.Close()
		}
		t.Errorf("Initiate = %v, want channel.ErrNotPaired", err)
	}
	if err := <-c.served; !errors.Is(err, ErrNotPaired) {
		t.Errorf("Serve = %v, want ErrNotPaired", err)
	}
}

func TestServeAcceptsOnlyPairedBrowsers(t *testing.T) {
	t.Run("unknown key", func(t *testing.T) {
		f := newFixture(t)
		f.pair(t)
		f.expectRefused(t, channeltest.NewBrowser(t))
	})
	t.Run("removed key", func(t *testing.T) {
		f := newFixture(t)
		d := f.pair(t)
		b, err := f.st.PairedBrowser(context.Background(), d.Key())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.reg.RemoveBrowser(context.Background(), b.ID); err != nil {
			t.Fatal(err)
		}
		f.expectRefused(t, d)
	})
}

// answer passes d's first frame to Answer and hands d what it answers, and returns Answer's error and
// how d's handshake ended.
func (f *fixture) answer(t *testing.T, d channeltest.Browser) (answered, initiated error) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	devT, instT := channeltest.Pipe()
	done := make(chan error, 1)
	go func() {
		_, err := channel.Initiate(ctx, devT, d.ECDH, f.instance)
		done <- err
	}()
	first, err := instT.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	answer, answered := f.reg.Answer(ctx, first)
	if answer != nil {
		if err := instT.Send(ctx, answer); err != nil {
			t.Fatal(err)
		}
	}
	instT.Close()
	return answered, <-done
}

// Answer checks a first frame with no connection: a paired browser gets no answer, one that isn't the
// instance's word that it isn't paired.
func TestAnswer(t *testing.T) {
	f := newFixture(t)
	paired := f.pair(t)
	if answered, _ := f.answer(t, paired); answered != nil {
		t.Errorf("Answer for a paired browser = %v, want none", answered)
	}
	answered, initiated := f.answer(t, channeltest.NewBrowser(t))
	if !errors.Is(answered, ErrNotPaired) || !errors.Is(initiated, channel.ErrNotPaired) {
		t.Errorf("for a key that isn't paired, Answer = %v and the handshake %v, want ErrNotPaired and channel.ErrNotPaired", answered, initiated)
	}
	if answer, err := f.reg.Answer(context.Background(), []byte("garbage")); answer != nil || err == nil || errors.Is(err, ErrNotPaired) {
		t.Errorf("Answer for garbage = %q, %v, want no answer and an error", answer, err)
	}
}

func TestSendToDeviceReachesEachOfItsConnections(t *testing.T) {
	f := newFixture(t)
	d, other := f.pair(t), f.pair(t)
	tab1, _ := f.connect(t, d)
	tab2, _ := f.connect(t, d)
	o, _ := f.connect(t, other)

	if err := f.sendTo(t, d, "to d"); err != nil {
		t.Fatal(err)
	}
	if err := f.sendTo(t, other, "to other"); err != nil {
		t.Fatal(err)
	}
	expect(t, tab1.Session, "to d")
	expect(t, tab2.Session, "to d")
	expect(t, o.Session, "to other")
}

func TestBroadcastReachesTheScopesSubscribers(t *testing.T) {
	f := newFixture(t)
	viewer, otherReview, stopped := f.pair(t), f.pair(t), f.pair(t)
	v, vc := f.connect(t, viewer)
	o, oc := f.connect(t, otherReview)
	s, sc := f.connect(t, stopped)
	vc.Subscribe("r1")
	oc.Subscribe("r2")
	sc.Subscribe("r1")
	sc.Unsubscribe("r1")

	f.reg.Broadcast(context.Background(), "r1", wrapperspb.String("r1 changed"))
	expect(t, v.Session, "r1 changed")
	// Each connection's next message is this one, so it got nothing before.
	for _, d := range []channeltest.Browser{otherReview, stopped} {
		if err := f.sendTo(t, d, "next"); err != nil {
			t.Fatal(err)
		}
	}
	expect(t, o.Session, "next")
	expect(t, s.Session, "next")
}

// commit runs a write transaction that broadcasts text to scope, and fails the test if it doesn't commit
// without waiting on any device.
func (f *fixture) commit(t *testing.T, scope, text string) {
	t.Helper()
	done := make(chan error, 1)
	go func() {
		done <- f.st.Tx(context.Background(), func(ctx context.Context) error {
			f.reg.Broadcast(ctx, scope, wrapperspb.String(text))
			return nil
		})
	}()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(waitTimeout):
		t.Fatal("the write waits on a device")
	}
}

func isDone(c *Conn) bool {
	select {
	case <-c.Done():
		return true
	default:
		return false
	}
}

// A subscriber that stops reading costs only its own connection: writes commit without waiting for it,
// the others get their events, and its connection is closed once its queue is full.
func TestAStalledSubscriberLosesOnlyItsConnection(t *testing.T) {
	f := newFixture(t)
	stalled, sc := f.connect(t, f.pair(t))
	reader, rc := f.connect(t, f.pair(t))
	sc.Subscribe("r1")
	rc.Subscribe("r1")
	// The writer never gives up here, so only the queue closes the connection.
	f.reg.sendTimeout.Store(int64(time.Hour))
	// The pipe takes pipeFrames events off the stalled queue; the writer holds the next one queued while it
	// waits to send it. Past that, the queue fills, and the next event closes the connection.
	for i := range maxQueued + pipeFrames + 1 {
		if i == maxQueued && isDone(sc) {
			t.Fatalf("the stalled connection closed after %d events, which its queue holds", maxQueued)
		}
		text := fmt.Sprint(i)
		f.commit(t, "r1", text)
		expect(t, reader.Session, text)
	}
	if !isDone(sc) {
		t.Fatal("the stalled connection is still open with its queue full")
	}
	select {
	case <-stalled.served:
	case <-time.After(waitTimeout):
		t.Fatal("the stalled connection's Serve still runs")
	}
	if isDone(rc) {
		t.Error("the reading connection was closed")
	}
}

func TestEventsArriveInCommitOrder(t *testing.T) {
	// On one thread the scheduler runs the newest goroutine first, so events queued outside the commit
	// hook's order come out of order on every run rather than some.
	defer runtime.GOMAXPROCS(runtime.GOMAXPROCS(1))
	f := newFixture(t)
	d, dc := f.connect(t, f.pair(t))
	dc.Subscribe("r1")
	const writers, writes = 8, 25
	// The store runs one transaction at a time, so the order they take n in is the order they commit in.
	var n atomic.Int64
	var wg sync.WaitGroup
	// Before the store closes, should the test fail early.
	defer wg.Wait()
	for range writers {
		wg.Go(func() {
			for range writes {
				err := f.st.Tx(context.Background(), func(ctx context.Context) error {
					f.reg.Broadcast(ctx, "r1", wrapperspb.String(fmt.Sprint(n.Add(1))))
					return nil
				})
				if err != nil {
					t.Error(err)
				}
			}
		})
	}
	for i := 1; i <= writers*writes; i++ {
		expect(t, d.Session, fmt.Sprint(i))
	}
}

// What a connection's own handling sends waits for room, and stops waiting once the connection closes.
func TestASendWaitsForRoomUntilTheConnectionCloses(t *testing.T) {
	f := newFixture(t)
	d, dc := f.connect(t, f.pair(t))
	f.reg.sendTimeout.Store(int64(time.Hour))
	// As many as fit in the pipe and the queue; the next one waits.
	const fit = maxQueued + pipeFrames
	sent := make(chan struct{})
	failed := make(chan error, 1)
	go func() {
		for i := 0; ; i++ {
			if i == fit {
				close(sent)
			}
			if err := dc.Send(context.Background(), wrapperspb.String("reply")); err != nil {
				failed <- err
				return
			}
		}
	}()
	select {
	case <-sent:
	case err := <-failed:
		t.Fatalf("send failed before the queue filled: %v", err)
	case <-time.After(waitTimeout):
		t.Fatal("sends wait before the queue is full")
	}
	if isDone(dc) {
		t.Fatal("a full queue closed the connection")
	}
	d.Close()
	select {
	case err := <-failed:
		if !errors.Is(err, ErrClosed) {
			t.Errorf("the waiting send = %v, want ErrClosed", err)
		}
	case <-time.After(waitTimeout):
		t.Fatal("the send still waits after the connection closed")
	}
}

func TestTheSendTimeoutClosesAStalledConnection(t *testing.T) {
	f := newFixture(t)
	_, dc := f.connect(t, f.pair(t))
	f.reg.sendTimeout.Store(int64(time.Millisecond))
	// The last one can't enter the pipe, so the writer gives up on it.
	for range pipeFrames + 1 {
		if err := dc.Send(context.Background(), wrapperspb.String("reply")); err != nil {
			t.Fatal(err)
		}
	}
	select {
	case <-dc.Done():
	case <-time.After(waitTimeout):
		t.Fatal("the stalled connection is still open")
	}
}

// sized is the i-th of messages that all have the same size, which it returns.
func sized(t *testing.T, i int) (*wrapperspb.StringValue, int64) {
	t.Helper()
	m := wrapperspb.String(fmt.Sprintf("%04d", i))
	a, err := anypb.New(m)
	if err != nil {
		t.Fatal(err)
	}
	return m, int64(proto.Size(a))
}

// expectServed waits for Serve to return on c, once the instance closed it.
func expectServed(t *testing.T, c conn) {
	t.Helper()
	select {
	case <-c.served:
	case <-time.After(waitTimeout):
		t.Fatal("the connection's Serve still runs")
	}
}

// queuedBytes is what the queues of cs hold together.
func queuedBytes(cs []*Conn) int64 {
	var n int64
	for _, c := range cs {
		c.out.mu.Lock()
		n += int64(c.out.bytes)
		c.out.mu.Unlock()
	}
	return n
}

// A browser that opens several connections and reads on none holds no more queued than its budget: its
// connections are closed by the events that would pass it, and another browser's connection isn't.
func TestABrowsersConnectionsShareOneBudget(t *testing.T) {
	f := newFixture(t)
	_, size := sized(t, 0)
	// Room for 9 events across the stalled connections, far less than one connection's queue holds.
	f.reg.browserQueuedBytes = 9 * size
	stalled := f.pair(t)
	var cs []conn
	var dcs []*Conn
	for range 3 {
		c, dc := f.connect(t, stalled)
		dc.Subscribe("r1")
		cs, dcs = append(cs, c), append(dcs, dc)
	}
	reader, rc := f.connect(t, f.pair(t))
	rc.Subscribe("r2")
	// The writers never give up here, so only the budget closes the connections.
	f.reg.sendTimeout.Store(int64(time.Hour))
	b := dcs[0].out.budget
	// Each pipe takes pipeFrames events and each writer holds one more while it waits to send it, so the
	// stalled queues hold exactly the budget after pipeFrames+3 events, when the reader gets one too; the
	// next closes a connection. All are closed well before this.
	const most = pipeFrames + maxQueued
	for i := 0; !isDone(dcs[0]) || !isDone(dcs[1]) || !isDone(dcs[2]); i++ {
		if i == most {
			t.Fatalf("the stalled connections are still open after %d events", most)
		}
		m, _ := sized(t, i)
		f.commit(t, "r1", m.GetValue())
		f.commit(t, "r2", m.GetValue())
		expect(t, reader.Session, m.GetValue())
		if got := queuedBytes(dcs); got > b.limit {
			t.Fatalf("after event %d the browser's connections queue %d bytes, past the budget of %d", i, got, b.limit)
		}
	}
	for _, c := range cs {
		expectServed(t, c)
	}
	if got := b.bytes.Load(); got != 0 {
		t.Errorf("the closed connections still count %d bytes", got)
	}
	if isDone(rc) {
		t.Error("the other browser's connection was closed")
	}
}

// A connection a browser opens after closing another still shares the budget of the ones left open, so
// reconnecting doesn't give the browser a second budget.
func TestAReconnectionSharesTheOpenConnectionsBudget(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	_, first := f.connect(t, d)
	second, dc := f.connect(t, d)
	dc.Close()
	expectServed(t, second)
	_, third := f.connect(t, d)
	if first.out.budget != third.out.budget {
		t.Error("the reconnection got a budget of its own")
	}
}

func TestASendPastTheBudgetClosesItsConnection(t *testing.T) {
	f := newFixture(t)
	_, size := sized(t, 0)
	f.reg.browserQueuedBytes = 10 * size
	d := f.pair(t)
	_, other := f.connect(t, d)
	c, dc := f.connect(t, d)
	f.reg.sendTimeout.Store(int64(time.Hour))
	for i := 0; ; i++ {
		if i == pipeFrames+maxQueued {
			t.Fatalf("%d sends fit in a budget of 10", i)
		}
		m, _ := sized(t, i)
		err := dc.Send(context.Background(), m)
		if errors.Is(err, ErrOverBudget) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	expectServed(t, c)
	if isDone(other) {
		t.Error("the browser's other connection was closed")
	}
}

// Done tells a handler its connection was closed while it still runs, such as one waiting for its turn.
func TestDoneClosesWhileTheHandlerRuns(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	c, _ := f.connect(t, d)
	send(t, c.Session, waitForClose)
	for _, want := range []string{waiting, waitForClose} {
		if r := f.next(t); r.text != want {
			t.Fatalf("handler got %q, want %q", r.text, want)
		}
		if want == waiting {
			f.remove(t, d)
		}
	}
	expectEnded(t, c)
}

func TestDoneClosesWhenTheConnectionEnds(t *testing.T) {
	f := newFixture(t)
	d, dc := f.connect(t, f.pair(t))
	select {
	case <-dc.Done():
		t.Fatal("Done closed while the connection is open")
	default:
	}
	d.Close()
	select {
	case <-dc.Done():
	case <-time.After(waitTimeout):
		t.Fatal("Done still open after the connection ended")
	}
}

// remove removes d through the registry, and returns the paired browser it was.
func (f *fixture) remove(t *testing.T, d channeltest.Browser) store.PairedBrowser {
	t.Helper()
	ctx := context.Background()
	b, err := f.st.PairedBrowser(ctx, d.Key())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.reg.RemoveBrowser(ctx, b.ID); err != nil {
		t.Fatal(err)
	}
	return b
}

// expectDelivery checks that the next message on s is a delivery of want.
func expectDelivery(t *testing.T, s *channel.Session, want string) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	a, err := s.Receive(ctx)
	if err != nil {
		t.Fatalf("receive: %v, want the delivery %q", err, want)
	}
	var d channelv1.Delivery
	var v wrapperspb.StringValue
	if err := a.UnmarshalTo(&d); err != nil {
		t.Fatal(err)
	}
	if err := d.GetMessage().UnmarshalTo(&v); err != nil {
		t.Fatal(err)
	}
	if v.GetValue() != want {
		t.Fatalf("delivered %q, want %q", v.GetValue(), want)
	}
}

func TestRemoveBrowserClosesItsConnectionsAndDropsItsDeliveries(t *testing.T) {
	f := newFixture(t)
	d, other := f.pair(t), f.pair(t)
	ctx := context.Background()
	// Queued before connecting, so each connection is sent them as it opens: Queue doesn't wake the push of
	// a connection already open, which may or may not have read the deliveries yet.
	for _, b := range []channeltest.Browser{d, other} {
		if _, err := Queue(ctx, f.st, b.Key(), wrapperspb.String("waiting")); err != nil {
			t.Fatal(err)
		}
	}
	c1, _ := f.connect(t, d)
	c2, _ := f.connect(t, d)
	o, _ := f.connect(t, other)
	for _, c := range []conn{c1, c2, o} {
		expectDelivery(t, c.Session, "waiting")
	}

	f.remove(t, d)
	for _, c := range []conn{c1, c2} {
		expectEnded(t, c)
	}
	if err := f.sendTo(t, d, "removed"); !errors.Is(err, ErrNotConnected) {
		t.Errorf("SendToDevice to a removed browser = %v, want ErrNotConnected", err)
	}
	if ds, err := f.st.OutboundDeliveries(ctx, d.Key(), 0); err != nil || len(ds) != 0 {
		t.Errorf("%d deliveries wait for the removed browser (%v), want none", len(ds), err)
	}
	if ds, err := f.st.OutboundDeliveries(ctx, other.Key(), 0); err != nil || len(ds) != 1 {
		t.Errorf("%d deliveries wait for the other browser (%v), want 1", len(ds), err)
	}
	if err := f.sendTo(t, other, "still here"); err != nil {
		t.Fatal(err)
	}
	expect(t, o.Session, "still here")
}

func TestRemoveBrowsersClosesEveryConnectionAndDropsTheDeliveries(t *testing.T) {
	f := newFixture(t)
	d, other, handshaken, idle := f.pair(t), f.pair(t), f.pair(t), f.pair(t)
	c1, _ := f.connect(t, d)
	c2, _ := f.connect(t, other)
	pending, err := f.handshake(t, handshaken)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	// Queued for a browser with no connection, which no push can race with the removal.
	if _, err := Queue(ctx, f.st, idle.Key(), wrapperspb.String("waiting")); err != nil {
		t.Fatal(err)
	}

	removed, err := f.reg.RemoveBrowsers(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(removed.Browsers) != 4 {
		t.Errorf("removed %+v, want the 4 browsers", removed)
	}
	for _, c := range []conn{c1, c2} {
		expectEnded(t, c)
	}
	send(t, pending.Session, "hello")
	if err := expectEnded(t, pending); !errors.Is(err, ErrNotPaired) {
		t.Errorf("Serve of a handshake completed before = %v, want ErrNotPaired", err)
	}
	if ds, err := f.st.OutboundDeliveries(ctx, idle.Key(), 0); err != nil || len(ds) != 0 {
		t.Errorf("%d deliveries wait for a removed browser (%v), want none", len(ds), err)
	}
	if bs, err := f.reg.PairedBrowsers(ctx); err != nil || len(bs) != 0 {
		t.Errorf("paired browsers = %+v, %v; want none", bs, err)
	}
}

func TestRemovedBrowserPairedAgainConnectsAtOnce(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	f.connect(t, d)
	old := f.remove(t, d)
	again := d.Pair(t, f.st)
	_, c := f.connect(t, d)
	if c.Browser().ID != again.ID || again.ID == old.ID {
		t.Errorf("the connection is from browser %s, want the new pairing's %s", c.Browser().ID, again.ID)
	}
}

// A handshake whose browser was looked up before the removal reached the store must not register after.
func TestRemoveBrowserRefusesAHandshakeCompletedBefore(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	c, err := f.handshake(t, d)
	if err != nil {
		t.Fatal(err)
	}
	f.remove(t, d)
	send(t, c.Session, "hello")
	if err := expectEnded(t, c); !errors.Is(err, ErrNotPaired) {
		t.Errorf("Serve = %v, want ErrNotPaired", err)
	}
}

// Paired again before its first message, the browser registers under its new pairing.
func TestHandshakeCompletedBeforeARemovalRegistersOncePairedAgain(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	c, err := f.handshake(t, d)
	if err != nil {
		t.Fatal(err)
	}
	f.remove(t, d)
	again := d.Pair(t, f.st)
	send(t, c.Session, "hello")
	if r := f.next(t); r.text != "hello" || r.conn.Browser().ID != again.ID {
		t.Errorf("handler got %q from browser %s, want hello from %s", r.text, r.conn.Browser().ID, again.ID)
	}
}

func TestHandshakeTimesOut(t *testing.T) {
	f := newFixture(t)
	f.reg.handshakeTimeout = time.Millisecond
	devT, instT := channeltest.Pipe()
	served := make(chan error, 1)
	go func() { served <- f.reg.Serve(instT) }()
	select {
	case err := <-served:
		if !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("Serve = %v, want a deadline exceeded", err)
		}
	case <-time.After(waitTimeout):
		t.Fatal("Serve waits for a handshake that never comes")
	}
	if !devT.Closed() {
		t.Error("the transport is still open")
	}
}

// A replayed handshake completes, but no first message follows.
func TestFirstMessageTimesOut(t *testing.T) {
	f := newFixture(t)
	f.reg.handshakeTimeout = 500 * time.Millisecond
	c, err := f.handshake(t, f.pair(t))
	if err != nil {
		t.Fatal(err)
	}
	if err := expectEnded(t, c); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("Serve = %v, want a deadline exceeded", err)
	}
}

func TestCloseEndsEveryConnection(t *testing.T) {
	f := newFixture(t)
	d := f.pair(t)
	open, _ := f.connect(t, d)
	// Handshaken but not registered yet.
	pending, err := f.handshake(t, d)
	if err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := f.reg.Close(ctx); err != nil {
		t.Fatal(err)
	}
	// Close returns once every Serve has, so the open connection's Serve has unregistered it. The fixture
	// reports Serve's result only after Serve returned, so reading it waits.
	if left := f.reg.find(func(*link) bool { return true }); len(left) != 0 {
		t.Errorf("Close returned with %d connections still registered", len(left))
	}
	for name, c := range map[string]conn{"open": open, "pending": pending} {
		select {
		case <-c.served:
		case <-time.After(waitTimeout):
			t.Errorf("the %s connection's Serve still runs", name)
		}
		if _, err := receive(t, c.Session); err == nil {
			t.Errorf("the %s connection is still open", name)
		}
	}

	devT, instT := channeltest.Pipe()
	if err := f.reg.Serve(instT); !errors.Is(err, ErrNotOpen) {
		t.Errorf("Serve after Close = %v, want ErrNotOpen", err)
	}
	if !devT.Closed() {
		t.Error("Serve after Close left the transport open")
	}
	if answer, err := f.reg.Answer(ctx, []byte("garbage")); answer != nil || !errors.Is(err, ErrNotOpen) {
		t.Errorf("Answer after Close = %q, %v, want no answer and ErrNotOpen", answer, err)
	}
}
