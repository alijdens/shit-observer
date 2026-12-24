package update

import "testing"

func TestParse(t *testing.T) {
	for _, s := range []string{"0.8.0", "1.22.333", "0.8.0-rc.1", "0.8.0-0.3.7", "0.8.0-x-y.z", "0.8.0+5.gabc123def456",
		"0.8.0+5.gabc.dirty", "0.8.0-rc.1+001", "0.8.0+5.gabc-dev"} {
		v, err := Parse(s)
		if err != nil || v.String() != s {
			t.Errorf("Parse(%q) = %q, %v; want it as is", s, v, err)
		}
	}
	for _, s := range []string{"", "dev", "v0.8.0", "0.8", "0.8.0.1", "00.8.0", "0.08.0", "0.8.-1", "0.8.0-", "0.8.0+",
		"0.8.0-rc..1", "0.8.0-01", "0.8.0-rc_1", "0.8.0+a+b", "0.8.0 ", "0.8.0\nrun this", "99999999999999999999.0.0"} {
		if v, err := Parse(s); err == nil {
			t.Errorf("Parse(%q) = %q, want an error", s, v)
		}
	}
}

// Versions in the order semver ranks them, those on one line ranking the same.
var ranked = [][]string{
	{"0.7.2"},
	{"0.8.0-0", "0.8.0-0+b"},
	{"0.8.0-2"},
	{"0.8.0-10"},
	{"0.8.0-alpha"},
	{"0.8.0-alpha.1"},
	{"0.8.0-alpha.beta"},
	{"0.8.0-beta"},
	{"0.8.0-beta.2"},
	{"0.8.0-beta.11"},
	{"0.8.0-rc.1"},
	{"0.8.0", "0.8.0+5.gabc123def456"},
	{"0.8.1"},
	{"0.10.0"},
	{"1.0.0"},
	{"2.0.0"},
}

func TestCompare(t *testing.T) {
	for i, a := range ranked {
		for j, b := range ranked {
			for _, sa := range a {
				for _, sb := range b {
					va, _ := Parse(sa)
					vb, _ := Parse(sb)
					if got, want := va.Compare(vb), cmpInt(i, j); got != want {
						t.Errorf("%s.Compare(%s) = %d, want %d", sa, sb, got, want)
					}
				}
			}
		}
	}
}

func cmpInt(a, b int) int {
	switch {
	case a < b:
		return -1
	case a > b:
		return 1
	}
	return 0
}

func TestBreaking(t *testing.T) {
	for _, tc := range []struct {
		from, to string
		want     bool
	}{
		{"0.7.2", "0.7.3", false},
		{"0.7.2", "0.8.0", true},
		{"0.7.2", "1.0.0", true},
		{"1.2.0", "1.3.0", false},
		{"1.2.0", "2.0.0", true},
		{"0.8.0-rc.1", "0.8.0", false},
	} {
		from, _ := Parse(tc.from)
		to, _ := Parse(tc.to)
		if got := to.Breaking(from); got != tc.want {
			t.Errorf("%s.Breaking(%s) = %v, want %v", tc.to, tc.from, got, tc.want)
		}
	}
}
