# Several servers

A site can run on more than one server.
This page grows with the feature. Today landfall reads a group: its state, its logs and its checks.
Deploying to every server at once comes next. Until then, deploy to each server with `-s <server>`.

Everything here is opt-in.
A `.landfall.json` without `servers` works exactly as before.

## When you need it

One server is enough for most sites.
Several servers keep a site up when one fails, and let you restart one server while the others serve.
They cost more: you run more servers, and state (databases, uploads, sessions) has to live somewhere they all reach.

## Words used here

| word | meaning |
|---|---|
| **group** | the servers a site runs on: `servers` in `.landfall.json`. The order counts. |
| **primary** | the first server of the group. The others are compared with it. Hooks that must run once will run there. |
| **drift** | the servers of a group differ: another release, another scale, or no site at all. |

## Name the servers

List the servers in `.landfall.json` instead of `server`:

```json
{
  "name": "blog",
  "servers": ["vps1", "vps2"],
  "domains": ["blog.example.com"]
}
```

- Each name must be a server landfall knows (`lf server add`).
- A name may appear once. `server` and `servers` together are refused.
- An environment can set its own `server` or `servers`. Either one replaces the project's.
- A command that works on one server (`lf deploy`, `lf scale`, `lf env`, …) asks you to pick one with `-s <server>`.

## Read a group

These commands read every server of the group at once.
Run them in the project folder, or name the servers with `-s a,b`.

```sh
# release, state and replicas on each server, and what differs
lf sites info blog
# the same as JSON (a GroupSiteView)
lf sites info blog -s vps1,vps2 --json
# the logs of every server, each line after its server's name
lf logs blog -n 50
# an HTTPS request to each server by its address, not by DNS
lf check blog
```

- A server that does not answer within 15 seconds shows as unreachable. The others are not held up.
- `-s <one server>` reads only that server, as before.
- `lf check` on a group sends each request to the server's own address (as `--resolve`). It exits 1 when one fails.
- A tenant login reads one server at a time. Group reads need each server's admin.

## Drift

`lf sites info` compares each server with the primary and warns about what differs:

- `release`: another release is live.
- `scale`: another number of containers per service.
- `missing`: the site is not on that server.

The group's health is `ok` when every server answers, runs the site and matches the primary.
It is `drift` when they differ, and `down` when a server is unreachable or the site is not running there.

To fix drift today, deploy the same commit to the server that differs:

```sh
# bring vps2 in line with the primary
lf deploy -s vps2
```

## Certificates

With the default HTTP challenge, Let's Encrypt asks the server DNS points at. The other servers never get a certificate.
Pick one of these on every server of the group:

```sh
# each server gets its certificates through your DNS provider's API
printf %s "$CF_TOKEN" | lf traefik dns cloudflare --token-stdin -s vps1
printf %s "$CF_TOKEN" | lf traefik dns cloudflare --token-stdin -s vps2
# or: a load balancer ends TLS and sends HTTP to the servers
lf traefik behind 10.0.0.0/16 -s vps1
lf traefik behind 10.0.0.0/16 -s vps2
```

- With a load balancer that ends TLS, mark the services `tls: lb` in `x-landfall` ([Compose sites](compose.md#tls-at-a-load-balancer)).
- `lf sites info` shows the group's `tls`: `dns` or `lb` when every server uses it, else `http`.
- See [Traefik: Certificates](traefik.md#certificates).

## In the web UI

- The sidebar lists each group under **Groups**, with a dot for its health: green ok, yellow drift, red down.
- A site row that belongs to a group shows a **group** badge. It opens the group.
- The group view shows each server's release, state and replicas, the drift, the domains and how they get certificates.
- A server's Traefik settings have a **Certificates** card: DNS challenge or load balancer.
  **Check each server** runs `lf check -s <servers> <site>`.
- The web UI finds groups in the `.landfall.json` of the folder it started in and of the projects you deployed from.

## Limits

- No deploy to the whole group yet. Deploy to each server with `-s`.
- Every server serves the domains. Your DNS or load balancer decides which server a visitor reaches.
- No groups for tenant logins.
- Volumes are not shared between servers.
