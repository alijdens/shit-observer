package reviews

import (
	"context"
	"strconv"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// diagramDoc holds a Mermaid block that fails to draw, from 8 to 38.
const diagramDoc = "# Spec\n\n```mermaid\ngraph TD\n  A-->\n```\n"

var diagramIn = &appv1.Anchor{Version: 1, Start: 8, End: 38, Quote: "```mermaid\ngraph TD\n  A-->\n```"}

// connectNamed connects a browser paired with description, and returns its paired browser too.
func (h *harness) connectNamed(t *testing.T, description string) (*device, store.PairedBrowser) {
	t.Helper()
	b := channeltest.NewBrowser(t)
	p, err := h.st.PairBrowser(context.Background(), b.Key(), description)
	if err != nil {
		t.Fatal(err)
	}
	d, err := h.connectAs(t, b)
	if err != nil {
		t.Fatal(err)
	}
	return d, p
}

// report sends a render problem's report as the delivery id, and returns the reply and the events that
// came before it.
func (d *device) report(t *testing.T, id, handle string, a *appv1.Anchor, errText string) (*appv1.ReportRenderProblemResponse, []*appv1.Event) {
	t.Helper()
	res, evs := d.command(t, id, "ReportRenderProblem", &appv1.ReportRenderProblemRequest{
		Review: handle, Anchor: a, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID, Error: errText,
	})
	return result(t, res, &appv1.ReportRenderProblemResponse{}), evs
}

func TestReportRenderProblem(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, diagramDoc)
	chrome, chromeB := h.connectNamed(t, "Chrome on Android")
	firefox, firefoxB := h.connectNamed(t, "Firefox on Linux")
	chrome.snapshot(t, sh.Handle)
	// A comment thread on the same block isn't where reports go.
	chrome.createThread(t, "comment", sh.Handle, diagramIn)

	opened, evs := chrome.report(t, "1", sh.Handle, diagramIn, "Parse error on line 3")
	th := oneEvent(t, evs, 2, &appv1.ThreadCreated{}).GetThread()
	reporter := &appv1.Device{Id: chromeB.ID, Description: "Chrome on Android"}
	first := th.GetComments()
	if th.GetKind() != appv1.ThreadKind_THREAD_KIND_RENDER_PROBLEM || !proto.Equal(th.GetReporter(), reporter) ||
		len(first) != 1 || first[0].GetAuthor() != appv1.Author_AUTHOR_DEVICE || !proto.Equal(first[0].GetDevice(), reporter) ||
		first[0].GetText() != "Mermaid couldn't draw this diagram: Parse error on line 3" || first[0].GetPickedUp() {
		t.Errorf("reported %v, want a render problem by Chrome with its report, not picked up", th)
	}
	place := placementOf(th.GetId(), 1, unchanged, [2]uint64{8, 38})
	wantPlacements(t, "reported", []*appv1.ThreadPlacement{th.GetPlacement()}, place)
	if want := (&appv1.ReportRenderProblemResponse{Thread: th.GetId(), Comment: first[0].GetId(), Opened: true, Revision: 2}); !proto.Equal(opened, want) {
		t.Errorf("replied %v, want %v", opened, want)
	}

	// Another device on the same block and version adds its report.
	again, evs := firefox.report(t, "2", sh.Handle, diagramIn, "")
	if len(evs) != 0 {
		t.Errorf("events %v on a device not subscribed", evs)
	}
	var added appv1.CommentAdded
	if ev := chrome.event(t, &added); ev.GetRevision() != 3 {
		t.Errorf("CommentAdded at revision %d, want 3", ev.GetRevision())
	}
	second := added.GetComment()
	if second.GetThread() != th.GetId() || second.GetAuthor() != appv1.Author_AUTHOR_DEVICE || second.GetDevice().GetId() != firefoxB.ID ||
		second.GetText() != "Mermaid couldn't draw this diagram." {
		t.Errorf("second report %v, want Firefox's report added to Chrome's thread", second)
	}
	if want := (&appv1.ReportRenderProblemResponse{Thread: th.GetId(), Comment: second.GetId(), Revision: 3}); !proto.Equal(again, want) {
		t.Errorf("replied %v, want %v", again, want)
	}

	// The thread keeps its devices once they're unpaired.
	if _, err := h.st.RemovePairedBrowsers(ctx); err != nil {
		t.Fatal(err)
	}
	d := h.connect(t)
	snap := d.snapshot(t, sh.Handle)
	reported := proto.Clone(th).(*appv1.Thread)
	reported.Comments = append(reported.Comments, second)
	if len(snap.GetThreads()) != 2 || !proto.Equal(snap.GetThreads()[1], reported) {
		t.Errorf("snapshot threads %v, want the render problem as reported", snap.GetThreads())
	}
	v := result(t, d.call(t, "GetDocVersion", &appv1.GetDocVersionRequest{Review: sh.Handle, Version: 1}), &appv1.GetDocVersionResponse{})
	if ps := v.GetVersion().GetPlacements(); len(ps) != 2 || !proto.Equal(ps[1], place) {
		t.Errorf("GetDocVersion placements %v, want the render problem's %v", ps, place)
	}

	// Once resolved, a report on the block opens a thread of its own.
	if _, err := h.svc.ResolveThread(ctx, sh.Handle, int64(th.GetId()), store.Agent); err != nil {
		t.Fatal(err)
	}
	if next, _ := d.report(t, "3", sh.Handle, diagramIn, "x"); next.GetThread() == th.GetId() || !next.GetOpened() {
		t.Errorf("report after resolving %v, want a new thread", next)
	}
}

// A report made on an older version adds to the thread its block's placement there names.
func TestReportRenderProblemOnOlderVersion(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, diagramDoc)
	d := h.connect(t)
	th, _ := d.report(t, "1", sh.Handle, diagramIn, "e")
	h.record(t, sh.Handle, "# Spec\n\nIntro.\n\n```mermaid\ngraph TD\n  A-->\n```\n")
	wantPlacements(t, "after the edit", []*appv1.ThreadPlacement{h.thread(t, sh.Handle, th.GetThread()).GetPlacement()},
		placementOf(th.GetThread(), 2, unchanged, [2]uint64{16, 46}))

	if again, _ := d.report(t, "2", sh.Handle, diagramIn, "e"); again.GetThread() != th.GetThread() || again.GetOpened() {
		t.Errorf("report on version 1 = %v, want it added to %d", again, th.GetThread())
	}
	inV2 := &appv1.Anchor{Version: 2, Start: 16, End: 46, Quote: diagramIn.GetQuote()}
	if again, _ := d.report(t, "3", sh.Handle, inV2, "e"); again.GetThread() != th.GetThread() || again.GetOpened() {
		t.Errorf("report on version 2 = %v, want it added to %d", again, th.GetThread())
	}
	if n := len(h.thread(t, sh.Handle, th.GetThread()).GetComments()); n != 3 {
		t.Errorf("%d reports in the thread, want 3", n)
	}
}

// thread is the review's thread with id, as a device reads it.
func (h *harness) thread(t *testing.T, handle string, id uint64) *appv1.Thread {
	t.Helper()
	for _, th := range h.connect(t).snapshot(t, handle).GetThreads() {
		if th.GetId() == id {
			return th
		}
	}
	t.Fatalf("no thread %d", id)
	return nil
}

func TestReportRenderProblemCutsLongErrors(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, diagramDoc)
	d := h.connect(t)
	atBound := strings.Repeat("é", maxRenderError)
	for i, tc := range []struct{ sent, want string }{{atBound + "é", atBound + "…"}, {atBound, atBound}} {
		// Each report adds to the same thread.
		r, _ := d.report(t, strconv.Itoa(i), sh.Handle, diagramIn, tc.sent)
		if got := h.thread(t, sh.Handle, r.GetThread()).GetComments()[i].GetText(); got != "Mermaid couldn't draw this diagram: "+tc.want {
			t.Errorf("error of %d characters reported as %d, want %d", len([]rune(tc.sent)), len([]rune(got)), len([]rune(tc.want)))
		}
	}
}

func TestReportRenderProblemRefuses(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, diagramDoc)
	d := h.connect(t)
	for _, r := range []struct {
		name string
		req  *appv1.ReportRenderProblemRequest
		code appv1.ErrorCode
	}{
		{"unknown block", &appv1.ReportRenderProblemRequest{Review: sh.Handle, Anchor: diagramIn}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"empty quote", &appv1.ReportRenderProblemRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 1, End: 1}, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"unknown version", &appv1.ReportRenderProblemRequest{Review: sh.Handle, Anchor: &appv1.Anchor{Version: 2, Start: 8, End: 38, Quote: diagramIn.GetQuote()}, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID}, appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT},
		{"unknown review", &appv1.ReportRenderProblemRequest{Review: "unknown", Anchor: diagramIn, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID}, appv1.ErrorCode_ERROR_CODE_NOT_FOUND},
	} {
		if res, _ := d.command(t, r.name, "ReportRenderProblem", r.req); res.GetError().GetCode() != r.code {
			t.Errorf("%s: %v, want %s", r.name, res, r.code)
		}
	}
	report := &appv1.ReportRenderProblemRequest{Review: sh.Handle, Anchor: diagramIn, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID}
	if threads, err := h.svc.Threads(ctx, sh.Handle); err != nil || len(threads) != 0 {
		t.Errorf("threads after refusals %+v, %v; want none", threads, err)
	}
	if err := h.svc.EndReview(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	d.accepted(t, "ended", "ReportRenderProblem", report)
}

func TestOnlyTheReportingDeviceResolvesAsTheDevice(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, diagramDoc)
	reporter, other := h.connect(t), h.connect(t)
	th, _ := reporter.report(t, "1", sh.Handle, diagramIn, "e")
	comment := reporter.createThread(t, "2", sh.Handle, &appv1.Anchor{Version: 1, Start: 0, End: 6, Quote: "# Spec"})
	reporter.snapshot(t, sh.Handle)

	for _, r := range []struct {
		name string
		d    *device
		id   uint64
	}{{"another device", other, th.GetThread()}, {"a comment thread", reporter, comment.GetThread()}} {
		res, _ := r.d.command(t, r.name, "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: r.id, BlockDraws: true})
		if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("%s resolving as the device: %v, want INVALID_ARGUMENT", r.name, res)
		}
	}
	res, evs := reporter.command(t, "3", "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: th.GetThread(), BlockDraws: true})
	resolved := oneEvent(t, evs, 3, &appv1.ThreadUpdated{})
	if resolved.GetThread() != th.GetThread() || resolved.GetResolvedBy() != appv1.Author_AUTHOR_DEVICE || resolved.GetResolvedAt() == nil {
		t.Errorf("resolved %v, want thread %d resolved by the device", resolved, th.GetThread())
	}
	wantReply(t, "ResolveThread", res, &appv1.ResolveThreadResponse{Revision: 3})
	if got := h.thread(t, sh.Handle, th.GetThread()); got.GetResolvedBy() != resolved.GetResolvedBy() || !proto.Equal(got.GetResolvedAt(), resolved.GetResolvedAt()) {
		t.Errorf("snapshot thread %v, want resolved as %v", got, resolved)
	}
}

// The reporting device may not have seen the resolve and the reopen, so it doesn't resolve again.
func TestDeviceDoesntResolveAReopenedRenderProblem(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, diagramDoc)
	reporter := h.connect(t)
	th, _ := reporter.report(t, "1", sh.Handle, diagramIn, "e")
	if _, err := h.svc.ResolveThread(ctx, sh.Handle, int64(th.GetThread()), store.Agent); err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.ReopenThread(ctx, sh.Handle, int64(th.GetThread())); err != nil {
		t.Fatal(err)
	}
	reporter.snapshot(t, sh.Handle)

	res, evs := reporter.command(t, "2", "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: th.GetThread(), BlockDraws: true})
	if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT || len(evs) != 0 {
		t.Errorf("device resolving a reopened render problem: %v, %v; want INVALID_ARGUMENT and no event", res, evs)
	}
	if got := h.thread(t, sh.Handle, th.GetThread()); got.GetResolvedAt() != nil {
		t.Errorf("thread %v, want it open", got)
	}
}

func TestAgentHearsRenderProblems(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, diagramDoc)
	th, _ := h.connect(t).report(t, "1", sh.Handle, diagramIn, "e")
	if w, err := h.svc.Wait(ctx, sh.Handle); err != nil || w.Comments != 1 {
		t.Fatalf("Wait = %d, %v; want the report", w.Comments, err)
	}
	if err := h.svc.Finish(ctx, sh.Handle, false); err == nil {
		t.Error("finished with a report the agent hasn't read")
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil {
		t.Fatal(err)
	}
	report := int64(th.GetComment())
	if len(read.Threads) != 1 || read.Threads[0].Kind != store.RenderProblem || !read.New[report] {
		t.Errorf("agent read %+v, want the render problem with its report new", read)
	}
	if w, err := h.svc.pending(ctx, sh.Handle); err != nil || w.Comments != 0 {
		t.Errorf("pending after reading = %d, %v; want none", w.Comments, err)
	}
}
