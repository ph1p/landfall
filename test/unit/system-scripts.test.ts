import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "lf-system-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");

const scripts: string[] = [];
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  runScript: async (_s: unknown, script: string) => {
    scripts.push(script);
    return { code: 0, stdout: "", stderr: "" };
  },
}));
const { serviceAction, setHostname } = await import("../../src/core/server/system");
const { PRELUDE } = await import("../../src/core/ssh/templates");

const server = { host: "example.com" } as any;
const body = (s: string) => s.slice(s.indexOf(PRELUDE) + PRELUDE.length);

beforeEach(() => {
  scripts.length = 0;
});

describe("lf services", () => {
  test("starting fail2ban first points its web jails at the running Traefik; other services and stop do not", async () => {
    await serviceAction(server, "restart", "fail2ban");
    await serviceAction(server, "stop", "fail2ban");
    await serviceAction(server, "start", "nginx");
    for (const s of scripts) execFileSync("bash", ["-n"], { input: s });
    const restart = body(scripts[0]);
    expect(restart.indexOf("f2b_web_sync || true")).toBeGreaterThanOrEqual(0);
    expect(restart.indexOf("f2b_web_sync")).toBeLessThan(restart.indexOf("svc restart 'fail2ban'"));
    expect(body(scripts[1])).not.toContain("f2b_web_sync");
    expect(body(scripts[2])).not.toContain("f2b_web_sync");
  });
});

describe("lf hostname", () => {
  test("a failed write of /etc/hostname fails the command", async () => {
    await setHostname(server, "old", "new");
    // No hostnamectl, and _put fails: the script must stop before it journals the change.
    const sh = `${PRELUDE}\nSUDO=""\nset -euo pipefail\nhostnamectl() { return 1; }\n_put() { cat >/dev/null; return 1; }\nhostname() { :; }\nrecord() { echo recorded; }\n${body(scripts[0])}`;
    const r = spawnSync("bash", ["-c", sh], { encoding: "utf8" });
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain("recorded");
  });
});
