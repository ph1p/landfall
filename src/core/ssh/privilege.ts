import type { Server } from "../lib/config";
import { shq } from "../lib/quote";
import { canLogin, hasSudoPassword, noRoot, runScript, serverSudoPassword, setServerSudoPassword, setSudoPassword } from "./ssh";
import { effectiveSsh, sameMachineLogins } from "./sshconfig";
import { PRELUDE } from "./templates";
import { askSecret, c, fail, info, interactive } from "../lib/term";

/**
 * The first key login that works for root work and is not the login s already is: the alias s.rootAlias names,
 * root, the sudo admin, then other ~/.ssh/config aliases for the same machine (root first). A login counts only
 * if it is root or may sudo: without a password, or with the one given for this machine.
 */
export function rootLogin(s: Server, o: { fresh?: boolean } = {}): Promise<Server | undefined> {
  const key = JSON.stringify([s.host, s.port, s.user, s.admin, s.key, s.rootAlias, hasSudoPassword(s)]);
  const hit = tried.get(key);
  if (hit && !o.fresh && Date.now() - hit.at < TRIED_TTL) return hit.login;
  const login = tryRoot(s).catch((e) => (tried.delete(key), Promise.reject(e)));
  tried.set(key, { at: Date.now(), login });
  return login;
}

// Each try is an unmultiplexed ssh handshake, and the web UI asks on every facts and system load: remembered a while.
const TRIED_TTL = 10 * 60_000;
const tried = new Map<string, { at: number; login: Promise<Server | undefined> }>();

async function tryRoot(s: Server): Promise<Server | undefined> {
  // Another alias brings its own user, port and key from ~/.ssh/config.
  const via = (alias: string): Server => ({ ...s, host: alias, user: undefined, port: undefined, key: undefined });
  // A key that logs in is not enough: an admin whose sudo wants a password would fail at the first sudo.
  const rootWork = async (l: Server) => (await canLogin(l)) && ["root", "sudo"].includes(await rootVia(l));
  if (s.rootAlias && (await rootWork(via(s.rootAlias)))) return via(s.rootAlias);
  const me = effectiveSsh(s).user;
  for (const user of ["root", s.admin]) {
    if (user && user !== me && (await rootWork({ ...s, user }))) return { ...s, user };
  }
  for (const { alias } of sameMachineLogins(s)) {
    if (alias !== s.rootAlias && (await rootWork(via(alias)))) return via(alias);
  }
}

/** The server's admin login (`admin`), when it is another user than s's own and its key logs in. */
async function sudoAdmin(s: Server): Promise<Server | undefined> {
  const admin: Server = { ...s, user: s.admin };
  return s.admin && s.admin !== effectiveSsh(s).user && (await canLogin(admin)) ? admin : undefined;
}

/** Where to point landfall at a login that has root, for error messages. */
export const ROOT_HINT =
  "add a Host for root (or a sudo user) in ~/.ssh/config, name one with lf server config --root-login <ssh-alias>, or give the sudo password with -K ($LANDFALL_SUDO_PASSWORD)";

/**
 * How s gets root: it is root, it may sudo (without a password, or with the one given by -K), it may not sudo
 * without a password (""), or the server has no sudo at all ("nosudo": no password helps).
 */
export async function rootVia(s: Server): Promise<"root" | "sudo" | "nosudo" | ""> {
  const { stdout } = await runScript(
    s,
    `if [ "$(id -u)" = 0 ]; then echo root; elif ! command -v sudo >/dev/null 2>&1; then echo nosudo; elif sudo -n true 2>/dev/null; then echo sudo; fi`,
    { capture: true },
  );
  const v = stdout.trim();
  return v === "root" || v === "sudo" || v === "nosudo" ? v : "";
}

/**
 * The login that may run root commands: the server's own if it is root or has sudo, else root's key login.
 * In a terminal, a login whose sudo wants a password is asked for it once. Says on stderr how root is reached,
 * before anything runs.
 */
export async function adminLogin(s: Server, what: string): Promise<Server> {
  noRoot(s, what);
  const me = effectiveSsh(s).user;
  const via = await rootVia(s);
  if (via === "root") return s;
  if (via !== "sudo") {
    const other = await rootLogin(s);
    if (other) return (info(c.dim(`${what} runs as root: through the login ${effectiveSsh(other).user}@${other.host}`)), other);
    // No sudo on the server: a password cannot help, so do not ask for one.
    if (via === "nosudo")
      fail(
        `${what} needs root: ${me} is not root and ${s.host} has no sudo; add a Host for root in ~/.ssh/config, or name one with lf server config --root-login <ssh-alias>`,
      );
    // The admin login sudoes for s: its password is the one to ask for, not that of s's own login.
    const admin = await sudoAdmin(s);
    if (admin) {
      await askSudo(admin, what, `no root key login works either; ${ROOT_HINT}`);
      return (sudoNote(what, admin), admin);
    }
    await askSudo(s, what, `no root key login works either; ${ROOT_HINT}`);
  }
  return (sudoNote(what, s), s);
}

/**
 * The login on s that sudoes with the password given for s: s's own, else its admin login. Undefined when
 * neither does (a wrong password, or no sudo for them), and for a root login, which needs none.
 */
export async function sudoWith(s: Server): Promise<string | undefined> {
  if ((await rootVia(s)) === "sudo") return effectiveSsh(s).user;
  const admin = await sudoAdmin(s);
  if (admin && (await rootVia(admin)) === "sudo") return effectiveSsh(admin).user;
}

/**
 * Keep pw as s's own sudo password (`lf ui`, until it stops) if sudo takes it: the login that sudoes with it, else
 * undefined, and the password s had before stays.
 */
export async function keepSudoPassword(s: Server, pw: string): Promise<string | undefined> {
  const before = serverSudoPassword(s);
  setServerSudoPassword(s, pw);
  const user = await sudoWith(s).catch(() => undefined);
  if (!user) setServerSudoPassword(s, before);
  return user;
}

/** Says, before it runs, that `what` gets root through sudo. */
export const sudoNote = (what: string, s: Server) =>
  info(c.dim(`${what} runs as root: sudo as ${effectiveSsh(s).user}${hasSudoPassword(s) ? " with the password given" : ""}`));

/**
 * For a login that may not sudo without a password: ask once for its sudo password and check it.
 * Fails, naming `how`, without a terminal, when a password was given already, or when sudo refuses it.
 */
export async function askSudo(s: Server, what: string, how = ROOT_HINT) {
  noRoot(s, what);
  const me = effectiveSsh(s).user;
  if (hasSudoPassword(s) || !interactive())
    fail(`${what} needs root: ${me} is not root and may not sudo${hasSudoPassword(s) ? " with the password given" : " without a password"}; ${how}`);
  setSudoPassword(await askSecret(`${what} needs root. sudo password for ${me}@${s.host} (kept for this run only):`));
  if ((await rootVia(s)) === "sudo") return;
  setSudoPassword(undefined);
  fail(`sudo refused ${me} on ${s.host}: wrong password, or ${me} may not use sudo; ${how}`);
}

/** A tool a command needs on the server, and the package that brings it (default: the command's name). */
export interface Tool {
  cmd: string;
  pkg?: string;
}

/**
 * Installs the tools s lacks, as root (adminLogin: root's key login, sudo, or -K's password), journaled with no undo.
 * Checks first as s, so nothing asks for root when every tool is there. Fails with the way to get root when none works.
 */
export async function ensureTools(s: Server, tools: Tool[], why: string) {
  const probe = tools.map((t) => `command -v ${shq(t.cmd)} >/dev/null 2>&1 || echo ${shq(t.pkg ?? t.cmd)}`).join("\n");
  const missing = (await runScript(s, probe, { capture: true })).stdout.split("\n").filter(Boolean);
  if (!missing.length) return;
  const login = await adminLogin(s, `installing ${missing.join(" and ")} (${why})`);
  await runScript(login, `${PRELUDE}\npkg_install ${missing.map(shq).join(" ")}\nrecord ${shq(`installed ${missing.join(", ")}`)}`);
}
