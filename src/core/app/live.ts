import { parse as parseYaml } from "yaml";
import type { Server } from "../lib/config";
import type { ServerRef } from "../lib/config";
import { SECRETS_DIR } from "./meta";
import { noApp, appDir } from "./app";
import { runScript, shq, sshExec, sshLines } from "../ssh/ssh";
import { PRELUDE } from "../ssh/templates";

/** Run `dc <args>` in an app's live release, after an optional setup snippet in the app's folder. */
export async function composeCmd(s: Server, name: string, args: string, before = "") {
  await runScript(s, `${PRELUDE}\ncd ${shq(appDir(name))}\n${before}\ncd -P current && dc ${args}`);
}

/** Logs of an app's services (or one of them), via its compose project. */
/** Exit code of a remote command that found no app folder: the caller reports it with noApp. */
const NO_APP = 79;

export async function appLogs(s: Server, name: string, o: LogOpts) {
  const code = await sshExec(s, [logsCmd(name, o)]);
  if (code === NO_APP) await noApp(s, name);
  return code;
}

type LogOpts = { service?: string; tail?: string; follow?: boolean };
const logsCmd = (name: string, o: LogOpts) => {
  const dir = shq(appDir(name) + "/current");
  return `{ [ -d ${dir} ] || exit ${NO_APP}; } && cd -P ${dir} && docker compose logs --tail ${shq(o.tail ?? "100")} ${o.follow ? "-f " : ""}${o.service ? shq(o.service) : ""}`;
};

/**
 * A group's logs: every server at once, each line after its server's name (`vps1 │ …`). A server without the app
 * says so in one line; the others go on. Exits with the first failure's code.
 */
export async function groupLogs(servers: ServerRef[], name: string, o: LogOpts) {
  const width = Math.max(...servers.map((s) => s.name.length));
  const codes = await Promise.all(
    servers.map(async ({ name: label, server }) => {
      const prefix = `${label.padEnd(width)} │ `;
      const code = await sshLines(server, logsCmd(name, o), (l, err) => (err ? process.stderr : process.stdout).write(prefix + l + "\n"));
      if (code === NO_APP) process.stderr.write(`${prefix}no app ${name} here\n`);
      return code;
    }),
  );
  return codes.find((c) => c !== 0) ?? 0;
}

/** The files of an app's .secrets folder with their sizes; never their content. */
export async function readSecrets(s: Server, name: string): Promise<{ key: string; size: number }[]> {
  const { stdout } = await runScript(
    s,
    `cd ${shq(`${appDir(name)}/${SECRETS_DIR}`)} 2>/dev/null || exit 0; for f in *; do [ -f "$f" ] && printf '%s\t%s\n' "$f" "$(wc -c < "$f")"; done; true`,
    { capture: true },
  );
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => ({ key: l.split("\t")[0], size: Number(l.split("\t")[1]) }));
}

/** `docker compose config` of the app's live release, or undefined when it does not resolve. */
export async function liveConfig(s: Server, name: string): Promise<any> {
  const { stdout } = await runScript(s, `${PRELUDE}\ncd ${shq(appDir(name))} && cd -P current && dc config 2>/dev/null || true`, { capture: true });
  try {
    return parseYaml(stdout) ?? undefined;
  } catch {
    return undefined;
  }
}
