import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

const scripts: string[] = [];
let answer = "";
/** rootVia's answer for one ssh user, where it differs from `answer`; a user listed here also logs in by key. */
const byUser: Record<string, string> = {};
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  canLogin: vi.fn(async (s: { user?: string }) => !!s.user && s.user in byUser),
  runScript: vi.fn(async (s: { user?: string }, script: string) => (scripts.push(script), { code: 0, stdout: byUser[s.user ?? ""] ?? answer, stderr: "" })),
}));

const dir = fs.mkdtempSync(join(tmpdir(), "lf-sudo-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh");
const { setServerSudoPassword, setSudoPassword, sudoShim } = await import("../../src/core/ssh/ssh");
const { adminLogin, ensureTools, rootVia } = await import("../../src/core/ssh/privilege");
const { PRELUDE } = await import("../../src/core/ssh/templates");

afterEach(() => {
  setSudoPassword(undefined);
  scripts.length = 0;
  for (const k of Object.keys(byUser)) delete byUser[k];
});

/** Runs the shim, then `body`, with a fake sudo that prints what the askpass helper says and the args it got. */
function withFakeSudo(body: string): string {
  const run = fs.mkdtempSync(join(tmpdir(), "lf-sudo-run-"));
  fs.mkdirSync(join(run, "bin"));
  fs.writeFileSync(join(run, "bin", "sudo"), `#!/bin/sh\n[ "$1" = -A ] || { echo "no -A"; exit 1; }\nshift\necho "pw=[$("$SUDO_ASKPASS")] args=[$*]"\n`, {
    mode: 0o755,
  });
  const out = execFileSync("bash", ["-c", `set -euo pipefail\n${sudoShim("s3cr'et $HOME")}\n${body}`], {
    env: { ...process.env, PATH: `${join(run, "bin")}:${process.env.PATH}`, TMPDIR: run },
  }).toString();
  // The helper is removed on exit; only the fake sudo stays.
  expect(fs.readdirSync(run)).toEqual(["bin"]);
  return out;
}

describe("sudo password", () => {
  test("sudo and sudo -n answer with the password through the helper", () => {
    if (process.getuid?.() === 0) return;
    const out = withFakeSudo(`sudo -n true\nsudo -n -u bob id\nx=$(sudo docker ps -n 3); echo "$x"\necho "env=[\${LANDFALL_SUDO_PASSWORD:-unset}]"`);
    expect(out).toBe(
      ["pw=[s3cr'et $HOME] args=[true]", "pw=[s3cr'et $HOME] args=[-u bob id]", "pw=[s3cr'et $HOME] args=[docker ps -n 3]", "env=[unset]", ""].join("\n"),
    );
  });

  test("the shim parses and quotes the password", () => {
    const shim = sudoShim("a'b");
    expect(shim).toContain(`_lf_pw='a'\\''b'`);
    execFileSync("bash", ["-n"], { input: shim });
  });

  test("rootVia reads the script's answer", async () => {
    answer = "sudo\n";
    expect(await rootVia({ host: "vps" })).toBe("sudo");
    answer = "\n";
    expect(await rootVia({ host: "vps" })).toBe("");
  });

  test("adminLogin without a terminal names -K", async () => {
    answer = "";
    await expect(adminLogin({ host: "vps", user: "deploy" }, "rebooting")).rejects.toThrow(/-K/);
  });

  test("adminLogin on a server without sudo names a root login, without asking", async () => {
    answer = "nosudo";
    await expect(adminLogin({ host: "vps", user: "deploy" }, "rebooting")).rejects.toThrow(/has no sudo.*--root-login/);
  });

  test("ensureTools does nothing when the tools are there", async () => {
    answer = "";
    await ensureTools({ host: "vps" }, [{ cmd: "git" }, { cmd: "jq" }], "for auto-deploy");
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("command -v 'git'");
  });

  test("pkg_install without root or sudo says how to install by hand", () => {
    if (process.getuid?.() === 0) return;
    const bin = fs.mkdtempSync(join(tmpdir(), "lf-nosudo-"));
    for (const t of ["id", "bash"])
      fs.symlinkSync(
        execFileSync("bash", ["-c", `command -v ${t}`])
          .toString()
          .trim(),
        join(bin, t),
      );
    const r = (() => {
      try {
        execFileSync("bash", ["-c", `set -euo pipefail\n${PRELUDE}\npkg_mgr() { echo apk; }\npkg_install jq`], { env: { PATH: bin }, stdio: "pipe" });
        return "";
      } catch (e: any) {
        return String(e.stderr);
      }
    })();
    expect(r).toContain("installing jq needs root");
    expect(r).toContain("apk add jq");
  });

  test("an admin login whose sudo wants a password is no root login: adminLogin asks for its password", async () => {
    // ops logs in by key, but may sudo only with a password: running root work through it would fail at sudo.
    byUser.ops = "";
    const s = { host: "gw", user: "deploy", admin: "ops" };
    await expect(adminLogin(s, "hardening")).rejects.toThrow(/ops is not root and may not sudo without a password/);
    // With the password for this machine, ops sudoes: the root work runs through it.
    byUser.ops = "sudo";
    setServerSudoPassword(s, "pw");
    try {
      expect(await adminLogin(s, "hardening")).toEqual({ ...s, user: "ops" });
    } finally {
      setServerSudoPassword(s, undefined);
    }
  });

  test("adminLogin keeps the login when sudo works", async () => {
    answer = "sudo";
    const s = { host: "vps", user: "deploy" };
    expect(await adminLogin(s, "rebooting")).toBe(s);
  });
});
