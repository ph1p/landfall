// fail2ban's jails and bans: reading them, and the scripts that ban, unban and tune.
import { type PluginContext, type UiField } from "../../core/plugins/plugin-api";

export interface F2bJail {
  name: string;
  banned: number;
  total: number;
  failed: number;
  ips: string[];
  /** As fail2ban reports them: seconds (bantime -1 bans for good). */
  bantime?: number;
  findtime?: number;
  maxretry?: number;
}

export interface F2bStatus {
  /** noroot: installed, but this login can read it only as root or with passwordless sudo. */
  fail2ban: "missing" | "noroot" | "stopped" | "running";
  version?: string;
  jails: F2bJail[];
}

// Read-only. fail2ban answers root only: without root or passwordless sudo it says noroot instead of guessing,
// and status() asks again through the server's root login (lf server config --root-login).
// S (from PRELUDE) runs a command as root without asking for a password.
export const STATUS = String.raw`
command -v fail2ban-client >/dev/null 2>&1 || { echo "state missing"; exit 0; }
echo "version $(fail2ban-client --version 2>/dev/null | grep -oE '[0-9]+(\.[0-9]+)+' | head -1 || true)"
[ "$(id -u)" = 0 ] || sudo -n true 2>/dev/null || { echo "state noroot"; exit 0; }
st=$(S fail2ban-client status 2>/dev/null) || { echo "state stopped"; exit 0; }
echo "state running"
for j in $(printf '%s\n' "$st" | sed -n 's/.*Jail list:[[:space:]]*//p' | tr ',' ' '); do
  S fail2ban-client status "$j" 2>/dev/null | awk -v j="$j" '
    /Currently banned:/ { c = $NF } /Total banned:/ { t = $NF } /Currently failed:/ { f = $NF }
    /Banned IP list:/ { sub(/.*Banned IP list:[ \t]*/, ""); ips = $0 }
    END { print "JAIL\t" j "\t" c + 0 "\t" t + 0 "\t" f + 0 "\t" ips }' || true
  printf 'CONF\t%s\t%s\t%s\t%s\n' "$j" "$(S fail2ban-client get "$j" bantime 2>/dev/null || true)" \
    "$(S fail2ban-client get "$j" findtime 2>/dev/null || true)" "$(S fail2ban-client get "$j" maxretry 2>/dev/null || true)"
done
`;

const num = (v: string | undefined) => (v !== undefined && /^-?\d+$/.test(v.trim()) ? Number(v.trim()) : undefined);

export function parseStatus(out: string): F2bStatus {
  const st: F2bStatus = { fail2ban: "missing", jails: [] };
  for (const line of out.split("\n")) {
    const [k, ...f] = line.split("\t");
    if (line.startsWith("state ")) st.fail2ban = line.slice(6).trim() as F2bStatus["fail2ban"];
    else if (line.startsWith("version ")) {
      const v = line.slice(8).trim();
      if (v) st.version = v;
    } else if (k === "JAIL")
      st.jails.push({ name: f[0], banned: +f[1] || 0, total: +f[2] || 0, failed: +f[3] || 0, ips: (f[4] ?? "").split(/\s+/).filter(Boolean) });
    else if (k === "CONF") {
      const j = st.jails.find((x) => x.name === f[0]);
      if (!j) continue;
      const [bantime, findtime, maxretry] = [num(f[1]), num(f[2]), num(f[3])];
      Object.assign(j, bantime !== undefined && { bantime }, findtime !== undefined && { findtime }, maxretry !== undefined && { maxretry });
    }
  }
  return st;
}

export async function status(ctx: PluginContext): Promise<F2bStatus> {
  const st = parseStatus(await ctx.script(STATUS));
  if (st.fail2ban !== "noroot") return st;
  try {
    return parseStatus(await ctx.script(STATUS, { admin: "reading fail2ban" }));
  } catch {
    return st; // no login with root either: noroot stands
  }
}

/** 600 → "10m", 86400 → "1d", -1 → "forever". */
export function duration(sec?: number): string {
  if (sec === undefined) return "";
  if (sec < 0) return "forever";
  for (const [u, n] of [
    ["w", 604800],
    ["d", 86400],
    ["h", 3600],
    ["m", 60],
  ] as const)
    if (sec >= n && sec % n === 0) return `${sec / n}${u}`;
  return `${sec}s`;
}

export const JAIL = /^[A-Za-z0-9_.-]+$/;
/** fail2ban's time values: 600, 10m, 1h, 1d, 1w; -1 bans for good. */
export const TIME = /^(-1|\d+[smhdw]?)$/;

/** Writes a jail's settings to its own file in jail.d, keeping those not given, and reloads fail2ban. */
export const CONFIG = String.raw`
f="/etc/fail2ban/jail.d/50-landfall-$F2B_JAIL.local"
$SUDO fail2ban-client status "$F2B_JAIL" >/dev/null 2>&1 || { echo "fail2ban has no jail $F2B_JAIL" >&2; exit 1; }
old=$($SUDO cat "$f" 2>/dev/null || true)
get() { printf '%s\n' "$old" | sed -n "s/^$1[[:space:]]*=[[:space:]]*//p" | tail -1; }
bt=\${F2B_BANTIME:-$(get bantime)}; ft=\${F2B_FINDTIME:-$(get findtime)}; mr=\${F2B_MAXRETRY:-$(get maxretry)}
undo=$(saved "$f")
{ printf '[%s]\n' "$F2B_JAIL"; [ -z "$bt" ] || echo "bantime = $bt"; [ -z "$ft" ] || echo "findtime = $ft"; [ -z "$mr" ] || echo "maxretry = $mr"; } | $SUDO tee "$f" >/dev/null
$SUDO fail2ban-client reload >/dev/null
record "fail2ban jail $F2B_JAIL: bantime \${bt:-default}, findtime \${ft:-default}, maxretry \${mr:-default}" "$undo; \$SUDO fail2ban-client reload >/dev/null"
`.replace(/\\\$\{/g, "${");

export const BAN = String.raw`
$SUDO fail2ban-client status "$F2B_JAIL" >/dev/null 2>&1 || { echo "fail2ban has no jail $F2B_JAIL" >&2; exit 1; }
$SUDO fail2ban-client set "$F2B_JAIL" banip "$F2B_IP" >/dev/null
record "banned $F2B_IP in fail2ban jail $F2B_JAIL" "\$SUDO fail2ban-client set $(printf %q "$F2B_JAIL") unbanip $(printf %q "$F2B_IP") >/dev/null"
`;

// Unbans F2B_IP in every jail that bans it, in one go. Prints "state <x>" when fail2ban does not run, else
// "unbanned" and the jails it unbanned the IP in (none: it was not banned).
export const UNBAN = String.raw`
command -v fail2ban-client >/dev/null 2>&1 || { echo "state missing"; exit 0; }
st=$($SUDO fail2ban-client status 2>/dev/null) || { echo "state stopped"; exit 0; }
reban=""; hit=""
for j in $(printf '%s\n' "$st" | sed -n 's/.*Jail list:[[:space:]]*//p' | tr ',' ' '); do
  ips=$($SUDO fail2ban-client status "$j" 2>/dev/null | sed -n 's/.*Banned IP list:[[:space:]]*//p' || true)
  case " $ips " in *" $F2B_IP "*) ;; *) continue ;; esac
  $SUDO fail2ban-client set "$j" unbanip "$F2B_IP" >/dev/null
  reban="$reban\$SUDO fail2ban-client set $(printf %q "$j") banip $(printf %q "$F2B_IP") >/dev/null; "
  hit="$hit $j"
done
[ -z "$hit" ] || record "unbanned $F2B_IP" "$reban"
echo "unbanned$hit"
`;

export const json = { type: "boolean", desc: "machine-readable output" } as const;

export const noroot = (ctx: PluginContext) =>
  `fail2ban answers root only; ${ctx.name}'s login has no passwordless sudo and no root key login works (lf server config ${ctx.name} --root-login <ssh-alias>)`;

export function needRunning(ctx: PluginContext, state: F2bStatus["fail2ban"]) {
  if (state === "missing") ctx.fail(`fail2ban is not installed on ${ctx.name}; lf fail2ban install sets it up`);
  if (state === "noroot") ctx.fail(noroot(ctx));
  if (state === "stopped") ctx.fail(`fail2ban is not running on ${ctx.name}; lf fail2ban install starts it`);
}

export const SETTINGS: UiField[] = [
  {
    name: "bantime",
    label: "Ban for",
    flag: "--bantime",
    placeholder: "10m",
    suggest: ["10m", "1h", "1d", "1w", "-1"],
    hint: "Seconds, or with a unit: 10m, 1h, 1d, 1w. -1 bans for good.",
  },
  { name: "findtime", label: "Count failures over", flag: "--findtime", placeholder: "10m", suggest: ["10m", "1h", "1d"], hint: "Seconds, or 10m, 1h, 1d." },
  { name: "maxretry", label: "Failures before a ban", type: "number", min: 1, flag: "--maxretry", placeholder: "5" },
];
