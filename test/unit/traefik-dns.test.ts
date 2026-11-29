import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

// lf traefik dns and lf traefik behind: the Traefik flags, the credentials file and its journal entry, tls: lb.
const dir = mkdtempSync(join(tmpdir(), "lf-dns-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");

const scripts: string[] = [];
const envs: Record<string, unknown>[] = [];
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  runScript: async (_s: unknown, script: string, o?: { env?: Record<string, unknown> }) => {
    scripts.push(script);
    envs.push(o?.env ?? {});
    return { code: 0, stdout: "", stderr: "" };
  },
}));
// The host network checks ufw as root first: no login here.
vi.mock("../../src/core/ssh/privilege", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/privilege")>()),
  adminLogin: async () => {
    throw new Error("no root in tests");
  },
}));
const { centralCompose, installTraefik, newTunnelAuth } = await import("../../src/core/traefik/traefik");
const { checkBehind, dnsEnvFile, parseDnsToken } = await import("../../src/core/traefik/dns");
const { PRELUDE } = await import("../../src/core/ssh/templates");
const { traefikCompose, TUNNEL_AUTH_SH, tunnelAuthYaml } = await import("../../src/core/traefik/compose");
const { analyze } = await import("../../src/core/site/analyze");
const { routeLabels } = await import("../../src/core/site/traefik-labels");

const SECRET = "synthetic-secret-value";
const parses = (script: string) => execFileSync("bash", ["-n"], { input: script });
const records = (s: string) =>
  s
    .slice(s.indexOf(PRELUDE) + PRELUDE.length)
    .split("\n")
    .filter((l) => /^\s*record /.test(l));

beforeEach(() => {
  scripts.length = 0;
  envs.length = 0;
});

describe("parseDnsToken", () => {
  test("one value for a provider with one variable", () => {
    expect(parseDnsToken("cloudflare", `${SECRET}\n`)).toEqual({ CF_DNS_API_TOKEN: SECRET });
  });

  test("KEY=value lines, required ones checked", () => {
    const text = "AWS_ACCESS_KEY_ID=a\nAWS_SECRET_ACCESS_KEY=b=c\nAWS_REGION=eu-central-1\n";
    expect(parseDnsToken("route53", text)).toEqual({ AWS_ACCESS_KEY_ID: "a", AWS_SECRET_ACCESS_KEY: "b=c", AWS_REGION: "eu-central-1" });
    expect(() => parseDnsToken("route53", "AWS_ACCESS_KEY_ID=a")).toThrow(/needs AWS_SECRET_ACCESS_KEY, AWS_REGION too/);
    expect(() => parseDnsToken("route53", SECRET)).toThrow(/give them as KEY=value lines/);
    expect(parseDnsToken("ovh", "OVH_ENDPOINT=ovh-eu\nOVH_APPLICATION_KEY=k")).toMatchObject({ OVH_ENDPOINT: "ovh-eu" });
  });

  test("refuses what it cannot write, never showing the value", () => {
    for (const [p, text, msg] of [
      ["cloudflare", "", /no token given/],
      ["ovh", SECRET, /does not know ovh's variables/],
      ["cloudflare", `${SECRET}\nmore`, /one token, or KEY=value lines/],
      ["cloudflare", `CF_DNS_API_TOKEN=${SECRET}'`, /cannot write to an env file/],
      ["cloudflare", "CF_DNS_API_TOKEN=a\nCF_DNS_API_TOKEN=b", /given twice/],
      ["cloudflare", "CF_DNS_API_TOKEN=", /is empty/],
    ] as const) {
      let err = "";
      try {
        parseDnsToken(p, text);
      } catch (e: any) {
        err = e.message;
      }
      expect(err).toMatch(msg);
      expect(err).not.toContain(SECRET);
    }
  });

  test("dns.env quotes each value", () => {
    expect(dnsEnvFile({ A: "x y", B: "$z" })).toBe("A='x y'\nB='$z'\n");
  });
});

describe("checkBehind", () => {
  test("splits, dedupes and checks addresses", () => {
    expect(checkBehind(["10.0.0.0/16,10.0.0.0/16", "192.0.2.1"])).toEqual(["10.0.0.0/16", "192.0.2.1"]);
    expect(() => checkBehind(["nope"])).toThrow(/not an IP address or CIDR range: nope/);
    expect(() => checkBehind(["0.0.0.0/0"])).toThrow(/any client fake its own/);
    expect(() => checkBehind([","])).toThrow(/name the load balancer's addresses/);
  });
});

describe("traefikCompose", () => {
  test("DNS challenge: provider flag and dns.env", () => {
    const y = traefikCompose({ image: "traefik:v3.6", staging: false, dnsProvider: "hetzner" });
    expect(y).toContain("--certificatesresolvers.le.acme.dnschallenge.provider=hetzner");
    expect(y).not.toContain("httpchallenge");
    expect(y).toMatch(/env_file:\n\s+- \.\/dns\.env/);
  });

  test("the tunnel asks for a password only when told to; the hash stays out of the labels", () => {
    const base = { image: "traefik:v3.6", staging: false, hostNetwork: true };
    const plain = traefikCompose(base);
    expect(plain).toContain('"traefik.http.routers.dashboard-tunnel.middlewares=tunnel-only"');
    expect(plain).not.toContain("tunnel-auth");
    expect(traefikCompose({ ...base, tunnelAuth: false })).toBe(plain);
    const locked = traefikCompose({ ...base, tunnelAuth: true });
    expect(locked).toContain('"traefik.http.routers.dashboard-tunnel.middlewares=tunnel-only,tunnel-auth@file"');
    expect(locked).not.toContain("basicauth");
    expect(locked.replace(",tunnel-auth@file", "")).toBe(plain);
  });

  test("bridge and tenant composes never ask for the tunnel's password", () => {
    const tenant = { image: "traefik:v3.6", staging: false, tenant: { uid: 1001, port: 20000, trustedIP: "10.0.2.100" } };
    expect(traefikCompose({ ...tenant, tunnelAuth: true })).toBe(traefikCompose(tenant));
    const c = centralCompose({ host: "vps", dashboard: { host: "t.example.com", user: "admin", htpasswd: "admin:$2y$x" } } as any);
    expect(c.bridge).not.toContain("tunnel-auth");
    expect(c.open).not.toContain("tunnel-auth");
    expect(c.host).toContain("tunnel-only,tunnel-auth@file");
    expect(c.host.replace(",tunnel-auth@file", "")).toBe(c.open);
  });

  test("the tunnel's middleware file holds the htpasswd line as a YAML string", () => {
    const y = tunnelAuthYaml("admin:$2y$10$abc");
    expect(y).toContain('basicAuth:\n        users:\n          - "admin:$2y$10$abc"');
    expect(y).toContain("    tunnel-auth:");
  });

  test("HTTP challenge by default, no env file", () => {
    const y = traefikCompose({ image: "traefik:v3.6", staging: false });
    expect(y).toContain("httpchallenge");
    expect(y).not.toContain("dns.env");
    expect(y).not.toContain("trustedIPs");
  });

  test("behind: forwarded headers, PROXY protocol, redirect yields to tls: lb routers", () => {
    const y = traefikCompose({ image: "traefik:v3.6", staging: false, behind: { ips: ["10.0.0.0/16", "192.0.2.1"], proxyProtocol: true } });
    for (const ep of ["web", "websecure"]) {
      expect(y).toContain(`--entrypoints.${ep}.forwardedHeaders.trustedIPs=10.0.0.0/16,192.0.2.1`);
      expect(y).toContain(`--entrypoints.${ep}.proxyProtocol.trustedIPs=10.0.0.0/16,192.0.2.1`);
    }
    expect(y).toContain("--entrypoints.web.http.redirections.entrypoint.priority=1");
    const plain = traefikCompose({ image: "traefik:v3.6", staging: false, behind: { ips: ["10.0.0.1"] } });
    expect(plain).not.toContain("proxyProtocol.trustedIPs=10.0.0.1");
    // tls: lb routers answer the balancer only; with PROXY protocol or no balancer, Traefik cannot tell it apart.
    expect(plain).toContain("traefik.http.middlewares.lb-only.ipallowlist.sourcerange=10.0.0.1,127.0.0.1/32,${LANDFALL_GATEWAY:-127.0.0.1}/32");
    expect(y).toContain("lb-only.ipallowlist.sourcerange=0.0.0.0/0,::/0");
    expect(traefikCompose({ image: "traefik:v3.6", staging: false })).toContain("lb-only.ipallowlist.sourcerange=0.0.0.0/0,::/0");
  });
});

describe("installTraefik with DNS credentials", () => {
  test("writes dns.env after the compose file, journals names only", async () => {
    await installTraefik("box", { host: "example.com" } as any, {
      dashboardUser: "admin",
      dns: { provider: "cloudflare", vars: ["CF_DNS_API_TOKEN"] },
      dnsEnv: { CF_DNS_API_TOKEN: SECRET },
    });
    const s = scripts[0];
    parses(s);
    const r = records(s);
    const at = r.findIndex((l) => l.includes("DNS credentials"));
    expect(at).toBeGreaterThan(0);
    expect(r[at]).toContain("CF_DNS_API_TOKEN=…");
    for (const l of r) expect(l).not.toContain(SECRET);
    expect(s).toContain("dns.env");
  });

  test("the tunnel's password: new files only, before the compose file, never in the script", async () => {
    await installTraefik("box", { host: "example.com", hostNetwork: true } as any, { dashboardUser: "admin", tunnelAuth: true });
    const at = envs.findIndex((e) => e.TUNNEL_PW);
    const s = scripts[at];
    const { TUNNEL_PW, TUNNEL_AUTH } = envs[at] as Record<string, string>;
    parses(s);
    expect(TUNNEL_PW).toMatch(/^[\w-]{24}$/);
    expect(TUNNEL_AUTH).toContain('- "admin:$2y$10$');
    expect(s).not.toContain(TUNNEL_PW);
    expect(s).not.toContain(TUNNEL_AUTH.split("- ")[1].trim());
    expect(s).toContain(TUNNEL_AUTH_SH);
    // The compose file travels base64-encoded.
    const files = [...s.matchAll(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/g)].map((m) => Buffer.from(m[1], "base64").toString());
    expect(files.some((f) => f.includes("tunnel-only,tunnel-auth@file"))).toBe(true);
    for (const f of files) expect(f).not.toContain(TUNNEL_PW);
    const r = records(s);
    const auth = r.findIndex((l) => l.includes("password on traefik's dashboard tunnel"));
    expect(auth).toBeGreaterThan(-1);
    // lf undo goes backwards: the compose file back first, then the middleware it names goes.
    expect(auth).toBeLessThan(r.findIndex((l) => l.includes("traefik (")));
    for (const l of r) expect(l).not.toContain(TUNNEL_PW);
    expect(TUNNEL_AUTH_SH).toContain("if [ ! -s /opt/landfall/traefik/tunnel.password ] || [ ! -s /opt/landfall/traefik/dynamic/tunnel-auth.yml ]");
    expect(TUNNEL_AUTH_SH).toContain("_put /opt/landfall/traefik/tunnel.password 600");
    expect(TUNNEL_AUTH_SH).toContain("_put /opt/landfall/traefik/dynamic/tunnel-auth.yml 600");
  });

  test("no password on the tunnel on the bridge, for a tenant, or unasked", async () => {
    await installTraefik("box", { host: "example.com" } as any, { dashboardUser: "admin", tunnelAuth: true });
    await installTraefik("box", { host: "example.com", hostNetwork: true } as any, { dashboardUser: "admin" });
    for (const s of scripts) expect(s).not.toContain("tunnel-auth");
    for (const e of envs) expect(e.TUNNEL_PW).toBeUndefined();
  });

  test("lf edge reads the API with the tunnel's login on curl's stdin, never in its argv", async () => {
    const { TUNNEL_API_GET } = await import("../../src/core/traefik/edge");
    const d = mkdtempSync(join(tmpdir(), "lf-api-"));
    const bin = join(d, "bin");
    execFileSync("mkdir", ["-p", bin, join(d, "traefik")]);
    // A fake curl: prints its argv, then the config it read on stdin.
    writeFileSync(join(bin, "curl"), '#!/bin/bash\necho "argv: $*"; cat\n', { mode: 0o755 });
    writeFileSync(join(bin, "docker"), '#!/bin/bash\necho "docker: $*"\n', { mode: 0o755 });
    const sh = `set -euo pipefail\n${TUNNEL_API_GET.replaceAll("/opt/landfall/traefik", join(d, "traefik"))} http://127.0.0.1:8080/api/x`;
    const run = () => execFileSync("bash", ["-c", sh], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
    expect(run()).toBe("docker: exec traefik wget -qO- http://127.0.0.1:8080/api/x\n");
    writeFileSync(join(d, "traefik", "docker-compose.yml"), "middlewares=tunnel-only,tunnel-auth@file\n");
    writeFileSync(join(d, "traefik", "tunnel.password"), "pw-Abc_123\n");
    expect(run()).toBe('argv: -fsS --max-time 5 -K - http://127.0.0.1:8080/api/x\nuser = "admin:pw-Abc_123"\n');
  });

  test("a new tunnel password each time, a bcrypt line for it", async () => {
    const [a, b] = [await newTunnelAuth(), await newTunnelAuth()];
    expect(a.TUNNEL_PW).not.toBe(b.TUNNEL_PW);
    expect(a.TUNNEL_AUTH).not.toContain(a.TUNNEL_PW);
  });

  test("a tenant cannot set them", async () => {
    const tenant = { host: "example.com", tenant: { uid: 1001, root: "/home/t/landfall", port: 8081 } } as any;
    await expect(installTraefik("t", tenant, { dashboardUser: "admin", dns: { provider: "cloudflare", vars: ["CF_DNS_API_TOKEN"] } })).rejects.toThrow();
  });
});

describe("x-landfall.tls: lb", () => {
  const svc = (x: object) => ({ services: { web: { image: "w", "x-landfall": { port: 3000, ...x } } } });

  test("plain HTTP router on web, no certresolver", () => {
    const a = analyze(svc({ tls: "lb" }), "/x");
    expect(a.errors).toEqual([]);
    expect(a.services[0].tls).toBe("lb");
    const l = routeLabels(
      "blog",
      a.services[0],
      { port: 3000, domains: ["a.com"] },
      { container: "traefik", network: "web", entrypoint: "websecure", resolver: "le" },
    );
    expect(l["traefik.http.routers.blog_web.entrypoints"]).toBe("web");
    expect(Object.keys(l).some((k) => k.endsWith("certresolver"))).toBe(false);
    // The balancer check first, before the site's own address check.
    const allowed = routeLabels(
      "blog",
      a.services[0],
      { port: 3000, domains: ["a.com"], allow: ["192.0.2.0/24"] },
      { container: "traefik", network: "web", entrypoint: "websecure", resolver: "le" },
    );
    expect(l["traefik.http.routers.blog_web.middlewares"]).toBe("lb-only@docker");
    expect(allowed["traefik.http.routers.blog_web.middlewares"]).toBe("lb-only@docker,blog_web-allow");
  });

  test("refuses another value, a tenant and a service without a port", () => {
    expect(analyze(svc({ tls: "edge" }), "/x").errors.join()).toMatch(/tls/);
    expect(analyze(svc({ tls: "lb" }), "/x", undefined, { tenant: true }).errors.join()).toMatch(/tls/);
    expect(analyze({ services: { web: { image: "w", "x-landfall": { tls: "lb" } } } }, "/x").errors.join()).toMatch(/tls/);
  });
});
