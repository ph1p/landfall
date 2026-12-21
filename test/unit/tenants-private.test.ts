import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { BOOTSTRAP } from "../../src/core/server/bootstrap";
import { PRELUDE, ROOT } from "../../src/core/ssh/templates";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);

// PRELUDE runs it; stat is GNU's on the server, macOS's here.
function prelude(root: string) {
  const script = `
stat() { command stat -c %a "$3" 2>/dev/null || command stat -f %Lp "$3"; }
SUDO=""
${PRELUDE.replaceAll(ROOT, root)}`;
  const r = spawnSync("bash", ["-c", script]);
  expect(r.stderr.toString()).toBe("");
}

test("with tenants on, every script closes what others could read under the root dir again", () => {
  const root = join(fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lf-root-"))), "landfall");
  made.push(join(root, ".."));
  fs.mkdirSync(join(root, "tenants", "anna"), { recursive: true, mode: 0o755 });
  fs.mkdirSync(join(root, "repos"), { mode: 0o755 });
  fs.writeFileSync(join(root, "journal.log"), "", { mode: 0o644 });
  // An older landfall closed the stamp too.
  fs.writeFileSync(join(root, "landfall.json"), "{}", { mode: 0o640 });
  fs.chmodSync(root, 0o755);
  fs.chmodSync(join(root, "tenants"), 0o755);

  // No tenants: nothing changes.
  prelude(root);
  expect([mode(root), mode(join(root, "repos")), mode(join(root, "journal.log"))]).toEqual(["755", "755", "644"]);

  fs.writeFileSync(join(root, "tenants", "state.json"), "{}");
  prelude(root);
  expect(mode(root)).toBe("751");
  expect(mode(join(root, "repos"))).toBe("750");
  expect(mode(join(root, "journal.log"))).toBe("640");
  // The stamp opens: tenants read which landfall changed the server.
  expect(mode(join(root, "landfall.json"))).toBe("644");
  // tenants/ stays open: tenants find their own dir there.
  expect(mode(join(root, "tenants"))).toBe("755");
});

test("setup closes the dirs its install -d opened", () => {
  const i = BOOTSTRAP.indexOf("install -d -o");
  expect(i).toBeGreaterThan(0);
  expect(BOOTSTRAP.indexOf("tenants_private", i)).toBeGreaterThan(i);
});

// Scripts are built as PRELUDE + body; a body that starts with a comment once ran as `tenants_private#`.
test("PRELUDE ends with a newline", () => {
  expect(PRELUDE.endsWith("\n")).toBe(true);
});
