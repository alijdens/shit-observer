package reviews

import (
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"

	appv1 "github.com/alijdens/shit-observer/internal/protogen/shit/app/v1"
	"github.com/alijdens/shit-observer/internal/store"
)

// quotable is a doc whose lines hold what a link's title has to escape.
const quotable = "# Spec\n" +
	"\n" +
	"Retry at most 3 attempts, with `jitter` on.\n" +
	"\n" +
	"The \"hot\" path is a\\_b, and it's C & D (see e).\n" +
	"\n" +
	"| k | x \\| y |\n" +
	"|---|---|\n" +
	"\n" +
	"- same\n" +
	"- same\n"

// A link that quotes a passage is stored with its passage's id in the quote's place, and everything else in the
// text as the agent wrote it, in a reply and in a new thread's first comment.
func TestPassageLinksStoredByID(t *testing.T) {
	const attempts, hot = "at most 3 attempts", `The "hot" path`
	for _, c := range []struct {
		name, text string
		// want is the text stored, {1} being the id of the first passage.
		want string
		// quotes and lines are the passages'.
		quotes []string
		lines  []int
	}{
		{"one", `Capped the [retry budget](shit:passage "at most 3 attempts").`,
			`Capped the [retry budget](shit:passage/{1}).`, []string{attempts}, []int{3}},
		{"several, beside other links and markup", "[a](shit:passage \"at most 3 attempts\"), [b](https://example.com \"at most\") and  \n**[c *d*](shit:passage \"# Spec\")** &amp; é\\_\t[e](shit:passage \"C & D\")\r\n",
			"[a](shit:passage/{1}), [b](https://example.com \"at most\") and  \n**[c *d*](shit:passage/{2})** &amp; é\\_\t[e](shit:passage/{3})\r\n",
			[]string{attempts, "# Spec", "C & D"}, []int{3, 1, 5}},
		{"in a list, a block quote and a table", "- one\n  - [a](shit:passage \"at most 3 attempts\")\n\n> > [b](shit:passage \"# Spec\")\n\n| x | y |\n|---|---|\n| [c](shit:passage \"C & D\") | z |\n",
			"- one\n  - [a](shit:passage/{1})\n\n> > [b](shit:passage/{2})\n\n| x | y |\n|---|---|\n| [c](shit:passage/{3}) | z |\n",
			[]string{attempts, "# Spec", "C & D"}, []int{3, 1, 5}},
		{"in a table between a paragraph and a line of dashes", "[a](shit:passage \"at most 3 attempts\")\n| [b](shit:passage \"# Spec\") |\n|---|\n---\n",
			"[a](shit:passage/{1})\n| [b](shit:passage/{2}) |\n|---|\n---\n", []string{attempts, "# Spec"}, []int{3, 1}},
		{"titles in single quotes and parentheses", `[a](shit:passage 'The "hot" path') [b](shit:passage (at most 3 attempts))`,
			`[a](shit:passage/{1}) [b](shit:passage/{2})`, []string{hot, attempts}, []int{5, 3}},
		{"escapes and character references in the title", `[a](shit:passage "The \"hot\" path") [b](shit:passage 'it\'s C') [c](shit:passage "C &amp; D &#40;see") [d](shit:passage (\(see e\)))`,
			`[a](shit:passage/{1}) [b](shit:passage/{2}) [c](shit:passage/{3}) [d](shit:passage/{4})`,
			[]string{hot, "it's C", "C & D (see", "(see e)"}, []int{5, 5, 5, 5}},
		{"a backslash of the source as it is there", `[a](shit:passage "a\_b")`, `[a](shit:passage/{1})`, []string{`a\_b`}, []int{5}},
		{"a pipe in a table, as the source has it", "| x |\n|---|\n| [a](shit:passage \"x \\| y\") |", "| x |\n|---|\n| [a](shit:passage/{1}) |", []string{`x \| y`}, []int{7}},
		{"backticks and brackets in the title and the text", "`x` [`a` \\[b\\]](shit:passage \"with `jitter` on\")", "`x` [`a` \\[b\\]](shit:passage/{1})", []string{"with `jitter` on"}, []int{3}},
		{"spaces, line breaks, angle brackets and the scheme in capitals", "> [a]( <SHIT:passage>\n> \"at most 3 attempts\" ) x", "> [a]( shit:passage/{1} ) x", []string{attempts}, []int{3}},
		{"code and images as written", "[a](shit:passage \"at most 3 attempts\") `[a](shit:passage \"at most 3 attempts\")` ![a](shit:passage \"at most 3 attempts\")\n\n```\n[a](shit:passage \"at \"most\"\")\n```\n\n    [a](shit:passage \"none\")\n\n`[a](shit:passage \"at \"most\"\")`",
			"[a](shit:passage/{1}) `[a](shit:passage \"at most 3 attempts\")` ![a](shit:passage \"at most 3 attempts\")\n\n```\n[a](shit:passage \"at \"most\"\")\n```\n\n    [a](shit:passage \"none\")\n\n`[a](shit:passage \"at \"most\"\")`",
			[]string{attempts}, []int{3}},
		{"a part of a link in code, and links in an image's text and a link's title", "`[e](shit:passage \"none\")` is as [f](https://example.com \"f\"). Write `[text](shit:passage \"` and then the quote. ![`[a](shit:passage \"none\")` [b](shit:passage \"none\")](x.png) [c](https://example.com \"[d](shit:passage\")",
			"`[e](shit:passage \"none\")` is as [f](https://example.com \"f\"). Write `[text](shit:passage \"` and then the quote. ![`[a](shit:passage \"none\")` [b](shit:passage \"none\")](x.png) [c](https://example.com \"[d](shit:passage\")", nil, nil},
		{"the same quote twice, and in two ways", `[a](shit:passage "at most 3 attempts") [b](shit:passage "a\_b") [c](shit:passage 'at most 3 attempts') [d](shit:passage "a\\_b")`,
			`[a](shit:passage/{1}) [b](shit:passage/{2}) [c](shit:passage/{1}) [d](shit:passage/{2})`, []string{attempts, `a\_b`}, []int{3, 5}},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx := context.Background()
			h := newHarness(t)
			sh := h.sharedAs(t, quotable)
			check := func(what, stored string, linked []LinkedPassage) {
				t.Helper()
				want := c.want
				var quotes []string
				var lines []int
				for i, l := range linked {
					want = strings.ReplaceAll(want, fmt.Sprintf("{%d}", i+1), fmt.Sprint(l.ID))
					p, err := h.st.Passage(ctx, sh.Handle, l.ID)
					if err != nil {
						t.Fatal(err)
					}
					quotes, lines = append(quotes, p.Quote), append(lines, l.Line)
				}
				if stored != want {
					t.Errorf("%s stored %q, want %q", what, stored, want)
				}
				if !slices.Equal(quotes, c.quotes) || !slices.Equal(lines, c.lines) {
					t.Errorf("%s made passages %q on lines %v, want %q on %v", what, quotes, lines, c.quotes, c.lines)
				}
			}
			o, err := h.svc.AgentFileComment(ctx, sh.Handle, "", "# Spec", c.text, 0)
			if err != nil {
				t.Fatal(err)
			}
			check("comment", o.Comments[0].Text, o.Passages)
			if _, err := h.svc.AgentReply(ctx, sh.Handle, o.ID, c.text); err != nil {
				t.Fatal(err)
			}
			posted, err := h.svc.AgentReply(ctx, sh.Handle, o.ID, c.text)
			if err != nil {
				t.Fatal(err)
			}
			check("reply", posted.Text, posted.Passages)
			th, err := h.st.Thread(ctx, sh.Handle, o.ID)
			if err != nil {
				t.Fatal(err)
			}
			if got := th.Comments[2].Text; got != posted.Text {
				t.Errorf("the store holds %q, the reply returned %q", got, posted.Text)
			}
		})
	}
}

// A comment's passages reach the devices with it, on the passages' text in the version it was posted on.
func TestPassageLinksReachDevices(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, specV1)
	d := h.connect(t)
	d.snapshot(t, sh.Handle)

	o, err := h.svc.AgentFileComment(ctx, sh.Handle, "", "the cache", `See [it](shit:passage "**Redis**").`, 0)
	if err != nil {
		t.Fatal(err)
	}
	var created appv1.ThreadCreated
	d.event(t, &created)
	posted, err := h.svc.AgentReply(ctx, sh.Handle, o.ID, `And [it](shit:passage "**Redis**").`)
	if err != nil {
		t.Fatal(err)
	}
	var added appv1.CommentAdded
	d.event(t, &added)
	for _, c := range []struct {
		what, text, want string
		got              []*appv1.Passage
		linked           []LinkedPassage
	}{
		{"ThreadCreated", created.GetThread().GetComments()[0].GetText(), "See [it](shit:passage/%d).", created.GetPassages(), o.Passages},
		{"CommentAdded", added.GetComment().GetText(), "And [it](shit:passage/%d).", added.GetPassages(), posted.Passages},
	} {
		if len(c.linked) != 1 {
			t.Fatalf("%s: linked %v, want one passage", c.what, c.linked)
		}
		p, err := h.st.Passage(ctx, sh.Handle, c.linked[0].ID)
		if err != nil {
			t.Fatal(err)
		}
		if want := fmt.Sprintf(c.want, p.ID); c.text != want {
			t.Errorf("%s has the text %q, want %q", c.what, c.text, want)
		}
		wantPassages(t, c.what, c.got, passageMessages([]store.Passage{p})...)
	}
}

// A link to a passage that can't be stored refuses the comment, naming every one, and posts and keeps nothing.
func TestPassageLinksRefused(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	sh := h.sharedAs(t, quotable)
	th, _, err := h.svc.AgentComment(ctx, sh.Handle, "# Spec", "Title?", 0)
	if err != nil {
		t.Fatal(err)
	}
	const (
		absent    = "the quote isn't in docs/spec.md as it is now: quote its markdown source exactly as the file has it"
		itself    = `quote the passage's markdown source in the link itself, as [text](shit:passage "quote")`
		overLines = "the quote runs over more than one line: quote text within one line"
		notALink  = "not a link as it is written"
		hint      = "\n" + `A link's quote is within one line. Between "…", write " as \", or put the quote between '…' instead; in a table, write | as \|. In HTML, leave a blank line before the link. To show a link as text, put the whole of it in code.`
	)
	noPassage := "review " + sh.Handle + " has no passage 99"
	for _, c := range []struct{ name, text, want string }{
		{"a quote not in the file", `[a](shit:passage "at most 4 attempts")`, `shit:passage "at most 4 attempts": ` + absent},
		{"a quote there more than once", `[a](shit:passage "same")`, `shit:passage "same": the quote occurs 2 times in docs/spec.md, on lines 10 and 11: quote more of the passage you mean`},
		{"a quote over more than one line", "> [a](shit:passage \"same\n> same\")", `shit:passage "same…: ` + overLines},
		{"a quote with a line break by reference", `[a](shit:passage "same&#10;- same")`, `shit:passage "same&#10;- same": ` + overLines},
		{"a quote over a blank line", "[a](shit:passage \"on.\n\nThe\")", `shit:passage "on.: ` + notALink + hint},
		{"no title", `[a](shit:passage)`, `shit:passage: ` + itself},
		{"an empty title", `[a](shit:passage "")`, `shit:passage: ` + itself},
		{"an autolink", `<shit:passage>`, `shit:passage: ` + itself},
		{"a reference-style link", "[a][r]\n\n[r]: shit:passage \"at most 3 attempts\"", `shit:passage: ` + itself},
		{"an unknown id", `[a](shit:passage/99)`, `shit:passage/99: ` + noPassage},
		{"no id", `[a](shit:passage/)`, `shit:passage/: not a link shit knows; ` + itself},
		{"an unescaped quote", `[a](shit:passage "The "hot" path")`, `shit:passage "The "hot" path"): ` + notALink + hint},
		{"an unescaped apostrophe", `[a](shit:passage 'it's C')`, `shit:passage 'it's C'): ` + notALink + hint},
		{"unescaped parentheses", `[a](shit:passage (D (see e)))`, `shit:passage (D (see e))): ` + notALink + hint},
		{"an unescaped quote in a definition", "[a][r]\n\n[r]: shit:passage \"The \"hot\" path\"", `shit:passage "The "hot" path": ` + notALink + hint},
		{"an unescaped quote after a text that is a reference too", "[a](shit:passage \"The \"hot\" path\")\n\n[a]: https://example.com", `shit:passage "The "hot" path"): ` + notALink + hint},
		{"an unescaped pipe in a table", "| x |\n|---|\n| [a](shit:passage \"x | y\") |", `shit:passage "x: ` + notALink + hint},
		{"a text opened in another paragraph", "a [b\n\nc](shit:passage \"# Spec\")", `shit:passage "# Spec"): ` + notALink + hint},
		{"a backtick that closes a stray one", "A ` and [a](shit:passage \"with `jitter` on\")", `shit:passage "with: ` + notALink + hint},
		{"a stray backtick and an unescaped quote", "A ` and [a](shit:passage \"The \"hot\" `x` path\")", `shit:passage "The "hot": ` + notALink + hint},
		{"a stray backtick, and the quote's end on the next line", "> A ` and [a](shit:passage 'with `jitter`\n> on')", `shit:passage 'with: ` + notALink + hint},
		{"a link in an HTML block", "<div>\n[a](shit:passage \"at most 3 attempts\")\n</div>", `shit:passage "at most 3 attempts"): ` + notALink + hint},
		{"a text that a bare URL takes in", `https://x.com/[a](shit:passage "at most 3 attempts")`, `shit:passage "at most 3 attempts"): ` + notALink + hint},
		{"an escaped ]", `[a\](shit:passage "at most 3 attempts")`, `shit:passage "at most 3 attempts"): ` + notALink + hint},
		{"a text that its id would turn into a link definition", `[note]: [a](shit:passage "at most 3 attempts")`,
			"the passages' ids can't be put in the text without changing its links: write the links to passages in a paragraph of their own"},
		{"every bad link, each once, the good one not", `[a](shit:passage "at most 3 attempts") [b](shit:passage "same") [d](shit:thread/99) [e](shit:passage/99) [f](shit:passage "gone") [g](shit:passage "gone") [c](shit:passage "The "hot"")`,
			`shit:passage "same": the quote occurs 2 times in docs/spec.md, on lines 10 and 11: quote more of the passage you mean` + "\n" +
				"shit:thread/99: review " + sh.Handle + " has no thread 99\n" +
				"shit:passage/99: " + noPassage + "\n" +
				`shit:passage "gone": ` + absent + "\n" +
				`shit:passage "The "hot""): ` + notALink + hint},
	} {
		_, err := h.svc.AgentReply(ctx, sh.Handle, th.ID, c.text)
		if !errors.As(err, new(*Refusal)) || err.Error() != c.want {
			t.Errorf("reply with %s: %v\nwant the refusal\n%s", c.name, err, c.want)
		}
		_, _, err = h.svc.AgentComment(ctx, sh.Handle, "# Spec", c.text, 0)
		if !errors.As(err, new(*Refusal)) || err.Error() != c.want {
			t.Errorf("comment with %s: %v\nwant the refusal\n%s", c.name, err, c.want)
		}
	}
	ths, err := h.svc.Threads(ctx, sh.Handle)
	if err != nil || len(ths) != 1 || len(ths[0].Comments) != 1 {
		t.Errorf("threads %+v, %v after refusals; want the one thread with its comment", ths, err)
	}
	if ps, err := h.st.Passages(ctx, sh.Handle, store.SharedDoc); err != nil || len(ps) != 0 {
		t.Errorf("passages %v, %v after refusals; want none", ps, err)
	}
}

// Passage 5, thread 5 and comment 5 are three things: an id resolves as its own kind only, and in its review.
func TestLinkIDsNeverMix(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.write(t, "docs/other.md", specV1)
	other := h.share(t, "docs/other.md")
	elsewhere, err := h.svc.AgentFileComment(ctx, other.Handle, "", "the cache", `[a](shit:passage "**Redis**") [b](shit:passage "the cache") [c](shit:passage "# Spec") [d](shit:passage "Use")`, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := h.svc.AgentReply(ctx, other.Handle, elsewhere.ID, "Another comment."); err != nil {
		t.Fatal(err)
	}
	sh := h.sharedAs(t, specV1)
	o, err := h.svc.AgentFileComment(ctx, sh.Handle, "", "the cache", `See [it](shit:passage "**Redis**").`, 0)
	if err != nil {
		t.Fatal(err)
	}
	ids := map[refKind]int64{refThread: o.ID, refComment: o.Comments[0].ID, refPassage: o.Passages[0].ID}
	if ids[refThread] == ids[refComment] || ids[refThread] == ids[refPassage] || ids[refComment] == ids[refPassage] {
		t.Fatalf("ids %v, want a different one for each kind", ids)
	}
	refused := func(kind refKind, id int64) {
		t.Helper()
		_, err := h.svc.AgentReply(ctx, sh.Handle, o.ID, fmt.Sprintf("[x](shit:%s/%d)", kind, id))
		if want := fmt.Sprintf("shit:%s/%d: review %s has no %s %d", kind, id, sh.Handle, kind, id); !errors.As(err, new(*Refusal)) || err.Error() != want {
			t.Errorf("a link to %s %d: %v, want the refusal %q", kind, id, err, want)
		}
	}
	for kind := range ids {
		for as, id := range ids {
			if as != kind {
				refused(kind, id)
			}
		}
	}
	refused(refPassage, elsewhere.Passages[0].ID)

	text := fmt.Sprintf("[a](shit:thread/%d) [b](shit:comment/%d) [c](shit:passage/%d)", ids[refThread], ids[refComment], ids[refPassage])
	if c, err := h.svc.AgentReply(ctx, sh.Handle, o.ID, text); err != nil || c.Text != text || len(c.Passages) != 0 {
		t.Errorf("a reply linking each by its id: %+v, %v; want it posted as written, making no passage", c, err)
	}
}

// With no device open and no wait running, nothing watches a file but the reply itself.
func TestReplyQuotesItsFileAsItIsNow(t *testing.T) {
	ctx := context.Background()
	h := newHarness(t)
	h.write(t, "docs/plan.md", planV1)
	sh := h.sharedAs(t, specV1)
	o, err := h.svc.AgentFileComment(ctx, sh.Handle, "docs/plan.md", "**Redis**", "Postgres instead?", 0)
	if err != nil {
		t.Fatal(err)
	}

	h.write(t, "docs/plan.md", "# Plan\n\nUse **Postgres** here.\n")
	posted, err := h.svc.AgentReply(ctx, sh.Handle, o.ID, `Now [it is](shit:passage "**Postgres**").`)
	if err != nil {
		t.Fatal(err)
	}
	if len(posted.Passages) != 1 || posted.Passages[0].Line != 3 {
		t.Fatalf("passages %v, want one on line 3", posted.Passages)
	}
	if p, err := h.st.Passage(ctx, sh.Handle, posted.Passages[0].ID); err != nil || p.File != o.Thread.File || p.Quote != "**Postgres**" {
		t.Errorf("passage %+v, %v; want **Postgres** in docs/plan.md", p, err)
	}

	// Text of the shared doc isn't the file's.
	_, err = h.svc.AgentReply(ctx, sh.Handle, o.ID, `[x](shit:passage "the cache")`)
	if want := `shit:passage "the cache": the quote isn't in docs/plan.md as it is now: quote its markdown source exactly as the file has it`; !errors.As(err, new(*Refusal)) || err.Error() != want {
		t.Errorf("quoting the shared doc: %v, want the refusal %q", err, want)
	}

	// A file that can't be read takes replies, but no quotes.
	if err := os.Remove(h.path("docs/plan.md")); err != nil {
		t.Fatal(err)
	}
	_, err = h.svc.AgentReply(ctx, sh.Handle, o.ID, `[x](shit:passage "**Postgres**")`)
	if want := `shit:passage "**Postgres**": docs/plan.md can't be read now (`; !errors.As(err, new(*Refusal)) || !strings.HasPrefix(err.Error(), want) {
		t.Errorf("quoting a missing file: %v, want a refusal starting %q", err, want)
	}
	if _, err := h.svc.AgentReply(ctx, sh.Handle, o.ID, "I removed it."); err != nil {
		t.Errorf("a reply on a missing file's thread: %v, want it posted", err)
	}
}
