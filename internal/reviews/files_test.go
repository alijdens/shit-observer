package reviews

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/files"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

const (
	planV1 = "# Plan\n\nUse **Redis** here.\n"
	// Text inserted before the passage.
	planV2 = "# Plan\n\nIntro.\n\nUse **Redis** here.\n"
)

// redisInPlan is where **Redis** is in planV1, and in planV2.
var (
	redisInPlan   = [2]uint64{12, 21}
	redisInPlanV2 = [2]uint64{20, 29}
)

// opened is the file an OpenFile answer carries, and its version and placements.
func opened(t *testing.T, res *appv1.Response) (path string, version *appv1.DocVersionInfo, placements []*appv1.ThreadPlacement) {
	t.Helper()
	switch o := openedFile(t, res).GetOutcome().(type) {
	case *appv1.OpenFileResponse_Markdown:
		return o.Markdown.GetPath(), o.Markdown.GetVersion(), o.Markdown.GetPlacements()
	case *appv1.OpenFileResponse_Text:
		return o.Text.GetPath(), o.Text.GetVersion(), o.Text.GetPlacements()
	}
	t.Fatalf("OpenFile answered %v, want a markdown or text file", res)
	return "", nil, nil
}

// fileChangedOf checks that ev is about path, and returns it.
func fileChangedOf(t *testing.T, ev *appv1.FileChanged, path string) *appv1.FileChanged {
	t.Helper()
	if ev.GetPath() != path {
		t.Fatalf("FileChanged %v, want one for %s", ev, path)
	}
	return ev
}

func (h *harness) reviewFiles(t *testing.T, handle string) []string {
	t.Helper()
	rfs, err := h.st.ReviewFiles(context.Background(), handle)
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, f := range rfs {
		out = append(out, f.Path)
	}
	return out
}

func TestOpenFileJoinsTheReview(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	path, v, _ := opened(t, h.openFile(t, sh.Handle, "docs/spec.md", "plan.md"))
	if path != "docs/plan.md" || v.GetNumber() != 2 || len(v.GetHash()) != 64 {
		t.Fatalf("OpenFile = %s at %v, want docs/plan.md at version 2", path, v)
	}
	// Joining is the file's first change, so a device learns of it with no message of its own.
	var fc appv1.FileChanged
	d.event(t, &fc)
	wantVersion(t, fileChangedOf(t, &fc, "docs/plan.md").GetVersion(), 2, planV1)

	// Opened again unchanged, it is the same version.
	if _, v, _ := opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md")); v.GetNumber() != 2 {
		t.Errorf("opened again at version %d, want 2", v.GetNumber())
	}
	d.noEvent(t)
	// Opened again changed, it is a new version.
	h.write(t, "docs/plan.md", planV2)
	if _, v, _ := opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md")); v.GetNumber() != 3 {
		t.Errorf("opened changed at version %d, want 3", v.GetNumber())
	}
	d.event(t, &fc)
	wantVersion(t, fileChangedOf(t, &fc, "docs/plan.md").GetVersion(), 3, planV2)

	if _, v, _ := opened(t, h.openFile(t, sh.Handle, "", "main.go")); v.GetNumber() != 4 {
		t.Errorf("main.go at version %d, want 4", v.GetNumber())
	}
	d.event(t, &fc)
	fileChangedOf(t, &fc, "main.go")

	// The shared doc is a file of the review already, and keeps its own messages.
	if path, v, _ := opened(t, h.openFile(t, sh.Handle, "docs/plan.md", "spec.md")); path != "docs/spec.md" || v.GetNumber() != 1 {
		t.Errorf("the shared doc = %s at %v, want docs/spec.md at version 1", path, v)
	}
	// An image takes no comments, so it doesn't join.
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "docs/spec.md", "diagram.png"))); got.kind != "image" {
		t.Fatalf("diagram.png = %+v, want an image", got)
	}
	d.noEvent(t)
	if got, want := h.reviewFiles(t, sh.Handle), []string{"docs/spec.md", "docs/plan.md", "main.go"}; !slices.Equal(got, want) {
		t.Errorf("the review's files = %q, want %q", got, want)
	}

	snap := d.snapshot(t, sh.Handle)
	if len(snap.GetFiles()) != 2 {
		t.Fatalf("snapshot's files = %v, want docs/plan.md and main.go", snap.GetFiles())
	}
	plan, main := snap.GetFiles()[0], snap.GetFiles()[1]
	if plan.GetPath() != "docs/plan.md" || plan.GetVersion().GetNumber() != 3 || main.GetPath() != "main.go" || main.GetVersion().GetNumber() != 4 {
		t.Errorf("snapshot's files = %v, want docs/plan.md at 3 and main.go at 4", snap.GetFiles())
	}
	if snap.GetDoc().GetInfo().GetNumber() != 1 {
		t.Errorf("snapshot's doc at version %d, want the shared doc's 1", snap.GetDoc().GetInfo().GetNumber())
	}
}

// A file the owner approved joins the review, and from then opens in it whatever the rules say.
func TestApprovedFileStaysOpenable(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.fileTree(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	var fc appv1.FileChanged
	for _, link := range []string{"../.private/notes.md", "~/outside/secret.md", "~/outside/gone.md"} {
		r := d.waiting(t, sh.Handle, link)
		if _, err := h.svc.ApproveAccess(ctx, AccessByID(r.GetId())); err != nil {
			t.Fatal(err)
		}
		d.answered(t)
		if link == "~/outside/gone.md" {
			continue
		}
		// It joins on the approval, before the browser opens it.
		d.event(t, &fc)
		if fc.GetPath() != r.GetPath() || fc.GetVersion() == nil {
			t.Errorf("FileChanged %v, want %s's first version", &fc, r.GetPath())
		}
	}
	d.noEvent(t)
	if got, want := h.reviewFiles(t, sh.Handle), []string{"docs/spec.md", ".private/notes.md", "~/outside/secret.md"}; !slices.Equal(got, want) {
		t.Errorf("the review's files = %q, want %q", got, want)
	}

	// A restart forgets the approvals, not the files that joined.
	h.stop()
	h.start(t, h.dbPath)
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "docs/spec.md", "../.private/notes.md"))); got.kind != "markdown" || got.content != "# Private" {
		t.Errorf("after a restart = %+v, want the file", got)
	}
	// A link in it resolves from its folder, where the rules still decide.
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, ".private/notes.md", "other.md"))); got.path != ".private/other.md" || got.kind != "waiting" {
		t.Errorf("a link in it = %+v, want .private/other.md waiting for approval", got)
	}
	// Outside the project, it is read from its own folder.
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "", "~/outside/secret.md"))); got.kind != "markdown" || got.content != "secret" {
		t.Errorf("outside after a restart = %+v, want the file", got)
	}
	// One missing when approved didn't join.
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "", "~/outside/gone.md"))); got.kind != "waiting" {
		t.Errorf("a missing file after a restart = %+v, want it waiting", got)
	}
	// The watch reads it as OpenFile does.
	d = h.connect(t)
	d.snapshot(t, sh.Handle)
	h.write(t, ".private/notes.md", "# Private 2")
	h.settle(t)
	d.event(t, &fc)
	if fileChangedOf(t, &fc, ".private/notes.md").GetVersion() == nil {
		t.Errorf("FileChanged %v, want the new version", &fc)
	}
	// The allowance is the real path it joined with: once its path leads elsewhere, the rules decide.
	if err := os.Remove(h.path(".private/notes.md")); err != nil {
		t.Fatal(err)
	}
	h.write(t, ".private/new.md", "# New")
	if err := os.Symlink("new.md", h.path(".private/notes.md")); err != nil {
		t.Fatal(err)
	}
	h.settle(t)
	d.event(t, &fc)
	if fileChangedOf(t, &fc, ".private/notes.md").GetUnavailable() == nil {
		t.Errorf("FileChanged %v, want the retargeted file unavailable", &fc)
	}
	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "docs/spec.md", "../.private/notes.md"))); got.path != ".private/notes.md" || got.kind != "waiting" {
		t.Errorf("retargeted = %+v, want .private/notes.md waiting for approval", got)
	}
}

// Each file of the review is watched while a device follows it, its changes recorded as its versions and
// its threads placed in them.
func TestWatchRecordsEveryFile(t *testing.T) {
	h := newHarness(t)
	acts := h.activity()
	h.write(t, "docs/plan.md", planV1)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
	var fc appv1.FileChanged
	d.event(t, &fc)

	res, evs := d.command(t, "th", "CreateFileThread", &appv1.CreateFileThreadRequest{
		Review: sh.Handle, Path: "docs/plan.md", Anchor: &appv1.Anchor{Version: 2, Quote: "**Redis**"}, Text: "Why?",
	})
	reply := result(t, res, &appv1.CreateFileThreadResponse{})
	created := oneEvent(t, evs, reply.GetRevision(), &appv1.FileThreadCreated{})
	if created.GetPath() != "docs/plan.md" || created.GetThread().GetId() != reply.GetThread() {
		t.Fatalf("FileThreadCreated %v, want thread %d on docs/plan.md", created, reply.GetThread())
	}
	id := reply.GetThread()
	wantPlacements(t, "the new thread", []*appv1.ThreadPlacement{created.GetThread().GetPlacement()}, placementOf(id, 2, unchanged, redisInPlan))

	// The first polls read the file, unchanged since it joined.
	h.settle(t)
	d.noEvent(t)

	h.write(t, "docs/plan.md", planV2)
	h.settle(t)
	d.event(t, &fc)
	v := fileChangedOf(t, &fc, "docs/plan.md").GetVersion()
	wantVersion(t, v, 3, planV2)
	wantPlacements(t, "FileChanged", v.GetPlacements(), placementOf(id, 3, unchanged, redisInPlanV2))
	wantActivity(t, acts, "joining another file and its new version")
	if _, _, ps := opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md")); len(ps) != 1 || !proto.Equal(ps[0], placementOf(id, 3, unchanged, redisInPlanV2)) {
		t.Errorf("OpenFile's placements = %v, want the thread's in version 3", ps)
	}
	got := result(t, d.call(t, "ListFileVersions", &appv1.ListFileVersionsRequest{Review: sh.Handle, Path: "docs/plan.md"}), &appv1.ListFileVersionsResponse{})
	if len(got.GetVersions()) != 2 || got.GetVersions()[0].GetNumber() != 2 || got.GetVersions()[1].GetNumber() != 3 {
		t.Errorf("ListFileVersions = %v, want 2 and 3", got)
	}
	gv := result(t, d.call(t, "GetFileVersion", &appv1.GetFileVersionRequest{Review: sh.Handle, Path: "docs/plan.md", Version: 2}), &appv1.GetFileVersionResponse{}).GetVersion()
	wantVersion(t, gv, 2, planV1)
	wantPlacements(t, "GetFileVersion", gv.GetPlacements(), placementOf(id, 2, unchanged, redisInPlan))

	// Each file has its own unavailable state.
	if err := os.Remove(h.path("docs/plan.md")); err != nil {
		t.Fatal(err)
	}
	h.settle(t)
	d.event(t, &fc)
	if fileChangedOf(t, &fc, "docs/plan.md").GetUnavailable() == nil {
		t.Fatalf("FileChanged %v, want the file unavailable", &fc)
	}
	snap := d.snapshot(t, sh.Handle)
	if snap.GetUnavailable() != nil || snap.GetFiles()[0].GetUnavailable() == nil || snap.GetFiles()[0].GetVersion().GetNumber() != 3 {
		t.Errorf("snapshot = %v, want only docs/plan.md unavailable, at version 3", snap)
	}
	if ths := snap.GetFiles()[0].GetThreads(); len(ths) != 1 || ths[0].GetId() != id || len(snap.GetThreads()) != 0 {
		t.Errorf("snapshot's threads = %v and %v, want thread %d on docs/plan.md alone", snap.GetThreads(), ths, id)
	}

	// Changes made while nobody watched become one version when the watch starts again.
	result(t, d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle}), &appv1.UnsubscribeReviewResponse{})
	h.waitStopped(t, "after unsubscribing")
	h.write(t, "docs/plan.md", planV1)
	d.snapshot(t, sh.Handle)
	h.settle(t)
	d.event(t, &fc)
	wantVersion(t, fileChangedOf(t, &fc, "docs/plan.md").GetVersion(), 4, planV1)
}

// A review holds at most maxJoinedFiles files besides the shared doc, all watched; one opened past them
// opens without joining: no version, no event, not in the snapshot.
func TestJoinBound(t *testing.T) {
	h := newHarness(t)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	name := func(i int) string { return fmt.Sprintf("files/%02d.md", i) }
	var fc appv1.FileChanged
	for i := 1; i <= maxJoinedFiles; i++ {
		h.write(t, name(i), "# Before")
		opened(t, h.openFile(t, sh.Handle, "", name(i)))
		d.event(t, &fc)
	}
	last, past := name(maxJoinedFiles), name(maxJoinedFiles+1)
	h.write(t, past, "# Before")
	if path, v, _ := opened(t, h.openFile(t, sh.Handle, "", past)); path != past || v != nil {
		t.Errorf("the file past the bound opened as %s at version %v, want %s without one", path, v, past)
	}
	d.noEvent(t)
	if files := d.snapshot(t, sh.Handle).GetFiles(); len(files) != maxJoinedFiles || files[len(files)-1].GetPath() != last {
		t.Errorf("snapshot's files = %d ending with %s, want %d ending with %s", len(files), files[len(files)-1].GetPath(), maxJoinedFiles, last)
	}
	h.write(t, last, "# After")
	h.write(t, past, "# After")
	h.settle(t)
	d.event(t, &fc)
	if fileChangedOf(t, &fc, last).GetVersion() == nil {
		t.Errorf("FileChanged %v, want %s's new version", &fc, last)
	}
	d.noEvent(t)

	// Started again, the watch takes the same files.
	result(t, d.call(t, "UnsubscribeReview", &appv1.UnsubscribeReviewRequest{Review: sh.Handle}), &appv1.UnsubscribeReviewResponse{})
	h.waitStopped(t, "after unsubscribing")
	d.snapshot(t, sh.Handle)
	h.write(t, last, "# Again")
	h.write(t, past, "# Again")
	h.settle(t)
	d.event(t, &fc)
	fileChangedOf(t, &fc, last)
	d.noEvent(t)

	if got := flatten(openedFile(t, h.openFile(t, sh.Handle, "", past))); got.content != "# Again" {
		t.Errorf("the file past the bound = %+v, want it opened", got)
	}
	d.noEvent(t)
	if _, v, _ := opened(t, h.openFile(t, sh.Handle, "", name(1))); v == nil {
		t.Errorf("%s opened without its version, want it still joined", name(1))
	}
}

// A resumed subscription gets each file's changes folded into one for its latest version, then its
// unavailable state when it came after, the shared doc's last.
func TestResumeFoldsEachFile(t *testing.T) {
	h := newHarness(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.share(t, "docs/spec.md")
	d := h.connect(t)
	since := d.snapshot(t, sh.Handle).GetRevision()
	var fc appv1.FileChanged
	opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
	d.event(t, &fc)
	h.write(t, "docs/plan.md", planV2)
	opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
	d.event(t, &fc)
	h.record(t, sh.Handle, "# Spec 2")
	d.event(t, &appv1.DocChanged{})
	h.write(t, "notes.md", "# Notes")
	opened(t, h.openFile(t, sh.Handle, "", "notes.md"))
	d.event(t, &fc)
	res, _ := d.command(t, "th", "CreateFileThread", &appv1.CreateFileThreadRequest{
		Review: sh.Handle, Path: "docs/plan.md", Anchor: &appv1.Anchor{Version: 3, Quote: "**Redis**"}, Text: "Why?",
	})
	id := result(t, res, &appv1.CreateFileThreadResponse{}).GetThread()
	if err := os.Remove(h.path("docs/plan.md")); err != nil {
		t.Fatal(err)
	}
	h.settle(t)
	d.event(t, &fc)

	evs := d.subscribe(t, sh.Handle, &since).GetEvents().GetEvents()
	var kinds []string
	for _, ev := range evs {
		var p proto.Message
		switch {
		case ev.GetPayload().MessageIs(&appv1.FileChanged{}):
			p = &appv1.FileChanged{}
		case ev.GetPayload().MessageIs(&appv1.DocChanged{}):
			p = &appv1.DocChanged{}
		case ev.GetPayload().MessageIs(&appv1.FileThreadCreated{}):
			p = &appv1.FileThreadCreated{}
		default:
			t.Fatalf("event %v", ev)
		}
		if err := ev.GetPayload().UnmarshalTo(p); err != nil {
			t.Fatal(err)
		}
		switch p := p.(type) {
		case *appv1.FileChanged:
			if v := p.GetVersion(); v != nil {
				kinds = append(kinds, fmt.Sprintf("%s v%d %q", p.GetPath(), v.GetInfo().GetNumber(), v.GetContent()))
				if p.GetPath() == "docs/plan.md" {
					wantPlacements(t, "the folded version", v.GetPlacements(), placementOf(id, 3, unchanged, redisInPlanV2))
				}
			} else {
				kinds = append(kinds, p.GetPath()+" unavailable")
			}
		case *appv1.DocChanged:
			kinds = append(kinds, fmt.Sprintf("doc v%d %q", p.GetVersion().GetInfo().GetNumber(), p.GetVersion().GetContent()))
		case *appv1.FileThreadCreated:
			kinds = append(kinds, "thread on "+p.GetPath())
		}
	}
	want := []string{
		"thread on docs/plan.md",
		fmt.Sprintf("docs/plan.md v3 %q", planV2),
		"docs/plan.md unavailable",
		`notes.md v5 "# Notes"`,
		`doc v4 "# Spec 2"`,
	}
	if !slices.Equal(kinds, want) {
		t.Errorf("resumed events:\n%q\nwant\n%q", kinds, want)
	}
}

// Requests on another file go through its own methods, so the shared doc's refuse its versions, and the
// owner edits only the shared doc.
func TestOtherFilesRefusals(t *testing.T) {
	h := newHarness(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
	d.event(t, &appv1.FileChanged{})
	inPlan := &appv1.Anchor{Version: 2, Start: redisInPlan[0], End: redisInPlan[1], Quote: "**Redis**"}

	for _, tt := range []struct {
		name, method string
		req          proto.Message
		want         appv1.ErrorCode
	}{
		{"a thread on the shared doc at the file's version", "CreateThread", createReq(sh.Handle, inPlan, "Why?"), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"a render problem at the file's version", "ReportRenderProblem", reportReq(sh.Handle, inPlan, "bad"), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"an edit of the file", "EditDoc", editReq(sh.Handle, 2, planV1, "Use **Redis** here.", "Use Postgres here."), appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"a thread on a file the review doesn't hold", "CreateFileThread", &appv1.CreateFileThreadRequest{Review: sh.Handle, Path: "docs/other.md", Anchor: inPlan, Text: "Why?"}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"a thread on the file at the shared doc's version", "CreateFileThread", &appv1.CreateFileThreadRequest{Review: sh.Handle, Path: "docs/plan.md", Anchor: redisInV1, Text: "Why?"}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"a thread on the shared doc as a file", "CreateFileThread", &appv1.CreateFileThreadRequest{Review: sh.Handle, Path: "docs/spec.md", Anchor: redisInV1, Text: "Why?"}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
	} {
		t.Run(tt.name, func(t *testing.T) {
			res, evs := d.command(t, tt.name, tt.method, tt.req)
			if res.GetError().GetCode() != tt.want || len(evs) != 0 {
				t.Errorf("%v with events %v, want %s and none", res, evs, tt.want)
			}
		})
	}
	for _, tt := range []struct {
		name, method string
		req          proto.Message
	}{
		{"the versions of a file the review doesn't hold", "ListFileVersions", &appv1.ListFileVersionsRequest{Review: sh.Handle, Path: "docs/other.md"}},
		{"the shared doc's versions as a file's", "ListFileVersions", &appv1.ListFileVersionsRequest{Review: sh.Handle, Path: "docs/spec.md"}},
		{"the shared doc's version as the file's", "GetFileVersion", &appv1.GetFileVersionRequest{Review: sh.Handle, Path: "docs/plan.md", Version: 1}},
		{"the file's version as the shared doc's", "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 2}},
		{"an unknown review", "GetFileVersion", &appv1.GetFileVersionRequest{Review: "unknown", Path: "docs/plan.md", Version: 2}},
	} {
		t.Run(tt.name, func(t *testing.T) {
			wantError(t, d.call(t, tt.method, tt.req), appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
		})
	}
	if vs := result(t, d.call(t, "ListDocVersions", &appv1.ListDocVersionsRequest{Review: sh.Handle}), &appv1.ListDocVersionsResponse{}).GetVersions(); len(vs) != 1 {
		t.Errorf("ListDocVersions = %v, want the shared doc's version 1 alone", vs)
	}
	if got := h.file(t, "docs/plan.md"); got != planV1 {
		t.Errorf("docs/plan.md = %q, want it untouched", got)
	}
}

// Versions are numbered per review, so another file's version can come between two of the shared doc's:
// threads are placed from the shared doc's previous version, not the one numbered before.
func TestThreadsSkipOtherFilesVersions(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	const (
		v1 = "# Spec 🙂\n\nUse **Redis** for the cache.\n\nKeep it small.\n\nShip it.\n"
		v2 = "# Spec 🙂\n\nKeep it small.\n\nShip it.\n"
		v4 = "# Spec 🙂\n\nShip it.\n"
	)
	sh := h.sharedAs(t, v1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	id := d.createThread(t, "th", sh.Handle, redisInV1).GetThread()
	h.record(t, sh.Handle, v2)
	var dc appv1.DocChanged
	d.event(t, &dc)

	plan, err := h.st.AddReviewFile(ctx, sh.Handle, "docs/plan.md", h.path("docs/plan.md"), maxJoinedFiles)
	if err != nil {
		t.Fatal(err)
	}
	if v, _, err := h.st.RecordDocVersion(ctx, sh.Handle, plan.Ordinal, []byte("# Plan\n"), store.FileAuthor); err != nil || v.Number != 3 {
		t.Fatalf("the plan's version = %d, %v; want 3", v.Number, err)
	}

	// The point kept in version 2 follows to version 4, at "Ship".
	h.record(t, sh.Handle, v4)
	d.event(t, &dc)
	if n := dc.GetVersion().GetInfo().GetNumber(); n != 4 {
		t.Fatalf("DocChanged for version %d, want 4", n)
	}
	wantPlacements(t, "DocChanged", dc.GetVersion().GetPlacements(), lostAt(id, 4, 11))

	// A comment made on version 1 is placed in the shared doc's versions alone.
	older := d.createThread(t, "older", sh.Handle, redisInV1).GetThread()
	got := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 4}), &appv1.GetDocVersionResponse{}).GetVersion().GetPlacements()
	wantPlacements(t, "comment on version 1", placementsOf(got, older), lostAt(older, 4, 11))

	if res := d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 3}); res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Errorf("the plan's version as the shared doc's = %v, want NOT_FOUND", res)
	}
}

// The agent reads the threads on every file of the review, each naming its file and its lines in it, so
// the wait, which counts every file's comments, and the read cover the same threads.
func TestAgentReadsEveryFilesThreads(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
	d.event(t, &appv1.FileChanged{})
	res, _ := d.command(t, "plan", "CreateFileThread", &appv1.CreateFileThreadRequest{
		Review: sh.Handle, Path: "docs/plan.md", Anchor: &appv1.Anchor{Version: 2, Quote: "**Redis**"}, Text: "Why?",
	})
	plan := result(t, res, &appv1.CreateFileThreadResponse{})
	spec := d.createThread(t, "spec", sh.Handle, redisInV1)

	if w, err := h.svc.Wait(ctx, sh.Handle); err != nil || w.Comments != 2 {
		t.Fatalf("Wait = %d, %v; want both files' comments", w.Comments, err)
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil {
		t.Fatal(err)
	}
	if len(read.Threads) != 2 || read.Threads[0].ID != int64(plan.GetThread()) || read.Threads[1].ID != int64(spec.GetThread()) {
		t.Fatalf("threads %+v, want the plan's then the spec's, oldest first", read.Threads)
	}
	onPlan := read.Threads[0].File
	if onPlan == store.SharedDoc || read.Threads[1].File != store.SharedDoc || !maps.Equal(read.Files, map[int64]string{onPlan: "docs/plan.md"}) {
		t.Errorf("files %v of threads on %d and %d, want docs/plan.md named for the first alone", read.Files, onPlan, read.Threads[1].File)
	}
	// Each counted in its own file: **Redis** is on line 3 of both.
	if want := map[int64]Lines{int64(plan.GetThread()): {3, 3}, int64(spec.GetThread()): {3, 3}}; !maps.Equal(read.Lines, want) {
		t.Errorf("lines %v, want %v", read.Lines, want)
	}
	if !read.New[int64(plan.GetComment())] || !read.New[int64(spec.GetComment())] {
		t.Errorf("new %v, want both comments", read.New)
	}
	if only, err := h.svc.AgentThreads(ctx, sh.Handle, int64(plan.GetThread())); err != nil || len(only.Threads) != 1 || only.Files[only.Threads[0].File] != "docs/plan.md" {
		t.Errorf("AgentThreads(the plan's thread) = %+v, %v; want it, naming its file", only, err)
	}

	// Read, the comment on the other file wakes no wait: it listens, which it does only with nothing to
	// return.
	cancel, done := h.startWait(sh.Handle)
	h.waitListening(t)
	cancel()
	waited(t, done)
}

// The agent opens a thread on any file of the review, or on one the rules open without asking, which
// joins the review then; never on one that asks.
func TestAgentOpensAThreadOnAFile(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.sharedAs(t, specV1)
	acts := h.activity()
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	// Named by its absolute path, it is shown from the project's root.
	o, err := h.svc.AgentFileComment(ctx, sh.Handle, h.path("docs/plan.md"), "**Redis**", "Postgres instead?", 0)
	if err != nil {
		t.Fatal(err)
	}
	if o.File != "docs/plan.md" || o.Lines != (Lines{3, 3}) || o.Thread.File == store.SharedDoc || o.Comments[0].Author != store.Agent {
		t.Errorf("AgentFileComment = %+v, want the agent's thread on line 3 of docs/plan.md", o)
	}
	if got, want := h.reviewFiles(t, sh.Handle), []string{"docs/spec.md", "docs/plan.md"}; !slices.Equal(got, want) {
		t.Errorf("the review's files = %q, want %q", got, want)
	}
	var fc appv1.FileChanged
	d.event(t, &fc)
	wantVersion(t, fileChangedOf(t, &fc, "docs/plan.md").GetVersion(), 2, planV1)
	var created appv1.FileThreadCreated
	if d.event(t, &created); created.GetPath() != "docs/plan.md" || created.GetThread().GetId() != uint64(o.ID) {
		t.Errorf("FileThreadCreated %v, want thread %d on docs/plan.md", &created, o.ID)
	}
	wantActivity(t, acts, "opening a thread on another file", Activity{Handle: sh.Handle, Thread: o.ID, Text: "Postgres instead?", Opened: true})

	// The shared doc, named, is the shared doc.
	if o, err := h.svc.AgentFileComment(ctx, sh.Handle, "docs/spec.md", "**Redis**", "Why?", 0); err != nil || o.File != "" || o.Thread.File != store.SharedDoc {
		t.Errorf("AgentFileComment on docs/spec.md = %+v, %v; want a thread on the shared doc", o, err)
	}
	d.event(t, &appv1.ThreadCreated{})
	wantActivity(t, acts, "opening a thread on the shared doc", Activity{Handle: sh.Handle, Thread: o.ID + 1, Text: "Why?", Opened: true})

	// A refused thread doesn't add the file to the review, even one the rules open.
	for _, c := range []struct{ name, file, quote, text, want string }{
		{"a file that asks", ".private/notes.md", "# Private", "x", ".private/notes.md isn't open in the review, and the rules ask the owner before opening it: the owner has to open it in the review first"},
		{"an agent instruction file", "AGENTS.md", "# Agents", "x", "AGENTS.md isn't open in the review, and the rules ask the owner before opening it: the owner has to open it in the review first"},
		{"a file outside the project", "~/outside/secret.md", "secret", "x", "~/outside/secret.md isn't open in the review, and the rules ask the owner before opening it: the owner has to open it in the review first"},
		{"an image", "docs/diagram.png", "x", "x", "docs/diagram.png is an image, which takes no comments"},
		{"a missing file", "docs/gone.md", "x", "x", "docs/gone.md: " + files.ErrMissing.Error()},
		{"a quote not in the file", "docs/plan.md", "Valkey", "x", "the quote isn't in docs/plan.md as it is now: quote its markdown source exactly as the file has it"},
		{"a quote not in a file the review doesn't hold", "README.md", "Valkey", "x", "the quote isn't in README.md as it is now: quote its markdown source exactly as the file has it"},
		{"a bad link on a file the review doesn't hold", "README.md", "# Readme", "[x](shit:thread/999)", fmt.Sprintf("shit:thread/999: review %s has no thread 999", sh.Handle)},
		{"a link quoting what isn't in a file the review doesn't hold", "README.md", "# Readme", `[x](shit:passage "Valkey")`, `shit:passage "Valkey": the quote isn't in README.md as it is now: quote its markdown source exactly as the file has it`},
	} {
		_, err := h.svc.AgentFileComment(ctx, sh.Handle, c.file, c.quote, c.text, 0)
		if !errors.As(err, new(*Refusal)) || err.Error() != c.want {
			t.Errorf("%s: %v, want the refusal %q", c.name, err, c.want)
		}
	}
	d.noEvent(t)
	if got, want := h.reviewFiles(t, sh.Handle), []string{"docs/spec.md", "docs/plan.md"}; !slices.Equal(got, want) {
		t.Errorf("after the refusals, the review's files = %q, want %q", got, want)
	}

	// Once the owner opened it, it takes the agent's threads.
	r := d.waiting(t, sh.Handle, "../.private/notes.md")
	if _, err := h.svc.ApproveAccess(ctx, AccessByID(r.GetId())); err != nil {
		t.Fatal(err)
	}
	d.answered(t)
	d.event(t, &fc)
	if o, err := h.svc.AgentFileComment(ctx, sh.Handle, ".private/notes.md", "# Private", "Still needed?", 0); err != nil || o.File != ".private/notes.md" {
		t.Errorf("AgentFileComment on the approved file = %+v, %v; want a thread on it", o, err)
	}

	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil {
		t.Fatal(err)
	}
	var on []string
	for _, th := range read.Threads {
		on = append(on, read.Files[th.File])
	}
	if want := []string{"docs/plan.md", "", ".private/notes.md"}; !slices.Equal(on, want) {
		t.Errorf("the threads' files %q, want %q", on, want)
	}
}

// A file the review can't take any more is refused, as it opens without joining.
func TestAgentCommentOnAFullReview(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.share(t, "docs/spec.md")
	for i := range maxJoinedFiles {
		if _, err := h.st.AddReviewFile(ctx, sh.Handle, fmt.Sprintf("f%d.md", i), h.path(fmt.Sprintf("f%d.md", i)), maxJoinedFiles); err != nil {
			t.Fatal(err)
		}
	}
	_, err := h.svc.AgentFileComment(ctx, sh.Handle, "docs/plan.md", "**Redis**", "Why?", 0)
	if want := "docs/plan.md can't join the review, which holds 50 files besides the shared doc already"; !errors.As(err, new(*Refusal)) || err.Error() != want {
		t.Errorf("AgentFileComment = %v, want the refusal %q", err, want)
	}
}
