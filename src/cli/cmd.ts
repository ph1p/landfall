import { parseArgs } from "node:util";
import { statusKind } from "../core/site/status";
import { askSecret, c, confirmRemoval, fail, secretEnv, secretSources } from "../core/lib/term";
import type { ServerRef } from "../core/lib/config";

type OptSpec = {
  type: "string" | "boolean";
  short?: string;
  multiple?: boolean;
  desc: string;
  default?: string | boolean;
  /** A string option's --no-<name>, as help describes it: run sees `"no-<name>": true`. */
  no?: string;
};

export interface Command<O extends Record<string, OptSpec> = Record<string, OptSpec>> {
  /** e.g. "sites logs" */
  name: string;
  args?: string;
  summary: string;
  options?: O;
  /** A tenant login may run it: it touches only the tenant's own sites, Docker and files. Admin logins only otherwise. */
  tenant?: boolean;
  /**
   * On a site that runs on several servers (.landfall.json's servers, or -s a,b): "all" runs it on each server in turn
   * under one run id and reverts what it changed when one fails; "each" does the same without reverting; "primary" runs
   * it on the first server only; "read" reads every server at once with `load` and prints a block per server, in
   * order (a server that does not answer gets its error). A `refuse` text refuses it. Without `group`, the command
   * needs -s <server>.
   */
  group?: "all" | "each" | "read" | "primary" | { refuse: string };
  /** This call only reads (no change asked for): on a group it changes nothing, so nothing to revert and no drift. */
  reads?: (pos: string[], opts: Record<string, any>) => boolean;
  /** A read on a group as one: instead of one output per server (not with --json, which reads the primary). */
  groupRead?: (site: string, group: ServerRef[], opts: Record<string, any>) => Promise<void>;
  /** A change on a group: what it comes to on `servers` servers, added to the closing line (scale: 3 per server, 6 in all). */
  groupDone?: (pos: string[], servers: number) => string | undefined;
  /**
   * A change on a group: asks once, before the first server, what every server needs (a password), and sets it in
   * opts. Alone, `run` asks as it goes.
   */
  askOnce?: (pos: string[], opts: Record<string, any>) => Promise<void>;
  /** It asks before it removes, through `removal`: on a group, the question is asked once for every server. */
  asksRemoval?: true;
  /** This call cannot run once per server (one local file like env --pull, a live redraw): on a group it reads the primary, as --json does. */
  primaryWhen?: (pos: string[], opts: Record<string, any>) => boolean;
  /**
   * group "read": reads one server (opts.server) and returns what prints it. Apart, so a group reads its servers at
   * once and prints them one after another. Without `run`, run is load, then print.
   */
  load?: (pos: string[], opts: Record<string, any>) => Promise<() => void>;
  /** Everything after `--` is handed to run untouched. */
  passthrough?: boolean;
  run(pos: string[], opts: Record<string, any>, rest: string[]): Promise<void | number>;
}

/** A command as written: `run`, or `load` alone (run is then load, then print). */
type CommandSpec<O extends Record<string, OptSpec>> = Omit<Command<O>, "run" | "load"> &
  ({ run: Command<O>["run"]; load?: Command<O>["load"] } | { run?: undefined; load: NonNullable<Command<O>["load"]> });

export const defineCommand = <O extends Record<string, OptSpec>>(cmd: CommandSpec<O>): Command<O> => ({
  ...cmd,
  run: cmd.run ?? (async (pos, o) => (await cmd.load!(pos, o))()),
});

/** Runs a command from another one, with its option defaults for what `o` leaves out. */
export function runWith(cmd: Command, pos: string[], o: Record<string, unknown>) {
  const defaults = Object.fromEntries(Object.entries(cmd.options ?? {}).flatMap(([k, v]) => ("default" in v ? [[k, v.default]] : [])));
  return cmd.run(pos, { ...defaults, ...o }, []);
}

/** A site command's positionals: names (the site), and KEY=VALUE assignments. */
export function splitAssignments(pos: string[]): { names: string[]; pairs: string[] } {
  const names: string[] = [];
  const pairs: string[] = [];
  for (const p of pos) (p.includes("=") ? pairs : names).push(p);
  return { names, pairs };
}

/** What a server would be asked: the question for the servers it names (one, or several of a group), and the name to type. */
export type Removal = { server: string; question: (on: string) => string; typed?: string };
/** The options key runOnGroup sets: a collector (each server runs up to its question), or "asked" (answered for all). */
export const REMOVAL = Symbol("removal");

/**
 * Where a removal asks: undefined when nothing is to remove. Alone it asks with confirmRemoval. On a group, runOnGroup
 * first runs every server up to here to collect the questions, asks once, then runs each again past it. True: stop.
 */
export async function removal(o: Record<string | symbol, any>, ask: Removal | undefined): Promise<boolean> {
  const at = o[REMOVAL] as ((r: Removal | undefined) => void) | "asked" | undefined;
  if (at === "asked") return false;
  if (at) return (at(ask), true);
  if (ask) await confirmRemoval(ask.question(ask.server), ask.typed);
  return false;
}

/**
 * A secret option's value from $LANDFALL_SECRET_<OPTION> (argv shows in \`ps\`). A command reads it only where it would
 * otherwise ask for the value or make one up: a variable left set in the shell never turns a read into a change.
 */
export const envSecret = (option: string): string | undefined => process.env[secretEnv(option)] || undefined;

/** A secret the command needs now: `given` (its flag), else $LANDFALL_SECRET_<OPTION>, else asked for on the terminal. */
export const secretOrAsk = async (given: string | undefined, option: string, question: string): Promise<string> =>
  given ?? envSecret(option) ?? (await askSecret(question, secretSources(option)));

export const serverOpt = { type: "string", short: "s", desc: "server name or ssh alias" } as const;

/**
 * A secret's two options: --<name> (argv shows in `ps`) and --<name>-stdin. `what` names the value ("the password"),
 * `asked` says when a command asks for it. passwordOption reads them.
 */
export const secretOpts = <N extends string>(name: N, what: string, asked: string, short?: string) =>
  ({
    [name]: { type: "string", ...(short ? { short } : {}), desc: `${what} (${asked}; visible in ps, prefer --${name}-stdin)` },
    [`${name}-stdin`]: { type: "boolean", desc: `read ${what} from stdin` },
  }) as Record<N | `${N}-stdin`, OptSpec>;

/** Accepted by every command. */
export const GLOBAL_OPTS: Record<string, OptSpec> = {
  help: { type: "boolean", short: "h", desc: "show this help" },
  yes: { type: "boolean", short: "y", desc: "assume yes / defaults for prompts" },
  environment: { type: "string", short: "E", desc: "an environment of .landfall.json (staging…), deployed as its own site; or LANDFALL_ENV" },
  "ask-sudo": { type: "boolean", short: "K", desc: "ask once for the login's sudo password (or $LANDFALL_SUDO_PASSWORD); kept in memory only" },
};

/** Shared by execution and dashboard argument masking; Node owns the accepted flag syntax. */
export function tokenize(cmd: Command, argv: string[]) {
  const dd = argv.indexOf("--");
  const own = cmd.passthrough && dd >= 0 ? argv.slice(0, dd) : argv;
  const rest = cmd.passthrough && dd >= 0 ? argv.slice(dd + 1) : [];
  const options: Record<string, Omit<OptSpec, "desc">> = {};
  for (const [k, { desc, no, ...spec }] of Object.entries({ ...GLOBAL_OPTS, ...cmd.options })) {
    options[k] = spec;
    // Node accepts --no-<name> only for an option it knows as a boolean: declaring one lets it through.
    if (no) options[`no-${k}`] = { type: "boolean" };
  }
  const parsed = parseArgs({ args: own, options, allowPositionals: true, allowNegative: true, tokens: true });
  const values = parsed.values as Record<string, unknown>;
  // parseArgs keeps the last value of a repeated option: a second -s or -d would silently win.
  const seen = new Set<string>();
  for (const t of parsed.tokens) {
    if (t.kind !== "option" || t.value === undefined || options[t.name]?.multiple) continue;
    if (seen.has(t.name)) throw new Error(`--${t.name} is given twice: give it once (it takes one value)`);
    seen.add(t.name);
  }
  // With allowNegative, parseArgs reads --no-<name> as a false among the option's values: every caller gets no-<name> instead.
  for (const [k, o] of Object.entries(cmd.options ?? {})) {
    const vals = [values[k]].flat().filter((v) => v !== undefined);
    if (!o.no || !vals.includes(false)) continue;
    if (vals.some((v) => v !== false)) throw new Error(`--no-${k} and --${k} exclude each other`);
    delete values[k];
    values[`no-${k}`] = true;
  }
  return { ...parsed, rest };
}

/** The options that read stdin: --*-stdin, and --dotenv -. */
export const stdinReaders = (values: Record<string, unknown>) => [
  ...Object.keys(values).filter((k) => k.endsWith("-stdin") && values[k] === true),
  ...(values.dotenv === "-" ? ["dotenv -"] : []),
];

export function parse(cmd: Command, argv: string[]) {
  try {
    const { values, positionals, rest } = tokenize(cmd, argv);
    // stdin can be read once: two options that read it would see the same text.
    const stdin = stdinReaders(values);
    if (stdin.length > 1) throw new Error(`--${stdin.join(" and --")} both read stdin: give one of them, the other as a file or a flag`);
    return { values: values as Record<string, any>, positionals, rest };
  } catch (e: any) {
    return fail(`${e.message}\n\n${usage(cmd)}`);
  }
}

export function usage(cmd: Command): string {
  const lines = [`${c.bold("Usage:")} lf ${cmd.name}${cmd.args ? " " + cmd.args : ""} [options]`, "", cmd.summary];
  lines.push("", c.bold("Options:"));
  const rows = Object.entries({ ...cmd.options, yes: GLOBAL_OPTS.yes, "ask-sudo": GLOBAL_OPTS["ask-sudo"] }).flatMap(([k, o]) => {
    const flag = `${o.short ? `-${o.short}, ` : "    "}--${k}${o.type === "string" ? ` <${k}>` : ""}`;
    const def = o.default !== undefined && o.default !== false ? c.dim(` (default: ${o.default})`) : "";
    return [[flag, o.desc + (o.multiple ? c.dim(" (repeatable)") : "") + def], ...(o.no ? [[`    --no-${k}`, o.no]] : [])];
  });
  const w = Math.max(...rows.map((r) => r[0].length));
  for (const [f, d] of rows) lines.push(`  ${f.padEnd(w)}  ${d}`);
  return lines.join("\n");
}

/** A flag whose value is never shown: --password, --auth-password, --token, … */
export const secretFlag = (name: string) => /pass|secret|token/i.test(name);

/**
 * An argument as the journal and the web UI show it. KEY=value (lf env, lf secret, deploy -e) can be a secret: only
 * the key is kept. A URL loses its user:password.
 */
export const maskArg = (v: string, hidden = "…") =>
  v.replace(/^([A-Za-z0-9_][A-Za-z0-9_.-]*)=.*/s, (_, k: string) => `${k}=${hidden}`).replace(/(:\/\/)[^/@\s]+@/, (_, s: string) => `${s}${hidden}@`);

/** A flag's value as the journal and the web UI show it: a -e/--env value is a KEY=value pair even when it lacks the "=". */
export const maskFlag = (name: string, v: string, hidden = "…") => (secretFlag(name) || (name === "env" && !v.includes("=")) ? hidden : maskArg(v, hidden));

/** The command as the server journal shows it: flags too, but never values that may be secrets. */
export function journalCmd(cmd: Pick<Command, "name" | "options">, positionals: string[], values: Record<string, unknown>): string {
  const flags = Object.entries(values).flatMap(([k, v]): string[] => {
    if (k === "server" || k === "yes" || k === "help" || k === "environment" || v === undefined || v === cmd.options?.[k]?.default) return [];
    if (v === false) return [`--no-${k}`];
    if (v === true) return [`--${k}`];
    return (Array.isArray(v) ? v : [v]).map((x) => `--${k} ${maskFlag(k, String(x))}`);
  });
  return [cmd.name, ...positionals.map((v) => maskArg(v)), ...flags].join(" ");
}

/** --follow/--tail, shared by `logs` and `traefik logs`. */
export const logOpts = {
  follow: { type: "boolean", short: "f", desc: "follow" },
  tail: { type: "string", short: "n", desc: "lines", default: "100" },
} as const;

const STATUS_COLOR = { up: c.green, warn: c.yellow, done: c.dim, down: c.red };
/** A container status in its color: green up, yellow unhealthy or restarting, dim finished, red down. */
export const paintStatus = (status: string) => STATUS_COLOR[statusKind(status)](status);
