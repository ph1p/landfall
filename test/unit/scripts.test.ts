import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { SiteMeta } from "../../src/core/site/meta";
import { OWN_PROXY, PRELUDE } from "../../src/core/ssh/templates";

// The shell landfall would run on the server, captured instead of sent.
const scripts: string[] = [];
const envs: (Record<string, unknown> | undefined)[] = [];
const reply = { stdout: "20260101120000\n" };
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  runScript: async (_s: unknown, script: string, o?: { env?: Record<string, unknown> }) => {
    scripts.push(script);
    envs.push(o?.env);
    return { code: 0, stdout: reply.stdout, stderr: "" };
  },
}));
const { applySite, setWeights } = await import("../../src/core/site/apply");
const { discardRelease } = await import("../../src/core/site/releases");
const { lockSite } = await import("../../src/core/site/site");
const { overrideYaml, PIN_MARK, pinYaml } = await import("../../src/core/site/override");
const { overview } = await import("../../src/core/server/overview");
const { removeSite } = await import("../../src/core/site/lifecycle");
const { readyLines, rmSplit, siteLines, switchJournal } = await import("../../src/core/site/switch");
const { serverCall, skipper } = await import("../../src/core/site/hooks");
const { harden } = await import("../../src/core/server/security");
const { system } = await import("../../src/core/server/system");

const server = { host: "example.com" } as any;
const release = (id: string) => ({ id, at: "", services: [{ name: "web", networks: ["default"], build: true, port: 8000 }] });
const site = (current: string, ids: string[]): SiteMeta => ({
  name: "blog",
  kind: "dockerfile",
  domains: ["blog.test"],
  current,
  releases: ids.map(release),
  createdAt: "",
  updatedAt: "",
});
/** bash -n: the script parses. */
const parses = (script: string) => execFileSync("bash", ["-n"], { input: script });
/** Where `needle` first is in the script, from `from` on. */
const at = (script: string, needle: string, from = 0) => {
  const i = script.indexOf(needle, from);
  expect(i, needle).toBeGreaterThanOrEqual(0);
  return i;
};

beforeEach(() => {
  scripts.length = 0;
  reply.stdout = "20260101120000\n";
});

describe("deploy scripts", () => {
  test("hooks: release in a one-off container before the switch, verify after the start, both undo on failure", async () => {
    const hooks = { pm: "npm", service: "web", port: 8000, run: { release: ["migrate"], verify: ["smoke"], postdeploy: ["notify"] } };
    const call = (hook: "release" | "verify" | "postdeploy") => serverCall(hooks, hook, skipper({}), { LANDFALL_RELEASE: "2" });
    await applySite(server, site("2", ["1", "2"]), OWN_PROXY, {
      env: "A=1\n",
      build: true,
      prev: site("1", ["1"]),
      hooks: { release: call("release"), verify: call("verify"), post: call("postdeploy") },
      what: "deploy blog release 2",
    });
    const s = scripts[0];
    parses(s);
    const release = at(s, "dc run --rm -T", at(s, "mv -f .env.new .env"));
    const up = at(s, "up -d --wait", release);
    const verify = at(s, "'npm' 'smoke'", up);
    at(s, "'npm' 'notify'", verify);
    expect(s.slice(release, up)).toMatch(/eval "\$undo"[\s\S]*hook release failed/);
    expect(s.slice(verify)).toMatch(/eval "\$undo"[\s\S]*hook verify failed/);
  });

  test("predestroy runs in the running container before anything is removed", async () => {
    const m = site("1", ["1"]);
    m.releases[0].hooks = { pm: "npm", service: "web", run: { predestroy: ["backup"] } };
    await removeSite(server, m, { hooks: skipper({}) });
    const s = scripts[0];
    parses(s);
    const hook = at(s, "dc exec -T");
    expect(at(s, "hook predestroy failed", hook)).toBeLessThan(at(s, "stopping blog", hook));
  });

  test("a redeploy builds with the new .env aside, journals, then switches; a failed start goes back", async () => {
    await applySite(server, site("2", ["1", "2"]), OWN_PROXY, { env: "A=1\n", build: true, pull: true, prev: site("1", ["1"]), what: "deploy blog release 2" });
    const s = scripts[0];
    parses(s);
    // The undo shell (in $undo) has its own site.json and up: each looked for after the step before.
    const build = at(s, "dc --env-file ../../.env.new build --pull");
    const record = at(s, `record 'deploy blog release 2' "$undo"`, build);
    const mv = at(s, "mv -f .env.new .env", record);
    const up = at(s, "up -d --wait", at(s, "site.json", mv));
    expect(at(s, "undo=")).toBeGreaterThan(build);
    expect(s.slice(up)).toMatch(/eval "\$undo"[\s\S]*_journal undo "\$jl"[\s\S]*exit 1/);
    // Containers that crash and restart after up --wait passed fail the deploy the same way.
    const settle = at(s, "settled 5) || { up=0;", up);
    expect(s.slice(settle)).toMatch(/^[^\n]*\n[\s\S]*eval "\$undo"[\s\S]*exit 1/);
  });

  test("rolling: others start first, a changed service gets new containers ready before the old ones stop", async () => {
    const m = site("2", ["1", "2"]);
    m.kind = "compose";
    m.releases[1].services = [{ name: "web", networks: ["default"], port: 8000, update: "rolling", replicas: 2 } as any, { name: "db", networks: ["default"] }];
    await applySite(server, m, OWN_PROXY, { env: "A=1\n", prev: site("1", ["1"]), what: "deploy blog release 2" });
    const s = scripts[0];
    parses(s);
    const others = at(s, "--no-deps 'db'");
    const hash = at(s, "dc config --hash 'web'", others);
    at(s, "awk -v s='web'", hash);
    const scaleUp = at(s, "--no-recreate --scale 'web'=$((n + 2))", hash);
    // No new container fails the roll before the wait, which passes on no ids, and before the old ones stop.
    const none = at(s, 'if [ -z "$new" ]; then', scaleUp);
    expect(s.slice(none, at(s, "wait_ready 300 $new", none))).toMatch(/no new container started[\s\S]*eval "\$undo"[\s\S]*exit 1/);
    const ready = at(s, "wait_ready 300 $new", none);
    const stop = at(s, "docker stop -t 30 $old", ready);
    // The last start covers only the rolling service: the others are up already.
    const last = at(s, "--remove-orphans --no-deps 'web' </dev/null", stop);
    expect(s.slice(at(s, "mv -Tf current.new current"), last).match(/--remove-orphans/g)).toHaveLength(1);
    // A container that does not get ready goes, the old ones stay, the release goes back.
    expect(s.slice(ready, stop)).toMatch(/docker rm -f \$new[\s\S]*eval "\$undo"[\s\S]*exit 1/);
  });

  test("opt-in: no rolling step, wait or split file without x-landfall.update or weight", async () => {
    await applySite(server, site("2", ["1", "2"]), OWN_PROXY, { env: "A=1\n", prev: site("1", ["1"]), what: "deploy blog release 2" });
    const s = scripts[0];
    parses(s);
    expect(s.slice(s.indexOf("mv -f .env.new .env"))).not.toMatch(/wait_ready \d|--no-recreate|config --hash|managed by landfall/);
  });

  test("a traffic split writes the dynamic file, only behind landfall's own Traefik", async () => {
    const m = site("1", ["1"]);
    m.kind = "compose";
    m.releases[0].services = [
      { name: "a", networks: ["default"], port: 80, weight: 90 },
      { name: "b", networks: ["default"], port: 80, weight: 10 },
    ];
    await applySite(server, m, OWN_PROXY, { what: "deploy blog release 1 (new site)" });
    const s = scripts[0];
    parses(s);
    const own = at(s, "managed by landfall");
    at(s, "site-blog.yml", own);
    const b64 = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d \| _put '[^']*site-blog\.yml'/.exec(s)![1];
    expect(Buffer.from(b64, "base64").toString()).toContain("blog_b@docker");
  });

  test("lf weight rewrites the split file and site.json only: no container starts, undo restores both", async () => {
    const m = site("1", ["1"]);
    m.kind = "compose";
    m.releases[0].services = [
      { name: "a", networks: ["default"], port: 80, weight: 90 },
      { name: "b", networks: ["default"], port: 80, weight: 10 },
    ];
    reply.stdout = JSON.stringify(m);
    await setWeights(server, "blog", { b: 0 }, "weight blog b=0");
    const s = scripts.find((x) => x.includes("record "))!;
    parses(s);
    expect(s.slice(PRELUDE.length)).not.toMatch(/\bdc (up|run)|docker (stop|rm)/);
    const own = at(s, "managed by landfall", at(s, "u2=$(saved"));
    const put = at(s, "| _put", own);
    at(s, `record 'weight blog b=0' "$u1"`, at(s, "site.json", put));
    const b64 = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d \| _put/.exec(s)![1];
    expect(Buffer.from(b64, "base64").toString()).toMatch(/blog_b@docker"\s+weight: 0/);
  });

  test("a new site that fails to start stays for lf undo", async () => {
    await applySite(server, site("1", ["1"]), OWN_PROXY, { build: true, what: "deploy blog release 1 (new site)" });
    parses(scripts[0]);
    expect(scripts[0]).not.toContain('eval "$undo"');
    expect(scripts[0]).toContain("lf undo removes blog");
  });

  test("discarding a release keeps the one current points at, and removes its images", async () => {
    await discardRelease(server, "blog", "2", ["blog-web:2"]);
    parses(scripts[0]);
    expect(at(scripts[0], `"$(readlink current 2>/dev/null)" != 'releases/2'`)).toBeLessThan(at(scripts[0], "rmf 'releases/2'"));
    expect(scripts[0]).toContain("docker image rm 'blog-web:2'");
  });

  test("the deploy lock is one folder per site, and gives the server's clock", async () => {
    const lock = await lockSite(server, "blog");
    parses(scripts[0]);
    expect(lock.now).toBe("20260101120000");
    expect(scripts[0]).toContain("mkdir '/opt/landfall/sites/.blog.deploying'");
    // It marks the lock with a token of this run, and takes over only a lock whose holder is gone.
    const token = scripts[0].match(/printf '%s\\n' '([0-9a-f-]{36})' >'\/opt\/landfall\/sites\/\.blog\.deploying\/owner'/)?.[1];
    expect(token).toBeDefined();
    expect(at(scripts[0], 'kill -0 "$pid"')).toBeLessThan(at(scripts[0], "-mmin +60"));
    expect(at(scripts[0], "-mmin +60")).toBeLessThan(at(scripts[0], "rm -rf '/opt/landfall/sites/.blog.deploying'"));
    await lock.unlock();
    // Removed only while it still holds the token: a lock taken over since is someone else's.
    expect(scripts[1]).toBe(
      `! [ "$(cat '/opt/landfall/sites/.blog.deploying/owner' 2>/dev/null)" = '${token}' ] || rm -rf '/opt/landfall/sites/.blog.deploying'`,
    );
    parses(scripts[1]);
  });
  test("the deploy lock is taken over only when its holder is gone and it went untouched for an hour", async () => {
    const lock = await lockSite(server, "blog");
    await lock.unlock();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-lock-"));
    const held = path.join(dir, ".blog.deploying");
    // The lock script, run against a folder here instead of /opt/landfall/sites.
    const take = () => spawnSync("bash", ["-c", scripts[0].replaceAll("/opt/landfall/sites", dir)], { encoding: "utf8" });
    const old = (pid?: number) => {
      fs.rmSync(held, { recursive: true, force: true });
      fs.mkdirSync(held);
      fs.writeFileSync(path.join(held, "by"), "someone\n");
      if (pid !== undefined) fs.writeFileSync(path.join(held, "pid"), `${pid}\n`);
      const t = new Date(Date.now() - 2 * 3600_000);
      fs.utimesSync(held, t, t);
    };
    expect(take().status).toBe(0);
    // Fresh: refused, whoever holds it.
    expect(take().stderr).toContain("another deploy or change of blog is running (");
    // Old, but its cron script still runs.
    old(process.pid);
    expect(take().stderr).toContain("is running (someone)");
    // Old and its holder gone (no such pid, or none written by lf): taken over.
    old(2 ** 22 + 7);
    const r = take();
    expect(r.status).toBe(0);
    expect(r.stderr).toContain("taking over the lock of a cut-off run (someone");
    old();
    expect(take().status).toBe(0);
  });
  test("the overview says why Docker does not answer, instead of listing no container", async () => {
    reply.stdout = "READY\t1\nTRAEFIK\t\ttraefik\t\nDOCKER\tpermission denied while trying to connect to the docker API\n";
    const o = await overview(server);
    parses(scripts[0]);
    expect(scripts[0]).toContain("printf 'DOCKER\\t%s\\n'");
    expect(o).toMatchObject({ ready: true, unrouted: [], docker: "permission denied while trying to connect to the docker API" });
    reply.stdout = "READY\t1\nCTR\tweb\tUp 1 second\t\t\tnginx:alpine\t80/tcp\n";
    expect((await overview(server)).docker).toBeUndefined();
  });

  test("overview with envOf reads that site's .env by checksum, for group drift", async () => {
    scripts.length = 0;
    reply.stdout = "READY\t1\nENV\t0123456789abcdef\n";
    expect((await overview(server, { envOf: "blog" })).env).toBe("0123456789abcdef");
    parses(scripts[0]);
    expect(scripts[0]).toContain("sha256sum < '/opt/landfall/sites/blog/.env'");
    await overview(server);
    expect(scripts[1]).not.toContain("/.env");
  });
});

describe("site shell run here", () => {
  /** Runs shell with bash in a temp folder: its output and exit code. */
  const sh = (script: string, cwd = fs.mkdtempSync(path.join(os.tmpdir(), "lf-sh-"))) => {
    const r = spawnSync("bash", ["-c", script], { cwd, encoding: "utf8" });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, cwd };
  };

  test("a lock refuses a name that is not a site name, before any shell runs", async () => {
    scripts.length = 0;
    await expect(lockSite(server, "x$(touch pwned)")).rejects.toThrow(/invalid site name/);
    await expect(lockSite(server, "../etc")).rejects.toThrow(/invalid site name/);
    expect(scripts).toEqual([]);
  });

  test("a failed recreate puts the site back like a failed start", () => {
    const lines = siteLines(site("2", ["1", "2"]), OWN_PROXY, { recreate: ["web"], failed: ["put_back"] });
    const at = lines.findIndex((l) => l.includes("--force-recreate"));
    expect(lines.slice(at, at + 4)).toEqual([expect.stringMatching(/^if ! \(cd -P current/), "put_back", "exit 1", "fi"]);
  });

  test("compose.yaml gets the project name and the built images, once, after the override", () => {
    const meta = site("2", ["1", "2"]);
    meta.releases[1].services.push({ name: "db", networks: ["default"] } as any);
    expect(pinYaml(meta, meta.releases[1])).toBe(`name: "blog"\nservices:\n  "web":\n    image: "blog-web:2"\n`);
    const script = siteLines(meta, OWN_PROXY).join("\n");
    parses(script);
    const pin = at(script, "-f .pin.yaml config --no-interpolate --no-path-resolution --no-normalize", at(script, "compose.override.yaml"));
    // Already pinned (a rollback to it): left alone. Compose cannot merge it: left alone, the deploy goes on.
    expect(script.slice(script.lastIndexOf("\n", pin), pin)).toContain(`grep -qxF '${PIN_MARK}' compose.yaml ||`);
    expect(script.slice(pin, script.indexOf("\n", pin))).toMatch(/rm -f \.pin\.yaml \.pinned\.yaml; \}\) \|\| true$/);
    meta.adopted = "/srv/blog";
    expect(siteLines(meta, OWN_PROXY).join("\n")).not.toContain(".pin.yaml");
  });

  test("a tls: lb site needs a Traefik with lb-only, checked before anything changes", () => {
    const plain = siteLines(site("2", ["1", "2"]), OWN_PROXY).join("\n");
    expect(plain).not.toContain("lb-only");
    const meta = site("2", ["1", "2"]);
    meta.releases[1].services = [{ name: "web", port: 3000, tls: "lb", networks: [] } as any];
    const script = siteLines(meta, OWN_PROXY).join("\n");
    parses(script);
    expect(at(script, "middlewares.lb-only.")).toBeLessThan(at(script, "compose.override.yaml"));
  });

  test("readying a release ahead of the switch builds, pulls and leaves the running site alone", () => {
    const script = readyLines(site("2", ["1", "2"]), OWN_PROXY, "A=1\n", { build: true }).join("\n");
    parses(script);
    expect(at(script, "build --pull")).toBeLessThan(at(script, "pull --ignore-buildable"));
    expect(script).toMatch(/dc --env-file \.\.\/\.\.\/\.env\.new pull --ignore-buildable/);
    expect(script).toMatch(/rm -f \.env\.new\ndocker builder prune/);
    expect(script).not.toMatch(/current|site\.json|mv -f \.env\.new/);
    const pulled = readyLines(site("2", ["1", "2"]), OWN_PROXY, undefined, {}).join("\n");
    expect(pulled).not.toMatch(/build --pull|builder prune/);
  });

  test("the primary prints each pulled service's digest, of the image's own repository; the others pull those", () => {
    const meta = site("2", ["1", "2"]);
    const services = [
      { name: "web", networks: ["default"], build: true, port: 8000 },
      ...["db", "cache", "mq", "fixed"].map((name) => ({ name, networks: ["default"] })),
    ];
    meta.releases[1].services = services;
    const lines = readyLines(meta, OWN_PROXY, undefined, {});
    const script = lines.slice(lines.findIndex((l) => l.startsWith("for svc in"))).join("\n");
    expect(script).toMatch(/^for svc in 'db' 'cache' 'mq' 'fixed'; do/);
    const fake = `cd() { :; }; dc() { case "$3" in db) echo nginx:1.27 ;; cache) echo ghcr.io/a/b:latest ;; mq) echo r:5000/c ;; fixed) echo foo@sha256:1 ;; esac; }
docker() { case "$5" in nginx:1.27) echo "mirror/nginx@sha256:m nginx@sha256:n" ;; ghcr.io/a/b:latest) echo "ghcr.io/a/b@sha256:g" ;; r:5000/c) echo "r:5000/c@sha256:c" ;; *) return 1 ;; esac; }
rm() { :; }`;
    expect(sh(`${fake}\n${script}`).stdout.split("\n").filter(Boolean)).toEqual([
      "PIN\tdb\tnginx@sha256:n",
      "PIN\tcache\tghcr.io/a/b@sha256:g",
      "PIN\tmq\tr:5000/c@sha256:c",
    ]);
    meta.releases[1].digests = { db: "nginx@sha256:n" };
    const other = readyLines(meta, OWN_PROXY, undefined, {}).join("\n");
    expect(other).not.toMatch(/for svc in/);
    expect(overrideYaml(meta, meta.releases[1])).toContain(`  "db":\n    image: "nginx@sha256:n"\n`);
  });

  test("counting the journal before it exists says nothing on stderr", () => {
    const jn = switchJournal("blog", "deploy blog", "''", true).before!.find((l) => l.startsWith("jn="))!;
    const r = sh(`${jn.replace("/opt/landfall/", "./")}; echo "$jn"`);
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
  });

  test("no split file to remove needs no sudo, even when Traefik's folder is missing", () => {
    const as = PRELUDE.split("\n").find((l) => l.startsWith("_as()"))!;
    const r = sh(`set -euo pipefail\nSUDO=false\n${as}\n${rmSplit("blog")}`);
    expect(r.code).toBe(0);
  });
});

describe("security", () => {
  test("harden: every part parses, runs only when named, and journals each change", async () => {
    scripts.length = envs.length = 0;
    await harden(server, ["ssh-options", "kernel", "time", "accounts", "secrets"]);
    const [script] = scripts;
    parses(script);
    expect(envs[0]).toMatchObject({
      H_SSH: false,
      H_FAIL2BAN: false,
      H_UPDATES: false,
      H_SSH_OPTIONS: true,
      H_KERNEL: true,
      H_TIME: true,
      H_ACCOUNTS: true,
      H_SECRETS: true,
    });
    for (const s of [
      `sshd_dropin /etc/ssh/sshd_config.d/01-landfall-options.conf "sshd: no empty passwords, no X11 forwarding" 'PermitEmptyPasswords no'`,
      "\nnet.ipv4.tcp_syncookies = 1\n",
      'record "kernel settings in /etc/sysctl.d/90-landfall.conf"',
      "record \"turned on time sync\" '$SUDO timedatectl set-ntp false'",
      'user_nopw "$u"',
      'record "only the owner reads $f"',
    ])
      expect(script).toContain(s);
  });

  test("harden fail2ban: points the web jails at the running Traefik before it starts fail2ban", async () => {
    scripts.length = 0;
    await harden(server, ["fail2ban"]);
    const [script] = scripts;
    parses(script);
    const part = script.slice(script.indexOf('if [ "$H_FAIL2BAN" = 1 ]'));
    expect(part.indexOf("f2b_web_refresh")).toBeGreaterThan(0);
    expect(part.indexOf("f2b_web_refresh")).toBeLessThan(part.indexOf('log "starting fail2ban"'));
  });

  test("the system probe parses", async () => {
    scripts.length = 0;
    reply.stdout = "root=1\n";
    await system(server);
    reply.stdout = "20260101120000\n";
    parses(scripts[0]);
    expect(scripts[0]).toContain("SYSCTL");
    expect(scripts[0]).toContain("-name node_modules -prune");
    expect(scripts[0]).toContain('case "$f" in *.pem|*.key)');
    expect(scripts[0]).toContain("/proc/sys/net/ipv4/tcp_syncookies");
  });
});
