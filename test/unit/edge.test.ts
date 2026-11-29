import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { parse } from "yaml";

// An edge server: its file (state + Traefik config), the checks of lf edge add, and the scripts that change it.
const dir = mkdtempSync(join(tmpdir(), "lf-edge-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");

const scripts: string[] = [];
const reply = { stdout: "" };
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  runScript: async (_s: unknown, script: string) => {
    scripts.push(script);
    return { code: 0, stdout: reply.stdout, stderr: "" };
  },
}));
const slept: number[] = [];
vi.mock("node:timers/promises", () => ({ setTimeout: async (ms: number) => void slept.push(ms) }));
const { checkPrivateIp, drained, edgeDrain, edgeFile, edgeLines, edgeState, edgeView, parseEdge, serving, trusts } =
  await import("../../src/core/traefik/edge");
const { edge, edgeAdd } = await import("../../src/cli/commands/edge");
const { CONFIG_PATH } = await import("../../src/core/lib/config");
const { projectEdge } = await import("../../src/core/lib/project");

const parses = (script: string) => execFileSync("bash", ["-n"], { input: script });

const meta = (opts?: object, tls?: "lb"): any => ({
  name: "blog",
  kind: "compose",
  domains: ["blog.test"],
  redirects: ["www.blog.test"],
  current: "1",
  releases: [{ id: "1", at: "", services: [{ name: "web", networks: [], port: 80, ...(tls && { tls }), ...(opts && { opts }) }] }],
});
const state = () =>
  edgeState(meta({ healthcheck: { path: "/up" } }), [
    { name: "a", ip: "10.0.0.2" },
    { name: "b", ip: "10.0.0.3" },
  ]);

beforeEach(() => {
  scripts.length = 0;
  reply.stdout = "";
  writeFileSync(
    CONFIG_PATH,
    JSON.stringify({
      default: "a",
      servers: {
        e: { host: "e.example", privateIp: "10.0.0.1" },
        a: { host: "a.example", privateIp: "10.0.0.2", behind: { ips: ["10.0.0.0/24"] } },
        b: { host: "b.example", privateIp: "10.0.0.3", behind: { ips: ["10.0.1.0/24"] } },
        c: { host: "c.example" },
        p: { host: "p.example", privateIp: "203.0.113.5", behind: { ips: ["10.0.0.1"] } },
      },
    }),
    { mode: 0o600 },
  );
});

describe("edge file", () => {
  test("routes every host to the servers that are on, over their private address", () => {
    const st = state();
    const y = parse(edgeFile(st));
    expect(y.http.routers["edge-blog"]).toEqual({
      rule: "Host(`blog.test`) || Host(`www.blog.test`)",
      entryPoints: ["websecure"],
      service: "edge-blog",
      tls: { certResolver: "le" },
    });
    expect(y.http.services["edge-blog"].loadBalancer).toEqual({
      passHostHeader: true,
      healthCheck: { path: "/up", interval: "5s", hostname: "blog.test" },
      servers: [{ url: "http://10.0.0.2:80" }, { url: "http://10.0.0.3:80" }],
    });
    expect(parseEdge(edgeFile(st))).toEqual(st);
  });

  test("off and draining servers get nothing; a weight other than 1 is written", () => {
    const st = state();
    st.servers[0].weight = 3;
    expect(parse(edgeFile(st)).http.services["edge-blog"].loadBalancer.servers).toEqual([
      { url: "http://10.0.0.2:80", weight: 3 },
      { url: "http://10.0.0.3:80" },
    ]);
    const d = drained(st, "a", true);
    expect(serving(d).map((m) => m.name)).toEqual(["b"]);
    expect(serving(drained(d, "a", false)).map((m) => m.name)).toEqual(["a", "b"]);
    st.servers[1].off = true;
    expect(parse(edgeFile(drained(st, "a", true))).http.services["edge-blog"].loadBalancer.servers).toEqual([]);
  });

  test("sticky: the edge pins a client with its own cookie", () => {
    const named = edgeState(meta({ sticky: "sid" }), [{ name: "a", ip: "fd00::2" }]);
    const lb = parse(edgeFile(named)).http.services["edge-blog"].loadBalancer;
    expect(lb.sticky.cookie).toEqual({ name: "sid-edge", secure: true, httpOnly: true });
    expect(lb.servers).toEqual([{ url: "http://[fd00::2]:80" }]);
    expect(edgeState(meta({ sticky: true }), []).sticky).toBe("lf-blog-edge");
  });

  test("a file landfall did not write has no state", () => {
    expect(parseEdge("")).toBeUndefined();
    expect(parseEdge("http:\n  routers: {}\n")).toBeUndefined();
    expect(parseEdge("# landfall-edge {nope\n")).toBeUndefined();
  });

  test("a new state keeps each server's weight and off; new servers get 1", () => {
    const prev = state();
    prev.servers[0].weight = 2;
    prev.servers[1].off = true;
    const next = edgeState(
      meta(),
      [
        { name: "b", ip: "10.0.0.3" },
        { name: "c", ip: "10.0.0.4" },
        { name: "a", ip: "10.0.0.2" },
      ],
      prev,
    );
    expect(next.servers).toEqual([
      { name: "b", ip: "10.0.0.3", weight: 1, off: true },
      { name: "c", ip: "10.0.0.4", weight: 1 },
      { name: "a", ip: "10.0.0.2", weight: 2 },
    ]);
    expect(next.health).toBeUndefined();
  });

  test("the view marks each server up or down from the edge's Traefik", () => {
    const v = edgeView("e", state(), { "http://10.0.0.2:80": "UP", "http://10.0.0.3:80": "DOWN" });
    expect(v.servers.map((m) => m.healthy)).toEqual([true, false]);
    expect(edgeView("e", state()).servers[0].healthy).toBeUndefined();
  });
});

test("private addresses and the ranges a server trusts", () => {
  expect(checkPrivateIp(" 10.0.0.2 ")).toBe("10.0.0.2");
  expect(checkPrivateIp("none")).toBeUndefined();
  expect(() => checkPrivateIp("10.0.0")).toThrow(/not an IP address/);
  expect(trusts(["10.0.0.0/16"], "10.0.200.1")).toBe(true);
  expect(trusts(["10.0.0.0/24"], "10.0.1.1")).toBe(false);
  expect(trusts(["10.0.0.5"], "10.0.0.5")).toBe(true);
  expect(trusts(["0.0.0.0/0"], "192.168.1.1")).toBe(true);
  expect(trusts(["fd00::/8"], "fd00::2")).toBe(false);
  expect(trusts(["fd00::2"], "fd00::2")).toBe(true);
});

test("the write script parses, refuses a file changed meanwhile, and journals the way back", () => {
  const add = edgeLines("blog", "", state(), "edge blog: add").join("\n");
  parses(add);
  expect(add).toContain(`u=$(saved '/opt/landfall/traefik/dynamic/edge-blog.yml')`);
  expect(add.indexOf("saved")).toBeLessThan(add.indexOf("record 'edge blog: add'"));
  expect(add).toMatch(/the edge of blog changed while this ran/);
  const rm = edgeLines("blog", edgeFile(state()), null, "edge blog: rm").join("\n");
  parses(rm);
  expect(rm).toContain("rm -f '/opt/landfall/traefik/dynamic/edge-blog.yml'");
});

test("a group deploy takes each server out of the edge while it switches, and puts it back", async () => {
  const SEP = "\n--8<--edge--8<--\n";
  const st = state();
  st.servers[1].weight = 2;
  reply.stdout = edgeFile(st) + SEP;
  const d = (await edgeDrain({ host: "e.example" } as any, "blog"))!;
  const written = () => parseEdge(Buffer.from(scripts.at(-1)!.match(/printf %s '([^']+)' \| base64 -d/)![1], "base64").toString())!;
  await d.out("a", meta());
  expect(serving(written()).map((m) => m.name)).toEqual(["b"]);
  expect(slept.at(-1)).toBe(5000);
  await d.back("a", meta({ healthcheck: { path: "/up" } }));
  expect(written().servers).toEqual(st.servers);
  // The last server that serves stays in; nothing changed, nothing written.
  st.servers[1].off = true;
  reply.stdout = edgeFile(st) + SEP;
  scripts.length = 0;
  const one = (await edgeDrain({ host: "e.example" } as any, "blog"))!;
  await one.out("a", meta());
  await one.back("a", meta({ healthcheck: { path: "/up" } }));
  expect(scripts).toHaveLength(1);
  reply.stdout = SEP;
  expect(await edgeDrain({ host: "e.example" } as any, "blog")).toBeUndefined();
});

test("x-landfall.drain: the seconds the edge waits for a server's open requests", async () => {
  const { analyze } = await import("../../src/core/site/analyze");
  const svc = (drain: unknown, port = true) => ({ services: { web: { image: "w", "x-landfall": { ...(port && { port: 80 }), drain } } } });
  expect(analyze(svc(30), "/x").services[0].drain).toBe(30);
  expect(analyze(svc(301), "/x").errors.join()).toMatch(/0 to 300/);
  expect(analyze(svc(30, false), "/x").errors.join()).toMatch(/drain applies to the service that serves the site's domains/);
  // The release the server switches to sets the wait.
  const m = meta();
  m.releases[0].services[0].drain = 0;
  reply.stdout = edgeFile(state()) + "\n--8<--edge--8<--\n";
  await (await edgeDrain({ host: "e.example" } as any, "blog"))!.out("a", m);
  expect(slept.at(-1)).toBe(0);
});

test("a server's overview lists the sites it is the edge of", async () => {
  const { overview } = await import("../../src/core/server/overview");
  reply.stdout = `READY\t1\nEDGE\t${edgeFile(state()).split("\n")[0]}\nEDGE\tnot landfall's\n`;
  const o = await overview({ host: "e.example" });
  parses(scripts[0]);
  expect(scripts[0]).toContain("dynamic/edge-*.yml");
  expect(o.edges).toEqual([state()]);
});

describe("lf edge", () => {
  const SEP = "\n--8<--edge--8<--\n";

  test("on, off and weights; never the last server off without --force", async () => {
    reply.stdout = edgeFile(state()) + SEP;
    await edge.run(["blog", "a=off", "b=3"], { edge: "e" }, []);
    const b64 = scripts[1].match(/printf %s '([^']+)' \| base64 -d/)![1];
    const written = parseEdge(Buffer.from(b64, "base64").toString());
    expect(written?.servers).toEqual([
      { name: "a", ip: "10.0.0.2", weight: 1, off: true },
      { name: "b", ip: "10.0.0.3", weight: 3 },
    ]);
    await expect(edge.run(["blog", "a=off", "b=off"], { edge: "e" }, [])).rejects.toThrow(/--force does it anyway/);
    await expect(edge.run(["blog", "x=on"], { edge: "e" }, [])).rejects.toThrow(/x is not behind the edge/);
    await expect(edge.run(["blog", "a=0"], { edge: "e" }, [])).rejects.toThrow(/weight of a must be a whole number from 1/);
  });

  test("add: needs private addresses, trust and tls: lb", async () => {
    await expect(edgeAdd.run(["e", "blog"], { server: "a,e" }, [])).rejects.toThrow(/e is the edge and one of the servers/);
    await expect(edgeAdd.run(["e", "blog"], { server: "a,c" }, [])).rejects.toThrow(/c has no private address/);
    await expect(edgeAdd.run(["c", "blog"], { server: "a" }, [])).rejects.toThrow(/c has no private address: lf server config c --private-ip/);
    await expect(edgeAdd.run(["e", "blog"], { server: "a,b" }, [])).rejects.toThrow(/lf traefik behind 10.0.0.1 -s b/);
    // A public address: plain HTTP over the internet, refused without --public in a terminal.
    await expect(edgeAdd.run(["e", "blog"], { server: "a,p" }, [])).rejects.toThrow(/p \(203.0.113.5\) cross the internet.*pass --public/);
    await expect(edgeAdd.run(["e", "blog"], { server: "a,p", public: true }, [])).rejects.toThrow(/needs a yes in a terminal/);
    reply.stdout = JSON.stringify(meta());
    await expect(edgeAdd.run(["e", "blog"], { server: "a" }, [])).rejects.toThrow(/set x-landfall.tls: lb/);
  });

  test(".landfall.json's edge: a known server, not one of the group", () => {
    expect(projectEdge({ servers: ["a", "b"], edge: "e" })).toBe("e");
    expect(projectEdge({ servers: ["a"] })).toBeUndefined();
    expect(() => projectEdge({ servers: ["a", "e"], edge: "e" })).toThrow(/is the edge and one of servers/);
    expect(() => projectEdge({ servers: ["a"], edge: "nope" })).toThrow(/not one of your servers/);
  });
});
