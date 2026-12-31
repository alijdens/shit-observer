package main

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"google.golang.org/protobuf/reflect/protopath"
	"google.golang.org/protobuf/reflect/protorange"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"

	"github.com/alijdens/shit-observer/internal/api"
	"github.com/alijdens/shit-observer/internal/channel"
	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

// eventKinds are the events there are: the messages of the app's protocol that no method nor other message holds.
func eventKinds() []string {
	held := map[protoreflect.Name]bool{"Request": true, "Response": true, "Event": true}
	for _, m := range methods() {
		held[m.Input().Name()], held[m.Output().Name()] = true, true
	}
	var all []string
	protoregistry.GlobalFiles.RangeFilesByPackage(appv1.File_shit_app_v1_api_proto.Package(), func(f protoreflect.FileDescriptor) bool {
		for i := range f.Messages().Len() {
			m := f.Messages().Get(i)
			all = append(all, string(m.Name()))
			for j := range m.Fields().Len() {
				if in := m.Fields().Get(j).Message(); in != nil {
					held[in.Name()] = true
				}
			}
		}
		return true
	})
	return slices.DeleteFunc(all, func(name string) bool { return held[protoreflect.Name(name)] })
}

// kinds are the events the peer was sent, live or as those it missed, but for those that tell a revision alone.
func (p *peer) kinds(t *testing.T) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	add := func(ev *appv1.Event) {
		if ev.GetPayload() != nil {
			out[string(ev.GetPayload().MessageName().Name())] = true
		}
	}
	for _, m := range p.sent() {
		switch m := m.(type) {
		case *appv1.Event:
			add(m)
		case *appv1.Response:
			var state appv1.SubscribeReviewResponse
			if m.GetResult().UnmarshalTo(&state) == nil {
				for _, ev := range state.GetEvents().GetEvents() {
					add(ev)
				}
			}
		}
	}
	return out
}

// agentHas are the comments, and the conflicts' threads, that the peer was told wait for the owner to send them, were
// sent or were picked up.
func (p *peer) agentHas(t *testing.T) map[string]bool {
	t.Helper()
	out := map[string]bool{}
	add := func(what string, ids ...uint64) {
		for _, id := range ids {
			out[fmt.Sprint(what, " ", id)] = true
		}
	}
	for _, m := range p.sent() {
		err := protorange.Range(m.ProtoReflect(), func(at protopath.Values) error {
			m, ok := at.Index(-1).Value.Interface().(protoreflect.Message)
			if !ok {
				return nil
			}
			switch m := m.Interface().(type) {
			case *appv1.Comment:
				if m.GetWaiting() || m.GetPickedUp() {
					add("comment", m.GetId())
				}
			case *appv1.Thread:
				if m.GetPickedUp() {
					add("thread", m.GetId())
				}
			case *appv1.CommentPickedUp:
				add("comment", m.GetComments()...)
				add("thread", m.GetThreads()...)
			case *appv1.GuestCommentsSent:
				add("comment", m.GetComments()...)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	return out
}

// Everything a guest doesn't get holds a word of its own.
func TestNoByteAGuestIsSentHoldsWhatItDoesntGet(t *testing.T) {
	ctx := t.Context()
	d := startSharingDaemon(t)
	run := func(args ...string) string {
		t.Helper()
		out, err := runOutput(t, ctx, args...)
		if err != nil {
			t.Fatalf("shit %s = %q, %v", args[0], out, err)
		}
		return out
	}
	first, second := d.review(t, "spec.md"), d.review(t, "SECONDFILEWORD.md")

	phone := channeltest.NewBrowser(t)
	device, err := d.st.PairBrowser(ctx, phone.Key(), "DEVICEWORD")
	if err != nil {
		t.Fatal(err)
	}
	// watching follows both reviews throughout, and so gets what is told of either.
	owner, watching := d.enter(t, phone), d.enter(t, d.owner.browser)
	watching.follows(t, first)
	watching.follows(t, second)
	owner.follows(t, first)
	// doc has the agent write the doc, and waits until the instance recorded it.
	doc := func(handle, name, content string) uint64 {
		t.Helper()
		writeFile(t, filepath.Join(d.work, name), content)
		var version uint64
		hears(t, watching, "the doc's new version", func(e *appv1.DocChanged) bool {
			version = e.GetVersion().GetInfo().GetNumber()
			return string(e.GetVersion().GetContent()) == content
		})
		return version
	}
	open := func(p *peer, handle, link string) *appv1.OpenFileResponse {
		t.Helper()
		var res appv1.OpenFileResponse
		p.does(t, "OpenFile", &appv1.OpenFileRequest{Review: handle, Link: link}, &res)
		return &res
	}

	doc(first, "spec.md", "# Spec\n\nUse Redis. HISTORYWORD")
	const shared = "# Spec\n\nUse Redis.\n\nOpen at nine.\n\n![A shot](shot.png)"
	writeFile(t, filepath.Join(d.work, "shot.png"), "\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
	base := doc(first, "spec.md", shared)
	for _, name := range []string{"FORMERNAMEWORD", "Sam"} {
		run("config", "set", "owner.name", name)
		hears(t, watching, "the owner's name", func(e *appv1.OwnerNameChanged) bool { return e.GetName() == name })
	}
	l, other := owner.shares(t, first), watching.shares(t, second)

	// One guest who follows it all, and one who leaves now and comes back.
	guest, away := channeltest.NewBrowser(t), channeltest.NewBrowser(t)
	d.letsIn(t, owner, first, l, guest, once)
	d.letsIn(t, owner, first, l, away, once)
	live, before := d.enter(t, guest), d.enter(t, away)
	live.follows(t, first)
	var was appv1.SubscribeReviewResponse
	before.does(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: first}, &was)
	since := was.GetSnapshot().GetRevision()
	before.Close()

	// The owner, the agent, and the guests' own comments, in the doc's threads.
	thread := owner.comments(t, first, "", "Which version?")
	run("threads", first)
	hears(t, watching, "the owner's comment picked up", func(e *appv1.CommentPickedUp) bool { return slices.Contains(e.GetComments(), thread.GetComment()) })
	run("reply", first, fmt.Sprint(thread.GetThread()), "Seven.")
	var said appv1.ReplyResponse
	live.does(t, "Reply", &appv1.ReplyRequest{Review: first, Thread: thread.GetThread(), Text: "Why seven?", GuestName: "Ana"}, &said)
	owner.does(t, "SendGuestComments", &appv1.SendGuestCommentsRequest{Review: first, Comments: []uint64{said.GetComment()}}, nil)
	owner.does(t, "ResolveThread", &appv1.ResolveThreadRequest{Review: first, Thread: thread.GetThread()}, nil)
	owner.does(t, "ReopenThread", &appv1.ReopenThreadRequest{Review: first, Thread: thread.GetThread()}, nil)
	owner.does(t, "ReportRenderProblem", &appv1.ReportRenderProblemRequest{Review: first, Anchor: &appv1.Anchor{Version: base, Quote: "Redis"}, Block: appv1.RenderBlock_RENDER_BLOCK_MERMAID, Error: "Parse error"}, nil)

	// Other files, one of which asks.
	writeFile(t, filepath.Join(d.work, "FILEWORD.md"), "# Plan\n\nFILETEXTWORD, then Kafka.")
	plan := open(owner, first, "FILEWORD.md").GetMarkdown()
	var onPlan appv1.CreateFileThreadResponse
	owner.does(t, "CreateFileThread", &appv1.CreateFileThreadRequest{Review: first, Path: plan.GetPath(), Anchor: &appv1.Anchor{Version: plan.GetVersion().GetNumber(), Quote: "FILETEXTWORD"}, Text: "FILETHREADWORD"}, &onPlan)
	owner.does(t, "Reply", &appv1.ReplyRequest{Review: first, Thread: onPlan.GetThread(), Text: "FILEREPLYWORD"}, nil)
	owner.does(t, "ResolveThread", &appv1.ResolveThreadRequest{Review: first, Thread: onPlan.GetThread()}, nil)
	writeFile(t, filepath.Join(d.work, "FILEWORD.md"), "# Plan\n\nFILECHANGEWORD")
	hears(t, watching, "the file's change", func(e *appv1.FileChanged) bool {
		return strings.Contains(string(e.GetVersion().GetContent()), "FILECHANGEWORD")
	})
	for _, answer := range []string{"approve", "deny"} {
		name := "." + strings.ToUpper(answer) + "WORD.md"
		writeFile(t, filepath.Join(d.work, name), "ASKSWORD")
		if r := open(owner, first, name); r.GetWaiting() == nil {
			t.Fatalf("OpenFile(%s) = %v, want it to wait for the owner", name, r)
		}
		requests, err := d.client.ListAccessRequestsWithResponse(ctx)
		if err != nil || requests.JSON200 == nil || len(requests.JSON200.Requests) != 1 {
			t.Fatalf("ListAccessRequests = %v, %v; want one", requests, err)
		}
		id := requests.JSON200.Requests[0].Id
		if answer == "approve" {
			res, err := d.client.ApproveAccessWithResponse(ctx, api.AccessApproval{Id: &id})
			if err != nil || res.JSON200 == nil {
				t.Fatalf("ApproveAccess = %v, %v", res, err)
			}
			open(owner, first, name)
		} else if res, err := d.client.DenyAccessWithResponse(ctx, api.AccessRequestRef{Id: &id}); err != nil || res.StatusCode() >= 300 {
			t.Fatalf("DenyAccess = %v, %v", res, err)
		}
	}

	// An edit that conflicts with the agent's, answered in its thread, and one that doesn't.
	now := strings.Replace(shared, "nine", "eight", 1)
	version := doc(first, "spec.md", now)
	edit := func(base uint64, in, from, to string) *appv1.EditDocResponse {
		t.Helper()
		var res appv1.EditDocResponse
		start := uint64(strings.Index(in, from))
		owner.does(t, "EditDoc", &appv1.EditDocRequest{Review: first, BaseVersion: base, Range: &appv1.SourceRange{Start: start, End: start + uint64(len(from))}, OldText: from, NewText: to}, &res)
		return &res
	}
	conflict := edit(base, shared, "Open at nine.", "Open at MINEWORD.").GetSentToAgent().GetThread()
	if conflict == 0 {
		t.Fatal("the edit didn't conflict")
	}
	owner.does(t, "Reply", &appv1.ReplyRequest{Review: first, Thread: conflict, Text: "CONFLICTWORD"}, nil)
	run("threads", first)
	owner.does(t, "ResolveThread", &appv1.ResolveThreadRequest{Review: first, Thread: conflict}, nil)
	if edit(version, now, "Use Redis.", "Use Redis 7.").GetSaved() == nil {
		t.Fatal("the edit wasn't saved")
	}
	owner.does(t, "TellAgent", &appv1.TellAgentRequest{Review: first}, nil)

	// Who else asks, is let in, is denied and is removed; one with a code no other text can hold.
	join := func(b channeltest.Browser, name string) {
		t.Helper()
		d.stands(t, name, b, l, &name, channelv1.JoinAnswer_STANDING_WAITING)
	}
	coded, onceIn, alwaysIn, turned := channeltest.NewBrowser(t), channeltest.NewBrowser(t), channeltest.NewBrowser(t), channeltest.NewBrowser(t)
	if _, err := d.st.AddGuest(ctx, first, coded.Key(), "Dan", "CODEWORD"); err != nil {
		t.Fatal(err)
	}
	join(coded, "ASKSNAMEWORD")
	join(onceIn, "ONCENAMEWORD")
	join(alwaysIn, "ALWAYSNAMEWORD")
	join(turned, "DENIEDNAMEWORD")
	ids := map[string]string{}
	for what, b := range map[string]channeltest.Browser{"asks": coded, "is in once": onceIn, "is always in": alwaysIn, "is denied": turned} {
		ids[what] = d.asked(t, first, b).ID
	}
	for b, answer := range map[channeltest.Browser]appv1.GuestAnswer{onceIn: once, alwaysIn: always, turned: denied} {
		if res := owner.answers(t, first, d.asked(t, first, b), answer); res.GetError() != nil {
			t.Fatal(res.GetError())
		}
	}
	// What a guest writes is under the name it gives then, which everyone reads.
	var bos appv1.CreateThreadResponse
	d.enter(t, onceIn).does(t, "CreateThread", &appv1.CreateThreadRequest{Review: first, Anchor: &appv1.Anchor{Version: base, Quote: "Redis"}, Text: "Because of Bo", GuestName: "Bo"}, &bos)
	owner.does(t, "RemoveGuest", &appv1.RemoveGuestRequest{Review: first, Guest: ids["is in once"]}, nil)

	// The owner's machine, settings, agent and notifications.
	for _, setting := range []string{"sharing.approve_guests", "sharing.send_guest_comments"} {
		for _, v := range []string{"false", "true"} {
			run("config", "set", setting, v)
		}
	}
	run("config", "set", "sharing.send_guest_comments", "false")
	owner.does(t, "RegisterPush", &appv1.RegisterPushRequest{Endpoint: "https://push.example/PUSHWORD", P256Dh: channeltest.NewBrowser(t).Key(), Auth: make([]byte, 16)}, nil)
	if res, err := d.client.LabelReviewWithResponse(ctx, first, api.SessionLabel{SessionLabel: "SESSIONWORD"}); err != nil || res.StatusCode() >= 300 {
		t.Fatalf("LabelReview = %v, %v", res, err)
	}
	plugin, harness, name := "WARNINGWORD", "claude-code", "Claude"
	if res, err := d.client.UpdateAgentWithResponse(ctx, d.agent, api.AgentInfo{PluginVersion: &plugin, Harness: &harness, AgentName: &name}); err != nil || res.JSON200 == nil {
		t.Fatalf("UpdateAgent = %v, %v", res, err)
	}

	// The other review, as busy.
	doc(second, "SECONDFILEWORD.md", "# Other\n\nUse Redis. SECONDTEXTWORD")
	busy := channeltest.NewBrowser(t)
	d.letsIn(t, watching, second, other, busy, once)
	d.enter(t, busy).comments(t, second, "SECONDNAMEWORD", "SECONDCOMMENTWORD")

	// The agent's session ends, and the review with it, which a resumed one takes up.
	run("threads", first)
	wait := startCommand(ctx, "wait", first)
	hears(t, watching, "the agent listening", func(e *appv1.ListeningChanged) bool { return e.GetListening() })
	owner.comments(t, first, "", "Go on")
	if out, err := wait.wait(t); err != nil {
		t.Fatalf("shit wait = %q, %v", out, err)
	}
	if res, err := d.client.EndAgentWithResponse(ctx, d.agent); err != nil || res.StatusCode() >= 300 {
		t.Fatalf("EndAgent = %v, %v", res, err)
	}
	hears(t, watching, "the session's end", func(*appv1.ReviewEnded) bool { return true })
	run("threads", first)
	// A file waits, and the doc is gone, when the last guests arrive.
	writeFile(t, filepath.Join(d.work, ".WAITSWORD.md"), "ASKSWORD")
	open(owner, first, ".WAITSWORD.md")
	if err := os.Remove(filepath.Join(d.work, "spec.md")); err != nil {
		t.Fatal(err)
	}
	reason := ""
	hears(t, watching, "the doc gone", func(e *appv1.DocChanged) bool {
		reason = e.GetUnavailable().GetReason()
		return reason != ""
	})
	last := owner.comments(t, first, "", "The last one").GetThread()

	isLast := func(e *appv1.ThreadCreated) bool { return e.GetThread().GetId() == last }
	hears(t, live, "the last comment", isLast)
	hears(t, watching, "the last comment", isLast)
	back := d.enter(t, away)
	back.does(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: first, SinceRevision: &since}, nil)
	fromTheStart, fresh := d.enter(t, away), d.enter(t, guest)
	var all appv1.SubscribeReviewResponse
	fromTheStart.does(t, "SubscribeReview", &appv1.SubscribeReviewRequest{Review: first, SinceRevision: new(uint64)}, &all)
	if all.GetEvents() == nil {
		t.Fatal("the review's events aren't all kept, so none from before it was shared are looked through")
	}
	fresh.follows(t, first)
	fresh.does(t, "GetDocImage", &appv1.GetDocImageRequest{Review: first, Link: "shot.png"}, nil)
	alwaysID := ""
	if in, err := d.st.AlwaysLetIn(ctx); err != nil || len(in) != 1 {
		t.Fatalf("always let in %+v, %v; want one", in, err)
	} else {
		alwaysID = in[0].ID
	}
	run("threads", first)
	run("finish", "--"+discardGuestComments, first)
	hears(t, watching, "the review's end", func(*appv1.ReviewDeleted) bool { return true })
	guests := map[string]*peer{"following it all": live, "before leaving": before, "coming back": back, "coming back from the start": fromTheStart, "arriving last": fresh}
	for what, p := range guests {
		if p != before {
			p.ended(t, "finishing, "+what)
		}
	}

	// What the owner's page got shows that it happened, and that it would show.
	told := map[string]string{
		"who was let in once": "ONCENAMEWORD", "who is always let in": "ALWAYSNAMEWORD", "who asks": "ASKSNAMEWORD", "who was denied": "DENIEDNAMEWORD",
		"a code": "CODEWORD", "the id of who is always let in": alwaysID,
		"another file": "FILEWORD.md", "its text": "FILETEXTWORD", "its change": "FILECHANGEWORD", "its thread": "FILETHREADWORD", "its thread's reply": "FILEREPLYWORD",
		"the owner's side of a conflict": "MINEWORD", "a conflict's thread": "CONFLICTWORD",
		"a file approved": "APPROVEWORD", "a file denied": "DENYWORD", "a file that waits": "WAITSWORD", "an agent's warning": "WARNINGWORD",
		"the owner's browser": "DEVICEWORD", "its id": device.ID, "the doc's history": "HISTORYWORD", "a name the owner had": "FORMERNAMEWORD", "why the doc can't be read": reason,
		"another review": second, "its doc": "SECONDFILEWORD", "its doc's text": "SECONDTEXTWORD", "its guest": "SECONDNAMEWORD", "its guest's comment": "SECONDCOMMENTWORD",
	}
	for what, id := range ids {
		told["the id of who "+what] = id
	}
	untold := map[string]string{
		"a push subscription": "PUSHWORD", "the session": "SESSIONWORD", "the folder": d.work, "the data's folder": filepath.Dir(d.db), "the agent's connection": d.agent,
		"the browser's key": string(phone.Key()),
	}
	for name, l := range map[string]channel.PairingLink{"the link": l, "another review's link": other} {
		for what, b := range map[string][]byte{"secret": l.Secret, "id": channel.ShareID(l.Secret)} {
			untold[name+"'s "+what] = string(b)
			untold[name+"'s "+what+" in hex"] = hex.EncodeToString(b)
			untold[name+"'s "+what+" in base64url"] = base64.RawURLEncoding.EncodeToString(b)
		}
	}
	for what, word := range told {
		if !watching.holds(word) && !owner.holds(word) {
			t.Errorf("the owner's pages weren't sent %s, %q, so it shows nothing that guests weren't", what, word)
		}
	}
	maps.Copy(untold, told)
	for what, word := range untold {
		if word == "" {
			t.Errorf("no word for %s", what)
		}
		for who, p := range guests {
			if p.holds(word) {
				t.Errorf("a guest %s was sent %s, %q", who, what, word)
			}
		}
	}

	// Whether a comment waits or reached the agent is told to the guest who wrote it alone, and holds no word.
	own, others := fmt.Sprint("comment ", said.GetComment()), []string{fmt.Sprint("comment ", thread.GetComment()), fmt.Sprint("comment ", bos.GetComment()), fmt.Sprint("thread ", conflict)}
	owners := watching.agentHas(t)
	for _, what := range append(others, own) {
		if !owners[what] {
			t.Errorf("the owner's page wasn't told whether the agent has %s, so it shows nothing that guests weren't", what)
		}
	}
	for who, p := range guests {
		var want []string
		if p == live || p == fresh {
			want = []string{own}
		}
		if got := slices.Sorted(maps.Keys(p.agentHas(t))); !slices.Equal(got, want) {
			t.Errorf("a guest %s was told whether the agent has %q, want %q, its own", who, got, want)
		}
	}

	if got, want := slices.Sorted(maps.Keys(watching.kinds(t))), slices.Sorted(slices.Values(eventKinds())); !slices.Equal(got, want) {
		t.Errorf("the owner's page got the events %q, want one of each kind, %q", got, want)
	}
	want := []string{"CommentAdded", "CommentPickedUp", "DocChanged", "GuestCommentsSent", "ListeningChanged", "OwnerNameChanged", "ReviewConnected", "ReviewEnded", "ThreadCreated", "ThreadUpdated"}
	got := map[string]bool{}
	for _, p := range guests {
		maps.Copy(got, p.kinds(t))
	}
	if got := slices.Sorted(maps.Keys(got)); !slices.Equal(got, want) {
		t.Errorf("guests got the events %q, want %q", got, want)
	}
}
