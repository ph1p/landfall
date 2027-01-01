# Reference

Every command, file and environment variable. `lf <command> --help` prints one command's options.

## Command reference

- `[name]`: an optional app or server, defaulting as in [Concepts](index.md#concepts).
- Most app and server commands take `-s <server>`.
- Every command takes `-y` (yes to prompts), `-h`, `-E <env>` (a `.landfall.json` environment) and `-K` (ask for the sudo password once).
- These and `-s <server>` may also come before the command: `lf -y -s vps deploy` is `lf deploy -y -s vps`.
- An option that takes one value is refused when given twice (`-d a.dev -d b.dev`). Options that take a list, like `-e`, repeat.
- Two options that read stdin are refused together (`--password-stdin` with `--dotenv -`): give one as a file.
- Boolean options have a `--no-` form (`--no-harden`).
- *Undoable*: `lf undo` reverts it.

**Servers** (see [Servers](servers.md), [Server administration](system.md))

| command | what it does |
|---|---|
| `lf setup <name> [--host ip] [-u user] [-p port] [-i key] [--password-stdin]` | Makes a deploy target: ssh key, Docker, ufw, deploy user, ssh hardening, Traefik. Idempotent. fail2ban only where ssh passwords stay on (`--no-harden`). No ufw behind a cloud firewall unless `--firewall`; `--cloud <provider>` fixes detection. |
| `lf setup <name> [--deploy-user u] [--email e] [--domain d] [--no-harden] [--no-firewall] [--no-traefik] [--no-ssh-config] [--staging] [--dashboard host] [--image img] [--host-network] [--no-http3] [--force]` | `--deploy-user`: default `deploy`, empty keeps the login. `--domain`: main domain. Traefik options as `lf traefik setup`. `--force`: firewall and hardening despite conflicts. `--allow-password user@addr` (repeatable): keep ssh password login for that client alone, as `lf harden`. |
| `lf setup <name> --minimal` | Only Docker and `/opt/landfall`. Apps get no domain; `lf tunnel` reaches them. |
| `lf setup <name> --check` | Reports what setup would change. Changes nothing. |
| `lf setup <name> --key-only` | Only installs landfall's ssh key. |
| `lf server add <name> [--host ip] [-u user] [-p port] [-i key] [--password-stdin] [--domain d] [--email e] [--cloud provider] [--no-ssh-config] [--default]` | Registers a server, installs nothing. Writes `Host <name>` to `~/.ssh/config`. |
| `lf server list [-a] [-c] [--json]` | Registered servers. `--all` adds ssh aliases except git hosts (github.com, `gitlab.*`, `User git` …). `--check` tries a key login: `ok`, `login` (key refused) or `down`. Alias: `servers`. |
| `lf server info [name \| -s name] [--json]` | OS and release support, kernel, uptime, CPU, RAM, disk, addresses, containers, the landfall version that changed the server last. Without a name: the server in `.landfall.json`, else the default. Alias: `info`. |
| `lf server upgrade [name \| -s name] [--dry-run] [--json]` | Runs the upgrades a server written by an older landfall lacks. Journaled, `lf undo` reverts each. Refuses a server a newer landfall upgraded. `--json` changes nothing. |
| `lf stats [app] [-w] [--interval 5] [--json]` | Live CPU, memory, swap, disks, network, top processes, per-container usage and restarts, and each tenant's use against its limits. An app limits it to its containers. `-w` refreshes every `--interval` seconds. Alias: `server stats`. |
| `lf disk [--json]` | Disk use: filesystems, Docker images, containers, volumes, build cache (reclaimable), apps and releases, largest volumes and logs, systemd journal. Alias: `server disk`. |
| `lf traffic [app] [--since 24h] [--json]` | Requests, 4xx/5xx, median and 95% response time, bytes per app, from Traefik's access log. An app or host adds requests per minute/hour, top paths, failures, clients. Alias: `server traffic`. |
| `lf certs [--since 7d] [--json]` | Certificates per domain (days left, expiry, issuer, staging), Traefik's others, recent certificate errors. Alias: `server certs`. |
| `lf check [app\|domain…] [--resolve ip[:port]] [--json]` | HTTPS request from here: status, response time, certificate trust, days left. Exits 1 on failure. Domains need no server. With a [group](multi-server.md) (`-s a,b`), each server by its address. Alias: `apps check`. |
| `lf prune [--all] [--logs] [--volumes] [--dry-run] [--json]` | Removes unused images, build cache and networks. Keeps images in use (stopped containers too), for rollback, and for undo. `--all`: also unused tagged images (pulled again when needed) and all build cache. `--logs`: empties container logs, shrinks the journal to 100M (root; a tenant empties only its own container logs). `--volumes`: volumes no container or app uses, and backups of removed apps. Journaled, not undoable. Alias: `server prune`. |
| `lf reboot [--timeout 300]` | Reboots (root or passwordless sudo), waits `--timeout` seconds for ssh, checks containers came back. Alias: `server reboot`. |
| `lf system [--json]` | Host name, time zone, clock sync, swap, Docker log limit, services, SSH keys, fail2ban bans, with hints (no swap, unlimited logs). Alias: `server system`. |
| `lf services [--all] [--json]` | Services landfall needs, and failed ones; `--all` every one. systemd or OpenRC. Alias: `services ls`. |
| `lf services restart\|start\|stop <service> [--force]` | ssh needs `--force`; docker asks first. Start and stop are undoable. |
| `lf services logs <service> [-f] [-n 100]` | journald, else the log file. |
| `lf keys [--json]` | Keys in `authorized_keys` of root and `/home/*`. ★ marks this machine's key. Alias: `keys ls`. |
| `lf keys add [key\|file.pub] [-u user] [--generate]` | Adds a public key (default: login user). `--generate` makes a pair at `~/.ssh/<server>_<user>`. Undoable. |
| `lf keys rm <fingerprint\|comment> [-u user] [--force]` | By comment or fingerprint prefix. This machine's key needs `--force`. Undoable. |
| `lf security [--json]` | Checks ssh, accounts, firewall, fail2ban, updates, reboot, kernel settings, time sync, open app `.env` files and risky files in releases; names each fix. |
| `lf harden [part…] [--force] [--allow-password user@addr]` | Default: ssh passwords off, fail2ban on, automatic security updates on. Only when named: `ssh-options`, `kernel`, `time`, `accounts`, `secrets`. Locking out password-only users, or clients that logged in with a password in the last 7 days, needs `--force`. `--allow-password` (repeatable, `user@address` or `user@network/bits`) keeps password login for that client alone. Undoable. |
| `lf users [--json]` | Root and uid 1000+ accounts: sudo (passwordless?), password set/locked/none, keys, shell. ★ marks landfall's login. Alias: `users ls`. |
| `lf users add <name> [-k key\|file.pub] [--generate-key] [-p pw \| --password-stdin] [--sudo [--nopasswd]] [--shell s]` | Adds an account with a home, given a key, new pair or password. Undoable. |
| `lf users rm <name> [--keep-home]` | Removes an account and its home. Refuses root, landfall's and the admin login. Not undoable. |
| `lf users passwd <name> [-p pw \| --password-stdin \| --generate \| --remove]` | Sets (asked twice), generates or removes a password. Removing the password of a sudo user without NOPASSWD needs `--force`. Not undoable. Alias: `users password`. |
| `lf users sudo <name> [--nopasswd \| --off]` | Grants sudo via `/etc/sudoers.d/landfall-<name>`; `--off` removes it and the sudo/wheel groups. Undoable. |
| `lf swap [size\|off] [--json]` | Shows, adds (`/swapfile`, min 64M, keeps 2 GB disk free) or removes swap. Adding is undoable. Alias: `server swap`. |
| `lf hostname [name]` | Shows or sets it (and `/etc/hosts`). Undoable. Alias: `server hostname`. |
| `lf timezone [zone]` | Shows or sets it, e.g. `Europe/Berlin`. Undoable. Alias: `server timezone`. |
| `lf log-limit [size\|off] [--files 3] [--restart] [--json]` | Docker's per-container log limit in `daemon.json`. `--restart` applies it now. Undoable. |
| `lf server config [name \| -s name] [--json]` | All landfall and ssh settings for a server. Does not connect. |
| `lf server config [name] --cloud <provider\|none\|auto>` | Remembers the cloud provider. `none`: none. `auto`: detect again. |
| `lf server config [name] --root-login <ssh-alias\|auto>` | An `~/.ssh/config` Host to the same machine for root work, when the login lacks passwordless sudo. `auto` forgets it. |
| `lf server config [name] --private-ip <ip\|none>` | The server's address in a private network. An [edge](edge.md) reaches it there. `lf setup` finds it for a new server. `none` forgets it. |
| `lf server domain [name \| -s name] [domain...] [-a d] [--primary d] [--rm d] [--clear] [--tunnel-only] [--json]` | Main domains (first is primary), DNS-checked. `--tunnel-only`: new apps get no domain. |
| `lf server use <name>` | Sets the default server. |
| `lf config [--tunnel-only] [--email e] [--keep n] [--default name] [--unset key] [--json]` | Defaults for all servers (a server's own wins), and every place landfall writes. |
| `lf server rm <name> [--ssh-config]` | Forgets a server locally. `--ssh-config` also removes its `Host` block. |
| `lf server uninstall <name> [--volumes] [--keep-setup] [--force]` | Deletes apps, Traefik and `/opt/landfall`, reverts setup (deploy user, hardening, firewall), forgets the server. Docker, packages, root's key and adopted apps stay. Refuses while the server has [tenants](tenants.md#turn-tenants-off). Alias: `uninstall`. |
| `lf ssh [name] [-t] [-- cmd]` | Shell, or one command. Without a name: the server of `.landfall.json` (a group's primary), else the default server. A command gets a TTY when your terminal is one. `-t` (or `-t` right after `--`, as with plain ssh) forces one. |
| `lf keygen <name>` | Creates `~/.ssh/landfall_<name>` and prints the public key. |

**Tenants** (see [Tenants](tenants.md))

| command | what it does |
|---|---|
| `lf tenant add <user> --key <key\|file.pub> --domain d [--domain d…] [--port p] [--memory 2G] [--cpu 200%] [--tasks 2000] [--provider-firewall] [--force]` | Adds a user with its own rootless Docker, apps and Traefik, serving only its domains (`*.example.com`: one level of subdomains). The first tenant moves Traefik to the host network (a short outage): it asks first, and `-y` does not answer; `--force` does. Needs ufw, or `--provider-firewall`. Undoable. |
| `lf tenant ls [--sizes] [--json]` | Every tenant: port, state, Docker, apps, containers, memory, limits, rights, domains. `--sizes` adds disk use. |
| `lf tenant domains <user> [--add d] [--rm d]` | Gives or takes back domains (both repeat). At least one stays; no overlap with other tenants. A wildcard over your own apps leaves their hosts out of the tenant's route. Undoable. |
| `lf tenant limits <user> [--memory 2G] [--cpu 200%] [--tasks 2000]` | Memory, CPU and task limits on the tenant's systemd slice; `none` removes one. Undoable. |
| `lf tenant rights <user> [--cron\|--no-cron] [--open 25565/tcp] [--close 25565/tcp] [--json]` | What the tenant may do: cron (`/etc/cron.deny`) and public ports for its containers (ufw; both repeat). No option prints the rights. Undoable. |
| `lf tenant invite <user> [--host <address>]` | Prints what to send the tenant: install, `lf server add` or a `~/.ssh/config` block, Traefik, DNS records, first deploy. |
| `lf tenant stop <user>` / `start <user>` | Stops (asks first) or starts the tenant's Docker. Undoable. |
| `lf tenant rm <user> [--purge]` | Deactivates: logins, Docker, routes and cron stop, its open ports close; user, data, port and domains stay. Undoable, or `lf tenant restore`. `--purge`: deletes the user and all its data (type the name); cannot be undone. |
| `lf tenant restore <user>` | Brings a removed tenant back. |
| `lf tenant off [--rm-tenants] [--remove-packages] [--purge]` | Reverses what the first tenant changed (a short outage). Refuses while tenants are active, unless `--rm-tenants`. Packages stay unless `--remove-packages`. Undoable, except removed packages. `--purge` also deletes every tenant with its user and data, the packages and `/opt/landfall/tenants`, also after a plain off; it cannot be undone. |

**Apps** (see [Deploy an app](deploy.md), [Day-to-day](apps.md), [Volumes and backups](volumes.md))

| command | what it does |
|---|---|
| `lf init [dir] [--postgres] [--port n]` | Writes `compose.yaml` and `compose.override.yaml` to run locally and deploy. |
| `lf deploy [dir] [-d domain...] [--no-domain] [-n name] [-f file] [-b cmd] [--start cmd] [--volume path...] [--worker] [--spa] [--image img [--send-image]] [--port n] [-e K=V] [--dotenv f\|-] [--local-env] [--fill-volumes] [--build-local] [--static] [--gitignore] [--keep n] [--redirect host...] [--no-redirect] [--no-save] [--auth-user u] [--auth-password p \| --auth-password-stdin] [--auth-form] [--host ip [-u user] [--ssh-port p] [--password-stdin]] [--skip-hook name...] [--skip-hooks] [--ref r \| --tag t\|latest \| --for-ref r \| --git url[#ref]] [--force] [--json]` | Deploys a Compose project, app (Node.js, Bun, Deno, Python, Go, Rust, Java, .NET, Ruby, PHP, Elixir), static folder, Dockerfile or image. Sets the server up if needed. Runs [hooks](hooks.md). `--no-save`: no `.landfall.json`. `--redirect`: the app's redirect hosts, as `lf domains --redirect`; `--no-redirect` removes them. `--auth-user`: a login, as `lf auth`; its password from `--auth-password-stdin` or `$LANDFALL_SECRET_AUTH_PASSWORD`, else asked. `--auth-form`: ask for it on a [login page](apps.md#login-page), as `lf auth --form`. `auth` in `.landfall.json` sets [logins](apps.md#logins-in-the-project-file) too. Only one option reads stdin. `--json`: the result (app, release, URL) on stdout, everything else on stderr ([CI](deploy.md#read-the-result-with---json)). |
| `lf deploy … --ref <ref>` / `--tag <tag\|latest>` / `--for-ref <ref>` / `--force` | [Git deploys](git.md): `--ref` and `--tag` deploy a clean export of the commit. `--tag latest`: the newest tag the environment's rule allows. `--for-ref`: the environment whose git rule matches (CI). `--force`: deploy past the git rule. |
| `lf deploy -s <a,b>` | [Deploy to a group](group-deploy.md): one release to every server of the group (`servers` in `.landfall.json`, or `-s a,b`), the primary first. Builds once and sends the images to the others. Refuses named volumes (unless `x-landfall: { local: true }`, or the service runs on the primary only with `x-landfall: { server: primary }`) and certificates by HTTP challenge. A failed server puts the others back. |
| `lf deploy -s <one> --partial` | [Deploy to a group](group-deploy.md#deploy-to-part-of-a-group): deploys to one server of the group, or with `--partial` to the servers that answer when one does not. Without `--partial` both are refused. The group drifts; `lf sync` brings it back. |
| `lf deploy --git <url>[#ref]` | [Git deploys](git.md#deploy-from-the-server): the server fetches the repository and deploys the commit; no local folder needed. Default ref: the repository's default branch. Works with `--ref`, `--tag` and `-E`. |
| `lf git track [-E env] [--branch glob...] [--tag glob...] [--prerelease] [--require-clean] [--url u] [--off] [--json]` | Which refs an environment deploys, in `.landfall.json`. Without options: every rule. Changes nothing on a server. |
| `lf git key [url] [-s server] [--rm] [--json]` | Makes the server's deploy key for a repository (once) and prints its public key. With `gh` or `glab` logged in, offers to add it as a read-only deploy key. Default URL: `git.url`, else `origin`. `--rm`: removes the key (cannot be undone). |
| `lf ci init [github\|gitlab] [--dry-run] [--force] [--json]` | [CI deploys](git.md#set-up-ci-with-lf-ci-init): writes a GitHub Actions or GitLab CI job from the git rules, adds a restricted ssh key for it on each server and sets its secrets with `gh` or `glab` (else writes them to files). `--dry-run`: shows the job's file; changes nothing. `--force`: replaces a file landfall did not write. |
| `lf ci rm [github\|gitlab] [--json]` | Removes the CI key from the servers (journaled) and the secrets from the forge (cannot be undone). The job's file stays: delete it in git. |
| `lf autodeploy [app] [-E env] [--every 5m] [--branch glob...] [--tag glob...] [--prerelease] [--git url] [--off] [--now] [--json]` | [Auto-deploy](git.md#auto-deploy-the-server-deploys-new-commits): a cron line on the server fetches the repository and deploys new commits of the environment's rule. Without options: what it follows, the last commit it saw and the log. `--now`: check once. `--off`: stop. |
| `lf refs [-E env] [--json]` | Per environment: its git rule, what runs, the newest matching ref and how many commits it is ahead (read only). |
| `lf promote <from-env> <to-env> [--force]` | Deploys the commit running in one environment to another, after checking the target's git rule. |
| `lf ls [--json] [--others]` | Apps and status, plus other containers Traefik routes (read only). `--json --others` gives `{apps, others}`. Alias: `apps list`. |
| `lf apps info [name] [-s a,b] [--json]` | Services, domains, release history. With a [group](multi-server.md), each server's release, state and replicas, and the drift. |
| `lf domains [name] [-a d] [--rm d] [--set d] [--redirect d] [--json]` | Domains and redirects with DNS and HTTPS state, or changes them. No domains: unrouted. `--redirect www`: `www.<first domain>` redirects to the first domain. |
| `lf auth [name] [-r route] -u user [-p pw \| --password-stdin]` / `--rm-user u` / `--off` / `-r route --public` / `--form` / `--no-form` | Login for an app; `-r` for one route, or none. `--form`: ask on a [login page](apps.md#login-page) with a 7-day session in place of HTTP basic auth; the first one on a server restarts Traefik. |
| `lf open [name]` | In the browser. |
| `lf logs [name] [service] [-f] [-n 100] [-s a,b]` | All services, or one. With a [group](multi-server.md), every server's, each line after its server's name. |
| `lf env [name] [K=V...] [--dotenv f\|-] [-u K] [--reveal] [--keys] [--json] [--pull f]` | Shows `.env` (values hidden unless `--reveal`), `--pull`s it to a file, or changes it. Changes recreate services. |
| `lf secret [name] [K=V...] [--file K=path] [--dotenv f\|-] [-u K] [--json] [--force]` | Lists or changes secret files, read at `/run/secrets/<K>`. Changes restart services using them. |
| `lf scale [name] [service=n…] [--json]` | Shows or changes how many containers each service runs (0–100). `service=default` goes back to compose.yaml's count. Undoable. [Scaling](scaling.md) |
| `lf autoscale [name] [service=min-max\|off…] [--cpu 70] [--now] [--json]` | Shows or sets the range a service's count follows by CPU. A cron line runs it every minute. Undoable. [Scaling](scaling.md#autoscaling) |
| `lf weight [name] [service=w…] [--json]` | Shows or changes a traffic split's weights (0–1000). Only Traefik's routing changes. Undoable. [Scaling](scaling.md) |
| `lf weight [name] --stats [--since 24h] [--json]` | Each service of a split: requests, matched requests, 4xx, 5xx, p50 and p95 from Traefik's access log. [Scaling](scaling.md) |
| `lf rollback [name] [--to id] [--skip-hook name...] [--skip-hooks]` | Previous release, or `--to` one. Runs `prerollback`/`postrollback` [hooks](hooks.md). |
| `lf sync [name] [-s a,b]` | [Sync and drift](group-sync.md#sync-a-group): brings every server of the group in line with the primary: its release (files and built images), `.env`, scale, weights and autoscale rules. Refuses when another server runs a newer release. Undoable. |
| `lf edge [name] [server=on\|off\|weight…] [--edge e] [--force] [--stats [--since 24h]] [--json]` | [An edge in front](edge.md): shows the edge in front of a group, with each server's weight, state and health, and with `--stats` its requests, 4xx and 5xx from the edge's access log; or turns servers on, off, or weighs them (1–1000). Turning off the last server needs `--force`. Undoable. |
| `lf edge add <edge> [name] [-s a,b]` | Puts the edge server's Traefik in front of the group: it holds the domains, gets the certificates and balances to each server's private address. Needs `--private-ip` on every server, `lf traefik behind <edge ip>` on the group and `x-landfall.tls: lb` on the main service. A public address needs `--public`. Warns for domains not pointing at the edge. Undoable. |
| `lf edge rm [name] [--edge e]` | Takes the edge away. The servers keep `tls: lb` until you remove it and deploy. Undoable. |
| `lf release rm [name] [id…] [--keep n]` | Deletes the given releases and their images, else all but `--keep n` newest. The live one stays. Journaled, not undoable. Alias: `releases rm`. |
| `lf restart` / `stop` / `start [name] [service]` | The app, or one service. |
| `lf tunnel [name] [service\|private] [--port p] [-l local] [--lan]` | SSH tunnel to localhost: an app, service, private port or any container. |
| `lf tunnels [--json]` | Open tunnels here. |
| `lf apps rm <name> [--volumes] [--skip-hook name...] [--skip-hooks]` | Deletes the app. Volumes and backups stay; `--volumes` deletes volumes after a backup (undoable). A failing `predestroy` [hook](hooks.md) stops it. |
| `lf volumes [name] [--json]` | Size, mounts, backups. Alias: `volume ls`. |
| `lf volume add [name] [service:]<path> [--as key] [--local]` | Keeps a container folder in a named volume, via `compose.yaml` or `.landfall.json`; `lf deploy` applies it. `--local`: each server of a group keeps its own copy, starting empty. |
| `lf volume rm [name] <volume> [--service s] [--data]` | Unmounts it (`--service`: from one). `--data` deletes it on the server after a backup (undoable). |
| `lf volume backup [name] [volume] [--schedule hourly\|daily\|weekly\|off] [--keep n] [--offsite host:path]` | `.tar.gz` of a volume (default: all) in `backups/`; a database on it pauses. `--schedule`: cron. `--offsite`: mirror to another host. |
| `lf volume backup rm [name] <backup...>` | Not undoable. |
| `lf volume pull [name] [volume] [--into dir] [-o file] [-b file\|latest]` | Downloads a volume or backup, archived or unpacked. |
| `lf volume push [name] <volume> <folder\|file.tar.gz>` | Replaces contents with local files, after a backup. Undoable. |
| `lf volume restore [name] [volume] [backup]` | Replaces contents with a backup (default: newest), after a backup. Undoable. |
| `lf eject [name] [--network n] [--entrypoint e] [--resolver r]` | Writes Traefik labels, logins and network to `compose.traefik.yaml` for your own Traefik. Server untouched. |
| `lf adopt <project> [--name n]` | Makes your own Compose project an app. |
| `lf registries [--json]` | Registries Docker is logged in to. |
| `lf registry login <host> -u user [-p pw \| --password-stdin]` | For private images. Password: asked, `-p`, stdin or `$LANDFALL_SECRET_PASSWORD`. Undoable. |
| `lf registry logout <host>` | Not undoable. |

**Traefik, firewall, updates, history** (see [Traefik](traefik.md), [Updates](updates.md), [History and undo](history.md))

| command | what it does |
|---|---|
| `lf traefik setup [--email e] [--dashboard host\|traefik\|off] [--dashboard-user admin] [--dashboard-password p] [--staging] [--image img] [--host-network] [--no-http3] [--no-access-log] [--force]` | Installs or reconfigures Traefik. Dashboard password default: generated. `--force` overwrites hand edits. |
| `lf traefik use [container] [--network n --entrypoint e --resolver r]` | Use your own Traefik. |
| `lf traefik strict-tls [on\|off] [--json]` | Alone: what port 443 answers for a hostname no app serves (refused, Traefik's default certificate, another certificate). `on` / `off`: on your own Traefik, writes or removes `landfall-tls.yml` with `sniStrict: true` in its file provider folder, adding the folder to its compose file and recreating it when it has none. Undoable. [Traefik](traefik.md#refusing-unknown-hosts-on-your-own-traefik) |
| `lf traefik access-log [on\|off\|clear] [--json]` | Alone: whether Traefik writes the JSON access log `lf traffic` reads, the log's size and its cap. `on` / `off`: turns it on or off; on your own Traefik, adds or removes two flags in its compose file and recreates it. Undoable. `clear`: empties the container log (json-file only); cannot be undone. [Monitoring](monitoring.md#traffic) |
| `lf traefik dns [<provider>\|off] [--token-stdin] [--json]` | Alone: how Traefik gets certificates. `<provider>`: by DNS challenge through that lego provider; the token from stdin or `$LANDFALL_SECRET_TOKEN`, written to the server only. `off`: back to the HTTP challenge. Undoable. [Traefik](traefik.md#dns-challenge) |
| `lf traefik behind [<address>...\|off] [--proxy-protocol] [--json]` | Alone: the load balancer Traefik trusts. Addresses: trust their `X-Forwarded-*` headers (and PROXY protocol). `off`: trust no one. Undoable. [Traefik](traefik.md#behind-a-load-balancer) |
| `lf traefik rm [--certs]` | Removes landfall's Traefik (undoable), or stops using yours. |
| `lf traefik dashboard [-l local] [--lan] [--port p]` | Dashboard on localhost via SSH tunnel. With tenants on, it prints the tunnel's login on stderr. |
| `lf traefik status [--json]` / `logs [-f] [-n 100] [--access]` / `restart` | Container and routes, logs (`--access`: with requests), restart. `lf traefik` = `status`. |
| `lf redirects [--json]` | Server redirects with DNS and HTTPS state. Alias: `redirect ls`. |
| `lf redirect add <host> <url> [--temporary] [--no-path]` | Redirects a host to a URL, with no app behind it. Path and query are appended; `--no-path` drops them. `--temporary`: 302/307. Adding a host again changes it. Needs landfall's Traefik. Undoable. |
| `lf redirect rm <host...>` | Removes server redirects. Undoable. |
| `lf firewall [--json]` | ufw rules; reachability per listening port. |
| `lf firewall allow` / `deny <port[/proto]> [--from ip] [--comment c] [--force]` | Adds a rule. Denies go first and win. |
| `lf firewall update <n\|rule> [--port p] [--from ip] [--comment c] [--action allow\|deny\|limit] [--force]` | Changes a rule. |
| `lf firewall rm <n\|rule> [--force]` / `enable [--force]` / `disable [--force]` | Removes a rule; ufw on/off. `--force`: even if it blocks ssh (enable: ports in use; disable: the server has tenants). |
| `lf network [name] [--json]` | Lists the private networks; with a name, each server's address, state and peers with their last handshake. |
| `lf network add <name> <server...> [--subnet 10.77.0.0/24] [--port 51820]` | Joins servers in a private WireGuard network, or adds servers to one. With no new server, writes it to all its servers again. Keys are made on the servers. Opens the UDP port in ufw. Needs systemd. Undoable on the servers. See [A private network](private-network.md). |
| `lf network rm <name> [server...]` | Takes servers out of a network; without servers, or with one left, removes it. Undoable on the servers. |
| `lf updates [--no-refresh] [--all] [--json]` | Pending packages, newer images, Docker/compose versions. |
| `lf update [app...] [--packages] [--security] [--reboot] [--images] [--compose]` | Image and compose updates are undoable. Alias: `upgrade`. |
| `lf scan [app...] [--all] [--fixable] [--no-others] [--json] [--remove]` | Trivy vulnerability scan of running images, with fixes. |
| `lf history [-n 20] [--json]` | Changes, run by run. Alias: `log`. On a group (`-s a,b` or `servers`): every server's runs; `--json` gives one history per server. |
| `lf undo [n \| n.m \| run id] [--all] [--force]` | The latest run, run `n`, step `n.m`, a run by its id, or all. Refuses when a later run changed the same app or file, unless `--force`. On a group: `lf undo <run id>` reverts it on every server; no argument reverts the newest run of the group. Alias: `revert`. |

**Web UI** (see [Web UI](web-ui.md))

| command | what it does |
|---|---|
| `lf ui [-p 4777] [--no-open] [--rotate]` | On 127.0.0.1 (next free port if taken); prints a login link. `--rotate` makes a new login token first (stop a running `lf ui` before). Alias: `web`. |

**Plugins** (see [Plugins](plugins.md))

| command | what it does |
|---|---|
| `lf plugins [--json]` | Built-in and `~/.config/landfall/plugins`: commands, UI section, load errors. |
| `lf plugin add <file\|folder> [--force]` | A `.mjs`/`.js` file, or folder with `index.mjs` or package.json `main`. Checked by loading. `--force` replaces one. |
| `lf plugin rm <name>` | Also `~/.config/landfall/plugin-data/<name>`. Built-ins stay. |
| `lf plugin new <name> [--out file]` | Starter plugin: a command and a UI section. |
| `lf analytics enable <app> [--domain d...] [--cookie off\|on\|consent]` | Collects on the app's domains; again to change domains or the cookie mode. Undoable. See [Analytics](analytics.md). |
| `lf analytics disable <app> [--purge]` | Stops collecting for the app. Undo turns it back on. `--purge` deletes its data: not undoable. |
| `lf analytics uninstall [--keep-data]` | Removes the collector and `/opt/landfall/analytics`, collected data included. `--keep-data` keeps the data and funnels. Not undoable. |
| `lf analytics repair` | Rewrites the collector's files and starts it again. |
| `lf analytics report [app] [--days n] [--limit n] [--json]` | Visitors, pages, sources, campaigns, journeys, funnels, events, devices, web vitals, against the days before. |
| `lf analytics path <app> <page> [--days n] [--json]` | Where visitors of a page came from and where they went next. |
| `lf analytics events [app] [--days n] [--json]` | Custom events, outbound links, downloads, with top properties. |
| `lf analytics vitals [app] [--days n] [--json]` | p75 of LCP, INP, CLS, FCP, TTFB per app, device and page. Alias: `vitals`. |
| `lf analytics funnels [app] [--days n] [--json]` | Funnels and how many sessions reach each step. |
| `lf analytics funnel <app> <name> <step>... [--rm]` | Defines a funnel: pages (`*` matches anything) or `event:Name`. Undoable. |
| `lf analytics export [app] [--days n] [--format csv\|jsonl]` | Prints every stored hit as CSV or JSON lines on stdout. |
| `lf analytics storage [--keep-days n] [--max-size 500M\|off] [--json]` | Shows or sets how long collected data is kept and how large it may get. Undoable; deleted hits stay deleted. |
| `lf analytics [--view 7\|30\|90] [--json]` | The web UI panel as text, charts as bars. |
| `lf exposure check [dir] [--json] [--strict] [--allow p] [--allow-port n]` | Local: risky files the upload would send, compose ports. Exits 1 on high/medium (`--strict`: any). For a `predeploy` hook. |
| `lf fail2ban [--json]` | Jails (ban time, find time, max retries), banned IPs. Alias: `bans`. |
| `lf fail2ban ban <ip> [--jail sshd]` | Bans an IP now. Undo unbans it. |
| `lf fail2ban unban <ip>` | In every jail. Undo bans it again. Alias: `unban`. |
| `lf fail2ban config <jail> [--bantime t] [--findtime t] [--maxretry n]` | Writes `/etc/fail2ban/jail.d/50-landfall-<jail>.local`, reloads. Undo restores it. |
| `lf fail2ban install` | With an sshd jail, as `lf harden fail2ban`. |
| `lf fail2ban web [--json]` | Web jails: on, flood, ignored networks, stale log, banned IPs. |
| `lf fail2ban web on [--flood] [--ignore list]` | Bans clients with 30 answers 400-405 in 2m (`--flood`: 600 requests in 1m) for 1h. Undo removes the jails. |
| `lf fail2ban web off` | Removes the web jails. Undo brings them back. |
| `lf trivy [--json]` | Trivy's image, databases, last scan summaries. |
| `lf trivy images [app...] [--no-others] [--json]` | Scans running images, keeps a summary (`lf scan` for details). Alias: `trivy scan`. |
| `lf trivy files [app...] [--json]` | Current releases: secrets, misconfigurations. Skips `.env`, `node_modules`, `.git`. |
| `lf trivy rm` | Removes image and databases (next scan refetches). Not undoable. Alias: `trivy remove`. |
| `lf <plugin> [--json]` | A plugin's UI section as text (`--json`: blocks), if it has no command. |

## Files and config

| local file | content |
|---|---|
| `~/.config/landfall/config.json` | registered servers, default server, per-server settings, landfall defaults (`lf config`) |
| `~/.config/landfall/projects.json` | folders deployed from this machine (web UI *Recent*/*Redeploy*) |
| `~/.config/landfall/ui-token` | web UI login token |
| `~/.config/landfall/uploads/` | folders dropped into the web UI, removed after a day |
| `~/.config/landfall/plugins/` | your plugins (`lf plugin add`) |
| `~/.config/landfall/plugin-data/` | what plugins keep per server, e.g. Trivy's last scan summaries |
| `~/.ssh/landfall_<name>` | generated keys |
| `~/.ssh/config` | `Host <name>` blocks between `# >>> landfall:<name>` markers |
| `./.landfall.json` | per-project deploy settings (keys below) |

| env var | effect |
|---|---|
| `LANDFALL_CONFIG_DIR` | config directory instead of `~/.config/landfall` |
| `XDG_CONFIG_HOME` | without `LANDFALL_CONFIG_DIR`: config in `$XDG_CONFIG_HOME/landfall` |
| `LANDFALL_NO_PLUGINS` | `1` skips your plugins; built-in ones still load |
| `LANDFALL_NO_UPDATE_CHECK` | `1` skips the daily check for a newer landfall (see [Updates](updates.md)) |
| `LANDFALL_ENV` | the `.landfall.json` environment to work on, as `-E` |
| `LANDFALL_SSH_CONFIG` | another ssh config file (`ssh -F`) |
| `LANDFALL_PASSWORD` | login password for `setup`, `server add`, `deploy --host`; lf removes it from the environment of the programs it starts |
| `LANDFALL_SUDO_PASSWORD` | the login's sudo password for root work, as `-K`; kept in memory only |
| `LANDFALL_SECRET_<OPTION>` | value of a `--…password` or `--token` option, e.g. `LANDFALL_SECRET_PASSWORD` for `lf auth -u anna`, `LANDFALL_SECRET_DASHBOARD_PASSWORD` for `lf traefik setup`. Read only where the command would ask for the value or make one up: it never turns a read like `lf auth blog` into a change |
| `NO_COLOR` | any value turns off colored output |

### `.landfall.json`

- The first `lf deploy` writes it. Later deploys update it from their flags.
- Every key but `name` and `domains` is optional.
- Any key can also live in `package.json` under `"landfall"`.
  There, `hooks` name npm scripts; in `.landfall.json` they are shell commands (see [hooks](hooks.md)).
- `.landfall.json` wins for a key both files set.
- A deploy writes to `.landfall.json` only the keys that differ from `package.json`, and no file when none do.

| key | meaning |
|---|---|
| `name` | the app name |
| `server` | the server to deploy to (`-s`) |
| `servers` | a [group](multi-server.md): the servers the app runs on, the first is the primary. Instead of `server` |
| `edge` | the [edge](edge.md) in front of `servers`. `lf edge add` sets it. A deploy takes each server out of it while it switches |
| `domains` | the app's domains; empty means the default (`<app>.<main domain>` or sslip.io) |
| `redirects` | hosts that redirect permanently to the first domain (`www` = `www.<first domain>`); not inherited by environments |
| `compose` | the compose file to deploy (default: `compose.yaml`, or the one `docker compose` would pick) |
| `dir` | without a compose file: the static folder or Dockerfile folder to deploy |
| `static` / `spa` | serve the folder as static files / with an SPA fallback to `index.html` |
| `image` / `port` | run a prebuilt image / the port Traefik routes to |
| `sendImage` | image: send it from this machine's Docker on each deploy, not pull it from a registry |
| `build` | static: runs locally before the upload. An app: runs on the server, in its image |
| `start` | an app without a Dockerfile: its start command (default: the framework's) |
| `volumes` | app, Dockerfile or image: folders in the container that outlive deploys |
| `localVolumes` | of `volumes`, by name (`/app/cache`: `app-cache`), those each server of a group keeps its own copy of (`lf volume add --local`) |
| `worker` | app, Dockerfile or image: runs without a port or a domain |
| `gitignore` | leave out of the upload what the folder's `.gitignore` files ignore |
| `exclude` / `include` | more to leave out / to send anyway, in `.gitignore` syntax |
| `buildLocal` | build images on this machine and send them; the server only runs them |
| `hooks` | [lifecycle hooks](hooks.md): hook name to a shell command, a list of them, or `{ "run": …, "on": "all" }` ([on a group](hooks.md#on-a-group-of-servers)) |
| `hookService` | the compose service the server hooks of `.landfall.json` run in (default: the one serving the app's domains); `package.json`'s hooks use `landfall.service` |
| `git` | [git rules](git.md): `branch`, `tag` (globs or lists), `prerelease`, `requireClean`; `url` at the top level. Per environment under `environments` |
| `environments` | named targets like `staging`: any keys above that differ. The name defaults to `<name>-<env>`. Domains are never inherited. Pick one with `-E` or `$LANDFALL_ENV` |

```json
{
  "name": "blog",
  "server": "vps",
  "domains": ["blog.example.com"],
  "environments": {
    "staging": {
      "domains": ["staging.blog.example.com"]
    }
  }
}
```

### On the server

```
/opt/landfall/
  traefik/docker-compose.yml        Traefik, ports 80/443 (+443/udp for HTTP/3), Let's Encrypt (HTTP-01)
  traefik/letsencrypt/acme.json
  proxy.env                         only with `lf traefik use`
  README                            how to run apps by hand
  apps/<name>/
    app.json                       metadata + release history
    .env                            the app's variables (0600)
    .secrets/<NAME>                 secret files from `lf secret` (folder 0700)
    releases/<id>/                  last 5 kept
      compose.yaml                  yours, or generated for static/Dockerfile/image
      compose.override.yaml         written by landfall: project name, Traefik labels, networks
      .env -> ../../.env
      .secrets -> ../../.secrets
    current -> releases/<id>
    volumes/<volume>/               volumes kept as folders (see Volumes and backups)
    backups/                        `lf volume backup` archives and backup.log
    backup.sh                       only with `lf volume backup --schedule`
  journal.log                       every change, with the shell that reverts it
/etc/ssh/sshd_config.d/00-landfall.conf   ssh hardening from `lf setup`
/etc/ssh/sshd_config.d/01-landfall-options.conf   only after `lf harden ssh-options`
/etc/ssh/sshd_config.d/90-landfall-passwords.conf   only with `--allow-password`: password login for named clients
/etc/sysctl.d/90-landfall.conf            only after `lf harden kernel`
```

- `lf setup` also installs Docker with the compose plugin, rsync, ufw (only where setup turns it on), fail2ban (only where ssh passwords stay on) and unattended-upgrades.
- It creates the `deploy` user (group docker).
- Before changing a file, landfall keeps a backup next to it as `.<file>.landfall-<run>-<n>` (the newest 10).
- `lf config` and the web UI's *Overview* list all of these places.

```sh
# plain Compose works as usual
cd -P /opt/landfall/apps/blog/current && docker compose ps
```
