import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import { allowChecks, allowConf, describeLogins, parseAllow, parsePasswordLogins, uncovered } from "../../src/core/server/password-logins";
import { HARDEN_SSH } from "../../src/core/server/bootstrap";
import { advise, allowEnv } from "../../src/core/server/security";
import { assess, parseProbe, type Wanted } from "../../src/core/server/inventory";
import { parseSystem } from "../../src/core/server/system";
import { PRELUDE, SSHD_ALLOW_CONF, SSHD_CONF } from "../../src/core/ssh/templates";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "lf-pw-"));
/** A fake command on PATH: name, then its shell body. */
const fake = (dir: string, name: string, body: string) => fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });

describe("password logins", () => {
  test("parses the shell check, most logins first", () => {
    expect(parsePasswordLogins(" root@203.0.113.7=3 backup@10.0.0.5=12 nonsense ")).toEqual([
      { user: "backup", addr: "10.0.0.5", count: 12 },
      { user: "root", addr: "203.0.113.7", count: 3 },
    ]);
    expect(parsePasswordLogins("")).toEqual([]);
    expect(describeLogins(parsePasswordLogins("root@203.0.113.7=1"))).toBe("root from 203.0.113.7 (1 login in 7 days)");
  });

  test("--allow-password takes user@address or user@network/bits, nothing else", () => {
    expect(parseAllow("root@203.0.113.7")).toEqual({ user: "root", addr: "203.0.113.7" });
    expect(parseAllow("monitor@10.0.0.0/24")).toEqual({ user: "monitor", addr: "10.0.0.0/24" });
    expect(parseAllow("prtg@2001:db8::5")).toEqual({ user: "prtg", addr: "2001:db8::5" });
    for (const bad of [
      "root",
      "@1.2.3.4",
      "root@",
      "root@300.1.1.1",
      "root@1.2.3.4/33",
      "root@example.com",
      "ro ot@1.2.3.4",
      "root@1.2.3.4/8/1",
      "a;b@1.2.3.4",
    ])
      expect(() => parseAllow(bad), bad).toThrow(/--allow-password/);
  });

  test("an exception covers its user from its address or network only", () => {
    const logins = parsePasswordLogins("root@203.0.113.7=3 root@10.0.0.9=2 backup@10.0.0.9=1");
    expect(uncovered(logins, [])).toHaveLength(3);
    expect(uncovered(logins, [parseAllow("root@203.0.113.7")]).map((l) => `${l.user}@${l.addr}`)).toEqual(["root@10.0.0.9", "backup@10.0.0.9"]);
    expect(uncovered(logins, [parseAllow("root@10.0.0.0/24"), parseAllow("root@203.0.113.7")]).map((l) => `${l.user}@${l.addr}`)).toEqual(["backup@10.0.0.9"]);
    expect(uncovered(logins, [parseAllow("root@10.0.1.0/24")])).toHaveLength(3);
  });

  test("the drop-in: one Match block per client, root gets its password back only where named", () => {
    const allow = [parseAllow("root@203.0.113.7"), parseAllow("monitor@10.0.0.0/24")];
    expect(allowConf(allow)).toBe(
      [
        "# managed by landfall — lf harden ssh --allow-password; lf undo removes it",
        "Match User root Address 203.0.113.7",
        "    PasswordAuthentication yes",
        "    PermitRootLogin yes",
        "Match User monitor Address 10.0.0.0/24",
        "    PasswordAuthentication yes",
        "",
      ].join("\n"),
    );
    expect(allowChecks(allow)).toBe("root 203.0.113.7\nmonitor 10.0.0.0");
    expect(allowEnv([])).toEqual({});
  });

  test("the shell check counts password logins from the journal, not clients that also use a key", () => {
    const bin = tmp();
    fake(
      bin,
      "journalctl",
      `[ "$*" = "-q -n 0" ] && exit 0
cat <<'LOG'
Accepted password for root from 203.0.113.7 port 59383 ssh2
Accepted password for root from 203.0.113.7 port 59384 ssh2
Accepted keyboard-interactive/pam for backup from 10.0.0.5 port 1 ssh2
Accepted password for alice from 192.0.2.9 port 2 ssh2
Accepted publickey for alice from 192.0.2.9 port 3 ssh2: ED25519 SHA256:x
Accepted publickey for dev from 203.0.113.7 port 4 ssh2: ED25519 SHA256:y
Failed password for root from 198.51.100.1 port 5 ssh2
LOG`,
    );
    const r = spawnSync("bash", ["-c", `${PRELUDE}\nSUDO=""\nset -euo pipefail\npassword_logins`], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(parsePasswordLogins(r.stdout)).toEqual([
      { user: "root", addr: "203.0.113.7", count: 2 },
      { user: "backup", addr: "10.0.0.5", count: 1 },
    ]);
  });
});

describe("harden ssh with exceptions", () => {
  test("the exceptions are written before passwords go off, and checked after", () => {
    const allow = HARDEN_SSH.indexOf("|| allow_passwords");
    const off = HARDEN_SSH.indexOf(`sshd_dropin ${SSHD_CONF}`);
    const verify = HARDEN_SSH.indexOf("|| allow_verify");
    expect(allow).toBeGreaterThan(0);
    expect(off).toBeGreaterThan(allow);
    expect(verify).toBeGreaterThan(off);
    expect(spawnSync("bash", ["-n"], { input: `${PRELUDE}\n${HARDEN_SSH}` }).status).toBe(0);
  });

  /**
   * allow_passwords and allow_verify for real, against a fake sshd: -t fails when BAD is set, -T -C answers
   * passwordauthentication yes for a client the drop-in names, and LEAK makes the drop-in change everyone's settings.
   */
  function run(env: Record<string, string>, call = "allow_passwords; allow_verify") {
    const dir = tmp();
    const conf = path.join(dir, "90-landfall-passwords.conf");
    fake(
      dir,
      "sshd",
      `conf=${JSON.stringify(conf)}
[ "$1" = -t ] && { [ -z "\${BAD:-}" ]; exit; }
spec=$3; u=\${spec#user=}; u=\${u%%,*}; a=\${spec##*addr=}
if [ -f "$conf" ] && grep -q "^Match User $u Address $a" "$conf"; then echo "passwordauthentication yes"; else echo "passwordauthentication no"; fi
if [ -f "$conf" ] && [ -n "\${LEAK:-}" ]; then echo "x11forwarding no"; else echo "x11forwarding yes"; fi`,
    );
    const fns = HARDEN_SSH.slice(HARDEN_SSH.indexOf("# What sshd applies"), HARDEN_SSH.lastIndexOf("harden_ssh\n")).replaceAll(SSHD_ALLOW_CONF, conf);
    const sh = `${PRELUDE}\nSUDO=""\nset -euo pipefail\nrecord() { echo "RECORD $1" >&2; }\nsshd_reload() { :; }\n${fns}\n${call}`;
    const r = spawnSync("bash", ["-c", sh], { encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LANDFALL_RUN: "run1", ...env } });
    return { ...r, conf: fs.existsSync(conf) ? fs.readFileSync(conf, "utf8") : undefined };
  }
  const prtg = allowEnv([parseAllow("root@203.0.113.7")]);

  test("writes the Match block, journals it and checks the client gets its password", () => {
    const r = run(prtg);
    expect(r.status, r.stderr).toBe(0);
    expect(r.conf).toContain("Match User root Address 203.0.113.7");
    expect(r.stderr).toContain("RECORD sshd: passwords only for root@203.0.113.7");
  });

  test("puts the old file back when sshd -t fails or the block would change other logins", () => {
    for (const env of [{ BAD: "1" }, { LEAK: "1" }] as Record<string, string>[]) {
      const r = run({ ...prtg, ...env });
      expect(r.status).toBe(1);
      expect(r.conf).toBeUndefined();
      expect(r.stderr).toContain("ssh hardening stopped before passwords went off");
    }
  });

  test("fails when sshd still refuses the client its password", () => {
    const r = run({ ...prtg, ALLOW_CHECK: "root 198.51.100.1" }, "allow_verify");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("sshd refuses passwords for root@198.51.100.1");
  });
});

describe("setup and lf security see password logins", () => {
  const want: Wanted = { sshPort: 22, loginUser: "root", deployUser: "deploy", firewall: true, harden: true, traefik: true };
  const probe = ["hardened=0", "password_auth=yes", "password_users=root ", "key_users=root ", "password_logins=root@203.0.113.7=336 "].join("\n");

  test("setup does not harden ssh while a client logs in with a password, unless an exception keeps it", () => {
    const harden = (w = want) => assess(parseProbe(probe), w).find((c) => c.part === "harden");
    expect(harden()).toMatchObject({ status: "conflict", detail: expect.stringContaining("root from 203.0.113.7 (336 logins in 7 days)") });
    expect(harden()!.detail).toContain("setup --allow-password root@203.0.113.7");
    expect(harden({ ...want, allowPassword: [parseAllow("root@203.0.113.0/24")] })).toMatchObject({
      status: "todo",
      detail: "keys only, passwords for root@203.0.113.0/24",
    });
  });

  test("lf security names the client and offers keys only with an exception for it", () => {
    const i = parseSystem(
      ["root=1", "user=root", "sshd_passwordauthentication=yes", "password_users=root ", "password_logins=root@203.0.113.7=336 "].join("\n"),
    );
    expect(i.security.passwordLogins).toEqual([{ user: "root", addr: "203.0.113.7", count: 336 }]);
    const [a] = advise(i, { name: "web", loginUser: "deploy" });
    expect(a.why).toContain("root from 203.0.113.7 (336 logins in 7 days) logged in with a password");
    expect(a.fix).toMatchObject({
      argv: ["harden", "ssh", "--allow-password", "root@203.0.113.7", "-s", "web"],
      confirm: expect.stringContaining("except root"),
    });
  });
});
