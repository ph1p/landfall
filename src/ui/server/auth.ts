import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { dirname, join } from "node:path";
import { CONFIG_PATH } from "../../core/lib/config";

/**
 * The login token survives restarts, so the printed link stays the same. It is only ever traded for a session
 * (`guard`), which does not survive a restart: after one, the link logs the browser in again. `fresh`: a new one
 * (lf ui --rotate), so the old link stops working.
 */
export function token(fresh = false): string {
  const file = join(dirname(CONFIG_PATH), "ui-token");
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (t.length >= 32 && !fresh) return t;
  } catch {}
  const t = randomBytes(24).toString("hex");
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, t + "\n", { mode: 0o600 });
  return t;
}

const same = (a: string, b: string) => {
  // Bytes, not characters: timingSafeEqual throws on buffers of different length.
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Browsers logged in by the link, by session id. The cookie holds only that id, never the token: cookies are not
 * kept apart by port, so every program on 127.0.0.1 sees it. Kept in memory, so restarting lf ui logs everyone out.
 */
const sessions = new Set<string>();
const MAX_SESSIONS = 100;

function newSession(): string {
  const id = randomBytes(32).toString("hex");
  sessions.add(id);
  // Oldest first: logins past the limit end the oldest sessions.
  for (const old of sessions) {
    if (sessions.size <= MAX_SESSIONS) break;
    sessions.delete(old);
  }
  return id;
}

/** One cookie per port: two lf ui on different ports must not log each other out. */
const cookieName = (url: URL) => `landfall_${url.port || "80"}`;

const cookieValue = (req: Request, name: string) =>
  (req.headers.get("cookie") ?? "")
    .split(/;\s*/)
    .find((p) => p.startsWith(`${name}=`))
    ?.slice(name.length + 1) ?? "";

const knownSession = (id: string) => {
  for (const s of sessions) if (same(id, s)) return true;
  return false;
};

export const fingerprint = (secret: string) => createHash("sha256").update(`landfall-ui:${secret}`).digest("hex");

const LOCAL_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/;

const originHost = (origin: string) => {
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
};

export function guard(req: Request, secret: string): Response | undefined {
  const url = new URL(req.url);
  // Only this machine's browser: a page elsewhere that resolves its own name to 127.0.0.1
  // (DNS rebinding) sends its own Host, and cross-site requests carry a foreign Origin.
  const host = req.headers.get("host") ?? "";
  if (!LOCAL_HOST.test(host)) return new Response("forbidden host", { status: 403 });
  const origin = req.headers.get("origin");
  if (origin !== null && originHost(origin) !== host) return new Response("forbidden origin", { status: 403 });

  // Another lf ui of this user answers with the same hash; the token itself never leaves (see `running`).
  if (url.pathname === "/ping") return new Response(fingerprint(secret));
  if (url.pathname === "/login") {
    if (!same(url.searchParams.get("t") ?? "", secret)) return new Response("wrong or missing token, use the link lf ui printed", { status: 403 });
    // The permanent token buys a session for this lf ui only; no Max-Age: it ends with the browser too.
    return new Response(null, {
      status: 303,
      headers: { location: "/", "set-cookie": `${cookieName(url)}=${newSession()}; HttpOnly; SameSite=Strict; Path=/` },
    });
  }
  if (!knownSession(cookieValue(req, cookieName(url)))) {
    return new Response("Open the link `lf ui` printed (it logs this browser in).", { status: 401, headers: { "content-type": "text/plain" } });
  }
  if (url.pathname.startsWith("/api/")) {
    // SameSite=Strict still sends the cookie from other ports of 127.0.0.1 (same site), and an <img> sends
    // no Origin: only this page's own requests (or non-browser clients, which send no Sec-Fetch-Site) get in.
    const site = req.headers.get("sec-fetch-site");
    if (site && site !== "same-origin" && site !== "none") return new Response("forbidden", { status: 403 });
  }
  return undefined;
}
