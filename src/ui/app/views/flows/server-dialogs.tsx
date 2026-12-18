import { S, http, serverNamed, tilde } from "../../lib/store";
import { toast } from "../../ui/toast";
import { CLOUDS } from "../../../../core/server/clouds";
import { load, refreshState } from "../../lib/api";
import { run, ifOk } from "../../lib/jobs";
import { dialog, portError, type Values } from "../../ui/dialog";
import { cmds, midCut } from "../../ui/kit";

export const defaultServer = (): string | undefined => S.sel ?? S.state.servers.find((s) => s.isDefault)?.name;

export const mainDomain = (n: string): string | undefined => serverNamed(n)?.saved?.domains?.[0];

/** The server deploys new apps with no domain unless one is given: its own setting, else landfall's default. */
export const tunnelOnly = (n: string): boolean => serverNamed(n)?.saved?.tunnelOnly ?? S.state.defaults.tunnelOnly;

/** landfall's defaults for every server (lf config); a server's own setting wins. */
/** Wizard steps the minimal setup leaves out. */
export const full = (v: Values) => !v.minimal;

export const providerOptions = (found?: string) => [
  { value: "auto", label: found ? `Detect automatically (${found})` : "Detect automatically" },
  ...Object.entries(CLOUDS).map(([value, cl]) => ({ value, label: cl.firewall ? `${cl.name} (${cl.firewall} always in front: no ufw)` : cl.name })),
  { value: "none", label: "None of these (own hardware, another provider)" },
];

/** Set a server's provider in landfall's config: `lf server config --cloud`, no setup run. */
/** Which ~/.ssh/config Host does root work on n: lf server config --root-login. */
export function rootLoginDialog(n: string, current: string | null, others: { alias: string; user: string }[]) {
  const saved = current ?? "auto";
  const options = [
    { value: "auto", label: "Automatic: root, the admin user, then the Hosts below" },
    ...others.map((o) => ({ value: o.alias, label: `${o.alias} (${o.user})` })),
  ];
  if (current && !others.some((o) => o.alias === current)) options.push({ value: current, label: current });
  dialog({
    title: `Root login for ${n}`,
    text: "Used for root work (fail2ban, firewall, updates, undo) when the server's login has no passwordless sudo. landfall remembers it in its config.",
    fields: [
      {
        name: "alias",
        label: "Log in as",
        type: "select",
        value: saved,
        options,
        hint: others.length
          ? "Hosts from ~/.ssh/config that reach the same machine with another user."
          : "No other Host in ~/.ssh/config reaches this machine. Add one with User root (or a sudo user) and its key.",
      },
    ],
    ok: "Save",
    onOk: (v) => {
      if (v.alias === saved) return;
      run(["server", "config", n, `--root-login=${v.alias}`], { server: n, after: ifOk(() => load(n, "settings", true)) });
    },
  });
}

export function providerDialog(n: string) {
  const saved = serverNamed(n)?.saved?.cloud ?? "auto";
  dialog({
    title: `Provider of ${n}`,
    text: "landfall remembers it in its config. Nothing changes on the server.",
    fields: [
      {
        name: "cloud",
        label: "Provider",
        type: "select",
        value: saved,
        options: providerOptions(S.facts[n]?.data?.cloudDetected?.name),
        hint: "Where the provider's firewall is always in front, setup leaves ufw out and the Firewall section says so.",
      },
    ],
    ok: "Save",
    onOk: (v) => {
      if (v.cloud === saved) return;
      run(["server", "config", n, `--cloud=${v.cloud}`], { server: n });
    },
  });
}

/** The address an edge reaches n at, on a network between the servers: lf server config --private-ip. */
export function privateIpDialog(n: string) {
  const saved = serverNamed(n)?.saved?.privateIp ?? "";
  dialog({
    title: `Private address of ${n}`,
    text: "An edge server reaches it at this address, on a network between your servers. landfall remembers it in its config. Nothing changes on the server.",
    fields: [
      {
        name: "ip",
        label: "Private IP",
        value: saved,
        placeholder: "10.0.0.2",
        hint: "Empty forgets it.",
        check: (ip) => ip.trim() !== "" && !/^[\d.]+$|:/.test(ip.trim()) && "An IPv4 or IPv6 address",
      },
    ],
    ok: "Save",
    onOk: (v) => {
      const ip = v.ip.trim();
      if (ip === saved) return;
      run(["server", "config", n, `--private-ip=${ip || "none"}`], { server: n, after: ifOk(() => load(n, "settings", true)) });
    },
  });
}

export function defaultsDialog() {
  const d = S.state.defaults;
  dialog({
    title: "landfall defaults",
    text: `For every server, unless it sets its own. Saved in \`${midCut(tilde(d.configFile))}\`.`,
    fields: [
      {
        name: "default",
        label: "Default server",
        type: "select",
        value: d.default ?? "",
        options: [{ value: "", label: "none" }, ...S.state.servers.map((s) => ({ value: s.name, label: s.name }))],
        hint: "Commands in a terminal use it without --server.",
      },
      {
        name: "tunnelOnly",
        label: "New apps get no domain: tunnel only",
        type: "check",
        value: d.tunnelOnly,
        hint: "Nothing is served on the internet until an app gets a domain. A server's Settings can override it.",
      },
      { name: "email", label: "Let's Encrypt e-mail (optional)", value: d.email ?? "", hint: "For servers that set none, when landfall installs Traefik." },
      {
        name: "keep",
        label: "Releases to keep for rollback",
        type: "number",
        value: String(d.keep),
        placeholder: "5",
        check: (k) => k && (!/^\d+$/.test(k) || !Number(k)) && "A whole number from 1 up",
      },
    ],
    after: <WhereList loc={d.locations} />,
    ok: "Save",
    onOk: (v) => {
      const argv = ["config"];
      if (v.default !== (d.default ?? "")) argv.push(...(v.default ? ["--default", v.default] : ["--unset", "default"]));
      if (v.tunnelOnly !== d.tunnelOnly) argv.push(v.tunnelOnly ? "--tunnel-only" : "--no-tunnel-only");
      const email = v.email.trim();
      if (email !== (d.email ?? "")) argv.push(...(email ? ["--email", email] : ["--unset", "email"]));
      const keep = v.keep.trim();
      if (keep !== String(d.keep)) argv.push(...(keep ? ["--keep", keep] : ["--unset", "keep"]));
      if (argv.length === 1) return;
      run(argv, { after: ifOk(() => (S.sel && load(S.sel, "settings", true), refreshState())) });
    },
  });
}

interface Where {
  path: string;
  what: string;
}

/** Every place landfall writes to, from `lf config`: nothing it installs is hidden. */
export function WhereList({ loc }: { loc: { local: Where[]; server: Where[] } }) {
  const kv = (list: Where[]) => (
    <dl className="m-0 text-sm">
      {list.map((l) => [
        <dt key={`t${l.path}`} className="mono whitespace-nowrap mt-1.5" title={l.path}>
          {midCut(l.path)}
        </dt>,
        <dd key={`d${l.path}`} className="dim m-0">
          {cmds(l.what)}
        </dd>,
      ])}
    </dl>
  );
  const h3 = "text-sm font-semibold mt-3 mb-1.5";
  return (
    <details className="where">
      <summary className="cursor-pointer text-faint text-sm">Where landfall puts things</summary>
      <h3 className={h3}>On this machine</h3>
      {kv(loc.local)}
      <h3 className={h3}>On each server</h3>
      {kv(loc.server)}
    </details>
  );
}

/** Change the user (and key or port) landfall logs in to n with: lf server add <n> -u <user>, which checks the login first. */
export function loginDialog(n: string, cur: { user: string; port: number; key?: string }) {
  dialog({
    title: `Login for ${n}`,
    text: "landfall logs in with this user from now on: deploys, the web UI and lf ssh. It checks the login before it saves it. The address stays.",
    fields: [
      {
        row: [
          { name: "user", label: "User", value: cur.user, required: "Which user logs in?", mono: true },
          { name: "port", label: "SSH port", type: "number", value: String(cur.port), check: portError },
        ],
      },
      { name: "key", label: "Private key file", value: cur.key ?? "", placeholder: "~/.ssh/id_ed25519", mono: true, hint: "Empty: keep the current key." },
    ],
    ok: "Save",
    onOk: (v) => {
      const [user, port, key] = [v.user, v.port, v.key].map((x: string) => String(x ?? "").trim());
      const args = ["-u", user, ...(port && port !== String(cur.port) ? ["-p", port] : []), ...(key && key !== cur.key ? ["-i", key] : [])];
      run(["server", "add", n, ...args], { server: n, after: ifOk(() => refreshState().then(() => (load(n, "settings", true), load(n, "facts", true)))) });
    },
  });
}

/** Reads again what depends on root: the sidebar and notes read the facts, the settings show the source. */
const afterSudo = (n: string) => (refreshState(), load(n, "facts", true), load(n, "settings", true));

/**
 * The sudo password for n, kept by lf ui in memory until it stops: checked on the server first, never stored, never
 * in a command line. Every command and read on n then gets it, as -K would.
 */
export function sudoDialog(n: string, why?: string) {
  const s = serverNamed(n);
  const who = s?.saved?.admin;
  dialog({
    title: `sudo password for ${n}`,
    text: [
      why,
      `For root work on ${n} (security, firewall, tenants, updates, undo) when the login may sudo only with a password.${who ? ` The admin login ${who} sudoes when the server's own login may not.` : ""}`,
      "landfall checks it on the server, then keeps it in the memory of lf ui until lf ui stops: not on disk, not in a command line. Each command gets it on its input, as -K would.",
    ]
      .filter(Boolean)
      .join("\n\n"),
    // Not trimmed: a password may end in a space.
    fields: [{ name: "pw", type: "password", label: "sudo password", required: "The sudo password" }],
    ok: "Check and keep",
    onOk: (v) => {
      toast(`Checking the sudo password on ${n}…`);
      http<{ user: string }>(`/api/sudo/${encodeURIComponent(n)}`, { sudoPassword: String(v.pw) }).then(
        (r) => (toast(`${n}: sudo works for ${r.user}; kept until lf ui stops`), afterSudo(n)),
        (e: Error) => toast(e.message, { label: "Try again", run: () => sudoDialog(n, why) }),
      );
    },
  });
}

/** Forget the sudo password given for n on this page ($LANDFALL_SUDO_PASSWORD, if lf ui has one, serves again). */
export const forgetSudo = (n: string) =>
  http(`/api/sudo/${encodeURIComponent(n)}`, undefined, "DELETE").then(
    () => (toast(`${n}: sudo password forgotten`), afterSudo(n)),
    (e: Error) => toast(e.message),
  );
