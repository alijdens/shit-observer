#!/bin/sh
# Installs the latest shit for this machine from its GitHub release:
#
#   curl -fsSL https://shit.observer/install.sh | sh
#
# It installs to ~/.local/bin, or to the directory in SHIT_INSTALL_DIR, replacing an older shit there, and
# needs no root. `make site` fills in the page of the repo's releases.
set -eu

releases='%PUBLIC_REPO_URL%/releases'

say() { printf '%s\n' "$*"; }
fail() {
	printf 'shit install: %s\n' "$*" >&2
	exit 1
}

# All in a function, so a download cut short runs nothing.
main() {
	case $(uname -s) in
	Linux) os=linux ;;
	Darwin) os=darwin ;;
	*) os= ;;
	esac
	case $(uname -m) in
	x86_64 | amd64) arch=amd64 ;;
	aarch64 | arm64) arch=arm64 ;;
	*) arch= ;;
	esac
	[ -n "$os" ] && [ -n "$arch" ] ||
		fail "there is no shit for $(uname -s) $(uname -m): it runs on Linux and macOS, on amd64 (x86_64) or arm64"

	if command -v curl >/dev/null 2>&1; then
		fetch() { curl -fsSL -o "$2" "$1"; }
	elif command -v wget >/dev/null 2>&1; then
		fetch() { wget -q -O "$2" "$1"; }
	else
		fail 'downloading needs curl or wget'
	fi
	if command -v sha256sum >/dev/null 2>&1; then
		sha256() { sha256sum "$1"; }
	elif command -v shasum >/dev/null 2>&1; then
		sha256() { shasum -a 256 "$1"; }
	else
		fail 'checking the download needs sha256sum or shasum'
	fi

	if [ -n "${SHIT_INSTALL_DIR:-}" ]; then
		dir=$SHIT_INSTALL_DIR
	else
		[ -n "${HOME:-}" ] || fail 'HOME is unset: set SHIT_INSTALL_DIR to the directory to install shit to'
		dir=$HOME/.local/bin
	fi
	mkdir -p "$dir" || fail "can't create $dir: set SHIT_INSTALL_DIR to a directory you can write to"
	dir=$(cd "$dir" && pwd)
	# Beside the installed shit, so it can run from there (a temporary directory may not allow it), and
	# moving it into place replaces the old one at once.
	tmp=$(mktemp -d "$dir/.shit-install.XXXXXX") ||
		fail "can't write to $dir: set SHIT_INSTALL_DIR to a directory you can write to"
	trap 'rm -rf "$tmp"' EXIT
	trap 'exit 1' HUP INT TERM

	latest=$releases/latest/download
	fetch "$latest/SHA256SUMS" "$tmp/SHA256SUMS" || fail "can't download $latest/SHA256SUMS"
	line=$(grep -- "-$os-$arch\.tar\.gz\$" "$tmp/SHA256SUMS" | head -n 1) || true
	want=${line%% *}
	name=${line##* }
	name=${name#\*}
	case $name in
	shit-*-"$os-$arch".tar.gz) ;;
	*) fail "$latest has no shit for $os/$arch" ;;
	esac
	case $name in */*) fail "$latest/SHA256SUMS lists $name, which isn't a file name" ;; esac
	version=${name#shit-}
	version=${version%-"$os-$arch".tar.gz}

	# From the version's own release, since the latest may be another by now.
	release=$releases/download/v$version
	say "downloading shit $version from $releases/tag/v$version"
	fetch "$release/$name" "$tmp/$name" || fail "can't download $release/$name"
	got=$(sha256 "$tmp/$name")
	[ "${got%% *}" = "$want" ] || fail "$name doesn't match its checksum in $latest/SHA256SUMS: nothing installed"
	say "shit $version for $os/$arch: checksum OK"

	mkdir "$tmp/x"
	tar -xzf "$tmp/$name" -C "$tmp/x" shit || fail "can't unpack $name"
	"$tmp/x/shit" --version >/dev/null || fail "the shit in $name doesn't run on this machine: nothing installed"
	mv -f "$tmp/x/shit" "$dir/shit"
	say "installed $dir/shit"

	case :$PATH: in
	*:"$dir":*)
		found=$(command -v shit) || true
		[ "$found" = "$dir/shit" ] ||
			say "$found comes first on your PATH: remove it, or put $dir before its directory, to run the shit just installed"
		;;
	*)
		say "$dir isn't on your PATH. Add it in your shell's startup file (~/.profile, ~/.bashrc or ~/.zshrc):"
		say ''
		say "  export PATH=\"$dir:\$PATH\""
		;;
	esac
}

main "$@"
