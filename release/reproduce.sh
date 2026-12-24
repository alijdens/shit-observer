#!/bin/sh
# Checks that the published checksums of the release the checkout is at are those of what its source builds.
# It builds it in the build container into a directory,
# and compares the archives with the SHA256SUMS published at <downloads url>/<tag>/, downloading no archive. It needs
# only Docker, git and make on the host.
#
# usage: reproduce.sh <dir> <downloads url>
set -eu

die() { echo "reproduce: $*" >&2; exit 1; }

[ $# -eq 2 ] || { echo 'usage: reproduce.sh <dir> <downloads url>' >&2; exit 2; }
dir=$1 downloads=$2
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
[ -e "$repo/.git" ] || die "this isn't a git checkout, so nothing says which release it is"

changes=$(git -C "$repo" status --porcelain --untracked-files=all)
[ -z "$changes" ] || die "the checkout has changes or untracked files, so it isn't the release's source:
$changes"
tag=$(cd "$repo" && "$here/releases.sh" --points-at HEAD </dev/null | tail -n 1)
[ -n "$tag" ] || die "the checkout isn't at a release tag: run git checkout v<version> first"

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
trap 'exit 1' INT TERM HUP
image=$("$here/image.sh" <"$here/Dockerfile")
url=$downloads/$tag/SHA256SUMS
docker run --rm --init --platform linux/amd64 "$image" curl -sSfL "$url" </dev/null >"$tmp/released" ||
	die "couldn't read the checksums of the $tag release, $url"

"$here/container.sh" "$dir" "${tag#v}" HEAD </dev/null
awk 'FILENAME == ARGV[1] { released[$2] = $1; names[$2]; next }
	{ built[$2] = $1; names[$2] }
	END {
		for (n in names) if (released[n] != built[n])
			printf "  %s: released %s, built %s\n", n, (released[n] ? released[n] : "none"), (built[n] ? built[n] : "none")
	}' "$tmp/released" "$dir/SHA256SUMS" | sort >"$tmp/differ"
[ ! -s "$tmp/differ" ] || die "these don't match the SHA256SUMS of the $tag release:
$(cat "$tmp/differ")"
echo "the $(grep -c . "$dir/SHA256SUMS") archives match the SHA256SUMS of the $tag release"
