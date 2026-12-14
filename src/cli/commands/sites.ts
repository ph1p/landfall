import { defineCommand, logOpts, paintStatus, removal, serverOpt } from "../cmd";
import { serverTarget, siteTarget, siteTargets } from "../target";
import { checkInt, resolveServer } from "../../core/lib/config";
import { loadProject, projectEdge } from "../../core/lib/project";
import { COMPOSE_FILES, OVERRIDE_FILES } from "../../core/site/compose-config";
import { currentRelease, gitLabel, projectName, type SiteMeta } from "../../core/site/meta";
import { siteDomains } from "../../core/site/routing";
import { scales } from "../../core/site/scale";
import { hookVars, serverCall, SKIP_OPTIONS, skipper } from "../../core/site/hooks";
import { adoptSite, removeSite } from "../../core/site/lifecycle";
import { changeSite } from "../../core/site/apply";
import { composeCmd, groupLogs, siteLogs } from "../../core/site/live";
import { groupView, type GroupSiteView } from "../../core/views/group";
import { noSite, requireSite, siteDir, validName } from "../../core/site/site";
import { overview, type Overview } from "../../core/server/overview";
import { newestFirst, oldReleases, removeReleases } from "../../core/site/releases";
import { shq } from "../../core/ssh/ssh";
import { ago, c, fail, info, ok, table, printJson, warn } from "../../core/lib/term";
import { volumes } from "../../core/site/volumes";
import { slug } from "../../core/lib/slug";

export const sitesList = defineCommand({
  name: "sites list",
  tenant: true,
  group: "read",
  summary: "List deployed sites on a server.",
  options: {
    server: serverOpt,
    json: { type: "boolean", desc: "machine-readable output" },
    others: { type: "boolean", desc: "with --json: {sites, others}, others = containers Traefik routes that landfall did not deploy" },
  },
  async load(_, o) {
    const { name, server } = serverTarget(o);
    const view = await overview(server);
    return () => printSites(view, name, o);
  },
});

/** lf sites ls's output: the sites, and the containers Traefik routes that landfall did not deploy. */
function printSites(view: Overview, name: string, o: Record<string, any>) {
  const { sites, others } = view;
  // --others: the whole overview the web UI reads (proxy, dashboard, unrouted containers too).
  if (view.docker) warn(`Docker on ${name} does not answer, so its containers are not listed: ${view.docker}`);
  if (o.json) return printJson(o.others ? view : sites);
  if (others.length) {
    console.log(c.dim(`not deployed by landfall, routed by Traefik (\`lf adopt <name>\` manages a Compose project):`));
    table([
      [c.dim("NAME"), c.dim("DOMAINS"), c.dim("FOLDER"), c.dim("STATUS")],
      ...others.map((e) => [e.name, e.domains.join(", "), e.dir ?? c.dim(e.containers.join(", ")), paintStatus(e.status)]),
    ]);
    if (sites.length) console.log();
  }
  if (view.tenants?.length) info(`tenants run their own sites: ${view.tenants.map((t) => t.user).join(", ")}. See \`lf tenant ls\``);
  if (!sites.length) return console.log(`no landfall sites on ${name} yet — ${c.bold("lf deploy --domain example.com")}`);
  table([
    [c.dim("NAME"), c.dim("KIND"), c.dim("DOMAINS"), c.dim("SERVICES"), c.dim("RELEASE"), c.dim("UPDATED"), c.dim("STATUS")],
    ...sites.map(({ meta, status, services, kind, domains }) => [
      c.bold(meta.name),
      kind,
      domains.join(", "),
      services.map((x) => x.service).join(", ") || c.dim("-"),
      meta.current || c.dim("-"),
      ago(meta.updatedAt),
      paintStatus(status),
    ]),
  ]);
}

export const sitesInfo = defineCommand({
  name: "sites info",
  tenant: true,
  args: "[name]",
  summary: "Show a site's services, domains and release history.",
  options: {
    server: { ...serverOpt, desc: "server name or ssh alias; several (a,b) show a group" },
    json: { type: "boolean", desc: "machine-readable output: the site as lf ls --json lists it, with its folder; for a group, every server" },
  },
  async run([n], o) {
    const targets = siteTargets(n, o.server);
    if (targets.group) {
      const project = loadProject(process.cwd());
      const edge = project?.name === targets.site ? projectEdge(project) : undefined;
      const v = await groupView(targets.site, targets.servers, edge ? resolveServer(edge) : undefined);
      if (o.json) return void printJson(v);
      return void printGroup(v);
    }
    const { site } = targets;
    const { server } = targets.servers[0];
    // One round trip: the overview has the site's meta and its containers.
    const st = (await overview(server)).sites.find((x) => x.meta.name === site);
    if (!st) await noSite(server, site);
    const meta = st!.meta;
    if (o.json) return void printJson({ ...st, dir: meta.adopted ?? `${siteDir(site)}/current` });
    console.log(`${c.bold(meta.name)}  ${st!.kind}  ${paintStatus(st!.status)}`);
    for (const d of st!.domains) console.log(`  ${c.cyan("https://" + d)}`);
    console.log(c.dim(`  ${meta.adopted ?? siteDir(site) + "/current"}  (docker compose works there)`));
    if (st!.services.length) {
      console.log(`\n${c.bold("Services")}`);
      table(st!.services.map((x) => [`  ${x.service}`, c.dim(x.container), paintStatus(x.status)]));
    }
    // Only sites that use replicas, rolling updates or a traffic split: the rest print as before.
    const scaled = Object.entries(st!.scale ?? {}).filter(([, r]) => scales(r));
    if (scaled.length) {
      console.log(`\n${c.bold("Scaling")}`);
      table(
        scaled.map(([svc, r]) => [
          `  ${svc}`,
          `×${r.replicas}${c.dim(` ${r.running}/${r.replicas} up`)}`,
          c.dim(r.source),
          r.update === "rolling" ? "rolling" : c.dim("recreate"),
          r.split ? `weight ${r.weight}` : "",
        ]),
      );
    }
    if (!meta.releases.length) return;
    console.log(`\n${c.bold("Releases")}`);
    for (const r of newestFirst(meta)) {
      const mark = r.id === meta.current ? c.green("● ") : "  ";
      const routes = r.services.filter((x) => x.port || x.own).map((x) => `${x.name}${x.port ? ":" + x.port : ""}`);
      console.log(
        `${mark}${r.id}  ${c.dim(ago(r.at))}  ${c.dim(r.services.map((x) => x.name).join(", "))}${routes.length ? c.dim(`  → ${routes.join(", ")}`) : ""}`,
      );
      if (r.git || r.by || r.landfall)
        console.log(c.dim(`    ${[gitLabel(r.git), r.by && `by ${r.by}`, r.landfall && `landfall ${r.landfall}`].filter(Boolean).join("  ")}`));
    }
  },
});

const GROUP_PAINT: Record<GroupSiteView["health"], (s: string) => string> = { ok: c.green, drift: c.yellow, down: c.red };

/** lf sites info for a group: a row per server, then what differs. */
function printGroup(v: GroupSiteView) {
  console.log(`${c.bold(v.site)} on ${v.servers.map((s) => s.server).join(", ")} ${c.dim(`(primary ${v.primary})`)}  ${GROUP_PAINT[v.health](v.health)}`);
  for (const d of v.domains) console.log(`  ${c.cyan("https://" + d)}`);
  console.log();
  table([
    ["server", "release", "state", "replicas"].map(c.dim),
    ...v.servers.map((s) => [
      `${s.server}${s.outside ? ` ${c.yellow("outside group")}` : ""}${s.pinned.length ? c.dim(` pinned: ${s.pinned.join(", ")}`) : ""}`,
      s.release ?? c.dim("-"),
      !s.reachable ? c.red(`unreachable: ${s.error}`) : s.state === "missing" ? c.yellow("missing") : paintStatus(s.state),
      c.dim(
        Object.entries(s.replicas)
          .map(([k, n]) => `${k}×${n}`)
          .join(" "),
      ),
    ]),
  ]);
  if (v.edge?.view)
    info(
      `edge ${v.edge.server}: ${v.edge.view.servers.map((m) => `${m.name} ${m.off ? "off" : m.drain ? "draining" : m.healthy === false ? "down" : `×${m.weight}`}`).join(", ")}`,
    );
  else if (v.edge) warn(`edge ${v.edge.server}: ${v.edge.error}`);
  for (const d of v.drift) warn(`drift on ${d.server} (${d.kind}): ${d.detail}`);
}

export const sitesLogs = defineCommand({
  name: "logs",
  tenant: true,
  args: "[name] [service]",
  summary: "Show a site's logs: all its services, or one.",
  options: { server: { ...serverOpt, desc: "server name or ssh alias; several (a,b) show a group's logs, each line after its server" }, ...logOpts },
  async run([n, service], o) {
    const { site, servers, group } = siteTargets(n, o.server);
    if (group) return groupLogs(servers, site, { ...o, service });
    return siteLogs(servers[0].server, site, { ...o, service });
  },
});

/**
 * `undo`: the compose command that reverts it, journaled only when the service was `undoWhen`
 * (running or not) before; otherwise nothing changed and undoing it would flip a live site.
 */
const lifecycle = (verb: "restart" | "stop" | "start", compose: string, done: string, undo?: string, undoWhen?: boolean) =>
  defineCommand({
    name: verb,
    tenant: true,
    group: "each",
    args: "[name] [service]",
    summary: `${verb[0].toUpperCase() + verb.slice(1)} a site's services, or one of them.`,
    options: { server: serverOpt },
    async run([n, service], o) {
      const { site, server } = siteTarget(n, o.server);
      await requireSite(server, site);
      const svc = service ? ` ${shq(service)}` : "";
      const what = `record ${shq(`${verb} ${site}${service ? " " + service : ""}`)}`;
      const running = `[ -n "$(cd -P current && dc ps -q --status running${svc} 2>/dev/null)" ]`;
      const before = undo
        ? `if ${undoWhen ? "" : "! "}${running}; then ${what} ${shq(`cd -P ${siteDir(site)}/current && dc ${undo}${svc}`)}; else ${what}; fi`
        : what;
      await composeCmd(server, site, compose + svc, before);
      ok(`${service ? `${site} ${service}` : site} ${done}`);
    },
  });

export const sitesRestart = lifecycle("restart", "restart", "restarted");
export const sitesStop = lifecycle("stop", "stop", "stopped", "start", true);
export const sitesStart = lifecycle("start", "up -d --wait", "started", "stop", false);

export const sitesRollback = defineCommand({
  name: "rollback",
  group: "all",
  tenant: true,
  args: "[name]",
  summary: `Switch a site back to the previous release (or --to <release>).

The release's prerollback hook runs in the running container first and stops the rollback when it
fails; postrollback runs in the restored one after (see package.json's landfall.hooks).`,
  options: { server: serverOpt, to: { type: "string", desc: "release id (see `lf sites info`)" }, ...SKIP_OPTIONS },
  async run([n], o) {
    const skip = skipper(o);
    const { site, server } = siteTarget(n, o.server);
    const { meta, proxy } = await requireSite(server, site, { deployed: "roll back" });
    const sorted = newestFirst(meta);
    const idx = sorted.findIndex((r) => r.id === meta.current);
    if (idx < 0 && !o.to) fail(`current release ${meta.current} is not in the release list; pick one with --to (see \`lf sites info\`)`);
    const to = o.to ? sorted.find((r) => r.id === o.to) : sorted[idx + 1];
    if (!to) fail(o.to ? `no release ${o.to}` : `no release older than ${meta.current}`);
    await changeSite(server, site, proxy, `rollback ${site} from ${meta.current} to ${to!.id}`, (m) => void (m.current = to!.id), {
      // Each side's own hooks: prerollback is what the running release knows, postrollback what the restored one does.
      hooks: (before, after) => {
        const [from, back] = [currentRelease(before), currentRelease(after)];
        const vars = hookVars(site, { release: back, prev: from });
        return { pre: serverCall(from?.hooks, "prerollback", skip, vars), post: serverCall(back?.hooks, "postrollback", skip, vars) };
      },
      skip,
    });
    ok(`${site} rolled back to ${c.bold(to!.id)}`);
  },
});

/** A release id, not a site name: 14 digits, as deploy makes them. */
const RELEASE_ID = /^\d{14}$/;

export const releaseRemove = defineCommand({
  name: "release rm",
  group: "each",
  tenant: true,
  args: "[name] [release...]",
  summary: `Delete old releases of a site: their folders and the images built for them.

Without releases, all but the live one go (--keep <n> keeps the n newest). The live release always
stays. Removed releases are gone for rollback: this cannot be undone. Volumes are not touched.`,
  options: { server: serverOpt, keep: { type: "string", desc: "keep the n newest releases (the live one stays anyway)" } },
  asksRemoval: true,
  async run(pos, o) {
    const named = pos.length && !RELEASE_ID.test(pos[0]) ? pos[0] : undefined;
    const ids = named ? pos.slice(1) : pos;
    if (ids.length && o.keep !== undefined) fail("pass releases or --keep, not both");
    const keep = o.keep === undefined ? 0 : checkInt(o.keep, "--keep", 0);
    const { site, server, name } = siteTarget(named, o.server);
    const { meta } = await requireSite(server, site, { deployed: "remove releases of" });
    for (const id of ids) {
      if (id === meta.current) fail(`${id} is the live release of ${site}: roll back or deploy first`);
      if (!meta.releases.some((r) => r.id === id)) fail(`no release ${id} (see \`lf sites info\`)`);
    }
    const gone = oldReleases(meta, { ids, keep });
    if (!gone.length) return info(`${site} has no releases to remove (${meta.current} is live)`);
    const list = gone.map((r) => `${r.id} (${ago(r.at)})`).join(", ");
    const what = gone.length === 1 ? "release" : `${gone.length} releases`;
    const question = (on: string) => `Delete ${what} of ${site} on ${on}: ${list}? Rollback can no longer go to them.`;
    if (await removal(o, { server: name, question })) return;
    const done = await removeReleases(
      server,
      site,
      gone.map((r) => r.id),
    );
    ok(`removed ${done.length} release${done.length === 1 ? "" : "s"} of ${site}`);
  },
});

export const sitesAdopt = defineCommand({
  name: "adopt",
  group: { refuse: "adopt takes over a site on one server: name it with -s <server>. A group comes from lf deploy -s a,b" },
  tenant: true,
  args: "<project>",
  summary: `Make a Compose project landfall did not deploy a site: \`lf sites\`, logs, restart,
stop and start then work for it. It keeps running from its folder, with its own files and
Traefik labels; landfall does not deploy, roll back or change its domains. \`lf sites rm\`
stops it and forgets it again. The projects you can adopt are listed under \`lf sites\`.`,
  options: { server: serverOpt, name: { type: "string", desc: "site name (default: the project name)" } },
  async run([project], o) {
    if (!project) fail("usage: lf adopt <project>   (see the projects not deployed by landfall in `lf sites`)");
    const { server, name } = serverTarget(o);
    const ov = await overview(server);
    const ext = ov.others.find((e) => e.name === project);
    if (!ext) {
      const known = ov.sites.find((x) => projectName(x.meta) === project);
      fail(known ? `${project} is already the site ${known.meta.name}` : `no Compose project "${project}" with Traefik routes on ${name}. See \`lf sites\``);
    }
    const e = ext!;
    if (!e.dir) fail(`${project} is a single container, not a Compose project: only Compose projects can be adopted`);
    const site = validName(o.name ?? slug(project));
    if (ov.sites.some((x) => x.meta.name === site)) fail(`there is a site "${site}" already: pick another name with --name`);
    // Commands run `docker compose` in its folder, which finds only the standard file names.
    const defaults = new Set([...COMPOSE_FILES, ...OVERRIDE_FILES].map((f) => `${e.dir}/${f}`));
    const odd = (e.files ?? "").split(",").filter((f) => f && !defaults.has(f));
    if (odd.length) fail(`${project} was started with ${odd.join(", ")}; rename it to compose.yaml in ${e.dir} (or adopt it after moving it there)`);
    const now = new Date().toISOString();
    const meta: SiteMeta = {
      name: site,
      kind: "compose",
      domains: e.domains,
      current: "",
      releases: [],
      adopted: e.dir,
      project,
      createdAt: now,
      updatedAt: now,
    };
    await adoptSite(server, meta);
    ok(`adopted ${project} as ${site} (${e.domains.join(", ")})`);
    console.error(c.dim(`it runs from ${e.dir} as before; lf logs ${site}, lf restart ${site} and lf sites rm ${site} now work`));
  },
});

export const sitesRemove = defineCommand({
  name: "sites rm",
  group: "each",
  tenant: true,
  args: "<name>",
  summary: `Stop a site and delete its files and releases from the server.

Named volumes (databases, uploads) and their backups stay, so deploying the site again finds its
data; --volumes deletes the volumes too, each backed up to the site's backups folder first (lf undo
brings them back). An adopted site is stopped and forgotten; its folder stays.

The current release's predestroy hook (package.json's landfall.hooks) runs in the running container
first; when it fails, nothing is removed.`,
  options: { server: serverOpt, volumes: { type: "boolean", desc: "also delete the site's named volumes (its data)" }, ...SKIP_OPTIONS },
  asksRemoval: true,
  async run([n], o) {
    if (!n) fail("usage: lf sites rm <name>");
    const skip = skipper(o);
    const { site, server, name } = siteTarget(n, o.server);
    const { meta: m } = await requireSite(server, site);
    const domains = siteDomains(m).join(", ") || "no domains";
    const vols = o.volumes ? (await volumes(server, site)).volumes : undefined;
    const data = vols ? ` and its volumes (${vols.map((v) => v.key).join(", ") || "none"}; each backed up first, lf undo brings them back)` : "";
    const question = (on: string) =>
      m.adopted
        ? `Stop ${site} (${domains}) on ${on} and forget it${data}? ${m.adopted} stays.`
        : `Delete ${site} (${domains})${data} from ${on}? Its files and releases cannot be brought back.`;
    if (await removal(o, { server: name, question, typed: site })) return;
    await removeSite(server, m, { vols, hooks: skip });
    ok(`removed ${site}${vols ? " and its volumes" : c.dim(" (its volumes stay; --volumes deletes them)")}`);
    if (vols?.length) info(c.dim(`their contents: ${siteDir(site)}/backups/*-before-rm.tar.gz (lf undo puts them back; lf prune --volumes deletes them)`));
  },
});
