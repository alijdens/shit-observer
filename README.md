# S.H.I.T. (Someone Has to Inspect This)

Review what your coding agent writes like a shared document: read its markdown docs rendered in your browser, comment on exact passages, and the agent answers in those threads and revises the doc.

`shit` runs on the machine your agent runs on, and works with Claude Code, OpenCode, Antigravity and Codex. Your browser reaches it directly on that machine or, from a phone or any other device, through a relay that sees only encrypted traffic: the hosted one or [your own](SELF-HOSTING.md).

You can also share a review with other people by sending them a link: you let each one in, and what they comment reaches the agent only when you send it.

See it working at [shit.observer](https://shit.observer).

## Install

On Linux or macOS (amd64 or arm64):

```
$ curl -fsSL https://shit.observer/install.sh | sh
$ shit setup claude-code   # or opencode, antigravity or codex
```

Then ask your agent to share a doc with you. `shit help` covers the rest.

## Build from source

You need make, Go (the version [`go.mod`](go.mod) names, or one that can download it) and Node.js 22.15 or newer, with npm:

```
$ make build     # bin/shit
$ make relay     # bin/shit-relay, the relay and the landing page
$ make release   # bin/release: shit for each platform, with their SHA256SUMS
$ make test      # the Go and web unit tests, and the agent plugins' tests
```

To use your build, put `bin/shit` on your `PATH` and run `shit setup`. To try it beside the `shit` you have installed, see [`dev/README.md`](dev/README.md).

## Host your own relay

[`SELF-HOSTING.md`](SELF-HOSTING.md) says how to run the relay on your server and point your `shit` at it.

## Check a build

The binaries of each [release](https://github.com/alijdens/shit-observer/releases) are built from its tag here, and you can check that they are. With Docker, git and make:

```
$ git checkout v1.3.0
$ make reproduce
building shit 1.3.0 (4f1c2ab90d3e) in the build container
the 4 archives match the SHA256SUMS of the v1.3.0 release
```

It builds the release in a pinned container and compares the checksums with the published ones. To check an archive you downloaded, run this in its directory (on macOS, `shasum -a 256` in place of `sha256sum`):

```
$ sha256sum --ignore-missing -c <your clone>/bin/release/SHA256SUMS
```

This repo is a copy of the one we work in, made at each release. It leaves out our internal docs, how our hosted service is run, our tooling for working on that repo, and the references to those in what remains. None of it changes what `shit` does.

## Licence

Apache License 2.0 ([`LICENSE`](LICENSE), [`NOTICE`](NOTICE)). [`THIRD_PARTY_NOTICES.txt`](THIRD_PARTY_NOTICES.txt) holds the licences of the libraries and fonts in it.
