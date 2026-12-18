import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { AppMeta } from "../../src/core/app/meta";
import { fail } from "../../src/core/lib/fail";
import { OWN_PROXY } from "../../src/core/ssh/templates";

// lf config --keep is read from here, never from the real ~/.config/landfall.
const cfgDir = fs.mkdtempSync(join(tmpdir(), "lf-autodeploy-"));
process.env.LANDFALL_CONFIG_DIR = cfgDir;
process.env.LANDFALL_SSH_CONFIG = join(cfgDir, "ssh");

// The shell landfall would run on the server, captured instead of sent.
const scripts: string[] = [];
// What the server answers a script that matches, else the lock's timestamp.
const answers: [RegExp, string][] = [];
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  runScript: async (_s: unknown, script: string) => {
    scripts.push(script);
    return { code: 0, stdout: answers.find(([re]) => re.test(script))?.[1] ?? "20260101120000\n", stderr: "" };
  },
}));
const { applyApp } = await import("../../src/core/app/apply");
const { removeApp } = await import("../../src/core/app/lifecycle");
const { SEP } = await import("../../src/core/app/app");
const { skipper } = await import("../../src/core/app/hooks");
const ad = await import("../../src/core/deploy/autodeploy");

const server = { host: "example.com" } as any;
const parses = (script: string) => execFileSync("bash", ["-n"], { input: script });
const release = (id: string, build = true) => ({
  id,
  at: "",
  services: [{ name: "web", networks: ["default"], build, port: 8000 }],
  git: { commit: "abc1234", sha: "abc1234def5678abc1234def5678abc1234def56", branch: "main" },
});
const app = (o: Partial<AppMeta> = {}): AppMeta => ({
  name: "shop-test",
  kind: "dockerfile",
  domains: ["shop.test"],
  current: "2",
  releases: [release("1"), release("2")],
  createdAt: "",
  updatedAt: "",
  autodeploy: { env: "test", every: "5m", rule: { branch: ["main", "release/*"] }, url: "git@github.com:acme/shop.git", dir: "" },
  ...o,
});

beforeEach(() => {
  scripts.length = 0;
  answers.length = 0;
});

describe("cron schedule", () => {
  test("minutes and hours", () => {
    expect(ad.cronSchedule("1m", "a")).toBe("* * * * *");
    expect(ad.cronSchedule("5m", "a")).toBe("*/5 * * * *");
    expect(ad.cronSchedule("1h", "a")).toMatch(/^\d+ \* \* \* \*$/);
    expect(ad.cronSchedule("6h", "a")).toMatch(/^\d+ \*\/6 \* \* \*$/);
    expect(ad.cronSchedule("1h", "a")).toBe(ad.cronSchedule("1h", "a"));
  });
  test.each(["0m", "60m", "24h", "5", "1d", ""])("refuses %j", (every) => {
    expect(() => ad.cronSchedule(every, "a")).toThrow(/--every/);
  });
  test("the line runs the script and carries the mark", () => {
    const line = ad.cronLine("shop-test", "5m");
    expect(line).toContain("bash /opt/landfall/apps/shop-test/autodeploy.sh");
    expect(line).toContain(ad.autodeployMark("shop-test"));
  });
});

describe("blocker", () => {
  test("a built release from a commit can deploy itself", () => {
    expect(ad.autodeployBlocker(app())).toBeUndefined();
  });
  test.each([
    ["adopted", { adopted: true }, /adopted/],
    ["static", { kind: "static" }, /static app/],
    ["no release", { releases: [], current: undefined }, /no release/],
    ["no commit", { releases: [{ ...release("2"), git: undefined }] }, /git commit/],
    ["no build", { releases: [release("2", false)] }, /builds no image/],
  ] as const)("%s", (_, o, why) => {
    expect(ad.autodeployBlocker(app(o as Partial<AppMeta>))).toMatch(why);
  });
});

describe("script", () => {
  test("parses, guards the config, and holds no key", () => {
    const s = ad.autodeployScript(app(), OWN_PROXY);
    parses(s);
    expect(s).toContain("set -euo pipefail");
    expect(s).toContain("diff --quiet");
    expect(s).toContain("package.json");
    expect(s).toContain(".landfall.json");
    expect(s).toContain("git@github.com:acme/shop.git");
    expect(s).not.toMatch(/PRIVATE KEY/);
  });
  test("tags: newest version first, pre-releases left out", () => {
    const s = ad.autodeployScript(app({ autodeploy: { ...app().autodeploy!, rule: { tag: ["v*"] } } }), OWN_PROXY);
    parses(s);
    expect(s).toContain("v:refname");
  });
  test("an app that cannot deploy itself gets a stub that logs why", () => {
    const [line] = ad.autodeployLines(app({ releases: [release("2", false)] }), OWN_PROXY);
    parses(line);
    expect(line).toContain("autodeploy.sh");
  });
  test("the release it deploys over is read on every run, not written into the script", () => {
    const s = ad.autodeployScript(app(), OWN_PROXY);
    expect(s).toContain('PREV=""');
    expect(s).not.toMatch(/^(PREV|BASE)='/m);
    expect(s).toContain("for k in ID AT COMMIT SHA REF RUN PREV BASE PCOMMIT; do");
    // Undo goes back to the release that ran, whichever run of the script it was.
    expect(s).toContain('.current = "@@PREV@@"');
    expect(s).not.toContain("releases/2'");
  });
  test("keeps what lf deploy kept, else 5", () => {
    const five = ad.autodeployScript(app(), OWN_PROXY);
    expect(five).toContain("select(.key >= 5 and");
    const three = ad.autodeployScript(app({ autodeploy: { ...app().autodeploy!, keep: 3 } }), OWN_PROXY);
    parses(three);
    expect(three).toContain("select(.key >= 3 and");
    expect(three).toContain("(keeping 3)");
  });
  // The check main() runs before it fetches, on an app.json as a run of the script leaves it.
  const guard = (meta: AppMeta, link = meta.current) => {
    const s = ad.autodeployScript(app(), OWN_PROXY).split("\n");
    const from = s.findIndex((l) => l.startsWith("  PREV=$(jq"));
    const to = s.findIndex((l, i) => i > from && l === "  fi");
    const d = fs.mkdtempSync(join(tmpdir(), "lf-guard-"));
    fs.writeFileSync(join(d, "app.json"), JSON.stringify(meta));
    fs.mkdirSync(join(d, "releases", link), { recursive: true });
    fs.symlinkSync(`releases/${link}`, join(d, "current"));
    const sh = [s.find((l) => l.startsWith("SHAPE=")), "NAME=shop-test", "f() {", ...s.slice(from, to + 1), '  echo "$PREV $BASE $PCOMMIT"', "}", "f"];
    return spawnSync("bash", ["-c", sh.join("\n")], { cwd: d, encoding: "utf8" });
  };
  const auto = (id: string, sha: string) => ({
    ...release(id),
    at: "2026-01-02T00:00:00.000Z",
    by: "autodeploy",
    landfall: "9.9.9",
    git: { commit: sha.slice(0, 12), sha, branch: "main", source: "auto" as const },
  });
  test.skipIf(spawnSync("jq", ["--version"]).status !== 0)("a second run follows the release the first one deployed", () => {
    const sha = "f".repeat(40);
    const r = guard(app({ releases: [release("1"), release("2"), auto("3", sha)], current: "3" }));
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe(`3 ${sha} ${sha.slice(0, 12)}`);
    // Another shape (a service more) is what lf deploy wrote since: the script waits to be written again.
    const other = { ...auto("3", sha), services: [...release("3").services, { name: "worker", networks: ["default"] }] };
    expect(guard(app({ releases: [release("2"), other], current: "3" })).stderr).toContain("changed since autodeploy.sh was written");
    // current points elsewhere than app.json says.
    expect(guard(app({ releases: [release("2"), auto("3", sha)], current: "3" }), "2").stderr).toContain("changed since");
  });
  test("no setting, no lines", () => {
    expect(ad.autodeployLines(app({ autodeploy: undefined }), OWN_PROXY)).toEqual([]);
  });
});

describe("applyApp and removeApp", () => {
  test("a deploy writes autodeploy.sh only when the app has auto-deploy", async () => {
    await applyApp(server, app(), OWN_PROXY, { prev: app({ current: "1" }), what: "deploy shop-test release 2" });
    await applyApp(server, app({ autodeploy: undefined }), OWN_PROXY, { prev: app({ current: "1", autodeploy: undefined }), what: "deploy" });
    const [on, off] = scripts;
    parses(on);
    expect(on).toContain("autodeploy.sh");
    expect(off).not.toContain("autodeploy.sh");
  });
  test("removing the app strips the cron line", async () => {
    await removeApp(server, app(), { hooks: skipper({}) });
    const s = scripts[0];
    parses(s);
    expect(s).toContain("landfall autodeploy shop-test:");
  });
});

describe("status", () => {
  test("last seen, log and cron line", () => {
    const out = "abc123 deployed 2026-01-01T12:00:00Z main\n@@log\n== one\n== two\n@@cron\n*/5 * * * * bash x # landfall autodeploy s: every 5m\n";
    const st = ad.parseAutodeployStatus(out);
    expect(st.last).toEqual({ sha: "abc123", result: "deployed", at: "2026-01-01T12:00:00Z", ref: "main" });
    expect(st.log).toEqual(["== one", "== two"]);
    expect(st.cron).toContain("every 5m");
  });
  test("nothing yet", () => {
    expect(ad.parseAutodeployStatus("@@log\n@@cron\n")).toEqual({ log: [] });
  });
  test("the status script parses", () => {
    const s = ad.autodeployStatusScript("shop-test");
    parses(s);
    expect(s).toContain("# landfall autodeploy shop-test:");
  });
  test("one script reads the status and the setting", async () => {
    answers.push([/@@app/, `abc123 deployed 2026-01-01T12:00:00Z main\n@@log\n== one\n@@cron\n@@app\n${JSON.stringify(app())}\n`]);
    const v = await ad.readAutodeploy(server, "web", "shop-test");
    expect(scripts).toHaveLength(1);
    expect(v).toMatchObject({ app: "shop-test", server: "web", enabled: true, every: "5m", log: ["== one"], last: { sha: "abc123" } });
    expect(v.cron).toBeUndefined();
  });
  test("--now: one script that names a missing app or setting", () => {
    const s = ad.autodeployNowScript("shop-test");
    parses(s);
    expect(s).toContain(`|| exit ${ad.NOW_NO_APP}`);
    expect(s).toContain("shop-test does not deploy itself: turn it on with --every 5m first");
    expect(s).toMatch(/exec bash '\/opt\/landfall\/apps\/shop-test\/autodeploy.sh' -v$/);
  });
});

describe("setAutodeploy", () => {
  const read = (m: AppMeta) => answers.push([/landfall--8</, [JSON.stringify(m), "", "", "1", ""].join(SEP)]);

  test("build sees the app read under the lock; nothing to change writes nothing", async () => {
    read(app({ autodeploy: undefined }));
    let seen: AppMeta | undefined;
    const r = await ad.setAutodeploy(server, "shop-test", false, (m) => void (seen = m));
    expect(r).toBeUndefined();
    expect(seen?.name).toBe("shop-test");
    // lock, read, unlock: no write.
    expect(scripts).toHaveLength(3);
    expect(scripts.filter((s) => s.includes("landfall--8<"))).toHaveLength(1);
  });
  test("off: app.json, the script and the cron line in one journaled script", async () => {
    read(app());
    const r = await ad.setAutodeploy(server, "shop-test", false, () => ({ what: "stop auto-deploy of shop-test" }));
    expect(r?.autodeploy).toBeUndefined();
    const w = scripts.find((s) => s.includes("record 'stop auto-deploy of shop-test'"))!;
    parses(w);
    expect(w).toContain("rmf autodeploy.sh");
    expect(scripts).toHaveLength(4);
  });
  test("a failing build leaves the lock", async () => {
    read(app());
    await expect(ad.setAutodeploy(server, "shop-test", false, () => fail("how often? --every 5m (1m–59m or 1h–23h)"))).rejects.toThrow(/how often/);
    // The lock goes, but only while it is still this run's.
    expect(scripts.at(-1)).toMatch(
      /^! \[ "\$\(cat '.*\.shop-test\.deploying\/owner' 2>\/dev\/null\)" = '[0-9a-f-]{36}' \] \|\| rm -rf .*\.shop-test\.deploying'$/,
    );
  });
  test("a new setting keeps the keep it had", async () => {
    read(app({ autodeploy: { ...app().autodeploy!, keep: 3 } }));
    const r = await ad.setAutodeploy(server, "shop-test", false, (m) => ({ setting: { ...m.autodeploy!, keep: undefined, every: "1h" }, what: "w" }));
    expect(r?.autodeploy).toMatchObject({ every: "1h", keep: 3 });
    expect(ad.autodeployScript(r!, OWN_PROXY)).toContain("select(.key >= 3 and");
  });
});

describe("keep", () => {
  test("a deploy's keep is what autodeploy.sh keeps; a change leaves it", async () => {
    const m = app();
    await applyApp(server, m, OWN_PROXY, { prev: app({ current: "1" }), what: "deploy", prune: true, keep: 7 });
    expect(m.autodeploy?.keep).toBe(7);
    expect(ad.autodeployScript(m, OWN_PROXY)).toContain("(keeping 7)");
    const c = app();
    await applyApp(server, c, OWN_PROXY, { prev: app({ current: "1" }), what: "domains", keep: 2 });
    expect(c.autodeploy?.keep).toBeUndefined();
  });
});
