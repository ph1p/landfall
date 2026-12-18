import { startJob, type Job } from "../../core/lib/job";
import { MAX_JOBS } from "../../core/lib/job-limits";
import { resolveServer, type Server } from "../../core/lib/config";
import { givenSudoPassword, newRunId, serverSudoPasswords } from "../../core/ssh/ssh";
import { keepSudoPassword } from "../../core/ssh/privilege";
import { bodyJson, failure, json } from "./http";
import { jobCwd } from "./local";

interface WebJob {
  id: string;
  argv: string[];
  shown: string[];
  server?: string;
  startedAt: string;
  job: Job;
  listeners: Set<() => void>;
  /**
   * As started, for a retry with --force or a sudo password: the page only sees the argv with passwords masked.
   * The passwords in it are forgotten once the job ends (see `forget`); `had` says which it started with.
   */
  opts: JobOpts;
  had: { password: boolean; sudoPassword: boolean };
  /** The server to keep this job's sudo password for, until lf ui stops, once the job succeeds with it. */
  remember?: Server;
}
type JobOpts = { server?: string; password?: string; sudoPassword?: string; cwd?: string };

/** How long a failed job keeps its passwords for a retry (--force, the sudo password). */
export const RETRY_MS = 10 * 60_000;

/** Drop a finished job's passwords: at once when it succeeded or was stopped, else after RETRY_MS. */
function forget(w: WebJob) {
  if (!w.had.password && !w.had.sudoPassword) return;
  const drop = () => {
    delete w.opts.password;
    delete w.opts.sudoPassword;
  };
  // Only a failed job offers a retry.
  if (w.job.code === 0 || w.job.code === null) return drop();
  setTimeout(drop, RETRY_MS).unref();
}

const GONE = `the password is no longer kept (${RETRY_MS / 60_000} minutes after the job ended): run the command again`;

/** The CLI supplies its parser policy; the UI server never imports CLI implementation modules. */
export interface JobArgsPolicy {
  validate(argv: string[]): void;
  mask(argv: string[]): string[];
}

/** Jobs running at once: each is a process with its own ssh connections. */
const MAX_RUNNING = 20;
const jobs = new Map<string, WebJob>();

/** Commands that make no sense without a terminal, or would start another dashboard. */
const NO_JOB = new Set(["ui", "web"]);

const tooMany = () => [...jobs.values()].filter((j) => j.job.code === undefined).length >= MAX_RUNNING;

/** The server a job runs on (by name; none named: the default), if there is one. */
function sudoServer(name: string | undefined): Server | undefined {
  try {
    return resolveServer(name).server;
  } catch {
    return undefined;
  }
}

function startWebJob(argv: string[], o: JobOpts, policy: JobArgsPolicy): WebJob {
  // The journal credits what the job changes to this id, so it can be undone as one.
  const id = newRunId();
  const listeners = new Set<() => void>();
  policy.validate(argv);
  let ended = false;
  const changed = () => {
    listeners.forEach((f) => f());
    if (w.job.code !== undefined && !ended) {
      ended = true;
      // Checked like one given in Settings: the job may have worked through a root key login, not sudo.
      if (w.job.code === 0 && w.remember && opts.sudoPassword) void keepSudoPassword(w.remember, opts.sudoPassword);
      forget(w);
    }
  };
  // A copy: a retry starts from these, and forgetting one job's passwords must not touch the other's.
  const opts = { ...o };
  const w: WebJob = {
    id,
    argv,
    shown: policy.mask(argv),
    server: o.server,
    startedAt: new Date().toISOString(),
    // A job that brings no sudo password of its own gets every server's (Settings, or remembered from a retry), so
    // one on several servers (-g, lf edge) sudoes on each with its own, else the one lf ui started with
    // ($LANDFALL_SUDO_PASSWORD). Only the job input carries them: opts and had stay as the page sent them, so a retry
    // still asks when it fails.
    job: startJob(argv, () => changed(), {
      ...opts,
      sudoPassword: opts.sudoPassword || givenSudoPassword(undefined),
      sudoPasswords: opts.sudoPassword ? undefined : serverSudoPasswords(),
      env: { LANDFALL_RUN: id },
    }),
    listeners,
    opts,
    had: { password: !!o.password, sudoPassword: !!o.sudoPassword },
  };
  jobs.set(id, w);
  for (const [old, j] of jobs) {
    if (jobs.size <= MAX_JOBS) break;
    if (j.job.code !== undefined) jobs.delete(old);
  }
  return w;
}

const jobInfo = (w: WebJob) => ({
  id: w.id,
  argv: w.shown,
  server: w.server,
  startedAt: w.startedAt,
  code: w.job.code,
  stopped: !!w.job.stopped,
  report: w.job.report,
});

export const jobList = () => [...jobs.values()].reverse().map(jobInfo);

export function stopJobs() {
  for (const w of jobs.values()) w.job.stop();
}

/** Output a stream holds that its client has not read yet; past it, new lines wait in the job instead. */
const STREAM_BUFFER = 256 * 1024;
/** A client that reads nothing for this long loses its stream; it resumes from what it got. */
export const STALL_MS = 30_000;

/**
 * Server-sent events: the job's lines from `from` on, then `done` with the exit code. Lines the job cut from its
 * front (`dropped`) are skipped: each event says where its lines start, and the page starts over from there.
 */
function jobEvents(w: WebJob, from: number, signal: AbortSignal): Response {
  const enc = new TextEncoder();
  let sent = from;
  let close = () => {};
  let push = () => {};
  let stall: ReturnType<typeof setTimeout> | undefined;
  const stream = new ReadableStream<Uint8Array>(
    {
      start(ctl) {
        let closed = false;
        let busy = false;
        const send = (s: string) => ctl.enqueue(enc.encode(s));
        // A slow page (or a stopped tab) must not have the job's whole output queued here: wait until it reads.
        const full = () => (ctl.desiredSize ?? 1) <= 0;
        push = () => {
          // enqueue hands a chunk to a waiting read and calls pull() right away: this push sends what is new.
          if (closed || busy) return;
          if (full()) {
            stall ??= setTimeout(close, STALL_MS);
            return;
          }
          busy = true;
          try {
            const { lines, dropped, code } = w.job;
            const start = Math.max(sent, dropped);
            if (dropped + lines.length > start) {
              sent = dropped + lines.length;
              send(`data: ${JSON.stringify({ from: start, lines: lines.slice(start - dropped), report: w.job.report })}\n\n`);
            }
            if (code !== undefined) {
              send(`event: done\ndata: ${JSON.stringify(jobInfo(w))}\n\n`);
              close();
            }
          } finally {
            busy = false;
          }
        };
        // Proxies and browsers drop silent connections; a comment line keeps `logs -f` open.
        const beat = setInterval(() => !full() && send(": beat\n\n"), 15000);
        close = () => {
          if (closed) return;
          closed = true;
          clearInterval(beat);
          clearTimeout(stall);
          w.listeners.delete(push);
          signal.removeEventListener("abort", close);
          try {
            ctl.close();
          } catch {}
        };
        // Gone before the stream started: abort would never fire.
        if (signal.aborted) return close();
        w.listeners.add(push);
        signal.addEventListener("abort", close);
        push();
      },
      // The page read what was queued: send what came meanwhile.
      pull() {
        clearTimeout(stall);
        stall = undefined;
        push();
      },
      cancel: () => close(),
    },
    new ByteLengthQueuingStrategy({ highWaterMark: STREAM_BUFFER }),
  );
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
}

const optional = (v: unknown, what: string) => {
  if (v !== undefined && v !== null && typeof v !== "string") throw new Error(`${what} must be a string`);
  return (v || undefined) as string | undefined;
};

export async function jobsApi(req: Request, name: string | undefined, sub: string | undefined, policy: JobArgsPolicy): Promise<Response> {
  const method = req.method;
  if (method === "POST" && !name) {
    const body = await bodyJson<{ argv?: unknown; server?: unknown; password?: unknown; sudoPassword?: unknown; cwd?: unknown }>(req);
    const argv = body.argv;
    if (!Array.isArray(argv) || !argv.length || !argv.every((a) => typeof a === "string") || NO_JOB.has(argv[0])) {
      return failure("argv must be a list of landfall arguments", 400);
    }
    if (tooMany()) return failure(`${MAX_RUNNING} jobs are already running: wait for one to finish or stop one`, 429);
    let opts: WebJob["opts"];
    try {
      opts = {
        server: optional(body.server, "server"),
        password: optional(body.password, "password"),
        sudoPassword: optional(body.sudoPassword, "sudoPassword"),
        cwd: jobCwd(body.cwd),
      };
    } catch (e) {
      return failure(e, 400);
    }
    return json(jobInfo(startWebJob(argv, opts, policy)));
  }
  const w = name ? jobs.get(name) : undefined;
  if (!w) return failure(name ? `no job ${name}` : "not found", 404);
  if (method === "GET" && sub === "events") return jobEvents(w, Number(new URL(req.url).searchParams.get("from")) || 0, req.signal);
  if (method === "GET" && !sub) return json({ ...jobInfo(w), lines: w.job.lines, from: w.job.dropped });
  if (method === "POST" && sub === "force") {
    if (w.job.code === undefined || w.argv.includes("--force")) return failure("only a finished job without --force", 400);
    if ((w.had.password && !w.opts.password) || (w.had.sudoPassword && !w.opts.sudoPassword)) return failure(GONE, 410);
    if (tooMany()) return failure("too many jobs running", 429);
    return json(jobInfo(startWebJob([...w.argv, "--force"], w.opts, policy)));
  }
  // The same job again with the login's sudo password (what -K asks for), handed over beside argv.
  if (method === "POST" && sub === "sudo") {
    const { sudoPassword, remember } = await bodyJson<{ sudoPassword?: unknown; remember?: unknown }>(req);
    if (w.job.code === undefined) return failure("only a finished job", 400);
    if (typeof sudoPassword !== "string" || !sudoPassword) return failure("no sudo password given", 400);
    if (w.had.password && !w.opts.password) return failure(GONE, 410);
    if (tooMany()) return failure("too many jobs running", 429);
    const again = startWebJob(w.argv, { ...w.opts, sudoPassword }, policy);
    // Kept for the server until lf ui stops, once the job worked and sudo takes it: a wrong one must not serve the next jobs.
    if (remember === true) again.remember = sudoServer(w.opts.server);
    return json(jobInfo(again));
  }
  if (method === "POST" && sub === "stop") {
    w.job.stop();
    return json(jobInfo(w));
  }
  return failure("not found", 404);
}
