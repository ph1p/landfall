import { execFileSync } from "node:child_process";
import { describe, expect, test } from "vitest";
import type { Overview } from "../../src/core/server/overview";

const { claimDomains } = await import("../../src/core/app/claim");
const { traefikCompose } = await import("../../src/core/traefik/compose");
const { relayScript } = await import("../../src/core/ssh/tunnel");
const { routeYaml, sharedHosts } = await import("../../src/core/tenants/tenants");
const { covers } = await import("../../src/core/lib/domain-match");

const bashOk = (script: string) => execFileSync("bash", ["-n"], { input: script });

const empty = (tenants?: Overview["tenants"], mine?: string[]) =>
  ({ apps: [], others: [], redirects: { list: [] }, ...(tenants && { tenants }), ...(mine && { mine }) }) as unknown as Overview;
const anna = { host: "vps", user: "anna", tenant: { uid: 1001, root: "/opt/landfall/tenants/anna", port: 20000 } };
const annas = empty(undefined, ["anna.dev", "*.anna.dev"]);
const proxy = { network: "web", entrypoint: "websecure", resolver: "le" } as never;

describe("domains on a server with tenants", () => {
  test("a tenant routes only its own domains", async () => {
    await expect(claimDomains(anna, "vps", { app: "blog" }, ["anna.dev", "blog.anna.dev"], proxy, { overview: annas })).resolves.toBeTypeOf("function");
    await expect(claimDomains(anna, "vps", { app: "blog" }, ["blog.anna.dev", "bob.dev"], proxy, { overview: annas })).rejects.toThrow(
      /bob\.dev is not among your domains on vps/,
    );
    await expect(claimDomains(anna, "vps", { app: "blog" }, ["anna.dev"], proxy, { overview: empty() })).rejects.toThrow(/no longer a tenant on vps/);
    await expect(claimDomains(anna, "vps", { app: "blog" }, ["a.b.anna.dev"], proxy, { overview: annas })).rejects.toThrow(/not among your domains/);
  });

  test("the admin cannot route what a tenant holds", async () => {
    const all = empty([{ user: "anna", domains: ["anna.dev", "*.anna.dev"], except: ["blog.anna.dev"] }]);
    await expect(claimDomains({ host: "vps" }, "vps", { app: "x" }, ["anna.dev"], proxy, { overview: all })).rejects.toThrow(
      /anna\.dev belongs to tenant anna; lf tenant domains anna --rm/,
    );
    // Under a wildcard: the admin may take a host, after a question; the tenant's route leaves it out then.
    await expect(claimDomains({ host: "vps" }, "vps", { app: "x" }, ["shop.anna.dev"], proxy, { overview: all })).rejects.toThrow(
      /shop\.anna\.dev is under a wildcard of tenant anna\. Leave it out of its route/,
    );
    await expect(claimDomains({ host: "vps" }, "vps", { app: "x" }, ["shop.anna.dev"], proxy, { overview: all, refuse: "deploy with -d" })).rejects.toThrow(
      /under a wildcard of tenant anna; deploy with -d/,
    );
    // A host the route leaves out already is the admin's.
    await expect(claimDomains({ host: "vps" }, "vps", { app: "x" }, ["blog.anna.dev"], proxy, { overview: all })).resolves.toBeTypeOf("function");
    await expect(claimDomains({ host: "vps" }, "vps", "redirect", ["admin.dev"], proxy, { overview: all })).resolves.toBeTypeOf("function");
  });

  test("covers: a name, or one level below a wildcard", () => {
    expect(covers("anna.dev", "anna.dev")).toBe(true);
    expect(covers("*.anna.dev", "x.anna.dev")).toBe(true);
    expect(covers("*.anna.dev", "anna.dev")).toBe(false);
    expect(covers("x.anna.dev", "*.anna.dev")).toBe(false);
  });

  test("the route says its domains in a line the admin's overview reads", () => {
    expect(routeYaml("anna", 20000, ["anna.dev", "*.anna.dev"])).toContain("\n# domains: anna.dev *.anna.dev\n");
  });

  test("the route leaves out the admin's hosts under the tenant's wildcards", () => {
    const y = routeYaml("anna", 20000, ["anna.dev", "*.anna.dev"], ["blog.anna.dev"]);
    expect(y).toContain("\n# except: blog.anna.dev\n");
    expect(y).toContain('rule: "(HostSNI(`anna.dev`) || HostSNIRegexp(`^[a-z0-9-]+\\\\.anna\\\\.dev$`)) && !HostSNI(`blog.anna.dev`)"');
    expect(routeYaml("anna", 20000, ["anna.dev"])).not.toContain("except");
    expect(sharedHosts(["anna.dev", "*.anna.dev"], ["blog.anna.dev", "anna.dev", "a.b.anna.dev", "x.dev", "blog.anna.dev"])).toEqual({
      except: ["blog.anna.dev"],
      clash: ["anna.dev"],
    });
  });

  test("a tenant cannot route what its admin keeps", async () => {
    const kept = { ...annas, kept: ["blog.anna.dev"] } as Overview;
    await expect(claimDomains(anna, "vps", { app: "blog" }, ["blog.anna.dev"], proxy, { overview: kept })).rejects.toThrow(
      /blog\.anna\.dev serves an app of the admin of vps/,
    );
    await expect(claimDomains(anna, "vps", { app: "blog" }, ["shop.anna.dev"], proxy, { overview: kept })).resolves.toBeTypeOf("function");
  });
});

describe("a tenant's Traefik", () => {
  const t = { uid: 1001, port: 20000, trustedIP: "10.0.2.100" };
  const y = traefikCompose({ image: "traefik:v3.6", staging: false, http3: true, hostNetwork: true, tenant: t });

  test("listens on loopback only, behind the central one", () => {
    expect(y).toContain('"127.0.0.1:20000:443"');
    expect(y).not.toContain('"80:80"');
    expect(y).not.toContain("network_mode: host");
    expect(y).not.toContain("--entrypoints.web.");
    expect(y).not.toContain("http3");
    expect(y).toContain("--entrypoints.websecure.proxyProtocol.trustedIPs=10.0.2.100");
  });

  test("proves domains over TLS and reads its own Docker", () => {
    expect(y).toContain("--certificatesresolvers.le.acme.tlschallenge=true");
    expect(y).not.toContain("httpchallenge");
    expect(y).toContain("/run/user/1001/docker.sock:/var/run/docker.sock:ro");
    expect(y).toContain("${LANDFALL_SUBNET:-127.0.0.1/32}");
  });

  test("without a tenant: ports 80 and 443, the HTTP challenge, the system socket", () => {
    const own = traefikCompose({ image: "traefik:v3.6", staging: false });
    expect(own).toContain('"80:80"');
    expect(own).toContain("httpchallenge.entrypoint=web");
    expect(own).toContain("/var/run/docker.sock:/var/run/docker.sock:ro");
    expect(own).not.toContain("trustedIPs");
  });
});

describe("a tunnel into a rootless Docker", () => {
  test("the relay script parses and publishes on loopback only", () => {
    const s = relayScript("lf-tunnel-ab12", "10.89.0.5", 5432);
    bashOk(s);
    expect(s).toContain("-p 127.0.0.1::5432");
    expect(s).toContain("TCP:'10.89.0.5':5432");
    expect(s).toContain("docker port 'lf-tunnel-ab12' 5432/tcp");
  });
});

describe("deploy checks for a tenant", async () => {
  const { analyze } = await import("../../src/core/app/analyze");
  const config = {
    services: {
      web: { "x-landfall": { port: 80 } },
      raw: { network_mode: "host", privileged: true },
      pub: { "x-landfall": { publish: true }, ports: [{ target: 80, published: "80" }] },
    },
  };
  test("warn about what rootless Docker does differently", () => {
    const w = analyze(config, "/x", undefined, { tenant: true }).warnings.join("\n");
    expect(w).toContain("your own network namespace");
    expect(w).toContain("raw is privileged");
    expect(w).toContain("cannot bind ports below 1024");
  });
  test("say nothing of it to the admin", () => {
    const w = analyze(config, "/x").warnings.join("\n");
    expect(w).toContain("binds ports on the server itself");
    expect(w).not.toMatch(/privileged|below 1024|rootless/);
  });
});
