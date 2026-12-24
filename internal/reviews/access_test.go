package reviews

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/descriptorpb"

	"github.com/alijdens/shit-observer/internal/config"
	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
)

// open sends OpenFile on the device's connection, from the shared doc docs/spec.md.
func (d *device) open(t *testing.T, handle, link string) *appv1.OpenFileResponse {
	t.Helper()
	return d.openFrom(t, handle, "docs/spec.md", link)
}

func (d *device) openFrom(t *testing.T, handle, from, link string) *appv1.OpenFileResponse {
	t.Helper()
	return result(t, d.call(t, "OpenFile", &appv1.OpenFileRequest{Review: handle, From: from, Link: link}), &appv1.OpenFileResponse{})
}

// waiting sends OpenFile, and returns the request it waits on.
func (d *device) waiting(t *testing.T, handle, link string) *appv1.AccessRequest {
	t.Helper()
	res := d.open(t, handle, link)
	if res.GetWaiting() == nil {
		t.Fatalf("OpenFile(%q) = %v, want it waiting", link, res)
	}
	return res.GetWaiting()
}

// answered returns the next event, which must be an AccessAnswered.
func (d *device) answered(t *testing.T) *appv1.AccessAnswered {
	t.Helper()
	var a appv1.AccessAnswered
	d.event(t, &a)
	return &a
}

func ids(rs []*appv1.AccessRequest) []string {
	out := []string{}
	for _, r := range rs {
		out = append(out, r.GetId())
	}
	return out
}

func TestAFileThatAsksMakesARequest(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	r := h.connect(t).waiting(t, sh.Handle, "../.private/notes.md")
	if !regexp.MustCompile(`^[0-9a-f]{32}$`).MatchString(r.GetId()) {
		t.Errorf("id %q, want 32 random hex digits", r.GetId())
	}
	if r.GetNumber() != 1 || r.GetPath() != ".private/notes.md" || r.GetReason() != appv1.AccessRequest_REASON_MATCHES_ASK || r.GetPattern() != ".*" ||
		r.GetApprovalUrl() != "http://127.0.0.1:7331/access/"+r.GetId() {
		t.Errorf("request = %v, want number 1 for .private/notes.md, matching .*, with its approval URL", r)
	}
	if got, want := r.GetExpiresAt().AsTime(), h.clock.Now().Add(AccessLifetime); !got.Equal(want) {
		t.Errorf("expires at %v, want %v", got, want)
	}
}

// The reason a file asks travels as an enum, with the pattern or the extension behind it.
func TestAccessRequestReasons(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	rules := config.DefaultFiles()
	rules.Open = []string{"*.md"}
	h.svc.fileRules = func() config.Files { return rules }
	d := h.connect(t)
	tests := []struct {
		link    string
		reason  appv1.AccessRequest_Reason
		pattern string
		ext     string
	}{
		{"../AGENTS.md", appv1.AccessRequest_REASON_MATCHES_ASK, "AGENTS.md", ""},
		{"~/outside/secret.md", appv1.AccessRequest_REASON_OUTSIDE, "", ""},
		{"../main.go", appv1.AccessRequest_REASON_NOT_IN_OPEN, "", ".go"},
	}
	for _, tt := range tests {
		r := d.waiting(t, sh.Handle, tt.link)
		if r.GetReason() != tt.reason || r.GetPattern() != tt.pattern || r.GetExtension() != tt.ext {
			t.Errorf("request for %s = %v, want %s, pattern %q, extension %q", tt.link, r, tt.reason, tt.pattern, tt.ext)
		}
	}
}

// The same file asked again in the review, by any link to it or from any browser, gets the same request;
// another review makes its own.
func TestTheSameFileMakesOneRequest(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	a, b := h.connect(t), h.connect(t)
	first := a.waiting(t, sh.Handle, "../.private/notes.md")
	for _, again := range []*appv1.AccessRequest{
		a.waiting(t, sh.Handle, "../.private/notes.md"),
		a.waiting(t, sh.Handle, h.path(".private/notes.md")),
		b.waiting(t, sh.Handle, "../.private/notes.md"),
	} {
		if again.GetId() != first.GetId() || again.GetNumber() != 1 {
			t.Errorf("asked again: %v, want request %v", again, first)
		}
	}
	other := h.share(t, "docs/other.md")
	if r := a.waiting(t, other.Handle, "../.private/notes.md"); r.GetId() == first.GetId() || r.GetNumber() != 2 {
		t.Errorf("asked in another review: %v, want a request of its own", r)
	}
}

// A browser has at most MaxWaitingPerBrowser requests waiting, and joining another browser's request
// counts against it too.
func TestABrowserHasAtMostThreeWaiting(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	a, b := h.connect(t), h.connect(t)
	links := []string{"../.private/notes.md", "../.private/other.md", "../AGENTS.md", "~/outside/secret.md"}
	var made []*appv1.AccessRequest
	for _, l := range links[:MaxWaitingPerBrowser] {
		made = append(made, a.waiting(t, sh.Handle, l))
	}
	refused := a.open(t, sh.Handle, links[3]).GetRefusal()
	if refused.GetReason() != appv1.OpenFileRefusal_REASON_TOO_MANY_REQUESTS || refused.GetPath() != "~/outside/secret.md" ||
		!strings.Contains(refused.GetMessage(), "already has 3 files waiting for the owner's approval") {
		t.Fatalf("a fourth request = %v, want TOO_MANY_REQUESTS saying so", refused)
	}
	if got := ids(h.connect(t).snapshot(t, sh.Handle).GetAccessRequests()); !slices.Equal(got, ids(made)) {
		t.Errorf("waiting after the refusal = %v, want %v", got, ids(made))
	}
	// One it asked already isn't a new one.
	if r := a.waiting(t, sh.Handle, links[0]); r.GetId() != made[0].GetId() {
		t.Errorf("asked again at the limit: %v, want %v", r, made[0])
	}
	// Another browser has its own count, and joining a's requests fills it.
	for i, l := range links[:MaxWaitingPerBrowser] {
		if r := b.waiting(t, sh.Handle, l); r.GetId() != made[i].GetId() {
			t.Errorf("b asked for %s: %v, want %v", l, r, made[i])
		}
	}
	if got := b.open(t, sh.Handle, links[3]).GetRefusal().GetReason(); got != appv1.OpenFileRefusal_REASON_TOO_MANY_REQUESTS {
		t.Errorf("b's fourth = %s, want TOO_MANY_REQUESTS", got)
	}
	// An answer frees a place.
	if _, err := h.svc.DenyAccess(context.Background(), AccessByID(made[0].GetId())); err != nil {
		t.Fatal(err)
	}
	if r := a.waiting(t, sh.Handle, links[3]); r.GetNumber() != 4 {
		t.Errorf("after a denial, the fourth: %v, want request 4", r)
	}
}

func TestApprovingOpensTheFileInThatReview(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	other := h.share(t, "docs/other.md")
	a, follower := h.connect(t), h.connect(t)
	snap := follower.snapshot(t, sh.Handle)
	r := a.waiting(t, sh.Handle, "../.private/notes.md")

	got, err := h.svc.ApproveAccess(context.Background(), AccessByNumber(int(r.GetNumber())))
	if err != nil {
		t.Fatal(err)
	}
	if got.ID != r.GetId() || got.State != AccessApproved || got.Review != sh.Handle || got.Path != ".private/notes.md" {
		t.Errorf("ApproveAccess = %+v, want request %s approved", got, r.GetId())
	}
	// Every browser following the review hears it, whichever asked.
	ev := follower.answered(t)
	if ev.GetId() != r.GetId() || ev.GetNumber() != 1 || ev.GetPath() != ".private/notes.md" || ev.GetAnswer() != appv1.AccessAnswered_ANSWER_APPROVED {
		t.Errorf("event = %v, want request 1 approved", ev)
	}
	want := answered{kind: "markdown", path: ".private/notes.md", content: "# Private"}
	if got := flatten(a.open(t, sh.Handle, "../.private/notes.md")); got != want {
		t.Errorf("OpenFile once approved = %+v, want %+v", got, want)
	}
	// The answer, then the file's joining the review.
	follower.event(t, &appv1.FileChanged{})
	if s := follower.snapshot(t, sh.Handle); s.GetRevision() != snap.GetRevision()+2 || len(s.GetAccessRequests()) != 0 {
		t.Errorf("snapshot after the answer = revision %d with %v, want revision %d with none waiting", s.GetRevision(), s.GetAccessRequests(), snap.GetRevision()+2)
	}
	// A link in the approved file goes from its folder, where the file beside it still asks.
	if got := flatten(a.openFrom(t, sh.Handle, ".private/notes.md", "other.md")); got.kind != "waiting" || got.path != ".private/other.md" {
		t.Errorf("a link in the approved file = %+v, want .private/other.md waiting", got)
	}
	// The approval covers that review alone.
	if got := flatten(a.openFrom(t, other.Handle, "", "../.private/notes.md")); got.kind != "waiting" {
		t.Errorf("OpenFile in another review = %+v, want it waiting", got)
	}
}

// An image a doc draws asks only once the owner presses for it: with
// no_request, a file that asks is refused as needing approval, existing or not, and makes or joins no
// request; one that opens, or the owner approved, opens.
func TestNoRequestMakesNoRequest(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	snap := d.snapshot(t, sh.Handle)
	open := func(link string) answered {
		t.Helper()
		req := &appv1.OpenFileRequest{Review: sh.Handle, From: "docs/spec.md", Link: link, NoRequest: true}
		return flatten(result(t, d.call(t, "OpenFile", req), &appv1.OpenFileResponse{}))
	}
	for link, path := range map[string]string{"../.private/notes.md": ".private/notes.md", "~/outside/gone.png": "~/outside/gone.png"} {
		if got := open(link); got.kind != "refusal" || got.reason != appv1.OpenFileRefusal_REASON_NEEDS_APPROVAL || got.path != path {
			t.Errorf("OpenFile(%q) with no_request = %+v, want %s needing approval", link, got, path)
		}
	}
	if got := h.svc.WaitingAccess(sh.Handle); len(got) != 0 {
		t.Errorf("waiting after no_request: %+v, want none", got)
	}
	if s := d.snapshot(t, sh.Handle); s.GetRevision() != snap.GetRevision() {
		t.Errorf("revision %d after no_request, want %d", s.GetRevision(), snap.GetRevision())
	}
	if got := open("diagram.png"); got.kind != "image" || got.path != "docs/diagram.png" {
		t.Errorf("OpenFile(diagram.png) with no_request = %+v, want the image", got)
	}

	// Pressed for, it asks as any link does, and once approved it opens without asking again.
	r := d.waiting(t, sh.Handle, "../.private/notes.md")
	if got := open("../.private/notes.md"); got.kind != "refusal" || got.reason != appv1.OpenFileRefusal_REASON_NEEDS_APPROVAL {
		t.Errorf("OpenFile with no_request while its request waits = %+v, want it needing approval", got)
	}
	if _, err := h.svc.ApproveAccess(context.Background(), AccessByID(r.GetId())); err != nil {
		t.Fatal(err)
	}
	d.answered(t)
	// The approval has it join the review.
	d.event(t, &appv1.FileChanged{})
	if got := open("../.private/notes.md"); got.kind != "markdown" || got.path != ".private/notes.md" {
		t.Errorf("OpenFile with no_request once approved = %+v, want the file", got)
	}
}

// Asking reveals nothing: a missing file is reported missing only once approved.
func TestAnApprovedMissingFileIsMissingOnlyNow(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	r := d.waiting(t, sh.Handle, "~/outside/gone.md")
	if _, err := h.svc.ApproveAccess(context.Background(), AccessByID(r.GetId())); err != nil {
		t.Fatal(err)
	}
	if got := flatten(d.open(t, sh.Handle, "~/outside/gone.md")); got.kind != "refusal" || got.reason != appv1.OpenFileRefusal_REASON_MISSING || got.path != "~/outside/gone.md" {
		t.Errorf("OpenFile once approved = %+v, want missing", got)
	}
}

func TestADeniedFileAsksAgain(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	r := d.waiting(t, sh.Handle, "../AGENTS.md")
	if _, err := h.svc.DenyAccess(context.Background(), AccessByNumber(1)); err != nil {
		t.Fatal(err)
	}
	if ev := d.answered(t); ev.GetId() != r.GetId() || ev.GetAnswer() != appv1.AccessAnswered_ANSWER_DENIED {
		t.Errorf("event = %v, want request 1 denied", ev)
	}
	if again := d.waiting(t, sh.Handle, "../AGENTS.md"); again.GetNumber() != 2 {
		t.Errorf("asked again after the denial: %v, want request 2", again)
	}
}

func TestAnUnansweredRequestExpires(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	r := d.waiting(t, sh.Handle, "../AGENTS.md")
	h.clock.Advance(AccessLifetime - time.Nanosecond)
	if got := h.svc.WaitingAccess(sh.Handle); len(got) != 1 {
		t.Fatalf("waiting just before the lifetime = %v, want the request", got)
	}
	h.clock.Advance(time.Nanosecond)
	if ev := d.answered(t); ev.GetId() != r.GetId() || ev.GetAnswer() != appv1.AccessAnswered_ANSWER_EXPIRED {
		t.Errorf("event = %v, want request 1 expired", ev)
	}
	if got := h.svc.WaitingAccess(sh.Handle); len(got) != 0 {
		t.Errorf("waiting after the lifetime = %v, want none", got)
	}
	_, err := h.svc.ApproveAccess(context.Background(), AccessByNumber(1))
	var ended *AccessEnded
	if !errors.As(err, &ended) || err.Error() != "request 1 for AGENTS.md expired" {
		t.Errorf("approving it = %v, want it expired", err)
	}
	if again := d.waiting(t, sh.Handle, "../AGENTS.md"); again.GetNumber() != 2 {
		t.Errorf("asked again: %v, want request 2", again)
	}
}

// A reload asks for the file in its address by its path as from and its name as the link. A file that
// asks, denied or expired, asks again from its own folder; reloaded while its request waits, it joins it,
// so reloads add nothing; once approved it opens.
func TestAReloadOfAFileThatAsksAsksAgain(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	reload := func() answered {
		t.Helper()
		return flatten(d.openFrom(t, sh.Handle, ".private/notes.md", "notes.md"))
	}
	waiting := func(want uint32) *appv1.AccessRequest {
		t.Helper()
		res := d.openFrom(t, sh.Handle, ".private/notes.md", "notes.md")
		if w := res.GetWaiting(); w.GetPath() != ".private/notes.md" || w.GetNumber() != want {
			t.Fatalf("reloaded = %v, want request %d for .private/notes.md", res, want)
		}
		return res.GetWaiting()
	}

	if _, err := h.svc.DenyAccess(context.Background(), AccessByID(d.waiting(t, sh.Handle, "../.private/notes.md").GetId())); err != nil {
		t.Fatal(err)
	}
	d.answered(t)
	asked := waiting(2)
	revision := d.snapshot(t, sh.Handle).GetRevision()
	for range 3 {
		if again := waiting(2); again.GetId() != asked.GetId() {
			t.Errorf("reloaded while it waits: %v, want request %v", again, asked)
		}
	}
	if got := h.svc.WaitingAccess(sh.Handle); len(got) != 1 {
		t.Errorf("waiting after the reloads: %+v, want the one request", got)
	}
	if s := d.snapshot(t, sh.Handle); s.GetRevision() != revision || len(s.GetFiles()) != 0 {
		t.Errorf("after the reloads: revision %d with files %v, want revision %d with none", s.GetRevision(), s.GetFiles(), revision)
	}

	h.clock.Advance(AccessLifetime)
	d.answered(t)
	asked = waiting(3)
	if _, err := h.svc.ApproveAccess(context.Background(), AccessByID(asked.GetId())); err != nil {
		t.Fatal(err)
	}
	d.answered(t)
	d.event(t, &appv1.FileChanged{})
	if got, want := reload(), (answered{kind: "markdown", path: ".private/notes.md", content: "# Private"}); got != want {
		t.Errorf("reloaded once approved = %+v, want %+v", got, want)
	}
}

// A reload of a file that asks counts against the browser's waiting requests as a link does.
func TestReloadsCantFlood(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	notes := d.waiting(t, sh.Handle, "../.private/notes.md")
	if _, err := h.svc.DenyAccess(context.Background(), AccessByID(notes.GetId())); err != nil {
		t.Fatal(err)
	}
	var made []string
	for _, l := range []string{"../.private/other.md", "../AGENTS.md", "~/outside/secret.md"} {
		made = append(made, d.waiting(t, sh.Handle, l).GetId())
	}
	refused := d.openFrom(t, sh.Handle, ".private/notes.md", "notes.md").GetRefusal()
	if refused.GetReason() != appv1.OpenFileRefusal_REASON_TOO_MANY_REQUESTS || refused.GetPath() != ".private/notes.md" {
		t.Errorf("reloaded past the limit = %v, want TOO_MANY_REQUESTS for .private/notes.md", refused)
	}
	// A reload of one it waits on joins it, at the limit too.
	if r := d.openFrom(t, sh.Handle, ".private/other.md", "other.md").GetWaiting(); r.GetId() != made[0] {
		t.Errorf("reloaded a waiting file at the limit: %v, want request %s", r, made[0])
	}
	if got := ids(h.connect(t).snapshot(t, sh.Handle).GetAccessRequests()); !slices.Equal(got, made) {
		t.Errorf("waiting after the reloads = %v, want %v", got, made)
	}
}

func TestAnsweringErrors(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	r := h.connect(t).waiting(t, sh.Handle, "../AGENTS.md")
	ctx := context.Background()
	for _, ref := range []AccessRef{AccessByNumber(2), AccessByID("nope"), AccessByNumber(0)} {
		if _, err := h.svc.ApproveAccess(ctx, ref); !errors.Is(err, ErrNoAccessRequest) {
			t.Errorf("approving %s = %v, want ErrNoAccessRequest", ref, err)
		}
	}
	if _, err := h.svc.ApproveAccess(ctx, AccessByID(r.GetId())); err != nil {
		t.Fatal(err)
	}
	var ended *AccessEnded
	if _, err := h.svc.DenyAccess(ctx, AccessByNumber(1)); !errors.As(err, &ended) || err.Error() != "request 1 for AGENTS.md was approved already" {
		t.Errorf("denying it after = %v, want it approved already", err)
	}
	// Remembered for a while, then unknown.
	h.clock.Advance(accessRemembered)
	if _, err := h.svc.DenyAccess(ctx, AccessByNumber(1)); !errors.Is(err, ErrNoAccessRequest) {
		t.Errorf("denying it long after = %v, want ErrNoAccessRequest", err)
	}
}

// The snapshot and a resumed subscription list the review's waiting requests; a restarted daemon has
// none, so the browser shows them expired.
func TestTheReviewListsItsWaitingRequests(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	other := h.share(t, "docs/other.md")
	a, b := h.connect(t), h.connect(t)
	first := a.waiting(t, sh.Handle, "../AGENTS.md")
	second := b.waiting(t, sh.Handle, "~/outside/secret.md")
	a.waiting(t, other.Handle, "../AGENTS.md")
	want := []string{first.GetId(), second.GetId()}
	snap := h.connect(t).snapshot(t, sh.Handle)
	if got := ids(snap.GetAccessRequests()); !slices.Equal(got, want) {
		t.Errorf("snapshot lists %v, want %v", got, want)
	}
	since := snap.GetRevision()
	if got := ids(h.connect(t).subscribe(t, sh.Handle, &since).GetEvents().GetAccessRequests()); !slices.Equal(got, want) {
		t.Errorf("a resumed subscription lists %v, want %v", got, want)
	}
	if got := len(h.svc.WaitingAccess("")); got != 3 {
		t.Errorf("WaitingAccess of every review = %d requests, want 3", got)
	}

	h.stop()
	h.start(t, h.dbPath)
	d := h.connect(t)
	if got := d.snapshot(t, sh.Handle).GetAccessRequests(); len(got) != 0 {
		t.Errorf("after a restart, the snapshot lists %v", got)
	}
	if got := d.subscribe(t, sh.Handle, &since).GetEvents().GetAccessRequests(); len(got) != 0 {
		t.Errorf("after a restart, a resumed subscription lists %v", got)
	}
}

// A new request wakes the agent's waits on the review, for the agent to ask the owner.
func TestANewRequestWakesTheAgent(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	changed, err := h.svc.changed(sh.Handle)
	if err != nil {
		t.Fatal(err)
	}
	h.connect(t).waiting(t, sh.Handle, "../AGENTS.md")
	select {
	case <-changed:
	case <-time.After(waitTimeout):
		t.Fatal("the request didn't wake the agent's waits")
	}
}

// A request wakes the agent's wait with the request, for the agent to ask the owner, and reaches the agent
// once: no later wait or read of the threads repeats it, nor another browser asking for the same file.
func TestARequestReachesTheWaitOnce(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	cancel, done := h.startWait(sh.Handle)
	defer cancel()
	h.waitListening(t)
	r := h.connect(t).waiting(t, sh.Handle, "../AGENTS.md")
	got := waited(t, done)
	if got.err != nil || got.n != 0 || len(got.access) != 1 {
		t.Fatalf("Wait = %d comments, requests %v, %v; want request %d alone", got.n, got.access, got.err, r.GetNumber())
	}
	if a := got.access[0]; a.ID != r.GetId() || a.Number != 1 || a.Path != "AGENTS.md" || a.Reason != files.MatchesAsk || a.Pattern != "AGENTS.md" ||
		a.URL != r.GetApprovalUrl() || len(a.Choices) == 0 {
		t.Errorf("Wait's request = %+v, want request 1 for AGENTS.md, matching AGENTS.md, with its approval URL and choices", a)
	}

	h.connect(t).waiting(t, sh.Handle, "../AGENTS.md")
	if read, err := h.svc.AgentThreads(ctx, sh.Handle, 0); err != nil || len(read.Access) != 0 {
		t.Errorf("AgentThreads after the wait = requests %v, %v; want none", read.Access, err)
	}
	// What the next wait would report: Wait wakes on it.
	if got := h.svc.reportAccess(sh.Handle); len(got) != 0 {
		t.Errorf("left for the next wait: requests %v, want none", got)
	}
}

// An agent busy when a request is made gets it with its next read of the threads, and its next wait doesn't
// repeat it. A request answered before the agent heard of it, or another review's, never reaches it.
func TestABusyAgentGetsTheRequestWithTheThreads(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	other := h.share(t, "docs/other.md")
	d := h.connect(t)
	r := d.waiting(t, sh.Handle, "../.private/notes.md")
	denied := d.waiting(t, sh.Handle, "../AGENTS.md")
	if _, err := h.svc.DenyAccess(ctx, AccessByNumber(int(denied.GetNumber()))); err != nil {
		t.Fatal(err)
	}
	h.connect(t).waiting(t, other.Handle, "../.private/other.md")

	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil || len(read.Access) != 1 || read.Access[0].ID != r.GetId() {
		t.Fatalf("AgentThreads = requests %v, %v; want request %d alone", read.Access, err, r.GetNumber())
	}
	if again, err := h.svc.AgentThreads(ctx, sh.Handle, 0); err != nil || len(again.Access) != 0 {
		t.Errorf("AgentThreads again = requests %v, %v; want none", again.Access, err)
	}
	if got := h.svc.reportAccess(sh.Handle); len(got) != 0 {
		t.Errorf("left for the next wait after the read: requests %v, want none", got)
	}
	if w, err := h.svc.Wait(ctx, other.Handle); err != nil || len(w.Access) != 1 || w.Access[0].Path != ".private/other.md" {
		t.Errorf("Wait on the other review = requests %v, %v; want its own request alone", w.Access, err)
	}
}

// Only the daemon's local API answers a request: no method of the app API does, sent by a paired browser
// with the request's id in every string field, the review's handle in its review field, and the request's
// number in every number field.
func TestTheAppAPICantAnswerARequest(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	r := h.connect(t).waiting(t, sh.Handle, "../AGENTS.md")
	services := appv1.File_shit_app_v1_api_proto.Services()
	sent := 0
	for i := range services.Len() {
		methods := services.Get(i).Methods()
		for j := range methods.Len() {
			m := methods.Get(j)
			mt, err := protoregistry.GlobalTypes.FindMessageByName(m.Input().FullName())
			if err != nil {
				t.Fatal(err)
			}
			req := mt.New()
			fields := req.Descriptor().Fields()
			for k := range fields.Len() {
				f := fields.Get(k)
				if f.IsList() || f.IsMap() {
					continue
				}
				switch f.Kind() {
				case protoreflect.StringKind:
					v := r.GetId()
					if f.Name() == "review" {
						v = sh.Handle
					}
					req.Set(f, protoreflect.ValueOfString(v))
				case protoreflect.Uint32Kind:
					req.Set(f, protoreflect.ValueOfUint32(r.GetNumber()))
				case protoreflect.Uint64Kind:
					req.Set(f, protoreflect.ValueOfUint64(uint64(r.GetNumber())))
				case protoreflect.Int32Kind:
					req.Set(f, protoreflect.ValueOfInt32(int32(r.GetNumber())))
				case protoreflect.Int64Kind:
					req.Set(f, protoreflect.ValueOfInt64(int64(r.GetNumber())))
				case protoreflect.BoolKind:
					req.Set(f, protoreflect.ValueOfBool(true))
				}
			}
			// A device of its own for each, so no event of one comes before another's answer.
			d := h.connect(t)
			if m.Options().(*descriptorpb.MethodOptions).GetIdempotencyLevel() == descriptorpb.MethodOptions_NO_SIDE_EFFECTS {
				d.call(t, string(m.Name()), req.Interface())
			} else {
				d.command(t, "delivery-"+string(m.Name()), string(m.Name()), req.Interface())
			}
			sent++
			if got := h.svc.WaitingAccess(sh.Handle); len(got) != 1 || got[0].State != AccessWaiting {
				t.Fatalf("after %s, the request is %+v, want it waiting", m.Name(), got)
			}
		}
	}
	if sent < 10 {
		t.Fatalf("sent %d methods, want every method of the app API", sent)
	}
}

// A deleted review's requests go with it, telling nobody.
func TestADeletedReviewForgetsItsRequests(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	h.connect(t).waiting(t, sh.Handle, "../AGENTS.md")
	if err := h.svc.DeleteReview(context.Background(), sh.Handle); err != nil {
		t.Fatal(err)
	}
	if got := h.svc.WaitingAccess(""); len(got) != 0 {
		t.Errorf("waiting after the deletion = %v, want none", got)
	}
	if _, err := h.svc.ApproveAccess(context.Background(), AccessByNumber(1)); !errors.Is(err, ErrNoAccessRequest) {
		t.Errorf("approving it = %v, want ErrNoAccessRequest", err)
	}
	// Its timer is stopped: expiring it would emit on a review that's gone.
	h.clock.mu.Lock()
	defer h.clock.mu.Unlock()
	if n := len(h.clock.timers); n != 0 {
		t.Errorf("%d timers pending after the deletion, want none", n)
	}
}

// The approval page is served while a request waits: told before the first request's URL is made, and
// once none waits, however the last one ended.
func TestTheApprovalPageIsServedWhileARequestWaits(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	var calls []string
	h.svc.accessWaiting = func(waiting bool) { calls = append(calls, fmt.Sprint(waiting)) }
	h.svc.accessURL = func(id string) string { calls = append(calls, "url"); return "" }
	expect := func(when string, want ...string) {
		t.Helper()
		if !slices.Equal(calls, want) {
			t.Errorf("%s: calls %q, want %q", when, calls, want)
		}
		calls = nil
	}
	ctx := context.Background()
	d := h.connect(t)

	d.waiting(t, sh.Handle, "../AGENTS.md")
	expect("the first request", "true", "url")
	d.waiting(t, sh.Handle, "../.private/notes.md")
	expect("a second one", "url")
	if _, err := h.svc.ApproveAccess(ctx, AccessByNumber(1)); err != nil {
		t.Fatal(err)
	}
	expect("one of two answered")
	if _, err := h.svc.DenyAccess(ctx, AccessByNumber(2)); err != nil {
		t.Fatal(err)
	}
	expect("the last one denied", "false")

	d.waiting(t, sh.Handle, "../.private/other.md")
	h.clock.Advance(AccessLifetime)
	expect("the last one expired", "true", "url", "false")

	d.waiting(t, sh.Handle, "~/outside/secret.md")
	if err := h.svc.DeleteReview(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	expect("its review deleted", "true", "url", "false")
}

// The approval page finds its request by id, waiting or ended within the hour, with the review's doc.
func TestAccessByID(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	r := h.connect(t).waiting(t, sh.Handle, "../AGENTS.md")
	got, err := h.svc.Access(r.GetId())
	if err != nil || got.Number != 1 || got.Doc != "docs/spec.md" || got.Path != "AGENTS.md" || got.State != AccessWaiting {
		t.Errorf("Access = %+v, %v, want request 1 for AGENTS.md waiting, from docs/spec.md", got, err)
	}
	if _, err := h.svc.ApproveAccess(context.Background(), AccessByID(r.GetId())); err != nil {
		t.Fatal(err)
	}
	if got, err := h.svc.Access(r.GetId()); err != nil || got.State != AccessApproved {
		t.Errorf("Access once approved = %+v, %v, want it approved", got, err)
	}
	h.clock.Advance(accessRemembered)
	if _, err := h.svc.Access(r.GetId()); !errors.Is(err, ErrNoAccessRequest) {
		t.Errorf("Access long after = %v, want ErrNoAccessRequest", err)
	}
	if _, err := h.svc.Access("nope"); !errors.Is(err, ErrNoAccessRequest) {
		t.Errorf("Access of an unknown id = %v, want ErrNoAccessRequest", err)
	}
}
