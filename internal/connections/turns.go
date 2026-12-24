package connections

import (
	"context"
	"sync"
	"time"
)

// turns paces the deliveries of one paired browser. Its state outlives the browser's connections, and
// goes when the browser is removed.
type turns struct {
	mu sync.Mutex
	// full is when the browser has its whole burst again, counting the turns taken.
	full time.Time
}

// take reserves the next turn at now and returns how long until it comes.
func (t *turns) take(now time.Time, every time.Duration, burst int) time.Duration {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.full.Before(now) {
		t.full = now
	}
	t.full = t.full.Add(every)
	return max(0, t.full.Sub(now)-time.Duration(burst)*every)
}

// giveBack returns a turn take reserved that wasn't used.
func (t *turns) giveBack(every time.Duration) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.full = t.full.Add(-every)
}

// waitTurn waits for c's browser's next turn to handle a delivery, and fails when c closes, which its
// browser's removal does, or ctx ends first.
func (c *Conn) waitTurn(ctx context.Context) error {
	every := time.Second / commandRate
	wait := c.turns.take(time.Now(), every, commandBurst)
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
		c.turns.giveBack(every)
	}
	return err
}
