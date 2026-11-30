# Lifecycle hooks

Hooks run commands at fixed points of a deploy, a rollback and a removal.
They work for any project, in any language.
Declare them in one of two places:

- `.landfall.json`: each hook is a shell command. Use this for any project.
- `package.json`: each hook names an npm script. Use this for a Node.js project that already has the scripts.

## In `.landfall.json`

A hook is a shell command or a list of them.

```json
{
  "name": "shop",
  "hooks": {
    "prebuild": ["composer validate", "vendor/bin/phpunit"],
    "release": "php artisan migrate --force",
    "verify": "curl -fsS $LANDFALL_URL/up",
    "onfailure": "./scripts/notify.sh",
    "predestroy": "php artisan backup:run"
  }
}
```

- Local hooks (`prebuild`, `postbuild`, `predeploy`, `onfailure`) run with `sh` in the folder of `.landfall.json`.
- Server hooks run with `sh -c` in the site's container, in its working directory.
  The command must exist in the image: `php`, `python`, `curl` and so on.
- Server hooks get no input: their stdin is empty. A command that asks a question gets end of file, so pass its answer as a flag.
- `lf deploy` keeps the `hooks` key when it updates `.landfall.json`.
- An [environment](reference.md#landfalljson) can set its own `hooks`. They replace the project's hooks for that environment.

## In `package.json`

A hook is a script name or a list of them.
landfall runs them with the project's package manager (from the lockfile): npm, pnpm, yarn or bun.

```json
{
  "scripts": {
    "lint": "eslint .",
    "typecheck": "tsc --noEmit",
    "test": "vitest run",
    "db:migrate": "prisma migrate deploy",
    "smoke": "node scripts/smoke.mjs",
    "notify": "node scripts/notify.mjs",
    "backup": "node scripts/backup.mjs"
  },
  "landfall": {
    "hooks": {
      "prebuild": ["lint", "typecheck"],
      "predeploy": "test",
      "release": "db:migrate",
      "verify": "smoke",
      "postdeploy": "notify",
      "onfailure": "notify",
      "predestroy": "backup"
    }
  }
}
```

- A script missing from `scripts` is an error before anything runs.
- The `landfall` section can also hold the [project settings](reference.md#landfalljson).

## Rules for both

- A list runs in order and stops at the first failure.
- On the server, a hook's commands or scripts share one container.
- An unknown hook is an error before anything runs.
- Declare hooks in one file only. Hooks in both files are an error.

## The hooks

| hook | runs | where | when it fails |
|---|---|---|---|
| `prebuild` | before the build | this machine | the deploy stops |
| `postbuild` | after the build | this machine | a warning |
| `predeploy` | before anything is sent to the server | this machine | the deploy stops |
| `release` | once, after the new release is built, before it starts | a one-off container of the new release | the deploy stops; the previous release keeps running |
| `verify` | after the new release started | the running container | the previous release comes back |
| `postdeploy` | after `verify` | the running container | a warning |
| `onfailure` | when the deploy fails at any step | this machine | a warning |
| `prerollback` | before `lf rollback` switches | the running (old) release's container | the rollback stops |
| `postrollback` | after `lf rollback` switched | the restored release's container | a warning |
| `predestroy` | before `lf sites rm` removes anything | the running container | nothing is removed |

A `predeploy` hook can run `lf exposure check`. It stops the deploy when the upload would send secrets, agent settings or database dumps. See [Plugins](plugins.md#exposure).

- The `pre` hooks, `release` and `verify` stop what they guard.
- The `post` hooks and `onfailure` only report. A failing `onfailure` does not run itself again.

## The lifecycle

```yuhwa
direction: down
rank-gap: 36
legend: .local this machine | .server the server | --> on failure

.local [purple]
.server [blue]
.stop [red, shape: pill]

group deploy "lf deploy" {
  prebuild .local -> build .local -> postbuild .local -> predeploy .local
  predeploy -> upload .server -> remote "build on the server" .server -> release .server -> start .server -> verify .server -> postdeploy .server
  stopped "Stop" .stop
  previous "Previous release back" .stop
  onfailure .local [sub: "after any failure"]
  release --> stopped: fails
  verify --> previous: fails
  previous --> onfailure
  stopped --> onfailure
}

group rollback "lf rollback" {
  prerollback .server [sub: "old release"] -> switch .server -> postrollback .server [sub: "restored release"]
}

group destroy "lf sites rm" {
  predestroy .server -> delete "stop and delete" .server
}
```

## Where server hooks run

`release`, `verify`, `postdeploy`, `prerollback`, `postrollback` and `predestroy` run in the site's container on the server.
That is the service serving the site's domains, else the one landfall builds.
Shell commands need their programs in that container's image.
npm script hooks need the scripts and the package manager, as an app image built from the project has.
Lacking the package manager, landfall uses `npm`.

A Compose site with several services can name one.
Each file names the service of its own hooks: `hookService` in `.landfall.json`, `landfall.service` in `package.json`.

```json
{
  "hookService": "web",
  "hooks": {
    "release": "./manage.py migrate"
  }
}
```

```json
{
  "landfall": {
    "service": "web",
    "hooks": {
      "release": "db:migrate"
    }
  }
}
```

A static site runs in nginx, without `package.json`.
With npm script hooks, it can use only `prebuild`, `postbuild`, `predeploy` and `onfailure`.
Shell commands from `.landfall.json` can also run on the server, with the tools of the nginx image (`sh`, `wget`).

`release` runs once in a one-off container of the new release (`docker compose run --rm`), however many replicas the service has.
Traefik never routes to it. Its dependencies, like a database, start first.

Each release keeps its server hooks in the site's `site.json`, so `lf rollback` and `lf sites rm` run them from any folder.

## On a group of servers

A [group deploy](group-deploy.md) runs `release` and `postdeploy` once, on the primary.
`verify` runs on each server.
To run `release` or `postdeploy` on every server, write the hook as an object with `"on": "all"`:

```json
{
  "servers": ["vps1", "vps2"],
  "hooks": {
    "release": "./manage.py migrate",
    "postdeploy": { "run": "./warm-cache.sh", "on": "all" }
  }
}
```

- `run` takes a command or a list, like the short form. In `package.json`, it names scripts.
- `"on": "primary"` is the default.
- `postdeploy` with `"on": "all"` runs on each server once every server runs the release.
- `on` is refused on the other hooks. Local hooks run once on this machine; `verify` always runs on each server.
- A deploy to one server ignores `on`.

## Environment variables

Every hook gets these:

| variable | value |
|---|---|
| `LANDFALL_HOOK` | the hook's name |
| `LANDFALL_DEPLOYMENT_ID` | the run's id, as `lf history` shows it |
| `LANDFALL_PROJECT` | the site's name |
| `LANDFALL_SERVER` | the server's name (hooks on this machine, and server hooks in a group deploy) |
| `LANDFALL_RELEASE` | the release id (server hooks) |
| `LANDFALL_VERSION` | the git commit; without one, server hooks get the release id |
| `LANDFALL_TAG` | the git tag the release was deployed as, if any (see [Git deploys](git.md)) |
| `LANDFALL_PREVIOUS_VERSION` | the version that ran before (server hooks of a redeploy and a rollback) |
| `LANDFALL_URL` | the app inside its container, like `http://127.0.0.1:3000` (`verify`, `postdeploy`, `postrollback`) |
| `LANDFALL_FAILED_STEP` | what failed: the hook's name, or `build`, `deploy` (`onfailure`) |
| `LANDFALL_FAILED_HOOK` | the hook that failed, if one did (`onfailure`) |
| `LANDFALL_ERROR` | the error message (`onfailure`) |
| `LANDFALL_SERVERS` | the group's servers, like `vps1,vps2` (a [group deploy](group-deploy.md)) |
| `LANDFALL_FAILED_SERVER` | the server of the group where the deploy failed (`onfailure`) |

Server hooks also get the service's own environment, so `release` reaches the app's database.

## Skipping hooks

```sh
lf deploy --skip-hook verify            # without the verify hook; repeatable, any hook
lf deploy --skip-hooks                  # without any hook
lf rollback --skip-hook prerollback
```

The output and the journal (`lf history`) name skipped hooks.

## In the web UI

- The deploy dialog lists the folder's hooks, where each runs and when.
- Broken hooks show their error there, before the deploy fails on them.
- Each hook has a box in the dialog. Untick one to skip it this once (`--skip-hook <name>`).
- Redeploy, Roll back, Switch to this and Delete offer the same boxes for the hooks they would run.
- A site's details show the live release's hooks; each release row names its hooks.

## Output and failures

Hook output goes to the deploy log, on stderr.
A failing hook is named: `hook verify failed: npm run smoke`, or `hook verify failed: curl -fsS $LANDFALL_URL/up`.

A local hook may run for 30 minutes. Then it is stopped, and it fails like any other hook.
The same limit holds for installing the dependencies of a clean export (`--ref`, `--tag`).
Set `LANDFALL_HOOK_TIMEOUT` (seconds) to change it:

```sh
# allow local hooks an hour
LANDFALL_HOOK_TIMEOUT=3600 lf deploy
```

The new release replaces the old one in place; no second copy runs.

- A failing `verify` brings the previous release back. A new site has none: it stays, and `lf undo` removes it.
- `release` runs while the old release still serves traffic, and a failing `verify` does not undo it.
  Write migrations the previous release can run with: add columns before the code uses them, drop them a release later.

## Examples

```sh
# scripts/notify.sh: onfailure, from .landfall.json
curl -fsS -X POST "$CHAT_WEBHOOK" -d "text=$LANDFALL_PROJECT: deploy failed at $LANDFALL_FAILED_STEP"
```

```js
// scripts/smoke.mjs: verify that the app answers
const res = await fetch(`${process.env.LANDFALL_URL}/health`);
if (!res.ok) throw new Error(`health check: ${res.status}`);
```

```js
// scripts/notify.mjs: postdeploy and onfailure
const text = process.env.LANDFALL_FAILED_STEP
  ? `${process.env.LANDFALL_PROJECT}: deploy failed at ${process.env.LANDFALL_FAILED_STEP}`
  : `${process.env.LANDFALL_PROJECT}: ${process.env.LANDFALL_VERSION} is live`;
await fetch(process.env.CHAT_WEBHOOK, { method: "POST", body: JSON.stringify({ text }) });
```
