package reviews

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/prototext"
	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/appapi"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// enter connects b, a guest.
func (h *harness) enter(t *testing.T, b channeltest.Browser) *device {
	t.Helper()
	d, err := h.connectAs(t, b)
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// guest connects a new guest who is in, in the review.
func (h *harness) guest(t *testing.T, handle string) *device {
	t.Helper()
	return h.enter(t, channeltest.Guest(t, h.st, handle))
}

// events returns the events waiting for the device: they are sent before whatever caused them returns, so a
// query sent now is answered after them.
func (d *device) events(t *testing.T) []*appv1.Event {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), waitTimeout)
	defer cancel()
	if err := d.Send(ctx, &appv1.Request{Id: "events", Method: "ListDocVersions"}); err != nil {
		t.Fatal(err)
	}
	var out []*appv1.Event
	for {
		a, err := d.Receive(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var ev appv1.Event
		if a.UnmarshalTo(&ev) != nil {
			return out
		}
		out = append(out, &ev)
	}
}

// kinds names each event's message, or "-" for one that tells only its revision.
func kinds(evs []*appv1.Event) []string {
	var out []string
	for _, ev := range evs {
		if ev.GetPayload() == nil {
			out = append(out, "-")
			continue
		}
		out = append(out, string(ev.GetPayload().MessageName().Name()))
	}
	return out
}

func revisions(evs []*appv1.Event) []uint64 {
	var out []uint64
	for _, ev := range evs {
		out = append(out, ev.GetRevision())
	}
	return out
}

// Everything that happens in a review, as a guest following it, one who comes back and one who arrives get it.
func TestAGuestGetsTheSharedDocAndItsThreadsAlone(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	name := "Sam"
	h.svc.ownerName = func() string { return name }
	h.fileTree(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.sharedAs(t, editDoc)
	owner, browser := h.connectNamed(t, "Chrome on Android")
	guest := h.guest(t, sh.Handle)
	owner.snapshot(t, sh.Handle)
	since := guest.snapshot(t, sh.Handle).GetRevision()

	var sent, got []*appv1.Event
	var want []string
	// step runs do, which makes events the guest gets as gets says.
	step := func(what string, do func() error, gets ...string) {
		t.Helper()
		if err := do(); err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		evs := guest.events(t)
		if !slices.Equal(kinds(evs), gets) {
			t.Errorf("%s: the guest got %q, want %q", what, kinds(evs), gets)
		}
		got, want = append(got, evs...), append(want, gets...)
		sent = append(sent, owner.events(t)...)
	}
	command := func(id, method string, params proto.Message, into proto.Message) func() error {
		return func() error {
			res, evs := owner.command(t, id, method, params)
			sent = append(sent, evs...)
			return res.GetResult().UnmarshalTo(into)
		}
	}
	comment := func(thread *uint64, author store.Author, text string) func() error {
		return func() error {
			_, err := h.svc.AddComment(ctx, sh.Handle, int64(*thread), author, text)
			return err
		}
	}
	resolve := func(thread *uint64) func() error {
		return func() error {
			_, err := h.svc.ResolveThread(ctx, sh.Handle, int64(*thread), store.Owner)
			return err
		}
	}

	step("listening", func() error { return h.svc.SetListening(ctx, sh.Handle, true) }, "ListeningChanged")
	var onDoc appv1.CreateThreadResponse
	step("a thread", command("t1", "CreateThread", &appv1.CreateThreadRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 1, Quote: "agent's"}, Text: "Why?"}, &onDoc), "ThreadCreated")
	step("a reply", comment(&onDoc.Thread, store.Agent, "Because."), "CommentAdded")
	step("picking up the owner's comment", func() error {
		_, _, err := h.svc.MarkPickedUp(ctx, sh.Handle, []int64{int64(onDoc.Comment)}, nil)
		return err
	}, "-")
	step("another file", func() error { opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md")); return nil }, "-")
	var onPlan appv1.CreateFileThreadResponse
	step("a thread on it", command("t2", "CreateFileThread", &appv1.CreateFileThreadRequest{Review: sh.Handle, Path: "docs/plan.md", Anchor: &appv1.Anchor{Version: 2, Quote: "**Redis**"}, Text: "PLANTHREAD"}, &onPlan), "-")
	step("a reply on it", comment(&onPlan.Thread, store.Agent, "PLANREPLY"), "-")
	step("resolving it", resolve(&onPlan.Thread), "-")
	step("an agent's warning", func() error { return h.svc.SetAgentWarning(ctx, "conn-1", "AGENTWARNING") }, "-")
	step("a file that asks", func() error {
		owner.waiting(t, sh.Handle, "../AGENTS.md")
		_, err := h.svc.DenyAccess(ctx, AccessByNumber(1))
		return err
	}, "-")
	h.agentMerges(true)
	h.write(t, "docs/spec.md", conflictAgents)
	var conflict appv1.EditDocResponse
	step("an edit that conflicts", command("e1", "EditDoc", editReq(sh.Handle, 1, editDoc, conflictBlock, conflictMine), &conflict), "DocChanged", "-")
	onConflict := conflict.GetSentToAgent().GetThread()
	step("a reply on the conflict", comment(&onConflict, store.Agent, "CONFLICTREPLY"), "-")
	step("picking it up", func() error {
		_, _, err := h.svc.MarkPickedUp(ctx, sh.Handle, nil, []int64{int64(onConflict)})
		return err
	}, "-")
	step("resolving it", resolve(&onConflict), "-")
	step("an owner's edit", command("e2", "EditDoc", editReq(sh.Handle, 3, conflictAgents, "The agent's paragraph.", "The agent's own paragraph."), &appv1.EditDocResponse{}), "DocChanged", "-")
	var reported appv1.ReportRenderProblemResponse
	step("a render problem", command("r1", "ReportRenderProblem", &appv1.ReportRenderProblemRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 1, Quote: "nine"}, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID}, &reported), "ThreadCreated")
	step("reported again", command("r2", "ReportRenderProblem", &appv1.ReportRenderProblemRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 1, Quote: "nine"}, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID}, &reported), "CommentAdded")
	step("resolved by the browser", command("r3", "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: reported.Thread, BlockDraws: true}, &appv1.ResolveThreadResponse{}), "ThreadUpdated")
	step("the owner's name", func() error { name = "Samuel"; return h.svc.OwnerNameChanged(ctx) }, "OwnerNameChanged")
	step("the end of the session", func() error { return h.svc.EndReview(ctx, sh.Handle) }, "ReviewEnded")
	step("another session", func() error { return h.svc.connect(ctx, sh.Handle) }, "ReviewConnected")
	if err := os.Remove(h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	step("the doc is gone", func() error { return h.svc.RecordDocVersion(ctx, sh.Handle) }, "DocChanged")

	if !slices.Equal(revisions(got), revisions(sent)) {
		t.Errorf("the guest got revisions %v, and the owner %v", revisions(got), revisions(sent))
	}

	// A guest who was away gets the same, but for the files' changes, folded and last: the plan's, the doc's
	// latest version, and that it can't be read.
	missed := h.guest(t, sh.Handle).subscribe(t, sh.Handle, &since).GetEvents()
	replay := slices.DeleteFunc(slices.Clone(want), func(k string) bool { return k == "DocChanged" })
	// The plan's is one of two in a row, so taking the first out leaves the same.
	plan := slices.Index(replay, "-")
	replay = append(slices.Delete(replay, plan, plan+1), "-", "DocChanged", "DocChanged")
	if replayed := kinds(missed.GetEvents()); !slices.Equal(replayed, replay) || missed.GetRevision() != got[len(got)-1].GetRevision() {
		t.Errorf("coming back, the guest got %q up to revision %d, want %q up to %d", replayed, missed.GetRevision(), replay, got[len(got)-1].GetRevision())
	}

	snap := h.guest(t, sh.Handle).snapshot(t, sh.Handle)
	var threads []uint64
	for _, th := range snap.GetThreads() {
		threads = append(threads, th.GetId())
	}
	if !slices.Equal(threads, []uint64{onDoc.Thread, reported.Thread}) {
		t.Errorf("the snapshot has threads %v, want %d and %d", threads, onDoc.Thread, reported.Thread)
	}
	if v := snap.GetDoc(); string(v.GetContent()) != strings.Replace(conflictAgents, "agent's", "agent's own", 1) || v.GetInfo().GetAuthor() != appv1.Author_AUTHOR_OWNER || len(v.GetPlacements()) != 2 {
		t.Errorf("the snapshot has doc %v, want the owner's version, with the two threads' placements", v)
	}
	if s := snap.GetSharing(); snap.GetDocPath() != "docs/spec.md" || snap.GetUnavailable() == nil || !snap.GetListening() || snap.GetEnded() || snap.GetBounds().GetComment() == 0 || !s.GetGuest() || s.GetOwnerName() != "Samuel" {
		t.Errorf("the snapshot is %v", snap)
	}

	everything := []proto.Message{missed, snap}
	for _, ev := range got {
		everything = append(everything, ev)
	}
	for _, secret := range []string{
		browser.ID, "Chrome on Android", conflictMine, "CONFLICTREPLY", "docs/plan.md", "PLANTHREAD", "PLANREPLY",
		"AGENTWARNING", "AGENTS.md", h.work, "docs/spec.md: ", "picked_up", "UnreadEdits",
	} {
		for _, m := range everything {
			if text := prototext.Format(m); strings.Contains(text, secret) {
				t.Errorf("the guest got %q in %s", secret, text)
			}
		}
	}
}

// The events kept hold every name the owner had, such as one given before the review was shared.
func TestAGuestComingBackGetsTheOwnersNameNow(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	h.connect(t).snapshot(t, sh.Handle)
	for _, name := range []string{"Earlier", "Sam"} {
		h.svc.ownerName = func() string { return name }
		if err := h.svc.OwnerNameChanged(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	missed := h.guest(t, sh.Handle).subscribe(t, sh.Handle, new(uint64)).GetEvents()
	if got := kinds(missed.GetEvents()); !slices.Equal(got, []string{"OwnerNameChanged", "OwnerNameChanged"}) {
		t.Fatalf("coming back, the guest got %q, want both changes of the name", got)
	}
	for _, ev := range missed.GetEvents() {
		var changed appv1.OwnerNameChanged
		if err := ev.GetPayload().UnmarshalTo(&changed); err != nil || changed.GetName() != "Sam" {
			t.Errorf("coming back, the guest got the name %q (%v), want Sam", changed.GetName(), err)
		}
	}
}

func TestAGuestGetsTheNameAloneOfADocOutsideTheProject(t *testing.T) {
	h := newHarness(t)
	r, err := h.st.CreateReview(context.Background(), store.NewReview{RootDir: h.work, DocPath: filepath.Join(h.outside, "secret.md"), AgentConnection: "conn-1"})
	if err != nil {
		t.Fatal(err)
	}
	if snap := h.guest(t, r.Handle).snapshot(t, r.Handle); snap.GetDocPath() != "secret.md" || string(snap.GetDoc().GetContent()) != "secret" {
		t.Errorf("the guest got doc %q with %q, want secret.md, read", snap.GetDocPath(), snap.GetDoc().GetContent())
	}
}

func TestAGuestHearsTheOwnersNameInAReviewNoDeviceFollows(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	guest := h.guest(t, sh.Handle)
	guest.snapshot(t, sh.Handle)
	h.svc.ownerName = func() string { return "Sam" }
	if err := h.svc.OwnerNameChanged(context.Background()); err != nil {
		t.Fatal(err)
	}
	if got := kinds(guest.events(t)); !slices.Equal(got, []string{"OwnerNameChanged"}) {
		t.Errorf("the guest got %q, want the name", got)
	}
}

// changeBoth makes an event of each review.
func (h *harness) changeBoth(t *testing.T, listening bool, handles ...string) {
	t.Helper()
	for _, handle := range handles {
		if err := h.svc.SetListening(context.Background(), handle, listening); err != nil {
			t.Fatal(err)
		}
	}
}

func wantFrom(t *testing.T, d *device, handles ...string) {
	t.Helper()
	var got []string
	for _, ev := range d.events(t) {
		got = append(got, ev.GetScope().GetReview())
	}
	if !slices.Equal(got, handles) {
		t.Errorf("the guest got events of %q, want of %q", got, handles)
	}
}

func TestAGuestFollowsOnlyReviewsItIsIn(t *testing.T) {
	h := newHarness(t)
	a, b := h.share(t, "docs/spec.md").Handle, h.share(t, "docs/other.md").Handle
	inB := h.guest(t, b)
	inB.snapshot(t, b)
	d := h.guest(t, a)
	d.snapshot(t, a)
	for _, method := range []string{"SubscribeReview", "UnsubscribeReview"} {
		var params proto.Message = &appv1.SubscribeReviewRequest{Review: b}
		if method == "UnsubscribeReview" {
			params = &appv1.UnsubscribeReviewRequest{Review: b}
		}
		wantError(t, d.call(t, method, params), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
	}
	h.changeBoth(t, true, a, b)
	wantFrom(t, d, a)
	wantFrom(t, inB, b)

	result(t, d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: a}), &appv1.UnsubscribeReviewResponse{})
	h.changeBoth(t, false, a, b)
	wantFrom(t, d)
}

// The connection was opened for another review than the one that is stopped.
func TestAStoppedReviewReachesItsGuestsNoMore(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	a, b := h.share(t, "docs/spec.md").Handle, h.share(t, "docs/other.md").Handle
	browser := channeltest.Guest(t, h.st, a)
	d := h.enter(t, browser)
	browser.Ask(t, h.st, b, store.GuestIn)
	d.snapshot(t, a)
	d.snapshot(t, b)
	h.changeBoth(t, true, a, b)
	wantFrom(t, d, a, b)

	if _, err := h.reg.EndShare(ctx, b); err != nil {
		t.Fatal(err)
	}
	h.changeBoth(t, false, a, b)
	rctx, cancel := context.WithTimeout(ctx, waitTimeout)
	defer cancel()
	if m, err := d.Receive(rctx); err == nil {
		t.Errorf("the guest got %v once the review was stopped, want its connection closed", m)
	}
	// It connects again, for the review it is still in.
	d = h.enter(t, browser)
	d.snapshot(t, a)
	wantError(t, d.call(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: b}), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
	h.changeBoth(t, true, a, b)
	wantFrom(t, d, a)
}

// A guest who ended since the request's own check is refused by the one made with the read: it gets no image, and
// follows nothing, nor goes on following what it did.
func TestAGuestIsCheckedAgainWithTheRead(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.write(t, "docs/pic.png", pngImage)
	for _, doc := range []string{"docs/spec.md", "docs/other.md"} {
		h.write(t, doc, embedding("pic.png"))
	}
	followed, other := h.share(t, "docs/spec.md").Handle, h.share(t, "docs/other.md").Handle
	b := channeltest.Guest(t, h.st, followed)
	call := appapi.GuestCall{Guest: b.Ask(t, h.st, other, store.GuestIn)}
	d := h.enter(t, b)
	d.snapshot(t, followed)
	h.svc.mu.Lock()
	for c := range h.svc.guests[followed] {
		call.Conn = c
	}
	h.svc.mu.Unlock()
	// The handlers are called as the router does once its check let the request through.
	image := func(handle string) (*appv1.GetDocImageResponse, error) {
		return h.svc.getDocImage(ctx, call, &appv1.GetDocImageRequest{Review: handle, Link: "pic.png"})
	}
	for _, handle := range []string{other, followed} {
		if res, err := image(handle); err != nil || string(res.GetContent()) != pngImage {
			t.Fatalf("the image while the guest is in = %v, %v; want it", res, err)
		}
	}
	// In the store alone, so that the connection stays open.
	if _, err := h.st.EndGuest(ctx, b.Key(), ""); err != nil {
		t.Fatal(err)
	}
	notFound := func(err error) bool {
		var refused *appapi.GuestError
		return errors.As(err, &refused) && refused.Code == appv1.ErrorCode_ERROR_CODE_NOT_FOUND
	}
	for _, handle := range []string{other, followed} {
		if res, err := image(handle); res != nil || !notFound(err) {
			t.Errorf("the image = %v, %v; want NOT_FOUND", res, err)
		}
		if res, err := h.svc.subscribeGuest(ctx, call, &appv1.SubscribeReviewRequest{Review: handle}); res != nil || !notFound(err) {
			t.Errorf("subscribing = %v, %v; want NOT_FOUND", res, err)
		}
		h.waitStopped(t, "for a guest who was refused")
	}
	h.changeBoth(t, true, followed, other)
	wantFrom(t, d)
}

// Only the owner and the agent use a review, and only the owner's screens show it.
func TestAGuestFollowingIsNoUseOfTheReview(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.createThread(t, "t1", sh.Handle, redisInV1)
	r, err := h.st.Review(ctx, sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	shown := h.becameShown()
	h.clock.Advance(time.Hour)

	guest := h.guest(t, sh.Handle)
	since := guest.snapshot(t, sh.Handle).GetRevision()
	for i, content := range []string{specV2, specV3} {
		h.clock.Advance(time.Hour)
		h.write(t, "docs/spec.md", content)
		h.settle(t)
		var changed appv1.DocChanged
		guest.event(t, &changed)
		wantVersion(t, changed.GetVersion(), uint64(i+2), content)
	}
	guest.subscribe(t, sh.Handle, &since)
	h.wantShown(t, shown, sh.Handle, false, 0)
	result(t, guest.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle}), &appv1.UnsubscribeReviewResponse{})
	h.waitStopped(t, "after the guest unsubscribed")

	guest.snapshot(t, sh.Handle)
	guest.Close()
	h.waitStopped(t, "after the guest left")
	if now, err := h.st.Review(ctx, sh.Handle); err != nil || !now.LastUsedAt.Equal(r.LastUsedAt) {
		t.Errorf("last used %v (%v), want %v, before the guest came", now.LastUsedAt, err, r.LastUsedAt)
	}
}

func TestADeletedReviewLetsGoOfItsGuests(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.guest(t, sh.Handle)
	d.snapshot(t, sh.Handle)
	h.clock.Advance(store.UnusedReviewLifetime + time.Millisecond)
	if _, err := h.st.DeleteUnusedReviews(context.Background()); err != nil {
		t.Fatal(err)
	}
	h.waitStopped(t, "after the review was deleted")
	h.svc.mu.Lock()
	defer h.svc.mu.Unlock()
	if len(h.svc.guests) != 0 {
		t.Errorf("guests follow %v, want none", h.svc.guests)
	}
}
