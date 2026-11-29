import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

// The tests' temp folders go under one folder per run, which the global teardown removes.
const tmp = fs.mkdtempSync(join(tmpdir(), "landfall-tests-"));

// Its own config, so vitest does not run from vite.config.ts's root (the lf ui page).
// GITHUB_ACTIONS and GITLAB_CI are blanked so a CI run's tests record deploys like a local run (ciRun).
// .claude/ holds agents' git worktrees: their copies of the tests are not this checkout's.
export default defineConfig({
  test: {
    env: { TMPDIR: tmp, GITHUB_ACTIONS: "", GITLAB_CI: "" },
    globalSetup: "test/unit/teardown.ts",
    exclude: [...configDefaults.exclude, ".claude/**"],
  },
});
