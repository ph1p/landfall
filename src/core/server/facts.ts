import { promises as dns } from "node:dns";
import { randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { guessDomains, type Server } from "../lib/config";
import { runScript } from "../ssh/ssh";
import { ROOT_HINT, rootLogin } from "../ssh/privilege";
import { effectiveSsh } from "../ssh/sshconfig";
import { CLOUD, KV, kvRecord, OS_RELEASE, PRELUDE } from "../ssh/templates";
import { fail } from "../lib/term";
import { CLOUDS, type Cloud } from "./clouds";
import { READ_STAMP, stampOf } from "../ssh/migrations";
import type { StampStatus } from "../lib/version";
export type { Cloud } from "./clouds";

/** What a server runs on: distro, hardware, addresses. Read-only. */
const FACTS = String.raw`
set +e
${KV}
${OS_RELEASE}
kv os "$PRETTY_NAME"
kv id "$ID"
kv version "$VERSION_ID"
kv like "$ID_LIKE"
${CLOUD}
kv arch "$(uname -m)"
kv kernel "$(uname -r)"
kv uptime "$(cut -d' ' -f1 /proc/uptime 2>/dev/null)"
kv cpus "$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null)"
kv load "$(cut -d' ' -f1-3 /proc/loadavg 2>/dev/null)"
kv mem "$(awk '/^MemTotal:/ {t=$2} /^MemAvailable:/ {a=$2} END {print t, a}' /proc/meminfo 2>/dev/null)"
kv disk "$(df -Pk / 2>/dev/null | awk 'NR==2 {print $2, $3, $4}')"
kv pkg "$(pkg_mgr)"
kv docker "$(docker version --format '{{.Server.Version}}' 2>/dev/null)"
kv compose "$(docker compose version --short 2>/dev/null)"
kv podman "$(podman version --format '{{.Client.Version}}' 2>/dev/null)"
if [ -d /run/systemd/system ]; then kv init systemd; elif command -v rc-service >/dev/null 2>&1; then kv init openrc; else kv init other; fi
kv user "$(id -un)"
kv admin "$({ [ "$(id -u)" = 0 ] || sudo -n true 2>/dev/null; } && echo 1)"
kv ufw "$(command -v ufw >/dev/null 2>&1 && echo 1)"
# useradd (shadow) or busybox's adduser; /usr/sbin is not on a plain user's PATH.
kv usertool "$(PATH="$PATH:/usr/sbin:/sbin"; command -v useradd >/dev/null 2>&1 && echo useradd || { command -v adduser >/dev/null 2>&1 && echo adduser; })"
# The source address of the default route; behind NAT that is a private one.
kv ip4 "$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1)"
kv ip6 "$(ip -6 route get 2606:4700:4700::1111 2>/dev/null | sed -n 's/.* src \([0-9a-fA-F:]*\).*/\1/p' | head -n1)"
kv reboot "$(reboot_needed && echo 1)"
kv landfall "$(${READ_STAMP})"
exit 0
`;

export interface Support {
  /** eol: no more security updates; unsupported: setup cannot install packages; limited: the same on a system that installs its own way (DSM, SteamOS). */
  level: "ok" | "eol" | "unsupported" | "limited";
  note?: string;
}

/** What landfall can do on a server; `why` says what is missing for each false one. */
export const CAPS = ["setup", "packages", "docker", "compose", "firewall", "services", "admin", "users", "tenants"] as const;
export type Cap = (typeof CAPS)[number];
export interface Caps {
  can: Record<Cap, boolean>;
  why: Partial<Record<Cap, string>>;
}

export interface Facts {
  os: string;
  id: string;
  version: string;
  like: string;
  arch: string;
  kernel: string;
  /** Seconds. */
  uptime: number;
  cpus: number;
  load: string;
  /** Bytes. */
  mem: { total: number; available: number };
  disk: { total: number; used: number; available: number };
  /** apt-get, dnf, yum, apk, zypper or none. */
  pkg: string;
  /** Docker server version, empty without docker (or access to it). */
  docker: string;
  /** Docker Compose v2 version, empty without it. */
  compose: string;
  /** Podman's version where it is installed: landfall runs docker, not podman. */
  podman: string;
  /** synology, steamos, or empty for a plain distro. */
  platform: string;
  /** The provider the server runs at, where its hardware strings name one (CLOUDS). */
  cloud?: Cloud;
  /** What the probe found; `cloud` is landfall's config where that says something else (`lf server config --cloud`). */
  cloudDetected?: Cloud;
  init: "systemd" | "openrc" | "other";
  /** The ssh login, and whether it is root or has passwordless sudo. */
  user: string;
  admin: boolean;
  ufw: boolean;
  /** What adds users: useradd, busybox's adduser, or empty. */
  usertool: string;
  ip4: string;
  ip6: string;
  reboot: boolean;
  support: Support;
  /** The landfall that changed the server, compared with this one (/opt/landfall/landfall.json). */
  landfall?: StampStatus;
}

export function parseFacts(out: string, today = new Date()): Facts {
  const v = kvRecord(out);
  const nums = (s = "") => s.split(/\s+/).map((n) => Number(n) * 1024);
  const [memTotal = 0, memAvail = 0] = nums(v.mem);
  const [diskTotal = 0, diskUsed = 0, diskAvail = 0] = nums(v.disk);
  return {
    os: v.os || "unknown",
    id: v.id ?? "",
    version: v.version ?? "",
    like: v.like ?? "",
    arch: v.arch ?? "",
    kernel: v.kernel ?? "",
    uptime: Math.round(Number(v.uptime) || 0),
    cpus: Number(v.cpus) || 0,
    load: v.load ?? "",
    mem: { total: memTotal || 0, available: memAvail || 0 },
    disk: { total: diskTotal || 0, used: diskUsed || 0, available: diskAvail || 0 },
    pkg: v.pkg || "none",
    docker: v.docker ?? "",
    compose: v.compose ?? "",
    podman: v.podman ?? "",
    platform: v.platform ?? "",
    cloud: cloudOf(v.cloud),
    init: (["systemd", "openrc"].includes(v.init) ? v.init : "other") as Facts["init"],
    user: v.user ?? "",
    admin: v.admin === "1",
    ufw: v.ufw === "1",
    usertool: v.usertool ?? "",
    ip4: v.ip4 ?? "",
    ip6: v.ip6 ?? "",
    reboot: v.reboot === "1",
    landfall: stampOf(v.landfall),
    support: support(v.id ?? "", v.version ?? "", v.pkg || "none", today, v.platform),
  };
}

export async function facts(s: Server): Promise<Facts> {
  const { stdout } = await runScript(s, PRELUDE + FACTS, { capture: true, oldLayout: true });
  const f = parseFacts(stdout);
  return { ...f, cloudDetected: f.cloud, ...(s.cloud ? { cloud: cloudOf(cloudFor(s)) } : {}) };
}

/**
 * What landfall can do on a server, from its facts. `admin` is the login's own; pass `rootKey`
 * when root's (or the admin user's) key login works, as commands then use that (see adminLogin).
 */
export function capabilities(f: Facts, rootKey = false): Caps {
  const p = PLATFORM[f.platform];
  const admin = f.admin || rootKey;
  const why: Caps["why"] = {};
  const need = (cap: Cap, ok: boolean, reason: string) => (ok || (why[cap] = reason), ok);
  const noPkg = p ? p.name : NO_PKG;
  const setup = need("setup", f.pkg !== "none", noPkg);
  need("admin", admin, `${f.user || "the login"} has no passwordless sudo and no root key login works; ${ROOT_HINT}`);
  need("packages", setup && admin, setup ? why.admin! : noPkg);
  const noDocker = f.podman
    ? `only podman ${f.podman} here: landfall needs docker${p ? ` (${p.docker})` : ""}`
    : p
      ? p.docker
      : setup
        ? "no docker (or no access to it): lf setup installs it"
        : "no docker (or no access to it)";
  const docker = need("docker", !!f.docker, noDocker);
  need("compose", docker && !!f.compose, docker ? "docker has no compose plugin (v2)" : why.docker!);
  need("firewall", !noUfw(f.platform, f.pkg, f.ufw) && admin, noUfw(f.platform, f.pkg, f.ufw) ?? why.admin!);
  need("services", f.init !== "other", "no systemd or OpenRC");
  need("users", !p?.users && !!f.usertool && admin, p?.users ?? (f.usertool ? why.admin! : "no useradd or adduser to manage users with"));
  need("tenants", !why.users && f.init === "systemd", why.users ?? "tenants need systemd");
  const can = Object.fromEntries(CAPS.map((k) => [k, !why[k]])) as Caps["can"];
  return { can, why };
}

/** Why ufw can't be used: the platform's own firewall, or nothing to install it with. */
export function noUfw(platform: string, pkg: string, ufw: boolean): string | undefined {
  if (PLATFORM[platform]?.firewall) return PLATFORM[platform].firewall;
  if (!ufw && pkg === "none") return `no ufw, and ${NO_PKG} to install it`;
}

/** Fails, saying why, unless landfall can do `cap` on s: the same check the web UI hides a section by. */
export async function requireCap(s: Server, cap: Cap, what: string): Promise<Facts> {
  const f = await facts(s);
  const k = await serverCaps(s, f);
  if (!k.can[cap]) fail(`cannot ${what} on ${s.host}: ${k.why[cap]}`);
  return f;
}

/** capabilities(), trying root's key login (as adminLogin does) only when the login itself has no sudo. */
export async function serverCaps(s: Server, f: Facts): Promise<Caps> {
  if (s.tenant) return tenantCaps(capabilities(f));
  return capabilities(f, !f.admin && !!(await rootLogin(s)));
}

/** A tenant login has its own Docker and nothing of the machine. */
export function tenantCaps(k: Caps): Caps {
  const can = { ...k.can };
  const why = { ...k.why };
  for (const cap of ["setup", "packages", "firewall", "services", "admin", "users", "tenants"] as const) {
    can[cap] = false;
    why[cap] = "this login is a tenant: the server's admin does that";
  }
  return { can, why };
}

/**
 * End of security support (including LTS where the project runs it), by `ID VERSION_ID`;
 * debian/rhel-likes by major version, alpine by major.minor.
 */
const EOL: Record<string, string> = {
  "ubuntu 18.04": "2023-05-31",
  "ubuntu 20.04": "2025-05-31",
  "ubuntu 22.04": "2027-06-01",
  "ubuntu 23.10": "2024-07-11",
  "ubuntu 24.04": "2029-05-31",
  "ubuntu 24.10": "2025-07-10",
  "ubuntu 25.04": "2026-01-15",
  "ubuntu 25.10": "2026-07-09",
  "ubuntu 26.04": "2031-05-31",
  "debian 9": "2022-06-30",
  "debian 10": "2024-06-30",
  "debian 11": "2026-08-31",
  "debian 12": "2028-06-30",
  "debian 13": "2030-06-30",
  "centos 7": "2024-06-30",
  "centos 8": "2021-12-31",
  "rhel 8": "2029-05-31",
  "rhel 9": "2032-05-31",
  "rocky 8": "2029-05-31",
  "rocky 9": "2032-05-31",
  "almalinux 8": "2029-05-31",
  "almalinux 9": "2032-05-31",
  "alpine 3.17": "2024-11-22",
  "alpine 3.18": "2025-05-09",
  "alpine 3.19": "2025-11-01",
  "alpine 3.20": "2026-04-01",
  "alpine 3.21": "2026-11-01",
  "alpine 3.22": "2027-05-01",
};

/** Systems that bring their own way of installing things: setup stays away from them. */
export const PLATFORM: Record<string, { name: string; docker: string; firewall?: string; bans?: string; users?: string }> = {
  synology: {
    name: "Synology DSM manages its packages, users, ssh and firewall itself",
    docker: "install Container Manager in Package Center",
    firewall: "DSM has its own firewall: Control Panel → Security → Firewall",
    bans: "DSM bans addresses that keep failing to log in itself: Control Panel → Security → Protection → Auto Block",
    users: "DSM manages its users itself: Control Panel → User & Group",
  },
  steamos: { name: "SteamOS resets the system on every OS update", docker: "install Docker in your home directory" },
};
const NO_PKG = "no apt, dnf, yum, apk or zypper";

export const cloudOf = (id = ""): Cloud | undefined => (CLOUDS[id] ? { id, ...CLOUDS[id] } : undefined);
export const CLOUD_IDS = Object.keys(CLOUDS);
/** --cloud: a provider id or "none" to remember, undefined for "auto" (detect again). */
export function checkCloud(value: string): string | undefined {
  const v = value.trim().toLowerCase();
  if (v === "auto") return undefined;
  if (v !== "none" && !CLOUDS[v]) fail(`unknown provider: ${value} (${CLOUD_IDS.join(", ")}, none or auto)`);
  return v;
}
/** The provider's id: what the user set for the server wins over what the probe found. "" for none. */
export const cloudFor = (s: { cloud?: string } | undefined, detected = ""): string => (s?.cloud === "none" ? "" : (s?.cloud ?? detected));
/** "AWS security group": the firewall in front of the server, if its provider always has one. */
export const cloudFirewall = (id?: string): string | undefined => {
  const cl = cloudOf(id);
  return cl?.firewall && `${cl.name} ${cl.firewall}`;
};

export function support(id: string, version: string, pkg: string, today = new Date(), platform = ""): Support {
  if (pkg === "none") {
    const p = PLATFORM[platform];
    return p
      ? { level: "limited", note: `${p.name}: landfall uses it as it is, without setup or package updates` }
      : { level: "unsupported", note: `${NO_PKG}: setup cannot install packages` };
  }
  const major = version.split(".")[0];
  const minor = version.split(".").slice(0, 2).join(".");
  const end = EOL[`${id} ${version}`] ?? EOL[`${id} ${minor}`] ?? EOL[`${id} ${major}`];
  if (!end) return { level: "ok" };
  const days = (Date.parse(end) - today.getTime()) / 86400000;
  if (days < 0) return { level: "eol", note: `${id} ${version} reached end of life on ${end}: no more security updates, upgrade the release` };
  if (days < 90) return { level: "ok", note: `${id} ${version} reaches end of life on ${end}` };
  return { level: "ok" };
}

/** The private ranges (RFC 1918); PRIVATE4 adds loopback, link-local and carrier-grade NAT. */
const RFC1918 = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/;
const PRIVATE4 = new RegExp(`${RFC1918.source}|^(127\\.|169\\.254\\.|100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.)`);
export const isPublic4 = (ip: string) => isIP(ip) === 4 && !PRIVATE4.test(ip);

/** The server's IPv4 addresses as the world sees them: what ssh connects to, and its own default route. */
export async function serverIps(s: Server, f?: Pick<Facts, "ip4">): Promise<string[]> {
  const host = effectiveSsh(s).hostname;
  const resolved = isIP(host) ? [host] : await dns.resolve4(host).catch(() => [] as string[]);
  return [...new Set([...resolved, ...(f?.ip4 ? [f.ip4] : [])])];
}

/** Interfaces that are no network between the servers: loopback, containers, VMs, Kubernetes, VPNs and tunnels. */
const NOT_LAN = /^(lo|docker|br-|veth|virbr|cni|flannel|cali|cilium|kube|weave|vxlan|tunl|tun|tap|wg|lf-|zt|tailscale)/;

/**
 * The server's address in a private network, from the probe's route4 and addrs4: the default route's source when it
 * is private (a LAN, a VPC behind NAT), else a private address on another interface (Hetzner's, DigitalOcean's).
 */
export function detectPrivateIp(route4 = "", addrs4 = ""): string | undefined {
  const [dev, src] = route4.split(" ");
  if (src && RFC1918.test(src)) return src;
  for (const a of addrs4.split(/\s+/)) {
    const [d, ip] = a.split("=");
    if (ip && d !== dev && !NOT_LAN.test(d) && RFC1918.test(ip)) return ip;
  }
}

/** The address a no-DNS URL should point at: public first, else whatever ssh reaches. */
export const pickIp = (ips: string[]) => ips.find(isPublic4) ?? ips[0];

/** `<name>.<1-2-3-4>.sslip.io`: resolves to the IP without any DNS setup. */
export const sslipDomain = (name: string, ip: string) => `${name}.${ip.replace(/\./g, "-")}.sslip.io`;

export interface DnsCheck {
  domain: string;
  /** Addresses the domain resolves to. */
  ips: string[];
  /** Points at this server. */
  ok: boolean;
}

export async function checkDns(domains: string[], serverIpList: string[]): Promise<DnsCheck[]> {
  return Promise.all(
    domains.map(async (domain) => {
      const ips = await dns.resolve4(domain).catch(() => [] as string[]);
      return { domain, ips, ok: ips.some((ip) => serverIpList.includes(ip)) };
    }),
  );
}

export { bytes, duration } from "../lib/format";

/** Where the main domain and a name below it resolve to: both should point at the server. */
export async function domainDns(server: Server, domain: string) {
  const ips = await serverIps(server);
  const probe = `landfall-${randomBytes(4).toString("hex")}.${domain}`;
  const [apex, wildcard] = await checkDns([domain, probe], ips);
  return { ips, apex, wildcard: { ...wildcard, domain: `*.${domain}` } };
}

/** Host names in the Traefik rules of the server's running containers (read-only). */
async function routedHosts(server: Server): Promise<string[]> {
  const script = `docker ps -q | xargs -r docker inspect -f '{{range $k, $v := .Config.Labels}}{{println $v}}{{end}}' 2>/dev/null || true`;
  const { stdout } = await runScript(server, script, { capture: true });
  return [...stdout.matchAll(/Host\(`([^`]+)`\)/g)].map((m) => m[1]);
}

/** Main domains suggested by the apps already routed on the server, minus the ones it has. */
export const suggestDomains = async (server: Server) =>
  guessDomains(await routedHosts(server).catch(() => [])).filter((g) => !server.domains?.includes(g.domain));
