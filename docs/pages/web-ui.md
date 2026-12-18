# Web UI

```sh
lf ui                 # starts on 127.0.0.1:4777 and opens your browser
lf ui --no-open       # only print the login link
```

The web UI is a front end for the CLI.

- Each action runs a plain `lf` command as a subprocess and streams its output into a side panel.
- The panel shows the command, for example `$ lf rollback blog -s vps --to 20260122143005 -y`. You can repeat it in a terminal or a script.
- These runs are journaled and show up in `lf history`.
- Pages read the same data as the `--json` commands.
- Every action that changes something asks first. Its dialog shows the `lf` command it runs, with secrets masked.
- A dialog whose change cannot be undone says so first, in bold red.
- Reads run at once: logs, stats, `lf setup --check` and the like.
- Press `?` for the keys the page answers to. `1` to `9` open the server's sections.

```yuhwa
direction: right
legend: .local this machine | .server the server

.local [purple]
.server [blue]

browser "Browser" .local [sub: "session cookie"]
group ui "lf ui on 127.0.0.1:4777" {
  guard "Auth check" .local [sub: "token, host, origin"]
  reads "Reads" .local [sub: "core, same as --json"]
  jobs "Writes" .local [sub: "at most 20 jobs"]
}
lf "lf <command>" .local [sub: "subprocess"]
server "Server" .server [sub: "bash over ssh"]
journal "Journal" .server [sub: "lf history, lf undo", shape: cylinder]

browser -> guard
guard -> reads, jobs
jobs -> lf: spawn
reads -> server: ssh
lf -> server: ssh
server -> journal: record
lf -> browser: "output, live" [dashed]
```

| page        | commands |
| ----------- | -------- |
| Overview    | `lf server list --check`, recent deploys, `lf config` (defaults, where landfall puts things) |
| Pipeline    | one entry per project with git rules (`#git/<folder>`): `lf refs`, `deploy --tag`/`--ref`, `promote`, `git track`, `ci init`/`ci rm`, `autodeploy`. See [Git deploys](git.md#in-the-web-ui) |
| Groups      | one entry per app that runs on several servers (`#group/<app>`): `lf apps info -s <servers>`, `deploy -s <servers>`, `sync`, `restart`, `rollback`, `stop`, `start`, `check`, `edge`. See [Groups in the web UI](group-ui.md) |
| Map         | every server and what runs on it, as connected nodes; adds a server, an app or a domain, and deploys a dropped project (see below) |
| Server menu | `lf server info`, `server use`, `reboot`, `server rm`, `server uninstall` |
| Apps       | `lf ls`, `apps info`, `deploy`, `rollback`, `release rm`, `logs`, `restart`/`stop`/`start`, `env`, `secret`, `domains`, `auth`, `tunnel`, `scale`, `weight`, `apps rm`. An app's ⋯ menu holds restart, stop/start and rollback, runs `lf check <app>`, `lf stats <app>`, and opens its traffic |
| Stats       | `lf stats` (new sample every 5s while open; containers grouped by app or compose project, groups over 3 folded), `lf disk` on request with "Free up space" tips (Clean up… runs `lf prune`, Remove… runs `lf release rm --keep 2`), read-only finders (`lf ssh -- du/find`) |
| Traffic     | `lf traffic --since 1h/24h/7d`, `lf certs`; an app's `lf traffic <app>`. The Apps tab shows failing requests of the last 24h and whether each domain answers over HTTPS |
| Traefik     | `lf traefik status` (routes), `traefik logs`, `traefik restart`, `traefik use`, `traefik access-log on/off/clear` (Traffic tab, "Access log"), `traefik setup --no-access-log` (Settings), `traefik rm` |
| Updates     | `lf updates`, `lf update` |
| Firewall    | `lf firewall` and subcommands |
| Users       | `lf users` and subcommands; shown only where landfall may manage users |
| Tenants     | `lf tenant ls` and subcommands; see [Tenants](tenants.md#in-the-web-ui) |
| System      | `lf system`, `lf security` (a button per fix; Harden… picks the `lf harden` parts), `services`, `keys`, `swap`, `hostname`, `timezone`, `log-limit` |
| Plugins     | one per plugin with a section, e.g. *Analytics* (`lf analytics`, `analytics enable`/`disable`/`funnel`, under Monitoring), *fail2ban* (`lf fail2ban`, `fail2ban ban`/`unban`/`config`), *Trivy* (`lf trivy`, `trivy images`/`files`/`rm`). See [Plugins](plugins.md) |
| History     | `lf history`, `lf undo` |
| Settings    | `lf server add -u` (Change login, under SSH), `lf server config` (`--cloud`: Change next to provider, or the provider in the header; `--private-ip`: Change next to private address), `server domain`, `traefik setup` (Settings…, Dashboard…, Remove from domain), `traefik dashboard`, `lf registries`, `registry login`/`logout` |

## Servers and deploys

- Servers are on the left; ★ marks the default.
- The dot shows whether landfall's key login works (green, *reachable*), sshd refuses it (yellow, *login refused*) or ssh does not answer (red, *unreachable*). Hover for the reason.
- A server that keeps its apps where landfall before 1.0 did shows yellow, *needs upgrade*. Its page offers **Upgrade** (`lf server upgrade`); `lf undo` reverts it.
- These words are the same in the sidebar, on Overview and on the map.
- It checks on load, every minute while open, and on **Check** at the foot of the list (like `lf server list --check`).
- Unreachable servers move to a closed **Unreachable** group at the end.
- Git hosts and aliases for this machine (`localhost`, `127.0.0.1`, e.g. a Colima VM) in `~/.ssh/config` are not listed.
- A server's header has **Check** and **Set up…**. **Check** runs `lf setup --check` and changes nothing. **Set up…** opens the setup dialog.
- A server page that cannot read the server says why, and offers **Retry** and **Check**. The ssh error itself is folded under *ssh error*.
- Overview lists the newest six recent deploys; **Show all** lists the rest. **Deploy…** opens the deploy dialog for that folder; **Redeploy** deploys it again as it is.
- Where landfall puts things and a short command list sit folded at the foot of Overview.
- The deploy dialog picks a reachable server first. Servers that are not reachable cannot be picked; their chip says why.
- **Deploy folder…** browses local folders, or takes a dropped folder or `.zip` (up to 512 MiB; archives with symlinks or hard links, or that unpack to more than 2 GB, are refused). It takes one upload at a time.
- Its **a Docker image** link deploys an image (`lf deploy --image`) and suggests images from this machine's Docker. It runs in an empty folder with `--no-save`, so the folder `lf ui` started in adds no `.landfall.json` settings.
- **Redeploy** on an image app asks for the image again.
- In a git checkout the deploy dialog offers *Working tree* (the default) or a branch, tag or commit. *Deploy from git…* deploys a repository the server fetches. See [Git deploys](git.md#in-the-web-ui).
- Deploy, Redeploy, Roll back and Delete list the [hooks](hooks.md) they run, each with a box to skip it (`--skip-hook`).
- So do a build change in **Edit** and a volume change with **Redeploy now**: both redeploy the app.
- The deploy dialog takes redirect hosts next to the domains (`lf deploy --redirect`).
- The deploy dialog lists what `lf exposure check` finds: secrets, agent settings, dumps and junk files the upload would send, and ports the compose file publishes. See [Plugins](plugins.md#exposure).
- An app's **Edit** dialog takes redirect hosts next to its domains (`lf domains --redirect`). The app row shows each one with an arrow to the first domain.
- The **Traefik** section lists the server's redirects (`lf redirects`), each with its DNS and HTTPS state.
- **Add…** and **Change…** run `lf redirect add`; **Remove…** runs `lf redirect rm`.
- A redirects file edited by hand is reported there, and the buttons stay off until it is fixed.

## Tenant logins

On a server where you are a [tenant](tenants.md), the web UI shows only what a tenant may do:

- A tenant badge sits in the header and on Overview.
- Apps, deploys, stats, traffic, your own Traefik, history and settings work as usual, inside your tenant.
- System, Updates, Users, Firewall and Tenants are hidden. So are setup, `server upgrade` and `server uninstall`.
- The Traefik section offers no remove and no foreign proxy.
- Plugin sections show only when the plugin marks them for tenants (`panel.tenant`).
- A command the CLI would refuse for a tenant is refused before it runs.

## Map

**Map** in the sidebar draws your whole infrastructure on one page (`#map`).

### What it shows

- This machine and its projects sit on the left. Each server is a box to their right.
- A server's header shows its name, address and status. Everything that runs on it sits inside the box.
- Inside a box, columns from left to right: Traefik, apps and redirects, their containers and volumes, and domains.
- A server that ssh cannot reach shows as its header only, with a red dot.
- A server that needs `lf server upgrade` shows yellow, as a warning, not as down.
- The status button counts nodes: servers, apps, containers and domains.
- Domains show whether their DNS points at the server and whether HTTPS answers.
- Compose projects landfall did not deploy show as *not landfall's*. Containers no route reaches are grouped by Compose project.
- On a server with tenants (`lf tenant`), each tenant sits beside the apps, with the domains its admin gave it. Its dot is green while its Docker runs, red when it is stopped.
- A tenant login sees its own Traefik and apps. It gets no **Set up this server** node: the server's admin sets it up.
- An app's panel shows the live release, its commit, hooks, replicas and secrets.

### Lines

| line | means |
| ---- | ----- |
| green | routed and up |
| red | failing or refused |
| yellow | a warning |
| grey | a server turned off on the edge |
| dashed | no domain reaches it, only a tunnel does (`lf tunnel`); deploy and redirect lines are dashed too |
| dotted | links the copies of an app that runs on several servers |

- Traefik's routes share one line that branches to each app.
- An app that runs on several servers says `group` in its line. Its panel lists the group's servers and opens the group view ([Several servers](multi-server.md)).
- An edge server's Traefik links to each copy of the app it sends requests to.
- An app's line says when it deploys on its own (`lf autodeploy`) and when it asks for a login (`lf auth`).

### Working with it

- Click a node for its details and actions in a side panel: logs, restart, redeploy, settings, open in the browser.
- Double-click a node to open its page.
- Dashed **Add** nodes fill the gaps: **Add a server**, **Set up this server** (`lf setup`), **Deploy an app** and **Add a domain** (`lf domains`).
- Drag a local project onto a server's band to deploy it there. The deploy dialog opens first.
- Hover a node to light its direct neighbours. Select it to light its whole path, from this machine to its domains.
- The search box dims everything that does not match and counts the matches. Enter jumps to the next one.
- The buttons next to it hide containers, volumes, domains, apps that are not landfall's, tenants, and the Add nodes.
- The status button counts what is down or warning. Click it to jump to the next problem; it shows **All up** when nothing is.
- **Fold** in a server's header (or **Fold on the map** in its panel) shows only the server and its proxy, with a count of its apps, problems, tenants and domains.
- The fold button in the bottom-right row folds or unfolds every server.
- Scroll to pan; Ctrl or ⌘ and scroll to zoom. Drag the background to pan. Panning stops at the map's edges.
- The row in the bottom right zooms, fits the map to the window, folds every server and reads every server again. Click the percentage to go back to 100%.
- When the map is larger than the window, a small overview sits above that row. Click or drag in it to move there.
- **Legend and keys** in the bottom left explains the lines and lists the keys.
- The browser remembers the hidden layers and folded servers.

| key | does |
| --- | ---- |
| `/` | find |
| `n` / `N` | next / previous problem |
| `+` / `-` | zoom in / out |
| `0` | fit the map to the window |
| Esc | clear the selection |

## Security and limits

- **Login:** through the printed `/login?t=…` link. The token lives in `~/.config/landfall/ui-token`. `lf ui --rotate` makes a new one; links printed before stop working.
- **Session:** the link trades the token for a session. The browser's cookie holds only the session id, never the token.
- **Restart:** sessions end when `lf ui` stops. After a restart, open the printed link again.
- **Lost connection:** while `lf ui` does not answer, the output panel says so and tries again, less and less often. A command that `lf ui` no longer knows (it restarted, or more than 50 commands ran since) shows *result unknown*; check `lf history`.
- **Local only:** listens on `127.0.0.1`, refuses a foreign `Host` or `Origin`.
- **Port:** a second `lf ui` only opens the page. If port 4777 is taken, it uses the next free one; an explicit `--port` fails instead.
- **Limits:** at most 20 commands run at once.
- **Output:** each command keeps its last 5000 lines, at most about 2 MB. Older lines are dropped.
- **Passwords:** a failed command keeps the passwords it ran with for 10 minutes, for **Do it anyway (--force)** or **Give the sudo password**. A command that succeeds or is stopped forgets them at once.
- **Arguments:** go to the `lf` subprocess through a private, lossless stdin envelope, never its command line. Command text masks passwords and env/secret values; command output can still contain sensitive data.
- **stdin:** UI jobs cannot read command stdin (`--dotenv -` / `--password-stdin`). Use a dotenv filename or the UI's password/value fields. Terminal commands keep their stdin options.
- **sudo password:** when sudo needs a password (what `-K` asks for in a terminal), the job offers **Give the sudo password**. It reruns the command with the password in the stdin envelope, never in the command line. **Keep it for the server** (on by default) keeps it once the rerun works.
- **A server's sudo password:** set it in the server's Settings, row *sudo password*, or from the greyed **Tenants** item and the notes that say root is missing. `lf ui` checks it on the server first. A wrong one is refused.
- `lf ui` keeps it in memory until it stops: never on disk, in a log or in a command line. Every read and command on that server gets it. A command on several servers (`-g`, `lf edge`) uses each server's own password there. **Forget** drops it.
- **$LANDFALL_SUDO_PASSWORD:** set when `lf ui` starts, it serves every server that has no password of its own. It reaches `lf ui` only when `lf ui` starts from a shell that has it; otherwise give the password on the page.
- The row says where the password comes from: *given on this page*, *from $LANDFALL_SUDO_PASSWORD* or *none*. A password given on the page wins.
- **No screen scraping:** commands report what the UI needs (deploy URL, tunnel address, setup checks, a refusal `--force` would override) on a separate channel.
