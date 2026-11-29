import { S, http, render } from "./store";
import type { Job, JobInfo } from "./jobs";

// ---- following a job's output: the transport under the job panel ---------

/** As many lines as the server keeps of a job: a long one must not grow the page without end. */
export const MAX_LINES = 5000;
/** As many jobs as the server keeps (MAX_JOBS in src/ui/server/jobs.ts): older ones are gone there too. */
export const MAX_JOBS = 50;

/** Put an event's lines in place: `from` counts the job's lines from its start, the ones the server cut included. */
export function addLines(j: Pick<Job, "lines" | "base">, from: number, lines: string[]) {
  const at = from - j.base;
  if (at < 0 || at > j.lines.length) ((j.lines = []), (j.base = from));
  else j.lines.length = at;
  for (const l of lines) j.lines.push(l);
  if (j.lines.length > MAX_LINES) j.base += j.lines.splice(0, j.lines.length - MAX_LINES).length;
}

/** Drop the oldest finished jobs past MAX_JOBS; running jobs and the one on screen stay. */
export function pruneJobs(jobs: Map<string, Pick<Job, "info">>, shown: string | null, max = MAX_JOBS) {
  for (const [id, j] of jobs) {
    if (jobs.size <= max) break;
    if (j.info.code !== undefined && id !== shown) jobs.delete(id);
  }
}

/** The wait before the n-th try to pick a job up again: 1s, 2s, 4s … up to 30s. */
export const backoff = (n: number) => Math.min(30_000, 1000 * 2 ** n);

/** What the page does when a job's stream has news. */
export interface Follow {
  /** New lines or a new report arrived. */
  lines(j: Job): void;
  /** The job ended: j.info has its exit code. */
  done(j: Job): void;
}

/** Follow a job's output from what the page has, until it ends; a dropped stream picks up where it left off. */
export function follow(j: Job, on: Follow) {
  const es = new EventSource(`/api/jobs/${j.info.id}/events?from=${j.base + j.lines.length}`);
  j.es = es;
  es.onmessage = (e) => {
    const { from, lines, report } = JSON.parse(e.data);
    if (report) j.report = report;
    addLines(j, from, lines);
    j.tries = 0;
    if (j.offline) ((j.offline = false), render());
    on.lines(j);
  };
  es.addEventListener("done", (e) => {
    es.close();
    j.info = JSON.parse((e as MessageEvent).data) as JobInfo;
    j.report = j.info.report;
    on.done(j);
  });
  // A dropped connection while it still runs: ask the server why before following again.
  es.onerror = () => {
    es.close();
    setTimeout(() => resume(j, on), backoff(j.tries ?? 0));
  };
}

/** The page lost the stream: follow again, or say why it cannot. */
export function resume(j: Job, on: Follow) {
  if (j.info.code !== undefined) return;
  http(`/api/jobs/${j.info.id}`).then(
    () => follow(j, on),
    (e) => {
      const status = (e as { status?: number }).status;
      // The server forgot it (lf ui restarted, or more jobs ran since): how it ended is not known here.
      if (status === 404) return lose(j, "result unknown: lf ui no longer knows this job");
      // The session ended (lf ui restarted): nothing answers until this browser logs in again.
      if (status === 401) return lose(j, "not logged in: log in again via the lf ui link");
      // No answer at all: lf ui stopped, or the machine sleeps. Keep trying, less and less often.
      if (status === undefined && !j.offline) ((j.offline = true), render());
      j.tries = (j.tries ?? 0) + 1;
      setTimeout(() => resume(j, on), backoff(j.tries));
    },
  );
}

/** Stop following a job whose end the page cannot learn. */
function lose(j: Job, why: string) {
  j.lost = why;
  j.offline = false;
  j.info = { ...j.info, code: null };
  render();
}

/** Keep a job the page started or found on the server, within MAX_JOBS. */
export function keepJob(j: Job) {
  S.jobs.set(j.info.id, j);
  pruneJobs(S.jobs, S.job);
}
