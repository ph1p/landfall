import { spawn } from "node:child_process";
import { REPORT, secretEnv } from "./term";
import { encodeJobInput, JOB_INPUT } from "./job-input";
import { MAX_LINES } from "./job-limits";

/** How to start this landfall again: node with the same flags (tsx loader in dev) and entry script. */
const self = (): string[] => [process.execPath, ...process.execArgv, process.argv[1]];

export { secretEnv };

export interface Job {
  argv: string[];
  lines: string[];
  /** Lines cut from the front to stay under MAX_LINES and MAX_OUTPUT: lines[0] is line number `dropped`. */
  dropped: number;
  /** Exit code once finished; null if it was stopped. */
  code?: number | null;
  stopped?: boolean;
  /** What the command told the UI through report(), merged. */
  report: Record<string, unknown>;
  stop(): void;
}

const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
const cleanups = new Set<() => Promise<unknown>>();
let stopping = false;
const stopped = (sig: keyof typeof SIGNALS) => {
  if (stopping) return;
  stopping = true;
  // Bounded: an unreachable server must not keep a stopped lf alive.
  setTimeout(() => process.exit(SIGNALS[sig]), 10_000).unref();
  if (cleanups.size) process.stderr.write("stopping: cleaning up first\n");
  void Promise.allSettled([...cleanups].map((f) => f())).then((done) => {
    for (const d of done) if (d.status === "rejected") process.stderr.write(`clean-up failed: ${d.reason?.message ?? d.reason}\n`);
    process.exit(SIGNALS[sig]);
  });
};

/**
 * Runs f when lf is stopped (Ctrl-C, the web UI's Stop, a closed terminal) before it is called off:
 * a signal skips finally blocks, so a deploy lock would stay for an hour. Returns the call-off.
 */
export function onStop(f: () => Promise<unknown>): () => void {
  // Only while there is something to clean up: lf ui and tunnels handle these signals their own way.
  if (!cleanups.size) for (const sig of Object.keys(SIGNALS)) process.on(sig, stopped);
  cleanups.add(f);
  return () => {
    cleanups.delete(f);
    if (!cleanups.size) for (const sig of Object.keys(SIGNALS)) process.off(sig, stopped);
  };
}

/**
 * In a job: stop it, and the ssh it started, once the lf ui that started it is gone. A job runs
 * detached (own session), so a killed UI or a closed terminal would otherwise leave it running,
 * e.g. a tunnel still holding its local port.
 */
export function exitWithParent() {
  const parent = Number(process.env.LANDFALL_PARENT);
  // Only this process watches: what it starts (another lf, say) has a different parent.
  delete process.env.LANDFALL_PARENT;
  if (!parent) return;
  setInterval(() => {
    if (process.ppid === parent) return;
    try {
      process.kill(-process.pid, "SIGTERM");
    } catch {
      process.exit(1);
    }
  }, 1000).unref();
}

const MAX_LINE = 10_000;
/** Characters of output a job keeps in all: 5000 long lines would be 50 MB, for each of up to 50 jobs. */
const MAX_OUTPUT = 2 * 1024 ** 2;
const clip = (l: string) => (l.length > MAX_LINE ? l.slice(0, MAX_LINE) + "…" : l);

/**
 * Cut lines from the front of `job.lines` until at most `max.lines` lines of at most `max.chars` characters
 * in all are left (the last line always stays), counting them in `dropped`. `size`: the characters lines
 * holds now, one more per line; returns it after the cut.
 */
export function trimOutput(job: Pick<Job, "lines" | "dropped">, size: number, max = { lines: MAX_LINES, chars: MAX_OUTPUT }): number {
  let cut = 0;
  while (cut < job.lines.length - 1 && (job.lines.length - cut > max.lines || size > max.chars)) size -= job.lines[cut++].length + 1;
  if (cut) job.dropped += job.lines.splice(0, cut).length;
  return size;
}

/**
 * Run `lf <argv>` as a child with piped output and no terminal, so it never
 * prompts: the web dashboard asks the questions before starting it.
 */
export function startJob(
  argv: string[],
  onChange: () => void,
  opts: { password?: string; sudoPassword?: string; sudoPasswords?: Record<string, string>; env?: Record<string, string>; cwd?: string } = {},
): Job {
  const input = encodeJobInput(argv, opts.sudoPassword, opts.sudoPasswords);
  const env: Record<string, string | undefined> = { ...process.env, NO_COLOR: "1", LANDFALL_REPORT: "1", LANDFALL_PARENT: String(process.pid), ...opts.env };
  // Only the password, where loginPassword reads it: the job sets up SSH_ASKPASS for the one ssh-copy-id that
  // needs it (ensureKeyLogin), so no other ssh it runs is forced through the askpass helper.
  if (opts.password) env.LANDFALL_PASSWORD = opts.password;
  // Own process group, so stopping it also stops the ssh it started (e.g. `logs -f`).
  const child = spawn(self()[0], [...self().slice(1), JOB_INPUT], { stdio: ["pipe", "pipe", "pipe"], env, cwd: opts.cwd, detached: true });
  child.stdin?.on("error", () => {}).end(input);
  const job: Job = {
    argv,
    lines: [],
    dropped: 0,
    report: {},
    stop() {
      if (job.code !== undefined) return;
      job.stopped = true;
      try {
        process.kill(-child.pid!, "SIGTERM");
      } catch {}
    },
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const changed = () => (timer ??= setTimeout(() => ((timer = undefined), onChange()), 50));
  // Characters job.lines holds, one more per line (trimOutput).
  let size = 0;
  const add = (l: string) => {
    job.lines.push(l);
    size += l.length + 1;
  };
  const reader = () => {
    let rest = "";
    return {
      push(chunk: string) {
        const parts = (rest + chunk).split("\n");
        rest = parts.pop()!;
        // A line that never ends must not grow without bound either.
        if (rest.length > MAX_LINE) (parts.push(rest), (rest = ""));
        // Progress output redraws with \r: keep only the final state of each line.
        for (const p of parts) {
          if (p.startsWith(REPORT)) {
            try {
              Object.assign(job.report, JSON.parse(p.slice(1)));
            } catch {}
            continue;
          }
          add(clip(p.slice(p.lastIndexOf("\r", p.length - 2) + 1).replace(/\r$/, "")));
        }
        // Once per chunk: a chunk of many short lines would otherwise splice the front once per line.
        size = trimOutput(job, size);
        changed();
      },
      flush: () => {
        if (rest) (add(clip(rest)), (size = trimOutput(job, size)));
      },
    };
  };
  const out = reader();
  const err = reader();
  child.stdout!.setEncoding("utf8").on("data", out.push);
  child.stderr!.setEncoding("utf8").on("data", err.push);
  child.on("error", (e) => {
    add(`error: ${e.message}`);
    job.code = 1;
    onChange();
  });
  // A multiplexed ssh hands its output to the shared ControlMaster, which outlives the stopped job and
  // keeps writing (`logs -f`): close our end, so it gets EPIPE and the job finishes.
  child.on("exit", () => job.stopped && (child.stdout!.destroy(), child.stderr!.destroy()));
  child.on("close", (code) => {
    out.flush();
    err.flush();
    job.code = job.stopped ? null : (code ?? 1);
    clearTimeout(timer);
    onChange();
  });
  return job;
}
