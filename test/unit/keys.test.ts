import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { PRELUDE } from "../../src/core/ssh/templates";

const scripts: string[] = [];
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  runScript: async (_s: unknown, script: string) => {
    scripts.push(script);
    return { code: 0, stdout: "", stderr: "" };
  },
}));
const { addKey, removeKey } = await import("../../src/core/server/keys");
const { BOOTSTRAP } = await import("../../src/core/server/bootstrap");

const KEY = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq1sJ5bLJ8l9y8m1D1q9sE6l9qZ0j1x7hX1uQ2l3m4n a@b";
const me = os.userInfo().username;

// The PRELUDE helpers, run for real as the current user: as_owner then needs no root.
function run(home: string, code: string) {
  const sh = `${PRELUDE}\nhome_of() { printf %s ${JSON.stringify(home)}; }\nSUDO=""\nset -euo pipefail\n${code}`;
  return spawnSync("bash", ["-c", sh], { encoding: "utf8", env: { ...process.env, U: me, KEY } });
}

describe("authorized keys", () => {
  test("add and rm write as the key's user, never as root", async () => {
    scripts.length = 0;
    await addKey({ host: "x" } as any, "deploy", KEY);
    await removeKey({ host: "x" } as any, { user: "deploy", line: KEY, comment: "a@b", fingerprint: "SHA256:x" } as any);
    for (const s of scripts) {
      const body = s.slice(PRELUDE.length);
      expect(spawnSync("bash", ["-n"], { input: s }).status).toBe(0);
      expect(body).not.toMatch(/\$SUDO (tee|chown|chmod|mkdir)/);
    }
    expect(scripts[0]).toContain('record "authorized key $WHAT for $KEY_USER" "key_drop $(printf %q "$KEY_USER")');
    expect(scripts[1]).toContain('record "removed key $WHAT of $KEY_USER" "key_add $(printf %q "$KEY_USER")');
    const deploy = BOOTSTRAP.slice(BOOTSTRAP.indexOf('if [ -n "$DEPLOY_USER" ]'), BOOTSTRAP.indexOf('OWNER="$DEPLOY_USER"'));
    expect(deploy).toContain('key_add "$DEPLOY_USER" "$PUBKEY"');
    expect(deploy).not.toContain("authorized_keys");
  });

  test("key_add appends once, key_drop takes it out, both undo each other", () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lf-keys-")));
    const r = run(home, 'key_add "$U" "$KEY"; echo "new=$KEY_NEW"; key_add "$U" "$KEY"; echo "new=$KEY_NEW"; key_has "$U" "$KEY" && echo has');
    expect(r.stderr).toBe("");
    expect(r.stdout).toBe("new=1\nnew=0\nhas\n");
    const f = path.join(home, ".ssh/authorized_keys");
    expect(fs.readFileSync(f, "utf8")).toBe(`${KEY}\n`);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(home, ".ssh")).mode & 0o777).toBe(0o700);
    fs.appendFileSync(f, "ssh-ed25519 BBBB other\n");
    expect(run(home, 'key_drop "$U" "$KEY"; key_has "$U" "$KEY" || echo gone').stdout).toBe("gone\n");
    expect(fs.readFileSync(f, "utf8")).toBe("ssh-ed25519 BBBB other\n");
  });

  test("a symlinked authorized_keys or .ssh is refused, not followed", () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lf-keys-")));
    const target = path.join(home, "elsewhere");
    fs.writeFileSync(target, "keep\n");
    fs.mkdirSync(path.join(home, ".ssh"));
    fs.symlinkSync(target, path.join(home, ".ssh/authorized_keys"));
    for (const code of ['key_add "$U" "$KEY"', 'key_drop "$U" "keep"']) {
      const r = run(home, code);
      expect(r.status, code).not.toBe(0);
      expect(r.stderr).toContain("is a symlink");
    }
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
    // An old journal's undo (drop_line on the file) refuses the symlink too.
    const old = run(home, `drop_line ${JSON.stringify(path.join(home, ".ssh/authorized_keys"))} keep`);
    expect(old.status).not.toBe(0);
    expect(fs.readFileSync(target, "utf8")).toBe("keep\n");
  });
});
