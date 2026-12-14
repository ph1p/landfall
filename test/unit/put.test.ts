import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { PRELUDE } from "../../src/core/ssh/templates";

let dir = "";
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-put-"));
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

// _put run for real in local bash, as the current user: the folder is writable, so no sudo.
function put(file: string, content: string, ...args: string[]) {
  const sh = `${PRELUDE}\nSUDO=""\nset -euo pipefail\n_put "$@"`;
  return spawnSync("bash", ["-c", sh, "bash", file, ...args], { input: content, encoding: "utf8" });
}
const mode = (f: string) => (fs.statSync(f).mode & 0o777).toString(8);

describe("_put", () => {
  test("writes a new file with mode 644, or the mode given", () => {
    const a = path.join(dir, "a.conf");
    const b = path.join(dir, "b.key");
    expect(put(a, "x=1\n").status).toBe(0);
    expect(put(b, "secret\n", "600").status).toBe(0);
    expect(fs.readFileSync(a, "utf8")).toBe("x=1\n");
    expect(mode(a)).toBe("644");
    expect(mode(b)).toBe("600");
  });

  test("keep: an existing file keeps its mode, a new one gets 644", () => {
    const f = path.join(dir, "sshd_config");
    fs.writeFileSync(f, "old\n", { mode: 0o600 });
    fs.chmodSync(f, 0o600);
    expect(put(f, "new\n", "keep").status).toBe(0);
    expect(fs.readFileSync(f, "utf8")).toBe("new\n");
    expect(mode(f)).toBe("600");
    const n = path.join(dir, "fresh");
    expect(put(n, "y\n", "keep").status).toBe(0);
    expect(mode(n)).toBe("644");
  });

  test("replaces the file instead of writing into it, and leaves no temp file behind", () => {
    const f = path.join(dir, "jail.local");
    fs.writeFileSync(f, "old\n");
    const before = fs.statSync(f).ino;
    expect(put(f, "new\n", "keep").status).toBe(0);
    expect(fs.statSync(f).ino).not.toBe(before);
    expect(fs.readdirSync(dir)).toEqual(["jail.local"]);
  });

  test("a failed write keeps the old file and removes the temp file", () => {
    const f = path.join(dir, "x.conf");
    fs.writeFileSync(f, "old\n");
    expect(put(f, "new\n", "not-a-mode").status).not.toBe(0);
    expect(fs.readFileSync(f, "utf8")).toBe("old\n");
    expect(fs.readdirSync(dir)).toEqual(["x.conf"]);
  });
});
