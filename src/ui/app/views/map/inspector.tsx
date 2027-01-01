import type { ReactNode } from "react";
import { ExternalLink, X } from "lucide-react";
import type { Graph, GraphNode } from "../../../../core/views/infra-graph";
import { S, isTenant, sv } from "../../lib/store";
import type { Overview } from "../../lib/types";
import { go, goGroup } from "../../lib/api";
import { run } from "../../lib/jobs";
import { Btn, Dot, cx, MONO } from "../../ui/kit";
import { bytes } from "../../../../core/lib/format";
import { definedHooks } from "../hooks";
import { runCommand, appSettings } from "../domains";
import { setupFlow, setupWizard, addServer } from "../flows/setup";
import { redeploy, deployFrom } from "../flows/deploy";
import { folderDialog } from "../flows/folder";
import { ICON, TINT } from "./layout";
import { registered, projects, appOf, projectOf } from "./data";
import { IconBtn } from "./controls";

/** A ghost node: the lf command that adds it. */
export function addAction(x: GraphNode) {
  const n = x.server!;
  if (x.add === "server") return addServer();
  if (x.add === "setup") return setupFlow([n]);
  if (x.add === "app") return void folderDialog(S.state.cwd, undefined, n);
  const app = appOf(n, x.app);
  if (x.add === "domain" && app) appSettings(n, app);
}

/** Double click: the page that shows it. */
export function openNode(x: GraphNode) {
  if (x.kind === "add") return addAction(x);
  if (!x.server) return;
  if (x.kind === "proxy" || x.kind === "redirect") return go(x.server, "traefik");
  if (x.kind === "tenant") return go(x.server, "tenants");
  if (x.app) S.open.add(`${x.server}/${x.app}`);
  go(x.server, "apps");
}

export function Inspector({ x, g, close, folded, fold }: { x: GraphNode; g: Graph; close: () => void; folded: boolean; fold: (server: string) => void }) {
  const n = x.server;
  const ov: Overview | undefined = n ? S.overview[n]?.data : undefined;
  const app = appOf(n, x.app);
  const proj = x.kind === "project" ? projects().find((p) => p.path === x.ref) : projectOf(n, x.app);
  const links = g.edges.filter((e) => e.from === x.id || e.to === x.id).length;
  const rows: [string, ReactNode][] = [];
  const acts: [string, () => void, string?][] = [];
  const open =
    (tab = "apps") =>
    () => (x.app && S.open.add(`${n}/${x.app}`), go(n!, tab));

  switch (x.kind) {
    case "machine":
      rows.push(["Servers", registered().length], ["Projects", projects().length], ["Folder", S.state.cwd]);
      acts.push(["Add a server", addServer, "lf server add"], ["Deploy a folder", () => void folderDialog(S.state.cwd)]);
      break;
    case "server": {
      const s = registered().find((y) => y.name === n);
      const tenant = isTenant(n);
      rows.push(["Address", s?.target], ["ssh login", S.reach[n!]?.state ?? "not checked"], ["Apps", ov?.apps.length ?? "…"]);
      if (tenant) rows.push(["Login", "a tenant's: its own Docker and Traefik, set up by the server's admin"]);
      if (tenant && ov?.mine) rows.push(["Its domains", ov.mine.join(", ") || "none yet"]);
      if (ov?.tenants?.length) rows.push(["Tenants", ov.tenants.map((t) => t.user).join(", ")]);
      if (ov) rows.push(["Traefik", ov.traefik || "not installed"]);
      if (S.overview[n!]?.error) rows.push(["Error", <span className="text-bad">{S.overview[n!]!.error}</span>]);
      acts.push(["Open", open()]);
      if (ov?.ready) acts.push(["Deploy here…", () => void folderDialog(S.state.cwd, undefined, n), "lf deploy -s " + n]);
      if (!tenant) acts.push(["Check", () => setupFlow([n!]), "lf setup --check"], ["Set up…", () => setupWizard([n!]), "lf setup"]);
      if (ov?.tenants?.length) acts.push(["Open Tenants", open("tenants")]);
      acts.push(["Run a command…", () => runCommand(n!)]);
      if (ov) acts.push([folded ? "Unfold on the map" : "Fold on the map", () => fold(n!), "show only the server and its proxy"]);
      break;
    }
    case "proxy":
      rows.push(["Status", ov?.traefik], ["Container", ov?.proxy], ["Owner", isTenant(n) ? "the tenant" : ov?.adopted ? "yours (adopted)" : "landfall"]);
      if (ov?.tenants?.length)
        rows.push(["Passes through", `${ov.tenants.flatMap((t) => t.domains).length} domains to ${ov.tenants.length} tenants, still encrypted`]);
      if (ov?.dashboard.hosts.length) rows.push(["Dashboard", ov.dashboard.hosts.join(", ")]);
      acts.push(["Open Traefik", open("traefik")], ["Status", () => run(["traefik", "status", ...sv(n!)]), "lf traefik status"]);
      break;
    case "app":
      if (app) {
        rows.push(
          ["Kind", app.kind],
          ["Status", app.status || "not running"],
          ["Services", app.services.length],
          ["Domains", app.domains.join(", ") || "none: tunnel only"],
        );
        if (app.redirects.length) rows.push(["Redirects", app.redirects.join(", ")]);
        const m = app.meta;
        const live = m.releases.find((r) => r.id === m.current);
        rows.push(["Login", m.auth?.length ? `${m.auth.map((a) => a.split(":")[0]).join(", ")} (${m.form ? "login page" : "basic auth"})` : "public"]);
        const scaled = Object.entries(app.scale ?? {}).filter(([, v]) => v.replicas > 1 || v.weight !== undefined);
        if (scaled.length)
          rows.push([
            "Replicas",
            scaled
              .map(([svc, v]) => `${svc} ${v.running}/${v.replicas}${v.weight !== undefined ? ` · ${v.weight}% of ${v.split ?? "traffic"}` : ""}`)
              .join(", "),
          ]);
        if (live) rows.push(["Release", `${live.id}${live.by ? ` by ${live.by}` : ""}`]);
        if (live?.git)
          rows.push([
            "Commit",
            <span className={MONO}>
              {[live.git.tag ?? live.git.branch, live.git.commit.slice(0, 7) + (live.git.dirty ? " (dirty)" : "")].filter(Boolean).join(" @ ")}
              {live.git.source && live.git.source !== "local" ? ` · ${live.git.source}` : ""}
            </span>,
          ]);
        if (m.autodeploy) {
          const rule = m.autodeploy.rule.branch?.length ? `branch ${m.autodeploy.rule.branch.join(", ")}` : `tags ${m.autodeploy.rule.tag?.join(", ") ?? ""}`;
          rows.push(["Autodeploy", `${rule}, every ${m.autodeploy.every}`]);
        }
        if (live?.hooks && definedHooks(live.hooks.run).length) rows.push(["Hooks", definedHooks(live.hooks.run).join(", ")]);
        if (m.secrets?.length) rows.push(["Secrets", m.secrets.length]);
        if (app.meta.adopted) rows.push(["Adopted from", <span className={MONO}>{app.meta.adopted}</span>]);
        if (m.group?.servers.includes(n!)) rows.push(["Group", m.group.servers.join(", ")]);
        if (proj) rows.push(["Project", <span className={MONO}>{proj.path}</span>]);
        acts.push(["Open", open()]);
        if (m.group?.servers.includes(n!)) acts.push(["Open the group", () => goGroup(m.name), "lf apps info"]);
        if (proj) acts.push(["Redeploy", () => redeploy(proj.path, n!, app.meta.name, app.kind, proj.environment), "lf deploy"]);
        acts.push(
          ["Domains and settings…", () => appSettings(n!, app)],
          ["Logs", () => run(["logs", app.meta.name, ...sv(n!), "-f"]), "lf logs -f"],
          ["Restart", () => run(["restart", app.meta.name, ...sv(n!)]), "lf restart"],
        );
        if (app.domains[0]) acts.push([`Visit ${app.domains[0]}`, () => void window.open(`https://${app.domains[0]}`, "_blank", "noopener")]);
      }
      break;
    case "service":
      rows.push(["App", x.app], ["Status", x.sub], ["Container", <span className={MONO}>{app?.services.find((s) => s.service === x.ref)?.container}</span>]);
      acts.push(
        ["Logs", () => run(["logs", x.app!, x.ref!, ...sv(n!), "-f"]), "lf logs -f"],
        ["Restart", () => run(["restart", x.app!, x.ref!, ...sv(n!)]), "lf restart"],
        ["Open app", open()],
      );
      break;
    case "volume":
      rows.push(["App", x.app], ["Volume", <span className={MONO}>{x.ref}</span>]);
      acts.push(["Open app", open()], ["List volumes", () => run(["volume", "ls", x.app!, ...sv(n!)]), "lf volume ls"]);
      break;
    case "domain": {
      const d = S.dns[n!]?.data?.domains.find((y) => y.domain === x.ref);
      rows.push(
        ["Server", n],
        ["DNS", d ? (d.ok ? `points here (${d.ips.join(", ")})` : d.ips.length ? `points at ${d.ips.join(", ")}` : "no record") : "checking…"],
      );
      if (d) rows.push(["HTTPS", d.https.ok ? `${d.https.status} in ${d.https.ms} ms` : (d.https.error ?? `status ${d.https.status}`)]);
      if (d?.https.tls) rows.push(["Certificate", `${d.https.tls.valid ? "valid" : "not trusted"}, ${d.https.tls.days} days left`]);
      acts.push([`Visit ${x.ref}`, () => void window.open(`https://${x.ref}`, "_blank", "noopener")]);
      if (app) acts.push(["Domains and settings…", () => appSettings(n!, app)]);
      break;
    }
    case "external": {
      const e = ov?.others.find((y) => y.name === x.ref);
      rows.push(["Status", e?.status], ["Containers", e?.containers.join(", ")], ["Domains", e?.domains.join(", ") || "none"]);
      acts.push(["Open", open()]);
      break;
    }
    case "container": {
      // One container, or every container of a Compose project.
      const list = ov?.unrouted.filter((y) => y.container === x.ref || y.project === x.ref) ?? [];
      const c = list.length === 1 ? list[0] : undefined;
      if (c) {
        rows.push(["Image", <span className={MONO}>{c.image}</span>], ["Status", c.status], ["Ports", c.ports.join(", ") || "none"]);
        if (c.project) rows.push(["Compose project", c.project]);
      } else
        for (const y of list)
          rows.push([
            y.container,
            <span>
              <span className={MONO}>{y.image}</span> · {y.status}
              {y.ports.length ? ` · :${y.ports.join(", :")}` : ""}
            </span>,
          ]);
      acts.push(["Open tunnels", open("tunnels")]);
      break;
    }
    case "tenant": {
      const t = S.tenants[n!]?.data?.tenants.find((y) => y.user === x.ref);
      const domains = ov?.tenants?.find((y) => y.user === x.ref)?.domains ?? [];
      rows.push(["Domains", domains.join(", ") || "none"], ["Docker", t ? (t.running ? "running" : "stopped") : "…"]);
      if (t?.apps !== undefined) rows.push(["Apps", t.apps]);
      if (t?.containers !== undefined) rows.push(["Containers", t.containers]);
      if (t?.memory !== undefined) rows.push(["Memory", bytes(t.memory)]);
      rows.push(["Route", "the central Traefik passes its domains, still encrypted, to the tenant's own Traefik"]);
      acts.push(["Open Tenants", open("tenants")]);
      if (t && !t.running) acts.push(["Start its Docker", () => run(["tenant", "start", x.ref!, ...sv(n!)]), "lf tenant start"]);
      for (const d of domains.slice(0, 1)) acts.push([`Visit ${d}`, () => void window.open(`https://${d}`, "_blank", "noopener")]);
      break;
    }
    case "redirect": {
      const r = ov?.redirects.list.find((y) => y.host === x.ref);
      rows.push(["From", r?.host], ["To", r?.to], ["Kind", r?.permanent ? "permanent (308)" : "temporary (307)"]);
      acts.push(["Open Traefik", open("traefik")]);
      break;
    }
    case "project":
      rows.push(["Folder", <span className={MONO}>{x.ref}</span>], ["Server", x.server], ["App", x.app]);
      if (proj?.environment) rows.push(["Environment", proj.environment]);
      if (proj && app) acts.push(["Redeploy", () => redeploy(proj.path, proj.server, proj.name, proj.kind, proj.environment), "lf deploy"]);
      acts.push(["Deploy…", () => deployFrom(x.ref!), "review, then lf deploy"]);
      for (const s of registered())
        if (s.name !== x.server && S.overview[s.name]?.data?.ready) acts.push([`Deploy to ${s.name}…`, () => deployFrom(x.ref!, s.name)]);
      break;
  }
  const I = ICON[x.kind];
  return (
    <aside
      data-ui
      className="absolute right-3 top-14 bottom-3 w-[320px] max-w-[calc(100%-24px)] overflow-auto rounded-lg border border-line bg-panel shadow-lg"
    >
      <div className="flex items-start gap-2.5 px-4 pt-3.5 pb-3 border-b border-line">
        <span className={cx("grid place-items-center size-8 flex-none rounded-md bg-hover", TINT[x.kind] ?? "text-dim")}>
          <I className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-[14px] truncate flex items-center gap-1.5">
            {x.label}
            {x.kind !== "machine" && x.kind !== "project" && <Dot kind={x.health} className="m-0" />}
          </div>
          <div className="text-xs text-faint">
            {x.kind}
            {n && x.kind !== "server" ? ` on ${n}` : ""} · {links} {links === 1 ? "link" : "links"}
          </div>
        </div>
        <IconBtn icon={X} label="Close" on={close} />
      </div>
      <dl className="m-0 px-4 py-3 grid grid-cols-[96px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
        {rows
          .filter(([, v]) => v !== undefined && v !== "")
          .map(([k, v]) => [
            <dt key={`k${k}`} className="text-faint">
              {k}
            </dt>,
            <dd key={`v${k}`} className="m-0 wrap-anywhere">
              {v}
            </dd>,
          ])}
      </dl>
      {acts.length > 0 && (
        <div className="px-4 pb-4 grid gap-1.5">
          {acts.map(([label, on, hint], i) => (
            <Btn key={label} cls={cx(i === 0 ? "primary" : "", "justify-between w-full")} on={on} title={hint}>
              <span>{label}</span>
              {label.startsWith("Visit") && <ExternalLink className="inline-block size-3 ml-1 -mt-px align-middle" aria-hidden="true" />}
            </Btn>
          ))}
        </div>
      )}
      {x.kind === "project" && <div className="px-4 pb-4 text-xs text-faint">Or drag it onto a server's band to deploy it there.</div>}
    </aside>
  );
}
