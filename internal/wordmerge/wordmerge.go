// Package wordmerge merges the owner's edit of a block into the latest version of a doc, word by word: changes to
// different words both land, and changes to the same or adjacent words conflict.
// It is pure: reading the versions, writing the file and recording the
// result belong to the caller.
package wordmerge

import (
	"errors"
	"slices"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/alijdens/shit-observer/internal/placement"
)

// Range is a half-open range of a text in bytes.
type Range struct{ Start, End int }

// Result is a merge's outcome: the merged text, or the conflicts when there are any.
type Result struct {
	Text string
	// Range is where the edited range is in Text, or in theirs when there are conflicts: from before what either side
	// inserted at its start to past what either side inserted at its end.
	Range Range
	// Conflicts are the passages of theirs, in order, where the owner's changes and the changes meanwhile touch the
	// same or adjacent words. A passage is empty where theirs deleted it.
	Conflicts []Range
	// Passage, when there are conflicts, is the edited range of base widened to take in every conflict's changes, so
	// a conflict at its edge is whole in it, and Widened the same passage in theirs. They are r and Range when no
	// conflict reaches past the edited range. When theirs kept no word of the passage, both widen word by word, to the
	// words after it and then before it, until Widened has one, so a thread on it has text to follow; Widened has no
	// word only when theirs has none.
	Passage, Widened Range
}

var (
	ErrRange   = errors.New("the range is out of the base's bounds")
	ErrOldText = errors.New("the old text isn't the base's text in the range")
)

// change replaces base bytes [start, end) with text.
type change struct {
	start, end int
	text       string
	// layout is whether the change only re-wraps whitespace, which isn't a change of words: it conflicts only with the
	// other side's changes that overlap it, never with those beside it.
	layout bool
	owner  bool
}

// Merge applies the owner's change, oldText replaced by newText at r in base, onto theirs, the latest version, which
// base became through the changes meanwhile. Two changes conflict when they touch the same words, or words with only
// whitespace and no blank line between them; then nothing is merged and the result holds the conflicts. The same
// change made on both sides lands once.
func Merge(base, theirs, oldText, newText string, r Range) (Result, error) {
	if r.Start < 0 || r.Start > r.End || r.End > len(base) {
		return Result{}, ErrRange
	}
	if base[r.Start:r.End] != oldText {
		return Result{}, ErrOldText
	}
	theirHunks := placement.Diff(base, theirs)
	their := make([]change, len(theirHunks))
	theirSet := map[change]bool{}
	for i, h := range theirHunks {
		their[i] = change{start: h.AStart, end: h.AEnd, text: theirs[h.BStart:h.BEnd], layout: h.Layout}
		theirSet[change{start: h.AStart, end: h.AEnd, text: their[i].text}] = true
	}
	var mine []change
	for _, h := range placement.Diff(oldText, newText) {
		c := change{start: r.Start + h.AStart, end: r.Start + h.AEnd, text: newText[h.BStart:h.BEnd]}
		if !theirSet[c] {
			c.layout, c.owner = h.Layout, true
			mine = append(mine, c)
		}
	}
	settleLayout(mine, their)
	settleLayout(their, mine)

	all := slices.Concat(mine, their)
	slices.SortStableFunc(all, func(a, b change) int {
		if a.start != b.start {
			return a.start - b.start
		}
		return a.end - b.end
	})
	var conflicts []Range
	var words []change
	for _, c := range all {
		if !c.layout {
			words = append(words, c)
		}
	}
	passage := r
	for _, cl := range clusters(base, words) {
		if hasBothSides(cl) {
			conflicts = append(conflicts, Range{
				mapOffset(theirHunks, cl[0].start, false),
				mapOffset(theirHunks, maxEnd(cl), true),
			})
			passage = Range{min(passage.Start, cl[0].start), max(passage.End, maxEnd(cl))}
		}
	}
	if conflicts != nil {
		passage = toAWord(base, theirs, theirHunks, passage)
		return Result{Range: mapRange(theirHunks, r), Conflicts: conflicts, Passage: passage, Widened: mapRange(theirHunks, passage)}, nil
	}
	text, applied := apply(base, all)
	return Result{Text: text, Range: mapRange(applied, r)}, nil
}

// HasWord reports whether s holds a letter or a digit.
func HasWord(s string) bool {
	return strings.IndexFunc(s, func(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) }) >= 0
}

// toAWord widens passage of base, while its text in theirs, which hs turn base into, has no word: to the end of the
// next word of base, and past the last, to the start of the word before it.
func toAWord(base, theirs string, hs []placement.Hunk, passage Range) Range {
	for {
		w := mapRange(hs, passage)
		if HasWord(theirs[w.Start:w.End]) {
			return passage
		}
		if i := strings.IndexFunc(base[passage.End:], notSpace); i >= 0 {
			passage.End += i
			if j := strings.IndexFunc(base[passage.End:], unicode.IsSpace); j >= 0 {
				passage.End += j
			} else {
				passage.End = len(base)
			}
		} else if i := strings.LastIndexFunc(base[:passage.Start], notSpace); i >= 0 {
			j := strings.LastIndexFunc(base[:i], unicode.IsSpace)
			if j < 0 {
				passage.Start = 0
			} else {
				_, n := utf8.DecodeRuneInString(base[j:])
				passage.Start = j + n
			}
		} else {
			return passage
		}
	}
}

func notSpace(r rune) bool { return !unicode.IsSpace(r) }

func mapRange(hs []placement.Hunk, r Range) Range {
	return Range{mapOffset(hs, r.Start, false), mapOffset(hs, r.End, true)}
}

// settleLayout turns a layout change of side that a change of the other side overlaps, or inserts into, into a change
// of words, so it conflicts: whitespace is content in a code block, so neither side's is dropped for the other's. Both
// sides are sorted by start and a side's changes don't overlap, so one sweep finds them.
func settleLayout(side, other []change) {
	j := 0
	for i := range side {
		c := &side[i]
		for j < len(other) && other[j].end <= c.start {
			j++
		}
		if c.layout && j < len(other) && other[j].start < c.end {
			c.layout = false
		}
	}
}

// clusters groups changes, sorted by where they start, into runs where each one overlaps or is adjacent to the ones
// before it.
func clusters(base string, cs []change) [][]change {
	var out [][]change
	end := 0
	for i, c := range cs {
		if i > 0 && (c.start < end || placement.Adjacent(base[end:c.start])) {
			out[len(out)-1] = append(out[len(out)-1], c)
		} else {
			out = append(out, []change{c})
		}
		end = max(end, c.end)
	}
	return out
}

func hasBothSides(cs []change) bool {
	return slices.ContainsFunc(cs, func(c change) bool { return c.owner }) &&
		slices.ContainsFunc(cs, func(c change) bool { return !c.owner })
}

func maxEnd(cs []change) int {
	end := 0
	for _, c := range cs {
		end = max(end, c.end)
	}
	return end
}

// mapOffset maps base offset p to the text the hunks hs turn base into: before what they inserted at p, or with after,
// past it.
func mapOffset(hs []placement.Hunk, p int, after bool) int {
	k := sort.Search(len(hs), func(i int) bool {
		h := hs[i]
		return h.AStart > p || h.AStart == p && (!after || h.AEnd > p)
	})
	if k == 0 {
		return p
	}
	h := hs[k-1]
	if h.AEnd > p {
		if after {
			return h.BEnd
		}
		return h.BStart
	}
	return p + h.BEnd - h.AEnd
}

// apply applies changes, sorted and not overlapping, to base, and returns them as hunks of base and the result.
func apply(base string, cs []change) (string, []placement.Hunk) {
	out := make([]byte, 0, len(base))
	hs := make([]placement.Hunk, len(cs))
	pos := 0
	for i, c := range cs {
		out = append(out, base[pos:c.start]...)
		start := len(out)
		out = append(out, c.text...)
		hs[i] = placement.Hunk{AStart: c.start, AEnd: c.end, BStart: start, BEnd: len(out)}
		pos = c.end
	}
	return string(append(out, base[pos:]...)), hs
}
