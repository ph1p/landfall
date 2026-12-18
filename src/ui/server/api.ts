import { serverNetworks } from "../../core/server/network";
import { pluginContext, pluginNamed, pluginsView } from "../../core/plugins/plugins";
import { panelView } from "../../core/plugins/plugin-api";
import { updateCommand, VERSION } from "../../core/lib/version";
import { CliError } from "../../core/lib/term";
import { DOMAIN, LOGIN_NAME, MIN_PASSWORD, loadConfig, resolveServer, type Server } from "../../core/lib/config";
import { loadProject, tenantIn } from "../../core/lib/project";
import { ENV_NAME } from "../../core/app/env-vars";
import { SECRET_NAME } from "../../core/app/meta";
import { listServers, reachAll, target } from "../../core/views/dashboard";
import { browse, emptyFolder, jobCwd, receiveUpload } from "./local";
import { localImages } from "../../core/deploy/buildlocal";
import { ciView } from "../../core/deploy/ci";
import { checkProject } from "../../core/deploy/exposure";
import { readAutodeploy } from "../../core/deploy/autodeploy";
import { APP_NAME, requireApp, validName } from "../../core/app/app";
import { envView } from "../../core/app/dotenv";
import { overview } from "../../core/server/overview";
import { readSecrets } from "../../core/app/live";
import { parseSince } from "../../core/traefik/traffic";
import { volumes } from "../../core/app/volumes";
import { USER_NAME } from "../../core/server/users";
import { trivyState } from "../../core/server/scan";
import { registries } from "../../core/server/registries";
import { tenantsView } from "../../core/tenants/tenants";
import {
  configView,
  defaultsView,
  savedView,
  diskView,
  dnsView,
  factsView,
  firewallView,
  historyBrief,
  pruneView,
  scanView,
  statsView,
  systemView,
  trafficView,
  appTrafficView,
  certsView,
  traefikView,
  updatesView,
  usersView,
  refsView,
  gitView,
  projectsView,
} from "../../core/views/views";
import { DEFAULT_TRAEFIK_IMAGE, JOURNAL, OWN_PROXY, PROXY_FILE, ROOT, APPS, TRAEFIK_DIR } from "../../core/ssh/templates";
import { availableUpdate, updateCheckOff } from "../../core/lib/self-update";
import { bodyJson, failure, json } from "./http";
import { setServerSudoPassword, sudoSource } from "../../core/ssh/ssh";
import { keepSudoPassword } from "../../core/ssh/privilege";
import { effectiveSsh } from "../../core/ssh/sshconfig";
import { groupView, knownGroups } from "../../core/views/group";
import { loadProjects } from "../../core/deploy/remembered";
import { jobList, jobsApi, type JobArgsPolicy } from "./jobs";

/** The project lf ui started in; a broken .landfall.json there must not keep the page from loading. */
function projectHere() {
  try {
    return loadProject(process.cwd()) ?? null;
  } catch {
    return null;
  }
}

// `lf ui` runs through the CLI, which refreshes the cached answer; this only reads it.
function updateLine() {
  const latest = updateCheckOff() ? undefined : availableUpdate(VERSION);
  return latest ? { latest } : null;
}

/** What /api/state sends: everything the page needs before it shows a thing. */
export function state() {
  const cfg = loadConfig();
  return {
    version: VERSION,
    // A newer landfall on npm, from the daily check, and how to install it.
    update: updateLine(),
    // How to update this landfall, wherever it was installed (a server a newer one changed says so).
    updateCommand: updateCommand(),
    cwd: process.cwd(),
    project: projectHere(),
    projects: projectsView(),
    // Apps that run on several servers (.landfall.json's servers), from this folder and the remembered projects;
    // not one with a tenant login, which reads one server at a time.
    groups: groupsHere().filter((g) => !tenantIn(g.servers)),
    defaultImage: DEFAULT_TRAEFIK_IMAGE,
    ownProxy: OWN_PROXY,
    // The CLI's own input rules, so forms reject what the command would.
    rules: {
      loginName: LOGIN_NAME.source,
      userName: USER_NAME.source,
      minPassword: MIN_PASSWORD,
      domain: DOMAIN.source,
      appName: APP_NAME.source,
      envName: ENV_NAME.source,
      secretName: SECRET_NAME.source,
    },
    paths: { root: ROOT, apps: APPS, traefik: TRAEFIK_DIR, journal: JOURNAL, proxy: PROXY_FILE },
    defaults: defaultsView(),
    // sudo: where the sudo password for its scripts comes from: given here for it ("server"), lf ui's own
    // ($LANDFALL_SUDO_PASSWORD: "run"), or none. Never the password.
    servers: listServers().map((e) => ({
      ...e,
      target: target(e.name),
      saved: savedView(cfg.servers[e.name]),
      sudo: sudoSource(cfg.servers[e.name] ?? { host: e.name }) ?? null,
    })),
    jobs: jobList(),
    // Sections the plugins add to each server's page; GET servers/<n>/plugins/<plugin> loads one.
    plugins: pluginsView(),
  };
}

// Separate from state: logging in to every server takes seconds, the list should not wait.
async function reach(q: URLSearchParams): Promise<Response> {
  const names = listServers().map((e) => e.name);
  const fresh = q.get("fresh") === "1";
  if (q.get("stream") !== "1") return json(await reachAll(names, fresh));
  // ?stream=1: one JSON line per server as its answer comes, then {"done":true}.
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctl) {
      const send = (v: unknown) => {
        try {
          ctl.enqueue(enc.encode(`${JSON.stringify(v)}\n`));
        } catch {} // the page went away
      };
      try {
        await reachAll(names, fresh, (name, reach) => send({ name, reach }));
        send({ done: true });
      } catch (e: any) {
        send({ error: e.message });
      }
      try {
        ctl.close();
      } catch {}
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}

type ReadCtx = { name: string; server: Server; rest?: string; q: URLSearchParams };
export type Read = { tenant?: true; view: (c: ReadCtx) => Promise<Response> };

const app = (q: URLSearchParams) => validName(q.get("app") ?? "");

// The same views `--json` prints, by route ("" is the overview). `tenant: true`: a tenant login may read it too, like Command.tenant.
export const READS: Record<string, Read> = {
  "": { tenant: true, view: async ({ server }) => json(await overview(server)) },
  firewall: { view: async ({ server }) => json(await firewallView(server)) },
  tenants: { view: async ({ server, q }) => json(await tenantsView(server, q.get("sizes") === "1")) },
  config: { tenant: true, view: async ({ name, server }) => json(await configView(name, server)) },
  history: { tenant: true, view: async ({ server }) => json(await historyBrief(server)) },
  registries: { tenant: true, view: async ({ server }) => json(await registries(server)) },
  facts: { tenant: true, view: async ({ name, server }) => json(await factsView(name, server)) },
  stats: { tenant: true, view: async ({ server }) => json(await statsView(server)) },
  disk: { tenant: true, view: async ({ server }) => json(await diskView(server)) },
  prune: { tenant: true, view: async ({ server }) => json(await pruneView(server)) },
  system: { view: async ({ name, server }) => json(await systemView(name, server)) },
  users: { view: async ({ server }) => json(await usersView(server)) },
  // The networks the server is in (lf network add) and its peers there.
  networks: { view: async ({ name, server }) => json(await serverNetworks(name, server)) },
  updates: { view: async ({ server, q }) => json(await updatesView(server, q.get("refresh") === "1")) },
  scan: { tenant: true, view: async ({ server, q }) => json(await scanView(server, q.get("others") !== "0", q.get("install") === "1")) },
  trivy: { tenant: true, view: async ({ server, q }) => json(await trivyState(server, q.get("sizes") !== "0")) },
  traffic: {
    tenant: true,
    view: async ({ server, q }) => {
      const t = await trafficView(server, parseSince(q.get("since") ?? "24h"));
      const only = q.get("app");
      return json(only ? appTrafficView(t, only) : t);
    },
  },
  certs: { tenant: true, view: async ({ server }) => json(await certsView(server)) },
  traefik: { tenant: true, view: async ({ server }) => json(await traefikView(server)) },
  env: {
    tenant: true,
    view: async ({ server, q }) => {
      const { env } = await requireApp(server, app(q), { deployed: "manage the .env of" });
      return json(envView(env, q.get("reveal") === "1"));
    },
  },
  secrets: {
    tenant: true,
    view: async ({ server, q }) => {
      const s = app(q);
      const [, have] = await Promise.all([requireApp(server, s, { deployed: "manage the secrets of" }), readSecrets(server, s)]);
      // Names and sizes only: no route ever sends a secret's content.
      return json({ vars: have.map((x) => ({ key: x.key, length: x.size })) });
    },
  },
  volumes: {
    tenant: true,
    view: async ({ server, q }) => {
      // lf volumes --json: sizes, mounts and backups. sizes=0 skips du (slow on big volumes) but still tells which are empty.
      const sizes = q.get("sizes") !== "0";
      return json(await volumes(server, app(q), sizes, !sizes));
    },
  },
  // lf autodeploy <app> --json: the setting, what it saw last, the log tail.
  autodeploy: { tenant: true, view: async ({ name, server, q }) => json(await readAutodeploy(server, name, app(q))) },
  plugins: {
    tenant: true,
    view: async ({ name, server, rest, q }) => {
      const p = pluginNamed(rest ?? "")?.plugin;
      if (!p?.panel) return failure(`no plugin panel ${rest ?? ""}`, 404);
      // The route is open to tenants; each panel says whether it is (PluginPanel.tenant).
      if (server.tenant && !p.panel.tenant) return failure(`the ${p.name} panel needs the server's admin; ${name} is a tenant login`, 403);
      return json(await p.panel.load(pluginContext(p.name, name), panelView(p.panel, q.get("view"))));
    },
  },
  dns: {
    tenant: true,
    view: async ({ server, q }) => {
      const domains = (q.get("domains") ?? "")
        .split(",")
        .filter((d) => DOMAIN.test(d))
        .slice(0, 50);
      return json(await dnsView(server, domains));
    },
  },
};

async function serverRead(name: string, sub: string | undefined, rest: string | undefined, q: URLSearchParams): Promise<Response | undefined> {
  const { server } = resolveServer(name);
  // A literal "" sub was never the overview.
  const key = sub ?? "";
  const read = sub !== "" && Object.hasOwn(READS, key) ? READS[key] : undefined;
  if (!read) return undefined;
  if (server.tenant && !read.tenant) return failure(`this view needs the server's admin; ${name} is a tenant login`, 403);
  return read.view({ name, server, rest, q });
}

/** The groups of this folder and of the projects deployed from here. */
const groupsHere = () => knownGroups([process.cwd(), ...loadProjects().map((p) => p.path)]);

/** GET group/<app>: lf apps info <app> --json for a group. Only a known group's servers are read. */
async function groupRead(app: string): Promise<Response> {
  const g = groupsHere().find((x) => x.app === validName(app));
  if (!g) return failure(`no group named ${app}: no .landfall.json here or among the remembered projects lists servers for it`, 404);
  // lf refuses -s a,b with a tenant login too: a group is read as the admin of every server.
  const t = tenantIn(g.servers);
  if (t) return failure(`${t} is a tenant login, which reads one server at a time`, 403);
  const servers = g.servers.map((n) => resolveServer(n));
  const edge = g.edge ? resolveServer(g.edge) : undefined;
  return json(await groupView(app, servers, edge?.server.tenant ? undefined : edge));
}

/**
 * A server's sudo password, kept in this process's memory until lf ui stops: never on disk, never in a command line.
 * POST checks it on the server first (its login, else its admin login, must sudo with it); DELETE forgets it.
 */
async function sudoApi(req: Request, name: string): Promise<Response> {
  const { server } = resolveServer(name);
  if (server.tenant) return failure("a tenant login does not sudo", 400);
  if (req.method === "DELETE") return (setServerSudoPassword(server, undefined), json({ ok: true }));
  const { sudoPassword } = await bodyJson<{ sudoPassword?: unknown }>(req);
  if (typeof sudoPassword !== "string" || !sudoPassword) return failure("no sudo password given", 400);
  // A wrong one does not replace one that works.
  const user = await keepSudoPassword(server, sudoPassword);
  if (user) return json({ user });
  const login = effectiveSsh(server).user;
  return failure(`sudo refused the password on ${name}: wrong password, or ${login}${server.admin ? ` and ${server.admin}` : ""} may not use sudo`, 400);
}

export async function api(req: Request, path: string[], policy: JobArgsPolicy): Promise<Response> {
  const [what, name, sub, rest] = path;
  const method = req.method;
  const q = new URL(req.url).searchParams;

  if (what === "state" && method === "GET") return json(state());
  if (what === "reach" && method === "GET") return reach(q);
  if (what === "servers" && name && method === "GET") {
    const r = await serverRead(name, sub, rest, q);
    if (r) return r;
  }
  if (what === "group" && name && method === "GET") return groupRead(name);
  if (what === "jobs") return jobsApi(req, name, sub, policy);
  if (what === "sudo" && name && (method === "POST" || method === "DELETE")) return sudoApi(req, name);

  if (what === "fs" && method === "GET") return json(browse(q.get("path") ?? undefined));
  // This machine's Docker images, for lf deploy --image (and --send-image); none when Docker is not running here.
  if (what === "images" && method === "GET") return json(localImages());
  // A project folder's git: its checkout, branches and tags, and the rules of .landfall.json (lf git track).
  // envs adds what runs in each environment (lf refs --json), which reads the servers and takes longer: the pipeline's one request.
  if (what === "git" && method === "GET") {
    const cwd = jobCwd(q.get("path") ?? "");
    if (!cwd) throw new CliError("path is required");
    const g = await gitView(cwd);
    if (name === "envs") return json({ ...g, envs: (await refsView(cwd, undefined, g)).envs });
    return json(g);
  }
  // What lf ci init would write and set (lf ci init --dry-run --json): the CI wizard's preview.
  if (what === "ci" && method === "GET") {
    const cwd = jobCwd(q.get("path") ?? "");
    if (!cwd) throw new CliError("path is required");
    return json(await ciView(cwd, q.get("forge") || undefined));
  }
  // What lf exposure check would report: risky files the upload would send, published compose ports. The deploy dialog shows it.
  if (what === "exposure" && method === "GET") {
    const cwd = jobCwd(q.get("path") ?? "");
    if (!cwd) throw new CliError("path is required");
    return json(await checkProject(cwd));
  }
  if (what === "image-folder" && method === "POST") return json({ path: emptyFolder() });
  if (what === "upload" && method === "POST") {
    const up = await receiveUpload(req);
    return json({ ...up, detected: browse(up.path).detected });
  }

  return failure("not found", 404);
}
