import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { parse } from "yaml";

// A service pinned to one server of a group (x-landfall.server): how compose.yaml says it, and each server's override.
const dir = mkdtempSync(join(tmpdir(), "lf-pin-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");

const { analyze } = await import("../../src/core/site/analyze");
const { overrideYaml } = await import("../../src/core/site/override");
const { groupVolumes } = await import("../../src/core/site/compose-config");
const { autoscaleBlocker } = await import("../../src/core/site/autoscale");
const { movedPins, pinGroup } = await import("../../src/cli/commands/deploy/group");

const DIR = "/opt/landfall/sites/shop/releases/1";
const config = (x: object, more: object = {}) => ({
  name: "shop",
  services: {
    web: { image: "w", networks: { default: null }, "x-landfall": { port: 3000 } },
    db: { image: "postgres", networks: { default: null }, volumes: [{ type: "volume", source: "pg", target: "/data" }], "x-landfall": x, ...more },
    worker: { image: "w", networks: { other: null } },
  },
  volumes: { pg: {} },
});

describe("x-landfall.server", () => {
  test("pins a service with the ports the others reach it on; expose: is the default", () => {
    const a = analyze(config({ server: "primary", expose: [5432] }), DIR);
    expect(a.errors).toEqual([]);
    expect(a.services.find((s) => s.name === "db")?.pin).toEqual({ server: "primary", expose: [5432] });
    // A lone expose: is not the port Traefik routes to when the service is pinned.
    const b = analyze(config({ server: "vps1" }, { expose: ["5432/tcp"] }), DIR);
    expect(b.errors).toEqual([]);
    expect(b.services.find((s) => s.name === "db")).toMatchObject({ pin: { server: "vps1", expose: [5432] } });
    expect(b.services.find((s) => s.name === "db")?.port).toBeUndefined();
  });

  test("refuses no ports, a routed or scaled pin, a tenant, and expose without server", () => {
    const errs = (x: object, more?: object, tenant?: boolean) => analyze(config(x, more), DIR, undefined, { tenant }).errors.join("\n");
    expect(errs({ server: "primary" })).toMatch(/needs the ports the other servers reach it on/);
    expect(errs({ server: "primary", port: 5432 })).toMatch(/pinned to one server cannot be routed/);
    expect(errs({ server: "primary", expose: [5432] }, { deploy: { replicas: 2 } })).toMatch(/runs once, not 2 times/);
    expect(errs({ server: "primary", expose: [5432] }, {}, true)).toMatch(/a tenant deploys to one server/);
    expect(errs({ expose: [5432] })).toMatch(/x-landfall.expose is for a service pinned/);
    expect(errs({ server: "primary", expose: ["nope"] })).toMatch(/needs the ports/);
  });
});

describe("each server's override", () => {
  const meta = (self?: string): any => {
    const a = analyze(config({ server: "primary", expose: [5432] }), DIR);
    for (const s of a.services) if (s.pin) s.pin.server = "a";
    return {
      name: "shop",
      kind: "compose",
      domains: ["shop.test"],
      current: "1",
      releases: [{ id: "1", at: "", services: a.services }],
      group: pinGroup({ servers: ["a", "b"] }, self ?? "", self ? { a: "10.0.0.2" } : undefined),
    };
  };
  const yaml = (m: any) => parse(overrideYaml(m, m.releases[0])).services;

  test("the pinned server publishes it on its private address; the others run none and reach it there", () => {
    expect(yaml(meta("a")).db.ports).toEqual(["10.0.0.2:5432:5432"]);
    expect(yaml(meta("a")).web.extra_hosts).toBeUndefined();
    const b = yaml(meta("b"));
    expect(b.db.deploy).toEqual({ replicas: 0 });
    expect(b.db.ports).toBeUndefined();
    expect(b.web.extra_hosts).toEqual(["db:10.0.0.2"]);
    // Not on db's network: no name for it.
    expect(b.worker?.extra_hosts).toBeUndefined();
  });

  test("lf scale on a server it does not run on stays 0; outside a group it runs like any service", () => {
    const m = meta("b");
    m.scale = { db: 1 };
    expect(yaml(m).db.deploy).toEqual({ replicas: 0 });
    const alone = yaml(meta());
    expect(alone.db.ports ?? alone.db.deploy).toBeUndefined();
    expect(alone.web.extra_hosts).toBeUndefined();
  });

  test("an IPv6 address is bracketed in ports, not in extra_hosts", () => {
    const m = meta("a");
    m.group.ips = { a: "fd00::2" };
    expect(yaml(m).db.ports).toEqual(["[fd00::2]:5432:5432"]);
    m.group.self = "b";
    expect(yaml(m).web.extra_hosts).toEqual(["db:fd00::2"]);
  });

  test("a pinned service keeps its data on its server: no group volume refusal, no autoscale", () => {
    const c = config({ server: "primary", expose: [5432] });
    expect(groupVolumes(c, DIR)).toEqual(["db keeps data in the volume pg"]);
    expect(groupVolumes(c, DIR, ["db"])).toEqual([]);
    expect(autoscaleBlocker(meta("a"), "db", { min: 1, max: 3, cpu: 70 })).toMatch(/pinned to a, so it runs only once/);
  });

  test("a pin that ran on another server than the new primary is found on any server's site.json", () => {
    const ran = (on: string) =>
      ({ current: "1", releases: [{ id: "1", at: "", services: [{ name: "db", networks: [], pin: { server: on, expose: [1] } }] }] }) as never;
    expect(movedPins([{ name: "db" }], [undefined, ran("a")], "b")).toEqual([{ name: "db", was: "a" }]);
    expect(movedPins([{ name: "db" }], [ran("b"), ran("b")], "b")).toEqual([]);
    expect(movedPins([{ name: "db" }], [undefined], "b")).toEqual([]);
  });

  test("site.json keeps self and the pins' addresses only while the release has pins", () => {
    expect(pinGroup({ servers: ["a", "b"], self: "a", ips: { a: "x" } }, "a", undefined)).toEqual({ servers: ["a", "b"] });
    expect(pinGroup(undefined, "a", { a: "x" })).toBeUndefined();
  });
});
