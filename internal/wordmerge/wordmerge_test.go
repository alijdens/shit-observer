package wordmerge

import (
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alijdens/shit-observer/internal/files"
)

// marked returns text with its [[...]] markers taken out, and the ranges they marked.
func marked(t *testing.T, text string) (string, []Range) {
	t.Helper()
	var b strings.Builder
	var rs []Range
	for {
		s := strings.Index(text, "[[")
		if s < 0 {
			break
		}
		e := strings.Index(text[s:], "]]")
		if e < 0 {
			t.Fatalf("unclosed marker in %q", text)
		}
		b.WriteString(text[:s])
		start := b.Len()
		b.WriteString(text[s+2 : s+e])
		rs = append(rs, Range{start, b.Len()})
		text = text[s+e+2:]
	}
	b.WriteString(text)
	return b.String(), rs
}

func TestMerge(t *testing.T) {
	const doc = "Intro (first).\n\nThe quick brown fox jumps over the lazy dog.\n\nOutro: last"
	const docBlock = "The quick brown fox jumps over the lazy dog."
	tests := []struct {
		name         string
		base, block  string
		theirs, edit string
		// want is the merged text, or theirs with the conflicts marked.
		want     string
		conflict bool
	}{
		{
			name:   "no change meanwhile",
			theirs: doc,
			edit:   "The slow brown fox walks over the lazy dog!",
			want:   "Intro (first).\n\nThe slow brown fox walks over the lazy dog!\n\nOutro: last",
		},
		{
			name:   "a change meanwhile before the block shifts its range",
			theirs: "A much longer intro (first).\n\nThe quick brown fox jumps over the lazy dog.\n\nOutro: last",
			edit:   "The slow brown fox jumps over the lazy dog.",
			want:   "A much longer intro (first).\n\nThe slow brown fox jumps over the lazy dog.\n\nOutro: last",
		},
		{
			name:   "a change meanwhile after the block",
			theirs: "Intro (first).\n\nThe quick brown fox jumps over the lazy dog.\n\nOutro: the end",
			edit:   "The slow brown fox jumps over the lazy dog.",
			want:   "Intro (first).\n\nThe slow brown fox jumps over the lazy dog.\n\nOutro: the end",
		},
		{
			name:   "a change meanwhile to other words of the block",
			theirs: "Intro (first).\n\nThe quick brown fox jumps over the sleepy dog.\n\nOutro: last",
			edit:   "The slow brown fox jumps over the lazy dog.",
			want:   "Intro (first).\n\nThe slow brown fox jumps over the sleepy dog.\n\nOutro: last",
		},
		{
			name:     "the same words changed on both sides",
			theirs:   "Intro (first).\n\nThe [[fast]] brown fox jumps over the lazy dog.\n\nOutro: last",
			edit:     "The slow brown fox jumps over the lazy dog.",
			conflict: true,
		},
		{
			name:     "a change meanwhile right next to the owner's",
			theirs:   "Intro (first).\n\nThe [[quick red]] fox jumps over the lazy dog.\n\nOutro: last",
			edit:     "The slow brown fox jumps over the lazy dog.",
			conflict: true,
		},
		{
			name:     "a change meanwhile next to the owner's across a line break",
			base:     "The quick\nbrown fox.",
			block:    "The quick\nbrown fox.",
			theirs:   "The [[quick\nred]] fox.",
			edit:     "The slow\nbrown fox.",
			conflict: true,
		},
		{
			name:     "both sides inserting at the same point",
			theirs:   "Intro (first).\n\nThe quick brown fox jumps over the [[really ]]lazy dog.\n\nOutro: last",
			edit:     "The quick brown fox jumps over the very lazy dog.",
			conflict: true,
		},
		{
			name:   "the same change on both sides lands once",
			theirs: "Intro (first).\n\nThe slow brown fox jumps over the sleepy dog.\n\nOutro: last",
			edit:   "The slow brown fox jumps over the lazy dog.",
			want:   "Intro (first).\n\nThe slow brown fox jumps over the sleepy dog.\n\nOutro: last",
		},
		{
			name:     "the block deleted meanwhile",
			theirs:   "Intro (first).\n\n[[]]Outro: last",
			edit:     "The slow brown fox jumps over the lazy dog.",
			conflict: true,
		},
		{
			name:     "the owner deleting a block changed meanwhile",
			theirs:   "Intro (first).\n\n[[The quick brown fox jumps over the sleepy dog.]]\n\nOutro: last",
			edit:     "",
			conflict: true,
		},
		{
			name:   "the owner deleting a block nobody changed",
			theirs: "Intro (first, changed).\n\nThe quick brown fox jumps over the lazy dog.\n\nOutro: last",
			edit:   "",
			want:   "Intro (first, changed).\n\n\n\nOutro: last",
		},
		{
			name:   "words apart by punctuation aren't adjacent",
			base:   "Red, green and blue.",
			block:  "Red, green and blue.",
			theirs: "Crimson, green and blue.",
			edit:   "Red, lime and blue.",
			want:   "Crimson, lime and blue.",
		},
		{
			name:   "words apart by a blank line aren't adjacent",
			base:   "First paragraph\n\nSecond paragraph",
			block:  "Second paragraph",
			theirs: "First section\n\nSecond paragraph",
			edit:   "Other paragraph",
			want:   "First section\n\nOther paragraph",
		},
		{
			name:   "re-wrapping meanwhile next to the owner's words",
			theirs: "Intro (first).\n\nThe quick brown\nfox jumps over\nthe lazy dog.\n\nOutro: last",
			edit:   "The quick red fox jumps over the lazy dog.",
			want:   "Intro (first).\n\nThe quick red\nfox jumps over\nthe lazy dog.\n\nOutro: last",
		},
		{
			name:   "the owner re-wrapping next to a change meanwhile",
			theirs: "Intro (first).\n\nThe quick red fox jumps over the lazy dog.\n\nOutro: last",
			edit:   "The quick brown\nfox jumps over\nthe lazy dog.",
			want:   "Intro (first).\n\nThe quick red\nfox jumps over\nthe lazy dog.\n\nOutro: last",
		},
		{
			name:     "re-wrapping meanwhile inside the words the owner changed conflicts",
			theirs:   "Intro (first).\n\nThe quick [[brown\nfox]] jumps over the lazy dog.\n\nOutro: last",
			edit:     "The quick cat jumps over the lazy dog.",
			conflict: true,
		},
		{
			name:     "the owner re-indenting inside words changed meanwhile conflicts",
			base:     "```\na = 1\n    b = 2\n```",
			block:    "```\na = 1\n    b = 2\n```",
			theirs:   "```\na = [[3\n    c]] = 2\n```",
			edit:     "```\na = 1\n  b = 2\n```",
			conflict: true,
		},
		{
			name:     "both sides changing the same space differently conflicts",
			base:     "```\nif x:\n    y\n```",
			block:    "```\nif x:\n    y\n```",
			theirs:   "```\nif x:[[\n\t]]y\n```",
			edit:     "```\nif x:\n  y\n```",
			conflict: true,
		},
		{
			name:     "re-wrapping overlapping spaces differently conflicts",
			base:     "one  two",
			block:    "one ",
			theirs:   "one[[\t]]two",
			edit:     "one\n",
			conflict: true,
		},
		{
			name:     "a blank line added meanwhile next to the owner's words is a change",
			base:     "The quick brown fox. Jumps over.",
			block:    "The quick brown fox. Jumps over.",
			theirs:   "The quick brown fox.[[\n\nJumps]] over.",
			edit:     "The quick brown fox. Leaps over.",
			conflict: true,
		},
		{
			name:   "markdown punctuation and line breaks outside the changed words are kept",
			base:   "# Title\n\n- **Bold** item one\n- item `two`\n  wrapped *line*\n\n> quote",
			block:  "- **Bold** item one\n- item `two`\n  wrapped *line*",
			theirs: "# Title\n\n- **Bold** item one\n- item `2`\n  wrapped *line*\n\n> quoted text",
			edit:   "- **Strong** item one\n- item `two`\n  wrapped *row*",
			want:   "# Title\n\n- **Strong** item one\n- item `2`\n  wrapped *row*\n\n> quoted text",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			base, block := tc.base, tc.block
			if base == "" {
				base, block = doc, docBlock
			}
			s := strings.Index(base, block)
			theirs, want := marked(t, tc.theirs)
			got, err := Merge(base, theirs, block, tc.edit, Range{s, s + len(block)})
			if err != nil {
				t.Fatal(err)
			}
			if !tc.conflict {
				if got.Conflicts != nil || got.Text != tc.want {
					t.Fatalf("got %q, conflicts %v; want %q", got.Text, got.Conflicts, tc.want)
				}
				return
			}
			if got.Text != "" || !slices.Equal(got.Conflicts, want) {
				t.Fatalf("got %q, conflicts %v; want conflicts %v", got.Text, got.Conflicts, want)
			}
		})
	}
}

func TestMergeRange(t *testing.T) {
	const base = "Intro.\n\nThe quick brown fox.\n\nOutro."
	const block = "The quick brown fox."
	tests := []struct {
		name, theirs, edit string
		// want is the merged text, or theirs on a conflict, with the edited range marked.
		want string
	}{
		{
			name:   "no change meanwhile",
			theirs: base,
			edit:   "The slow fox.",
			want:   "Intro.\n\n[[The slow fox.]]\n\nOutro.",
		},
		{
			name:   "changes meanwhile before, after and inside the block",
			theirs: "A long intro.\n\nThe quick brown cat.\n\nOutro, more.",
			edit:   "The slow brown fox.",
			want:   "A long intro.\n\n[[The slow brown cat.]]\n\nOutro, more.",
		},
		{
			name:   "the owner adding at the block's end",
			theirs: base,
			edit:   "The quick brown fox.\n\nA new paragraph.",
			want:   "Intro.\n\n[[The quick brown fox.\n\nA new paragraph.]]\n\nOutro.",
		},
		{
			name:   "the owner deleting the block",
			theirs: "Intro, changed.\n\nThe quick brown fox.\n\nOutro.",
			edit:   "",
			want:   "Intro, changed.\n\n[[]]\n\nOutro.",
		},
		{
			name:   "a conflict maps the block into theirs",
			theirs: "Intro, changed.\n\nThe fast brown fox.\n\nOutro.",
			edit:   "The slow brown fox.",
			want:   "Intro, changed.\n\n[[The fast brown fox.]]\n\nOutro.",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			s := strings.Index(base, block)
			got, err := Merge(base, tc.theirs, block, tc.edit, Range{s, s + len(block)})
			if err != nil {
				t.Fatal(err)
			}
			want, rs := marked(t, tc.want)
			text := got.Text
			if got.Conflicts != nil {
				text = tc.theirs
			}
			if text != want || got.Range != rs[0] {
				t.Fatalf("got %q, range %v (conflicts %v); want %q, range %v", text, got.Range, got.Conflicts, want, rs[0])
			}
		})
	}
}

func TestMergeConflictPassage(t *testing.T) {
	const base = "Intro.\n\n- one two\n- three four\n\nOutro."
	const block = "- one two"
	tests := []struct {
		name, theirs, edit string
		// passage is base, and widened theirs, each with the conflict's passage marked.
		passage, widened string
	}{
		{
			name:    "a conflict inside the block is the block",
			theirs:  "Intro.\n\n- one 2\n- three four\n\nOutro.",
			edit:    "- one deux",
			passage: "Intro.\n\n[[- one two]]\n- three four\n\nOutro.",
			widened: "Intro.\n\n[[- one 2]]\n- three four\n\nOutro.",
		},
		{
			name:    "a change meanwhile across the block's end widens it",
			theirs:  "Intro.\n\n- one 2 3 four\n\nOutro.",
			edit:    "- one deux",
			passage: "Intro.\n\n[[- one two\n- three]] four\n\nOutro.",
			widened: "Intro.\n\n[[- one 2 3]] four\n\nOutro.",
		},
		{
			name:    "one across the block's start widens it back",
			theirs:  "Intro and 1 two\n- three four\n\nOutro.",
			edit:    "- uno two",
			passage: "Intro[[.\n\n- one two]]\n- three four\n\nOutro.",
			widened: "Intro[[ and 1 two]]\n- three four\n\nOutro.",
		},
		{
			name:    "a block deleted meanwhile widens to the next word theirs kept",
			theirs:  "Intro.\n\n- three four\n\nOutro.",
			edit:    "- one deux",
			passage: "Intro.\n\n[[- one two\n- three]] four\n\nOutro.",
			widened: "Intro.\n\n[[- three]] four\n\nOutro.",
		},
		{
			name:    "past the doc's end, back to the word before",
			theirs:  "Intro.\n\n",
			edit:    "- one deux",
			passage: "[[Intro.\n\n- one two\n- three four\n\nOutro.]]",
			widened: "[[Intro.\n\n]]",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			s := strings.Index(base, block)
			got, err := Merge(base, tc.theirs, block, tc.edit, Range{s, s + len(block)})
			if err != nil {
				t.Fatal(err)
			}
			_, passage := marked(t, tc.passage)
			_, widened := marked(t, tc.widened)
			if got.Conflicts == nil || got.Passage != passage[0] || got.Widened != widened[0] {
				t.Fatalf("passage %v, widened %v (conflicts %v); want %v, %v", got.Passage, got.Widened, got.Conflicts, passage[0], widened[0])
			}
		})
	}
}

// A paired device picks the base version and the new text, and the merge runs under the review's recording lock, so a
// doc at the size limit with a change at every word on both sides still merges promptly: the owner re-wrapping every
// line, theirs changing every other word. The deadline is a guard, not a measurement: the merge takes about 2 s here,
// most of it the diffs, and matching each change against every change of the other side took over 30 s.
func TestMergeOfADocAtTheSizeLimitIsLinear(t *testing.T) {
	var base, theirs, edit, want strings.Builder
	for i := 0; base.Len() < files.MaxSize-8; i++ {
		word := "ab"
		if i%2 == 1 {
			word = "cd"
		}
		base.WriteString(word + " ")
		theirs.WriteString(strings.Replace(word, "cd", "ef", 1) + " ")
		edit.WriteString(word + "\n")
		want.WriteString(strings.Replace(word, "cd", "ef", 1) + "\n")
	}
	done := make(chan Result, 1)
	go func() {
		got, err := Merge(base.String(), theirs.String(), base.String(), edit.String(), Range{0, base.Len()})
		if err != nil {
			t.Error(err)
		}
		done <- got
	}()
	select {
	case got := <-done:
		if got.Conflicts != nil || got.Text != want.String() {
			t.Fatalf("got conflicts %v, text equal to the expected one: %v", got.Conflicts, got.Text == want.String())
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the merge took over 30 s")
	}
}

func TestMergeRefuses(t *testing.T) {
	const base = "One two three."
	tests := []struct {
		name    string
		oldText string
		r       Range
		want    error
	}{
		{"old text not the base's in the range", "two", Range{0, 3}, ErrOldText},
		{"range past the base's end", "three.", Range{8, 15}, ErrRange},
		{"range reversed", "", Range{5, 4}, ErrRange},
		{"range before the base's start", "", Range{-1, 0}, ErrRange},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Merge(base, base, tc.oldText, "four", tc.r); !errors.Is(err, tc.want) {
				t.Fatalf("got %v, want %v", err, tc.want)
			}
		})
	}
}
