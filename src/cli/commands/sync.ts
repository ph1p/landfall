// lf sync: bring the servers of a group in line with the primary after drift (a --partial deploy, a change made with
// -s <one server>, a server that was down). It copies what the primary runs, it does not deploy anything new.
import { defineCommand, serverOpt } from "../cmd";
import { type Server } from "../../core/lib/config";
import { loadProject } from "../../core/lib/project";
import { type ServerRef } from "../../core/lib/config";
import { c, confirm, fail, info, ok, step, warn } from "../../core/lib/term";
import { plural } from "../../core/lib/format";
import { journal, runScript, shq } from "../../core/ssh/ssh";
import { PRELUDE } from "../../core/ssh/templates";
import { changeApp } from "../../core/app/apply";
import { currentRelease, type AppMeta } from "../../core/app/meta";
import { builtImages } from "../../core/app/releases";
import { readApp, appDir, withApp } from "../../core/app/app";
import { relay, relayImages, samePlatforms } from "../../core/deploy/buildlocal";
import { groupTarget } from "../target";

/** What differs from the primary, in words; empty when the server matches it. */
export function syncPlan(primary: { meta: AppMeta; env: string }, t: { meta: AppMeta; env: string }): string[] {
  const p = primary.meta;
  const auto = autoscaled(p);
  const out: string[] = [];
  if (t.meta.current !== p.current) out.push(`release ${t.meta.current || "none"} → ${p.current}`);
  if (t.env !== primary.env) out.push(".env");
  if (!same(scaleOf(t.meta, auto), scaleOf(p, auto))) out.push("scale");
  if (!same(t.meta.weights, p.weights)) out.push("weights");
  if (!same(t.meta.autoscale, p.autoscale)) out.push("autoscale rules");
  return out;
}

/**
 * Servers that run a release the primary never had and that is newer than the primary's: a deploy the primary missed
 * (it was down, or -s <server> --partial). Syncing would take that release back. Release ids are UTC timestamps.
 */
export function aheadOfPrimary(p: AppMeta, members: { name: string; meta: AppMeta }[]): { name: string; meta: AppMeta }[] {
  return members.filter((t) => t.meta.current > p.current && !p.releases.some((r) => r.id === t.meta.current));
}

const same = (a: object | undefined, b: object | undefined) => JSON.stringify(a ?? {}) === JSON.stringify(b ?? {});
const autoscaled = (p: AppMeta) => new Set(Object.keys(p.autoscale ?? {}));

/** The fixed scale: services the primary autoscales keep each server's own count, the rule sets it there. */
function scaleOf(m: AppMeta, auto: Set<string>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(m.scale ?? {})
      .filter(([svc]) => !auto.has(svc))
      .sort(),
  );
}

/** The target's app.json after the sync: the primary's release, scale and rules, the target's own counts of autoscaled services. */
export function synced(t: AppMeta, p: AppMeta): void {
  const release = currentRelease(p)!;
  if (!t.releases.some((r) => r.id === release.id)) t.releases.push(structuredClone(release));
  t.current = release.id;
  const auto = autoscaled(p);
  const scale = scaleOf(p, auto);
  for (const [svc, n] of Object.entries(t.scale ?? {})) if (auto.has(svc)) scale[svc] = n;
  if (Object.keys(scale).length) t.scale = scale;
  else delete t.scale;
  if (p.weights) t.weights = structuredClone(p.weights);
  else delete t.weights;
  if (p.autoscale) t.autoscale = structuredClone(p.autoscale);
  else delete t.autoscale;
  if (p.group) t.group = structuredClone(p.group);
}

/** Copies a release folder from the primary to servers that lack it: one download, one upload each. Journaled. */
function copyRelease(from: Server, to: ServerRef[], app: string, id: string) {
  const releases = `${appDir(app)}/releases`;
  return relay(from, to, {
    what: `release ${id}`,
    down: `tar -C ${shq(releases)} -czf - ${shq(id)}`,
    up: `mkdir -p ${shq(releases)} && tar -xzpf - -C ${shq(releases)}`,
    // Recorded first: an upload that fails halfway leaves a folder undo removes too.
    before: (t) => runScript(t.server, `${PRELUDE}\nrecord ${shq(`sync ${app}: copy release ${id}`)} ${shq(`rm -rf ${shq(`${releases}/${id}`)}`)}`),
  });
}

export const sync = defineCommand({
  name: "sync",
  args: "[name]",
  summary: `Bring every server of an app's group in line with the primary.

Copies what the primary runs to the others: its release (files and built images), .env, scale, weights and
autoscale rules. Services that autoscale keep each server's own count. lf undo <run id> reverts it.`,
  options: {
    server: { ...serverOpt, desc: "the group as a,b (default: .landfall.json's servers); the first one is the primary" },
  },
  async run([n], o) {
    const group = groupTarget(o.server) ?? fail("lf sync works on an app's group: run it in a folder whose .landfall.json lists servers, or pass -s a,b");
    const app = n ?? loadProject(process.cwd())?.name ?? fail("which app? pass a name or run inside a folder with .landfall.json");
    step(`reading ${app} on ${group.map((g) => g.name).join(", ")}`);
    const [primary, ...rest] = await Promise.all(group.map((g) => readApp(g.server, app).then((r) => ({ ...g, ...r }))));
    const p = primary.meta ?? fail(`${app} is not on the primary, ${primary.name}: deploy it there first (lf deploy)`);
    if (p.adopted) fail(`${app} is adopted on ${primary.name}: landfall does not copy adopted apps`);
    const release = currentRelease(p) ?? fail(`${app} has no release on ${primary.name} to copy`);
    // A server new to the group: a first deploy claims its domains and volumes there, a copy would not.
    const missing = rest.filter((r) => !r.meta).map((r) => r.name);
    const noApp = missing.length ? `${app} is not on ${missing.join(", ")}: run lf deploy to put it there` : undefined;
    const members = rest.filter((r): r is typeof r & { meta: AppMeta } => !!r.meta);
    const ahead = aheadOfPrimary(p, members);
    if (ahead.length) {
      const order = [ahead[0], primary, ...members.filter((m) => m !== ahead[0])].map((m) => m.name).join(",");
      fail(
        `${ahead.map((t) => `${t.name} runs ${t.meta.current}`).join(", ")}, newer than ${primary.name}'s ${p.current}: lf sync would take it back. To copy it to the others: lf sync ${app} -s ${order}`,
      );
    }
    const work = members.map((t) => ({ t, diff: syncPlan({ meta: p, env: primary.env }, t) })).filter((w) => w.diff.length);
    if (!work.length) {
      if (noApp) fail(noApp);
      return ok(`${app}: every server matches ${primary.name}`);
    }
    if (noApp) warn(`${noApp}. Syncing the others`);
    for (const w of work) info(`${c.bold(w.t.name)}: ${w.diff.join(", ")}`);
    if (!(await confirm(`Bring ${work.map((w) => w.t.name).join(", ")} in line with ${primary.name}?`, true))) fail("cancelled");

    // Under the primary's lock: a group deploy takes it first, so what it copies is still what the primary runs.
    // Each other server's lock is changeApp's, while it writes there.
    await withApp(primary.server, app, {}, async ({ meta }) => {
      if (meta.updatedAt !== p.updatedAt) fail(`${app} changed on ${primary.name} since it was read: run lf sync again`);
      const lack = work.filter((w) => !w.t.meta.releases.some((r) => r.id === release.id)).map((w) => w.t);
      if (lack.length) {
        const images = builtImages(app, release);
        // Before any transfer: images built for another platform would not run there.
        if (images.length) await samePlatforms([primary.server, ...lack.map((t) => t.server)]);
        await copyRelease(primary.server, lack, app, release.id);
        await relayImages(
          primary.server,
          lack.map((t) => t.server),
          images,
        );
      }
      const done: string[] = [];
      for (const { t } of work) {
        step(`switching ${t.name}`);
        try {
          await changeApp(t.server, app, t.proxy, `sync ${app} with ${primary.name} (release ${release.id})`, (m) => synced(m, p), {
            files: t.env !== primary.env ? { ".env": primary.env } : undefined,
          });
        } catch (e) {
          if (done.length) warn(`${done.join(", ")} already in line with ${primary.name}`);
          throw e;
        }
        done.push(t.name);
      }
      ok(`${app}: ${plural(done.length, "server")} in line with ${primary.name}, ${done.join(", ")} ${c.dim(`(lf undo ${journal.run} reverts it)`)}`);
    });
  },
});
