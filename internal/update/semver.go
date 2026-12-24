// Package update reads the channel a release build updates from, compares versions, and replaces the running
// executable with a newer release. The channel is the one place
// that knows where releases are published, so moving them changes it alone.
package update

import (
	"errors"
	"strconv"
	"strings"
)

// Version is a semantic version (https://semver.org), as releases are numbered.
type Version struct {
	Major, Minor, Patch uint64
	// Pre are the pre-release identifiers, after the -.
	Pre []string
	// raw is the version as parsed, build metadata included.
	raw string
}

var errNotSemver = errors.New("not a semantic version")

// Parse parses s as a semantic version: MAJOR.MINOR.PATCH, then an optional pre-release and build metadata.
func Parse(s string) (Version, error) {
	rest, _, hasBuild := strings.Cut(s, "+")
	if hasBuild && !identifiers(s[len(rest)+1:], false) {
		return Version{}, errNotSemver
	}
	core, pre, hasPre := strings.Cut(rest, "-")
	if hasPre && !identifiers(pre, true) {
		return Version{}, errNotSemver
	}
	parts := strings.Split(core, ".")
	if len(parts) != 3 {
		return Version{}, errNotSemver
	}
	var nums [3]uint64
	for i, p := range parts {
		n, ok := number(p)
		if !ok {
			return Version{}, errNotSemver
		}
		nums[i] = n
	}
	v := Version{Major: nums[0], Minor: nums[1], Patch: nums[2], raw: s}
	if hasPre {
		v.Pre = strings.Split(pre, ".")
	}
	return v, nil
}

// number parses a numeric identifier: digits, without a leading zero.
func number(s string) (uint64, bool) {
	if !digits(s) || len(s) > 1 && s[0] == '0' {
		return 0, false
	}
	n, err := strconv.ParseUint(s, 10, 64)
	return n, err == nil
}

func digits(s string) bool {
	return s != "" && strings.IndexFunc(s, func(r rune) bool { return r < '0' || r > '9' }) < 0
}

// identifiers reports whether s is dot-separated identifiers of ASCII letters, digits and hyphens, the
// numeric ones without a leading zero when pre is set, as pre-release identifiers are.
func identifiers(s string, pre bool) bool {
	for _, id := range strings.Split(s, ".") {
		if id == "" || strings.IndexFunc(id, func(r rune) bool {
			return !(r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r == '-')
		}) >= 0 {
			return false
		}
		if pre && digits(id) && len(id) > 1 && id[0] == '0' {
			return false
		}
	}
	return true
}

// String is the version as it was parsed.
func (v Version) String() string { return v.raw }

// Compare returns -1, 0 or 1 as v ranks before, with or after w. Build metadata doesn't rank.
func (v Version) Compare(w Version) int {
	for _, d := range [][2]uint64{{v.Major, w.Major}, {v.Minor, w.Minor}, {v.Patch, w.Patch}} {
		if d[0] != d[1] {
			return cmp(d[0] < d[1])
		}
	}
	// A pre-release ranks before its release.
	switch {
	case len(v.Pre) == 0 && len(w.Pre) == 0:
		return 0
	case len(v.Pre) == 0:
		return 1
	case len(w.Pre) == 0:
		return -1
	}
	for i := 0; i < len(v.Pre) && i < len(w.Pre); i++ {
		if c := compareIdentifier(v.Pre[i], w.Pre[i]); c != 0 {
			return c
		}
	}
	if len(v.Pre) == len(w.Pre) {
		return 0
	}
	return cmp(len(v.Pre) < len(w.Pre))
}

// compareIdentifier ranks pre-release identifiers: numeric ones by value and before the others, which
// rank in ASCII order.
func compareIdentifier(a, b string) int {
	switch da, db := digits(a), digits(b); {
	case da && db && len(a) != len(b):
		// Without leading zeros, the longer number is the larger.
		return cmp(len(a) < len(b))
	case da && !db:
		return -1
	case db && !da:
		return 1
	}
	return strings.Compare(a, b)
}

func cmp(less bool) int {
	if less {
		return -1
	}
	return 1
}

// Breaking reports whether updating from to v starts a new breaking line: another major, or another minor
// while the major is 0, as before general availability.
func (v Version) Breaking(from Version) bool {
	return v.Major != from.Major || v.Major == 0 && v.Minor != from.Minor
}
