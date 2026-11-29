import { basename } from "node:path";
import type { Server } from "../lib/config";
import { c, fail, info, ok, step, warn } from "../lib/term";
import { CRON_RUNNING, cronChange, cronMark, cronMinute } from "../server/cron";
import { runScript, shq, writeFileCmd } from "../ssh/ssh";
import { HELPER, PRELUDE } from "../ssh/templates";
import { projectName } from "./meta";
import { lockSite, requireSite, siteDir } from "./site";
import { backupName, backupTo, dbPaused, recreateFrom, STAMP_GLOB, tarOut, type Volume } from "./volumes";

// The server side of lf volume backup --schedule and lf volume rm: the scripts they run, built and sent from here.

const EVERY: Record<string, (m: number) => string> = { hourly: (m) => `${m} * * * *`, daily: (m) => `${m} 3 * * *`, weekly: (m) => `${m} 3 * * 0` };

/**
 * The script a schedule runs: every volume of the Compose project into a .tar.gz next to it, then all but the
 * newest `keep` of each volume's timestamped backups (not those like `-before-push`) deleted, then with an offsite
 * target the folder's .tar.gz files mirrored there. Plain sh. Keep and target are its arguments too: the crontab line
 * says all it does, so lf undo of a schedule change is whole. Each run ends with one status line in backup.log
 * (`<UTC time> ok` or `<UTC time> failed: <volumes, offsite>`): lf volumes shows the last.
 */
export const backupScript = (project: string, keep: number, offsite = "") => `#!/bin/sh
# Written by landfall (lf volume backup --schedule). Runs without it too: sh backup.sh [keep] [user@host:path, or -]
# Saves every volume of the Compose project ${project} here, keeping the newest ${keep} of each${offsite ? `, and mirrors them to ${offsite}` : ""}.
PATH="/usr/local/bin:/usr/bin:/bin:$PATH"
cd "$(dirname "$0")" || exit 1
# Its log stays small: past 1 MB it moves to backup.log.1, replacing the one before.
if [ -f backup.log ] && [ "$(wc -c <backup.log)" -ge 1048576 ]; then mv -f backup.log backup.log.1; fi
keep=\${1:-${keep}}
offsite=\${2:-${offsite ? shq(offsite) : "-"}}; [ "$offsite" != - ] || offsite=""
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
vols=$(docker volume ls -q --filter label=com.docker.compose.project=${project}) || { echo "$(now) failed: docker volume ls"; exit 1; }
bad=""
for v in $vols; do
  key=$(docker volume inspect -f '{{index .Labels "com.docker.compose.volume"}}' "$v"); [ -n "$key" ] || key=$v
  f="$key-$(date -u +%Y%m%d-%H%M%S).tar.gz"
  ${dbPaused('"$v"', `docker run --rm -v "$v:/v:ro" ${HELPER} tar czf - -C /v . >"$f.part"`).replace(/\n/g, "\n  ")}
  if [ "$rc" = 0 ]; then mv "$f.part" "$f"; else rm -f "$f.part"; echo "$(now) backup of $v failed" >&2; bad="$bad $v"; continue; fi
  n=0
  for old in $(ls -1r 2>/dev/null | grep -F "$key-"); do
    case "$old" in "$key"-${STAMP_GLOB}.tar.gz) ;; *) continue ;; esac
    n=$((n + 1)); [ "$n" -le "$keep" ] || rm -f -- "$old"
  done
done
# A mirror: what is pruned here goes there too, so it never grows past this folder.
if [ -n "$offsite" ] && ! rsync -a --delete -e "ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new" --include='*.tar.gz' --exclude='*' ./ "$offsite/"; then
  echo "$(now) copy to $offsite failed" >&2; bad="$bad offsite"
fi
[ -z "$bad" ] || { echo "$(now) failed:$bad"; exit 1; }
echo "$(now) ok"
`;

/** [user@]host:path, as rsync and ssh take it: no spaces or quotes, nothing the crontab line would mangle. */
const OFFSITE = /^([\w.-]+@)?[\w.-]+:[\w./~-]+$/;

export async function scheduleBackups(server: Server, site: string, every: string, keep: number, offsite?: string) {
  if (every !== "off" && !EVERY[every]) fail(`--schedule takes hourly, daily, weekly or off, not ${every}`);
  if (offsite && every === "off") fail("--offsite goes with a schedule, not off");
  if (offsite && !OFFSITE.test(offsite)) fail(`--offsite takes [user@]host:path, like backup@nas:landfall/${site}, not ${offsite}`);
  const { meta } = await requireSite(server, site);
  const dir = `${siteDir(site)}/backups`;
  const mark = cronMark(site);
  const line =
    every === "off"
      ? ""
      : `${EVERY[every](cronMinute(site))} sh ${dir}/backup.sh ${keep} ${offsite || "-"} >>${dir}/backup.log 2>&1 ${mark} ${every}, keep ${keep}${offsite ? `, offsite ${offsite}` : ""}`;
  const host = offsite?.replace(/:.*/, "");
  const cron = cronChange(mark, line, "schedule backups");
  const { stdout } = await runScript(
    server,
    [
      PRELUDE,
      ...cron.check,
      ...(line ? [`mkdir -p ${shq(dir)}`, writeFileCmd(`${dir}/backup.sh`, backupScript(projectName(meta), keep, offsite), "755")] : []),
      // The copy runs as the login user: rsync here, and a key the target takes, or every run fails.
      ...(host
        ? [
            "command -v rsync >/dev/null || pkg_install rsync",
            `ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 ${shq(host)} true </dev/null >/dev/null 2>&1 || echo nologin`,
          ]
        : []),
      ...cron.set,
      // Undo puts back the line that was there (or none); backup.sh stays, it does nothing on its own.
      `record ${shq(line ? `schedule backups of ${site} ${every}, keep ${keep}` : `stop scheduled backups of ${site}`)} ${cron.undo}`,
      `[ -z ${shq(line)} ] || ${CRON_RUNNING} || echo nocron`,
    ].join("\n"),
    { capture: true },
  );
  if (!line) return ok(`no scheduled backups of ${site}`);
  ok(`${site}'s volumes are backed up ${every}, the newest ${keep} of each kept in ${dir}${offsite ? `, mirrored to ${offsite}` : ""}`);
  info(c.dim(`runs: ${dir}/backup.sh from the crontab of ${server.user ?? "the login user"} (log: ${dir}/backup.log)`));
  if (stdout.includes("nologin"))
    warn(
      `${server.user ?? "the login user"} on the server cannot log in to ${host} with ssh yet, so the copy fails: run ssh-keygen there and add its .pub to ${host}'s authorized_keys (lf volumes shows when a run failed)`,
    );
  if (stdout.includes("nocron")) warn("cron is not running on the server: start it (Alpine: rc-service crond start), or nothing runs");
}

/** Back a volume up, journal how to bring it back (with its Compose labels, so compose up adopts it), then delete it. */
export async function deleteVolume(server: Server, site: string, v: Volume, project: string) {
  const dir = siteDir(site);
  const file = `${dir}/backups/${backupName(v.key, new Date(), "before-rm")}`;
  const undo = recreateFrom(v.name, v.key, project, file);
  step(`delete ${v.key} of ${site}`);
  info(c.dim(`runs: ${tarOut(v.name)} > ${file}; docker volume rm ${v.name}${v.dir ? `; rm -rf ${v.dir}` : ""}`));
  // Under the deploy lock: site.json is rewritten below, and a deploy in between would be lost.
  const lock = await lockSite(server, site);
  try {
    // In the site's folder: its files go too, and site.json stops binding it (undo puts it back in Docker's; a deploy moves it in again).
    const { meta } = v.dir ? await requireSite(server, site) : { meta: undefined };
    const rest = meta?.volumes?.filter((k) => k !== v.key);
    await runScript(
      server,
      `${PRELUDE}
cd ${shq(dir)} && mkdir -p backups
${backupTo(v.name, shq(file))}
# Journaled once backed up: a step below that fails still leaves lf undo a way back.
record ${shq(`delete volume ${v.key} of ${site} (backup ${basename(file)})`)} ${shq(undo)}
docker volume rm ${shq(v.name)} >/dev/null
${v.dir ? `docker run --rm -v ${shq(`${v.dir}:/v`)} ${HELPER} find /v -mindepth 1 -delete && rmdir ${shq(v.dir)}` : ""}
${meta && rest ? writeFileCmd("site.json", JSON.stringify({ ...meta, volumes: rest.length ? rest : undefined }, null, 2) + "\n") : ""}`,
    );
  } finally {
    await lock.unlock();
  }
  ok(`${v.key} of ${site} deleted`);
  info(c.dim(`its contents: ${file} (lf undo puts them back)`));
}
