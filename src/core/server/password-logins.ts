// Clients that log in with a password (a monitoring probe, a backup job) and the exceptions that keep them working
// once ssh takes keys only. Pure: setup, lf harden and lf security share it.
import { fail } from "../lib/term";
import { lines, managed } from "../lib/confgen";

/** A user that logged in from addr with a password, count times in the last 7 days, and never with a key from there. */
export interface PasswordLogin {
  user: string;
  addr: string;
  count: number;
}

/** A client that keeps password login: `user` from `addr`, an address or a network (`10.0.0.0/8`). */
export interface PasswordAllow {
  user: string;
  addr: string;
}

const USER = /^[a-z_][a-z0-9_.-]*$/i;
const V4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const V6 = /^[0-9a-f:]+$/i;

/** The password_logins shell check's output: `user@addr=count …`. */
export function parsePasswordLogins(s = ""): PasswordLogin[] {
  return s
    .split(/\s+/)
    .map((w) => /^([^@\s]+)@([^=\s]+)=(\d+)$/.exec(w))
    .filter((m) => m !== null)
    .map((m) => ({ user: m[1], addr: m[2], count: Number(m[3]) }))
    .sort((a, b) => b.count - a.count || a.user.localeCompare(b.user));
}

const v4Bits = (addr: string) => {
  const m = V4.exec(addr);
  if (!m) return undefined;
  const o = m.slice(1).map(Number);
  return o.every((n) => n <= 255) ? ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0 : undefined;
};

/** `user@addr` or `user@net/bits`, as --allow-password takes it. */
export function parseAllow(spec: string): PasswordAllow {
  const at = spec.lastIndexOf("@");
  const user = spec.slice(0, at);
  const addr = spec.slice(at + 1);
  const [ip, bits, extra] = addr.split("/");
  const max = V4.test(ip) ? 32 : V6.test(ip) && ip.includes(":") ? 128 : 0;
  const okIp = max === 32 ? v4Bits(ip) !== undefined : max === 128;
  const okBits = bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= max);
  if (at < 1 || !USER.test(user) || !okIp || !okBits || extra !== undefined)
    fail(`--allow-password ${spec}: give user@address or user@network/bits, e.g. root@203.0.113.7 or monitor@10.0.0.0/24`);
  return { user, addr };
}

/** addr is the allowed address, or inside the allowed IPv4 network. */
function inside(addr: string, allowed: string) {
  if (addr === allowed) return true;
  const [net, bits] = allowed.split("/");
  if (bits === undefined) return false;
  const a = v4Bits(addr);
  const n = v4Bits(net);
  if (a === undefined || n === undefined) return false;
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (a & mask) >>> 0 === (n & mask) >>> 0;
}

/** The password logins no exception covers: keys-only ssh would lock these out. */
export const uncovered = (logins: PasswordLogin[], allow: PasswordAllow[]) =>
  logins.filter((l) => !allow.some((a) => a.user === l.user && inside(l.addr, a.addr)));

/** `root from 203.0.113.7 (336 logins in 7 days)`, for the first few. */
export function describeLogins(logins: PasswordLogin[], n = 3) {
  const shown = logins.slice(0, n).map((l) => `${l.user} from ${l.addr} (${l.count} login${l.count === 1 ? "" : "s"} in 7 days)`);
  const more = logins.length - shown.length;
  return shown.join(", ") + (more > 0 ? ` and ${more} more` : "");
}

/** What to do about clients that log in with a password, for an error or an advice. */
export function passwordLoginsHint(logins: PasswordLogin[], server: string) {
  const flags = logins.map((l) => `--allow-password ${l.user}@${l.addr}`).join(" ");
  return (
    `${describeLogins(logins)} logged in with a password, and keys only would lock ${logins.length === 1 ? "it" : "them"} out. ` +
    `Give ${logins.length === 1 ? "that client" : "those clients"} a key, or keep passwords for ${logins.length === 1 ? "it" : "them"} alone: ` +
    `lf harden ssh -s ${server} ${flags}`
  );
}

/** The sshd drop-in: one Match block per client; every other login stays on keys only. */
export const allowConf = (allow: PasswordAllow[]) =>
  lines(
    managed("lf harden ssh --allow-password; lf undo removes it"),
    ...allow.flatMap((a) => [
      `Match User ${a.user} Address ${a.addr}`,
      "    PasswordAuthentication yes",
      ...(a.user === "root" ? ["    PermitRootLogin yes"] : []),
    ]),
  );

/** `user addr` per line: setup and lf harden ask sshd -T -C for each that it really takes a password. */
export const allowChecks = (allow: PasswordAllow[]) => allow.map((a) => `${a.user} ${a.addr.split("/")[0]}`).join("\n");
