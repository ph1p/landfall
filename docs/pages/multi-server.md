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
- `lf deploy`, `lf history`, `lf undo` and the site commands work on the whole group. See [Change a group](#change-a-group).

## Deploy to a group

```sh
# deploy to every server in .landfall.json's servers
lf deploy
# or name the servers; .landfall.json then keeps them as its servers
lf deploy -s vps1,vps2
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
- `"on": "all"` runs `release` or `postdeploy` on every server. See [Hooks: On a group of servers](hooks.md#on-a-group-of-servers).
- If a server fails, the servers that already switched go back to the release they ran. The group never stays half deployed.
  `onfailure` gets `LANDFALL_FAILED_SERVER`, the server that failed.
- Hooks get `LANDFALL_SERVERS`, the group's servers as `vps1,vps2`.
- Values that `lf deploy` asks for (a missing env variable) are asked once and go to every server.
- The output ends with the run id. `lf undo <run id>` reverts the whole deploy on every server.
- The servers' clocks should agree. landfall warns when they differ by more than a minute.
- `lf ci init` gives the CI job a login on every server of the group. See [Git deploys](git.md).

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

`--git` and `--host` work on one server only. Pick it with `-s <server>` and `--partial`.

### Deploy to part of a group

A deploy to the group needs every server.
If one does not answer, nothing is deployed.

```sh
# deploy to the servers that answer; the others keep their release
lf deploy --partial
# deploy to vps2 only
lf deploy -s vps2 --partial
```

- Without `--partial`, both are refused. The servers would differ.
- `--partial` warns which servers it deploys to, and which one is the primary.
- `.landfall.json` keeps the whole group as its servers.
- The group drifts. `lf sync` brings it back.

When the primary does not answer, `--partial` makes the next server the primary for this deploy.
`lf sync` copies from the first server it is given.
It refuses to take a newer release back to the primary's older one, and names the order to use.

```sh
# deploy while vps1 is down: vps2 becomes the primary
lf deploy --partial
# once vps1 is back: copy vps2's release to vps1
lf sync -s vps2,vps1
```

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

## Change a group

The site commands run on every server of the group, one after the other.
Run them in the project folder, or name the servers with `-s a,b`.

```sh
# set a variable on every server
lf env blog API_URL=https://api.example.com
# three web containers on every server: six on two servers
lf scale blog web=3
# the previous release on every server
lf rollback blog
```

| how | commands |
|---|---|
| every server; a failure puts the others back | `env`, `secret`, `domains`, `auth`, `scale`, `weight`, `autoscale`, `rollback` |
| every server; a failure stops | `restart`, `stop`, `start`, `release rm`, `sites rm` |
| the primary only | `tunnel`, `open`, `eject`, `volumes`, `volume …` |
| refused | `adopt`, `autodeploy` |

- One command is one run on every server. `lf undo <run id>` reverts it on each one.
- When a server fails, the change goes back on the servers before it and on the failed one. The error names the servers not tried.
- `restart`, `stop`, `sites rm` and the others in that row cannot be put back. They stop at the failed server and name the servers already done.
- `lf autoscale blog` without rules reads every server: the rules, each server's count and the total.
- `--json` and `--pull` read the primary. Pass `-s <server>` to read another.
- Values read from stdin (`--dotenv -`, `--password-stdin`) are read once and go to every server.
- `-s <one server>` changes that server only. landfall warns that the group drifts.

## Sync a group

`lf sync` brings every server in line with the primary.
It copies what the primary runs. It does not deploy anything new.

```sh
# show what differs, ask, then copy it
lf sync blog
# the group as vps1,vps2; vps1 is the primary
lf sync blog -s vps1,vps2
```

- It copies the release (files and built images), `.env`, scale, weights and autoscale rules.
- A service the primary autoscales keeps each server's own count. The rule sets it there.
- A release a server lacks is fetched once from the primary and sent to it.
- The servers must share one platform when the release has built images.
- The site must be on every server. If it is not, run `lf deploy`.
- Adopted sites are refused.
- A server that runs a newer release than the primary is refused: sync would take that release back. Name that server first, as in `lf sync -s vps2,vps1`.
- `lf undo <run id>` reverts the sync on every server.

## Drift

`lf sites info` compares each server with the primary and warns about what differs:

- `release`: another release is live.
- `scale`: another number of containers per service.
- `missing`: the site is not on that server.
- `outside`: a server that left the group still runs the site, and serves its domains. `lf sites info` marks it `outside group`.

landfall knows a group's servers from `site.json` on each of them: a group deploy writes them there, with the servers that left.
`lf sites info` checks those servers too, if this machine knows them (`lf server ls`).
Remove the site there, or put the server back in `servers`:

```sh
# take blog off vps3, which left the group
lf sites rm blog -s vps3
```

The group's health is `ok` when every server answers, runs the site and matches the primary.
It is `drift` when they differ, and `down` when a server is unreachable or the site is not running there.

To fix drift, sync the group, or deploy to it again:

```sh
# copy what the primary runs to the others
lf sync
# bring every server to this folder's code
lf deploy
# or deploy only to vps2
lf deploy -s vps2 --partial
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
# the runs of every server; a run on several servers is marked as a group run
lf history
# revert the newest group run on every server
lf undo
# revert a group run by its id, the primary last
lf undo mih3k2x1ab12
# one server's run #4
lf undo 4 -s vps2
```

- A run number means nothing across servers. On a group, `lf undo` takes a run id, or none for the newest group run.
- `lf undo -s vps2` reverts on that server only. landfall warns that the group drifts.
- It checks every server before it changes one, then asks once.
- If a server fails, it stops and names the servers not reverted yet. Run the same `lf undo` again.

## In the web UI

- The sidebar lists each group under **Groups**, with a dot for its health: green ok, yellow drift, red down.
- A site row that belongs to a group shows a **group** badge. It opens the group.
- The group view shows each server's release, state and replicas, the drift, the domains and how they get certificates.
- **Deploy** in the group view runs `lf deploy -s <servers>` in the project's folder. Each server's row links to its history.
- A server's Traefik settings have a **Certificates** card: DNS challenge or load balancer.
  **Check each server** runs `lf check -s <servers> <site>`.
- **Restart** in the group view runs `lf restart -s <servers> <site>`.
- **Sync** shows when the group drifts. It runs `lf sync -s <servers> <site>`.
- A server that left the group but still runs the site shows with an **outside group** badge. Sync does not change it.
- On the map, a dotted line links the site's copies on the servers of the group. Selecting one lights the others.
- The web UI finds groups in the `.landfall.json` of the folder it started in and of the projects you deployed from.

## Limits

- A deploy pulls an image by its tag on each server. If the tag moves during the deploy, servers can run different images. Pin images by digest (`image@sha256:…`).
- Site commands change one server after the other. For a moment, the servers differ.
- `lf sync` does not revert the servers it already changed when one fails. It names them.
- Every server serves the domains. Your DNS or load balancer decides which server a visitor reaches.
- No groups for tenant logins.
- Volumes are not shared between servers.
