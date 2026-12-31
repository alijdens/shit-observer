package store

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

type sharesFixture struct {
	*Store
	clock *fakeClock
	links byte
}

func newSharesFixture(t *testing.T, opts ...Option) *sharesFixture {
	t.Helper()
	clock := newClock()
	s, err := Open(context.Background(), filepath.Join(t.TempDir(), "shit.db"), append([]Option{WithClock(clock.Now)}, opts...)...)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return &sharesFixture{Store: s, clock: clock}
}

// shared returns the handle of a new review, shared.
func (f *sharesFixture) shared(t *testing.T) string {
	t.Helper()
	ctx := context.Background()
	r, err := f.CreateReview(ctx, NewReview{RootDir: "/work", DocPath: "spec.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	f.links++
	if _, err := f.AddShare(ctx, r.Handle, []byte("secret"), []byte{f.links}); err != nil {
		t.Fatal(err)
	}
	return r.Handle
}

// guest has key ask into the review, and puts it where standing says.
func (f *sharesFixture) guest(t *testing.T, review, key string, standing GuestStanding) Guest {
	t.Helper()
	ctx := context.Background()
	g, err := f.AddGuest(ctx, review, []byte(key), "Ana", "code of "+key)
	if err != nil {
		t.Fatal(err)
	}
	if g, err = f.SetGuestStanding(ctx, g.ID, standing); err != nil {
		t.Fatal(err)
	}
	return g
}

// handle handles the guest's delivery with id, and reports whether it ran.
func (f *sharesFixture) handle(t *testing.T, key, id string) bool {
	t.Helper()
	reply, ran, err := f.HandleGuestDelivery(context.Background(), []byte(key), id, func(context.Context) ([]byte, error) { return []byte("reply to " + id), nil })
	if err != nil || string(reply) != "reply to "+id {
		t.Fatalf("handling %s = %q, %v", id, reply, err)
	}
	return ran
}

func (f *sharesFixture) records(t *testing.T) int {
	t.Helper()
	var n int
	if err := f.db.QueryRow(`SELECT count(*) FROM guest_deliveries`).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestAShareRemembersTheDocsVersionThen(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	r, err := f.CreateReview(ctx, NewReview{RootDir: "/work", DocPath: "spec.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	for _, text := range []string{"one", "two"} {
		if _, _, err := f.RecordDocVersion(ctx, r.Handle, SharedDoc, []byte(text), FileAuthor); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := f.Share(ctx, r.Handle); !errors.Is(err, ErrNotFound) {
		t.Errorf("Share before sharing = %v, want ErrNotFound", err)
	}
	if _, err := f.AddShare(ctx, r.Handle, []byte("secret"), []byte("link")); err != nil {
		t.Fatal(err)
	}
	sh, err := f.Share(ctx, r.Handle)
	if err != nil || string(sh.Secret) != "secret" || string(sh.LinkID) != "link" || sh.DocVersion != 2 || !sh.At.Equal(f.clock.Now()) {
		t.Errorf("Share = %+v, %v; want the secret, the link's id, version 2 and now", sh, err)
	}
	if _, err := f.AddShare(ctx, r.Handle, []byte("other"), []byte("other link")); err == nil {
		t.Error("a review was shared twice")
	}
	if _, err := f.AddShare(ctx, "nope", []byte("secret"), []byte("third")); !errors.Is(err, ErrNotFound) {
		t.Errorf("AddShare of no review = %v, want ErrNotFound", err)
	}
}

func TestSharesNeverHaveTheSameLinkID(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	f.shared(t)
	r, err := f.CreateReview(ctx, NewReview{RootDir: "/work", DocPath: "spec.md", AgentConnection: "agent"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.AddShare(ctx, r.Handle, []byte("secret"), []byte{f.links}); err == nil {
		t.Error("two shares have the same link id")
	}
}

// Only who is in, of that very review, is its guest.
func TestOnlyAGuestWhoIsInIsOne(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	a, b := f.shared(t), f.shared(t)
	in := f.guest(t, a, "in", GuestIn)
	f.guest(t, a, "waiting", GuestWaiting)
	f.guest(t, a, "denied", GuestDenied)
	if _, err := f.LetInAlways(ctx, []byte("always"), "Ana"); err != nil {
		t.Fatal(err)
	}
	if g, err := f.GuestIn(ctx, []byte("in"), a); err != nil || g.ID != in.ID || !g.LetInAt.Equal(f.clock.Now()) {
		t.Errorf("GuestIn = %+v, %v; want %s, let in now", g, err, in.ID)
	}
	for key, want := range map[string][]string{"in": {a}, "waiting": nil, "denied": nil, "always": nil, "nobody": nil} {
		if got, err := f.ReviewsGuestIsIn(ctx, []byte(key)); err != nil || !slices.Equal(got, want) {
			t.Errorf("ReviewsGuestIsIn(%s) = %q, %v; want %q", key, got, err, want)
		}
	}
	for _, c := range []struct {
		key, review string
		in          bool
	}{{"in", a, true}, {"in", b, true}, {"in", "nope", true}, {"waiting", a, false}, {"denied", a, false}, {"always", a, false}, {"nobody", a, false}} {
		if c.review != a || !c.in {
			if g, err := f.GuestIn(ctx, []byte(c.key), c.review); !errors.Is(err, ErrNotFound) {
				t.Errorf("GuestIn(%s, %s) = %+v, %v; want ErrNotFound", c.key, c.review, g, err)
			}
		}
		if h, err := f.KeyHolder(ctx, []byte(c.key)); err != nil || h.Guest != c.in || h.Paired != nil {
			t.Errorf("KeyHolder(%s) = %+v, %v; want guest %v, not paired", c.key, h, err, c.in)
		}
	}
}

func TestAKeyHolderIsThePairedBrowserAndTheGuest(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	key := k.PublicKey().Bytes()
	b, err := f.PairBrowser(ctx, key, "Firefox")
	if err != nil {
		t.Fatal(err)
	}
	for _, change := range []func() error{
		func() error { return nil },
		func() error { return f.MarkBrowserSeen(ctx, b.ID) },
	} {
		if err := change(); err != nil {
			t.Fatal(err)
		}
		want, err := f.PairedBrowser(ctx, key)
		if err != nil {
			t.Fatal(err)
		}
		if h, err := f.KeyHolder(ctx, key); err != nil || h.Guest || !reflect.DeepEqual(h.Paired, &want) {
			t.Errorf("KeyHolder = %+v, %v; want %+v, no guest", h, err, want)
		}
	}
	f.guest(t, f.shared(t), string(key), GuestIn)
	if h, err := f.KeyHolder(ctx, key); err != nil || !h.Guest || h.Paired == nil {
		t.Errorf("KeyHolder = %+v, %v; want both", h, err)
	}
}

func TestAskingIDsAndThoseOfTheAlwaysLetInDiffer(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	review := f.shared(t)
	first := f.guest(t, review, "k", GuestIn)
	if _, err := f.EndGuest(ctx, []byte("k"), review); err != nil {
		t.Fatal(err)
	}
	second := f.guest(t, review, "k", GuestIn)
	always, err := f.LetInAlways(ctx, []byte("k"), "Ana")
	if err != nil {
		t.Fatal(err)
	}
	if first.ID == second.ID || !strings.HasPrefix(second.ID, "ask-") || !strings.HasPrefix(always.ID, "always-") {
		t.Errorf("ids %s, %s and %s; want each new, and the kinds apart", first.ID, second.ID, always.ID)
	}
	for _, stmt := range []string{`UPDATE guests SET id = '` + always.ID + `'`, `UPDATE always_let_in SET id = '` + second.ID + `'`} {
		if _, err := f.db.Exec(stmt); err == nil {
			t.Errorf("%s: the id of one kind was taken for the other", stmt)
		}
	}
	again, err := f.LetInAlways(ctx, []byte("k"), "Ana B")
	if err != nil || again.ID != always.ID || again.Name != "Ana B" {
		t.Errorf("let in always again = %+v, %v; want %s under the new name", again, err, always.ID)
	}
}

func TestEndShareReturnsItsGuests(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	a, b := f.shared(t), f.shared(t)
	f.guest(t, a, "in", GuestIn)
	f.guest(t, a, "waiting", GuestWaiting)
	f.guest(t, b, "in", GuestIn)
	keys, err := f.EndShare(ctx, a)
	if err != nil || string(bytes.Join(keys, []byte(" "))) != "in waiting" {
		t.Errorf("EndShare = %q, %v; want in and waiting", keys, err)
	}
	if _, err := f.EndShare(ctx, a); !errors.Is(err, ErrNotFound) {
		t.Errorf("EndShare again = %v, want ErrNotFound", err)
	}
	if gs, err := f.Guests(ctx, b); err != nil || len(gs) != 1 {
		t.Errorf("the other share's guests = %+v, %v; want its one", gs, err)
	}
}

func TestALinkNamesItsShareWhileItLives(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	a, b := f.shared(t), f.shared(t)
	want, err := f.Share(ctx, b)
	if err != nil {
		t.Fatal(err)
	}
	if handle, sh, err := f.ShareByLinkID(ctx, []byte{2}); err != nil || handle != b || !reflect.DeepEqual(sh, want) {
		t.Errorf("ShareByLinkID = %s, %+v, %v; want %s, %+v", handle, sh, err, b, want)
	}
	if _, err := f.EndShare(ctx, b); err != nil {
		t.Fatal(err)
	}
	if handle, _, err := f.ShareByLinkID(ctx, []byte{2}); !errors.Is(err, ErrNotFound) {
		t.Errorf("ShareByLinkID of an ended share = %s, %v; want ErrNotFound", handle, err)
	}
	if secrets, err := f.ShareSecrets(ctx); err != nil || len(secrets) != 1 || string(secrets[0]) != "secret" {
		t.Errorf("ShareSecrets = %q, %v; want %s's alone", secrets, err, a)
	}
}

func TestEndSharingEndsAllOfIt(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	if ended, err := f.EndSharing(ctx); err != nil || !reflect.DeepEqual(ended, EndedSharing{AlwaysLetIn: []AlwaysLetIn{}}) {
		t.Errorf("EndSharing of none = %+v, %v; want nothing ended", ended, err)
	}
	a, b := f.shared(t), f.shared(t)
	f.guest(t, a, "in", GuestIn)
	f.guest(t, b, "waiting", GuestWaiting)
	always, err := f.LetInAlways(ctx, []byte("always"), "Bo")
	if err != nil {
		t.Fatal(err)
	}
	ended, err := f.EndSharing(ctx)
	if err != nil || strings.Join(ended.Reviews, " ") != a+" "+b || string(bytes.Join(ended.Guests, []byte(" "))) != "in waiting" || !reflect.DeepEqual(ended.AlwaysLetIn, []AlwaysLetIn{always}) {
		t.Errorf("EndSharing = %+v, %v; want both reviews' and their guests, and Bo", ended, err)
	}
	for _, handle := range []string{a, b} {
		if _, err := f.Share(ctx, handle); !errors.Is(err, ErrNotFound) {
			t.Errorf("the share of %s = %v, want it gone", handle, err)
		}
	}
	if as, err := f.AlwaysLetIn(ctx); err != nil || len(as) != 0 {
		t.Errorf("always let in = %+v, %v; want nobody", as, err)
	}
}

func TestWhatABrowsersKeyIs(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	a, b := f.shared(t), f.shared(t)
	in, waiting := f.guest(t, a, "key", GuestIn), f.guest(t, b, "key", GuestWaiting)
	f.guest(t, b, "other", GuestIn)
	want := []ReviewGuest{{a, in}, {b, waiting}}
	if gs, err := f.GuestsOfKey(ctx, []byte("key")); err != nil || !reflect.DeepEqual(gs, want) {
		t.Errorf("GuestsOfKey = %+v, %v; want %+v", gs, err, want)
	}
	always, err := f.LetInAlways(ctx, []byte("key"), "Ana")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.LetInAlways(ctx, []byte("other"), "Bo"); err != nil {
		t.Fatal(err)
	}
	if got, err := f.ForgetAlwaysLetIn(ctx, []byte("key")); err != nil || !reflect.DeepEqual(got, always) {
		t.Errorf("ForgetAlwaysLetIn = %+v, %v; want %+v", got, err, always)
	}
	if _, err := f.ForgetAlwaysLetIn(ctx, []byte("key")); !errors.Is(err, ErrNotFound) {
		t.Errorf("ForgetAlwaysLetIn again = %v, want ErrNotFound", err)
	}
	if as, err := f.AlwaysLetIn(ctx); err != nil || len(as) != 1 || as[0].Name != "Bo" {
		t.Errorf("always let in = %+v, %v; want Bo alone", as, err)
	}
}

// What a guest's commands leave goes once its key is no share's guest, however that comes.
func TestAGuestsHandledDeliveriesGoWithTheLastShare(t *testing.T) {
	for name, end := range map[string]func(ctx context.Context, f *sharesFixture, review string) error{
		"its share ends": func(ctx context.Context, f *sharesFixture, review string) error {
			_, err := f.EndShare(ctx, review)
			return err
		},
		"the guest ends": func(ctx context.Context, f *sharesFixture, review string) error {
			_, err := f.EndGuest(ctx, []byte("k"), review)
			return err
		},
		"the review is deleted": func(ctx context.Context, f *sharesFixture, review string) error {
			return f.DeleteReview(ctx, review)
		},
		"the review goes unused": func(ctx context.Context, f *sharesFixture, review string) error {
			// The sweep takes only the review unused longest.
			_, err := f.db.ExecContext(ctx, `UPDATE reviews SET last_used_at = 0 WHERE handle = ?`, review)
			return errors.Join(err, func() error { _, err := f.DeleteUnusedReviews(ctx); return err }())
		},
	} {
		t.Run(name, func(t *testing.T) {
			ctx := context.Background()
			f := newSharesFixture(t)
			a, b := f.shared(t), f.shared(t)
			for _, r := range []string{a, b} {
				f.guest(t, r, "k", GuestIn)
				f.guest(t, r, "other", GuestIn)
			}
			f.handle(t, "k", "d1")
			f.handle(t, "other", "d1")
			if err := end(ctx, f, a); err != nil {
				t.Fatal(err)
			}
			if f.handle(t, "k", "d1") {
				t.Error("a delivery ran again while its sender is another share's guest")
			}
			if err := end(ctx, f, b); err != nil {
				t.Fatal(err)
			}
			if handled, err := f.GuestDeliveryHandled(ctx, []byte("k"), "d1"); err != nil || handled {
				t.Errorf("handled = %v, %v once the sender is no share's guest; want no record", handled, err)
			}
			want := 0
			if name == "the guest ends" {
				want = 1
			}
			if left := f.records(t); left != want {
				t.Errorf("%d records left, want %d", left, want)
			}
			// One whose connection isn't closed yet leaves nothing behind either.
			if !f.handle(t, "k", "d2") {
				t.Error("d2 was handled before")
			}
			if handled, err := f.GuestDeliveryHandled(ctx, []byte("k"), "d2"); err != nil || handled {
				t.Errorf("a delivery of no share's guest: handled = %v, %v; want no record", handled, err)
			}
		})
	}
}

func TestOnlyTheLatestOfEachGuestsDeliveriesAreRemembered(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t, WithKeptGuestDeliveries(3))
	review := f.shared(t)
	f.guest(t, review, "k", GuestIn)
	f.guest(t, review, "other", GuestIn)
	f.handle(t, "other", "d1")
	for i := range 5 {
		f.handle(t, "k", fmt.Sprintf("d%d", i+1))
	}
	for i := range 5 {
		id := fmt.Sprintf("d%d", i+1)
		if handled, err := f.GuestDeliveryHandled(ctx, []byte("k"), id); err != nil || handled != (i >= 2) {
			t.Errorf("%s handled = %v, %v; want the latest 3", id, handled, err)
		}
	}
	if handled, err := f.GuestDeliveryHandled(ctx, []byte("other"), "d1"); err != nil || !handled {
		t.Errorf("the other guest's = %v, %v; want it kept", handled, err)
	}
	if KeptGuestDeliveries != 1000 {
		t.Errorf("KeptGuestDeliveries = %d, want 1000", KeptGuestDeliveries)
	}
	// Age alone forgets none.
	f.clock.Advance(HandledDeliveryLifetime + time.Hour)
	if _, err := f.DeleteOldHandledDeliveries(ctx); err != nil {
		t.Fatal(err)
	}
	if n := f.records(t); n != 4 {
		t.Errorf("%d records, want 4", n)
	}
}

// A key can have been paired and be a guest's: neither record answers for the other's deliveries.
func TestAGuestsDeliveriesAreNotThePairedBrowsers(t *testing.T) {
	ctx := context.Background()
	f := newSharesFixture(t)
	f.guest(t, f.shared(t), "k", GuestIn)
	owners := func(context.Context) ([]byte, error) { return []byte("the owner's"), nil }
	if _, _, err := f.HandleDelivery(ctx, []byte("k"), "d1", owners); err != nil {
		t.Fatal(err)
	}
	if !f.handle(t, "k", "d1") {
		t.Error("the guest got the paired browser's reply")
	}
	if reply, ran, err := f.HandleDelivery(ctx, []byte("k"), "d1", owners); err != nil || ran || string(reply) != "the owner's" {
		t.Errorf("the paired browser's delivery again = %q, ran %v, %v; want its own reply", reply, ran, err)
	}
}
