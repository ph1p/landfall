import { appHosts, appMain } from "./routing";
import type { Server } from "../lib/config";
import { checkDns, serverIps } from "../server/facts";
import { oneOrMany } from "../lib/format";
import { updateProjectDomains } from "../deploy/remembered";
import { changeApp } from "./apply";
import { overview, type Overview } from "../server/overview";
import { dropRedirects } from "../traefik/server-redirects";
import type { Proxy } from "../ssh/templates";
import { c, confirmRemoval, fail, info, warn } from "../lib/term";
import { covers } from "../lib/domain-match";
import { keepFromTenants, underWildcard } from "../tenants/share";

/**
 * Domains others answer that `by` is about to: asks to move them, and returns what takes them away,
 * to run right before `by` is applied (one host, one router).
 * `"redirect"`: they become a server redirect (`lf redirect add`).
 * `refuse`: fail instead of asking, giving it as the way out. `overview`: the server as already read.
 */
export async function claimDomains(
  server: Server,
  serverName: string,
  by: { app: string } | "redirect",
  domains: string[],
  proxy: Proxy,
  opts: { refuse?: string; overview?: Overview } = {},
): Promise<() => Promise<void>> {
  const { refuse } = opts;
  const app = by === "redirect" ? undefined : by.app;
  // No domain to claim (--no-domain, a worker): nothing to compare, no need to read every app.
  if (!domains.length) return async () => {};
  const all = opts.overview ?? (await overview(server));
  if (server.tenant) {
    const mayUse = all.mine ?? fail(`${server.user ?? "this login"} is no longer a tenant on ${serverName}; ask its admin`);
    const outside = domains.filter((d) => !mayUse.some((w) => covers(w, d)));
    if (outside.length)
      fail(
        `${outside.join(", ")} ${oneOrMany(outside.length, "is", "are")} not among your domains on ${serverName} (${mayUse.join(", ")}); ask its admin to add ${oneOrMany(outside.length, "it", "them")}`,
      );
    const kept = domains.filter((d) => all.kept?.includes(d));
    if (kept.length) fail(`${kept.join(", ")} ${oneOrMany(kept.length, "serves", "serve")} an app of the admin of ${serverName}; pick another name`);
  }
  // Under a tenant's wildcard the admin may still take a host: the tenant's route leaves it out then.
  const fromTenants: string[] = [];
  for (const t of all.tenants ?? []) {
    const own = domains.filter((d) => t.domains.includes(d));
    if (own.length)
      fail(
        `${own.join(", ")} ${oneOrMany(own.length, "belongs", "belong")} to tenant ${t.user}; lf tenant domains ${t.user} --rm hands ${oneOrMany(own.length, "it", "them")} back`,
      );
    const wild = underWildcard(t, domains);
    if (!wild.length) continue;
    if (refuse) fail(`${wild.join(", ")} ${oneOrMany(wild.length, "is", "are")} under a wildcard of tenant ${t.user}; ${refuse}`);
    await confirmRemoval(
      `${wild.join(", ")} ${oneOrMany(wild.length, "is", "are")} under a wildcard of tenant ${t.user}. Leave ${oneOrMany(wild.length, "it", "them")} out of its route, so ${app ?? "the redirect"} gets ${oneOrMany(wild.length, "it", "them")}? An app of ${t.user} there goes offline.`,
    );
    fromTenants.push(...wild);
  }
  const to = app ?? "a server redirect";
  const mine = (hosts: string[]) => hosts.filter((d) => domains.includes(d));

  for (const e of all.others) {
    const both = mine(e.domains);
    if (!both.length) continue;
    warn(
      `${both.join(", ")} ${oneOrMany(both.length, "is", "are")} also routed to ${e.name}${e.dir ? ` (${e.dir})` : ""}, which landfall did not deploy: Traefik sends visitors to only one of them. Remove the labels there to hand ${oneOrMany(both.length, "it", "them")} over.`,
    );
  }

  // Other apps, each with the hosts it gives up.
  const others = all.apps.map(({ meta }) => ({ m: meta, taken: mine(appHosts(meta)) })).filter(({ m, taken }) => m.name !== app && taken.length);
  for (const { m, taken } of others) {
    // Redirects and the main service's domains can move; what compose files route cannot.
    const fixed = taken.filter((d) => !m.redirects?.includes(d) && !(appMain(m) && m.domains.includes(d)));
    if (fixed.length) {
      const where = m.adopted
        ? `its compose files in ${m.adopted} route ${oneOrMany(fixed.length, "it", "them")}`
        : `its compose.yaml routes ${oneOrMany(fixed.length, "it", "them")} (x-landfall.domains)`;
      fail(`${fixed.join(", ")} ${oneOrMany(fixed.length, "serves", "serve")} ${m.name} now and cannot move from there: ${where}`);
    }
    if (refuse) fail(`${taken.join(", ")} ${oneOrMany(taken.length, "serves", "serve")} ${m.name} now; ${refuse}`);
    const left = m.domains.length && m.domains.every((d) => taken.includes(d)) ? ` ${m.name} keeps running with no domain.` : "";
    await confirmRemoval(
      `${taken.join(", ")} ${oneOrMany(taken.length, "serves", "serve")} ${m.name} now. Move ${oneOrMany(taken.length, "it", "them")} to ${to}?${left}`,
    );
  }

  // An app takes a host over from the server's redirects; a redirect replaces its own entry.
  const redirected = app ? all.redirects.list.filter((r) => domains.includes(r.host)) : [];
  if (redirected.length) {
    const n = redirected.length;
    const now = `${redirected.map((r) => r.host).join(", ")} ${oneOrMany(n, "redirects", "redirect")} to ${redirected[0].to} now (lf redirects)`;
    if (refuse) fail(`${now}; ${refuse}`);
    await confirmRemoval(`${now}. Serve ${oneOrMany(n, "it", "them")} from ${app} instead?`);
  }

  const redirects = all.redirects;
  return async () => {
    if (fromTenants.length) await keepFromTenants(server, serverName, fromTenants);
    // Each app is its own change: they run side by side, and report in order.
    const moved = await Promise.all(
      others.map(({ m, taken }) =>
        changeApp(server, m.name, proxy, `moved ${taken.join(", ")} from ${m.name} to ${to}`, (m) => {
          m.domains = m.domains.filter((d) => !domains.includes(d));
          if (m.redirects) m.redirects = m.redirects.filter((d) => !domains.includes(d));
        }),
      ),
    );
    for (const after of moved) {
      const left = after.domains;
      updateProjectDomains(serverName, after.name, left, after.redirects ?? []);
      info(c.dim(left.length ? `${after.name} keeps ${left.join(", ")}` : `${after.name} serves no domain now`));
    }
    if (redirected.length)
      await dropRedirects(
        server,
        redirects,
        redirected.map((r) => r.host),
        `${app} serves it now`,
      );
  };
}

/**
 * Looks up where `hosts` point; await the result to print a warning for each that is not the server yet.
 * Start it before a change and print after: the lookup runs meanwhile, and it never fails.
 */
export function lookupDns(server: Server, hosts: string[]): Promise<() => void> {
  return serverIps(server).then(async (ips) => {
    const checks = await checkDns(hosts, ips);
    return () => {
      for (const d of checks)
        if (!d.ok)
          warn(
            `${d.domain} ${d.ips.length ? `points at ${d.ips.join(", ")}` : "has no DNS record"}: point an A record at ${ips.join(" or ")}; HTTPS waits for it`,
          );
    };
  });
}
