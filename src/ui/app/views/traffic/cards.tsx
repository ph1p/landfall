import { useEffect } from "react";
import { S, plural } from "../../lib/store";
import type { Cert } from "../../lib/types";
import { ensure } from "../../lib/api";
import { Actions, Badge, Body, BoneRows, Btn, Card, CardHead, Note, Sub, pending, waiting, cx, NUM, HIDE, MONO, Table } from "../../ui/kit";
import { can } from "../shared";
import { count } from "./chart";

/** A failing status as a badge: 5xx bad, else a warning. */
export const ErrorCell = ({ status }: { status: number }) => <Badge kind={status >= 500 ? "bad" : "warn"}>{status}</Badge>;

/** Each site domain's certificate: days left, who issued it, why getting one failed. */
export function CertsCard({ n }: { n: string }) {
  const st = S.certs[n];
  const head = (
    <CardHead>
      Certificates <Sub className={MONO}>lf certs</Sub>
    </CardHead>
  );
  if (waiting(st))
    return (
      <Card aria-busy="true">
        {head}
        <BoneRows rows={2} />
      </Card>
    );
  const wait = pending(st, "reading certificates…");
  if (wait)
    return (
      <Card>
        {head}
        <Body>{wait}</Body>
      </Card>
    );
  const r = st!.data!;
  if (!r.domains.length) return null;
  const days = (c?: Cert) =>
    !c ? (
      <Badge kind="bad">none</Badge>
    ) : c.days < 7 ? (
      <Badge kind="bad">{c.days < 0 ? "expired" : plural(c.days, "day")}</Badge>
    ) : c.staging ? (
      <Badge kind="warn">staging</Badge>
    ) : (
      <Badge kind={c.days < 30 ? "warn" : "ok"}>{plural(c.days, "day")}</Badge>
    );
  return (
    <Card>
      {head}
      {r.denied.length > 0 && (
        <Body>
          <Note kind="warn" className="m-0">
            {r.denied.join(", ")} needs root to read: this login has no passwordless sudo.
          </Note>
        </Body>
      )}
      <Table
        head={
          <>
            <th>Domain</th>
            <th className={HIDE}>Site</th>
            <th>Left</th>
            <th className={HIDE}>Expires</th>
            <th className={HIDE}>Issuer</th>
          </>
        }
      >
        {r.domains.map((d) => (
          <tr key={d.domain}>
            <td>
              {d.domain}
              {d.error && (!d.cert || d.cert.days < 30) ? <div className="faint text-bad!">{d.error.error}</div> : null}
            </td>
            <td className={cx(HIDE, "dim")}>{d.site ?? `→ ${d.redirect}`}</td>
            <td>{days(d.cert)}</td>
            <td className={cx(HIDE, "dim")}>{d.cert ? new Date(d.cert.expires).toLocaleDateString() : ""}</td>
            <td className={cx(HIDE, "faint")}>{d.cert?.issuer ?? ""}</td>
          </tr>
        ))}
      </Table>
    </Card>
  );
}

/** The sites tab: what failed in the last 24 hours, only when something did. */
export function ErrorsCard({ n }: { n: string }) {
  const docker = !!can(n)?.docker;
  useEffect(() => {
    if (docker) ensure("errs", n, "/traffic?since=24h");
  });
  if (!docker) return null;
  const t = S.errs[n]?.data;
  if (!t || t.format !== "json") return null;
  const rows = t.hosts
    .flatMap((h) => h.errors.map((e) => ({ ...e, where: h.site ?? h.host, site: !!h.site })))
    .filter((e) => e.site || e.status >= 500)
    .sort((a, b) => +(b.status >= 500) - +(a.status >= 500) || b.count - a.count)
    .slice(0, 6);
  if (!rows.length) return null;
  const fives = t.total.classes["5xx"];
  return (
    <Card>
      <CardHead>
        Errors in the last 24h{" "}
        <Sub>
          {fives ? `${count(fives)} server errors · ` : ""}
          {count(t.total.classes["4xx"])} client errors
        </Sub>
        <Actions>
          <Btn cls="sm" on={() => (location.hash = `#/${encodeURIComponent(n)}/traffic`)}>
            Traffic
          </Btn>
        </Actions>
      </CardHead>
      <Table
        head={
          <>
            <th>Status</th>
            <th>Site</th>
            <th>Path</th>
            <th className={NUM}>Requests</th>
          </>
        }
      >
        {rows.map((e, i) => (
          <tr key={i}>
            <td>
              <ErrorCell status={e.status} />
            </td>
            <td>{e.site ? <b>{e.where}</b> : <span className="mono dim">{e.where}</span>}</td>
            <td className="mono">{e.path}</td>
            <td className={NUM}>{count(e.count)}</td>
          </tr>
        ))}
      </Table>
    </Card>
  );
}
