# Working on S.H.I.T.

Try your build with a dev daemon and a dev plugin, beside your real installation. Run the dev daemon, configured by [`shit.toml`](shit.toml) (which sets `relay = "none"`, so working on S.H.I.T. never depends on the hosted relay), in one terminal:

```
$ make dev-daemon
listening on /home/you/.local/share/shit-dev/daemon.sock, serving http://127.0.0.1:7332
use it with: export SHIT_DAEMON=/home/you/.local/share/shit-dev/daemon.sock
```

In another, point `bin/shit` at it, set the dev plugin up in this repo (or the project to try it in) at the local scope, pair your browser with the dev daemon, and restart Claude Code there:

```
$ export SHIT_DAEMON=~/.local/share/shit-dev/daemon.sock
$ bin/shit setup --scope local claude-code
$ bin/shit pair
```

To try it in another project, run these from there, with the path to this repo's `bin/shit` (e.g. `~/src/shit/bin/shit setup --scope local claude-code`).

The dev plugin, `shit-dev@shit-dev`, is named after the dev daemon's data dir, runs the dev daemon's executable, `bin/shit`, and reaches the dev daemon by itself, whatever `SHIT_DAEMON` says in the shell Claude Code starts from. The real installation, its reviews and its plugin stay as they were, except that the real plugin is disabled in that project: `claude plugin enable shit@shit --scope local` there enables it again.

In OpenCode, `bin/shit setup --scope project opencode` writes the dev plugin, `shit-dev`, into this project's `.opencode/`; in Antigravity's CLI, `bin/shit setup antigravity` installs it for your user, `agy`'s only scope; in Codex, `bin/shit setup codex` does the same. None of them disables the real plugin, so a session started there afterwards has both.

## A local relay

To try the relay path, run a local `shit-relay` and point a dev daemon at it. Build and start the relay in one terminal:

```
$ make relay
$ bin/shit-relay
time=… level=INFO msg="web app listening" url=http://127.0.0.1:7340
time=… level=INFO msg="relay listening" addr=127.0.0.1:7340 version=…
```

Its flags: `--listen` (default `127.0.0.1:7340`; port 0 picks a free one, and the log says which; ignored when systemd hands the relay a socket, which keeps connections made during a restart waiting for the new relay), `--app-origin` (the origin browsers reach the app at, default `http://` and the bound address), `--site-origin` (the origin of the landing page, default none; `--site-origin http://localhost:7340` shows it at that address) and `--log-file` (default: the log goes to stderr). `bin/shit-relay --help` lists them.

In another, run the dev daemon with a config whose `relay` names it, [`relay.toml`](relay.toml): the dev daemon's config plus `relay = "http://127.0.0.1:7340"`. It opens no port, and its links use the relay's origin:

```
$ make build
$ bin/shit daemon run --config dev/relay.toml
listening on /home/you/.local/share/shit-dev/daemon.sock, through the relay http://127.0.0.1:7340
use it with: export SHIT_DAEMON=/home/you/.local/share/shit-dev/daemon.sock
```

It is the dev daemon, so `SHIT_DAEMON` and the dev plugin work as above, but a browser pairs with it again under the relay's origin.

## Tests and releases

`make test` skips the Claude Code plugin's checks when the `claude` command isn't on your `PATH`, and says so.

`make release-in-container` builds the same release as `make release` in a pinned container (it needs only Docker, git and make), where the archives come out the same bytes on any machine. Outside it they can differ, as another version of `tar` or `gzip` writes other bytes.

`make notices` rewrites [`THIRD_PARTY_NOTICES.txt`](../THIRD_PARTY_NOTICES.txt) when a dependency changes.
