import { defineCommand, logOpts, paintStatus, removal, serverOpt } from "../cmd";
import { serverTarget, appTarget, appTargets } from "../target";
import { checkInt, resolveServer } from "../../core/lib/config";
import { loadProject, projectEdge } from "../../core/lib/project";
import { COMPOSE_FILES, OVERRIDE_FILES } from "../../core/app/compose-config";
import { currentRelease, gitLabel, projectName, type AppMeta } from "../../core/app/meta";
import { appDomains } from "../../core/app/routing";
import { scales } from "../../core/app/scale";
import { hookVars, serverCall, SKIP_OPTIONS, skipper } from "../../core/app/hooks";
import { adoptApp, removeApp } from "../../core/app/lifecycle";
import { changeApp } from "../../core/app/apply";
import { composeCmd, groupLogs, appLogs } from "../../core/app/live";
import { groupView, type GroupAppView } from "../../core/views/group";
import { noApp, requireApp, appDir, validName } from "../../core/app/app";
import { overview, type Overview } from "../../core/server/overview";
import { newestFirst, oldReleases, removeReleases } from "../../core/app/releases";
import { shq } from "../../core/ssh/ssh";
import { ago, c, fail, info, ok, table, printJson, warn } from "../../core/lib/term";
import { volumes } from "../../core/app/volumes";
import { slug } from "../../core/lib/slug";

export const appsList = defineCommand({
  name: "apps list",
  tenant: true,
  group: "read",
  summary: "List deployed apps on a server.",
  options: {
    server: serverOpt,
    json: { type: "boolean", desc: "machine-readable output" },
    others: { type: "boolean", desc: "with --json: {apps, others}, others = containers Traefik routes that landfall did not deploy" },
  },
  async load(_, o) {
    const { name, server } = serverTarget(o);
    const view = await overview(server);
    return () => printApps(view, name, o);
  },
});

/** lf apps ls's output: the apps, and the containers Traefik routes that landfall did not deploy. */
function printApps(view: Overview, name: string, o: Record<string, any>) {
  const { apps, others } = view;
  // --others: the whole overview the web UI reads (proxy, dashboard, unrouted containers too).
  if (view.docker) warn(`Docker on ${name} does not answer, so its containers are not listed: ${view.docker}`);
  if (o.json) return printJson(o.others ? view : apps);
  if (others.length) {
    console.log(c.dim(`not deployed by landfall, routed by Traefik (\`lf adopt <name>\` manages a Compose project):`));
    table([
      [c.dim("NAME"), c.dim("DOMAINS"), c.dim("FOLDER"), c.dim("STATUS")],
      ...others.map((e) => [e.name, e.domains.join(", "), e.dir ?? c.dim(e.containers.join(", ")), paintStatus(e.status)]),
    ]);
    if (apps.length) console.log();
  }
  if (view.tenants?.length) info(`tenants run their own apps: ${view.tenants.map((t) => t.user).join(", ")}. See \`lf tenant ls\``);
  if (!apps.length) return console.log(`no landfall apps on ${name} yet — ${c.bold("lf deploy --domain example.com")}`);
  table([
    [c.dim("NAME"), c.dim("KIND"), c.dim("DOMAINS"), c.dim("SERVICES"), c.dim("RELEASE"), c.dim("UPDATED"), c.dim("STATUS")],
    ...apps.map(({ meta, status, services, kind, domains }) => [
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

export const appsInfo = defineCommand({
  name: "apps info",
  tenant: true,
  args: "[name]",
  summary: "Show an app's services, domains and release history.",
  options: {
    server: { ...serverOpt, desc: "server name or ssh alias; several (a,b) show a group" },
    json: { type: "boolean", desc: "machine-readable output: the app as lf ls --json lists it, with its folder; for a group, every server" },
  },
  async run([n], o) {
    const targets = appTargets(n, o.server);
    if (targets.group) {
      const project = loadProject(process.cwd());
      const edge = project?.name === targets.app ? projectEdge(project) : undefined;
      const v = await groupView(targets.app, targets.servers, edge ? resolveServer(edge) : undefined);
      if (o.json) return void printJson(v);
      return void printGroup(v);
    }
    const { app } = targets;
    const { server } = targets.servers[0];
    // One round trip: the overview has the app's meta and its containers.
    const st = (await overview(server)).apps.find((x) => x.meta.name === app);
    if (!st) await noApp(server, app);
    const meta = st!.meta;
    if (o.json) return void printJson({ ...st, dir: meta.adopted ?? `${appDir(app)}/current` });
    console.log(`${c.bold(meta.name)}  ${st!.kind}  ${paintStatus(st!.status)}`);
    for (const d of st!.domains) console.log(`  ${c.cyan("https://" + d)}`);
    console.log(c.dim(`  ${meta.adopted ?? appDir(app) + "/current"}  (docker compose works there)`));
    if (st!.services.length) {
      console.log(`\n${c.bold("Services")}`);
      table(st!.services.map((x) => [`  ${x.service}`, c.dim(x.container), paintStatus(x.status)]));
    }
    // Only apps that use replicas, rolling updates or a traffic split: the rest print as before.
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

const GROUP_PAINT: Record<GroupAppView["health"], (s: string) => string> = { ok: c.green, drift: c.yellow, down: c.red };

/** lf apps info for a group: a row per server, then what differs. */
function printGroup(v: GroupAppView) {
  console.log(`${c.bold(v.app)} on ${v.servers.map((s) => s.server).join(", ")} ${c.dim(`(primary ${v.primary})`)}  ${GROUP_PAINT[v.health](v.health)}`);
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

export const appsLogs = defineCommand({
  name: "logs",
  tenant: true,
  args: "[name] [service]",
  summary: "Show an app's logs: all its services, or one.",
  options: { server: { ...serverOpt, desc: "server name or ssh alias; several (a,b) show a group's logs, each line after its server" }, ...logOpts },
  async run([n, service], o) {
    const { app, servers, group } = appTargets(n, o.server);
    if (group) return groupLogs(servers, app, { ...o, service });
    return appLogs(servers[0].server, app, { ...o, service });
  },
});

/**
 * `undo`: the compose command that reverts it, journaled only when the service was `undoWhen`
 * (running or not) before; otherwise nothing changed and undoing it would flip a live app.
 */
const lifecycle = (verb: "restart" | "stop" | "start", compose: string, done: string, undo?: string, undoWhen?: boolean) =>
  defineCommand({
    name: verb,
    tenant: true,
    group: "each",
    args: "[name] [service]",
    summary: `${verb[0].toUpperCase() + verb.slice(1)} an app's services, or one of them.`,
    options: { server: serverOpt },
    async run([n, service], o) {
      const { app, server } = appTarget(n, o.server);
      await requireApp(server, app);
      const svc = service ? ` ${shq(service)}` : "";
      const what = `record ${shq(`${verb} ${app}${service ? " " + service : ""}`)}`;
      const running = `[ -n "$(cd -P current && dc ps -q --status running${svc} 2>/dev/null)" ]`;
      const before = undo
        ? `if ${undoWhen ? "" : "! "}${running}; then ${what} ${shq(`cd -P ${appDir(app)}/current && dc ${undo}${svc}`)}; else ${what}; fi`
        : what;
      await composeCmd(server, app, compose + svc, before);
      ok(`${service ? `${app} ${service}` : app} ${done}`);
    },
  });

export const appsRestart = lifecycle("restart", "restart", "restarted");
export const appsStop = lifecycle("stop", "stop", "stopped", "start", true);
export const appsStart = lifecycle("start", "up -d --wait", "started", "stop", false);

export const appsRollback = defineCommand({
  name: "rollback",
  group: "all",
  tenant: true,
  args: "[name]",
  summary: `Switch an app back to the previous release (or --to <release>).

The release's prerollback hook runs in the running container first and stops the rollback when it
fails; postrollback runs in the restored one after (see package.json's landfall.hooks).`,
  options: { server: serverOpt, to: { type: "string", desc: "release id (see `lf apps info`)" }, ...SKIP_OPTIONS },
  async run([n], o) {
    const skip = skipper(o);
    const { app, server } = appTarget(n, o.server);
    const { meta, proxy } = await requireApp(server, app, { deployed: "roll back" });
    const sorted = newestFirst(meta);
    const idx = sorted.findIndex((r) => r.id === meta.current);
    if (idx < 0 && !o.to) fail(`current release ${meta.current} is not in the release list; pick one with --to (see \`lf apps info\`)`);
    const to = o.to ? sorted.find((r) => r.id === o.to) : sorted[idx + 1];
    if (!to) fail(o.to ? `no release ${o.to}` : `no release older than ${meta.current}`);
    await changeApp(server, app, proxy, `rollback ${app} from ${meta.current} to ${to!.id}`, (m) => void (m.current = to!.id), {
      // Each side's own hooks: prerollback is what the running release knows, postrollback what the restored one does.
      hooks: (before, after) => {
        const [from, back] = [currentRelease(before), currentRelease(after)];
        const vars = hookVars(app, { release: back, prev: from });
        return { pre: serverCall(from?.hooks, "prerollback", skip, vars), post: serverCall(back?.hooks, "postrollback", skip, vars) };
      },
      skip,
    });
    ok(`${app} rolled back to ${c.bold(to!.id)}`);
  },
});

/** A release id, not an app name: 14 digits, as deploy makes them. */
const RELEASE_ID = /^\d{14}$/;

export const releaseRemove = defineCommand({
  name: "release rm",
  group: "each",
  tenant: true,
  args: "[name] [release...]",
  summary: `Delete old releases of an app: their folders and the images built for them.

Without releases, all but the live one go (--keep <n> keeps the n newest). The live release always
stays. Removed releases are gone for rollback: this cannot be undone. Volumes are not touched.`,
  options: { server: serverOpt, keep: { type: "string", desc: "keep the n newest releases (the live one stays anyway)" } },
  asksRemoval: true,
  async run(pos, o) {
    const named = pos.length && !RELEASE_ID.test(pos[0]) ? pos[0] : undefined;
    const ids = named ? pos.slice(1) : pos;
    if (ids.length && o.keep !== undefined) fail("pass releases or --keep, not both");
    const keep = o.keep === undefined ? 0 : checkInt(o.keep, "--keep", 0);
    const { app, server, name } = appTarget(named, o.server);
    const { meta } = await requireApp(server, app, { deployed: "remove releases of" });
    for (const id of ids) {
      if (id === meta.current) fail(`${id} is the live release of ${app}: roll back or deploy first`);
      if (!meta.releases.some((r) => r.id === id)) fail(`no release ${id} (see \`lf apps info\`)`);
    }
    const gone = oldReleases(meta, { ids, keep });
    if (!gone.length) return info(`${app} has no releases to remove (${meta.current} is live)`);
    const list = gone.map((r) => `${r.id} (${ago(r.at)})`).join(", ");
    const what = gone.length === 1 ? "release" : `${gone.length} releases`;
    const question = (on: string) => `Delete ${what} of ${app} on ${on}: ${list}? Rollback can no longer go to them.`;
    if (await removal(o, { server: name, question })) return;
    const done = await removeReleases(
      server,
      app,
      gone.map((r) => r.id),
    );
    ok(`removed ${done.length} release${done.length === 1 ? "" : "s"} of ${app}`);
  },
});

export const appsAdopt = defineCommand({
  name: "adopt",
  group: { refuse: "adopt takes over an app on one server: name it with -s <server>. A group comes from lf deploy -s a,b" },
  tenant: true,
  args: "<project>",
  summary: `Make a Compose project landfall did not deploy an app: \`lf apps\`, logs, restart,
stop and start then work for it. It keeps running from its folder, with its own files and
Traefik labels; landfall does not deploy, roll back or change its domains. \`lf apps rm\`
stops it and forgets it again. The projects you can adopt are listed under \`lf apps\`.`,
  options: { server: serverOpt, name: { type: "string", desc: "app name (default: the project name)" } },
  async run([project], o) {
    if (!project) fail("usage: lf adopt <project>   (see the projects not deployed by landfall in `lf apps`)");
    const { server, name } = serverTarget(o);
    const ov = await overview(server);
    const ext = ov.others.find((e) => e.name === project);
    if (!ext) {
      const known = ov.apps.find((x) => projectName(x.meta) === project);
      fail(known ? `${project} is already the app ${known.meta.name}` : `no Compose project "${project}" with Traefik routes on ${name}. See \`lf apps\``);
    }
    const e = ext!;
    if (!e.dir) fail(`${project} is a single container, not a Compose project: only Compose projects can be adopted`);
    const app = validName(o.name ?? slug(project));
    if (ov.apps.some((x) => x.meta.name === app)) fail(`there is an app "${app}" already: pick another name with --name`);
    // Commands run `docker compose` in its folder, which finds only the standard file names.
    const defaults = new Set([...COMPOSE_FILES, ...OVERRIDE_FILES].map((f) => `${e.dir}/${f}`));
    const odd = (e.files ?? "").split(",").filter((f) => f && !defaults.has(f));
    if (odd.length) fail(`${project} was started with ${odd.join(", ")}; rename it to compose.yaml in ${e.dir} (or adopt it after moving it there)`);
    const now = new Date().toISOString();
    const meta: AppMeta = {
      name: app,
      kind: "compose",
      domains: e.domains,
      current: "",
      releases: [],
      adopted: e.dir,
      project,
      createdAt: now,
      updatedAt: now,
    };
    await adoptApp(server, meta);
    ok(`adopted ${project} as ${app} (${e.domains.join(", ")})`);
    console.error(c.dim(`it runs from ${e.dir} as before; lf logs ${app}, lf restart ${app} and lf apps rm ${app} now work`));
  },
});

export const appsRemove = defineCommand({
  name: "apps rm",
  group: "each",
  tenant: true,
  args: "<name>",
  summary: `Stop an app and delete its files and releases from the server.

Named volumes (databases, uploads) and their backups stay, so deploying the app again finds its
data; --volumes deletes the volumes too, each backed up to the app's backups folder first (lf undo
brings them back). An adopted app is stopped and forgotten; its folder stays.

The current release's predestroy hook (package.json's landfall.hooks) runs in the running container
first; when it fails, nothing is removed.`,
  options: { server: serverOpt, volumes: { type: "boolean", desc: "also delete the app's named volumes (its data)" }, ...SKIP_OPTIONS },
  asksRemoval: true,
  async run([n], o) {
    if (!n) fail("usage: lf apps rm <name>");
    const skip = skipper(o);
    const { app, server, name } = appTarget(n, o.server);
    const { meta: m } = await requireApp(server, app);
    const domains = appDomains(m).join(", ") || "no domains";
    const vols = o.volumes ? (await volumes(server, app)).volumes : undefined;
    const data = vols ? ` and its volumes (${vols.map((v) => v.key).join(", ") || "none"}; each backed up first, lf undo brings them back)` : "";
    const question = (on: string) =>
      m.adopted
        ? `Stop ${app} (${domains}) on ${on} and forget it${data}? ${m.adopted} stays.`
        : `Delete ${app} (${domains})${data} from ${on}? Its files and releases cannot be brought back.`;
    if (await removal(o, { server: name, question, typed: app })) return;
    await removeApp(server, m, { vols, hooks: skip });
    ok(`removed ${app}${vols ? " and its volumes" : c.dim(" (its volumes stay; --volumes deletes them)")}`);
    if (vols?.length) info(c.dim(`their contents: ${appDir(app)}/backups/*-before-rm.tar.gz (lf undo puts them back; lf prune --volumes deletes them)`));
  },
});
