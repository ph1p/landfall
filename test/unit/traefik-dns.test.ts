import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";

// lf traefik dns and lf traefik behind: the Traefik flags, the credentials file and its journal entry, tls: lb.
const dir = mkdtempSync(join(tmpdir(), "lf-dns-"));
process.env.LANDFALL_CONFIG_DIR = dir;
process.env.LANDFALL_SSH_CONFIG = join(dir, "ssh_config");

const scripts: string[] = [];
vi.mock("../../src/core/ssh/ssh", async (orig) => ({
  ...(await orig<typeof import("../../src/core/ssh/ssh")>()),
  runScript: async (_s: unknown, script: string) => {
    scripts.push(script);
    return { code: 0, stdout: "", stderr: "" };
  },
}));
const { installTraefik } = await import("../../src/core/traefik/traefik");
const { checkBehind, dnsEnvFile, parseDnsToken } = await import("../../src/core/traefik/dns");
const { PRELUDE } = await import("../../src/core/ssh/templates");
const { traefikCompose } = await import("../../src/core/traefik/compose");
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

  test("the tunnel asks for a password only when given one; without, the file is as before", () => {
    const base = { image: "traefik:v3.6", staging: false, hostNetwork: true };
    const plain = traefikCompose(base);
    expect(plain).toContain('"traefik.http.routers.dashboard-tunnel.middlewares=tunnel-only"');
    expect(plain).not.toContain("tunnel-auth");
    expect(traefikCompose({ ...base, tunnelAuth: undefined })).toBe(plain);
    const locked = traefikCompose({ ...base, tunnelAuth: "lf:$apr1$x$y" });
    expect(locked).toContain('"traefik.http.routers.dashboard-tunnel.middlewares=tunnel-only,tunnel-auth"');
    // $ doubled: compose would read it as a variable.
    expect(locked).toContain('"traefik.http.middlewares.tunnel-auth.basicauth.users=lf:$$apr1$$x$$y"');
    expect(locked.replace(",tunnel-auth", "").replace(/\n.*tunnel-auth.*/, "")).toBe(plain);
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
