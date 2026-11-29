import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

// A deploy to a group: what it refuses to spread over servers, the image relay, and undoing one run everywhere.
const dir = mkdtempSync(join(tmpdir(), "lf-group-deploy-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");

const scripts: { host: string; script: string }[] = [];
const pipes: { host: string; cmd: string; dir: string }[] = [];
let journals: Record<string, string> = {};
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  runScript: async (s: { host: string }, script: string) => {
    if (script.startsWith("cat ")) return { code: 0, stdout: journals[s.host] ?? "", stderr: "" };
    scripts.push({ host: s.host, script });
    return { code: 0, stdout: "", stderr: "" };
  },
  sshPipe: async (s: { host: string }, cmd: string, _io: unknown, dir: string) => {
    pipes.push({ host: s.host, cmd, dir });
  },
}));
const { groupVolumes, longVolumes } = await import("../../src/core/site/compose-config");
const { relayImages } = await import("../../src/core/deploy/buildlocal");
const { undoRun } = await import("../../src/core/ssh/journal");
const { CONFIG_PATH } = await import("../../src/core/lib/config");
const { historyUndo } = await import("../../src/cli/commands/history");
const { setAssumeYes } = await import("../../src/core/lib/term");

const a = { host: "a.example", user: "root" };
const b = { host: "b.example", user: "root" };

beforeEach(() => {
  writeFileSync(CONFIG_PATH, JSON.stringify({ default: "a", servers: { a, b } }), { mode: 0o600 });
  scripts.length = 0;
  pipes.length = 0;
  journals = {};
});

describe("groupVolumes", () => {
  const DIR = "/opt/landfall/sites/blog/releases/1";
  const config = (volumes: any[], top: object = {}) => ({ services: { web: { image: "w", volumes } }, volumes: top });

  test("flags named volumes and writable binds outside the release", () => {
    expect(groupVolumes(config([{ type: "volume", source: "data", target: "/data" }], { data: {} }), DIR)).toEqual(["web keeps data in the volume data"]);
    expect(groupVolumes(config([{ type: "bind", source: "/srv/uploads", target: "/u" }]), DIR)).toEqual(["web writes to /srv/uploads on the server"]);
  });

  test("lets through local volumes, read-only binds, binds in the release and sockets", () => {
    const ok = config(
      [
        { type: "volume", source: "cache", target: "/cache" },
        { type: "bind", source: "/etc/ssl", target: "/ssl", read_only: true },
        { type: "bind", source: `${DIR}/static`, target: "/static" },
        { type: "bind", source: "/var/run/docker.sock", target: "/var/run/docker.sock" },
        { type: "tmpfs", target: "/tmp" },
      ],
      { cache: { "x-landfall": { local: true } } },
    );
    expect(groupVolumes(ok, DIR)).toEqual([]);
  });

  test("longVolumes reads a local file's short syntax the same way (the deploy dialog's warning)", () => {
    const local = config(["data:/data", "cache:/cache", "./static:/static", "/srv/up:/u", "/etc/ssl:/ssl:ro", "/var/run/docker.sock:/s", "/anon"], {
      data: {},
      cache: { "x-landfall": { local: true } },
    });
    expect(groupVolumes(longVolumes(local, DIR), DIR)).toEqual(["web keeps data in the volume data", "web writes to /srv/up on the server"]);
  });
});

describe("relayImages", () => {
  test("fetches once from the first server, loads on each other one", async () => {
    await relayImages(a, [b, { host: "c.example" }], ["blog-web:1", "blog-worker:1"]);
    expect(pipes.map((p) => [p.host, p.dir])).toEqual([
      ["a.example", "down"],
      ["b.example", "up"],
      ["c.example", "up"],
    ]);
    expect(pipes[0].cmd).toBe("docker save 'blog-web:1' 'blog-worker:1' | gzip -1");
    expect(pipes[1].cmd).toContain("docker load");
  });

  test("does nothing without images or targets", async () => {
    await relayImages(a, [], ["x:1"]);
    await relayImages(a, [b], []);
    expect(pipes).toEqual([]);
  });
});

describe("undoRun", () => {
  const line = (id: string, what: string, undo: string) =>
    ["2026-11-01T00:00:00Z", id, "me@host", "root", "deploy blog", "do", what, Buffer.from(undo).toString("base64")].join("\t");

  test("undoes only that run's steps, newest first", async () => {
    journals["a.example"] = [line("r1", "first", "echo undo-first"), line("r2", "other", "echo undo-other"), line("r1", "second", "echo undo-second")].join(
      "\n",
    );
    expect(await undoRun(a, "r1")).toBe(2);
    // One script: first the journal's trust check, then the steps (a step may take the owner out of docker).
    expect(scripts).toHaveLength(1);
    const s = scripts[0].script;
    execFileSync("bash", ["-n"], { input: s });
    expect(s.indexOf("\njournal_trusted || exit 1\n")).toBeGreaterThan(0);
    expect(s.indexOf("\njournal_trusted || exit 1\n")).toBeLessThan(s.indexOf("\nundo_step "));
    const calls = s.split("\n").filter((l) => l.startsWith("undo_step "));
    expect(calls.map((l) => l.split(" ")[1])).toEqual(["3", "1"]);
    expect(s).not.toContain(Buffer.from("echo undo-other").toString("base64"));
  });

  test("a server without the run, or with it undone, does nothing", async () => {
    journals["a.example"] = line("r1", "first", "echo x");
    expect(await undoRun(a, "r9")).toBe(0);
    expect(scripts).toEqual([]);
  });
});

describe("lf undo on a group", () => {
  const line = (id: string, n: number) =>
    ["2026-11-01T00:00:00Z", id, "me@host", "root", "deploy blog", "do", `step ${n}`, Buffer.from(`echo ${n}`).toString("base64")].join("\t");

  test("a run number means nothing across servers; no run picks the newest group run", async () => {
    await expect(historyUndo.run(["2"], { server: "a,b" } as any, [])).rejects.toThrow(/by its id/);
    // No journal holds a run of both servers: nothing to undo, nothing run.
    await expect(historyUndo.run([], { server: "a,b" } as any, [])).resolves.toBeUndefined();
    expect(scripts).toEqual([]);
  });

  test("reverts the run on every server that has it, the primary last", async () => {
    setAssumeYes(true);
    journals["a.example"] = [line("other", 1), line("g1", 2)].join("\n");
    journals["b.example"] = line("g1", 1);
    await historyUndo.run(["g1"], { server: "a,b" } as any, []);
    const steps = scripts.filter((x) => /^undo_step /m.test(x.script));
    expect(steps.map((x) => x.host)).toEqual(["b.example", "a.example"]);
    expect(steps[1].script).toContain(`undo_step 2 `);
    await expect(historyUndo.run(["nope"], { server: "a,b" } as any, [])).rejects.toThrow(/no run nope on a, b/);
  });
});
