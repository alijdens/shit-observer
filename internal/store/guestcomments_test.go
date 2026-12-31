package store

import (
	"context"
	"errors"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"
)

var spec = Anchor{Version: 1, Start: 0, End: 6, Quote: "# Spec"}

func (f *sharesFixture) guestThread(t *testing.T, review string, g GuestRef, text string) Thread {
	t.Helper()
	th, err := f.CreateGuestThread(context.Background(), review, SharedDoc, spec, g, text)
	if err != nil {
		t.Fatal(err)
	}
	return th
}

// send sends a waiting comment to the review's agent.
func (f *sharesFixture) send(t *testing.T, review string, c Comment, by SentBy) {
	t.Helper()
	if sent, err := f.SendGuestComment(context.Background(), review, c.ID, by); err != nil || !sent {
		t.Fatalf("SendGuestComment = %v, %v; want it sent", sent, err)
	}
}

// A guest's comment outlives the guest, under the name it came with.
func TestAGuestsCommentReadsBack(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	review := f.shared(t)
	from := GuestRef{ID: f.guest(t, review, "a", GuestIn).ID, Name: "Ana B."}
	th := f.guestThread(t, review, from, "Why?")
	reply, err := f.AddGuestComment(ctx, review, th.ID, from, "And how?")
	if err != nil {
		t.Fatal(err)
	}
	f.clock.Advance(time.Minute)
	f.send(t, review, reply, SentByOwner)
	at := fromMS(ms(f.clock.Now()))
	// Sent again, it keeps when and how it was.
	f.clock.Advance(time.Minute)
	if sent, err := f.SendGuestComment(ctx, review, reply.ID, SentOnArrival); err != nil || sent {
		t.Errorf("SendGuestComment of one sent = %v, %v; want false", sent, err)
	}
	check := func(id string) {
		t.Helper()
		first, second := th.Comments[0], reply
		first.Guest.ID, second.Guest.ID = id, id
		second.SentAt, second.SentBy = at, SentByOwner
		got, err := f.Thread(ctx, review, th.ID)
		if want := []Comment{first, second}; err != nil || !reflect.DeepEqual(got.Comments, want) {
			t.Fatalf("comments = %+v, %v; want %+v", got.Comments, err, want)
		}
		if c := got.Comments; !c[0].Waiting() || c[1].Waiting() {
			t.Errorf("waiting = %v, %v; want the one not sent alone", c[0].Waiting(), c[1].Waiting())
		}
	}
	check(from.ID)
	if _, err := f.EndShare(ctx, review); err != nil {
		t.Fatal(err)
	}
	check("")
}

// The agent has a guest's comment once it is sent, however it was, and not before.
func TestAGuestsCommentIsPickedUpOnceSent(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	review := f.shared(t)
	from := GuestRef{ID: f.guest(t, review, "a", GuestIn).ID, Name: "Ana"}
	waiting, sent, arrived := f.guestThread(t, review, from, "1").Comments[0], f.guestThread(t, review, from, "2").Comments[0], f.guestThread(t, review, from, "3").Comments[0]
	f.send(t, review, sent, SentByOwner)
	f.send(t, review, arrived, SentOnArrival)
	if n, err := f.WaitingComments(ctx, review); err != nil || n != 1 {
		t.Errorf("WaitingComments = %d, %v; want the one not sent", n, err)
	}

	want := []int64{sent.ID, arrived.ID}
	var ids []int64
	cs, err := f.CommentsNotPickedUp(ctx, review)
	for _, c := range cs {
		ids = append(ids, c.ID)
	}
	if err != nil || !slices.Equal(ids, want) {
		t.Errorf("CommentsNotPickedUp = %v, %v; want %v", ids, err, want)
	}
	if marked, err := f.MarkPickedUp(ctx, review, []int64{waiting.ID, sent.ID, arrived.ID}); err != nil || !slices.Equal(marked, want) {
		t.Errorf("MarkPickedUp = %v, %v; want %v", marked, err, want)
	}
}

func TestSendingWhatIsNoGuestsCommentOfTheReview(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	review, other := f.shared(t), f.shared(t)
	owners, err := f.CreateThread(ctx, review, SharedDoc, spec, Owner, "Why?")
	if err != nil {
		t.Fatal(err)
	}
	elsewhere := f.guestThread(t, other, GuestRef{ID: f.guest(t, other, "b", GuestIn).ID, Name: "Bo"}, "Hm")
	for what, id := range map[string]int64{"the owner's": owners.Comments[0].ID, "another review's": elsewhere.Comments[0].ID, "none": 999} {
		if sent, err := f.SendGuestComment(ctx, review, id, SentByOwner); !errors.Is(err, ErrNotFound) || sent {
			t.Errorf("%s: SendGuestComment = %v, %v; want ErrNotFound", what, sent, err)
		}
	}
	for handle, want := range map[string]int{review: 0, other: 1} {
		if n, err := f.WaitingComments(ctx, handle); err != nil || n != want {
			t.Errorf("WaitingComments = %d, %v; want %d", n, err, want)
		}
	}
	if _, err := f.WaitingComments(ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Errorf("WaitingComments of an unknown review = %v, want ErrNotFound", err)
	}
}

// What guests write is counted in UTF-8 bytes with their names and the quotes of their threads, apart from what
// devices send.
func TestReviewContentCountsGuestsApart(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	review, other := f.shared(t), f.shared(t)
	from := GuestRef{ID: f.guest(t, review, "a", GuestIn).ID, Name: "Zé"} // 3 bytes.
	owners, err := f.CreateThread(ctx, review, SharedDoc, spec, Owner, "Why?")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.AddGuestComment(ctx, review, owners.ID, from, "Sí"); err != nil {
		t.Fatal(err)
	}
	theirs := f.guestThread(t, review, from, "Hm")
	if _, err := f.AddComment(ctx, review, theirs.ID, Owner, "Yes."); err != nil {
		t.Fatal(err)
	}
	f.guestThread(t, other, GuestRef{ID: f.guest(t, other, "b", GuestIn).ID, Name: "Bo"}, "Elsewhere")

	want := ReviewContent{Threads: 1, GuestThreads: 1, DeviceBytes: 6 + 4 + 4, GuestBytes: 3 + 3 + 6 + 3 + 2}
	if got, err := f.ReviewContent(ctx, review); err != nil || got != want {
		t.Errorf("ReviewContent = %+v, %v; want %+v", got, err, want)
	}
	if guests, others, err := f.ThreadComments(ctx, review, theirs.ID); err != nil || guests != 1 || others != 1 {
		t.Errorf("ThreadComments = %d, %d, %v; want 1 of a guest's and 1 other", guests, others, err)
	}
}

// Whom the owner is no longer asked about keeps the name they last commented under in any review, whether they
// commented before or after the owner said so, and once the share is gone.
func TestTheNameSomeoneLastCommentedUnder(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	first, second := f.shared(t), f.shared(t)
	a, b := f.guest(t, first, "a", GuestIn), f.guest(t, first, "b", GuestIn)
	a2 := f.guest(t, second, "a", GuestIn)
	f.guestThread(t, first, GuestRef{ID: a.ID, Name: "Ana 1"}, "x")
	f.guestThread(t, second, GuestRef{ID: a2.ID, Name: "Ana 2"}, "x")
	f.guestThread(t, first, GuestRef{ID: b.ID, Name: "Bo 1"}, "x")
	f.guestThread(t, first, GuestRef{ID: b.ID, Name: "Bo 2"}, "x")

	if names, err := f.LastGuestNames(ctx, first); err != nil || !reflect.DeepEqual(names, map[string]string{a.ID: "Ana 1", b.ID: "Bo 2"}) {
		t.Errorf("LastGuestNames = %v, %v; want Ana 1 and Bo 2", names, err)
	}
	always := func(want string) {
		t.Helper()
		if got, err := f.AlwaysLetIn(ctx); err != nil || len(got) != 1 || got[0].CommentedAs != want {
			t.Errorf("AlwaysLetIn = %+v, %v; want one who commented as %q", got, err, want)
		}
	}
	if _, err := f.LetInAlways(ctx, a.StaticKey, "Ana"); err != nil {
		t.Fatal(err)
	}
	always("Ana 2")
	f.guestThread(t, first, GuestRef{ID: a.ID, Name: "Ana 3"}, "x")
	f.guestThread(t, first, GuestRef{ID: b.ID, Name: "Bo 3"}, "x")
	always("Ana 3")
	if _, err := f.EndShare(ctx, first); err != nil {
		t.Fatal(err)
	}
	always("Ana 3")
}

// Comments written before they could be a guest's come through the rebuild of their table as they were.
func TestUpgradeKeepsCommentsBeforeGuests(t *testing.T) {
	path := filepath.Join(t.TempDir(), "shit.db")
	old := openBefore(t, path, "00016_guest_comments.sql")
	oldReview(t, old)
	execAll(t, old, `INSERT INTO threads (id, review_id, kind, anchor_version, anchor_start, anchor_end, anchor_quote, created_at)
		VALUES (1, 1, 'comment', 1, 0, 6, '# Spec', 1)`,
		`INSERT INTO comments (id, thread_id, author, body, created_at, picked_up_at, device_id, device_description)
		VALUES (3, 1, 'owner', 'Why?', 1, 2, NULL, NULL), (5, 1, 'agent', 'Because.', 3, NULL, NULL, NULL), (8, 1, 'device', 'Broken.', 4, NULL, 'dev-1', 'Chrome')`)
	old.Close()

	ths, err := open(t, path, newClock()).Threads(context.Background(), "R", SharedDoc)
	want := []Comment{
		{ID: 3, ThreadID: 1, Author: Owner, Text: "Why?", CreatedAt: fromMS(1), PickedUpAt: fromMS(2)},
		{ID: 5, ThreadID: 1, Author: Agent, Text: "Because.", CreatedAt: fromMS(3)},
		{ID: 8, ThreadID: 1, Author: Device, Text: "Broken.", CreatedAt: fromMS(4), Device: DeviceRef{ID: "dev-1", Description: "Chrome"}},
	}
	if err != nil || len(ths) != 1 || !reflect.DeepEqual(ths[0].Comments, want) {
		t.Errorf("threads = %+v, %v; want one with %+v", ths, err, want)
	}
}
