import { plural, sv } from "../../lib/store";
import type { Advice, SystemInfo } from "../../lib/types";
import { run } from "../../lib/jobs";
import { ACTS, Actions, cmds, Badge, Body, Btn, Card, CardHead, MONO, Scroll, Sub } from "../../ui/kit";
import { confirmDlg, dialog } from "../../ui/dialog";
import { allowField, allowFlags, allowOf } from "./allow";
import { HARDEN_INFO, HARDEN_PARTS } from "../../../../core/server/harden-parts";
import { addKeyDlg, rebootDlg } from "./dialogs";

/** lf harden with the parts to run: those the advice asks for are ticked, with the clients it keeps passwords for. */
function hardenDlg(n: string, adv: Advice[]) {
  const asked = new Set(adv.flatMap((a) => (a.fix?.argv[0] === "harden" ? a.fix.argv.slice(1) : [])));
  dialog({
    title: `Harden ${n}`,
    text: "Each change is journaled: lf undo takes it back.",
    fields: [
      ...HARDEN_PARTS.map((p) => ({ name: p, type: "check" as const, label: p, hint: HARDEN_INFO[p].what, value: asked.has(p) })),
      allowField(allowOf(adv).join(" "), (v) => v.ssh),
    ],
    ok: "Harden",
    onOk: (v) => {
      const parts = HARDEN_PARTS.filter((p) => v[p]);
      if (!parts.length) return false;
      run(["harden", ...parts, ...(v.ssh ? allowFlags(v.allow) : []), ...sv(n)], { server: n });
    },
  });
}

const LEVEL: Record<string, string> = { risk: "bad", warn: "warn", info: "" };
/** What `lf security` says, with its fixes as buttons. */
export function securityCard(n: string, i: SystemInfo) {
  const adv = i.advice ?? [];
  const fix = (a: Advice) => {
    const f = a.fix;
    if (!f) return null;
    // A key pair for someone else: say where it goes before making it.
    if (f.user)
      return (
        <Btn cls="sm" on={() => addKeyDlg(n, f.user, true)}>
          {f.label}
        </Btn>
      );
    if (f.argv[0] === "reboot")
      return (
        <Btn cls="sm" on={() => rebootDlg(n)}>
          {f.label}
        </Btn>
      );
    return (
      <Btn
        cls="sm"
        on={() =>
          f.confirm
            ? confirmDlg({
                title: `${a.title}: ${f.label.toLowerCase()} on ${n}?`,
                text: f.confirm,
                ok: f.label,
                job: () => [[...f.argv, "-y"], { server: n }],
              })
            : void run(f.argv, { server: n })
        }
      >
        {f.label}
      </Btn>
    );
  };
  const risks = adv.filter((a) => a.level === "risk").length;
  return (
    <Card>
      <CardHead>
        Security {adv.length ? <Badge kind={risks ? "bad" : "warn"}>{plural(adv.length, "thing")} to look at</Badge> : <Badge kind="ok">nothing to fix</Badge>}{" "}
        <Sub className={MONO}>lf security</Sub>
        {i.root && (
          <Actions>
            <Btn cls="sm" on={() => hardenDlg(n, adv)}>
              Harden…
            </Btn>
          </Actions>
        )}
      </CardHead>
      {adv.length ? (
        <Scroll>
          <table>
            <tbody>
              {adv.map((a) => (
                <tr key={a.title}>
                  <td>
                    <Badge kind={LEVEL[a.level]}>{a.level}</Badge>
                  </td>
                  <td>
                    <b>{a.title}</b>
                    <div className="dim">{cmds(a.why)}</div>
                  </td>
                  <td className={ACTS}>{fix(a)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Scroll>
      ) : (
        <Body className="dim">
          SSH takes keys only{i.security.firewall === "active" ? ", the firewall is on" : ""}
          {i.fail2ban === "running" ? ", fail2ban runs" : ""}
          {i.security.autoUpdates ? " and security updates install themselves" : ""}.
        </Body>
      )}
    </Card>
  );
}
