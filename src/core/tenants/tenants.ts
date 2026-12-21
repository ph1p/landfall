// Tenants on a server: their files, the state read back from the server, names, domains and ports. The scripts that change them are in scripts.ts.
import { DOMAIN, type Server } from "../lib/config";
import { covers } from "../lib/domain-match";
import { managed } from "../lib/confgen";
import { fail } from "../lib/fail";
import { runScript } from "../ssh/ssh";
import { effectiveSsh } from "../ssh/sshconfig";
import { USER_NAME, usersLogin } from "../server/users";
import { TENANTS, TENANTS_STATE as STATE_FILE } from "../ssh/templates";
import { cleanRights, LIMIT_RULES, PORTS, rightsText, type Rights } from "./policy";

export { cleanRights, PORTS, rightsText };

export interface Limits {
  memory?: string;
  cpu?: string;
  tasks?: string;
}

/** tenants/<user>.json: what the tenant's own login reads too. */
export interface TenantFile {
  user: string;
  uid: number;
  port: number;
  domains: string[];
  active: boolean;
  trustedIP?: string;
  created?: string;
  limits?: Limits;
  rights?: Rights;
  /** Hosts under the tenant's wildcards that the admin's own apps serve: its route skips them. */
  except?: string[];
}

export interface TenantRow extends TenantFile {
  /** Its rootless Docker answers. */
  running: boolean;
  apps?: number;
  containers?: number;
  /** Bytes its processes use now (its user slice). */
  memory?: number;
  /** Bytes under its root, with --sizes. */
  disk?: number;
}

/** tenants/state.json: the server as it was before the first tenant; `lf tenant off` puts it back. */
export interface TenantsState {
  enabled: string;
  // false while the first tenant add is still changing the server, or when it stopped halfway.
  complete?: boolean;
  rootMode: string;
  modes: Record<string, string>;
  traefikHostNetwork: boolean;
  delegateDropIn: boolean;
  apparmorProfile: boolean;
  packages: string[];
  ufw: string[];
  composeWritten?: string;
}

export interface TenantsView {
  on: boolean;
  state?: TenantsState;
  tenants: TenantRow[];
  /** ufw is active. */
  ufw: boolean;
  /** tenants/state.json.off: tenants were turned off; what is left there, lf tenant off --purge deletes. */
  offState?: TenantsState;
  /** Tenants are on, or a plain off left tenants or state.json.off: lf tenant off --purge deletes them. */
  left: boolean;
  /** Raw file contents by user: a change is only written over what was read. */
  raw: Record<string, string>;
}

/** The limits of a tenant file that are well formed; they go to systemctl and into undo shells. */
export function validLimits(x: unknown): Limits | undefined {
  if (!x || typeof x !== "object") return undefined;
  const ok = Object.entries(LIMIT_RULES).flatMap(([k, r]) => {
    const v = (x as Record<string, unknown>)[k];
    return typeof v === "string" && r.re.test(v) ? [[k, v]] : [];
  });
  return ok.length ? Object.fromEntries(ok) : undefined;
}

/** Refuses a limit that is not well formed. */
export function checkLimits(l: Limits) {
  for (const [k, v] of Object.entries(l)) {
    const r = LIMIT_RULES[k as keyof Limits];
    if (v !== undefined && (!r || !r.re.test(v))) fail(`not a ${k} limit: ${v}${r ? ` (${r.hint})` : ""}`);
  }
}

export function checkTenantName(user: string) {
  if (!USER_NAME.test(user)) fail(`not a tenant name: ${user} (lower case letters, digits, _ and -, up to 32)`);
  if (user === "root" || user === "state") fail(`${user} cannot be a tenant`);
}

export function checkDomain(d: string): string {
  const x = d.trim().toLowerCase();
  if (!DOMAIN.test(x.replace(/^\*\./, ""))) fail(`not a domain: ${d} (like example.com or *.example.com)`);
  return x;
}

/** Whether two domain patterns can match the same name. */
export function overlaps(a: string, b: string): boolean {
  return covers(a, b) || covers(b, a);
}

/** The first free port of the tenant range. */
export function nextPort(used: Iterable<number>): number {
  const taken = new Set(used);
  for (let p: number = PORTS.min; p <= PORTS.max; p++) if (!taken.has(p)) return p;
  return fail(`no free tenant port left (${PORTS.min}-${PORTS.max})`);
}

const sniRule = (d: string) => (d.startsWith("*.") ? `HostSNIRegexp(\`^[a-z0-9-]+\\.${d.slice(2).replaceAll(".", "\\.")}$\`)` : `HostSNI(\`${d}\`)`);

/**
 * The admin's hosts under the tenant's domains: `except`, under one of its wildcards, the route skips;
 * `clash`, one of its own domains, cannot be the admin's and the tenant's at once.
 */
export function sharedHosts(domains: string[], hosts: string[]): { except: string[]; clash: string[] } {
  const all = [...new Set(hosts)].sort();
  const clash = all.filter((h) => domains.includes(h));
  return { except: all.filter((h) => !clash.includes(h) && domains.some((d) => d.startsWith("*.") && covers(d, h))), clash };
}

/**
 * The central Traefik's route to a tenant: TLS passes through untouched, the client address in a PROXY header.
 * TCP routers go before HTTP ones: the admin's hosts in `except` are left out, or the tenant would get them.
 */
export function routeYaml(user: string, port: number, domains: string[], except: string[] = []): string {
  const id = `tenant-${user}`;
  const rule = domains.map(sniRule).join(" || ");
  return `${managed("rewritten by `lf tenant domains`")}
# domains: ${domains.join(" ")}${except.length ? `\n# except: ${except.join(" ")}` : ""}
tcp:
  routers:
    ${id}:
      entryPoints: [websecure]
      rule: ${JSON.stringify(except.length ? `(${rule}) && ${except.map((h) => `!HostSNI(\`${h}\`)`).join(" && ")}` : rule)}
      service: ${id}
      tls:
        passthrough: true
  services:
    ${id}:
      loadBalancer:
        serversTransport: ${id}-pp
        servers:
          - address: "127.0.0.1:${port}"
  serversTransports:
    ${id}-pp:
      proxyProtocol:
        version: 2
`;
}

/** The tenant file: what `lf tenant ls` adds to a row (running, apps, containers, memory, disk) stays out. */
export function tenantJson(t: TenantFile | TenantRow): string {
  const { running: _r, apps: _a, containers: _c, memory: _m, disk: _d, ...file } = t as TenantRow;
  return JSON.stringify(file, null, 2) + "\n";
}

const REC = "\x1e";

const READ = String.raw`
printf '\036 ufw\n'; LC_ALL=C ufw status 2>/dev/null | head -1 || true
[ -d ${TENANTS} ] || exit 0
for f in ${TENANTS}/*.json; do
  [ -e "$f" ] || continue
  n=$(basename "$f" .json); r=0; st=- ct=- mem=- dk=-
  if [ "$n" != state ]; then
    u=$(id -u "$n" 2>/dev/null || true)
    [ -z "$u" ] || [ ! -S /run/user/$u/docker.sock ] || r=1
    if [ "$LF_LIGHT" != 1 ]; then
      [ "$r" = 0 ] || ct=$(timeout 10 sudo -u "$n" DOCKER_HOST=unix:///run/user/$u/docker.sock docker ps -q 2>/dev/null | wc -l || echo -)
      st=$(find ${TENANTS}/"$n"/apps -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l)
      [ -z "$u" ] || mem=$(cat /sys/fs/cgroup/user.slice/user-$u.slice/memory.current 2>/dev/null || echo -)
      [ "$LF_SIZES" != 1 ] || dk=$(timeout 30 du -sxk ${TENANTS}/"$n" 2>/dev/null | cut -f1 || echo -)
    fi
  fi
  printf '\036%s %s %s %s %s %s\n' "$n" "$r" "$st" "$ct" "$mem" "$dk"; cat "$f"; echo
done
[ ! -f ${STATE_FILE}.off ] || { printf '\036state.off 0\n'; cat ${STATE_FILE}.off; echo; }
`;

export interface Job {
  script: string;
  env: Record<string, string>;
}

/** Runs as root: tenant work touches users, systemd and other users' files. */
export const asRoot = (admin: Server, { script, env }: Job, capture = false) =>
  runScript(admin, script, { sudo: effectiveSsh(admin).user !== "root", env, capture });

export function parseTenants(out: string): TenantsView {
  const v: TenantsView = { on: false, tenants: [], ufw: false, left: false, raw: {} };
  for (const part of out.split(REC).slice(1)) {
    const nl = part.indexOf("\n");
    const [name, flag, ...use] = part.slice(0, nl).split(" ");
    const body = part.slice(nl + 1).trim();
    if (flag === "ufw") {
      v.ufw = body.startsWith("Status: active");
      continue;
    }
    let j: any;
    try {
      j = JSON.parse(body);
    } catch {
      continue;
    }
    if (name === "state") {
      v.on = true;
      v.state = j;
      v.raw.state = body;
    } else if (name === "state.off") {
      v.offState = j;
    } else if (Number.isInteger(j.uid) && Number.isInteger(j.port)) {
      v.raw[name] = body;
      const [apps, containers, memory, disk] = use.map((x) => (/^\d+$/.test(x) ? Number(x) : undefined));
      const used = Object.entries({ apps, containers, memory, disk: disk && disk * 1024 }).filter(([, x]) => x !== undefined);
      const { portDriver: _, limits: rawLimits, ...file } = j;
      const limits = validLimits(rawLimits);
      v.tenants.push({
        ...file,
        ...(limits && { limits }),
        user: name,
        domains: Array.isArray(j.domains) ? j.domains : [],
        active: j.active !== false,
        running: flag === "1",
        ...Object.fromEntries(used),
      });
    }
  }
  v.tenants.sort((a, b) => a.user.localeCompare(b.user));
  v.left = v.on || v.tenants.length > 0 || !!v.offState;
  return v;
}

/** light: only the files, for a command that changes them; sizes: also du over each tenant. */
export async function readTenants(admin: Server, o: { sizes?: boolean; light?: boolean } = {}): Promise<TenantsView> {
  const { stdout } = await asRoot(admin, { script: READ, env: { LF_SIZES: o.sizes ? "1" : "0", LF_LIGHT: o.light ? "1" : "0" } }, true);
  return parseTenants(stdout);
}

/** What the admin can hand a tenant from its own main domains: each one and its wildcard. */
export const grantChoices = (mains: string[]) => mains.flatMap((d) => [`*.${d}`, d]);

/** lf tenant ls --json: what the web UI's Tenants section reads. grants: the admin's main domains to pick from. */
export async function tenantsView(s: Server, sizes = false): Promise<Omit<TenantsView, "raw"> & { grants: string[] }> {
  const { raw: _raw, ...v } = await readTenants(await usersLogin(s), { sizes });
  return { ...v, grants: grantChoices(s.domains ?? []) };
}
