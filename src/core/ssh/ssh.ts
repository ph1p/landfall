import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import fs from "node:fs";
import { hostname, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { Transform } from "node:stream";
import { envVar, expandHome, type Server } from "../lib/config";
import { bytes } from "../lib/format";
import type { Entry } from "../deploy/ignore";
import { LATEST_MIGRATION } from "./migrations";
import { shq } from "../lib/quote";
import { paths, remotePath, tenantEnv } from "./paths";
import { effectiveSsh } from "./sshconfig";
import { OLD_APPS, ROOT } from "./templates";
import { c, childOut, CliError, fail, REPORT } from "../lib/term";
import { OLD_LAYOUT as OLD_LAYOUT_WORDS, updateCommand, VERSION } from "../lib/version";

export { shq };

let quiet = false;
/** Dashboard mode: ssh never prompts and its stderr goes into the error instead of the screen. */
export const setQuiet = (v: boolean) => (quiet = v);
/** How to update this CLI; it depends only on the binary's path, so it is computed once. */
export const UPDATE = updateCommand();

export interface SshOpts {
  /** Allocate a TTY (interactive commands); "force" allocates one even when local stdin is not a terminal (ssh -tt). */
  tty?: boolean | "force";
  /** Never prompt for passwords; fail instead. */
  batch?: boolean;
  /** Skip connection multiplexing (needed to honestly test key auth). */
  noMux?: boolean;
}

/** LANDFALL_SSH_CONFIG points landfall (and the ssh it runs) at another config file, e.g. in tests. */
// ssh refuses a -F file that does not exist; until landfall writes the first Host block, there is nothing to read.
const sshConfigFlag = (f = envVar("SSH_CONFIG")) => (f ? ["-F", fs.existsSync(f) ? f : "/dev/null"] : []);

/** `user@host`, or just the host/alias when ssh config supplies the user. */
export const dest = (s: Server) => {
  // Last in the ssh args: a leading "-" would turn a host name into an option (-oProxyCommand=…).
  if (/^-|\s/.test(s.host) || (s.user && /^-|\s/.test(s.user))) fail(`not a server: ${s.user ? `${s.user}@` : ""}${s.host}`);
  return s.user ? `${s.user}@${s.host}` : s.host;
};

/** Flags that select the target (config file, port, key) — shared by ssh, ssh -G and ssh-copy-id. */
export function targetArgs(s: Server): string[] {
  const a = [...sshConfigFlag(), "-o", "StrictHostKeyChecking=accept-new"];
  if (s.port) a.push("-p", String(s.port));
  if (s.key) a.push("-i", expandHome(s.key), "-o", "IdentitiesOnly=yes");
  return a;
}

let muxDir: string | undefined;
/** Short, per-user socket dir: unix sockets cap at 104 bytes, which a long $HOME/.ssh can exceed. */
function controlDir() {
  if (!muxDir) muxDir = checkControlDir(join(process.platform === "darwin" ? "/tmp" : tmpdir(), `landfall-${userInfo().uid}`));
  return muxDir;
}

/**
 * The dir sits in a shared /tmp, where another user could create it first or put a symlink there:
 * it must be a real directory of ours that no one else can read or enter.
 */
export function checkControlDir(dir: string): string {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) fail(`${dir} is not a directory; remove it, landfall keeps its ssh sockets there`);
  const uid = process.getuid?.();
  if (uid === undefined) return dir;
  if (st.uid !== uid) fail(`${dir} belongs to another user (uid ${st.uid}); remove it, landfall keeps its ssh sockets there`);
  if (st.mode & 0o077) fs.chmodSync(dir, 0o700);
  return dir;
}

/** ssh's options without the destination: what rsync's -e takes. */
function sshOptions(s: Server, o: SshOpts = {}): string[] {
  const a = [...targetArgs(s), "-o", "ServerAliveInterval=15"];
  if (o.batch || quiet) a.push("-o", "BatchMode=yes", "-o", "ConnectTimeout=10");
  // Reuse one TCP/SSH session across the many calls a deploy makes.
  if (o.noMux) a.push("-o", "ControlPath=none");
  else a.push("-o", "ControlMaster=auto", "-o", `ControlPath=${controlDir()}/%C`, "-o", "ControlPersist=60");
  a.push(o.tty === "force" ? "-tt" : o.tty ? "-t" : "-T");
  return a;
}

const sshArgs = (s: Server, o: SshOpts = {}) => [...sshOptions(s, o), dest(s)];

/**
 * Close the multiplexed session to `s`, if one lingers (it keeps a login of that user alive).
 * "stop" lets the scripts running over it finish and only makes the next call log in anew.
 */
export function closeMux(s: Server, how: "exit" | "stop" = "exit"): Promise<void> {
  return new Promise((resolve) => {
    const args = [...targetArgs(s), "-o", `ControlPath=${controlDir()}/%C`, "-O", how, dest(s)];
    spawn("ssh", args, { stdio: "ignore" })
      .on("close", () => resolve())
      .on("error", () => resolve());
  });
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

// A captured run prints nothing while the server works: after a moment a "waiting for <host>" line says so,
// so a slow read never looks like a hang. Terminal only, on stderr, and gone once the run ends.
const STARTED = "landfall:started";
const waits = new Map<object, { host: string; since: number }>();
let ticker: NodeJS.Timeout | undefined;
let drawn = false;
const erase = () => drawn && ((drawn = false), origErr("\r\x1b[K"));
const origErr = (s: string) => origWrite.err.call(process.stderr, s);
const origWrite = { out: process.stdout.write, err: process.stderr.write };
// The writes in place when the line started, put back when it ends: resultsOnly() may have sent stdout to stderr.
let before = origWrite;
function draw() {
  const w = [...waits.values()].sort((a, b) => a.since - b.since)[0];
  const secs = w ? Math.round((Date.now() - w.since) / 1000) : 0;
  if (secs < 2) return void erase();
  origErr(`\r\x1b[K${c.dim(`  waiting for ${w.host}… ${secs}s`)}`);
  drawn = true;
}
function waitStart(key: object, host: string) {
  waits.set(key, { host, since: Date.now() });
  if (ticker) return;
  // Anything else written meanwhile goes on a clean line.
  const was = (before = { out: process.stdout.write, err: process.stderr.write });
  process.stdout.write = ((...a: Parameters<typeof process.stdout.write>) => (erase(), was.out.apply(process.stdout, a))) as typeof process.stdout.write;
  process.stderr.write = ((...a: Parameters<typeof process.stderr.write>) => (erase(), was.err.apply(process.stderr, a))) as typeof process.stderr.write;
  ticker = setInterval(draw, 1000);
  ticker.unref();
}
function waitEnd(key: object) {
  if (!waits.delete(key) || waits.size) return;
  clearInterval(ticker);
  ticker = undefined;
  erase();
  process.stdout.write = before.out;
  process.stderr.write = before.err;
}

function spawnP(
  cmd: string,
  args: string[],
  opts: SpawnOptions & { input?: string; capture?: boolean; silent?: boolean; waitFor?: string },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      ...opts,
      stdio: [opts.input !== undefined ? "pipe" : "inherit", opts.capture ? "pipe" : childOut(), quiet || opts.silent || opts.waitFor ? "pipe" : "inherit"],
    });
    let stdout = "";
    let stderr = "";
    // Decoded as a stream: a UTF-8 character split across two chunks stays whole.
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    // ssh may exit (no login, host down) before it read all its input: that shows in its exit code, not as EPIPE.
    child.stdin?.on("error", () => {});
    child.stdout?.on("data", (d) => (stdout += d));
    // waitFor: stderr is passed on line by line; the script's first line says the login is done (no prompt can follow).
    let part = "";
    const pass = (l: string) => {
      if (l === STARTED) return waitStart(child, opts.waitFor!);
      if (l === STALE) return void (stderr += l + "\n");
      stderr += l + "\n";
      process.stderr.write(l + "\n");
      // Counts the quiet since the last line, not since the start.
      const w = waits.get(child);
      if (w) w.since = Date.now();
    };
    child.stderr?.on("data", (d: string) => {
      if (!opts.waitFor) return void (stderr += d);
      const lines = (part + d).split("\n");
      part = lines.pop()!;
      lines.forEach(pass);
    });
    child.on("error", (e) => (waitEnd(child), reject(e)));
    child.on("close", (code) => {
      waitEnd(child);
      if (part) ((stderr += part), process.stderr.write(part));
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (opts.input !== undefined) child.stdin!.end(opts.input);
  });
}

/**
 * Non-interactive ssh gets a short PATH: Synology's Container Manager (and other add-on packages)
 * put docker in /usr/local/bin, which only login shells have.
 */
export const REMOTE_PATH = `PATH="$PATH:/usr/local/sbin:/usr/local/bin"`;
/** REMOTE_PATH, and for a tenant its Docker endpoint. */
export const remoteEnv = (s: Server) => (s.tenant ? `${REMOTE_PATH}; ${tenantEnv(s)}` : REMOTE_PATH);

/** Run an interactive command (or a login shell when cmd is empty). */
/** A shell or one command on `s`. A TTY when local stdin is one; `tty` forces one (ssh -tt) for full-screen or interactive commands. */
export async function sshExec(s: Server, cmd: string[] = [], o: { tty?: boolean } = {}): Promise<number> {
  const { code } = await spawnP(
    "ssh",
    [...sshArgs(s, { tty: o.tty ? "force" : process.stdin.isTTY }), ...(cmd.length ? [`${remoteEnv(s)};`, ...cmd.map((c) => remotePath(s, c))] : [])],
    {},
  );
  return code;
}

/** Runs a command over ssh without a terminal and hands each line of its output (stdout or stderr) to `line`. */
export function sshLines(s: Server, cmd: string, line: (l: string, err: boolean) => void): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", [...sshArgs(s), `${remoteEnv(s)};`, remotePath(s, cmd)], { stdio: ["ignore", "pipe", "pipe"] });
    for (const [stream, err] of [
      [child.stdout, false],
      [child.stderr, true],
    ] as const) {
      let part = "";
      stream.setEncoding("utf8");
      stream.on("data", (d: string) => {
        const lines = (part + d).split("\n");
        part = lines.pop()!;
        for (const l of lines) line(l, err);
      });
      stream.on("end", () => part && line(part, err));
    }
    child.on("error", reject);
    child.on("close", (code) => resolve(code ?? 1));
  });
}

/** Logs of one container (the proxy). */
export const dockerLogs = (s: Server, ctr: string, o: { tail?: string; follow?: boolean }) =>
  sshExec(s, [`docker logs --tail ${shq(o.tail ?? "100")} ${o.follow ? "-f " : ""}${shq(ctr)}`]);

/** Id of one landfall run in the journal: undo groups a run's changes by it. */
export const newRunId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/**
 * What the server journal credits a change to. One landfall invocation is one run;
 * the dashboard passes LANDFALL_RUN to its jobs so it can offer to undo them.
 */
export const journal = {
  run: process.env.LANDFALL_RUN || newRunId(),
  actor: `${userInfo().username}@${hostname().split(".")[0]}`,
  cmd: "",
};

let sudoPassword: string | undefined;
/** Passwords for one machine each, by sudoKey: what `lf ui` was given per server. They win over the run's own. */
const sudoByLogin = new Map<string, string>();
/**
 * One machine, whatever the user: the password given for a server also serves its admin login (`admin`), which is
 * the one that sudoes when the deploy login may not. A root login needs none; the shim leaves root alone.
 */
function sudoKey(s: Server) {
  // As ssh resolves it: an alias, the address and the root login for one machine share the password.
  const e = effectiveSsh(s);
  return `${e.hostname}:${e.port}`;
}
/**
 * The login's sudo password for this run (-K, $LANDFALL_SUDO_PASSWORD). It stays in memory: never stored,
 * never in argv; each script gets it on ssh's stdin and hands it to sudo through an askpass helper.
 */
export const setSudoPassword = (pw: string | undefined) => void (sudoPassword = pw || undefined);
/** One server's sudo password, for as long as this process runs (`lf ui`); undefined forgets it. */
export function setServerSudoPassword(s: Server, pw: string | undefined) {
  if (pw) sudoByLogin.set(sudoKey(s), pw);
  else sudoByLogin.delete(sudoKey(s));
}
/** Where the password a script on `s` gets comes from: given for this server, the run's own, or none. */
/** Every server's own password by machine, for a job `lf ui` starts: it may touch several servers (-g, `lf edge`). */
export const serverSudoPasswords = (): Record<string, string> | undefined => (sudoByLogin.size ? Object.fromEntries(sudoByLogin) : undefined);
/** The child's side of serverSudoPasswords: keys as the parent made them, from the same ssh config. */
export function setServerSudoPasswords(byMachine: Record<string, string> | undefined) {
  sudoByLogin.clear();
  for (const [k, pw] of Object.entries(byMachine ?? {})) sudoByLogin.set(k, pw);
}
export const sudoSource = (s: Server): "server" | "run" | undefined => (serverSudoPassword(s) ? "server" : sudoPassword ? "run" : undefined);
/** The password given for this server alone, not the run's. */
export const serverSudoPassword = (s: Server) => (sudoByLogin.size ? sudoByLogin.get(sudoKey(s)) : undefined);
/** The password scripts on `s` get: its own, else the run's (no server: the run's). */
export const givenSudoPassword = (s: Server | undefined) => (s && serverSudoPassword(s)) || sudoPassword;
export const hasSudoPassword = (s: Server) => !!givenSudoPassword(s);

/**
 * Shell that makes `sudo` and `sudo -n` answer with the password: a function in front of sudo whose askpass helper
 * prints it from the environment of that one sudo call. The helper file holds no secret.
 */
export const sudoShim = (pw: string) =>
  [
    `if [ "$(id -u)" -ne 0 ] && command -v sudo >/dev/null 2>&1; then`,
    `_lf_pw=${shq(pw)}`,
    `_lf_askpass=$(mktemp "\${TMPDIR:-/tmp}/landfall-askpass.XXXXXX")`,
    `trap 'rm -f -- "$_lf_askpass"' EXIT`,
    `printf '#!/bin/sh\\nprintf "%%s\\\\n" "$LANDFALL_SUDO_PASSWORD"\\n' >"$_lf_askpass"`,
    `chmod 700 "$_lf_askpass"`,
    // Leading options pass through but -n: with the password, sudo may ask (the helper answers).
    `sudo() {`,
    `  local _a=()`,
    `  while [ $# -gt 0 ] && [ "\${1#-}" != "$1" ]; do [ "$1" = -n ] || _a+=("$1"); shift; done`,
    `  LANDFALL_SUDO_PASSWORD="$_lf_pw" SUDO_ASKPASS="$_lf_askpass" command sudo -A \${_a[@]+"\${_a[@]}"} "$@"`,
    `}`,
    `fi`,
  ].join("\n");

/** The script with the sudo shim in front; run as root (o.sudo) it becomes a heredoc fed to sudo bash. */
function withSudo(input: string, pw: string | undefined, asRoot?: boolean): string {
  if (!pw) return input;
  const shim = `set -euo pipefail\n${sudoShim(pw)}\n`;
  return asRoot ? `${shim}sudo bash -s <<'__LANDFALL_SUDO__'\n${input}__LANDFALL_SUDO__\n` : shim + input;
}

export interface ScriptOpts {
  env?: Record<string, string | number | boolean | undefined>;
  capture?: boolean;
  /** Run the script as root through passwordless sudo. */
  sudo?: boolean;
  /** Nonzero exit codes the caller handles itself: returned instead of failing. */
  codes?: number[];
  /** Never prompt for a password, give up after 10s without a connection: for reads that are only a side note. */
  batch?: boolean;
  /** Runs on a server whose apps still sit in the layout of landfall before 1.0 (setup, its probes, lf server upgrade). */
  oldLayout?: boolean;
}

/**
 * Run a bash script on the server. The script travels over stdin, variables are
 * prepended as shell-quoted assignments so no value is ever interpolated raw.
 */
// Parallel first connections race for the ControlMaster socket, and each loser opens a session of its own.
// So the first call to a server runs alone and the rest wait for it; then they share its connection.
// ControlPersist=60 closes it after a minute idle, so a server counts as warm a little less than that.
// The wait ends after a few seconds anyway: the connection is up by then, and a slow or stuck first
// script (apt update, a hung docker) must not hold every other call to that server.
const warm = new Map<string, { ready: Promise<unknown>; until: number }>();
const WARM_MS = 50_000;
const GATE_MS = 3_000;

async function shared<T>(s: Server, run: () => Promise<T>): Promise<T> {
  const key = `${dest(s)}:${s.port ?? 22}`;
  const w = warm.get(key);
  if (w && Date.now() < w.until) {
    await w.ready;
    return run().finally(() => (w.until = Math.max(w.until, Date.now() + WARM_MS)));
  }
  const ready = run();
  const entry = { ready: Promise.race([ready.catch(() => {}), new Promise((r) => setTimeout(r, GATE_MS).unref())]), until: Infinity };
  warm.set(key, entry);
  try {
    return await ready;
  } finally {
    entry.until = Date.now() + WARM_MS;
  }
}

// A shared connection keeps the groups its login had. A user added to a group since (docker, by setup or by hand)
// would not have it there, and docker would answer "permission denied" until the connection idles out, which a
// polling web UI never lets happen. So a script first compares its groups with the user's, before it changes anything.
const STALE = "landfall:stale";
const STALE_CODE = 213;
/** Exit code of OLD_LAYOUT: the server keeps its apps where landfall before 1.0 did. */
const OLD_LAYOUT_CODE = 214;
/** A server still in the old layout would get a second copy of each app it deploys: refuse until lf server upgrade. */
const OLD_LAYOUT = `if [ -d ${OLD_APPS} ] && [ ! -L ${OLD_APPS} ]; then exit ${OLD_LAYOUT_CODE}; fi`;
/**
 * bash -s reads the script from stdin as it runs, so a command in it that reads stdin (ssh, docker exec, read)
 * would eat the rest of the script. One { } group is parsed whole before it runs, and its stdin is /dev/null.
 */
export const stdinSafe = (body: string, head = "") => `${head}\n{\n${body}\n} </dev/null\n`;

/** `say`: with the marker on stderr, where landfall reads stderr; else it would only show on the user's screen. */
const staleCheck = (say: boolean) =>
  `if [ "$(id -u)" -ne 0 ]; then _have=" $(id -G) "; for _g in $(id -G "$(id -un)" 2>/dev/null || true); do case "$_have" in *" $_g "*) ;; *) ${say ? `echo ${STALE} >&2; ` : ""}exit ${STALE_CODE} ;; esac; done; unset _have _g; fi`;

/** A tenant has no root: asking for a sudo password or another login would only hang or mislead. */
export const noRoot = (s: Server, what: string) => s.tenant && fail(`${what} needs root; ${s.host} is a tenant login, ask its admin`);

export async function runScript(s: Server, script: string, o: ScriptOpts = {}): Promise<RunResult> {
  if (o.sudo) noRoot(s, "this");
  const env = {
    LANDFALL_RUN: journal.run,
    LANDFALL_ACTOR: journal.actor,
    LANDFALL_CMD: journal.cmd,
    LANDFALL_REPORT: process.env.LANDFALL_REPORT,
    LANDFALL_CLI: VERSION,
    LANDFALL_MIGRATION: String(LATEST_MIGRATION),
    LANDFALL_UPDATE: UPDATE,
    ...o.env,
  };
  const header = Object.entries(env)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${shq(typeof v === "boolean" ? (v ? 1 : 0) : v!)}`)
    .join("\n");
  const waitFor = o.capture && process.stderr.isTTY && !quiet ? s.host : undefined;
  const pw = givenSudoPassword(s);
  const attempt = (check: string) =>
    shared(s, () =>
      spawnP("ssh", [...sshArgs(s, { batch: o.batch }), o.sudo && !pw ? "sudo -n bash -s" : "bash -s"], {
        input: withSudo(
          stdinSafe(
            `${check}\n${waitFor ? `echo ${STARTED} >&2\n` : ""}${remotePath(s, o.oldLayout ? script : `${OLD_LAYOUT}\n${script}`)}`,
            `set -euo pipefail\n${remoteEnv(s)}\n${header}`,
          ),
          pw,
          o.sudo,
        ),
        capture: o.capture,
        waitFor,
      }),
    );
  const piped = quiet || !!waitFor;
  let res = await attempt(staleCheck(piped));
  // Where stderr is ours to read, the exit code alone does not count: the script itself may have ended with it.
  if (res.code === STALE_CODE && (!piped || res.stderr.includes(STALE))) {
    await closeMux(s, "stop");
    // Once only, and unchecked: a server whose user database disagrees with its logins must not loop.
    res = await attempt("");
  }
  // Quiet runs capture stderr: pass the script's report lines on all the same. A waited-for run showed them already.
  const lines = waitFor ? [] : res.stderr.trim().split("\n");
  for (const l of lines) if (l.startsWith(REPORT)) process.stderr.write(l + "\n");
  if (res.code === OLD_LAYOUT_CODE && !o.oldLayout && !o.codes?.includes(res.code))
    fail(`${s.host} keeps its apps in ${paths(s).root}/sites, ${OLD_LAYOUT_WORDS}: ${s.tenant ? "ask its admin to run" : "run"} \`lf server upgrade\` first`);
  if (res.code !== 0 && !o.codes?.includes(res.code)) {
    const why = lines.filter((l) => !l.startsWith(REPORT)).at(-1);
    fail(`remote command failed on ${s.host} (exit ${res.code})${why ? `: ${why}` : ""}`);
  }
  return res;
}

/** Can we log in with keys alone? */
export async function canLogin(s: Server): Promise<boolean> {
  const { code } = await spawnP("ssh", [...sshArgs(s, { batch: true, noMux: true }), "true"], { capture: true, silent: true });
  return code === 0;
}

export interface Reach {
  /** ok: key login works · login: sshd answers but refuses the login · down: no ssh at all */
  state: "ok" | "login" | "down";
  detail: string;
  ms: number;
}

/** One key-only ssh login, so it also works through ProxyJump and where ICMP is blocked. */
export function reach(s: Server, timeout = 5): Promise<Reach> {
  const t0 = Date.now();
  // Our ConnectTimeout comes first: for -o options ssh keeps the first value.
  const args = [...targetArgs(s), "-o", `ConnectTimeout=${timeout}`, "-o", "BatchMode=yes", "-o", "ControlPath=none", "-T", dest(s), "true"];
  return new Promise((resolve) => {
    const done = (state: Reach["state"], detail: string) => resolve({ state, detail, ms: Date.now() - t0 });
    const child = spawn("ssh", args, { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    child.stderr!.on("data", (d) => (err += d));
    // ConnectTimeout covers the TCP connect only; a host that accepts and then stalls is cut here.
    const kill = setTimeout(() => child.kill(), (timeout + 5) * 1000);
    child.on("error", (e) => (clearTimeout(kill), done("down", e.message)));
    child.on("close", (code) => {
      clearTimeout(kill);
      const line =
        err
          .trim()
          .split("\n")
          .filter((l) => !l.startsWith("Warning: Permanently added"))
          .pop() ?? "";
      if (code === 0) done("ok", "key login works");
      else if (code === null) done("down", "no answer");
      else if (/resolve|not known|nodename|no address/i.test(line)) done("down", "host name not found");
      else if (/timed out|refused|no route|unreachable|network is down/i.test(line)) done("down", line.replace(/^ssh: /, ""));
      else done("login", line || `ssh exited ${code}`);
    });
  });
}

/**
 * Whether landfall logs in to s and has set it up there; the connection stays open for what follows.
 * ssh exits 255 for any failure of its own: only a refused login is "no-login", the rest (unreachable,
 * a changed host key) is an error with ssh's own words, since lf setup would not help.
 */
export async function setUpState(s: Server): Promise<"ready" | "bare" | "no-login"> {
  const { code, stderr } = await spawnP("ssh", [...sshArgs(s, { batch: true }), `test -d ${remotePath(s, ROOT)}`], { capture: true, silent: true });
  if (code !== 255) return code === 0 ? "ready" : "bare";
  if (/permission denied|too many authentication failures/i.test(stderr)) return "no-login";
  const why = stderr
    .trim()
    .split("\n")
    .filter((l) => !/^warning:/i.test(l))
    .at(-1);
  return fail(`cannot connect to ${s.host}${why ? `: ${why}` : ""}`);
}

/** Passes bytes through and, on a terminal, shows how many went so far (at most every 200 ms). */
function meter(label: string): Transform {
  const tty = process.stderr.isTTY;
  let n = 0;
  let last = 0;
  const show = () => process.stderr.write(`\r\x1b[2K  ${c.dim(`${label} ${bytes(n)}`)}`);
  return new Transform({
    transform(chunk: Buffer, _, done) {
      n += chunk.length;
      if (tty && Date.now() - last > 200) ((last = Date.now()), show());
      done(null, chunk);
    },
    flush(done) {
      if (tty) (show(), process.stderr.write("\n"));
      done();
    },
  });
}

let bsdtar: string[] | undefined;
/** bsdtar (macOS) would otherwise embed xattr headers GNU tar warns about. */
export async function bsdtarFlags(): Promise<string[]> {
  if (!bsdtar) {
    const { stdout } = await spawnP("tar", ["--version"], { capture: true });
    bsdtar = stdout.includes("bsdtar") ? ["--no-xattrs", "--no-mac-metadata", "--no-acls"] : [];
  }
  return bsdtar;
}

let localRsync: Promise<boolean> | undefined;
let rsync3 = false;
const hasRsync = () =>
  (localRsync ??= spawnP("rsync", ["--version"], { capture: true, silent: true }).then(
    (r) => ((rsync3 = /version 3\./.test(r.stdout)), r.code === 0),
    () => false,
  ));

/** How upload sent the files: rsync (only the changes) or tar (everything, and why). */
export type Sent = "rsync" | "tar" | "tar:no-local-rsync" | "tar:no-server-rsync";

/** NUL-separated, for tar --null -T - and rsync --from0 --files-from=-. */
const fileList = (list: Entry[]) => list.map((e) => `${e.path}\0`).join("");

/**
 * Uploads the `list` of localDir (see uploadList) to remoteDir. With a seed (the live release's copy on the
 * server), rsync sends only what changed.
 */
export async function upload(s: Server, localDir: string, remoteDir: string, list: Entry[], seed?: string): Promise<Sent> {
  remoteDir = remotePath(s, remoteDir);
  seed = seed && remotePath(s, seed);
  if (!fs.existsSync(localDir)) fail(`directory not found: ${localDir}`);
  const tar = async (sent: Sent) => (await tarUpload(s, localDir, remoteDir, list), sent);
  if (!seed) return tar("tar");
  if (!(await hasRsync())) return tar("tar:no-local-rsync");
  const { stdout } = await runScript(
    s,
    `if ! command -v rsync >/dev/null; then echo no-rsync; elif [ -d ${shq(seed)} ]; then mkdir -p ${shq(remoteDir)} && echo ok; fi`,
    { capture: true },
  );
  const answer = stdout.trim();
  if (answer === "no-rsync") return tar("tar:no-server-rsync");
  if (answer !== "ok") return tar("tar");
  // --copy-dest copies unchanged files from the seed: real copies, since landfall rewrites some release files in place.
  const shell = ["ssh", ...sshOptions(s)].map(shq).join(" ");
  // No -r: the list names every folder and file, and -r would send what it leaves out of a folder.
  const args = ["-lptz", "--from0", "--files-from=-", `--copy-dest=${seed}`, "-e", shell, `${localDir.replace(/\/*$/, "")}/`, `${dest(s)}:${remoteDir}/`];
  if (rsync3 && process.stdout.isTTY) args.unshift("--info=progress2");
  const rsync = spawn("rsync", args, { stdio: ["pipe", childOut(), "inherit"] });
  rsync.stdin!.on("error", () => {});
  rsync.stdin!.end(fileList(list));
  const code = await new Promise<number>((done, reject) => (rsync.on("error", reject), rsync.on("close", (c) => done(c ?? 1))));
  if (code !== 0) fail(`rsync failed (exit ${code})`);
  return "rsync";
}

async function tarUpload(s: Server, localDir: string, remoteDir: string, list: Entry[]) {
  // "." first: an empty list still makes a valid archive. --no-recursion before -T (GNU tar reads it in order).
  const tar = ["tar", ...(await bsdtarFlags()), "-czf", "-", "-C", localDir, "--no-recursion", "--null", "-T", "-"];
  await sshPipe(s, `mkdir -p ${shq(remoteDir)} && tar -xzof - -C ${shq(remoteDir)}`, tar, "up", `.\0${fileList(list)}`);
}

/**
 * Streams between this machine and a remote command: "up" pipes the local side into it, "down" pipes
 * its output into the local side. The local side is a command (argv) or a file.
 */
export async function sshPipe(s: Server, remote: string, local: string[] | { file: string }, dir: "up" | "down", input?: string) {
  // COPYFILE_DISABLE stops macOS bsdtar from adding ._ AppleDouble files.
  const env = { ...process.env, COPYFILE_DISABLE: "1" };
  const exit = (p: ChildProcess) => new Promise<number>((done) => p.on("close", (c) => done(c ?? 1)));
  const ssh = spawn("ssh", [...sshArgs(s), `${remoteEnv(s)}; ${remotePath(s, remote)}`], {
    stdio: dir === "up" ? ["pipe", childOut(), "inherit"] : ["ignore", "pipe", "inherit"],
  });
  const done: Promise<number>[] = [exit(ssh)];
  await new Promise<void>((resolve, reject) => {
    ssh.on("error", reject);
    if ("file" in local) {
      const f = dir === "up" ? fs.createReadStream(local.file) : fs.createWriteStream(local.file);
      f.on("error", reject);
      if (dir === "up") {
        ssh.stdin!.on("error", () => (f as fs.ReadStream).destroy());
        (f as fs.ReadStream).pipe(meter("sent")).pipe(ssh.stdin!);
        // A read error rejects above: ssh's exit is the whole result.
        done.push(Promise.resolve(0));
      } else {
        ssh.stdout!.pipe(meter("received")).pipe(f as fs.WriteStream);
        done.push(new Promise((ok) => f.on("close", () => ok(0))));
      }
    } else {
      const p = spawn(local[0], local.slice(1), {
        stdio: dir === "up" ? [input === undefined ? "ignore" : "pipe", "pipe", "inherit"] : ["pipe", childOut(), "inherit"],
        env,
      });
      p.on("error", reject);
      if (dir === "up" && input !== undefined) p.stdin!.end(input);
      // One end gone: stop the other, or it blocks on its full pipe and never exits.
      if (dir === "up") {
        ssh.stdin!.on("error", () => p.kill());
        p.stdout!.pipe(meter("sent")).pipe(ssh.stdin!);
      } else {
        p.stdin!.on("error", () => ssh.kill());
        ssh.stdout!.pipe(p.stdin!);
      }
      done.push(exit(p));
    }
    // Wait for both ends: one may exit 0 before the other reports that it failed halfway.
    Promise.all(done).then(([code, other]) => {
      if (code !== 0) reject(new CliError(`${dir === "up" ? "upload" : "download"} failed (exit ${code})`));
      else if (other !== 0) reject(new CliError(`${local instanceof Array ? local[0] : local.file} failed (exit ${other})`));
      else resolve();
    });
  });
}

/**
 * Shell snippet that writes `content` to `path` byte-exact (base64 avoids any quoting issues), through PRELUDE's
 * _put: atomically, and never readable by others before it has its mode.
 */
export const writeFileCmd = (path: string, content: string, mode = "644") =>
  `printf %s ${shq(Buffer.from(content).toString("base64"))} | base64 -d | _put ${shq(path)} ${mode}`;
