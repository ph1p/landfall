// A group's load, traffic and autoscaling, read from each server: the same lf stats, lf traffic and lf autoscale a
// server's own tabs read, for the group's site only and summed over the servers.
import { useEffect, type ReactNode } from "react";
import { S, plural } from "../../lib/store";
import type { GroupSiteView, HostTraffic, Summary } from "../../lib/types";
import { fetchTab } from "../../lib/api";
import { mergeHosts, siteTraffic } from "../../../../core/traefik/traffic-merge";
import { ms } from "../../../../core/lib/format";
import { Actions, Badge, Btn, Card, CardHead, HIDE, MONO, NUM, Sub, Table, cx } from "../../ui/kit";
import { Zero, size } from "../shared";

/** Reads a tab's data on each server once; refresh reads it again. */
function useEach(t: "stats" | "traffic", servers: string[]) {
  const store = S[t];
  useEffect(() => servers.forEach((s) => store[s] || fetchTab(s, t)));
  return () => servers.forEach((s) => fetchTab(s, t));
}

/** A cell for a server that has not answered yet, or could not. */
const unread = (slot?: { loading?: boolean; error?: string }) =>
  slot?.error ? (
    <span className="text-bad" title={slot.error}>
      unreachable
    </span>
  ) : (
    <span className="faint">reading…</span>
  );

const pct = (v: number) => `${Math.round(v * 10) / 10}%`;

/** Each server's CPU and memory side by side, with the site's containers there and their sum. */
export function GroupLoadCard({ site, servers }: { site: string; servers: string[] }) {
  const refresh = useEach("stats", servers);
  let n = 0;
  let cpu = 0;
  let mem = 0;
  const rows = servers.map((s) => {
    const st = S.stats[s]?.data;
    if (!st) {
      return (
        <tr key={s}>
          <td>{s}</td>
          <td colSpan={5}>{unread(S.stats[s])}</td>
        </tr>
      );
    }
    const mine = st.containers.filter((c) => c.site === site);
    const c = mine.reduce((a, x) => a + x.cpu, 0);
    const m = mine.reduce((a, x) => a + x.mem, 0);
    n += mine.length;
    cpu += c;
    mem += m;
    const used = st.mem.total ? ((st.mem.total - st.mem.available) / st.mem.total) * 100 : 0;
    return (
      <tr key={s}>
        <td>
          <a href={`#/${encodeURIComponent(s)}/stats`}>{s}</a>
        </td>
        <td className={NUM}>{pct(st.cpu)}</td>
        <td className={cx(NUM, HIDE)}>{pct(used)}</td>
        <td className={NUM}>{mine.length || <Zero />}</td>
        <td className={NUM} title="percent of one core, as docker stats shows it">
          {pct(c)}
        </td>
        <td className={NUM}>{size(m)}</td>
      </tr>
    );
  });
  return (
    <Card>
      <CardHead>
        Load <Sub>lf stats on each server: the server, and {site}'s containers there</Sub>
        <Actions>
          <Btn cls="sm" on={refresh}>
            Refresh
          </Btn>
        </Actions>
      </CardHead>
      <Table cols={[["server"], ["server CPU", NUM], ["memory", cx(NUM, HIDE)], ["containers", NUM], [`${site} CPU`, NUM], [`${site} memory`, NUM]]}>
        {rows}
        <tr className="font-[550]">
          <td>all servers</td>
          <td />
          <td className={HIDE} />
          <td className={NUM}>{n}</td>
          <td className={NUM}>{pct(cpu)}</td>
          <td className={NUM}>{size(mem)}</td>
        </tr>
      </Table>
    </Card>
  );
}

/** A row of the traffic card; `missing` stands in for the numbers while the server is not read. */
function TrafficRow({ label, x, missing }: { label: ReactNode; x: Summary | null; missing?: ReactNode }) {
  return (
    <tr>
      <td>{label}</td>
      {missing ? (
        <td colSpan={5}>{missing}</td>
      ) : x ? (
        <>
          <td className={NUM}>{x.requests.toLocaleString()}</td>
          <td className={NUM}>{x.classes["4xx"] ? <Badge kind="warn">{x.classes["4xx"].toLocaleString()}</Badge> : <Zero />}</td>
          <td className={NUM}>{x.classes["5xx"] ? <Badge kind="bad">{x.classes["5xx"].toLocaleString()}</Badge> : <Zero />}</td>
          <td className={cx(NUM, HIDE)}>{ms(x.p95)}</td>
          <td className={cx(NUM, HIDE)}>{size(x.bytes)}</td>
        </>
      ) : (
        <td colSpan={5} className="faint">
          no requests
        </td>
      )}
    </tr>
  );
}

/**
 * The site's requests on each server and summed (the latency histograms merged, so the sum's p95 is right too).
 * With an edge, its row is what visitors sent: the edge's access log, for the site's domains.
 */
export function GroupTrafficCard({ v, servers }: { v: GroupSiteView; servers: string[] }) {
  const edge = v.edge?.view ? v.edge.server : undefined;
  const all = edge ? [edge, ...servers] : servers;
  const refresh = useEach("traffic", all);
  const hosts: HostTraffic[] = [];
  const rows = servers.map((s) => {
    const t = S.traffic[s]?.data;
    if (!t) return <TrafficRow key={s} label={s} x={null} missing={unread(S.traffic[s])} />;
    hosts.push(...t.hosts.filter((h) => h.site === v.site || h.host === v.site));
    return <TrafficRow key={s} label={<a href={`#/${encodeURIComponent(s)}/traffic`}>{s}</a>} x={siteTraffic(t, v.site)} />;
  });
  const et = edge && S.traffic[edge]?.data;
  const names = v.edge?.view?.hosts ?? v.domains;
  const front = et ? et.hosts.filter((h) => names.includes(h.host)) : [];
  return (
    <Card>
      <CardHead>
        Traffic{" "}
        <Sub>
          lf traffic {v.site} on each server, the last {S.since}
        </Sub>
        <Actions>
          <Btn cls="sm" on={refresh}>
            Refresh
          </Btn>
        </Actions>
      </CardHead>
      <Table cols={[["server"], ["requests", NUM], ["4xx", NUM], ["5xx", NUM], ["p95", cx(NUM, HIDE)], ["sent", cx(NUM, HIDE)]]}>
        {edge && (
          <TrafficRow
            label={
              <>
                <a href={`#/${encodeURIComponent(edge)}/traffic`}>{edge}</a> <Badge title="What visitors sent: the edge's access log">edge</Badge>
              </>
            }
            x={front.length ? mergeHosts(front, []) : null}
            missing={!et && unread(S.traffic[edge])}
          />
        )}
        {rows}
        <TrafficRow label={<b>all servers</b>} x={hosts.length ? mergeHosts(hosts, []) : null} />
      </Table>
    </Card>
  );
}

/** lf autoscale's rules and each server's containers now: every server scales on its own, so the group runs the sum. */
export function GroupAutoscaleCard({ v }: { v: GroupSiteView }) {
  const on = v.servers.filter((s) => !s.outside);
  const services = [...new Set(on.flatMap((s) => Object.keys(s.autoscale ?? {})))];
  if (!services.length) return null;
  return (
    <Card>
      <CardHead>
        Autoscale <Sub>lf autoscale -s {on.map((s) => s.server).join(",")}: each server scales its own containers</Sub>
      </CardHead>
      <Table cols={[["service"], ["range"], ["CPU target", cx(NUM, HIDE)], ...on.map((s): [string, string] => [s.server, NUM]), ["total", NUM]]}>
        {services.map((svc) => {
          const rules = on.map((s) => s.autoscale?.[svc]);
          const r = rules.find(Boolean)!;
          const same = rules.every((x) => x && x.min === r.min && x.max === r.max && x.cpu === r.cpu);
          const counts = on.map((s) => (s.reachable ? (s.replicas[svc] ?? 0) : undefined));
          return (
            <tr key={svc}>
              <td className={MONO}>{svc}</td>
              <td>
                {r.min}–{r.max}{" "}
                {!same && (
                  <Badge kind="warn" title="Not every server has the same rule: lf autoscale -s a,b sets it on all of them">
                    differs
                  </Badge>
                )}
              </td>
              <td className={cx(NUM, HIDE)}>{r.cpu}%</td>
              {counts.map((n, i) => (
                <td key={on[i].server} className={NUM} title={rules[i] ? `${rules[i].min}–${rules[i].max} at ${rules[i].cpu}% CPU` : "no rule here"}>
                  {n ?? <span className="faint">?</span>}
                </td>
              ))}
              <td className={cx(NUM, "font-[550]")} title={`${plural(on.length, "server")} together`}>
                {counts.reduce<number>((a, n) => a + (n ?? 0), 0)}
              </td>
            </tr>
          );
        })}
      </Table>
    </Card>
  );
}
