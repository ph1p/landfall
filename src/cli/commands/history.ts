import { defineCommand, serverOpt } from "../cmd";
import { groupMember, groupTarget, serverTarget } from "../target";
import { readEach } from "../group";
import { checkInt, resolveServer, type Server } from "../../core/lib/config";
import { type ServerRef } from "../../core/lib/config";
import { parseRule, type Rule } from "../../core/server/inventory";
import { findRun, laterConflicts, pending, readJournal, removedUsers, stillNeeded, undoSteps, type Run, type Step } from "../../core/ssh/journal";
import { switchLogin } from "../../core/ssh/login";
import { rootLogin } from "../../core/ssh/privilege";
import { effectiveSsh } from "../../core/ssh/sshconfig";
import { paths } from "../../core/ssh/paths";
import { plural } from "../../core/lib/format";
import { ago, c, confirm, confirmRemoval, fail, info, ok, step, warn, printJson } from "../../core/lib/term";
import { firewallState, guardSsh } from "../../core/server/firewall";
import { historyView } from "../../core/views/views";

/** One step as `lf history` and `lf undo` print it. */
function stepLine(x: Step, i: number) {
  const n = c.dim(`${i + 1}.`.padStart(4));
  if (x.reverts) return `${n} ${c.dim("↩ " + x.what)}`;
  if (x.undone) return `${n} ${c.dim(`✓ ${x.what} (undone)`)}`;
  if (x.undo) return `${n} ${c.cyan("↺")} ${x.what}`;
  return `${n} ${c.dim("· " + x.what + " (not reversible)")}`;
}

const unq = (spec: string) => spec.trim().replace(/\\(.)/g, "$1");
const same = (a: Rule, b: Rule) => a.action === b.action && a.port === b.port && a.proto === b.proto && a.from === b.from;

/** Refuses an undo that would leave ufw on without a way in over ssh, like `lf firewall rm` does. */
export async function guardUndo(server: Server, todo: Step[], force?: boolean) {
  if (!todo.some((x) => x.undo!.includes("ufw"))) return;
  const fw = await firewallState(server);
  let rules = [...fw.rules];
  let ufw = fw.ufw;
  for (const x of [...todo].sort((a, b) => b.line - a.line)) {
    for (const line of x.undo!.split("\n")) {
      const del = line.match(/\$SUDO ufw --force delete (.+?) >\/dev\/null/);
      const add = line.match(/\$SUDO ufw (prepend |insert (\d+) )?((?:allow|deny|reject|limit) .+?) >\/dev\/null/);
      if (del) {
        const gone = parseRule(unq(del[1]));
        const i = rules.findIndex((r) => same(r, gone));
        if (i >= 0) rules.splice(i, 1);
      } else if (add) {
        const r = parseRule(unq(add[3]));
        if (add[2]) rules.splice(Number(add[2]) - 1, 0, r);
        else rules = add[1] ? [r, ...rules] : [...rules, r];
      } else if (/\$SUDO ufw disable/.test(line)) ufw = "inactive";
      else if (/\$SUDO ufw --force enable/.test(line)) ufw = "active";
    }
  }
  await guardSsh({ ...fw, ufw }, rules, force);
}

const runLine = (r: Run) =>
  `${c.bold(`#${r.n}`.padEnd(5))} ${c.dim(ago(r.time).padEnd(9))} ${c.bold(r.cmd || "?")}  ${c.dim(`${r.actor} · ${r.id}${r.landfall ? ` · landfall ${r.landfall}` : ""}`)}`;

export const historyLog = defineCommand({
  name: "history",
  tenant: true,
  summary: "What landfall changed on a server, newest first. ↺ marks steps `lf undo` can revert.",
  options: {
    server: serverOpt,
    n: { type: "string", short: "n", desc: "runs to show", default: "20" },
    json: { type: "boolean", desc: "machine-readable output" },
  },
  async run(_, o) {
    const n = checkInt(o.n, "-n", 1);
    const group = groupTarget(o.server);
    if (group) return groupHistory(group, n, !!o.json);
    const { name, server } = serverTarget(o);
    if (o.json) return printJson(await historyView(server, n));
    const [runs, peers] = await Promise.all([readJournal(server).then((x) => x.reverse().slice(0, n)), peerRuns(name)]);
    if (!runs.length) return info(`nothing in ${paths(server).journal} on ${name} yet`);
    for (const r of runs) {
      const on = peers.get(r.id);
      console.log(runLine(r) + (on ? c.cyan(`  (group run, ${plural(on.length + 1, "server")})`) : ""));
      r.steps.forEach((x, i) => console.log(stepLine(x, i)));
    }
    const open = runs.find((r) => pending(r).length);
    if (open) console.error(c.dim(`\nlf undo reverts #${open.n}; lf undo <n> picks a run, <n>.<step> one step`));
  },
});

/** A group's history: each server's runs, newest first; a run that went to several servers (a group deploy) once. */
async function groupHistory(group: ServerRef[], n: number, json: boolean) {
  if (json)
    return printJson(
      (await readEach(group, (t) => historyView(t.server, n))).map((a) => ({ server: a.name, ...(a.error === undefined ? a.value : { error: a.error }) })),
    );
  // A server that does not answer is named and skipped: the others' journals still say what happened.
  const all = (await readEach(group, (t) => readJournal(t.server))).flatMap((a) => {
    if (a.error === undefined) return a.value.map((r) => ({ r, at: a.name }));
    warn(`${a.name}: ? (${a.error})`);
    return [];
  });
  const byId = Map.groupBy(all, (x) => x.r.id);
  const shown = [...byId.values()].sort((a, b) => b[0].r.time.localeCompare(a[0].r.time)).slice(0, n);
  if (!shown.length) return info(`nothing in the journal of ${group.map((t) => t.name).join(", ")} yet`);
  for (const xs of shown) {
    const r = xs[0].r;
    console.log(
      `${c.dim(ago(r.time).padEnd(9))} ${c.bold(r.cmd || "?")}  ${c.dim(`${r.actor} · ${r.id}`)}  ${c.cyan(xs.map((x) => `${x.at} #${x.r.n}`).join(", "))}`,
    );
    for (const x of xs) x.r.steps.forEach((s, i) => console.log(`${xs.length > 1 ? c.dim(`  ${x.at}`) : ""}${stepLine(s, i)}`));
  }
  const open = shown.find((xs) => xs.length > 1 && xs.some((x) => pending(x.r).length));
  if (open) console.error(c.dim(`\nlf undo ${open[0].r.id} reverts that run on every server it went to; -s <server> works on one`));
}

/** The site's other servers, when this folder's .landfall.json runs it on a group that includes `name`. */
const groupPeers = (name: string) => groupMember(name)?.servers.filter((x) => x !== name) ?? [];

/** Run id → the other servers of the group that have it too: those runs went to the group. Unreachable ones count as none. */
async function peerRuns(name: string): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  await Promise.all(
    groupPeers(name).map(async (peer) => {
      const runs = await Promise.resolve()
        .then(() => readJournal(resolveServer(peer).server, { batch: true }))
        .catch((): Run[] => []);
      for (const r of runs) out.set(r.id, [...(out.get(r.id) ?? []), peer]);
    }),
  );
  return out;
}

/** The newest run that went to more than one server of the group and has steps left to undo. */
export function latestGroupRun(journals: Run[][]): string | undefined {
  return [...Map.groupBy(journals.flat(), (r) => r.id).values()]
    .filter((rs) => rs.length > 1 && rs.some((r) => pending(r).length))
    .sort((a, b) => b[0].time.localeCompare(a[0].time))[0]?.[0].id;
}

/** lf undo <run id> on a group: the run on each server that has it, the last server first, after one question. */
async function groupUndo(group: ServerRef[], ref: string | undefined, force?: boolean) {
  if (ref && /^#?\d+(\.\d+)?$/.test(ref))
    fail("each server numbers its runs itself: undo a run of the group by its id (lf history lists it), or one server's with -s <server>");
  const journals = await Promise.all(group.map((t) => readJournal(t.server)));
  if (!ref) {
    ref = latestGroupRun(journals);
    if (!ref) return ok(`no run of the group left to undo on ${group.map((t) => t.name).join(", ")} (lf undo <run id> -s <server> undoes one server's)`);
  }
  const plan = group
    .map((t, i) => ({ ...t, runs: journals[i], run: journals[i].find((r) => r.id === ref) }))
    .filter((x): x is typeof x & { run: Run } => !!x.run);
  if (!plan.length) fail(`no run ${ref} on ${group.map((t) => t.name).join(", ")} (lf history lists them)`);
  const todo = plan.map((x) => ({ ...x, todo: pending(x.run) })).filter((x) => x.todo.length);
  if (!todo.length) return ok(`nothing left to undo in ${ref}`);
  for (const x of todo) {
    const clash = laterConflicts(x.runs, x.run.n, x.run.steps);
    if (clash.length && !force)
      fail(
        `later runs on ${x.name} changed the same things: ${clash.map((y) => `#${y.run.n} ${y.run.cmd} (${y.subject})`).join(", ")}. Undo those first, or pass --force`,
      );
    const needed = force ? [] : stillNeeded(x.runs, x.todo);
    if (needed.length) fail(`this removes the user ${needed[0].user} on ${x.name}, which later runs need: undo those first, or pass --force`);
    await guardUndo(x.server, x.todo, force);
  }
  step(`undo ${plan[0].run.cmd} (${ago(plan[0].run.time)}) on ${todo.map((x) => x.name).join(", ")}`);
  for (const x of todo) for (const s of [...x.todo].reverse()) console.error(`  ${c.cyan("↺")} ${c.dim(x.name)} ${s.what}`);
  const count = todo.reduce((n, x) => n + x.todo.length, 0);
  if (!(await confirm(`Revert ${count} change${count > 1 ? "s" : ""} on ${plural(todo.length, "server")}?`, false))) fail("cancelled");
  // The reverse of the deploy's order: the primary, which went first, goes back last.
  for (const x of [...todo].reverse()) {
    try {
      await undoSteps(x.server, x.todo);
      ok(`reverted ${plural(x.todo.length, "change")} on ${x.name}`);
    } catch (e: any) {
      const at = todo.indexOf(x);
      const left = todo.slice(0, at + 1).map((y) => y.name);
      const back = todo.slice(at + 1).map((y) => y.name);
      fail(
        `undo stopped on ${x.name}: ${e?.message ?? e}.${back.length ? ` Reverted on ${back.join(", ")}.` : ""} Not reverted yet: ${left.join(", ")} (lf undo ${ref} again, or -s <server>)`,
      );
    }
  }
}

export const historyUndo = defineCommand({
  name: "undo",
  tenant: true,
  args: "[run|run.step]",
  summary: "Revert what landfall did: the latest run, run <n> from `lf history`, one step <n>.<m>, or --all.",
  options: {
    server: serverOpt,
    all: { type: "boolean", desc: "everything landfall did that can be reverted" },
    force: {
      type: "boolean",
      desc: "even if it leaves ufw on without an ssh rule, a later run changed the same site or file, or it removes a user that later runs need",
    },
  },
  async run([ref], o) {
    const group = o.all ? undefined : groupTarget(o.server);
    if (group) return groupUndo(group, ref, o.force);
    const { name, server } = serverTarget(o);
    const peers = o.all ? [] : groupPeers(name);
    if (peers.length)
      warn(`${name} shares a site with ${peers.join(", ")}: this reverts only on ${name} (drift; lf undo <run id> without -s reverts a group run everywhere)`);
    const runs = await readJournal(server);
    let steps: Step[];
    let label: string;
    if (o.all) {
      steps = runs.flatMap((r) => r.steps);
      label = `everything landfall did on ${name}`;
    } else {
      const run = ref
        ? findRun(runs, ref)
        : [...runs]
            .reverse()
            .map((r) => ({ run: r, steps: r.steps }))
            .find((x) => pending(x.run).length);
      if (!run) return ok(`nothing to undo on ${name}`);
      ({ steps } = run);
      label = `#${run.run.n} ${run.run.cmd} (${ago(run.run.time)})`;
      // Undo puts whole files and sites back as they were: a later run on the same one would silently lose its
      // changes, and undoing that one afterwards would bring this run's changes back.
      const clash = laterConflicts(runs, run.run.n, steps);
      if (clash.length && !o.force) {
        fail(
          `later runs changed the same things: ${clash.map((x) => `#${x.run.n} ${x.run.cmd} (${x.subject})`).join(", ")}. ` +
            `Undo those first, newest first, or pass --force`,
        );
      }
      const later = runs.filter((r) => r.n > run.run.n && pending(r).length);
      if (later.length) warn(`later runs build on it and stay: ${later.map((r) => `#${r.n} ${r.cmd}`).join(", ")}`);
    }
    const todo = steps.filter((x) => x.undo && !x.undone);
    if (!todo.length) return ok(`nothing left to undo in ${label}`);
    step(`undo ${label}`);
    for (const x of [...todo].reverse()) console.error(`  ${c.cyan("↺")} ${x.what}`);
    const stays = steps.filter((x) => !x.undo && !x.reverts);
    for (const x of stays) console.error(`  ${c.dim(`· ${x.what} stays (not reversible)`)}`);
    // Removing the deploy user under its own sites: they would run on without an owner, and lf could not log in.
    const needed = o.force ? [] : stillNeeded(runs, todo);
    if (needed.length) {
      const [{ user, runs: left }] = needed;
      fail(
        `this removes the user ${user}, but ${left.length === 1 ? "a run" : `${left.length} runs`} made as ${user} would stay: ` +
          `${left
            .slice(-5)
            .map((r) => `#${r.n} ${r.cmd}`)
            .join(", ")}. Undo those first (newest first), undo everything with --all, or pass --force`,
      );
    }
    await guardUndo(server, todo, o.force);
    const question = `Revert ${todo.length} change${todo.length > 1 ? "s" : ""} on ${name}?`;
    if (o.all) await confirmRemoval(question, name);
    else if (!(await confirm(question, false))) fail("cancelled");
    await undoSteps(server, todo);
    ok(`reverted ${todo.length} change${todo.length > 1 ? "s" : ""} on ${name}`);
    // The login landfall used is gone with the user: carry on as the one that just removed it.
    const me = effectiveSsh(server).user;
    if (removedUsers(todo).includes(me)) {
      const other = await rootLogin(server);
      if (other?.user) {
        await switchLogin(name, server, other.user);
        info(`${me} is gone: lf now logs in to ${name} as ${c.bold(other.user)} (lf setup ${name} brings the deploy user back)`);
      } else warn(`${me} is gone and no other login works: lf server rm ${name}, or lf setup ${name} --user <login>`);
    }
  },
});
