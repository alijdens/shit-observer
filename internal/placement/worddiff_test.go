package placement

import (
	"math/rand/v2"
	"slices"
	"strings"
	"testing"
)

func TestDiff(t *testing.T) {
	tests := []struct {
		name, a, b string
		want       []Hunk
	}{
		{"same text", "a b", "a b", nil},
		{"a word changed, the spaces around it kept out", "one two three", "one 2 three", []Hunk{{4, 7, 4, 5, false}}},
		{"a word inserted", "one three", "one two three", []Hunk{{4, 4, 4, 8, false}}},
		{"re-wrapped", "one two", "one\ntwo", []Hunk{{3, 4, 3, 4, true}}},
		{"a blank line added", "one two", "one\n\ntwo", []Hunk{{3, 4, 3, 5, false}}},
		{"punctuation is a word of its own", "a, b", "a; b", []Hunk{{1, 2, 1, 2, false}}},
		{"everything replaced", "old", "new text", []Hunk{{0, 3, 0, 8, false}}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := Diff(tc.a, tc.b); !slices.Equal(got, tc.want) {
				t.Fatalf("got %v, want %v", got, tc.want)
			}
		})
	}
}

func TestDiffHunksTurnOneTextIntoTheOther(t *testing.T) {
	r := rand.New(rand.NewPCG(1, 2))
	for range iterations {
		d := randomDoc(r, docWords, 0, 30)
		a, _ := d.render(r, 0, 0)
		nd, _ := d.edit(r, func(int) bool { return true })
		b, _ := nd.render(r, 0, 0)
		var out strings.Builder
		pa, pb := 0, 0
		for i, h := range Diff(a, b) {
			if h.AStart < pa || h.AEnd < h.AStart || h.BStart < pb || h.BEnd < h.BStart {
				t.Fatalf("%q → %q: hunk %d %v out of order", a, b, i, h)
			}
			if i > 0 && (Adjacent(a[pa:h.AStart]) || Adjacent(b[pb:h.BStart])) {
				t.Fatalf("%q → %q: hunk %d %v next to the one before", a, b, i, h)
			}
			if a[pa:h.AStart] != b[pb:h.BStart] {
				t.Fatalf("%q → %q: hunk %d %v leaves different text before it", a, b, i, h)
			}
			if h.Layout && (strings.TrimSpace(a[h.AStart:h.AEnd]) != "" || strings.TrimSpace(b[h.BStart:h.BEnd]) != "") {
				t.Fatalf("%q → %q: hunk %d %v is layout but changes words", a, b, i, h)
			}
			out.WriteString(a[pa:h.AStart] + b[h.BStart:h.BEnd])
			pa, pb = h.AEnd, h.BEnd
		}
		if out.WriteString(a[pa:]); out.String() != b {
			t.Fatalf("%q → %q: the hunks give %q", a, b, out.String())
		}
	}
}
