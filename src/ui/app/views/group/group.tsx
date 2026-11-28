// A group: one site on several servers (.landfall.json's servers), read as one. Deploy runs lf deploy in the project's
// folder, which goes to every server; Sync and Restart run lf sync and lf restart with -s <servers>. Each server's own
// page changes one server only.
import { useEffect } from "react";
import { S, tilde, useStore } from "../../lib/store";
import type { GroupSiteView } from "../../lib/types";
import { go, loadGroup } from "../../lib/api";
import { ifOk, run } from "../../lib/jobs";
import { confirmDlg, dialog } from "../../ui/dialog";
import { DEPLOY_HOOKS } from "../../../../core/site/hook-names";
import { hookChoice } from "../hooks";
import { Actions, Badge, Btn, Card, CardHead, Dot, Empty, MONO, Note, Sub, Table, cx, pending } from "../../ui/kit";
import { Layers } from "lucide-react";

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

/** lf sync: the others get the primary's release, .env, scale and rules. */
function syncGroup(g: { site: string; servers: string[] }, v: GroupSiteView) {
  const others = [...new Set(v.drift.filter((d) => d.kind !== "outside").map((d) => d.server))].join(", ") || "The other servers";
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

/** The groups landfall knows: from this folder's and the remembered projects' .landfall.json. */
export const knownGroups = () => S.state.groups ?? [];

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
            href={`#group/${encodeURIComponent(g.site)}`}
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
        {g && v && v.drift.some((d) => d.kind !== "outside") && (
          <Btn cls="sm" on={() => syncGroup(g, v)} title={`Copy what ${g.servers[0]} runs to the others (lf sync ${site})`}>
            Sync
          </Btn>
        )}
        {g && (
          <Btn cls="sm" on={() => restartGroup(g)} title={`Restart the site on every server (lf restart -s ${g.servers.join(",")} ${site})`}>
            Restart
          </Btn>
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
      <Card>
        <CardHead>Domains</CardHead>
        <div className="px-4.5 py-3.5 text-md">
          {v.domains.length ? v.domains.join(" · ") : <span className="faint">none</span>}
          <p className="dim text-sm mt-2 mb-0">
            {TLS_WORD[v.tls]} Your DNS or load balancer decides which server a visitor reaches.{" "}
            <a href={DOCS} target="_blank" rel="noreferrer">
              How groups work
            </a>
          </p>
        </div>
      </Card>
    </>
  );
}
