import { defineCommand, serverOpt, splitAssignments } from "../cmd";
import { checkInt, resolveServer } from "../../core/lib/config";
import { loadProject, PROJECT_FILE, projectEdge, projectGroup, saveProject } from "../../core/lib/project";
import { type ServerRef } from "../../core/lib/config";
import { c, confirm, confirmRisky, fail, info, ok, printJson, table, warn } from "../../core/lib/term";
import { isPublic4 } from "../../core/server/facts";
import { lookupDns } from "../../core/site/claim";
import { mainService } from "../../core/site/routing";
import { currentRelease } from "../../core/site/meta";
import { readSite } from "../../core/site/site";
import { edgePath, edgeState, edgeView, readEdge, serving, trusts, writeEdge, type EdgeServerView, type EdgeState } from "../../core/traefik/edge";
import { edgeHealthText } from "../../core/traefik/edge-health";
import { parseSince, spanLabel, traffic } from "../../core/traefik/traffic";
import { upstreamsByIp } from "../../core/traefik/traffic-merge";
import { serverList } from "../target";

const edgeOpt = { type: "string", desc: "the edge server (default: edge in .landfall.json)" } as const;

/** The site of the first positional, else of ./.landfall.json; the edge of --edge, else of ./.landfall.json. */
function edgeTarget(site: string | undefined, edge: string | undefined) {
  const project = loadProject(process.cwd());
  const name = site ?? project?.name;
  if (!name) fail("which site? pass a name or run inside a folder with .landfall.json");
  const via = edge ?? (project?.name === name ? projectEdge(project) : undefined);
  if (!via) fail(`which edge? pass --edge <server>, or put one in front of ${name} with lf edge add <server>`);
  const e = resolveServer(via);
  if (e.server.tenant) fail(`${e.name} is a tenant login: an edge changes the server's Traefik, ask its admin`);
  return { site: name!, project, edge: e };
}

/** The edge's state for `site`, or a failure that says how to add one. */
async function current(edge: ServerRef, site: string) {
  const read = await readEdge(edge.server, site);
  if (!read.state) {
    if (read.text.trim()) fail(`${edgePath(site)} on ${edge.name} was not written by landfall: move it away first`);
    fail(`${edge.name} is not an edge for ${site}: lf edge add ${edge.name} ${site}`);
  }
  return { ...read, state: read.state! };
}

const stateOf = (m: EdgeState["servers"][number]) => (m.off ? "off" : m.drain ? "draining" : "on");

export const edge = defineCommand({
  name: "edge",
  args: "[site] [<server>=on|off|<weight>...]",
  summary: `Show the edge in front of a site's group, or turn its servers on, off, or weigh them.

The edge's Traefik holds the site's domains and sends each request to one of the servers.
on and off add a server to the edge or take it out; a number is its weight (default 1: a server with 2 gets twice
the requests). Turning off the last server that is on needs --force: the site would answer 503 to everyone.
lf undo puts the edge back.
--stats adds each server's requests, 4xx and 5xx from the edge's access log.`,
  options: {
    edge: edgeOpt,
    force: { type: "boolean", desc: "turn off the last server that is on" },
    stats: { type: "boolean", desc: "each server's requests, 4xx and 5xx from the edge's access log" },
    since: { type: "string", desc: "how far back --stats looks: 30m, 24h, 7d", default: "24h" },
    json: { type: "boolean", desc: "machine-readable output" },
  },
  async run(pos, o) {
    const { names, pairs } = splitAssignments(pos);
    if (names.length > 1) fail(`one site at a time: ${names.join(", ")}`);
    if (o.stats && pairs.length) fail("--stats only shows the edge: change its servers in a separate lf edge");
    const { site, edge: e } = edgeTarget(names[0], o.edge);
    // --stats reads the edge's access log while current reads its file: two ssh round trips at once.
    // The whole log, filtered to the edge's hosts here: an edge server mostly carries edges, so the rest is small.
    const secs = o.stats ? parseSince(o.since) : 0;
    const log = o.stats ? traffic(e.server, secs) : undefined;
    log?.catch(() => {});
    const { text, state, status } = await current(e, site);
    if (!pairs.length) {
      const v = edgeView(e.name, state, status);
      if (log) {
        const answered = upstreamsByIp((await log).hosts.filter((h) => v.hosts.includes(h.host)));
        v.since = secs;
        for (const m of v.servers) m.requests = answered.get(m.ip) ?? { count: 0, "4xx": 0, "5xx": 0 };
      }
      if (o.json) return void printJson(v);
      const health = (m: EdgeServerView) => (m.healthy === undefined ? "?" : m.healthy ? c.green("up") : c.red("down"));
      const asked = (m: EdgeServerView) => (m.requests ? [String(m.requests.count), String(m.requests["4xx"]), String(m.requests["5xx"])] : []);
      table([
        ["SERVER", "ADDRESS", "WEIGHT", "STATE", "HEALTH", ...(log ? [`REQUESTS (${spanLabel(secs)})`, "4XX", "5XX"] : [])],
        ...v.servers.map((m) => [m.name, m.ip, String(m.weight), stateOf(m), health(m), ...asked(m)]),
      ]);
      info(c.dim(`${e.name} routes ${v.hosts.join(", ")}, ${edgeHealthText(v.healthcheck)}`));
      return;
    }
    const next: EdgeState = structuredClone(state);
    const changed: string[] = [];
    for (const p of pairs) {
      const [name, value] = [p.slice(0, p.indexOf("=")), p.slice(p.indexOf("=") + 1)];
      const m = next.servers.find((s) => s.name === name);
      if (!m) fail(`${name} is not behind the edge of ${site} (${state.servers.map((s) => s.name).join(", ")}): lf edge add ${e.name} ${site} -s <servers>`);
      if (value === "on") delete m!.off;
      else if (value === "off") m!.off = true;
      else m!.weight = checkInt(value, `the weight of ${name}`, 1, 1000);
      changed.push(`${name}=${value}`);
    }
    if (!serving(next).length && serving(state).length && !o.force)
      fail(`that leaves no server on behind ${e.name}: ${site} would answer 503 to everyone. --force does it anyway`);
    await writeEdge(e.server, site, text, next, `edge ${site}: ${changed.join(" ")}`);
    ok(
      `${e.name} sends ${site} to ${
        serving(next)
          .map((m) => (m.weight === 1 ? m.name : `${m.name} (${m.weight})`))
          .join(", ") || "no server"
      }`,
    );
  },
});

export const edgeAdd = defineCommand({
  name: "edge add",
  args: "<edge> [site]",
  summary: `Put a server's Traefik in front of a site's group: it holds the domains and balances to the servers.

The group is -s a,b, else servers in .landfall.json. The edge reaches each server at its private address
(lf server config <server> --private-ip <ip>), over plain HTTP: a public address needs --public.
Each server must trust the edge (lf traefik behind <edge ip>),
and the site's main service must say x-landfall.tls: lb. The edge gets the certificates: point DNS at it.
Run it again after a change of domains or health check, or to add servers: weights and off stay.
In the project folder, .landfall.json keeps the edge, and lf deploy takes each server out while it switches.
lf undo takes the edge away again.`,
  options: {
    server: { ...serverOpt, desc: "the servers behind the edge, as a,b (default: servers in .landfall.json)" },
    public: { type: "boolean", desc: "reach a server at a public address: requests cross the internet unencrypted" },
  },
  async run([edgeName, siteArg], o) {
    if (!edgeName) fail("which server is the edge? lf edge add <edge> [site]");
    const project = loadProject(process.cwd());
    const site = siteArg ?? project?.name;
    if (!site) fail("which site? pass a name or run inside a folder with .landfall.json");
    const e = resolveServer(edgeName);
    if (e.server.tenant) fail(`${e.name} is a tenant login: an edge changes the server's Traefik, ask its admin`);
    const groupNames = o.server ? serverList(o.server) : project?.name === site ? projectGroup(project) : [];
    if (!groupNames.length) fail(`which servers are behind the edge? -s a,b (or servers in ${PROJECT_FILE})`);
    if (groupNames.includes(e.name)) fail(`${e.name} is the edge and one of the servers: an edge sits in front of the group, not in it`);
    const edgeIp = e.server.privateIp;
    if (!edgeIp) fail(`${e.name} has no private address: lf server config ${e.name} --private-ip <ip>`);
    const group = groupNames.map((n) => resolveServer(n));
    for (const g of group) {
      if (g.server.tenant) fail(`${g.name} is a tenant login: put a server behind an edge with the admin's login`);
      if (!g.server.privateIp) fail(`${g.name} has no private address: lf server config ${g.name} --private-ip <ip>`);
      if (!trusts(g.server.behind?.ips ?? [], edgeIp!))
        fail(`${g.name} does not trust the edge: its Traefik must take ${e.name}'s requests as a balancer's: lf traefik behind ${edgeIp} -s ${g.name}`);
    }
    const exposed = [e, ...group].filter((g) => isPublic4(g.server.privateIp!));
    if (exposed.length) {
      const why = `requests between the edge and ${exposed.map((g) => `${g.name} (${g.server.privateIp})`).join(", ")} cross the internet as plain HTTP`;
      if (!o.public) fail(`${why}. Give each server an address in a private network (lf network add), or pass --public`);
      if (!(await confirmRisky(`${why}, visitors' cookies too. Go ahead?`))) fail(`${why}: --public needs a yes in a terminal`);
    }
    const { meta } = await readSite(group[0].server, site);
    if (!meta) fail(`${site} is not on ${group[0].name}: lf deploy first`);
    const main = mainService(currentRelease(meta!));
    if (!main) fail(`${site} has no service that serves its domains: an edge routes a site by its domains`);
    if (main!.tls !== "lb") fail(`${site}'s ${main!.name} must serve plain HTTP behind the edge: set x-landfall.tls: lb on it, then lf deploy`);
    const read = await readEdge(e.server, site);
    if (read.text.trim() && !read.state) fail(`${edgePath(site)} on ${e.name} was not written by landfall: move it away first`);
    const st = edgeState(
      meta!,
      group.map((g) => ({ name: g.name, ip: g.server.privateIp! })),
      read.state,
    );
    const warnDns = lookupDns(e.server, st.hosts).catch(() => () => {});
    await writeEdge(e.server, site, read.text, st, `edge ${site}: ${read.state ? "update" : "add"} (${groupNames.join(", ")})`);
    ok(
      `${e.name} routes ${st.hosts.join(", ")} to ${serving(st)
        .map((m) => m.name)
        .join(", ")}`,
    );
    if (!st.health)
      warn(
        `${site}'s ${main!.name} has no x-landfall.healthcheck: the edge keeps sending requests to a server that is down. Add one, deploy, and run this again`,
      );
    if (project?.name === site && project.edge !== e.name) {
      saveProject(process.cwd(), { ...project, edge: e.name });
      info(c.dim(`${PROJECT_FILE} keeps ${e.name} as the edge: lf deploy takes each server out of it while it switches`));
    }
    // The edge gets the certificates: each domain must point at it.
    (await warnDns)();
  },
});

export const edgeRemove = defineCommand({
  name: "edge rm",
  args: "[site]",
  summary: `Take the edge away from a site: its Traefik no longer routes the domains.
lf undo puts the edge back.`,
  options: { edge: edgeOpt },
  async run([siteArg], o) {
    const { site, project, edge: e } = edgeTarget(siteArg, o.edge);
    const { text } = await current(e, site);
    if (!(await confirm(`Remove the edge of ${site} on ${e.name}? Requests that reach ${e.name} for it get a 404.`))) return;
    await writeEdge(e.server, site, text, null, `edge ${site}: rm`);
    ok(`${e.name} no longer routes ${site}`);
    info(c.dim(`the servers still serve ${site} plain HTTP to the edge only (x-landfall.tls: lb): remove it, deploy, then point DNS at them`));
    if (project?.name === site && project.edge === e.name) {
      const { edge: _, ...rest } = project;
      saveProject(process.cwd(), rest);
    }
  },
});
