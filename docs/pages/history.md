# History and undo

Every change landfall makes on a server is written to a journal there. `lf history` shows it, `lf undo` reverts it.

landfall appends every change to `/opt/landfall/journal.log` on the server: when, which local user and command, what changed, and the shell that reverts it.

```sh
lf history -s vps       # newest first; ↺ undoable, · not undoable, ✓ already undone
lf undo -s vps          # revert the latest run with something left to undo
lf undo 4 -s vps        # run #4
lf undo 4.2 -s vps      # only its second step
lf undo --all -s vps    # everything, newest first
```

| undoable | not undoable |
|---|---|
| setup (packages and Docker stay installed) | `apps rm`: it deletes the app's volumes for good (`--volumes` backs them up first) |
| firewall rules, and turning it on or off | a firewall rule that replaced an existing one |
| deploys and rollbacks: previous release and env | `volume backup rm` |
| env and secret changes, stop and start, domains, logins | restarts |
| Traefik setup, `traefik use`, `traefik access-log on/off`, `traefik strict-tls on/off`, `traefik rm` | package upgrades |
| image and compose updates | |
The full list is in [Scripts, CI and AI agents](automation.md#what-cannot-be-undone).

In the web UI, a server's **History** section lists the same runs. A step that cannot be undone carries a *not reversible* tag. A step's own **undo** shows when you point at it or tab to it; on a touch screen it always shows.

## How undo works

```yuhwa
// a run records each step with its undo shell; lf undo runs them backwards
direction: right
legend: .local this machine | .server the server

.local [purple]
.server [blue]

deploy "lf deploy shop" .local [sub: "run 4"]
journal "journal.log" [caps: true, meta: "on the server"] {
  4.1 write .env || undo: put the old .env back
  4.2 switch release || undo: previous release
}
undo "lf undo 4" .local
u2 "undo 4.2" .server [sub: "previous release back"]
u1 "undo 4.1" .server [sub: "old .env back"]

deploy -> journal: record each step
undo -> journal: reads run 4
journal -> u2: newest first
u2 -> u1
```

- Steps revert newest first, each as the user that made it. The first failure stops the rest.
- Undo of an older run is refused while a later run changed the same app, Traefik or file. Undo the later one first, or pass `--force`.
- Undo keeps a user while runs made as that user would stay.
- Undoing only `lf setup` on a server with apps is refused: the deploy user owns them. Undo the later runs first, use `--all`, or pass `--force`.
- Removing the user landfall logs in as needs another login: root's key login, or the admin's. landfall checks this before the first step, so nothing is left half undone. Afterwards lf logs in as that user.
- Apart from that login, undo changes only the server. Local `~/.config/landfall` and `.landfall.json` stay as they are.
- Overwritten files are backed up as `.<name>.landfall-<run>-<n>`; the newest 10 per file are kept.
- Two undos on one server wait for each other. A step already undone is skipped.
- Undo runs nothing as root while someone who cannot become root could write the journal. That means `/opt/landfall` or `journal.log` is a symlink, or is owned or writable by a user outside root, docker, sudo, wheel and admin.
- On a group, `lf history` lists every server's runs and `lf undo <run id>` reverts a run on every server that has it ([Several servers](multi-server.md#history-and-undo)).
