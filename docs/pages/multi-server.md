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
| **drift** | the servers of a group differ: another release, another scale, another `.env`, or no site at all. |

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
2. It uploads the files and prepares the release on the primary, and checks it there: the compose file, pins, volumes, domains, certificates.
   Only then does it upload to the other servers. The release id is the same on all of them.
3. It builds once: on your machine with `--build-local`, else on the primary.
   The images go from there to the other servers (`docker save`, `docker load` over ssh). The servers must share one platform, like `linux/amd64`.
   The primary pulls the other images. The release keeps the digest of each one. The other servers pull those digests, so a tag like `latest` cannot move in between.
   A rollback and `lf sync` use the same digests.
   No server switches before every server has the images.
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

- a named volume, unless you mark it as fine to start empty on each server, or its service runs on the primary only;
- a writable bind mount outside the release folder, like `/srv/uploads`.

`lf volume add` in a group's folder says so too. For an app, it refuses without `--local`.

Keep the data outside the servers (a database server, object storage).
A volume that only holds a cache can stay, marked `local`: each server keeps its own copy, starting empty.

```sh
lf volume add /app/cache --local        # an app: .landfall.json lists app-cache in localVolumes; also marks a volume it keeps already
lf volume add web:/cache --local        # compose.yaml: marks the volume as below
```

```yaml
volumes:
  cache:
    x-landfall:
      local: true
```

### Run a service on the primary only

A database can stay on one server of the group: pin it to the primary.
Its volume then lives on the primary, and the group deploy accepts it.

```yaml
services:
  db:
    image: postgres:17
    volumes: [pg:/var/lib/postgresql/data]
    x-landfall:
      server: primary
      expose: [5432]
```

- `server` is `primary`, or the primary's name. The primary is the first of `servers`.
- `expose` lists the ports the other servers reach it on. Without it, compose's `expose:` counts.
- The primary publishes these ports on its private address only. Set it with `lf server config <primary> --private-ip <ip>`.
- On the other servers the service runs no container. Services on its network reach it by its name, as on the primary.
- It runs once: no `deploy.replicas`, `lf scale` or autoscale above 1. It cannot be routed.
- `lf tunnel` and `lf volume` reach it on the primary.
- Its volumes stay on the server it ran on. A deploy with another primary asks first: the service starts there without its data. Without a terminal it refuses, and `-y` does not answer it.
- `lf sites info` lists it under its server.
- Only the private network should reach these ports. Keep them closed in your cloud firewall.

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
- Without `.landfall.json`, `lf deploy -s vps2` deploys to vps2 and takes it out of the group. landfall warns first. `--partial` keeps it in.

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
| every server at once, a block per server | `ls`, `stats`, `disk`, `traffic`, `certs` |
| the primary only | `tunnel`, `open`, `eject`, `volumes`, `volume …` |
| refused | `adopt`, `autodeploy` |

- One command is one run on every server. `lf undo <run id>` reverts it on each one.
- When a server fails, the change goes back on the servers before it and on the failed one. The error names the servers not tried.
- `restart`, `stop`, `sites rm` and the others in that row leave the servers before a failed one as they are. They stop at the failed server and name the servers already done.
- `sites rm`, `release rm` and `domains` ask once before they remove something. Every server is read first, and nothing changes until you answer. A server with nothing to remove is not asked.
- `lf autoscale blog` without rules reads every server: the rules, each server's count and the total.
- `ls`, `stats`, `disk`, `traffic` and `certs`: a server that does not answer gets its error in its block. The others still show, and the command exits 1.
- `--json`, `--pull` and `lf stats --watch` read the primary. Pass `-s <server>` to read another.
- Values read from stdin (`--dotenv -`, `--password-stdin`) are read once and go to every server.
- `-s <one server>` changes that server only. landfall warns that the group drifts.
- Without the project's `.landfall.json`, a change on one server reads the server's `site.json`. If the site runs on several servers, landfall warns and names them.
- Server commands (`firewall`, `users`, `keys`, `traefik`, `harden`, `update` and the like) work on one server. In a group's folder, they ask for it: pass `-s <server>`.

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
- A server without the site is skipped with a warning. Run `lf deploy` to put the site there. A first deploy claims its domains and volumes; a copy does not.
- When only such servers differ, sync fails.
- Adopted sites are refused.
- A server that runs a newer release than the primary is refused: sync would take that release back. Name that server first, as in `lf sync -s vps2,vps1`.
- `lf undo <run id>` reverts the sync on every server.
- It copies and switches under the primary's deploy lock. A group deploy started meanwhile is refused.
- When the site changed on the primary after sync read it, sync stops. Run it again.

## Drift

`lf sites info` compares each server with the primary and warns about what differs:

- `release`: another release is live.
- `scale`: another number of containers per service.
- `missing`: the site is not on that server.
- `outside`: a server that left the group still runs the site, and serves its domains. `lf sites info` marks it `outside group`.
- `edge`: the [edge](#an-edge-in-front) does not send requests to a server of the group, or sends them to one outside it. `lf edge add` again fixes it.

landfall knows a group's servers from `site.json` on each of them: a group deploy writes them there, with the servers that left.
`lf sites info` checks those servers too, if this machine knows them (`lf server ls`).
Remove the site there, or put the server back in `servers`:

```sh
# take blog off vps3, which left the group
lf sites rm blog -s vps3
```

The group's health is `ok` when every server answers, runs the site and matches the primary.
It is `drift` when they differ, and `down` when a server is unreachable or the site is not running there.
landfall compares `.env` by checksum; it never reads the values into the view.
A `.env` your login cannot read is not compared.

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
A group deploy refuses that. An [edge](#an-edge-in-front) holds the certificates for the whole group.
Without an edge, pick one of these on every server of the group:

```sh
# each server gets its certificates through your DNS provider's API
printf %s "$CF_TOKEN" | lf traefik dns cloudflare --token-stdin -s vps1
printf %s "$CF_TOKEN" | lf traefik dns cloudflare --token-stdin -s vps2
# or: a load balancer ends TLS and sends HTTP to the servers
lf traefik behind 10.0.0.0/16 -s vps1
lf traefik behind 10.0.0.0/16 -s vps2
```

- With a load balancer that ends TLS, mark the services `tls: lb` in `x-landfall` ([Compose sites](compose.md#tls-at-a-load-balancer)).
  Behind a load balancer, a routed service without `tls: lb` still gets its own certificate, so the deploy refuses it too.
- `lf sites info` shows the group's `tls`: `dns` or `lb` when every server uses it, else `http`.
- See [Traefik: Certificates](traefik.md#certificates).

## A private network

The servers of a group, and an edge, talk over a private network.
Your provider may have one. If not, `lf network` makes one with WireGuard.

```sh
# join edge1, vps1 and vps2 in a private network called lan
lf network add lan edge1 vps1 vps2
# add vps3 later
lf network add lan vps3
# each server's address, its peers and when they last talked
lf network lan
# take vps3 out again; lf network rm lan removes the whole network
lf network rm lan vps3
```

- Each server gets an address from `10.77.0.0/24`, or the next free range. `--subnet` and `--port` choose them for a new network.
- A server without a private address gets its network address as its private address. An edge and pinned services use it.
- Each server makes its own key. The private key never leaves the server; only public keys pass through your computer.
- The servers send UDP to each other on port 51820, or the network's port. landfall opens it in ufw.
  Open it in a cloud firewall in front of the servers yourself.
- The others are reached at the address ssh uses for them. A server behind NAT or a jump host needs that address to reach it.
- It needs systemd. It installs `wireguard-tools` and runs `wg-quick@lf-<name>`, so the network comes back after a reboot.
- A peer whose handshake is missing or older than a few minutes does not get packets: check the firewall in front.
- `lf undo` takes a server's part back on that server. Your local list of networks stays as it was.
- `lf network add` with no new server writes the network to all its servers again. That restarts WireGuard there. It brings back a network that `lf undo` or a reinstall took off.

## An edge in front

An edge is one more landfall server in front of the group.
Its Traefik holds the site's domains, gets their certificates and sends each request to a server of the group.
DNS points at the edge only.

The edge reaches the servers over a private network (see [A private network](#a-private-network)).
Each server's Traefik trusts the edge and gets plain HTTP from it.

`lf setup` finds the private address of a new server and remembers it.
It takes the default route's address when that is private, like on a LAN.
Otherwise it takes a private address on another interface.
That is where Hetzner and DigitalOcean put their private networks.
Setup does not change the address of a server landfall knows already.
Set or change it by hand where setup found none or the wrong one.

```sh
# each server's address in the private network
lf server config edge1 --private-ip 10.0.0.1
lf server config vps1 --private-ip 10.0.0.2
lf server config vps2 --private-ip 10.0.0.3
# the servers of the group trust the edge
lf traefik behind 10.0.0.1 -s vps1
lf traefik behind 10.0.0.1 -s vps2
# put edge1 in front of blog's group
lf edge add edge1 blog
```

The site's main service must serve plain HTTP behind the edge. Mark it in `compose.yaml` and deploy:

```yaml
services:
  web:
    x-landfall:
      tls: lb
      healthcheck: { path: /up }
```

- The edge sends plain HTTP to port 80 of each server's private address. The servers answer it there only to the edge: any other address gets 403.
- `lf edge add` refuses a server without a private address, a server that does not trust the edge, and a service without `tls: lb`.
- The edge sends plain HTTP. A public address in `--private-ip` needs `--public` and a yes in a terminal.
- `lf edge add` warns for each domain that does not point at the edge yet. The edge gets the certificates.
- In the project folder, `.landfall.json` keeps the edge as `edge`.
- The edge checks each server with the main service's `healthcheck`, every 5s unless it sets an `interval`. A server that fails it gets no requests. Without one, landfall warns.
- Traefik keeps no time of the last check. `lf edge` shows whether each server is up now and how often it is checked.
- A sticky service stays sticky: the edge sets its own cookie, `<name>-edge`.
- Run `lf edge add` again after a change of domains or health check, or to add a server. Weights and servers you turned off stay.
- The edge's file is `/opt/landfall/traefik/dynamic/edge-<site>.yml`. Its first line holds the state as JSON.

```sh
# each server's weight, state and health
lf edge blog
# the same, with what each server answered in the last hour: requests, 4xx, 5xx
lf edge blog --stats --since 1h
# take vps2 out, send twice the requests to vps1
lf edge blog vps2=off vps1=2
# put vps2 back
lf edge blog vps2=on
# take the edge away
lf edge rm blog
```

- Turning off the last server that is on needs `--force`. The site would answer 503.
- After `lf edge rm`, the servers still serve the site to the edge only. Remove `x-landfall.tls: lb`, deploy, then point DNS at the servers.
- `lf undo` reverts each change.
- The edge's access log names the server that answered each request. `lf traffic -s <edge> --json` lists them per host as `upstreams`. The web UI's Edge card shows each server's requests per minute, averaged over the Traffic range, and its 4xx and 5xx.

### Deploys behind an edge

A group deploy takes each server out of the edge before it switches.
It waits for the server's open requests, then switches it.
The wait is 5 seconds. `drain` on the main service sets it, from 0 to 300 seconds:

```yaml
x-landfall:
  port: 3000
  tls: lb
  drain: 30
```

After the switch, the server goes back in, with the domains and health check of the new release.

- A server stays in when it is the only one the edge sends requests to.
- If the deploy fails, the edge goes back to what it was, like the servers.
- The edge's changes are part of the deploy's run: `lf undo <run id> -s edge1` reverts them.
- Without the edge in `.landfall.json`, or without its file on the edge, every server switches while it gets requests.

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

- `lf history` shows a server that does not answer as `vps2: ?`, and the runs of the others. With `--json`, that server has an `error`.
- A run number means nothing across servers. On a group, `lf undo` takes a run id, or none for the newest group run.
- `lf undo -s vps2` reverts on that server only. landfall warns that the group drifts.
- It checks every server before it changes one, then asks once.
- If a server fails, it stops and names the servers not reverted yet. Run the same `lf undo` again.

## In the web UI

- The sidebar lists each group under **Groups**, with a dot for its health: green ok, yellow drift, red down.
- A site row that belongs to a group shows a **group** badge. It opens the group.
- The group view shows each server's release, state and replicas, the drift, the domains and how they get certificates.
- The **Deploy** dialog picks one server or several. The first one picked is the primary. Several run `lf deploy -s <servers>`.
  A group project starts with its servers picked. One of them alone runs `lf deploy --partial`.
  Before the start, the dialog says what the deploy would refuse: a server without a DNS challenge or load balancer
  (with a link to its Traefik certificates), volumes without `x-landfall: { local: true }`, and autodeploy.
- A group project's **Pipeline** shows the group as an environment's target, with a **group** badge that opens the group.
  **Deploy** and **Promote** run on every server of the group. **Auto-deploy** is off for a group: deploy from CI instead (`lf ci init`).
- **Deploy** in the group view runs `lf deploy -s <servers>` in the project's folder. Each server's row links to its history.
  While it runs, the output shows each server's phase: waiting, switching, switched, failed or put back.
- A server's Traefik settings have a **Certificates** card: DNS challenge or load balancer.
  **Check each server** runs `lf check -s <servers> <site>`.
- **Restart** in the group view runs `lf restart -s <servers> <site>`.
- **More** in the group view has **Logs**: `lf logs -s <servers> <site> -f`, each line after its server.
  It also has **Roll back**, **Stop** and **Start**. Each runs on every server, with `-s <servers>`.
- On a server's own page, a change to a group site asks where it goes: every server of the group, or only this one.
  Every server is the default. Stop and Delete are the exception: they start on only this one, since they take the site away.
  Only this one leaves the servers different, and the group shows the drift.
  This holds for Edit, Roll back, Stop, Start, Restart, Scale, Traffic split and Delete.
- **Sync** shows when the group drifts. It runs `lf sync -s <servers> <site>`.
- A server that left the group but still runs the site shows with an **outside group** badge. Sync does not change it.
- With an edge in .landfall.json, the group view shows an **Edge** card: each server's address, weight, requests per minute, 4xx, 5xx, state and health.
  **On**, **Off** and **Weight** run `lf edge <site> <server>=on|off|<weight> --edge <edge>`.
- The group view has a **Group runs** card: the runs that went to several of its servers, with each server's entry.
  **Undo** runs `lf undo <run id> -s <servers>`.
- The group view has a **Load** card: each server's CPU and memory, and the site's containers there, with their sum.
- The group view has a **Traffic** card: the site's requests, errors, median, p95 and bytes on each server, and for all of them.
  With an edge, a first row shows what visitors sent, from the edge's access log.
- With `lf autoscale` rules, the group view has an **Autoscale** card: each service's range, its count on each server and the total.
- A server's Traffic tab for a group site links to the **whole group**. Its Stats tab links each group site's containers to the group.
- A server's Settings have a **Private networks** card: its address in each network and when each peer last talked.
  **Add** runs `lf network add <network> <server> [<other>]`; **Take out** runs `lf network rm <network> <server>`.
- A server's private address is in its Settings, next to **private address**. Change runs `lf server config <server> --private-ip <ip>`.
- On the map, a dotted line links the site's copies on the servers of the group. Selecting one lights the others.
- On the map, the edge's Traefik links to each copy it sends requests to. A server turned off there has a grey line.
- On the map, a dashed line links the copies on the other servers to a service that runs on the primary only.
- The web UI finds groups in the `.landfall.json` of the folder it started in and of the projects you deployed from.

## Limits

- Site commands change one server after the other. For a moment, the servers differ.
- `lf sync` does not revert the servers it already changed when one fails. It names them.
- Without an edge, every server serves the domains. Your DNS or load balancer decides which server a visitor reaches.
- The edge is one server. If it fails, the site is down: it is the single point of failure in front of the group.
- No groups for tenant logins.
- Volumes are not shared between servers.
