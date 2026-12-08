import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import stringWidth from "string-width";
import { CliError, errorMessage, fail } from "./fail";

export { CliError, errorMessage, fail };

let stdinText: Promise<string> | undefined;
/**
 * All of stdin, for secrets passed as --*-stdin / `-` instead of on the command line (where `ps` shows them). Read once:
 * a command that runs on each server of a group gets the same text every time.
 */
export const readStdin = () =>
  (stdinText ??= (async () => {
    if (process.stdin.isTTY) fail('expected the value on stdin, e.g. printf %s "$SECRET" | lf …');
    let out = "";
    for await (const chunk of process.stdin) out += chunk;
    return out;
  })());
/** stdin as one secret: without the newline that `echo` or a here-string adds. */
export const readSecretStdin = async () => (await readStdin()).replace(/\r?\n$/, "");
/** --<name>-stdin's line, else --<name> (default: --password): undefined when neither was given. */
export const passwordOption = async (o: Record<string, any>, name = "password"): Promise<string | undefined> =>
  o[`${name}-stdin`] ? await readSecretStdin() : o[name];

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code: string) => (s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);

export const c = {
  bold: wrap("1"),
  dim: wrap("2"),
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  blue: wrap("34"),
  cyan: wrap("36"),
};

export const step = (msg: string) => console.error(`${c.cyan("==>")} ${c.bold(msg)}`);
export const ok = (msg: string) => console.error(`${c.green("✓")} ${msg}`);
export const info = (msg: string) => console.error(`  ${msg}`);
export const warn = (msg: string) => console.error(`${c.yellow("!")} ${msg}`);
/** What landfall found in a project: languages and framework in bold, its tools after them. */
export function showStack(stack: { label: string; role: string }[]) {
  if (stack.length) info(`detected: ${stack.map((t) => (t.role === "tooling" ? t.label : c.bold(t.label))).join(c.dim(" · "))}`);
}

/** Starts a marker line on stderr: what follows is JSON for the web UI, not text to show. */
export const REPORT = "\x1e";

/**
 * Tell the web UI (which runs lf as a job) a fact it acts on, such as a tunnel's address, instead
 * of it reading the text output. Outside a web job this prints nothing.
 */
export function report(data: Record<string, unknown>) {
  if (process.env.LANDFALL_REPORT) process.stderr.write(`${REPORT}${JSON.stringify(data)}\n`);
}

let assumeYes = false;
export const setAssumeYes = (v: boolean) => (assumeYes = v);
/** A person can answer prompts (TTY, no -y). */
export const interactive = () => !assumeYes && !!process.stdin.isTTY;
/** confirm can be answered: by a person, or by -y. */
export const canConfirm = () => assumeYes || !!process.stdin.isTTY;

export async function ask(question: string, def?: string): Promise<string> {
  if (assumeYes || !process.stdin.isTTY) {
    if (def !== undefined) return def;
    fail(`missing value for "${question}" (no TTY; pass it as a flag)`);
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = (await rl.question(`${c.blue("?")} ${question}${def ? c.dim(` (${def})`) : ""} `)).trim();
    return answer || def || "";
  } finally {
    rl.close();
  }
}

/** Like confirm, but defaults to no and never auto-accepts (-y, no TTY): for steps that can break things. */
export async function confirmRisky(question: string): Promise<boolean> {
  if (assumeYes || !process.stdin.isTTY) return false;
  return confirm(question, false);
}

/**
 * For changes that take something away. Without a terminal it refuses instead of assuming, unless -y.
 * With `typed`, the person has to type that name (for what cannot be undone).
 */
export async function confirmRemoval(question: string, typed?: string): Promise<void> {
  if (assumeYes) return;
  if (!process.stdin.isTTY) fail(`${question} Pass -y to confirm (no terminal to ask).`);
  if (typed) {
    if ((await ask(`${question} Type ${c.bold(typed)} to confirm:`)) !== typed) fail("cancelled");
  } else if (!(await confirm(question, false))) fail("cancelled");
}

export async function confirm(question: string, def = true): Promise<boolean> {
  if (assumeYes) return true;
  if (!process.stdin.isTTY) fail(`${question} Pass -y to confirm (no terminal to ask).`);
  const answer = (await ask(`${question} ${def ? "[Y/n]" : "[y/N]"}`, def ? "y" : "n")).toLowerCase();
  return answer.startsWith("y");
}

/** A local file a command writes: asks before it replaces one (default no), else fails with `other` (how to pick another). */
export async function confirmOverwrite(file: string, other: string) {
  if (existsSync(file) && !(await confirm(`${file} exists. Overwrite it?`, false))) fail(`${file} exists: ${other}`);
}

/** The real stdout's write while resultsOnly() is on; undefined while stdout is itself. */
let resultWrite: typeof process.stdout.write | undefined;

/**
 * For --json on a command that also builds, uploads and runs hooks: stdout carries the result alone.
 * Whatever else this process or a child it starts writes to stdout goes to stderr. printJson still reaches stdout.
 */
export function resultsOnly() {
  if (resultWrite) return;
  resultWrite = process.stdout.write;
  // Through process.stderr.write as it is at the time: the "waiting for" line wraps it to erase itself first.
  process.stdout.write = ((...a: Parameters<typeof process.stderr.write>) => process.stderr.write(...a)) as typeof process.stdout.write;
}

/** A child process's stdout: inherited, or stderr while resultsOnly() is on. */
export const childOut = (): "inherit" | 2 => (resultWrite ? 2 : "inherit");

/** --json output: indented, so it reads as well as it parses. */
export const printJson = (x: unknown) => {
  const s = JSON.stringify(x, null, 2);
  if (resultWrite) resultWrite.call(process.stdout, `${s}\n`);
  else console.log(s);
};

export function table(rows: string[][]) {
  if (!rows.length) return;
  // stringWidth ignores ANSI colors.
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => stringWidth(r[i] ?? ""))));
  for (const r of rows) {
    console.log(
      r
        .map((cell, i) => cell + " ".repeat(widths[i] - stringWidth(cell)))
        .join("  ")
        .trimEnd(),
    );
  }
}

export { ago } from "./ago";

/** `--dashboard-password` → `LANDFALL_SECRET_DASHBOARD_PASSWORD`. */
export const secretEnv = (flag: string) => `LANDFALL_SECRET_${flag.toUpperCase().replace(/-/g, "_")}`;
/** How a secret option is given without a terminal: `--<option>-stdin` or `$LANDFALL_SECRET_<OPTION>`. */
export const secretSources = (option: string) => `--${option}-stdin or $${secretEnv(option)}`;

/** Like ask, but nothing is echoed. `how` says how to give the value without a terminal (secretSources). */
export async function askSecret(question: string, how = "see --help for its -stdin option"): Promise<string> {
  if (assumeYes || !process.stdin.isTTY) fail(`missing value for "${question}" (no TTY; ${how})`);
  process.stderr.write(`${c.blue("?")} ${question} `);
  const stdin = process.stdin;
  stdin.setRawMode(true);
  stdin.resume();
  let value = "";
  try {
    return await new Promise<string>((done, reject) => {
      const onData = (buf: Buffer) => {
        for (const ch of buf.toString("utf8")) {
          if (ch === "\r" || ch === "\n") return (stdin.off("data", onData), done(value));
          if (ch === "\u0003") return (stdin.off("data", onData), reject(new CliError("cancelled")));
          if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
          else value += ch;
        }
      };
      stdin.on("data", onData);
    });
  } finally {
    stdin.setRawMode(false);
    stdin.pause();
    process.stderr.write("\n");
  }
}

export function openUrl(url: string) {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(cmd, [url], { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}

/** A line diff of a file landfall rewrites: the lines that differ, with one line of context, on stdout (or `out`). */
export function showDiff(file: string, before: string, after: string, out: (s: string) => void = console.log) {
  const a = before.split("\n");
  const b = after.split("\n");
  // Longest common subsequence, from the end: small files only (compose files).
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const lines: [" " | "-" | "+", string][] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) (lines.push([" ", a[i++]]), j++);
    else if (i < a.length && (j === b.length || lcs[i + 1][j] >= lcs[i][j + 1])) lines.push(["-", a[i++]]);
    else lines.push(["+", b[j++]]);
  }
  const near = (k: number) => lines.slice(Math.max(0, k - 1), k + 2).some(([t]) => t !== " ");
  out(c.bold(`--- ${file}`));
  let gap = false;
  lines.forEach(([t, l], k) => {
    if (t === " " && !near(k)) return void (gap = true);
    if (gap) out(c.dim("  …"));
    gap = false;
    out(t === "+" ? c.green(`+ ${l}`) : t === "-" ? c.red(`- ${l}`) : c.dim(`  ${l}`));
  });
}

/** The footer under a DNS listing when a row does not point at the server yet. */
export const dnsHint = (rows: { ok: boolean }[], ips: string[], noun: string) => {
  if (rows.some((r) => !r.ok)) console.error(c.dim(`\npoint an A record at ${ips.join(" or ")} for each ${noun}`));
};

/** `dns ok`, or where the name points instead. */
export const dnsLabel = (r: { ok: boolean; ips: string[] }) =>
  r.ok ? c.green("dns ok") : r.ips.length ? c.yellow(`dns → ${r.ips.join(", ")}`) : c.red("no dns");

/** The status a visitor gets over HTTPS, red for an error or a bad certificate. */
export function httpsLabel({ status, error, tls }: { status?: number; error?: string; tls?: { valid: boolean; error?: string } }) {
  if (!status) return c.red(`https ${error}`);
  if (tls && !tls.valid) return c.red(`https ${status}, certificate: ${tls.error}`);
  return (status < 400 ? c.green : status === 401 ? c.cyan : c.yellow)(`https ${status}`);
}
