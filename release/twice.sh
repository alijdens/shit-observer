#!/bin/sh
# Builds a release in the build container twice, at the same time, each from its own copy and caches and with another
# path, user, umask and time zone, and fails naming the archives that differ. The first build's files are left in the
# directory only when the two are the same.
#
# usage: twice.sh <dir> <version> <commit>
set -eu

[ $# -eq 3 ] || { echo 'usage: twice.sh <dir> <version> <commit>' >&2; exit 2; }
dir=$1 version=$2 commit=$3
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
first='' second=''
# It waits for them, so that neither writes in the directory once it is removed.
trap '[ -z "$first$second" ] || { kill $first $second 2>/dev/null || :; wait; }; exit 1' INT TERM HUP

"$here/container.sh" "$tmp/first" "$version" "$commit" </dev/null &
first=$!
SHIT_BUILD_PATH=/tmp/another/path SHIT_BUILD_USER=1234:1234 SHIT_BUILD_UMASK=077 SHIT_BUILD_TZ=Asia/Kolkata \
	"$here/container.sh" "$tmp/second" "$version" "$commit" </dev/null &
second=$!
failed=
wait "$first" || failed=1
wait "$second" || failed=1
[ -z "$failed" ] || { echo 'twice: a build failed' >&2; exit 1; }

for f in "$tmp"/first/*; do
	cmp "$f" "$tmp/second/${f##*/}" >&2 || failed=1
done
[ "$(ls "$tmp/first")" = "$(ls "$tmp/second")" ] || { echo 'twice: the builds made other files' >&2; failed=1; }
[ -z "$failed" ] || { echo 'twice: the two builds differ' >&2; exit 1; }
mkdir -p "$dir"
rm -f "$dir"/shit-*.tar.gz "$dir/SHA256SUMS"
cp "$tmp"/first/* "$dir"
echo 'the two builds are the same'
