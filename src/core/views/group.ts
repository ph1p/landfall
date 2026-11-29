// A group: one site that runs on several servers (.landfall.json's `servers`). Read here as one object: a row per
// server and what differs between them (drift). lf sites info --json prints it; the web UI's group view reads it.
import { loadConfig } from "../lib/config";
import { loadProject, projectEdge, projectGroup } from "../lib/project";
import { type ServerRef } from "../lib/config";
import { errorMessage } from "../lib/fail";
import { overview, type Overview } from "../server/overview";
import { currentRelease, type AutoscaleRule, type SiteMeta } from "../site/meta";
import { scaleView } from "../site/scale";
import { statusKind } from "../site/status";
import { certMode } from "../traefik/dns";
import { edgeView, readEdge, type EdgeView } from "../traefik/edge";

/** What a server's site.json says about the site: its release, scale and autoscale rules. */
function onServer(self: string, meta: SiteMeta, state: string): Omit<GroupServer, "server"> {
  const live = currentRelease(meta);
  return {
    reachable: true,
    release: live?.id ?? meta.current,
    state,
    replicas: Object.fromEntries(scaleView(meta).map((r) => [r.service, r.replicas])),
    pinned: (live?.services ?? []).filter((s) => s.pin?.server === self).map((s) => s.name),
    ...(meta.autoscale && Object.keys(meta.autoscale).length > 0 && { autoscale: meta.autoscale }),
  };
}

/** One server of a group. */
export interface GroupServer {
  server: string;
  /** False when the server did not answer in time: the other fields are then unknown. */
  reachable: boolean;
  /** Why it was not reached. */
  error?: string;
  /** The live release's id; none when the site is not on that server. */
  release?: string;
  /** Like a site row's status ("Up 3 hours", "not running"); "missing" without the site, "unreachable" without the server. */
  state: string;
  /** Containers wanted per service. */
  replicas: Record<string, number>;
  /** Services pinned to this server (x-landfall.server): they run here only. */
  pinned: string[];
  /** lf autoscale's rules on this server (site.json): each server scales its own containers. */
  autoscale?: Record<string, AutoscaleRule>;
  /** Not a server of the group, but site.json there names the group: the site was left behind when the group changed. */
  outside?: boolean;
  /** Its .env by checksum (Overview.env): drift when it differs from the primary's. */
  env?: string;
}

export type DriftKind = "release" | "scale" | "env" | "missing" | "outside" | "edge";

/** What lf sites info --json prints for a site with several servers. */
export interface GroupSiteView {
  site: string;
  /** The first server: hooks that run once run there; the others are compared with it. */
  primary: string;
  /** The domains of the site, as the primary serves them. */
  domains: string[];
  /** How certificates are made: "http" (each server answers Let's Encrypt on port 80), "dns" (lf traefik dns on every
   * server), "lb" (lf traefik behind on every server: the balancer ends TLS), "edge" (an edge server gets them and
   * balances to the group). Mixed settings count as "http". */
  tls: "http" | "dns" | "lb" | "edge";
  servers: GroupServer[];
  /** The edge in front of the group (edge in .landfall.json): its view, or why it was not read. */
  edge?: { server: string; view?: EdgeView; error?: string };
  /** Where a server differs from the primary: another release or scale, no site at all, a site outside the group, or
   * a server the edge does not send to (or sends to, outside the group). */
  drift: { kind: DriftKind; server: string; detail: string }[];
  /** ok: every server reached, on the same release, running. drift: they differ. down: one is unreachable or not running. */
  health: "ok" | "drift" | "down";
}

/** How long one server may take: a dead one does not slow the others down. */
export const GROUP_TIMEOUT = 15_000;

const scaleText = (r: Record<string, number>) =>
  Object.entries(r)
    .map(([s, n]) => `${s}=${n}`)
    .join(" ") || "none";

/** The group view from each server's overview (or the error reaching it). No I/O: the tests call it directly. */
export function groupViewOf(
  site: string,
  reads: { server: string; overview?: Overview; error?: string }[],
  tls: GroupSiteView["tls"] = "http",
  outside: { server: string; overview?: Overview }[] = [],
  edge?: GroupSiteView["edge"],
): GroupSiteView {
  const servers: GroupServer[] = reads.map(({ server, overview: o, error }) => {
    if (!o) return { server, reachable: false, error: error ?? "no answer", state: "unreachable", replicas: {}, pinned: [] };
    const st = o.sites.find((s) => s.meta.name === site);
    if (!st) return { server, reachable: true, state: "missing", replicas: {}, pinned: [] };
    return { server, ...onServer(server, st.meta, st.status), env: o.env };
  });
  const primary = servers[0];
  const drift: GroupSiteView["drift"] = [];
  for (const s of servers) {
    if (!s.reachable) continue;
    if (s.state === "missing") {
      drift.push({ kind: "missing", server: s.server, detail: `${site} is not on ${s.server}` });
      continue;
    }
    if (s === primary || !primary.reachable || primary.state === "missing") continue;
    if (s.release !== primary.release)
      drift.push({ kind: "release", server: s.server, detail: `release ${s.release ?? "none"}, ${primary.server} runs ${primary.release ?? "none"}` });
    if (scaleText(s.replicas) !== scaleText(primary.replicas))
      drift.push({ kind: "scale", server: s.server, detail: `${scaleText(s.replicas)}, ${primary.server} runs ${scaleText(primary.replicas)}` });
    if (s.env && primary.env && s.env !== primary.env)
      drift.push({ kind: "env", server: s.server, detail: s.env === "none" ? `no .env, ${primary.server} has one` : `.env differs from ${primary.server}'s` });
  }
  const down = servers.some((s) => !s.reachable || (s.state !== "missing" && statusKind(s.state) === "down"));
  // A server the group left that still runs the site: it serves the domains too. Unreachable ones are left out.
  for (const { server, overview: o } of outside) {
    const st = o?.sites.find((s) => s.meta.name === site);
    if (!st) continue;
    servers.push({ server, ...onServer(server, st.meta, st.status), outside: true });
    drift.push({
      kind: "outside",
      server,
      detail: `${site} runs on ${server}, which is not in the group: lf sites rm ${site} -s ${server}, or add it to servers`,
    });
  }
  // The edge balances to the servers it knows: one the group gained needs lf edge add again, one it lost goes.
  const behind = edge?.view?.servers.map((m) => m.name);
  if (behind) {
    for (const { server } of reads)
      if (!behind.includes(server))
        drift.push({ kind: "edge", server, detail: `the edge ${edge!.server} does not send requests to ${server}: lf edge add ${edge!.server} ${site}` });
    for (const server of behind)
      if (!reads.some((r) => r.server === server))
        drift.push({
          kind: "edge",
          server,
          detail: `the edge ${edge!.server} sends requests to ${server}, which is not in the group: lf edge add ${edge!.server} ${site}`,
        });
  }
  const main = reads[0]?.overview?.sites.find((s) => s.meta.name === site);
  return {
    site,
    primary: primary?.server ?? "",
    domains: main?.domains ?? reads.flatMap((r) => r.overview?.sites.find((s) => s.meta.name === site)?.domains ?? []).filter((d, i, a) => a.indexOf(d) === i),
    tls: edge?.view ? "edge" : tls,
    ...(edge && { edge }),
    servers,
    drift,
    health: down ? "down" : drift.length ? "drift" : "ok",
  };
}

/** `p`, or its error after `ms`. */
export function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not answer within ${ms / 1000}s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

/** Reads every server of the group at once, each within `ms`, and the edge in front of it. */
export async function groupView(site: string, servers: ServerRef[], edge?: ServerRef, ms = GROUP_TIMEOUT): Promise<GroupSiteView> {
  const edgeRead = edge && readEdgeView(site, edge, ms);
  const reads = await Promise.all(
    servers.map(async ({ name, server }) => {
      try {
        return { server: name, overview: await within(overview(server, { envOf: site }), ms, name) };
      } catch (e: any) {
        return { server: name, error: errorMessage(e) };
      }
    }),
  );
  const modes = new Set(servers.map(({ server }) => certMode(server)));
  // Servers that were in the group (site.json on a member names them) but are not now, if this machine knows them.
  const known = loadConfig().servers;
  const left = [
    ...new Set(
      reads.flatMap((r) => {
        const g = r.overview?.sites.find((s) => s.meta.name === site)?.meta.group;
        return [...(g?.servers ?? []), ...(g?.left ?? [])];
      }),
    ),
  ].filter((n) => !servers.some((s) => s.name === n) && known[n] && !known[n].tenant);
  const outside = await Promise.all(
    left.map(async (name) => ({ server: name, overview: await within(overview(known[name]), ms, name).catch(() => undefined) })),
  );
  return groupViewOf(site, reads, modes.size === 1 ? [...modes][0] : "http", outside, await edgeRead);
}

async function readEdgeView(site: string, edge: ServerRef, ms: number): Promise<GroupSiteView["edge"]> {
  try {
    const { state, status } = await within(readEdge(edge.server, site), ms, edge.name);
    return state
      ? { server: edge.name, view: edgeView(edge.name, state, status) }
      : { server: edge.name, error: `no edge for ${site}: lf edge add ${edge.name} ${site}` };
  } catch (e: any) {
    return { server: edge.name, error: errorMessage(e) };
  }
}

/** A group the web UI lists: a site, its servers and the project folder whose .landfall.json names them. */
export interface GroupEntry {
  site: string;
  servers: string[];
  path: string;
  /** The edge in front of it: edge in .landfall.json. */
  edge?: string;
}

/** The groups of these project folders: each one whose .landfall.json lists two or more servers. A broken file is skipped. */
export function knownGroups(paths: string[]): GroupEntry[] {
  const out: GroupEntry[] = [];
  for (const path of new Set(paths)) {
    try {
      const p = loadProject(path);
      const servers = projectGroup(p);
      if (!p || servers.length < 2 || out.some((g) => g.site === p.name)) continue;
      let edge: string | undefined;
      try {
        edge = projectEdge(p);
      } catch {}
      out.push({ site: p.name, servers, path, ...(edge && { edge }) });
    } catch {}
  }
  return out;
}
