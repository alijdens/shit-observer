package connections

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"

	"google.golang.org/protobuf/types/known/anypb"
)

// A connection's queue holds at most this many messages, or bytes of them encoded. maxQueuedBytes is the
// largest message the relay passes from an instance, so one snapshot always fits.
// The queues of one paired browser's connections hold at
// most maxBrowserQueuedBytes together, so opening more connections doesn't let a browser hold more.
const (
	maxQueued             = 256
	maxQueuedBytes        = 16 << 20
	maxBrowserQueuedBytes = 32 << 20
)

var (
	// ErrClosed means the connection closed before a message could be queued on it.
	ErrClosed = errors.New("connection closed")
	// ErrTooLarge means a message is larger than a connection's queue holds.
	ErrTooLarge = fmt.Errorf("message larger than the %d bytes a connection queues", maxQueuedBytes)
	// ErrOverBudget means a message would take the queues of its browser's connections past what they
	// hold together.
	ErrOverBudget = errors.New("message past the bytes a browser's connections queue together")
)

// budget counts the bytes queued on one paired browser's connections, which share it.
type budget struct {
	limit int64
	bytes atomic.Int64
	// conns counts the registered connections sharing it; guarded by Registry.mu.
	conns int
}

// take counts n more bytes, unless that would pass the limit, and reports whether it did.
func (b *budget) take(n int) bool {
	for {
		cur := b.bytes.Load()
		if cur+int64(n) > b.limit {
			return false
		}
		if b.bytes.CompareAndSwap(cur, cur+int64(n)) {
			return true
		}
	}
}

// give stops counting n bytes.
func (b *budget) give(n int) {
	b.bytes.Add(-int64(n))
}

// outbound is a message waiting in a queue, with its encoded size.
type outbound struct {
	m    *anypb.Any
	size int
}

// queue holds what the instance sends on a connection, which the connection's one writer sends in order.
type queue struct {
	// budget counts what the queue holds, with the queues of the browser's other connections.
	budget *budget
	mu     sync.Mutex
	items  []outbound
	bytes  int
	// closed is set by close, which gave the queue's bytes back to the budget; nothing is queued after.
	closed bool
	// added wakes the writer once a message is queued.
	added chan struct{}
	// room is closed, and replaced, each time the writer sends a message, waking whoever waits for room.
	room chan struct{}
}

func newQueue(b *budget) *queue {
	return &queue{budget: b, added: make(chan struct{}, 1), room: make(chan struct{})}
}

// tryPush queues o if it fits now, in the queue and in the budget, and reports whether it did.
func (q *queue) tryPush(o outbound) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed || !q.fits(o) || !q.budget.take(o.size) {
		return false
	}
	q.add(o)
	return true
}

// push queues o once it fits in the queue, and fails when closed closes or ctx ends first. It fails with
// ErrOverBudget, without waiting, when o fits in the queue but not in the budget.
func (q *queue) push(ctx context.Context, closed <-chan struct{}, o outbound) error {
	if o.size > maxQueuedBytes {
		return ErrTooLarge
	}
	for {
		q.mu.Lock()
		if q.closed {
			q.mu.Unlock()
			return ErrClosed
		}
		if q.fits(o) {
			if !q.budget.take(o.size) {
				q.mu.Unlock()
				return ErrOverBudget
			}
			q.add(o)
			q.mu.Unlock()
			return nil
		}
		room := q.room
		q.mu.Unlock()
		select {
		case <-room:
		case <-closed:
			return ErrClosed
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// fits reports whether o fits in q now. q.mu is held.
func (q *queue) fits(o outbound) bool {
	return len(q.items) < maxQueued && q.bytes+o.size <= maxQueuedBytes
}

// add queues o. q.mu is held.
func (q *queue) add(o outbound) {
	q.items = append(q.items, o)
	q.bytes += o.size
	select {
	case q.added <- struct{}{}:
	default:
	}
}

// next returns the message to send next, which stays queued until sent, waiting for one until closed
// closes.
func (q *queue) next(closed <-chan struct{}) (outbound, bool) {
	for {
		q.mu.Lock()
		if len(q.items) > 0 {
			o := q.items[0]
			q.mu.Unlock()
			return o, true
		}
		q.mu.Unlock()
		select {
		case <-q.added:
		case <-closed:
			return outbound{}, false
		}
	}
}

// sent drops the message next returned, making room for others.
func (q *queue) sent() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	size := q.items[0].size
	q.bytes -= size
	q.budget.give(size)
	q.items[0] = outbound{}
	q.items = q.items[1:]
	close(q.room)
	q.room = make(chan struct{})
}

// close drops what the queue holds, giving its bytes back to the budget, and refuses what is pushed after.
func (q *queue) close() {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.closed {
		return
	}
	q.closed = true
	q.budget.give(q.bytes)
	q.items, q.bytes = nil, 0
}
