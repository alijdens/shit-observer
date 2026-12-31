package reviews

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// joinHarness is a sharingHarness with a shared review.
type joinHarness struct {
	*sharingHarness
	handle string
	owner  *device
	link   []byte
}

func newJoinHarness(t *testing.T) *joinHarness {
	t.Helper()
	h := &joinHarness{sharingHarness: newSharingHarness(t)}
	h.handle = h.share(t, "docs/spec.md").Handle
	h.owner = h.connect(t)
	h.link = linkID(t, h.owner.sharedLink(t, h.handle))
	return h
}

func (h *joinHarness) join(t *testing.T, b channeltest.Browser, name string) *channelv1.JoinAnswer {
	t.Helper()
	a, err := h.svc.Join(context.Background(), h.link, b.Key(), name)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

func (h *joinHarness) guests(t *testing.T) []store.Guest {
	t.Helper()
	guests, err := h.st.Guests(context.Background(), h.handle)
	if err != nil {
		t.Fatal(err)
	}
	return guests
}

// wantAnswer compares the whole answer, so that one which tells more than it should fails.
func wantAnswer(t *testing.T, what string, got, want *channelv1.JoinAnswer) {
	t.Helper()
	want.OwnerName, want.AsksOwner = "Sam", true
	if !proto.Equal(got, want) {
		t.Errorf("%s: %v, want %v", what, got, want)
	}
}

func TestABrowserAsksIntoAReview(t *testing.T) {
	h := newJoinHarness(t)
	b := channeltest.NewBrowser(t)
	for _, name := range []string{"", "  ", strings.Repeat("a", 61), "A\u202ena", "A\nna", "\xff"} {
		wantAnswer(t, fmt.Sprintf("joining as %q", name), h.join(t, b, name), &channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_NOT_ASKED})
	}
	if got := h.guests(t); len(got) != 0 {
		t.Fatalf("guests %v, want none before a browser asks", got)
	}

	asked := h.join(t, b, " Ana ")
	code := asked.GetCode()
	if !regexp.MustCompile(`^[0-9]{4}$`).MatchString(code) {
		t.Errorf("code %q, want 4 digits", code)
	}
	waiting := func() *channelv1.JoinAnswer {
		return &channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_WAITING, Code: code}
	}
	wantAnswer(t, "asking", asked, waiting())
	before := h.guests(t)
	if len(before) != 1 || before[0].Name != "Ana" || before[0].Standing != store.GuestWaiting || before[0].Code != code || string(before[0].StaticKey) != string(b.Key()) {
		t.Fatalf("guests %+v, want Ana waiting under the code told", before)
	}
	wantAnswer(t, "joining again", h.join(t, b, ""), waiting())
	wantAnswer(t, "asking again as before", h.join(t, b, "Ana"), waiting())
	wantAnswer(t, "asking again with a bad name", h.join(t, b, "A\nna"), waiting())
	if got := h.guests(t); len(got) != 1 || got[0].Name != "Ana" || got[0].ID != before[0].ID {
		t.Errorf("guests %+v, want %+v as it was", got, before)
	}
	wantAnswer(t, "asking under another name", h.join(t, b, "Bea"), waiting())
	if got := h.guests(t); len(got) != 1 || got[0].Name != "Bea" || got[0].ID != before[0].ID || got[0].Code != code {
		t.Errorf("guests %+v, want the same asking as Bea", got)
	}

	ctx := context.Background()
	for standing, want := range map[store.GuestStanding]*channelv1.JoinAnswer{
		store.GuestDenied: {Standing: channelv1.JoinAnswer_STANDING_DENIED},
		store.GuestIn:     {Standing: channelv1.JoinAnswer_STANDING_IN, Review: h.handle},
	} {
		if _, err := h.st.SetGuestStanding(ctx, before[0].ID, standing); err != nil {
			t.Fatal(err)
		}
		for _, name := range []string{"", "Cleo"} {
			wantAnswer(t, fmt.Sprintf("%s, joining as %q", standing, name), h.join(t, b, name), proto.CloneOf(want))
		}
		if got := h.guests(t); len(got) != 1 || got[0].Name != "Bea" || got[0].Standing != standing {
			t.Errorf("guests %+v, want Bea %s", got, standing)
		}
	}
}

func TestAPairedBrowserJoinsAsTheOwner(t *testing.T) {
	h := newJoinHarness(t)
	b := channeltest.Pair(t, h.st)
	for _, name := range []string{"", "Ana"} {
		wantAnswer(t, "joining as "+name, h.join(t, b, name), &channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_IN, Review: h.handle})
	}
	if got := h.guests(t); len(got) != 0 {
		t.Errorf("guests %+v, want none", got)
	}
}

func TestNobodyJoinsAShareThatIsNoMore(t *testing.T) {
	ctx := context.Background()
	h := newJoinHarness(t)
	old := h.link
	result(t, h.owner.call(t, "StopSharing", &appv1.StopSharingRequest{Review: h.handle}), &appv1.StopSharingResponse{})
	b := channeltest.NewBrowser(t)
	refused := func(when string) {
		t.Helper()
		if a, err := h.svc.Join(ctx, old, b.Key(), "Ana"); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("%s: Join = %v, %v; want ErrNotFound", when, a, err)
		}
		if _, err := h.svc.ShareSecret(ctx, old); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("%s: ShareSecret = %v, want ErrNotFound", when, err)
		}
		if got := h.guests(t); len(got) != 0 {
			t.Errorf("%s: guests %+v, want none", when, got)
		}
	}
	refused("stopped")
	h.link = linkID(t, h.owner.sharedLink(t, h.handle))
	refused("shared again")
	if a := h.join(t, b, "Ana"); a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING {
		t.Errorf("joining with the new link: %v, want it to wait", a)
	}
}

func TestAShareTakesSoManyGuests(t *testing.T) {
	ctx := context.Background()
	h := newJoinHarness(t)
	tooMany := &channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_TOO_MANY_WAITING}
	full := &channelv1.JoinAnswer{Standing: channelv1.JoinAnswer_STANDING_FULL}
	turnedAway := func(what string, want *channelv1.JoinAnswer) {
		t.Helper()
		n := len(h.guests(t))
		for _, name := range []string{"", "Zoe"} {
			wantAnswer(t, what, h.join(t, channeltest.NewBrowser(t), name), proto.CloneOf(want))
		}
		if got := len(h.guests(t)); got != n {
			t.Errorf("%s: %d guests, want still %d", what, got, n)
		}
	}
	first := channeltest.NewBrowser(t)
	h.join(t, first, "Ana")
	for len(h.guests(t)) < 50 {
		if a := h.join(t, channeltest.NewBrowser(t), "Bea"); a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING {
			t.Fatalf("guest %d: %v, want it to wait", len(h.guests(t))+1, a)
		}
		if n := len(h.guests(t)); n == 10 {
			turnedAway("the 11th waiting", tooMany)
			if a := h.join(t, first, "Ada"); a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING {
				t.Errorf("one who waits: %v, want it to wait still", a)
			}
		}
		if waiting := h.guests(t); len(waiting) >= 10 {
			// The oldest who waits, but Ana, is denied, which keeps their place.
			for _, g := range waiting[1:] {
				if g.Standing == store.GuestWaiting {
					if _, err := h.st.SetGuestStanding(ctx, g.ID, store.GuestDenied); err != nil {
						t.Fatal(err)
					}
					break
				}
			}
		}
	}
	turnedAway("the 51st", full)
	if a := h.join(t, first, ""); a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING {
		t.Errorf("one of a full share: %v, want it to wait still", a)
	}
	// Another share has room of its own.
	h.handle = h.share(t, "docs/other.md").Handle
	h.link = linkID(t, h.owner.sharedLink(t, h.handle))
	if a := h.join(t, first, "Ana"); a.GetStanding() != channelv1.JoinAnswer_STANDING_WAITING {
		t.Errorf("joining another share: %v, want it to wait", a)
	}
}

// No two guests of a share have one code, though the draw repeats, and though they ask at once.
func TestGuestsWhoAskAtOnceGetTheirOwnCodes(t *testing.T) {
	h := newJoinHarness(t)
	var mu sync.Mutex
	drawn := 0
	h.svc.guestCode = func() string {
		mu.Lock()
		defer mu.Unlock()
		drawn++
		// Each code comes 4 times in a row.
		return fmt.Sprintf("%04d", (drawn-1)/4)
	}
	const asking = 8
	start := make(chan struct{})
	codes := make(chan string, asking)
	var wg sync.WaitGroup
	for range asking {
		b := channeltest.NewBrowser(t)
		wg.Go(func() {
			<-start
			a, err := h.svc.Join(context.Background(), h.link, b.Key(), "Ana")
			if err != nil {
				t.Error(err)
			}
			codes <- a.GetCode()
		})
	}
	close(start)
	wg.Wait()
	close(codes)
	seen := map[string]bool{}
	for c := range codes {
		if seen[c] || c == "" {
			t.Errorf("code %q told twice, or none", c)
		}
		seen[c] = true
	}
	if got := h.guests(t); len(got) != asking {
		t.Errorf("%d guests, want %d", len(got), asking)
	}
}
