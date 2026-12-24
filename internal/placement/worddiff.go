package placement

import "unicode"

// Hunk is a difference between two texts: a's bytes [AStart, AEnd) became b's bytes [BStart, BEnd).
type Hunk struct {
	AStart, AEnd, BStart, BEnd int
	// Layout is whether the hunk only turns a whitespace run into one Map counts as equal, as re-wrapping does.
	Layout bool
}

// Diff returns the hunks that turn a into b, in order. Words and punctuation are aligned by the diff Map runs, so a
// word means the same in both; whitespace compares by its text, so applying the hunks to a gives b exactly. A hunk
// neither starts nor ends with a whitespace run both texts share, and at least one aligned word or punctuation mark
// lies between two hunks.
func Diff(a, b string) []Hunk {
	at, bt := tokenize(a), tokenize(b)
	ai, bi := nonSpace(at), nonSpace(bt)
	var hs []Hunk
	i, j := 0, 0
	for k, m := range align(keysAt(at, ai), keysAt(bt, bi)) {
		if m >= 0 {
			hs = appendHunk(hs, a, b, at, bt, i, ai[k], j, bi[m])
			i, j = ai[k]+1, bi[m]+1
		}
	}
	return appendHunk(hs, a, b, at, bt, i, len(at), j, len(bt))
}

// appendHunk appends the hunk between tokens at[i:i1] and bt[j:j1], if their texts differ: the tokens between two
// aligned ones, or a text's edge.
func appendHunk(hs []Hunk, a, b string, at, bt []token, i, i1, j, j1 int) []Hunk {
	h := Hunk{AStart: edge(at, i, len(a)), AEnd: edge(at, i1, len(a)), BStart: edge(bt, j, len(b)), BEnd: edge(bt, j1, len(b))}
	if a[h.AStart:h.AEnd] == b[h.BStart:h.BEnd] {
		return hs
	}
	sameSpace := func(x, y token) bool {
		return x.kind == space && y.kind == space && a[x.start:x.end] == b[y.start:y.end]
	}
	if i < i1 && j < j1 && sameSpace(at[i], bt[j]) {
		h.AStart, h.BStart = at[i].end, bt[j].end
		i, j = i+1, j+1
	}
	if i < i1 && j < j1 && sameSpace(at[i1-1], bt[j1-1]) {
		h.AEnd, h.BEnd = at[i1-1].start, bt[j1-1].start
		i1, j1 = i1-1, j1-1
	}
	h.Layout = i1-i == 1 && j1-j == 1 && at[i].kind == space && bt[j].kind == space && at[i].key == bt[j].key
	return append(hs, h)
}

// edge is the byte offset where token t starts, or n past the last token.
func edge(toks []token, t, n int) int {
	if t < len(toks) {
		return toks[t].start
	}
	return n
}

// Adjacent reports whether two tokens with only gap between them are next to each other in a markdown block: gap is
// whitespace that holds no blank line, or nothing.
func Adjacent(gap string) bool {
	for _, r := range gap {
		if !unicode.IsSpace(r) {
			return false
		}
	}
	return whitespaceKey(gap) != blankKey
}
