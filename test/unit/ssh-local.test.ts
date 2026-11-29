import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { checkControlDir, stdinSafe } from "../../src/core/ssh/ssh";

const made: string[] = [];
const temp = () => {
  const d = fs.mkdtempSync(join(tmpdir(), "lf-mux-"));
  made.push(d);
  return d;
};
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test("the ssh socket dir is created private, and a loose one of ours is tightened", () => {
  const d = join(temp(), "landfall-1");
  expect(checkControlDir(d)).toBe(d);
  expect(fs.statSync(d).mode & 0o777).toBe(0o700);
  fs.chmodSync(d, 0o755);
  checkControlDir(d);
  expect(fs.statSync(d).mode & 0o777).toBe(0o700);
});

test("a symlink or a file in the socket dir's place is refused", () => {
  const base = temp();
  const target = join(base, "elsewhere");
  fs.mkdirSync(target, { mode: 0o700 });
  fs.symlinkSync(target, join(base, "link"));
  expect(() => checkControlDir(join(base, "link"))).toThrow(/not a directory/);
  fs.writeFileSync(join(base, "file"), "");
  expect(() => checkControlDir(join(base, "file"))).toThrow();
});

test("a command in the script that reads stdin cannot eat the rest of it", () => {
  const body = 'head -c 4096 >/dev/null || true\necho one\nread -r x || echo "stdin is empty"\necho two';
  const run = (input: string) => execFileSync("bash", ["-s"], { input }).toString();
  expect(run(`set -euo pipefail\n${body}\n`)).not.toContain("two");
  expect(run(stdinSafe(body, "set -euo pipefail"))).toBe("one\nstdin is empty\ntwo\n");
});
