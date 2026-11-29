import bcrypt from "bcryptjs";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { portScheme, routerPort } from "../../src/core/ssh/tunnel";
import { htpasswd, traefikSettings } from "../../src/core/traefik/traefik";
import { containerPorts, dashboardHosts, hasDashboardTunnel } from "../../src/core/server/overview";
import { DEFAULT_TRAEFIK_IMAGE, parseProxy, proxyFile } from "../../src/core/ssh/templates";
import { TLS_FILE, traefikCompose } from "../../src/core/traefik/compose";
import { adoptCompose } from "../../src/core/site/compose-edit";
import { analyze, ruleHosts } from "../../src/core/site/analyze";
import { besideCompose, generatedCompose, nginxConf } from "../../src/core/site/generate";
import { findRoute, routePlan, mainService, siteDomains, siteRedirects } from "../../src/core/site/routing";
import { isCidr } from "../../src/core/site/x-landfall";
import { localCompose, folderVolumes, secretUsers } from "../../src/core/site/compose-config";
import { overrideYaml, ejectYaml } from "../../src/core/site/override";
import { routeLabels } from "../../src/core/site/traefik-labels";
import type { Release, SiteMeta } from "../../src/core/site/meta";
import YAML from "yaml";

const tmp = () => fs.mkdtempSync(join(tmpdir(), "landfall-test-"));

describe("templates", () => {
  const release: Release = {
    id: "20260101000000",
    at: "",
    services: [
      { name: "web", networks: ["default"], build: true, port: 3000 },
      { name: "admin", networks: ["default"], port: 8080, domains: ["admin.a.com"] },
      { name: "db", networks: ["default"] },
    ],
  };
  const meta: SiteMeta = {
    name: "blog",
    kind: "compose",
    domains: ["a.com", "www.a.com"],
    current: release.id,
    releases: [release],
    createdAt: "",
    updatedAt: "",
  };

  test("labels route all domains over TLS", () => {
    const l = routeLabels(
      "blog",
      release.services[0],
      { port: 3000, domains: meta.domains },
      { container: "traefik", network: "web", entrypoint: "websecure", resolver: "le" },
    );
    expect(l["traefik.http.routers.blog_web.rule"]).toBe("Host(`a.com`) || Host(`www.a.com`)");
    expect(l["traefik.http.routers.blog_web.tls.certresolver"]).toBe("le");
    expect(l["traefik.http.services.blog_web.loadbalancer.server.port"]).toBe("3000");
    expect(Object.keys(l).some((k) => k.includes("basicauth"))).toBe(false);
  });

  test("override: project name, release tag, proxy network only on routed services", () => {
    const p = { container: "x", network: "proxy", entrypoint: "https", resolver: "acme" };
    expect(parseProxy(proxyFile(p))).toEqual(p);
    const y = overrideYaml(meta, release, p);
    expect(y).toContain('name: "blog"');
    expect(y).toContain('image: "blog-web:20260101000000"');
    expect(y).toContain('"traefik.http.routers.blog_web.tls.certresolver": "acme"');
    expect(y).toContain('"traefik.http.routers.blog_admin.rule": "Host(`admin.a.com`)"');
    expect(y).toMatch(/"db":\n    labels:/);
    expect(y).toContain('  landfall-proxy:\n    name: "proxy"\n    external: true');
  });

  test("redirects: their own router, a permanent redirect to the first domain, no login", () => {
    const m: SiteMeta = { ...meta, domains: ["a.com"], redirects: ["www.a.com", "old.example"], auth: ["bob:h1"] };
    const raw = overrideYaml(m, release);
    expect(raw).toContain('"traefik.http.middlewares.blog_web-redirect.redirectregex.replacement": "https://a.com$${1}"');
    const y = YAML.parse(raw).services;
    const l = y.web.labels;
    expect(l["traefik.http.routers.blog_web.rule"]).toBe("Host(`a.com`)");
    expect(l["traefik.http.routers.blog_web-redirect.rule"]).toBe("Host(`www.a.com`) || Host(`old.example`)");
    expect(l["traefik.http.routers.blog_web-redirect.middlewares"]).toBe("blog_web-redirect");
    expect(l["traefik.http.routers.blog_web-redirect.tls.certresolver"]).toBe("le");
    expect(l["traefik.http.middlewares.blog_web-redirect.redirectregex.permanent"]).toBe("true");
    // Only the main service redirects.
    expect(Object.keys(y.admin.labels).some((k) => k.includes("redirect"))).toBe(false);
    expect(siteRedirects(m)).toEqual({ hosts: ["www.a.com", "old.example"], to: "a.com" });
    // No domain to point at: no redirect router.
    const none = { ...m, domains: [] };
    expect(Object.keys(YAML.parse(overrideYaml(none, release)).services.web.labels ?? {}).some((k) => k.includes("redirect"))).toBe(false);
    expect(siteRedirects(none)).toEqual({ hosts: [] });
  });

  test("override escapes $ in basic auth", () => {
    const y = overrideYaml({ ...meta, auth: ["bob:$2y$05$x"] }, release);
    expect(y).toContain('"traefik.http.middlewares.blog-auth.basicauth.users": "bob:$$2y$$05$$x"');
    expect(y).toContain('"traefik.http.routers.blog_web.middlewares": "blog-auth"');
  });

  test("allow and route logins: an address check before the login, a route's own login in place of the site's", () => {
    const r: Release = {
      ...release,
      services: [
        {
          name: "web",
          networks: ["default"],
          port: 3000,
          allow: ["10.0.0.0/8"],
          routes: [
            { port: 3001, subdomain: "admin", allow: ["203.0.113.7"] },
            { port: 3002, subdomain: "hooks" },
          ],
        },
      ],
    };
    const m: SiteMeta = { ...meta, releases: [r], auth: ["bob:h1"], routeAuth: { "web:3001": ["ann:h2"], "web:3002": [] } };
    const y = YAML.parse(overrideYaml(m, r)).services.web.labels;
    expect(y["traefik.http.middlewares.blog_web-allow.ipallowlist.sourcerange"]).toBe("10.0.0.0/8");
    expect(y["traefik.http.routers.blog_web.middlewares"]).toBe("blog_web-allow,blog-auth");
    expect(y["traefik.http.middlewares.blog-auth.basicauth.users"]).toBe("bob:h1");
    expect(y["traefik.http.routers.blog_web_3001.middlewares"]).toBe("blog_web_3001-allow,blog_web_3001-auth");
    expect(y["traefik.http.middlewares.blog_web_3001-auth.basicauth.users"]).toBe("ann:h2");
    expect(y["traefik.http.routers.blog_web_3002.middlewares"]).toBeUndefined();

    expect(findRoute(m, "admin")).toEqual({ key: "web:3001", domains: ["admin.a.com", "admin.www.a.com"] });
    expect(findRoute(m, "hooks.a.com")).toMatchObject({ key: "web:3002" });
    expect(findRoute(m, "web")).toMatchObject({ key: "web:3000" });
    expect(findRoute(m, "web:3001")).toMatchObject({ key: "web:3001" });
    expect(findRoute(m, "nope")).toEqual({ routes: ["web:3000", "web:3001", "web:3002"] });
  });

  test("eject: the labels for your own Traefik, built from source and with Docker's own volumes", () => {
    const p = { container: "t", network: "edge", entrypoint: "https", resolver: "le" };
    const y = ejectYaml({ ...meta, volumes: ["content"], auth: ["bob:h"] }, release, p);
    expect(y).toMatch(/^# What landfall added to blog/);
    expect(y).toContain("docker compose -f compose.yaml -f compose.traefik.yaml up -d");
    const doc = YAML.parse(y);
    expect(doc.name).toBe("blog");
    expect(doc.services.web.image).toBeUndefined();
    expect(doc.services.web.labels["traefik.http.routers.blog_web.middlewares"]).toBe("blog-auth");
    expect(doc.services.web.labels["landfall.managed"]).toBeUndefined();
    expect(doc.services.db).toBeUndefined();
    expect(doc.networks["landfall-proxy"]).toEqual({ name: "edge", external: true });
    expect(doc.volumes).toBeUndefined();
  });

  test("allow: addresses and CIDR ranges, on a port or a route", () => {
    const dir = tmp();
    const a = analyze(
      {
        services: {
          web: { image: "w", "x-landfall": { port: 3000, allow: "192.168.1.0/24", routes: [{ port: 3001, subdomain: "a", allow: ["::1", "2001:db8::/32"] }] } },
        },
      },
      dir,
    );
    expect(a.errors).toEqual([]);
    expect(a.services[0]).toMatchObject({ allow: ["192.168.1.0/24"], routes: [{ port: 3001, subdomain: "a", allow: ["::1", "2001:db8::/32"] }] });
    expect(routePlan(a.services, ["x.io"])[0].allow).toEqual(["192.168.1.0/24"]);
    const bad = analyze(
      {
        services: {
          web: { image: "w", "x-landfall": { port: 3000, allow: ["10.0.0.0/33", "example.com"], routes: [{ port: 3001, subdomain: "a", allow: [] }] } },
        },
      },
      dir,
    );
    expect(bad.errors.join("\n")).toMatch(/not 10\.0\.0\.0\/33, example\.com/);
    expect(bad.errors.join("\n")).toMatch(/allow is empty/);
    expect(
      analyze({ services: { w: { image: "w", "x-landfall": { allow: ["1.2.3.4"], routes: [{ port: 3001, subdomain: "a" }] } } } }, dir).errors.join(),
    ).toMatch(/put allow on its routes/);
    expect([isCidr("1.2.3.4"), isCidr("1.2.3.4/32"), isCidr("fe80::1/64"), isCidr("1.2.3.4/x"), isCidr("1.2.3")]).toEqual([true, true, true, false, false]);
  });

  test("volumes: bound to the site's folder, Compose's own only", () => {
    const y = overrideYaml({ ...meta, volumes: ["content"] }, release);
    expect(y).toContain('volumes:\n  "content":\n    driver_opts:\n      type: none\n      o: bind\n      device: "/opt/landfall/sites/blog/volumes/content"');
    expect(overrideYaml({ ...meta, volumes: ["content"], adopted: "/srv/x" }, release)).not.toContain("driver_opts");
    expect(overrideYaml(meta, release)).not.toMatch(/^volumes:/m);
    const config = {
      name: "20260101000000",
      volumes: {
        content: { name: "20260101000000_content" },
        named: { name: "mine" },
        ext: { name: "ext", external: true },
        nfs: { name: "20260101000000_nfs", driver_opts: { type: "nfs" } },
        plug: { name: "20260101000000_plug", driver: "rexray" },
      },
    };
    expect(folderVolumes(config)).toEqual(["content"]);
    // Kept when compose.yaml drops it (a rollback goes back to it), not when it makes it its own.
    expect(folderVolumes(config, ["old", "nfs", "content"])).toEqual(["content", "old"]);
    expect(folderVolumes({ name: "x" })).toEqual([]);
  });

  test("secrets: generated sites mount every one, a compose.yaml names its own", () => {
    const y = overrideYaml({ ...meta, kind: "image", secrets: ["DB_PASS", "tls.key"] }, release);
    expect(y).toMatch(/"web":\n(.*\n)*?    secrets:\n      - "DB_PASS"\n      - "tls.key"/);
    expect(y).toContain('secrets:\n  "DB_PASS":\n    file: "./.secrets/DB_PASS"\n  "tls.key":\n    file: "./.secrets/tls.key"');
    expect(overrideYaml({ ...meta, secrets: ["DB_PASS"] }, release)).not.toContain("secrets:");
    const config = {
      secrets: { db: { file: "/opt/landfall/sites/blog/releases/1/.secrets/DB_PASS" }, other: { file: "/x/y" } },
      services: { web: { secrets: [{ source: "db", target: "db" }] }, worker: { secrets: ["db"] }, cache: { secrets: ["other"] }, x: {} },
    };
    expect(secretUsers(config, ["DB_PASS"])).toEqual(["web", "worker"]);
    expect(secretUsers(config, ["NOPE"])).toEqual([]);
    expect(secretUsers(undefined, ["DB_PASS"])).toEqual([]);
  });

  test("site domains: the main service's plus each service's own", () => {
    expect(mainService(release)?.name).toBe("web");
    expect(siteDomains(meta)).toEqual(["a.com", "www.a.com", "admin.a.com"]);
    expect(ruleHosts('Host(`a.x`) || Host(`B.x`, "c.x") && PathPrefix(`/`)')).toEqual(["a.x", "b.x", "c.x"]);
  });

  test("generated compose files", () => {
    expect(generatedCompose("static")).toContain("./public:/usr/share/nginx/html:ro");
    expect(generatedCompose("image", { image: "ghcr.io/x/y:1", port: 4000 })).toContain('image: "ghcr.io/x/y:1"');
    expect(generatedCompose("dockerfile", { port: 4000 })).toContain("port: 4000");
    // a worker is not routed; volumes are named after their folder and outlive the release
    const worker = generatedCompose("dockerfile", { app: "Python", volumes: ["/app/data"] });
    expect(worker).not.toContain("x-landfall");
    expect(YAML.parse(worker)).toMatchObject({ services: { app: { volumes: ["app-data:/app/data"] } }, volumes: { "app-data": {} } });
    const local = YAML.parse(generatedCompose("dockerfile", { volumes: ["/app/data", "/app/cache"], local: ["app-cache"] }));
    expect(local.volumes).toEqual({ "app-data": {}, "app-cache": { "x-landfall": { local: true } } });
    expect(analyze(YAML.parse(worker), "/x")).toMatchObject({ errors: [], warnings: [expect.stringMatching(/no service is routed/)] });
    // backing services keep their settings (uninterpolated), lose their published ports, and the app depends on them
    const raw =
      "services:\n  # cache\n  redis:\n    image: redis:7\n    command: redis-server --requirepass ${REDIS_PASSWORD}\n    ports: ['6379:6379']\n    volumes: [redis:/data]\n  app:\n    image: postgres:17\nvolumes:\n  redis: {}\n";
    const merged = besideCompose(raw, "docker-compose.yml", generatedCompose("dockerfile", { port: 3000, app: "Node.js", volumes: ["/app/data"] }));
    expect(merged).toContain("${REDIS_PASSWORD}");
    expect(merged).toContain("# cache");
    const m = YAML.parse(merged);
    expect(m.services.redis.ports).toBeUndefined();
    expect(m.services.web).toMatchObject({ build: ".", depends_on: ["redis", "app"], "x-landfall": { port: 3000 } });
    expect(Object.keys(m.volumes)).toEqual(["redis", "app-data"]);
    expect(analyze(m, "/x")).toMatchObject({ errors: [], services: expect.arrayContaining([expect.objectContaining({ name: "web", port: 3000 })]) });
    expect(nginxConf(false)).toContain("=404;");
    expect(nginxConf(true)).toContain("/index.html;");
  });

  test("analyze reads x-landfall and refuses unsafe setups", () => {
    const dir = "/opt/landfall/sites/blog/releases/1";
    const ok = analyze(
      {
        services: {
          web: { build: { context: dir }, expose: ["3000"], "x-landfall": {}, networks: { default: null } },
          db: { image: "postgres", volumes: [{ type: "volume", source: "db", target: "/var/lib/postgresql/data" }] },
          mail: { image: "m", labels: { "traefik.http.routers.m.rule": "Host(`mail.a.com`)" } },
        },
      },
      dir,
    );
    expect(ok.errors).toEqual([]);
    expect(ok.services).toEqual([
      { name: "web", networks: ["default"], build: true, port: 3000 },
      { name: "db", networks: ["default"] },
      { name: "mail", networks: ["default"], own: true, domains: ["mail.a.com"] },
    ]);
    const bad = analyze(
      {
        services: {
          web: { image: "w", "x-landfall": { port: "x" } },
          db: { image: "postgres", ports: [{ target: 5432, published: "5432" }], volumes: [{ type: "bind", source: `${dir}/data`, target: "/d" }] },
        },
      },
      dir,
    );
    expect(bad.errors.join("\n")).toMatch(/port must be a port number/);
    expect(bad.errors.join("\n")).toMatch(/db publishes 5432:5432/);
    expect(bad.errors.join("\n")).toMatch(/writes to \.\/data/);
    expect(analyze({ services: { db: { image: "p" } } }, dir)).toMatchObject({ errors: [], warnings: [expect.stringMatching(/no service is routed/)] });
  });

  test("routes and private ports in x-landfall", () => {
    const dir = "/opt/landfall/sites/blog/releases/1";
    const a = analyze(
      {
        services: {
          web: {
            build: { context: dir },
            "x-landfall": {
              port: 3000,
              routes: [
                { port: 3001, subdomain: "admin" },
                { port: 9000, domains: ["s3"] },
              ],
              private: { cms: 3002 },
            },
          },
        },
      },
      dir,
      (d) => (d.includes(".") ? d : `${d}.x.io`),
    );
    expect(a.errors).toEqual([]);
    expect(a.services[0]).toMatchObject({
      port: 3000,
      routes: [
        { port: 3001, subdomain: "admin" },
        { port: 9000, domains: ["s3.x.io"] },
      ],
      private: { cms: 3002 },
    });
    expect(routePlan(a.services, ["a.com", "b.com"])).toEqual([
      { key: "web:3000", service: "web", port: 3000, domains: ["a.com", "b.com"], main: true },
      { key: "web:3001", service: "web", port: 3001, domains: ["admin.a.com", "admin.b.com"], subdomain: "admin" },
      { key: "web:9000", service: "web", port: 9000, domains: ["s3.x.io"] },
    ]);
    // a port routed and private, or routed twice, is a mistake
    const bad = analyze(
      { services: { web: { image: "w", "x-landfall": { port: 3000, routes: [{ port: 3000, subdomain: "a" }], private: { x: 3000 } } } } },
      dir,
    );
    expect(bad.errors.join("\n")).toMatch(/routed twice/);
    expect(bad.errors.join("\n")).toMatch(/both routed and private/);
    // a private port may name the path its tunnel opens
    const paths = analyze({ services: { admin: { image: "a", "x-landfall": { private: { admin: { port: 3000, path: "/admin" }, ops: 9100 } } } } }, dir);
    expect(paths.errors).toEqual([]);
    expect(paths.services[0]).toMatchObject({ private: { admin: 3000, ops: 9100 }, paths: { admin: "/admin" } });
    expect(analyze({ services: { a: { image: "a", "x-landfall": { private: { admin: 3000 } } } } }, dir).services[0].paths).toBeUndefined();
    const badPath = (v: unknown) => analyze({ services: { a: { image: "a", "x-landfall": { private: { admin: v } } } } }, dir).errors.join("\n");
    expect(badPath({ port: 3000, path: "admin" })).toMatch(/x-landfall.private.admin.path must start with \//);
    expect(badPath({ port: 3000, path: "/a b" })).toMatch(/must start with \//);
    expect(badPath({ path: "/admin" })).toMatch(/must be a port number in port:/);
    expect(badPath({ port: 3000, url: "/admin" })).toMatch(/knows port and path, not url/);
    // subdomains hang off the main service's domains
    expect(analyze({ services: { w: { image: "w", "x-landfall": { routes: [{ port: 3001, subdomain: "a" }] } } } }, dir).errors.join()).toMatch(
      /no service serves them/,
    );
  });

  test("route labels and override: a router per port, published ports reset", () => {
    const svc = { name: "web", networks: ["default"], build: true, port: 3000, routes: [{ port: 3001, subdomain: "admin" }], unpublish: true };
    const rel: Release = { id: "1", at: "", services: [svc] };
    const m: SiteMeta = { ...meta, domains: ["a.com"], current: "1", releases: [rel] };
    const y = overrideYaml(m, rel);
    expect(y).toContain("ports: !reset []");
    expect(y).toContain('"traefik.http.routers.blog_web.rule": "Host(`a.com`)"');
    expect(y).toContain('"traefik.http.routers.blog_web_3001.rule": "Host(`admin.a.com`)"');
    expect(y).toContain('"traefik.http.services.blog_web_3001.loadbalancer.server.port": "3001"');
    expect(siteDomains(m)).toEqual(["a.com", "admin.a.com"]);
    // site.json from before routes reads as it did
    expect(siteDomains(meta)).toEqual(["a.com", "www.a.com", "admin.a.com"]);
  });

  test("auto mode routes a plain compose file's HTTP ports", () => {
    const dir = "/opt/landfall/sites/blog/releases/1";
    const config = {
      services: {
        web: {
          build: { context: dir },
          ports: [
            { target: 3000, published: "3000" },
            { target: 3001, published: "3001" },
          ],
        },
        db: { image: "postgres", ports: [{ target: 5432, published: "5432" }] },
        mail: { image: "mailpit", expose: ["8025", "1025"] },
      },
    };
    expect(analyze(config, dir).errors.join()).toMatch(/publishes/);
    const a = analyze(config, dir, undefined, { auto: true });
    expect(a).toMatchObject({ auto: true, errors: [] });
    expect(a.services).toEqual([
      { name: "web", networks: ["default"], build: true, port: 3000, routes: [{ port: 3001, subdomain: "web-3001" }], unpublish: true },
      { name: "db", networks: ["default"], unpublish: true },
      { name: "mail", networks: ["default"], routes: [{ port: 8025, subdomain: "mail" }] },
    ]);
    expect(a.notes.join()).toMatch(/db: 5432 not published/);
    // any x-landfall switches auto mode off
    expect(
      analyze({ services: { ...config.services, web: { image: "w", "x-landfall": { port: 3000 } } } }, dir, undefined, { auto: true }).auto,
    ).toBeUndefined();
  });

  test("auto mode: a database UI never wins the site's domains, a real tie is said", () => {
    const svc = (image: string, port: number) => ({ image, ports: [{ target: port, published: String(port) }] });
    const a = analyze({ services: { adminer: svc("adminer:4", 8080), web: svc("ghcr.io/me/web", 3000) } }, "/x", undefined, { auto: true });
    expect(a.services.find((s) => s.name === "web")?.port).toBe(3000);
    expect(a.notes.join()).not.toMatch(/first by name/);
    const b = analyze({ services: { api: svc("me/api", 3000), web: svc("me/web", 3000) } }, "/x", undefined, { auto: true });
    expect(b.services.find((s) => s.name === "api")?.port).toBe(3000);
    expect(b.notes.join()).toMatch(/api serves the site's domains \(first by name of api, web\)/);
  });

  test("local compose file: variables and short ports as docker compose config has them", () => {
    const dir = tmp();
    fs.writeFileSync(join(dir, ".env"), "PORT=4000\n");
    fs.writeFileSync(
      join(dir, "compose.yaml"),
      'services:\n  web:\n    image: "w:${TAG:-1}"\n    ports: ["127.0.0.1:${PORT}:3000", 8080, "9000-9001:9000-9001/tcp", "53:53/udp"]\n',
    );
    const c = localCompose(dir, "compose.yaml");
    expect(c.services.web.image).toBe("w:1");
    expect(c.services.web.ports).toEqual([
      { target: 3000, published: "4000", host_ip: "127.0.0.1", protocol: "tcp" },
      { target: 8080, protocol: "tcp" },
      { target: 9000, published: "9000-9001", protocol: "tcp" },
      { target: 9001, published: "9000-9001", protocol: "tcp" },
      { target: 53, published: "53", protocol: "udp" },
    ]);
  });

  test("lf init on a compose file writes x-landfall and moves ports, keeping comments", () => {
    const text = '# app\nservices:\n  web:\n    build: .\n    ports:\n      - "3000:3000" # local\n      - "3001:3001"\n';
    const a = analyze(YAML.parse(text.replace(/"(\d+):(\d+)"/g, "{ target: $2, published: '$1' }")), "/x", undefined, { auto: true });
    const r = adoptCompose(text, 'services:\n  web:\n    ports: ["3000:3000"]\n', a);
    expect(r.compose).toContain("# app");
    expect(YAML.parse(r.compose)).toEqual({ services: { web: { build: ".", "x-landfall": { port: 3000, routes: [{ port: 3001, subdomain: "web-3001" }] } } } });
    expect(YAML.parse(r.override)).toEqual({ services: { web: { ports: ["3000:3000", "3001:3001"] } } });
    expect(r.override).toContain('"3001:3001"');
    const again = analyze(YAML.parse(r.compose), "/x", undefined, { auto: true });
    expect(adoptCompose(r.compose, r.override, again)).toMatchObject({ routed: [], moved: [] });
  });

  test("traefik dashboard escapes $ for compose", async () => {
    const hash = await htpasswd("admin", "pw");
    expect(hash).toMatch(/^admin:\$2y\$/);
    expect(await bcrypt.compare("pw", hash.slice(6).replace("$2y$", "$2b$"))).toBe(true);
    const y = traefikCompose({ email: "e@x", image: "traefik:v3.6", staging: true, dashboard: { host: "t.x", htpasswd: hash } });
    expect(y).toContain("$$2y$$");
    expect(y).toContain("acme-staging");
  });

  test("traefik serves its dashboard to the tunnel only from the server", () => {
    const y = traefikCompose({ image: "traefik:v3.6", staging: false });
    expect(y).toContain("--entrypoints.tunnel.address=:8080");
    expect(y).toContain("routers.dashboard-tunnel.service=api@internal");
    expect(y).toContain("ipallowlist.sourcerange=127.0.0.1/32,${LANDFALL_GATEWAY:-127.0.0.1}/32");
    expect(y).not.toContain("routers.dashboard.rule");
    const host = traefikCompose({ image: "traefik:v3.6", staging: false, hostNetwork: true });
    expect(host).toContain("--entrypoints.tunnel.address=127.0.0.1:8080");
    // No published port on the host network: without a service label the docker provider drops the tunnel router.
    expect(host).toContain("services.dashboard-tunnel.loadbalancer.server.port=8080");
    expect(y).not.toContain("loadbalancer.server.port");
  });

  test("dashboard detection reads the routers that serve api@internal", () => {
    const labels = {
      "traefik.http.routers.dash.rule": "Host(`dashboard.example.dev`)",
      "traefik.http.routers.dash.service": "api@internal",
      "traefik.http.routers.site.rule": "Host(`example.dev`)",
      "traefik.http.routers.site.service": "site",
    };
    expect(dashboardHosts(labels)).toEqual(["dashboard.example.dev"]);
    expect(hasDashboardTunnel(labels)).toBe(false);
    expect(hasDashboardTunnel({ "traefik.http.routers.dashboard-tunnel.service": "api@internal" })).toBe(true);
  });

  test("a router's port comes from its entrypoint's address flag", () => {
    const ctr = {
      name: "traefik",
      host: false,
      ips: {},
      ports: [],
      args: ["--entrypoints.web.address=:80", "--entryPoints.websecure.address=:443"],
      labels: {
        "traefik.http.routers.dash.entrypoints": "websecure",
        "traefik.http.routers.dash.tls": "true",
        "traefik.http.routers.plain.entrypoints": "web",
      },
    };
    expect(routerPort(ctr, "dash")).toEqual({ port: 443, tls: true });
    expect(routerPort(ctr, "plain")).toEqual({ port: 80, tls: false });
    expect(routerPort(ctr, "any")).toEqual({ port: 80, tls: false });
    expect(routerPort({ ...ctr, args: [] }, "dash")).toBeUndefined();
  });

  test("a tunnel to a database port names its client's scheme", () => {
    expect(portScheme(5432)).toBe("postgresql");
    expect(portScheme(6379)).toBe("redis");
    expect(portScheme(993)).toBe("imaps");
    expect(portScheme(3000)).toBe("http");
  });

  test("a container's ports are the container side of docker ps, published or not", () => {
    expect(containerPorts("0.0.0.0:143->143/tcp, [::]:143->143/tcp, 0.0.0.0:110->110/tcp, 4190/tcp, 53/udp")).toEqual([110, 143, 4190]);
    expect(containerPorts("8080-8081/tcp")).toEqual([]);
    expect(containerPorts("")).toEqual([]);
  });

  test("traefik on the host network publishes no ports and joins no network", () => {
    const bridge = traefikCompose({ image: "traefik:v3.5", staging: false });
    expect(bridge).toContain('"80:80"');
    expect(bridge).toContain("external: true");
    const host = traefikCompose({ image: "traefik:v3.5", staging: false, hostNetwork: true });
    expect(host).toContain("network_mode: host");
    expect(host).toContain("image: traefik:v3.5");
    expect(host).not.toContain("ports:");
    expect(host).not.toContain("networks:");
    // still reaches sites by their IP on the web network
    expect(host).toContain("--providers.docker.network=web");
  });

  test("traefik refuses hosts no site serves", () => {
    const y = traefikCompose({ image: "traefik:v3", staging: false });
    expect(y).toContain("./dynamic:/etc/traefik/dynamic:ro");
    expect(y).toContain("--providers.file.directory=/etc/traefik/dynamic");
    expect(TLS_FILE).toMatch(/default:\n(\s+#.*\n)?\s+sniStrict: true/);
  });

  test("traefik settings: flags win over what the server remembers", () => {
    const server = { host: "x", traefikImage: "traefik:v3.4", hostNetwork: true, email: "a@x" };
    expect(traefikSettings(server, {})).toEqual({ email: "a@x", staging: false, image: "traefik:v3.4", hostNetwork: true, http3: true, accessLog: true });
    expect(traefikSettings(server, { image: "traefik:v3.6", hostNetwork: false })).toMatchObject({ image: "traefik:v3.6", hostNetwork: false });
    expect(traefikSettings({ host: "x" }, {}).image).toBe(DEFAULT_TRAEFIK_IMAGE);
    expect(traefikSettings({ host: "x", http3: false }, {}).http3).toBe(false);
    expect(traefikSettings({ host: "x", http3: false }, { http3: true }).http3).toBe(true);
  });

  test("traefik with HTTP/3 enables it on websecure and publishes 443/udp", () => {
    const y = traefikCompose({ image: "traefik:v3", staging: false, http3: true });
    expect(y).toContain("--entrypoints.websecure.http3=true");
    expect(y).toContain('"443:443/udp"');
    const host = traefikCompose({ image: "traefik:v3", staging: false, http3: true, hostNetwork: true });
    expect(host).toContain("--entrypoints.websecure.http3=true");
    expect(host).not.toContain("ports:");
    const off = traefikCompose({ image: "traefik:v3", staging: false });
    expect(off).not.toContain("http3");
    expect(off).not.toContain("/udp");
  });
});

describe("compose edge cases", () => {
  const xl = (x: unknown, extra: object = {}) => analyze({ services: { web: { image: "w", ...extra, "x-landfall": x } } }, "/x");

  test("a .env value drops its inline comment unless quoted", () => {
    const dir = tmp();
    fs.writeFileSync(join(dir, ".env"), 'PORT=4000 # web\nNAME="a # b"\n');
    fs.writeFileSync(join(dir, "compose.yaml"), 'services:\n  web:\n    image: "w:${NAME}"\n    ports: ["${PORT}:3000"]\n');
    const c = localCompose(dir, "compose.yaml");
    expect(c.services.web.image).toBe("w:a # b");
    expect(c.services.web.ports[0].published).toBe("4000");
  });

  test("x-landfall.port takes a port number only", () => {
    expect(xl({ port: true }).errors.join()).toMatch(/port must be a port number, got true/);
    expect(xl({ port: [80] }).errors.join()).toMatch(/port must be a port number/);
    expect(xl({ port: "3000" }).services[0].port).toBe(3000);
  });

  test("a lone expose with /tcp is the port", () => {
    const a = xl({}, { expose: ["3000/tcp"] });
    expect(a.errors).toEqual([]);
    expect(a.services[0].port).toBe(3000);
  });

  test("an empty subdomain or domains on a route is missing, not the text null", () => {
    expect(xl({ port: 3000, routes: [{ port: 3001, subdomain: null }] }).errors.join()).toMatch(/needs a subdomain .* or domains, not neither/);
    expect(xl({ port: 3000, routes: [{ port: 3001, domains: null }] }).errors.join()).toMatch(/route to 3001 has no domains/);
    expect(xl({ port: 3000, domains: null }).errors.join()).toMatch(/x-landfall.domains is empty/);
  });

  test("findRoute finds a service whatever its case", () => {
    const r: Release = { id: "1", at: "", services: [{ name: "API", networks: ["default"], port: 3000 }] };
    const m: SiteMeta = { name: "s", kind: "compose", domains: ["a.com"], current: "1", releases: [r], createdAt: "", updatedAt: "" };
    expect(findRoute(m, "API")).toMatchObject({ key: "API:3000" });
    expect(findRoute(m, "api:3000")).toMatchObject({ key: "API:3000" });
  });
});
