# The container releases are built in (release/container.sh), so that a release's archives come out the same bytes
# anywhere. Images are pinned by digest, and nothing is installed from a package index, which moves. The platform is
# one whatever the host's: another's tools could give other bytes.

FROM --platform=linux/amd64 node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS node

# The Go go.mod names, and the make, git, tar, gzip and curl the build uses. The image never downloads another Go,
# so raising go.mod's means raising this one too.
FROM --platform=linux/amd64 golang:1.26.12-bookworm@sha256:d82c8c8dab5c865232fec0667bc1d1e7796800739ec1cac0c9ba88dd744adeb0
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
	&& ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx
