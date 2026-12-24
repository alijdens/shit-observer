package placement

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
)

// refMapWith places each passage on a view of the diff built for it alone, over the whole doc: the diff's matches
// cloned, the short runs it doesn't keep merged, the changes and both sides derived again. It is the reference the
// view mapWith shares between passages is checked against.
func refMapWith(oldText string, ranges []Range, newText string, s Settings, al aligner) []Placement {
	m := newMapper(oldText, newText, s, al)
	oldUnits, newUnits := newUnits(oldText), newUnits(newText)
	out := make([]Placement, len(ranges))
	for i, r := range ranges {
		out[i].State = Detached
		s, ok1 := oldUnits.toByte(r.Start)
		e, ok2 := oldUnits.toByte(r.End)
		if !ok1 || !ok2 || s >= e {
			continue
		}
		p := m.passage(s, e)
		m.refDiff(p)
		if st, s, e := m.place(p); st != Detached {
			r := Range{newUnits[s], newUnits[e]}
			text, _ := Slice(newText, r)
			out[i] = Placement{State: st, Range: &r, Text: text}
		} else {
			at := newUnits[m.survivor(p.tj)]
			out[i].At = &at
		}
	}
	return out
}

func (m *mapper) refDiff(p *passage) {
	m.oldMatch = slices.Clone(m.aligned)
	m.newMatch = make([]int, len(m.new))
	for j := range m.newMatch {
		m.newMatch[j] = -1
	}
	for i, j := range m.oldMatch {
		if j >= 0 {
			m.newMatch[j] = i
		}
	}
	m.refMergeShortRuns(p)
	m.oldSide, m.newSide = newSide(m.old, m.oldMatch), newSide(m.new, m.newMatch)

	m.changes = nil
	for i, j := 0, 0; i < len(m.old) || j < len(m.new); {
		if i < len(m.old) && m.oldMatch[i] == j {
			i, j = i+1, j+1
			continue
		}
		c := change{o0: i, n0: j}
		for ; i < len(m.old) && m.oldMatch[i] < 0; i++ {
		}
		for ; j < len(m.new) && m.newMatch[j] < 0; j++ {
		}
		c.o1, c.n1 = i, j
		m.changes = append(m.changes, c)
	}
}

func (m *mapper) refMergeShortRuns(p *passage) {
	var runs []run
	for i := 0; i < len(m.old); {
		if m.oldMatch[i] < 0 {
			i++
			continue
		}
		r := run{o0: i, n0: m.oldMatch[i]}
		for i++; i < len(m.old) && m.oldMatch[i] == m.oldMatch[i-1]+1; i++ {
		}
		r.o1, r.n1 = i, m.oldMatch[i-1]+1
		runs = append(runs, r)
	}
	for k, r := range runs {
		prev, next := run{}, run{o0: len(m.old), n0: len(m.new)}
		if k > 0 {
			prev = runs[k-1]
		}
		if k+1 < len(runs) {
			next = runs[k+1]
		}
		if r.o0 == prev.o1 && r.n0 == prev.n1 || next.o0 == r.o1 && next.n0 == r.n1 {
			continue
		}
		words, keep := 0, false
		for t := r.o0; t < r.o1; t++ {
			if m.old[t].kind == word {
				words++
			}
			keep = keep || t >= p.ti && t < p.tj && p.counts(m.old[t])
		}
		if keep || words > m.s.MergeMaxWords {
			continue
		}
		for t := r.o0; t < r.o1; t++ {
			m.newMatch[m.oldMatch[t]] = -1
			m.oldMatch[t] = -1
		}
	}
}

// move moves a stretch of up to 8 words elsewhere, or copies it there, so the text has repeats.
func (d doc) move(r *rand.Rand) doc {
	if len(d) < 2 {
		return d
	}
	a := r.IntN(len(d))
	b := min(len(d), a+1+r.IntN(8))
	part := slices.Clone(d[a:b])
	rest := slices.Clone(d)
	if r.IntN(3) > 0 {
		rest = slices.Delete(rest, a, b)
	}
	at := r.IntN(len(rest) + 1)
	return slices.Insert(rest, at, part...)
}

// respace turns some single spaces into wider ones, which take more than a byte.
func respace(r *rand.Rand, text string) string {
	var b strings.Builder
	for _, c := range text {
		if c == ' ' && r.IntN(4) == 0 {
			c = []rune{' ', ' ', '　'}[r.IntN(3)]
		}
		b.WriteRune(c)
	}
	return b.String()
}

func TestMapPlacesAsEachPassageDiffedOnItsOwn(t *testing.T) {
	forAligners(t, func(t *testing.T, r *rand.Rand, al aligner) {
		d := randomDoc(r, docWords, 1, 60)
		oldText, _ := d.render(r, 0, 0)
		edited := make([]bool, len(d)+1)
		for i := range edited {
			edited[i] = r.IntN(2) == 0
		}
		nd, _ := d.edit(r, func(i int) bool { return i < 0 || edited[i] })
		for range r.IntN(3) {
			nd = nd.move(r)
		}
		newText, _ := nd.render(r, 0, 0)
		oldText, newText = respace(r, oldText), respace(r, newText)
		ranges := randomRanges(r, oldText)
		for range r.IntN(3) {
			ranges = append(ranges, randomRanges(r, oldText)...)
		}

		got := mapWith(oldText, ranges, newText, DefaultSettings(), al)
		want := refMapWith(oldText, ranges, newText, DefaultSettings(), al)
		for i := range ranges {
			g, w := got[i], want[i]
			if fmt.Sprint(g.State, deref(g.Range), deref(g.At), g.Text) != fmt.Sprint(w.State, deref(w.Range), deref(w.At), w.Text) {
				t.Fatalf("%q → %q, range %v of %v: got %s %v at %v %q, want %s %v at %v %q", oldText, newText, ranges[i], ranges,
					g.State, deref(g.Range), deref(g.At), g.Text, w.State, deref(w.Range), deref(w.At), w.Text)
			}
		}
	})
}
