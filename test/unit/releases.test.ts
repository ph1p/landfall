import { describe, expect, test } from "vitest";
import { readAppLine, type AppMeta } from "../../src/core/app/meta";
import { oldReleases } from "../../src/core/app/releases";

const app = (current: string, ids: string[]) => ({ name: "blog", current, releases: ids.map((id) => ({ id, at: id, services: [] })) }) as unknown as AppMeta;
const ids = (m: AppMeta, o?: Parameters<typeof oldReleases>[1]) => oldReleases(m, o).map((r) => r.id);

describe("releases lf release rm deletes", () => {
  const m = app("20260103000000", ["20260101000000", "20260102000000", "20260103000000", "20260104000000"]);

  test("all but the live one, newest first", () => {
    expect(ids(m)).toEqual(["20260104000000", "20260102000000", "20260101000000"]);
  });

  test("--keep keeps the newest, and the live one anyway", () => {
    expect(ids(m, { keep: 1 })).toEqual(["20260102000000", "20260101000000"]);
    expect(ids(m, { keep: 3 })).toEqual(["20260101000000"]);
    expect(ids(m, { keep: 9 })).toEqual([]);
  });

  test("named ones, never the live one", () => {
    expect(ids(m, { ids: ["20260101000000", "20260103000000"] })).toEqual(["20260101000000"]);
  });
});

describe("app.json read from the server", () => {
  test("a broken or foreign one is no app", () => {
    expect(readAppLine('APP\t{"name":"blog","domains":[],"releases":[]}')?.name).toBe("blog");
    expect(readAppLine('APP\t{"name":"blog","domains":[],"releases":{}}')).toBeUndefined();
    expect(readAppLine('APP\t{"releases":[]}')).toBeUndefined();
    expect(readAppLine('APP\t{"name":"blog","domains":[],"releases":[{"id":"1"}]}')).toBeUndefined();
    expect(readAppLine("APP\t[]")).toBeUndefined();
    expect(readAppLine("APP\tnull")).toBeUndefined();
    expect(readAppLine('APP\t{"name":"old"}')).toBeUndefined();
  });
});
