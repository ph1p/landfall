import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { DISK_FINDERS, diskTips } from "../../src/core/server/disk-tips";
import type { DiskUsage } from "../../src/core/server/stats";

const MB = 1024 * 1024;
const GB = 1024 * MB;

function usage(over: Partial<DiskUsage> = {}): DiskUsage {
  return {
    root: true,
    disks: [{ mount: "/", total: 40 * GB, used: 10 * GB, available: 30 * GB }],
    landfall: 0,
    sites: [],
    journald: 0,
    docker: true,
    dockerDf: [],
    volumes: [],
    logs: [],
    ...over,
  };
}

describe("diskTips", () => {
  it("says nothing when nothing stands out", () => {
    expect(diskTips(usage())).toEqual([]);
  });

  it("orders the clean-ups by what they free and puts a full disk first", () => {
    const tips = diskTips(
      usage({
        disks: [{ mount: "/", total: 40 * GB, used: 36 * GB, available: 4 * GB }],
        dockerDf: [
          { type: "Images", count: 9, active: 3, size: 3 * GB, reclaimable: 1 * GB },
          { type: "Build Cache", count: 40, active: 0, size: 2 * GB, reclaimable: 2 * GB },
        ],
        volumes: [
          { name: "old", links: 0, size: 250 * MB },
          { name: "used", links: 1, size: 5 * GB },
        ],
        logs: [{ container: "a", size: 150 * MB }, { container: "b" }],
        sites: [{ name: "web", size: 900 * MB, releases: 5, releasesSize: 500 * MB }],
      }),
    );
    expect(tips[0].lf).toBeUndefined();
    expect(tips[0].text).toContain("90% full");
    expect(tips.slice(1).map((t) => t.lf)).toEqual([
      ["prune", "--all"],
      ["prune"],
      ["release", "rm", "web", "--keep", "2"],
      ["prune", "--volumes", "--dry-run"],
      ["prune", "--logs"],
    ]);
    expect(tips.find((t) => t.lf?.[0] === "release")?.frees).toBe(300 * MB);
  });

  it("skips small wins and sites with few releases", () => {
    const tips = diskTips(
      usage({
        dockerDf: [{ type: "Images", count: 2, active: 1, size: 300 * MB, reclaimable: 100 * MB }],
        sites: [{ name: "web", size: 2 * GB, releases: 2, releasesSize: 1 * GB }],
        journald: 200 * MB,
      }),
    );
    expect(tips).toEqual([]);
  });
});

describe("DISK_FINDERS", () => {
  it("are valid bash and change nothing", () => {
    for (const f of DISK_FINDERS) {
      execFileSync("bash", ["-n", "-c", f.cmd]);
      expect(f.cmd).not.toMatch(/\brm\b|-delete|>\s*\/(?!dev\/null)/);
    }
  });
});
