import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { routeLabels, routerLogin } from "../../src/core/app/traefik-labels";
import { OWN_PROXY, PRELUDE, ROOT } from "../../src/core/ssh/templates";
import { traefikCompose } from "../../src/core/traefik/compose";
import { ENABLE_LOGIN, LOGIN_DIR, LOGIN_FILES, LOGIN_SH } from "../../src/core/traefik/login-plugin";

const KEY = "k".repeat(64);
const svc = { name: "web", port: 3000, networks: [] } as any;
const route = { port: 3000, domains: ["a.test"], allow: ["10.0.0.0/8"], opts: { compress: true } } as any;
const meta = (form?: { key: string }) => ({ name: "blog", auth: ["anna:$2b$10$hash"], form });
const labels = (form?: { key: string }, split?: string, s = svc) => routeLabels("blog", s, route, OWN_PROXY, routerLogin(meta(form), s, 3000), split);
const routers = (l: Record<string, string>) => [...new Set(Object.keys(l).flatMap((k) => k.match(/routers\.([^.]+)\./)?.[1] ?? []))];
const chain = (l: Record<string, string>, r: string) => l[`traefik.http.routers.${r}.middlewares`];

test("without the login page the labels are basic auth only", () => {
  const l = labels();
  expect(routers(l)).toHaveLength(1);
  expect(JSON.stringify(l)).not.toContain("landfall-login");
});

test("with it, sessions are checked where basic auth was, and the page has its own router", () => {
  const l = labels({ key: KEY });
  const [r, ...more] = routers(l);
  expect(more.sort()).toEqual([`${r}-basic`, `${r}-login`]);
  expect(chain(l, r)).toBe(`${r}-allow,blog-auth-check,${r}-compress`);
  expect(chain(l, `${r}-basic`)).toBe(`${r}-allow,blog-auth,${r}-compress`);
  expect(chain(l, `${r}-login`)).toBe(`${r}-allow,blog-auth-form,blog-auth,blog-auth-issue`);
  // One above the router it stands in for: a longer rule of another app on the host still wins.
  expect(l[`traefik.http.routers.${r}-basic.priority`]).toBe(String(l[`traefik.http.routers.${r}.rule`].length + 1));
  expect(l["traefik.http.middlewares.blog-auth-check.plugin.landfall-login.users"]).toMatch(/^anna:[0-9a-f]{16}$/);
});

test("a split's match router asks for the session too", () => {
  const l = labels({ key: KEY }, "blog-split", { ...svc, match: { header: "X-Beta: 1" } });
  const match = routers(l).filter((r) => r.endsWith("-match"));
  expect(match).toHaveLength(2);
  for (const r of routers(l)) expect(chain(l, r)).toContain("blog-auth");
});

test("a meta from an overview, without its key, is never written", () => {
  expect(() => labels({ key: "" })).toThrow("has no key");
});

test("the plugin's lines go into every form of Traefik's compose file, once, and login_keep carries them over", () => {
  for (const o of [{ image: "traefik:v3" }, { image: "traefik:v3", hostNetwork: true }]) {
    const root = mkdtempSync(join(tmpdir(), "lf-login-"));
    const dir = join(root, "traefik");
    mkdirSync(dir);
    const file = join(dir, "docker-compose.yml");
    const fresh = traefikCompose(o as any);
    writeFileSync(file, fresh);
    const sh = (body: string) => {
      const script = `set -euo pipefail\n${PRELUDE}\n${LOGIN_SH}\n${body}`.replaceAll(ROOT, root);
      const r = spawnSync("bash", ["-c", script], { env: { ...process.env, FILE: file, LANDFALL_RUN: "run1" }, encoding: "utf8" });
      expect(r.stderr).toBe("");
      expect(r.status).toBe(0);
      return r.stdout;
    };
    expect(sh('login_keep "$FILE" <"$FILE"')).toBe(fresh);
    sh('login_install "$FILE"; login_install "$FILE"');
    const text = readFileSync(file, "utf8");
    expect(text.split("localPlugins.landfall-login.")).toHaveLength(2);
    expect(text.split(`./plugins/${LOGIN_DIR}:`)).toHaveLength(2);
    for (const [name, want] of Object.entries(LOGIN_FILES)) expect(readFileSync(join(dir, "plugins", LOGIN_DIR, name), "utf8")).toBe(want);
    writeFileSync(join(dir, "fresh.yml"), fresh);
    expect(sh(`login_keep "$FILE" <${join(dir, "fresh.yml")}`)).toBe(text);
  }
});

test("the script that loads it parses, and puts the file back before it fails", () => {
  expect(spawnSync("bash", ["-n"], { input: ENABLE_LOGIN, encoding: "utf8" }).stderr).toBe("");
  expect(ENABLE_LOGIN.indexOf('eval "$undo"')).toBeLessThan(ENABLE_LOGIN.lastIndexOf('record "loaded the login page'));
  expect(LOGIN_FILES["login.go"]).not.toContain("${");
});
