import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { expandHost } from "../traefik/redirects";

import { fail, warn } from "./term";
import { tenantRefusal } from "../tenants/policy";

/**
 * A server is anything `ssh` can reach. `host` may be an alias from ~/.ssh/config
 * (e.g. "vps"), in which case user/port/key are left empty and ssh fills them in.
 */
export interface Server {
  host: string;
  user?: string;
  port?: number;
  key?: string;
  email?: string;
  /** Let's Encrypt staging CA, remembered so re-running setup keeps it. */
  staging?: boolean;
  /** landfall's own traefik, remembered like email/staging. */
  traefikImage?: string;
  hostNetwork?: boolean;
  /** HTTP/3 on 443/udp; on unless false. */
  http3?: boolean;
  /** landfall's traefik writes the access log lf traffic reads; on unless false. */
  accessLog?: boolean;
  /**
   * Main domains. The first is the primary: sites default to <site>.<primary>, and a bare
   * name like `blog` means blog.<primary>. The others are listed and DNS-checked too.
   */
  domains?: string[];
  /** New sites get no domain unless one is given: reached with `lf tunnel` only. Unset: landfall's default. */
  tunnelOnly?: boolean;
  /** The sudo user that bootstrapped the server when root couldn't log in: re-runs and admin tasks use it. */
  admin?: string;
  /** An ssh alias for root work when this login has no sudo: `lf server config --root-login`. Tried before root and admin. */
  rootAlias?: string;
  /** The cloud provider, where the user set it: an id from facts.ts CLOUDS, or "none". Unset: detected on the server. */
  cloud?: string;
  /**
   * Certificates by DNS challenge (`lf traefik dns`): the lego provider and the names of its variables. The values
   * stay on the server, in traefik/dns.env; never here.
   */
  dns?: { provider: string; vars: string[] };
  /** Traefik sits behind a load balancer or proxy (`lf traefik behind`): the addresses it trusts for the client's address. */
  behind?: { ips: string[]; proxyProtocol?: boolean };
  /** The server's address in a private network (`lf server config --private-ip`): where an edge server sends requests. */
  privateIp?: string;
  /** Traefik dashboard, remembered so re-running traefik setup keeps it. */
  dashboard?: { host: string; user: string; htpasswd: string };
  /** This login is a tenant (`lf tenant add`): its own root and rootless Docker. Its domains stay on the server. */
  tenant?: Tenant;
}

export interface Tenant {
  uid: number;
  /** Stands in for /opt/landfall. */
  root: string;
  port: number;
  /** The address the tenant's containers see the central Traefik come from. */
  trustedIP?: string;
}

/** landfall's defaults for every server (`lf config`); a server's own setting wins. */
export interface Defaults {
  /** New sites get no domain unless one is given. */
  tunnelOnly?: boolean;
  /** Let's Encrypt contact for servers that set none. */
  email?: string;
  /** Releases a deploy keeps for rollback. */
  keep?: number;
}

/** A private WireGuard network between servers (`lf network add`). The keys stay on the servers. */
export interface Network {
  /** The IPv4 range its addresses come from, like 10.77.0.0/24. */
  subnet: string;
  /** The UDP port each server listens on. */
  port: number;
  /** Each server in it and its address there. */
  servers: Record<string, string>;
}

export interface Config {
  default?: string;
  defaults?: Defaults;
  servers: Record<string, Server>;
  networks?: Record<string, Network>;
}

export const DEFAULT_KEEP = 5;
export const defaults = (): Defaults => loadConfig().defaults ?? {};
/** Whether new sites on s get no domain: its own setting, else landfall's default. */
export const isTunnelOnly = (s: Server) => s.tunnelOnly ?? defaults().tunnelOnly ?? false;

/** $LANDFALL_<name>. */
export const envVar = (name: string) => process.env[`LANDFALL_${name}`];

const configHome = process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config");
export const configDir = envVar("CONFIG_DIR") ?? join(configHome, "landfall");
export const CONFIG_PATH = join(configDir, "config.json");

export const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

/** Shorten to ~/… only against the passwd home: that is what ssh expands `~` to, not $HOME. */
export const tildify = (p: string) => {
  const home = homedir();
  return p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
};

export function loadConfig(): Config {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Config;
    cfg.servers ??= {};
    return cfg;
  } catch (e: any) {
    if (e.code === "ENOENT") return { servers: {} };
    return fail(`cannot read ${CONFIG_PATH}: ${e.message}`);
  }
}

/**
 * Write to a temporary file, then rename: a reader (another lf job) never sees half a file.
 * A symlinked file (a dotfiles repo) stays a link; an existing file keeps its mode.
 */
export function writeAtomic(file: string, data: string, mode?: number) {
  // stat follows a symlink: the mode is the target's, and the target is what gets replaced.
  const st = fs.statSync(file, { throwIfNoEntry: false });
  const real = st ? fs.realpathSync(file) : file;
  const tmp = `${real}.${process.pid}.tmp`;
  try {
    // On disk before the rename: a crash right after it leaves the new file, not an empty one.
    const fd = fs.openSync(tmp, "w", st ? st.mode & 0o777 : (mode ?? 0o644));
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, real);
  } catch (e) {
    // A full disk or a failed rename leaves no stray temp file beside the config.
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Minutes after which a config lock is taken over whoever holds it: a config change takes milliseconds. */
export const CONFIG_LOCK_STALE_MIN = 10;

/** Why the config lock is left over from a writer that is gone, or undefined while it may still be held. */
export function staleConfigLock(lock: string, now = Date.now()): string | undefined {
  let owner: { pid?: unknown; at?: unknown } = {};
  try {
    owner = JSON.parse(fs.readFileSync(join(lock, "owner.json"), "utf8"));
  } catch {}
  if (Number.isInteger(owner.pid) && (owner.pid as number) > 0) {
    try {
      process.kill(owner.pid as number, 0);
    } catch (e: any) {
      // EPERM: it runs, as another user.
      if (e.code === "ESRCH") return `its writer (pid ${owner.pid}) is gone`;
    }
  }
  // No owner.json yet: the writer took the lock a moment ago, or died right then; the folder's age says which.
  const at = typeof owner.at === "string" ? Date.parse(owner.at) : NaN;
  const since = Number.isNaN(at) ? fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs : at;
  if (since !== undefined && now - since > CONFIG_LOCK_STALE_MIN * 60_000) return `it is over ${CONFIG_LOCK_STALE_MIN} minutes old`;
  return undefined;
}

/** Serialize the entire read-modify-write, not just the final rename. Never await in the mutator. */
export async function updateConfig(mutate: (cfg: Config) => unknown, timeout = 5000): Promise<Config> {
  fs.mkdirSync(dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  const real = fs.existsSync(CONFIG_PATH) ? fs.realpathSync(CONFIG_PATH) : join(fs.realpathSync(dirname(CONFIG_PATH)), basename(CONFIG_PATH));
  const lock = real + ".lock";
  const owner = JSON.stringify({ id: randomUUID(), pid: process.pid, at: new Date().toISOString() });
  let until = Date.now() + timeout;
  let tookOver = false;
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      if (Date.now() >= until) {
        const why = !tookOver && staleConfigLock(lock);
        if (!why) fail(`local config is locked: ${lock}. Check that no landfall writer is active before removing an abandoned lock; config was not saved.`);
        // Moved aside first: of two writers that both found it stale, only one moves it, and neither removes a new lock.
        const aside = `${lock}.stale.${randomUUID()}`;
        try {
          fs.renameSync(lock, aside);
          fs.rmSync(aside, { recursive: true, force: true });
          warn(`took over the local config lock: ${why}`);
        } catch (e: any) {
          if (e.code !== "ENOENT") throw e;
        }
        tookOver = true;
        until = Date.now() + timeout;
        continue;
      }
      await delay(25);
    }
  }
  try {
    fs.writeFileSync(join(lock, "owner.json"), owner, { mode: 0o600 });
    const cfg = loadConfig();
    const result = mutate(cfg);
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      // Also consume rejected async callbacks: refusing one must not cause an unhandled rejection.
      void Promise.resolve(result).catch(() => {});
      fail("config mutations must be synchronous");
    }
    writeAtomic(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", 0o600);
    return cfg;
  } finally {
    // A manually removed/replaced lock is no longer ours to release.
    let stillOurs = false;
    try {
      stillOurs = fs.readFileSync(join(lock, "owner.json"), "utf8") === owner;
    } catch {}
    if (stillOurs) fs.rmSync(lock, { recursive: true, force: true });
  }
}

/** Commit only fields changed by a long operation; refuse overlapping edits or a removed entry. */
export function patchServer(cfg: Config, name: string, before: Server | undefined, next: Server): Server {
  const current = cfg.servers[name];
  const conflict = () =>
    fail(`local configuration for ${name} changed during this command; not saved. Review it before retrying; remote work was not reverted.`);
  if (before && !current) conflict();
  if (!before && current && !isDeepStrictEqual(current, next)) conflict();
  const merged = { ...current } as Server;
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(next)]) as Set<keyof Server>) {
    if (isDeepStrictEqual(before?.[key], next[key])) continue;
    if (!isDeepStrictEqual(current?.[key], before?.[key]) && !isDeepStrictEqual(current?.[key], next[key])) conflict();
    if (next[key] === undefined) delete merged[key];
    else Object.assign(merged, { [key]: next[key] });
  }
  cfg.servers[name] = merged;
  return merged;
}

/** Drop a server from the config (and as the default). */
export async function forgetServer(name: string) {
  await updateConfig((cfg) => {
    delete cfg.servers[name];
    if (cfg.default === name) delete cfg.default;
  });
}

/** Make a server the default, registering an ssh alias as it is. */
export async function useServer(name: string) {
  await updateConfig((cfg) => {
    cfg.servers[name] ??= { host: name };
    cfg.default = name;
  });
}

/**
 * Resolve a server by name: landfall config first, then any ~/.ssh/config alias.
 * With no name: the default server, or the only one configured.
 */
export function resolveServer(name?: string): ServerRef {
  const cfg = loadConfig();
  name ??= cfg.default;
  if (!name) {
    const names = Object.keys(cfg.servers);
    if (names.length === 1) name = names[0];
    else if (names.length === 0) fail("no server given. Use --server <ssh-alias> or `lf server add`");
    else fail(`several servers configured (${names.join(", ")}); pick one with --server or \`lf server use\``);
  }
  if (name!.includes(",")) fail(`one server here, not a list: ${name}`);
  if (!/^[A-Za-z0-9._@:[\]-]+$/.test(name!) || name!.startsWith("-")) fail(`not a server name: ${name}`);
  const server = cfg.servers[name!] ?? { host: name! };
  const refused = tenantRefusal(name!, server);
  if (refused) fail(refused);
  return { name: name!, server };
}

/** A name landfall writes into ~/.ssh: a `Host` line and the key file `landfall_<name>`. */
export const checkAlias = (name: string) => {
  if (!/^[A-Za-z0-9_@:[\]][A-Za-z0-9._@:[\]-]*$/.test(name)) fail(`not a server name: ${name} (letters, digits and . _ - @ : only)`);
  return name;
};

export const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

/** Basic-auth and dashboard logins: the web UI checks its forms with these too. */
export const LOGIN_NAME = /^[A-Za-z0-9._@-]{1,64}$/;
export const MIN_PASSWORD = 8;

export const checkLoginName = (user: string, flag = "user") => {
  if (!LOGIN_NAME.test(user)) fail(`${flag} may only have letters, digits and . _ @ -`);
  return user;
};

/** The Let's Encrypt contact; it lands in Traefik's command line, so no spaces or quotes. */
export const checkEmail = (e: string) => {
  if (!/^[^\s@"'`$\\]+@[^\s@"'`$\\]+\.[^\s@"'`$\\]+$/.test(e)) fail(`not an e-mail address: ${e}`);
  return e;
};

/** A main domain as typed (`*.example.com` too), lower-cased; fails on anything else. */
export const checkDomain = (d: string) => {
  const domain = d.trim().toLowerCase().replace(/^\*\./, "");
  if (!DOMAIN.test(domain)) fail(`not a domain: ${d}`);
  return domain;
};

/** A Docker image reference; nothing a shell or YAML would read specially. */
const IMAGE = /^[a-z0-9][a-z0-9._\-/:@]*$/i;

export const checkImage = (image: string) => (IMAGE.test(image) ? image : fail(`not an image: ${image}`));

/** A whole number from a flag or .landfall.json, within [min, max]; fails otherwise. */
export function checkInt(v: unknown, what: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const n = typeof v === "number" ? v : /^\s*\d+\s*$/.test(String(v)) ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < min || n > max)
    fail(`${what} must be a whole number from ${min}${max < Number.MAX_SAFE_INTEGER ? ` to ${max}` : " up"}, got ${v}`);
  return n;
}

/** list with add appended and rm taken out, without duplicates. */
export const editList = (list: string[], add: string[], rm: string[]) => [...new Set([...list, ...add])].filter((d) => !rm.includes(d));
/** The main domains with `d` (if given) first. */
export const withPrimary = (domains: string[] | undefined, d?: string) => (d ? [...new Set([d, ...(domains ?? [])])] : domains);

/** The primary main domain, if any. */
export const mainDomain = (s: Server) => s.domains?.[0];

/** `@` → the primary main domain, `blog` → `blog.<primary main domain>`; anything with a dot stays as it is. */
export function expandDomain(d: string, server: Server): string {
  return expandHost(d, mainDomain(server)) ?? fail("`@` means the main domain, but none is set: lf server domain <server> <domain>");
}

/** Free wildcard-DNS services: never a main domain. */
const FREE_DNS = new Set(["sslip.io", "nip.io", "traefik.me", "localhost"]);

const SECOND_LEVEL = new Set(["ac", "co", "com", "edu", "go", "gob", "gov", "ltd", "mil", "ne", "net", "nom", "or", "org", "plc", "sch"]);

/** The base domain of a host name: the last two labels, three for `co.uk`-style suffixes. */
export const baseDomain = (host: string) => {
  const l = host.toLowerCase().split(".");
  const n = l.length >= 3 && l.at(-1)!.length === 2 && SECOND_LEVEL.has(l.at(-2)!) ? 3 : 2;
  return l.slice(-n).join(".");
};

/** Base domains that at least two routed hosts share, most used first: main-domain suggestions. */
export function guessDomains(hosts: string[]): { domain: string; hosts: number }[] {
  const count = new Map<string, number>();
  for (const h of new Set(hosts.map((h) => h.toLowerCase()))) {
    if (!DOMAIN.test(h)) continue;
    const base = baseDomain(h);
    if (!FREE_DNS.has(base)) count.set(base, (count.get(base) ?? 0) + 1);
  }
  return [...count]
    .filter(([, n]) => n >= 2)
    .sort((a, b) => b[1] - a[1])
    .map(([domain, hosts]) => ({ domain, hosts }));
}

/** A server by the name it was given: what resolveServer returns, and one member of a group. */
export interface ServerRef {
  name: string;
  server: Server;
}
