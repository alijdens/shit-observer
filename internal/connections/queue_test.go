package connections

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"google.golang.org/protobuf/types/known/anypb"
	"google.golang.org/protobuf/types/known/wrapperspb"
)

func message(t *testing.T, text string, size int) outbound {
	t.Helper()
	a, err := anypb.New(wrapperspb.String(text))
	if err != nil {
		t.Fatal(err)
	}
	return outbound{a, size}
}

// alone returns a queue with a budget of its own.
func alone() *queue {
	return newQueue(&budget{limit: maxBrowserQueuedBytes})
}

func TestQueueHoldsAtMostItsBounds(t *testing.T) {
	t.Run("messages", func(t *testing.T) {
		q := alone()
		for i := range maxQueued {
			if !q.tryPush(message(t, fmt.Sprint(i), 1)) {
				t.Fatalf("message %d didn't fit", i)
			}
		}
		if q.tryPush(message(t, "past", 1)) {
			t.Errorf("message %d fit", maxQueued)
		}
	})
	t.Run("bytes", func(t *testing.T) {
		q := alone()
		if !q.tryPush(message(t, "half", maxQueuedBytes/2)) || !q.tryPush(message(t, "other half", maxQueuedBytes/2)) {
			t.Fatalf("%d bytes didn't fit", maxQueuedBytes)
		}
		if q.tryPush(message(t, "past", 1)) {
			t.Errorf("a byte past %d fit", maxQueuedBytes)
		}
	})
	t.Run("one message too large", func(t *testing.T) {
		q := alone()
		big := message(t, "big", maxQueuedBytes+1)
		if q.tryPush(big) {
			t.Error("a message larger than the queue fit")
		}
		if err := q.push(context.Background(), nil, big); !errors.Is(err, ErrTooLarge) {
			t.Errorf("push of a message larger than the queue = %v, want ErrTooLarge", err)
		}
	})
}

// full returns a queue with no room left, holding messages "0", "1", ...
func full(t *testing.T) *queue {
	t.Helper()
	q := alone()
	for i := range maxQueued {
		if !q.tryPush(message(t, fmt.Sprint(i), 1)) {
			t.Fatalf("message %d didn't fit", i)
		}
	}
	return q
}

func pushing(q *queue, ctx context.Context, closed <-chan struct{}, o outbound) <-chan error {
	done := make(chan error, 1)
	go func() { done <- q.push(ctx, closed, o) }()
	return done
}

func waitFor(t *testing.T, done <-chan error) error {
	t.Helper()
	select {
	case err := <-done:
		return err
	case <-time.After(waitTimeout):
		t.Fatal("push is still waiting")
		return nil
	}
}

func TestQueuePushWaitsForRoomAndKeepsTheOrder(t *testing.T) {
	q := full(t)
	done := pushing(q, context.Background(), nil, message(t, "last", 1))
	select {
	case err := <-done:
		t.Fatalf("push into a full queue returned %v", err)
	default:
	}
	closed := make(chan struct{})
	for i := range maxQueued + 1 {
		o, ok := q.next(closed)
		if !ok {
			t.Fatal("next found nothing")
		}
		want := fmt.Sprint(i)
		if i == maxQueued {
			want = "last"
		}
		var v wrapperspb.StringValue
		if err := o.m.UnmarshalTo(&v); err != nil {
			t.Fatal(err)
		}
		if v.GetValue() != want {
			t.Fatalf("message %d is %q, want %q", i, v.GetValue(), want)
		}
		q.sent()
		if i == 0 {
			if err := waitFor(t, done); err != nil {
				t.Fatal(err)
			}
		}
	}
	close(closed)
	if _, ok := q.next(closed); ok {
		t.Error("next returned a message from an empty queue")
	}
}

func TestQueuePushStopsWaiting(t *testing.T) {
	t.Run("once the connection closes", func(t *testing.T) {
		closed := make(chan struct{})
		done := pushing(full(t), context.Background(), closed, message(t, "last", 1))
		close(closed)
		if err := waitFor(t, done); !errors.Is(err, ErrClosed) {
			t.Errorf("push = %v, want ErrClosed", err)
		}
	})
	t.Run("once ctx ends", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		done := pushing(full(t), ctx, nil, message(t, "last", 1))
		cancel()
		if err := waitFor(t, done); !errors.Is(err, context.Canceled) {
			t.Errorf("push = %v, want context.Canceled", err)
		}
	})
}

func TestQueuesShareTheirBudget(t *testing.T) {
	b := &budget{limit: 10}
	q1, q2 := newQueue(b), newQueue(b)
	if !q1.tryPush(message(t, "six", 6)) {
		t.Fatal("6 of 10 bytes didn't fit")
	}
	if q2.tryPush(message(t, "five", 5)) {
		t.Error("5 bytes fit in another queue of the budget with 6 of 10 taken")
	}
	if !q2.tryPush(message(t, "four", 4)) {
		t.Fatal("the budget's last 4 bytes didn't fit")
	}
	// push doesn't wait for a budget the queue itself has room for.
	if err := q1.push(context.Background(), nil, message(t, "one", 1)); !errors.Is(err, ErrOverBudget) {
		t.Errorf("push past the budget = %v, want ErrOverBudget", err)
	}
	if got := b.bytes.Load(); got != 10 {
		t.Errorf("the budget counts %d bytes, want 10", got)
	}
}

func TestQueuedBytesLeaveTheBudget(t *testing.T) {
	t.Run("as they are sent", func(t *testing.T) {
		b := &budget{limit: 10}
		q := newQueue(b)
		q.tryPush(message(t, "six", 6))
		q.tryPush(message(t, "four", 4))
		if _, ok := q.next(nil); !ok {
			t.Fatal("next found nothing")
		}
		q.sent()
		if got := b.bytes.Load(); got != 4 {
			t.Errorf("the budget counts %d bytes once 6 of 10 were sent, want 4", got)
		}
	})
	t.Run("when the queue closes", func(t *testing.T) {
		b := &budget{limit: 10}
		q, other := newQueue(b), newQueue(b)
		other.tryPush(message(t, "three", 3))
		q.tryPush(message(t, "six", 6))
		q.tryPush(message(t, "one", 1))
		if _, ok := q.next(nil); !ok {
			t.Fatal("next found nothing")
		}
		q.close()
		// The writer sending the message next returned when the queue closed.
		q.sent()
		if got := b.bytes.Load(); got != 3 {
			t.Errorf("the budget counts %d bytes once a queue holding 7 closed, want the other's 3", got)
		}
		if q.tryPush(message(t, "after", 1)) {
			t.Error("a closed queue took a message")
		}
		if err := q.push(context.Background(), nil, message(t, "after", 1)); !errors.Is(err, ErrClosed) {
			t.Errorf("push on a closed queue = %v, want ErrClosed", err)
		}
		if got := b.bytes.Load(); got != 3 {
			t.Errorf("the budget counts %d bytes after pushes on a closed queue, want 3", got)
		}
	})
}
