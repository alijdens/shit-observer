#!/bin/sh
# Builds a release (`make release`) in the build container (release/Dockerfile), and leaves its archives and their
# SHA256SUMS in a directory. It builds a clean copy of the commit, or of the tree when there is no git, without what
# git ignores. The copy goes in through a pipe and the archives come out through another, so nothing is mounted: the
# files belong to whoever runs this, and no build sees another's caches. The archives are the same bytes on any machine.
#
# SHIT_BUILD_PATH, SHIT_BUILD_USER, SHIT_BUILD_UMASK and SHIT_BUILD_TZ change where in the container it builds, and
# as what. The archives are the same whatever they are, which release/twice.sh checks.
#
# usage: container.sh <dir> <version> <commit>
set -eu

die() { echo "${0##*/}: $*" >&2; exit 2; }

[ $# -eq 3 ] || die "usage: ${0##*/} <dir> <version> <commit>"
dir=$1 version=$2 commit=$3
here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# dash runs no EXIT trap when a signal kills it, and docker would go on without this script.
build=
trap '[ -z "$build" ] || { kill "$build" 2>/dev/null || :; wait "$build" || :; }; exit 1' INT TERM HUP

case $version in
*.dirty) die 'the checkout has uncommitted changes, which the build would leave out: commit them first' ;;
esac
if [ -e "$repo/.git" ]; then
	commit=$(git -C "$repo" rev-parse -q --verify --short=12 "$commit^{commit}") || die "no commit $3 in this checkout"
	# The user's own settings would change the files' line ends and modes.
	git -C "$repo" -c core.autocrlf=false -c core.eol=lf -c tar.umask=0022 archive --format=tar -o "$tmp/src.tar" "$commit"
	git -C "$repo" show "$commit:release/Dockerfile" >"$tmp/Dockerfile"
else
	[ -n "$commit" ] && [ -n "$version" ] && [ "$version" != dev ] ||
		die 'without git, name what is built: VERSION=1.2.3 COMMIT=<commit>'
	# macOS's tar would add files of its own for extended attributes.
	COPYFILE_DISABLE=1 tar -C "$repo" -cf "$tmp/src.tar" .
	cp "$here/Dockerfile" "$tmp/Dockerfile"
fi
image=$("$here/image.sh" <"$tmp/Dockerfile")

echo "building shit $version ($commit) in the build container" >&2
# In the background, since the shell runs no trap until a command in the foreground ends.
# shellcheck disable=SC2016 # The container's shell expands it.
docker run --rm --init -i --platform linux/amd64 --user "${SHIT_BUILD_USER:-0:0}" \
	-e VERSION="$version" -e COMMIT="$commit" \
	-e BUILD_PATH="${SHIT_BUILD_PATH:-/src}" -e BUILD_UMASK="${SHIT_BUILD_UMASK:-022}" -e TZ="${SHIT_BUILD_TZ:-UTC}" \
	"$image" sh -euc '
		umask "$BUILD_UMASK"
		HOME=$(mktemp -d) out=$(mktemp -d)
		export HOME
		mkdir -p "$BUILD_PATH"
		cd "$BUILD_PATH"
		tar --no-same-owner --no-same-permissions -xf -
		rm -rf .git
		git init -q .
		git clean -ffdXq
		rm -rf .git
		make release VERSION="$VERSION" COMMIT="$COMMIT" RELEASE_DIR="$out" </dev/null >&2
		cd "$out"
		chmod 0644 ./*
		tar -cf - SHA256SUMS shit-*.tar.gz
	' <"$tmp/src.tar" >"$tmp/out.tar" &
build=$!
wait "$build"
build=

mkdir -p "$dir"
# A previous run's archives would sit beside this one's without being in its SHA256SUMS.
rm -f "$dir"/shit-*.tar.gz "$dir/SHA256SUMS"
tar --no-same-owner -C "$dir" -xf "$tmp/out.tar"
