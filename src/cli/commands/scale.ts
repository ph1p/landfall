import { defineCommand, serverOpt, splitAssignments } from "../cmd";
import { checkInt } from "../../core/lib/config";
import { currentRelease, type AppMeta } from "../../core/app/meta";
import { MAX_REPLICAS, MAX_WEIGHT } from "../../core/app/limits";
import { scaleView, type ScaleRow } from "../../core/app/scale";
import { splitGroups } from "../../core/app/routing";
import { changeApp, setWeights } from "../../core/app/apply";
import { requireApp } from "../../core/app/app";
import { c, fail, info, ok, printJson, table, warn } from "../../core/lib/term";
import { ms, pct } from "../../core/lib/format";
import { parseSince, serviceTraffic, spanLabel, splitStats, type AppServiceTraffic } from "../../core/traefik/traffic";
import { appTarget } from "../target";
import {
  autoscaleBlocker,
  autoscaleLog,
  autoscaleNowScript,
  DEFAULT_CPU,
  NOW_NO_APP,
  readAutoscale,
  withAutoscale,
  type AutoscaleView,
} from "../../core/app/autoscale";
import { GROUP_TIMEOUT, within } from "../../core/views/group";
import { readEach } from "../group";
import type { AutoscaleRule } from "../../core/app/meta";
import { ensureTools } from "../../core/ssh/privilege";
import { runScript } from "../../core/ssh/ssh";
import { noApp } from "../../core/app/app";

/** The app name and the service=value pairs of `[app] [service=value...]`. */
function appPairs(pos: string[], what: string) {
  const {
    names: [n, ...rest],
    pairs,
  } = splitAssignments(pos);
  if (rest.length) fail(`${rest.join(" ")}: give ${what} as service=value, like web=3`);
  return {
    n,
    pairs: pairs.map((p) => {
      const i = p.indexOf("=");
      return { service: p.slice(0, i), value: p.slice(i + 1) };
    }),
  };
}

function services(meta: AppMeta, app: string) {
  const r = currentRelease(meta);
  if (!r) fail(`${app} has no release yet: deploy it first`);
  return r!.services;
}

function printRows(app: string, rows: ScaleRow[], json?: boolean) {
  if (json) return printJson({ app, services: rows });
  const match = rows.some((r) => r.match);
  table([
    ["SERVICE", "REPLICAS", "FROM", "UPDATE", "WEIGHT", ...(match ? ["MATCH"] : [])].map((h) => c.dim(h)),
    ...rows.map((r) => [r.service, String(r.replicas), r.source, r.update, r.split ? String(r.weight) : c.dim("-"), ...(match ? [r.match ?? c.dim("-")] : [])]),
  ]);
}

/** 893 (9%): a count and its share. */
const share = (n: number, of: number) => `${n.toLocaleString("en-US")} ${c.dim(of ? `(${pct(n, of)}%)` : "")}`.trimEnd();

/** lf weight --stats: each split member's requests, errors and response times from Traefik's access log. */
async function printStats(name: string, meta: AppMeta, secs: number, traffic: Promise<AppServiceTraffic>, json?: boolean) {
  const t = await traffic;
  if (!t.proxy) fail(`no traefik on ${name} (lf traefik setup)`);
  const rows = splitStats(meta, t);
  if (json) return printJson({ app: meta.name, since: secs, format: t.format, services: rows });
  if (t.format === "common") return warn(`traefik on ${name} writes its access log as plain text: \`lf traefik access-log\` switches it to JSON`);
  console.log(`${c.bold(meta.name)}${c.dim(` · last ${spanLabel(secs)}`)}`);
  for (const split of new Set(rows.map((r) => r.split))) {
    const group = rows.filter((r) => r.split === split);
    const total = group.reduce((a, r) => a + r.requests, 0);
    const weights = group.reduce((a, r) => a + r.weight, 0);
    const match = group.some((r) => r.match);
    table([
      ["SERVICE", "WEIGHT", "REQUESTS", ...(match ? ["MATCHED"] : []), "4XX", "5XX", "P50", "P95"].map((h) => c.dim(h)),
      ...group.map((r) => [
        r.service,
        share(r.weight, weights),
        share(r.requests, total),
        ...(match ? [r.match ? r.matched.toLocaleString("en-US") : c.dim("-")] : []),
        share(r.classes["4xx"], r.requests),
        share(r.classes["5xx"], r.requests),
        ...[r.p50, r.p95].map((v) => (r.requests ? ms(v) : c.dim("-"))),
      ]),
    ]);
  }
  if (t.format === "none") info(c.dim(`no requests in the last ${spanLabel(secs)} (or traefik has no access log: lf traefik access-log)`));
}

export const scale = defineCommand({
  name: "scale",
  tenant: true,
  group: "all",
  reads: (pos) => !pos.some((p) => p.includes("=")),
  // Each server runs the count: a group runs it times its servers. Not for 1: a pinned service at 1 runs once in all.
  // run checked every count on each server before this.
  groupDone: (pos, n) =>
    appPairs(pos, "counts")
      .pairs.filter((p) => p.value !== "default" && +p.value > 1)
      .map((p) => `${p.service}=${p.value} per server, ${+p.value * n} in all`)
      .join("; ") || undefined,
  args: "[app] [service=count...]",
  summary: `Show or change how many containers each service of an app runs.

Traefik balances requests over a routed service's containers. The count goes
into the app's compose.override.yaml, over compose.yaml's deploy.replicas, and
stays for later deploys. service=default goes back to compose.yaml's count.
On a group, each server runs the count: web=3 on two servers is six containers.
Undoable with lf undo.`,
  options: {
    server: serverOpt,
    json: { type: "boolean", desc: "machine-readable output (listing)" },
  },
  async run(pos, o) {
    const { n, pairs } = appPairs(pos, "counts");
    const { app, server } = appTarget(n, o.server);
    const { meta, proxy } = await requireApp(server, app, pairs.length ? { deployed: "scale" } : {});
    if (!pairs.length) return printRows(app, scaleView(meta), o.json);
    const all = services(meta, app);
    const next: Record<string, number | undefined> = {};
    for (const { service, value } of pairs) {
      const s = all.find((x) => x.name === service);
      if (!s) fail(`${app} has no service ${service}: ${all.map((x) => x.name).join(", ")}`);
      const auto = meta.autoscale?.[service];
      if (auto)
        fail(
          `${service} scales on its own (${auto.min}-${auto.max}): change its range with lf autoscale ${app} ${service}=<min>-<max>, or stop it with ${service}=off`,
        );
      if (value === "default") {
        next[service] = undefined;
        continue;
      }
      const count = checkInt(value, `replicas of ${service}`, 0, MAX_REPLICAS);
      if (count > 1 && s!.named) fail(`${service} sets container_name, so it runs only once: remove container_name from compose.yaml first`);
      if (count > 1 && s!.published) fail(`${service} publishes ports on the server, so it runs only once: drop x-landfall.publish first`);
      if (count > 1 && s!.pin) fail(`${service} is pinned to ${s!.pin.server}, so it runs only once there`);
      next[service] = count;
    }
    const said = Object.entries(next).map(([k, v]) => `${k}=${v ?? "default"}`);
    await changeApp(server, app, proxy, `scale ${app} ${said.join(" ")}`, (m) => {
      const scale = { ...m.scale };
      for (const [k, v] of Object.entries(next)) {
        if (v === undefined) delete scale[k];
        else scale[k] = v;
      }
      if (Object.keys(scale).length) m.scale = scale;
      else delete m.scale;
    });
    ok(`scaled ${app}: ${said.join(", ")}`);
    if (Object.values(next).includes(0)) info(c.dim("a service at 0 runs no container: lf scale <app> <service>=1 starts it again"));
  },
});

export const weight = defineCommand({
  name: "weight",
  tenant: true,
  group: "all",
  reads: (pos, o) => !!o.stats || !pos.some((p) => p.includes("=")),
  args: "[app] [service=weight...]",
  summary: `Show or change how a traffic split shares requests between its services.

A split is two or more services with x-landfall.weight on the same domains.
web=90 web-next=10 sends about one request in ten to web-next. Only Traefik's
file provider changes: no container restarts. Undoable with lf undo.
--stats compares the services: requests, errors and response times from
Traefik's access log.`,
  options: {
    server: serverOpt,
    stats: { type: "boolean", desc: "each service's requests, 4xx, 5xx, p50 and p95 from the access log" },
    since: { type: "string", desc: "how far back --stats looks: 30m, 24h, 7d", default: "24h" },
    json: { type: "boolean", desc: "machine-readable output (listing, --stats)" },
  },
  async run(pos, o) {
    const { n, pairs } = appPairs(pos, "weights");
    const { app, server, name } = appTarget(n, o.server);
    if (o.stats && pairs.length) fail("--stats only shows the split: change the weights in a separate lf weight");
    // --stats reads the access log while requireApp reads the app: two ssh round trips at once.
    const secs = o.stats ? parseSince(o.since) : 0;
    const traffic = o.stats ? serviceTraffic(server, app, secs) : undefined;
    traffic?.catch(() => {});
    const { meta } = await requireApp(server, app, pairs.length ? { deployed: "change the traffic split of" } : {});
    const groups = splitGroups(meta, services(meta, app));
    if (!groups.length) fail(`${app} splits no traffic: give two services on the same domains an x-landfall.weight in compose.yaml`);
    if (traffic) return printStats(name, meta, secs, traffic, o.json);
    if (!pairs.length)
      return printRows(
        app,
        scaleView(meta).filter((r) => r.split),
        o.json,
      );
    const next: Record<string, number> = {};
    for (const { service, value } of pairs) {
      if (!groups.some((g) => g.members.some((m) => m.service.name === service)))
        fail(`${service} is in no traffic split of ${app}: ${groups.flatMap((g) => g.members.map((m) => m.service.name)).join(", ")} are`);
      next[service] = checkInt(value, `weight of ${service}`, 0, MAX_WEIGHT);
    }
    const weights = { ...meta.weights, ...next };
    for (const g of groups)
      if (g.members.every((m) => (weights[m.service.name] ?? m.weight) === 0))
        fail(`${g.members.map((m) => m.service.name).join(", ")} would all get weight 0: one must take the traffic`);
    const said = Object.entries(next).map(([k, v]) => `${k}=${v}`);
    await setWeights(server, app, next, `weight ${app} ${said.join(" ")}`);
    ok(`traffic split of ${app}: ${said.join(", ")}`);
  },
});

function printAutoscale(v: AutoscaleView) {
  if (!v.services.length) {
    info(`${v.app} does not scale on its own (lf autoscale ${v.app} <service>=<min>-<max> turns it on)`);
    if (v.cron) warn(`the crontab still has a line for it: ${v.cron}`);
    return;
  }
  table([
    ["SERVICE", "MIN", "MAX", "CPU", "REPLICAS"].map((h) => c.dim(h)),
    ...v.services.map((r) => [r.service, String(r.min), String(r.max), `${r.cpu}%`, String(r.replicas)]),
  ]);
  if (!v.cron) warn("the crontab has no line for it: nothing runs (lf autoscale <app> <service>=<min>-<max> puts it back)");
  if (v.log.length) {
    info(c.dim("log:"));
    for (const l of v.log) console.error(c.dim(`  ${l}`));
  }
}

/**
 * A group's autoscale table: the rules of the first server that answered (the primary, unless it is down), each
 * server's count and their sum. An unreachable server shows "?" and adds nothing to the sum.
 */
export function autoscaleGroupRows(reads: { name: string; view?: AutoscaleView }[]): string[][] {
  const rules = reads.find((r) => r.view)?.view?.services ?? [];
  return rules.map((r) => {
    const counts = reads.map((s) => (s.view ? (s.view.services.find((x) => x.service === r.service)?.replicas ?? 0) : undefined));
    const sum = counts.reduce<number>((a, n) => a + (n ?? 0), 0);
    return [r.service, String(r.min), String(r.max), `${r.cpu}%`, ...counts.map((n) => (n === undefined ? "?" : String(n))), String(sum)];
  });
}

export const autoscale = defineCommand({
  name: "autoscale",
  tenant: true,
  group: "all",
  reads: (pos, o) => !o.now && !pos.some((p) => p.includes("=")),
  args: "[app] [service=min-max|off...]",
  summary: `Let a service's container count follow its CPU, between a min and a max.

  lf autoscale blog web=2-8               # 2 to 8 containers of web, aiming at 70% CPU each
  lf autoscale blog web=2-8 --cpu 50      # aim at 50% of one core per container
  lf autoscale blog                       # the rules, the counts, the log
  lf autoscale blog --now                 # measure once, now, and show what it did
  lf autoscale blog web=off               # stop: web keeps the count it has

A cron line runs apps/<name>/autoscale.sh every minute. It measures each
service's containers with docker stats and adds containers when they use more
than their target, or removes one when one fewer would do (at most once every
5 minutes). The count goes where lf scale puts it, so deploys keep it.
Undoable with lf undo.`,
  options: {
    server: serverOpt,
    cpu: { type: "string", desc: `CPU per container to aim at, in % of one core (default ${DEFAULT_CPU})` },
    now: { type: "boolean", desc: "measure and scale once now, and print what it did" },
    json: { type: "boolean", desc: "print {app, services, cron, log} as JSON" },
  },
  // A group: the rules once, the count on each server and their sum.
  async groupRead(app, group) {
    const answers = await readEach(group, (t) => within(readAutoscale(t.server, app), GROUP_TIMEOUT, t.name));
    const reads = answers.map((a) => {
      if (a.error !== undefined) warn(`${a.name}: ${a.error}`);
      return { name: a.name, view: a.error === undefined ? a.value : undefined };
    });
    const rows = autoscaleGroupRows(reads);
    if (!rows.length) return info(`${app} does not scale on its own (lf autoscale ${app} <service>=<min>-<max> turns it on)`);
    table([["SERVICE", "MIN", "MAX", "CPU", ...group.map((g) => g.name), "TOTAL"].map((h) => c.dim(h)), ...rows]);
    for (const { name, view } of reads) if (view?.services.length && !view.cron) warn(`${name}: the crontab has no line for ${app}: nothing runs there`);
    info(c.dim(`rules of ${reads.find((r) => r.view)?.name}; lf autoscale ${app} -s <server> shows one server's log`));
  },
  async run(pos, o) {
    const { n, pairs } = appPairs(pos, "ranges");
    const { app, server } = appTarget(n, o.server);
    if (o.cpu !== undefined && !pairs.length) fail("--cpu goes with a range: lf autoscale <app> <service>=<min>-<max> --cpu 50");
    if (pairs.length) {
      const cpu = o.cpu === undefined ? undefined : checkInt(o.cpu.replace(/%$/, ""), "--cpu", 10, 1000);
      const { meta, proxy } = await requireApp(server, app, { deployed: "scale" });
      const all = services(meta, app);
      const rules: Record<string, AutoscaleRule | undefined> = {};
      for (const { service, value } of pairs) {
        if (!all.some((x) => x.name === service)) fail(`${app} has no service ${service}: ${all.map((x) => x.name).join(", ")}`);
        if (value === "off") {
          if (!meta.autoscale?.[service]) fail(`${service} does not scale on its own`);
          rules[service] = undefined;
          continue;
        }
        const m = /^(\d+)-(\d+)$/.exec(value);
        if (!m) fail(`${service}=${value}: give a range like ${service}=2-8, or ${service}=off`);
        const rule = {
          min: checkInt(m![1], `min of ${service}`, 1, MAX_REPLICAS),
          max: checkInt(m![2], `max of ${service}`, 1, MAX_REPLICAS),
          cpu: cpu ?? meta.autoscale?.[service]?.cpu ?? DEFAULT_CPU,
        };
        const why = autoscaleBlocker(meta, service, rule);
        if (why) fail(why);
        rules[service] = rule;
      }
      // Before the lock: installing may ask for the sudo password. The script reads app.json with jq.
      if (Object.values(rules).some(Boolean)) await ensureTools(server, [{ cmd: "jq" }], "for autoscale");
      const said = Object.entries(rules).map(([k, r]) => (r ? `${k}=${r.min}-${r.max} at ${r.cpu}% CPU` : `${k}=off`));
      const after = await changeApp(server, app, proxy, `autoscale ${app} ${said.join(" ")}`, (m) => withAutoscale(m, rules));
      ok(`autoscale ${app}: ${said.join(", ")}`);
      if (after.autoscale) info(c.dim(`lf autoscale ${app} --now measures once now; the log is ${autoscaleLog(app)}`));
      if (!o.now && !o.json) return;
    }
    if (o.now && (await runScript(server, autoscaleNowScript(app), { codes: [NOW_NO_APP] })).code === NOW_NO_APP) await noApp(server, app);
    const v = await readAutoscale(server, app);
    if (o.json) return printJson(v);
    printAutoscale(v);
  },
});
