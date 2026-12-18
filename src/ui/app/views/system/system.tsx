import type { ReactNode } from "react";
import { S, render, sv } from "../../lib/store";
import type { SystemService } from "../../lib/types";
import { run } from "../../lib/jobs";
import { ACTS, Actions, Badge, Body, Btn, Card, CardHead, HIDE, Kv, MONO, Note, SR, Sub, cx, pending, Table } from "../../ui/kit";
import { MenuBtn } from "../../ui/menu";
import { confirmDlg } from "../../ui/dialog";
import { sudoDialog } from "../flows/server-dialogs";
import { size } from "../shared";
import { KEY_SERVICES, serviceName } from "../../../../core/app/status";
import { securityCard } from "./security";
import { renameHost, changeTz, addSwapDlg, logLimitDlg, addKeyDlg } from "./dialogs";

// ---- system ----------------------------------------------------------------

const SVC_FAILED = (s: SystemService) => s.active === "failed" || s.active === "crashed";
const SVC_UP = (s: SystemService) => s.active === "active" || s.active === "started";
// What keeps the server and its apps running: shown first, the rest behind "all".
const isKey = (x: SystemService) => KEY_SERVICES.includes(serviceName(x.unit));

export function SystemView({ n }: { n: string }) {
  const st = S.system[n];
  const wait = pending(st, `reading ${n}…`);
  if (wait) return wait;
  const i = st!.data!;
  const s = sv(n);
  const go_ = (argv: string[]) => run([...argv, ...s], { server: n });

  const swapTotal = i.swap.reduce((t, x) => t + x.size, 0);
  const d = i.docker;
  // Change buttons only where the CLI would do it: as admin, and not on a system that keeps it itself.
  const adm = i.root,
    set = adm && !i.managed;
  const may = (ok: unknown, node: ReactNode) => (ok ? node : null);
  const basics = (
    <Card>
      <CardHead>Basics</CardHead>
      <Body>
        <Kv
          pairs={[
            [
              "Host name",
              <>
                <span className={MONO}>{i.hostname}</span>{" "}
                {may(
                  set,
                  <Btn cls="ghost sm" on={() => renameHost(n, i.hostname)}>
                    Change
                  </Btn>,
                )}
              </>,
            ],
            [
              "Time zone",
              <>
                {i.timezone} <span className="faint">· {i.time}</span>{" "}
                {may(
                  set,
                  <Btn cls="ghost sm" on={() => changeTz(n, i.timezone)}>
                    Change
                  </Btn>,
                )}
              </>,
            ],
            [
              "Clock",
              i.ntp === true ? (
                <Badge kind="ok">synced</Badge>
              ) : i.ntp === false ? (
                <Badge kind="warn">not synced</Badge>
              ) : (
                <span className="faint">unknown</span>
              ),
            ],
            [
              "Swap",
              <>
                {swapTotal ? (
                  <>
                    {size(swapTotal)} <span className="faint">{i.swap.map((x) => `${x.file} · ${size(x.used)} used`).join(", ")}</span>
                  </>
                ) : (
                  <>
                    <Badge kind={i.mem < 4 * 1024 ** 3 ? "warn" : ""}>none</Badge> <span className="faint">{size(i.mem)} memory</span>
                  </>
                )}{" "}
                {!set ? null : i.swap.some((x) => x.file === "/swapfile") ? (
                  <Btn
                    cls="ghost sm danger"
                    on={() =>
                      confirmDlg({
                        title: `Remove the swap file on ${n}?`,
                        text: "What is swapped out moves back to memory first.",
                        ok: "Remove it",
                        danger: true,
                        onOk: () => go_(["swap", "off", "-y"]),
                      })
                    }
                  >
                    Remove
                  </Btn>
                ) : swapTotal ? null : (
                  <Btn cls="ghost sm" on={() => addSwapDlg(n, i)}>
                    Add
                  </Btn>
                )}
              </>,
            ],
            [
              "Docker logs",
              !d ? (
                <span className="faint">no docker</span>
              ) : (
                <>
                  {d.maxSize ? `${d.maxSize} × ${d.maxFile ?? 1} per container` : d.driver === "json-file" ? <Badge kind="warn">unlimited</Badge> : ""}{" "}
                  <span className="faint">{d.driver}</span>{" "}
                  {d.daemonError || !set ? null : (
                    <Btn cls="ghost sm" on={() => logLimitDlg(n, d)}>
                      {d.maxSize ? "Change" : "Limit"}
                    </Btn>
                  )}
                </>
              ),
            ],
          ]}
        />
        {d?.daemonError && (
          <Note kind="bad" className="mt-3 mb-0">
            {d.daemonError}
          </Note>
        )}
        {i.managed && <p className="faint mt-3 mb-0">{i.managed}.</p>}
        {!i.root && (
          <p className="faint mt-3 mb-0">
            {i.user} may not sudo without a password and no root key login works: other users' keys and Docker's settings may be missing.{" "}
            <Btn cls="sm" on={() => sudoDialog(n, `Reading ${n}'s system needs root for some parts.`)}>
              Give the sudo password
            </Btn>
          </p>
        )}
      </Body>
    </Card>
  );

  let services: ReactNode = null;
  if (i.init !== "other") {
    const all = S.allSvcs[n];
    const shown = i.services
      .filter((x) => all || SVC_FAILED(x) || isKey(x) || (i.init === "openrc" && SVC_UP(x)))
      .sort((a, b) => +SVC_FAILED(b) - +SVC_FAILED(a) || +isKey(b) - +isKey(a) || a.unit.localeCompare(b.unit));
    const nFailed = i.services.filter(SVC_FAILED).length;
    const row = (x: SystemService) => {
      const u = serviceName(x.unit);
      const ssh = /^sshd?$/.test(u),
        core = /^(docker|containerd)$/.test(u);
      const stop = () =>
        confirmDlg({
          title: `Stop ${u} on ${n}?`,
          text: ssh
            ? "New ssh logins fail until it is started again (from the provider's console)."
            : core
              ? "Every app goes down until it is started again."
              : "It stays stopped until started again, or until the next boot if it is enabled.",
          ok: "Stop it",
          danger: true,
          onOk: () => go_(["services", "stop", u, "-y", ...(ssh ? ["--force"] : [])]),
        });
      const restart = () =>
        core
          ? confirmDlg({
              title: `Restart ${u} on ${n}?`,
              text: "Every app goes down for a moment.",
              ok: "Restart",
              danger: true,
              onOk: () => go_(["services", "restart", u, "-y"]),
            })
          : void go_(["services", "restart", u]);
      const kind = SVC_FAILED(x) ? "bad" : SVC_UP(x) ? "ok" : "";
      return (
        <tr key={x.unit}>
          <td className={MONO}>{u}</td>
          <td>
            <Badge kind={kind}>{x.sub || x.active}</Badge>
          </td>
          {i.init === "systemd" && <td className={cx("faint", HIDE)}>{x.enabled ?? ""}</td>}
          <td className={cx("dim", HIDE)}>{x.description}</td>
          <td className={ACTS}>
            <Btn cls="sm" on={() => run(["services", "logs", u, "-n", "200", ...s], { server: n })}>
              Logs
            </Btn>
            {may(
              adm,
              <MenuBtn
                title={`Actions for ${u}`}
                items={[
                  { label: "Restart", run: restart },
                  SVC_UP(x) ? { label: "Stop", cls: "danger", run: stop } : { label: "Start", run: () => void go_(["services", "start", u]) },
                ]}
              />,
            )}
          </td>
        </tr>
      );
    };
    services = (
      <Card>
        <CardHead>
          Services {nFailed > 0 && <Badge kind="bad">{nFailed} failed</Badge>} <Sub>{i.init}</Sub>
          <Actions>
            <Btn cls="sm" on={() => ((S.allSvcs = { ...S.allSvcs, [n]: !all }), render())}>
              {all ? "Fewer" : `All ${i.services.length}`}
            </Btn>
          </Actions>
        </CardHead>
        <Table
          head={
            <>
              <th>Service</th>
              <th>State</th>
              {i.init === "systemd" && <th className={HIDE}>Boot</th>}
              <th className={HIDE}>Description</th>
              <th>
                <span className={SR}>Actions</span>
              </th>
            </>
          }
        >
          {shown.length ? (
            shown.map(row)
          ) : (
            <tr>
              <td colSpan={5} className="dim">
                none
              </td>
            </tr>
          )}
        </Table>
      </Card>
    );
  }

  const keys = (
    <Card>
      <CardHead>
        SSH keys <Badge>{i.keys.length}</Badge> <Sub>who may log in</Sub>
        <Actions>
          <Btn cls="sm" on={() => addKeyDlg(n)}>
            Add key
          </Btn>
        </Actions>
      </CardHead>
      <Table
        head={
          <>
            <th>User</th>
            <th>Comment</th>
            <th className={HIDE}>Key</th>
            <th>
              <span className={SR}>Actions</span>
            </th>
          </>
        }
      >
        {i.keys.length ? (
          i.keys.map((k) => {
            const label = k.comment || k.fingerprint.slice(7, 19);
            const rm = () =>
              confirmDlg({
                title: `Remove ${label} from ${k.user}?`,
                text: k.mine ? "This is the key this machine logs in with: removing it can lock you out." : `${k.type} ${k.fingerprint}`,
                ok: "Remove it",
                danger: true,
                onOk: () => go_(["keys", "rm", k.fingerprint, "--user", k.user, "-y", ...(k.mine ? ["--force"] : [])]),
              });
            return (
              <tr key={`${k.user}${k.fingerprint}`}>
                <td>{k.user}</td>
                <td>
                  {k.mine && (
                    <>
                      <Badge kind="ok" title="This machine logs in with it">
                        this machine
                      </Badge>{" "}
                    </>
                  )}
                  {k.comment || ""}
                  {k.options && <div className={cx("faint", MONO)}>{k.options}</div>}
                </td>
                <td className={cx(MONO, "faint", HIDE)}>
                  {k.type.replace(/^ssh-/, "")} {k.fingerprint.slice(7, 23)}…
                </td>
                <td className={ACTS}>
                  {may(
                    adm || k.user === i.user,
                    <Btn cls="sm danger" on={rm}>
                      Remove
                    </Btn>,
                  )}
                </td>
              </tr>
            );
          })
        ) : (
          <tr>
            <td colSpan={4} className="dim">
              no keys found
            </td>
          </tr>
        )}
      </Table>
    </Card>
  );

  return (
    <>
      {securityCard(n, i)}
      {basics}
      {services}
      {keys}
    </>
  );
}
