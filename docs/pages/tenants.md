# Tenants

Share one server between several people, each with their own apps, Docker and certificates.

A tenant is a Linux user on your server. It gets:

- its own rootless Docker, which runs as that user;
- its own folder, `/opt/landfall/tenants/<user>`, for its apps, Traefik and Docker data;
- its own Traefik, which gets the Let's Encrypt certificates for its domains;
- the domains you give it, and no others.

A tenant uses `lf` like you do: `lf server add`, `lf deploy`, `lf logs`. It cannot see other tenants' apps,
containers or files, and it has no root. Tenants are off until you add the first one.

Use tenants for people you trust a little: a client, a colleague, a side project. A tenant with a shell can still see
some things about the server and its neighbours (see [Security model](#security-model)).

## How it works

```yuhwa
direction: down
legend: .yours yours | .tenant the tenant's | --> still encrypted

.yours [blue]
.tenant [purple]

ports "Internet :80, :443" [shape: pill]
central "Central Traefik" .yours [sub: "yours, host network"]
yourapps "Your apps" .yours
tenantTraefik "Tenant's Traefik" .tenant [sub: "127.0.0.1:<port>, rootless Docker"]
tenantapps "Tenant's apps" .tenant

ports -> central
central -> yourapps
central -> tenantTraefik: TLS passthrough [dashed]
tenantTraefik -> tenantapps
```

- Your Traefik keeps 80 and 443. It runs on the host network once tenants are on.
- For each tenant it has a TCP route that matches the tenant's domains by name (SNI).
- It passes those connections on still encrypted, so it never sees the tenant's traffic or keys.
- The tenant's Traefik listens on `127.0.0.1` only, on a port from 20000–20999.
- It gets certificates with the TLS-ALPN-01 challenge over 443, so it needs no port 80.
- It learns the client's real address through PROXY protocol, so access logs and `lf traffic` show real IPs.
- `*.example.com` covers every name one level below `example.com`, such as `blog.example.com`.
  It does not cover `example.com` itself, nor `a.b.example.com`. Give both if the tenant needs both.

## Requirements

`lf tenant add` checks these before it changes anything, and names what is missing:

- systemd and cgroup v2.
- `runuser` and `flock` (util-linux).
- apt or dnf. Other package managers are refused.
- Docker from `download.docker.com` (`docker-ce`). Docker from the distribution (`docker.io`, `moby-engine`) has no
  rootless extras and is refused.
- landfall's own Traefik, running. A server that uses `lf traefik use` cannot have tenants.
- Its compose file as `lf traefik setup` writes it from your machine's settings. Run `lf traefik setup` first
  if it was edited by hand or set up from another machine; the first `lf tenant add` shows the difference.
- A firewall: ufw active, or a provider firewall you vouch for with `--provider-firewall`.

The firewall matters because a tenant can open ports of its own. Without one, they would be reachable from anywhere.

```sh
lf firewall enable -s vps    # turn ufw on first
```

systemd does three jobs here:

- It runs each tenant's own Docker as a user service (`systemctl --user`), kept running by `loginctl enable-linger`.
- It holds the tenant's limits: memory, CPU and processes are set on its slice, `user-<uid>.slice`.
- It starts the tenant's Docker at boot, and `lf tenant stop` / `lf tenant start` go through it.

A server without systemd cannot have tenants, for example an Alpine server with OpenRC.
`lf tenant add` refuses it before it changes anything:

```
error: vps cannot have tenants: it runs OpenRC, and tenants need systemd. …
```

## Add a tenant (admin)

```sh
# create the tenant
lf tenant add anna -s vps --key ~/anna.pub --domain anna.dev --domain '*.anna.dev'
lf tenant add bob -s vps --key "ssh-ed25519 AAAA… bob@laptop" --domain bob.example.com --memory 2G --cpu 200%

# no ufw: the provider's firewall keeps ports closed
lf tenant add carl -s box --key ~/carl.pub --domain carl.dev --provider-firewall
```

- `--key` is a public key line or a `.pub` file. It is the tenant's only way in: the user has no password.
- `--domain` repeats. A tenant needs at least one. Tenants' domains cannot overlap. A domain one of your apps
  uses cannot go to a tenant.
- A wildcard can cover your own apps. `--domain '*.x.dev'` works while your app uses `sub.x.dev`: the tenant's
  route leaves `sub.x.dev` out, so your app keeps it. See [Share a wildcard](#share-a-wildcard).
- `--port` picks the tenant Traefik's local port. The default is the first free one from 20000–20999.
- `--memory`, `--cpu` and `--tasks` set limits (see [Limits](#limits)).
- The name is lowercase letters, digits, `_` and `-`, up to 31 characters. `root` and `state` are taken.
- An existing user, or one in the `docker` group, is refused.

Then point the tenant's domains at the server (an `A`/`AAAA` record, or a wildcard record for `*.anna.dev`), and send
the tenant its invite.

### Invite the tenant

```sh
# what to send anna
lf tenant invite anna -s vps

# straight to the clipboard (macOS)
lf tenant invite anna -s vps | pbcopy

# a name instead of the address in your ssh config
lf tenant invite anna -s vps --host vps.example.com
```

The invite is plain text, in five steps:

1. Install lf.
2. Add the server: an `lf server add` line, or a `~/.ssh/config` block with `Host`, `HostName`, `Port`, `User` and
   `IdentityFile`.
3. Start its own Traefik with `lf traefik setup`.
4. The DNS records for each of its domains.
5. A first `lf deploy`, under its wildcard domain if it has one.

It also names the tenant's open ports and whether cron is off. The key path in it is a guess
(`~/.ssh/id_ed25519`): the tenant uses the private half of the key given with `--key`.

### What the first tenant changes

The first `lf tenant add` on a server prepares it. It shows this and asks first. `-y` does not answer that question: without a terminal, pass `--force`.

1. Records the server's state before tenants in `/opt/landfall/tenants/state.json` (root only).
2. Installs the packages rootless Docker needs: `docker-ce-rootless-extras` and `slirp4netns`, plus `uidmap` and
   `dbus-user-session` on apt, or `shadow-utils` on dnf.
3. Where AppArmor restricts user namespaces (Ubuntu 24.04 and later), writes `/etc/apparmor.d/landfall-rootlesskit`.
   Ubuntu 25.04 and later ship a profile for rootlesskit: then landfall writes none.
4. Writes `/etc/systemd/system/user@.service.d/landfall-delegate.conf`, so limits per user work.
5. Closes `/opt/landfall` to other users: they may enter it, but only `tenants/` is open to them.
   While tenants are on, every landfall command closes again what was added or opened there since, `lf setup` included.
6. With ufw, allows 80/tcp, 443/tcp and 443/udp explicitly.
7. Writes your Traefik's compose file for the host network and recreates it. **Your apps are offline for a few seconds.**
   The old compose file is kept as `/opt/landfall/tenants/traefik-compose.before.yml`.
   Traefik's dashboard tunnel on `127.0.0.1:8080` now asks for a login, because every user on the server reaches it.
   The password is in `/opt/landfall/traefik/tunnel.password` (mode 600). `lf traefik dashboard` prints it.
   This also happens when your Traefik is already on the host network.

Every tenant after that only creates its own user, Docker and route. Your apps are not touched.

`state.json` notes each step as it is done. If the first `lf tenant add` stops halfway, the next one refuses.
Run `lf tenant off` to take back what was changed, then add the tenant again.

### What each tenant gets

- A user with a home (0700), bash, no password, and entries in `/etc/subuid` and `/etc/subgid`.
- Its key in `~/.ssh/authorized_keys`.
- Lingering, so its Docker keeps running when it logs out.
- Rootless Docker, the Docker context `rootless` and the `web` network. Its data lives in
  `/opt/landfall/tenants/<user>/docker`.
- `/opt/landfall/tenants/<user>.json`: its port, domains and limits. The tenant can read it, not change it.
- `/opt/landfall/traefik/dynamic/tenant-<user>.yml`: its route in your Traefik.

## Use the server (tenant)

The tenant works from its own computer, with its own key:

```sh
# register the server; landfall sees it is a tenant
lf server add vps --host 203.0.113.7 -u anna -i ~/.ssh/anna

# start your own Traefik
lf traefik setup -s vps

# optional: apps default to <app>.anna.dev
lf server domain vps anna.dev

# deploy as usual
lf deploy -s vps -d blog.anna.dev
```

Without a main domain, apps default to a name under the tenant's first `*.` domain.

`lf server add` reads the tenant file over ssh and says so:

```
anna is a tenant on vps: apps go to /opt/landfall/tenants/anna
```

From then on, every command on that server works inside the tenant:

- Apps, releases, volumes and backups live under `/opt/landfall/tenants/anna`.
- The tenant's domains are read from the server on each deploy. When you change them, the tenant needs no new `lf server add`.
- Docker commands go to the tenant's own rootless Docker.
- `lf traefik setup` sets up the tenant's Traefik on its local port. It has no port 80, no HTTP/3 and no dashboard domain.
- An app may use only the tenant's domains. Others fail with `… not among your domains on vps (…); ask its admin to add it`.
- `lf tunnel` works. It relays through a small `alpine/socat` container, since rootless Docker's addresses are not
  reachable from the host.
- `lf history` and `lf undo` show and revert the tenant's own runs.

### What a tenant can run

Apps and deploys (`deploy`, `ls`, `apps`, `logs`, `env`, `secret`, `restart`, `stop`, `start`, `rollback`, `release rm`,
`adopt`, `promote`, `refs`, `git track`, `git key`, `autodeploy`), volumes and backups, `tunnel`, `scale`, `weight`,
`domains`, `auth`, `redirects`, `registry`, `check`, `stats`, `disk`, `traffic`, `certs`, `prune`, the `traefik`
commands for its own Traefik (`status`, `logs`, `setup`, `restart`, `access-log`, `strict-tls`, `dashboard`),
`history`, `undo`, the local commands (`server add`/`list`/`config`/`use`/`rm`, `ssh`, `init`, `eject`, `keygen`,
`config`, `ui`, `plugins`) and plugin commands marked for tenants.
Of the built-in plugins, `analytics` and `trivy` work for tenants, and `exposure` runs locally anyway. `fail2ban` does not.

Everything else is for the admin, and fails before it reaches the server:

```
error: lf firewall is for the admin of vps; anna is a tenant there
```

That covers `setup`, `harden`, `security`, `firewall`, `users`, `keys`, `system`, `services`, `swap`, `hostname`,
`timezone`, `log-limit`, `updates`, `update`, `scan`, `reboot`, `server uninstall`, `server upgrade`, `traefik use`,
`traefik rm`, `ci` and every `tenant` command. A tenant's `lf prune` cleans only its own Docker: `--logs` empties its
container logs and leaves the system journal to the admin.

## Manage tenants (admin)

```sh
# every tenant, its state, apps, use and limits
lf tenant ls -s vps

# add disk use per tenant (slower: du over its files)
lf tenant ls -s vps --sizes

# the same as JSON
lf tenant ls -s vps --json

# give a domain
lf tenant domains anna -s vps --add shop.anna.dev

# take one back
lf tenant domains anna -s vps --rm old.anna.dev

# change limits; none removes one
lf tenant limits anna -s vps --memory 4G --cpu none

# open a public port for anna's containers
lf tenant rights anna -s vps --open 25565/tcp

# no crontab for anna
lf tenant rights anna -s vps --no-cron

# what anna may do
lf tenant rights anna -s vps

# stop its Docker: its apps go offline (asks first)
lf tenant stop anna -s vps

# start it again
lf tenant start anna -s vps
```

- `domains` refuses to remove the last domain, and refuses a domain that overlaps another tenant's.
  To hand one of a tenant's domains to your own app, take it back first. Until then, `lf deploy` says
  `… belongs to tenant anna; lf tenant domains anna --rm hands it back`.
- Your Traefik's route for the tenant changes at once. The tenant's `lf` reads the new list on its next deploy,
  domain change or `lf traefik setup`.
- `stop` and `start` refuse a removed tenant.

### Share a wildcard

You can hand a tenant a wildcard of your own main domain and keep your apps under it.

```sh
# anna gets every subdomain of example.com, except the ones your apps use
lf tenant domains anna -s vps --add '*.example.com'
```

- The tenant's route leaves out each host your apps serve under the wildcard. `lf tenant ls --json` lists them as
  `except`.
- When you later deploy an app under the wildcard, `lf deploy` asks first: `… is under a wildcard of tenant anna`.
  Yes takes the host out of the tenant's route, so your app gets it. An app of the tenant on that host goes offline.
- This needs root on the server, like every tenant command.
- The tenant cannot deploy on a host you keep. `lf deploy` says `… serves an app of the admin of vps; pick another name`.
- In the web UI, the Domains dialog has a button for each of your main domains and its wildcard.

### Limits

Limits apply to everything the tenant runs, through its systemd slice (`user-<uid>.slice`):

| option | sets | example |
|---|---|---|
| `--memory` | `MemoryMax` | `2G` |
| `--cpu` | `CPUQuota`; 100% is one core | `200%` |
| `--tasks` | `TasksMax`: processes and threads | `2000` |

They take effect at once. `none` removes a limit. There are no disk quotas.
A limit in `/opt/landfall/tenants/<user>.json` that has none of these forms is ignored.

### Rights

Rights are what a tenant may do beyond its domains and limits. By default it may use cron and has no public port.

| option | does | enforced by |
|---|---|---|
| `--no-cron` / `--cron` | takes away or gives back the tenant's crontab | `/etc/cron.deny` |
| `--open 25565/tcp` | opens a public port for the tenant's containers (repeats) | ufw |
| `--close 25565/tcp` | closes it again (repeats) | ufw |

```sh
# a game server
lf tenant rights anna -s vps --open 25565/tcp --open 25565/udp

# take one back
lf tenant rights anna -s vps --close 25565/udp

# {"cron": true, "ports": ["25565/tcp"]}
lf tenant rights anna -s vps --json
```

- A port is a number from 1024 to 65535 with `/tcp` or `/udp`. Rootless Docker cannot publish ports below 1024.
  20000–20999 are the local ports of the tenants' Traefiks and are refused.
- A port belongs to one tenant at a time. A port ufw already allows for something else is refused.
- The tenant publishes it on all addresses: `0.0.0.0:25565:25565` in its compose file. Without an address, landfall
  publishes on `127.0.0.1`.
- Without ufw, `--open` only records the right. Open the port in the provider's firewall too; the command warns.
- `--no-cron` keeps the tenant's crontab aside and adds the user to `/etc/cron.deny`. `--cron` brings both back.
  Without cron, the tenant cannot turn on `lf autodeploy` or scheduled volume backups.
- Cron off is a policy, not a sandbox. A tenant with a shell can still start systemd user timers.
- `lf tenant rm` keeps the ports open, so `restore` brings the tenant back as it was. `--purge` closes them.
- Every change is undoable.

There is no right for mail or for a shell. The server cannot take a shell away from a user who deploys with ssh, and
outgoing mail is a network question: block port 25 at the provider if you need to.

## Remove a tenant

```sh
# deactivate: logins, Docker and routes stop; data stays
lf tenant rm anna -s vps

# bring it back as it was
lf tenant restore anna -s vps

# delete the user and all its data (type the name)
lf tenant rm anna -s vps --purge
```

`lf tenant rm` without `--purge`:

- moves its route aside, so your Traefik stops sending it traffic;
- stops and disables its Docker and turns off lingering;
- locks the user, moves `authorized_keys` and `authorized_keys2` aside and ends its sessions;
- expires the account (`usermod -e 1`), so no login works, wherever sshd reads keys from.
  The expiry it had is kept in `/opt/landfall/tenants/<user>.expire.disabled`;
- saves and clears its crontab (`/opt/landfall/tenants/<user>.crontab.disabled`);
- closes the ports it may open (`lf tenant rights --open`) in ufw;
- keeps its user, files, port and domains, so no one else can take them.

`lf tenant restore` reverses each step. `lf undo` does the same.

`--purge` works on an active or a removed tenant. It uninstalls its rootless Docker and deletes the user, its home,
`/opt/landfall/tenants/<user>`, its limits and its `subuid`/`subgid` entries. **It cannot be undone.** It asks you to
type the name; `-y` skips that.

## Turn tenants off

```sh
# undo what the first tenant changed
lf tenant off -s vps

# deactivate the remaining tenants first
lf tenant off -s vps --rm-tenants

# also remove the packages it installed
lf tenant off -s vps --remove-packages

# delete everything tenants left on the server
lf tenant off -s vps --purge
```

`tenant off` reverses the first tenant's changes from `state.json`, newest first: the ufw rules it added, your
Traefik's network (a short outage again), the dashboard tunnel's password, the modes under `/opt/landfall`, the AppArmor profile and the systemd
drop-in. It keeps the packages unless you pass `--remove-packages`.

- It refuses while tenants are active: `lf tenant rm` them first, or pass `--rm-tenants`.
- Removed tenants keep their users and data. Purge them to delete those.
- `lf undo` turns tenants back on. Removed packages stay removed.
- It names what is left on the server: removed tenants with their users and data, the packages and
  `/opt/landfall/tenants/state.json.off`, which `lf undo` needs.
- Packages are removed only when no other package needs them. Otherwise they stay, and it says so.

`--purge` leaves nothing of tenants on the server. It cannot be undone. It asks you to type the server name; `-y` answers that.

- It deletes every tenant, active or removed, as `lf tenant rm <user> --purge` does.
- It reverses the first tenant's changes, as above, and removes the packages.
- It deletes `/opt/landfall/tenants` with `state.json.off`.
- It works after a plain `lf tenant off` too, and then deletes only what was left.

## Interactions with other commands

While tenants are on:

- `lf traefik setup` keeps your Traefik on the host network and the password on its dashboard tunnel. `--no-host-network` fails until `lf tenant off`.
- `lf setup` does the same.
- Servers that got tenants before the tunnel had a password need `lf traefik setup` once. Until then, tenants can read
  Traefik's API on `127.0.0.1:8080`, with every router and domain.
- `lf traefik use` fails: tenants need landfall's Traefik.
- `lf firewall disable` fails, because the tenants' ports would be open to everyone. `--force` turns it off all the same.
- `lf server uninstall` fails. Run `lf tenant off --purge` first.
- `lf users` marks tenants. `lf users rm` refuses one: `lf tenant rm <user> --purge` removes it.
- The web UI's Users tab marks tenant users and does not offer to take them over.

## Security model

What keeps tenants apart:

- Each tenant's Docker runs as its own user, without root. A container that breaks out is that user, not root.
- Homes and tenant folders are 0700. `/opt/landfall` is closed to other users, except `tenants/` (0751), where they
  can read only their own `<user>.json`.
- `state.json` is root's (0600).
- Containers publish ports on `127.0.0.1` unless the compose file names another address.
- The firewall keeps every other port closed from outside, except the ports you open with `lf tenant rights`.
- A tenant has no sudo. Root work fails with `error: this needs root; ask the admin of vps`.
- Each tenant's routes cover only its own domains. Its Traefik never sees another tenant's TLS keys.
- Your Traefik's API and dashboard on `127.0.0.1:8080` ask for a password that only root and your deploy login can read.
- Every tenant change on the server holds one lock, and writes only over the state it read. A concurrent change fails
  with `changed meanwhile; run the command again`.

What does not:

- A tenant with a shell can connect to another tenant's Traefik on `127.0.0.1:<port>`. It cannot read that traffic,
  but it can send requests that look like they come from any IP, so that tenant's access log can be spoofed.
- `ps` shows every user's processes, with their command lines.
- There are no disk quotas. One tenant can fill the disk for everyone.
- Rootless Docker has limits: no `network_mode: host`, no published ports below 1024, and some kernel features are missing.
- Tenants share the server's kernel. A kernel exploit reaches everyone.

Do not use tenants to separate people who may attack each other. Give them separate servers.

### Let's Encrypt rate limits

Let's Encrypt issues at most 50 certificates per registered domain per week. Each tenant's Traefik asks for its own
certificates, one per name. Tenants that use names under the same registered domain (`anna.example.com`,
`bob.example.com`) share that limit with each other and with you. Give tenants domains of their own where you can.

## In the web UI

As the admin, the server's **Tenants** section shows `lf tenant ls`.
On a server that cannot have tenants, the section is greyed out and says why, for example `tenants need systemd`.

- **Add tenant** asks for user, public key, domains and limits. Without ufw, it asks you to confirm the provider's
  firewall (`--provider-firewall`). On the first tenant it warns about the short outage.
- **Measure disk** runs `lf tenant ls --sizes`.
- After **Add tenant**, the invite opens. **Invite…** in a tenant's menu shows it again, with a **Copy** button.
- Each tenant's menu changes domains, limits and rights, stops or starts its Docker, removes or restores it, and deletes
  it with its data (type the name).
- The **Rights** column shows what differs from the default: `no cron`, open ports.
- Without tenants, the section explains what a tenant gets and what the first one changes.
- **Turn tenants off…** runs `lf tenant off` once no tenant is active.
- **Delete all tenants…** runs `lf tenant off --purge` (type the server name).
- After a plain off, a note names what is left (users, data, packages) and offers **Delete all of it…**.

Elsewhere, the admin sees where tenants are:

- The server's tile on the overview counts its tenants, and **Apps** names them (`lf ls` too). Their apps run in
  their own Docker, so they are not in your list.
- Domain fields refuse a domain a tenant holds, and say which tenant has it.
- **Traffic** notes that requests to tenants' domains pass through encrypted and are not in your access log.
- **Firewall** notes that ufw keeps tenants' published ports closed.
- **Stats** shows each tenant's CPU and memory against its limits.

A tenant who runs `lf ui` sees a tenant badge and only what it may do: apps, deploys, stats, traffic, its Traefik,
history, and plugin sections marked for tenants. System, Updates, Users, Firewall and Tenants are hidden, and so are
setup, upgrade and uninstall. The deploy dialog suggests `<app>.<domain>` under the tenant's first wildcard domain, and
domain fields name the domains it may use.

## Known gaps

- `lf stats` for a tenant shows the whole server's CPU, memory and disks. Its own use is the line under Tenants.
