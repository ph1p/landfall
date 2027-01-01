# Day-to-day

Commands act on the app in `./.landfall.json`. Name another app as first argument, another server with `-s`.

```sh
# apps with status, and your own containers behind Traefik
lf ls

# services, domains, releases (--json: as lf ls --json, plus its folder)
lf apps info

# follow logs (-n 500 for more lines)
lf logs -f

# one service
lf logs blog db

# another app on another server
lf logs api -s vps

# previous release (--to <id> for a specific one)
lf rollback

# delete all releases but the live one (--keep n, or name ids)
lf release rm
lf restart | stop | start
lf open

# delete the app (asks you to type the name)
lf apps rm blog
```

## Env and secrets

```sh
# set env (container is recreated); -u KEY removes one
lf env API_KEY=abc

# from a file or stdin, values never in ps
lf env --dotenv - < .env.prod

# names, values hidden; --reveal, --keys (only names), --json
lf env

# copy the server's .env to a local file (mode 600)
lf env --pull .env.production

# file at /run/secrets/DB_PASSWORD; --file K=path, -u K; bare: list
lf secret DB_PASSWORD=…
```

## Domains and logins

```sh
# where DNS points, whether HTTPS answers
lf domains

# also --rm, --set (updates .landfall.json)
lf domains --add www.example.com

# take the main domain off
lf domains --rm @

# www.<first domain> redirects to the first domain
lf domains --redirect www

# stop the redirect (--rm takes domains and redirects; www as for --redirect)
lf domains --rm www

# login in front of the app (asks for the password, -p passes it)
lf auth -u anna

# user admin, password from stdin
lf auth --password-stdin < pw.txt
lf auth --rm-user anna | --off

# own login on one route (subdomain, domain or service:port)
lf auth -r admin -u bob

# no login on that route; -r hooks --off restores the app's login
lf auth -r hooks --public

# ask on a login page instead of the browser's prompt
lf auth --form
```

### Login page

By default a login is HTTP basic auth: the browser shows its own prompt, and may show it again on every visit.
`lf auth --form` shows a login page instead. A visitor stays logged in for 7 days per browser.

```sh
# add a login and turn the page on
lf auth -u anna --form

# back to the browser's prompt, the logins stay
lf auth --no-form

# deploy with a login and the page from the first release on
lf deploy --auth-user anna --auth-form
```

In the web UI, tick **Ask on a login page** under the login in the Deploy dialog, or with **Edit** on the app.
The option shows once there is a login or you type a password.

- The page covers the app and its routes with a login of their own. `--form` does not go with `--route`.
- The page is a small plugin for landfall's Traefik. The first `--form` on a server loads it and restarts Traefik once.
  Every app on the server is unreachable for a few seconds. landfall asks first; `-y` answers.
- It needs landfall's own Traefik. With `lf traefik use`, logins stay HTTP basic auth.
- A new password or a removed login ends the sessions of that user at once.
- `https://<domain>/.landfall/logout` logs the visitor out of that domain. Each domain has its own session.
- Clients that send basic auth with the request still get in, such as `curl -u anna` or `git`.
- The app no longer gets the user name in an `Authorization: Basic` header from visitors who use the page.
- The app can use the `Authorization` header itself, for example for API tokens.
- `/.landfall/login` and `/.landfall/logout` on the app's domains belong to landfall while the page is on.
- `lf eject` writes basic auth, because your own Traefik does not have the plugin.

### Logins in the project file

`.landfall.json` can hold the app's logins. Every `lf deploy` sets them:

```json [.landfall.json]
{
  "name": "shop",
  "domains": ["shop.example.com"],
  "auth": {
    "users": [
      { "user": "anna", "password": "${ANNA_PASSWORD}" },
      { "user": "${GUEST_USER}", "password": "${GUEST_PASSWORD}" }
    ],
    "form": true
  }
}
```

```sh
# the variables come from the shell, else from the .env in the project folder
ANNA_PASSWORD=… GUEST_USER=guest GUEST_PASSWORD=… lf deploy
```

- `user` is `admin` when it is missing.
- `form` turns the login page on (`true`) or off (`false`). Without it, the app keeps what it has.
- `${NAME}` works in `user` and `password` only. An empty variable counts as not set.
- Write passwords as variables. Deploy warns about one that stands in the file itself, because the file is in git.
- When the variable of a password is not set, an app that has that login keeps it. Deploy stops when the login is new.
- An unchanged password keeps the sessions of the login page. A changed one ends them.
- Deploy only adds and changes logins. Remove one with `lf auth --rm-user anna`, and from the file.
- `--auth-user` wins over the same user in the file. `--auth-form` and `--no-auth-form` win over `form`.
- An environment uses the project's `auth`. One with its own `auth` uses only that.
- `auth` also works under `"landfall"` in `package.json`.

### Redirects

A redirect host answers every request with a permanent redirect to the app's first domain.
Path and query stay: `https://www.example.com/blog?p=2` goes to `https://example.com/blog?p=2`.

```sh
# www.<first domain> → first domain
lf domains blog --redirect www

# any host can redirect, not only www
lf domains blog --redirect old-blog.org

# a domain the app serves turns into a redirect
lf domains blog --redirect www.example.com

# back to serving it
lf domains blog --add www.example.com

# redirects are listed with an arrow, DNS- and HTTPS-checked
lf domains blog
```

- A bare name is a subdomain of the app's first domain. With `--add`, a bare name is a subdomain of the server's main domain.
- Point DNS at the server for each redirect host. Traefik gets a certificate for it like for any domain.
- Plain HTTP goes to HTTPS first, then to the first domain.
- The redirect has no login and no address check: it only points elsewhere.
- Traefik answers `301` for GET and HEAD and `308` for other methods.
- A redirect host another app serves moves here after a prompt, like a domain.
- Redirects are saved in `.landfall.json` under `redirects`, and every deploy keeps them.
- An app with no domain keeps its redirects but does not route them until it has a domain again.
- `lf undo` takes a redirect change back.
- `lf deploy --redirect www` sets the redirects on deploy. `--no-redirect` removes them.
- A host that redirects elsewhere, with no app behind it, is a server redirect: `lf redirect add` (see [Traefik](traefik.md)).

Removing the last domain leaves the app running, unrouted.

## Tunnels

```sh
# http://localhost:<port> straight to its container, no domain needed
lf tunnel blog

# any Compose project or container landfall did not deploy
lf tunnel my-compose-app -s vps

# postgresql://localhost:5432 (port its image exposes; --port picks another)
lf tunnel my-app db

# local port 3000, also on your network (a phone on the same Wi-Fi)
lf tunnel blog -l 3000 --lan

# open tunnels: URL, app, server, since when (--json)
lf tunnels
```

A tunnel forwards a local port over ssh straight to the container. Traefik is not in the way.

```yuhwa
direction: right
legend: .local this machine | .server the server

.local [purple]
.server [blue]
.skip [gray]

app "Browser or client" .local [sub: "http://localhost:<port>"]
group vps "Server" {
  sshd "sshd" .server [sub: "AllowTcpForwarding"]
  traefik "Traefik" .skip [sub: "domains, HTTPS, login"]
  ctr "Container" .server [sub: "its own port"]
}

app -> sshd: "ssh port forward"
sshd -> ctr: "Docker network"
traefik --> ctr: "not used" [dotted]
```

- The tunnel has no HTTPS and no login. The app sees `Host: localhost` (with `--lan`, also this machine's address).

- No server setup needed: a server you only added (`lf server add`) is enough to reach any container.
- The web page lists tunnels under Tunnels.
- sshd must allow port forwarding. With `AllowTcpForwarding no`, requests fail and `lf tunnel` says so. Set it to `yes` (or `local`) in `/etc/ssh/sshd_config` and reload ssh.

## Confirmations

| confirmation | commands |
| ------------ | -------- |
| ask first | `apps rm`, `domains --rm/--set`, `server domain --rm/--clear`, `auth --rm-user/--off`, `firewall rm`, `undo`, `traefik rm`, `server rm`, `server uninstall` |
| type the name back | `apps rm`, `undo --all`, `server uninstall`, `users rm`, `prune --volumes` |

Domain and login changes are journaled; `lf undo` reverts them.
