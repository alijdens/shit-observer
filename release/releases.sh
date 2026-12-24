#!/bin/sh
# Lists the release tags of the repo in the current directory, lowest version first. Release tags are exactly
# vMAJOR.MINOR.PATCH, so v1.0, v0.2.0-rc.1 or release-2 aren't. The options are git tag's (--merged HEAD,
# --points-at <commit>).
#
# usage: releases.sh [git tag options]
set -eu

git tag "$@" | grep -E '^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$' | sort -t. -k1.2,1n -k2,2n -k3,3n
