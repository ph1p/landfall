import { sv } from "../../lib/store";
import { ACCESS_LOG_HINT, accessLogIssue } from "../../../../core/traefik/traffic-merge";
import { bytes } from "../../../../core/lib/format";
import type { Traffic } from "../../lib/types";
import { load } from "../../lib/api";
import { run } from "../../lib/jobs";
import { confirmDlg } from "../../ui/dialog";
import { MenuBtn } from "../../ui/menu";
import { Btn, Note } from "../../ui/kit";

/** Why Traefik's access log shows nothing here, with a button for `lf traefik access-log` where it can fix it. */
export function AccessLogNote({ n, t }: { n: string; t: Traffic }) {
  const issue = accessLogIssue(t);
  if (!issue) return null;
  const fix = (label: string) => (
    <Btn
      cls="sm"
      title="lf traefik access-log: recreates Traefik, requests fail for a moment"
      on={() => run(["traefik", "access-log", ...sv(n), "-y"], { server: n, after: () => (load(n, "traffic", true), []) })}
    >
      {label}
    </Btn>
  );
  if (issue.kind === "file")
    return (
      <Note kind="warn">
        Traefik writes its access log to a file inside its container, and landfall reads its output. Remove <span className="mono">--accesslog.filepath</span>{" "}
        from its command.
      </Note>
    );
  if (issue.kind === "off") return <Note kind="warn">Traefik has no access log, so landfall cannot count requests. {fix("Turn on access log")}</Note>;
  return (
    <Note kind="warn">
      Traefik writes its access log as plain text. {issue.fixable ? fix("Switch to JSON") : `To switch it to JSON, ${ACCESS_LOG_HINT}, then recreate it.`}
    </Note>
  );
}

/** lf traefik access-log on, off and clear: what the proxy's log allows. */
export function AccessLogMenu({ n, t }: { n: string; t: Traffic }) {
  const after = () => (load(n, "traffic", true), []);
  const recreate = t.own ? "recreates your Traefik from its compose file" : "rewrites and restarts landfall's Traefik";
  const turn = (on: boolean) => ({
    label: on ? "Turn on" : "Turn off",
    hint: `lf traefik access-log ${on ? "on" : "off"}`,
    run: () =>
      confirmDlg({
        title: `Turn ${on ? "on" : "off"} Traefik's access log on ${n}?`,
        text: `This ${recreate}: requests fail for a moment. lf undo reverts it.${on ? "" : " This tab then has nothing new to count."}`,
        ok: on ? "Turn on" : "Turn off",
        danger: !on,
        onOk: () => run(["traefik", "access-log", on ? "on" : "off", ...sv(n), "-y"], { server: n, after }),
      }),
  });
  const size = t.log?.bytes === undefined ? "" : ` (${bytes(t.log.bytes)})`;
  return (
    <MenuBtn
      title="Traefik's access log"
      label="Access log"
      items={[
        (t.accessLog === "off" || t.accessLog === "common") && turn(true),
        (t.accessLog === "json" || t.accessLog === "common" || t.accessLog === "file") && turn(false),
        "-",
        t.log?.driver === "json-file" && {
          label: "Clear…",
          cls: "danger",
          hint: "lf traefik access-log clear",
          run: () =>
            confirmDlg({
              title: `Empty Traefik's log on ${n}${size}?`,
              text: "The requests counted here and Traefik's own messages go. This cannot be undone.",
              ok: "Empty log",
              danger: true,
              onOk: () => run(["traefik", "access-log", "clear", ...sv(n), "-y"], { server: n, after }),
            }),
        },
      ]}
    />
  );
}
