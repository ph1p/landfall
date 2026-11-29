import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { configDir, expandHome } from "../../core/lib/config";
import { CliError } from "../../core/lib/term";
import { bytes } from "../../core/lib/format";
import { detectProject } from "../../core/deploy/projects";
import { HttpError } from "./http";
import { receiveMultipart } from "./multipart";

/** A folder on this machine, its subfolders, and what `lf deploy` would make of it. */
export function browse(path?: string) {
  const dir = resolve(!path || path === "~" ? homedir() : expandHome(path));
  const dirs = fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((e) => !e.name.startsWith(".") && (e.isDirectory() || (e.isSymbolicLink() && isDir(join(dir, e.name)))))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));
  return { path: dir, parent: dirname(dir) === dir ? null : dirname(dir), home: homedir(), dirs, detected: detectProject(dir) };
}

const isDir = (p: string) => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const UPLOADS = join(configDir, "uploads");
const KEEP_MS = 24 * 3600 * 1000;
/** What an archive may unpack to: a small zip can hold gigabytes of zeros. */
const MAX_UNPACKED = 2 * 1024 ** 3;

/** "a/../b//c" → ["a", "b", "c"]: nothing may land outside the upload folder. */
export const safeParts = (rel: string) => rel.split(/[\\/]+/).filter((p) => p && p !== "." && p !== "..");

/** Move a received file into place, creating its folders. */
function place(from: string, path: string) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.renameSync(from, path);
}

/** Uploads older than a day: their deploys are long done. Also on lf ui start, so they go without a next upload. */
export function pruneUploads() {
  fs.mkdirSync(UPLOADS, { recursive: true, mode: 0o700 });
  for (const old of fs.readdirSync(UPLOADS)) {
    const p = join(UPLOADS, old);
    // Another upload may have pruned it a moment ago.
    const mtime = fs.statSync(p, { throwIfNoEntry: false })?.mtimeMs ?? Date.now();
    if (Date.now() - mtime > KEEP_MS) fs.rmSync(p, { recursive: true, force: true });
  }
}

/** Only one upload at a time: each may be hundreds of MB on disk, and the page sends one after the other. */
let uploading = false;

/**
 * Store dropped files (with their relative paths) or one archive (.zip, .tar, .tar.gz)
 * in a fresh folder, and return the folder to deploy: the single top folder when there is one.
 * The request body (multipart/form-data: `file` parts, each with a `path` field) is written to disk as it arrives.
 */
export async function receiveUpload(req: Request) {
  if (uploading) throw new HttpError("another upload is still running: wait for it to finish", 409);
  uploading = true;
  let root: string | undefined;
  try {
    pruneUploads();
    root = fs.mkdtempSync(join(UPLOADS, "u-"));
    const parts = join(root, ".parts");
    fs.mkdirSync(parts);
    const got = await receiveMultipart(req.body, req.headers.get("content-type"), (i) => join(parts, String(i)));
    const files = got.files.filter((f) => f.name === "file");
    if (!files.length) throw new CliError("no files in the upload");
    // One path per file, in order: any other count would put files under each other's names.
    const paths = got.fields.get("path") ?? [];
    if (paths.length && paths.length !== files.length) throw new CliError("the upload's paths do not match its files");
    const up = unpack(root, files, paths);
    fs.rmSync(parts, { recursive: true, force: true });
    return up;
  } catch (e) {
    if (root) fs.rmSync(root, { recursive: true, force: true });
    throw e;
  } finally {
    uploading = false;
  }
}

/**
 * An empty folder to run `lf deploy --image` in: from the folder the UI started in, deploy would take that
 * project's .landfall.json (its volumes, worker, …) for the image. Pruned with the uploads.
 */
export function emptyFolder() {
  pruneUploads();
  return fs.mkdtempSync(join(UPLOADS, "image-"));
}

/** A file the upload holds: its name as the browser sent it, and where it waits on disk. */
type Upload = { filename: string; path: string };

/** Move the received files into `root/files`, or unpack the one archive there. */
export function unpack(root: string, files: Upload[], paths: string[], max = MAX_UNPACKED) {
  const name = files[0].filename;
  const archive = files.length === 1 && /\.(zip|tar|tgz|tar\.gz)$/i.test(name);
  if (archive) {
    const file = join(root, ".upload-" + (safeParts(name).pop() ?? "archive"));
    place(files[0].path, file);
    const out = join(root, "files");
    fs.mkdirSync(out);
    // unzip and tar both refuse entries that climb out with ../, but a link could still point
    // anywhere (and a later entry be written through it): archives with links are refused.
    const zip = /\.zip$/i.test(file);
    if (hasLinks(file, zip)) throw new CliError(`${name} contains symlinks or hard links: upload the folder instead`);
    if (unpackedSize(file, zip, max) > max) throw new CliError(`${name} unpacks to more than ${bytes(max)}`);
    const r = zip ? spawnSync("unzip", ["-q", file, "-d", out]) : spawnSync("tar", ["-xf", file, "-C", out]);
    if (r.error || r.status !== 0) {
      const t = zip ? spawnSync("tar", ["-xf", file, "-C", out]) : r;
      if (t.error || t.status !== 0) throw new CliError(`could not unpack ${name}`);
    }
    fs.rmSync(file);
    dropLinks(out);
    return { path: topFolder(out), files: countFiles(out) };
  }
  const out = join(root, "files");
  fs.mkdirSync(out);
  for (const [i, f] of files.entries()) {
    const parts = safeParts(paths[i] || f.filename);
    if (!parts.length) continue;
    place(f.path, join(out, ...parts));
  }
  return { path: topFolder(out), files: countFiles(out) };
}

/** Whether an archive holds links, from its verbose listing (mode column starts with l or h). */
function hasLinks(file: string, zip: boolean): boolean {
  const list = (cmd: string, args: string[]) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 256 * 1024 ** 2 });
    return r.error || r.status !== 0 ? undefined : r.stdout;
  };
  // macOS tar (bsdtar) lists zips too; Linux has zipinfo.
  const out = zip ? (list("zipinfo", [file]) ?? list("tar", ["-tvf", file])) : list("tar", ["-tvf", file]);
  if (out === undefined) throw new CliError(`could not read ${file.split("/").pop()}`);
  return out.split("\n").some((l) => /^[lh]/.test(l) || / link to /.test(l));
}

/**
 * Bytes the archive's files hold, counted by streaming them to nowhere (no listing format to parse);
 * stops just past the limit. Without a working unzip, bsdtar reads the zip.
 */
function unpackedSize(file: string, zip: boolean, max: number): number {
  const count = (cat: string) => {
    const r = spawnSync("sh", ["-c", `${cat} | head -c ${max + 1} | wc -c`, "sh", file], { encoding: "utf8" });
    return r.error || r.status !== 0 ? undefined : Number(r.stdout.trim());
  };
  const n = zip ? count('unzip -p "$1"') || count('tar -xOf "$1"') : count('tar -xOf "$1"');
  if (n === undefined || Number.isNaN(n)) throw new CliError(`could not read ${file.split("/").pop()}`);
  return n;
}

/** Remove any link that got through anyway: deploy must only ship what was uploaded. */
function dropLinks(dir: string) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (e.isSymbolicLink()) fs.rmSync(join(e.parentPath, e.name), { force: true });
  }
}

/** Descend through folders that hold nothing but one folder (and macOS litter). */
function topFolder(dir: string): string {
  for (;;) {
    const entries = fs.readdirSync(dir).filter((n) => n !== "__MACOSX" && n !== ".DS_Store");
    if (entries.length !== 1 || !isDir(join(dir, entries[0]))) return dir;
    dir = join(dir, entries[0]);
  }
}

function countFiles(dir: string): number {
  return fs.readdirSync(dir, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).length;
}

/** A job's working folder: an existing absolute directory. */
export function jobCwd(cwd: unknown): string | undefined {
  if (cwd === undefined || cwd === null || cwd === "") return undefined;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !isDir(cwd)) throw new CliError("cwd must be an existing folder");
  return cwd;
}
