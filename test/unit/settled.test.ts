import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { PRELUDE } from "../../src/core/ssh/templates";

/**
 * Runs `settled 5` against stub dc and docker: `before` is each container's restart count right after up,
 * `after` its `Status Restarting RestartCount ExitCode Name` once the wait is over.
 */
function settled(containers: Record<string, { before: number; after: string }>, args = "") {
  const dir = fs.mkdtempSync(join(tmpdir(), "landfall-settled-"));
  const ids = Object.keys(containers);
  const stub = [
    `dc() { echo "$*" >${dir}/ps; printf '%s\\n' ${ids.join(" ")}; }`,
    `sleep() { touch ${dir}/slept; }`,
    `docker() {`,
    `  if [ "$1" = logs ]; then echo "log of \${@: -1}"; return; fi`,
    `  local c="\${@: -1}"`,
    `  case "$3" in`,
    `    '{{.RestartCount}}') case "$c" in ${ids.map((c) => `${c}) echo ${containers[c].before} ;;`).join(" ")} esac ;;`,
    `    *) [ -e ${dir}/slept ] || return 1; case "$c" in ${ids.map((c) => `${c}) echo '${containers[c].after}' ;;`).join(" ")} esac ;;`,
    `  esac`,
    `}`,
  ].join("\n");
  const r = spawnSync("bash", ["-c", `set -euo pipefail\n${PRELUDE}\n${stub}\nsettled 5 ${args}`], { env: { PATH: process.env.PATH } });
  const ps = fs.existsSync(join(dir, "ps")) ? fs.readFileSync(join(dir, "ps"), "utf8").trim() : "";
  return { status: r.status, err: r.stderr.toString(), ps };
}

describe("settled: containers keep running after a start", () => {
  test("running and not restarted passes; a one-shot job that exited 0 too", () => {
    const r = settled({ a1: { before: 0, after: "running false 0 0 motion-web-1" }, b2: { before: 0, after: "exited false 0 0 motion-migrate-1" } });
    expect(r.status).toBe(0);
    expect(r.err).not.toContain("last logs");
    expect(r.ps).toBe("ps -a -q");
  });

  test("a crash loop fails with the container's last logs", () => {
    const r = settled({ a1: { before: 0, after: "restarting true 2 1 motion-web-1" }, b2: { before: 0, after: "running false 0 0 motion-db-1" } });
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/motion-web-1 is restarting \(exit code 1, restarted 2 times\)/);
    expect(r.err).toContain("log of a1");
    expect(r.err).not.toContain("motion-db-1");
  });

  test("running again, but restarted since the start: fails", () => {
    const r = settled({ a1: { before: 0, after: "running false 3 0 motion-web-1" } });
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/motion-web-1 restarted 3 times 5 seconds after it started/);
  });

  test("a container that was restarted before keeps its count: passes", () => {
    expect(settled({ a1: { before: 4, after: "running false 4 0 motion-web-1" } }).status).toBe(0);
  });

  test("exited with an error and no restart policy: fails", () => {
    const r = settled({ a1: { before: 0, after: "exited false 0 101 motion-web-1" } });
    expect(r.status).toBe(1);
    expect(r.err).toMatch(/motion-web-1 exited with exit code 101/);
  });

  test("only the given services are looked at", () => {
    expect(settled({ a1: { before: 0, after: "running false 0 0 motion-web-1" } }, "'web'").ps).toBe("ps -a -q web");
  });
});
