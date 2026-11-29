import { S, isTenant, sv } from "../../lib/store";
import { fetchInto, load } from "../../lib/api";
import { ifOk, run } from "../../lib/jobs";
import { Badge, Body, Btn, Card, CardHead, HIDE, MONO, Note, Sub, Table, cx, pending } from "../../ui/kit";

/** lf traefik status: the container and what it routes; offers a Traefik landfall does not use yet. */
export function RoutesCard({ n, useDlg }: { n: string; useDlg: (name: string) => void }) {
  const st = S.proxy[n];
  const wait = pending(st, "reading Traefik's routes…", () => fetchInto("proxy", n, "/traefik"));
  const t = st?.data;
  return (
    <Card>
      <CardHead>
        Routes {t?.container && <Badge kind={t.container.status.startsWith("Up") ? "ok" : "bad"}>{t.container.status}</Badge>}{" "}
        <Sub className={MONO}>lf traefik status</Sub>
      </CardHead>
      {wait ? (
        <Body>{wait}</Body>
      ) : (
        <>
          {t!.foreign && (
            <Body>
              <Note>
                <b className={MONO}>{t!.foreign}</b> is a Traefik on port 443 that landfall does not use.{" "}
                {!isTenant(n) && (
                  <Btn cls="sm" on={() => useDlg(t!.foreign!)}>
                    Route sites through it
                  </Btn>
                )}
              </Note>
            </Body>
          )}
          {!t!.container ? (
            <Body className="dim">
              Traefik is not installed.{" "}
              <Btn
                cls="sm"
                title="lf traefik setup"
                on={() =>
                  run(["traefik", "setup", ...sv(n)], {
                    server: n,
                    after: ifOk(() => (load(n, "traefik", true), load(n, "sites", true), fetchInto("proxy", n, "/traefik"))),
                  })
                }
              >
                Install it
              </Btn>
            </Body>
          ) : t!.routes.length ? (
            <Table cols={[["container"], ["rule"], ["entrypoints", HIDE]]}>
              {t!.routes.map((r) => (
                <tr key={`${r.container} ${r.rule}`}>
                  <td>{r.container}</td>
                  <td className={MONO}>{r.rule}</td>
                  <td className={cx(HIDE, "dim")}>{r.entrypoints.join(", ")}</td>
                </tr>
              ))}
            </Table>
          ) : (
            <Body className="dim">{t!.container.name} routes nothing yet.</Body>
          )}
        </>
      )}
    </Card>
  );
}
