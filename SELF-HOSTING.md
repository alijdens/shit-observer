# Host your own relay

The relay (`shit-relay`) is the server between your browsers and the machines `shit` runs on, so that you can open reviews from a phone or any other device. You can run your own from this source and point your `shit` at it, in place of the hosted one (`app.shit.observer`). If you only review in a browser on the machine `shit` runs on, you need no relay: `shit setup --relay none <harness>`.

You need:

- a Linux server with systemd 247 or newer that your browsers and your `shit` can reach;
- a name for it, `relay.example.com` below;
- a certificate for that name, which your browsers and the machines `shit` runs on trust, such as one from Let's Encrypt. Browsers run the app only over HTTPS;
- to build: git, make, Go and Node.js, in the versions the README's "Build from source" gives. You can build on another machine.

## What the relay can see

Docs, comments, file names and notifications are end-to-end encrypted between your browser and your `shit`: the relay forwards them without being able to read them. It can see:

- the IP addresses of the browsers and of the machines `shit` runs on, and which browser type asks for a page;
- the id of each `shit` installation, made from its public key, and the ids of the reviews you open, as both are in a review's address;
- which address connects to which installation, when, and how much they send;
- for each notification, when it was sent, to which browser's push service, and that browser's address there.

It keeps this in memory only, for routing and its limits. Its own log has no IP address and no id, but your proxy's access log has both the addresses and the pages asked for.

The relay also serves the app your browser runs. Whoever controls the server could serve an altered app that reads what you review and comments as you, which your agent acts on, so keep the server as safe as the docs.

There are no accounts: any `shit` that reaches your relay can use it, within its limits, though it can't read or open your reviews. To keep others out, let only your own network or VPN reach the server.

## 1. Build it

Releases carry no relay binary, so build it from a release's tag. Take the version your `shit version` prints, or a newer one ([Updating](#updating) says why):

```
$ git clone https://github.com/alijdens/shit-observer
$ cd shit-observer
$ git checkout v1.3.0
$ CGO_ENABLED=0 make relay
```

`CGO_ENABLED=0` makes a binary that needs nothing of the system it runs on. For a server of another architecture, add `GOOS=linux GOARCH=arm64`, or `GOARCH=amd64`. Copy `bin/shit-relay` to the server, and install it there:

```
$ sudo install -m 755 bin/shit-relay /usr/local/bin/shit-relay
```

## 2. Make a sender key, for notifications

The app can notify you when the agent answers. Notifications reach a browser through its maker's push service, which takes them only when signed with the key the browser subscribed with: the relay's sender key. Make it once, on the server:

```
$ sudo mkdir -p /etc/shit-relay
$ sudo shit-relay new-push-key /etc/shit-relay/push-key
```

It prints the public half, which you don't need to note. Keep the file private, and keep it across updates: with a new key, each browser gets no notifications until you open the app in it again.

The relay sends notifications itself, so it must be able to reach the push services over HTTPS. To go without notifications, skip this step, and leave out `LoadCredential` and `--push-key` in the next.

## 3. Run it as a service

Write `/etc/systemd/system/shit-relay.service`, with your own name in `--app-origin`:

```ini
[Unit]
Description=S.H.I.T. relay
After=network.target

[Service]
DynamicUser=yes
LoadCredential=push-key:/etc/shit-relay/push-key
ExecStart=/usr/local/bin/shit-relay \
    --listen 127.0.0.1:7340 \
    --app-origin https://relay.example.com \
    --behind-cloudflare \
    --push-key ${CREDENTIALS_DIRECTORY}/push-key
Restart=on-failure
RestartSec=2s

[Install]
WantedBy=multi-user.target
```

- `--app-origin` is the address browsers use, with `https://`, and a port only if it isn't 443. The relay answers `421 unexpected Host` to a request for any other name.
- `--behind-cloudflare` makes the relay take each client's address from a header the proxy sets, [below](#client-addresses). It needs no Cloudflare: that is only whose header it is.
- Leave `--site-origin` out: it serves S.H.I.T.'s own landing page, which your relay doesn't need.

`shit-relay --help` lists the other flags, most of them limits. Start it:

```
$ sudo systemctl daemon-reload
$ sudo systemctl enable --now shit-relay
$ journalctl -u shit-relay
… level=INFO msg="relay listening" addr=127.0.0.1:7340 version=1.3.0 … notifications=true
```

## 4. Put HTTPS in front

With nginx, write `/etc/nginx/conf.d/shit-relay.conf`, with your own name and certificate:

```nginx
# WebSockets need the Connection header, and other requests must go without it.
map $http_upgrade $shit_relay_connection {
    default upgrade;
    ''      '';
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name relay.example.com;

    ssl_certificate     /etc/letsencrypt/live/relay.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/relay.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:7340;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $shit_relay_connection;
        # The client's address, in place of whatever the client sent in this header.
        proxy_set_header CF-Connecting-IP $remote_addr;
    }
}
```

Check it, load it, and see that the relay answers:

```
$ sudo nginx -t
$ sudo systemctl reload nginx
$ curl https://relay.example.com/health
{"version":"1.3.0","commit":"4f1c2ab90d3e","protocol_version":8}
```

Another proxy works too if it does the same: passes `Host` on as the browser sent it, passes WebSockets, leaves a connection open for at least 60 seconds with nothing sent, and sets `CF-Connecting-IP`.

### Client addresses

The relay limits what each IP address can do, such as 20 connections open at once, 10 pairing attempts a minute and 1 GiB a day. Behind a proxy, every connection comes from the proxy, so it needs both halves of the example: the proxy setting `CF-Connecting-IP` to the client's address, and the relay reading it with `--behind-cloudflare`.

- **Without both**, all your browsers and every `shit` count as one address and share one address's limits. Once they reach one, the relay turns all of them away.
- **If the proxy passes on the header a client sent** rather than overwriting it, any client can pick the address it counts as, and the limits stop nobody.
- **The relay's own port must be reachable by the proxy alone**, for the same reason. `--listen 127.0.0.1:7340` keeps it to the server itself. If the proxy is on another machine, use a firewall.

## 5. Point your shit at it

On each machine `shit` runs on, `shit config` says where its config file is. Set `relay` there, above any `[section]`, creating the file if there is none:

```toml
relay = "https://relay.example.com"
```

Restart the daemon, which the next command starts again, and check that it is connected:

```
$ shit daemon stop
$ shit config
…
relay        https://relay.example.com, connected
```

It can say `not connected` for the first moment. If it still does after a few seconds, check that the machine reaches `https://relay.example.com/health` with `curl` and no certificate error: `shit` accepts only certificates the system trusts.

A browser is paired with your `shit` at one address, so pair each one again at the new one:

```
$ shit pair --no-browser
Open: https://relay.example.com/v/8/pair#Zx81…
Waiting for a browser…
```

Open the link in the browser, and type the code it shows. Reviews already open keep their threads: in their links, put the new address in place of the old one, up to `/v/`. `shit devices` still lists the browsers paired before; `shit devices revoke <id>` removes one.

`shit setup --relay hosted` or `--relay none` overwrites `relay`. Without `--relay`, `shit setup` leaves it as you set it.

## Updating

The relay serves the app, so the relay and `shit` must speak the same version of the protocol between them. It changes only in breaking releases, those with a new first number (2.0.0), so any 1.x `shit` works with any 1.x relay, though a feature may need both to have it. For a month after a breaking release comes out, its relay also serves the app of the version before.

So update the relay first, and then `shit`, with `shit update`. In your clone:

```
$ git fetch --tags
$ git checkout v1.3.1
$ CGO_ENABLED=0 make relay
$ sudo install -m 755 bin/shit-relay /usr/local/bin/shit-relay
$ sudo systemctl restart shit-relay
```

A restart drops the connections, which come back by themselves. What a mismatch looks like:

| | In the browser | In `shit config` |
|---|---|---|
| `shit` is newer than the relay | the page "The relay hasn't been updated yet" | `connected`, or `not connected: … the relay needs updating.` |
| `shit` is older than the relay | the page "Update shit", or in that first month, the review with a notice that this `shit` needs updating | `connected`, or ``not connected: … run `shit update`.`` |
