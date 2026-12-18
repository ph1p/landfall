import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { Job } from "../../src/core/lib/job";

/** The jobs startJob was asked for, newest last: what it got, and a hand to move it on. */
const started: { argv: string[]; opts: Record<string, unknown>; job: Job; changed: () => void }[] = [];

vi.mock("../../src/core/lib/job", async (orig) => ({
  ...(await orig<typeof import("../../src/core/lib/job")>()),
  startJob: (argv: string[], onChange: () => void, opts: Record<string, unknown>) => {
    const job: Job = { argv, lines: [], dropped: 0, report: {}, stop: () => {} };
    started.push({ argv, opts, job, changed: onChange });
    return job;
  },
}));

// Jobs look up their server's sudo password: never in the real config.
const cfgDir = fs.mkdtempSync(join(tmpdir(), "lf-ui-jobs-"));
process.env.LANDFALL_CONFIG_DIR = cfgDir;
process.env.LANDFALL_SSH_CONFIG = join(cfgDir, "ssh");

const { jobsApi, RETRY_MS, STALL_MS } = await import("../../src/ui/server/jobs");
const { trimOutput } = await import("../../src/core/lib/job");
const { failure } = await import("../../src/ui/server/http");

const policy = { validate: () => {}, mask: (a: string[]) => a };
const post = (path: string, body: unknown) =>
  new Request(`http://127.0.0.1/api/jobs${path}`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
// As the server calls it: what the route throws becomes an answer (server.ts).
const call = (r: Request, name?: string, sub?: string) => jobsApi(r, name, sub, policy).catch((e) => failure(e));

async function start(body: Record<string, unknown>) {
  const r = await call(post("", body));
  expect(r.status).toBe(200);
  const { id } = (await r.json()) as { id: string };
  return { id, ...started.at(-1)! };
}
const finish = (j: { job: Job; changed: () => void }, code: number | null) => ((j.job.code = code), j.changed());

afterEach(() => {
  vi.useRealTimers();
});

describe("job retries", () => {
  test("--force reruns a failed job with its passwords, until they are forgotten", async () => {
    vi.useFakeTimers();
    const j = await start({ argv: ["setup", "vps"], password: "pw", sudoPassword: "sp" });
    expect(j.opts).toMatchObject({ password: "pw", sudoPassword: "sp" });
    // Running: no retry yet.
    expect((await call(post(`/${j.id}/force`, {}), j.id, "force")).status).toBe(400);
    finish(j, 1);
    expect((await call(post(`/${j.id}/force`, {}), j.id, "force")).status).toBe(200);
    expect(started.at(-1)!.argv).toEqual(["setup", "vps", "--force"]);
    expect(started.at(-1)!.opts).toMatchObject({ password: "pw", sudoPassword: "sp" });
    vi.advanceTimersByTime(RETRY_MS);
    const gone = await call(post(`/${j.id}/force`, {}), j.id, "force");
    expect(gone.status).toBe(410);
    // The retry has its own copy: forgetting the first job's passwords left it alone.
    expect(started.at(-1)!.opts).toMatchObject({ password: "pw" });
  });

  test("a job that succeeded or was stopped forgets its passwords at once", async () => {
    const ok = await start({ argv: ["setup", "vps"], password: "pw" });
    finish(ok, 0);
    expect((await call(post(`/${ok.id}/force`, {}), ok.id, "force")).status).toBe(410);
    const stopped = await start({ argv: ["setup", "vps"], sudoPassword: "sp" });
    finish(stopped, null);
    expect((await call(post(`/${stopped.id}/force`, {}), stopped.id, "force")).status).toBe(410);
  });

  test("a job without passwords can always be forced", async () => {
    vi.useFakeTimers();
    const j = await start({ argv: ["rm", "blog"] });
    finish(j, 1);
    vi.advanceTimersByTime(RETRY_MS * 2);
    const r = await call(post(`/${j.id}/force`, {}), j.id, "force");
    expect(r.status).toBe(200);
    // Never twice.
    const again = started.at(-1)!;
    finish(again, 1);
    const { id } = (await r.json()) as { id: string };
    expect((await call(post(`/${id}/force`, {}), id, "force")).status).toBe(400);
  });

  test("the sudo retry hands over the new password beside the login one", async () => {
    vi.useFakeTimers();
    const j = await start({ argv: ["update"], password: "pw" });
    expect((await call(post(`/${j.id}/sudo`, { sudoPassword: "sp" }), j.id, "sudo")).status).toBe(400);
    finish(j, 1);
    expect((await call(post(`/${j.id}/sudo`, {}), j.id, "sudo")).status).toBe(400);
    expect((await call(post(`/${j.id}/sudo`, "{not json"), j.id, "sudo")).status).toBe(400);
    expect((await call(post(`/${j.id}/sudo`, { sudoPassword: "sp" }), j.id, "sudo")).status).toBe(200);
    expect(started.at(-1)!.argv).toEqual(["update"]);
    expect(started.at(-1)!.opts).toMatchObject({ password: "pw", sudoPassword: "sp" });
    vi.advanceTimersByTime(RETRY_MS);
    expect((await call(post(`/${j.id}/sudo`, { sudoPassword: "sp" }), j.id, "sudo")).status).toBe(410);
  });

  test("lf ui's own sudo password ($LANDFALL_SUDO_PASSWORD) serves jobs that bring none", async () => {
    const { setSudoPassword } = await import("../../src/core/ssh/ssh");
    setSudoPassword("ui");
    try {
      const j = await start({ argv: ["update"] });
      expect(j.opts.sudoPassword).toBe("ui");
      expect((await start({ argv: ["update"], sudoPassword: "sp" })).opts.sudoPassword).toBe("sp");
      // Not one the job brought: it has nothing to forget, and a failed one still offers the sudo retry.
      finish(j, 1);
      expect((await call(post(`/${j.id}/sudo`, { sudoPassword: "sp" }), j.id, "sudo")).status).toBe(200);
      expect(started.at(-1)!.opts.sudoPassword).toBe("sp");
    } finally {
      setSudoPassword(undefined);
    }
  });

  test("a server's own sudo password serves its jobs, and a retry can keep it once it worked", async () => {
    const { givenSudoPassword, setServerSudoPassword } = await import("../../src/core/ssh/ssh");
    const vps = { host: "vps" };
    setServerSudoPassword(vps, "vp");
    try {
      // Every job gets each server's own, by machine: one on several servers (-g, lf edge) sudoes on each with its own.
      const vpsJob = await start({ argv: ["update", "-s", "vps"], server: "vps" });
      expect(vpsJob.opts.sudoPassword).toBeUndefined();
      expect(Object.values(vpsJob.opts.sudoPasswords as object)).toEqual(["vp"]);
      // A password the job brings is the only one it gets.
      expect((await start({ argv: ["update", "-s", "vps"], server: "vps", sudoPassword: "sp" })).opts.sudoPasswords).toBeUndefined();
      setServerSudoPassword(vps, undefined);
      const j = await start({ argv: ["update", "-s", "vps"], server: "vps" });
      finish(j, 1);
      // Kept only once the retry worked with it: a failed one keeps nothing.
      expect((await call(post(`/${j.id}/sudo`, { sudoPassword: "bad", remember: true }), j.id, "sudo")).status).toBe(200);
      finish(started.at(-1)!, 1);
      expect(givenSudoPassword(vps)).toBeUndefined();
      expect((await call(post(`/${j.id}/sudo`, { sudoPassword: "good", remember: true }), j.id, "sudo")).status).toBe(200);
      finish(started.at(-1)!, 0);
      // Per machine: the admin login on the same host gets it too.
      expect(givenSudoPassword({ host: "vps", user: "ops" })).toBe("good");
    } finally {
      setServerSudoPassword(vps, undefined);
    }
  });

  test("a body that is not JSON is the client's mistake", async () => {
    const r = await call(post("", "{"));
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toContain("not JSON");
  });
});

describe("job events", () => {
  const dec = new TextDecoder();
  const events = (id: string, from: number, signal = new AbortController().signal) =>
    call(new Request(`http://127.0.0.1/api/jobs/${id}/events?from=${from}`, { signal }), id, "events");
  /** The next event's text. */
  const next = async (r: ReadableStreamDefaultReader<Uint8Array>) => {
    const { value, done } = await r.read();
    return done ? undefined : dec.decode(value);
  };
  const data = (s: string | undefined) => JSON.parse(s!.replace(/^data: /, ""));

  test("resumes where the job's output starts when lines were dropped, then says done", async () => {
    const j = await start({ argv: ["logs", "blog"] });
    j.job.lines.push("d", "e");
    j.job.dropped = 3;
    const r = (await events(j.id, 1)).body!.getReader();
    // Lines 1 and 2 are gone: the event says the lines start at 3.
    expect(data(await next(r))).toMatchObject({ from: 3, lines: ["d", "e"] });
    j.job.lines.push("f");
    j.changed();
    expect(data(await next(r))).toMatchObject({ from: 5, lines: ["f"] });
    finish(j, 0);
    const done = await next(r);
    expect(done).toMatch(/^event: done\n/);
    expect(JSON.parse(done!.split("data: ")[1])).toMatchObject({ id: j.id, code: 0 });
    expect(await next(r)).toBeUndefined();
  });

  test("a resume past the last line sends nothing but what comes next", async () => {
    const j = await start({ argv: ["logs", "blog"] });
    j.job.lines.push("a", "b");
    const r = (await events(j.id, 2)).body!.getReader();
    j.job.lines.push("c");
    j.changed();
    expect(data(await next(r))).toMatchObject({ from: 2, lines: ["c"] });
    await r.cancel();
  });

  test("a client that leaves stops getting the job's changes", async () => {
    const j = await start({ argv: ["logs", "blog"] });
    const abort = new AbortController();
    const r = (await events(j.id, 0, abort.signal)).body!.getReader();
    abort.abort();
    expect(await next(r)).toBeUndefined();
    // No listener left: a change after it is not sent anywhere, and does not throw.
    j.job.lines.push("late");
    expect(() => j.changed()).not.toThrow();
    // One that left before the stream started gets an empty one.
    const gone = new AbortController();
    gone.abort();
    expect(await next((await events(j.id, 0, gone.signal)).body!.getReader())).toBeUndefined();
  });

  test("a client that reads nothing gets no more queued, and loses the stream after a while", async () => {
    vi.useFakeTimers();
    const j = await start({ argv: ["logs", "blog"] });
    j.job.lines.push("x".repeat(300 * 1024));
    const r = (await events(j.id, 0)).body!.getReader();
    // The first event fills the stream's buffer: the next lines wait in the job.
    j.job.lines.push("y");
    j.changed();
    vi.advanceTimersByTime(STALL_MS);
    expect(data(await next(r)).lines).toHaveLength(1);
    expect(await next(r)).toBeUndefined();
  });

  test("a finished job answers its whole output and done at once", async () => {
    const j = await start({ argv: ["status"] });
    j.job.lines.push("x");
    finish(j, 2);
    const r = (await events(j.id, 0)).body!.getReader();
    expect(data(await next(r))).toMatchObject({ from: 0, lines: ["x"] });
    expect(await next(r)).toMatch(/"code":2/);
    expect(await next(r)).toBeUndefined();
  });
});

describe("job output", () => {
  const sized = (lines: string[]) => lines.reduce((n, l) => n + l.length + 1, 0);

  test("cuts lines from the front past the line count", () => {
    const job = { lines: ["a", "b", "c", "d"], dropped: 2 };
    const size = trimOutput(job, sized(job.lines), { lines: 3, chars: 1000 });
    expect(job).toEqual({ lines: ["b", "c", "d"], dropped: 3 });
    expect(size).toBe(sized(job.lines));
  });

  test("cuts lines from the front past the size, and keeps the last one however long", () => {
    const job = { lines: ["aaaa", "bbbb", "cccc"], dropped: 0 };
    let size = trimOutput(job, sized(job.lines), { lines: 100, chars: 10 });
    expect(job).toEqual({ lines: ["bbbb", "cccc"], dropped: 1 });
    expect(size).toBe(10);
    job.lines.push("x".repeat(50));
    size = trimOutput(job, size + 51, { lines: 100, chars: 10 });
    expect(job.lines).toEqual(["x".repeat(50)]);
    expect(job.dropped).toBe(3);
    expect(size).toBe(51);
  });
});
