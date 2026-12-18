// The infrastructure map: every server, its Traefik, apps, tenants, containers, volumes and domains, as nodes and edges
// laid out in columns. No node imports: the web page builds it from the overviews it already reads.
import type { Overview, Unrouted } from "../server/overview";
import type { Remembered } from "../deploy/remembered";
import { currentRelease } from "../app/meta";
import { statusKind, worse, type StatusKind } from "../app/status";
import { oldLayoutError } from "../lib/version";

export type NodeKind =
  | "machine"
  | "project"
  | "server"
  | "proxy"
  | "app"
  | "external"
  | "container"
  | "service"
  | "volume"
  | "domain"
  | "redirect"
  | "tenant"
  | "add";
/** What a node shows as its dot: grey when nothing is known. */
export type Health = "up" | "warn" | "down" | "";
/** What a ghost node offers to add. */
export type AddAction = "server" | "setup" | "app" | "domain";

export interface GraphNode {
  id: string;
  kind: NodeKind;
  label: string;
  sub?: string;
  health: Health;
  x: number;
  y: number;
  /** The server it belongs to, and the app, service, tenant or domain it names. */
  server?: string;
  app?: string;
  ref?: string;
  add?: AddAction;
}
export type EdgeKind = "ssh" | "proxy" | "route" | "runs" | "mount" | "serves" | "redirect" | "deploys" | "tunnel" | "passthrough" | "group" | "edge" | "pin";
export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  kind: EdgeKind;
  health: Health;
}
export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  width: number;
  height: number;
  /** Each server's box (header included): where a dropped project deploys to. */
  bands: { server: string; y: number; h: number }[];
}

export interface ServerInput {
  name: string;
  target: string;
  isDefault?: boolean;
  /** Whether landfall's ssh login works; undefined until checked. */
  reach?: "ok" | "login" | "down";
  overview?: Overview;
  error?: string;
  /** Shown under its name in place of the address: "checking…", "reading…". */
  note?: string;
  /** The login is a tenant's: its own Traefik and apps, set up by the server's admin. */
  tenant?: boolean;
  /** `lf tenant ls` once read: whether each tenant's Docker runs, and what it holds. */
  tenantRows?: { user: string; active: boolean; running: boolean; apps?: number; containers?: number }[];
}
export interface GraphOptions {
  containers?: boolean;
  volumes?: boolean;
  domains?: boolean;
  /** Containers Traefik does not route, and Compose projects landfall did not deploy. */
  others?: boolean;
  /** The tenants the central Traefik passes domains to, with those domains. */
  tenants?: boolean;
  /** Ghost nodes that add a server, an app or a domain. */
  add?: boolean;
  /** Servers drawn folded: the server and its proxy only, with a count of what runs there. */
  folded?: string[];
}

// Layout: a column per layer, a box per server that holds what runs on it; an app's block is as tall as its tallest
// child column. The server node is the box itself: its header row sits at the box's top.
export const NODE_W = 216;
export const NODE_H = 50;
export const STEP = 62;
const BAND_GAP = 28;
const COL = { machine: 0, proxy: 300, app: 556, child: 812, domain: 1068 };
/** A server's box: where it starts, how wide it is, its header and the room below its last row. */
export const BOX = { x: 268, w: COL.domain + NODE_W + 24 - 268, head: 46, foot: 14 };
export const GRAPH_COLUMNS: [keyof typeof COL, string][] = [
  ["machine", "This machine"],
  ["proxy", "Proxy"],
  ["app", "Apps and redirects"],
  ["child", "Containers and volumes"],
  ["domain", "Domains"],
];
export const columnX = (c: keyof typeof COL) => COL[c];

const HEALTH: Record<StatusKind, Health> = { up: "up", done: "", warn: "warn", down: "down" };
export const healthOf = (status: string): Health => (status ? HEALTH[statusKind(status)] : "down");
/** The worst of a group's statuses. */
const worst = (statuses: string[]): Health => (statuses.length ? HEALTH[statusKind(statuses.reduce((a, b) => (worse(b, a) ? b : a)))] : "");
const ORDER: Health[] = ["", "up", "warn", "down"];
const worstOf = (hs: Health[]): Health => hs.reduce((a, b) => (ORDER.indexOf(b) > ORDER.indexOf(a) ? b : a), "" as Health);
/** What a folded server stands for: "4 apps · 1 down · 9 domains". */
function foldedSummary(ov: Overview): string {
  const down = ov.apps.filter((x) => !x.status || healthOf(x.status) === "down").length;
  const domains = ov.apps.reduce((n, x) => n + x.domains.length, 0) + ov.others.reduce((n, x) => n + x.domains.length, 0);
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
  const tenants = ov.tenants?.length ?? 0;
  return [
    n(ov.apps.length, "app"),
    down ? `${down} down` : "",
    ov.others.length ? `${ov.others.length} other` : "",
    tenants ? n(tenants, "tenant") : "",
    n(domains, "domain"),
  ]
    .filter(Boolean)
    .join(" · ");
}
const REACH: Record<string, Health> = { ok: "up", login: "warn", down: "down" };
/** What an app's line says besides its status: how it gets there and who may see it. */
const appSub = (app: Overview["apps"][number]) =>
  [
    app.kind,
    app.meta.adopted ? "adopted" : "",
    app.meta.autodeploy ? "autodeploy" : "",
    app.meta.auth?.length ? "login" : "",
    app.meta.group ? "group" : "",
    app.status || "not running",
  ]
    .filter(Boolean)
    .join(" · ");

export function infraGraph(servers: ServerInput[], projects: Remembered[], o: GraphOptions = {}): Graph {
  const opt = { containers: true, volumes: true, domains: true, others: true, tenants: true, add: true, folded: [] as string[], ...o };
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const bands: Graph["bands"] = [];
  const node = (n: Omit<GraphNode, "health"> & { health?: Health }) => (nodes.push({ health: "", ...n }), n.id);
  const edge = (from: string, to: string, kind: EdgeKind, health: Health = "") => edges.push({ id: `${kind}:${from}>${to}`, from, to, kind, health });

  const machine = node({ id: "machine", kind: "machine", label: "This machine", sub: "lf, ssh keys, projects", x: COL.machine, y: 0 });
  let y = 0;
  for (const s of servers) {
    const top = y;
    const sid = `server:${s.name}`;
    const ov = s.overview;
    const folded = opt.folded.includes(s.name);
    // Rows in the apps column; each app's block may span more rows for its children and domains.
    let row = 0;
    const at = (r: number) => top + BOX.head + r * STEP;
    const front = ov?.traefik ? `proxy:${s.name}` : sid;
    const block = (rows: number) => ((row += Math.max(1, rows)), row - Math.max(1, rows));
    const domains = (owner: string, list: string[], redirects: string[], r: number, health: Health) => {
      if (!opt.domains) return;
      list.forEach((d, i) =>
        edge(owner, node({ id: `domain:${s.name}:${d}`, kind: "domain", label: d, server: s.name, ref: d, health, x: COL.domain, y: at(r + i) }), "serves"),
      );
      redirects.forEach((d, i) =>
        edge(
          node({ id: `domain:${s.name}:${d}`, kind: "domain", label: d, sub: "redirect", server: s.name, ref: d, x: COL.domain, y: at(r + list.length + i) }),
          owner,
          "redirect",
        ),
      );
    };
    if (ov && !folded) {
      for (const app of ov.apps) {
        const m = app.meta;
        const vols = opt.volumes ? (m.volumes ?? []) : [];
        const svcs = opt.containers ? app.services : [];
        const doms = opt.domains ? app.domains.length + app.redirects.length + (opt.add && app.main ? 1 : 0) : 0;
        const r = block(Math.max(svcs.length + vols.length, doms));
        const id = node({
          id: `app:${s.name}:${m.name}`,
          kind: "app",
          label: m.name,
          sub: appSub(app),
          health: app.status ? worst(app.services.map((x) => x.status)) || healthOf(app.status) : "down",
          server: s.name,
          app: m.name,
          x: COL.app,
          y: at(r),
        });
        edge(front, id, app.domains.length ? "route" : "tunnel", app.domains.length ? healthOf(app.status) : "");
        svcs.forEach((x, i) =>
          edge(
            id,
            node({
              id: `service:${s.name}:${m.name}:${x.service}`,
              kind: "service",
              label: x.service,
              sub: x.status,
              health: healthOf(x.status),
              server: s.name,
              app: m.name,
              ref: x.service,
              x: COL.child,
              y: at(r + i),
            }),
            "runs",
            healthOf(x.status),
          ),
        );
        vols.forEach((v, i) =>
          edge(
            id,
            node({
              id: `volume:${s.name}:${m.name}:${v}`,
              kind: "volume",
              label: v,
              sub: "volume",
              server: s.name,
              app: m.name,
              ref: v,
              x: COL.child,
              y: at(r + svcs.length + i),
            }),
            "mount",
          ),
        );
        domains(id, app.domains, app.redirects, r, healthOf(app.status));
        if (opt.add && opt.domains && app.main) {
          const d = app.domains.length + app.redirects.length;
          edge(
            id,
            node({
              id: `add:domain:${s.name}:${m.name}`,
              kind: "add",
              add: "domain",
              label: "Add a domain",
              server: s.name,
              app: m.name,
              x: COL.domain,
              y: at(r + d),
            }),
            "serves",
          );
        }
      }
      if (opt.others) {
        for (const e of ov.others) {
          const r = block(opt.domains ? e.domains.length : 1);
          const id = node({
            id: `external:${s.name}:${e.name}`,
            kind: "external",
            label: e.name,
            sub: `not landfall's · ${e.status}`,
            health: healthOf(e.status),
            server: s.name,
            ref: e.name,
            x: COL.app,
            y: at(r),
          });
          edge(front, id, "route", healthOf(e.status));
          domains(id, e.domains, [], r, healthOf(e.status));
        }
        // Containers of one Compose project (a mail server's dozen) are one node; a lone container is itself.
        const groups = new Map<string, Unrouted[]>();
        for (const c of ov.unrouted) {
          const k = c.project ?? `\0${c.container}`;
          groups.set(k, [...(groups.get(k) ?? []), c]);
        }
        for (const [k, list] of groups) {
          const r = block(1);
          const c = list[0];
          const one = list.length === 1;
          const sub = one ? [c.image, c.ports.length ? `:${c.ports.join(", :")}` : ""].filter(Boolean).join(" ") : `${list.length} containers · tunnel only`;
          const ref = one ? c.container : k;
          edge(
            sid,
            node({
              id: `container:${s.name}:${ref}`,
              kind: "container",
              label: one ? c.container : k,
              sub,
              health: worst(list.map((x) => x.status)),
              server: s.name,
              ref,
              x: COL.app,
              y: at(r),
            }),
            "tunnel",
            worst(list.map((x) => x.status)),
          );
        }
      }
      // A tenant's domains reach its own Traefik through the central one, still encrypted: what runs there is the tenant's.
      if (opt.tenants)
        for (const t of ov.tenants ?? []) {
          const r = block(opt.domains ? t.domains.length : 1);
          const row = s.tenantRows?.find((x) => x.user === t.user);
          const health: Health = row ? (row.running ? "up" : "down") : "";
          const id = node({
            id: `tenant:${s.name}:${t.user}`,
            kind: "tenant",
            label: t.user,
            sub: ["tenant", row?.apps !== undefined ? `${row.apps} app${row.apps === 1 ? "" : "s"}` : "", row ? (row.running ? "running" : "stopped") : ""]
              .filter(Boolean)
              .join(" · "),
            health,
            server: s.name,
            ref: t.user,
            x: COL.app,
            y: at(r),
          });
          edge(front, id, "passthrough", health);
          domains(id, t.domains, [], r, health);
        }
      for (const red of ov.redirects.list) {
        const r = block(1);
        edge(
          front,
          node({
            id: `redirect:${s.name}:${red.host}`,
            kind: "redirect",
            label: red.host,
            sub: `→ ${red.to}`,
            server: s.name,
            ref: red.host,
            x: COL.app,
            y: at(r),
          }),
          "redirect",
        );
      }
      if (opt.add && ov.ready) {
        const r = block(1);
        edge(front, node({ id: `add:app:${s.name}`, kind: "add", add: "app", label: "Deploy an app", server: s.name, x: COL.app, y: at(r) }), "route");
      }
    }
    const rows = Math.max(row, 1);
    // ssh works, but the server keeps landfall's pre-1.0 layout: a warning with its fix, not an outage.
    const old = !!s.error && oldLayoutError(s.error);
    // The server is its box; the proxy sits in the first row, beside the first app.
    node({
      id: sid,
      kind: "server",
      label: s.name,
      sub: old
        ? "needs lf server upgrade"
        : s.error
          ? "cannot read it"
          : folded && ov
            ? foldedSummary(ov)
            : (s.note ?? (s.tenant ? `tenant · ${s.target}` : s.target)),
      health: old
        ? "warn"
        : s.error
          ? "down"
          : folded && ov
            ? worstOf([REACH[s.reach ?? ""] ?? "", ...ov.apps.map((x) => (x.status ? healthOf(x.status) : "down"))])
            : (REACH[s.reach ?? ""] ?? ""),
      server: s.name,
      x: BOX.x,
      y: top,
    });
    edge(machine, sid, "ssh", REACH[s.reach ?? ""] ?? "");
    if (ov?.traefik) {
      const h = healthOf(ov.traefik);
      node({
        id: front,
        kind: "proxy",
        label: ov.proxy,
        sub: `Traefik${s.tenant ? " (the tenant's)" : ov.adopted ? " (yours)" : ""} · ${ov.traefik}`,
        health: h,
        server: s.name,
        x: COL.proxy,
        y: at(0),
      });
      edge(sid, front, "proxy", h);
    } else if (ov && opt.add && !s.tenant) {
      // Not set up, or set up without Traefik: the next step is setup. A tenant cannot: its admin sets it up.
      const id = node({
        id: `add:setup:${s.name}`,
        kind: "add",
        add: "setup",
        label: ov.ready ? "Install Traefik" : "Set up this server",
        sub: ov.ready ? "lf setup" : "Docker, Traefik, firewall",
        server: s.name,
        x: COL.proxy,
        y: at(0),
      });
      edge(sid, id, "proxy");
    }
    // A server it could not read is its header alone.
    const h = ov ? BOX.head + rows * STEP - (STEP - NODE_H) + BOX.foot : BOX.head - 8;
    bands.push({ server: s.name, y: top, h });
    y = top + h + BAND_GAP;
  }
  if (opt.add) {
    const id = node({ id: "add:server", kind: "add", add: "server", label: "Add a server", sub: "ssh alias or new machine", x: BOX.x, y });
    edge(machine, id, "ssh");
    y += STEP;
  }

  // An app that runs on several servers: each server's copy links to the nearest one above it in the same group.
  const copies: { n: GraphNode; servers: string[] }[] = [];
  for (const n of nodes) {
    const g = n.kind === "app" ? servers.find((s) => s.name === n.server)?.overview?.apps.find((x) => x.meta.name === n.app)?.meta.group : undefined;
    if (!g?.servers.includes(n.server!)) continue;
    const prev = copies.findLast((c) => c.n.app === n.app && (c.servers.includes(n.server!) || g.servers.includes(c.n.server!)));
    if (prev) edge(prev.n.id, n.id, "group");
    copies.push({ n, servers: g.servers });
  }

  // An edge server's Traefik sends an app's requests to its copies on the servers of the group.
  const ids = new Set(nodes.map((n) => n.id));
  for (const s of servers)
    for (const st of s.overview?.edges ?? [])
      for (const m of st.servers) {
        const [from, to] = [`proxy:${s.name}`, `app:${m.name}:${st.app}`];
        if (ids.has(from) && ids.has(to)) edge(from, to, "edge", m.off || m.drain ? "" : "up");
      }

  // A service pinned to one server of a group: the app's copies on the other servers reach it there.
  for (const s of servers)
    for (const app of s.overview?.apps ?? []) {
      const g = app.meta.group;
      if (!g?.self) continue;
      for (const p of currentRelease(app.meta)?.services ?? []) {
        const [from, to] = [`app:${s.name}:${app.meta.name}`, `service:${p.pin?.server}:${app.meta.name}:${p.name}`];
        if (p.pin && p.pin.server !== g.self && ids.has(from) && ids.has(to)) edge(from, to, "pin");
      }
    }

  // Local projects sit beside the app they deploy, below the machine; one that lost its app points at its server.
  const at = new Map(nodes.map((n) => [n.id, n]));
  let next = STEP;
  const placed = projects
    .map((p) => ({ p, to: at.get(`app:${p.server}:${p.name}`) ?? at.get(`server:${p.server}`) }))
    .filter((x) => x.to)
    .sort((a, b) => a.to!.y - b.to!.y);
  for (const { p, to } of placed) {
    const py = Math.max(next, to!.y);
    next = py + STEP;
    const id = node({
      id: `project:${p.path}`,
      kind: "project",
      label: p.name,
      sub: p.path,
      server: p.server,
      app: p.name,
      ref: p.path,
      x: COL.machine,
      y: py,
    });
    edge(id, to!.id, "deploys", to!.kind === "app" ? "" : "warn");
  }
  const height = Math.max(y, next, NODE_H);
  return { nodes, edges, width: BOX.x + BOX.w, height, bands };
}
