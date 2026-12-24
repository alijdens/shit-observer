package connections

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"google.golang.org/protobuf/types/known/wrapperspb"

	"github.com/alijdens/shit-observer/internal/channel/channeltest"
)

// The tests run in a bubble, whose clock moves only once every goroutine in it waits, so a delivery is
// handled at exactly the time its turn comes.

// rateFixture is a deliveryFixture that records when each text was handled, since the bubble started.
type rateFixture struct {
	*deliveryFixture
	start time.Time
	mu    sync.Mutex
	times map[string]time.Duration
}

func newRateFixture(t *testing.T) *rateFixture {
	t.Helper()
	f := &rateFixture{deliveryFixture: newDeliveryFixture(t), start: time.Now(), times: map[string]time.Duration{}}
	f.hook = func(_ context.Context, _ *Conn, text string) error {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.times[text] = time.Since(f.start)
		return nil
	}
	return f
}

// expectAt checks that text was handled at the given time since the bubble started.
func (f *rateFixture) expectAt(t *testing.T, text string, want time.Duration) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	got, ok := f.times[text]
	if !ok {
		t.Fatalf("%q wasn't handled", text)
	}
	if got != want {
		t.Errorf("%q handled at %v, want %v", text, got, want)
	}
}

// useBurst has c deliver as many texts as a burst holds, and returns them once handled.
func (f *rateFixture) useBurst(t *testing.T, c *device, prefix string) []string {
	t.Helper()
	texts := numbered(prefix, commandBurst)
	c.deliver(t, texts...)
	c.expectAcks(t, texts...)
	f.expectHandled(t, texts...)
	return texts
}

func numbered(prefix string, n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("%s%d", prefix, i)
	}
	return out
}

const every = time.Second / commandRate

func TestDeliveriesPastTheRateWaitTheirTurnInOrder(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newRateFixture(t)
		c := f.connect(t, f.pair(t))
		texts := numbered("d", 60)
		c.deliver(t, texts...)
		c.expectAcks(t, texts...)
		f.expectHandled(t, texts...)
		f.expectThreads(t, texts...)
		f.expectAt(t, texts[commandBurst-1], 0)
		f.expectAt(t, texts[commandBurst], every)
		f.expectAt(t, texts[59], (60-commandBurst)*every)
	})
}

func TestTheRateCountsAcrossABrowsersConnectionsAndReconnects(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newRateFixture(t)
		d := f.pair(t)
		c1, c2 := f.connect(t, d), f.connect(t, d)
		f.useBurst(t, c1, "b")
		c2.deliver(t, "other tab")
		f.expectHandled(t, "other tab")
		f.expectAt(t, "other tab", every)
		c1.drop(t)
		c2.drop(t)

		c := f.connect(t, d)
		c.deliver(t, "reconnected")
		f.expectHandled(t, "reconnected")
		f.expectAt(t, "reconnected", 2*every)
	})
}

func TestOtherBrowsersDontWait(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newRateFixture(t)
		c := f.connect(t, f.pair(t))
		f.useBurst(t, c, "b")
		c.deliver(t, "waits")
		other := f.connect(t, f.pair(t))
		other.deliver(t, "other browser")
		f.expectHandled(t, "other browser", "waits")
		f.expectAt(t, "other browser", 0)
	})
}

func TestAHandledDeliveryIsAcknowledgedWithoutWaiting(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newRateFixture(t)
		d := f.pair(t)
		c := f.connect(t, d)
		texts := f.useBurst(t, c, "b")
		c.drop(t)

		c = f.connect(t, d)
		c.deliver(t, texts...)
		c.expectAcks(t, texts...)
		if waited := time.Since(f.start); waited != 0 {
			t.Errorf("the resends were acknowledged after %v", waited)
		}
		c.deliver(t, "new")
		f.expectHandled(t, "new")
		f.expectAt(t, "new", every)
		f.expectThreads(t, append(texts, "new")...)
	})
}

func TestQueriesTakeNoTurnAndKeepTheirConnectionsOrder(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newRateFixture(t)
		c := f.connect(t, f.pair(t))
		f.useBurst(t, c, "b")
		c.send(t, wrapperspb.String("first query"))
		f.expectHandled(t, "first query")
		f.expectAt(t, "first query", 0)

		c.deliver(t, "command")
		c.send(t, wrapperspb.String("next query"))
		f.expectHandled(t, "command", "next query")
		f.expectAt(t, "command", every)
		f.expectAt(t, "next query", every)
	})
}

func TestAWaitingDeliveryIsNotHandledOnceItsBrowserIsRemoved(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newRateFixture(t)
		d := f.pair(t)
		c := f.connect(t, d)
		texts := f.useBurst(t, c, "b")
		c.deliver(t, "waiting")
		synctest.Wait()
		f.remove(t, d)
		c.ended(t)

		// Paired again, it starts with a whole burst.
		d.Pair(t, f.st)
		c = f.connect(t, d)
		again := f.useBurst(t, c, "again")
		f.expectAt(t, again[len(again)-1], 0)
		time.Sleep(time.Hour)
		f.expectThreads(t, append(texts, again...)...)
	})
}

func TestADeliveryThatStopsWaitingGivesItsTurnBack(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newRateFixture(t)
		d := f.pair(t)
		c := f.connect(t, d)
		f.useBurst(t, c, "b")
		c.deliver(t, "dropped")
		synctest.Wait()
		// As the instance closes a connection that fell behind on events.
		for _, conn := range f.reg.find(func(*Conn) bool { return true }) {
			conn.Close()
		}
		c.drop(t)

		c = f.connect(t, d)
		c.deliver(t, "dropped")
		f.expectHandled(t, "dropped")
		f.expectAt(t, "dropped", every)
	})
}

func TestAWaitingDeliveryIsNotHandledOnceTheDaemonStops(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		f := newRateFixture(t)
		c := f.connect(t, f.pair(t))
		texts := f.useBurst(t, c, "b")
		c.deliver(t, "waiting")
		synctest.Wait()
		f.restart(t)
		c.ended(t)
		if waited := time.Since(f.start); waited != 0 {
			t.Errorf("stopping waited %v for the delivery's turn", waited)
		}
		time.Sleep(time.Hour)
		f.expectThreads(t, texts...)
	})
}

func (f *rateFixture) remove(t *testing.T, d channeltest.Browser) {
	t.Helper()
	ctx := context.Background()
	b, err := f.st.PairedBrowser(ctx, d.Key())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.reg.RemoveBrowser(ctx, b.ID); err != nil {
		t.Fatal(err)
	}
}
