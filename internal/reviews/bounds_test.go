package reviews

import (
	"context"
	"fmt"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// boundsDoc has a passage to comment on and a Mermaid block that fails to draw; its text is ASCII, so
// its characters are its bytes.
const boundsDoc = "# Spec\n\nUse **Redis** for the cache.\n\n```mermaid\ngraph TD\n  A-->\n```\n"

var (
	redis   = &appv1.Anchor{Version: 1, Quote: "**Redis**"}
	diagram = &appv1.Anchor{Version: 1, Quote: "```mermaid\ngraph TD\n  A-->\n```"}
)

// mermaidReport is the start of a report the instance words for a Mermaid block, before the error.
const mermaidReport = "Mermaid couldn't draw this diagram: "

// boundsHarness shares boundsDoc with the default bounds changed by set, and connects a device.
func boundsHarness(t *testing.T, set func(*Bounds)) (*harness, Shared, *device) {
	t.Helper()
	h := newHarness(t)
	set(&h.svc.bounds)
	sh := h.sharedAs(t, boundsDoc)
	return h, sh, h.connect(t)
}

func createReq(handle string, a *appv1.Anchor, text string) *appv1.CreateThreadRequest {
	return &appv1.CreateThreadRequest{Review: handle, Anchor: a, Text: text}
}

func replyReq(handle string, thread uint64, text string) *appv1.ReplyRequest {
	return &appv1.ReplyRequest{Review: handle, Thread: thread, Text: text}
}

func reportReq(handle string, a *appv1.Anchor, errText string) *appv1.ReportRenderProblemRequest {
	return &appv1.ReportRenderProblemRequest{Review: handle, Anchor: a, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID, Error: errText}
}

// accepted sends a command and checks it was carried out.
func (d *device) accepted(t *testing.T, id, method string, req proto.Message) *appv1.Response {
	t.Helper()
	res, _ := d.command(t, id, method, req)
	if res.GetError() != nil {
		t.Fatalf("%s: %v, want it carried out", id, res)
	}
	return res
}

// refused sends a command and checks it was refused as past a bound, saying msg, and that it wrote
// nothing: the review's revision, threads and comments are as before.
func (h *harness) refused(t *testing.T, d *device, handle, id, method string, req proto.Message, msg string) {
	t.Helper()
	before := h.held(t, handle)
	res, _ := d.command(t, id, method, req)
	if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || res.GetError().GetMessage() != msg {
		t.Errorf("%s: %v, want FAILED_PRECONDITION %q", id, res, msg)
	}
	if after := h.held(t, handle); after != before {
		t.Errorf("%s: the review went from %+v to %+v, want it unchanged", id, before, after)
	}
}

type held struct{ revision, threads, comments int64 }

func (h *harness) held(t *testing.T, handle string) held {
	t.Helper()
	ctx := context.Background()
	r, err := h.st.Review(ctx, handle)
	if err != nil {
		t.Fatal(err)
	}
	ths, err := h.st.Threads(ctx, handle, store.SharedDoc)
	if err != nil {
		t.Fatal(err)
	}
	out := held{revision: r.Revision, threads: int64(len(ths))}
	for _, th := range ths {
		out.comments += int64(len(th.Comments))
	}
	return out
}

func threadOf(t *testing.T, res *appv1.Response) uint64 {
	t.Helper()
	return result(t, res, &appv1.CreateThreadResponse{}).GetThread()
}

// Comments count in UTF-16 code units: the emoji counts 2.
func TestCommentLengthBound(t *testing.T) {
	ctx := context.Background()
	h, sh, d := boundsHarness(t, func(b *Bounds) { b.Comment = len(mermaidReport) + 5 })
	// 41 characters, then 42; in runes they would both fit, in bytes neither.
	atBound, past := strings.Repeat("x", 39)+"🙂", strings.Repeat("x", 40)+"🙂"
	msg := "A comment can be at most 41 characters"

	th := threadOf(t, d.accepted(t, "create at bound", "CreateThread", createReq(sh.Handle, redis, atBound)))
	h.refused(t, d, sh.Handle, "create past", "CreateThread", createReq(sh.Handle, redis, past), msg)
	d.accepted(t, "reply at bound", "Reply", replyReq(sh.Handle, th, atBound))
	h.refused(t, d, sh.Handle, "reply past", "Reply", replyReq(sh.Handle, th, past), msg)
	d.accepted(t, "report at bound", "ReportRenderProblem", reportReq(sh.Handle, diagram, "123🙂"))
	h.refused(t, d, sh.Handle, "report past", "ReportRenderProblem", reportReq(sh.Handle, diagram, "1234🙂"), msg)

	if _, err := h.svc.AgentReply(ctx, sh.Handle, int64(th), past); err != nil {
		t.Errorf("the agent's reply past the bound: %v, want it added", err)
	}
	if _, _, err := h.svc.AgentComment(ctx, sh.Handle, "the cache", past, 0); err != nil {
		t.Errorf("the agent's thread past the bound: %v, want it opened", err)
	}
}

// A new thread's quote is bounded; a render problem's, its block's whole source, isn't.
func TestQuoteLengthBound(t *testing.T) {
	h, sh, d := boundsHarness(t, func(b *Bounds) { b.Quote = 9 })
	d.accepted(t, "at bound", "CreateThread", createReq(sh.Handle, redis, "Why?"))
	h.refused(t, d, sh.Handle, "past", "CreateThread", createReq(sh.Handle, &appv1.Anchor{Version: 1, Quote: "**Redis** "}, "Why?"),
		"A passage to comment on can be at most 9 characters")
	d.accepted(t, "report", "ReportRenderProblem", reportReq(sh.Handle, diagram, "x"))
}

// The agent's comments count towards a thread's, and it may add past the bound.
func TestThreadCommentsBound(t *testing.T) {
	ctx := context.Background()
	h, sh, d := boundsHarness(t, func(b *Bounds) { b.ThreadComments = 3 })
	msg := "A thread can have at most 3 comments"
	th := threadOf(t, d.accepted(t, "create", "CreateThread", createReq(sh.Handle, redis, "Why?")))
	if _, err := h.svc.AgentReply(ctx, sh.Handle, int64(th), "Because."); err != nil {
		t.Fatal(err)
	}
	d.accepted(t, "third", "Reply", replyReq(sh.Handle, th, "And?"))
	h.refused(t, d, sh.Handle, "fourth", "Reply", replyReq(sh.Handle, th, "Well?"), msg)
	if _, err := h.svc.AgentReply(ctx, sh.Handle, int64(th), "Still because."); err != nil {
		t.Errorf("the agent's reply past the bound: %v, want it added", err)
	}

	for i, id := range []string{"report 1", "report 2", "report 3"} {
		res := d.accepted(t, id, "ReportRenderProblem", reportReq(sh.Handle, diagram, "x"))
		if opened := result(t, res, &appv1.ReportRenderProblemResponse{}).GetOpened(); opened != (i == 0) {
			t.Fatalf("%s opened a thread: %v", id, opened)
		}
	}
	h.refused(t, d, sh.Handle, "report 4", "ReportRenderProblem", reportReq(sh.Handle, diagram, "x"), msg)
}

// An ended review stays open, so its bounds hold as for any other.
func TestEndedOverBounds(t *testing.T) {
	ctx := context.Background()
	h, sh, d := boundsHarness(t, func(b *Bounds) { b.Comment = 5 })
	th, _, err := h.svc.AgentComment(ctx, sh.Handle, "the cache", "Which cache?", 0)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.svc.EndReview(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	h.refused(t, d, sh.Handle, "comment past", "Reply", replyReq(sh.Handle, uint64(th.ID), "Longer"), "A comment can be at most 5 characters")
}

// The agent's threads and resolved ones count towards a review's, and the agent may open one past the
// bound.
func TestThreadsBound(t *testing.T) {
	ctx := context.Background()
	h, sh, d := boundsHarness(t, func(b *Bounds) { b.Threads = 3 })
	msg := "A review can have at most 3 threads, resolved ones included"
	first := threadOf(t, d.accepted(t, "first", "CreateThread", createReq(sh.Handle, redis, "Why?")))
	if _, _, err := h.svc.AgentComment(ctx, sh.Handle, "the cache", "Which cache?", 0); err != nil {
		t.Fatal(err)
	}
	d.accepted(t, "third", "ReportRenderProblem", reportReq(sh.Handle, diagram, "x"))
	d.accepted(t, "resolve", "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: first})
	h.refused(t, d, sh.Handle, "fourth", "CreateThread", createReq(sh.Handle, redis, "Again?"), msg)
	// The render problem took the block's range; one on another range would open a thread.
	h.refused(t, d, sh.Handle, "fourth report", "ReportRenderProblem", reportReq(sh.Handle, &appv1.Anchor{Version: 1, Quote: "# Spec"}, "x"), msg)
	d.accepted(t, "reply", "Reply", replyReq(sh.Handle, first, "Still?"))
	if _, _, err := h.svc.AgentComment(ctx, sh.Handle, "Use", "Use?", 0); err != nil {
		t.Errorf("the agent's thread past the bound: %v, want it opened", err)
	}
}

// What devices sent counts in UTF-8 bytes, the command's own text and quote included; the agent's
// comments and the quotes of its threads don't count.
func TestDeviceBytesBound(t *testing.T) {
	ctx := context.Background()
	h, sh, d := boundsHarness(t, func(b *Bounds) { b.DeviceBytes = 30 })
	msg := "A review's comments, the passages they quote and the doc's edits can take at most 30 bytes in all"
	// 9 bytes of quote and 10 of text.
	th := threadOf(t, d.accepted(t, "create", "CreateThread", createReq(sh.Handle, redis, "Café 🙂")))
	if _, err := h.svc.AgentReply(ctx, sh.Handle, int64(th), "A long answer from the agent."); err != nil {
		t.Fatal(err)
	}
	if _, _, err := h.svc.AgentComment(ctx, sh.Handle, "# Spec", "A long comment from the agent.", 0); err != nil {
		t.Fatal(err)
	}
	cache := &appv1.Anchor{Version: 1, Quote: "the cache"}
	// Its text alone would fit; with its quote it takes the review to 31.
	h.refused(t, d, sh.Handle, "quote past", "CreateThread", createReq(sh.Handle, cache, "abc"), msg)
	d.accepted(t, "at bound", "CreateThread", createReq(sh.Handle, cache, "ab"))
	h.refused(t, d, sh.Handle, "reply past", "Reply", replyReq(sh.Handle, th, "x"), msg)
	h.refused(t, d, sh.Handle, "report past", "ReportRenderProblem", reportReq(sh.Handle, diagram, "x"), msg)
	if _, err := h.svc.AgentReply(ctx, sh.Handle, int64(th), "More."); err != nil {
		t.Errorf("the agent's reply past the bound: %v, want it added", err)
	}
}

// A report counts with its block's whole source when it opens a render problem, and alone when it is
// added to an open one.
func TestReportBytesBound(t *testing.T) {
	opening := int64(len(diagram.Quote) + len(mermaidReport))
	h, sh, d := boundsHarness(t, func(b *Bounds) { b.DeviceBytes = opening + 3 })
	// Its report alone would fit; with the block's source it takes the review one byte past.
	h.refused(t, d, sh.Handle, "open past", "ReportRenderProblem", reportReq(sh.Handle, diagram, "abcd"),
		fmt.Sprintf("A review's comments, the passages they quote and the doc's edits can take at most %d bytes in all", opening+3))
	d.accepted(t, "open at bound", "ReportRenderProblem", reportReq(sh.Handle, diagram, "abc"))

	added := opening + 1 + int64(len(mermaidReport)) + 3
	h, sh, d = boundsHarness(t, func(b *Bounds) { b.DeviceBytes = added })
	d.accepted(t, "open", "ReportRenderProblem", reportReq(sh.Handle, diagram, "x"))
	h.refused(t, d, sh.Handle, "added past", "ReportRenderProblem", reportReq(sh.Handle, diagram, "abcd"),
		fmt.Sprintf("A review's comments, the passages they quote and the doc's edits can take at most %d bytes in all", added))
	d.accepted(t, "added at bound", "ReportRenderProblem", reportReq(sh.Handle, diagram, "abc"))
}

func TestSnapshotCarriesTheBounds(t *testing.T) {
	_, sh, d := boundsHarness(t, func(b *Bounds) { b.Comment, b.Quote = 12, 34 })
	want := &appv1.ContentBounds{Comment: 12, Quote: 34}
	if got := d.snapshot(t, sh.Handle).GetBounds(); !proto.Equal(got, want) {
		t.Errorf("snapshot bounds %v, want %v", got, want)
	}
}

func TestBoundWords(t *testing.T) {
	for _, tc := range []struct{ got, want string }{
		{thousands(20_000), "20,000"},
		{thousands(1_234_567), "1,234,567"},
		{thousands(200), "200"},
		{size(4 << 20), "4 MiB"},
		{size(3 << 10), "3 KiB"},
		{size(1500), "1,500 bytes"},
	} {
		if tc.got != tc.want {
			t.Errorf("got %q, want %q", tc.got, tc.want)
		}
	}
}
