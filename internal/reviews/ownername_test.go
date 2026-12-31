package reviews

import (
	"context"
	"testing"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
)

// The snapshot and the answer that resumes carry the owner's name, and the devices of every review hear when
// it changes, as an event of their review.
func TestDevicesHaveTheOwnersName(t *testing.T) {
	h := newHarness(t)
	name := ""
	h.svc.ownerName = func() string { return name }
	rename := func(to string) {
		t.Helper()
		name = to
		if err := h.svc.OwnerNameChanged(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	first, second, unwatched := h.share(t, "docs/spec.md"), h.share(t, "docs/other.md"), h.share(t, "docs/spec.md")
	d, e := h.connect(t), h.connect(t)
	snap := d.snapshot(t, first.Handle)
	if snap.GetSharing().GetOwnerName() != "" || snap.GetTakesShares() {
		t.Errorf("snapshot = %v, want no name, and no sharing offered", snap)
	}
	other := e.snapshot(t, second.Handle)

	rename("Sam")
	for _, dev := range []struct {
		*device
		revision uint64
	}{{d, snap.GetRevision()}, {e, other.GetRevision()}} {
		var changed appv1.OwnerNameChanged
		if ev := dev.event(t, &changed); changed.GetName() != "Sam" || ev.GetRevision() != dev.revision+1 {
			t.Errorf("event %v, want the name Sam at revision %d", ev, dev.revision+1)
		}
	}
	if got := h.connect(t).snapshot(t, unwatched.Handle).GetSharing().GetOwnerName(); got != "Sam" {
		t.Errorf("the snapshot of a review nobody followed has the name %q, want Sam", got)
	}

	// Changed while no device heard, as while the instance was down: resuming brings no event of it.
	name = "Ana"
	since := snap.GetRevision() + 1
	events := h.connect(t).subscribe(t, first.Handle, &since).GetEvents()
	if events.GetSharing().GetOwnerName() != "Ana" || len(events.GetEvents()) != 0 || events.GetTakesShares() {
		t.Errorf("resuming = %v, want the name Ana, no event and no sharing offered", events)
	}
	rename("")
	var changed appv1.OwnerNameChanged
	if ev := d.event(t, &changed); changed.GetName() != "" {
		t.Errorf("event %v, want no name", ev)
	}
}

// A review deleted while the name changes keeps nobody else from hearing it.
func TestOwnerNameChangedSkipsADeletedReview(t *testing.T) {
	h := newHarness(t)
	kept, gone := h.share(t, "docs/spec.md"), h.share(t, "docs/other.md")
	d := h.connect(t)
	d.snapshot(t, kept.Handle)
	h.connect(t).snapshot(t, gone.Handle)
	// Only from the store, as one whose devices the service hasn't let go of yet.
	if err := h.st.DeleteReview(context.Background(), gone.Handle); err != nil {
		t.Fatal(err)
	}
	h.svc.ownerName = func() string { return "Sam" }
	if err := h.svc.OwnerNameChanged(context.Background()); err != nil {
		t.Errorf("OwnerNameChanged = %v", err)
	}
	var changed appv1.OwnerNameChanged
	if d.event(t, &changed); changed.GetName() != "Sam" {
		t.Errorf("the other review's device got %q, want Sam", changed.GetName())
	}
}

// The name is read as each review's event is made, so of two changes close together the last event never has
// the older name.
func TestOwnerNameChangedReadsTheNameForEachReview(t *testing.T) {
	h := newHarness(t)
	d, e := h.connect(t), h.connect(t)
	d.snapshot(t, h.share(t, "docs/spec.md").Handle)
	e.snapshot(t, h.share(t, "docs/other.md").Handle)
	names := []string{"Sam", "Ana"}
	h.svc.ownerName = func() string { name := names[0]; names = names[1:]; return name }
	if err := h.svc.OwnerNameChanged(context.Background()); err != nil {
		t.Fatal(err)
	}
	var one, other appv1.OwnerNameChanged
	d.event(t, &one)
	if e.event(t, &other); one.GetName() == other.GetName() {
		t.Errorf("both reviews' events have the name %q, want one of each", one.GetName())
	}
}
