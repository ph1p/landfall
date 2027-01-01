import { currentRelease, hasLogins, projectName, SECRETS_DIR, type Release, type AppMeta, volumeDir } from "./meta";
import { overrideYaml, PIN_MARK, pinYaml, splitFile } from "./override";
import { wantedReplicas } from "./scale";
import { hookLines, type HookCall } from "./hooks";
import { appDir } from "./app";
import { shq, writeFileCmd } from "../ssh/ssh";
import { DYNAMIC_DIR, HAS_LB_ONLY, HAS_LOGIN_PAGE, JOURNAL, OWN_TRAEFIK, PROXY_FILE, type Proxy } from "../ssh/templates";

/** Hooks of one app change, each run in the app's container. */
export interface AppHooks {
  /** In the running container, before the switch (prerollback). */
  pre?: HookCall;
  /** In a one-off container of the new release, before the switch (release). */
  release?: HookCall;
  /** In the new container once it runs (verify). */
  verify?: HookCall;
  /** In the new container once it runs and was verified; only reports (postdeploy, postrollback). */
  post?: HookCall;
}

// Not the script on stdin: Compose asks there, e.g. to recreate a volume whose configuration changed.
const UP = "dc up -d --wait --wait-timeout 300 --remove-orphans </dev/null";
/** Seconds after a start that the containers must keep running: a crash at boot shows by then. */
export const SETTLE = 5;

/** Where an app's traffic splits live for Traefik's file provider. */
export const splitPath = (app: string) => `${DYNAMIC_DIR}/app-${app}.yml`;
export const rmSplit = (app: string) => `[ ! -e ${shq(splitPath(app))} ] || _as ${DYNAMIC_DIR} rm -f ${shq(splitPath(app))}`;

/** Shell that writes the app's traffic splits for Traefik's file provider, or removes them; splits need landfall's own Traefik. */
export function splitLines(meta: AppMeta, release: Release, write: Writer = writeFileCmd): string[] {
  const path = splitPath(meta.name);
  const text = meta.adopted ? undefined : splitFile(meta, release);
  if (!text) return [rmSplit(meta.name)];
  return [
    `{ [ ! -f ${PROXY_FILE} ] && ${OWN_TRAEFIK}; } || { echo ${shq(`${meta.name} splits its traffic by weight, which needs landfall's own Traefik (its file provider): lf traefik setup, or drop x-landfall.weight`)} >&2; exit 1; }`,
    // Traefik watches the directory and must never read half a file.
    write(path, text),
  ];
}

/**
 * Shell for x-landfall.update: rolling: start the rest first, then per rolling service whose config or image
 * changed, new containers beside the old ones; once they run (and are healthy), the old ones go. Traefik
 * balances over both in between. Nothing for a service with no container yet, or none wanted.
 */
function rollLines(meta: AppMeta, release: Release, failed: string[] = []): string[] {
  const rolling = release.services.filter((s) => s.update === "rolling");
  if (!rolling.length) return [];
  const others = release.services.filter((s) => s.update !== "rolling").map((s) => shq(s.name));
  const fail = [...failed, "exit 1"];
  const lines = others.length
    ? [
        `log "starting ${meta.name}'s other services before rolling ${rolling.map((s) => s.name).join(", ")}"`,
        `(cd -P current && dc up -d --wait --wait-timeout 300 --no-deps ${others.join(" ")} </dev/null) || { log "${meta.name} did not start:"; (cd -P current && dc ps -a >&2) || true; ${fail.join("; ")}; }`,
      ]
    : [];
  // One call for every rolling service's configuration hash: "<service> <hash>" lines.
  lines.push(`hashes=$(cd -P current && dc config --hash ${shq(rolling.map((s) => s.name).join(","))})`);
  for (const s of rolling) {
    const svc = shq(s.name);
    const want = wantedReplicas(meta, s);
    if (want < 1) continue;
    lines.push(
      `old=$(cd -P current && dc ps -q ${svc}) || old=""`,
      `n=$(printf '%s\n' "$old" | grep -c . || true)`,
      `roll=0`,
      `if [ "$n" -gt 0 ]; then`,
      `  h=$(printf '%s\n' "$hashes" | awk -v s=${svc} '$1 == s {print $2}')`,
      `  ref=$(docker inspect -f '{{.Config.Image}}' $(printf '%s\n' "$old" | head -1))`,
      `  img=$(docker image inspect -f '{{.Id}}' "$ref" 2>/dev/null || true)`,
      // Rolls when any running container has another configuration or image than the release wants.
      `  [ -z "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}} {{.Image}}' $old | grep -vxF "$h $img")" ] || roll=1`,
      `fi`,
      `if [ "$roll" = 1 ]; then`,
      `  log ${shq(`rolling ${s.name}: ${want} new container${want > 1 ? "s" : ""} beside the running ones`)}`,
      `  (cd -P current && dc up -d --no-deps --no-recreate --scale ${svc}=$((n + ${want})) ${svc} </dev/null) || { ${fail.join("; ")}; }`,
      `  new=$(cd -P current && dc ps -q ${svc} | grep -vxF "$old" || true)`,
      // No new container (compose scaled nothing): wait_ready would pass on no ids and the old ones would be stopped.
      `  if [ -z "$new" ]; then`,
      `    log ${shq(`${s.name}: no new container started; the old ones keep serving`)}`,
      ...fail.map((l) => `    ${l}`),
      `  fi`,
      `  if ! wait_ready 300 $new; then`,
      `    log ${shq(`${s.name}'s new containers did not get ready; the old ones keep serving:`)}`,
      `    for c in $new; do docker logs --tail 30 "$c" >&2 || true; done`,
      `    docker rm -f $new >/dev/null || true`,
      ...fail.map((l) => `    ${l}`),
      `  fi`,
      // Traefik stops sending to a container once it stops; requests on the way may drop unless the app drains them.
      `  docker stop -t 30 $old >/dev/null && docker rm $old >/dev/null`,
      `fi`,
    );
  }
  return lines;
}

/**
 * Shell that starts the Compose project in `current`, printing its state and logs if it does not come up;
 * then `failed` runs (outside the `||`, where set -e would be ignored) and the script exits 1.
 * `only` limits it to these services (with --no-deps).
 */
const upLines = (name: string, failed: string[] = [], only: string[] = []) => [
  `log "starting ${name}: waits up to 5 minutes for its containers to run (and be healthy, if they have a healthcheck)"`,
  `up=1; (cd -P current && ${only.length ? UP.replace(" </dev/null", ` --no-deps ${only.map(shq).join(" ")} </dev/null`) : UP}) || { up=0; log "${name} did not start:"; (cd -P current && dc ps -a >&2; dc logs --tail 30 >&2) || true; }`,
  // Up and running is not yet working: a container that crashes at once and restarts (restart: unless-stopped) passes --wait.
  `[ "$up" = 0 ] || (cd -P current && settled ${SETTLE}${only.map((s) => ` ${shq(s)}`).join("")}) || { up=0; log "${name} did not keep running"; }`,
  `if [ "$up" = 0 ]; then`,
  ...failed,
  `exit 1`,
  `fi`,
];

/** Shell that writes a file: writeFileCmd, or plainWrite where the text must stay readable in the script. */
export type Writer = (path: string, text: string, mode?: string) => string;
/** A Writer with the text in the script as it is (quoted), not base64: autodeploy.sh fills in placeholders in it. */
export const plainWrite: Writer = (path, text, mode) => `printf '%s' ${shq(text)} | _put ${shq(path)}${mode ? ` ${mode}` : ""}`;

export interface AppLinesOpts {
  env?: string;
  /** Files of the app's folder to write (null: remove), e.g. `.secrets/KEY`; undo puts them back. */
  files?: Record<string, string | null>;
  /** Services to recreate after it starts: what they read from a changed file is not seen otherwise. */
  recreate?: string[];
  /** docker compose build the release's services that build (deploy). */
  build?: boolean;
  /** docker compose pull its images first (deploy). */
  pull?: boolean;
  /** package.json hooks: what fails of pre, release and verify puts the app back like a failed start. */
  hooks?: AppHooks;
  /** Shell after the build and pull, before anything that changes the running app (journal it). */
  before?: string[];
  /** Shell when it does not start (put the previous release back). */
  failed?: string[];
  /** How files are written (default writeFileCmd). */
  write?: Writer;
  /** Shell that writes app.json, in place of writing meta. */
  json?: string[];
}

/**
 * Shell that gets a release ready to build or start, changing nothing the running app reads: the release's override
 * and secrets link, its volume folders, and the new .env as .env.new. `dc` runs compose with that .env, `bail` stops.
 */
function stageLines(meta: AppMeta, proxy: Proxy, env: string | undefined, write: Writer) {
  const dir = appDir(meta.name);
  const release = currentRelease(meta)!;
  const rel = shq("releases/" + meta.current);
  const project = projectName(meta);
  const lines = [
    `mkdir -p ${shq(dir)} && cd ${shq(dir)}`,
    // Compose finds containers by project name alone: one started elsewhere under the same name would be
    // recreated or removed by this app's 'up --remove-orphans'.
    `here=$(pwd -P)/`,
    `other=$(docker ps -a --filter ${shq(`label=com.docker.compose.project=${project}`)} --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null | while read -r d; do case "$d/" in ("$here"*) ;; (*) echo "\${d:-a container without a folder}"; break ;; esac; done || true)`,
    `[ -z "$other" ] || { echo ${shq(`a Compose project named ${project} already runs from`)} "$other:" ${shq(`deploying would replace its containers. Pick another app name, or make it an app with lf adopt ${project}`)} >&2; exit 1; }`,
    // Its routers name landfall's own Traefik's lb-only: without it Traefik would drop them.
    ...(release.services.some((s) => s.tls === "lb")
      ? [
          `${HAS_LB_ONLY} || { echo ${shq(`${meta.name} serves plain HTTP to a load balancer (x-landfall.tls: lb), which needs landfall's own Traefik, set up by this version: lf traefik setup`)} >&2; exit 1; }`,
        ]
      : []),
    // Without the plugin Traefik would drop the routers that use it: the app would answer 404.
    ...(meta.form && hasLogins(meta)
      ? [
          `${HAS_LOGIN_PAGE} || { echo ${shq(`${meta.name} asks for its login on a page, which landfall's Traefik here does not have: lf auth ${meta.name} --form loads it`)} >&2; exit 1; }`,
        ]
      : []),
    env !== undefined ? writeFileCmd(".env.new", env, "600") : "[ -e .env ] || { touch .env && chmod 600 .env; }",
    // Releases from before .secrets get the link too, so a rollback still finds them.
    ...(meta.adopted
      ? []
      : [`[ -d ${SECRETS_DIR} ] || install -d -m 700 ${SECRETS_DIR}`, `(cd -P ${rel} && ln -sfn ../../${SECRETS_DIR} ${SECRETS_DIR}) || exit 1`]),
    `(cd -P ${rel} && ${write("compose.override.yaml", overrideYaml(meta, release, proxy))}) || { rm -f .env.new; exit 1; }`,
    // Once per release, and only if Compose can merge it: the override stays what landfall runs.
    ...(meta.adopted
      ? []
      : [
          `(cd -P ${rel} && { grep -qxF ${shq(PIN_MARK)} compose.yaml || { ${write(".pin.yaml", pinYaml(meta, release))} && dc -f compose.yaml -f .pin.yaml config --no-interpolate --no-path-resolution --no-normalize >.pinned.yaml 2>/dev/null && { printf '%s\\n' ${shq(PIN_MARK)}; cat .pinned.yaml; } >compose.yaml; }; rm -f .pin.yaml .pinned.yaml; }) || true`,
        ]),
    // The override binds them there: Docker cannot create a volume on a folder that is not.
    ...(meta.adopted ? [] : (meta.volumes ?? []).map((k) => `mkdir -p ${shq(volumeDir(meta.name, k))}`)),
  ];
  // Interpolated with the new .env (the release's .env links the live one).
  const dc = env !== undefined ? "dc --env-file ../../.env.new" : "dc";
  const bail = env !== undefined ? "{ rm -f .env.new; exit 1; }" : "exit 1";
  return { lines, release, rel, dc, bail };
}

/**
 * docker compose build of the release's services that build; none when no service does. Not -q: a build can take
 * minutes, and its steps show it is getting somewhere.
 */
const buildStep = (name: string, r: Release, rel: string, dc: string, bail: string) =>
  r.services.some((s) => s.build) ? [`log "building ${name}"`, `(cd -P ${rel} && ${dc} build --pull) || ${bail}`] : [];

/** Build cache stays a week, for fast rebuilds: older layers only fill the disk. */
export const PRUNE_BUILD_CACHE = `docker builder prune -f --filter until=168h >/dev/null 2>&1 || true`;

/** docker compose pull of the release's images that do not build. */
const pullStep = (name: string, rel: string, dc: string, bail: string) => [
  `log "pulling images of ${name}"`,
  `(cd -P ${rel} && ${dc} pull --ignore-buildable >&2) || ${bail}`,
];

/** Marks a service and the digest its image came as on a script's stdout (digestLines). */
export const PIN = "PIN";

/**
 * Shell that prints the digest each pulled service's image came as: `PIN<tab>service<tab>repo@sha256:…` lines. The
 * digest is the one of the image's own repository; an image already named by digest has none.
 */
const digestLines = (r: Release, rel: string, dc: string) => {
  const pulled = r.services.filter((s) => !s.build).map((s) => shq(s.name));
  if (!pulled.length) return [];
  return [
    `for svc in ${pulled.join(" ")}; do`,
    `  img=$(cd -P ${rel} && ${dc} config --images "$svc" | head -n 1) || continue`,
    `  case "$img" in ""|*@*) continue ;; esac`,
    `  ds=$(docker image inspect -f '{{join .RepoDigests " "}}' "$img" 2>/dev/null) || continue`,
    `  pin=; for d in $ds; do [ -n "$pin" ] || pin=$d; case "$img" in "\${d%@*}"|"\${d%@*}":*) pin=$d; break ;; esac; done`,
    `  [ -z "$pin" ] || printf '${PIN}\\t%s\\t%s\\n' "$svc" "$pin"`,
    `done`,
  ];
};

/**
 * Shell that builds and pulls meta.current's images without switching to it, so a group has them on every server before
 * any server switches. The running app keeps its .env and its release. A release without digests yet prints the ones
 * it pulled (digestLines): the group's primary does, and the release keeps them, so the others pull the same images.
 */
export function readyLines(meta: AppMeta, proxy: Proxy, env: string | undefined, o: { build?: boolean }): string[] {
  const { lines, release, rel, dc, bail } = stageLines(meta, proxy, env, writeFileCmd);
  const build = o.build ? buildStep(meta.name, release, rel, dc, bail) : [];
  return [
    ...lines,
    ...build,
    ...pullStep(meta.name, rel, dc, bail),
    ...(release.digests ? [] : digestLines(release, rel, dc)),
    "rm -f .env.new",
    ...(build.length ? [PRUNE_BUILD_CACHE] : []),
  ];
}

/**
 * Shell that writes an app's files for meta.current, points `current` at it and starts it.
 * Until the build and pull are done nothing the running app reads changes: the new .env waits in .env.new.
 */
export function appLines(meta: AppMeta, proxy: Proxy, o: AppLinesOpts = {}): string[] {
  const write = o.write ?? writeFileCmd;
  const { lines, release, rel, dc, bail } = stageLines(meta, proxy, o.env, write);
  if (o.build) lines.push(...buildStep(meta.name, release, rel, dc, bail));
  if (o.pull) lines.push(...pullStep(meta.name, rel, dc, bail));
  lines.push(
    ...(o.before ?? []),
    ...(o.env !== undefined ? ["mv -f .env.new .env"] : []),
    // Secrets are 644 so a container's non-root user reads them; the folder (700) keeps others on the host out.
    ...Object.entries(o.files ?? {}).map(([f, text]) =>
      text === null ? `rm -f ${shq(f)}` : writeFileCmd(f, text, f.startsWith(`${SECRETS_DIR}/`) ? "644" : "600"),
    ),
  );
  // With the new .env in place, before the switch: what fails goes back like a failed start.
  lines.push(...hookLines(o.hooks?.pre, "exec", "current", o.failed), ...hookLines(o.hooks?.release, "run", rel, o.failed));
  // app.json only now, with the switch: a failed build or pull leaves it naming the release that still runs.
  lines.push(...(o.json ?? [write("app.json", JSON.stringify(meta, null, 2) + "\n")]));
  // Swapped in one rename, so `current` always points at a whole release.
  lines.push(
    `ln -sfn ${rel} current.new && mv -Tf current.new current`,
    ...splitLines(meta, release, write),
    ...rollLines(meta, release, o.failed),
    // After a roll, only the rolling services: rollLines started the others already.
    ...upLines(
      meta.name,
      o.failed,
      release.services.filter((s) => s.update === "rolling").map((s) => s.name),
    ),
  );
  if (o.recreate?.length)
    lines.push(
      `log ${shq(`recreating ${o.recreate.join(", ")}`)}`,
      `if ! (cd -P current && ${UP} --force-recreate --no-deps ${o.recreate.map(shq).join(" ")}); then`,
      ...(o.failed ?? []),
      `exit 1`,
      `fi`,
    );
  lines.push(...hookLines(o.hooks?.verify, "exec", "current", o.failed), ...hookLines(o.hooks?.post, "exec", "current"));
  return lines;
}

/**
 * appLines' before and failed: journal the switch once built, with `undo` (shell words that make the undo
 * shell) as its undo; a start that fails puts the app back right away (back), or leaves a new app for lf undo.
 */
export function switchJournal(name: string, what: string, undo: string, back: boolean): Pick<AppLinesOpts, "before" | "failed"> {
  // Journaled once built, before the switch: an app that fails to start is still put back by undo.
  // Its journal line is known only if no one else wrote one in between; then the rollback marks it undone.
  const count = `$(wc -l 2>/dev/null <${JOURNAL} || echo 0)`;
  return {
    before: [`undo=${undo}`, `jn=${count}`, `record ${shq(what)} "$undo"`, `jl=${count}; [ "$((jl))" -eq "$((jn + 1))" ] || jl=""`],
    failed: back
      ? [
          `set +e; ( set -e; eval "$undo" ); rc=$?; set -e`,
          `if [ "$rc" = 0 ]; then [ -z "$jl" ] || _journal undo "$jl" ""; log ${shq(`${name} is back as it was`)}`,
          `else log ${shq(`could not put ${name} back as it was: lf undo`)}; fi`,
        ]
      : [`log ${shq(`lf undo removes ${name}`)}`],
  };
}
