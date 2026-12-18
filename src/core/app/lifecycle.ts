import type { Server } from "../lib/config";
import { currentRelease, projectName, type AppMeta } from "./meta";
import { appDomains } from "./routing";
import { AUTODEPLOY_FILES, autodeployMark } from "../deploy/autodeploy";
import { AUTOSCALE_FILES, autoscaleMark } from "./autoscale";
import { hookLines, hookVars, serverCall, type Skipper } from "./hooks";
import { backupName, backupTo, recreateFrom } from "./volumes";
import { appDir } from "./app";
import { builtImages, rmImage } from "./releases";
import { rmSplit } from "./switch";
import { cronMark } from "../server/cron";
import { runScript, shq, writeFileCmd } from "../ssh/ssh";
import { HELPER, PRELUDE } from "../ssh/templates";

/**
 * Make a Compose project landfall did not deploy an app: apps/<name>/current points at its
 * folder, so logs, restart and status work like for any app. Its files stay as they are.
 */
export async function adoptApp(s: Server, meta: AppMeta) {
  const dir = appDir(meta.name);
  await runScript(
    s,
    [
      PRELUDE,
      `[ -r ${shq(meta.adopted!)} ] && [ -x ${shq(meta.adopted!)} ] || { echo "$(id -un) cannot read "${shq(meta.adopted!)}"; adopt it as a user who can (lf server config)" >&2; exit 1; }`,
      `[ ! -e ${shq(dir)} ] || { echo "${dir} exists already" >&2; exit 1; }`,
      `mkdir -p ${shq(dir)} && cd ${shq(dir)}`,
      `ln -s ${shq(meta.adopted!)} current`,
      writeFileCmd("app.json", JSON.stringify(meta, null, 2) + "\n"),
      `record ${shq(`adopted ${meta.project} as app ${meta.name}`)} ${shq(`rm -rf ${dir}`)}`,
    ].join("\n"),
  );
}

export function removeLines(meta: AppMeta, o: { keepDir?: boolean; volumes?: boolean } = {}): string[] {
  const dir = appDir(meta.name);
  const v = o.volumes ? " -v" : "";
  const images = meta.adopted ? [] : meta.releases.flatMap((r) => builtImages(meta.name, r));
  // keepDir: the dir was there before landfall used it, so take out only landfall's files (.env is the caller's).
  const files = [
    "app.json",
    "current",
    "current.new",
    ...AUTODEPLOY_FILES,
    ...AUTOSCALE_FILES,
    ...meta.releases.map((r) => `releases/${r.id}`),
    ...(o.volumes ? ["volumes"] : []),
  ]
    .map(shq)
    .join(" ");
  const marks = [cronMark(meta.name), autodeployMark(meta.name), autoscaleMark(meta.name)].map((m) => `-e ${shq(m)}`).join(" ");
  return [
    `cd ${shq(dir)}`,
    `log ${shq(`stopping ${meta.name}`)}`,
    // Its files go either way: a container that would not stop is said, with how to find it.
    `{ [ -e current ] && (cd -P current && dc down --remove-orphans${v}); } >/dev/null 2>&1 || dc -p ${shq(projectName(meta))} down --remove-orphans${v} >/dev/null 2>&1 || log ${shq(`could not stop ${meta.name}'s containers: docker ps --filter label=com.docker.compose.project=${projectName(meta)}`)}`,
    ...images.map(rmImage),
    rmSplit(meta.name),
    // Scheduled backups stop with the app; those already made stay with the volumes.
    // So do auto-deploys and autoscaling.
    `! command -v crontab >/dev/null || ! crontab -l 2>/dev/null | grep -qF ${marks} || crontab -l | grep -vF ${marks} | crontab - || true`,
    // The containers' users own the volumes' files (postgres is 999): a container deletes them, no sudo needed.
    ...(o.volumes ? [`[ ! -d volumes ] || docker run --rm -q -v "$PWD/volumes:/v" ${HELPER} find /v -mindepth 1 -delete`] : []),
    ...(o.keepDir
      ? [`rmf ${files}`, "rmdir releases 2>/dev/null || true"]
      : // The backups stay (lf volume backup, and lf apps rm --volumes saves each volume there), and the volumes unless deleted.
        [
          `for f in * .[!.]* ..?*; do { [ -e "$f" ] || [ -L "$f" ]; } && [ "$f" != backups ] && ${o.volumes ? "" : '[ "$f" != volumes ] && '}rmf "$f" || true; done`,
          "cd /",
          `rmdir ${shq(dir)} 2>/dev/null || true`,
        ]),
  ];
}

/**
 * Deletes an app for good: its releases are gone, so this cannot be undone. Named volumes
 * (databases, uploads) stay unless `volumes`. An adopted app's own folder is left alone.
 */
/**
 * vols: the app's volumes, deleted with it (--volumes). Each is backed up to its backups folder first and
 * journaled, so lf undo brings them back; a backup that fails stops it all before anything is gone.
 */
/** Removes an app; with `hooks`, the current release's predestroy runs first (minus what it skips). */
export async function removeApp(s: Server, meta: AppMeta, o: { vols?: { name: string; key: string }[]; hooks?: Skipper } = {}) {
  const r = meta.adopted ? undefined : currentRelease(meta);
  const hook = o.hooks && serverCall(r?.hooks, "predestroy", o.hooks, hookVars(meta.name, { release: r }));
  const what = `removed app ${meta.name} (${appDomains(meta).join(", ") || "no domains"})${o.vols ? " and its volumes" : ""}${o.hooks?.note() ?? ""}`;
  const dir = appDir(meta.name);
  const now = new Date();
  const saves = (o.vols ?? []).flatMap((v) => {
    const name = backupName(v.key, now, "before-rm");
    const file = `${dir}/backups/${name}`;
    return [
      `log ${shq(`saving ${v.key} to ${file}`)}`,
      backupTo(v.name, shq(file)),
      `record ${shq(`delete volume ${v.key} of ${meta.name} (backup ${name})`)} ${shq(recreateFrom(v.name, v.key, projectName(meta), file))}`,
    ];
  });
  // predestroy first, in the running container: what fails stops the removal before anything is gone.
  const head = [
    ...(hook ? [`cd ${shq(dir)}`, ...hookLines(hook, "exec", "current")] : []),
    ...(saves.length ? [`cd ${shq(dir)} && mkdir -p backups`, ...saves] : []),
  ];
  await runScript(s, [PRELUDE, ...head, ...removeLines(meta, { volumes: !!o.vols }), `record ${shq(what)}`].join("\n"));
}
