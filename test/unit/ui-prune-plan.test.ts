import { expect, test } from "vitest";
import type { PrunePlan } from "../../src/core/server/reclaim";
import type { DiskUsage } from "../../src/core/server/stats";
import { pruneFlags, prunePlan } from "../../src/ui/app/views/prune-plan";

const M = 1024 * 1024;
const plan = (): PrunePlan => ({
  docker: true,
  all: false,
  images: [
    { id: "a", tags: [], size: 10 * M, created: "" },
    { id: "b", tags: ["x:1"], size: 20 * M, created: "", keep: "tagged" },
    { id: "c", tags: ["blog:r1"], size: 30 * M, created: "", keep: "release" },
    { id: "d", tags: ["blog:r2"], size: 30 * M, created: "", keep: "release" },
    { id: "e", tags: ["db"], size: 40 * M, created: "", keep: "used" },
  ],
  buildCache: 5 * M,
  networks: [],
  volumes: [
    { name: "small", size: 0 },
    { name: "big", size: 0 },
    { name: "owned", size: 0, keep: "site" },
  ],
  leftovers: [{ site: "old", size: 3 * M }],
});
const disk = {
  root: true,
  journald: 300 * M,
  volumes: [
    { name: "small", links: 0, size: 1 * M },
    { name: "big", links: 0, size: 7 * M },
    { name: "owned", links: 0, size: 50 * M },
  ],
  logs: [{ container: "a", size: 2 * M }, { container: "b" }],
} as DiskUsage;

test("the Clean up dialog's plan: what goes, what stays, what each box frees", () => {
  const p = plan();
  const got = prunePlan(p, disk);
  expect(got.images.map((i) => i.id)).toEqual(["a"]);
  expect(got.tagged.map((i) => i.id)).toEqual(["b"]);
  expect(got.keep).toBe("2 for rollback, 1 in use");
  // Volumes take the disk view's sizes, biggest first; one a site owns stays.
  expect(p.volumes!.map((v) => [v.name, v.size])).toEqual([
    ["owned", 50 * M],
    ["big", 7 * M],
    ["small", 1 * M],
  ]);
  expect(got.volumes.map((v) => v.name)).toEqual(["big", "small"]);
  expect(got.leftovers).toEqual([{ site: "old", size: 3 * M }]);
  expect(got.logs).toEqual({ root: true, size: 2 * M, journal: 300 * M });
  // Image a and the build cache; each box adds its part.
  expect(got.most({})).toBe(15 * M);
  expect(got.most({ all: true })).toBe(35 * M);
  expect(got.most({ volumes: true })).toBe(15 * M + 8 * M + 3 * M);
  // The journal keeps 100M.
  expect(got.most({ logs: true })).toBe(15 * M + 2 * M + 200 * M);
});

test("a plan with nothing kept, and the flags for the boxes", () => {
  const p = { ...plan(), images: [], volumes: undefined, leftovers: undefined };
  const got = prunePlan(p, { ...disk, logs: [] });
  expect(got.keep).toBe("");
  expect(got.volumes).toEqual([]);
  expect(got.most({ volumes: true, logs: true })).toBe(5 * M + 200 * M);
  expect(pruneFlags({})).toEqual([]);
  expect(pruneFlags({ all: true, logs: 1, volumes: "" })).toEqual(["--all", "--logs"]);
});
