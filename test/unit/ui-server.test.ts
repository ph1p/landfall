import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { guard } from "../../src/ui/server/auth";
import { bodyJson, bodyLimit, failure, json, listener } from "../../src/ui/server/http";

const SECRET = "s".repeat(48);
const req = (path: string, headers: Record<string, string> = {}, method = "GET") =>
  new Request(`http://127.0.0.1:4777${path}`, { method, headers: { host: "127.0.0.1:4777", ...headers } });
/** The cookie the login link sets. */
const login = () =>
  guard(req(`/login?t=${SECRET}`), SECRET)!
    .headers.get("set-cookie")!
    .split(";")[0];
let loggedIn: { cookie: string };

describe("ui server guard", () => {
  beforeAll(() => {
    loggedIn = { cookie: login() };
  });

  test("refuses foreign hosts (DNS rebinding) and foreign or opaque origins", () => {
    expect(guard(req("/", { ...loggedIn, host: "evil.example:4777" }), SECRET)?.status).toBe(403);
    expect(guard(req("/", { ...loggedIn, origin: "http://evil.example" }), SECRET)?.status).toBe(403);
    expect(guard(req("/", { ...loggedIn, origin: "http://127.0.0.1:5000" }), SECRET)?.status).toBe(403);
    expect(guard(req("/", { ...loggedIn, origin: "null" }), SECRET)?.status).toBe(403);
    expect(guard(req("/", { ...loggedIn, origin: "http://127.0.0.1:4777" }), SECRET)).toBeUndefined();
  });

  test("needs the token: as the login link, then as the cookie", async () => {
    expect(guard(req("/"), SECRET)?.status).toBe(401);
    expect(guard(req("/", { cookie: "landfall_4777=wrong" }), SECRET)?.status).toBe(401);
    expect(guard(req("/login?t=wrong"), SECRET)?.status).toBe(403);
    const r = guard(req(`/login?t=${SECRET}`), SECRET)!;
    expect(r.status).toBe(303);
    const cookie = r.headers.get("set-cookie")!;
    expect(cookie).toContain("HttpOnly; SameSite=Strict");
    // A session cookie: it ends with the browser, and the session with this lf ui.
    expect(cookie).not.toContain("Max-Age");
    expect(guard(req("/", { cookie: cookie.split(";")[0] }), SECRET)).toBeUndefined();
    expect(await guard(req("/ping"), SECRET)!.text()).not.toContain(SECRET);
  });

  test("the cookie holds a session id, never the token", () => {
    const cookie = login();
    expect(cookie).toMatch(/^landfall_4777=[0-9a-f]{64}$/);
    expect(cookie).not.toContain(SECRET);
    // Each login is its own session.
    expect(login()).not.toBe(cookie);
    // The token itself (the old cookie) no longer logs in, under either name.
    expect(guard(req("/", { cookie: `landfall_4777=${SECRET}` }), SECRET)?.status).toBe(401);
    expect(guard(req("/", { cookie: `landfall=${SECRET}` }), SECRET)?.status).toBe(401);
    // Another port's session is not this one's.
    expect(guard(req("/", { cookie: cookie.replace("landfall_4777", "landfall_4778") }), SECRET)?.status).toBe(401);
  });

  test("a restarted lf ui knows no session; the link logs in again", async () => {
    const cookie = login();
    vi.resetModules();
    const fresh = (await import("../../src/ui/server/auth")).guard;
    expect(fresh(req("/", { cookie }), SECRET)?.status).toBe(401);
    const again = fresh(req(`/login?t=${SECRET}`), SECRET)!
      .headers.get("set-cookie")!
      .split(";")[0];
    expect(fresh(req("/", { cookie: again }), SECRET)).toBeUndefined();
  });

  test("api requests only from the page itself", () => {
    expect(guard(req("/api/state", { ...loggedIn, "sec-fetch-site": "same-site" }), SECRET)?.status).toBe(403);
    expect(guard(req("/api/state", { ...loggedIn, "sec-fetch-site": "cross-site" }), SECRET)?.status).toBe(403);
    expect(guard(req("/api/state", { ...loggedIn, "sec-fetch-site": "same-origin" }), SECRET)).toBeUndefined();
    expect(guard(req("/api/state", loggedIn), SECRET)).toBeUndefined();
  });
});

describe("ui server http", () => {
  test("only the upload route takes a large body, however its path is spelled", () => {
    expect(bodyLimit("/api/upload")).toBeGreaterThan(bodyLimit("/api/jobs"));
    expect(bodyLimit("/api/upload?x=1")).toBe(bodyLimit("/api/upload"));
    expect(bodyLimit("/api/upload/../jobs")).toBe(bodyLimit("/api/jobs"));
    expect(bodyLimit("/api/upload/%2e%2e/jobs")).toBe(bodyLimit("/api/jobs"));
    expect(bodyLimit("/api/uploadx")).toBe(bodyLimit("/api/jobs"));
  });

  let server: Server;
  let port: number;
  beforeAll(async () => {
    server = createServer(listener(async (r) => new Response(r.body ? await r.text() : "ok")));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => server.close());

  const send = (path: string, body?: string, headers: Record<string, string | number> = {}) =>
    new Promise<{ status: number; headers: Record<string, unknown>; text: string }>((done, fail) => {
      const r = request({ host: "127.0.0.1", port, path, method: body === undefined ? "GET" : "POST", headers }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => done({ status: res.statusCode!, headers: res.headers, text }));
      });
      r.on("error", fail);
      r.end(body);
    });

  test("every answer refuses framing and sniffing", async () => {
    const r = await send("/");
    expect(r.status).toBe(200);
    expect(r.headers["x-frame-options"]).toBe("DENY");
    expect(r.headers["content-security-policy"]).toBe("frame-ancestors 'none'");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
  });

  test("a client that leaves before the answer does not crash the server", async () => {
    // Ordered by events, not by timers: the client leaves once the handler runs, the handler answers once it saw that.
    let arrived!: () => void;
    let answered!: () => void;
    const there = new Promise<void>((ok) => (arrived = ok));
    const late = new Promise<void>((ok) => (answered = ok));
    const s = createServer(
      listener(async (r) => {
        if (new URL(r.url).pathname !== "/slow") return new Response("ok");
        arrived();
        await new Promise((ok) => r.signal.addEventListener("abort", ok));
        setImmediate(answered);
        return new Response("late");
      }),
    );
    await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
    const port = (s.address() as AddressInfo).port;
    const c = request({ host: "127.0.0.1", port, path: "/slow" });
    c.on("error", () => {});
    c.end();
    await there;
    c.destroy();
    await late;
    expect(await (await fetch(`http://127.0.0.1:${port}/`)).text()).toBe("ok");
    s.close();
  });

  test("a body past the limit is refused up front", async () => {
    const r = await send("/api/upload/../jobs", "x", { "content-length": 2 * 1024 ** 2 });
    expect(r.status).toBe(413);
  });

  test("a chunked body past the limit is refused as too large; one that is not JSON as a bad request", async () => {
    const s = createServer(listener((r) => bodyJson(r).then(json, (e) => failure(e))));
    await new Promise<void>((ok) => s.listen(0, "127.0.0.1", ok));
    const at = (s.address() as AddressInfo).port;
    let answered = false;
    const answer = (write: (c: ReturnType<typeof request>) => void) =>
      new Promise<{ status: number; text: string }>((done, fail) => {
        answered = false;
        const c = request({ host: "127.0.0.1", port: at, path: "/api/jobs", method: "POST" }, (res) => {
          answered = true;
          let text = "";
          res.on("data", (x) => (text += x));
          res.on("end", () => done({ status: res.statusCode!, text }));
        });
        // The server closes the connection once it answered: a late write may fail while the answer is on its way.
        c.on("error", (e) => setTimeout(() => !answered && fail(e), 200));
        write(c);
      });
    // No content-length: node sends it chunked. One byte past the limit, the last chunk and the end in one write,
    // so the server has read everything when it closes (unread bytes would reset the connection).
    const big = await answer((c) => {
      c.write("x".repeat(1024 ** 2));
      c.end("y");
    });
    expect(big.status).toBe(413);
    expect(big.text).toContain("request too large");
    const bad = await answer((c) => c.end("{nope"));
    expect(bad.status).toBe(400);
    expect(bad.text).toContain("not JSON");
    s.close();
  });
});

describe("ui server jobs", () => {
  const policy = { validate: () => {}, mask: (a: string[]) => a };
  const post = (body: unknown) => new Request("http://127.0.0.1/api/jobs", { method: "POST", body: JSON.stringify(body) });

  test("refuses what is not a job before starting one", async () => {
    const { jobsApi } = await import("../../src/ui/server/jobs");
    expect((await jobsApi(post({ argv: ["ui"] }), undefined, undefined, policy)).status).toBe(400);
    expect((await jobsApi(post({ argv: [1] }), undefined, undefined, policy)).status).toBe(400);
    expect((await jobsApi(post({ argv: ["status"], password: { a: 1 } }), undefined, undefined, policy)).status).toBe(400);
    expect((await jobsApi(post({ argv: ["status"], cwd: "relative" }), undefined, undefined, policy)).status).toBe(400);
    expect((await jobsApi(new Request("http://127.0.0.1/api/jobs/nope"), "nope", undefined, policy)).status).toBe(404);
  });
});
