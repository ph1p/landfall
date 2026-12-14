import { defineCommand, serverOpt } from "../cmd";
import { siteTarget } from "../target";
import { checkInt, type Server } from "../../core/lib/config";
import { currentRelease, projectName } from "../../core/site/meta";
import { routed, siteMain } from "../../core/site/routing";
import { SERVICE_PORT } from "../../core/site/analyze";
import { noSite, readSite } from "../../core/site/site";
import { ago, c, fail, info, table, printJson } from "../../core/lib/term";
import { ctrAddress, type Ctr, findContainer, openTunnel, openTunnels, portScheme } from "../../core/ssh/tunnel";

export const sitesTunnel = defineCommand({
  name: "tunnel",
  group: "primary",
  tenant: true,
  args: "[name] [service|private]",
  summary: `Open a site on localhost through an SSH tunnel, straight to its container.
A name from x-landfall.private (lf tunnel blog admin) opens that port.

Nothing changes on the server: no port is published and its domains stay as they are,
so it also works for a site with no domain. Traefik is bypassed: no HTTPS and no login.
Works for any Compose project or container on the server too, not only landfall's sites.
The tunnel stays open until Ctrl-C.`,
  options: {
    server: serverOpt,
    port: { type: "string", desc: "container port (default: the one Traefik routes to)" },
    local: { type: "string", short: "l", desc: "local port (default: the container port, else a free one)" },
    lan: { type: "boolean", desc: "listen on this machine's network too: open it from a phone on the same Wi-Fi" },
  },
  async run([n, svc], o) {
    const { site, server } = siteTarget(n, o.server);
    const { meta, proxy } = await readSite(server, site);
    if (!meta) return foreignTunnel(server, site, svc, proxy.network, o);
    const release = currentRelease(meta);
    // A service by name, else a port named in x-landfall.private: lf tunnel blog admin.
    const named = svc ? release?.services.find((x) => x.name === svc) : undefined;
    const hidden = svc && !named ? release?.services.find((x) => x.private?.[svc] !== undefined) : undefined;
    const service = named ?? hidden ?? (svc ? undefined : (siteMain(meta) ?? release?.services.find(routed)));
    if (svc && release && !service) {
      const names = release.services.flatMap((x) => [x.name, ...Object.keys(x.private ?? {})]);
      fail(`${site} has no service or private port ${svc} (${names.join(", ")})`);
    }
    const name = service?.name ?? svc;
    if (!name) fail(`which service of ${site}? lf tunnel ${site} <service>`);
    const ctr = await findContainer(server, [`label=com.docker.compose.project=${projectName(meta)}`, `label=com.docker.compose.service=${name}`]);
    if (!ctr) fail(`${name} of ${site} is not running (lf start ${site})`);
    // A service that is only reached privately (x-landfall: { private: { admin: 3000 } }) opens the private port
    // named like it, else its first one; with its path, if it names one.
    const key = hidden
      ? svc!
      : service && !service.port
        ? service.private?.[service.name] !== undefined
          ? service.name
          : Object.keys(service.private ?? {})[0]
        : undefined;
    const owner = hidden ?? service;
    const port = key ? owner!.private![key] : service?.port;
    const path = key && !o.port ? owner!.paths?.[key] : undefined;
    await tunnelTo(server, ctr!, proxy.network, o.port ?? port, {
      path,
      local: o.local,
      lan: o.lan,
      what: `${site}${svc ? ` (${svc})` : ""}`,
    });
  },
});

export const tunnelsList = defineCommand({
  name: "tunnels",
  tenant: true,
  summary: "List the tunnels open on this machine (lf tunnel, lf traefik dashboard): what, where and since when.",
  options: {
    json: { type: "boolean", desc: "machine-readable output" },
  },
  async run(_, o) {
    const ts = openTunnels();
    if (o.json) return void printJson(ts);
    if (!ts.length) return info("no tunnels open: lf tunnel <site> opens one");
    table([["url", "what", "server", "open", "pid"].map(c.dim), ...ts.map((t) => [c.cyan(t.url), t.what, t.server, ago(t.at), String(t.pid)])]);
  },
});

/** A tunnel to a Compose project (or container) landfall did not deploy: a routed container of it, else any. */
async function foreignTunnel(server: Server, name: string, svc: string | undefined, network: string, o: { port?: string; local?: string; lan?: boolean }) {
  const project = [`label=com.docker.compose.project=${name}`, ...(svc ? [`label=com.docker.compose.service=${svc}`] : [])];
  const ctr =
    (await findContainer(server, [...project, "label=traefik.enable=true"])) ??
    (await findContainer(server, project)) ??
    (svc ? undefined : await findContainer(server, [`name=^/?${name}$`]));
  // Not a Compose project or container either: most likely a mistyped site.
  if (!ctr && !(await findContainer(server, [`label=com.docker.compose.project=${name}`]))) await noSite(server, name);
  if (!ctr) fail(`${name} on ${server.host} has no running container${svc ? ` for ${svc}` : ""}`);
  const service = ctr!.labels["com.docker.compose.service"];
  await tunnelTo(server, ctr!, network, o.port, { local: o.local, lan: o.lan, what: `${name}${service && service !== name ? ` (${service})` : ""}` });
}

/** Tunnel to the container's port: the given one, else the one Traefik routes to. */
async function tunnelTo(
  server: Server,
  ctr: Ctr,
  network: string,
  port: string | number | undefined,
  o: { local?: string; lan?: boolean; path?: string; what: string },
) {
  // Else the port Traefik routes to, else the one its image exposes (a database's, say).
  const routedTo = Object.entries(ctr.labels).find(([k]) => SERVICE_PORT.test(k))?.[1];
  const found = port ?? routedTo ?? ctr.ports[0];
  if (found === undefined) fail(`which port of ${ctr.name}? pass --port`);
  const to = checkInt(String(found), "--port", 1, 65535);
  if (port === undefined && routedTo === undefined && ctr.ports.length > 1)
    info(c.dim(`${ctr.name} also exposes ${ctr.ports.slice(1).join(", ")}: pick one with --port`));
  const scheme = portScheme(to);
  await openTunnel(server, ctrAddress(ctr, network), to, {
    ...o,
    scheme,
    note:
      scheme === "http"
        ? `straight to the container: no HTTPS, no login, and the app sees Host: ${o.lan ? "localhost or this machine's address" : "localhost"}`
        : `straight to the container: point a ${scheme} client at it, with the container's own credentials`,
  });
}
