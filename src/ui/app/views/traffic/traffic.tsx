import { useEffect, type ReactNode } from "react";
import { svText, S, plural, render, sv } from "../../lib/store";
import { ACCESS_LOG_HINT, accessLogIssue, logLimitText, siteTraffic } from "../../../../core/traefik/traffic-merge";
import { ms } from "../../../../core/lib/format";
import type { Summary } from "../../lib/types";
import { ensure, load } from "../../lib/api";
import { run } from "../../lib/jobs";
import { confirmDlg } from "../../ui/dialog";
import { Actions, Badge, Body, Btn, Card, CardHead, Empty, Note, Spin, Sub, pending, cx, NUM, HIDE, Table } from "../../ui/kit";
import { TrafficCells, size } from "../shared";
import { Meter, Meters } from "../stats";
import { GroupLink } from "../group/group";
import { TrafficChart, count } from "./chart";
import { AccessLogMenu, AccessLogNote } from "./access-log";
import { CertsCard, ErrorCell } from "./cards";

// ---- traffic ---------------------------------------------------------------

const TRAFFIC_SPANS = [
  ["1h", "Last hour"],
  ["24h", "24 hours"],
  ["7d", "7 days"],
] as const;

/** A card with a table, or nothing when there are no rows. */
function List({ title, cols, rows }: { title: string; cols: [string, string?][]; rows: ReactNode[] }) {
  if (!rows.length) return null;
  return (
    <Card>
      <CardHead>{title}</CardHead>
      <Table cols={cols}>{rows}</Table>
    </Card>
  );
}

/** Traefik's access log: requests, errors, response times, by site and path. */
export function TrafficView({ n }: { n: string }) {
  useEffect(() => ensure("certs", n, "/certs"));
  const st = S.traffic[n];
  let spans = (
    <Actions className="m-0 mb-3.5">
      {TRAFFIC_SPANS.map(([v, l]) => (
        <Btn key={v} cls={`sm${S.since === v ? " primary" : ""}`} title={`lf traffic --since ${v}`} on={() => ((S.since = v), load(n, "traffic", true))}>
          {l}
        </Btn>
      ))}
      {st?.data?.proxy && (
        <span className="ml-auto">
          <AccessLogMenu n={n} t={st.data} />
        </span>
      )}
    </Actions>
  );
  const tenants = S.overview[n]?.data?.tenants;
  if (tenants?.length)
    spans = (
      <>
        {spans}
        <Note className="mb-3.5">
          Requests to tenants' domains ({tenants.flatMap((x) => x.domains).join(", ")}) pass through Traefik encrypted and are not in this log. Each tenant sees
          them in its own.
        </Note>
      </>
    );
  const wait = pending(st, "reading Traefik's access log…");
  if (wait)
    return (
      <>
        {spans}
        {wait}
      </>
    );
  const t = st!.data!;
  if (!t.proxy) return <Note>No Traefik on {n}: nothing to count. Set up the server to install it.</Note>;
  // A log landfall cannot read: why, and the fix, instead of an empty span.
  const logNote = <AccessLogNote n={n} t={t} />;
  if (t.format !== "json" && accessLogIssue(t))
    return (
      <>
        {logNote}
        <CertsCard n={n} />
      </>
    );
  if (t.format === "none")
    return (
      <>
        {spans}
        <Card>
          <Empty title="No requests in this span">
            <p className="dim">
              Traefik's access log has nothing from the last {S.since}.
              {t.own && t.accessLog === "unknown" && <> If your Traefik has no access log, {ACCESS_LOG_HINT}.</>}
            </p>
          </Empty>
        </Card>
        <CertsCard n={n} />
      </>
    );
  // One site alone, from the hosts already read: the same numbers as lf traffic <site>.
  const focus = S.focus[n];
  const show = (site?: string) => ((S.focus[n] = site), render());
  const back = focus && (
    <Btn cls="sm" title="every site again" on={() => show()}>
      ← All sites
    </Btn>
  );
  const T = focus ? siteTraffic(t, focus) : t.total;
  // f2bWeb is never set for a tenant login: the jails watch the admin's Traefik.
  const ban = t.f2bWeb;
  const cmd = `lf traffic${focus ? ` ${focus}` : ""} --since ${S.since}${svText(n)}`;
  if (!T)
    return (
      <>
        {spans}
        <Card>
          <Empty title={`No requests for ${focus} in this span`}>
            <p className="dim">Traefik's access log has nothing for it from the last {S.since}.</p>
            {back}
          </Empty>
        </Card>
      </>
    );
  const errs = T.classes["4xx"] + T.classes["5xx"];
  const pct = (v: number) => (T.requests ? Math.round((v / T.requests) * 1000) / 10 : 0);
  const other = t.hosts.filter((h) => !h.site);
  const row = (key: string, label: ReactNode, x: Summary, site: string) => (
    <tr key={key} className="cursor-pointer hover:[&>td]:bg-hover" title={`lf traffic ${site}`} onClick={() => show(site)}>
      <td>{label}</td>
      <TrafficCells x={x} />
    </tr>
  );
  const reach =
    t.from && +new Date(t.from) - (Date.now() - t.since * 1000) > (t.bucket === "hour" ? 2 * 3_600_000 : 120_000)
      ? ` · the log reaches back to ${new Date(t.from).toLocaleString()}`
      : "";
  return (
    <>
      {focus ? (
        <div className="flex items-center gap-2.5 mb-3.5">
          {back}
          <b>{focus}</b>
          <span className="faint">{t.sites.find((x) => x.site === focus)?.hosts.join(" ") ?? ""}</span>
          <GroupLink n={n} site={focus} />
        </div>
      ) : null}
      {logNote}
      {spans}
      <Meters>
        <Meter label="Requests" p={null} value={count(T.requests)} sub={`${focus ? focus : plural(t.sites.length, "site")} · ${size(T.bytes)} sent`} />
        <Meter label="Server errors" p={null} value={count(T.classes["5xx"])} sub={`${pct(T.classes["5xx"])}% · 5xx: the site failed`} />
        <Meter label="Client errors" p={null} value={count(T.classes["4xx"])} sub={`${pct(T.classes["4xx"])}% · 4xx: not found, denied`} />
        <Meter
          label="Response time"
          p={null}
          value={ms(T.p50)}
          sub={`median · 95% within ${ms(T.p95)}`}
          hint="From Traefik receiving the request to the last byte sent"
        />
      </Meters>
      <Card>
        <CardHead>
          Requests per {t.bucket} {errs ? <Sub>{count(errs)} failed</Sub> : null}
        </CardHead>
        <Body>
          <TrafficChart series={T.series} bucket={t.bucket} />
        </Body>
      </Card>
      {!focus && (
        <Card>
          <CardHead>
            By site <Sub>click one for its paths, errors and clients</Sub>
          </CardHead>
          <Table
            head={
              <>
                <th>Site</th>
                <th className={NUM}>Requests</th>
                <th className={NUM}>4xx</th>
                <th className={NUM}>5xx</th>
                <th className={cx(NUM, HIDE)}>Median</th>
                <th className={cx(NUM, HIDE)}>95%</th>
                <th className={cx(NUM, HIDE)}>Sent</th>
              </>
            }
          >
            {t.sites.map((x) =>
              row(
                `s:${x.site}`,
                <>
                  <b>{x.site}</b>
                  <div className="faint">{x.hosts.join(" ")}</div>
                </>,
                x,
                x.site,
              ),
            )}
            {other.slice(0, 10).map((h) => row(`h:${h.host}`, <span className="mono dim">{h.host}</span>, h, h.host))}
          </Table>
          {other.length > 0 && (
            <Body className="faint pt-0">
              Hosts without a site: bots asking for the server's IP or old domains{other.length > 10 ? `, ${other.length - 10} more` : ""}.
            </Body>
          )}
        </Card>
      )}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(320px,1fr))] gap-x-4 gap-y-5 mt-5 [&>.card]:mt-0! [&+.card]:mt-5">
        <List
          title="Failing requests"
          cols={[["Status"], ["Path"], ["Requests", NUM]]}
          rows={T.errors.map((e, i) => (
            <tr key={i}>
              <td>
                <ErrorCell status={e.status} />
              </td>
              <td className="mono">{e.path}</td>
              <td className={NUM}>{count(e.count)}</td>
            </tr>
          ))}
        />
        <List
          title="Busiest paths"
          cols={[["Path"], ["Requests", NUM], ["Failed", NUM]]}
          rows={T.paths.map((p) => (
            <tr key={p.path}>
              <td className="mono">{p.path}</td>
              <td className={NUM}>{count(p.count)}</td>
              <td className={NUM}>{p.errors ? <Badge kind="warn">{count(p.errors)}</Badge> : null}</td>
            </tr>
          ))}
        />
      </div>
      <List
        title="Clients"
        cols={[["IP"], ["Requests", NUM], ["4xx", NUM], ...(ban ? [[""] as [string]] : [])]}
        rows={T.ips.map((i) => (
          <tr key={i.ip}>
            <td className="mono">{i.ip}</td>
            <td className={NUM}>{count(i.count)}</td>
            <td className={NUM}>{i.errors ? <Badge kind="warn">{count(i.errors)}</Badge> : null}</td>
            {ban && (
              <td className={NUM}>
                <Btn
                  cls="sm danger"
                  title={`lf fail2ban ban ${i.ip} --jail landfall-http`}
                  on={() =>
                    confirmDlg({
                      title: `Ban ${i.ip} on ${n}?`,
                      text: "fail2ban blocks this address from HTTP and HTTPS for the landfall-http jail's ban time. lf fail2ban unban lifts it.",
                      ok: "Ban",
                      danger: true,
                      onOk: () => run(["fail2ban", "ban", i.ip, "--jail", "landfall-http", ...sv(n), "-y"], { server: n }),
                    })
                  }
                >
                  Ban
                </Btn>
              </td>
            )}
          </tr>
        ))}
      />
      {!focus && <CertsCard n={n} />}
      <p className="faint mt-3.5">
        {st.loading && (
          <>
            <Spin />{" "}
          </>
        )}
        from Traefik's access log{t.log && logLimitText(t.log) && <> ({logLimitText(t.log)})</>}, read {new Date(t.at).toLocaleTimeString()}
        {reach} · <span className="mono">{cmd}</span>
      </p>
    </>
  );
}
