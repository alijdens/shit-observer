// Package placement maps the passages comment threads are about from one version of a doc to the next, so a thread
// follows its passage through the agent's edits. It is pure: storing placements
// and walking several versions belong to the caller.
package placement

import (
	"slices"
	"sort"
	"unicode"
	"unicode/utf8"

	"znkr.io/diff"
)

// State says how a passage fared in the new version.
type State string

const (
	Unchanged State = "unchanged" // the range only shifted
	Edited    State = "edited"    // most of the passage's words survive
	Rewritten State = "rewritten" // the passage was replaced in place
	Moved     State = "moved"     // the passage was found elsewhere, in text the new version added
	Detached  State = "detached"  // the passage is gone
)

// Range is a half-open range of a text in UTF-16 code units, as the protocol counts them.
type Range struct{ Start, End int }

// Placement is where a passage is in the new version. Range is nil when the passage is detached, and At is then the
// point, in UTF-16 code units, where the passage was: nil when the passage is placed, or when Map rejects its range.
// Text is the new version's text in Range, as Slice cuts it.
type Placement struct {
	State State
	Range *Range
	At    *int
	Text  string
}

// Settings are the thresholds placement decides by.
type Settings struct {
	// EditedMinSurvival is the share of a passage's words that must survive for it to be edited, not rewritten.
	EditedMinSurvival float64
	// RewrittenMinShare is the share of a change's deleted words a passage with no surviving word must make up,
	// for the change's inserted text to count as its rewrite.
	RewrittenMinShare float64
	// MergeMaxWords is how many words an equal run between two changes may hold and still be merged into them.
	MergeMaxWords int
	// MoveMinSimilarity is how similar to the passage a text the new version added must be for the passage to
	// move there.
	MoveMinSimilarity float64
	// MoveMinLead is how far the best place to move to must score ahead of the next one.
	MoveMinLead float64
	// ContextWeight and NearnessWeight are what a candidate's surroundings matching the passage's, and its nearness
	// to the passage's old position, add to its similarity.
	ContextWeight, NearnessWeight float64
	// ShortPassageWords: a passage with fewer words moves only where its surroundings on one side or the other match
	// at least ShortMinContext, as when it moves with the sentence it is in.
	ShortPassageWords int
	ShortMinContext   float64
	// ContextTokens is how many words and punctuation marks on each side make up a passage's surroundings.
	ContextTokens int
	// SearchMinSimilarity is the lowest similarity a candidate is scored at, however low the other thresholds.
	SearchMinSimilarity float64
	// SearchMaxEvaluations bounds the stretches the fallback search compares a passage with. Past it, the passage
	// has too many look-alikes to pick one with confidence, and is detached.
	SearchMaxEvaluations int
}

// DefaultSettings are starting points, to tune with real docs.
func DefaultSettings() Settings {
	return Settings{
		EditedMinSurvival: 0.5,
		RewrittenMinShare: 0.5,
		MergeMaxWords:     2,
		MoveMinSimilarity: 0.8,
		MoveMinLead:       0.1,
		ContextWeight:     0.2,
		NearnessWeight:    0.05,
		ShortPassageWords: 3,
		ShortMinContext:   0.5,
		ContextTokens:     8,

		SearchMinSimilarity:  0.1,
		SearchMaxEvaluations: 1000,
	}
}

// Map places each range of oldText, a passage, in newText. A detached passage gets the point where it was: the first
// word after it that survives, or the first line that stood between the two and still does, such as a rule, or the end
// of newText. A short run the diff kept between two changes doesn't count as surviving, as in placing a passage, so a
// word that happens to match inside a rewrite doesn't pull the point into new text. A range that is empty or out of
// oldText's bounds is detached, with no point.
func Map(oldText string, ranges []Range, newText string, s Settings) []Placement {
	return mapWith(oldText, ranges, newText, s, align)
}

// MapPoints maps each point of oldText, an offset in UTF-16 code units, to newText. A point sticks to the token after
// it, or to the one it falls in, and when that token is gone, moves to the first word or line after it that survives,
// as in Map, or the end of newText. Points go through the diff alone: merging short runs into changes is for placing a
// passage. A point out of oldText's bounds maps to nil.
func MapPoints(oldText string, points []int, newText string) []*int {
	return mapPointsWith(oldText, points, newText, align)
}

// Compare says how text, where a passage is placed, differs from quote, the text the passage's thread was made on:
// Unchanged when they are the same, Edited when at least EditedMinSurvival of the quote's words are still in text, in
// their order, and Rewritten otherwise. Whitespace compares as in Map, and not at all at the edges: placing an edited
// passage drops it there, so a passage put back as it was would otherwise never be unchanged again. A quote without
// words is measured by its punctuation, as in Map.
func Compare(quote, text string, s Settings) State {
	q, t := trimSpace(tokenize(quote)), trimSpace(tokenize(text))
	if slices.EqualFunc(q, t, func(a, b token) bool { return a.key == b.key }) {
		return Unchanged
	}
	p := passage{words: slices.ContainsFunc(q, func(t token) bool { return t.kind == word })}
	qi, ti := nonSpace(q), nonSpace(t)
	total, kept := 0, 0
	for k, j := range align(keysAt(q, qi), keysAt(t, ti)) {
		if p.counts(q[qi[k]]) {
			total++
			if j >= 0 {
				kept++
			}
		}
	}
	if kept > 0 && float64(kept) >= s.EditedMinSurvival*float64(total) {
		return Edited
	}
	return Rewritten
}

func trimSpace(toks []token) []token {
	for len(toks) > 0 && toks[0].kind == space {
		toks = toks[1:]
	}
	for len(toks) > 0 && toks[len(toks)-1].kind == space {
		toks = toks[:len(toks)-1]
	}
	return toks
}

// aligner matches the elements of a to those of b, in order: the result holds, for each element of a, the index
// of its match in b or -1.
type aligner func(a, b []string) []int

func align(a, b []string) []int {
	m := make([]int, len(a))
	for i := range m {
		m[i] = -1
	}
	for _, e := range diff.Edits(a, b) {
		if e.Op == diff.Match {
			m[e.PosX] = e.PosY
		}
	}
	return m
}

type mapper struct {
	s        Settings
	align    aligner
	newText  string
	old, new []token
	oldBlock []int // the markdown block of each old token: how many blank lines come before it
	aligned  []int // the diff's match of each old token, before merging short runs
	// What follows is as the passage being placed sees the diff: the view with every short run merged, and the runs
	// the passage keeps restored while it is placed.
	oldMatch, newMatch []int
	changes            []change
	oldSide, newSide   side
	merged             []run    // the short runs merged into the changes around them
	allMerged          []change // the changes with every short run merged
	restored           []run    // the merged runs the passage being placed keeps
	spliced            []change // reused for the changes the passage sees, when it keeps runs
}

// change replaces old tokens [o0, o1) with new tokens [n0, n1).
type change struct{ o0, o1, n0, n1 int }

// run is a run of equal tokens: old tokens [o0, o1) match new tokens [n0, n1).
type run struct{ o0, o1, n0, n1 int }

type passage struct {
	s, e   int // byte offsets in the old text
	ti, tj int // the tokens overlapping [s, e)
	// words is whether the passage has words, which are then the only tokens that count when measuring what
	// survives of it.
	words bool
}

func (p *passage) counts(t token) bool {
	return t.kind == word || !p.words && t.kind != space
}

func newMapper(oldText, newText string, s Settings, al aligner) *mapper {
	m := &mapper{s: s, align: al, newText: newText, old: tokenize(oldText), new: tokenize(newText)}
	m.oldBlock = blockOf(m.old)
	m.alignTokens()
	return m
}

func mapWith(oldText string, ranges []Range, newText string, s Settings, al aligner) []Placement {
	m := newMapper(oldText, newText, s, al)
	m.mergeShortRuns()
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
		m.restore(p)
		if st, s, e := m.place(p); st != Detached {
			r := Range{newUnits[s], newUnits[e]}
			// Cut as Slice does: a byte offset inside a character rounds to the character's start.
			s, _ = newUnits.toByte(r.Start)
			e, _ = newUnits.toByte(r.End)
			out[i] = Placement{State: st, Range: &r, Text: newText[s:e]}
		} else {
			at := newUnits[m.survivor(p.tj)]
			out[i].At = &at
		}
		m.unrestore()
	}
	return out
}

func mapPointsWith(oldText string, points []int, newText string, al aligner) []*int {
	m := newMapper(oldText, newText, Settings{}, al)
	m.oldMatch = m.aligned
	oldUnits, newUnits := newUnits(oldText), newUnits(newText)
	out := make([]*int, len(points))
	for i, pt := range points {
		b, ok := oldUnits.toByte(pt)
		if !ok {
			continue
		}
		at := newUnits[m.mapPoint(b)]
		out[i] = &at
	}
	return out
}

// mapPoint maps byte offset b of the old text to the new text.
func (m *mapper) mapPoint(b int) int {
	t := sort.Search(len(m.old), func(i int) bool { return m.old[i].end > b })
	if t < len(m.old) && m.oldMatch[t] >= 0 {
		return m.mapPos(t, m.oldMatch[t], b)
	}
	return m.survivor(t)
}

func blockOf(toks []token) []int {
	b, n := make([]int, len(toks)), 0
	for i, t := range toks {
		b[i] = n
		if t.key == blankKey {
			n++
		}
	}
	return b
}

func (m *mapper) passage(s, e int) *passage {
	p := &passage{s: s, e: e}
	p.ti = sort.Search(len(m.old), func(i int) bool { return m.old[i].end > s })
	p.tj = sort.Search(len(m.old), func(i int) bool { return m.old[i].start >= e })
	for _, t := range m.old[p.ti:p.tj] {
		p.words = p.words || t.kind == word
	}
	return p
}

// appendChanges appends the changes between old tokens [i, i1) and new tokens [j, j1) to cs. Both ranges start right
// after a matched pair, or at the texts' start, and end right before one, or at the texts' end.
func (m *mapper) appendChanges(cs []change, i, j, i1, j1 int) []change {
	for i < i1 || j < j1 {
		if i < i1 && m.oldMatch[i] == j {
			i, j = i+1, j+1
			continue
		}
		c := change{o0: i, n0: j}
		for ; i < i1 && m.oldMatch[i] < 0; i++ {
		}
		for ; j < j1 && m.newMatch[j] < 0; j++ {
		}
		c.o1, c.n1 = i, j
		cs = append(cs, c)
	}
	return cs
}

// alignTokens diffs words and punctuation, then matches a whitespace run only between two tokens matched next to
// each other: left in the diff, matching spaces would outweigh matching a word.
func (m *mapper) alignTokens() {
	oldIdx, newIdx := nonSpace(m.old), nonSpace(m.new)
	match := make([]int, len(m.old))
	for i := range match {
		match[i] = -1
	}
	for k, j := range m.align(keysAt(m.old, oldIdx), keysAt(m.new, newIdx)) {
		if j >= 0 {
			match[oldIdx[k]] = newIdx[j]
		}
	}
	for i, t := range m.old {
		if t.kind != space {
			continue
		}
		// The text's edges count as matched to each other.
		before, after := -1, len(m.new)
		if i > 0 {
			if before = match[i-1]; before < 0 {
				continue
			}
		}
		if i+1 < len(m.old) {
			if after = match[i+1]; after < 0 {
				continue
			}
		}
		if after == before+2 && m.new[before+1].key == t.key {
			match[i] = before + 1
		}
	}
	m.aligned = match
}

func nonSpace(toks []token) []int {
	var idx []int
	for i, t := range toks {
		if t.kind != space {
			idx = append(idx, i)
		}
	}
	return idx
}

func keysAt(toks []token, idx []int) []string {
	ks := make([]string, len(idx))
	for k, i := range idx {
		ks[k] = toks[i].key
	}
	return ks
}

// mergeShortRuns turns short equal runs caught between two changes into part of the change, so a rewrite that
// happens to keep a few common words or spaces reads as one change. Each run is judged on the runs as the diff left
// them, so merging one never decides another, and the view is built once for all passages: restore puts back the
// runs a passage keeps.
func (m *mapper) mergeShortRuns() {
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
		words := 0
		for t := r.o0; t < r.o1; t++ {
			if m.old[t].kind == word {
				words++
			}
		}
		if words > m.s.MergeMaxWords {
			continue
		}
		m.merged = append(m.merged, r)
	}
	for _, r := range m.merged {
		for t := r.o0; t < r.o1; t++ {
			m.newMatch[m.oldMatch[t]] = -1
			m.oldMatch[t] = -1
		}
	}
	m.oldSide, m.newSide = newSide(m.old, m.oldMatch), newSide(m.new, m.newMatch)
	m.allMerged = m.appendChanges(nil, 0, 0, len(m.old), len(m.new))
	m.changes = m.allMerged
}

// restore puts back the merged runs holding counted tokens of passage p, so edits around it never swallow it, and
// derives the changes it sees. What it sees depends on it alone, never on which other passages are placed with it.
func (m *mapper) restore(p *passage) {
	k := sort.Search(len(m.merged), func(k int) bool { return m.merged[k].o1 > p.ti })
	for ; k < len(m.merged) && m.merged[k].o0 < p.tj; k++ {
		r := m.merged[k]
		for t := max(r.o0, p.ti); t < min(r.o1, p.tj); t++ {
			if p.counts(m.old[t]) {
				m.restored = append(m.restored, r)
				break
			}
		}
	}
	if len(m.restored) == 0 {
		return
	}
	for _, r := range m.restored {
		for t := r.o0; t < r.o1; t++ {
			m.oldMatch[t] = m.aligned[t]
			m.newMatch[m.aligned[t]] = t
		}
	}
	// A merged run lies inside one change: only the changes holding the first and last restored runs, and those
	// between them, are derived again.
	first, last := m.restored[0], m.restored[len(m.restored)-1]
	c0 := sort.Search(len(m.allMerged), func(k int) bool { return m.allMerged[k].o1 > first.o0 })
	c1 := sort.Search(len(m.allMerged), func(k int) bool { return m.allMerged[k].o1 > last.o0 }) + 1
	a, b := m.allMerged[c0], m.allMerged[c1-1]
	m.spliced = append(m.spliced[:0], m.allMerged[:c0]...)
	m.spliced = m.appendChanges(m.spliced, a.o0, a.n0, b.o1, b.n1)
	m.spliced = append(m.spliced, m.allMerged[c1:]...)
	m.changes = m.spliced
}

// unrestore merges back the runs restore put back.
func (m *mapper) unrestore() {
	for _, r := range m.restored {
		for t := r.o0; t < r.o1; t++ {
			m.newMatch[m.oldMatch[t]] = -1
			m.oldMatch[t] = -1
		}
	}
	m.restored = m.restored[:0]
	m.changes = m.allMerged
}

// place returns the passage's state and its byte range in the new text.
func (m *mapper) place(p *passage) (State, int, int) {
	total, kept, all := 0, 0, true
	for t := p.ti; t < p.tj; t++ {
		matched := m.oldMatch[t] >= 0
		all = all && matched
		if p.counts(m.old[t]) {
			total++
			if matched {
				kept++
			}
		}
	}
	changes := m.changesIn(p)
	switch {
	case all && len(changes) == 0:
		return m.unchanged(p)
	case kept > 0 && float64(kept) >= m.s.EditedMinSurvival*float64(total):
		s, e := m.span(p, changes)
		return Edited, s, e
	case kept > 0 && !m.reachOut(p, changes):
		s, e := m.span(p, changes)
		return Rewritten, s, e
	case kept > 0:
		// A change that also rewrote text around the passage leaves no telling which of the new text replaced it,
		// so the few words it shares with the passage don't place it.
		return m.lost(p, changes)
	}
	if s, e, ok := m.recover(p); ok {
		return Unchanged, s, e
	}
	return m.lost(p, changes)
}

// changesIn returns the changes that delete part of the passage or insert text strictly inside it: text inserted
// exactly at its edges stays outside it. An insertion alone, with o0 == o1, is inside when ti < o0 < tj.
func (m *mapper) changesIn(p *passage) []change {
	var cs []change
	for _, c := range m.changes {
		if c.o0 < p.tj && c.o1 > p.ti {
			cs = append(cs, c)
		}
	}
	return cs
}

// lost places a passage none of whose words survive: found elsewhere, replaced in place or gone, in that order.
func (m *mapper) lost(p *passage, changes []change) (State, int, int) {
	if s, e, ok := m.search(p); ok {
		return Moved, s, e
	}
	if s, e, ok := m.inPlace(p, changes); ok {
		return Rewritten, s, e
	}
	return Detached, 0, 0
}

// unchanged places a passage whose tokens all survive, together and with nothing inserted between them. A copy of
// it the diff could as well have matched, inserted or deleted next to it, goes to whichever surroundings fit.
func (m *mapper) unchanged(p *passage) (State, int, int) {
	ci, cj := m.core(p)
	if ci < cj {
		a, b := m.oldMatch[ci], m.oldMatch[cj-1]+1
		here := m.contextScore(ci, cj, a, b)
		for _, x := range m.oldSide.slides(ci, cj) {
			if m.contextScore(x, x+cj-ci, a, b) > here {
				return m.lost(p, nil)
			}
		}
		best := -1
		for _, y := range m.newSide.slides(a, b) {
			if sc := m.contextScore(ci, cj, y, y+cj-ci); sc > here {
				best, here = y, sc
			}
		}
		if best >= 0 {
			s, e := m.onto(p, ci, cj, best)
			return Unchanged, s, e
		}
	}
	return Unchanged, m.mapPos(p.ti, m.oldMatch[p.ti], p.s), m.mapPos(p.tj-1, m.oldMatch[p.tj-1], p.e)
}

// recover takes back the place of a matched copy next to a passage the diff deleted, when the place fits the
// passage's surroundings better than the copy's: the diff could as well have matched either.
func (m *mapper) recover(p *passage) (int, int, bool) {
	ci, cj := m.core(p)
	if ci == cj {
		return 0, 0, false
	}
	for t := ci; t < cj; t++ {
		if m.oldMatch[t] >= 0 {
			return 0, 0, false
		}
	}
	n := cj - ci
	for _, x := range m.oldSide.partners(ci, cj) {
		a := m.oldMatch[x]
		if m.oldMatch[x+n-1] != a+n-1 {
			continue
		}
		if m.contextScore(ci, cj, a, a+n) > m.contextScore(x, x+n, a, a+n) {
			s, e := m.onto(p, ci, cj, a)
			return s, e, true
		}
	}
	return 0, 0, false
}

// core returns the passage's tokens without the whitespace at its edges.
func (m *mapper) core(p *passage) (int, int) {
	ci, cj := p.ti, p.tj
	for ci < cj && m.old[ci].kind == space {
		ci++
	}
	for cj > ci && m.old[cj-1].kind == space {
		cj--
	}
	return ci, cj
}

// onto returns the byte range of the passage's core tokens [ci, cj) put on the identical new tokens from y on.
func (m *mapper) onto(p *passage, ci, cj, y int) (int, int) {
	return m.mapPos(ci, y, max(p.s, m.old[ci].start)), m.mapPos(cj-1, y+cj-1-ci, min(p.e, m.old[cj-1].end))
}

// mapPos maps byte offset pos within old token t into new token j.
func (m *mapper) mapPos(t, j, pos int) int {
	return m.new[j].start + min(pos-m.old[t].start, m.new[j].end-m.new[j].start)
}

// span is the range an edited or rewritten passage covers: what survives of it and what changes inserted in it.
// A change that also replaced words or punctuation outside the passage inserted text that isn't only the passage's.
func (m *mapper) span(p *passage, changes []change) (int, int) {
	r := newSpan()
	for t := p.ti; t < p.tj; t++ {
		if j := m.oldMatch[t]; j >= 0 {
			r.add(m.mapPos(t, j, max(p.s, m.old[t].start)), m.mapPos(t, j, min(p.e, m.old[t].end)))
		}
	}
	for _, c := range changes {
		if c.n1 > c.n0 && !m.reachesOut(p, c.o0, c.o1) {
			r.add(m.new[c.n0].start, m.new[c.n1-1].end)
		}
	}
	return m.trim(r)
}

// reachOut reports whether any of the changes reaches out of the passage.
func (m *mapper) reachOut(p *passage, changes []change) bool {
	for _, c := range changes {
		if m.reachesOut(p, c.o0, c.o1) {
			return true
		}
	}
	return false
}

// reachesOut reports whether old tokens [o0, o1) hold words or punctuation outside the passage.
func (m *mapper) reachesOut(p *passage, o0, o1 int) bool {
	for t := o0; t < o1; t++ {
		if (t < p.ti || t >= p.tj) && m.old[t].kind != space {
			return true
		}
	}
	return false
}

// inPlace finds the rewrite of a passage none or few of whose words survive: the text inserted in the passage's block
// by the changes that deleted it, when the passage's deleted words make up enough of what they deleted. Changes that
// also deleted text in another block replaced more than the passage's block, so which part of what they inserted is
// its rewrite can't be told.
func (m *mapper) inPlace(p *passage, changes []change) (int, int, bool) {
	own, deleted, inserted := 0, 0, false
	lo, hi := -1, -1
	for t := p.ti; t < p.tj; t++ {
		if p.counts(m.old[t]) {
			hi = m.oldBlock[t]
			if lo < 0 {
				lo = hi
			}
		}
	}
	r := newSpan()
	for _, c := range changes {
		for t := c.o0; t < c.o1; t++ {
			if p.counts(m.old[t]) {
				deleted++
				if t >= p.ti && t < p.tj {
					own++
				}
				if m.oldBlock[t] < lo || m.oldBlock[t] > hi {
					return 0, 0, false
				}
			}
		}
		// Blocks are counted from the change's start, where both versions line up: the blank lines around a
		// rewritten block are often part of the change.
		from := max(c.o0, p.ti)
		lo := blanks(m.old[c.o0:from])
		hi := lo + blanks(m.old[from:max(from, min(c.o1, p.tj))])
		n := 0
		for _, t := range m.new[c.n0:c.n1] {
			if t.key == blankKey {
				n++
			} else if t.kind != space && n >= lo && n <= hi {
				r.add(t.start, t.end)
				inserted = inserted || p.counts(t)
			}
		}
	}
	if !inserted || float64(own) < m.s.RewrittenMinShare*float64(deleted) {
		return 0, 0, false
	}
	for t := p.ti; t < p.tj; t++ {
		if j := m.oldMatch[t]; j >= 0 {
			r.add(m.new[j].start, m.new[j].end)
		}
	}
	s, e := m.trim(r)
	return s, e, true
}

func blanks(toks []token) int {
	n := 0
	for _, t := range toks {
		if t.key == blankKey {
			n++
		}
	}
	return n
}

// newPos returns the index of the new token where old token t is, or would be had it survived.
func (m *mapper) newPos(t int) int {
	if m.oldMatch[t] >= 0 {
		return m.oldMatch[t]
	}
	k := sort.Search(len(m.changes), func(k int) bool { return m.changes[k].o1 > t })
	return m.changes[k].n0
}

// survivor returns the byte offset in the new text of the first word from old token t on that survives, or the new
// text's end when none does, or of the line before it that lineAfter finds. Punctuation is passed over: the diff may as
// well match a mark deleted with t to the same mark before it. So is the start of the change that deleted t, which an
// edit just before t pulls back into the text before it.
func (m *mapper) survivor(t int) int {
	i := t
	for i < len(m.old) && (m.oldMatch[i] < 0 || m.old[i].kind != word) {
		i++
	}
	j := len(m.new)
	if i < len(m.old) {
		j = m.oldMatch[i]
	}
	if j = m.lineAfter(t, i, j); j < len(m.new) {
		return m.new[j].start
	}
	return len(m.newText)
}

// lineAfter returns the first new token that starts a line in the text that is the same before old token i, back to t,
// and before new token j, or j when none does: what stood between a deleted passage and the word after it, such as a
// rule or an image's opening marks, still follows where the passage was. It compares the text and not the diff's
// matches, which may take a mark deleted with the passage for one kept, and stops only at a line's start, as the marks
// ending the text before the passage may be the same as those that ended it.
func (m *mapper) lineAfter(t, i, j int) int {
	at := j
	for i > t && j > 0 && m.old[i-1].key == m.new[j-1].key {
		i, j = i-1, j-1
		if m.new[j].kind != space && (j == 0 || newlines(m.newText[m.new[j-1].start:m.new[j-1].end]) > 0) {
			at = j
		}
	}
	return at
}

type span struct{ s, e int }

func newSpan() span { return span{s: -1} }

func (r *span) add(s, e int) {
	if r.s < 0 {
		r.s, r.e = s, e
		return
	}
	r.s, r.e = min(r.s, s), max(r.e, e)
}

// trim drops whitespace at the span's edges, unless that leaves nothing.
func (m *mapper) trim(r span) (int, int) {
	s, e := r.s, r.e
	for s < e {
		c, size := utf8.DecodeRuneInString(m.newText[s:e])
		if !unicode.IsSpace(c) {
			break
		}
		s += size
	}
	for e > s {
		c, size := utf8.DecodeLastRuneInString(m.newText[s:e])
		if !unicode.IsSpace(c) {
			break
		}
		e -= size
	}
	if s == e {
		return r.s, r.e
	}
	return s, e
}
