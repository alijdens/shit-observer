package connections

import (
	"context"
	"crypto/ecdh"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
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

// deliveryFixture is an instance whose handler starts a thread with each text a device sends, and which
// a test can restart on the same database.
type deliveryFixture struct {
	path     string
	instance *ecdh.PublicKey
	review   string
	// hook, when set, runs in the handler before it persists the text; its error fails the handler.
	hook func(ctx context.Context, c *Conn, text string) error
	// handled gets each text once what the handler persisted is committed.
	handled chan string

	reg *Registry
	st  *store.Store
}

func newDeliveryFixture(t *testing.T) *deliveryFixture {
	t.Helper()
	f := &deliveryFixture{
		path:    filepath.Join(t.TempDir(), "shit.db"),
		handled: make(chan string, 64),
	}
	f.start(t)
	t.Cleanup(func() { f.stop(t) })
	ctx := context.Background()
	r, err := f.st.CreateReview(ctx, store.NewReview{RootDir: "/work", DocPath: "spec.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	f.review = r.Handle
	return f
}

func (f *deliveryFixture) start(t *testing.T) {
	t.Helper()
	ctx := context.Background()
	st, err := store.Open(ctx, f.path)
	if err != nil {
		t.Fatal(err)
	}
	key, err := st.InstanceKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f.st, f.instance = st, key.PublicKey()
	f.reg = New(f.handle)
	if err := f.reg.Open(ctx, st); err != nil {
		t.Fatal(err)
	}
}

// stop stops the instance, as the daemon does; f.reg is nil until start.
func (f *deliveryFixture) stop(t *testing.T) {
	t.Helper()
	if f.reg == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := f.reg.Close(ctx); err != nil {
		t.Error(err)
	}
	if err := f.st.Close(); err != nil {
		t.Error(err)
	}
	f.reg = nil
}

func (f *deliveryFixture) restart(t *testing.T) {
	t.Helper()
	f.stop(t)
	f.start(t)
}

// handle persists the text as a thread, and answers with the thread's id.
func (f *deliveryFixture) handle(ctx context.Context, c *Conn, m *anypb.Any, _ string) (proto.Message, error) {
	var s wrapperspb.StringValue
	if err := m.UnmarshalTo(&s); err != nil {
		return nil, err
	}
	text := s.GetValue()
	if f.hook != nil {
		if err := f.hook(ctx, c, text); err != nil {
			return nil, err
		}
	}
	th, err := f.st.CreateThread(ctx, f.review, store.SharedDoc, store.Anchor{Version: 1, Start: 0, End: 1, Quote: "x"}, store.Owner, text)
	if err != nil {
		return nil, err
	}
	f.st.OnCommit(ctx, func() { f.handled <- text })
	return wrapperspb.String(fmt.Sprintf("thread %d", th.ID)), nil
}

func (f *deliveryFixture) expectHandled(t *testing.T, want ...string) {
	t.Helper()
	var got []string
	for range want {
		select {
		case text := <-f.handled:
			got = append(got, text)
		case <-time.After(waitTimeout):
			t.Fatalf("handled %q, want %q", got, want)
		}
	}
	if !slices.Equal(got, want) {
		t.Fatalf("handled %q, want %q", got, want)
	}
}

// expectThreads checks that each text was persisted once, in order.
func (f *deliveryFixture) expectThreads(t *testing.T, want ...string) {
	t.Helper()
	ths, err := f.st.Threads(context.Background(), f.review, store.SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, th := range ths {
		got = append(got, th.Comments[0].Text)
	}
	if !slices.Equal(got, want) {
		t.Errorf("persisted %q, want %q", got, want)
	}
}

// muted is the instance's transport, which can stop carrying what the instance sends.
type muted struct {
	channel.Transport
	mute atomic.Bool
}

func (m *muted) Send(ctx context.Context, frame []byte) error {
	if m.mute.Load() {
		return nil
	}
	return m.Transport.Send(ctx, frame)
}

// device is a device's end of a connection, which collects what the instance sends it.
type device struct {
	*channel.Session
	// served is closed once Serve returned serveErr.
	served   chan struct{}
	serveErr error
	instance *muted
	acks     chan string
	// replies gets "<id>: <reply>" for each acknowledgement with a reply.
	replies   chan string
	delivered chan *channelv1.Delivery
	// other gets the text of every other message.
	other chan string
	// read is closed once the connection ended.
	read chan struct{}
}

// connect opens a connection from d; its first message, which registers it, is the test's to send.
// pair returns a new browser paired with the instance.
func (f *deliveryFixture) pair(t *testing.T) channeltest.Browser {
	t.Helper()
	return channeltest.Pair(t, f.st)
}

func (f *deliveryFixture) connect(t *testing.T, d channeltest.Browser) *device {
	t.Helper()
	devT, instT := channeltest.Pipe()
	c := &device{
		served:    make(chan struct{}),
		instance:  &muted{Transport: instT},
		acks:      make(chan string, 64),
		replies:   make(chan string, 64),
		delivered: make(chan *channelv1.Delivery, 64),
		other:     make(chan string, 64),
		read:      make(chan struct{}),
	}
	reg := f.reg
	go func() {
		defer close(c.served)
		c.serveErr = reg.Serve(c.instance)
	}()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	s, err := channel.Initiate(ctx, devT, d.ECDH, f.instance)
	if err != nil {
		t.Fatal(err)
	}
	c.Session = s
	t.Cleanup(func() { c.Close() })
	go func() {
		defer close(c.read)
		for {
			a, err := s.Receive(context.Background())
			if err != nil {
				return
			}
			var ack channelv1.DeliveryAck
			var del channelv1.Delivery
			var text wrapperspb.StringValue
			switch {
			case a.UnmarshalTo(&ack) == nil:
				if ack.GetReply() != nil {
					if err := ack.GetReply().UnmarshalTo(&text); err != nil {
						t.Errorf("reply: %v", err)
					}
					c.replies <- ack.GetId() + ": " + text.GetValue()
				}
				c.acks <- ack.GetId()
			case a.UnmarshalTo(&del) == nil:
				c.delivered <- &del
			case a.UnmarshalTo(&text) == nil:
				c.other <- text.GetValue()
			default:
				t.Errorf("device got %s", a.GetTypeUrl())
			}
		}
	}()
	return c
}

func (c *device) send(t *testing.T, m proto.Message) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := c.Send(ctx, m); err != nil {
		t.Fatal(err)
	}
}

// deliver sends each text as a delivery whose id is the text.
func (c *device) deliver(t *testing.T, texts ...string) {
	t.Helper()
	for _, text := range texts {
		a, err := anypb.New(wrapperspb.String(text))
		if err != nil {
			t.Fatal(err)
		}
		c.send(t, &channelv1.Delivery{Id: text, Message: a})
	}
}

func (c *device) expectAcks(t *testing.T, want ...string) {
	t.Helper()
	var got []string
	for range want {
		select {
		case id := <-c.acks:
			got = append(got, id)
		case <-time.After(waitTimeout):
			t.Fatalf("acknowledged %q, want %q", got, want)
		}
	}
	if !slices.Equal(got, want) {
		t.Fatalf("acknowledged %q, want %q", got, want)
	}
}

// expectDelivered reads the deliveries the instance sends, checks their texts, and returns their ids.
func (c *device) expectDelivered(t *testing.T, want ...string) []string {
	t.Helper()
	var got, ids []string
	for range want {
		select {
		case d := <-c.delivered:
			var s wrapperspb.StringValue
			if err := d.GetMessage().UnmarshalTo(&s); err != nil {
				t.Fatal(err)
			}
			got = append(got, s.GetValue())
			ids = append(ids, d.GetId())
		case <-time.After(waitTimeout):
			t.Fatalf("delivered %q, want %q", got, want)
		}
	}
	if !slices.Equal(got, want) {
		t.Fatalf("delivered %q, want %q", got, want)
	}
	return ids
}

// ended waits until Serve returned, and returns why.
func (c *device) ended(t *testing.T) error {
	t.Helper()
	select {
	case <-c.served:
		return c.serveErr
	case <-time.After(waitTimeout):
		t.Fatal("the instance didn't end the connection")
		return nil
	}
}

// drop ends the connection from the device's side, waits until the instance's ended too, and returns
// the ids acknowledged before.
func (c *device) drop(t *testing.T) []string {
	t.Helper()
	c.Close()
	c.ended(t)
	<-c.read
	var acked []string
	for {
		select {
		case id := <-c.acks:
			acked = append(acked, id)
		default:
			return acked
		}
	}
}

func unacked(sent, acked []string) []string {
	return slices.DeleteFunc(slices.Clone(sent), func(id string) bool { return slices.Contains(acked, id) })
}

func TestDeliveriesSurviveADroppedConnection(t *testing.T) {
	f := newDeliveryFixture(t)
	d := f.pair(t)
	started, release := make(chan struct{}), make(chan struct{})
	var once atomic.Bool
	f.hook = func(_ context.Context, _ *Conn, text string) error {
		if text == "3" && once.CompareAndSwap(false, true) {
			close(started)
			<-release
		}
		return nil
	}
	sent := []string{"1", "2", "3", "4", "5"}
	c := f.connect(t, d)
	c.deliver(t, sent...)
	select {
	case <-started:
	case <-time.After(waitTimeout):
		t.Fatal("the third delivery wasn't handled")
	}
	// The connection drops while the third is being handled: it is persisted but never acknowledged.
	c.Close()
	close(release)
	acked := c.drop(t)
	f.expectHandled(t, "1", "2", "3")

	// The device resends what it hasn't seen acknowledged, in order.
	resent := unacked(sent, acked)
	c = f.connect(t, d)
	c.deliver(t, resent...)
	c.expectAcks(t, resent...)
	f.expectHandled(t, "4", "5")
	f.expectThreads(t, sent...)
}

func TestDeliveriesSurviveARestartBetweenHandlingAndAcknowledging(t *testing.T) {
	f := newDeliveryFixture(t)
	d := f.pair(t)
	c := f.connect(t, d)
	c.instance.mute.Store(true)
	c.deliver(t, "1", "2")
	f.expectHandled(t, "1", "2")
	f.restart(t)

	c = f.connect(t, d)
	c.deliver(t, "1", "2", "3")
	c.expectAcks(t, "1", "2", "3")
	f.expectHandled(t, "3")
	f.expectThreads(t, "1", "2", "3")
}

func TestADeliveryIsAcknowledgedOnlyOnceHandled(t *testing.T) {
	f := newDeliveryFixture(t)
	d := f.pair(t)
	fail := errors.New("handler failed")
	var failed atomic.Bool
	f.hook = func(ctx context.Context, c *Conn, text string) error {
		// What the handler persisted and Deliver commit with it, or not at all.
		if _, err := f.reg.Deliver(ctx, c.Browser().StaticKey, wrapperspb.String("reply to "+text)); err != nil {
			return err
		}
		if _, err := f.st.CreateThread(ctx, f.review, store.SharedDoc, store.Anchor{Version: 1, Start: 0, End: 1, Quote: "x"}, store.Owner, "partial"); err != nil {
			return err
		}
		if failed.CompareAndSwap(false, true) {
			return fail
		}
		return nil
	}
	c := f.connect(t, d)
	c.deliver(t, "1")
	if err := c.ended(t); !errors.Is(err, fail) {
		t.Fatalf("Serve returned %v, want the handler's error", err)
	}
	if acked := c.drop(t); len(acked) != 0 {
		t.Fatalf("acknowledged %q, though the handler failed", acked)
	}
	f.expectThreads(t)

	c = f.connect(t, d)
	c.deliver(t, "1")
	c.expectAcks(t, "1")
	f.expectHandled(t, "1")
	f.expectThreads(t, "partial", "1")
	c.expectDelivered(t, "reply to 1")
	pending, err := f.st.OutboundDeliveries(context.Background(), d.Key(), 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(pending) != 1 {
		t.Errorf("%d deliveries to the device, want the one reply", len(pending))
	}
}

func TestDeliverResendsUntilTheDeviceAcknowledges(t *testing.T) {
	f := newDeliveryFixture(t)
	d := f.pair(t)
	ctx := context.Background()
	deliver := func(text string) {
		t.Helper()
		if _, err := f.reg.Deliver(ctx, d.Key(), wrapperspb.String(text)); err != nil {
			t.Fatal(err)
		}
	}
	// flush returns once the instance has read everything the device sent before.
	flush := func(c *device, text string) {
		t.Helper()
		c.send(t, wrapperspb.String(text))
		f.expectHandled(t, text)
	}
	deliver("a")
	deliver("b")
	c := f.connect(t, d)
	flush(c, "hello")
	ids := c.expectDelivered(t, "a", "b")
	deliver("c")
	ids = append(ids, c.expectDelivered(t, "c")...)
	c.send(t, &channelv1.DeliveryAck{Id: ids[0]})
	flush(c, "acked a")
	c.drop(t)

	f.restart(t)
	deliver("d")
	c = f.connect(t, d)
	flush(c, "hello again")
	resent := c.expectDelivered(t, "b", "c", "d")
	if !slices.Equal(resent[:2], ids[1:]) {
		t.Errorf("resent with ids %q, first sent as %q", resent[:2], ids[1:])
	}
	for _, id := range resent {
		c.send(t, &channelv1.DeliveryAck{Id: id})
	}
	flush(c, "acked all")
	pending, err := f.st.OutboundDeliveries(ctx, d.Key(), 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(pending) != 0 {
		t.Errorf("%d deliveries kept after the device acknowledged them all", len(pending))
	}
}

func TestDeliverAfterTheDeviceAcknowledgedEverythingSendsOnTheOpenConnection(t *testing.T) {
	f := newDeliveryFixture(t)
	d := f.pair(t)
	ctx := context.Background()
	c := f.connect(t, d)
	c.send(t, wrapperspb.String("hello"))
	f.expectHandled(t, "hello")
	if _, err := f.reg.Deliver(ctx, d.Key(), wrapperspb.String("a")); err != nil {
		t.Fatal(err)
	}
	ids := c.expectDelivered(t, "a")
	c.send(t, &channelv1.DeliveryAck{Id: ids[0]})
	c.send(t, wrapperspb.String("acked a"))
	f.expectHandled(t, "acked a")
	if _, err := f.reg.Deliver(ctx, d.Key(), wrapperspb.String("b")); err != nil {
		t.Fatal(err)
	}
	c.expectDelivered(t, "b")
}

func (c *device) expectNext(t *testing.T, ch <-chan string, want string) {
	t.Helper()
	select {
	case got := <-ch:
		if got != want {
			t.Fatalf("got %q, want %q", got, want)
		}
	case <-time.After(waitTimeout):
		t.Fatalf("got nothing, want %q", want)
	}
}

func TestEveryAcknowledgementOfADeliveryCarriesItsFirstReply(t *testing.T) {
	f := newDeliveryFixture(t)
	d := f.pair(t)
	c := f.connect(t, d)
	c.deliver(t, "a")
	c.expectNext(t, c.replies, "a: thread 1")
	c.drop(t)

	c = f.connect(t, d)
	c.deliver(t, "a", "b")
	c.expectNext(t, c.replies, "a: thread 1")
	c.expectNext(t, c.replies, "b: thread 2")
	f.expectThreads(t, "a", "b")
}

func TestAMessageSentAsItIsGetsItsReplyBack(t *testing.T) {
	f := newDeliveryFixture(t)
	c := f.connect(t, f.pair(t))
	c.send(t, wrapperspb.String("a"))
	c.expectNext(t, c.other, "thread 1")
}

func TestBroadcastWaitsForTheHandlersTransaction(t *testing.T) {
	f := newDeliveryFixture(t)
	d := f.pair(t)
	fail := errors.New("handler failed")
	var failed atomic.Bool
	f.hook = func(ctx context.Context, c *Conn, text string) error {
		c.Subscribe("scope")
		f.reg.Broadcast(ctx, "scope", wrapperspb.String("broadcast "+text))
		if failed.CompareAndSwap(false, true) {
			return fail
		}
		return nil
	}
	c := f.connect(t, d)
	c.deliver(t, "1")
	if err := c.ended(t); !errors.Is(err, fail) {
		t.Fatalf("Serve returned %v, want the handler's error", err)
	}
	c.drop(t)
	select {
	case got := <-c.other:
		t.Fatalf("the device got %q from a transaction that rolled back", got)
	default:
	}

	c = f.connect(t, d)
	c.deliver(t, "1")
	c.expectNext(t, c.other, "broadcast 1")
	c.expectAcks(t, "1")
}

func TestMalformedDeliveriesAreRejected(t *testing.T) {
	text, err := anypb.New(wrapperspb.String("x"))
	if err != nil {
		t.Fatal(err)
	}
	for name, del := range map[string]*channelv1.Delivery{
		"no id":      {Message: text},
		"long id":    {Id: strings.Repeat("x", maxDeliveryID+1), Message: text},
		"no message": {Id: "1"},
	} {
		t.Run(name, func(t *testing.T) {
			f := newDeliveryFixture(t)
			c := f.connect(t, f.pair(t))
			c.send(t, del)
			if err := c.ended(t); !errors.Is(err, channel.ErrRejected) {
				t.Errorf("Serve returned %v, want ErrRejected", err)
			}
			f.expectThreads(t)
		})
	}
}
