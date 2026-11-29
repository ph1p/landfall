import fs from "node:fs";
import { HttpError } from "./http";

export interface Received {
  /** Text fields by name, in order. */
  fields: Map<string, string[]>;
  /** File parts in order: the part's field name, the file name the browser sent, where it was written. */
  files: { name: string; filename: string; path: string; size: number }[];
}

/** A text field longer than this is not one the page sends. */
const MAX_FIELD = 64 * 1024;
const MAX_HEADERS = 16 * 1024;

const bad = (why: string) => new HttpError(`the upload is not valid form data: ${why}`, 400);

/** The boundary from a `multipart/form-data; boundary=…` content type. */
export function boundaryOf(contentType: string | null): string {
  const m = /^multipart\/form-data\s*;(?:.*;)?\s*boundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType ?? "");
  const b = m?.[1] ?? m?.[2];
  if (!b || b.length > 70) throw bad("no boundary");
  return b;
}

/** `form-data; name="file"; filename="a.txt"` → its name and filename (browsers escape quotes as %22). */
function disposition(headers: string) {
  const line = headers.split("\r\n").find((l) => /^content-disposition:/i.test(l)) ?? "";
  const param = (key: string) => new RegExp(`;\\s*${key}="([^"]*)"`, "i").exec(line)?.[1];
  const name = param("name");
  if (name === undefined) throw bad("a part without a name");
  return { name, filename: param("filename") };
}

/**
 * Read a multipart/form-data body as it arrives: text fields into memory, each file straight into the file
 * `fileAt(index)` names, so an upload is never held in memory whole. The body's own limit (http.ts) caps it.
 */
export async function receiveMultipart(body: ReadableStream<Uint8Array> | null, contentType: string | null, fileAt: (i: number) => string): Promise<Received> {
  const delimiter = Buffer.from(`\r\n--${boundaryOf(contentType)}`);
  const got: Received = { fields: new Map(), files: [] };
  if (!body) throw bad("no body");
  // The first boundary has no line break before it: start with one, so every boundary is the same delimiter.
  let buf: Buffer = Buffer.from("\r\n");
  let state = "preamble" as "preamble" | "next" | "headers" | "body" | "end";
  let field: { name: string; chunks: Buffer[]; size: number } | undefined;
  let file: { fd: number; entry: Received["files"][number] } | undefined;

  const take = (data: Buffer) => {
    if (file) {
      fs.writeSync(file.fd, data);
      file.entry.size += data.length;
    } else if (field) {
      field.size += data.length;
      if (field.size > MAX_FIELD) throw bad(`the field ${field.name} is too long`);
      field.chunks.push(data);
    }
  };
  const endPart = () => {
    if (file) {
      fs.closeSync(file.fd);
      got.files.push(file.entry);
      file = undefined;
    } else if (field) {
      const list = got.fields.get(field.name) ?? [];
      list.push(Buffer.concat(field.chunks).toString("utf8"));
      got.fields.set(field.name, list);
      field = undefined;
    }
  };
  // Move through what is buffered as far as it goes; the rest waits for the next chunk.
  const step = (): boolean => {
    if (state === "preamble" || state === "body") {
      const at = buf.indexOf(delimiter);
      if (at < 0) {
        // Keep what could be the start of a delimiter that the next chunk completes.
        const safe = buf.length - delimiter.length + 1;
        if (safe > 0) {
          if (state === "body") take(buf.subarray(0, safe));
          buf = buf.subarray(safe);
        }
        return false;
      }
      if (state === "body") (take(buf.subarray(0, at)), endPart());
      buf = buf.subarray(at + delimiter.length);
      state = "next";
      return true;
    }
    if (state === "next") {
      if (buf.length < 2) return false;
      const two = buf.subarray(0, 2).toString("latin1");
      if (two === "--") return ((state = "end"), false);
      if (two !== "\r\n") throw bad("a broken boundary");
      buf = buf.subarray(2);
      state = "headers";
      return true;
    }
    if (state === "headers") {
      const at = buf.indexOf("\r\n\r\n");
      if (at < 0) {
        if (buf.length > MAX_HEADERS) throw bad("part headers too long");
        return false;
      }
      const { name, filename } = disposition(buf.subarray(0, at).toString("utf8"));
      buf = buf.subarray(at + 4);
      if (filename === undefined) field = { name, chunks: [], size: 0 };
      else {
        const path = fileAt(got.files.length);
        // The default mode (644 under the usual umask): deploy keeps it, and a web server in the container must read the
        // file. The uploads folder (700) keeps others out on this machine.
        file = { fd: fs.openSync(path, "wx"), entry: { name, filename, path, size: 0 } };
      }
      state = "body";
      return true;
    }
    return false;
  };

  const reader = body.getReader();
  try {
    while (state !== "end") {
      const { value, done } = await reader.read();
      if (done) throw bad("it ends before its last boundary");
      buf = buf.length ? Buffer.concat([buf, value]) : Buffer.from(value);
      while (step());
    }
  } finally {
    if (file) fs.closeSync(file.fd);
    // Whatever follows the last boundary is not read: the client is done.
    reader.cancel().catch(() => {});
  }
  return got;
}
