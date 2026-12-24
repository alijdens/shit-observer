#!/bin/sh
# Prints when each replaced line was replaced, by the release tags reachable from a commit, HEAD by default: for
# each line a release raised the protocol number from, the time that release was tagged, as <line>:<unix time>
# pairs joined by commas (3:1767225600,4:1772323200). The relay counts its kept apps' time from it
# (internal/keptapps, Replaced). It prints nothing without git or a release tag. The Makefile's LINES_REPLACED.
#
# usage: replaced.sh [<commit>]
set -eu

here=$(cd "$(dirname "$0")" && pwd)
commit=${1:-HEAD}
git rev-parse -q --verify "$commit^{commit}" >/dev/null 2>&1 || exit 0

out=''
prev=''
for tag in $("$here/releases.sh" --merged "$commit"); do
	# The protocol number in the tag's protos.
	line=$(git grep -hE '^[[:space:]]*PROTOCOL_VERSION_CURRENT[[:space:]]*=' "$tag" -- proto |
		sed -nE '1s/.*=[[:space:]]*([0-9]+).*/\1/p') || true
	[ -n "$line" ] || continue
	if [ -n "$prev" ] && [ "$line" -gt "$prev" ]; then
		out="$out${out:+,}$prev:$(git for-each-ref --format='%(creatordate:unix)' "refs/tags/$tag")"
	fi
	prev=$line
done
echo "$out"
