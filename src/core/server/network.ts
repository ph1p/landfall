import { isIP } from "node:net";
import { loadConfig, resolveServer, type Network, type Server } from "../lib/config";
import { managed } from "../lib/confgen";
import { fail } from "../lib/fail";
import { ipHost } from "../lib/format";
import { runScript, shq, writeFileCmd } from "../ssh/ssh";
import { PRELUDE } from "../ssh/templates";

/**
 * A private WireGuard network between servers (`lf network`). Each server makes its own key, and its private key
 * never leaves it: the config file names the key file, and only public keys pass through this machine. The
 * servers and their addresses live in the local config (`networks`); each server's wg-quick file holds its peers.
 */

const BASE_PORT = 51820;

/** The interface (and wg-quick file) of network `name`: at most 15 characters, as Linux allows. */
export const iface = (name: string) => `lf-${name}`;
const DIR = "/etc/wireguard";
const confPath = (name: string) => `${DIR}/${iface(name)}.conf`;
const keyPath = (name: string) => `${DIR}/${iface(name)}.key`;
const unit = (name: string) => `wg-quick@${iface(name)}`;

export function checkNetworkName(name: string) {
  if (!/^[a-z0-9][a-z0-9-]{0,11}$/.test(name)) fail(`not a network name: ${name} (a-z, 0-9 and -, at most 12 characters)`);
}

const v4 = (ip: string) => ip.split(".").reduce((x, o) => x * 256 + Number(o), 0);
const fromV4 = (n: number) => [24, 16, 8, 0].map((b) => Math.floor(n / 2 ** b) % 256).join(".");

/** --subnet: an IPv4 range from /16 to /29, as its first address and size. */
export function checkSubnet(v: string): string {
  const [ip, bits] = v.trim().split("/");
  const n = Number(bits);
  if (isIP(ip) !== 4 || !/^\d+$/.test(bits ?? "") || n < 16 || n > 29) fail(`not an IPv4 range from /16 to /29: ${v}`);
  const size = 2 ** (32 - n);
  return `${fromV4(Math.floor(v4(ip) / size) * size)}/${n}`;
}

/** Whether two ranges share an address. */
export function overlaps(a: string, b: string): boolean {
  const [ia, ba] = a.split("/");
  const [ib, bb] = b.split("/");
  const size = 2 ** (32 - Math.min(Number(ba), Number(bb)));
  return Math.floor(v4(ia) / size) === Math.floor(v4(ib) / size);
}

/** A new network's range and port: the ones given, else the first 10.77.N.0/24 and the first port from 51820 no other network has. */
export function newNetwork(nets: Record<string, Network>, subnet?: string, port?: number): Network {
  const others = Object.entries(nets);
  const taken = (r: string) => others.find(([, n]) => overlaps(n.subnet, r));
  if (subnet) {
    const t = taken(subnet);
    if (t) fail(`${subnet} overlaps ${t[1].subnet}, the range of network ${t[0]}`);
  } else {
    for (let i = 77; !subnet && i < 256; i++) if (!taken(`10.${i}.0.0/24`)) subnet = `10.${i}.0.0/24`;
    subnet ??= fail("no free 10.N.0.0/24 range left: pass --subnet");
  }
  const t = port !== undefined && others.find(([, n]) => n.port === port);
  if (t) fail(`network ${t[0]} already listens on port ${port}`);
  if (port === undefined) for (port = BASE_PORT; others.some(([, n]) => n.port === port); port++);
  return { subnet, port, servers: {} };
}

/** The lowest address of the network's range that no server has yet. */
export function nextAddress(net: Network): string {
  const [base, bits] = net.subnet.split("/");
  const used = new Set(Object.values(net.servers));
  // The first and the last address of the range are the network's and the broadcast's.
  for (let i = 1; i < 2 ** (32 - Number(bits)) - 1; i++) {
    const ip = fromV4(v4(base) + i);
    if (!used.has(ip)) return ip;
  }
  return fail(`no address left in ${net.subnet}`);
}

export interface Peer {
  server: string;
  ip: string;
  key: string;
  /** Where the others send its packets: the host ssh reaches it at. */
  host: string;
}

/** The wg-quick file of `self`: its address, and every other server as a peer. It holds no secret. */
export function networkConf(name: string, net: Network, self: string, peers: Peer[]): string {
  const bits = net.subnet.split("/")[1];
  const lines = [
    managed("lf network add and lf network rm rewrite it."),
    `# The private key stays in ${keyPath(name)}, on this server only.`,
    "[Interface]",
    `Address = ${net.servers[self]}/${bits}`,
    `ListenPort = ${net.port}`,
    `PostUp = wg set %i private-key ${keyPath(name)}`,
  ];
  for (const p of peers.filter((p) => p.server !== self))
    lines.push(
      "",
      "[Peer]",
      `# ${p.server}`,
      `PublicKey = ${p.key}`,
      `AllowedIPs = ${p.ip}/32`,
      `Endpoint = ${ipHost(p.host)}:${net.port}`,
      // Keeps the tunnel open through NAT and stateful firewalls, and makes the first handshake happen at once.
      "PersistentKeepalive = 25",
    );
  return lines.join("\n") + "\n";
}

const ufwOn = `command -v ufw >/dev/null 2>&1 && $SUDO ufw status 2>/dev/null | grep -q "Status: active"`;

/** Installs wireguard-tools if missing, makes the server's key once, and prints its public key. */
export function prepareScript(name: string): string {
  const key = shq(keyPath(name));
  return `${PRELUDE}
[ -d /run/systemd/system ] || { echo "lf network needs systemd: wg-quick@ brings the network up at boot" >&2; exit 1; }
if ! command -v wg-quick >/dev/null 2>&1; then
  pkg_install wireguard-tools || { echo "could not install wireguard-tools: install it by hand, then run this again" >&2; exit 1; }
  record "installed wireguard-tools"
fi
$SUDO install -d -m 700 ${DIR}
if ! $SUDO test -s ${key}; then
  wg genkey | _put ${key} 600
  record ${shq(`network ${name}: made a key`)} '$SUDO rm -f '${shq(key)}
fi
$SUDO cat ${key} | wg pubkey`;
}

/** Writes the server's wg-quick file and brings the network up, or restarts it with the new peers; opens the port in ufw. */
export function upScript(name: string, conf: string, port: number, what: string): string {
  const u = unit(name);
  return `${PRELUDE}
u=$(saved ${shq(confPath(name))}) || exit 1
${writeFileCmd(confPath(name), conf, "600")}
if systemctl is-active --quiet ${u}; then
  record ${shq(`${what}: peers changed`)} "$u; "'$SUDO systemctl restart ${u}'
  $SUDO systemctl restart ${u}
else
  record ${shq(`${what}: up`)} '$SUDO systemctl disable --now ${u} >/dev/null 2>&1 || true; '"$u"
  $SUDO systemctl enable --now ${u} >/dev/null 2>&1 || { $SUDO journalctl -u ${u} -n 5 --no-pager >&2 || true; echo "${iface(name)} did not come up; lf undo takes it back" >&2; exit 1; }
fi
if ${ufwOn}; then ufw_add allow ${port}/udp; fi`;
}

/** Takes the server out: the network down, its file and key gone (backed up: lf undo brings them back), the port closed. */
export function leaveScript(name: string, port: number): string {
  const u = unit(name);
  return `${PRELUDE}
uc=$(saved ${shq(confPath(name))}) || exit 1
uk=$(saved ${shq(keyPath(name))}) || exit 1
$SUDO systemctl disable --now ${u} >/dev/null 2>&1 || true
$SUDO rm -f ${shq(confPath(name))} ${shq(keyPath(name))}
record ${shq(`network ${name}: removed`)} "$uc; $uk; "'$SUDO systemctl enable --now ${u} >/dev/null'
if ${ufwOn} && $SUDO ufw status | grep -q "^${port}/udp "; then
  $SUDO ufw --force delete allow ${port}/udp >/dev/null
  record "ufw delete allow ${port}/udp" '$SUDO ufw allow ${port}/udp >/dev/null'
fi`;
}

/** One server's own public key ("" when the network is down there) and its peers, as `wg show dump` lists them. */
const STATUS = (name: string) => `${PRELUDE}\n$SUDO wg show ${iface(name)} public-key 2>/dev/null || exit 0\n$SUDO wg show ${iface(name)} dump | tail -n +2`;

export interface NetworkPeerView {
  server: string;
  ip: string;
  endpoint: string | null;
  /** The last handshake, ISO time; null: none yet. */
  handshake: string | null;
  rx: number;
  tx: number;
}

export interface NetworkMemberView {
  server: string;
  ip: string;
  /** Whether the interface is up there; null: the server did not answer (`error` says why). */
  up: boolean | null;
  error?: string;
  peers: NetworkPeerView[];
}

export interface NetworkView {
  name: string;
  subnet: string;
  port: number;
  servers: NetworkMemberView[];
}

/** A server's side of the network, from `wg show`: peers are named by the address they are allowed. */
export function parseStatus(net: Network, self: string, out: string): NetworkMemberView {
  const [key, ...rows] = out.trim().split("\n");
  const byIp = new Map(Object.entries(net.servers).map(([s, ip]) => [ip, s]));
  const peers = rows.flatMap((row) => {
    const [, , endpoint, allowed, hs, rx, tx] = row.split("\t");
    const ip = allowed?.split(",")[0].replace(/\/32$/, "") ?? "";
    const server = byIp.get(ip);
    if (!server) return [];
    return [
      {
        server,
        ip,
        endpoint: endpoint === "(none)" ? null : endpoint,
        handshake: Number(hs) ? new Date(Number(hs) * 1000).toISOString() : null,
        rx: Number(rx) || 0,
        tx: Number(tx) || 0,
      },
    ];
  });
  return { server: self, ip: net.servers[self], up: !!key?.trim(), peers };
}

/** The network's state on one server; `login` reads it (root or sudo: wg show needs it). */
export async function memberView(name: string, net: Network, self: string, login: Server): Promise<NetworkMemberView> {
  try {
    const { stdout } = await runScript(login, STATUS(name), { capture: true });
    return parseStatus(net, self, stdout);
  } catch (e: any) {
    return { server: self, ip: net.servers[self], up: null, error: e.message, peers: [] };
  }
}

/** What `lf network <name> --json` prints: each server's side, read in parallel. */
export async function networkView(name: string): Promise<NetworkView> {
  const net = loadConfig().networks?.[name] ?? fail(`no network ${name}: lf network add ${name} <server> <server>…`);
  const servers = await Promise.all(Object.keys(net.servers).map((s) => memberView(name, net, s, resolveServer(s).server)));
  return { name, subnet: net.subnet, port: net.port, servers };
}

export type ServerNetworkView = NetworkMemberView & { name: string; subnet: string; port: number };

/** The networks `self` is in, each with its side of it: the web UI's Settings shows them. */
export async function serverNetworks(self: string, login: Server): Promise<ServerNetworkView[]> {
  const nets = Object.entries(loadConfig().networks ?? {}).filter(([, n]) => n.servers[self]);
  return Promise.all(nets.map(async ([name, n]) => ({ name, subnet: n.subnet, port: n.port, ...(await memberView(name, n, self, login)) })));
}
