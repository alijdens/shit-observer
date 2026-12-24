#!/bin/sh
# Prints the version a build of the checkout in the current directory carries:
# the release tag's on HEAD without its v (0.8.0); otherwise the last release's with build metadata,
# the commits since it and the commit (0.8.0+5.gabc123def456), plus .dirty for uncommitted changes;
# 0.0.0+g<commit> before the first release; and dev without git. The Makefile's VERSION.
#
# usage: version.sh
set -eu

commit=$(git rev-parse --short=12 HEAD 2>/dev/null) || { echo dev; exit 0; }
dirty=
[ -z "$(git status --porcelain --untracked-files=no)" ] || dirty=.dirty

# The highest release tag, without its v.
releases() {
	"$(dirname "$0")/releases.sh" "$@" | tail -n 1 | sed 's/^v//'
}

tagged=$(releases --points-at HEAD)
if [ -n "$tagged" ] && [ -z "$dirty" ]; then
	echo "$tagged"
	exit 0
fi
last=$(releases --merged HEAD)
if [ -z "$last" ]; then
	echo "0.0.0+g$commit$dirty"
	exit 0
fi
echo "$last+$(git rev-list --count "v$last..HEAD").g$commit$dirty"
