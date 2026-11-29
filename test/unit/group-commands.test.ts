import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

// A site command on a group: run on each server in turn, revert on failure, refuse or pick the primary; lf sync's plan.
const dir = mkdtempSync(join(tmpdir(), "lf-group-commands-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");

const undone: string[] = [];
vi.mock("../../src/core/ssh/journal", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/journal")>()),
  undoRun: async (s: { host: string }) => {
    undone.push(s.host);
    return 1;
  },
}));
const { runOnGroup } = await import("../../src/cli/group");
const { defineCommand, serverOpt } = await import("../../src/cli/cmd");
const { CONFIG_PATH } = await import("../../src/core/lib/config");
const { CliError } = await import("../../src/core/lib/term");
const { aheadOfPrimary, syncPlan, synced } = await import("../../src/cli/commands/sync");
const { latestGroupRun } = await import("../../src/cli/commands/history");
const { ciServers } = await import("../../src/core/deploy/ci");
const { groupMeta, partOfGroup } = await import("../../src/cli/commands/deploy/group");
const { commands } = await import("../../src/cli/registry");
const { autoscaleGroupRows, scale } = await import("../../src/cli/commands/scale");

const a = { host: "a.example", user: "root" };
const b = { host: "b.example", user: "root" };
const c = { host: "c.example", user: "root" };

beforeEach(() => {
  writeFileSync(CONFIG_PATH, JSON.stringify({ default: "a", servers: { a, b, c } }), { mode: 0o600 });
  undone.length = 0;
});

/** A command that notes the server it ran on, and fails on `failOn`. */
const fake = (group: any, failOn?: string, reads = false) => {
  const ran: string[] = [];
  const cmd = defineCommand({
    name: "fake",
    summary: "",
    group,
    reads: () => reads,
    options: { server: serverOpt, json: { type: "boolean", desc: "" } },
    async run(_pos, o) {
      ran.push(o.server);
      if (o.server === failOn) throw new CliError("boom");
    },
  });
  return { cmd, ran };
};

describe("runOnGroup", () => {
  test("every command that runs on a group takes -s: runOnGroup hands each server to it that way", () => {
    const missing = commands.filter((c) => c.group && !("server" in (c.options ?? {}))).map((c) => c.name);
    expect(missing).toEqual([]);
  });

  test("runs on each server of -s a,b,c in order", async () => {
    const { cmd, ran } = fake("all");
    await runOnGroup(cmd, ["blog"], { server: "a,b,c" }, []);
    expect(ran).toEqual(["a", "b", "c"]);
  });

  test("one server: runs as it is; a change asks site.json for a group the project does not name", async () => {
    const { groupHint } = await import("../../src/core/site/site");
    const hint: boolean[] = [];
    const run = async (reads: boolean) => {
      const { cmd, ran } = fake("all", undefined, reads);
      const inner = cmd.run;
      cmd.run = (p, o, r) => (hint.push(groupHint.on), inner(p, o, r));
      await runOnGroup(cmd, ["blog"], { server: "b" }, []);
      expect(ran).toEqual(["b"]);
    };
    await run(false);
    await run(true);
    // On during a change, off during a read, and off again once the command is done.
    expect(hint).toEqual([true, false]);
    expect(groupHint.on).toBe(false);
  });

  test("all: a failure reverts the run on the servers before it and the failed one, newest first", async () => {
    const { cmd, ran } = fake("all", "b");
    await expect(runOnGroup(cmd, ["blog"], { server: "a,b,c" }, [])).rejects.toThrow(/b: boom\nReverted on b, a\. Not tried: c\./);
    expect(ran).toEqual(["a", "b"]);
    expect(undone).toEqual(["b.example", "a.example"]);
  });

  test("each: a failure stops, nothing is reverted", async () => {
    const { cmd } = fake("each", "b");
    await expect(runOnGroup(cmd, ["blog"], { server: "a,b,c" }, [])).rejects.toThrow(/b: boom\nDone on a\. Not tried: c\./);
    expect(undone).toEqual([]);
  });

  test("a removal: each server runs up to its question, one question for all, then each runs past it", async () => {
    const { setAssumeYes } = await import("../../src/core/lib/term");
    const { removal } = await import("../../src/cli/cmd");
    const ran: string[] = [];
    const removed: string[] = [];
    let broken = "";
    const cmd = defineCommand({
      name: "fake rm",
      summary: "",
      group: "each",
      asksRemoval: true,
      options: { server: serverOpt },
      async run(_pos, o) {
        ran.push(o.server);
        if (o.server === "c") return; // nothing to remove there
        if (o.server === broken) throw new CliError("no blog on b");
        if (await removal(o, { server: o.server, question: (on) => `Delete blog from ${on}?`, typed: "blog" })) return;
        removed.push(o.server);
      },
    });
    // One question naming the servers with something to remove; no terminal and no -y: it fails before any changes.
    await expect(runOnGroup(cmd, ["blog"], { server: "a,b,c" }, [])).rejects.toThrow("Delete blog from a, b? Pass -y");
    // A server that cannot fails before any server changes.
    broken = "b";
    await expect(runOnGroup(cmd, ["blog"], { server: "a,b" }, [])).rejects.toThrow("no blog on b");
    broken = "";
    expect(removed).toEqual([]);
    ran.length = 0;
    setAssumeYes(true);
    try {
      await runOnGroup(cmd, ["blog"], { server: "a,b,c" }, []);
    } finally {
      setAssumeYes(false);
    }
    expect(ran).toEqual(["a", "b", "c", "a", "b"]);
    expect(removed).toEqual(["a", "b"]);
  });

  test("every command that takes -s decides what a group does: a group mode, its own group handling, or one server", () => {
    // These read .landfall.json's servers or -s a,b themselves.
    const own = ["check", "deploy", "edge add", "history", "logs", "sites info", "sync", "undo"];
    // Server administration: one server at a time (-s <server>); in a group's folder they ask which one.
    const one = [
      "firewall allow",
      "firewall deny",
      "firewall disable",
      "firewall enable",
      "firewall rm",
      "firewall status",
      "firewall update",
      "git key",
      "harden",
      "hostname",
      "keys",
      "keys add",
      "keys rm",
      "log-limit",
      "prune",
      "reboot",
      "redirect add",
      "redirect rm",
      "redirects",
      "registries",
      "registry login",
      "registry logout",
      "scan",
      "security",
      "server config",
      "server domain",
      "server info",
      "server upgrade",
      "services",
      "services logs",
      "services restart",
      "services start",
      "services stop",
      "swap",
      "system",
      "tenant add",
      "tenant domains",
      "tenant invite",
      "tenant limits",
      "tenant ls",
      "tenant off",
      "tenant restore",
      "tenant rights",
      "tenant rm",
      "tenant start",
      "tenant stop",
      "timezone",
      "traefik access-log",
      "traefik behind",
      "traefik dashboard",
      "traefik dns",
      "traefik logs",
      "traefik restart",
      "traefik rm",
      "traefik setup",
      "traefik status",
      "traefik strict-tls",
      "traefik use",
      "update",
      "updates",
      "users",
      "users add",
      "users passwd",
      "users rm",
      "users sudo",
    ];
    const undecided = commands.filter((c) => "server" in (c.options ?? {}) && !c.group).map((c) => c.name);
    expect(undecided.sort()).toEqual([...own, ...one].sort());
  });

  test("server-wide reads show a block per server of a group; stats --watch and --json read the primary", () => {
    const byName = (n: string) => commands.find((c) => c.name === n)!;
    for (const n of ["stats", "disk", "traffic", "certs", "sites list"]) expect([n, byName(n).group]).toEqual([n, "read"]);
    expect(byName("stats").primaryWhen?.([], { watch: true })).toBe(true);
  });

  test("read: reads every server at once, prints them in order, and a server that fails does not stop the others", async () => {
    const loaded: string[] = [];
    const printed: string[] = [];
    const cmd = defineCommand({
      name: "fake",
      summary: "",
      group: "read",
      options: { server: serverOpt },
      async load(_pos, o) {
        loaded.push(o.server);
        if (o.server === "b") throw new CliError("boom");
        // c answers first: the blocks still come in group order.
        await new Promise((r) => setTimeout(r, o.server === "a" ? 20 : 0));
        return () => void printed.push(o.server);
      },
    });
    expect(await runOnGroup(cmd, [], { server: "a,b,c" }, [])).toBe(1);
    expect([loaded, printed, undone]).toEqual([["a", "b", "c"], ["a", "c"], []]);
    await expect(runOnGroup(cmd, [], { server: "b" }, [])).rejects.toThrow("boom");
  });

  test("a read with groupRead reads the group as one; --json still reads the primary", async () => {
    const { cmd, ran } = fake("all", undefined, true);
    const seen: string[][] = [];
    cmd.groupRead = async (site, group) => void seen.push([site, ...group.map((g) => g.name)]);
    await runOnGroup(cmd, ["blog"], { server: "a,b" }, []);
    expect([seen, ran]).toEqual([[["blog", "a", "b"]], []]);
    await runOnGroup(cmd, ["blog"], { server: "a,b", json: true }, []);
    expect(ran).toEqual(["a"]);
  });

  test("scale on a group says what the count comes to", () => {
    expect(scale.groupDone!(["blog", "web=3", "worker=1", "api=default"], 2)).toBe("web=3 per server, 6 in all");
    expect(scale.groupDone!(["web=0"], 2)).toBeUndefined();
  });

  test("autoscale on a group: the rules once, each server's count and the sum; ? for a server that did not answer", () => {
    const view = (replicas: number) => ({ site: "blog", services: [{ service: "web", min: 2, max: 8, cpu: 70, replicas }], log: [] });
    expect(autoscaleGroupRows([{ name: "a", view: view(3) }, { name: "b", view: view(5) }, { name: "c" }])).toEqual([
      ["web", "2", "8", "70%", "3", "5", "?", "8"],
    ]);
    expect(autoscaleGroupRows([{ name: "a" }, { name: "b", view: view(4) }])).toEqual([["web", "2", "8", "70%", "?", "4", "4"]]);
    expect(autoscaleGroupRows([{ name: "a" }])).toEqual([]);
  });

  test("a call that only reads reverts nothing", async () => {
    const { cmd } = fake("all", "b", true);
    await expect(runOnGroup(cmd, ["blog"], { server: "a,b" }, [])).rejects.toThrow(/b: boom/);
    expect(undone).toEqual([]);
  });

  test("primary, and --json, run on the first server only", async () => {
    const p = fake("primary");
    await runOnGroup(p.cmd, ["blog"], { server: "b,a" }, []);
    expect(p.ran).toEqual(["b"]);
    const j = fake("all");
    await runOnGroup(j.cmd, ["blog"], { server: "a,b", json: true }, []);
    expect(j.ran).toEqual(["a"]);
    const f = fake("all");
    f.cmd.primaryWhen = (_pos, o) => o.pull !== undefined;
    await runOnGroup(f.cmd, ["blog", "A=1"], { server: "a,b", pull: "-" }, []);
    expect(f.ran).toEqual(["a"]);
  });

  test("refuse fails with its text", async () => {
    const { cmd, ran } = fake({ refuse: "not on a group" });
    await expect(runOnGroup(cmd, ["blog"], { server: "a,b" }, [])).rejects.toThrow("not on a group");
    expect(ran).toEqual([]);
  });
});

describe("lf sync", () => {
  const release = (id: string) => ({ id, at: id, services: [{ name: "web", networks: [] }] });
  const meta = (o: object): any => ({ name: "blog", kind: "compose", domains: [], current: "2", releases: [release("1"), release("2")], ...o });

  test("plans what differs from the primary", () => {
    const p = meta({ scale: { web: 3 }, autoscale: { worker: { min: 1, max: 4, cpu: 70 } } });
    expect(syncPlan({ meta: p, env: "A=1\n" }, { meta: structuredClone(p), env: "A=1\n" })).toEqual([]);
    const t = meta({ current: "1", releases: [release("1")], scale: { worker: 2 } });
    expect(syncPlan({ meta: p, env: "A=1\n" }, { meta: t, env: "A=2\n" })).toEqual(["release 1 → 2", ".env", "scale", "autoscale rules"]);
  });

  test("an autoscaled service keeps the server's own count", () => {
    const p = meta({ scale: { web: 3, worker: 4 }, autoscale: { worker: { min: 1, max: 4, cpu: 70 } }, weights: { web: 1 } });
    const t = meta({ current: "1", releases: [release("1")], scale: { worker: 2, web: 1 } });
    synced(t, p);
    expect(t.current).toBe("2");
    expect(t.releases.map((r: any) => r.id)).toEqual(["1", "2"]);
    expect(t.scale).toEqual({ web: 3, worker: 2 });
    expect(t.autoscale).toEqual(p.autoscale);
    expect(t.weights).toEqual({ web: 1 });
  });

  test("a newer release the primary never had is not taken back", () => {
    const p = meta({});
    const newer = { name: "b", meta: meta({ current: "3", releases: [release("2"), release("3")] }) };
    const older = { name: "c", meta: meta({ current: "1" }) };
    expect(aheadOfPrimary(p, [newer, older])).toEqual([newer]);
    // A release the primary has (a rollback there) is just drift.
    expect(aheadOfPrimary(meta({ current: "1" }), [{ name: "b", meta: meta({}) }])).toEqual([]);
  });
});

describe("history on a group", () => {
  const run = (id: string, time: string, open = true): any => ({ id, time, n: 1, cmd: "x", steps: [{ what: "w", undo: open ? "u" : undefined }] });

  test("lf undo without a run picks the newest run that went to several servers", () => {
    const a1 = [run("g1", "2026-11-01"), run("solo", "2026-11-03")];
    const b1 = [run("g1", "2026-11-01"), run("g2", "2026-11-02", false)];
    const a2 = [...a1, run("g2", "2026-11-02", false)];
    expect(latestGroupRun([a2, b1])).toBe("g1");
    expect(latestGroupRun([[run("solo", "2026-11-03")], []])).toBeUndefined();
  });
});

test("ci init: a group's servers each get a login, once", () => {
  expect(
    ciServers([
      { env: "", server: "a", servers: ["a", "b"], branches: [], tags: [], prerelease: false },
      { env: "staging", server: "b", branches: [], tags: [], prerelease: false },
    ]),
  ).toEqual(["a", "b"]);
});

test("lf deploy -s <one server of the group> needs --partial", () => {
  const p = { name: "blog", servers: ["a", "b"] };
  expect(() => partOfGroup(p, "b", false)).toThrow(/--partial deploys to b anyway/);
  expect(() => partOfGroup(p, "b", true)).not.toThrow();
  expect(() => partOfGroup(p, "a,b", false)).not.toThrow();
  expect(() => partOfGroup(p, "c", false)).not.toThrow();
  expect(() => partOfGroup({ name: "blog", server: "a" }, "b", false)).not.toThrow();
});

test("site.json's group: the servers, and those that left it; one server ends it unless --partial", () => {
  expect(groupMeta(undefined, ["a", "b"], false)).toEqual({ servers: ["a", "b"] });
  expect(groupMeta({ servers: ["a", "b", "c"] }, ["a", "b"], false)).toEqual({ servers: ["a", "b"], left: ["c"] });
  // c comes back: it is in the group again, not left.
  expect(groupMeta({ servers: ["a", "b"], left: ["c"] }, ["a", "b", "c"], false)).toEqual({ servers: ["a", "b", "c"] });
  expect(groupMeta({ servers: ["a", "b"] }, undefined, true)).toEqual({ servers: ["a", "b"] });
  expect(groupMeta({ servers: ["a", "b"] }, undefined, false)).toBeUndefined();
});

test("volume add on a group: an app's volume only with --local, which .landfall.json keeps", async () => {
  const { volumeAdd, volumeRemove } = await import("../../src/cli/commands/volume");
  const app = mkdtempSync(join(tmpdir(), "lf-group-volume-"));
  writeFileSync(join(app, "Dockerfile"), "FROM alpine\n");
  writeFileSync(join(app, ".landfall.json"), JSON.stringify({ name: "shop", servers: ["a", "b"] }));
  const cwd = process.cwd();
  process.chdir(app);
  try {
    await expect(volumeAdd.run(["/app/cache"], {} as any, [])).rejects.toThrow("lf volume add /app/cache --local");
    await volumeAdd.run(["/app/cache"], { local: true } as any, []);
    await volumeAdd.run(["/app/cache"], { local: true } as any, []);
    const saved = () => JSON.parse(readFileSync(join(app, ".landfall.json"), "utf8"));
    expect(saved()).toMatchObject({ volumes: ["/app/cache"], localVolumes: ["app-cache"] });
    await volumeRemove.run(["app-cache"], {} as any, []);
    expect(saved().localVolumes).toBeUndefined();
  } finally {
    process.chdir(cwd);
  }
});
