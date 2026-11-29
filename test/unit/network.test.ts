import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

// lf network: a private WireGuard network between servers. The keys stay on the servers.
const dir = mkdtempSync(join(tmpdir(), "lf-network-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");
writeFileSync(join(dir, "ssh_config"), "");

const scripts: { host: string; script: string }[] = [];
const KEY = (host: string) => `${host.padEnd(43, "A").slice(0, 43)}=`;
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<object>()),
  runScript: vi.fn(async (s: { host: string }, script: string) => {
    scripts.push({ host: s.host, script });
    return { stdout: script.includes("wg pubkey") ? `installed\n${KEY(s.host)}\n` : "", stderr: "", code: 0 };
  }),
}));
vi.mock("../../src/core/ssh/privilege", async (orig) => ({ ...(await orig<object>()), adminLogin: vi.fn(async (s: unknown) => s) }));

const { checkSubnet, newNetwork, nextAddress, networkConf, parseStatus, prepareScript, upScript, leaveScript, checkNetworkName } =
  await import("../../src/core/server/network");
const { networkAdd, networkRemove } = await import("../../src/cli/commands/network");
const { setAssumeYes } = await import("../../src/core/lib/term");

const parses = (script: string) => execFileSync("bash", ["-n"], { input: script });
const config = () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
const save = (cfg: object) => writeFileSync(join(dir, "config.json"), JSON.stringify(cfg));

describe("ranges and addresses", () => {
  test("a range is normalized to its first address; names fit an interface", () => {
    expect(checkSubnet("10.1.2.3/24")).toBe("10.1.2.0/24");
    expect(() => checkSubnet("10.0.0.0/8")).toThrow(/from \/16 to \/29/);
    expect(() => checkSubnet("fd00::/64")).toThrow(/IPv4/);
    expect(() => checkNetworkName("much-too-long-name")).toThrow(/at most 12/);
  });

  test("a new network takes the next free range and port; a clash is refused", () => {
    const one = newNetwork({});
    expect(one).toEqual({ subnet: "10.77.0.0/24", port: 51820, servers: {} });
    expect(newNetwork({ a: one })).toMatchObject({ subnet: "10.78.0.0/24", port: 51821 });
    expect(() => newNetwork({ a: one }, "10.77.0.128/25")).toThrow(/overlaps 10.77.0.0\/24/);
    expect(() => newNetwork({ a: one }, undefined, 51820)).toThrow(/already listens on port 51820/);
  });

  test("the lowest free address, never the range's first or last", () => {
    const net = { subnet: "10.0.0.0/30", port: 1, servers: { a: "10.0.0.1" } };
    expect(nextAddress(net)).toBe("10.0.0.2");
    expect(() => nextAddress({ ...net, servers: { a: "10.0.0.1", b: "10.0.0.2" } })).toThrow(/no address left/);
  });
});

describe("each server's side", () => {
  const net = { subnet: "10.77.0.0/24", port: 51820, servers: { a: "10.77.0.1", b: "10.77.0.2" } };
  const peers = [
    { server: "a", ip: "10.77.0.1", key: KEY("a"), host: "203.0.113.1" },
    { server: "b", ip: "10.77.0.2", key: KEY("b"), host: "2001:db8::2" },
  ];

  test("the file names the key file, not the key, and lists the others as peers", () => {
    const conf = networkConf("lan", net, "a", peers);
    expect(conf).toContain("Address = 10.77.0.1/24");
    expect(conf).toContain("PostUp = wg set %i private-key /etc/wireguard/lf-lan.key");
    expect(conf).not.toContain("PrivateKey");
    expect(conf).toContain(`PublicKey = ${KEY("b")}`);
    expect(conf).toContain("Endpoint = [2001:db8::2]:51820");
    expect(conf).not.toContain(KEY("a"));
  });

  test("the scripts parse and journal their undo", () => {
    for (const s of [prepareScript("lan"), upScript("lan", "x", 51820, "network lan on a"), leaveScript("lan", 51820)]) parses(s);
    expect(prepareScript("lan")).toMatch(/pkg_install wireguard-tools[\s\S]*record "installed wireguard-tools"[\s\S]*wg genkey/);
    expect(upScript("lan", "x", 51820, "w")).toMatch(/saved[\s\S]*systemctl enable --now wg-quick@lf-lan[\s\S]*ufw_add allow 51820\/udp/);
    expect(leaveScript("lan", 51820)).toMatch(/saved '\/etc\/wireguard\/lf-lan.key'[\s\S]*record 'network lan: removed'/);
  });

  test("wg show names each peer by its address, with its last handshake", () => {
    const out = `${KEY("a")}\n${KEY("b")}\t(none)\t[2001:db8::2]:51820\t10.77.0.2/32\t1700000000\t10\t20\t25\n${KEY("x")}\t(none)\t(none)\t10.9.9.9/32\t0\t0\t0\t25`;
    expect(parseStatus(net, "a", out)).toEqual({
      server: "a",
      ip: "10.77.0.1",
      up: true,
      peers: [{ server: "b", ip: "10.77.0.2", endpoint: "[2001:db8::2]:51820", handshake: new Date(1700000000000).toISOString(), rx: 10, tx: 20 }],
    });
    expect(parseStatus(net, "a", "").up).toBe(false);
  });
});

describe("lf network add / rm", () => {
  beforeEach(() => {
    scripts.length = 0;
    setAssumeYes(true);
  });

  test("add makes keys everywhere, then writes each server's peers; the address becomes the private one", async () => {
    save({ servers: { a: { host: "a" }, b: { host: "b", privateIp: "192.168.1.2" } } });
    await networkAdd.run(["lan", "a", "b"], {} as any, []);
    expect(config().networks.lan).toEqual({ subnet: "10.77.0.0/24", port: 51820, servers: { a: "10.77.0.1", b: "10.77.0.2" } });
    expect(config().servers.a.privateIp).toBe("10.77.0.1");
    expect(config().servers.b.privateIp).toBe("192.168.1.2");
    const up = scripts.filter((s) => s.script.includes("wg-quick@lf-lan") && s.script.includes("_put"));
    expect(up.map((s) => s.host).sort()).toEqual(["a", "b"]);
    for (const s of scripts) parses(s.script);
  });

  test("add with no new server writes the network to all its servers again", async () => {
    scripts.length = 0;
    await networkAdd.run(["lan", "a"], {} as any, []);
    expect(config().networks.lan.servers).toEqual({ a: "10.77.0.1", b: "10.77.0.2" });
    const up = scripts.filter((s) => s.script.includes("wg-quick@lf-lan") && s.script.includes("_put"));
    expect(up.map((s) => s.host).sort()).toEqual(["a", "b"]);
  });

  test("rm of one of two takes both out and forgets the network's addresses", async () => {
    await networkRemove.run(["lan", "b"], {} as any, []);
    expect(config().networks.lan).toBeUndefined();
    expect(config().servers.a.privateIp).toBeUndefined();
    expect(
      scripts
        .filter((s) => s.script.includes("network lan: removed"))
        .map((s) => s.host)
        .sort(),
    ).toEqual(["a", "b"]);
  });
});
