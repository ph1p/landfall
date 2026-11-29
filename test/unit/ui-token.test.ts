import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

const dir = fs.mkdtempSync(join(tmpdir(), "lf-token-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");

test("the ui token survives a restart; --rotate replaces it", async () => {
  const { token } = await import("../../src/ui/server/auth");
  const first = token();
  expect(first).toMatch(/^[0-9a-f]{48}$/);
  expect(token()).toBe(first);
  const rotated = token(true);
  expect(rotated).not.toBe(first);
  expect(fs.readFileSync(join(dir, "ui-token"), "utf8").trim()).toBe(rotated);
  expect(token()).toBe(rotated);
});
