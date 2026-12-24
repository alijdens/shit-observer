package placement

import (
	"sort"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

type kind uint8

const (
	space kind = iota
	word
	punct
)

// token is a word, a whitespace run or a punctuation character of a text. Tokens compare by key.
type token struct {
	start, end int // byte offsets
	kind       kind
	key        string
}

// Keys of whitespace runs: re-wrapping, re-indenting or CRLF line endings leave a run's key as it was, while a
// blank line, which ends a markdown block, stays a difference.
const (
	blankKey = "\n\n"
	spaceKey = " "
)

func tokenize(text string) []token {
	var toks []token
	for i := 0; i < len(text); {
		r, size := utf8.DecodeRuneInString(text[i:])
		start := i
		i += size
		k := punct
		switch {
		case unicode.IsSpace(r):
			k = space
			i = skip(text, i, unicode.IsSpace)
		case isWordRune(r):
			k = word
			i = skip(text, i, func(r rune) bool { return isWordRune(r) || joins(r) })
		default:
			// An emoji's modifiers and joined emoji stay one token.
			prev := r
			i = skip(text, i, func(r rune) bool {
				ok := joins(r) || prev == zwj
				prev = r
				return ok
			})
		}
		t := token{start: start, end: i, kind: k, key: text[start:i]}
		if k == space {
			t.key = whitespaceKey(t.key)
		}
		toks = append(toks, t)
	}
	return toks
}

const zwj = '‍'

func isWordRune(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' }

func joins(r rune) bool { return unicode.Is(unicode.M, r) || r == zwj }

func skip(text string, i int, ok func(rune) bool) int {
	for i < len(text) {
		r, size := utf8.DecodeRuneInString(text[i:])
		if !ok(r) {
			break
		}
		i += size
	}
	return i
}

func whitespaceKey(run string) string {
	if newlines(run) >= 2 {
		return blankKey
	}
	return spaceKey
}

// newlines counts line breaks, a CRLF as one.
func newlines(run string) int {
	n := 0
	for i := 0; i < len(run); i++ {
		if run[i] == '\n' || run[i] == '\r' && (i+1 == len(run) || run[i+1] != '\n') {
			n++
		}
	}
	return n
}

// Slice returns the text in r, a range in UTF-16 code units. An offset inside a surrogate pair rounds up to the
// character's end. It reports false when r is reversed or out of the text's bounds.
func Slice(text string, r Range) (string, bool) {
	s, e, ok := Bytes(text, r)
	if !ok {
		return "", false
	}
	return text[s:e], true
}

// Bytes returns the byte offsets of r, a range in UTF-16 code units, rounded as Slice rounds them. It reports false
// when r is reversed or out of the text's bounds.
func Bytes(text string, r Range) (start, end int, ok bool) {
	u := newUnits(text)
	s, ok1 := u.toByte(r.Start)
	e, ok2 := u.toByte(r.End)
	if !ok1 || !ok2 || s > e {
		return 0, 0, false
	}
	return s, e, true
}

// RangeOf returns the range in UTF-16 code units of text[byteStart:byteEnd]. The offsets must be within the text, as
// for slicing it.
func RangeOf(text string, byteStart, byteEnd int) Range {
	u := newUnits(text)
	return Range{u[byteStart], u[byteEnd]}
}

// units holds, for each byte offset of a text and its end, the offset in UTF-16 code units, the unit ranges are
// counted in. Bytes inside a character hold the character's offset.
type units []int

func newUnits(text string) units {
	u := make(units, 0, len(text)+1)
	n := 0
	for i := 0; i < len(text); {
		r, size := utf8.DecodeRuneInString(text[i:])
		for range size {
			u = append(u, n)
		}
		n += utf16.RuneLen(r)
		i += size
	}
	return append(u, n)
}

// toByte returns the byte offset of a unit offset, rounded up to a character boundary when it falls inside a
// surrogate pair.
func (u units) toByte(off int) (int, bool) {
	if off < 0 || off > u[len(u)-1] {
		return 0, false
	}
	return sort.SearchInts(u, off), true
}
