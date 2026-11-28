import { useEffect } from "react";
import { S, ago, plural } from "../../lib/store";
import type { Run } from "../../lib/types";
import { ensure, fetchInto } from "../../lib/api";
import { ifOk, run } from "../../lib/jobs";
import { confirmDlg } from "../../ui/dialog";
import { Actions, Badge, Btn, Card, CardHead, MONO, Sub, Table } from "../../ui/kit";

/** A run that went to several servers of the group: the same run id in each server's journal. */
interface GroupRun {
  id: string;
  cmd: string;
  time: string;
  on: { server: string; n: number; pending: number }[];
}

/** The runs that share an id across the servers' journals, newest first. */
export function groupRuns(journals: Record<string, Run[]>, limit = 10): GroupRun[] {
  const byId = new Map<string, GroupRun>();
  for (const [server, runs] of Object.entries(journals))
    for (const r of runs) {
      const g = byId.get(r.id) ?? { id: r.id, cmd: r.cmd, time: r.time, on: [] };
      g.on.push({ server, n: r.n, pending: r.pending });
      byId.set(r.id, g);
    }
  return [...byId.values()]
    .filter((g) => g.on.length > 1)
    .sort((a, b) => b.time.localeCompare(a.time))
    .slice(0, limit);
}

/** The group's runs (lf history -s a,b): each with the servers it went to, and lf undo <run id> for all of them. */
export function GroupRunsCard({ servers }: { servers: string[] }) {
  useEffect(() => servers.forEach((s) => ensure("history", s, "/history")));
  const journals = Object.fromEntries(servers.flatMap((s) => (S.history[s]?.data ? [[s, S.history[s].data]] : [])));
  const runs = groupRuns(journals);
  const missing = servers.filter((s) => !journals[s]);
  const reload = () => servers.forEach((s) => fetchInto("history", s, "/history"));
  const undo = (r: GroupRun) => {
    const on = r.on.map((x) => x.server);
    const argv = ["undo", r.id, "-s", on.join(","), "-y"];
    confirmDlg({
      title: `Undo ${r.cmd} on ${on.join(", ")}?`,
      text: `Reverts run ${r.id} on every server it went to, ${on[0]} last. A server that fails stops it; run it again.`,
      extra: <code className="block mono text-sm px-3 py-2 rounded-md bg-hover wrap-anywhere">lf {argv.join(" ")}</code>,
      ok: "Undo",
      danger: true,
      onOk: () => run(argv, { server: on.join(","), after: ifOk(reload) }),
    });
  };
  return (
    <Card>
      <CardHead>
        Group runs <Sub>lf history -s {servers.join(",")}: runs that went to several servers</Sub>
        <Actions>
          <Btn cls="sm" on={reload}>
            Refresh
          </Btn>
        </Actions>
      </CardHead>
      {runs.length ? (
        <Table cols={[["when"], ["command"], ["servers"], [""]]}>
          {runs.map((r) => {
            const open = r.on.reduce((a, x) => a + x.pending, 0);
            return (
              <tr key={r.id}>
                <td className="dim">{ago(r.time)}</td>
                <td className={MONO} title={r.id}>
                  {r.cmd || "?"}
                </td>
                <td>
                  {r.on.map((x) => (
                    <a key={x.server} href={`#/${encodeURIComponent(x.server)}/history`} className="mr-1">
                      <Badge title={`#${x.n} in ${x.server}'s journal`}>
                        {x.server} #{x.n}
                      </Badge>
                    </a>
                  ))}
                </td>
                <td>
                  {open ? (
                    <Btn cls="sm" on={() => undo(r)}>
                      Undo {plural(open, "change")}
                    </Btn>
                  ) : (
                    <span className="faint">nothing to undo</span>
                  )}
                </td>
              </tr>
            );
          })}
        </Table>
      ) : (
        <p className="dim px-4.5 py-3.5 m-0">
          {missing.length === servers.length ? "Reading the journals…" : "No run went to several servers yet."}
          {missing.length > 0 && missing.length < servers.length && ` Still reading ${missing.join(", ")}.`}
        </p>
      )}
    </Card>
  );
}
