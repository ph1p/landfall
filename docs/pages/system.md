# Server administration

Firewall, services, SSH keys, users and hardening on a server.
Every change is journaled; [History and undo](history.md) says what can be undone.

## Firewall

```sh
# rules + each listening port: open, limited, blocked, localhost only
lf firewall -s vps
lf firewall allow 51820/udp
lf firewall allow 5432 --from 10.0.0.0/8 --comment "db, lan only"

# goes before the allow rules, so it wins
lf firewall deny 8080

# numbers as `lf firewall` prints them
lf firewall update 3 --action deny

# or by text: lf firewall rm "allow 8080"
lf firewall rm 3

# enable installs ufw if needed and allows ssh first
lf firewall enable | disable
```

- Changes run as root or with sudo.
- Without sudo, landfall logs in as root with its key, as `deploy` does.
- landfall refuses a change that would block the ssh port, and `enable` while ports in use have no rule. `--force` overrides.
- Docker-published ports bypass ufw, so deny doesn't close them: bind them to `127.0.0.1` in their compose file.
- ufw stops at the first match, so `update`, `rm` and its undo keep the rule's position. `update` puts the old rule back if ufw rejects the new one.
- On a server with [tenants](tenants.md), `disable` refuses: their ports would be open to everyone. `--force` turns ufw off all the same.

```yuhwa
// why ufw does not close Docker-published ports
direction: right
legend: .server the server | .open reachable | .closed blocked

.server [blue]
.open [green]
.closed [red, shape: pill]

net "Internet" [shape: pill]
group host "Server" {
  ufw "ufw" .server [sub: "rules for host ports"]
  ssh "ssh, host services" .open
  blocked "Denied port" .closed
  nat "Docker NAT" .server [sub: "published ports"]
  app "Container :5432" .open [sub: "ports: 5432:5432"]
  local "Container on 127.0.0.1" .closed [sub: "ports: 127.0.0.1:5432:5432"]
}
net -> ufw
ufw -> ssh: allow
ufw -> blocked: deny
net -> nat: skips ufw [dashed]
nat -> app
nat --> local: not from outside
```

## Server system

```sh
# host name, time zone, clock, swap, Docker log limit, services, keys, whether fail2ban runs
lf system

# what landfall relies on (docker, ssh, fail2ban …) and failed ones; --all for every one
lf services

# also start, stop; asks first for docker, refuses ssh without --force
lf services restart docker

# journald, else the service's log file; -n lines
lf services logs fail2ban -f

# who may log in, per user; ★ is the key this machine uses
lf keys

# to the login user; --user root for another
lf keys add ~/.ssh/anna.pub

# by comment or (part of) the fingerprint
lf keys rm anna@laptop

# what fail2ban blocks, per jail (lf fail2ban, a built-in plugin)
lf bans

# lf fail2ban also bans, and sets ban times; see plugins.md
lf unban 203.0.113.9

# also ban web scanners from Traefik's access log; see plugins.md
lf fail2ban web on

# a swap file at /swapfile, on at boot; lf swap off removes it
lf swap 2G
lf hostname web-1
lf timezone Europe/Berlin

# cap Docker's json-file logs per container; --restart applies it now
lf log-limit 10m --files 3
```

- They need root or passwordless sudo, else root's key login. Services work with systemd and OpenRC.
- `lf keys add` and `lf keys rm` write `~/.ssh/authorized_keys` as its user, not as root.
  They refuse a `.ssh` or `authorized_keys` that is a symlink.
- All but `swap off` and `services restart` can be undone: `lf undo` stops a started service, puts a removed key back,
  bans an unbanned IP again, or restores the old name, zone or `daemon.json`.
- The log limit applies to containers created afterwards; Docker restarts only with `--restart`. Redeploy or restart apps to apply it.

## Users

One account per person or deploy job, with its own SSH keys, password and sudo:

```sh
# root and uid 1000+: sudo, password set or not, keys; --json
lf users

# or --generate-key (a pair at ~/.ssh/<server>_anna), --password
lf users add anna --key ~/anna.pub --sudo

# key only, no sudo
lf users add ci --key "ssh-ed25519 AAAA…"

# asks twice; --generate prints a new one once, --remove: key login only
lf users passwd anna

# landfall's rule in /etc/sudoers.d (checked with visudo); --off takes it away
lf users sudo anna --nopasswd

# with its home (--keep-home keeps it); asks you to type the name
lf users rm anna

# more keys, as for any user
lf keys add ~/anna2.pub -u anna
```

- They need root or sudo, as above, plus `useradd` or busybox's `adduser`.
  Without these, or where the system manages its own users (Synology DSM), `lf users` commands fail saying why and the web UI has no Users tab.
- landfall never removes root, its login user, or the login it manages users with, nor takes their sudo.
- Adding users and sudo changes can be undone. Removing users and passwords cannot: the journal keeps no hashes.
- Passwords reach the server on the script's stdin, never a command line.
- `lf users rm` refuses a [tenant](tenants.md): `lf tenant rm <user> --purge` removes it with its data.

## Security

```sh
# what is open on the server, and how to close it
lf security

# ssh (keys only), fail2ban and updates; or name the parts
lf harden

# asks first; refuses while a user logs in with a password only (--force)
lf harden ssh

# keys only, but the monitoring probe at 203.0.113.7 keeps its password login as root
lf harden ssh --allow-password root@203.0.113.7

# parts that run only when named
lf harden kernel time

# new pair at ~/.ssh/<server>_anna, its public key on the server
lf keys add --generate -u anna
```

- `lf security` doesn't warn about ufw being off behind an AWS, Google Cloud, Azure, Oracle or Alibaba firewall, nor about missing fail2ban with keys only.
- `lf harden ssh` always refuses while sshd refuses keys (`PubkeyAuthentication no`), even with `--force`.
- `lf harden ssh` and `lf setup` read sshd's log of the last 7 days (the journal, else `/var/log/auth.log`).
  A client that logged in with a password there, and never with a key from the same address, would be locked out:
  a monitoring probe, a backup job. They refuse and name it, for example `root from 203.0.113.7 (336 logins in 7 days)`.
  `--force` turns passwords off anyway.
- `--allow-password <user>@<address>` keeps password login for that client alone. It takes a network too
  (`monitor@10.0.0.0/24`) and repeats. Every other login stays on keys only.
  - It writes a `Match User … Address …` block to `/etc/ssh/sshd_config.d/90-landfall-passwords.conf`, before passwords go off.
  - It keeps the file only if `sshd -t` passes, each client really gets its password (`sshd -T -C`), and no other login's settings change.
  - Root gets `PermitRootLogin yes` only in its own block.
  - `lf undo` removes the file. Better still, give the client a key and drop the exception.
- `lf security` names such clients and offers keys only with an exception for each.
- `lf setup` and `lf server add` end with the same advice. The web UI's system tab has a button per fix.
- **Harden…** in the web UI's security card lets you tick the `lf harden` parts to run. The parts the advice asks for are ticked.
  With ssh ticked, **Keep passwords for** takes the `--allow-password` clients, filled in from the advice. The setup dialog has the same field.
- Each fix is journaled: `lf undo` takes it back.
- Automatic updates know apt (unattended-upgrades), dnf (dnf-automatic) and apk (a daily `apk upgrade` from cron).
- `lf security` checks:
  - ssh: password and root login, empty passwords, X11 forwarding;
  - accounts: accounts without a password, and accounts other than root with user id 0;
  - firewall, fail2ban, automatic updates, security updates waiting, a pending reboot;
  - kernel network settings (redirects, source routing, SYN cookies, reverse path filter) and kernel info leaks;
  - time sync;
  - app `.env` files that other accounts can read;
  - files in each app's live release that should not be there: `.env`, `.git`, private keys, agent settings
    (`.claude`, `.cursor`), database dumps, `.DS_Store` and the rest of the [exposure](plugins.md#exposure) list.
- Security updates waiting are counted from the package manager's cache (apt, dnf, yum, zypper), without network.
- Most findings have a fix: an `lf harden` part or `lf update --security`.
  Files in a release have none on the server: leave them out with `exclude` in `.landfall.json` and deploy again.
- `lf harden` without arguments runs ssh, fail2ban and updates. These parts run only when you name them:

| part | what it does |
|---|---|
| `ssh-options` | writes `/etc/ssh/sshd_config.d/01-landfall-options.conf`: `PermitEmptyPasswords no`, `X11Forwarding no` |
| `kernel` | writes `/etc/sysctl.d/90-landfall.conf` and loads it. The values keep Docker working |
| `time` | turns on time sync with `timedatectl` (systemd only) |
| `accounts` | locks empty passwords. The accounts' ssh keys keep working |
| `secrets` | makes app `.env` files readable by their owner only |

- `lf undo` takes each part back. For `kernel` it also puts the running values back.
- Installing security updates (`lf update --security`) cannot be undone.
- Without root or sudo, landfall only checks sshd's settings. It reads them from `sshd -T`, what sshd really uses: `Include` files count and the first value wins.
