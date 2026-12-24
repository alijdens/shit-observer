package placement

import "testing"

// 😀 takes two UTF-16 units and four bytes, é one unit and two bytes.
const multiUnit = "x😀yé z"

func TestSlice(t *testing.T) {
	tests := []struct {
		r    Range
		want string
		ok   bool
	}{
		{Range{0, 7}, multiUnit, true},
		{Range{1, 3}, "😀", true},
		{Range{3, 5}, "yé", true},
		{Range{4, 4}, "", true},
		{Range{2, 3}, "", true}, // inside the pair, rounded up to its end
		{Range{0, 2}, "x😀", true},
		{Range{-1, 2}, "", false},
		{Range{0, 8}, "", false},
		{Range{5, 3}, "", false},
	}
	for _, tt := range tests {
		got, ok := Slice(multiUnit, tt.r)
		if got != tt.want || ok != tt.ok {
			t.Errorf("Slice(%v) = %q, %v; want %q, %v", tt.r, got, ok, tt.want, tt.ok)
		}
	}
}

func TestBytes(t *testing.T) {
	tests := []struct {
		r          Range
		start, end int
		ok         bool
	}{
		{Range{1, 3}, 1, 5, true},
		{Range{2, 5}, 5, 8, true}, // inside the pair, rounded up to its end
		{Range{7, 7}, 10, 10, true},
		{Range{0, 8}, 0, 0, false},
		{Range{5, 3}, 0, 0, false},
	}
	for _, tt := range tests {
		s, e, ok := Bytes(multiUnit, tt.r)
		if s != tt.start || e != tt.end || ok != tt.ok {
			t.Errorf("Bytes(%v) = %d, %d, %v; want %d, %d, %v", tt.r, s, e, ok, tt.start, tt.end, tt.ok)
		}
	}
}

func TestRangeOf(t *testing.T) {
	tests := []struct {
		start, end int
		want       Range
	}{
		{0, len(multiUnit), Range{0, 7}},
		{1, 5, Range{1, 3}},   // 😀
		{5, 8, Range{3, 5}},   // yé
		{8, 8, Range{5, 5}},   // the space
		{10, 10, Range{7, 7}}, // the end
	}
	for _, tt := range tests {
		if got := RangeOf(multiUnit, tt.start, tt.end); got != tt.want {
			t.Errorf("RangeOf(%d, %d) = %v, want %v", tt.start, tt.end, got, tt.want)
		}
	}
}
