import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { configLogins, loginLines, withLogin } from "../../src/core/deploy/config-logins";
import { loadProject, saveProject } from "../../src/core/lib/project";
import { htpasswd } from "../../src/core/traefik/traefik";

const tmp = (env?: string) => {
  const d = fs.mkdtempSync(join(tmpdir(), "landfall-test-"));
  if (env !== undefined) fs.writeFileSync(join(d, ".env"), env);
  return d;
};
const users = (...list: { user?: string; password: string }[]) => ({ users: list });

afterEach(() => vi.unstubAllEnvs());

describe("logins of .landfall.json", () => {
  test("variables come from the shell, else from .env; the user defaults to admin", () => {
    vi.stubEnv("LF_T_A", "from-the-shell");
    const d = tmp(`LF_T_A=from-the-file\nLF_T_B="quoted $value"\nLF_T_WHO=bob\n`);
    const got = configLogins(users({ password: "${LF_T_A}" }, { user: "${LF_T_WHO}", password: "x-${LF_T_B}" }), d);
    expect(got.map((l) => [l.user, l.password])).toEqual([
      ["admin", "from-the-shell"],
      ["bob", "x-quoted $value"],
    ]);
    expect(got.some((l) => l.plain)).toBe(false);
  });

  test("an unset or empty variable of a password is missing, of a user an error", () => {
    vi.stubEnv("LF_T_EMPTY", "");
    expect(configLogins(users({ password: "${LF_T_EMPTY}" }), tmp())[0].missing).toEqual(["LF_T_EMPTY"]);
    expect(() => configLogins(users({ user: "${LF_T_NONE}", password: "longenough" }), tmp())).toThrow(/LF_T_NONE is not set/);
  });

  test("refuses what it cannot use, without printing the password", () => {
    const bad = (auth: any) => () => configLogins(auth, tmp());
    expect(bad([])).toThrow(/must be an object/);
    expect(bad({ form: "yes" })).toThrow(/form must be true or false/);
    expect(bad({ users: { anna: "x" } })).toThrow(/must be a list/);
    expect(bad(users({ user: "anna" } as any))).toThrow(/needs a "password"/);
    expect(bad(users({ user: "a:b", password: "longenough" }))).toThrow();
    expect(bad(users({ password: "longenough" }, { user: "admin", password: "longenough" }))).toThrow(/admin twice/);
    expect(bad(users({ password: "sh0rt" }))).toThrow(/^(?!.*sh0rt).*at least 8/);
  });

  test("a login named on the command line is left out", () => {
    expect(configLogins(users({ user: "anna", password: "${LF_T_NONE}" }), tmp(), "anna")).toEqual([]);
  });

  test("an unchanged password keeps its line, also for the other servers of a group", async () => {
    const line = await htpasswd("anna", "longenough");
    const logins = configLogins(users({ user: "anna", password: "longenough" }), tmp());
    expect(logins[0].plain).toBe(true);
    expect((await loginLines(logins, [{ server: "a" }, { server: "b", auth: [line] }])).lines).toEqual([line]);
    const old = await htpasswd("anna", "another-one");
    const { lines } = await loginLines(logins, [{ server: "a", auth: [old] }]);
    expect(lines[0]).toMatch(/^anna:\$2y\$/);
    expect(lines[0]).not.toBe(old);
  });

  test("without its variable a login the app has stays, and a new one fails", async () => {
    const logins = configLogins(users({ user: "anna", password: "${LF_T_NONE}" }), tmp());
    const auth = [await htpasswd("anna", "longenough")];
    expect(await loginLines(logins, [{ server: "a", auth }])).toMatchObject({ lines: [], kept: [{ user: "anna" }] });
    await expect(loginLines(logins, [{ server: "a", auth }, { server: "b" }])).rejects.toThrow(/LF_T_NONE.*: b has no login anna/);
  });

  test("withLogin replaces one user's line and keeps the order when nothing changed", () => {
    expect(withLogin(["a:1", "b:2"], "a:3")).toEqual(["b:2", "a:3"]);
    expect(withLogin(["a:1", "b:2"], "a:1")).toEqual(["a:1", "b:2"]);
    expect(withLogin(undefined, "a:1")).toEqual(["a:1"]);
  });

  test("an environment inherits them, and saving keeps the variable, not its value", () => {
    const d = tmp();
    const auth = { ...users({ user: "anna", password: "${LF_T_A}" }), form: true };
    saveProject(d, { name: "shop", domains: [], auth }, "");
    const staging = loadProject(d, "staging")!;
    expect(staging.auth).toEqual(auth);
    saveProject(d, staging, "staging");
    const file = JSON.parse(fs.readFileSync(join(d, ".landfall.json"), "utf8"));
    expect(file.auth).toEqual(auth);
    expect(file.environments.staging.auth).toBeUndefined();
  });
});
