package wordmerge

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
)

const iterations = 500

var (
	vocab = []string{"alpha", "beta", "the", "a", "naïve", "日本語", "😀", "**", "`code`", ",", ".", "-", "# x"}
	seps  = []string{" ", " ", "\n", "  ", "\r\n", "\n\n", "\n\n  ", ""}
)

func randomText(r *rand.Rand, maxWords int) string {
	var b strings.Builder
	for i := range r.IntN(maxWords + 1) {
		if i > 0 || r.IntN(4) == 0 {
			b.WriteString(seps[r.IntN(len(seps))])
		}
		b.WriteString(vocab[r.IntN(len(vocab))])
	}
	return b.String()
}

// runeBounds returns the offsets of text that don't split a character.
func runeBounds(text string) []int {
	var bs []int
	for i := range text {
		bs = append(bs, i)
	}
	return append(bs, len(text))
}

func TestMergeWithoutChangeMeanwhileReplacesTheRange(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	for range iterations {
		base := randomText(r, 30)
		bs := runeBounds(base)
		s, e := bs[r.IntN(len(bs))], bs[r.IntN(len(bs))]
		s, e = min(s, e), max(s, e)
		newText := randomText(r, 10)
		got, err := Merge(base, base, base[s:e], newText, Range{s, e})
		if want := base[:s] + newText + base[e:]; err != nil || got.Conflicts != nil || got.Text != want {
			t.Fatalf("%q, [%d, %d) → %q: got %q, conflicts %v, %v; want %q", base, s, e, newText, got.Text, got.Conflicts, err, want)
		}
	}
}

// wordEdit replaces words [i, j) of a doc with words.
type wordEdit struct {
	i, j  int
	words []string
	owner bool
}

func applyEdits(words []string, edits []wordEdit) []string {
	var out []string
	at := 0
	for _, e := range edits {
		out = append(append(out, words[at:e.i]...), e.words...)
		at = e.j
	}
	return append(out, words[at:]...)
}

func ownEdits(edits []wordEdit, owner bool) []wordEdit {
	var out []wordEdit
	for _, e := range edits {
		if e.owner == owner {
			out = append(out, e)
		}
	}
	return out
}

// Words that appear once, and edits that bring in new ones, give a diff only one way to read each side's changes,
// so whether two changes are adjacent is known from the edits themselves.
func TestMergeKeepsEveryChangeOrConflicts(t *testing.T) {
	r := rand.New(rand.NewPCG(3, 4))
	fresh := 0
	newWords := func(n int) []string {
		ws := make([]string, n)
		for i := range ws {
			fresh++
			ws[i] = fmt.Sprintf("n%d", fresh)
		}
		return ws
	}
	bothMerged, conflicts := 0, 0
	for range iterations {
		n := 1 + r.IntN(15)
		words := make([]string, n)
		for i := range words {
			words[i] = fmt.Sprintf("w%d", i)
		}
		bi := r.IntN(n)
		bj := bi + 1 + r.IntN(n-bi)

		var edits []wordEdit
		for i := 0; i <= n; {
			if r.IntN(3) != 0 {
				i++
				continue
			}
			j := min(n, i+r.IntN(3))
			add := r.IntN(3)
			if i == j {
				add = max(add, 1)
			}
			edits = append(edits, wordEdit{i, j, newWords(add), bi <= i && j <= bj && r.IntN(2) == 0})
			i = max(j, i+1)
		}
		// The owner's text holds a word, so the base with it in place joins its words as any text here does.
		block := applyEdits(words[bi:bj], shift(ownEdits(edits, true), -bi))
		if len(block) == 0 {
			for k := range edits {
				edits[k].owner = false
			}
			block = words[bi:bj]
		}

		base := strings.Join(words, " ")
		s := len(strings.Join(words[:bi], " ")) + min(bi, 1)
		oldText := strings.Join(words[bi:bj], " ")
		theirs := strings.Join(applyEdits(words, ownEdits(edits, false)), " ")
		got, err := Merge(base, theirs, oldText, strings.Join(block, " "), Range{s, s + len(oldText)})
		if err != nil {
			t.Fatal(err)
		}

		conflict := false
		for k := 1; k < len(edits); k++ {
			conflict = conflict || edits[k-1].owner != edits[k].owner && edits[k-1].j == edits[k].i
		}
		if !conflict {
			if want := strings.Join(applyEdits(words, edits), " "); got.Conflicts != nil || got.Text != want {
				t.Fatalf("%q, owner %q → %q, theirs %q: got %q, conflicts %v; want %q",
					base, oldText, strings.Join(block, " "), theirs, got.Text, got.Conflicts, want)
			}
			if len(ownEdits(edits, true)) > 0 && len(ownEdits(edits, false)) > 0 {
				bothMerged++
			}
			continue
		}
		conflicts++
		if got.Conflicts == nil {
			t.Fatalf("%q, owner %q → %q, theirs %q: got %q, want a conflict", base, oldText, strings.Join(block, " "), theirs, got.Text)
		}
		for _, c := range got.Conflicts {
			if c.Start < 0 || c.Start > c.End || c.End > len(theirs) {
				t.Fatalf("%q: conflict %v out of theirs", theirs, c)
			}
		}
	}
	if bothMerged < iterations/10 || conflicts < iterations/10 {
		t.Fatalf("of %d cases, %d merged changes from both sides and %d conflicted: too few to tell", iterations, bothMerged, conflicts)
	}
}

func shift(edits []wordEdit, by int) []wordEdit {
	out := make([]wordEdit, len(edits))
	for k, e := range edits {
		e.i, e.j = e.i+by, e.j+by
		out[k] = e
	}
	return out
}
