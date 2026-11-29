import { defineCommand } from "../cmd";
import { checkInt, loadConfig, patchServer, resolveServer, updateConfig, type Network, type Server } from "../../core/lib/config";
import { ago } from "../../core/lib/ago";
import { bytes } from "../../core/lib/format";
import { c, confirmRemoval, fail, info, ok, printJson, step, table } from "../../core/lib/term";
import {
  checkNetworkName,
  checkSubnet,
  iface,
  leaveScript,
  networkConf,
  networkView,
  newNetwork,
  nextAddress,
  prepareScript,
  upScript,
  type Peer,
} from "../../core/server/network";
import { adminLogin } from "../../core/ssh/privilege";
import { effectiveSsh } from "../../core/ssh/sshconfig";
import { runScript } from "../../core/ssh/ssh";

const named = (name: string) => loadConfig().networks?.[name] ?? fail(`no network ${name}: lf network add ${name} <server> <server>…`);

/** A root login for each server, one after the other: each may ask for a sudo password. */
async function logins(names: string[], what: string) {
  const out: Record<string, Server> = {};
  for (const n of names) out[n] = await adminLogin(resolveServer(n).server, what);
  return out;
}

/** Each server's public key (made on the server the first time), with its address and the host the others reach it at. */
async function peers(name: string, net: Network, login: Record<string, Server>): Promise<Peer[]> {
  return Promise.all(
    Object.keys(login).map(async (s) => {
      const { stdout } = await runScript(login[s], prepareScript(name), { capture: true });
      const key = stdout.trim().split("\n").pop() ?? "";
      if (!/^[A-Za-z0-9+/]{43}=$/.test(key)) fail(`${s} gave no WireGuard public key: ${key || "(nothing)"}`);
      return { server: s, ip: net.servers[s], key, host: effectiveSsh(resolveServer(s).server).hostname };
    }),
  );
}

/** Writes each server's file with every other server as a peer, and brings the network up there or restarts it. */
async function apply(name: string, net: Network, login: Record<string, Server>) {
  const all = await peers(name, net, login);
  await Promise.all(
    all.map((p) => runScript(login[p.server], upScript(name, networkConf(name, net, p.server, all), net.port, `network ${name} on ${p.server}`))),
  );
}

export const network = defineCommand({
  name: "network",
  args: "[name]",
  summary: `List the private networks between your servers, or show one: each server's address and its peers.

A peer's handshake says when the two servers last talked: none, or older than a few minutes,
means its packets do not arrive (a firewall in front, or the server is down).`,
  options: { json: { type: "boolean", desc: "machine-readable output" } },
  async run([name], o) {
    if (!name) {
      const nets = Object.entries(loadConfig().networks ?? {}).map(([name, n]) => ({ name, ...n }));
      if (o.json) return void printJson(nets);
      if (!nets.length) return void info(`no networks yet: ${c.bold("lf network add <name> <server> <server>…")}`);
      table([["NAME", "RANGE", "PORT", "SERVERS"], ...nets.map((n) => [n.name, n.subnet, `${n.port}/udp`, Object.keys(n.servers).join(", ")])]);
      return;
    }
    checkNetworkName(name);
    const v = await networkView(name);
    if (o.json) return void printJson(v);
    const rows = [["SERVER", "ADDRESS", "STATE", "PEER", "HANDSHAKE", "RX", "TX"]];
    for (const m of v.servers) {
      const state = m.up === null ? c.red(`unreachable: ${m.error}`) : m.up ? c.green("up") : c.red("down");
      if (!m.peers.length) rows.push([m.server, m.ip, state, "", "", "", ""]);
      m.peers.forEach((p, i) =>
        rows.push([i ? "" : m.server, i ? "" : m.ip, i ? "" : state, p.server, p.handshake ? ago(p.handshake) : c.yellow("never"), bytes(p.rx), bytes(p.tx)]),
      );
    }
    table(rows);
    info(c.dim(`${v.subnet}, UDP port ${v.port}, interface ${iface(name)}`));
  },
});

export const networkAdd = defineCommand({
  name: "network add",
  args: "<name> <server...>",
  summary: `Join servers in a private WireGuard network, or add servers to one.

Each server gets an address in the network's range and talks to the others over UDP, encrypted.
Its private key is made on the server and never leaves it. A server without a private address
gets this one: an edge (lf edge) and pinned services use it.
Open the UDP port in a cloud firewall in front of the servers; landfall opens it in ufw.
Needs systemd; installs wireguard-tools. lf undo takes it back on the servers. Run lf network add
on an existing network with nothing new to write it to all its servers again.`,
  options: {
    subnet: { type: "string", desc: "the network's IPv4 range (default: 10.77.0.0/24, else the next free one)" },
    port: { type: "string", desc: "the UDP port (default: 51820, else the next free one)" },
  },
  async run([name, ...servers], o) {
    if (!name || !servers.length) fail("usage: lf network add <name> <server> <server>…");
    checkNetworkName(name);
    const nets = loadConfig().networks ?? {};
    const old = nets[name];
    if (old && (o.subnet || o.port)) fail(`network ${name} exists: its range and port stay (${old.subnet}, ${old.port}/udp)`);
    const { [name]: _, ...others } = nets;
    const net: Network = old
      ? structuredClone(old)
      : newNetwork(others, o.subnet && checkSubnet(o.subnet), o.port ? checkInt(o.port, "--port", 1, 65535) : undefined);
    const added = [...new Set(servers)].filter((s) => !net.servers[s]);
    for (const s of added) net.servers[s] = nextAddress(net);
    const all = Object.keys(net.servers);
    if (all.length < 2) fail(`a network needs two servers at least: lf network add ${name} ${all[0]} <server>`);
    const login = await logins(all, `lf network add ${name}`);
    // Nothing new: write it again, which brings back a network lf undo or a reinstall took off a server.
    step(
      added.length
        ? `network ${name}: ${added.map((s) => `${s} ${net.servers[s]}`).join(", ")}`
        : `network ${name}: writing it again on ${all.join(", ")} (restarts WireGuard there)`,
    );
    await apply(name, net, login);
    await updateConfig((cfg) => void ((cfg.networks ??= {})[name] = net));
    ok(`network ${c.bold(name)}: ${all.map((s) => `${s} ${net.servers[s]}`).join(", ")}`);
    for (const s of added) await rememberIp(s, net.servers[s]);
  },
});

/** The server's private address becomes its network address, unless it already has one. */
async function rememberIp(name: string, ip: string) {
  const before = loadConfig().servers[name];
  if (before?.privateIp) {
    if (before.privateIp !== ip)
      info(c.dim(`${name} keeps its private address ${before.privateIp}; lf server config ${name} --private-ip ${ip} uses the network`));
    return;
  }
  if (!before) return void info(c.dim(`${name} is not registered: lf server add ${name}, then lf server config ${name} --private-ip ${ip}`));
  await updateConfig((cfg) => void patchServer(cfg, name, before, { ...before, privateIp: ip }));
}

export const networkRemove = defineCommand({
  name: "network rm",
  args: "<name> [server...]",
  summary: `Take servers out of a private network, or remove the whole network.

A server that leaves loses its interface, its file and its key; the others drop it as a peer.
A network of one server is none: the last one leaves too. lf undo brings them back.`,
  async run([name, ...servers]) {
    if (!name) fail("usage: lf network rm <name> [server…]");
    checkNetworkName(name);
    const net = structuredClone(named(name));
    for (const s of servers) if (!net.servers[s]) fail(`${s} is not in network ${name} (${Object.keys(net.servers).join(", ")})`);
    let leaving = servers.length ? servers : Object.keys(net.servers);
    const staying = Object.keys(net.servers).filter((s) => !leaving.includes(s));
    if (staying.length === 1) leaving = [...leaving, ...staying.splice(0)];
    await confirmRemoval(staying.length ? `Take ${leaving.join(", ")} out of network ${name}?` : `Remove network ${name} from ${leaving.join(", ")}?`);
    const ips = Object.fromEntries(leaving.map((s) => [s, net.servers[s]]));
    for (const s of leaving) delete net.servers[s];
    const login = await logins([...leaving, ...staying], `lf network rm ${name}`);
    await Promise.all(leaving.map((s) => runScript(login[s], leaveScript(name, net.port))));
    if (staying.length) await apply(name, net, Object.fromEntries(staying.map((s) => [s, login[s]])));
    await updateConfig((cfg) => {
      if (staying.length) (cfg.networks ??= {})[name] = net;
      else delete cfg.networks?.[name];
      // The servers that left forget the network's address: an edge must not send requests there.
      for (const [s, ip] of Object.entries(ips)) if (cfg.servers[s]?.privateIp === ip) delete cfg.servers[s].privateIp;
    });
    ok(staying.length ? `${leaving.join(", ")} left network ${c.bold(name)}` : `network ${c.bold(name)} removed`);
  },
});
