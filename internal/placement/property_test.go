package placement

import (
	"fmt"
	"math/rand/v2"
	"strings"
	"testing"
)

const iterations = 300

var (
	docWords   = []string{"alpha", "beta", "gamma", "the", "a", "naïve", "日本語", "😀", "👍🏽", "**", "`code`", ",", ".", "-", "x1"}
	extraWords = []string{"new", "added", "more", "🎉", "zed", ";", "über"}
	// Separators that hold no blank line, so all compare equal.
	plainSeps = []string{" ", " ", " ", "\n", "  ", "\r\n", " \n\t"}
)

// doc is a list of words, rendered with random separators.
type doc []string

func randomDoc(r *rand.Rand, vocab []string, minLen, maxLen int) doc {
	d := make(doc, minLen+r.IntN(maxLen-minLen+1))
	for i := range d {
		d[i] = vocab[r.IntN(len(vocab))]
	}
	return d
}

// render joins the words with random separators, some of them blank lines outside [noBlankFrom, noBlankTo), and
// returns the text and each word's range.
func (d doc) render(r *rand.Rand, noBlankFrom, noBlankTo int) (string, []Range) {
	var b strings.Builder
	ranges := make([]Range, len(d))
	n := 0
	for i, w := range d {
		if i > 0 {
			sep := plainSeps[r.IntN(len(plainSeps))]
			if (i <= noBlankFrom || i >= noBlankTo) && r.IntN(6) == 0 {
				sep = "\n\n"
			}
			b.WriteString(sep)
			n += u16len(sep)
		}
		b.WriteString(w)
		ranges[i] = Range{n, n + u16len(w)}
		n += u16len(w)
	}
	if r.IntN(3) == 0 {
		b.WriteString(plainSeps[r.IntN(len(plainSeps))])
	}
	return b.String(), ranges
}

// randomRanges returns non-empty ranges of text that don't split a character.
func randomRanges(r *rand.Rand, text string) []Range {
	var bounds []int
	n := 0
	for _, c := range text {
		bounds = append(bounds, n)
		n += u16len(string(c))
	}
	bounds = append(bounds, n)
	rs := make([]Range, 1+r.IntN(5))
	for i := range rs {
		a, b := r.IntN(len(bounds)-1), r.IntN(len(bounds)-1)
		a, b = min(a, b), max(a, b)+1
		rs[i] = Range{bounds[a], bounds[b]}
	}
	return rs
}

// edit applies a few random edits: deleting, replacing or inserting words, the new ones from extraWords. Only words
// for which keep returns true, and the slots between them, are edited.
func (d doc) edit(r *rand.Rand, keep func(i int) bool) (doc, []int) {
	out := doc{}
	where := make([]int, len(d)) // where each kept word of d ended up
	insert := func() {
		for range 1 + r.IntN(3) {
			out = append(out, extraWords[r.IntN(len(extraWords))])
		}
	}
	for i, w := range d {
		if keep(i) && keep(i-1) && r.IntN(5) == 0 {
			insert()
		}
		where[i] = len(out)
		switch op := r.IntN(8); {
		case !keep(i) || op > 2:
			out = append(out, w)
		case op == 0:
			where[i] = -1
		case op == 1:
			where[i] = -1
			insert()
		default:
			out = append(out, w)
			insert()
		}
	}
	return out, where
}

func forAligners(t *testing.T, f func(t *testing.T, r *rand.Rand, al aligner)) {
	for name, al := range aligners {
		t.Run(name, func(t *testing.T) {
			r := rand.New(rand.NewPCG(1, 2))
			for range iterations {
				f(t, r, al)
			}
		})
	}
}

func TestMapIdenticalVersionKeepsRanges(t *testing.T) {
	forAligners(t, func(t *testing.T, r *rand.Rand, al aligner) {
		text, _ := randomDoc(r, docWords, 1, 30).render(r, 0, 0)
		ranges := randomRanges(r, text)
		got := mapWith(text, ranges, text, DefaultSettings(), al)
		for i, p := range got {
			if p.State != Unchanged || p.Range == nil || *p.Range != ranges[i] {
				t.Fatalf("%q, range %v: got %s %v", text, ranges[i], p.State, deref(p.Range))
			}
		}
	})
}

func TestMapRangesStayWithinTheNewText(t *testing.T) {
	forAligners(t, func(t *testing.T, r *rand.Rand, al aligner) {
		d := randomDoc(r, docWords, 1, 30)
		oldText, _ := d.render(r, 0, 0)
		nd, _ := d.edit(r, func(int) bool { return true })
		newText, _ := nd.render(r, 0, 0)
		ranges := randomRanges(r, oldText)
		for i, p := range mapWith(oldText, ranges, newText, DefaultSettings(), al) {
			if (p.State == Detached) != (p.Range == nil) {
				t.Fatalf("%q → %q, range %v: got %s %v", oldText, newText, ranges[i], p.State, deref(p.Range))
			}
			if p.Range != nil && (p.Range.Start < 0 || p.Range.Start > p.Range.End || p.Range.End > u16len(newText)) {
				t.Fatalf("%q → %q, range %v: got %v, outside the new text", oldText, newText, ranges[i], *p.Range)
			}
			if (p.State == Detached) != (p.At != nil) || p.At != nil && (*p.At < 0 || *p.At > u16len(newText)) {
				t.Fatalf("%q → %q, range %v: got %s at %v", oldText, newText, ranges[i], p.State, deref(p.At))
			}
		}
	})
}

func TestMapPointsIdenticalVersionKeepsThem(t *testing.T) {
	forAligners(t, func(t *testing.T, r *rand.Rand, al aligner) {
		text, _ := randomDoc(r, docWords, 0, 30).render(r, 0, 0)
		var points []int
		for _, rg := range randomRanges(r, text+" ") {
			points = append(points, rg.Start)
		}
		for i, at := range mapPointsWith(text, points, text, al) {
			if at == nil || *at != points[i] {
				t.Fatalf("%q, point %d: got %v", text, points[i], deref(at))
			}
		}
	})
}

func TestMapPlacesEachRangeAsIfAlone(t *testing.T) {
	forAligners(t, func(t *testing.T, r *rand.Rand, al aligner) {
		d := randomDoc(r, docWords, 1, 30)
		oldText, _ := d.render(r, 0, 0)
		nd, _ := d.edit(r, func(int) bool { return true })
		newText, _ := nd.render(r, 0, 0)
		ranges := randomRanges(r, oldText)
		for i, p := range mapWith(oldText, ranges, newText, DefaultSettings(), al) {
			alone := mapWith(oldText, ranges[i:i+1], newText, DefaultSettings(), al)[0]
			if fmt.Sprint(p.State, deref(p.Range), deref(p.At)) != fmt.Sprint(alone.State, deref(alone.Range), deref(alone.At)) {
				t.Fatalf("%q → %q, range %v of %v: got %s %v at %v, alone %s %v at %v", oldText, newText, ranges[i], ranges,
					p.State, deref(p.Range), deref(p.At), alone.State, deref(alone.Range), deref(alone.At))
			}
		}
	})
}

func TestMapEditsAroundAPassageLeaveItUnchanged(t *testing.T) {
	forAligners(t, func(t *testing.T, r *rand.Rand, al aligner) {
		d := randomDoc(r, docWords, 0, 20)
		// The passage's words appear nowhere else, so it has no look-alike to be confused with.
		at, n := r.IntN(len(d)+1), 1+r.IntN(4)
		passage := make(doc, n)
		for i := range passage {
			passage[i] = fmt.Sprintf("π%c", 'a'+i)
			if r.IntN(3) == 0 {
				passage[i] = "🎈" + passage[i]
			}
		}
		d = append(d[:at], append(passage, d[at:]...)...)
		oldText, oldWords := d.render(r, at, at+n)
		nd, where := d.edit(r, func(i int) bool { return i < at || i >= at+n })
		newText, newWords := nd.render(r, where[at], where[at]+n)
		from, to := Range{oldWords[at].Start, oldWords[at+n-1].End}, Range{newWords[where[at]].Start, newWords[where[at]+n-1].End}

		got := mapWith(oldText, []Range{from}, newText, DefaultSettings(), al)[0]
		if got.State != Unchanged || got.Range == nil || *got.Range != to {
			t.Fatalf("%q → %q: got %s %v, want unchanged %v", oldText, newText, got.State, deref(got.Range), to)
		}
	})
}
