import { afterEach, describe, expect, test, vi } from "vitest";
import type { Job } from "../../src/ui/app/lib/jobs";

const http = vi.fn();
vi.mock("../../src/ui/app/lib/store", () => ({ S: { jobs: new Map(), job: null }, http: (...a: unknown[]) => http(...a), render: () => {} }));
const { addLines, backoff, follow, pruneJobs, resume, MAX_LINES } = await import("../../src/ui/app/lib/job-stream");

/** A stand-in for the browser's EventSource: the test plays the server. */
class FakeSource {
  static last: FakeSource;
  onmessage?: (e: { data: string }) => void;
  onerror?: () => void;
  done?: (e: { data: string }) => void;
  closed = false;
  constructor(public url: string) {
    FakeSource.last = this;
  }
  addEventListener(_: string, f: (e: { data: string }) => void) {
    this.done = f;
  }
  close() {
    this.closed = true;
  }
}
vi.stubGlobal("EventSource", FakeSource);

const job = (code?: number | null): Job => ({ info: { id: "j1", argv: ["ls"], code }, lines: [], base: 0, actions: [] });
const on = () => ({ lines: vi.fn(), done: vi.fn() });

afterEach(() => {
  vi.useRealTimers();
  http.mockReset();
});

describe("job lines", () => {
  test("follow on, start over after a gap, keep at most MAX_LINES", () => {
    const j = job();
    addLines(j, 0, ["a", "b"]);
    addLines(j, 2, ["c"]);
    expect(j).toMatchObject({ base: 0, lines: ["a", "b", "c"] });
    // Resent from 1: the page drops what it had from there.
    addLines(j, 1, ["B"]);
    expect(j.lines).toEqual(["a", "B"]);
    // The server cut lines the page never got: it starts over where they start.
    addLines(j, 10, ["k"]);
    expect(j).toMatchObject({ base: 10, lines: ["k"] });
    addLines(
      j,
      11,
      Array.from({ length: MAX_LINES + 5 }, (_, i) => String(i)),
    );
    expect(j.lines.length).toBe(MAX_LINES);
    expect(j.base + j.lines.length).toBe(11 + MAX_LINES + 5);
  });
});

describe("job list", () => {
  test("drops the oldest finished jobs, never a running one or the one on screen", () => {
    const jobs = new Map<string, Pick<Job, "info">>();
    const add = (id: string, code?: number) => jobs.set(id, { info: { id, argv: [], code } });
    add("a", 0);
    add("b");
    add("c", 1);
    add("d", 0);
    add("e", 0);
    pruneJobs(jobs, "c", 3);
    expect([...jobs.keys()]).toEqual(["b", "c", "e"]);
    // Nothing finished left to drop: it stays over the limit.
    pruneJobs(jobs, "e", 1);
    expect([...jobs.keys()]).toEqual(["b", "e"]);
  });

  test("waits longer after each failed try, up to 30s", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map(backoff)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe("following a job", () => {
  test("streams from what the page has and hands over the end", () => {
    const j = job();
    j.lines = ["a"];
    const o = on();
    follow(j, o);
    const es = FakeSource.last;
    expect(es.url).toBe("/api/jobs/j1/events?from=1");
    es.onmessage!({ data: JSON.stringify({ from: 1, lines: ["b"], report: { url: "u" } }) });
    expect(j).toMatchObject({ lines: ["a", "b"], report: { url: "u" } });
    expect(o.lines).toHaveBeenCalledWith(j);
    es.done!({ data: JSON.stringify({ id: "j1", argv: ["ls"], code: 0 }) });
    expect(es.closed).toBe(true);
    expect(j.info.code).toBe(0);
    expect(o.done).toHaveBeenCalledWith(j);
  });

  test("a dropped stream follows again once the server answers", async () => {
    vi.useFakeTimers();
    const j = job();
    const o = on();
    follow(j, o);
    const first = FakeSource.last;
    http.mockResolvedValue({});
    first.onerror!();
    expect(first.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect(http).toHaveBeenCalledWith("/api/jobs/j1");
    expect(FakeSource.last).not.toBe(first);
  });

  test("no answer: says lf ui is not reachable and tries again, less often", async () => {
    vi.useFakeTimers();
    const j = job();
    http.mockRejectedValue(new TypeError("Failed to fetch"));
    resume(j, on());
    await vi.advanceTimersByTimeAsync(0);
    expect(j).toMatchObject({ offline: true, tries: 1 });
    await vi.advanceTimersByTimeAsync(1999);
    expect(http).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(http).toHaveBeenCalledTimes(2);
    expect(j.tries).toBe(2);
    // Back: it follows again and the note goes away with the first lines.
    http.mockResolvedValue({});
    await vi.advanceTimersByTimeAsync(4000);
    FakeSource.last.onmessage!({ data: JSON.stringify({ from: 0, lines: ["x"] }) });
    expect(j).toMatchObject({ offline: false, tries: 0, lines: ["x"] });
  });

  test("a job the server forgot is of unknown result, not stopped; a lost session stops following", async () => {
    vi.useFakeTimers();
    const gone = job();
    http.mockRejectedValueOnce(Object.assign(new Error("no job j1"), { status: 404 }));
    resume(gone, on());
    await vi.advanceTimersByTimeAsync(0);
    expect(gone.lost).toMatch(/result unknown/);
    expect(gone.info.code).toBe(null);

    const out = job();
    http.mockRejectedValueOnce(Object.assign(new Error("not logged in"), { status: 401 }));
    resume(out, on());
    await vi.advanceTimersByTimeAsync(60_000);
    expect(out.lost).toMatch(/log in again via the lf ui link/);
    expect(http).toHaveBeenCalledTimes(2);
  });

  test("a finished job is not followed again", () => {
    resume(job(0), on());
    expect(http).not.toHaveBeenCalled();
  });
});
