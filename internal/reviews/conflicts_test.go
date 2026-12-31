package reviews

import (
	"context"
	"crypto/sha256"
	"errors"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/files"
	"github.com/alijdens/shit-observer/internal/placement"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// Edit conflicts: the owner changes "nine" while the agent
// changed it to "eight".
const (
	conflictBlock  = "The café opens at nine."
	conflictTheirs = "The café opens at eight."
	conflictMine   = "The café opens at ten."
)

var conflictAgents = strings.Replace(editDoc, conflictBlock, conflictTheirs, 1)

// agentMerges sets the owner's setting as the service reads it at each conflict.
func (h *harness) agentMerges(on bool) {
	h.svc.agentMerges = func() bool { return on }
}

// conflict sends the owner's edit of conflictBlock in version 1 after the agent's change to it, with the
// setting on, and returns the reply and the events that came before it.
func (h *harness) conflict(t *testing.T, d *device, id, handle string) (*appv1.Response, []*appv1.Event) {
	t.Helper()
	h.agentMerges(true)
	h.write(t, "docs/spec.md", conflictAgents)
	return d.command(t, id, "EditDoc", editReq(handle, 1, editDoc, conflictBlock, conflictMine))
}

// eventOf returns the payload of the one event in evs of into's type, and the event's revision.
func eventOf[M proto.Message](t *testing.T, evs []*appv1.Event, into M) (M, uint64) {
	t.Helper()
	n, revision := 0, uint64(0)
	for _, ev := range evs {
		if ev.GetPayload().MessageIs(into) {
			if err := ev.GetPayload().UnmarshalTo(into); err != nil {
				t.Fatal(err)
			}
			revision = ev.GetRevision()
			n++
		}
	}
	if n != 1 {
		t.Fatalf("events %v, want one %T", evs, into)
	}
	return into, revision
}

// inAgents is s's range in conflictAgents, in UTF-16 code units.
func inAgents(s string) placement.Range {
	i := strings.Index(conflictAgents, s)
	return placement.RangeOf(conflictAgents, i, i+len(s))
}

func TestEditConflictOpensAThreadForTheAgent(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)
	_, done := h.startWait(sh.Handle)
	d.listening(t, nil, true)

	res, evs := h.conflict(t, d, "e1", sh.Handle)

	ev, revision := eventOf(t, evs, &appv1.ThreadCreated{})
	created := ev.GetThread()
	at := inAgents(conflictTheirs)
	want := &appv1.Thread{
		Id:        created.GetId(),
		Kind:      appv1.ThreadKind_THREAD_KIND_EDIT_CONFLICT,
		Anchor:    &appv1.Anchor{Version: 2, Start: uint64(at.Start), End: uint64(at.End), Quote: conflictTheirs},
		Placement: placementOf(created.GetId(), 2, unchanged, [2]uint64{uint64(at.Start), uint64(at.End)}),
		CreatedAt: created.GetCreatedAt(),
		Conflict:  &appv1.EditConflictTexts{Base: conflictBlock, Mine: conflictMine, Theirs: conflictTheirs},
	}
	if !proto.Equal(created, want) {
		t.Errorf("ThreadCreated %v, want %v", created, want)
	}
	wantReply(t, "EditDoc", res, &appv1.EditDocResponse{
		Outcome: &appv1.EditDocResponse_SentToAgent{SentToAgent: &appv1.EditSentToAgent{Thread: created.GetId()}},
		// Not the store's: the wait the conflict ends raises that one at any moment.
		Revision: revision,
	})
	if got := h.file(t, "docs/spec.md"); got != conflictAgents {
		t.Errorf("file %q, want the agent's", got)
	}
	wantVersions(t, h, sh.Handle, "file: "+editDoc, "file: "+conflictAgents)
	if es := h.edits(t, sh.Handle); len(es) != 0 {
		t.Errorf("edits %+v, want none", es)
	}

	if r := waited(t, done); r.err != nil || r.n != 1 {
		t.Fatalf("Wait = %d, %v; want the conflict", r.n, r.err)
	}
	if w, err := h.svc.Wait(ctx, sh.Handle); err != nil || w.Comments != 1 {
		t.Fatalf("Wait = %d, %v; want the conflict again until picked up", w.Comments, err)
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil {
		t.Fatal(err)
	}
	id := int64(created.GetId())
	if len(read.Threads) != 1 || read.Threads[0].Kind != store.EditConflict || !read.NewConflicts[id] || len(read.New) != 0 {
		t.Errorf("agent read %+v, want the conflict new", read)
	}
	if w, err := h.svc.pending(ctx, sh.Handle); err != nil || w.Comments != 0 {
		t.Errorf("pending after reading = %d, %v; want none", w.Comments, err)
	}
	if again, err := h.svc.AgentThreads(ctx, sh.Handle, 0); err != nil || again.NewConflicts[id] {
		t.Errorf("read again %+v, %v; want the conflict no longer new", again, err)
	}
	// After the ListeningChanged events of the waits.
	var picked appv1.CommentPickedUp
	for {
		var ev appv1.Event
		if d.receive(t, &ev); ev.GetPayload().UnmarshalTo(&picked) == nil {
			break
		}
	}
	if len(picked.GetComments()) != 0 || len(picked.GetThreads()) != 1 || picked.GetThreads()[0] != created.GetId() {
		t.Errorf("CommentPickedUp %v, want the conflict thread", &picked)
	}
	if got := h.thread(t, sh.Handle, created.GetId()); !got.GetPickedUp() {
		t.Errorf("thread %v, want it picked up", got)
	}
}

// The setting is read at each conflict: off, the conflict goes back to the owner as before.
func TestEditConflictFollowsTheSetting(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	if res, _ := h.conflict(t, d, "e1", sh.Handle); result(t, res, &appv1.EditDocResponse{}).GetSentToAgent() == nil {
		t.Fatalf("EditDoc with the setting on = %v, want it sent to the agent", res)
	}
	h.agentMerges(false)
	res, _ := d.command(t, "e2", "EditDoc", editReq(sh.Handle, 1, editDoc, conflictBlock, "The café opens at noon."))
	at := inAgents(conflictTheirs)
	want := &appv1.EditConflict{Version: 2, Range: &appv1.SourceRange{Start: uint64(at.Start), End: uint64(at.End)}}
	if got := result(t, res, &appv1.EditDocResponse{}).GetConflict(); !proto.Equal(got, want) {
		t.Fatalf("EditDoc with the setting off = %v, want conflict %v", res, want)
	}
	if ths, err := h.svc.Threads(context.Background(), sh.Handle); err != nil || len(ths) != 1 {
		t.Errorf("threads %+v, %v; want the first conflict only", ths, err)
	}
}

// A conflict that reaches past the edited block takes its whole passage: the agent joined the owner's
// list item with the next.
func TestEditConflictWidensToTheConflict(t *testing.T) {
	const doc = "# List\n\n- one two\n- three four\n"
	h := newHarness(t)
	sh := h.sharedAs(t, doc)
	d := h.connect(t)
	h.agentMerges(true)
	h.write(t, "docs/spec.md", "# List\n\n- one 2 3 four\n")
	res, _ := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, doc, "- one two", "- one deux"))
	id := result(t, res, &appv1.EditDocResponse{}).GetSentToAgent().GetThread()
	got := h.thread(t, sh.Handle, id)
	want := &appv1.EditConflictTexts{Base: "- one two\n- three", Mine: "- one deux\n- three", Theirs: "- one 2 3"}
	if !proto.Equal(got.GetConflict(), want) || got.GetAnchor().GetQuote() != want.Theirs {
		t.Errorf("conflict %v on %q, want %v on its theirs", got.GetConflict(), got.GetAnchor().GetQuote(), want)
	}
}

func TestEditConflictBounds(t *testing.T) {
	texts := len(conflictBlock) + len(conflictMine) + len(conflictTheirs)
	for _, tc := range []struct {
		name string
		set  func(b *Bounds)
		msg  string
	}{
		{"texts past the device-authored bytes", func(b *Bounds) { b.DeviceBytes = int64(texts) - 1 }, "the doc's edits can take at most"},
		{"a thread past the review's", func(b *Bounds) { b.Threads = 0 }, "A review can have at most 0 threads"},
		{"texts at the device-authored bytes", func(b *Bounds) { b.DeviceBytes = int64(texts) }, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			sh := h.sharedAs(t, editDoc)
			d := h.connect(t)
			tc.set(&h.svc.bounds)
			res, _ := h.conflict(t, d, "e1", sh.Handle)
			if tc.msg == "" {
				if result(t, res, &appv1.EditDocResponse{}).GetSentToAgent() == nil {
					t.Fatalf("EditDoc = %v, want it sent to the agent", res)
				}
				return
			}
			if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || !strings.Contains(res.GetError().GetMessage(), tc.msg) {
				t.Fatalf("EditDoc = %v, want FAILED_PRECONDITION %q", res, tc.msg)
			}
			if ths, err := h.svc.Threads(context.Background(), sh.Handle); err != nil || len(ths) != 0 {
				t.Errorf("threads %+v, %v; want none", ths, err)
			}
		})
	}
}

func TestConflictThreadsDontHoldUpFinish(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	if res, _ := h.conflict(t, h.connect(t), "e1", sh.Handle); res.GetError() != nil {
		t.Fatal(res)
	}
	if err := h.svc.Finish(ctx, sh.Handle, false); err != nil {
		t.Errorf("Finish with a conflict the agent hasn't read = %v, want it finished", err)
	}
}

// keepMine is the owner's edit that keeps their text over the passage the conflict thread th is on, in
// the version it was opened on, and settles it.
func keepMine(th *appv1.Thread, handle string) *appv1.EditDocRequest {
	a := th.GetAnchor()
	return &appv1.EditDocRequest{
		Review:      handle,
		BaseVersion: a.GetVersion(),
		Range:       &appv1.SourceRange{Start: a.GetStart(), End: a.GetEnd()},
		OldText:     a.GetQuote(),
		NewText:     th.GetConflict().GetMine(),
		Resolves:    proto.Uint64(th.GetId()),
	}
}

func TestEditDocSettlesAConflictThread(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	res, _ := h.conflict(t, d, "e1", sh.Handle)
	th := h.thread(t, sh.Handle, result(t, res, &appv1.EditDocResponse{}).GetSentToAgent().GetThread())
	d.subscribe(t, sh.Handle, nil)

	res, evs := d.command(t, "e2", "EditDoc", keepMine(th, sh.Handle))

	if got := result(t, res, &appv1.EditDocResponse{}).GetSaved().GetVersion(); got != 3 {
		t.Fatalf("Keep mine = %v, want saved as version 3", res)
	}
	mine := strings.Replace(conflictAgents, conflictTheirs, conflictMine, 1)
	if got := h.file(t, "docs/spec.md"); got != mine {
		t.Errorf("file %q, want %q", got, mine)
	}
	if len(evs) != 3 {
		t.Fatalf("events %v, want the owner's version, the unread edit and the thread resolved", evs)
	}
	rev := result(t, res, &appv1.EditDocResponse{}).GetRevision()
	resolved := oneEvent(t, evs[2:], rev, &appv1.ThreadUpdated{})
	if resolved.GetThread() != th.GetId() || resolved.GetResolvedBy() != appv1.Author_AUTHOR_OWNER || evs[0].GetRevision() != rev-2 {
		t.Errorf("events %v, want the owner's version, the unread edit, then thread %d resolved by the owner", evs, th.GetId())
	}
	wantUnreadEdits(t, "Keep mine", evs, &appv1.UnreadEdits{Count: 1})
}

func TestEditDocSettlingAConflictThatChangesNothing(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	res, _ := h.conflict(t, d, "e1", sh.Handle)
	th := h.thread(t, sh.Handle, result(t, res, &appv1.EditDocResponse{}).GetSentToAgent().GetThread())
	// Merge by hand, keeping the agent's text.
	req := keepMine(th, sh.Handle)
	req.NewText = conflictTheirs
	res, _ = d.command(t, "e2", "EditDoc", req)
	if got := result(t, res, &appv1.EditDocResponse{}).GetSaved().GetVersion(); got != 2 {
		t.Fatalf("EditDoc = %v, want saved as version 2, unchanged", res)
	}
	if got := h.thread(t, sh.Handle, th.GetId()); got.GetResolvedBy() != appv1.Author_AUTHOR_OWNER {
		t.Errorf("thread %v, want it resolved by the owner", got)
	}
}

// A settling edit that conflicts again goes back to the owner, who is settling it by hand: no new
// thread, and the one it names stays open.
func TestEditDocSettlingAConflictThatConflictsAgain(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	res, _ := h.conflict(t, d, "e1", sh.Handle)
	th := h.thread(t, sh.Handle, result(t, res, &appv1.EditDocResponse{}).GetSentToAgent().GetThread())
	h.write(t, "docs/spec.md", strings.Replace(conflictAgents, "eight", "seven", 1))

	res, _ = d.command(t, "e2", "EditDoc", keepMine(th, sh.Handle))

	if result(t, res, &appv1.EditDocResponse{}).GetConflict() == nil {
		t.Fatalf("EditDoc = %v, want a conflict for the owner", res)
	}
	ths, err := h.svc.Threads(context.Background(), sh.Handle)
	if err != nil || len(ths) != 1 || !ths[0].ResolvedAt.IsZero() {
		t.Errorf("threads %+v, %v; want the conflict thread alone, open", ths, err)
	}
}

// The save and the resolve are one: a write that fails leaves the thread open.
func TestEditDocSettlingAConflictIsOneTransaction(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	res, _ := h.conflict(t, d, "e1", sh.Handle)
	th := h.thread(t, sh.Handle, result(t, res, &appv1.EditDocResponse{}).GetSentToAgent().GetThread())
	h.svc.writeDoc = func(root, rel string, content []byte, was [sha256.Size]byte) error {
		return errors.New("disk full")
	}

	res, _ = d.command(t, "e2", "EditDoc", keepMine(th, sh.Handle))

	if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("EditDoc = %v, want FAILED_PRECONDITION", res)
	}
	if got := h.thread(t, sh.Handle, th.GetId()); got.GetResolvedAt() != nil {
		t.Errorf("thread %v, want it open", got)
	}
	h.svc.writeDoc = files.Write
}

func TestEditDocRefusesToSettleWhatIsntItsConflict(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.write(t, "docs/other.md", editDoc)
	other := h.share(t, "docs/other.md")
	sh := h.sharedAs(t, editDoc)
	d := h.connect(t)
	comment := d.createThread(t, "c", sh.Handle, &appv1.Anchor{Version: 1, Quote: "agent's"})
	h.agentMerges(true)
	h.write(t, "docs/other.md", conflictAgents)
	res, _ := d.command(t, "e1", "EditDoc", editReq(other.Handle, 1, editDoc, conflictBlock, conflictMine))
	elsewhere := result(t, res, &appv1.EditDocResponse{}).GetSentToAgent().GetThread()
	for _, tc := range []struct {
		name   string
		thread uint64
		msg    string
	}{
		{"another review's conflict", elsewhere, "the review has no thread"},
		{"a comment thread", comment.GetThread(), "isn't an edit conflict"},
		{"thread 0", 0, "the review has no thread 0"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			req := editReq(sh.Handle, 1, editDoc, conflictBlock, conflictMine)
			req.Resolves = proto.Uint64(tc.thread)
			res, _ := d.command(t, tc.name, "EditDoc", req)
			if res.GetError().GetCode() != appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT || !strings.Contains(res.GetError().GetMessage(), tc.msg) {
				t.Fatalf("EditDoc = %v, want INVALID_ARGUMENT %q", res, tc.msg)
			}
			if got := h.file(t, "docs/spec.md"); got != editDoc {
				t.Errorf("file %q, want it unchanged", got)
			}
		})
	}
	if ths, err := h.svc.Threads(ctx, other.Handle); err != nil || len(ths) != 1 || !ths[0].ResolvedAt.IsZero() {
		t.Errorf("the other review's threads %+v, %v; want its conflict open", ths, err)
	}
}

// The agent deleted the passage the owner edited: the thread holds what is left of it, placed where it
// was, and follows the doc's next versions.
// The agent deleted the paragraph the owner changed one word of: the thread widens to the nearest words the
// agent kept, so it follows them into the next version.
func TestEditConflictOnAPassageDeletedMeanwhile(t *testing.T) {
	const block, mine = "Opens at nine.", "Opens at ten."
	tests := []struct {
		name, doc, agents string
		// kept is the words of the agent's version the thread anchors to.
		kept string
	}{
		{name: "a paragraph between others", doc: "# T\n\nOpens at nine.\n\nEnd.", agents: "# T\n\nEnd.", kept: "End."},
		{name: "the last paragraph", doc: "# T\n\nOpens at nine.", agents: "# T\n\n", kept: "T"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			h := newHarness(t)
			sh := h.sharedAs(t, tc.doc)
			d := h.connect(t)
			h.agentMerges(true)
			h.write(t, "docs/spec.md", tc.agents)
			res, _ := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, tc.doc, block, mine))
			id := result(t, res, &appv1.EditDocResponse{}).GetSentToAgent().GetThread()
			got := h.thread(t, sh.Handle, id)
			c, a := got.GetConflict(), got.GetAnchor()
			if !strings.Contains(c.GetBase(), block) || c.GetMine() != strings.Replace(c.GetBase(), block, mine, 1) ||
				strings.TrimSpace(c.GetTheirs()) != tc.kept || a.GetQuote() != c.GetTheirs() || a.GetVersion() != 2 {
				t.Fatalf("conflict %v on %v, want the owner's paragraph against %q", c, a, tc.kept)
			}
			h.record(t, sh.Handle, "Intro.\n\n"+tc.agents)
			if p := h.thread(t, sh.Handle, id).GetPlacement(); p.GetVersion() != 3 || p.GetState() == detached {
				t.Errorf("placement %v, want it placed in version 3", p)
			}
		})
	}
}

// A conflict with an agent that emptied the doc leaves no passage for a thread, so it goes back to the owner.
func TestEditConflictOnADocDeletedMeanwhile(t *testing.T) {
	const doc = "# T\n\nOpens at nine."
	h := newHarness(t)
	sh := h.sharedAs(t, doc)
	d := h.connect(t)
	h.agentMerges(true)
	h.write(t, "docs/spec.md", "\n")
	res, _ := d.command(t, "e1", "EditDoc", editReq(sh.Handle, 1, doc, "Opens at nine.", "Opens at ten."))
	if got := result(t, res, &appv1.EditDocResponse{}).GetConflict(); got.GetVersion() != 2 {
		t.Fatalf("EditDoc = %v, want the conflict back in version 2", res)
	}
	if ths, err := h.svc.Threads(context.Background(), sh.Handle); err != nil || len(ths) != 0 {
		t.Errorf("threads %+v, %v; want none", ths, err)
	}
}
