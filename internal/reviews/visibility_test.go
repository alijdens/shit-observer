package reviews

import (
	"context"
	"testing"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
)

func (d *device) setVisible(t *testing.T, handle string, visible bool) {
	t.Helper()
	res := d.call(t, "SetReviewVisibility", &appv1.SetReviewVisibilityRequest{Review: handle, Visible: visible})
	result(t, res, &appv1.SetReviewVisibilityResponse{})
}

// becameShown records the handles OnShown reports.
func (h *harness) becameShown() chan string {
	shown := make(chan string, 10)
	h.svc.OnShown(func(handle string) { shown <- handle })
	return shown
}

// wantShown checks whether the review is shown, and that OnShown reported it becoming shown that many
// times since the last check. OnShown runs before the request that made it shown is answered.
func (h *harness) wantShown(t *testing.T, shown chan string, handle string, want bool, became int) {
	t.Helper()
	if got := h.svc.Shown(handle); got != want {
		t.Errorf("Shown = %v, want %v", got, want)
	}
	for got := 0; ; got++ {
		select {
		case hd := <-shown:
			if hd != handle {
				t.Errorf("became shown: %s, want %s", hd, handle)
			}
			continue
		default:
		}
		if got != became {
			t.Errorf("became shown %d times, want %d", got, became)
		}
		return
	}
}

func TestVisibilityOfAHiddenTab(t *testing.T) {
	h := newHarness(t)
	sh, other := h.share(t, "docs/spec.md"), h.share(t, "docs/other.md")
	shown := h.becameShown()
	h.wantShown(t, shown, sh.Handle, false, 0)

	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	h.wantShown(t, shown, sh.Handle, true, 1)
	d.setVisible(t, sh.Handle, false)
	h.wantShown(t, shown, sh.Handle, false, 0)
	d.setVisible(t, sh.Handle, true)
	h.wantShown(t, shown, sh.Handle, true, 1)
	d.setVisible(t, sh.Handle, true)
	h.wantShown(t, shown, sh.Handle, true, 0)

	// Reports for a review the connection doesn't follow are ignored.
	d.setVisible(t, other.Handle, true)
	d.setVisible(t, "unknown", true)
	h.wantShown(t, shown, other.Handle, false, 0)

	// A subscription again keeps what the connection reported.
	d.setVisible(t, sh.Handle, false)
	d.snapshot(t, sh.Handle)
	h.wantShown(t, shown, sh.Handle, false, 0)
	result(t, d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle}), &appv1.UnsubscribeReviewResponse{})
	d.snapshot(t, sh.Handle)
	h.wantShown(t, shown, sh.Handle, true, 1)
}

// A browser catching up on a review it follows asks again since its revision, on the same connection.
func TestSubscribingAgainSinceARevisionKeepsTheChannelsState(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	shown := h.becameShown()
	d := h.connect(t)
	since := d.snapshot(t, sh.Handle).GetRevision()
	h.wantShown(t, shown, sh.Handle, true, 1)
	d.setVisible(t, sh.Handle, false)
	h.wantShown(t, shown, sh.Handle, false, 0)

	if err := h.svc.SetListening(ctx, sh.Handle, true); err != nil {
		t.Fatal(err)
	}
	d.event(t, &appv1.ListeningChanged{})
	res := d.subscribe(t, sh.Handle, &since).GetEvents()
	if res.GetRevision() != since+1 || len(res.GetEvents()) != 1 {
		t.Fatalf("events since %d = %v, want the one after it", since, res)
	}
	h.wantShown(t, shown, sh.Handle, false, 0)

	if err := h.svc.SetListening(ctx, sh.Handle, false); err != nil {
		t.Fatal(err)
	}
	var l appv1.ListeningChanged
	if ev := d.event(t, &l); l.GetListening() || ev.GetRevision() != since+2 {
		t.Errorf("event = %v, want ListeningChanged false at revision %d", ev, since+2)
	}
}

func TestVisibilityOfTwoDevices(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	shown := h.becameShown()
	a, b := h.connect(t), h.connect(t)
	a.snapshot(t, sh.Handle)
	b.snapshot(t, sh.Handle)
	h.wantShown(t, shown, sh.Handle, true, 1)

	a.setVisible(t, sh.Handle, false)
	h.wantShown(t, shown, sh.Handle, true, 0)
	b.setVisible(t, sh.Handle, false)
	h.wantShown(t, shown, sh.Handle, false, 0)
	b.setVisible(t, sh.Handle, true)
	h.wantShown(t, shown, sh.Handle, true, 1)
	a.setVisible(t, sh.Handle, true)
	h.wantShown(t, shown, sh.Handle, true, 0)
}

func TestAConnectionThatEndsShowsNothing(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	shown := h.becameShown()
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	h.wantShown(t, shown, sh.Handle, true, 1)

	d.Close()
	h.waitStopped(t, "after the connection ended")
	h.wantShown(t, shown, sh.Handle, false, 0)
	h.connect(t).snapshot(t, sh.Handle)
	h.wantShown(t, shown, sh.Handle, true, 1)
}
