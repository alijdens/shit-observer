package update

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
	"time"
)

// waitTimeout only guards against a test hanging: every wait ends on an event.
const waitTimeout = 10 * time.Second

// fakeChannel answers the checker's requests with the queued answers, and counts them.
type fakeChannel struct {
	answers []error
	calls   int
}

func (f *fakeChannel) latest(context.Context) (Version, error) {
	err := f.answers[f.calls]
	f.calls++
	if err != nil {
		return Version{}, err
	}
	return Parse("0.8.0")
}

// clockedChecker is a checker of 0.7.2 on the file at path whose clock the test sets, and whose waits it
// receives and ends.
type clockedChecker struct {
	*Checker
	now   time.Time
	waits chan time.Duration
	fire  chan time.Time
}

func newClockedChecker(t *testing.T, path string, now time.Time, ch *fakeChannel) *clockedChecker {
	t.Helper()
	running, err := Parse("0.7.2")
	if err != nil {
		t.Fatal(err)
	}
	c := &clockedChecker{Checker: NewChecker(path, running, ch.latest), now: now, waits: make(chan time.Duration), fire: make(chan time.Time)}
	c.Checker.now = func() time.Time { return c.now }
	c.Checker.after = func(d time.Duration) <-chan time.Time {
		c.waits <- d
		return c.fire
	}
	return c
}

// run runs the checker until the test ends.
func (c *clockedChecker) run(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		c.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
}

// waited fails the test unless the checker waits want next.
func (c *clockedChecker) waited(t *testing.T, want time.Duration) {
	t.Helper()
	select {
	case d := <-c.waits:
		if d != want {
			t.Errorf("the checker waits %s, want %s", d, want)
		}
	case <-time.After(waitTimeout):
		t.Fatal("the checker doesn't wait")
	}
}

// The daemon asks at its start, then once a day, and a restart within the day doesn't ask again.
func TestCheckIntervalAcrossRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "update.json")
	start := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	ch := &fakeChannel{answers: []error{nil, nil}}
	first := newClockedChecker(t, path, start, ch)
	first.run(t)
	first.waited(t, Interval)
	if ch.calls != 1 {
		t.Fatalf("the channel was asked %d times at the start, want once", ch.calls)
	}
	s := first.Status()
	if s.Latest == nil || s.Latest.String() != "0.8.0" || !s.Newer || !s.Breaking || !s.Checked.Equal(start) {
		t.Errorf("Status = %+v, want 0.8.0, newer and breaking, checked at the start", s)
	}

	restarted := newClockedChecker(t, path, start.Add(time.Hour), ch)
	if s := restarted.Status(); s.Latest == nil || !s.Newer || !s.Checked.Equal(start) {
		t.Errorf("Status after a restart = %+v, want what the first checker learnt", s)
	}
	restarted.run(t)
	restarted.waited(t, Interval-time.Hour)
	if ch.calls != 1 {
		t.Errorf("the channel was asked %d times, want once: the restart is within the day", ch.calls)
	}
	restarted.now = start.Add(Interval)
	restarted.fire <- restarted.now
	restarted.waited(t, Interval)
	if ch.calls != 2 {
		t.Errorf("the channel was asked %d times, want twice once the day passed", ch.calls)
	}
}

// A failed check keeps what an earlier one learnt, and is tried again a day later, not before.
func TestFailedCheck(t *testing.T) {
	path := filepath.Join(t.TempDir(), "update.json")
	start := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	ch := &fakeChannel{answers: []error{nil, errors.New("can't download"), nil}}
	c := newClockedChecker(t, path, start, ch)
	c.run(t)
	c.waited(t, Interval)

	c.now = start.Add(Interval)
	c.fire <- c.now
	c.waited(t, Interval)
	if ch.calls != 2 {
		t.Fatalf("the channel was asked %d times, want twice", ch.calls)
	}
	if s := c.Status(); s.Latest == nil || s.Latest.String() != "0.8.0" || !s.Checked.Equal(c.now) {
		t.Errorf("Status after a failed check = %+v, want 0.8.0 still, checked when it failed", s)
	}

	c.now = start.Add(2 * Interval)
	c.fire <- c.now
	c.waited(t, Interval)
	if ch.calls != 3 {
		t.Errorf("the channel was asked %d times, want three: the failed check is tried again a day later", ch.calls)
	}
}

// A checker with no version newer than the running one tells the owner nothing, and one with a newer
// version tells them once a day, a restart included.
func TestTellOwner(t *testing.T) {
	path := filepath.Join(t.TempDir(), "update.json")
	start := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	c := newClockedChecker(t, path, start, &fakeChannel{answers: []error{nil}})
	if _, tell := c.TellOwner(); tell {
		t.Error("TellOwner before any check = true, want false")
	}
	c.run(t)
	c.waited(t, Interval)

	if s, tell := c.TellOwner(); !tell || s.Latest == nil || s.Latest.String() != "0.8.0" {
		t.Errorf("TellOwner = %+v, %v; want 0.8.0, true", s, tell)
	}
	c.now = start.Add(Interval - time.Minute)
	if _, tell := c.TellOwner(); tell {
		t.Error("TellOwner again within the day = true, want false")
	}
	restarted := newClockedChecker(t, path, c.now, &fakeChannel{})
	if _, tell := restarted.TellOwner(); tell {
		t.Error("TellOwner after a restart within the day = true, want false")
	}
	restarted.now = start.Add(Interval)
	if _, tell := restarted.TellOwner(); !tell {
		t.Error("TellOwner a day later = false, want true")
	}
}
