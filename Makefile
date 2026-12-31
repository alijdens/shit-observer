# Builds and tests shit and the relay from the source alone. It works in a copy without git, and in one that has
# only what a release publishes, so a target that needs more belongs in private.mk, which stays out of the
# published source and is included at the end when it is there.

# The build's semver and commit, by git's tags and HEAD unless they are given.
ifeq ($(origin VERSION),undefined)
VERSION := $(shell release/version.sh)
endif
ifeq ($(origin COMMIT),undefined)
COMMIT := $(shell git rev-parse --short=12 HEAD 2>/dev/null)
endif
VERSION_PKG = github.com/alijdens/shit-observer/internal/version
LDFLAGS = -X $(VERSION_PKG).Version=$(VERSION) -X $(VERSION_PKG).Commit=$(COMMIT)

# The binary embeds the web app's bundle (web/embed.go), so every Go build needs it first.
WEB_SOURCES = $(shell find web/src web/public -type f) web/index.html web/package.json web/tsconfig.json web/vite.config.ts web/shippedPackages.ts

web/node_modules/.package-lock.json: web/package-lock.json
	npm ci --prefix web --no-audit --no-fund

# The build's root files sit beside the line's directory (web/vite.config.ts); the manifest is one.
web/dist/manifest.webmanifest: web/node_modules/.package-lock.json $(WEB_SOURCES)
	npm run build --prefix web

.PHONY: web
web: web/dist/manifest.webmanifest

# The landing page's demo: the review page playing a scripted review, outside what the binary embeds.
web/dist-demo/demo.html: web/node_modules/.package-lock.json $(WEB_SOURCES) web/demo.html
	npm run build:demo --prefix web

.PHONY: demo
demo: web/dist-demo/demo.html

# Where the install prompt and the landing page's commands fetch the install script (site/install.sh). A release
# build names it to install shit again.
INSTALL_URL = https://shit.observer/install.sh

# The GitHub repo releases are published in, which the landing page links, and where their files are downloaded from.
PUBLIC_REPO ?= alijdens/shit-observer
PUBLIC_REPO_URL = https://github.com/$(PUBLIC_REPO)
RELEASE_DOWNLOADS ?= $(PUBLIC_REPO_URL)/releases/download
# The repo's releases, which the install script installs the latest of and release builds update from.
CHANNEL = $(PUBLIC_REPO_URL)/releases

# The landing page with the demo merged in, and a _headers file of the headers its files need, which the
# relay applies.
# The files Vite copies as they are (site/public), and the Makefile for INSTALL_URL and PUBLIC_REPO.
SITE_SOURCES = $(filter-out site/dist site/embed.go site/public,$(wildcard site/*)) $(wildcard site/public/*) Makefile

site/dist/index.html: web/dist-demo/demo.html $(WEB_SOURCES) $(SITE_SOURCES)
	INSTALL_URL='$(INSTALL_URL)' PUBLIC_REPO_URL='$(PUBLIC_REPO_URL)' npm run build:site --prefix web

.PHONY: site
site: site/dist/index.html

.PHONY: build
build: web
	go build -ldflags "$(LDFLAGS)" -o bin/shit ./cmd/shit

# The hosted relay, serving the same web app and the landing site (site/embed.go).
RELAY_BIN ?= bin/shit-relay
# When each replaced line was replaced, from the release tags (release/replaced.sh): the relay serves a kept
# app for a while after it. A build of a copy without the tags is given it, as it is given VERSION. Read only by
# the targets that use it.
LINES_REPLACED ?= $(shell release/replaced.sh)
KEPTAPPS_PKG = github.com/alijdens/shit-observer/internal/keptapps

.PHONY: relay
relay: web site
	go build -ldflags "$(LDFLAGS) -X $(KEPTAPPS_PKG).Replaced=$(LINES_REPLACED)" -o "$(RELAY_BIN)" ./cmd/shit-relay

# The shit builds a release ships, into RELEASE_DIR: an archive per platform and a SHA256SUMS file
# (release/build.sh).
RELEASE_DIR ?= bin/release
RELEASE_PLATFORMS ?= linux/amd64 linux/arm64 darwin/amd64 darwin/arm64

.PHONY: release
release: web
	release/build.sh '$(RELEASE_DIR)' '$(VERSION)' '$(COMMIT)' '$(CHANNEL)' '$(INSTALL_URL)' $(RELEASE_PLATFORMS) </dev/null

# The same in the build container (release/Dockerfile), where the archives come out the same bytes on any machine: the
# commit's own files, whatever else the checkout holds. A copy without git is given VERSION and COMMIT.
.PHONY: release-in-container
release-in-container:
	release/container.sh '$(RELEASE_DIR)' '$(VERSION)' '$(COMMIT)' </dev/null

# Builds a release in the container twice, under different conditions, and fails if the archives differ. It takes
# minutes, so nothing runs it but releasing and changes to how releases are built.
.PHONY: release-twice
release-twice:
	release/twice.sh '$(RELEASE_DIR)' '$(VERSION)' '$(COMMIT)' </dev/null

# Builds the release the checkout is at, and compares it with the one published (README, "Check a build").
.PHONY: reproduce
reproduce:
	@release/reproduce.sh '$(RELEASE_DIR)' '$(RELEASE_DOWNLOADS)' </dev/null

# Adds the `shit dev` shortcuts, which a release build must never have (cmd/shit/dev.go).
.PHONY: build-dev
build-dev: web
	go build -tags dev -ldflags "-X $(VERSION_PKG).Version=$(VERSION)-dev -X $(VERSION_PKG).Commit=$(COMMIT)" -o bin/shit-dev ./cmd/shit

# A daemon beside the real installation, for working on S.H.I.T. (dev/README.md).
.PHONY: dev-daemon
dev-daemon: build
	bin/shit daemon run --config dev/shit.toml

.PHONY: test
test: web site test-plugin
	go test ./...
	go test -tags dev -run '^TestDeclarations$$' ./cmd/shit
	npm test --prefix web

# The Claude Code plugin's mod, validated and tested by the claude CLI, where there is one on PATH, and the
# opencode plugin, tested by node.
CLAUDE_PLUGIN = integrations/claudecode/marketplace/plugin
.PHONY: test-plugin
test-plugin:
	@if command -v claude >/dev/null; then \
	  set -ex; \
	  claude plugin validate $(CLAUDE_PLUGIN) </dev/null; \
	  claude plugin test $(CLAUDE_PLUGIN) </dev/null; \
	else \
	  echo "test-plugin: skipped the Claude Code plugin's checks: they need the claude command, which isn't on PATH" >&2; \
	fi
	node --test integrations/opencode/tests/*.test.mjs </dev/null

# Rewrites the logo's committed SVG files from the font, in a throwaway venv, and the app's icons from
# them with Google Chrome. Not part of `generate`: it downloads the font.
.PHONY: brand
brand: web/node_modules/.package-lock.json
	@set -eu; venv=$$(mktemp -d); trap 'rm -rf "$$venv"' EXIT; \
	curl -sSfL -o "$$venv/font.ttf" $(BRAND_FONT_URL) </dev/null; \
	python3 -m venv "$$venv"; \
	PIP_CACHE_DIR="$$venv/cache" "$$venv/bin/pip" install -q fonttools==4.61.1 </dev/null; \
	"$$venv/bin/python" -I web/scripts/outline-logo.py "$$venv/font.ttf" </dev/null
	node web/scripts/app-icons.mjs </dev/null

# Rewrites the committed fonts (web/src/fonts) from the upstream releases, in a throwaway venv. Not part
# of `generate`: it downloads the fonts.
.PHONY: fonts
fonts:
	@set -eu; venv=$$(mktemp -d); trap 'rm -rf "$$venv"' EXIT; \
	python3 -m venv "$$venv"; \
	PIP_CACHE_DIR="$$venv/cache" "$$venv/bin/pip" install -q fonttools==4.61.1 brotli==1.2.0 </dev/null; \
	"$$venv/bin/python" -I web/scripts/bundle-fonts.py </dev/null

# Bricolage Grotesque's variable font at a pinned google/fonts commit; the script checks its checksum.
BRAND_FONT_URL = 'https://raw.githubusercontent.com/google/fonts/f2b2c93db528b83e98aba39a5d17ca0decd5ca63/ofl/bricolagegrotesque/BricolageGrotesque%5Bopsz,wdth,wght%5D.ttf'

# Rewrites THIRD_PARTY_NOTICES.txt, the licences of what ships in shit and shit-relay, from the Go modules and the web
# bundles (release/notices). Run it when a dependency changes; check-notices fails until then, and on a library whose
# licence isn't accepted.
.PHONY: notices
notices: web site
	go run ./release/notices </dev/null

.PHONY: check-notices
check-notices: web site
	go run ./release/notices -check </dev/null

.PHONY: generate
generate: web/node_modules/.package-lock.json
	go generate ./...
	cd web && $(BUF) generate --template buf.gen.yaml ../proto

# Run with `go run` rather than as a module tool: buf's dependencies conflict with sqlc's. The version is
# proto/buf.version, which internal/protogen/generate.go reads too.
BUF = go run github.com/bufbuild/buf/cmd/buf@$(shell cat proto/buf.version)

.PHONY: lint-proto
lint-proto:
	$(BUF) lint proto

# Fails if `make generate` changes or adds files, i.e. committed generated code is stale.
# Restores pre-generate mtimes when nothing changed so `go generate` doesn't invalidate Go's test cache.
GENERATED = internal/api internal/store/internal/instancedb internal/store/internal/reviewsdb internal/store/internal/threadsdb internal/store/internal/deliveriesdb internal/store/internal/sharesdb internal/store/migrations.lock internal/protogen web/src/protogen
.PHONY: check-generated
check-generated:
	@set -eu; snap=$$(mktemp -d); trap 'rm -rf "$$snap"' EXIT; \
	for p in $(GENERATED); do mkdir -p "$$snap/$$(dirname "$$p")" && cp -a "$$p" "$$snap/$$p"; done; \
	$(MAKE) generate; \
	for p in $(GENERATED); do diff -ru "$$snap/$$p" "$$p"; rm -rf "$$p"; cp -a "$$snap/$$p" "$$p"; done

-include private.mk
