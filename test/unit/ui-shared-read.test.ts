import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

// server.ts pulls in the upload folder's module: a temp config, never the real ~/.config/landfall.
process.env.LANDFALL_CONFIG_DIR = fs.mkdtempSync(join(tmpdir(), "lf-shared-"));
const { sharedRead } = await import("../../src/ui/server/server");

test("the same read asked while it runs is answered once, each caller with its own body", async () => {
  let calls = 0;
  let finish!: () => void;
  const answer = () => {
    calls++;
    return new Promise<Response>((resolve) => (finish = () => resolve(Response.json({ n: calls }))));
  };
  const a = sharedRead("/api/servers/vps/stats", answer);
  const b = sharedRead("/api/servers/vps/stats", answer);
  // Another key is another read.
  const other = sharedRead("/api/servers/vps/stats?x=1", () => Promise.resolve(Response.json({ other: true })));
  finish();
  expect(calls).toBe(1);
  expect(await (await a).json()).toEqual({ n: 1 });
  expect(await (await b).json()).toEqual({ n: 1 });
  expect(await (await other).json()).toEqual({ other: true });
  // Once answered, the next one reads again.
  const c = sharedRead("/api/servers/vps/stats", answer);
  finish();
  expect(await (await c).json()).toEqual({ n: 2 });
  expect(calls).toBe(2);
});
