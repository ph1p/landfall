import { dockerfile, procfile, head, tail, type Files, type Runtime } from "./shared";

const DENO_ENTRIES = ["main.ts", "server.ts", "mod.ts", "main.tsx", "main.js", "src/main.ts"];

/** A Lume site: a site generator that builds files, nothing runs. */
export const isLume = (f: Files) => /\blume\b/.test(f.first(["deno.json", "deno.jsonc"]));

export function deno(f: Files, given?: string): Runtime | undefined {
  const conf = f.first(["deno.json", "deno.jsonc"]);
  if (!conf && !f.has("deno.lock")) return;
  if (!given && isLume(f)) return;
  const task = (name: string) => conf.match(new RegExp(`"${name}"\\s*:\\s*"([^"]*)"`))?.[1];
  const fresh1 = /\$fresh\/|\/fresh@/.test(conf);
  const tool = /@fresh\/core\b/.test(conf) || fresh1 ? "Fresh" : /\bhono\b/.test(conf) ? "Hono" : /\boak\b/.test(conf) ? "Oak" : undefined;
  const entry = DENO_ENTRIES.find(f.has);
  // Fresh 2 builds a server into _fresh/, Fresh 1 runs main.ts after its build. A start task that watches is for developing.
  // Deno.serve listens on 8000 unless told otherwise.
  const own = task("start");
  const start =
    procfile(f, given) ??
    (tool === "Fresh" && !fresh1
      ? "deno serve -A --port $PORT _fresh/server.js"
      : fresh1 && f.has("main.ts")
        ? "deno run -A main.ts"
        : own && !/--watch\b/.test(own)
          ? "deno task start"
          : entry
            ? `deno run -A ${entry}`
            : undefined);
  if (!start) return;
  const version = (f.read(".dvmrc") || f.read(".tool-versions").match(/^deno\s+(\S+)/m)?.[1] || "").trim().match(/^v?(\d+(?:\.\d+){0,2})/)?.[1] ?? "2";
  return {
    name: "Deno",
    tool,
    start,
    port: 8000,
    build: task("build") !== undefined ? "deno task build" : undefined,
    ignore: [".git", "node_modules", "_fresh"],
    dockerfile: (o) =>
      dockerfile([
        head(tool ?? "Deno"),
        `FROM denoland/deno:${version}`,
        "WORKDIR /app",
        "COPY . .",
        // Fetches what deno.json (and a package.json) imports, so nothing downloads at start.
        "RUN deno install",
        o.build && `RUN ${o.build}`,
        tail(o),
      ]),
  };
}
