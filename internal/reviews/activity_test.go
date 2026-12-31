package reviews

import (
	"context"
	"os"
	"slices"
	"testing"

	"github.com/alijdens/shit-observer/internal/channel/channeltest"
	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	channelv1 "github.com/alijdens/shit-observer/internal/protogen/shit/channel/v1"
)

// activity records what OnActivity reports.
func (h *harness) activity() chan Activity {
	acts := make(chan Activity, 10)
	h.svc.OnActivity(func(a Activity) { acts <- a })
	return acts
}

// wantActivity checks that OnActivity reported want since the last check. It runs before the change
// that made it returns.
func wantActivity(t *testing.T, acts chan Activity, what string, want ...Activity) {
	t.Helper()
	var got []Activity
	for more := true; more; {
		select {
		case a := <-acts:
			got = append(got, a)
		default:
			more = false
		}
	}
	if !slices.Equal(got, want) {
		t.Errorf("%s: activity %+v, want %+v", what, got, want)
	}
}

func TestSomeoneStartingToWaitIsActivity(t *testing.T) {
	h := newJoinHarness(t)
	other, otherLink := h.also(t, "docs/other.md")
	acts := h.activity()
	b := channeltest.NewBrowser(t)
	h.join(t, b, "")
	wantActivity(t, acts, "opening the link")
	asking := h.asks(t, h.handle, h.link, b)
	wantActivity(t, acts, "asking", Activity{Handle: h.handle, Asked: true})
	h.join(t, b, "Ana")
	h.join(t, b, "")
	h.join(t, b, "Bea")
	wantActivity(t, acts, "asking again, and another name")

	asking.Name = "Bea"
	h.owner.answer(t, h.handle, asking, always)
	h.wantStanding(t, "always let in", otherLink, b, channelv1.JoinAnswer_STANDING_IN)
	h.svc.asksOwner = func() bool { return false }
	if a := h.joinBy(t, otherLink, channeltest.NewBrowser(t), "Cy"); a.GetStanding() != channelv1.JoinAnswer_STANDING_IN {
		t.Errorf("asking with the owner not asked = %v, want it in", a)
	}
	wantActivity(t, acts, "let in without asking")

	h.svc.asksOwner = func() bool { return true }
	denies := channeltest.NewBrowser(t)
	h.owner.answer(t, other, h.asks(t, other, otherLink, denies), denied)
	wantActivity(t, acts, "asking into another", Activity{Handle: other, Asked: true})
	h.joinBy(t, otherLink, denies, "Di")
	wantActivity(t, acts, "asking once denied")
}

func TestActivityIsTheAgentsRepliesAndNewVersionsOfTheDoc(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	acts := h.activity()
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	th := d.createThread(t, "th", sh.Handle, redisInV1)
	d.command(t, "reply", "Reply", &appv1.ReplyRequest{Review: sh.Handle, Thread: th.GetThread(), Text: "And?"})
	wantActivity(t, acts, "sharing, and the owner's comments")

	id := int64(th.GetThread())
	if _, err := h.svc.AgentReply(ctx, sh.Handle, id, "Moved it."); err != nil {
		t.Fatal(err)
	}
	wantActivity(t, acts, "the agent's reply", Activity{Handle: sh.Handle, Thread: id, Text: "Moved it."})

	opened, _, err := h.svc.AgentComment(ctx, sh.Handle, "cache", "Which cache?", 0)
	if err != nil {
		t.Fatal(err)
	}
	wantActivity(t, acts, "a thread the agent opened", Activity{Handle: sh.Handle, Thread: opened.ID, Text: "Which cache?", Opened: true})

	h.record(t, sh.Handle, specV2)
	wantActivity(t, acts, "a new version", Activity{Handle: sh.Handle})

	if _, err := h.svc.AgentResolve(ctx, sh.Handle, id); err != nil {
		t.Fatal(err)
	}
	d.command(t, "reopen", "ReopenThread", &appv1.ReopenThreadRequest{Review: sh.Handle, Thread: th.GetThread()})
	d.command(t, "resolve", "ResolveThread", &appv1.ResolveThreadRequest{Review: sh.Handle, Thread: th.GetThread()})
	wantActivity(t, acts, "resolving and reopening")

	if err := os.Remove(h.path("docs/spec.md")); err != nil {
		t.Fatal(err)
	}
	if err := h.svc.RecordDocVersion(ctx, sh.Handle); err != nil {
		t.Fatal(err)
	}
	h.record(t, sh.Handle, specV2)
	wantActivity(t, acts, "the doc unavailable, then back as it was")
}
