import { useEffect } from "react";
import { S, ago } from "../../lib/store";
import { ensure, fetchInto } from "../../lib/api";
import { ifOk, run } from "../../lib/jobs";
import { Actions, Badge, Body, Btn, Card, CardHead, Kv, MONO, Sub, pending } from "../../ui/kit";
import { confirmDlg, dialog } from "../../ui/dialog";

/** The private WireGuard networks the server is in (lf network), with when it last talked to each peer. */
export function NetworksCard({ n }: { n: string }) {
  useEffect(() => ensure("networks", n, "/networks"));
  const st = S.networks[n];
  const reload = { server: n, after: ifOk(() => fetchInto("networks", n, "/networks")) };
  const others = S.state.servers.filter((s) => s.registered && s.name !== n).map((s) => s.name);
  const join = () =>
    dialog({
      title: `Put ${n} in a private network`,
      text: "The servers talk over WireGuard (UDP), encrypted. Each key is made on its server and stays there. Open the UDP port in a cloud firewall in front.",
      fields: [
        { name: "net", label: "Network", value: st?.data?.[0]?.name ?? "lan", mono: true, required: "A name: a-z, 0-9 and -" },
        {
          name: "with",
          label: "With",
          type: "select",
          options: [{ value: "", label: "only the servers already in it" }, ...others.map((o) => ({ value: o, label: o }))],
          value: others[0] ?? "",
        },
      ],
      ok: "Add",
      onOk: (v) => run(["network", "add", v.net.trim(), n, ...(v.with ? [v.with] : [])], reload),
    });
  const leave = (net: string) =>
    confirmDlg({
      title: `Take ${n} out of network ${net}?`,
      text: "Its interface, file and key go; the others drop it as a peer. A network left with one server is removed.",
      ok: "Take it out",
      onOk: () => run(["network", "rm", net, n, "-y"], reload),
    });
  return (
    <Card>
      <CardHead>
        Private networks <Sub>lf network: WireGuard between your servers</Sub>
        <Actions>
          <Btn cls="sm" on={join}>
            Add
          </Btn>
        </Actions>
      </CardHead>
      <Body>
        {pending(st, "reading the networks…") ??
          (st!.data!.length ? (
            <Kv
              pairs={st!.data!.map((net) => [
                net.name,
                <>
                  <span className={MONO}>{net.ip}</span>{" "}
                  {net.up === null ? <Badge kind="bad">{net.error}</Badge> : net.up ? <Badge kind="ok">up</Badge> : <Badge kind="bad">down</Badge>}{" "}
                  {net.peers.map((p) => (
                    <Badge key={p.server} kind={p.handshake && Date.now() - Date.parse(p.handshake) < 300_000 ? "ok" : "warn"}>
                      {p.server} · {p.handshake ? ago(p.handshake) : "no handshake"}
                    </Badge>
                  ))}{" "}
                  <Btn cls="sm" on={() => leave(net.name)}>
                    Take out
                  </Btn>
                </>,
              ])}
            />
          ) : (
            <p className="dim">In no private network. An edge and pinned services reach the servers of a group over one.</p>
          ))}
      </Body>
    </Card>
  );
}
