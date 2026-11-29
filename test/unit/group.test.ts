import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

const dir = fs.mkdtempSync(join(tmpdir(), "lf-group-"));
const proj = join(dir, "proj");
fs.mkdirSync(proj);
process.env.LANDFALL_CONFIG_DIR = join(dir, "config");
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh");
fs.mkdirSync(process.env.LANDFALL_CONFIG_DIR);

// lf refs reads each environment's site: no server answers here, so none has one yet.
vi.mock("../../src/core/site/site", async (orig) => ({ ...(await orig<object>()), readSite: vi.fn(async () => ({ meta: null })) }));

const { CONFIG_PATH, resolveServer } = await import("../../src/core/lib/config");
const { loadProject, projectFor, projectGroup, registeredServer, soleServer } = await import("../../src/core/lib/project");
const { groupTarget, serverList, serverTarget, siteTarget, siteTargets } = await import("../../src/cli/target");
const { groupViewOf, knownGroups } = await import("../../src/core/views/group");

const servers = {
  a: { host: "a.example" },
  b: { host: "b.example" },
  c: { host: "c.example" },
  t: { host: "t.example", tenant: { uid: 1001, root: "/home/t/landfall", port: 8081 } },
};
const project = (p: object) => fs.writeFileSync(join(proj, ".landfall.json"), JSON.stringify({ name: "blog", domains: ["blog.dev"], ...p }));

beforeEach(() => {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ default: "a", servers }), { mode: 0o600 });
  fs.rmSync(join(proj, ".landfall.json"), { force: true });
  vi.spyOn(process, "cwd").mockReturnValue(proj);
});

describe(".landfall.json's servers", () => {
  test("projectGroup lists the servers, or the one server", () => {
    expect(projectGroup({ servers: ["a", "b"] })).toEqual(["a", "b"]);
    expect(projectGroup({ server: "a" })).toEqual(["a"]);
    expect(projectGroup(undefined)).toEqual([]);
  });

  test("projectGroup refuses both keys, a bad list, unknown and doubled names", () => {
    expect(() => projectGroup({ server: "a", servers: ["a", "b"] })).toThrow(/both server and servers/);
    expect(() => projectGroup({ servers: [] })).toThrow(/list of server names/);
    expect(() => projectGroup({ servers: "a,b" as never })).toThrow(/list of server names/);
    expect(() => projectGroup({ servers: ["a", "x"] })).toThrow(/lf server add x first/);
    expect(() => projectGroup({ servers: ["a", "a"] })).toThrow(/lists a twice/);
  });

  test("soleServer: one server passes, a group asks for -s", () => {
    expect(soleServer({ server: "a" })).toBe("a");
    expect(soleServer({ servers: ["b"] })).toBe("b");
    expect(soleServer(undefined)).toBeUndefined();
    expect(() => soleServer({ servers: ["a", "b"] }, "lf deploy")).toThrow(/runs this site on a, b: lf deploy works on one of them, pick it with -s <server>/);
  });

  test("an environment's server or servers replace the project's", () => {
    const raw = { name: "blog", domains: [], servers: ["a", "b"], environments: { staging: { server: "c" }, prod: { servers: ["b", "c"] }, dev: {} } } as never;
    expect(projectFor(raw, "staging")).toMatchObject({ server: "c", servers: undefined });
    expect(projectFor(raw, "prod")).toMatchObject({ server: undefined, servers: ["b", "c"] });
    expect(projectFor(raw, "dev")).toMatchObject({ servers: ["a", "b"] });
  });

  test("resolveServer takes one server, not a list", () => {
    expect(() => resolveServer("a,b")).toThrow(/one server here, not a list: a,b/);
    expect(resolveServer("b").name).toBe("b");
  });
});

describe("-s a,b and the group of this folder", () => {
  test("serverList splits and trims; refuses an empty, doubled or unregistered name", () => {
    expect(serverList("a, b")).toEqual(["a", "b"]);
    expect(serverList("some-alias")).toEqual(["some-alias"]);
    expect(() => serverList("a,,b")).toThrow(/not a list of servers/);
    expect(() => serverList("a,b,a")).toThrow(/-s lists a twice/);
    expect(() => serverList("a,some-alias")).toThrow(/-s lists some-alias, which is not one of your servers/);
  });

  test("groupTarget: -s a,b, else .landfall.json's servers; one server is no group", () => {
    expect(groupTarget("a,b")?.map((s) => s.name)).toEqual(["a", "b"]);
    expect(groupTarget("a")).toBeUndefined();
    expect(groupTarget(undefined)).toBeUndefined();
    project({ servers: ["b", "c"] });
    expect(groupTarget(undefined)?.map((s) => s.name)).toEqual(["b", "c"]);
  });

  test("groupTarget refuses a tenant login", () => {
    expect(() => groupTarget("a,t")).toThrow("t is a tenant login, which reads one server at a time: -s t");
  });

  test("siteTargets: the site from .landfall.json, every server of its group; -s <one> picks one", () => {
    project({ servers: ["b", "c"] });
    const g = siteTargets(undefined, undefined);
    expect(g).toMatchObject({ site: "blog", group: true });
    expect(g.servers.map((s) => s.name)).toEqual(["b", "c"]);
    const one = siteTargets(undefined, "c");
    expect(one).toMatchObject({ site: "blog", group: false });
    expect(one.servers.map((s) => s.name)).toEqual(["c"]);
  });

  test("siteTargets without a group: the project's server or the default", () => {
    project({ server: "b" });
    expect(siteTargets("x", undefined).servers.map((s) => s.name)).toEqual(["b"]);
    fs.rmSync(join(proj, ".landfall.json"));
    expect(siteTargets("x", undefined).servers.map((s) => s.name)).toEqual(["a"]);
  });

  test("a project server landfall does not know is refused; -s names it on purpose", () => {
    project({ server: "evil.example" });
    expect(() => serverTarget({})).toThrow(/names the server evil\.example, which is not one of your servers.*lf server add evil\.example.*-s evil\.example/);
    expect(() => siteTarget(undefined, undefined)).toThrow(/not one of your servers/);
    expect(() => siteTargets(undefined, undefined)).toThrow(/not one of your servers/);
    expect(serverTarget({ server: "evil.example" })).toMatchObject({ name: "evil.example", server: { host: "evil.example" } });
    expect(registeredServer("b")).toBe("b");
    expect(registeredServer(undefined)).toBeUndefined();
  });

  test("lf server info/upgrade/config/domain: [name] or -s, else the project's server, else the default", async () => {
    const { namedServer } = await import("../../src/cli/commands/server");
    expect(namedServer(undefined, {}).name).toBe("a");
    expect(namedServer("b", {}).name).toBe("b");
    expect(namedServer(undefined, { server: "c" }).name).toBe("c");
    expect(namedServer("c", { server: "c" }).name).toBe("c");
    expect(() => namedServer("b", { server: "c" })).toThrow(/two servers: b and -s c/);
    project({ server: "b" });
    expect(namedServer(undefined, {}).name).toBe("b");
  });

  test("lf history -n takes a whole number, not anything that falls back to 20", async () => {
    const { historyLog } = await import("../../src/cli/commands/history");
    for (const n of ["abc", "0", "2.5"]) await expect(historyLog.run([], { n }, [])).rejects.toThrow(/-n must be a whole number from 1 up/);
  });

  test("knownGroups finds groups in project folders and skips the rest", () => {
    project({ servers: ["a", "b"] });
    const other = fs.mkdtempSync(join(dir, "other-"));
    fs.writeFileSync(join(other, ".landfall.json"), '{"name": "x", "domains": [], "servers": ["a", "nope"]}');
    expect(loadProject(proj)?.servers).toEqual(["a", "b"]);
    expect(knownGroups([proj, other, proj, join(dir, "missing")])).toEqual([{ site: "blog", servers: ["a", "b"], path: proj }]);
  });

  test("knownGroups keeps the edge; a broken edge is left out, the group stays", () => {
    project({ servers: ["a", "b"], edge: "c" });
    expect(knownGroups([proj])).toEqual([{ site: "blog", servers: ["a", "b"], path: proj, edge: "c" }]);
    project({ servers: ["a", "b"], edge: "nope" });
    expect(knownGroups([proj])).toEqual([{ site: "blog", servers: ["a", "b"], path: proj }]);
  });
});

describe("groupViewOf", () => {
  const release = (id: string) => ({ id, at: "", services: [{ name: "web", port: 3000, networks: [] }] });
  const site = (id: string, status = "Up 3 hours", scale?: Record<string, number>) => ({
    meta: { name: "blog", kind: "compose", domains: ["blog.dev"], current: id, releases: [release(id)], createdAt: "", updatedAt: "", scale },
    status,
    domains: ["blog.dev"],
  });
  const ov = (...sites: object[]) => ({ sites }) as never;

  test("ok: every server on the same release, running", () => {
    const v = groupViewOf("blog", [
      { server: "a", overview: ov(site("1")) },
      { server: "b", overview: ov(site("1")) },
    ]);
    expect(v).toMatchObject({ site: "blog", primary: "a", domains: ["blog.dev"], tls: "http", drift: [], health: "ok" });
    expect(v.servers.map((s) => [s.server, s.release, s.reachable])).toEqual([
      ["a", "1", true],
      ["b", "1", true],
    ]);
  });

  test("each server's autoscale rules come along", () => {
    const rule = { web: { min: 2, max: 6, cpu: 70 } };
    const auto = { ...site("1"), meta: { ...site("1").meta, autoscale: rule } };
    const v = groupViewOf("blog", [
      { server: "a", overview: ov(auto) },
      { server: "b", overview: ov(site("1")) },
    ]);
    expect(v.servers.map((s) => s.autoscale)).toEqual([rule, undefined]);
  });

  test("a pinned service is listed under its server only", () => {
    const db = { name: "db", networks: [], pin: { server: "a", expose: [5432] } };
    const pinned = (id: string) => ({ ...site(id), meta: { ...site(id).meta, releases: [{ ...release(id), services: [...release(id).services, db] }] } });
    const v = groupViewOf("blog", [
      { server: "a", overview: ov(pinned("1")) },
      { server: "b", overview: ov(pinned("1")) },
    ]);
    expect(v.servers.map((s) => s.pinned)).toEqual([["db"], []]);
  });

  test("drift: another release, another scale, no site", () => {
    const v = groupViewOf("blog", [
      { server: "a", overview: ov(site("2")) },
      { server: "b", overview: ov(site("1", "Up 1 hour", { web: 3 })) },
      { server: "c", overview: ov() },
    ]);
    expect(v.drift).toEqual([
      { kind: "release", server: "b", detail: "release 1, a runs 2" },
      { kind: "scale", server: "b", detail: "web=3, a runs web=1" },
      { kind: "missing", server: "c", detail: "blog is not on c" },
    ]);
    expect(v.health).toBe("drift");
  });

  test("drift: another .env; one the login cannot read is not compared", () => {
    const ov2 = (env?: string) => ({ sites: [site("1")], env }) as never;
    const v = groupViewOf("blog", [
      { server: "a", overview: ov2("aaaa") },
      { server: "b", overview: ov2("bbbb") },
      { server: "c", overview: ov2("none") },
      { server: "d", overview: ov2() },
      { server: "e", overview: ov2("aaaa") },
    ]);
    expect(v.drift).toEqual([
      { kind: "env", server: "b", detail: ".env differs from a's" },
      { kind: "env", server: "c", detail: "no .env, a has one" },
    ]);
  });

  test("down: a server is unreachable or the site does not run", () => {
    const off = groupViewOf("blog", [
      { server: "a", overview: ov(site("1")) },
      { server: "b", error: "b did not answer within 15s" },
    ]);
    expect(off.health).toBe("down");
    expect(off.servers[1]).toMatchObject({ reachable: false, state: "unreachable", error: "b did not answer within 15s" });
    const stopped = groupViewOf("blog", [
      { server: "a", overview: ov(site("1")) },
      { server: "b", overview: ov(site("1", "not running")) },
    ]);
    expect(stopped.health).toBe("down");
  });

  test("outside: a server that left the group and still runs the site; one without it is not shown", () => {
    const v = groupViewOf(
      "blog",
      [
        { server: "a", overview: ov(site("2")) },
        { server: "b", overview: ov(site("2")) },
      ],
      "http",
      [{ server: "c", overview: ov(site("1")) }, { server: "d", overview: ov() }, { server: "e" }],
    );
    expect(v.servers.map((s) => [s.server, !!s.outside])).toEqual([
      ["a", false],
      ["b", false],
      ["c", true],
    ]);
    expect(v.drift).toEqual([
      { kind: "outside", server: "c", detail: "blog runs on c, which is not in the group: lf sites rm blog -s c, or add it to servers" },
    ]);
    expect(v.health).toBe("drift");
  });

  test("edge: tls edge, and drift for a server the edge does not know or one it knows outside the group", () => {
    const m = (name: string) => ({ name, ip: `10.0.0.${name === "a" ? 2 : 3}`, weight: 1 });
    const view = { site: "blog", edge: "e", hosts: ["blog.dev"], servers: [m("a"), m("c")], healthcheck: null, sticky: null };
    const v = groupViewOf(
      "blog",
      [
        { server: "a", overview: ov(site("1")) },
        { server: "b", overview: ov(site("1")) },
      ],
      "lb",
      [],
      { server: "e", view },
    );
    expect(v.tls).toBe("edge");
    expect(v.edge?.view?.servers.map((s) => s.name)).toEqual(["a", "c"]);
    expect(v.drift.map((d) => [d.kind, d.server])).toEqual([
      ["edge", "b"],
      ["edge", "c"],
    ]);
    const unread = groupViewOf("blog", [{ server: "a", overview: ov(site("1")) }], "lb", [], { server: "e", error: "no edge for blog" });
    expect([unread.tls, unread.drift]).toEqual(["lb", []]);
  });
});

describe("lf refs on a group", () => {
  test("reads the primary's release and lists the servers", async () => {
    project({ servers: ["b", "a"] });
    const { refsView } = await import("../../src/core/views/views");
    const { envs } = await refsView(proj);
    expect(envs[0]).toMatchObject({ site: "blog", server: "b", servers: ["b", "a"], running: null });
  });

  test("one server lists no servers", async () => {
    project({ server: "a" });
    const { refsView } = await import("../../src/core/views/views");
    const { envs } = await refsView(proj);
    expect(envs[0].server).toBe("a");
    expect(envs[0].servers).toBeUndefined();
  });
});

describe("a change on a group", () => {
  test("askOnce asks before the first server, and every server gets the answer", async () => {
    project({ servers: ["a", "b"] });
    const { runOnGroup } = await import("../../src/cli/group");
    const asked = vi.fn(async (_: string[], o: Record<string, any>) => void (o.password = "pw"));
    const ran: [string, string][] = [];
    const cmd = {
      name: "t",
      summary: "",
      group: "each" as const,
      askOnce: asked,
      run: async (_: string[], o: Record<string, any>) => void ran.push([o.server, o.password]),
    };
    await runOnGroup(cmd as never, ["blog"], {}, []);
    expect(asked).toHaveBeenCalledTimes(1);
    expect(ran).toEqual([
      ["a", "pw"],
      ["b", "pw"],
    ]);
  });
});
