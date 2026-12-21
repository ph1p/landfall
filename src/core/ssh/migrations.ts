import { shq } from "../lib/quote";
import { APPS, JOURNAL, ROOT, STAMP_FILE, TENANTS } from "./templates";
import { type StampStatus, VERSION, versionGt } from "../lib/version";

/**
 * A change that brings a server written by an older landfall up to date (lf server upgrade, lf setup).
 * Ids run 1, 2, 3 … and never change once released. A script is bash on PRELUDE: idempotent, every change
 * journaled with `record`, files backed up with `saved`.
 */
export interface Migration {
  id: number;
  /** The landfall version that brought it. */
  since: string;
  /** What it changes, in a few words. */
  what: string;
  script: string;
  /** Needs root: run it with the admin login. */
  admin?: boolean;
  /** A shell test, true when it needs root on this server (lf server upgrade then uses the admin login). */
  root?: string;
}

/** Migration 1 sorts tenants' roots as root: they may be closed to the deploy user. */
const M1_ROOT = `[ ! -w ${ROOT} ] || [ -d ${TENANTS} ]`;

/**
 * sh, run as root (or as the owner of every root): for each landfall root given (ROOT and every tenant's), move sites/
 * to apps/, each app's site.json to app.json, and its cron scripts along. sites stays as a link to apps, so cron lines,
 * older undo shells and bind mounts that name sites/ keep working. Prints each root it moved. The sed goes through a
 * temp file and cat: the script keeps its mode and owner, on GNU and BSD alike. No single quote: undo shells quote it.
 */
function moveApps(undo = false) {
  const [from, to, was, now] = undo ? ["apps", "sites", "app.json", "site.json"] : ["sites", "apps", "site.json", "app.json"];
  const check = !undo
    ? `[ -d "$r/${from}" ] && [ ! -L "$r/${from}" ] || continue
  # lf setup by this landfall made an empty ${to}/ already.
  [ ! -e "$r/${to}" ] || rmdir "$r/${to}" 2>/dev/null || { echo "$r/${to} and $r/${from} both hold files: merge them by hand, then run lf server upgrade again" >&2; exit 1; }`
    : `[ -L "$r/${to}" ] && [ -d "$r/${from}" ] || continue
  rm "$r/${to}"`;
  return `set -eu
for r in "$@"; do
  r=\${r%/}
  ${check}
  for d in "$r"/${from}/*/; do
    [ -d "$d" ] || continue
    [ ! -f "\${d}${was}" ] || mv "\${d}${was}" "\${d}${now}"
    for f in autodeploy.sh autoscale.sh; do
      [ -f "$d$f" ] || continue
      sed "s/${was.replace(".", "\\\\.")}/${now}/g" "$d$f" > "$d$f.lf-tmp" && cat "$d$f.lf-tmp" > "$d$f" && rm -f "$d$f.lf-tmp"
    done
  done
  mv "$r/${from}" "$r/${to}"${!undo ? `\n  ln -s ${to} "$r/${from}"\n  echo "$r"` : ""}
done`;
}

export const MIGRATIONS: Migration[] = [
  {
    id: 1,
    since: "1.0.0",
    what: `apps move to ${APPS}, their notes to app.json`,
    // Tenants' folders are theirs (0700): root reads them. A deploy user who owns ${ROOT} needs no sudo without tenants.
    root: M1_ROOT,
    script: `_m1_sudo=""; if ${M1_ROOT}; then _m1_sudo=$SUDO; fi
_m1_undo=${shq(moveApps(true))}
# An assignment, not a for list: a failed move must stop the script before the level rises.
# The tenant roots are globbed as root: ${TENANTS} may be closed to the deploy user.
_m1_moved=$($_m1_sudo sh -c ${shq(`set -- "$1" "$2"/*/
${moveApps()}`)} sh ${ROOT} ${TENANTS})
for _r in $_m1_moved; do
  record "moved $_r/sites to $_r/apps" "$_m1_sudo sh -c '$_m1_undo' sh $_r"
done`,
  },
];

/** The newest migration this landfall knows. */
export const LATEST_MIGRATION = MIGRATIONS.length;

/** Prints the id of each of these migrations that needs root on the server (its `root` test holds). */
export const rootNeeds = (ids: number[], ms: Migration[] = MIGRATIONS): string =>
  ms
    .filter((m) => m.root && ids.includes(m.id))
    .map((m) => `if ${m.root}; then echo ${m.id}; fi`)
    .join("\n") || "true";

/**
 * One script that runs the migrations in order. Each runs only when the server lacks it (its level is read on the
 * server, as the script runs), and once done raises the level, journaled.
 */
export const migrateScript = (ms: Migration[] = MIGRATIONS): string =>
  ms
    .map((m) => `# migration ${m.id}: ${m.what}\nif [ "$(_stamp_level)" -lt ${m.id} ]; then\n${m.script}\n_set_migration ${m.id} ${shq(m.what)}\nfi`)
    .join("\n");

/** Shell that prints landfall.json on one line ({} when it is missing), a tab, and the landfall of the journal's last line (its 9th field, see _journal). Nothing where landfall never set the server up. */
export const READ_STAMP = `if [ -d ${ROOT} ]; then printf '%s\\t%s\\n' "$(tr -d '\\n' 2>/dev/null < ${STAMP_FILE} || echo '{}')" "$(tail -n1 ${JOURNAL} 2>/dev/null | cut -f9)"; fi`;

/** The server's landfall as READ_STAMP printed it, compared with this one; undefined where landfall never set the server up. */
export function stampOf(out: string | undefined, ms: Migration[] = MIGRATIONS): StampStatus | undefined {
  if (!out?.trim()) return undefined;
  const [json, last] = out.trim().split("\t");
  let o: Record<string, unknown> = {};
  try {
    const j: unknown = JSON.parse(json);
    if (j && typeof j === "object") o = j as Record<string, unknown>;
  } catch {}
  const migration = typeof o.migration === "number" && Number.isInteger(o.migration) && o.migration >= 0 ? o.migration : 0;
  const newest = typeof o.newest === "string" && o.newest ? o.newest : undefined;
  return {
    version: last?.trim() || undefined,
    newest,
    migration,
    pending: ms.filter((m) => m.id > migration).map(({ id, since, what, admin }) => ({ id, since, what, ...(admin && { admin }) })),
    newer: migration > ms.length || (!!newest && versionGt(newest, VERSION)),
  };
}
