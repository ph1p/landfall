// A tenant's wildcard over the admin's own domain: the admin's hosts under it stay the admin's.
// The central Traefik checks TCP routes before HTTP ones, so the tenant's route leaves them out (`except`).
import type { Server } from "../lib/config";
import { covers } from "../lib/domain-match";
import { info } from "../lib/term";
import { appHosts } from "../app/routing";
import { overview } from "../server/overview";
import { usersLogin } from "../server/users";
import { domainsScript } from "./scripts";
import { asRoot, readTenants } from "./tenants";

/** Every host the admin's Traefik serves: apps and their redirects, compose projects landfall did not deploy, server redirects. */
export async function adminHosts(admin: Server): Promise<string[]> {
  const o = await overview(admin);
  return [...o.apps.flatMap(({ meta }) => appHosts(meta)), ...o.others.flatMap((e) => e.domains), ...o.redirects.list.map((r) => r.host)];
}

/** Hosts under a wildcard of `t` (not one of its own domains) that its route does not leave out yet. */
export const underWildcard = (t: { domains: string[]; except?: string[] }, hosts: string[]) =>
  hosts.filter((h) => !t.domains.includes(h) && !t.except?.includes(h) && t.domains.some((d) => d.startsWith("*.") && covers(d, h)));

/** The admin takes `hosts`: the route of each tenant whose wildcard covers one leaves it out from now on. */
export async function keepFromTenants(server: Server, serverName: string, hosts: string[]): Promise<void> {
  const admin = await usersLogin(server);
  const view = await readTenants(admin, { light: true });
  for (const t of view.tenants) {
    const add = underWildcard(t, hosts);
    if (!add.length) continue;
    const except = [...new Set([...(t.except ?? []), ...add])].sort();
    await asRoot(admin, domainsScript(t, view.raw[t.user], t.domains, except));
    info(`tenant ${t.user} on ${serverName}: its route leaves out ${add.join(", ")}`);
  }
}
