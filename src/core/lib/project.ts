// The project file (.landfall.json) and what it says: environments, groups, the edge, git rules, package.json.
import fs from "node:fs";
import { join, resolve } from "node:path";
import { ENVIRONMENT_NAME, type GitConfig, type RefRule } from "../deploy/refs";
import { fail } from "./term";
import { loadConfig, writeAtomic, resolveServer } from "./config";

/** Project file that remembers how a directory was deployed, so `lf deploy` alone redeploys. */
export const PROJECT_FILE = ".landfall.json";

export interface ProjectConfig {
  name: string;
  server?: string;
  /** Several servers that each run the same app (a group): replaces `server`, every name one of `lf server ls`. */
  servers?: string[];
  /** A server in front of the group (`lf edge add`): its Traefik holds the domains and balances to the servers. Never one of `servers`. */
  edge?: string;
  domains: string[];
  /** Hosts that redirect permanently to the first of `domains` (www.example.com); never inherited by environments. */
  redirects?: string[];
  /** The compose file to deploy (default: compose.yaml, or the one `docker compose` would pick). */
  compose?: string;
  /** Without a compose file: the static folder or Dockerfile folder to deploy. */
  dir?: string;
  spa?: boolean;
  static?: boolean;
  image?: string;
  /** Image: sent from this machine's Docker on each deploy, not pulled from a registry. */
  sendImage?: boolean;
  port?: number;
  /** Static: runs locally before the upload. A Node.js app: runs on the server, in its image. */
  build?: string;
  /** A Node.js app without a Dockerfile: its start command (default: the framework's). */
  start?: string;
  /** App, Dockerfile or image: folders in the container that outlive deploys (named volumes). */
  volumes?: string[];
  /** Of `volumes`, by name (/app/cache: app-cache), those each server of a group keeps its own copy of, starting empty: a group deploy accepts them. */
  localVolumes?: string[];
  /** App, Dockerfile or image: runs without a port or a domain (a bot, a queue consumer). */
  worker?: boolean;
  /** Upload: also leave out what the folder's .gitignore files ignore. */
  gitignore?: boolean;
  /** Upload: what else to leave out, in .gitignore's syntax relative to this folder (dist/, *.log, /content). */
  exclude?: string[];
  /** Upload: what to send though the defaults, exclude or .gitignore leave it out. A folder left out is not looked into: include it, not a file in it. */
  include?: string[];
  /** Images are built on this machine and sent to the server, which then only runs them. */
  buildLocal?: boolean;
  /**
   * Lifecycle hooks as shell commands: hook name → a command, a list of them, or `{ run, on }` (package.json's
   * landfall.hooks name npm scripts instead). `on: "all"` runs release or postdeploy on every server of a group.
   */
  hooks?: Record<string, string | string[] | { run: string | string[]; on?: "all" | "primary" }>;
  /** The compose service `hooks` run in on the server (default: the one serving the app's domains); package.json's landfall.service is its hooks'. */
  hookService?: string;
  /**
   * The app's logins (lf auth), set on every deploy. A `${NAME}` in a user or password is a variable of the shell or of the
   * project's .env. `form`: ask on a login page (true) or with the browser's prompt (false).
   */
  auth?: { users?: { user?: string; password: string }[]; form?: boolean };
  /** Which git refs may deploy (branch/tag globs), and the repository's URL. An environment's rule is its own: never inherited. */
  git?: GitConfig;
  /** Named targets (staging…): the same project deployed again as its own app, with what differs here. */
  environments?: Record<string, EnvironmentConfig>;
}

/** An environment: its name (default <name>-<env>), server, domains and redirects (never inherited) and any other setting. */
export type EnvironmentConfig = Partial<Omit<ProjectConfig, "environments">>;

export const ENV_NAME = ENVIRONMENT_NAME;

/** The environment picked with -E/--environment or LANDFALL_ENV; "" is the project itself. */
export function activeEnvironment(): string {
  const e = process.env.LANDFALL_ENV?.trim() ?? "";
  if (e && !ENV_NAME.test(e)) fail(`"${e}" cannot name an environment: use lowercase letters, digits and -`);
  return e;
}

/** An app name in an environment. */
export const envAppName = (name: string, env = activeEnvironment()) => (env ? `${name}-${env}` : name);

/** The project file in a directory. */
const projectFile = (cwd: string) => join(cwd, PROJECT_FILE);

/** The last package.json files read, by path; a long-running `lf ui` keeps only these. */
const packages = new Map<string, { stamp: string; read: PackageRead }>();
type PackageRead = { pkg: any; error?: undefined } | { pkg?: undefined; error: string; landfall: boolean };

/**
 * The package.json in `cwd`, parsed (or why not), undefined without one. A deploy reads it for its settings,
 * its kind and its hooks: it is parsed again only when the file changed. Shared: never change what it returns.
 */
export function readPackage(cwd: string): PackageRead | undefined {
  const file = resolve(cwd, "package.json");
  let stamp: string;
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return undefined;
    stamp = `${st.ino}:${st.size}:${st.mtimeMs}`;
  } catch {
    packages.delete(file);
    return undefined;
  }
  const hit = packages.get(file);
  if (hit?.stamp === stamp) return hit.read;
  let read: PackageRead;
  try {
    const text = fs.readFileSync(file, "utf8");
    try {
      read = { pkg: JSON.parse(text) };
    } catch (e: any) {
      read = { error: String(e?.message ?? e), landfall: text.includes('"landfall"') };
    }
  } catch {
    return undefined;
  }
  packages.delete(file);
  if (packages.size >= 32) packages.delete(packages.keys().next().value!);
  packages.set(file, { stamp, read });
  return read;
}

/**
 * package.json's "landfall" section, if it has one. It holds any key of .landfall.json; its hooks name npm
 * scripts, where .landfall.json's are shell commands. A broken package.json without the section is the build's business, not landfall's.
 * Returns package.json, parsed, with its "landfall" section checked; undefined without that section.
 */
export function packageJson(cwd: string): { pkg: any; section: Record<string, any> } | undefined {
  const read = readPackage(cwd);
  if (!read) return undefined;
  if (read.error !== undefined) return read.landfall ? fail(`could not read package.json: ${read.error}`) : undefined;
  const pkg = read.pkg;
  const section = pkg?.landfall;
  if (section === undefined) return undefined;
  if (!section || typeof section !== "object" || Array.isArray(section))
    fail('package.json: "landfall" must be an object, like { "name": "blog", "hooks": { "predeploy": "test" } }');
  return { pkg, section };
}

/** The project settings in package.json's "landfall" section: all of it but the hooks (npm scripts) and their service, read by readHooks. */
function packageProject(cwd: string): Partial<ProjectConfig> | undefined {
  const { hooks: _h, service: _s, ...rest } = packageJson(cwd)?.section ?? {};
  return Object.keys(rest).length ? rest : undefined;
}

function readFile(cwd: string): ProjectConfig | undefined {
  try {
    return JSON.parse(fs.readFileSync(projectFile(cwd), "utf8"));
  } catch (e: any) {
    // A broken file must not look like none: deploy would pick another name and overwrite it.
    if (e.code === "ENOENT") return undefined;
    return fail(`cannot read ${projectFile(cwd)}: ${e.message}`);
  }
}

/** package.json's "landfall" settings with .landfall.json's on top, key by key: both files, read once. */
export function readProjectFiles(cwd: string): ProjectConfig | undefined {
  const [pkg, file] = [packageProject(cwd), readFile(cwd)];
  return pkg || file ? ({ ...pkg, ...file } as ProjectConfig) : undefined;
}

/** Where a folder's project settings come from: .landfall.json, package.json, or both. */
export const projectSources = (cwd: string) =>
  [fs.existsSync(projectFile(cwd)) && PROJECT_FILE, packageProject(cwd) && "package.json"].filter((f): f is string => !!f);

/** The settings of a project folder, or of one of its environments: the project's with the environment's on top. */
export function loadProject(cwd: string, env = activeEnvironment()): ProjectConfig | undefined {
  return projectFor(readProjectFiles(cwd), env);
}

/** The settings of one environment ("" the project) from what readProjectFiles read: no file read. */
export function projectFor(raw: ProjectConfig | undefined, env: string): ProjectConfig | undefined {
  if (!env || !raw) return raw;
  const { environments, ...base } = raw;
  const own = environments?.[env] ?? {};
  // The repository is the project's; the rule is the environment's own.
  const url = own.git?.url ?? base.git?.url;
  const git = own.git || url ? { ...own.git, ...(url && { url }) } : undefined;
  // An environment's server or servers replace the project's either way: never both. Its edge goes with them.
  const where = own.server !== undefined || own.servers !== undefined ? { server: own.server, servers: own.servers, edge: own.edge } : {};
  return { ...base, domains: [], redirects: undefined, ...own, ...where, git, name: own.name ?? envAppName(base.name, env) };
}

/** Every environment's git rule, the project's own under "". */
export function gitRules(cwd: string, raw = readProjectFiles(cwd)): Record<string, GitConfig | undefined> {
  if (!raw) return {};
  const { url: _, ...base } = raw.git ?? {};
  return { "": Object.keys(base).length ? base : undefined, ...Object.fromEntries(Object.entries(raw.environments ?? {}).map(([e, c]) => [e, c.git])) };
}

/** Sets (or with undefined, drops) the git rule of the project ("") or of one environment, keeping the URL and everything else. */
export function saveGitRule(cwd: string, env: string, rule: RefRule | undefined, url?: string) {
  const file = readFile(cwd) ?? ({} as Partial<ProjectConfig>);
  if (!readProjectFiles(cwd)) fail(`no ${PROJECT_FILE} here: deploy once (lf deploy), or lf init, first`);
  const keep = (g: GitConfig | undefined, setUrl: boolean): GitConfig | undefined => {
    const next: GitConfig = { ...(g?.url && { url: g.url }), ...rule };
    if (setUrl && url) next.url = url;
    return Object.keys(next).length ? next : undefined;
  };
  if (!env) {
    file.git = keep(file.git, true);
    if (!file.git) delete file.git;
  } else {
    if (url) file.git = { ...file.git, url };
    const envs = { ...file.environments };
    const own: EnvironmentConfig = { ...envs[env] };
    own.git = keep(own.git, false);
    if (!own.git) delete own.git;
    envs[env] = own;
    file.environments = envs;
  }
  writeAtomic(projectFile(cwd), JSON.stringify(file, null, 2) + "\n");
}

/** The environment of a project folder that deploys this app ("" the project itself), if any. */
export function environmentOf(cwd: string, app: string): string | undefined {
  const raw = readProjectFiles(cwd);
  if (!raw) return undefined;
  if (raw.name === app) return "";
  return Object.keys(raw.environments ?? {}).find((e) => loadProject(cwd, e)?.name === app);
}

/**
 * The servers a project runs on: `servers` checked (known, no repeats, not next to `server`), else `server` alone;
 * none when neither is set.
 */
export function projectGroup(p: Pick<ProjectConfig, "server" | "servers"> | undefined): string[] {
  if (!p) return [];
  if (p.servers === undefined || p.servers === null) return p.server ? [p.server] : [];
  if (p.server) fail(`${PROJECT_FILE} sets both server and servers: keep one (server for one server, servers for several)`);
  if (!Array.isArray(p.servers) || !p.servers.length || p.servers.some((n) => typeof n !== "string" || !n))
    fail(`${PROJECT_FILE}: servers must be a list of server names`);
  return checkGroup(p.servers, `${PROJECT_FILE}: servers`);
}

/** The first of these servers that is a tenant login: a group is read and changed as the admin of every server. */
export const tenantIn = (names: string[]): string | undefined => names.find((n) => loadConfig().servers[n]?.tenant);

/**
 * A group holds only registered servers, each once: an ssh alias alone could point anywhere.
 * `where` names the list in the error (".landfall.json: servers", "-s").
 */
export function checkGroup(names: string[], where: string): string[] {
  const known = loadConfig().servers;
  for (const [i, n] of names.entries()) {
    if (!known[n]) fail(`${where} lists ${n}, which is not one of your servers (lf server ls): lf server add ${n} first`);
    if (names.indexOf(n) !== i) fail(`${where} lists ${n} twice`);
  }
  return names;
}

/** The edge server in front of a project's group, or none: a server landfall knows, not one of the group. */
export function projectEdge(p: Pick<ProjectConfig, "server" | "servers" | "edge"> | undefined): string | undefined {
  if (!p?.edge) return undefined;
  if (typeof p.edge !== "string") fail(`${PROJECT_FILE}: edge must be a server name`);
  if (!loadConfig().servers[p.edge]) fail(`${PROJECT_FILE}: edge is ${p.edge}, which is not one of your servers (lf server ls)`);
  if (projectGroup(p).includes(p.edge)) fail(`${PROJECT_FILE}: ${p.edge} is the edge and one of servers: an edge sits in front of the group, not in it`);
  return p.edge;
}

/** The one server a project names, or none; fails for a group of several, naming them: `what` needs -s <server> there. */
export function soleServer(p: Pick<ProjectConfig, "server" | "servers"> | undefined, what = "this"): string | undefined {
  const group = projectGroup(p);
  if (group.length > 1) fail(`${PROJECT_FILE} runs this app on ${group.join(", ")}: ${what} works on one of them, pick it with -s <server>`);
  return group[0];
}

/**
 * The server a project names, when it is one of yours. A cloned repo's .landfall.json could name any host: landfall
 * never connects there because a file says so. `-s <name>` names it on purpose and is not checked.
 */
export function registeredServer(name: string | undefined): string | undefined {
  if (name && !loadConfig().servers[name])
    fail(
      `${PROJECT_FILE} names the server ${name}, which is not one of your servers (lf server ls): \`lf server add ${name}\` first, or pass -s ${name} to use it as it is`,
    );
  return name;
}

/** The server from --server, else the one in ./.landfall.json (one of yours), else the default. A group needs --server. */
export const projectServer = (server?: string) => resolveServer(server ?? registeredServer(soleServer(loadProject(process.cwd()))));

/** Writes a project's settings; in an environment only what differs from the project goes in its block. */
export function saveProject(cwd: string, p: ProjectConfig, env = activeEnvironment()) {
  const raw = readProjectFiles(cwd);
  // git is written by hand or by lf git track: a deploy keeps it as it is.
  const { environments: _, git: _g, ...next } = p;
  let out: ProjectConfig;
  if (!env) out = { ...next, ...(raw?.git && { git: raw.git }), ...(raw?.environments ? { environments: raw.environments } : {}) };
  else {
    // First deploy of the folder is an environment's: the project itself gets the name without the suffix.
    const { environments, ...base } = raw ?? { name: p.name.replace(new RegExp(`-${env}$`), ""), server: p.server, domains: [] };
    const own: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(next)) if (k === "domains" || k === "redirects" || JSON.stringify(v) !== JSON.stringify((base as any)[k])) own[k] = v;
    if (own.name === envAppName(base.name, env)) delete own.name;
    if (environments?.[env]?.git) own.git = environments[env].git;
    out = { ...base, environments: { ...environments, [env]: own } };
  }
  // What package.json's "landfall" already says stays there; .landfall.json gets the rest.
  const pkg: Record<string, unknown> = packageProject(cwd) ?? {};
  const own = Object.fromEntries(Object.entries(out).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(pkg[k])));
  if (!Object.keys(own).length && !fs.existsSync(projectFile(cwd))) return;
  writeAtomic(projectFile(cwd), JSON.stringify(own, null, 2) + "\n");
}
