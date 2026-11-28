// lf autoscale: a cron line runs sites/<name>/autoscale.sh every minute. It reads the rules from site.json, measures the
// CPU of each service's containers with docker stats, and changes their count with docker compose --scale: no landfall
// on the server. The count goes into site.json's scale and the release's override, so deploys and a plain
// `docker compose up -d` keep it.
import type { Server } from "../lib/config";
import { currentRelease, type AutoscaleRule, type SiteMeta } from "./meta";
import { autoscaleComment, wantedReplicas } from "./scale";
import { noSite, parseSiteMeta, siteDir } from "./site";
import { cronChange } from "../server/cron";
import { shq } from "../lib/quote";
import { REMOTE_PATH, runScript, writeFileCmd } from "../ssh/ssh";
import { PRELUDE, SITES } from "../ssh/templates";
import { VERSION } from "../lib/version";

export const autoscaleMark = (site: string) => `# landfall autoscale ${site}:`;
export const autoscalePath = (site: string) => `${siteDir(site)}/autoscale.sh`;
export const autoscaleLog = (site: string) => `${siteDir(site)}/autoscale.log`;
/** What autoscale keeps in the site folder: the script, its log, and when it last changed each service. */
export const AUTOSCALE_FILES = ["autoscale.sh", "autoscale.log", "autoscale.state"];

/** CPU per container it aims for, when none is given. */
export const DEFAULT_CPU = 70;
/** Seconds after a change before a service gets fewer containers again: a busy minute does not flap. */
export const DOWN_AFTER = 300;
const LOG_LINES = 200;

/** The crontab line: every minute. */
export const autoscaleCron = (site: string) => `* * * * * bash ${autoscalePath(site)} >/dev/null 2>&1 ${autoscaleMark(site)} every minute`;

/** True when the site has at least one autoscaled service. */
export const autoscales = (meta: Pick<SiteMeta, "autoscale">) => !!meta.autoscale && Object.keys(meta.autoscale).length > 0;

/**
 * Shell: how many containers to run. decide <running> <cpu used, % of one core, all together> <cpu per container> <min> <max> <may go down: 0|1>.
 * More when the containers use over 110% of their target: as many as bring each to it. One fewer when that one
 * fewer would still use under 90% of it. Always within min and max.
 */
export const DECIDE = String.raw`decide() {
  local n=$1 used=$2 cpu=$3 min=$4 max=$5 down=$6 want
  want=$n
  if [ $((used * 10)) -gt $((n * cpu * 11)) ]; then want=$(( (used + cpu - 1) / cpu ))
  elif [ "$down" = 1 ] && [ "$n" -gt 1 ] && [ $((used * 10)) -lt $(((n - 1) * cpu * 9)) ]; then want=$((n - 1)); fi
  [ "$want" -ge "$min" ] || want=$min
  [ "$want" -le "$max" ] || want=$max
  echo "$want"
}`;

/** sites/<name>/autoscale.sh: the same for every site but its name; the rules are read from site.json each run. */
export function autoscaleScript(name: string): string {
  const dir = siteDir(name);
  return [
    "#!/usr/bin/env bash",
    `# Written by landfall ${VERSION} (lf autoscale). cron runs it every minute; the rules are site.json's "autoscale".`,
    "# Run it by hand with -v to see what it measures.",
    "set -euo pipefail",
    `export ${REMOTE_PATH}`,
    `export LANDFALL_ACTOR=autoscale LANDFALL_RUN="scale-$(date -u +%Y%m%d%H%M%S)-$$"`,
    PRELUDE,
    `D=${shq(dir)}`,
    `LOCK=${shq(`${SITES}/.${name}.deploying`)}`,
    DECIDE,
    // The CPU of these containers together, in % of one core: the mean of three samples, not one busy second.
    "used() {",
    "  local i t=0",
    `  for i in 1 2 3; do t=$((t + $(docker stats --no-stream --format '{{.CPUPerc}}' "$@" </dev/null | awk '{ gsub(/%/, ""); s += $1 } END { printf "%d", s + 0.5 }'))); done`,
    "  echo $((t / 3))",
    "}",
    "main() {",
    `  [ -f "$D/site.json" ] && [ -e "$D/current" ] || return 0`,
    // A deploy or change of the site runs: the next minute looks again.
    `  mkdir "$LOCK" 2>/dev/null || return 0`,
    `  printf 'autoscale\\n' >"$LOCK/by"`,
    `  trap 'rm -rf "$LOCK"' EXIT`,
    `  cd "$D"`,
    `  rules=$(jq -r '.autoscale // {} | to_entries[] | "\\(.key) \\(.value.min) \\(.value.max) \\(.value.cpu)"' site.json)`,
    `  [ -n "$rules" ] || return 0`,
    `  P=$(jq -r '.project // .name' site.json)`,
    `  services=$(cd -P current && dc config --services </dev/null)`,
    "  now=$(date +%s)",
    "  while read -r svc min max cpu <&3; do",
    `    printf '%s\\n' "$services" | grep -qxF -- "$svc" || continue`,
    `    ids=$(docker ps -q --filter "label=com.docker.compose.project=$P" --filter "label=com.docker.compose.service=$svc" </dev/null)`,
    `    n=$(printf '%s\\n' "$ids" | grep -c . || true)`,
    // No container: the site or service was stopped (lf stop). It stays so.
    `    [ "$n" -gt 0 ] || continue`,
    "    u=$(used $ids)",
    `    last=$(awk -v s="$svc" '$1 == s { print $2 }' autoscale.state 2>/dev/null || true)`,
    `    down=0; [ $((now - \${last:-0})) -lt ${DOWN_AFTER} ] || down=1`,
    `    want=$(decide "$n" "$u" "$cpu" "$min" "$max" "$down")`,
    `    [ -z "$v" ] || echo "$svc: $n running, $u% CPU together, aims for $cpu% each ($min-$max): $want" >&2`,
    `    [ "$want" != "$n" ] || continue`,
    `    (cd -P current && dc up -d --no-deps --no-recreate --scale "$svc=$want" "$svc" </dev/null)`,
    `    jq --arg s "$svc" --argjson n "$want" '.scale[$s] = $n' site.json | _put site.json`,
    // The count in the override, found by its comment: docker compose up -d by hand keeps it too.
    `    o=current/compose.override.yaml`,
    `    sed -E "s/^( +(replicas|scale): )[0-9]+( ${autoscaleComment("")}\${svc//./\\\\.})\\$/\\1$want\\3/" "$o" | _put "$o"`,
    `    { awk -v s="$svc" '$1 != s' autoscale.state 2>/dev/null || true; echo "$svc $now"; } | _put autoscale.state`,
    `    echo "$svc: $n -> $want containers ($u% CPU together, aims for $cpu% each)"`,
    `  done 3<<<"$rules"`,
    "}",
    `v=""; [ "\${1:-}" != -v ] || v=1`,
    `set +e; out=$( set -e; main 2>&1 ); rc=$?; set -e`,
    `if [ -n "$out" ] && [ -d "$D" ]; then`,
    `  { cat "$D/autoscale.log" 2>/dev/null || true; printf '== %s (exit %s)\\n' "$(date -u +%FT%TZ)" "$rc"; printf '%s\\n' "$out" | sed "s/$(printf '\\033')\\[[0-9;]*m//g"; } | tail -n ${LOG_LINES} | _put "$D/autoscale.log" 600 || true`,
    "fi",
    `[ -z "$v" ] || [ -z "$out" ] || printf '%s\\n' "$out" >&2`,
    `exit "$rc"`,
    "",
  ].join("\n");
}

/**
 * Shell for applySite: the script and the crontab line when meta autoscales; when it no longer does (`was`), both go.
 * Undo runs it with the site as it was before.
 */
export function autoscaleLines(meta: SiteMeta, was: boolean): string[] {
  const on = autoscales(meta);
  if (!on && !was) return [];
  const cron = cronChange(autoscaleMark(meta.name), on ? autoscaleCron(meta.name) : "", "scale on its own");
  return on
    ? [...(was ? [] : cron.check), writeFileCmd(autoscalePath(meta.name), autoscaleScript(meta.name), "700"), ...cron.set]
    : [`rmf ${shq(autoscalePath(meta.name))} ${shq(`${siteDir(meta.name)}/autoscale.state`)}`, ...cron.set];
}

/** Why `service` cannot autoscale in meta's live release, or undefined. */
export function autoscaleBlocker(meta: SiteMeta, service: string, rule: AutoscaleRule): string | undefined {
  const s = currentRelease(meta)?.services.find((x) => x.name === service);
  if (!s) return `${meta.name} has no service ${service}`;
  if (rule.min < 1) return `${service}: min must be at least 1 (lf stop stops a site)`;
  if (rule.min > rule.max) return `${service}: min ${rule.min} is more than max ${rule.max}`;
  if (rule.max > 1 && s.named) return `${service} sets container_name, so it runs only once: remove container_name from compose.yaml first`;
  if (rule.max > 1 && s.published) return `${service} publishes ports on the server, so it runs only once: drop x-landfall.publish first`;
  if (rule.max > 1 && s.pin) return `${service} is pinned to ${s.pin.server}, so it runs only once there`;
}

/** meta with `rules` set (undefined: off) and each autoscaled service's count within its range. */
export function withAutoscale(meta: SiteMeta, rules: Record<string, AutoscaleRule | undefined>): void {
  const all = { ...meta.autoscale };
  const scale = { ...meta.scale };
  for (const [svc, rule] of Object.entries(rules)) {
    if (!rule) {
      delete all[svc];
      continue;
    }
    all[svc] = rule;
    const s = currentRelease(meta)!.services.find((x) => x.name === svc)!;
    scale[svc] = Math.min(Math.max(wantedReplicas(meta, s), rule.min), rule.max);
  }
  if (Object.keys(all).length) meta.autoscale = all;
  else delete meta.autoscale;
  if (Object.keys(scale).length) meta.scale = scale;
}

/** One service in lf autoscale --json. */
export interface AutoscaleRow extends AutoscaleRule {
  service: string;
  /** The count it set last (site.json's scale). */
  replicas: number;
}

/** What lf autoscale --json prints. */
export interface AutoscaleView {
  site: string;
  services: AutoscaleRow[];
  /** The crontab line, if there is one. */
  cron?: string;
  /** The log's tail: each change, and errors. */
  log: string[];
}

export function autoscaleView(meta: SiteMeta, cron: string, log: string): AutoscaleView {
  const services = currentRelease(meta)?.services ?? [];
  return {
    site: meta.name,
    services: Object.entries(meta.autoscale ?? {}).map(([service, rule]) => {
      const s = services.find((x) => x.name === service);
      return { service, ...rule, replicas: s ? wantedReplicas(meta, s) : (meta.scale?.[service] ?? 1) };
    }),
    ...(cron.trim() && { cron: cron.trim() }),
    log: log.split("\n").filter(Boolean),
  };
}

/** Reads site.json, the crontab line and the log's tail in one round trip. */
export async function readAutoscale(s: Server, site: string): Promise<AutoscaleView> {
  const dir = siteDir(site);
  const { stdout } = await runScript(
    s,
    [
      `tail -n 30 ${shq(autoscaleLog(site))} 2>/dev/null || true`,
      "echo @@cron",
      `crontab -l 2>/dev/null | grep -F ${shq(autoscaleMark(site))} || true`,
      "echo @@site",
      `cat ${shq(`${dir}/site.json`)} 2>/dev/null || true`,
    ].join("\n"),
    { capture: true },
  );
  const [log = "", cron = "", json = ""] = stdout.split(/^@@(?:cron|site)$/m);
  const meta = parseSiteMeta(s, site, json) ?? (await noSite(s, site));
  return autoscaleView(meta, cron, log);
}

/** The exit code of autoscaleNowScript when the server has no such site. */
export const NOW_NO_SITE = 120;

/** Runs the script once, verbosely. */
export function autoscaleNowScript(site: string): string {
  return [
    `[ -f ${shq(`${siteDir(site)}/site.json`)} ] || exit ${NOW_NO_SITE}`,
    `[ -f ${shq(autoscalePath(site))} ] || { echo ${shq(`${site} does not autoscale: lf autoscale ${site} <service>=<min>-<max> turns it on`)} >&2; exit 1; }`,
    `exec bash ${shq(autoscalePath(site))} -v`,
  ].join("\n");
}
