# Several servers

A site can run on more than one server.
landfall deploys it to every server of a group, reads the group as one, and undoes a group deploy on every server.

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
- `lf deploy`, `lf history` and `lf undo` work on the whole group.
- A command that works on one server (`lf scale`, `lf env`, `lf rollback`, …) asks you to pick one with `-s <server>`.

## Deploy to a group

```sh
# deploy to every server in .landfall.json's servers
lf deploy
# or name the servers; .landfall.json then keeps them as its servers
lf deploy -s vps1,vps2
# deploy to one server of the group only
lf deploy -s vps2
```

What happens, in order:

1. landfall checks that every server is set up, and locks the site on each of them.
2. It uploads the files and prepares the release on each server. The release id is the same on all of them.
3. It builds once: on your machine with `--build-local`, else on the primary.
   The images go from there to the other servers (`docker save`, `docker load` over ssh). The servers must share one platform, like `linux/amd64`.
4. It switches one server at a time, the primary first. Each one passes its health check before the next one starts.
5. When every server runs the release, the `postdeploy` hook runs once, on the primary.

- The `release` hook (migrations) runs once, on the primary, before its switch.
- `verify` runs on each server.
- If a server fails, the servers that already switched go back to the release they ran. The group never stays half deployed.
  `onfailure` gets `LANDFALL_FAILED_SERVER`, the server that failed.
- Hooks get `LANDFALL_SERVERS`, the group's servers as `vps1,vps2`.
- Values that `lf deploy` asks for (a missing env variable) are asked once and go to every server.
- The output ends with the run id. `lf undo <run id>` reverts the whole deploy on every server.
- The servers' clocks should agree. landfall warns when they differ by more than a minute.

### What a group deploy refuses

Each server keeps its own volumes. A site whose data lives on the server would get a different copy on each one.
So a group deploy refuses:

- a named volume, unless you mark it as fine to start empty on each server;
- a writable bind mount outside the release folder, like `/srv/uploads`.

Keep the data outside the servers (a database server, object storage).
A volume that only holds a cache can stay, marked `local`:

```yaml
volumes:
  cache:
    x-landfall:
      local: true
```

A group deploy also refuses domains that get certificates by HTTP challenge. See [Certificates](#certificates).

`--git` and `--host` work on one server only. Pick it with `-s <server>`.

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

To fix drift, deploy to the group again. Or deploy the same commit to the server that differs:

```sh
# bring every server to this commit
lf deploy
# or only vps2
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

## History and undo

Each server keeps its own journal and numbers its runs itself. A group deploy has one run id on every server.

```sh
# the runs of every server; a group deploy shows once, with its servers
lf history
# revert a group deploy on every server, the primary last
lf undo mih3k2x1ab12
# one server's run #4
lf undo 4 -s vps2
```

- `lf undo` on a group needs the run id. A run number means nothing across servers.
- It checks every server before it changes one, then asks once.
- If a server fails, it stops and names the servers not reverted yet. Run the same `lf undo` again.

## In the web UI

- The sidebar lists each group under **Groups**, with a dot for its health: green ok, yellow drift, red down.
- A site row that belongs to a group shows a **group** badge. It opens the group.
- The group view shows each server's release, state and replicas, the drift, the domains and how they get certificates.
- **Deploy** in the group view runs `lf deploy -s <servers>` in the project's folder. Each server's row links to its history.
- A server's Traefik settings have a **Certificates** card: DNS challenge or load balancer.
  **Check each server** runs `lf check -s <servers> <site>`.
- The web UI finds groups in the `.landfall.json` of the folder it started in and of the projects you deployed from.

## Limits

- A deploy pulls an image by its tag on each server. If the tag moves during the deploy, servers can run different images. Pin images by digest (`image@sha256:…`).
- `lf rollback`, `lf scale`, `lf env` and the other site commands work on one server at a time.
- Every server serves the domains. Your DNS or load balancer decides which server a visitor reaches.
- No groups for tenant logins.
- Volumes are not shared between servers.
