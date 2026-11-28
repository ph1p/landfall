import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { analyze } from "../../src/core/site/analyze";
import {
  autoscaleBlocker,
  autoscaleCron,
  autoscaleLines,
  autoscaleMark,
  autoscaleNowScript,
  autoscaleScript,
  autoscaleView,
  DECIDE,
  withAutoscale,
} from "../../src/core/site/autoscale";
import { removeLines } from "../../src/core/site/lifecycle";
import type { Release, SiteMeta } from "../../src/core/site/meta";
import { overrideYaml } from "../../src/core/site/override";

const parses = (script: string) => execFileSync("bash", ["-n"], { input: script });
const release = (config: any): Release => {
  const a = analyze(config, "/x");
  expect(a.errors).toEqual([]);
  return { id: "1", at: "", services: a.services };
};
const meta = (
  m: Partial<SiteMeta> = {},
  config: any = { services: { web: { image: "w", "x-landfall": { port: 3000 } }, db: { image: "postgres" } } },
): SiteMeta => ({
  name: "blog",
  kind: "compose",
  domains: ["a.com"],
  current: "1",
  releases: [release(config)],
  createdAt: "",
  updatedAt: "",
  ...m,
});

const decide = (...args: (number | string)[]) =>
  execFileSync("bash", ["-c", `${DECIDE}\ndecide ${args.join(" ")}`])
    .toString()
    .trim();

describe("decide", () => {
  test("adds as many containers as bring each to its target", () => {
    // 2 containers at 300% together, 70% each: 5 bring each to 60%.
    expect(decide(2, 300, 70, 1, 10, 0)).toBe("5");
  });
  test("keeps the count within 10% of the target", () => {
    expect(decide(2, 150, 70, 1, 10, 1)).toBe("2");
    expect(decide(2, 120, 70, 1, 10, 1)).toBe("2");
  });
  test("removes one when one fewer would still be under 90%, only after the cooldown", () => {
    expect(decide(4, 100, 70, 1, 10, 1)).toBe("3");
    expect(decide(4, 100, 70, 1, 10, 0)).toBe("4");
  });
  test("stays within min and max", () => {
    expect(decide(2, 2000, 70, 1, 6, 0)).toBe("6");
    expect(decide(3, 0, 70, 3, 6, 1)).toBe("3");
    expect(decide(1, 0, 70, 2, 6, 0)).toBe("2");
  });
});

describe("autoscale.sh", () => {
  test("parses, runs every minute and skips while the site is locked", () => {
    const sh = autoscaleScript("blog");
    parses(sh);
    expect(sh).toContain("set -euo pipefail");
    expect(sh).toContain(`LOCK='/opt/landfall/sites/.blog.deploying'`);
    expect(sh).toContain("--no-recreate --scale");
    expect(autoscaleCron("blog")).toMatch(/^\* \* \* \* \* bash \/opt\/landfall\/sites\/blog\/autoscale\.sh .*# landfall autoscale blog:/);
    parses(autoscaleNowScript("blog"));
  });

  test("its sed changes only the marked count in the override", () => {
    const m = meta({ scale: { web: 2, db: 2 }, autoscale: { web: { min: 1, max: 5, cpu: 70 } } });
    const y = overrideYaml(m, m.releases[0]);
    expect(y).toContain("      replicas: 2 # lf autoscale web");
    expect(y).not.toContain("lf autoscale db");
    const sed = autoscaleScript("blog")
      .split("\n")
      .find((l) => l.trim().startsWith("sed -E"))!;
    const dir = mkdtempSync(join(tmpdir(), "lf-autoscale-"));
    const o = join(dir, "o.yaml");
    writeFileSync(o, y);
    execFileSync("bash", ["-c", `set -euo pipefail\n_put() { cat >"$1.tmp" && mv "$1.tmp" "$1"; }\nsvc=web want=4 o=${JSON.stringify(o)}\n${sed}`]);
    const after = readFileSync(o, "utf8");
    expect(after).toContain("      replicas: 4 # lf autoscale web");
    expect(after.match(/replicas: 2$/m)).toBeTruthy();
  });
});

describe("turning it on and off", () => {
  test("on writes the script and the crontab line; off removes both; neither does nothing", () => {
    const on = meta({ autoscale: { web: { min: 1, max: 4, cpu: 70 } } });
    const first = autoscaleLines(on, false).join("\n");
    expect(first).toContain("command -v crontab");
    expect(first).toContain("/opt/landfall/sites/blog/autoscale.sh");
    expect(first).toContain(autoscaleMark("blog"));
    expect(autoscaleLines(on, true).join("\n")).not.toContain("command -v crontab >/dev/null ||");
    const off = autoscaleLines(meta(), true).join("\n");
    expect(off).toContain("rmf '/opt/landfall/sites/blog/autoscale.sh'");
    expect(autoscaleLines(meta(), false)).toEqual([]);
    parses(["set -euo pipefail", ...autoscaleLines(on, false), ...autoscaleLines(meta(), true)].join("\n"));
  });

  test("withAutoscale clamps the count into the range and drops the key when none is left", () => {
    const m = meta({ scale: { web: 9 } });
    withAutoscale(m, { web: { min: 2, max: 4, cpu: 50 } });
    expect(m.autoscale).toEqual({ web: { min: 2, max: 4, cpu: 50 } });
    expect(m.scale).toEqual({ web: 4 });
    withAutoscale(m, { web: undefined });
    expect(m.autoscale).toBeUndefined();
    expect(m.scale).toEqual({ web: 4 });
  });

  test("removing the site removes its crontab line", () => {
    const m = meta({ autoscale: { web: { min: 1, max: 4, cpu: 70 } } });
    expect(removeLines(m).join("\n")).toContain(autoscaleMark("blog"));
    expect(removeLines(m, { keepDir: true }).join("\n")).toContain("'autoscale.sh'");
  });
});

describe("autoscaleBlocker", () => {
  test("refuses bad ranges and services that run only once", () => {
    const m = meta(
      {},
      {
        services: {
          web: { image: "w", container_name: "w", "x-landfall": { port: 3000 } },
          api: { image: "a", "x-landfall": { port: 4000, domains: ["api.a.com"] } },
        },
      },
    );
    expect(autoscaleBlocker(m, "nope", { min: 1, max: 2, cpu: 70 })).toMatch(/no service nope/);
    expect(autoscaleBlocker(m, "api", { min: 0, max: 2, cpu: 70 })).toMatch(/at least 1/);
    expect(autoscaleBlocker(m, "api", { min: 3, max: 2, cpu: 70 })).toMatch(/more than max/);
    expect(autoscaleBlocker(m, "web", { min: 1, max: 2, cpu: 70 })).toMatch(/container_name/);
    expect(autoscaleBlocker(m, "api", { min: 1, max: 2, cpu: 70 })).toBeUndefined();
  });
});

test("autoscaleView lists the rules with their counts, the crontab line and the log", () => {
  const v = autoscaleView(meta({ scale: { web: 3 }, autoscale: { web: { min: 1, max: 4, cpu: 70 } } }), "* * * * * x\n", "a\n\nb\n");
  expect(v).toEqual({ site: "blog", services: [{ service: "web", min: 1, max: 4, cpu: 70, replicas: 3 }], cron: "* * * * * x", log: ["a", "b"] });
});
