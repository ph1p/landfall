import { spawnSync } from "node:child_process";
import { describe, expect, test } from "vitest";

describe("resultsOnly", () => {
  // In its own process: it replaces process.stdout.write for good.
  test("stdout holds only the JSON; this process's and its children's output goes to stderr", () => {
    const run = spawnSync(process.execPath, ["--import", "tsx", "test/unit/fixtures/results-only.ts"], { encoding: "utf8", timeout: 10000 });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual({ url: "https://blog.example.com" });
    expect(run.stderr).toContain("noise from this process");
    expect(run.stderr).toContain("noise from a child");
    expect(run.stderr).toContain("progress");
  });
});
