package reviews

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

func guestThreadReq(handle string, a *appv1.Anchor, name, text string) *appv1.CreateThreadRequest {
	return &appv1.CreateThreadRequest{Review: handle, Anchor: a, Text: text, GuestName: name}
}

func guestReplyReq(handle string, thread uint64, name, text string) *appv1.ReplyRequest {
	return &appv1.ReplyRequest{Review: handle, Thread: thread, Text: text, GuestName: name}
}

// Everyone in the review sees a guest's comment as it arrives, under its name, and only its writer and the owner
// that it waits.
func TestAGuestsCommentReachesEveryoneAsItsOwn(t *testing.T) {
	h := newSharingHarness(t)
	sh := h.sharedAs(t, specV1)
	owner := h.connect(t)
	owner.shareReview(t, sh.Handle)
	writer, _ := h.letIn(t, sh.Handle)
	other, _ := h.letIn(t, sh.Handle)
	for _, d := range []*device{owner, writer, other} {
		d.snapshot(t, sh.Handle)
	}
	// check holds what each of them has of the comment to who they are.
	check := func(what string, got map[*device]*appv1.Comment, text string) {
		t.Helper()
		for d, want := range map[*device]*appv1.Comment{owner: {Waiting: true}, writer: {Waiting: true, Own: true}, other: {}} {
			c := got[d]
			want.Id, want.Thread, want.CreatedAt = c.GetId(), c.GetThread(), c.GetCreatedAt()
			want.Author, want.GuestName, want.Text = appv1.Author_AUTHOR_GUEST, "Ana B.", text
			if !proto.Equal(c, want) {
				t.Errorf("%s: got %v, want %v", what, c, want)
			}
		}
	}

	res, evs := writer.command(t, "t", "CreateThread", guestThreadReq(sh.Handle, redisInV1, " \u202eAna\n B.\t", "Why?"))
	th := result(t, res, &appv1.CreateThreadResponse{})
	created := map[*device]*appv1.Comment{writer: oneEvent(t, evs, th.GetRevision(), &appv1.ThreadCreated{}).GetThread().GetComments()[0]}
	for _, d := range []*device{owner, other} {
		created[d] = oneEvent(t, d.events(t), th.GetRevision(), &appv1.ThreadCreated{}).GetThread().GetComments()[0]
	}
	check("the thread", created, "Why?")

	res, evs = writer.command(t, "r", "Reply", guestReplyReq(sh.Handle, th.GetThread(), "Ana B.", "And how?"))
	reply := result(t, res, &appv1.ReplyResponse{})
	added := map[*device]*appv1.Comment{writer: oneEvent(t, evs, reply.GetRevision(), &appv1.CommentAdded{}).GetComment()}
	for _, d := range []*device{owner, other} {
		added[d] = oneEvent(t, d.events(t), reply.GetRevision(), &appv1.CommentAdded{}).GetComment()
	}
	check("the reply", added, "And how?")

	arriving := map[*device]*appv1.Comment{}
	for _, d := range []*device{owner, writer, other} {
		arriving[d] = d.snapshot(t, sh.Handle).GetThreads()[0].GetComments()[1]
	}
	check("the snapshot", arriving, "And how?")

	result(t, h.connect(t).call(t, "StopSharing", &appv1.StopSharingRequest{Review: sh.Handle}), &appv1.StopSharingResponse{})
	if cs := h.connect(t).snapshot(t, sh.Handle).GetThreads()[0].GetComments(); len(cs) != 2 || !proto.Equal(cs[1], added[owner]) {
		t.Errorf("once sharing stopped the comments are %v, want both as before", cs)
	}
}

// A name in the owner's request makes nothing a guest's.
func TestTheOwnersCommentIsTheirsWhateverItSays(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	th := threadOf(t, d.accepted(t, "t", "CreateThread", guestThreadReq(sh.Handle, redisInV1, "Ana", "Why?")))
	d.accepted(t, "r", "Reply", guestReplyReq(sh.Handle, th, "Ana", "And how?"))
	for _, c := range h.thread(t, sh.Handle, th).GetComments() {
		if c.GetAuthor() != appv1.Author_AUTHOR_OWNER || c.GetGuestName() != "" || c.GetWaiting() {
			t.Errorf("the owner's comment is %v", c)
		}
	}
}

func TestEveryAuthorHasItsOwnInTheApp(t *testing.T) {
	seen := map[appv1.Author]store.Author{}
	for _, a := range store.Authors {
		m := authors[a]
		if other, ok := seen[m]; ok || m == appv1.Author_AUTHOR_UNSPECIFIED {
			t.Errorf("%q is sent as %v, as %q is", a, m, other)
		}
		seen[m] = a
	}
}

func TestGuestName(t *testing.T) {
	longest := strings.Repeat("x", 58) + "🙂"
	for in, want := range map[string]string{
		"Ana":                            "Ana",
		"  Ana  B. ":                     "Ana  B.",
		"\u202e \x00A\u2066na\u2028\r\n": "Ana",
		longest:                          longest,
		" " + longest + "\x7f":           longest,
	} {
		if got, err := guestName(in); err != nil || got != want {
			t.Errorf("guestName(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, in := range []string{"", "  ", "\u202e\n", longest + "x"} {
		if got, err := guestName(in); err == nil {
			t.Errorf("guestName(%q) = %q, want it refused", in, got)
		}
	}
}

func TestAGuestCommentsUnderAName(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	guest := h.guest(t, sh.Handle)
	th := threadOf(t, guest.accepted(t, "t", "CreateThread", guestThreadReq(sh.Handle, redisInV1, "Ana", "Why?")))
	before := h.held(t, sh.Handle)
	for method, req := range map[string]proto.Message{
		"CreateThread": guestThreadReq(sh.Handle, redisInV1, " ", "Why?"),
		"Reply":        guestReplyReq(sh.Handle, th, " ", "Why?"),
	} {
		res, _ := guest.command(t, "nameless "+method, method, req)
		if e := res.GetError(); e.GetCode() != appv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT || e.GetMessage() != "A comment needs your name" {
			t.Errorf("%s with no name = %v, want it refused for that", method, res)
		}
	}
	if after := h.held(t, sh.Handle); after != before {
		t.Errorf("the review went from %+v to %+v, want it unchanged", before, after)
	}
}

// A guest replies where it can read, and any other thread doesn't exist for it.
func TestAGuestRepliesOnlyInThreadsItGets(t *testing.T) {
	h := newHarness(t)
	h.fileTree(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.sharedAs(t, editDoc)
	owner := h.connect(t)
	agents := &appv1.Anchor{Version: 1, Quote: "agent's"}
	onDoc := threadOf(t, owner.accepted(t, "doc", "CreateThread", createReq(sh.Handle, agents, "Why?")))
	reported, _ := owner.report(t, "report", sh.Handle, &appv1.Anchor{Version: 1, Quote: "nine"}, "x")
	opened(t, h.openFile(t, sh.Handle, "", "docs/plan.md"))
	onPlan := result(t, owner.accepted(t, "plan", "CreateFileThread", &appv1.CreateFileThreadRequest{
		Review: sh.Handle, Path: "docs/plan.md", Anchor: &appv1.Anchor{Version: 2, Quote: "**Redis**"}, Text: "Why?",
	}), &appv1.CreateFileThreadResponse{}).GetThread()
	res, _ := h.conflict(t, owner, "conflict", sh.Handle)
	onConflict := result(t, res, &appv1.EditDocResponse{}).GetSentToAgent().GetThread()
	other := h.share(t, "docs/other.md")
	onOther := &appv1.Anchor{Version: 1, Quote: "Other"}
	elsewhere := threadOf(t, owner.accepted(t, "other", "CreateThread", createReq(other.Handle, onOther, "Why?")))

	guest := h.guest(t, sh.Handle)
	for name, thread := range map[string]uint64{"the doc's": onDoc, "a render problem": reported.GetThread()} {
		guest.accepted(t, name, "Reply", guestReplyReq(sh.Handle, thread, "Ana", "Hm"))
	}
	if onPlan == 0 || onConflict == 0 || elsewhere == 0 {
		t.Fatalf("threads %d, %d and %d, want one of each", onPlan, onConflict, elsewhere)
	}
	for name, thread := range map[string]uint64{"another file's": onPlan, "an edit conflict's": onConflict, "another review's": elsewhere, "none": 999} {
		res, _ := guest.command(t, name, "Reply", guestReplyReq(sh.Handle, thread, "Ana", "Hm"))
		want := fmt.Sprintf("review %q has no thread %d", sh.Handle, thread)
		if e := res.GetError(); e.GetCode() != appv1.ErrorCode_ERROR_CODE_NOT_FOUND || e.GetMessage() != want {
			t.Errorf("a reply in %s thread = %v, want NOT_FOUND %q", name, res, want)
		}
	}
	for method, req := range map[string]proto.Message{
		"CreateThread": guestThreadReq(other.Handle, onOther, "Ana", "Hm"),
		"Reply":        guestReplyReq(other.Handle, elsewhere, "Ana", "Hm"),
	} {
		res, _ := guest.command(t, "in the other "+method, method, req)
		wantError(t, res, appv1.ErrorCode_ERROR_CODE_NOT_FOUND)
	}
}

// What the doc held before it was shared may be what the owner took out of it for that.
func TestAGuestsPassageIsOfAVersionSinceTheReviewWasShared(t *testing.T) {
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	h.record(t, sh.Handle, specV2)
	guest := h.guest(t, sh.Handle)
	h.record(t, sh.Handle, specV3)
	at := func(version uint64, quote string) *appv1.CreateThreadRequest {
		return guestThreadReq(sh.Handle, &appv1.Anchor{Version: version, Quote: quote}, "Ana", "Why?")
	}
	guest.accepted(t, "the version shared", "CreateThread", at(2, "**Redis**"))
	guest.accepted(t, "a later one", "CreateThread", at(3, "session"))
	h.refused(t, guest, sh.Handle, "not in the doc", "CreateThread", at(2, "session"), "The passage wasn't found in version 2 of the doc")
	h.refused(t, guest, sh.Handle, "an earlier one", "CreateThread", at(1, "**Redis**"), "The passage wasn't found in version 1 of the doc")
}

// guestBoundsHarness is boundsHarness with a guest, and the owner's thread it replies in.
func guestBoundsHarness(t *testing.T, set func(*Bounds)) (h *harness, sh Shared, owner, guest *device, thread uint64) {
	t.Helper()
	h, sh, owner = boundsHarness(t, set)
	thread = threadOf(t, owner.accepted(t, "owner's", "CreateThread", createReq(sh.Handle, redis, "Why?")))
	return h, sh, owner, h.guest(t, sh.Handle), thread
}

// The guests of a review fill a thread together, and the owner goes on in it.
func TestGuestsAtTheirCommentsInAThread(t *testing.T) {
	h, sh, owner, guest, th := guestBoundsHarness(t, func(b *Bounds) { b.ThreadComments, b.Guests.ThreadComments = 2, 2 })
	guest.accepted(t, "first", "Reply", guestReplyReq(sh.Handle, th, "Ana", "1"))
	another := h.guest(t, sh.Handle)
	another.accepted(t, "second", "Reply", guestReplyReq(sh.Handle, th, "Bo", "2"))
	h.refused(t, guest, sh.Handle, "third", "Reply", guestReplyReq(sh.Handle, th, "Ana", "3"), "Guests can write at most 2 comments in one thread")
	owner.accepted(t, "owner's reply", "Reply", replyReq(sh.Handle, th, "Still mine"))
	h.refused(t, owner, sh.Handle, "owner's third", "Reply", replyReq(sh.Handle, th, "x"), "A thread can have at most 2 comments")
}

func TestGuestsAtTheirThreads(t *testing.T) {
	h, sh, owner, guest, th := guestBoundsHarness(t, func(b *Bounds) { b.Threads, b.Guests.Threads = 2, 1 })
	guest.accepted(t, "first", "CreateThread", guestThreadReq(sh.Handle, redis, "Ana", "1"))
	h.refused(t, guest, sh.Handle, "second", "CreateThread", guestThreadReq(sh.Handle, redis, "Ana", "2"), "Guests can start at most 1 threads in a review, resolved ones included")
	guest.accepted(t, "a reply", "Reply", guestReplyReq(sh.Handle, th, "Ana", "3"))
	owner.accepted(t, "owner's second", "CreateThread", createReq(sh.Handle, redis, "Mine"))
	h.refused(t, owner, sh.Handle, "owner's third", "CreateThread", createReq(sh.Handle, redis, "x"), "A review can have at most 2 threads, resolved ones included")
}

// Names and the quotes of guests' threads take of the guests' bytes, and none of the owner's.
func TestGuestsAtTheirBytes(t *testing.T) {
	const quote, name = len("**Redis**"), len("Ana")
	edit := "Use **Valkey** for it."
	ownersBytes := int64(quote + len("Why?") + len("Mine") + len("And?") + quote + len(edit))
	h, sh, owner, guest, th := guestBoundsHarness(t, func(b *Bounds) {
		b.Guests.Bytes = int64(quote + name + 40 + name + 1)
		b.DeviceBytes = ownersBytes
	})
	msg := "What guests write in a review, with their names and the passages they quote, can take at most 56 bytes in all"
	h.refused(t, guest, sh.Handle, "a thread past them", "CreateThread", guestThreadReq(sh.Handle, redis, "Ana", strings.Repeat("x", 45)), msg)
	guest.accepted(t, "a thread", "CreateThread", guestThreadReq(sh.Handle, redis, "Ana", strings.Repeat("x", 40)))
	h.refused(t, guest, sh.Handle, "a reply past them", "Reply", guestReplyReq(sh.Handle, th, "Ana", "12"), msg)
	guest.accepted(t, "a reply", "Reply", guestReplyReq(sh.Handle, th, "Ana", "1"))

	owner.accepted(t, "owner's reply", "Reply", replyReq(sh.Handle, th, "And?"))
	owner.accepted(t, "owner's thread", "CreateThread", createReq(sh.Handle, redis, "Mine"))
	owner.accepted(t, "owner's edit", "EditDoc", editReq(sh.Handle, 1, boundsDoc, "Use **Redis** for the cache.", edit))
}

func TestAGuestsTextAndQuoteAreBoundAsTheOwners(t *testing.T) {
	h, sh, _, guest, th := guestBoundsHarness(t, func(b *Bounds) { b.Comment, b.Quote = 4, 9 })
	long := "A comment can be at most 4 characters"
	h.refused(t, guest, sh.Handle, "thread", "CreateThread", guestThreadReq(sh.Handle, redis, "Ana", "12345"), long)
	h.refused(t, guest, sh.Handle, "reply", "Reply", guestReplyReq(sh.Handle, th, "Ana", "12345"), long)
	h.refused(t, guest, sh.Handle, "quote", "CreateThread", guestThreadReq(sh.Handle, &appv1.Anchor{Version: 1, Quote: "**Redis** "}, "Ana", "1"),
		"A passage to comment on can be at most 9 characters")
}

// A guest's comment would hand the link to the agent as any other text does, and its name goes with it.
func TestAGuestsTextHoldsNoShareLink(t *testing.T) {
	h := newSharingHarness(t)
	sh := h.sharedAs(t, specV1)
	owner := h.connect(t)
	link := owner.sharedLink(t, sh.Handle)
	th := owner.createThread(t, "t", sh.Handle, redisInV1).GetThread()
	guest, _ := h.letIn(t, sh.Handle)
	tail := link[len(link)-50:]
	for what, c := range map[string][2]string{"the text": {"Ana", "See " + link}, "the name": {tail, "Hi"}} {
		h.refused(t, guest, sh.Handle, "a thread with it in "+what, "CreateThread", guestThreadReq(sh.Handle, redisInV1, c[0], c[1]), errShareLink.Error())
		h.refused(t, guest, sh.Handle, "a reply with it in "+what, "Reply", guestReplyReq(sh.Handle, th, c[0], c[1]), errShareLink.Error())
	}
}

// The owner has the review's whole life left to see a comment.
func TestAGuestsCommentIsAUseOfTheReview(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	guest := h.guest(t, sh.Handle)
	used := func(what string, want bool) {
		t.Helper()
		r, err := h.st.Review(ctx, sh.Handle)
		if now := h.clock.Now(); err != nil || r.LastUsedAt.Equal(now.Truncate(time.Millisecond)) != want {
			t.Errorf("%s: last used %v (%v) at %v, want a use %v", what, r.LastUsedAt, err, now, want)
		}
		h.clock.Advance(time.Hour)
	}
	h.clock.Advance(time.Hour)
	guest.command(t, "refused", "CreateThread", guestThreadReq(sh.Handle, redisInV1, "", "Why?"))
	guest.command(t, "nowhere", "CreateThread", guestThreadReq(sh.Handle, &appv1.Anchor{Version: 1, Quote: "nowhere"}, "Ana", "Why?"))
	guest.command(t, "no thread", "Reply", guestReplyReq(sh.Handle, 9, "Ana", "Why?"))
	used("refused commands", false)
	th := threadOf(t, guest.accepted(t, "t", "CreateThread", guestThreadReq(sh.Handle, redisInV1, "Ana", "Why?")))
	used("a thread", true)
	guest.accepted(t, "r", "Reply", guestReplyReq(sh.Handle, th, "Ana", "Hm"))
	used("a reply", true)
}

// To the agent a waiting comment, or a thread of only those, doesn't exist: it hears nothing of it, and naming
// it gets the answer an unknown id gets.
func TestAWaitingCommentDoesntExistForTheAgent(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	owner, guest := h.connect(t), h.guest(t, sh.Handle)
	_, done := h.startWait(sh.Handle)
	h.waitListening(t)
	made := result(t, guest.accepted(t, "t", "CreateThread", guestThreadReq(sh.Handle, redisInV1, "Ana", "GUEST")), &appv1.CreateThreadResponse{})
	hidden, hiddenComment := int64(made.GetThread()), made.GetComment()
	if w, err := h.svc.pending(ctx, sh.Handle); err != nil || w.Comments != 0 || len(w.Edits) != 0 {
		t.Errorf("pending = %+v, %v; want nothing", w, err)
	}
	shared := threadOf(t, owner.accepted(t, "o", "CreateThread", createReq(sh.Handle, redisInV1, "Why?")))
	// The owner's thread alone: the guest's comment neither woke it nor counts.
	if r := waited(t, done); r.err != nil || r.n != 1 {
		t.Errorf("Wait = %d comments, %v; want the owner's alone", r.n, r.err)
	}
	inShared := result(t, guest.accepted(t, "r", "Reply", guestReplyReq(sh.Handle, shared, "Ana", "GUEST")), &appv1.ReplyResponse{}).GetComment()

	texts := func(ths ...Thread) (out []string) {
		for _, th := range ths {
			for _, c := range th.Comments {
				out = append(out, c.Text)
			}
		}
		return out
	}
	read, err := h.svc.AgentThreads(ctx, sh.Handle, 0)
	if err != nil || len(read.Threads) != 1 || !slices.Equal(texts(read.Threads...), []string{"Why?"}) || len(read.New) != 1 || len(read.Lines) != 1 {
		t.Errorf("AgentThreads = %+v, %v; want the owner's thread with their comment alone", read, err)
	}
	for _, th := range h.connect(t).snapshot(t, sh.Handle).GetThreads() {
		for _, c := range th.GetComments() {
			if owners := c.GetAuthor() == appv1.Author_AUTHOR_OWNER; c.GetPickedUp() != owners {
				t.Errorf("after the agent read the threads, %v; want the owner's alone picked up", c)
			}
		}
	}

	const unknown = 999
	for _, id := range []int64{hidden, unknown} {
		if _, err := h.svc.AgentThreads(ctx, sh.Handle, id); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("AgentThreads of %d = %v, want store.ErrNotFound", id, err)
		}
		if _, err := h.svc.AgentReply(ctx, sh.Handle, id, "Hi"); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("AgentReply in %d = %v, want store.ErrNotFound", id, err)
		}
		if _, err := h.svc.AgentResolve(ctx, sh.Handle, id); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("AgentResolve of %d = %v, want store.ErrNotFound", id, err)
		}
	}
	for kind, ids := range map[string][]uint64{"thread": {uint64(hidden), unknown}, "comment": {hiddenComment, inShared, unknown}} {
		for _, id := range ids {
			want := fmt.Sprintf("shit:%s/%d: review %s has no %s %d", kind, id, sh.Handle, kind, id)
			if _, err := h.svc.AgentReply(ctx, sh.Handle, int64(shared), fmt.Sprintf("[it](shit:%s/%d)", kind, id)); err == nil || err.Error() != want {
				t.Errorf("a link to %s %d = %v, want %q", kind, id, err, want)
			}
		}
	}
	if th, err := h.svc.AgentResolve(ctx, sh.Handle, int64(shared)); err != nil || th.ResolvedBy != store.Agent || !slices.Equal(texts(th), []string{"Why?"}) {
		t.Errorf("AgentResolve = %+v, %v; want it resolved, with the owner's comment alone", th, err)
	}
	if th := h.thread(t, sh.Handle, uint64(hidden)); th.GetResolvedAt() != nil || len(th.GetComments()) != 1 {
		t.Errorf("the guest's thread is %v, want it as it was", th)
	}
}

func TestGetShareSaysTheNameSomeoneLastCommentedUnder(t *testing.T) {
	ctx := context.Background()
	h := newSharingHarness(t)
	h.write(t, "docs/other.md", specV1)
	sh, other := h.sharedAs(t, specV1), h.share(t, "docs/other.md")
	owner := h.connect(t)
	owner.shareReview(t, sh.Handle)
	owner.shareReview(t, other.Handle)
	comment := func(d *device, handle, id, name string) {
		t.Helper()
		d.accepted(t, id, "CreateThread", guestThreadReq(handle, &appv1.Anchor{Version: 1, Quote: "Redis"}, name, "Hm"))
	}
	// Each asked as Ana.
	silent, _ := h.letIn(t, sh.Handle)
	silent.snapshot(t, sh.Handle)
	same, _ := h.letIn(t, sh.Handle)
	comment(same, sh.Handle, "1", "Another")
	comment(same, sh.Handle, "2", "Ana")
	renamed, _ := h.letIn(t, sh.Handle)
	comment(renamed, sh.Handle, "1", "Bo")
	always := channeltest.Guest(t, h.st, sh.Handle)
	always.Ask(t, h.st, other.Handle, store.GuestIn)
	if _, err := h.st.LetInAlways(ctx, always.Key(), "Ana"); err != nil {
		t.Fatal(err)
	}
	d := h.enter(t, always)
	comment(d, sh.Handle, "1", "Cy here")
	comment(d, other.Handle, "2", "Cy there")

	names := func(gs []*appv1.Guest) (out []string) {
		for _, g := range gs {
			out = append(out, g.GetCommentedAs())
		}
		return out
	}
	got := owner.getShare(t, sh.Handle)
	if in, always := names(got.GetShared().GetGuests()), names(got.GetAlways()); !slices.Equal(in, []string{"", "", "Bo", "Cy there"}) || !slices.Equal(always, []string{"Cy there"}) {
		t.Errorf("commented as %q, and those always let in as %q", in, always)
	}
}
