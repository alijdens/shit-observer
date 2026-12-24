package placement

import "testing"

// Line 1 holds a character of two UTF-16 units and four bytes, so unit and byte offsets differ after it;
// line 3 ends with CRLF.
const lined = "# 😀 Spec\n\nUse Redis\r\nfor the cache.\n"

func TestLines(t *testing.T) {
	tests := []struct {
		r           Range
		first, last int
		ok          bool
	}{
		{Range{15, 20}, 3, 3, true}, // Redis
		{Range{15, 36}, 3, 4, true}, // Redis to the cache.
		{Range{15, 22}, 3, 3, true}, // ending with its line break
		{Range{22, 37}, 4, 4, true}, // ending with the text's last line break
		{Range{11, 11}, 3, 3, true}, // empty, at Use: byte 11 is line 1's break
		{Range{0, 37}, 1, 4, true},
		{Range{0, 38}, 0, 0, false},
		{Range{20, 15}, 0, 0, false},
	}
	for _, tt := range tests {
		first, last, ok := Lines(lined, tt.r)
		if first != tt.first || last != tt.last || ok != tt.ok {
			t.Errorf("Lines(%v) = %d, %d, %v; want %d, %d, %v", tt.r, first, last, ok, tt.first, tt.last, tt.ok)
		}
	}
}

func TestLineAt(t *testing.T) {
	tests := []struct {
		text string
		at   int
		want int
		ok   bool
	}{
		{lined, 0, 1, true},
		{lined, 10, 2, true},
		{lined, 11, 3, true},
		{lined, 37, 4, true}, // the end, after the last line break: the last line
		{"a\nb", 3, 2, true},
		{"", 0, 1, true},
		{lined, 38, 0, false},
		{lined, -1, 0, false},
	}
	for _, tt := range tests {
		got, ok := LineAt(tt.text, tt.at)
		if got != tt.want || ok != tt.ok {
			t.Errorf("LineAt(%q, %d) = %d, %v; want %d, %v", tt.text, tt.at, got, ok, tt.want, tt.ok)
		}
	}
}
