#!/bin/sh
# Builds the shit a release ships, at one version and commit, for each platform given (os/arch): an archive per
# platform holding the binary, its licence and the notices of the libraries in it, and a SHA256SUMS file listing the
# archives.
# Each binary carries the channel it updates from, and the install script's URL it names to install it again.
# Run through `make release`, which builds the web bundle the binary embeds first.
#
# usage: build.sh <dir> <version> <commit> <channel> <install-url> <os/arch>...
set -eu

[ $# -ge 6 ] || { echo 'usage: build.sh <dir> <version> <commit> <channel> <install-url> <os/arch>...' >&2; exit 2; }
dir=$1 version=$2 commit=$3 channel=$4 install_url=$5
shift 5
repo=$(cd "$(dirname "$0")/.." && pwd)
# A version's archives are cached for good, so rebuilding its commit (a rollback) must use the same Go: the
# one its go.mod names, not whichever is installed.
GOTOOLCHAIN=go$(cd "$repo" && go list -m -f '{{.GoVersion}}' </dev/null)
export GOTOOLCHAIN

if command -v sha256sum >/dev/null; then sum=sha256sum; else sum='shasum -a 256'; fi
# The archives are public: they carry root, not the builder's login.
if tar --version | grep -q GNU; then owner='--owner=0 --group=0 --numeric-owner'; else owner='--uid 0 --gid 0 --uname root --gname root'; fi

mkdir -p "$dir"
dir=$(cd "$dir" && pwd)
# A previous run's archives would ship beside this one's without being in its SHA256SUMS.
rm -f "$dir"/shit-*.tar.gz "$dir/SHA256SUMS"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

notices='LICENSE NOTICE THIRD_PARTY_NOTICES.txt'
archives=
for platform; do
	os=${platform%/*} arch=${platform#*/}
	name=shit-$version-$os-$arch
	mkdir "$tmp/$name"
	# Git's state would make a build with git differ from one without.
	(cd "$repo" && CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath -buildvcs=false \
		-ldflags "-X github.com/alijdens/shit-observer/internal/version.Version=$version -X github.com/alijdens/shit-observer/internal/version.Commit=$commit -X github.com/alijdens/shit-observer/internal/version.Channel=$channel -X github.com/alijdens/shit-observer/internal/version.InstallURL=$install_url" \
		-o "$tmp/$name/shit" ./cmd/shit) </dev/null
	# A version's archives are served as cached for good, so building one again must give the same bytes: no
	# build time in the members nor in gzip's header, and modes that don't follow the umask.
	for file in $notices; do cp "$repo/$file" "$tmp/$name/$file" && chmod 0644 "$tmp/$name/$file"; done
	chmod 0755 "$tmp/$name/shit"
	TZ=UTC0 touch -t 200001010000 "$tmp/$name"/*
	# The binary is named exactly shit: installed copies look for that name.
	# shellcheck disable=SC2086 # $owner is flags and $notices file names, none with spaces.
	tar $owner --format=ustar -C "$tmp/$name" -cf "$tmp/$name.tar" shit $notices
	gzip -n <"$tmp/$name.tar" >"$dir/$name.tar.gz"
	archives="$archives $name.tar.gz"
done

# shellcheck disable=SC2086 # $sum is a command and its flags, $archives the file names: neither has spaces.
(cd "$dir" && $sum $archives >SHA256SUMS)
