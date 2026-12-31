package connections

import (
	"context"
	"sync"
	"time"
)

// rate is how often turns come: one every so long, after a burst of them at once.
type rate struct {
	every time.Duration
	burst int
}

var browserCommands = rate{time.Second / commandRate, commandBurst}

// turns paces what shares it, such as the deliveries of one paired browser: its state outlives the browser's
// connections, and goes when the browser is removed.
type turns struct {
	mu sync.Mutex
	// full is when the whole burst is there again, counting the turns taken.
	full time.Time
}

// take reserves the next turn at now and returns how long until it comes.
func (t *turns) take(now time.Time, at rate) time.Duration {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.full.Before(now) {
		t.full = now
	}
	t.full = t.full.Add(at.every)
	return max(0, t.full.Sub(now)-time.Duration(at.burst)*at.every)
}

// giveBack returns a turn take reserved that wasn't used.
func (t *turns) giveBack(at rate) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.full = t.full.Add(-at.every)
}

// idle reports whether t has its whole burst at now, as new ones do.
func (t *turns) idle(now time.Time) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	return !t.full.After(now)
}

// browserTurn waits for the next turn of c's paired browser to have a delivery handled, as await does.
func (c *link) browserTurn(ctx context.Context) error {
	wait := c.turns.take(time.Now(), browserCommands)
	return c.await(ctx, wait, func() { c.turns.giveBack(browserCommands) })
}

// await waits until the turn that comes in wait, and fails, giving it back, when c closes, which its peer's
// removal does, or ctx ends first.
func (c *link) await(ctx context.Context, wait time.Duration, giveBack func()) error {
	if wait <= 0 {
		return nil
	}
	timer := time.NewTimer(wait)
	defer timer.Stop()
	select {
	case <-timer.C:
	case <-c.done:
	case <-ctx.Done():
	}
	// A turn that came as the wait was given up isn't taken either.
	err := ctx.Err()
	select {
	case <-c.done:
		err = ErrClosed
	default:
	}
	if err != nil {
		giveBack()
	}
	return err
}
