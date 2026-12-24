#!/bin/sh
# Builds the build container's image from the Dockerfile on stdin, and prints its id.
#
# usage: image.sh < Dockerfile
set -eu

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
# The tag is only for people to find the image by: checkouts with other Dockerfiles share it.
docker build --tag shit-release-build --iidfile "$tmp/id" - >&2
cat "$tmp/id"
