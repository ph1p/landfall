// Loading plugins, and the context their code runs with.
import fs from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { configDir, resolveServer, writeAtomic, type Server } from "../lib/config";
import { adminLogin } from "../ssh/privilege";
import { runScript, shq } from "../ssh/ssh";
import { PRELUDE, ROOT, SITES, TRAEFIK_DIR } from "../ssh/templates";
import { paths } from "../ssh/paths";
import { ask, c, confirm, confirmRisky, fail, info, ok, printJson, step, table, warn } from "../lib/term";
import { printBlocks } from "./print";
import { COMMAND_NAME, PLUGIN_NAME, reservedOption, reservedShort, type Plugin, type PluginContext, type PluginInfo } from "./plugin-api";

/** Your plugins: each a .mjs/.js file, or a folder with index.mjs/index.js (or package.json "main"). */
export const PLUGIN_DIR = join(configDir, "plugins");
/** What plugins keep on this computer, per plugin and server. */
export const DATA_DIR = join(configDir, "plugin-data");

export interface Loaded {
  plugin: Plugin;
  source: string;
}

let loaded: Loaded[] = [];
let failed: { name: string; source: string; error: string }[] = [];

/** The plugins loaded so far: none until loadPlugins ran. */
export const plugins = () => loaded;
export const pluginNamed = (name: string) => loaded.find((l) => l.plugin.name === name);

/**
 * ctx.lf's argv on the plugin command's server: adds `-s <name>` unless it names one already (-s x, -sx, --server x,
 * --server=x before a `--`). The flag goes before `--`, where lf still reads options.
 */
export function withServer(argv: string[], name: string): string[] {
  const end = argv.indexOf("--");
  const opts = end < 0 ? argv : argv.slice(0, end);
  if (opts.some((a) => a === "-s" || a === "--server" || a.startsWith("--server=") || /^-s./.test(a))) return argv;
  return end < 0 ? [...argv, "-s", name] : [...opts, "-s", name, ...argv.slice(end)];
}

/** Entry files in PLUGIN_DIR, one per plugin. */
export function pluginFiles(dir = PLUGIN_DIR): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => !e.name.startsWith("."))
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap((e) => {
      const p = join(dir, e.name);
      // A symlink counts as what it points at: `ln -s ~/src/my-plugin` installs a folder plugin.
      let isDir = e.isDirectory();
      if (e.isSymbolicLink()) {
        try {
          isDir = fs.statSync(p).isDirectory();
        } catch {
          return [];
        }
      }
      if (!isDir) return /\.m?js$/.test(e.name) ? [p] : [];
      return [pluginEntry(p)].filter((x): x is string => !!x);
    });
}

/** The file or folder in PLUGIN_DIR that holds a plugin: the loaded plugin of that name, or name.mjs, name.js, name/. */
export function installedPath(name: string, dir = PLUGIN_DIR): string | undefined {
  const src = pluginNamed(name)?.source ?? "";
  if (src.startsWith(dir + "/")) return join(dir, src.slice(dir.length + 1).split("/")[0]);
  return [`${name}.mjs`, `${name}.js`, name].map((f) => join(dir, f)).find((f) => fs.existsSync(f));
}

/** A plugin folder's entry file. */
export function pluginEntry(dir: string): string | undefined {
  try {
    const main = JSON.parse(fs.readFileSync(join(dir, "package.json"), "utf8")).main;
    if (typeof main === "string" && fs.existsSync(join(dir, main))) return join(dir, main);
  } catch {}
  return ["index.mjs", "index.js"].map((f) => join(dir, f)).find((f) => fs.existsSync(f));
}

const VIEW_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** What is wrong with a module's export, or "" when it is a plugin. */
export function checkPlugin(p: unknown): string {
  if (!p || typeof p !== "object") return "exports no plugin (export default definePlugin({ … }))";
  const x = p as Plugin;
  if (typeof x.name !== "string" || !PLUGIN_NAME.test(x.name)) return `name must be lowercase letters, digits and dashes, not ${JSON.stringify(x.name)}`;
  if (typeof x.summary !== "string" || !x.summary) return "needs a summary";
  if (x.commands !== undefined && !Array.isArray(x.commands)) return "commands must be an array";
  const seen = new Set<string>();
  for (const cmd of x.commands ?? []) {
    if (typeof cmd?.name !== "string" || (cmd.name && !COMMAND_NAME.test(cmd.name))) return `command name ${JSON.stringify(cmd?.name)} is not valid`;
    const what = `command ${JSON.stringify(cmd.name)}`;
    if (seen.has(cmd.name)) return `${what} is defined twice`;
    seen.add(cmd.name);
    if (typeof cmd.run !== "function") return `${what} has no run()`;
    if (typeof cmd.summary !== "string") return `${what} has no summary`;
    for (const [k, o] of Object.entries(cmd.options ?? {})) {
      if (!COMMAND_NAME.test(k)) return `${what}: option name ${JSON.stringify(k)} is not valid`;
      if (reservedOption(k)) return `${what}: --${k} is landfall's own option; name yours differently`;
      if (o?.type !== "string" && o?.type !== "boolean") return `${what}: option --${k} needs type "string" or "boolean"`;
      if (o.short !== undefined && (typeof o.short !== "string" || !/^[a-zA-Z]$/.test(o.short)))
        return `${what}: option --${k} has a short form that is not one letter`;
      if (o.short && reservedShort(o.short)) return `${what}: -${o.short} is landfall's own; give --${k} another short form`;
    }
  }
  if (x.aliases !== undefined && (typeof x.aliases !== "object" || Object.values(x.aliases).some((v) => typeof v !== "string")))
    return "aliases must map names to command names";
  if (x.panel && (typeof x.panel.label !== "string" || typeof x.panel.load !== "function")) return "panel needs a label and load()";
  if (x.panel?.views !== undefined) {
    const v = x.panel.views;
    if (!Array.isArray(v) || !v.length) return "panel views must be a list of { id, label }";
    for (const w of v)
      if (typeof w?.id !== "string" || !VIEW_ID.test(w.id) || typeof w.label !== "string")
        return `panel view ${JSON.stringify(w?.id)} needs an id (lowercase letters, digits, dashes) and a label`;
    if (new Set(v.map((w) => w.id)).size !== v.length) return "panel views must have different ids";
  }
  return "";
}

/** Imports one plugin file. */
export async function importPlugin(file: string): Promise<Plugin> {
  const mod = await import(pathToFileURL(file).href);
  const p = mod.default ?? mod.plugin;
  const why = checkPlugin(p);
  if (why) throw new Error(why);
  return p;
}

/**
 * Loads the built-in plugins and those in PLUGIN_DIR, once. A plugin that fails to load is skipped with a warning:
 * a broken plugin must not break every other command. LANDFALL_NO_PLUGINS=1 skips yours (not the built-in ones).
 */
export async function loadPlugins(builtin: Plugin[], dir = PLUGIN_DIR): Promise<Loaded[]> {
  loaded = builtin.map((plugin) => ({ plugin, source: "builtin" }));
  failed = [];
  if (process.env.LANDFALL_NO_PLUGINS === "1") return loaded;
  // Imported side by side, then added in file order, so which of two same-named plugins wins does not depend on timing.
  const files = pluginFiles(dir);
  const results = await Promise.allSettled(files.map(importPlugin));
  results.forEach((r, i) => {
    const file = files[i];
    // A folder plugin's entry is index.mjs: name it by its folder.
    const name = file
      .slice(dir.length + 1)
      .split("/")[0]
      .replace(/\.m?js$/, "");
    const error =
      r.status === "rejected"
        ? r.reason instanceof Error
          ? r.reason.message
          : String(r.reason)
        : pluginNamed(r.value.name)
          ? `a plugin named ${r.value.name} is already loaded`
          : "";
    if (r.status === "fulfilled" && !error) return void loaded.push({ plugin: r.value, source: file });
    failed.push({ name, source: file, error });
    warn(`plugin ${file} not loaded: ${error}`);
  });
  return loaded;
}

/** Keeps a plugin out after loading: its commands would clash with landfall's own. */
export function dropPlugin(name: string, error: string) {
  const l = pluginNamed(name);
  if (!l) return;
  loaded = loaded.filter((x) => x !== l);
  failed.push({ name, source: l.source, error });
  warn(`plugin ${name} not loaded: ${error}`);
}

/** `lf plugins --json`, and the web UI's list. */
export function pluginsView(): PluginInfo[] {
  return [
    ...loaded.map(({ plugin: p, source }) => ({
      name: p.name,
      summary: p.summary,
      ...(p.version && { version: p.version }),
      source,
      // A panel without a "" command is `lf <plugin>` too (src/cli/plugins.ts).
      commands: [
        ...(p.commands ?? []).map((x) => (x.name ? `${p.name} ${x.name}` : p.name)),
        ...(p.panel && !p.commands?.some((x) => x.name === "") ? [p.name] : []),
      ],
      // What a tenant login may run of them (PluginCommand.tenant, PluginPanel.tenant).
      tenantCommands: [
        ...(p.commands ?? []).filter((x) => x.tenant).map((x) => (x.name ? `${p.name} ${x.name}` : p.name)),
        ...(p.panel?.tenant && !p.commands?.some((x) => x.name === "") ? [p.name] : []),
      ],
      ...(p.panel && {
        panel: {
          label: p.panel.label,
          ...(p.panel.tenant && { tenant: true }),
          group: p.panel.group ?? "Machine",
          icon: p.panel.icon ?? "puzzle",
          ...(p.panel.views && { views: p.panel.views.map(({ id, label }) => ({ id, label })) }),
        },
      }),
    })),
    ...failed.map((f) => ({ name: f.name, summary: "", source: f.source, commands: [], tenantCommands: [], error: f.error })),
  ];
}

const dataFile = (plugin: string, server: string) => join(DATA_DIR, plugin, `${encodeURIComponent(server)}.json`);

/**
 * A file a plugin ships with. Yours: next to its entry (a folder plugin's folder). Built in: dist/plugins/<name>/ next
 * to the bundle (tsdown copies what is not code there), else src/plugins/<name>/ when run from source.
 */
function pluginFile(plugin: string, name: string): string {
  const src = pluginNamed(plugin)?.source;
  const own = src !== undefined && src !== "builtin";
  const dirs = own ? [dirname(src)] : [`./plugins/${plugin}/`, `../../plugins/${plugin}/`].map((d) => fileURLToPath(new URL(d, import.meta.url)));
  const file = dirs.map((d) => join(d, name)).find((f) => fs.existsSync(f));
  if (!file) return fail(`plugin ${plugin}: ${name} is missing${own ? ` next to ${src}` : " from this landfall build: reinstall landfall"}`);
  return fs.readFileSync(file, "utf8");
}

/**
 * The context a plugin's code runs with. on: the server as -s gave it (undefined: the default server), or null for
 * a local command. runLf runs another lf command (the CLI passes its dispatcher; the web UI's panels have none).
 */
export function pluginContext(plugin: string, on: string | undefined | null, runLf?: (argv: string[]) => Promise<number>): PluginContext {
  const resolved = on === null ? undefined : resolveServer(on);
  const name = resolved?.name;
  const server = resolved?.server;
  const need = () => server ?? fail(`plugin ${plugin}: this command has no server`);
  let admin: Promise<Server> | undefined;
  return {
    plugin,
    name: name ?? "",
    server: server as Server,
    async script(body, o = {}) {
      const s = o.admin ? await (admin ??= adminLogin(need(), o.admin)) : need();
      const res = await runScript(s, `${PRELUDE}\n${body}`, { capture: o.capture ?? true, env: o.env });
      return res.stdout ?? "";
    },
    shq: (v) => shq(v),
    data: {
      get<T>() {
        if (name === undefined) return undefined;
        try {
          return JSON.parse(fs.readFileSync(dataFile(plugin, name), "utf8")) as T;
        } catch {
          return undefined;
        }
      },
      set(value) {
        if (name === undefined) fail(`plugin ${plugin}: data needs a server`);
        const f = dataFile(plugin, name!);
        fs.mkdirSync(join(f, ".."), { recursive: true, mode: 0o700 });
        writeAtomic(f, JSON.stringify(value, null, 2) + "\n");
      },
    },
    log: { step, ok, info, warn },
    fail,
    confirm,
    confirmRisky,
    ask,
    table,
    json: printJson,
    print: (...lines) => void process.stdout.write(lines.map((l) => `${l}\n`).join("")),
    blocks: (blocks) => printBlocks(blocks),
    file: (f) => pluginFile(plugin, f),
    color: c,
    paths: server ? (({ root, sites, traefik }) => ({ root, sites, traefik }))(paths(server)) : { root: ROOT, sites: SITES, traefik: TRAEFIK_DIR },
    lf: (argv) => (runLf ? runLf(name !== undefined ? withServer(argv, name) : argv) : fail("lf() runs only in a command")),
  };
}
