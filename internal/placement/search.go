package placement

import "math"

type candidate struct {
	first, last int // new tokens: the first and last of the passage's counted tokens found there
	sim         float64
	ctx, side   float64 // how well the surroundings match: on average, and on the better side
	score       float64
}

// search looks for a passage only in the text the diff inserted: text that was already there belongs to its own
// place. It takes the most similar candidate, if similar enough and clearly ahead of the next one.
func (m *mapper) search(p *passage) (int, int, bool) {
	var want []string
	firstOwn := -1
	for t := p.ti; t < p.tj; t++ {
		if p.counts(m.old[t]) {
			want = append(want, m.old[t].key)
			if firstOwn < 0 {
				firstOwn = t
			}
		}
	}
	n := len(want)
	if n == 0 {
		return 0, 0, false
	}
	// A candidate this similar could still come within MoveMinLead of one at MoveMinSimilarity, once context and
	// nearness are added: it must be seen to know whether the lead is clear.
	floor := max(m.s.MoveMinSimilarity-m.s.MoveMinLead-m.s.ContextWeight-m.s.NearnessWeight, m.s.SearchMinSimilarity)
	// The longest stretch, and the fewest shared tokens, a candidate at the floor can have.
	width := int(math.Ceil((2/floor - 1) * float64(n)))
	minShared := int(math.Ceil(floor * float64(n) / (2 - floor)))
	need := map[string]int{}
	for _, k := range want {
		need[k]++
	}
	pos := m.newPos(p.ti)
	var cands []candidate
	evaluations := 0
	for _, region := range m.inserted(p) {
		have, shared, end := map[string]int{}, 0, 0
		for x := range region {
			for ; end < len(region) && end < x+width; end++ {
				k := m.new[region[end]].key
				if have[k] < need[k] {
					shared++
				}
				have[k]++
			}
			if k := m.new[region[x]].key; need[k] > 0 && shared >= minShared {
				if evaluations++; evaluations > m.s.SearchMaxEvaluations {
					return 0, 0, false
				}
				cands = append(cands, m.candidates(p, want, region[x:end], floor, pos)...)
			}
			k := m.new[region[x]].key
			have[k]--
			if have[k] < need[k] {
				shared--
			}
		}
	}

	short := 0
	for _, t := range m.old[p.ti:p.tj] {
		if t.kind == word {
			short++
		}
	}
	isShort := short < m.s.ShortPassageWords
	best := -1
	for i, c := range cands {
		if c.sim < m.s.MoveMinSimilarity || isShort && c.side < m.s.ShortMinContext {
			continue
		}
		if best < 0 || c.score > cands[best].score {
			best = i
		}
	}
	if best < 0 {
		return 0, 0, false
	}
	b := cands[best]
	for _, c := range cands {
		apart := c.last < b.first || c.first > b.last
		if apart && b.score-c.score < m.s.MoveMinLead {
			return 0, 0, false
		}
	}

	// Punctuation and spaces around the counted tokens, like a bold's asterisks, come along where they match.
	s, e := m.new[b.first].start, m.new[b.last].end
	for k := 1; firstOwn-k >= p.ti && b.first-k >= 0 && m.new[b.first-k].key == m.old[firstOwn-k].key; k++ {
		s = m.new[b.first-k].start
	}
	lastOwn := p.tj - 1
	for !p.counts(m.old[lastOwn]) {
		lastOwn--
	}
	for k := 1; lastOwn+k < p.tj && b.last+k < len(m.new) && m.new[b.last+k].key == m.old[lastOwn+k].key; k++ {
		e = m.new[b.last+k].end
	}
	return s, e, true
}

// inserted returns, for each run of tokens the diff inserted, the indices of those the passage counts.
func (m *mapper) inserted(p *passage) [][]int {
	var regions [][]int
	var cur []int
	for j, t := range m.new {
		if m.newMatch[j] >= 0 {
			if len(cur) > 0 {
				regions = append(regions, cur)
			}
			cur = nil
			continue
		}
		if p.counts(t) {
			cur = append(cur, j)
		}
	}
	if len(cur) > 0 {
		regions = append(regions, cur)
	}
	return regions
}

// candidates scores the matches of want, the passage's counted tokens, within the new tokens at idx, best first.
// Each match found is masked before looking for the next, so a copy the diff would pass over for another in the
// same stretch is still seen.
func (m *mapper) candidates(p *passage, want []string, idx []int, floor float64, pos int) []candidate {
	got := make([]string, len(idx))
	for i, j := range idx {
		got[i] = m.new[j].key
	}
	var cs []candidate
	for {
		first, last, same := -1, -1, 0
		for _, j := range m.align(want, got) {
			if j < 0 {
				continue
			}
			if first < 0 {
				first = j
			}
			last = j
			same++
		}
		if same == 0 {
			return cs
		}
		c := candidate{first: idx[first], last: idx[last]}
		c.sim = 2 * float64(same) / float64(len(want)+last-first+1)
		if c.sim < floor {
			return cs
		}
		l, r := m.contextSides(p.ti, p.tj, c.first, c.last+1)
		c.ctx, c.side = (l+r)/2, max(l, r)
		near := 1 - math.Abs(float64(c.first-pos))/float64(max(len(m.new), 1))
		c.score = c.sim + m.s.ContextWeight*c.ctx + m.s.NearnessWeight*near
		cs = append(cs, c)
		for k := first; k <= last; k++ {
			got[k] = "" // no token has an empty key
		}
	}
}

// side is one version's words and punctuation: the sequence the diff aligned, where its ties are.
type side struct {
	toks  []token
	match []int // per token
	idx   []int // the token of each element
	rank  []int // the element of each token, -1 for whitespace
}

func newSide(toks []token, match []int) side {
	s := side{toks: toks, match: match, idx: nonSpace(toks), rank: make([]int, len(toks))}
	for i := range s.rank {
		s.rank[i] = -1
	}
	for k, i := range s.idx {
		s.rank[i] = k
	}
	return s
}

func (s side) key(k int) string           { return s.toks[s.idx[k]].key }
func (s side) matched(k int) bool         { return s.match[s.idx[k]] >= 0 }
func (s side) bounds(i, j int) (int, int) { return s.rank[i], s.rank[j-1] + 1 }

// slides returns the other places the matched tokens toks[i:j] could have had in an equally short diff: the run of
// matched elements holding them can slide across an unmatched run next to it as far as the elements repeat.
// toks[i] and toks[j-1] are not whitespace.
func (s side) slides(i, j int) []int {
	ki, kj := s.bounds(i, j)
	var out []int
	hi := kj
	for hi < len(s.idx) && s.matched(hi) {
		hi++
	}
	for d := 1; hi+d <= len(s.idx) && !s.matched(hi+d-1); d++ {
		if s.repeats(ki, hi, d) {
			out = s.addCopy(out, ki+d, i, j)
		}
	}
	lo := ki
	for lo > 0 && s.matched(lo-1) {
		lo--
	}
	for d := 1; lo-d >= 0 && !s.matched(lo-d); d++ {
		if s.repeats(lo-d, kj-d, d) {
			out = s.addCopy(out, ki-d, i, j)
		}
	}
	return out
}

// partners returns the places of the matched tokens the unmatched toks[i:j] could have been matched as instead in
// an equally short diff: the unmatched run holding them can slide across a run of matched elements next to it as
// far as the elements repeat. toks[i] and toks[j-1] are not whitespace.
func (s side) partners(i, j int) []int {
	ki, kj := s.bounds(i, j)
	u, v := ki, kj
	for u > 0 && !s.matched(u-1) {
		u--
	}
	for v < len(s.idx) && !s.matched(v) {
		v++
	}
	var out []int
	// Sliding right by k matches elements [u, u+k) as [v, v+k) were; the passage is among them once k reaches kj-u.
	for k := 1; v+k <= len(s.idx) && s.matched(v+k-1) && s.key(u+k-1) == s.key(v+k-1); k++ {
		if k == kj-u {
			out = s.addCopy(out, ki-u+v, i, j)
		}
	}
	for k := 1; u-k >= 0 && s.matched(u-k) && s.key(v-k) == s.key(u-k); k++ {
		if k == v-ki {
			out = s.addCopy(out, ki-v+u, i, j)
		}
	}
	return out
}

// repeats reports whether elements [a, b) equal elements [a+d, b+d).
func (s side) repeats(a, b, d int) bool {
	for k := a; k < b; k++ {
		if s.key(k) != s.key(k+d) {
			return false
		}
	}
	return true
}

// addCopy adds the token where element k starts, if the tokens from there repeat toks[i:j], whitespace included.
func (s side) addCopy(out []int, k, i, j int) []int {
	ki, kj := s.bounds(i, j)
	if k < 0 || k+kj-ki > len(s.idx) {
		return out
	}
	x, y := s.idx[k], s.idx[k+kj-ki-1]+1
	if !sameKeys(s.toks[x:y], s.toks[i:j]) {
		return out
	}
	return append(out, x)
}

func sameKeys(a, b []token) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].key != b[i].key {
			return false
		}
	}
	return true
}

// contextScore says how well the surroundings of new tokens [ni, nj) match those of old tokens [oi, oj), from 0
// to 1.
func (m *mapper) contextScore(oi, oj, ni, nj int) float64 {
	l, r := m.contextSides(oi, oj, ni, nj)
	return (l + r) / 2
}

// contextSides says how well the surroundings match on each side.
func (m *mapper) contextSides(oi, oj, ni, nj int) (float64, float64) {
	k := m.s.ContextTokens
	ol, or := nearby(m.old, oi, oj, k)
	nl, nr := nearby(m.new, ni, nj, k)
	return m.closeness(ol, nl), m.closeness(or, nr)
}

// nearby returns the keys of up to k words and punctuation marks on each side of toks[i:j], nearest first.
func nearby(toks []token, i, j, k int) (left, right []string) {
	for t := i - 1; t >= 0 && len(left) < k; t-- {
		if toks[t].kind != space {
			left = append(left, toks[t].key)
		}
	}
	for t := j; t < len(toks) && len(right) < k; t++ {
		if toks[t].kind != space {
			right = append(right, toks[t].key)
		}
	}
	return left, right
}

// closeness compares two sequences of surroundings, nearest first. Matches count less the farther they are, so
// that of two copies of a passage side by side, the one whose own neighbours are next to it wins.
func (m *mapper) closeness(a, b []string) float64 {
	n := max(len(a), len(b))
	if n == 0 {
		return 1
	}
	var got, all float64
	for i := range n {
		all += 1 / float64(i+1)
	}
	for i, j := range m.align(a, b) {
		if j >= 0 {
			got += 1 / float64(max(i, j)+1)
		}
	}
	return got / all
}
