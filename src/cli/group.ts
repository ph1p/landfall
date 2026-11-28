// A command on a site that runs on several servers (.landfall.json's servers, or -s a,b): the command itself works on
// one server, and this runs it on each one in turn. One process is one run id, so `lf undo <run id>` reverts the whole
// change on every server, and a failure reverts what this run changed on the servers before it.
import { loadProject, type ServerRef } from "../core/lib/config";
import { c, CliError, errorMessage, fail, info, step, ok, warn } from "../core/lib/term";
import { plural } from "../core/lib/format";
import { journal } from "../core/ssh/ssh";
import { undoRun } from "../core/ssh/journal";
import { splitAssignments, type Command } from "./cmd";
import { groupMember, groupTarget, serverList } from "./target";

/** One server's answer to a read of the whole group: its value, or why it did not answer. */
export type GroupAnswer<T> = { name: string } & ({ value: T; error?: undefined } | { error: string });

/**
 * Reads every server of the group at once. A server that does not answer is named with its error, so the others
 * still show; when none answers, it fails.
 */
export async function readEach<T>(group: ServerRef[], read: (t: ServerRef) => Promise<T>): Promise<GroupAnswer<T>[]> {
  const all = await Promise.allSettled(group.map(read));
  const out = all.map((r, i): GroupAnswer<T> =>
    r.status === "fulfilled" ? { name: group[i].name, value: r.value } : { name: group[i].name, error: errorMessage(r.reason) },
  );
  if (out.every((r) => r.error !== undefined)) fail(`no server of ${group.map((t) => t.name).join(", ")} answered: ${out[0].error}`);
  return out;
}

/** This call changes nothing: on a group, nothing to revert and no drift. */
const isRead = (cmd: Command, pos: string[], o: Record<string, any>) => !!cmd.reads?.(pos, o);

/** Runs cmd on the servers its `group` names, or as it is when the site has one server. */
export async function runOnGroup(cmd: Command, pos: string[], o: Record<string, any>, rest: string[]): Promise<void | number> {
  const mode = cmd.group;
  if (!mode) return cmd.run(pos, o, rest);
  const group = groupTarget(o.server);
  if (!group) {
    driftNote(cmd, pos, o);
    return cmd.run(pos, o, rest);
  }
  if (typeof mode === "object") return fail(mode.refuse);
  const names = group.map((g) => g.name);
  const named = splitAssignments(pos).names[0] ?? loadProject(process.cwd())?.name;
  const site = named ?? "the site";
  const reads = isRead(cmd, pos, o);
  // --json prints one document, primaryWhen names a call that writes one local file: either reads the primary.
  if (mode === "primary" || o.json || cmd.primaryWhen?.(pos, o)) {
    const verb = mode === "primary" ? "works on" : "reads";
    info(c.dim(`${site} runs on ${names.join(", ")}: this ${verb} the primary, ${names[0]} (-s <server> for another)`));
    return cmd.run(pos, { ...o, server: names[0] }, rest);
  }
  if (mode === "read") return readGroup(cmd, pos, o, group);
  if (reads && cmd.groupRead) return cmd.groupRead(named ?? fail("which site? pass a name or run inside a folder with .landfall.json"), group, o);
  const done: string[] = [];
  for (const name of names) {
    step(name);
    try {
      const code = await cmd.run(pos, { ...o, server: name }, rest);
      if (typeof code === "number" && code !== 0) {
        if (reads) return code;
        throw new CliError(`${cmd.name} exited ${code}`);
      }
    } catch (e) {
      throw await stopped(e, mode === "all" && !reads, group, done, name);
    }
    done.push(name);
  }
  if (reads) return;
  const undo = mode === "all" ? c.dim(` (lf undo ${journal.run} reverts it on each)`) : "";
  const sum = cmd.groupDone?.(pos, names.length);
  ok(`${cmd.name} ${site}: done on ${plural(names.length, "server")}, ${names.join(", ")}${sum ? `: ${sum}` : ""}${undo}`);
}

/** group "read": every server read at once, then a block per server in order. Exits 1 when one did not answer. */
async function readGroup(cmd: Command, pos: string[], o: Record<string, any>, group: ServerRef[]): Promise<void | number> {
  const load = cmd.load ?? fail(`${cmd.name} has group "read" but no load`);
  const all = await readEach(group, (t) => load(pos, { ...o, server: t.name }));
  let failed = false;
  for (const a of all) {
    step(a.name);
    let error = a.error;
    try {
      if (a.error === undefined) a.value();
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      error = e.message;
    }
    if (error === undefined) continue;
    warn(`${a.name}: ${error}`);
    failed = true;
  }
  if (failed) return 1;
}

/** The error to end with when a server fails: what is reverted, and what is left as it is. */
async function stopped(e: unknown, revert: boolean, group: ServerRef[], done: string[], failed: string): Promise<unknown> {
  if (!(e instanceof CliError)) return e;
  const left = group.slice(done.length + 1).map((g) => g.name);
  const notTried = left.length ? ` Not tried: ${left.join(", ")}.` : "";
  if (!revert) return new CliError(`${failed}: ${e.message}${done.length ? `\nDone on ${done.join(", ")}.` : ""}${notTried}`);
  // The failed server too: it may have changed something before the error.
  const back: string[] = [];
  const stuck: string[] = [];
  for (const g of group.slice(0, done.length + 1).reverse()) {
    try {
      if (await undoRun(g.server, journal.run)) back.push(g.name);
    } catch (u) {
      stuck.push(`${g.name} (${errorMessage(u)})`);
    }
  }
  const lines = [`${failed}: ${e.message}`];
  if (back.length) lines.push(`Reverted on ${back.join(", ")}.`);
  if (stuck.length) lines.push(`Could not revert on ${stuck.join(", ")}: lf undo ${journal.run} -s <server> tries again.`);
  return new CliError(lines.join("\n") + notTried);
}

/** -s <one server> on a site of a group: the change reaches that server only. */
function driftNote(cmd: Command, pos: string[], o: Record<string, any>) {
  if ((cmd.group !== "all" && cmd.group !== "each") || isRead(cmd, pos, o)) return;
  const p = groupMember(o.server);
  const named = splitAssignments(pos).names[0];
  if (!p || (named && named !== p.site)) return;
  warn(`${p.site} runs on ${p.servers.join(", ")}: this changes only ${serverList(o.server)[0]} (drift; lf sites info shows it)`);
}
