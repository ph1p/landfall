// A group: one site on several servers (.landfall.json's servers), read as one. Deploy runs lf deploy in the project's
// folder, which goes to every server; Sync and Restart run lf sync and lf restart with -s <servers>. Each server's own
// page asks whether a change goes to every server or to that one only (where.ts).
import { useEffect, type ReactNode } from "react";
import { S, tilde, useStore } from "../../lib/store";
import type { GroupSiteView } from "../../lib/types";
import { go, groupHref, loadGroup } from "../../lib/api";
import { ifOk, run } from "../../lib/jobs";
import { confirmDlg, dialog } from "../../ui/dialog";
import { knownGroups } from "./where";
import { MenuBtn } from "../../ui/menu";
import { DEPLOY_HOOKS } from "../../../../core/site/hook-names";
import { hookChoice } from "../hooks";
import { GroupRunsCard } from "./runs";
import { GroupAutoscaleCard, GroupLoadCard, GroupTrafficCard } from "./load";
import { Actions, Badge, Btn, Card, CardHead, Dot, Empty, MONO, NUM, Note, Sub, Table, cx, pending } from "../../ui/kit";
import { Layers } from "lucide-react";
import { upstreamsByIp } from "../../../../core/traefik/traffic-merge";

const DOCS = "https://ph1p.github.io/landfall/multi-server";

/** A group's health as a dot: ok green, drift yellow, down red; grey while unknown. */
export const HEALTH_DOT: Record<GroupSiteView["health"], string> = { ok: "up", drift: "warn", down: "down" };
const HEALTH_WORD: Record<GroupSiteView["health"], string> = {
  ok: "every server runs the same release",
  drift: "the servers differ",
  down: "a server is unreachable or the site is not running there",
};

const TLS_WORD: Record<GroupSiteView["tls"], string> = {
  http: "Every server asks Let's Encrypt for its own certificate over port 80: only the one DNS points at gets it. Use lf traefik dns on each server.",
  dns: "Every server gets its certificates by DNS challenge (lf traefik dns).",
  lb: "A load balancer in front ends TLS (lf traefik behind).",
  edge: "An edge server ends TLS.",
};

/** lf deploy to every server of the group, from the project's folder, after saying exactly what runs. */
function deployGroup(g: { site: string; servers: string[]; path: string }) {
  const argv = ["deploy", "-y", "-s", g.servers.join(",")];
  const det = S.det[g.path];
  const choice = hookChoice(det ? det.hooks?.run : undefined, DEPLOY_HOOKS, "deploy");
  dialog({
    title: `Deploy ${g.site} to ${g.servers.length} servers?`,
    text: `Uploads ${tilde(g.path)} to ${g.servers.join(", ")}, builds once and switches one server at a time, ${g.servers[0]} first. If one fails, the others go back to the release they ran. lf undo <run id> reverts the whole deploy.`,
    extra: (
      <code className="block mono text-sm px-3 py-2 rounded-md bg-hover wrap-anywhere">
        cd {tilde(g.path)} && lf {argv.join(" ")}
      </code>
    ),
    fields: choice.fields,
    ok: "Deploy",
    onOk: (v) => run([...argv, ...choice.skip(v)], { server: g.servers.join(","), cwd: g.path, after: ifOk(() => loadGroup(g.site, true)) }),
  });
}

/** Confirms, then runs an lf command on every server of the group and reads the group again. */
function confirmGroupRun(g: { site: string; servers: string[] }, argv: string[], title: string, text: string, ok: string) {
  confirmDlg({
    title,
    text,
    extra: <code className="block mono text-sm px-3 py-2 rounded-md bg-hover wrap-anywhere">lf {argv.join(" ")}</code>,
    ok,
    onOk: () => run(argv, { server: g.servers.join(","), after: ifOk(() => loadGroup(g.site, true)) }),
  });
}

/** Drift lf sync fixes: not a server outside the group, not the edge (lf edge add). */
const syncs = (d: GroupSiteView["drift"][number]) => d.kind !== "outside" && d.kind !== "edge";

/** lf sync: the others get the primary's release, .env, scale and rules. */
function syncGroup(g: { site: string; servers: string[] }, v: GroupSiteView) {
  const others = [...new Set(v.drift.filter(syncs).map((d) => d.server))].join(", ") || "The other servers";
  confirmGroupRun(
    g,
    ["sync", "-y", "-s", g.servers.join(","), g.site],
    `Bring ${g.site} in line with ${g.servers[0]}?`,
    `${others} get what ${g.servers[0]} runs: its release, .env, scale, weights and autoscale rules. lf undo <run id> reverts it.`,
    "Sync",
  );
}

/** lf restart on each server, one after the other. */
function restartGroup(g: { site: string; servers: string[] }) {
  confirmGroupRun(
    g,
    ["restart", "-y", "-s", g.servers.join(","), g.site],
    `Restart ${g.site} on ${g.servers.length} servers?`,
    `Restarts its services on ${g.servers.join(", ")}, one server after the other.`,
    "Restart",
  );
}

/** lf rollback on each server: back to the release before the one it runs. */
function rollbackGroup(g: { site: string; servers: string[] }) {
  confirmGroupRun(
    g,
    ["rollback", "-y", "-s", g.servers.join(","), g.site],
    `Roll ${g.site} back on ${g.servers.length} servers?`,
    `Each of ${g.servers.join(", ")} goes back to the release before the one it runs. If one fails, the others go back to what they ran. lf undo <run id> reverts it.`,
    "Roll back",
  );
}

/** lf stop or lf start on each server. */
function stopStartGroup(g: { site: string; servers: string[] }, cmd: "stop" | "start") {
  const stop = cmd === "stop";
  confirmGroupRun(
    g,
    [cmd, "-y", "-s", g.servers.join(","), g.site],
    `${stop ? "Stop" : "Start"} ${g.site} on ${g.servers.length} servers?`,
    stop
      ? `Its services stop on ${g.servers.join(", ")}: the site stops answering until you start it again.`
      : `Starts its services on ${g.servers.join(", ")}.`,
    stop ? "Stop it" : "Start",
  );
}

type EdgeServer = NonNullable<NonNullable<GroupSiteView["edge"]>["view"]>["servers"][number];
const serves = (m: EdgeServer) => !m.off && !m.drain;

/** lf edge on the edge server: turns a server of the group on or off there, or weighs it. */
function edgeRun(site: string, edge: string, change: string, title: string, text: string, ok: string, force = false) {
  const argv = ["edge", site, change, "--edge", edge, ...(force ? ["--force"] : [])];
  confirmDlg({
    title,
    text,
    extra: <code className="block mono text-sm px-3 py-2 rounded-md bg-hover wrap-anywhere">lf {argv.join(" ")}</code>,
    ok,
    onOk: () => run(argv, { server: edge, after: ifOk(() => loadGroup(site, true)) }),
  });
}

function edgeOff(site: string, edge: string, m: EdgeServer, servers: EdgeServer[]) {
  const last = !servers.some((o) => o !== m && serves(o));
  edgeRun(
    site,
    edge,
    `${m.name}=off`,
    `Take ${m.name} out of the edge?`,
    last
      ? `${m.name} is the last server ${edge} sends ${site} to: the site answers 503 to everyone until one is on again. lf undo puts it back.`
      : `${edge} stops sending requests for ${site} to ${m.name}. The site keeps running there. lf undo puts it back.`,
    last ? "Turn off anyway" : "Turn off",
    last,
  );
}

function edgeWeight(site: string, edge: string, m: EdgeServer) {
  dialog({
    title: `Weight of ${m.name}`,
    text: `${edge} sends each server requests in proportion to its weight: a server with 2 gets twice those of a server with 1.`,
    fields: [
      {
        name: "weight",
        label: "Weight",
        type: "number",
        value: String(m.weight),
        check: (w) => (!/^\d+$/.test(w) || !Number(w) || Number(w) > 1000) && "A whole number from 1 to 1000",
      },
    ],
    ok: "Save",
    onOk: (v) => {
      const w = v.weight.trim();
      if (w !== String(m.weight)) run(["edge", site, `${m.name}=${w}`, "--edge", edge], { server: edge, after: ifOk(() => loadGroup(site, true)) });
    },
  });
}

/** The edge in front of the group: which servers it sends requests to, their weights and health. */
function EdgeCard({ site, edge }: { site: string; edge: NonNullable<GroupSiteView["edge"]> }) {
  const v = edge.view;
  // Which server answered, from the edge's access log (the Traffic card below loads it).
  const t = S.traffic[edge.server]?.data;
  const answered = t && v ? upstreamsByIp(t.hosts.filter((h) => v.hosts.includes(h.host))) : undefined;
  const perMin = (n: number) => {
    const r = n / (t!.since / 60);
    return r && r < 10 ? r.toFixed(1) : String(Math.round(r));
  };
  return (
    <Card>
      <CardHead>
        Edge{" "}
        <Sub>
          {edge.server} holds the domains and sends each request to a server{v?.healthcheck ? `, checked at ${v.healthcheck}` : ""}
        </Sub>
      </CardHead>
      {!v ? (
        <div className="px-4.5 py-3.5 text-md text-bad">{edge.error}</div>
      ) : (
        <Table cols={[["server"], ["address"], ["weight", NUM], ["req/min", NUM], ["4xx", NUM], ["5xx", NUM], ["state"], ["health"], [""]]}>
          {v.servers.map((m) => {
            const a = answered && (answered.get(m.ip) ?? { count: 0, "4xx": 0, "5xx": 0 });
            // – while the edge's traffic loads; a zero is faint, an error count coloured.
            const cell = (n: number | undefined, hot = "", show: (n: number) => string = String) => (
              <td
                className={cx(MONO, NUM, n ? hot : "faint")}
                title={
                  a ? `Average over the last ${S.since}, from ${edge.server}'s access log` : (S.traffic[edge.server]?.error ?? "Loading the edge's traffic")
                }
              >
                {n === undefined ? "–" : show(n)}
              </td>
            );
            return (
              <tr key={m.name}>
                <td className="font-[550]">{m.name}</td>
                <td className={MONO}>{m.ip}</td>
                <td className={cx(MONO, NUM)}>{m.weight}</td>
                {cell(a?.count, "", perMin)}
                {cell(a?.["4xx"], "text-warn")}
                {cell(a?.["5xx"], "text-bad")}
                <td className={cx(m.off ? "faint" : "dim")}>{m.off ? "off" : m.drain ? "draining" : "on"}</td>
                <td title={v.healthcheck ? undefined : "No x-landfall.healthcheck: the edge does not check the servers"}>
                  {m.healthy === undefined ? (
                    <span className="faint">?</span>
                  ) : m.healthy ? (
                    <span className="text-ok">up</span>
                  ) : (
                    <span className="text-bad">down</span>
                  )}
                </td>
                <td className="text-right whitespace-nowrap">
                  {m.off ? (
                    <Btn
                      cls="sm"
                      on={() =>
                        edgeRun(
                          site,
                          edge.server,
                          `${m.name}=on`,
                          `Put ${m.name} back in the edge?`,
                          `${edge.server} sends requests for ${site} to ${m.name} again.`,
                          "Turn on",
                        )
                      }
                    >
                      On
                    </Btn>
                  ) : (
                    <Btn
                      cls="sm"
                      on={() => edgeOff(site, edge.server, m, v.servers)}
                      title={`Stop sending requests to ${m.name} (lf edge ${site} ${m.name}=off)`}
                    >
                      Off
                    </Btn>
                  )}{" "}
                  <Btn cls="sm" on={() => edgeWeight(site, edge.server, m)} title={`lf edge ${site} ${m.name}=<weight>`}>
                    Weight
                  </Btn>
                </td>
              </tr>
            );
          })}
        </Table>
      )}
    </Card>
  );
}

/** Server n's site as part of a group: a link to the group view, or nothing when it is not one. */
export function GroupLink({ n, site, children = "whole group" }: { n: string; site: string; children?: ReactNode }) {
  const g = knownGroups().find((x) => x.site === site && x.servers.includes(n));
  return g ? (
    <a href={groupHref(site)} title={`${site} on ${g.servers.join(", ")}: every server side by side`}>
      {children}
    </a>
  ) : null;
}

/** The sidebar's Groups: a row per group with its health, each read once when the sidebar shows. */
export function GroupsNav({ row, on }: { row: string; on: string }) {
  const groups = knownGroups();
  const sites = groups.map((g) => g.site).join(" ");
  useEffect(() => {
    for (const site of sites.split(" ").filter(Boolean)) loadGroup(site);
  }, [sites]);
  if (!groups.length) return null;
  return (
    <div>
      <h3 className="mt-3.5 mx-2.5 mb-1 text-xs text-faint font-medium flex justify-between">
        <span>Groups</span>
        <span>{groups.length}</span>
      </h3>
      {groups.map((g) => {
        const v = S.groups[g.site]?.data;
        const sel = S.group === g.site;
        return (
          <a
            key={g.site}
            href={groupHref(g.site)}
            className={cx(row, "no-underline text-fg", sel && on)}
            aria-current={sel ? "page" : undefined}
            title={`${g.site} on ${g.servers.join(", ")}${v ? `: ${HEALTH_WORD[v.health]}` : ""}`}
          >
            <Dot kind={v ? HEALTH_DOT[v.health] : ""} className="m-0" />
            <div className="col-start-2 font-[550] truncate">
              {g.site} <span className="text-faint font-normal">· {g.servers.length} servers</span>
            </div>
          </a>
        );
      })}
    </div>
  );
}

export function GroupView({ site }: { site: string }) {
  useStore();
  const g = knownGroups().find((x) => x.site === site);
  const st = S.groups[site];
  const v = st?.data;
  const head = (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 mb-4">
      <h1 className="m-0 text-[20px] font-semibold tracking-[-.01em] inline-flex items-center gap-2">
        <Layers className="size-4.5 text-faint" aria-hidden="true" />
        {site}
      </h1>
      {g && <span className="dim text-sm">on {g.servers.join(", ")}</span>}
      {v && (
        <span className="text-sm inline-flex items-center gap-1.5">
          <Dot kind={HEALTH_DOT[v.health]} className="m-0" />
          {HEALTH_WORD[v.health]}
        </span>
      )}
      <Actions>
        {g && (
          <Btn cls="sm primary" on={() => deployGroup(g)} title={`Deploy to every server of the group (lf deploy -s ${g.servers.join(",")})`}>
            Deploy
          </Btn>
        )}
        {g && v && v.drift.some(syncs) && (
          <Btn cls="sm" on={() => syncGroup(g, v)} title={`Copy what ${g.servers[0]} runs to the others (lf sync ${site})`}>
            Sync
          </Btn>
        )}
        {g && (
          <Btn cls="sm" on={() => restartGroup(g)} title={`Restart the site on every server (lf restart -s ${g.servers.join(",")} ${site})`}>
            Restart
          </Btn>
        )}
        {g && (
          <MenuBtn
            title={`More for ${site} on every server`}
            cls="sm"
            items={[
              { label: "Logs", hint: "lf logs -f", run: () => run(["logs", site, "-s", g.servers.join(","), "-f"], { server: g.servers.join(",") }) },
              "-",
              { label: "Roll back…", hint: "lf rollback", run: () => rollbackGroup(g) },
              { label: "Stop…", hint: "lf stop", run: () => stopStartGroup(g, "stop") },
              { label: "Start…", hint: "lf start", run: () => stopStartGroup(g, "start") },
            ]}
          />
        )}
        <Btn cls="sm" on={() => loadGroup(site, true)} disabled={st?.loading} title={`Read every server again (lf sites info ${site} --json)`}>
          Refresh
        </Btn>
        <Btn
          cls="sm"
          on={() => run(["check", "-s", (g?.servers ?? []).join(","), site])}
          title="Ask each server for the site's domains directly (lf check -s a,b)"
        >
          Check each server
        </Btn>
      </Actions>
    </div>
  );
  if (!g)
    return (
      <Card>
        <Empty title={`No group named ${site}`}>
          <p>No .landfall.json in this folder or among the deployed projects lists servers for it.</p>
          <p>
            <Btn on={() => go(null)}>All servers</Btn>
          </p>
        </Empty>
      </Card>
    );
  const wait = pending(st, `Reading ${site} on ${g.servers.join(", ")}…`, () => loadGroup(site, true));
  if (wait || !v)
    return (
      <>
        {head}
        {wait}
      </>
    );
  return (
    <>
      {head}
      {v.drift.length > 0 && (
        <Note kind="warn">
          <b>The servers differ.</b> <b>Sync</b> copies what the primary runs to the others; <b>Deploy</b> brings them all to your folder's code.
          <ul className="mt-1.5 mb-0 pl-4.5">
            {v.drift.map((d, i) => (
              <li key={i}>
                <b>{d.server}</b>: {d.detail}
              </li>
            ))}
          </ul>
        </Note>
      )}
      <Card>
        <CardHead>
          Servers <Sub>the first one is the primary: hooks that run once run there</Sub>
        </CardHead>
        <Table cols={[["server"], ["release"], ["state"], ["replicas"], [""]]}>
          {v.servers.map((s) => (
            <tr key={s.server}>
              <td>
                <a href={`#/${encodeURIComponent(s.server)}/sites`} className="font-[550]">
                  {s.server}
                </a>{" "}
                {s.server === v.primary && <Badge title="Compared with the others; hooks that run once run here">primary</Badge>}
                {s.outside && <Badge title={`Not a server of the group, but ${site} still runs there and serves its domains`}>outside group</Badge>}
                {s.pinned.length > 0 && (
                  <Badge title="Pinned services (x-landfall.server) run on this server only, with their volumes">pinned: {s.pinned.join(", ")}</Badge>
                )}
              </td>
              <td className={MONO}>{s.release ?? <span className="faint">none</span>}</td>
              <td className={cx(!s.reachable || s.state === "missing" ? "text-bad" : "dim")} title={s.error}>
                {s.reachable ? s.state.toLowerCase() : `unreachable: ${s.error}`}
              </td>
              <td className={MONO}>
                {Object.entries(s.replicas)
                  .map(([svc, n]) => `${svc}=${n}`)
                  .join(" ") || <span className="faint">-</span>}
              </td>
              <td>
                <a
                  href={`#/${encodeURIComponent(s.server)}/history`}
                  title={`What landfall changed on ${s.server}: a group deploy has the same run id on each server`}
                >
                  history
                </a>
              </td>
            </tr>
          ))}
        </Table>
      </Card>
      {v.edge && <EdgeCard site={site} edge={v.edge} />}
      <GroupAutoscaleCard v={v} />
      <GroupLoadCard site={site} servers={g.servers} />
      <GroupTrafficCard v={v} servers={g.servers} />
      <GroupRunsCard servers={g.servers} />
      <Card>
        <CardHead>Domains</CardHead>
        <div className="px-4.5 py-3.5 text-md">
          {v.domains.length ? v.domains.join(" · ") : <span className="faint">none</span>}
          <p className="dim text-sm mt-2 mb-0">
            {TLS_WORD[v.tls]}{" "}
            {v.edge?.view
              ? `Point their DNS at ${v.edge.server}: it decides which server a visitor reaches.`
              : `Your DNS or load balancer decides which server a visitor reaches. Or put one server in front of them all: lf edge add <edge> ${site}.`}{" "}
            <a href={DOCS} target="_blank" rel="noreferrer">
              How groups work
            </a>
          </p>
        </div>
      </Card>
    </>
  );
}
