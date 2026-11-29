# landfall

Deploy any folder to your own Linux server, with HTTPS, in two commands.

landfall (`lf`) is a CLI. It sets up a server over ssh and runs your sites on it as Docker Compose projects behind [Traefik](https://traefik.io).
Certificates are automatic. Nothing of landfall's runs on the server.

![landfall: a laptop terminal runs lf setup, lf deploy, lf domains and lf env over ssh; the server runs a firewall, Traefik with four sites, one of them also on a second server, and a journal of every change; browsers reach the sites over HTTPS](https://raw.githubusercontent.com/ph1p/landfall/main/docs/public/landfall.png#gh-light-mode-only)
![landfall: a laptop terminal runs lf setup, lf deploy, lf domains and lf env over ssh; the server runs a firewall, Traefik with four sites, one of them also on a second server, and a journal of every change; browsers reach the sites over HTTPS](https://raw.githubusercontent.com/ph1p/landfall/main/docs/public/landfall-dark.png#gh-dark-mode-only)

## Quickstart

You need a server with a root login (any VPS with Ubuntu or Debian works) and Node.js 22.4+ on your machine.

```sh
npm i -g landfall                   # installs both lf and landfall (lf is short for landfall)
lf setup vps --host 203.0.113.7     # fresh Ubuntu/Debian box → Docker, firewall, Traefik, ssh key
cd my-site && lf deploy -s vps      # live at https://my-site.203-0-113-7.sslip.io
```

- The first deploy needs no DNS. The site gets a free sslip.io name with a real certificate.
- Your own domain is one flag: `lf deploy -d example.com`. Point its A record at the server first.
- `lf deploy` works out what the folder is: a `compose.yaml`, a `Dockerfile`, an app (Node.js, Python, Go and others) or static files.
- Later deploys need no flags. `lf deploy` reads the server and name from `./.landfall.json`.

**No server yet?** [Try it locally](try-locally.md) runs the same commands against Docker containers on your machine, in about 10 minutes.

## What you get

- **Servers are ssh targets.** Any `~/.ssh/config` alias: if `ssh vps` works, `lf deploy -s vps` works.
- **No agent on the server.** Sites are plain Docker Compose projects under `/opt/landfall`. You can read, run and fix them by hand.
- **Your compose.yaml is the site.** `docker compose up` runs it locally. `lf deploy` runs the same file behind HTTPS.
- **Failed deploys roll back.** A release whose containers do not start is replaced by the previous one.
- **Every change is journaled** on the server. `lf undo` reverts most of them. [History and undo](history.md) lists the rest.
- **The CLI is the product.** Every feature is an `lf` command first, for scripts, CI and AI agents. The web UI (`lf ui`) runs those same commands.

## Use cases

| you want to | landfall gives you | read |
|---|---|---|
| put a side project, a static site or an API online | one VPS, one command per deploy, HTTPS without DNS setup | [Deploy a site](deploy.md) |
| run many sites on one cheap server | one Traefik for all of them, a domain per site, logs, env and backups per site | [Day-to-day](sites.md) |
| deploy from git and CI | branch and tag rules per environment, `lf promote test prod`, a CI workflow from `lf ci init` | [Git deploys](git.md) |
| keep a database and its data safe | named volumes, scheduled and offsite backups, restore in one command | [Volumes and backups](volumes.md) |
| keep a site up when one server fails | one site on several servers, an edge server that balances and checks them | [Several servers](multi-server.md) |
| share a server with clients or teammates | tenants: each gets its own rootless Docker, sites and domains, with limits | [Tenants](tenants.md) |
| host at home, on a NAS or a Steam Deck | works wherever Docker runs, even without a package manager | [Servers](servers.md#nas-steam-deck-and-other-systems-without-a-package-manager) |
| let an AI agent deploy and operate | no prompts without a terminal, `--json` reads, clear exit codes, undo | [Scripts, CI and AI agents](automation.md) |
| see visitors without a third-party service | cookieless analytics on your own server | [Analytics](analytics.md) |
| keep the server secure and current | firewall, ssh hardening, OS and image updates, vulnerability scans | [Server administration](system.md) |

## Why landfall

- **Setting up a VPS by hand takes many steps.** `lf setup` installs Docker, a firewall, Traefik and an ssh key in one command.
- **Certificates and DNS slow down the first deploy.** A new site gets HTTPS on sslip.io right away. Your own domain is one flag: `-d example.com`.
- **Many deploy tools run a control plane on your server.** landfall installs no agent. It leaves plain Compose projects that you can fix by hand.
- **Server changes can break things.** Every change is journaled on the server, and `lf undo` reverts most of them.
- **Deploys should follow git.** Rules say which branches and tags each environment takes. `lf deploy --tag latest`, `lf promote test prod`, `lf ci init` and `lf autodeploy` all keep to them.
- **Day-to-day work is spread over many tools.** Logs, env and secrets, domains, backups, updates, firewall and scans are all `lf` commands.
- **Scripts and agents need stable output.** Read commands print `--json`, and `lf` never prompts without a terminal.

## Everyday commands

```sh
lf ls                              # sites with status
lf logs -f                         # follow a site's logs
lf env API_KEY=abc                 # set a variable (recreates the services)
lf domains --add www.example.com   # add a domain
lf rollback                        # go back to the previous release
lf volume backup                   # back up the site's data
lf updates && lf update            # list, then apply OS and image updates
lf history && lf undo              # what landfall changed; revert the last run
lf ui                              # all of this in a local web UI
```

## Concepts

| term | meaning |
|---|---|
| **server** | An ssh target: a `~/.ssh/config` alias, or one registered with `lf server add`/`lf setup`. Pass it as `-s <name>`. The first server you add becomes the default. |
| **site** | One Compose project on a server: your `compose.yaml`, or one landfall generates for a static folder, a Dockerfile or a prebuilt image. Traefik routes services that have `x-landfall: { port }`. |
| **project file** | `./.landfall.json`, written by the first `lf deploy`: `{ "name", "server", "domains" }`. |
| **main domain** | Optional, per server: `lf server domain vps example.com`. Sites then default to `<site>.example.com`, and a bare name like `shop` means `shop.example.com`. Without one, sites get `<site>.<ip-with-dashes>.sslip.io` (e.g. `blog.203-0-113-7.sslip.io`), which needs no DNS setup. |
| **release** | Every deploy creates one, with an id like `20260122143005`. The last 5 are kept (`--keep n` for more). `lf rollback` switches between them, back and forth. |
| **run** | One landfall invocation that changed a server. `lf history` lists runs. `lf undo` reverts them. |
| **group** | Optional: the servers one site runs on, as `servers` in `.landfall.json`. `lf deploy` deploys to each of them, the first one first. See [Several servers](multi-server.md). |
| **tenant** | Optional: a user on your server with its own rootless Docker, sites and Traefik, limited to the domains you give it. See [Tenants](tenants.md). |

Every command resolves defaults the same way:

- **site** `[name]`: the argument, else `name` from `./.landfall.json`.
- **server** `-s`: the flag, else `server` from `./.landfall.json`, else the default server (`lf server use`).

## Where to start

**First steps**

| guide | covers |
|---|---|
| [Try it locally](try-locally.md) | Docker containers as test servers: setup, deploy, several servers, tenants, no VPS needed |
| [Servers](servers.md) | `lf setup` for fresh and existing servers, setup flags, registering servers, NAS and other systems |
| [Deploy a site](deploy.md) | site kinds, env and secrets, CI, what gets uploaded, environments, main domains |

**Sites**

| guide | covers |
|---|---|
| [Day-to-day](sites.md) | logs, releases, env, secrets, domains, logins, tunnels, restart and removal |
| [Compose sites](compose.md) | `x-landfall`, routes, private ports, IP allowlists, volumes, published ports |
| [Git deploys](git.md) | branch and tag rules per environment, `--ref`/`--tag`, promote, server fetch, CI, auto-deploy |
| [Scaling and load balancing](scaling.md) | replicas, rolling deploys, load balancer options, traffic split |
| [Lifecycle hooks](hooks.md) | commands or npm scripts before and after build, deploy, rollback and removal |
| [Volumes and backups](volumes.md) | volumes, backups, scheduled and offsite backups, push and pull data |

**Several servers and shared servers**

| guide | covers |
|---|---|
| [Several servers](multi-server.md) | one site on a group of servers: deploy, read, sync and undo them as one |
| [Tenants](tenants.md) | sharing a server: users with their own rootless Docker, sites and domains |

**Servers**

| guide | covers |
|---|---|
| [Server administration](system.md) | firewall, services, SSH keys, users, swap, hardening |
| [Updates](updates.md) | OS packages, images, Docker Compose, vulnerability scans |
| [Traefik](traefik.md) | landfall's Traefik, HTTP/3, the dashboard, using your own Traefik |
| [Traffic, certificates and checks](monitoring.md) | request stats, certificate state, HTTPS checks |
| [Analytics](analytics.md) | visitors, sources, funnels, events and web vitals on your own server, cookieless by default |
| [History and undo](history.md) | the server journal and what `lf undo` can revert |

**Tools**

| guide | covers |
|---|---|
| [Web UI](web-ui.md) | `lf ui`, its pages and their commands, security model |
| [Scripts, CI and AI agents](automation.md) | non-interactive use, `--json`, secrets, exit codes, recipes |
| [Plugins](plugins.md) | exposure checks, fail2ban and Trivy, installing plugins, writing your own commands and web UI sections |
| [Reference](reference.md) | every command, local and remote files, environment variables |
| [Troubleshooting](troubleshooting.md) | error messages and their fixes |
