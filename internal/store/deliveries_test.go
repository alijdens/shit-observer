package store

import (
	"context"
	"errors"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

var (
	deviceA = []byte("device A")
	deviceB = []byte("device B")
)

func threadTexts(t *testing.T, s *Store, handle string) []string {
	t.Helper()
	ths, err := s.Threads(context.Background(), handle, SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, th := range ths {
		out = append(out, th.Comments[0].Text)
	}
	return out
}

// handleAsThread handles a delivery by starting a thread with text on the review.
func handleAsThread(t *testing.T, s *Store, sender []byte, id, handle, text string) bool {
	t.Helper()
	_, ran, err := s.HandleDelivery(context.Background(), sender, id, func(ctx context.Context) ([]byte, error) {
		_, err := s.CreateThread(ctx, handle, SharedDoc, Anchor{Version: 1, Start: 0, End: 1, Quote: "x"}, Owner, text)
		return nil, err
	})
	if err != nil {
		t.Fatal(err)
	}
	return ran
}

func TestHandleDeliveryReturnsTheFirstReplyOnEveryResend(t *testing.T) {
	s, _ := newStore(t)
	for i, want := range []struct {
		reply string
		ran   bool
	}{{"first", true}, {"first", false}} {
		reply, ran, err := s.HandleDelivery(context.Background(), deviceA, "1", func(context.Context) ([]byte, error) {
			return []byte([]string{"first", "second"}[i]), nil
		})
		if err != nil {
			t.Fatal(err)
		}
		if string(reply) != want.reply || ran != want.ran {
			t.Errorf("handling %d: reply %q, ran %v; want %q, %v", i, reply, ran, want.reply, want.ran)
		}
	}
	reply, ran, err := s.HandleDelivery(context.Background(), deviceB, "2", func(context.Context) ([]byte, error) { return nil, nil })
	if err != nil || reply != nil || !ran {
		t.Errorf("a delivery answered with nothing: reply %q, ran %v, %v; want none, true", reply, ran, err)
	}
	if reply, _, _ := s.HandleDelivery(context.Background(), deviceB, "2", nil); reply != nil {
		t.Errorf("its resend got reply %q, want none", reply)
	}
}

func TestHandleDeliveryRunsOncePerSenderAndID(t *testing.T) {
	s, _ := newStore(t)
	r := createReview(t, s)
	if !handleAsThread(t, s, deviceA, "1", r.Handle, "first") {
		t.Fatal("a new delivery didn't run")
	}
	if handleAsThread(t, s, deviceA, "1", r.Handle, "again") {
		t.Error("a handled delivery ran again")
	}
	if !handleAsThread(t, s, deviceB, "1", r.Handle, "other sender") {
		t.Error("another sender's delivery with the same id didn't run")
	}
	if got, want := threadTexts(t, s, r.Handle), []string{"first", "other sender"}; !slices.Equal(got, want) {
		t.Errorf("threads %q, want %q", got, want)
	}
}

func TestHandleDeliveryCommitsWithItsHandler(t *testing.T) {
	s, _ := newStore(t)
	r := createReview(t, s)
	fail := errors.New("handler failed")
	committed := false
	_, _, err := s.HandleDelivery(context.Background(), deviceA, "1", func(ctx context.Context) ([]byte, error) {
		if _, err := s.CreateThread(ctx, r.Handle, SharedDoc, Anchor{Version: 1, Start: 0, End: 1, Quote: "x"}, Owner, "lost"); err != nil {
			return nil, err
		}
		s.OnCommit(ctx, func() { committed = true })
		return []byte("reply"), fail
	})
	if !errors.Is(err, fail) {
		t.Fatalf("HandleDelivery returned %v, want the handler's error", err)
	}
	if got := threadTexts(t, s, r.Handle); len(got) != 0 {
		t.Errorf("a failed handler's writes were kept: %q", got)
	}
	if committed {
		t.Error("OnCommit ran for a transaction that rolled back")
	}
	if !handleAsThread(t, s, deviceA, "1", r.Handle, "kept") {
		t.Error("a delivery whose handler failed was recorded as handled")
	}
}

func TestHandleDeliveryUndoesAStoreCallThatFailed(t *testing.T) {
	s, clock := newStore(t)
	r := createReview(t, s)
	clock.Advance(time.Hour)
	_, _, err := s.HandleDelivery(context.Background(), deviceA, "1", func(ctx context.Context) ([]byte, error) {
		// Records the review as used, then fails: no such thread.
		if _, err := s.AddComment(ctx, r.Handle, 999, Owner, "x"); !errors.Is(err, ErrNotFound) {
			t.Errorf("AddComment to a missing thread: %v", err)
		}
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	got, err := s.Review(context.Background(), r.Handle)
	if err != nil {
		t.Fatal(err)
	}
	if !got.LastUsedAt.Equal(r.LastUsedAt) {
		t.Errorf("the failed call's write was kept: last used %v, want %v", got.LastUsedAt, r.LastUsedAt)
	}
}

func TestOnCommitRunsAfterTheHandlersTransaction(t *testing.T) {
	s, _ := newStore(t)
	var order []string
	_, _, err := s.HandleDelivery(context.Background(), deviceA, "1", func(ctx context.Context) ([]byte, error) {
		s.OnCommit(ctx, func() { order = append(order, "on commit") })
		order = append(order, "handler")
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	s.OnCommit(context.Background(), func() { order = append(order, "outside") })
	if want := []string{"handler", "on commit", "outside"}; !slices.Equal(order, want) {
		t.Errorf("ran %q, want %q", order, want)
	}
}

func TestOnCommitDropsWhatARolledBackSavepointQueued(t *testing.T) {
	s, _ := newStore(t)
	var ran []string
	err := s.Tx(context.Background(), func(ctx context.Context) error {
		s.OnCommit(ctx, func() { ran = append(ran, "before") })
		undone := s.Tx(ctx, func(ctx context.Context) error {
			s.OnCommit(ctx, func() { ran = append(ran, "undone") })
			return errors.New("undo")
		})
		if undone == nil {
			t.Error("the savepoint's error was lost")
		}
		return s.Tx(ctx, func(ctx context.Context) error {
			s.OnCommit(ctx, func() { ran = append(ran, "kept") })
			return nil
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"before", "kept"}; !slices.Equal(ran, want) {
		t.Errorf("ran %q, want %q", ran, want)
	}
}

// The lock every commit takes is held while a transaction's OnCommit functions run.
func TestOnCommitHoldsTheNextCommit(t *testing.T) {
	s, _ := newStore(t)
	held := false
	err := s.Tx(context.Background(), func(ctx context.Context) error {
		s.OnCommit(ctx, func() {
			if held = !s.committing.TryLock(); !held {
				s.committing.Unlock()
			}
		})
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if !held {
		t.Error("a commit could run before the previous transaction's OnCommit functions returned")
	}
}

func outboundIDs(t *testing.T, s *Store, device []byte, after int64) ([]string, []OutboundDelivery) {
	t.Helper()
	ds, err := s.OutboundDeliveries(context.Background(), device, after)
	if err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, d := range ds {
		ids = append(ids, d.ID)
	}
	return ids, ds
}

func TestOutboundDeliveriesWaitForTheirDevicesAck(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	for _, d := range []struct {
		device []byte
		id     string
	}{{deviceA, "a1"}, {deviceB, "b1"}, {deviceA, "a2"}, {deviceA, "a3"}} {
		if err := s.AddOutboundDelivery(ctx, d.device, d.id, []byte(d.id)); err != nil {
			t.Fatal(err)
		}
	}
	ids, ds := outboundIDs(t, s, deviceA, 0)
	if want := []string{"a1", "a2", "a3"}; !slices.Equal(ids, want) {
		t.Fatalf("device A's deliveries %q, want %q", ids, want)
	}
	if string(ds[1].Message) != "a2" {
		t.Errorf("message %q, want a2", ds[1].Message)
	}
	if ids, _ := outboundIDs(t, s, deviceA, ds[0].Seq); !slices.Equal(ids, []string{"a2", "a3"}) {
		t.Errorf("after the first: %q", ids)
	}

	if err := s.AckOutboundDelivery(ctx, deviceB, "a2"); err != nil {
		t.Fatal(err)
	}
	if err := s.AckOutboundDelivery(ctx, deviceA, "a2"); err != nil {
		t.Fatal(err)
	}
	if ids, _ := outboundIDs(t, s, deviceA, 0); !slices.Equal(ids, []string{"a1", "a3"}) {
		t.Errorf("after device A's ack of a2: %q", ids)
	}
	if err := s.AckOutboundDelivery(ctx, deviceA, "b1"); err != nil {
		t.Fatal(err)
	}
	if ids, _ := outboundIDs(t, s, deviceB, 0); !slices.Equal(ids, []string{"b1"}) {
		t.Errorf("device A's ack removed device B's delivery: %q", ids)
	}
}

func TestOutboundDeliveriesAfterTheNewestWasAcknowledgedComeAfterIt(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	if err := s.AddOutboundDelivery(ctx, deviceA, "a1", []byte("a1")); err != nil {
		t.Fatal(err)
	}
	_, ds := outboundIDs(t, s, deviceA, 0)
	if err := s.AckOutboundDelivery(ctx, deviceA, "a1"); err != nil {
		t.Fatal(err)
	}
	if err := s.AddOutboundDelivery(ctx, deviceA, "a2", []byte("a2")); err != nil {
		t.Fatal(err)
	}
	if ids, _ := outboundIDs(t, s, deviceA, ds[0].Seq); !slices.Equal(ids, []string{"a2"}) {
		t.Errorf("after the acknowledged a1: %q, want a2", ids)
	}
}

func TestDeleteOldOutboundDeliveries(t *testing.T) {
	ctx := context.Background()
	s, clock := newStore(t)
	if err := s.AddOutboundDelivery(ctx, deviceA, "old", []byte("old")); err != nil {
		t.Fatal(err)
	}
	clock.Advance(HandledDeliveryLifetime)
	if err := s.AddOutboundDelivery(ctx, deviceA, "recent", []byte("recent")); err != nil {
		t.Fatal(err)
	}
	clock.Advance(time.Millisecond)
	n, err := s.DeleteOldOutboundDeliveries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Errorf("deleted %d, want 1", n)
	}
	if ids, _ := outboundIDs(t, s, deviceA, 0); !slices.Equal(ids, []string{"recent"}) {
		t.Errorf("kept %q, want recent", ids)
	}
}

func TestDeleteOldHandledDeliveries(t *testing.T) {
	s, clock := newStore(t)
	r := createReview(t, s)
	handleAsThread(t, s, deviceA, "old", r.Handle, "old")
	clock.Advance(HandledDeliveryLifetime)
	handleAsThread(t, s, deviceA, "recent", r.Handle, "recent")
	clock.Advance(time.Millisecond)
	n, err := s.DeleteOldHandledDeliveries(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Errorf("deleted %d, want 1", n)
	}
	if !handleAsThread(t, s, deviceA, "old", r.Handle, "old again") {
		t.Error("an old handled delivery was kept")
	}
	if handleAsThread(t, s, deviceA, "recent", r.Handle, "recent again") {
		t.Error("a recent handled delivery was forgotten")
	}
}

// handleReplying handles a delivery whose reply is its id, and returns the reply and whether it ran.
func handleReplying(t *testing.T, s *Store, sender []byte, id string) (string, bool) {
	t.Helper()
	reply, ran, err := s.HandleDelivery(context.Background(), sender, id, func(context.Context) ([]byte, error) { return []byte(id), nil })
	if err != nil {
		t.Fatal(err)
	}
	return string(reply), ran
}

func TestOnlyASendersLatestHandledDeliveriesAreRemembered(t *testing.T) {
	ctx := context.Background()
	clock := newClock()
	s, err := Open(ctx, filepath.Join(t.TempDir(), "shit.db"), WithClock(clock.Now), WithKeptHandledDeliveries(3))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	for _, id := range []string{"b1", "b2", "b3"} {
		handleReplying(t, s, deviceB, id)
		clock.Advance(time.Millisecond)
	}
	// The clock set back: latest is the order they were handled in, whatever the time says.
	for _, id := range []string{"a1", "a2", "a3", "a4", "a5"} {
		handleReplying(t, s, deviceA, id)
		clock.Advance(-time.Millisecond)
	}

	n, err := s.DeleteOldHandledDeliveries(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Errorf("deleted %d, want 2", n)
	}
	for _, d := range []struct {
		sender []byte
		id     string
	}{{deviceA, "a3"}, {deviceA, "a4"}, {deviceA, "a5"}, {deviceB, "b1"}, {deviceB, "b2"}, {deviceB, "b3"}} {
		if reply, ran := handleReplying(t, s, d.sender, d.id); ran || reply != d.id {
			t.Errorf("%s: ran %v with reply %q, want acknowledged with its first reply", d.id, ran, reply)
		}
	}
	for _, id := range []string{"a1", "a2"} {
		if _, ran := handleReplying(t, s, deviceA, id); !ran {
			t.Errorf("%s was remembered past the latest 3", id)
		}
	}
}

func TestARemovedBrowsersHandledDeliveriesAreKept(t *testing.T) {
	ctx := context.Background()
	s, _ := newStore(t)
	key := newBrowserKey(t)
	b := pairBrowser(t, s, key, "A")
	handleReplying(t, s, key, "1")
	if _, err := s.RemovePairedBrowser(ctx, b.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DeleteOldHandledDeliveries(ctx); err != nil {
		t.Fatal(err)
	}
	pairBrowser(t, s, key, "A again")
	if reply, ran := handleReplying(t, s, key, "1"); ran || reply != "1" {
		t.Errorf("resent after pairing again: ran %v with reply %q, want acknowledged with its first reply", ran, reply)
	}
}
