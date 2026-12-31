package connections

import (
	"context"
	"errors"
	"testing"

	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// guestFixture is a registry with guests, who are answered "guest: " and what they sent.
type guestFixture struct {
	*fixture
	// guests gets the connection of each message a guest sent, and guarded the text of each delivery the
	// guests' guard ran.
	guests  chan *GuestConn
	guarded chan string
}

func (f *guestFixture) Serve(_ context.Context, c *GuestConn, m *anypb.Any, _ string) (proto.Message, error) {
	var s wrapperspb.StringValue
	if err := m.UnmarshalTo(&s); err != nil {
		return nil, err
	}
	f.guests <- c
	return wrapperspb.String("guest: " + s.GetValue()), nil
}

func (f *guestFixture) Guard(ctx context.Context, _ *GuestConn, m *anypb.Any, handle func(context.Context) error) error {
	var s wrapperspb.StringValue
	if err := m.UnmarshalTo(&s); err != nil {
		return err
	}
	f.guarded <- s.GetValue()
	return handle(ctx)
}

func newGuestFixture(t *testing.T) *guestFixture {
	t.Helper()
	f := &guestFixture{fixture: newFixture(t), guests: make(chan *GuestConn, 64), guarded: make(chan string, 64)}
	f.reg.guests = f
	f.reg.guard = func(_ context.Context, _ *Conn, _ *anypb.Any, _ func(context.Context) error) error {
		return errors.New("the owner's guard ran")
	}
	return f
}

// enter opens a connection from the guest d, and returns once it is registered as a guest's.
func (f *guestFixture) enter(t *testing.T, d channeltest.Browser) conn {
	t.Helper()
	c, err := f.handshake(t, d)
	if err != nil {
		t.Fatal(err)
	}
	send(t, c.Session, "hello")
	expect(t, c.Session, "guest: hello")
	return c
}

// expectOpen checks that the guest's connection still answers, and got nothing else meanwhile.
func expectOpen(t *testing.T, c conn) {
	t.Helper()
	send(t, c.Session, "still here")
	expect(t, c.Session, "guest: still here")
}

func deliver(t *testing.T, c conn, id, text string) *channelv1.DeliveryAck {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	a, err := anypb.New(wrapperspb.String(text))
	if err != nil {
		t.Fatal(err)
	}
	if err := c.Send(ctx, &channelv1.Delivery{Id: id, Message: a}); err != nil {
		t.Fatal(err)
	}
	m, err := c.Receive(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var ack channelv1.DeliveryAck
	if err := m.UnmarshalTo(&ack); err != nil {
		t.Fatal(err)
	}
	if ack.GetId() != id {
		t.Fatalf("acknowledged %q, want %q", ack.GetId(), id)
	}
	return &ack
}

// Even under one name, a scope of the owner's and one of the guests' are two.
func TestBroadcastsToTheOwnerAndToGuestsNeverMeet(t *testing.T) {
	ctx := context.Background()
	f := newGuestFixture(t)
	owner, oc := f.connect(t, f.pair(t))
	guest := f.enter(t, channeltest.Guest(t, f.st, channeltest.Review(t, f.st)))
	gc := <-f.guests
	oc.Subscribe("r1")
	gc.Subscribe("r1")
	f.reg.Broadcast(ctx, "r1", wrapperspb.String("for the owner"))
	f.reg.BroadcastToGuests(ctx, "r1", wrapperspb.String("for guests"))
	expect(t, owner.Session, "for the owner")
	expect(t, guest.Session, "for guests")
	gc.Unsubscribe("r1")
	f.reg.BroadcastToGuests(ctx, "r1", wrapperspb.String("for guests"))
	expectOpen(t, guest)
}

// Who isn't in gets the answer of a key the instance never saw.
func TestOnlyGuestsWhoAreInConnect(t *testing.T) {
	f := newGuestFixture(t)
	review := channeltest.Review(t, f.st)
	refused := map[string]channeltest.Browser{}
	for name, standing := range map[string]store.GuestStanding{"waiting": store.GuestWaiting, "denied": store.GuestDenied} {
		refused[name] = channeltest.NewBrowser(t)
		refused[name].Ask(t, f.st, review, standing)
	}
	refused["always let in, in no share"] = channeltest.NewBrowser(t)
	if _, err := f.st.LetInAlways(context.Background(), refused["always let in, in no share"].Key(), "Ana"); err != nil {
		t.Fatal(err)
	}
	refused["neither"] = channeltest.NewBrowser(t)
	for name, d := range refused {
		t.Run(name, func(t *testing.T) {
			f.expectRefused(t, d)
			if answered, _ := f.answer(t, d); !errors.Is(answered, ErrNotPaired) {
				t.Errorf("Answer = %v, want ErrNotPaired", answered)
			}
		})
	}

	in := channeltest.Guest(t, f.st, review)
	if answered, _ := f.answer(t, in); answered != nil {
		t.Errorf("Answer for a guest who is in = %v, want none", answered)
	}
	f.enter(t, in)
	c := <-f.guests
	if g, err := c.In(context.Background(), review); err != nil || g.Standing != store.GuestIn {
		t.Errorf("In = %+v, %v; want the guest", g, err)
	}
	if _, err := c.In(context.Background(), channeltest.Review(t, f.st)); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("In another review = %v, want ErrNotFound", err)
	}
}

func TestARegistryWithoutGuestsRefusesThem(t *testing.T) {
	f := newFixture(t)
	f.expectRefused(t, channeltest.Guest(t, f.st, channeltest.Review(t, f.st)))
}

func TestAPairedBrowserThatIsAGuestTooIsPaired(t *testing.T) {
	f := newGuestFixture(t)
	d := channeltest.Guest(t, f.st, channeltest.Review(t, f.st))
	paired := d.Pair(t, f.st)
	if _, c := f.connect(t, d); c.Browser().ID != paired.ID {
		t.Errorf("the connection is browser %s's, want %s's", c.Browser().ID, paired.ID)
	}
}

func TestAGuestsDeliveryRunsTheGuestsGuardAndHandlerOnce(t *testing.T) {
	f := newGuestFixture(t)
	c := f.enter(t, channeltest.Guest(t, f.st, channeltest.Review(t, f.st)))
	<-f.guests
	for range 2 {
		var reply wrapperspb.StringValue
		if err := deliver(t, c, "d1", "a command").GetReply().UnmarshalTo(&reply); err != nil || reply.GetValue() != "guest: a command" {
			t.Fatalf("reply %q, %v; want the guests' handler's", reply.GetValue(), err)
		}
	}
	if len(f.guests) != 1 || len(f.guarded) != 1 {
		t.Errorf("the delivery sent twice was handled %d times and guarded %d, want once", len(f.guests), len(f.guarded))
	}
	if len(f.received) != 0 {
		t.Errorf("the owner's handler got %q from a guest", (<-f.received).text)
	}
}

// A guest's key may be one that was paired, or is again while the connection is open.
func TestAGuestConnectionTakesNothingOfAPairedBrowsers(t *testing.T) {
	ctx := context.Background()
	f := newGuestFixture(t)
	d := channeltest.Guest(t, f.st, channeltest.Review(t, f.st))
	before, err := Queue(ctx, f.st, d.Key(), wrapperspb.String("waiting"))
	if err != nil {
		t.Fatal(err)
	}
	owners := func(context.Context) ([]byte, error) { return nil, nil }
	if _, _, err := f.st.HandleDelivery(ctx, d.Key(), "d1", owners); err != nil {
		t.Fatal(err)
	}
	c := f.enter(t, d)
	d.Pair(t, f.st)
	after, err := f.reg.Deliver(ctx, d.Key(), wrapperspb.String("for the paired browser"))
	if err != nil {
		t.Fatal(err)
	}
	if err := f.sendTo(t, d, "for the paired browser"); !errors.Is(err, ErrNotConnected) {
		t.Errorf("SendToDevice = %v, want ErrNotConnected", err)
	}
	for _, id := range []string{before, after} {
		if err := c.Send(ctx, &channelv1.DeliveryAck{Id: id}); err != nil {
			t.Fatal(err)
		}
	}
	if deliver(t, c, "d1", "the guest's own").GetReply() == nil {
		t.Error("the guest got the paired browser's answer to a delivery of its own")
	}
	expectOpen(t, c)
	if ds, err := f.st.OutboundDeliveries(ctx, d.Key(), 0); err != nil || len(ds) != 2 {
		t.Errorf("%d deliveries wait for the paired browser (%v), want 2", len(ds), err)
	}
	if b, err := f.st.PairedBrowser(ctx, d.Key()); err != nil || !b.LastSeen.IsZero() {
		t.Errorf("the paired browser = %+v, %v; want it never seen", b, err)
	}
}

func TestEndingAShareClosesItsGuestsConnections(t *testing.T) {
	ctx := context.Background()
	f := newGuestFixture(t)
	a, b := channeltest.Review(t, f.st), channeltest.Review(t, f.st)
	both, onlyB := channeltest.Guest(t, f.st, b), channeltest.Guest(t, f.st, b)
	// Opened before its key joined a.
	first := f.enter(t, both)
	both.Ask(t, f.st, a, store.GuestIn)
	second := f.enter(t, both)
	other := f.enter(t, onlyB)
	owner, _ := f.connect(t, f.pair(t))

	if ended, err := f.reg.EndShare(ctx, a); err != nil || !ended {
		t.Fatalf("EndShare = %v, %v; want it ended", ended, err)
	}
	expectEnded(t, first)
	expectEnded(t, second)
	expectOpen(t, other)
	send(t, owner.Session, "still here")
	if r := f.next(t); r.text != "still here" {
		t.Errorf("the owner's handler got %q, want still here", r.text)
	}
	// It is still in b.
	f.enter(t, both)
	if ended, err := f.reg.EndShare(ctx, a); err != nil || ended {
		t.Errorf("EndShare again = %v, %v; want nothing to end", ended, err)
	}
}

func TestEndingAGuestClosesItsConnections(t *testing.T) {
	ctx := context.Background()
	f := newGuestFixture(t)
	a, b := channeltest.Review(t, f.st), channeltest.Review(t, f.st)
	d, other := channeltest.Guest(t, f.st, a), channeltest.Guest(t, f.st, a)
	d.Ask(t, f.st, b, store.GuestIn)
	stays := f.enter(t, other)

	// Of one share: it connects again for the other.
	c := f.enter(t, d)
	if ended, err := f.reg.EndGuest(ctx, d.Key(), a); err != nil || !ended {
		t.Fatalf("EndGuest = %v, %v; want it ended", ended, err)
	}
	expectEnded(t, c)
	c = f.enter(t, d)
	if ended, err := f.reg.EndGuest(ctx, d.Key(), a); err != nil || ended {
		t.Errorf("EndGuest again = %v, %v; want nothing to end", ended, err)
	}
	expectOpen(t, c)

	// Of every share.
	d.Ask(t, f.st, a, store.GuestIn)
	if ended, err := f.reg.EndGuest(ctx, d.Key(), ""); err != nil || !ended {
		t.Fatalf("EndGuest of every share = %v, %v; want it ended", ended, err)
	}
	expectEnded(t, c)
	f.expectRefused(t, d)
	expectOpen(t, stays)
}

// Unpairing ends all sharing in its transaction, which what is told of it can still undo.
func TestRemovingABrowserEndsAllSharing(t *testing.T) {
	ctx := context.Background()
	remove := map[string]func(f *guestFixture, id string) (Removed, error){
		"one":   func(f *guestFixture, id string) (Removed, error) { return f.reg.RemoveBrowser(ctx, id) },
		"every": func(f *guestFixture, _ string) (Removed, error) { return f.reg.RemoveBrowsers(ctx) },
	}
	for name, remove := range remove {
		t.Run(name, func(t *testing.T) {
			f := newGuestFixture(t)
			review := channeltest.Review(t, f.st)
			d := channeltest.Guest(t, f.st, review)
			if _, err := f.st.LetInAlways(ctx, d.Key(), "Ana"); err != nil {
				t.Fatal(err)
			}
			paired := channeltest.NewBrowser(t).Pair(t, f.st)
			c := f.enter(t, d)

			undone := errors.New("undone")
			f.reg.OnSharingEnded(func(context.Context, store.EndedSharing) error { return undone })
			if _, err := remove(f, paired.ID); !errors.Is(err, undone) {
				t.Fatalf("removing = %v, want the error of what was told", err)
			}
			expectOpen(t, c)
			if bs, err := f.st.PairedBrowsers(ctx); err != nil || len(bs) != 1 {
				t.Errorf("paired browsers = %+v, %v; want the one still", bs, err)
			}

			var told store.EndedSharing
			f.reg.OnSharingEnded(func(_ context.Context, ended store.EndedSharing) error { told = ended; return nil })
			removed, err := remove(f, paired.ID)
			if err != nil {
				t.Fatal(err)
			}
			if s := removed.Sharing; len(removed.Browsers) != 1 || len(s.Reviews) != 1 || s.Reviews[0] != review || len(s.AlwaysLetIn) != 1 || len(told.Reviews) != 1 {
				t.Errorf("removed %+v, told %+v; want the browser, the review and the one always let in", removed, told)
			}
			expectEnded(t, c)
			f.expectRefused(t, d)
		})
	}
}

// The store's own deletions tell whose connections to close.
func TestCloseGuestsClosesTheirConnectionsAlone(t *testing.T) {
	f := newGuestFixture(t)
	review := channeltest.Review(t, f.st)
	d, other := channeltest.Guest(t, f.st, review), channeltest.Guest(t, f.st, review)
	c, stays := f.enter(t, d), f.enter(t, other)
	f.reg.CloseGuests(nil)
	expectOpen(t, c)
	f.reg.CloseGuests([][]byte{d.Key()})
	expectEnded(t, c)
	expectOpen(t, stays)
}

// In a transaction that ends the guests, their connections stay until it commits, and if it doesn't.
func TestGuestsConnectionsCloseOnlyOnceTheirEndCommits(t *testing.T) {
	ctx := context.Background()
	f := newGuestFixture(t)
	review := channeltest.Review(t, f.st)
	c := f.enter(t, channeltest.Guest(t, f.st, review))
	gc := <-f.guests
	undone := errors.New("undone")
	for _, result := range []error{undone, nil} {
		err := f.st.Tx(ctx, func(ctx context.Context) error {
			if ended, err := f.reg.EndShare(ctx, review); err != nil || !ended {
				t.Errorf("EndShare = %v, %v; want it ended", ended, err)
			}
			select {
			case <-gc.Done():
				t.Error("the connection closed before the commit")
			default:
			}
			return result
		})
		if !errors.Is(err, result) {
			t.Fatal(err)
		}
		if result != nil {
			expectOpen(t, c)
		}
	}
	expectEnded(t, c)
}

// A connection whose key was looked up before its guest ended doesn't register after.
func TestAGuestEndedWhileConnectingDoesNotRegister(t *testing.T) {
	ctx := context.Background()
	for name, end := range map[string]func(f *guestFixture, d channeltest.Browser, review string) (bool, error){
		"its share": func(f *guestFixture, _ channeltest.Browser, review string) (bool, error) {
			return f.reg.EndShare(ctx, review)
		},
		"the guest": func(f *guestFixture, d channeltest.Browser, review string) (bool, error) {
			return f.reg.EndGuest(ctx, d.Key(), review)
		},
		"the guest, everywhere": func(f *guestFixture, d channeltest.Browser, _ string) (bool, error) {
			return f.reg.EndGuest(ctx, d.Key(), "")
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newGuestFixture(t)
			review := channeltest.Review(t, f.st)
			d, other := channeltest.Guest(t, f.st, review), channeltest.Guest(t, f.st, channeltest.Review(t, f.st))
			c, err := f.handshake(t, d)
			if err != nil {
				t.Fatal(err)
			}
			unaffected, err := f.handshake(t, other)
			if err != nil {
				t.Fatal(err)
			}
			if ended, err := end(f, d, review); err != nil || !ended {
				t.Fatalf("ended %v, %v", ended, err)
			}
			send(t, c.Session, "hello")
			if err := expectEnded(t, c); !errors.Is(err, ErrNotPaired) {
				t.Errorf("Serve = %v, want ErrNotPaired", err)
			}
			if len(f.guests) != 0 {
				t.Error("the guests' handler got its message")
			}
			// One still in, in another share, checks again too, and registers.
			expectOpen(t, unaffected)
		})
	}
}

// Paired between its handshake and its first message, a guest whose guests ended registers as paired.
func TestAGuestPairedWhileConnectingRegistersAsPaired(t *testing.T) {
	f := newGuestFixture(t)
	d := channeltest.Guest(t, f.st, channeltest.Review(t, f.st))
	c, err := f.handshake(t, d)
	if err != nil {
		t.Fatal(err)
	}
	paired := d.Pair(t, f.st)
	if _, err := f.reg.EndGuest(context.Background(), d.Key(), ""); err != nil {
		t.Fatal(err)
	}
	send(t, c.Session, "hello")
	if r := f.next(t); r.text != "hello" || r.conn.Browser().ID != paired.ID {
		t.Errorf("the owner's handler got %q from %s, want hello from %s", r.text, r.conn.Browser().ID, paired.ID)
	}
}

// Sent again once one of the two shares the browser is in ended, a command of the other isn't handled twice.
func TestEndingOneShareKeepsTheRecordOfTheOthersCommands(t *testing.T) {
	ctx := context.Background()
	f := newGuestFixture(t)
	a, b := channeltest.Review(t, f.st), channeltest.Review(t, f.st)
	d := channeltest.Guest(t, f.st, a)
	d.Ask(t, f.st, b, store.GuestIn)
	c := f.enter(t, d)
	deliver(t, c, "d1", "a command")
	if _, err := f.reg.EndShare(ctx, a); err != nil {
		t.Fatal(err)
	}
	expectEnded(t, c)
	c = f.enter(t, d)
	for len(f.guests) > 0 {
		<-f.guests
	}
	if deliver(t, c, "d1", "a command").GetReply() == nil || len(f.guests) != 0 {
		t.Error("the command sent again was handled again")
	}
	if _, err := f.reg.EndShare(ctx, b); err != nil {
		t.Fatal(err)
	}
	if handled, err := f.st.GuestDeliveryHandled(ctx, d.Key(), "d1"); err != nil || handled {
		t.Errorf("handled = %v, %v once it is no share's guest; want no record", handled, err)
	}
}

func TestEndingGuestsOfAClosedRegistryFails(t *testing.T) {
	r := New(nil)
	if _, err := r.EndShare(context.Background(), "r"); !errors.Is(err, ErrNotOpen) {
		t.Errorf("EndShare = %v, want ErrNotOpen", err)
	}
	if _, err := r.EndGuest(context.Background(), []byte("k"), ""); !errors.Is(err, ErrNotOpen) {
		t.Errorf("EndGuest = %v, want ErrNotOpen", err)
	}
}
