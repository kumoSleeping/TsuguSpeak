package update

import (
	"strconv"
	"strings"
)

// Adapted from Iridium internal/update/update.go (see LICENSE).
// Newer reports whether version a is newer than b: dotted numbers, an optional leading v, and a
// pre-release (-beta, -rc.1) older than its release. A b that is no such version (dev) is never older.
func Newer(a, b string) bool {
	pa, oka := parse(a)
	pb, okb := parse(b)
	if !oka || !okb {
		return false
	}
	if c := compareNums(pa.nums, pb.nums); c != 0 {
		return c > 0
	}
	switch {
	case pa.pre == pb.pre:
		return false
	case pa.pre == "":
		return true
	case pb.pre == "":
		return false
	}
	return comparePre(pa.pre, pb.pre) > 0
}

// Stable says whether v is a version with no pre-release: a release, not a build from source
// (-dev.3) nor a beta (b.1a2b3c4, no version number).
func Stable(v string) bool {
	p, ok := parse(v)
	return ok && p.pre == ""
}

type ver struct {
	nums []int
	pre  string
}

func parse(s string) (ver, bool) {
	s = strings.TrimPrefix(strings.TrimSpace(s), "v")
	s, _, _ = strings.Cut(s, "+")
	core, pre, _ := strings.Cut(s, "-")
	var v ver
	for _, p := range strings.Split(core, ".") {
		n, err := strconv.Atoi(p)
		if err != nil || n < 0 {
			return v, false
		}
		v.nums = append(v.nums, n)
	}
	v.pre = pre
	return v, len(v.nums) > 0
}

// compareNums compares two versions' numbers, a missing one 0.
func compareNums(a, b []int) int {
	for i := range max(len(a), len(b)) {
		if x, y := at(a, i), at(b, i); x != y {
			if x > y {
				return 1
			}
			return -1
		}
	}
	return 0
}

func at(a []int, i int) int {
	if i < len(a) {
		return a[i]
	}
	return 0
}

// comparePre compares pre-releases field by field, numbers as numbers.
func comparePre(a, b string) int {
	fa, fb := strings.Split(a, "."), strings.Split(b, ".")
	for i := range max(len(fa), len(fb)) {
		if i >= len(fa) {
			return -1
		}
		if i >= len(fb) {
			return 1
		}
		x, errx := strconv.Atoi(fa[i])
		y, erry := strconv.Atoi(fb[i])
		switch {
		case errx == nil && erry == nil && x != y:
			if x > y {
				return 1
			}
			return -1
		case (errx == nil) != (erry == nil):
			if errx == nil {
				return -1 // numbers sort before words
			}
			return 1
		case errx != nil && fa[i] != fb[i]:
			return strings.Compare(fa[i], fb[i])
		}
	}
	return 0
}
