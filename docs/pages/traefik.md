# Traefik

Traefik is the reverse proxy in front of your apps. It routes each domain to its app and gets the HTTPS certificates. `lf setup` installs it; these commands show and change it.

```sh
# container state, routes, mode (--json)
lf traefik status

# certificate errors show up here (--access adds requests)
lf traefik logs -f

# reconfigure (safe to re-run)
lf traefik setup --email you@example.com

# dashboard at traefik.<main domain> behind a login; `off` removes it
lf traefik setup --dashboard traefik

# the dashboard on localhost through an SSH tunnel, no domain needed
lf traefik dashboard

# bind 80/443 on the host (--no-host-network switches back)
lf traefik setup --host-network

# turn HTTP/3 off (on by default)
lf traefik setup --no-http3

# no JSON access log, so no lf traffic (on by default)
lf traefik setup --no-access-log
```

landfall's Traefik is the container `traefik` from `/opt/landfall/traefik/docker-compose.yml`. Setup remembers image, network mode, HTTP/3, access log, e-mail, staging and dashboard per server, so re-running it keeps them. In `lf ui`: a server's settings, Traefik → Settings….

By default Docker publishes 80/443 to it. Apps work the same in both modes:

|                                       | ports published (default)                 | `--host-network` |
| ------------------------------------- | ----------------------------------------- | ---------------- |
| client IP in logs / `X-Forwarded-For` | real IPv4; IPv6 may show Docker's gateway | always real      |
| ufw                                   | Docker's NAT bypasses ufw for 80/443      | ufw applies      |

**HTTP/3** (QUIC): Traefik also listens on 443/udp; browsers switch after their first HTTP/2 request. Setup's firewall opens 443/udp only with HTTP/3 on. With `--host-network` and active ufw, `lf traefik setup` opens 80/tcp, 443/tcp and 443/udp.

**Unknown hosts.** Traefik only answers hosts it has a certificate for (`sniStrict`).

- A domain pointed at the server but served by no app fails the TLS handshake, as if nothing listened. There is no 404 and no Traefik certificate.
- Plain HTTP redirects to HTTPS and fails the same way.
- A new app's domain fails too until Let's Encrypt issues its certificate. That takes a few seconds.
- A Traefik of your own does this only after `lf traefik strict-tls on` (see [below](#refusing-unknown-hosts-on-your-own-traefik)).

```yuhwa
// how landfall's Traefik answers a request
direction: right
legend: .server Traefik | .app answered | .stop refused

.server [blue]
.app [green]
.stop [red, shape: pill]

http "http://host" [shape: pill]
https "https://host" [shape: pill]
traefik "Traefik :443" .server [sub: "sniStrict"]
app "The app" .app [sub: "host with a certificate"]
redirect "Redirect target" .app [sub: "redirects.yml"]
refused "TLS handshake fails" .stop [sub: "unknown host, no 404"]

http -> https: redirect
https -> traefik
traefik -> app: known host
traefik -> redirect: server redirect
traefik --> refused: no certificate
```

**Server redirects.** A host can redirect to any URL with no app behind it:

```sh
# old.example.com/a?b=1 → https://example.com/blog/a?b=1
lf redirect add old.example.com https://example.com/blog

# promo.<main domain>, always to that URL, 302
lf redirect add promo https://shop.example.com/sale --no-path --temporary

# the list, DNS- and HTTPS-checked (--json)
lf redirects

# asks first; lf undo brings it back
lf redirect rm old.example.com
```

- The redirects live in `/opt/landfall/traefik/dynamic/redirects.yml`, read by Traefik's file provider.
- They need landfall's own Traefik. With a Traefik you run, add them to its own configuration.
- Point DNS at the server for each host. Traefik gets a certificate for it like for any domain. `lf certs` lists it with an arrow to its target.
- Permanent redirects answer `301` for GET and HEAD and `308` for other methods. `--temporary` answers `302` and `307`.
- A host an app serves moves to the redirect after a prompt. An app that adds a redirect's host takes it over after a prompt.
- Every change is journaled. `lf undo` takes it back.
- To redirect an app's extra hosts to its own first domain, use `lf domains --redirect` (see [Apps](apps.md)).

**Your own config.** Certificates and Traefik config go in `/opt/landfall/traefik/dynamic/`; landfall rewrites only `landfall.yml` and `redirects.yml` there. If you edit `docker-compose.yml` by hand, `lf traefik setup` shows the diff and stops; `--force` overwrites.

**Traefik's dashboard.** `lf traefik dashboard` always uses an SSH tunnel.

- Traefik serves the dashboard on port 8080 to the server only (loopback and the `web` network's gateway). It is never published.
- A Traefik set up before this needs `lf traefik setup` once.
- With [tenants](tenants.md) on, Traefik runs on the host network, and every user on the server reaches port 8080. The tunnel then asks for a login.
  - The user is `admin`. The password is generated once and kept in `/opt/landfall/traefik/tunnel.password` (mode 600).
  - `lf traefik dashboard` prints the login on stderr. Tenants never see it.
  - `lf traefik setup` keeps the password. `lf tenant off` removes it.
- `--dashboard <domain>` also serves it on a domain behind a login.
- The password is generated and printed once. `--dashboard-password` sets your own, `--dashboard-user` the user (default `admin`).
- `--dashboard off` takes it off its domain and drops the login. The tunnel stays: it answers the server only, and `lf edge` reads Traefik through it.
- In `lf ui`: a server's Traefik page, Dashboard → **Remove from domain**.

With your own Traefik, `lf traefik dashboard` tunnels to the entrypoint of the router serving the dashboard on a domain, and sends that domain (TLS name and Host), so its login applies. Without such a router, `--port 8080` tunnels to its API port (api.insecure).

**Using a Traefik you already run.** If your own Traefik holds 80/443, landfall installs no second one:

```sh
lf traefik use -s vps                          # finds the container on :80/:443
lf traefik use proxy-traefik-1 -s vps          # or name it
```

- landfall reads network, HTTPS entrypoint and cert resolver from the container's flags. For a file-configured Traefik, pass `--network proxy --entrypoint websecure --resolver letsencrypt`.
- The choice is stored in `/opt/landfall/proxy.env`. landfall does not change that Traefik. The exceptions are `lf traefik access-log on|off` ([Monitoring](monitoring.md#traffic)) and `lf traefik strict-tls on|off` (below), when you run them.
- `lf traefik use` and `lf traefik status` connect to port 443 with a made-up hostname. If your Traefik answers with its self-signed default certificate, they warn: browsers show a certificate warning for every hostname no app serves.
- Your containers behind it (Compose projects with `traefik.http.routers.*.rule` labels) show in `lf ls` and the web UI as "not deployed by landfall", with domains and folder. landfall never touches them.
- Deploying one of their domains warns: Traefik would send visitors to only one.
- `lf adopt <project>` turns one into an app (see [Running without landfall](deploy.md#running-without-landfall)).

## Refusing unknown hosts on your own Traefik

Without `sniStrict`, your Traefik answers a hostname no app serves with its self-signed `TRAEFIK DEFAULT CERT`. With a wildcard DNS record, any typo then shows a certificate warning. `lf traefik strict-tls` turns `sniStrict` on, like landfall's own Traefik:

```sh
# what port 443 answers for an unknown hostname
lf traefik strict-tls -s vps

# refuse them; browsers say the app cannot be reached
lf traefik strict-tls on -s vps

# answer them with the default certificate again
lf traefik strict-tls off -s vps
```

- `on` writes `landfall-tls.yml` into the folder of Traefik's file provider (`--providers.file.directory`).
- Without a file provider, it first adds `--providers.file.directory=/etc/traefik/dynamic`, `--providers.file.watch=true` and the volume `./dynamic:/etc/traefik/dynamic:ro` to the compose file. It shows the diff, asks, and recreates the container.
- With a watched folder, Traefik reloads the file by itself. Without `--providers.file.watch`, landfall restarts the container.
- `off` removes only `landfall-tls.yml`. The file provider stays.
- landfall refuses when another file already sets `tls.options.default`, or when Traefik reads a config file (`--configfile`, a mounted `traefik.yml`). Set `sniStrict: true` there yourself.
- Every change is journaled. `lf undo` puts the files back.
- landfall's own Traefik always refuses unknown hosts. `on` changes nothing there.

## Certificates

Traefik gets a Let's Encrypt certificate for each domain. Let's Encrypt has to see that you control the domain. There are four ways:

| way | how Let's Encrypt checks | use it when |
|---|---|---|
| HTTP challenge (default) | asks the server on port 80 | one server per domain |
| DNS challenge | reads a TXT record Traefik sets through your DNS provider's API | several servers for one domain, or port 80 is closed |
| behind a load balancer | the balancer has the certificate and ends TLS | a cloud load balancer in front of the servers |
| an edge | one landfall server gets the certificate by HTTP challenge and balances to the others | your own balancer in front of a [group](edge.md) |

### DNS challenge

```sh
# Cloudflare: one API token that may edit DNS
printf %s "$CF_TOKEN" | lf traefik dns cloudflare --token-stdin -s vps
# Route 53, or any lego provider: KEY=value lines
printf '%s\n' "AWS_ACCESS_KEY_ID=…" "AWS_SECRET_ACCESS_KEY=…" "AWS_REGION=eu-central-1" | lf traefik dns route53 --token-stdin -s vps
# show the current way
lf traefik dns -s vps
# back to the HTTP challenge; deletes the credentials on the server
lf traefik dns off -s vps
```

- landfall knows the variables of `cloudflare`, `hetzner`, `digitalocean` and `route53`. Any other [lego provider](https://go-acme.github.io/lego/dns/) works by its name, with its variables as `KEY=value` lines.
- `hetzner` is the new Hetzner Console DNS API (`HETZNER_API_TOKEN`). It needs a recent Traefik; the default image `traefik:v3` has it. A pinned older image may know only the retired API.
- The token comes from `--token-stdin` or `$LANDFALL_SECRET_TOKEN`. `--token` works too, but shows in `ps`.
- landfall writes it to `/opt/landfall/traefik/dns.env` (mode 600) and nowhere else. The local config and the journal keep the variable names only.
- Run it on every server of a [group](multi-server.md). Each server then gets its own certificate, whichever one DNS points at.
- `lf undo` restores the previous credentials and Traefik's config. A token you replaced stays valid at the provider: revoke it there.
- The setting is remembered in the local config, like the other `lf traefik setup` settings. `lf traefik setup` from another machine falls back to the HTTP challenge. `dns.env` stays on the server.

### Login page plugin

`lf auth --form` loads one plugin into landfall's Traefik: the [login page](apps.md#login-page).

- Its source is in `/opt/landfall/traefik/plugins/`. Traefik reads it from there and downloads nothing.
- `lf traefik setup` keeps it.
- `lf undo` takes it out again. Undo the apps that use the page first.
- When Traefik does not accept the plugin, landfall puts the old configuration back.

### Behind a load balancer

```sh
# trust the balancer's addresses for X-Forwarded-For and X-Forwarded-Proto
lf traefik behind 10.0.0.0/16 -s vps
# the balancer sends the PROXY protocol (a TCP balancer)
lf traefik behind 10.0.0.2 --proxy-protocol -s vps
# show it, or trust no one again
lf traefik behind -s vps
lf traefik behind off -s vps
```

- Name the balancer's addresses: IPs or CIDR ranges. `0.0.0.0/0` is refused: every client could fake its address.
- With `--proxy-protocol`, a connection from these addresses must start with a PROXY header. Direct requests from them fail.
- A TCP balancer that passes 443 through needs nothing else: each server still gets its certificate, so use the DNS challenge there.
- A balancer that ends TLS itself sends plain HTTP. Mark the services with `tls: lb` in `x-landfall` ([Compose apps](compose.md#tls-at-a-load-balancer)). Their routers then answer on port 80 without a redirect, to these addresses only.
- `lf undo` reverts it.

**Removing Traefik.** `lf traefik rm` stops landfall's Traefik and removes its config. Apps stay, unreachable until `lf undo` or `lf traefik setup`. Certificates stay unless `--certs`. After `traefik use`, it only detaches apps from your Traefik, which keeps running.
