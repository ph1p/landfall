// The domains a deploy serves the site on: -d, .landfall.json, the last release's, the server's default, or asked.
import { DOMAIN, expandDomain, isTunnelOnly, type Server } from "../../../core/lib/config";
import { autoBase } from "../../../core/lib/domain-match";
import { type Release, type SiteMeta } from "../../../core/site/meta";
import { mainService, routed, siteMain, subDomains } from "../../../core/site/routing";
import { pickIp, serverIps, sslipDomain } from "../../../core/server/facts";
import { ask, c, fail, info, warn } from "../../../core/lib/term";

type DomainPlan = {
  name: string;
  release: Release;
  /** -d, and --no-domain. */
  args?: string[];
  none: boolean;
  /** .landfall.json's domains. */
  saved?: string[];
  prev?: SiteMeta;
  server: Server;
  serverName: string;
  /** readSite's: whether a Traefik routes the server's sites, and the tenant's own domains. */
  routed: boolean;
  mine?: string[];
  /** x-landfall.domains of the release's services. */
  fixed: string[];
};

/**
 * Domains of the service that serves the site's own. Those from .landfall.json never move from another site: that
 * takes a -d (`fromFile`).
 */
export async function pickDomains(p: DomainPlan): Promise<{ domains: string[]; fromFile: boolean }> {
  const { name, release, server, serverName, prev, fixed } = p;
  if (!mainService(release)) {
    if (p.args?.length)
      warn(`-d ignored: ${release.services.some(routed) ? `every routed service of ${name} names its own x-landfall.domains` : `${name} serves no domain`}`);
    return { domains: [], fromFile: false };
  }
  const fromFile = !p.args?.length && !!p.saved?.length;
  let domains = p.none ? [] : ([p.args, p.saved, prev?.domains].find((l) => l?.length) ?? []);
  // Unrouted until -d: deployed with --no-domain, or a site whose domains were all taken off (lf domains --rm).
  let unrouted = p.none || (!domains.length && ((!!prev && !!siteMain(prev) && !prev.domains.length) || p.saved?.length === 0));
  // The server's default: new sites stay off the internet until -d.
  if (!domains.length && !unrouted && isTunnelOnly(server)) unrouted = true;
  // No Traefik on the server (lf setup --minimal, --no-traefik): nothing would answer on a domain.
  if (!domains.length && !unrouted && !p.routed) unrouted = true;
  if (domains.length && !p.routed)
    warn(
      `${serverName} has no Traefik: ${domains.join(", ")} answers nothing until \`lf traefik setup -s ${serverName}\` (reach ${name} with lf tunnel ${name})`,
    );
  if (!domains.length && !unrouted) {
    // <name>.<main domain>, or with no DNS needed: <name>.<ip>.sslip.io resolves to the server.
    const main = autoBase(server, p.mine);
    const ip = main || server.tenant ? undefined : pickIp(await serverIps(server));
    const auto = main ? `${name}.${main}` : ip ? sslipDomain(name, ip) : undefined;
    const answer = await ask("Domain(s) to serve (comma separated; none: reach it by tunnel only):", auto);
    unrouted = answer === "none";
    if (!unrouted) domains = answer.split(/[\s,]+/).filter(Boolean);
  }
  domains = [...new Set(domains.map((d) => expandDomain(d, server)))];
  const bad = domains.filter((d) => !DOMAIN.test(d));
  const clash = domains.filter((d) => fixed.includes(d));
  if (!domains.length && !unrouted) fail("at least one --domain is required");
  if (unrouted) info(c.dim(`${name} serves no domain: reach it with lf tunnel ${name}, give it one with lf domains ${name} --add <domain>`));
  if (bad.length) fail(`not a domain: ${bad.join(", ")}`);
  if (clash.length) fail(`${clash.join(", ")} is already routed by x-landfall.domains`);
  const subClash = subDomains(release.services, domains).filter((d) => domains.includes(d) || fixed.includes(d));
  if (subClash.length) fail(`${subClash.join(", ")} would be routed twice: by a subdomain route and as a domain`);
  return { domains, fromFile };
}
