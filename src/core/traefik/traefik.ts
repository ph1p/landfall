import { LOGIN_SH } from "./login-plugin";
import { randomBytes } from "node:crypto";
import type { UnknownHostsCheck } from "./stricttls";
import bcrypt from "bcryptjs";
import {
  checkEmail,
  checkImage,
  defaults,
  checkLoginName,
  DOMAIN,
  MIN_PASSWORD,
  expandDomain,
  loadConfig,
  updateConfig,
  patchServer,
  type Server,
  type Tenant,
} from "../lib/config";
import { runScript, shq, writeFileCmd } from "../ssh/ssh";
import {
  DEFAULT_TRAEFIK_IMAGE,
  DYNAMIC_DIR,
  NETWORK,
  PRELUDE,
  PROXY_CTR,
  PROXY_FILE,
  proxyFile,
  ROOT,
  APPS,
  TRAEFIK_DIR,
  type Proxy,
  OWN_TRAEFIK,
} from "../ssh/templates";
import { TLS_FILE, traefikCompose, DNS_ENV, TUNNEL_AUTH_SH, TUNNEL_USER, tunnelAuthYaml } from "./compose";
import { askSecret, c, fail, info, ok, secretSources, step, warn } from "../lib/term";
import { adminLogin } from "../ssh/privilege";
import { dnsEnvFile, dnsVarsText } from "./dns";

export interface TraefikInstall {
  /** Optional; falls back to what the server entry remembers. */
  email?: string;
  staging?: boolean;
  image?: string;
  hostNetwork?: boolean;
  http3?: boolean;
  accessLog?: boolean;
  dashboard?: string;
  dashboardUser: string;
  dashboardPassword?: string;
  /** Overwrite a docker-compose.yml edited by hand. */
  force?: boolean;
  /** Certificates by DNS challenge (lf traefik dns); null goes back to the HTTP challenge. Unset: as remembered. */
  dns?: Server["dns"] | null;
  /** The DNS provider's credentials to write to dns.env; unset keeps the file on the server as it is. */
  dnsEnv?: Record<string, string>;
  /** A load balancer in front (lf traefik behind); null: none. Unset: as remembered. */
  behind?: Server["behind"] | null;
  /** A password on the dashboard tunnel: the server has tenants, and on the host network every local user reaches it. */
  tunnelAuth?: boolean;
}

/** Traefik expects bcrypt as $2y$; bcryptjs emits $2b$ which is the same algorithm. */
export async function htpasswd(user: string, password: string) {
  const hash = await bcrypt.hash(password, 10);
  return `${user}:${hash.replace(/^\$2b\$/, "$2y$")}`;
}
/** The user of an htpasswd line. */
export const loginUser = (line: string) => line.slice(0, line.indexOf(":"));
/** The login user when only a password is given. */
export const DEFAULT_USER = "admin";

/**
 * An htpasswd line for an app login; asks for the password unless given. flag: the option that named the user, for errors;
 * secret: the option that gives the password without a terminal, named when there is none to ask.
 */
export async function newLogin(user: string, password?: string, flag = "user", secret = "password") {
  checkLoginName(user, flag);
  const pw = password ?? (await askSecret(`Password for ${user}:`, secretSources(secret)));
  if (pw.length < MIN_PASSWORD) fail(`use a password of at least ${MIN_PASSWORD} characters`);
  return htpasswd(user, pw);
}

/** What `installTraefik` will run with: flags first, then what the server entry remembers. */
export function traefikSettings(
  server: Server,
  o: Pick<TraefikInstall, "email" | "staging" | "image" | "hostNetwork" | "http3" | "accessLog" | "dns" | "behind">,
) {
  const dns = o.dns === null ? undefined : (o.dns ?? server.dns);
  const behind = o.behind === null ? undefined : (o.behind ?? server.behind);
  return {
    email: o.email ?? server.email ?? defaults().email,
    staging: !!(o.staging ?? server.staging),
    image: o.image || server.traefikImage || DEFAULT_TRAEFIK_IMAGE,
    hostNetwork: !!(o.hostNetwork ?? server.hostNetwork),
    http3: (o.http3 ?? server.http3) !== false,
    accessLog: (o.accessLog ?? server.accessLog) !== false,
    dns,
    behind,
  };
}

function tenantTraefik(t: Tenant) {
  const trustedIP = t.trustedIP ?? fail("the tenant file has no proxy address; ask the admin to update landfall and run lf tenant add again");
  return { uid: t.uid, port: t.port, trustedIP };
}

/**
 * The central Traefik's compose file as this machine writes it: on its own network now (bridge), on the host's
 * without tenants (open), and on the host's for tenants, with a password on the dashboard tunnel (host).
 */
export function centralCompose(server: Server) {
  const t = traefikSettings(server, {});
  return {
    bridge: composeOf({ ...t, hostNetwork: false }, server.dashboard),
    open: composeOf({ ...t, hostNetwork: true }, server.dashboard),
    host: composeOf({ ...t, hostNetwork: true }, server.dashboard, undefined, true),
  };
}

/** The one place that turns settings into the compose file: lf traefik setup and the first tenant write the same. */
const composeOf = (t: ReturnType<typeof traefikSettings>, dashboard: Server["dashboard"], tenant?: ReturnType<typeof tenantTraefik>, tunnelAuth?: boolean) =>
  traefikCompose({ ...t, dnsProvider: t.dns?.provider, dashboard, tenant, tunnelAuth });

/**
 * A new password for the dashboard tunnel, as the env of TUNNEL_AUTH_SH: made here, so it never shows in a process
 * list on the server. The server keeps the one it has, if any.
 */
export async function newTunnelAuth() {
  const pw = randomBytes(18).toString("base64url");
  return { TUNNEL_PW: pw, TUNNEL_AUTH: tunnelAuthYaml(await htpasswd(TUNNEL_USER, pw)) };
}

export const describeTraefik = (t: ReturnType<typeof traefikSettings>) =>
  [
    t.image,
    t.hostNetwork ? "host network" : "ports 80/443 published",
    t.http3 ? "HTTP/3" : "no HTTP/3",
    !t.accessLog && "no access log",
    t.staging && "LE staging",
    t.dns && `DNS challenge via ${t.dns.provider}`,
    t.behind && `behind ${t.behind.ips.join(",")}${t.behind.proxyProtocol ? " (PROXY protocol)" : ""}`,
  ]
    .filter(Boolean)
    .join(", ");

/**
 * The shell that writes or removes dns.env after the compose file. Journaled after it, so lf undo (which goes
 * backwards) puts the credentials back before the compose file and the restart. The journal names the variables only.
 */
function dnsEnvScript(dns: Server["dns"], vars?: Record<string, string>): string {
  if (vars)
    return `${writeFileCmd(`.${DNS_ENV}.new`, dnsEnvFile(vars), "600")}
if cmp -s .${DNS_ENV}.new ${DNS_ENV}; then rm -f .${DNS_ENV}.new
else
  if [ -e ${DNS_ENV} ]; then u=$(saved ${DNS_ENV}); else u="rm -f ${DNS_ENV}"; fi
  mv -f .${DNS_ENV}.new ${DNS_ENV}
  record ${shq(`set traefik's DNS credentials (${dnsVarsText(Object.keys(vars))})`)} "cd ${TRAEFIK_DIR} && $u"
fi
`;
  if (dns) return "";
  // Back to the HTTP challenge: the credentials go too, but stay restorable.
  return `if [ -e ${DNS_ENV} ]; then
  u=$(saved ${DNS_ENV})
  rm -f ${DNS_ENV}
  record "removed traefik's DNS credentials" "cd ${TRAEFIK_DIR} && $u"
fi
`;
}

/** Install traefik and remember its settings on the lf server entry `name` (if registered). */
export async function installTraefik(name: string, server: Server, o: TraefikInstall) {
  const before = loadConfig().servers[name];
  const t = traefikSettings(server, o);
  checkImage(t.image);
  if (t.email) checkEmail(t.email);
  const { email, staging } = t;
  step("installing traefik");
  // The dashboard stays as remembered unless --dashboard changes it ("off" removes it).
  let dashboard = o.dashboard === "off" ? undefined : server.dashboard;
  let password: string | undefined;
  const host = o.dashboard && o.dashboard !== "off" ? expandDomain(o.dashboard, server) : o.dashboardPassword && dashboard?.host;
  if (host) {
    if (!DOMAIN.test(host)) fail(`not a dashboard domain: ${host}${host.includes(".") ? "" : " (set a main domain first: lf server domain)"}`);
    const user = checkLoginName(o.dashboard ? o.dashboardUser : (dashboard?.user ?? o.dashboardUser), "--dashboard-user");
    password = o.dashboardPassword ?? randomBytes(12).toString("base64url");
    dashboard = { host, user, htpasswd: await htpasswd(user, password) };
  }
  const tenant = server.tenant && tenantTraefik(server.tenant);
  if (tenant) {
    if (o.hostNetwork) fail("a tenant's Traefik runs behind the server's own; it cannot take the host network");
    if (dashboard) fail("a tenant's Traefik has no dashboard domain; lf traefik dashboard opens it through a tunnel");
    if (t.dns || t.behind) fail("a tenant's Traefik gets its certificates from the server's own; ask the admin for lf traefik dns or behind");
    Object.assign(t, { hostNetwork: false, http3: false });
  }
  if (o.dnsEnv && !t.dns) fail("DNS credentials without a DNS provider");
  const tunnelAuth = !tenant && !!o.tunnelAuth && t.hostNetwork;
  const compose = composeOf(t, dashboard, tenant || undefined, tunnelAuth);
  if (t.hostNetwork) await openHostPorts(server, t.http3);
  await runScript(
    server,
    `${PRELUDE}${LOGIN_SH}
ensure_network ${NETWORK}
[ -w ${TRAEFIK_DIR} ] || { $SUDO install -d -o "$(id -un)" ${TRAEFIK_DIR}; }
mkdir -p ${TRAEFIK_DIR}/letsencrypt ${DYNAMIC_DIR} && cd ${TRAEFIK_DIR}
${
  t.dns && !o.dnsEnv
    ? `[ -f ${DNS_ENV} ] || { echo "${TRAEFIK_DIR}/${DNS_ENV} is missing: give the DNS provider's credentials again with lf traefik dns ${t.dns.provider} --token-stdin" >&2; exit 1; }
`
    : ""
}${writeFileCmd("dynamic/landfall.yml", TLS_FILE)}
# The dashboard tunnel arrives from the gateway of the network (bridge mode): only it may use the tunnel entrypoint.
gw=$(docker network inspect ${NETWORK} -f '{{range .IPAM.Config}}{{.Gateway}} {{end}}' 2>/dev/null | tr ' ' '\\n' | grep -m1 '[.]' || true)
{ printf 'LANDFALL_GATEWAY=%s\\n' "\${gw:-127.0.0.1}"
${
  tenant
    ? `sub=$(docker network inspect ${NETWORK} -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' 2>/dev/null | tr ' ' '\\n' | grep -m1 '[.]' || true)
printf 'LANDFALL_SUBNET=%s\\n' "\${sub:-127.0.0.1/32}"
`
    : ""
}} | _put .env
${tunnelAuth ? TUNNEL_AUTH_SH : ""}${writeFileCmd(".docker-compose.yml.new", compose)}
! login_wanted || login_install ${TRAEFIK_DIR}/.docker-compose.yml.new
if [ -e docker-compose.yml ]; then
  # .landfall.sha256: what landfall wrote last. A different file was edited by hand.
  if [ -f .landfall.sha256 ] && ! sha256sum -c --status .landfall.sha256 2>/dev/null && ! cmp -s .docker-compose.yml.new docker-compose.yml && [ -z "${o.force ? "1" : ""}" ]; then
    diff -u docker-compose.yml .docker-compose.yml.new >&2; rm -f .docker-compose.yml.new
    echo "${TRAEFIK_DIR}/docker-compose.yml was edited by hand; the diff above is what landfall would change. Keep your edits: change dynamic/ or the flags instead; overwrite them: lf traefik setup --force" >&2
    exit 1
  fi
  # Same config again: nothing to journal.
  if cmp -s .docker-compose.yml.new docker-compose.yml; then rm -f .docker-compose.yml.new
  else
    u=$(saved docker-compose.yml)
    mv .docker-compose.yml.new docker-compose.yml
    record ${shq(`reconfigured traefik (${describeTraefik(t)})`)} "cd ${TRAEFIK_DIR} && $u && sha256sum docker-compose.yml > .landfall.sha256 && traefik_up --remove-orphans"
  fi
else
  mv .docker-compose.yml.new docker-compose.yml
  # Certificates in letsencrypt/ stay, a later install reuses them.
  record ${shq(`installed traefik (${describeTraefik(t)})`)} "cd ${TRAEFIK_DIR} && dc down --remove-orphans && rm -f docker-compose.yml .env .landfall.sha256 dynamic/landfall.yml && { rmdir dynamic 2>/dev/null || true; }"
fi
${dnsEnvScript(t.dns, o.dnsEnv)}# Written now: a start that fails below must not make landfall's own file look edited by hand.
sha256sum docker-compose.yml > .landfall.sha256
log "starting traefik"
traefik_up --remove-orphans --quiet-pull
sleep 2 # traefik exits shortly after start on a bad config
ensure_running traefik`,
    tunnelAuth ? { env: await newTunnelAuth() } : {},
  );
  if (before) {
    const defaultEmail = defaults().email;
    const next = {
      ...before,
      // landfall's default stays the default: changing it later reaches this server too.
      email: email === defaultEmail ? undefined : email,
      staging: staging || undefined,
      traefikImage: t.image === DEFAULT_TRAEFIK_IMAGE ? undefined : t.image,
      hostNetwork: t.hostNetwork || undefined,
      http3: t.http3 ? undefined : false,
      accessLog: t.accessLog ? undefined : false,
      dns: t.dns,
      behind: t.behind,
      dashboard,
    };
    await updateConfig((cfg) => {
      patchServer(cfg, name, before, next);
    });
  }
  ok(`traefik running (${describeTraefik(t)}) — HTTPS certificates from Let's Encrypt${t.dns ? ` by DNS challenge (${t.dns.provider})` : ""}`);
  if (t.hostNetwork) info(c.dim("host network: ufw now decides who reaches 80/443"));
  if (dashboard) {
    ok(`dashboard: https://${dashboard.host}`);
    if (password) info(`user ${c.bold(dashboard.user)}  password ${c.bold(password)}`);
    else info(c.dim(`user ${dashboard.user}, password unchanged (--dashboard-password to set a new one)`));
  }
}

/** Route landfall's apps through an existing Traefik: landfall writes PROXY_FILE and never touches that Traefik. */
export async function useProxy(server: Server, p: Proxy) {
  step(`using traefik ${c.bold(p.container)} for lf apps`);
  await runScript(
    server,
    `${PRELUDE}
docker network inspect ${shq(p.network)} >/dev/null 2>&1 || { echo ${shq(`docker network ${p.network} does not exist`)} >&2; exit 1; }
[ -w ${ROOT} ] || $SUDO install -d -o "$(id -un)" ${ROOT}
u=$(saved ${PROXY_FILE})
${writeFileCmd(PROXY_FILE, proxyFile(p))}
record ${shq(`apps use traefik ${p.container}`)} "$u; f2b_web_refresh"
f2b_web_refresh`,
  );
  ok(`apps join network ${c.bold(p.network)} with entrypoint ${c.bold(p.entrypoint)} and resolver ${c.bold(p.resolver)}`);
  info(c.dim(`redeploy existing apps to switch them over; delete ${PROXY_FILE} to let landfall run its own traefik again`));
}

/** Who runs the Traefik for lf apps on the server, and the apps behind it. */
export type TraefikState = { proxy?: string; compose?: "ours" | "foreign"; apps: string[] };

/** Prints `proxy <container>` for an adopted proxy, `compose ours|foreign` for a compose file in landfall's Traefik folder. */
export const TRAEFIK_OWNER = `[ ! -f ${PROXY_FILE} ] || printf 'proxy\\t%s\\n' "$(sed -n 's/^container=//p' ${PROXY_FILE})"
f=${TRAEFIK_DIR}/docker-compose.yml
[ ! -f $f ] || { ${OWN_TRAEFIK} && echo compose ours || echo compose foreign; }`;

/** Prints `proxy <container>` (another proxy is in use), `compose ours|foreign` (whose Traefik compose file) and `app <name>` lines. */
export const TRAEFIK_STATE = `${TRAEFIK_OWNER}
for d in ${APPS}/*/; do [ -d "$d" ] && printf 'app\\t%s\\n' "$(basename "$d")"; done; true`;

export function traefikStateOf(stdout: string): TraefikState {
  const st: TraefikState = { apps: [] };
  for (const line of stdout.split("\n")) {
    const [k, v] = line.split(/[\t ]/);
    if (k === "proxy") st.proxy = v || "?";
    if (k === "compose") st.compose = v as "ours" | "foreign";
    if (k === "app") st.apps.push(v);
  }
  return st;
}

export async function traefikState(server: Server): Promise<TraefikState> {
  return traefikStateOf((await runScript(server, TRAEFIK_STATE, { capture: true })).stdout);
}

/**
 * Host mode puts traefik behind ufw (published ports bypass it): when ufw is on, allow 80, 443 and,
 * for HTTP/3, 443/udp. Needs root, which the deploy login usually lacks.
 */
async function openHostPorts(server: Server, http3: boolean) {
  const rules = ["80/tcp", "443/tcp", ...(http3 ? ["443/udp"] : [])];
  let login: Server;
  try {
    login = await adminLogin(server, "checking ufw");
  } catch {
    return warn(`can't check ufw without root; if it is on, allow ${rules.join(", ")} (lf firewall add)`);
  }
  await runScript(
    login,
    `${PRELUDE}
command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -q "Status: active" || exit 0
${rules.map((r) => `ufw_add allow ${r}`).join("\n")}`,
  );
}

/** Stops landfall's traefik and takes out its config, undoable; certificates stay unless `certs`. */
export async function removeTraefik(server: Server, o: { certs?: boolean } = {}) {
  step("removing traefik");
  await runScript(
    server,
    `${PRELUDE}
cd ${TRAEFIK_DIR}
log "stopping traefik"
dc down --remove-orphans
# One assignment each: an assignment's status is only its last $(...), so a failed backup would go unnoticed.
u1=$(saved ${TRAEFIK_DIR}/docker-compose.yml)
u2=$(saved ${TRAEFIK_DIR}/.landfall.sha256)
u3=$(saved ${DYNAMIC_DIR}/landfall.yml)
u="$u1; $u2; $u3"
rm -f docker-compose.yml .landfall.sha256 ${DYNAMIC_DIR}/landfall.yml
${o.certs ? "rmf letsencrypt" : ""}
# Certificates removed with --certs come back from Let's Encrypt on the next start.
record ${shq(`removed traefik${o.certs ? " and its certificates" : ""}`)} "$u; traefik_up --remove-orphans"`,
  );
}

export interface TraefikRoute {
  container: string;
  rule: string;
  entrypoints: string[];
}
export interface TraefikStatus {
  /** The proxy container (landfall's traefik, or yours after `lf traefik use`); null when there is none. */
  container: { name: string; image: string; status: string; networks: string[] } | null;
  /** Apps go through a Traefik the server already had (PROXY_FILE). */
  own: boolean;
  /** One per rule and container: apps often pair an http and an https router with the same rule. */
  routes: TraefikRoute[];
  /** A Traefik landfall does not use yet that publishes 443: `lf traefik use <it>` routes apps through it. */
  foreign: string | null;
  /** What port 443 answers for a hostname no app serves; the CLI adds it when there is a container. */
  unknownHosts?: UnknownHostsCheck;
}

/** `lf traefik status --json`: the proxy container and every route Traefik serves. */
export async function traefikStatus(server: Server): Promise<TraefikStatus> {
  const { stdout } = await runScript(
    server,
    `P=${PROXY_CTR}
[ ! -f ${PROXY_FILE} ] || echo OWN
docker ps --filter publish=443 --format 'PUB\t{{.Names}}\t{{.Image}}' 2>/dev/null || true
docker ps -a --filter "name=^$P$" --format 'CTR\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}\\t{{.Networks}}' 2>/dev/null || true
# Containers without a rule (traefik.enable only) print nothing.
docker ps --filter label=traefik.enable=true --format '{{.Names}}' 2>/dev/null | while read -r n; do
  docker inspect -f '{{range $k, $v := .Config.Labels}}{{$k}}={{$v}}{{println}}{{end}}' "$n" 2>/dev/null | awk -v n="$n" '
    /^traefik[.]http[.]routers[.][^.=]+[.](rule|entrypoints)=/ {
      split($0, k, "."); v = substr($0, index($0, "=") + 1)
      if ($0 ~ /[.]rule=/) rule[k[4]] = v; else ep[k[4]] = v
    }
    END { for (r in rule) printf "ROUTE\\t%s\\t%s\\t%s\\n", n, rule[r], (r in ep) ? ep[r] : "" }' || true
done`,
    { capture: true },
  );
  const st: TraefikStatus = { container: null, own: false, routes: [], foreign: null };
  const pub: string[] = [];
  const byRule = new Map<string, TraefikRoute>();
  for (const line of stdout.split("\n")) {
    const [kind, a = "", b = "", d = "", e = ""] = line.split("\t");
    if (kind === "OWN") st.own = true;
    if (kind === "PUB" && /traefik/.test(b)) pub.push(a);
    if (kind === "CTR") st.container = { name: a, image: b, status: d, networks: e.split(",").filter(Boolean) };
    if (kind === "ROUTE") {
      const key = `${a}\0${b}`;
      const r = byRule.get(key) ?? { container: a, rule: b, entrypoints: [] };
      byRule.set(key, r);
      for (const x of d ? d.split(",") : ["all"]) if (!r.entrypoints.includes(x)) r.entrypoints.push(x);
    }
  }
  st.foreign = st.own ? null : (pub.find((x) => x !== st.container?.name) ?? null);
  // Sorted, so the same routes always print the same way.
  st.routes = [...byRule.values()]
    .map((r) => ({ ...r, entrypoints: r.entrypoints.sort() }))
    .sort((x, y) => x.container.localeCompare(y.container) || x.rule.localeCompare(y.rule));
  return st;
}
