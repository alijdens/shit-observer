package placement

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"unicode/utf16"
)

// aligners runs a test under the library's diff and under both ways a diff can break ties between equally short
// diffs: matching elements as early as possible, or as late as possible.
var aligners = map[string]aligner{"library": align, "earliest": earliest, "latest": latest}

// earliest is a textbook LCS that matches each element of a with the first element of b it can.
func earliest(a, b []string) []int {
	lcs := make([][]int, len(a)+1)
	for i := range lcs {
		lcs[i] = make([]int, len(b)+1)
	}
	for i := len(a) - 1; i >= 0; i-- {
		for j := len(b) - 1; j >= 0; j-- {
			if a[i] == b[j] {
				lcs[i][j] = 1 + lcs[i+1][j+1]
			} else {
				lcs[i][j] = max(lcs[i+1][j], lcs[i][j+1])
			}
		}
	}
	m := make([]int, len(a))
	for i, j := 0, 0; i < len(a); {
		switch {
		case j < len(b) && a[i] == b[j]:
			m[i] = j
			i, j = i+1, j+1
		case j < len(b) && lcs[i][j+1] >= lcs[i+1][j]:
			j++
		default:
			m[i] = -1
			i++
		}
	}
	return m
}

// latest is earliest on the reversed sequences.
func latest(a, b []string) []int {
	m := earliest(reversed(a), reversed(b))
	out := make([]int, len(a))
	for i, j := range m {
		out[len(a)-1-i] = -1
		if j >= 0 {
			out[len(a)-1-i] = len(b) - 1 - j
		}
	}
	return out
}

func reversed(s []string) []string {
	r := make([]string, len(s))
	for i, v := range s {
		r[len(s)-1-i] = v
	}
	return r
}

// marked splits a fixture into its text and the range between ⟦ and ⟧, in UTF-16 code units. A fixture without
// marks has no range.
func marked(t *testing.T, s string) (string, *Range) {
	t.Helper()
	before, rest, ok := strings.Cut(s, "⟦")
	if !ok {
		return s, nil
	}
	inside, after, ok := strings.Cut(rest, "⟧")
	if !ok {
		t.Fatalf("unclosed mark in %q", s)
	}
	start := u16len(before)
	return before + inside + after, &Range{start, start + u16len(inside)}
}

// pointed splits a fixture into its text and the points at each ‸, in UTF-16 code units: where a diff's ties decide
// between points, each is marked.
func pointed(s string) (string, []int) {
	var points []int
	parts := strings.Split(s, "‸")
	for _, p := range parts[:len(parts)-1] {
		n := u16len(p)
		if len(points) > 0 {
			n += points[len(points)-1]
		}
		points = append(points, n)
	}
	return strings.Join(parts, ""), points
}

// atOneOf reports whether at is one of points, or nil when there are none.
func atOneOf(at *int, points []int) bool {
	if at == nil {
		return len(points) == 0
	}
	return slices.Contains(points, *at)
}

func u16len(s string) int { return len(utf16.Encode([]rune(s))) }

// Surroundings for the copy fixtures, longer than the context compared, and a note as long as the passage, so that
// only how near the matching surroundings are tells the copies apart.
const (
	lead = "Our intro sentence carries several distinct words before it. "
	tail = " Then an outro sentence holds yet more distinct words."
	note = "Side note here: "
)

func TestMap(t *testing.T) {
	tests := []struct {
		name     string
		old, new string
		want     State
	}{
		{
			name: "a change elsewhere shifts it",
			old:  "Intro words here.\n\nThe ⟦cache layer⟧ stores sessions.\n\nOutro.",
			new:  "Intro words were changed quite a lot.\n\nThe ⟦cache layer⟧ stores sessions.\n\nOutro text added.",
			want: Unchanged,
		},
		{
			name: "text inserted right before stays outside",
			old:  "We use ⟦Redis⟧ for caching.",
			new:  "We use fast ⟦Redis⟧ for caching.",
			want: Unchanged,
		},
		{
			name: "text inserted right after stays outside",
			old:  "We use ⟦Redis⟧ for caching.",
			new:  "We use ⟦Redis⟧ cluster for caching.",
			want: Unchanged,
		},
		{
			name: "a typo fixed",
			old:  "Before. ⟦The quick brwon fox jumps⟧ over the dog.",
			new:  "Before. ⟦The quick brown fox jumps⟧ over the dog.",
			want: Edited,
		},
		{
			name: "a word added inside",
			old:  "Before. ⟦The quick brown fox jumps⟧ over the dog.",
			new:  "Before. ⟦The quick brown fox happily jumps⟧ over the dog.",
			want: Edited,
		},
		{
			name: "the leading half deleted",
			old:  "Start here. ⟦alpha beta gamma delta⟧ end there.",
			new:  "Start here. ⟦gamma delta⟧ end there.",
			want: Edited,
		},
		{
			name: "the leading half deleted, with the paragraph before rewritten",
			old:  "Intro para has words.\n\n⟦alpha beta gamma delta⟧ end.",
			new:  "A brand new long intro paragraph with lots of text.\n\n⟦gamma delta⟧ end.",
			want: Edited,
		},
		{
			name: "the leading half deleted, with the text before it rewritten in the same change",
			old:  "Start here ⟦alpha beta gamma delta⟧ end.",
			new:  "Something entirely different and long ⟦gamma delta⟧ end.",
			want: Edited,
		},
		{
			name: "the sentence rewritten in place",
			old:  "First sentence stays. ⟦The old claim was wrong entirely.⟧ Last sentence stays.",
			new:  "First sentence stays. ⟦A new statement replaces it now.⟧ Last sentence stays.",
			want: Rewritten,
		},
		{
			name: "the sentence rewritten in place, with another edit a few words on",
			old:  "First sentence stays. ⟦The old claim was wrong entirely.⟧ The next sentence stays put. Final words here.",
			new:  "First sentence stays. ⟦A new statement replaces it now.⟧ The next sentence stays put. Closing remark added.",
			want: Rewritten,
		},
		{
			name: "most of it deleted, nothing around it touched",
			old:  "Start here. ⟦alpha beta gamma delta⟧ end there.",
			new:  "Start here. ⟦gamma⟧ end there.",
			want: Rewritten,
		},
		{
			name: "a whole paragraph rewritten",
			old:  "Intro.\n\n⟦Old paragraph text here.⟧\n\nOutro.",
			new:  "Intro.\n\n⟦Brand fresh wording now.⟧\n\nOutro.",
			want: Rewritten,
		},
		{
			name: "ending inside whitespace that got shorter",
			old:  "Some ⟦words  ⟧  ",
			new:  "Some ⟦words ⟧",
			want: Unchanged,
		},
		{
			name: "re-wrapped",
			old:  "Para one.\n\nSome ⟦long sentence that\nwraps here⟧ and more.",
			new:  "Para one.\n\nSome ⟦long sentence\nthat wraps here⟧ and more.",
			want: Unchanged,
		},
		{
			name: "re-indented",
			old:  "- item ⟦one two\n  three⟧ four",
			new:  "- item ⟦one two\n      three⟧ four",
			want: Unchanged,
		},
		{
			name: "CRLF line endings",
			old:  "Para one.\r\n\r\nSome ⟦long sentence that\r\nwraps here⟧ and more.\r\n",
			new:  "Para one.\n\nSome ⟦long sentence that\nwraps here⟧ and more.\n",
			want: Unchanged,
		},
		{
			name: "a paragraph split inside",
			old:  "Intro.\n\n⟦The first half of it. The second half of it⟧ follows.",
			new:  "Intro.\n\n⟦The first half of it.\n\nThe second half of it⟧ follows.",
			want: Edited,
		},
		{
			name: "two paragraphs merged inside",
			old:  "Intro.\n\n⟦Alpha beta.\r\n\r\nGamma delta.⟧\n\nOutro.",
			new:  "Intro.\n\n⟦Alpha beta. Gamma delta.⟧\n\nOutro.",
			want: Edited,
		},
		{
			name: "text inserted inside, with no space around it",
			old:  "Edit ⟦config.yaml⟧ first.",
			new:  "Edit ⟦config.local.yaml⟧ first.",
			want: Edited,
		},
		{
			name: "text inserted right after, with no space around it",
			old:  "Edit (⟦config.yaml⟧) first.",
			new:  "Edit (⟦config.yaml⟧.bak) first.",
			want: Unchanged,
		},
		{
			name: "edits on both sides",
			old:  "We use ⟦Redis⟧ for caching.",
			new:  "Our team picked ⟦Redis⟧ as the cache.",
			want: Unchanged,
		},
		{
			name: "moved unchanged",
			old:  "⟦**Move me please now.**⟧ Long paragraph with many many words that stays in place for sure.\n\nEnd.",
			new:  "Long paragraph with many many words that stays in place for sure. ⟦**Move me please now.**⟧\n\nEnd.",
			want: Moved,
		},
		{
			name: "moved and heavily edited",
			old:  "⟦Move me please now.⟧ Long paragraph with many many words that stays in place for sure.\n\nEnd.",
			new:  "‸Long paragraph with many many words that stays in place for sure. Please move me now, at once.\n\nEnd.",
			want: Detached,
		},
		{
			name: "moved, with a look-alike added elsewhere",
			old:  "⟦Move me please now.⟧ Long paragraph with many many words that stays in place for sure.\n\nEnd.",
			new:  "‸Long paragraph with many many words that stays in place for sure. Move me please now.\n\nEnd. Move me please now.",
			want: Detached,
		},
		{
			name: "a short passage moved alone",
			old:  "Alpha beta gamma ⟦Redis cache⟧ delta epsilon zeta eta theta.\n\nOmega.",
			new:  "Alpha beta gamma ‸delta epsilon zeta eta theta.\n\nOmega with Redis cache.",
			want: Detached,
		},
		{
			name: "a short passage moved with its surroundings",
			old:  "⟦Redis cache⟧ sits right here. Long paragraph with many many words that stays in place for sure.\n\nEnd.",
			new:  "Long paragraph with many many words that stays in place for sure. ⟦Redis cache⟧ sits right here.\n\nEnd.",
			want: Moved,
		},
		{
			name: "replaced by a new paragraph",
			old:  "Intro words. ⟦Old words here.⟧\n\nOutro.",
			new:  "Intro words.\n\nFresh new paragraph.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "moved away with new text in its place",
			old: "Intro.\n\n⟦Sentence about caching layers.⟧ Middle words remain here for length.\n\n" +
				"Other paragraph text continues on.",
			new: "Intro.\n\nReplacement text goes there. Middle words remain here for length.\n\n" +
				"Other paragraph text continues on. ⟦Sentence about caching layers.⟧",
			want: Moved,
		},
		{
			name: "an identical copy inserted before it",
			old:  lead + "⟦Copy me exactly.⟧" + tail,
			new:  lead + note + "Copy me exactly. ⟦Copy me exactly.⟧" + tail,
			want: Unchanged,
		},
		{
			name: "an identical copy inserted after it",
			old:  lead + "⟦Copy me exactly.⟧" + tail,
			new:  lead + "⟦Copy me exactly.⟧ Copy me exactly. " + note + tail,
			want: Unchanged,
		},
		{
			name: "the commented copy deleted while a twin remains",
			old:  lead + note + "⟦Copy me exactly.⟧ Copy me exactly." + tail,
			// Whether the copy left is the passage or its twin is the diff's tie to break.
			new:  lead + "‸Copy me exactly. ‸" + strings.TrimPrefix(tail, " "),
			want: Detached,
		},
		{
			name: "the twin deleted while the commented copy remains",
			old:  lead + note + "Copy me exactly. ⟦Copy me exactly.⟧" + tail,
			new:  lead + "⟦Copy me exactly.⟧" + tail,
			want: Unchanged,
		},
		{
			name: "deleted while a longer neighbour is rewritten",
			old: "Intro.\n\n⟦Short claim here.⟧ The neighbouring sentence is much longer than the passage and " +
				"keeps going.\n\nOutro.",
			new:  "Intro.\n\nA completely different sentence replaced all of that content with fresh wording.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "deleted while a longer neighbour is rewritten into text sharing one of its words",
			old: "Intro.\n\n⟦Short claim here.⟧ The neighbouring sentence is much longer than the passage and " +
				"keeps going.\n\nOutro.",
			new:  "Intro.\n\nA completely different sentence here replaced all of that content with fresh wording.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "deleted while the next paragraph is rewritten, sharing a word with it",
			old:  "Intro.\n\n⟦The cache stores sessions for users.⟧\n\nNext paragraph explains deployment steps.\n\nOutro.",
			new:  "Intro.\n\nNext we describe the rollout process instead.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "a few words left while the rest of its sentence is rewritten",
			old: "Intro.\n\n⟦one two three four five six seven eight nine ten⟧ aa bb cc dd ee ff gg hh ii jj kk ll mm " +
				"nn.\n\nOutro.",
			new: "Intro.\n\none two three four completely fresh wording about the rollout that nobody wrote before " +
				"here.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "its paragraph and the next replaced by one",
			old:  "Intro.\n\n⟦The cache stores sessions⟧\n\nNext paragraph here\n\nOutro.",
			new:  "Intro.\n\nCompletely new wording replaces both\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "its paragraph and the next replaced by one, ending in the same punctuation",
			old:  "Intro.\n\n⟦The cache stores sessions for users.⟧\n\nNext paragraph explains deployment steps.\n\nOutro.",
			new:  "Intro.\n\nWe describe the rollout process instead.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "its paragraph deleted: it was where the next one starts",
			old:  "Intro.\n\n⟦Para.⟧\n\nOutro.",
			new:  "Intro.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "the last paragraph deleted: it was at the end",
			old:  "Intro.\n\nPara.\n\n⟦Outro.⟧",
			new:  "Intro.\n\nPara.‸",
			want: Detached,
		},
		{
			name: "deleted before a rule: it was at the rule",
			old:  "Intro.\n\n⟦Para.⟧\n\n---\n\nOutro.",
			new:  "Intro.\n\n‸---\n\nOutro.",
			want: Detached,
		},
		{
			name: "deleted between two rules: it was at the second",
			old:  "Intro.\n\n***\n\n⟦Para.⟧\n\n---\n\nOutro.",
			new:  "Intro.\n\n***\n\n‸---\n\nOutro.",
			want: Detached,
		},
		{
			name: "deleted after a rule: it was after it",
			old:  "Intro.\n\n---\n\n⟦Para.⟧\n\nOutro.",
			new:  "Intro.\n\n---\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "deleted before a rule that ends the doc: it was at the rule",
			old:  "Intro.\n\n⟦Para.⟧\n\n---\n",
			new:  "Intro.\n\n‸---\n",
			want: Detached,
		},
		{
			name: "deleted before an image: it was at the image's start",
			old:  "Intro.\n\n⟦Para.⟧\n\n![the map](map.png)\n\nOutro.",
			new:  "Intro.\n\n‸![the map](map.png)\n\nOutro.",
			want: Detached,
		},
		{
			name: "deleted but for its full stop, the same as the one before it: it was where the next one starts",
			old:  "Intro.\n\n⟦Para⟧.\n\nOutro.",
			new:  "Intro.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "deleted after multi-unit characters",
			old:  "😀👍🏽 naïve 𝔘.\n\n⟦Para.⟧\n\nOutro.",
			new:  "😀👍🏽 naïve 𝔘 café.\n\n‸Outro.",
			want: Detached,
		},
		{
			name: "emoji and other multi-unit characters before it",
			old:  "😀👍🏽 naïve 𝔘 ⟦target words⟧ end",
			new:  "😀👍🏽 naïve 𝔘 🎉 café ⟦target words⟧ end",
			want: Unchanged,
		},
	}
	for _, tt := range tests {
		for an, al := range aligners {
			t.Run(fmt.Sprintf("%s/%s", tt.name, an), func(t *testing.T) {
				oldText, oldRange := marked(t, tt.old)
				newText, newRange := marked(t, tt.new)
				newText, at := pointed(newText)
				got := mapWith(oldText, []Range{*oldRange}, newText, DefaultSettings(), al)[0]
				want := Placement{State: tt.want, Range: newRange}
				if fmt.Sprint(got.State, deref(got.Range)) != fmt.Sprint(want.State, deref(want.Range)) || !atOneOf(got.At, at) {
					t.Errorf("got %s %v at %v, want %s %v at %v", got.State, show(newText, got.Range), deref(got.At),
						want.State, show(newText, want.Range), at)
				}
			})
		}
	}
}

func deref[T any](p *T) any {
	if p == nil {
		return nil
	}
	return *p
}

func show(text string, r *Range) string {
	if r == nil {
		return "none"
	}
	u := utf16.Encode([]rune(text))
	return fmt.Sprintf("%v %q", *r, string(utf16.Decode(u[r.Start:r.End])))
}

func TestCompare(t *testing.T) {
	for _, tc := range []struct {
		name        string
		quote, text string
		want        State
	}{
		{"the same", "Use **Redis** for the cache.", "Use **Redis** for the cache.", Unchanged},
		{"re-wrapped", "Use Redis for\nthe cache", "Use Redis\r\n  for the cache", Unchanged},
		{"a blank line added", "Use Redis\nfor the cache", "Use Redis\n\nfor the cache", Edited},
		{"whitespace at the quote's edges", " Redis\n", "Redis", Unchanged},
		{"whitespace at the text's edges", "Redis", "\n\nRedis ", Unchanged},
		{"markup alone changed", "**Redis**", "Redis", Edited},
		{"a word added", "Use Redis for the cache", "Use Redis for the session cache", Edited},
		{"half the words survive", "Use Redis for caching", "Use Redis when storing", Edited},
		{"fewer than half survive", "Use Redis for caching", "Use Postgres when storing", Rewritten},
		{"no word survives", "Use Redis.", "Store sessions.", Rewritten},
		// Punctuation that survives doesn't count for a passage with words.
		{"only punctuation survives", "**Redis**.", "**Postgres**.", Rewritten},
		{"words in another order", "alpha beta gamma delta", "delta gamma beta alpha", Rewritten},
		{"punctuation alone, half of it", "->", "=>", Edited},
		{"punctuation alone, none of it", "---", "***", Rewritten},
	} {
		if got := Compare(tc.quote, tc.text, DefaultSettings()); got != tc.want {
			t.Errorf("%s: %q as %q is %s, want %s", tc.name, tc.quote, tc.text, got, tc.want)
		}
	}
}

func TestMapSearchGivesUpPastItsEvaluationLimit(t *testing.T) {
	oldText, r := marked(t, "⟦Move me please now.⟧ Long paragraph with many many words that stays in place for sure.")
	newText, moved := marked(t, "Long paragraph with many many words that stays in place for sure. ⟦Move me please now.⟧")
	// Each of the passage's first three words starts a stretch of the inserted text sharing enough of it to compare.
	for limit, want := range map[int]Placement{3: {State: Moved, Range: moved}, 2: {State: Detached}} {
		s := DefaultSettings()
		s.SearchMaxEvaluations = limit
		got := Map(oldText, []Range{*r}, newText, s)[0]
		if fmt.Sprint(got.State, deref(got.Range)) != fmt.Sprint(want.State, deref(want.Range)) {
			t.Errorf("limit %d: got %s %v, want %s %v", limit, got.State, deref(got.Range), want.State, deref(want.Range))
		}
	}
}

func TestMapRoundsOffsetsInsideACharacterUp(t *testing.T) {
	text := "x😀y😀z" // 😀 takes units 1-2 and 4-5
	got := Map(text, []Range{{2, 5}}, text, DefaultSettings())[0]
	if got.State != Unchanged || got.Range == nil || *got.Range != (Range{3, 6}) {
		t.Errorf("got %s %v, want unchanged {3 6}", got.State, deref(got.Range))
	}
}

func TestMapRejectsInvalidRanges(t *testing.T) {
	got := Map("some text", []Range{{-1, 2}, {3, 20}, {4, 4}, {5, 2}}, "some text", DefaultSettings())
	for i, p := range got {
		if p.State != Detached || p.Range != nil || p.At != nil {
			t.Errorf("range %d: got %s %v at %v, want detached with no point", i, p.State, p.Range, deref(p.At))
		}
	}
}

func TestMapPoints(t *testing.T) {
	tests := []struct {
		name     string
		old, new string
	}{
		{
			name: "text inserted before shifts it",
			old:  "Intro.\n\n‸Outro.",
			new:  "Intro.\n\nA new paragraph.\n\n‸Outro.",
		},
		{
			name: "text inserted after leaves it",
			old:  "Intro.\n\n‸Outro.",
			new:  "Intro.\n\n‸Outro, longer now.\n\nEnd.",
		},
		{
			name: "text inserted right at it goes before it",
			old:  "We use Redis‸.",
			new:  "We use Redis cluster‸.",
		},
		{
			name: "inside a word, it stays inside",
			old:  "We use Re‸dis.",
			new:  "Now we use Re‸dis.",
		},
		{
			name: "a word kept between two edits holds it",
			old:  "Alpha beta ‸gamma delta.",
			new:  "One two ‸gamma three.",
		},
		{
			name: "the token after it deleted: where the text after that starts",
			old:  "Intro.\n\n‸Gone.\n\nOutro.",
			new:  "Intro.\n\n‸Outro.",
		},
		{
			name: "the token after it deleted, before a rule: at the rule",
			old:  "Intro.\n\n‸Gone.\n\n---\n\nOutro.",
			new:  "Intro.\n\n‸---\n\nOutro.",
		},
		{
			name: "at a rule, text inserted before it: still at the rule",
			old:  "Intro.\n\n‸---\n\nOutro.",
			new:  "Intro.\n\nA new paragraph.\n\n‸---\n\nOutro.",
		},
		{
			name: "everything after it deleted: the end",
			old:  "Intro.\n\n‸Gone.",
			new:  "Intro.‸",
		},
		{
			name: "at the end, text added after it: still the end",
			old:  "Intro.‸",
			new:  "Intro. More.‸",
		},
		{
			name: "multi-unit characters before it",
			old:  "😀 naïve 𝔘 ‸end",
			new:  "🎉👍🏽 😀 naïve 𝔘 ‸end",
		},
	}
	for _, tt := range tests {
		for an, al := range aligners {
			t.Run(fmt.Sprintf("%s/%s", tt.name, an), func(t *testing.T) {
				oldText, from := pointed(tt.old)
				newText, to := pointed(tt.new)
				got := mapPointsWith(oldText, from, newText, al)[0]
				if !atOneOf(got, to) {
					t.Errorf("got %v, want %v", deref(got), to)
				}
			})
		}
	}
}

func TestMapPointsRejectsPointsOutOfBounds(t *testing.T) {
	got := MapPoints("some text", []int{-1, 10, 9}, "some text")
	if got[0] != nil || got[1] != nil || got[2] == nil || *got[2] != 9 {
		t.Errorf("got %v %v %v, want <nil> <nil> 9", deref(got[0]), deref(got[1]), deref(got[2]))
	}
}
