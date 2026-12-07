import { posix } from "node:path";
import { parse as parseYaml } from "yaml";
import type { Entry } from "./ignore";

/** A compose file at the top of the upload: the main one, an environment's layer, an older name. */
export const isComposeFile = (path: string) => !path.includes("/") && /^(docker-)?compose(\.[\w.-]+)?\.ya?ml$/.test(path);

const list = (v: unknown): unknown[] => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** The local paths a compose file reads when it runs: env files, bind mounts, configs, secrets, extends, include. */
export function composeRefs(text: string): string[] {
  let doc: any;
  try {
    doc = parseYaml(text);
  } catch {
    return [];
  }
  if (!doc || typeof doc !== "object") return [];
  const refs: (string | undefined)[] = [];
  for (const inc of list(doc.include)) {
    if (typeof inc === "string") refs.push(inc);
    else if (inc && typeof inc === "object") refs.push(...list((inc as any).path).map(str), ...list((inc as any).env_file).map(str));
  }
  for (const top of ["configs", "secrets"]) for (const v of Object.values(doc[top] ?? {})) refs.push(str((v as any)?.file));
  for (const s of Object.values<any>(doc.services ?? {})) {
    if (!s || typeof s !== "object") continue;
    for (const e of list(s.env_file)) refs.push(typeof e === "string" ? e : str((e as any)?.path));
    refs.push(...list(s.label_file).map(str), str(s.extends?.file));
    for (const v of list(s.volumes)) {
      // Short syntax: a source with a path in it is a bind mount, a bare name is a named volume; a variable may be either.
      if (typeof v === "string") {
        const source = v.split(":")[0];
        if (/^[.~/]/.test(source) || source.includes("$")) refs.push(source);
      } else if ((v as any)?.type === "bind") refs.push(str((v as any).source));
    }
  }
  return refs.filter((r): r is string => !!r);
}

/** A reference as an upload path: relative to the project folder, `/`-separated; undefined for one outside it. */
function uploadPath(ref: string): string | undefined {
  if (ref.startsWith("/") || ref.startsWith("~")) return undefined;
  const p = posix.normalize(ref).replace(/\/+$/, "");
  return p === "." ? "" : p.startsWith("../") || p === ".." ? undefined : p;
}

/**
 * With --build-local the server only runs the images: it needs the compose files and what they read at run time,
 * not the sources the builds read here. `variable` when a reference uses one (`${DIR}/conf`): the upload then
 * stays whole, since only the server's .env can say which path that is.
 */
export function runtimeFiles(all: Entry[], composeTexts: string[], keepFiles: string[] = []): { list: Entry[]; refs: string[] } | { variable: string } {
  const refs: string[] = [];
  for (const text of composeTexts)
    for (const r of composeRefs(text)) {
      if (r.includes("$")) return { variable: r };
      const p = uploadPath(r);
      // `.` mounts the whole folder: the server needs all of it.
      if (p === "") return { list: all, refs: ["."] };
      if (p !== undefined && !refs.includes(p)) refs.push(p);
    }
  const keep = (e: Entry) =>
    (!e.dir && (isComposeFile(e.path) || keepFiles.includes(e.path))) ||
    refs.some((r) => e.path === r || e.path.startsWith(`${r}/`) || r.startsWith(`${e.path}/`));
  return { list: all.filter(keep), refs };
}
