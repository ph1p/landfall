import { isIP } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { Server } from "../lib/config";
import { managed } from "../lib/confgen";
import { fail } from "../lib/fail";
import { ipHost } from "../lib/format";
import { currentRelease, type SiteMeta } from "../site/meta";
import { mainService, siteHosts } from "../site/routing";
import { isCidr } from "../site/x-landfall";
import { runScript, shq, writeFileCmd } from "../ssh/ssh";
import { DYNAMIC_DIR, OWN_TRAEFIK, PRELUDE, PROXY_FILE, TUNNEL_PORT } from "../ssh/templates";
import { TUNNEL_LOCKED, TUNNEL_PASSWORD, TUNNEL_USER, yamlStr } from "./compose";
import type { Upstream } from "./traffic-merge";

/**
 * An edge server: its Traefik holds a group's domains, gets their certificates, and balances to the servers of the
 * group over their private addresses. Everything about it lives in one file of its Traefik's file provider; the
 * first line holds the state as JSON, so the file is the only record.
 */

/** One server of the group as the edge sees it. `off`: turned off with lf edge; `drain`: a group deploy switches it. */
export interface EdgeMember {
  name: string;
  ip: string;
  weight: number;
  off?: true;
  drain?: true;
}

export interface EdgeState {
  site: string;
  /** The site's domains, routes' domains and redirects: what the edge routes. */
  hosts: string[];
  servers: EdgeMember[];
  /** The main service's x-landfall.healthcheck: the edge checks each server with it. */
  health?: { path: string; interval?: string; timeout?: string };
  /** The edge's cookie, when the main service is sticky. */
  sticky?: string;
}

/** Each server's state as the edge's Traefik sees it: up, down, or unknown when its API did not answer. */
export interface EdgeServerView extends EdgeMember {
  healthy?: boolean;
  /** lf edge --stats: what the server answered for the edge, from the edge's access log. */
  requests?: Omit<Upstream, "addr">;
}

export interface EdgeView {
  site: string;
  edge: string;
  hosts: string[];
  servers: EdgeServerView[];
  /** The path the edge checks each server at, and how often. */
  healthcheck: { path: string; interval: string } | null;
  sticky: string | null;
  /** lf edge --stats: the seconds the requests cover. */
  since?: number;
}

const HEAD = "# landfall-edge ";
/** How often the edge checks each server when the health check names no interval. */
const CHECK_EVERY = "5s";

/** How long a group deploy waits for a drained server's requests when the main service sets no x-landfall.drain. */
export const EDGE_DRAIN_SECONDS = 5;

export const edgeName = (site: string) => `edge-${site}`;
export const edgePath = (site: string) => `${DYNAMIC_DIR}/${edgeName(site)}.yml`;

/** --private-ip's value: an IP address, or none/"" to forget it. */
export function checkPrivateIp(v: string): string | undefined {
  const ip = v.trim();
  if (ip === "" || ip === "none") return undefined;
  if (!isIP(ip)) fail(`not an IP address: ${v}`);
  return ip;
}

/** Whether `ip` is one of `ranges` (addresses or CIDR ranges, as lf traefik behind takes them). */
export function trusts(ranges: string[], ip: string): boolean {
  return ranges.some((r) => {
    if (!isCidr(r)) return false;
    const [net, bits] = r.split("/");
    if (bits === undefined) return net === ip;
    if (isIP(net) !== 4 || isIP(ip) !== 4) return false;
    const n = Number(bits);
    const v4 = (a: string) => a.split(".").reduce((x, o) => x * 256 + Number(o), 0);
    const size = 2 ** (32 - n);
    return Math.floor(v4(net) / size) === Math.floor(v4(ip) / size);
  });
}

/** The servers the edge sends requests to now. */
export const serving = (st: EdgeState) => st.servers.filter((m) => !m.off && !m.drain);

/** The text of the edge's file: the state, then Traefik's router and service. */
export function edgeFile(st: EdgeState): string {
  const name = yamlStr(edgeName(st.site));
  const rule = st.hosts.map((h) => `Host(\`${h}\`)`).join(" || ");
  const lines = [
    `${HEAD}${JSON.stringify(st)}`,
    managed("lf edge changes it, and a group deploy takes each server out while it switches."),
    "http:",
    "  routers:",
    `    ${name}:`,
    `      rule: ${yamlStr(rule)}`,
    "      entryPoints: [websecure]",
    `      service: ${name}`,
    "      tls:",
    "        certResolver: le",
    "  services:",
    `    ${name}:`,
    "      loadBalancer:",
    "        passHostHeader: true",
  ];
  if (st.health)
    lines.push(
      "        healthCheck:",
      `          path: ${yamlStr(st.health.path)}`,
      `          interval: ${yamlStr(st.health.interval ?? CHECK_EVERY)}`,
      ...(st.health.timeout ? [`          timeout: ${yamlStr(st.health.timeout)}`] : []),
      // The servers route by host: the check asks for the site, not for the address.
      `          hostname: ${yamlStr(st.hosts[0])}`,
    );
  if (st.sticky)
    lines.push("        sticky:", "          cookie:", `            name: ${yamlStr(st.sticky)}`, "            secure: true", "            httpOnly: true");
  const on = serving(st);
  if (!on.length) lines.push("        servers: []");
  else {
    lines.push("        servers:");
    // A weight of 1 is Traefik's default: left out, so a Traefik without per-server weights reads the file too.
    for (const m of on) lines.push(`          - url: ${yamlStr(`http://${ipHost(m.ip)}:80`)}`, ...(m.weight !== 1 ? [`            weight: ${m.weight}`] : []));
  }
  return lines.join("\n") + "\n";
}

/** The state in an edge file's first line; undefined for no file, or one landfall did not write. */
export function parseEdge(text: string): EdgeState | undefined {
  const first = text.split("\n", 1)[0];
  if (!first.startsWith(HEAD)) return undefined;
  try {
    const st = JSON.parse(first.slice(HEAD.length));
    return st && typeof st.site === "string" && Array.isArray(st.hosts) && Array.isArray(st.servers) ? st : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The edge's state for a site that runs `meta` (the primary's site.json): its hosts and checks from there, the
 * servers in `group` order. A server already on the edge keeps its weight and off; new ones get weight 1.
 */
export function edgeState(meta: SiteMeta, group: { name: string; ip: string }[], prev?: EdgeState): EdgeState {
  const main = mainService(currentRelease(meta));
  const sticky = main?.opts?.sticky;
  const hosts = siteHosts(meta);
  if (!hosts.length) fail(`${meta.name} has no domains: an edge routes a site by its domains`);
  return {
    site: meta.name,
    hosts,
    servers: group.map(({ name, ip }) => {
      const old = prev?.servers.find((m) => m.name === name);
      return { name, ip, weight: old?.weight ?? 1, ...(old?.off && { off: true as const }) };
    }),
    ...(main?.opts?.healthcheck && { health: main.opts.healthcheck }),
    ...(sticky && { sticky: typeof sticky === "string" ? `${sticky}-edge` : `lf-${meta.name}-edge` }),
  };
}

/** `name` taken out of the edge (a deploy switches it) or put back. */
export const drained = (st: EdgeState, name: string, drain: boolean): EdgeState => ({
  ...st,
  servers: st.servers.map(({ drain: _, ...m }) => (m.name === name && drain ? { ...m, drain: true as const } : m)),
});

const SEP = "\n--8<--edge--8<--\n";

/**
 * Shell that prints the Traefik API URL that follows it, or nothing. A tunnel with a password (tenants on): curl on
 * the host with the login on stdin, never in argv. No curl there: the status stays unknown.
 */
export const TUNNEL_API_GET = `if ${TUNNEL_LOCKED} && [ -r ${TUNNEL_PASSWORD} ]; then
  api_get() { { printf 'user = "${TUNNEL_USER}:'; tr -d '\\n' < ${TUNNEL_PASSWORD}; printf '"\\n'; } | curl -fsS --max-time 5 -K - "$1" 2>/dev/null || true; }
else api_get() { docker exec traefik wget -qO- "$1" 2>/dev/null || true; }; fi
api_get`;

/** The edge's file for `site` (its text, "" for none) and, from its Traefik's API, each server's health. */
export async function readEdge(edge: Server, site: string): Promise<{ text: string; state?: EdgeState; status?: Record<string, string> }> {
  const api = `http://127.0.0.1:${TUNNEL_PORT}/api/http/services/${edgeName(site)}@file`;
  const { stdout } = await runScript(
    edge,
    `cat ${shq(edgePath(site))} 2>/dev/null || true; printf %s ${shq(SEP)}
${TUNNEL_API_GET} ${shq(api)}`,
    {
      capture: true,
    },
  );
  const [text, json = ""] = stdout.split(SEP);
  let status: Record<string, string> | undefined;
  try {
    status = JSON.parse(json).serverStatus;
  } catch {}
  return { text, state: parseEdge(text), status };
}

/** What `lf edge <site> --json` prints. */
export function edgeView(edge: string, st: EdgeState, status?: Record<string, string>): EdgeView {
  return {
    site: st.site,
    edge,
    hosts: st.hosts,
    servers: st.servers.map((m) => {
      const s = status?.[`http://${ipHost(m.ip)}:80`];
      return { ...m, ...(s && { healthy: s === "UP" }) };
    }),
    healthcheck: st.health ? { path: st.health.path, interval: st.health.interval ?? CHECK_EVERY } : null,
    sticky: st.sticky ?? null,
  };
}

/** Refuses a change while the file is not the one read: another lf edge or deploy changed it meanwhile. */
const unchanged = (site: string, before: string) =>
  `[ "$(cat ${shq(edgePath(site))} 2>/dev/null || true)" = ${shq(before.replace(/\n+$/, ""))} ] || { echo ${shq(`the edge of ${site} changed while this ran: run it again`)} >&2; exit 1; }`;

/** Script lines that write the edge's file (`st`), or remove it (null), journaled with the shell that puts it back. */
export function edgeLines(site: string, before: string, st: EdgeState | null, what: string): string[] {
  const path = edgePath(site);
  return [
    PRELUDE,
    `{ [ ! -f ${PROXY_FILE} ] && ${OWN_TRAEFIK}; } || { echo ${shq("an edge needs landfall's own Traefik (its file provider): lf traefik setup")} >&2; exit 1; }`,
    unchanged(site, before),
    `u=$(saved ${shq(path)}) || exit 1`,
    // Traefik watches the directory and must never read half a file.
    st ? writeFileCmd(path, edgeFile(st)) : `_as ${DYNAMIC_DIR} rm -f ${shq(path)}`,
    `record ${shq(what)} "$u"`,
  ];
}

/** Writes the edge's file, or removes it (null); `before` is the text read, so a change in between is refused. */
export async function writeEdge(edge: Server, site: string, before: string, st: EdgeState | null, what: string) {
  await runScript(edge, edgeLines(site, before, st, what).join("\n"));
}

/**
 * A group deploy's hold on the edge of `site`: `out` takes a server out of it before it switches, while another
 * server still serves, and waits for its requests to finish (x-landfall.drain of the release it switches to); `back` puts it in again with the hosts and checks of the
 * release it now runs. Undefined when the edge has no file for the site. Every write joins the deploy's run.
 */
export async function edgeDrain(edge: Server, site: string) {
  let { text, state } = await readEdge(edge, site);
  if (!state) return undefined;
  let st = state;
  const write = async (next: EdgeState, what: string) => {
    const file = edgeFile(next);
    if (file !== text) await writeEdge(edge, site, text, next, what);
    [text, st] = [file, next];
  };
  return {
    async out(name: string, meta: SiteMeta) {
      const next = drained(st, name, true);
      if (!serving(st).some((m) => m.name === name) || !serving(next).length) return;
      await write(next, `edge ${site}: drain ${name}`);
      await sleep((mainService(currentRelease(meta))?.drain ?? EDGE_DRAIN_SECONDS) * 1000);
    },
    back: (name: string, meta: SiteMeta) =>
      write(
        edgeState(
          meta,
          st.servers.map(({ name, ip }) => ({ name, ip })),
          drained(st, name, false),
        ),
        `edge ${site}: ${name} back`,
      ),
  };
}
