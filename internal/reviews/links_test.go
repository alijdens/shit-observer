package reviews

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"testing"
)

// The cases the viewer runs too (web/src/viewer/threadRefs.test.ts), so both find the same links.
func TestCommentLinksSharedCases(t *testing.T) {
	type link struct {
		Destination string `json:"destination"`
		Reference   *struct {
			Kind string `json:"kind"`
			ID   string `json:"id"`
		} `json:"reference,omitempty"`
		Malformed bool `json:"malformed,omitempty"`
	}
	var file struct {
		Cases []struct {
			Name  string `json:"name"`
			Text  string `json:"text"`
			Links []link `json:"links"`
		} `json:"cases"`
	}
	b, err := os.ReadFile("testdata/comment-links.json")
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(b, &file); err != nil {
		t.Fatal(err)
	}
	for _, c := range file.Cases {
		t.Run(c.Name, func(t *testing.T) {
			var want, got []string
			for _, l := range c.Links {
				if l.Malformed {
					want = append(want, l.Destination+" malformed")
				} else {
					want = append(want, l.Destination+" "+l.Reference.Kind+" "+l.Reference.ID)
				}
			}
			links, _ := commentLinks(c.Text)
			for _, l := range links {
				if l.malformed() {
					got = append(got, l.destination+" malformed")
				} else {
					got = append(got, l.destination+" "+string(l.kind)+" "+strconv.FormatUint(l.id, 10))
				}
			}
			if !slices.Equal(got, want) {
				t.Errorf("links of %q:\n%q\nwant\n%q", c.Text, got, want)
			}
		})
	}
}

// The agent's reply and comment refuse a shit: link that doesn't resolve, naming each, and post nothing;
// valid links post as written.
func TestAgentLinksRefused(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	// Another review's thread and comment, whose ids aren't this review's.
	h.write(t, "docs/other.md", "Other **Redis**.\n")
	other := h.share(t, "docs/other.md")
	otherTh, _, err := h.svc.AgentComment(ctx, other.Handle, "**Redis**", "Elsewhere.", 0)
	if err != nil {
		t.Fatal(err)
	}
	sh := h.sharedAs(t, specV1)
	th, _, err := h.svc.AgentComment(ctx, sh.Handle, "**Redis**", "Postgres instead?", 0)
	if err != nil {
		t.Fatal(err)
	}
	thID, cID := th.ID, th.Comments[0].ID
	otherC := otherTh.Comments[0].ID
	// A reply elsewhere takes the next comment id, so this review's second thread is a thread's id but no
	// comment's here, and its comment the other way round.
	if _, err := h.svc.AgentReply(ctx, other.Handle, otherTh.ID, "Still elsewhere."); err != nil {
		t.Fatal(err)
	}
	th2, _, err := h.svc.AgentComment(ctx, sh.Handle, "the cache", "And the cache?", 0)
	if err != nil {
		t.Fatal(err)
	}
	threadOnly, commentOnly := th2.ID, th2.Comments[0].ID
	if threadOnly == cID || threadOnly == commentOnly || commentOnly == thID {
		t.Fatalf("thread ids %d, %d and comment ids %d, %d overlap; want a thread id no comment has, and a comment id no thread has", thID, threadOnly, cID, commentOnly)
	}

	shows := "not a link shit knows; link a thread as shit:thread/<id> or a comment as shit:comment/<id>"
	for _, c := range []struct{ name, text, want string }{
		{"a thread not in the review", fmt.Sprintf("See [it](shit:thread/%d).", otherTh.ID),
			fmt.Sprintf("shit:thread/%d: review %s has no thread %d", otherTh.ID, sh.Handle, otherTh.ID)},
		{"a comment not in the review", fmt.Sprintf("See [it](shit:comment/%d).", otherC),
			fmt.Sprintf("shit:comment/%d: review %s has no comment %d", otherC, sh.Handle, otherC)},
		{"a comment's id as a thread's", fmt.Sprintf("[it](shit:thread/%d)", commentOnly),
			fmt.Sprintf("shit:thread/%d: review %s has no thread %d", commentOnly, sh.Handle, commentOnly)},
		{"a thread's id as a comment's", fmt.Sprintf("[it](shit:comment/%d)", threadOnly),
			fmt.Sprintf("shit:comment/%d: review %s has no comment %d", threadOnly, sh.Handle, threadOnly)},
		{"a plural kind", "See [it](shit:threads/15).", "shit:threads/15: " + shows},
		{"an unknown kind", "[v3](shit:version/3)", "shit:version/3: " + shows},
		{"an id past any", "[x](shit:thread/18446744073709551615)",
			fmt.Sprintf("shit:thread/18446744073709551615: review %s has no thread 18446744073709551615", sh.Handle)},
		{"every bad link, each once, the good one not", fmt.Sprintf("[a](shit:thread/%d) [b](shit:thread/0) [c](shit:comment/%d) [d][r] [e][r]\n\n[r]: shit:comment/%d", thID, otherC, otherC),
			fmt.Sprintf("shit:thread/0: %s\nshit:comment/%d: review %s has no comment %d", shows, otherC, sh.Handle, otherC)},
	} {
		_, err := h.svc.AgentReply(ctx, sh.Handle, thID, c.text)
		if !errors.As(err, new(*Refusal)) || err.Error() != c.want {
			t.Errorf("reply with %s: %v, want the refusal %q", c.name, err, c.want)
		}
		_, _, err = h.svc.AgentComment(ctx, sh.Handle, "the cache", c.text, 0)
		if !errors.As(err, new(*Refusal)) || err.Error() != c.want {
			t.Errorf("comment with %s: %v, want the refusal %q", c.name, err, c.want)
		}
	}
	ths, err := h.svc.Threads(ctx, sh.Handle)
	if err != nil || len(ths) != 2 || len(ths[0].Comments) != 1 || len(ths[1].Comments) != 1 {
		t.Fatalf("threads %+v, %v after refusals; want the two threads with a comment each", ths, err)
	}

	valid := fmt.Sprintf("As [thread %d](shit:thread/%d) and [your choice](SHIT:comment/%d) say; `[x](shit:thread/0)` and thread 9 stay text.", thID, thID, cID)
	c, err := h.svc.AgentReply(ctx, sh.Handle, thID, valid)
	if err != nil || c.Text != valid {
		t.Errorf("a reply with valid links: %+v, %v; want it posted as written", c, err)
	}
	opened, _, err := h.svc.AgentComment(ctx, sh.Handle, "the cache", valid, 0)
	if err != nil || opened.Comments[0].Text != valid {
		t.Errorf("a comment with valid links: %+v, %v; want it posted as written", opened, err)
	}
	// A link to the reply just posted resolves.
	if _, err := h.svc.AgentReply(ctx, sh.Handle, opened.ID, fmt.Sprintf("[that](shit:comment/%d)", c.ID)); err != nil {
		t.Errorf("a link to a comment just posted: %v", err)
	}
}

// The agent links a thread, or a comment in one, on any file of the review, from a thread on any file,
// and still no other review's.
func TestAgentLinksAcrossFiles(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.write(t, "docs/plan.md", planV1)
	h.write(t, "docs/notes.md", planV1)
	h.write(t, "docs/other.md", specV1)
	open := func(handle, file, text string) AgentOpened {
		t.Helper()
		o, err := h.svc.AgentFileComment(ctx, handle, file, "**Redis**", text, 0)
		if err != nil {
			t.Fatal(err)
		}
		return o
	}
	// The other review holds docs/plan.md too, so a file of both doesn't make its threads this review's.
	other := h.share(t, "docs/other.md")
	elsewhere := open(other.Handle, "docs/plan.md", "Elsewhere.")

	sh := h.sharedAs(t, specV1)
	files := []string{"", "docs/plan.md", "docs/notes.md"}
	on := map[string]AgentOpened{}
	for _, f := range files {
		on[f] = open(sh.Handle, f, "Postgres instead?")
	}

	for _, from := range files {
		for _, to := range files {
			text := fmt.Sprintf("[a](shit:thread/%d) [b](shit:comment/%d)", on[to].ID, on[to].Comments[0].ID)
			if c, err := h.svc.AgentReply(ctx, sh.Handle, on[from].ID, text); err != nil || c.Text != text {
				t.Errorf("a reply on %q linking to %q: %+v, %v; want it posted as written", from, to, c, err)
			}
			if o, err := h.svc.AgentFileComment(ctx, sh.Handle, from, "**Redis**", text, 0); err != nil || o.Comments[0].Text != text {
				t.Errorf("a comment on %q linking to %q: %+v, %v; want it posted as written", from, to, o, err)
			}
		}

		text := fmt.Sprintf("[a](shit:thread/%d) [b](shit:comment/%d)", elsewhere.ID, elsewhere.Comments[0].ID)
		want := fmt.Sprintf("shit:thread/%d: review %s has no thread %d\nshit:comment/%d: review %s has no comment %d",
			elsewhere.ID, sh.Handle, elsewhere.ID, elsewhere.Comments[0].ID, sh.Handle, elsewhere.Comments[0].ID)
		if _, err := h.svc.AgentReply(ctx, sh.Handle, on[from].ID, text); !errors.As(err, new(*Refusal)) || err.Error() != want {
			t.Errorf("a reply on %q linking to another review: %v, want the refusal %q", from, err, want)
		}
		if _, err := h.svc.AgentFileComment(ctx, sh.Handle, from, "**Redis**", text, 0); !errors.As(err, new(*Refusal)) || err.Error() != want {
			t.Errorf("a comment on %q linking to another review: %v, want the refusal %q", from, err, want)
		}
	}
}
