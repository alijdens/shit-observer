package placement

import "strings"

// Lines returns the lines of text, counted from 1, that r, a range in UTF-16 code units, covers: the line its
// first character is on and the line its last one is on, the first for an empty range. It reports false when r is
// reversed or out of the text's bounds.
func Lines(text string, r Range) (first, last int, ok bool) {
	u := newUnits(text)
	s, ok1 := u.toByte(r.Start)
	e, ok2 := u.toByte(r.End)
	if !ok1 || !ok2 || s > e {
		return 0, 0, false
	}
	first = 1 + strings.Count(text[:s], "\n")
	last = first
	if e > s {
		// Up to the last character's first byte, so a newline ending the range doesn't count.
		last += strings.Count(text[s:e-1], "\n")
	}
	return first, last, true
}

// LineAt returns the line of text, counted from 1, that the point at, in UTF-16 code units, is on; the text's last
// line at its end. It reports false when at is out of the text's bounds.
func LineAt(text string, at int) (int, bool) {
	b, ok := newUnits(text).toByte(at)
	if !ok {
		return 0, false
	}
	if b == len(text) && strings.HasSuffix(text, "\n") {
		b--
	}
	return 1 + strings.Count(text[:b], "\n"), true
}
