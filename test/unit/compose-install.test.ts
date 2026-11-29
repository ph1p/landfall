import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { COMPOSE_INSTALL, COMPOSE_PLUGIN } from "../../src/core/server/bootstrap";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// curl stubbed: the latest release redirects to v9.9.9, the binary is "BIN", its .sha256 is $SUM.
function install(sum: string) {
  const d = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lf-compose-")));
  made.push(d);
  const f = join(d, "plugins", "docker-compose");
  const script = `
log() { echo "log: $*"; }
record() { echo "record: $1"; }
docker() { echo 9.9.9; }
curl() {
  case "$*" in
    *-fsSLI*) echo https://github.com/docker/compose/releases/tag/v9.9.9 ;;
    *.sha256) printf '%s *docker-compose\\n' "$SUM" ;;
    *) while [ "$1" != -o ]; do shift; done; printf BIN >"$2"; echo "got $3" ;;
  esac
}
SUDO=""; LANDFALL_RUN=r1
${COMPOSE_INSTALL.replaceAll(COMPOSE_PLUGIN, f)}
compose_install`;
  const r = spawnSync("bash", ["-c", script], { env: { ...process.env, SUM: sum } });
  return { out: r.stdout.toString() + r.stderr.toString(), code: r.status, f };
}

const binSum = "9d8b3b1d3d6a4c7f0c0b8a0c69c34d5d8b38d0b6a0e1c4bfc5ab2fdb24e4b3e9";

test("the compose plugin is installed only when it matches the release's sha256", () => {
  const real = spawnSync("bash", ["-c", "printf BIN | { sha256sum 2>/dev/null || shasum -a 256; } | cut -d' ' -f1"]).stdout.toString().trim();
  const good = install(real);
  expect(good.code).toBe(0);
  expect(good.out).toContain("/download/v9.9.9/docker-compose-linux-");
  expect(fs.readFileSync(good.f, "utf8")).toBe("BIN");
  expect(good.out).toContain("record: installed docker compose");

  const bad = install(binSum);
  expect(bad.code).toBe(1);
  expect(bad.out).toContain("does not match its published sha256");
  expect(fs.existsSync(bad.f)).toBe(false);
  expect(fs.existsSync(bad.f + ".new")).toBe(false);
});
