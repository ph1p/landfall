# Scripts, CI and AI agents

Everything landfall does is a plain `lf` command. The web UI runs those commands and prints each one
(`$ lf logs blog -s vps -f`), so a script, CI job or AI agent can do everything the UI can.

This page is the contract for running `lf` unattended. For CI, see also [Deploy from CI](deploy.md#deploy-from-ci).

## The contract

- **No hidden prompts.** Without a terminal, a command that would ask **fails** with
  `… Pass -y to confirm (no terminal to ask).` It never goes ahead silently.
- **`-y` accepts and takes defaults.** It answers yes, skips "type the name to confirm" checks, and takes each
  question's default. A question without a default fails with `missing value for "…" (no TTY; pass it as a flag)`.
  Pass that value as a flag. A secret's question names where to give it instead, for example
  `(no TTY; --password-stdin or $LANDFALL_SECRET_PASSWORD)`.
- **`-y` never overrides a safety refusal**: a firewall change that locks out ssh, a setup step that breaks a
  running service, a key removal that locks out this machine. Only `--force` does, and the error says so.
- **Flags are strict.** An option that takes one value fails when given twice, so a second `-s` never wins silently.
  `-y`, `-K`, `-E` and `-s` may come before the command: `lf -y deploy`.
- **Exit codes:** `0` success, `1` error (message starts with `error:` on stderr), `2` unknown command.
- **stdout is the result, stderr is progress**, warnings and errors. `lf … --json | jq` gets clean JSON.
- **Every change is journaled** on the server with the shell that reverts it. `lf history --json` shows what a
  run changed; `lf undo` reverts it. See [History and undo](history.md).

## Machine-readable output

`--json` works on:

| area | commands |
|---|---|
| apps | `deploy`, `ls`, `apps info`, `edge`, `domains`, `env`, `secret`, `volumes`, `tunnels`, `check`, `scale`, `autoscale`, `weight`, `refs`, `git track`, `git key`, `ci init`, `ci rm`, `autodeploy` |
| servers | `server list`, `server info`, `server upgrade`, `server config`, `server domain`, `config`, `tenant ls`, `tenant rights` |
| monitoring | `stats`, `disk`, `traffic`, `certs` |
| system | `system`, `services`, `keys`, `users`, `swap`, `log-limit`, `security`, `firewall`, `network` |
| maintenance | `updates`, `scan`, `prune`, `traefik status`, `traefik access-log`, `traefik strict-tls`, `traefik dns`, `traefik behind`, `redirects`, `history` |
| plugins | `plugins`, `analytics report`, `analytics path`, `analytics events`, `analytics vitals`, `analytics funnels`, `analytics storage`, `exposure check`, `fail2ban` (alias `bans`), `trivy`, `trivy images`, `trivy files`, and `lf <plugin>` for a plugin that prints its web UI section |

- `deploy` prints `{app, server, environment, release, run, url, urls, responded, git}`, and `servers` for a group. `url` is `https://` and the first domain, or `null`; `responded` is the status it answered with after the deploy, or `null`. Builds, uploads and hooks write to stderr meanwhile. A failed deploy prints nothing on stdout. See [Read the result with `--json`](deploy.md#read-the-result-with---json).
- `ls --others` adds containers landfall did not deploy: `{apps, others}`.
- `edge` prints an `EdgeView`: `{app, edge, hosts, servers, healthcheck, sticky}`. `healthcheck` is `{path, interval}`, or null without one. With `--stats`, each server also has `requests` (`count`, `4xx`, `5xx`) and the view has `since` (seconds). Each server has `name`, `ip`, `weight`, `off` or `drain` when set, and `healthy` when the edge's Traefik knows it.
- `history` on a group (`-s a,b` or `servers` in `.landfall.json`) prints a list: one history per server, each with its `server`.
- `network` lists `{name, subnet, port, servers}`, `servers` mapping each server to its address. `network <name>` prints a `NetworkView`: each server's `ip`, `up` (null and `error` when it did not answer) and `peers`, each with `handshake` (ISO time or null), `rx` and `tx`.
- `domains` lists the server's addresses under `ips`, and redirect hosts under `redirects`, each with `to`.
- `redirects` lists `{server, ips, redirects}`, and `error` when the redirects file is not landfall's; each redirect has `host`, `to`, `permanent`, `path` and its DNS and HTTPS state.
- `certs` lists each domain under `domains` with its `app`. A server redirect's host has no `app`; its `redirect` is the target.
- `scale` and `weight` print `{app, services}`; each service has `replicas`, `source`, `update`, and `weight` and `split` in a traffic split, and `match` when it has one.
- `autoscale` prints `{app, services, cron, log}`; each service has `min`, `max`, `cpu` and `replicas`. `cron` is missing when the crontab has no line for the app.
- `git key` prints `{url, server, publicKey, created, added}`; with `--rm`, `{url, server, removed}`. It never prints the private key.
- `ci init --dry-run` prints the plan: `forge`, `cli`, `name`, `repo`, `file` (from the repository's root), `here` (from this folder), `exists` (`false`, `ours` or `other`), `yaml`, `secrets` (names only), `servers`, `targets`, `loggedIn`, `runsPage`, `secretsPage`, and `fallbackBranch`, `include` and `untracked` when they apply. `ci init` prints the same, plus `secretsSet`, and `secretFiles` when it wrote the secrets to files. It never prints the private key.
- `ci rm` prints `{repo, servers, secretsRemoved}`.
- `weight --stats` prints `{app, since, format, services}`. `since` is in seconds; `format` is `json`, `common` (plain-text log, no counts) or `none`. Each service has `service`, `split`, `weight`, `match`, `requests`, `matched`, `classes` (`2xx` to `5xx`) and `p50` and `p95` in milliseconds.
- `traffic` and `traffic <app>` include `accessLog`: how the proxy's flags configure its access log. It is `json`, `common` (plain text), `off`, `file` (written inside the container) or `unknown` (a config file landfall does not read). `lf traefik access-log on` fixes `off` and `common`. `log` is the proxy's container log: `driver`, `maxSize` and `maxFile` (its cap, missing when there is none) and `bytes` (on disk, only when the login can read it).
- `traefik status` includes `unknownHosts` when there is a container: what port 443 answers for a made-up hostname. `state` is `refused`, `default-cert` (browsers warn), `cert` (with `subject`) or `unreachable` (with `error`).
- `traefik strict-tls` prints `{container, own, unknownHosts}`, with `unknownHosts` as in `traefik status`.
- `traffic <app>` lists `ips`, each with `count` and `errors` (answers 400-405 outside `/_lf/`, what fail2ban's `landfall-http` jail counts). `f2bWeb` is `true` when `lf fail2ban web on` is in place, never for a tenant login.
- Each host in `traffic` has `upstreams` when Traefik logged the backend that answered: `addr` (ip:port), `count`, `4xx` and `5xx`. On an edge, `addr` is a server of the group.
- `fail2ban web` prints `{fail2ban, on, flood, ignore, mode, stale, jails, noIpv6}`, and `problem` when `web on` would refuse. `mode` is `bridge` or `host`; `stale` means the jails read the log of a Traefik that is gone.
- `traefik dns` prints `{server, challenge, provider, vars}`. `challenge` is `http` or `dns`; `vars` are the variable names, never their values.
- `traefik behind` prints `{server, behind, proxyProtocol}`. `behind` lists the trusted addresses.
- `traefik access-log` prints `{container, own, accessLog, log}`. `log` is as in `traffic`, or `null` without a proxy.
- `apps info` on a [group](multi-server.md) prints a `GroupAppView`: `{app, primary, domains, tls, servers, edge?, drift, health}`. Each server has `server`, `reachable`, `release`, `state` (`missing` without the app, `unreachable` with `error`), `replicas`, `pinned` and `env` (the start of its `.env`'s sha256, `none` without one or with an empty one). `drift` lists `{kind, server, detail}`, `kind` one of `release`, `scale`, `env`, `missing`, `outside`, `edge`. A server with `outside: true` left the group but still runs the app. `health` is `ok`, `drift` or `down`. `tls` is `dns` or `lb` when every server uses it, else `http`; `edge` when an edge is in front. `edge` is `{server, view?, error?}`, with `view` an `EdgeView`, for a project with `edge` in `.landfall.json`.
- `ls` and `apps info` add `scale` to an app that uses replicas, rolling deploys or a split: per service, its `replicas` wanted and `running`.
- `autodeploy` prints `{app, server, enabled, every, env, rule, url, dir, last, log, cron}`. `last` is the last commit it looked at: `{sha, result, at, ref}`, `result` one of `deployed`, `deploying`, `failed`, `running`, `older`, `skipped-config`. `cron` is missing when the crontab has no line for it.
- `refs` prints `{repo, url, envs}`. Each environment has `env`, `app`, `server`, `rule`, `ruleText`, `matching` (tags newest first, then branches), `running` (`null`: no release; missing: never deployed), `newest`, `behind` (commits), `auto` (the interval, when it [deploys itself](git.md#auto-deploy-the-server-deploys-new-commits)) and `error` when its server cannot be read.
- `git track` prints `{url, rules}`, keyed by environment; `""` is the project itself.
- `tenant ls` prints `{on, state, tenants, ufw}`. `state` is what the first tenant changed, missing while tenants are off. Each tenant has `user`, `uid`, `port`, `domains`, `active`, `running`, `trustedIP`, `created`, `limits`, `rights` (`{cron: false, ports: ["25565/tcp"]}`, missing when default), and `apps`, `containers`, `memory` and (with `--sizes`) `disk` when they could be read. `memory` and `disk` are bytes. A tenant has `except` when its route leaves out hosts of your own apps under its wildcard. `grants` lists your main domains and their wildcards, to hand to a tenant.
- `env` hides values unless you add `--reveal`. `secret` never contains secret values.

The web UI reads the same JSON, so its shape is stable within a release.

## Passing secrets

Command lines show up in `ps` and shell history. Keep secrets out of them:

| what | how |
|---|---|
| root / login password for `setup`, `server add`, `deploy --host` | `--password-stdin` or `$LANDFALL_PASSWORD` |
| the login's sudo password, for root work | `$LANDFALL_SUDO_PASSWORD` (`-K` asks in a terminal) |
| an app's environment | `lf env --dotenv -` or `lf deploy --dotenv -`, values on stdin |
| a secret file | `lf secret --file NAME=./path` |
| a login for `lf auth` | `lf auth -u anna --password-stdin` |
| a login for `lf deploy --auth-user` | `lf deploy --auth-user anna --auth-password-stdin` |
| a login in `.landfall.json` | `"password": "${NAME}"`, from the shell or the project's `.env` ([logins](apps.md#logins-in-the-project-file)) |
| any `--…password` option | `$LANDFALL_SECRET_<OPTION>`, e.g. `LANDFALL_SECRET_DASHBOARD_PASSWORD` |

A `LANDFALL_SECRET_<OPTION>` variable stands in only where the command would ask for the value or make one up.
A variable left set in the shell does not change what a command does: `lf auth blog` still only lists the logins.

The server journal records `KEY=…` and `--password …`, never the values.

## Choosing the server and app

Be explicit. Defaults depend on the current directory and the machine:

- **app** `[name]`: the argument, else `name` from `./.landfall.json`.
- **server** `-s`: the flag, else `server` from `./.landfall.json`, else the default server (`lf server use`).
  The server in `./.landfall.json` must be one of yours (`lf server ls`). Another one is refused, also with `-y`: pass `-s` to use it.
- **environment** `-E staging` (or `$LANDFALL_ENV`): the environment's app instead of the project's.

```yuhwa
direction: right
legend: .pick server used | .stop refused

.ask [indigo]
.pick [blue]
.stop [red, shape: pill]

flag "-s given?" .ask
project "Server in .landfall.json?" .ask
default "Default server set?" .ask [sub: "lf server use"]
only "Only one server added?" .ask

useflag "Use -s" .pick [sub: "an alias or user@host"]
useproject "Use the project's server" .pick [sub: "must be in lf server ls"]
usedefault "Use the default" .pick
useonly "Use that server" .pick
none "Error: no server" .stop [sub: "pass -s or run lf server use"]

flag -> useflag: yes
flag -> project: no
project -> useproject: yes
project -> default: no
default -> usedefault: yes
default -> only: no
only -> useonly: yes
only -> none: no
```

With no `-s`, no default and several servers added, the command fails. A `./.landfall.json` that lists several servers also fails for a one-server command: pick one with `-s`.

`-s` takes anything `ssh` takes: an alias from `~/.ssh/config`, a registered server, or `user@host`.
Isolate a run from the user's setup with `LANDFALL_CONFIG_DIR` (landfall's config) and `LANDFALL_SSH_CONFIG`
(an ssh config file, passed as `ssh -F`).
`LANDFALL_HOOK_TIMEOUT` (seconds, default 1800) stops a local hook or an export's dependency install that runs longer.
Without a terminal landfall does not check for a newer version of itself; `LANDFALL_NO_UPDATE_CHECK=1` turns the check off everywhere.

## Look before you change

| question | read-only command |
|---|---|
| what would setup change? | `lf setup <server> --check` |
| what runs where? | `lf ls -s <server> --json`, `lf apps info <app> --json` |
| is an app healthy? | `lf check <app> --json` (exit 1 when it fails), `lf logs <app> -n 200` |
| why no certificate? | `lf certs --json`, `lf traefik logs` |
| what is pending? | `lf updates --json`, `lf scan --json` |
| what would prune remove? | `lf prune --dry-run --json` |
| what did landfall change? | `lf history --json` |
| revert a deploy to several servers | `lf undo <run id> -y` (the run id ends the deploy's output) |
| which registries can the server pull from? | `lf registries --json` |
| which landfall changed the server, what upgrades are pending? | `lf server upgrade --json` (changes nothing) |
| what runs in each environment, what is newer? | `lf refs --json` (see [Git deploys](git.md)) |
| what can the server do? | `lf server info --json` (OS support, cloud provider as `cloud`, login, init system, Docker) |

## What cannot be undone

`lf undo` cannot revert these. Confirm them with the user first:

- `lf apps rm` (its volumes stay; with `--volumes` they are backed up first and can be restored)
- `lf release rm`, `lf prune` (all variants), `lf volume backup rm`
- `lf update --packages` / `--security` (package upgrades), `lf reboot`
- `lf users rm`, `lf users passwd`
- `lf swap off`, `lf services restart`, plain restarts
- `lf traefik access-log clear` (the emptied log is gone)
- a DNS token replaced or removed by `lf traefik dns` stays valid at the provider: revoke it there
- `lf server uninstall`
- `lf tenant rm --purge` (the tenant's user, apps, volumes and images are deleted)
- the packages `lf tenant add` installs on the first tenant, and `lf tenant off --remove-packages` removing them
- `lf tenant off --purge` (every tenant with its user and data, the packages and `/opt/landfall/tenants` are deleted)
- `lf trivy rm` (the next scan downloads Trivy again)
- `lf analytics disable --purge` (the app's collected analytics are deleted)
- `lf analytics storage` with fewer days or a smaller size (the hits that no longer fit are deleted; `lf undo` restores only the settings)
- `lf analytics uninstall` (the collector and its files are removed; without `--keep-data` also the collected analytics)
- `lf registry logout` (log in again with `lf registry login`)
- `lf git key --rm` (the private key is gone: make a new one and add it to the repository again)
- installing `wireguard-tools` (`lf network add`)
- installing git or jq on the server (`lf deploy --git`, `lf autodeploy`, `lf autoscale`)
- each count `autoscale.sh` sets on its own (`lf autoscale <app> <service>=off` stops it; `lf scale` then sets the count)
- the forge secrets `lf ci init` sets (it overwrites earlier values), and `lf ci rm` deleting them
- whatever a plugin does without journaling it; `lf plugin add` and `lf plugin rm` change only this computer
- a firewall rule that replaced an existing one
- what a [lifecycle hook](hooks.md) did (a migration, a notification)

`lf undo` changes only the server, never local `~/.config/landfall` or `.landfall.json`.

## Recipes

A server from nothing to a live app:

```sh
printf '%s' "$ROOT_PW" | lf setup box --host 203.0.113.7 --password-stdin -y

# new apps get <app>.example.com
lf server domain box example.com -y

# → https://blog.example.com
lf deploy ./dist -n blog -s box -y

# exit 1 if it does not answer over HTTPS
lf check blog -s box --json
lf ls -s box --json
lf history -s box --json

# revert the last run
lf undo -s box -y
```

Redeploy and verify:

```sh
# name, server and domains from ./.landfall.json
lf deploy -y
# every app on the server, as a visitor sees it
lf check --json
```

A failed start puts the previous release back and exits `1`, so a deploy never leaves an app down.

Diagnose an app that does not answer:

```sh
# services, state, domains, live release
lf apps info blog --json

# all services; lf logs blog db for one
lf logs blog -n 200

# where DNS points, whether HTTPS answers
lf domains blog --json

# certificate state and recent ACME errors
lf certs --json

# back to the previous release (undoable)
lf rollback blog -y
```

Change configuration safely:

```sh
echo "API_KEY=$API_KEY" | lf env blog --dotenv - -y   # recreates the services
lf volume backup blog -y                              # before risky data changes
lf history --json                                     # confirm what changed
```

## Errors you will see

| message | meaning |
|---|---|
| `… Pass -y to confirm (no terminal to ask).` | add `-y` once you are sure |
| `missing value for "…" (no TTY; pass it as a flag)` | pass as a flag what a person would have typed |
| `missing value for "…" (no TTY; --password-stdin or $LANDFALL_SECRET_PASSWORD)` | give the secret on stdin or in that variable |
| `… (--force to do it anyway)` | a safety check refused. Fix the cause; `--force` only with the user's consent |
| `another deploy or change of <app> is running (<who>): …` | wait, or check `lf history`. A lock from a cut-off run is taken over once it is an hour old and its holder is gone |
| `cannot connect to <host>: …` | ssh failed; the rest is ssh's last line |
| `installing … needs root: …` | the login is not root and has no passwordless sudo. Give the sudo password (`$LANDFALL_SUDO_PASSWORD`), add a root key login (`lf server config --root-login`), or install it as root with the command the message names |
| `hook <name> failed: <pm> run <script>` or `hook <name> failed: <command>` | a [lifecycle hook](hooks.md) from `package.json` or `.landfall.json` failed. Fix it, or `--skip-hook <name>` with the user's consent |

More in [Troubleshooting](troubleshooting.md).
