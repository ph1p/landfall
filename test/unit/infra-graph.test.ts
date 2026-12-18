import { describe, expect, it } from "vitest";
import { BOX, infraGraph, NODE_H, NODE_W, STEP, type ServerInput } from "../../src/core/views/infra-graph";
import type { Overview, AppStatus } from "../../src/core/server/overview";
import type { Remembered } from "../../src/core/deploy/remembered";

const app = (name: string, o: Partial<AppStatus> = {}): AppStatus =>
  ({
    meta: { name, volumes: [] },
    status: "Up 2 hours",
    services: [{ service: "web", container: `${name}-web-1`, status: "Up 2 hours" }],
    domains: [],
    redirects: [],
    kind: "compose",
    ...o,
  }) as unknown as AppStatus;

const overview = (o: Partial<Overview> = {}): Overview =>
  ({
    ready: true,
    traefik: "Up 3 days",
    proxy: "traefik",
    adopted: false,
    apps: [],
    others: [],
    dashboard: { hosts: [], tunnel: false },
    unrouted: [],
    redirects: { list: [] },
    owner: {},
    ...o,
  }) as unknown as Overview;

const web: ServerInput = {
  name: "web",
  target: "root@203.0.113.7",
  reach: "ok",
  overview: overview({
    apps: [
      app("blog", { domains: ["blog.example.com"], redirects: ["www.blog.example.com"], main: "web", meta: { name: "blog", volumes: ["data"] } as never }),
      app("worker", { status: "", services: [] }),
    ],
    others: [{ name: "grafana", domains: ["grafana.example.com"], status: "Up 1 day", containers: ["grafana"] } as never],
    unrouted: [{ container: "redis", status: "Up 1 day", image: "redis:7", ports: [6379] }],
    redirects: { list: [{ host: "old.example.com", to: "https://blog.example.com", permanent: true, path: false }] } as never,
  }),
};
const fresh: ServerInput = { name: "fresh", target: "admin@198.51.100.2", reach: "ok", overview: overview({ ready: false, traefik: "" }) };
const ids = (g: ReturnType<typeof infraGraph>) => g.nodes.map((n) => n.id);
const edge = (g: ReturnType<typeof infraGraph>, from: string, to: string) => g.edges.find((e) => e.from === from && e.to === to);

describe("infraGraph", () => {
  it("connects machine, server, Traefik, apps and their children", () => {
    const g = infraGraph([web], []);
    expect(edge(g, "machine", "server:web")).toMatchObject({ kind: "ssh", health: "up" });
    expect(edge(g, "server:web", "proxy:web")).toMatchObject({ kind: "proxy", health: "up" });
    expect(edge(g, "proxy:web", "app:web:blog")).toMatchObject({ kind: "route", health: "up" });
    // No domain: reachable through a tunnel only.
    expect(edge(g, "proxy:web", "app:web:worker")?.kind).toBe("tunnel");
    expect(edge(g, "app:web:blog", "service:web:blog:web")?.kind).toBe("runs");
    expect(edge(g, "app:web:blog", "volume:web:blog:data")?.kind).toBe("mount");
    expect(edge(g, "app:web:blog", "domain:web:blog.example.com")?.kind).toBe("serves");
    // A redirect host points at the app it redirects to.
    expect(edge(g, "domain:web:www.blog.example.com", "app:web:blog")?.kind).toBe("redirect");
    expect(edge(g, "proxy:web", "external:web:grafana")?.kind).toBe("route");
    expect(edge(g, "server:web", "container:web:redis")?.kind).toBe("tunnel");
    expect(edge(g, "proxy:web", "redirect:web:old.example.com")?.kind).toBe("redirect");
    expect(g.nodes.find((n) => n.id === "app:web:worker")?.health).toBe("down");
    // Every edge joins two nodes that exist.
    const all = new Set(ids(g));
    for (const e of g.edges) expect(all.has(e.from) && all.has(e.to), e.id).toBe(true);
  });

  it("offers what is missing as ghost nodes", () => {
    const g = infraGraph([web, fresh], []);
    expect(ids(g)).toContain("add:app:web");
    expect(ids(g)).toContain("add:domain:web:blog");
    expect(ids(g)).not.toContain("add:domain:web:worker");
    expect(ids(g)).toContain("add:server");
    const setup = g.nodes.find((n) => n.id === "add:setup:fresh");
    expect(setup).toMatchObject({ add: "setup", label: "Set up this server" });
    // Not set up: nothing to deploy to yet.
    expect(ids(g)).not.toContain("add:app:fresh");
  });

  it("leaves out the layers turned off", () => {
    const g = infraGraph([web], [], { containers: false, volumes: false, domains: false, others: false, add: false });
    const kinds = new Set(g.nodes.map((n) => n.kind));
    for (const k of ["service", "volume", "domain", "external", "container", "add"]) expect(kinds.has(k as never), k).toBe(false);
    expect(ids(g)).toContain("app:web:blog");
  });

  it("gives each server its own band, without overlapping nodes", () => {
    const g = infraGraph([web, fresh], []);
    const [a, b] = g.bands;
    expect(a.server).toBe("web");
    expect(b.y).toBeGreaterThan(a.y + a.h);
    const seen = new Set<string>();
    for (const n of g.nodes) {
      const k = `${n.x},${n.y}`;
      expect(seen.has(k), `${n.id} overlaps`).toBe(false);
      seen.add(k);
    }
    expect(g.height).toBeGreaterThanOrEqual(Math.max(...g.nodes.map((n) => n.y)) + NODE_H);
  });

  it("puts what runs on a server inside its box", () => {
    const g = infraGraph([web, fresh], []);
    for (const b of g.bands) {
      const server = g.nodes.find((n) => n.id === `server:${b.server}`)!;
      expect(server).toMatchObject({ x: BOX.x, y: b.y });
      for (const n of g.nodes.filter((n) => n.server === b.server && n.kind !== "server")) {
        expect(n.x, n.id).toBeGreaterThanOrEqual(BOX.x);
        expect(n.x + NODE_W, n.id).toBeLessThanOrEqual(BOX.x + BOX.w);
        expect(n.y, n.id).toBeGreaterThanOrEqual(b.y + BOX.head);
        expect(n.y + NODE_H, n.id).toBeLessThanOrEqual(b.y + b.h);
      }
    }
  });

  it("puts local projects beside the app they deploy", () => {
    const p = (name: string, server: string): Remembered => ({ path: `/home/me/${name}`, name, server, domains: [], kind: "compose", at: "" }) as Remembered;
    const g = infraGraph([web], [p("blog", "web"), p("gone", "web"), p("elsewhere", "nope")]);
    const blog = g.nodes.find((n) => n.id === "project:/home/me/blog")!;
    // Projects line up with what they deploy, in its order; "gone" points at the server's header above the app.
    const app = g.nodes.find((n) => n.id === "app:web:blog")!;
    const gone = g.nodes.find((n) => n.id === "project:/home/me/gone")!;
    expect(gone.y).toBe(STEP);
    expect(blog.y).toBe(Math.max(gone.y + STEP, app.y));
    expect(edge(g, "project:/home/me/blog", "app:web:blog")).toMatchObject({ kind: "deploys", health: "" });
    // Its app is gone: it points at its server, as a warning.
    expect(edge(g, "project:/home/me/gone", "server:web")).toMatchObject({ kind: "deploys", health: "warn" });
    // Its server is not registered: not drawn.
    expect(ids(g)).not.toContain("project:/home/me/elsewhere");
  });

  it("draws the containers of one Compose project as one node", () => {
    const mail = (container: string, status = "Up 1 day") => ({ container, status, image: "mailserver", ports: [], project: "mail" });
    const g = infraGraph([{ ...web, overview: overview({ unrouted: [mail("mail-smtp-1"), mail("mail-imap-1", "Exited (1) 2 hours ago")] }) }], []);
    expect(g.nodes.filter((n) => n.kind === "container")).toEqual([
      expect.objectContaining({ id: "container:web:mail", label: "mail", ref: "mail", sub: "2 containers · tunnel only", health: "down" }),
    ]);
  });

  it("folds a server to itself and its proxy, with a summary", () => {
    const g = infraGraph([web, fresh], [], { folded: ["web"] });
    expect(ids(g).filter((i) => i.includes(":web"))).toEqual(["server:web", "proxy:web"]);
    // The worker has no running container: the folded server shows it as down.
    expect(g.nodes.find((n) => n.id === "server:web")).toMatchObject({ health: "down", sub: expect.stringContaining("2 apps") });
    expect(ids(g)).toContain("add:setup:fresh");
  });

  it("draws the tenants the central Traefik passes domains to", () => {
    const shared: ServerInput = {
      ...web,
      overview: overview({
        tenants: [
          { user: "alice", domains: ["a.example.com", "shop.a.example.com"] },
          { user: "bob", domains: [] },
        ],
      }),
      tenantRows: [{ user: "alice", active: true, running: true, apps: 2 }],
    };
    const g = infraGraph([shared], []);
    expect(edge(g, "proxy:web", "tenant:web:alice")).toMatchObject({ kind: "passthrough", health: "up" });
    expect(g.nodes.find((n) => n.id === "tenant:web:alice")).toMatchObject({ kind: "tenant", ref: "alice", sub: "tenant · 2 apps · running" });
    expect(edge(g, "tenant:web:alice", "domain:web:shop.a.example.com")?.kind).toBe("serves");
    // Not read yet: no dot.
    expect(g.nodes.find((n) => n.id === "tenant:web:bob")?.health).toBe("");
    expect(ids(infraGraph([shared], [], { tenants: false }))).not.toContain("tenant:web:alice");
    expect(infraGraph([shared], [], { folded: ["web"] }).nodes.find((n) => n.id === "server:web")?.sub).toContain("2 tenants");
  });

  it("offers a tenant login no setup", () => {
    const g = infraGraph([{ ...fresh, tenant: true }], []);
    expect(ids(g)).not.toContain("add:setup:fresh");
    expect(g.nodes.find((n) => n.id === "server:fresh")?.sub).toBe("tenant · admin@198.51.100.2");
  });

  it("draws a server it cannot read", () => {
    const g = infraGraph([{ name: "down", target: "x", reach: "down", error: "ssh: connect refused" }], []);
    expect(g.nodes.find((n) => n.id === "server:down")).toMatchObject({ health: "down", sub: "cannot read it" });
    expect(edge(g, "machine", "server:down")?.health).toBe("down");
  });

  it("draws a server that keeps the old layout as one to upgrade, not as down", () => {
    const error = "old keeps its apps in /opt/landfall/sites, as landfall before 1.0 did: run `lf server upgrade` first";
    const g = infraGraph([{ name: "old", target: "x", reach: "ok", error }], []);
    expect(g.nodes.find((n) => n.id === "server:old")).toMatchObject({ health: "warn", sub: "needs lf server upgrade" });
  });

  it("links the same app on the servers of its group, and not on a server that left it", () => {
    const on = (name: string, servers: string[]): ServerInput => ({
      name,
      target: name,
      reach: "ok",
      overview: overview({ apps: [app("blog", { meta: { name: "blog", volumes: [], group: { servers } } as never })] }),
    });
    const g = infraGraph([on("a", ["a", "b"]), on("b", ["a", "b"]), on("c", ["c"])], []);
    expect(g.edges.filter((e) => e.kind === "group").map((e) => e.id)).toEqual(["group:app:a:blog>app:b:blog"]);
    expect(g.nodes.find((n) => n.id === "app:a:blog")?.sub).toContain("group");
  });

  it("links an app's copies on the other servers to the service pinned to one of them", () => {
    const release = {
      id: "1",
      at: "",
      services: [
        { name: "web", networks: [] },
        { name: "db", networks: [], pin: { server: "a", expose: [5432] } },
      ],
    };
    const on = (name: string, services: string[]): ServerInput => ({
      name,
      target: name,
      reach: "ok",
      overview: overview({
        apps: [
          app("blog", {
            meta: { name: "blog", volumes: [], current: "1", releases: [release], group: { servers: ["a", "b"], self: name, ips: { a: "10.0.0.2" } } } as never,
            services: services.map((x) => ({ service: x, container: `blog-${x}-1`, status: "Up 2 hours" })),
          }),
        ],
      }),
    });
    const g = infraGraph([on("a", ["web", "db"]), on("b", ["web"])], []);
    expect(g.edges.filter((e) => e.kind === "pin").map((e) => e.id)).toEqual(["pin:app:b:blog>service:a:blog:db"]);
  });

  it("links an edge's Traefik to the app's copies it sends requests to; off ones grey", () => {
    const on = (name: string): ServerInput => ({
      name,
      target: name,
      reach: "ok",
      overview: overview({ apps: [app("blog", { meta: { name: "blog", volumes: [], group: { servers: ["a", "b"] } } as never })] }),
    });
    const servers = [
      { name: "a", ip: "10.0.0.2", weight: 1 },
      { name: "b", ip: "10.0.0.3", weight: 1, off: true as const },
      { name: "gone", ip: "10.0.0.4", weight: 1 },
    ];
    const e: ServerInput = { name: "e", target: "e", reach: "ok", overview: overview({ edges: [{ app: "blog", hosts: ["blog.test"], servers }] }) };
    const g = infraGraph([e, on("a"), on("b")], []);
    expect(g.edges.filter((x) => x.kind === "edge").map((x) => [x.id, x.health])).toEqual([
      ["edge:proxy:e>app:a:blog", "up"],
      ["edge:proxy:e>app:b:blog", ""],
    ]);
  });
});
