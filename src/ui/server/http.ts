import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable, Transform, pipeline } from "node:stream";
import { CliError, errorMessage } from "../../core/lib/term";

export const json = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });

/** An error that answers with its own status: a request body too large (413), one that is not JSON (400). */
export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/** The error that says what went wrong: reading a body wraps the stream's error, so a cause counts too. */
function known(e: any): HttpError | CliError | undefined {
  for (let x = e, i = 0; x && i < 3; x = x.cause, i++) if (x instanceof HttpError || x instanceof CliError) return x;
  return undefined;
}

// A CliError is a refusal or a failed step the user can act on, not a crash in the server.
const statusOf = (e: any) => {
  const k = known(e);
  return k instanceof HttpError ? k.status : k ? 400 : 500;
};

export const failure = (e: any, status = statusOf(e)) => json({ error: errorMessage(known(e) ?? e) }, status);

/** A request's JSON body; anything else is the client's mistake (400), not the server's. */
export async function bodyJson<T>(req: Request): Promise<T> {
  let text: string;
  try {
    text = await req.text();
  } catch (e) {
    throw statusOf(e) === 413 ? e : new HttpError("could not read the request body", 400);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError("the request body is not JSON", 400);
  }
}

/** Request bodies: uploads may be a whole project, everything else is a small JSON. */
const MAX_UPLOAD = 512 * 1024 ** 2;
const MAX_BODY = 1024 ** 2;

export function bodyLimit(path: string | undefined): number {
  let pathname: string;
  try {
    pathname = new URL(path ?? "/", "http://127.0.0.1").pathname;
  } catch {
    return MAX_BODY;
  }
  return pathname === "/api/upload" ? MAX_UPLOAD : MAX_BODY;
}

const SECURITY_HEADERS: Record<string, string> = {
  "x-frame-options": "DENY",
  "content-security-policy": "frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/**
 * The request body, failing once it passes `limit` bytes (a chunked body has no length to check up front).
 * It stops reading there; the connection closes once the answer (413) is written.
 */
function capped(req: IncomingMessage, res: ServerResponse, limit: number): Readable {
  let seen = 0;
  return req.pipe(
    new Transform({
      transform(chunk: Buffer, _enc, done) {
        seen += chunk.length;
        if (seen <= limit) return done(null, chunk);
        // A client that keeps sending must not keep the socket busy: read no more, and close it after the answer.
        req.unpipe();
        req.pause();
        res.shouldKeepAlive = false;
        res.on("finish", () => req.destroy());
        done(new HttpError("request too large", 413));
      },
    }),
  );
}

/** A node request's headers as fetch Headers. */
export function headersOf(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) for (const x of [v ?? []].flat()) headers.append(k, x);
  return headers;
}

/** Serve a fetch-style handler with node:http; the request's signal aborts when the client goes away. */
export function listener(handler: (req: Request) => Promise<Response>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    let r: Response;
    try {
      const headers = headersOf(req);
      const limit = bodyLimit(req.url);
      if (Number(req.headers["content-length"]) > limit) {
        res.writeHead(413).end("request too large");
        return;
      }
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : (Readable.toWeb(capped(req, res, limit)) as ReadableStream);
      r = await handler(
        new Request(`http://${req.headers.host ?? "127.0.0.1"}${req.url}`, {
          method: req.method,
          headers,
          body,
          signal: abort.signal,
          duplex: "half",
        } as RequestInit),
      );
    } catch {
      r = new Response("bad request", { status: 400 });
    }
    for (const [k, v] of r.headers) if (k !== "set-cookie") res.setHeader(k, v);
    const cookies = r.headers.getSetCookie();
    if (cookies.length) res.setHeader("set-cookie", cookies);
    // The client left while the handler ran: nothing to write to, and pipeline would throw.
    if (res.destroyed) {
      r.body?.cancel().catch(() => {});
      return;
    }
    res.writeHead(r.status);
    if (!r.body) return res.end();
    pipeline(Readable.fromWeb(r.body as any), res, () => {});
  };
}
