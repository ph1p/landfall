import fs from "node:fs";
import { defineCommand, serverOpt } from "../cmd";
import { serverTarget } from "../target";
import { TRIVY, TRIVY_CACHE } from "../../core/server/scan";
import {
  checkAlias,
  checkDomain,
  checkEmail,
  DOMAIN,
  editList,
  forgetServer,
  loadConfig,
  mainDomain,
  withPrimary,
  resolveServer,
  updateConfig,
  patchServer,
  tildify,
  useServer,
  type Server,
} from "../../core/lib/config";
import { loadProject, projectGroup, registeredServer } from "../../core/lib/project";
import { securityNotes } from "../../core/server/security";
import { checkPrivateIp } from "../../core/traefik/edge";
import { detectTenant, tenantLogin } from "../../core/tenants/login";
import { readTenants } from "../../core/tenants/tenants";
import { canLogin, runScript, shq, sshExec } from "../../core/ssh/ssh";
import { effectiveSsh, hasManagedBlock, removeHostBlock, sshAliases, SSH_CONFIG } from "../../core/ssh/sshconfig";
import { plural, pct } from "../../core/lib/format";
import { adminLogin } from "../../core/ssh/privilege";
import { bytes, checkCloud, CLOUD_IDS, cloudFirewall, cloudOf, domainDns, duration, facts, serverCaps, suggestDomains } from "../../core/server/facts";
import { guardUndo } from "./history";
import { loginFor, pending, readJournal, undoSteps } from "../../core/ssh/journal";
import { listServers, reachAll } from "../../core/views/dashboard";
import { overview } from "../../core/server/overview";
import { removeLines } from "../../core/site/lifecycle";
import { siteDir } from "../../core/site/site";
import { DEFAULT_TRAEFIK_IMAGE, HELPER, PRELUDE, ROOT, TRAEFIK_DIR } from "../../core/ssh/templates";
import { c, confirm, confirmRemoval, dnsLabel, fail, info, interactive, ok, step, table, warn, printJson } from "../../core/lib/term";
import { ensureKeyLogin, keyFile, loginFrom, loginPassword, serverEntry } from "../../core/ssh/login";
import { configView, factsView, serverSettings } from "../../core/views/views";
import { stampSummary, type StampStatus } from "../../core/lib/version";
import { LATEST_MIGRATION, migrateScript, READ_STAMP, stampOf } from "../../core/ssh/migrations";

export const serverAdd = defineCommand({
  name: "server add",
  tenant: true,
  args: "<name>",
  summary: `Register a server without setting it up (fresh or not).

Without --host, <name> is used as an ssh alias from ~/.ssh/config,
so \`lf server add vps\` works whenever \`ssh vps\` works.

With --host lf logs in with --key, or installs its own key
(~/.ssh/landfall_<name>) using the password once, and writes \`Host <name>\`
to ~/.ssh/config (created if missing), so \`ssh <name>\` works afterwards.
The password comes from the prompt, --password-stdin or $LANDFALL_PASSWORD.`,
  options: {
    host: { type: "string", desc: "hostname or IP (default: <name> as ssh alias)" },
    user: { type: "string", short: "u", desc: "login user (default: root for --host, else ssh config)" },
    port: { type: "string", short: "p", desc: "ssh port (default: from ssh config)" },
    key: { type: "string", short: "i", desc: "private key file to log in with" },
    "password-stdin": { type: "boolean", desc: "read the login password from stdin (installs landfall's key)" },
    "ssh-config": { type: "boolean", desc: "write Host <name> to ~/.ssh/config (--no-ssh-config)", default: true },
    email: { type: "string", desc: "contact e-mail for the Let's Encrypt account (optional)" },
    domain: { type: "string", desc: "main domain: sites default to <site>.<domain>" },
    cloud: { type: "string", desc: "the provider, if detection is wrong: aws, gcp, azure, hetzner, … none, or auto to detect again" },
    default: { type: "boolean", desc: "make it the default server" },
  },
  async run([name], o) {
    if (!name) fail("usage: lf server add <name> [--host ...]");
    const domain = o.domain && checkDomain(o.domain);
    const cloud = o.cloud === undefined ? undefined : (checkCloud(o.cloud) ?? "");
    const cfg = loadConfig();
    const existing = cfg.servers[name];
    const ownAlias = sshAliases().includes(name) && !hasManagedBlock(name);
    if (o.host && ownAlias) fail(`${name} is already a Host in your ssh config; pick another name or drop --host`);
    const login = loginFrom(name, o, existing);
    const password = await loginPassword(o["password-stdin"]);
    // Without a password or a terminal to type one, only report whether the key works.
    const keyPath = await ensureKeyLogin(name, login, { check: !password && !interactive(), password });
    // Changing the login of a known server (the web UI's "Change login"): keep the one that works.
    if (!keyPath && existing && !o.host) fail(`cannot log in to ${name} as ${login.user ?? "that user"} with that key; the login stays as it was`);
    const entry: Server = keyPath
      ? serverEntry(name, login, keyPath, { existing, sshConfig: o["ssh-config"], ownAlias, port: o.port, keyGiven: !!o.key })
      : { ...existing, ...login };
    if (!entry.key) delete entry.key;
    if (!entry.user) delete entry.user;
    if (!entry.port) delete entry.port;
    if (o.email) entry.email = checkEmail(o.email);
    if (domain) entry.domains = withPrimary(entry.domains, domain);
    if (cloud) entry.cloud = cloud;
    else if (cloud === "") delete entry.cloud;
    if (keyPath) {
      const tenant = await detectTenant(entry);
      if (tenant) entry.tenant = tenantLogin(tenant);
      else delete entry.tenant;
    }
    const saved = await updateConfig((fresh) => {
      patchServer(fresh, name, existing, entry);
      if (o.default || !fresh.default) fresh.default = name;
    });
    ok(`added ${c.bold(name)}${saved.default === name ? c.dim(" (default)") : ""}`);
    if (!keyPath) info(`then: ${c.bold(`lf setup ${name}`)} (asks for the password and installs a key)`);
    else if (entry.tenant) info(`${entry.user ?? "this login"} is a tenant on ${name}: sites go to ${entry.tenant.root}`);
    else {
      info(c.dim(`next: lf setup ${name} --check shows what setup would install`));
      await securityNotes(name, entry);
    }
  },
});

export const serverList = defineCommand({
  name: "server list",
  tenant: true,
  summary: `List servers registered with landfall and aliases found in ~/.ssh/config.

Git hosts (github.com, gitlab.*, User git …) are left out: they are not servers.
--check logs in to each with its key (5s timeout, 8 at a time):
  ok     key login works
  login  sshd answers but refuses the key (lf setup installs one)
  down   no ssh: host off, wrong port, firewall, or name not found`,
  options: {
    all: { type: "boolean", short: "a", desc: "also list every ssh config alias" },
    check: { type: "boolean", short: "c", desc: "try an ssh login to each and show which are reachable" },
    json: { type: "boolean", desc: "machine-readable output (what the web UI lists)" },
  },
  async run(_, o) {
    const cfg = loadConfig();
    const list = listServers().filter((e) => e.registered || o.all);
    const target = (s: Server) => `${s.user ? s.user + "@" : ""}${s.host}${s.port ? ":" + s.port : ""}`;
    const status = o.check ? await reachAll(list.map((e) => e.name)) : {};
    if (o.json) {
      return printJson(list.map((e) => ({ ...e, target: e.registered ? target(cfg.servers[e.name]) : e.name, ...(o.check && { reach: status[e.name] }) })));
    }
    if (!list.length) {
      console.log(`no servers yet — ${c.bold("lf server add <ssh-alias>")} or ${c.bold("lf setup <name> --host <ip>")}`);
      return;
    }
    const paint = { ok: c.green, login: c.yellow, down: c.red };
    const rows = [[c.dim("NAME"), c.dim("TARGET"), c.dim("SOURCE"), ...(o.check ? [c.dim("STATUS")] : [])]];
    for (const e of list) {
      const r = status[e.name];
      rows.push([
        e.name + (e.isDefault ? c.green(" *") : ""),
        e.registered ? target(cfg.servers[e.name]) : e.name,
        e.registered ? "landfall" : hasManagedBlock(e.name) ? "ssh (landfall)" : "ssh",
        ...(r ? [`${paint[r.state](r.state)} ${c.dim(r.state === "ok" ? `${r.ms}ms` : r.detail)}`] : []),
      ]);
    }
    table(rows);
    if (!o.all) console.error(c.dim("\nAny ~/.ssh/config alias works too (--all to list them)."));
  },
});

export const serverRemove = defineCommand({
  name: "server rm",
  tenant: true,
  args: "<name>",
  summary: "Forget a server (nothing is changed on the server itself).",
  options: { "ssh-config": { type: "boolean", desc: "also remove the landfall-managed Host block from ~/.ssh/config" } },
  async run([name], o) {
    if (!name) fail("usage: lf server rm <name>");
    const cfg = loadConfig();
    if (!cfg.servers[name] && !hasManagedBlock(name)) fail(`unknown server "${name}"`);
    await confirmRemoval(`Forget server ${name}? Nothing on the server changes.`);
    await forgetServer(name);
    if (o["ssh-config"] && removeHostBlock(name)) ok(`removed Host ${name} from ${tildify(SSH_CONFIG)}`);
    ok(`removed ${name}`);
    // Said, not deleted: the key may still be the way in, and the Host block is plain ssh config.
    const key = /^[\w@:[\]][\w.@:[\]-]*$/.test(name) ? keyFile(name) : "";
    const kept = [
      ...(hasManagedBlock(name) ? [`Host ${name} in ${tildify(SSH_CONFIG)} (--ssh-config removes it)`] : []),
      ...(key && fs.existsSync(key) ? [`the key ${tildify(key)}`] : []),
    ];
    if (kept.length) info(c.dim(`kept on this machine: ${kept.join(", ")}`));
  },
});

/** Journal runs `server uninstall` reverts: what setup and traefik setup changed outside ROOT. */
const SETUP_RUN = /^(setup|traefik setup|traefik use)( |$)/;

export const serverUninstall = defineCommand({
  name: "server uninstall",
  args: "<name>",
  summary: `Remove landfall from a server: its sites, Traefik, ${ROOT} and what setup changed.

Deletes every site landfall deployed (named volumes stay unless --volumes) and forgets
adopted ones, which keep running. Stops landfall's Traefik (a Traefik of your own is left
alone), reverts what \`lf setup\` changed (deploy user, ufw, ssh hardening, docker network)
and deletes ${ROOT}, its journal included. Then forgets the server locally.
Docker, packages, landfall's key for root and rules from \`lf firewall\` stay.`,
  options: {
    volumes: { type: "boolean", desc: "also delete the sites' named volumes (their data)" },
    "keep-setup": { type: "boolean", desc: "keep the deploy user, ufw and ssh hardening; only remove sites, traefik and " + ROOT },
    force: { type: "boolean", desc: "even if it leaves ufw on without an ssh rule" },
  },
  async run([n], o) {
    if (!n) fail("usage: lf server uninstall <name>");
    const { name, server: saved } = resolveServer(n);
    // After lf undo --all the deploy user is gone: root's key still gets in.
    const server = (await canLogin(saved)) ? saved : { ...saved, user: "root" };
    if (server !== saved && !(await canLogin(server))) fail(`cannot log in to ${name}, neither as ${effectiveSsh(saved).user} nor as root`);
    // Deleting ROOT needs root: found now, while the deploy user still exists.
    const root = await loginFor(server, "root");
    if ((await readTenants(root.login, { light: true })).left) fail(`${name} has tenants, or what is left of them: lf tenant off --purge first`);
    const [ov, runs] = await Promise.all([overview(server), readJournal(server)]);
    const st = ov.owner;
    if (st.compose === "foreign") fail(`${TRAEFIK_DIR}/docker-compose.yml was not written by landfall: move it out of ${ROOT} first`);
    // Whatever lives under ROOT goes with it; undoing it step by step could trip over what is already gone.
    const steps = o["keep-setup"]
      ? []
      : runs
          .filter((r) => SETUP_RUN.test(r.cmd))
          .flatMap(pending)
          .filter((x) => !x.undo!.includes(ROOT));

    step(`uninstall landfall from ${c.bold(name)}`);
    for (const x of ov.sites) {
      const what = x.meta.adopted
        ? `forget ${x.meta.name} (keeps running from ${x.meta.adopted})`
        : `delete ${x.meta.name} (${x.domains.join(", ") || "no domains"})`;
      console.error(`  ${c.red("-")} ${what}${o.volumes && !x.meta.adopted ? " and its volumes" : ""}`);
    }
    if (st.compose) console.error(`  ${c.red("-")} stop and remove traefik and its certificates`);
    console.error(`  ${c.red("-")} remove landfall's images (${st.compose ? "traefik, " : ""}trivy, ${HELPER}) and lf scan's database`);
    if (st.proxy) console.error(`  ${c.dim(`· your traefik ${st.proxy} stays`)}`);
    for (const x of [...steps].reverse()) console.error(`  ${c.cyan("↺")} ${x.what}`);
    console.error(`  ${c.red("-")} delete ${ROOT}, its journal included`);
    console.error(`  ${c.red("-")} forget ${name} locally`);
    console.error(`  ${c.dim(`· docker, packages, landfall's key for root${o["keep-setup"] ? ", deploy user, ufw and ssh hardening" : ""} stay`)}`);
    await guardUndo(server, steps, o.force);
    await confirmRemoval(`Uninstall landfall from ${name}? This cannot be undone.`, name);

    const lines = [PRELUDE];
    for (const { meta } of ov.sites) {
      // Adopted projects run from their own folder: only landfall's notes go.
      const rm = meta.adopted ? [`rmf ${shq(siteDir(meta.name))}`] : removeLines(meta, { volumes: o.volumes });
      lines.push(`log ${shq(`removing ${meta.name}`)}`, "(", ...rm, ")", `record ${shq(`removed site ${meta.name}`)}`);
    }
    if (st.compose) lines.push(`log "stopping traefik"`, `(cd ${TRAEFIK_DIR} && dc down --remove-orphans)`, `record "removed traefik"`);
    // lf scan's database: a cache, not data. landfall's own images go too; one a container still uses stays.
    const images = [TRIVY, HELPER, ...(st.compose ? [server.traefikImage || DEFAULT_TRAEFIK_IMAGE] : [])];
    lines.push(`! command -v docker >/dev/null || { docker volume rm ${TRIVY_CACHE}; docker image rm ${images.map(shq).join(" ")}; } >/dev/null 2>&1 || true`);
    if (lines.length > 1) await runScript(server, lines.join("\n"));
    if (steps.length) {
      step(`reverting setup (${steps.length} change${steps.length > 1 ? "s" : ""})`);
      await undoSteps(server, steps);
    }
    await runScript(root.login, `rm -rf ${ROOT}`, { sudo: root.sudo });
    ok(`landfall removed from ${name}`);

    await forgetServer(name);
    if (removeHostBlock(name)) ok(`removed Host ${name} from ${tildify(SSH_CONFIG)}`);
    ok(`forgot ${name}`);
    if (fs.existsSync(keyFile(name))) info(c.dim(`${tildify(keyFile(name))} stays: root on ${name} still accepts it`));
  },
});

export const serverUse = defineCommand({
  name: "server use",
  tenant: true,
  args: "<name>",
  summary: "Set the default server used when --server is omitted.",
  async run([name]) {
    if (!name) fail("usage: lf server use <name>");
    await useServer(name);
    ok(`default server: ${c.bold(name)}`);
  },
});

export const serverSsh = defineCommand({
  name: "ssh",
  tenant: true,
  args: "[name] [-- command...]",
  summary: `Open a shell on a server, or run a command there.

Without a name: the server of ./.landfall.json (a group's primary), else the default server.
A command gets a TTY when your terminal is one; -t forces it (lf ssh vps -t -- htop).`,
  options: { tty: { type: "boolean", short: "t", desc: "allocate a TTY even without a local terminal (ssh -tt)" } },
  passthrough: true,
  async run([name], o, args) {
    const { tty, rest } = sshTty(args, !!o.tty);
    const project = name ? undefined : loadProject(process.cwd());
    const group = projectGroup(project);
    if (group.length > 1) info(c.dim(`${project!.name} runs on ${group.join(", ")}: this opens the primary, ${group[0]} (lf ssh <server> for another)`));
    const { server } = resolveServer(name ?? registeredServer(group[0]));
    return sshExec(server, rest, { tty });
  },
});

/** ssh's own -t / -tt right after `--` asks for a TTY, as with plain ssh; it is not part of the remote command. */
export function sshTty(args: string[], tty: boolean): { tty: boolean; rest: string[] } {
  const flag = args[0] === "-t" || args[0] === "-tt";
  return { tty: tty || flag, rest: flag ? args.slice(1) : args };
}

const stampRow = (st: StampStatus) => {
  const { text, note } = stampSummary(st);
  return `${text}${note ? c.yellow(` · ${note}`) : ""}`;
};

/** The server a command on one server works on: [name] or -s, else the one in ./.landfall.json, else the default. */
export function namedServer(name: string | undefined, o: { server?: string }) {
  if (name && o.server && name !== o.server) fail(`two servers: ${name} and -s ${o.server}; give one of them`);
  return serverTarget({ server: name ?? o.server });
}

export const serverInfo = defineCommand({
  name: "server info",
  tenant: true,
  args: "[name]",
  summary: "Show OS, hardware, load, memory, disk, addresses and containers of a server.",
  options: { server: serverOpt, json: { type: "boolean", desc: "machine-readable output" } },
  async run([name], o) {
    const { name: n, server } = namedServer(name, o);
    if (o.json) return void printJson(await factsView(n, server));
    const f = await facts(server);
    const caps = await serverCaps(server, f);
    const share = (used: number, total: number) => (total ? ` (${pct(used, total)}%)` : "");
    const memUsed = f.mem.total - f.mem.available;
    console.log(c.bold(n) + c.dim(` (${server.host})`));
    const rows: [string, string][] = [
      ["os", `${f.os}${f.pkg !== "none" ? c.dim(` · ${f.pkg}`) : ""}`],
      ["kernel", `${f.kernel} ${f.arch}`],
      ...(f.cloud ? [["provider", `${f.cloud.name}${f.cloud.firewall ? c.dim(` · ${f.cloud.firewall} in front`) : ""}`] as [string, string]] : []),
      ["uptime", `${duration(f.uptime)}${f.reboot ? c.yellow(" · reboot required") : ""}`],
      ["cpu", `${f.cpus} cores, load ${f.load}`],
      ["memory", `${bytes(memUsed)} / ${bytes(f.mem.total)}${share(memUsed, f.mem.total)}`],
      ["disk", `${bytes(f.disk.used)} / ${bytes(f.disk.total)}${share(f.disk.used, f.disk.total)}`],
      ["address", [f.ip4, f.ip6].filter(Boolean).join(", ") || "unknown"],
      ["login", `${f.user}${caps.can.admin ? (f.admin ? c.dim(" · root or sudo") : c.dim(" · root's key for admin work")) : c.yellow(" · no sudo")}`],
      ["init", f.init === "other" ? c.dim("no systemd or OpenRC") : f.init],
      ["docker", f.docker ? `${f.docker}${f.compose ? c.dim(` · compose ${f.compose}`) : c.yellow(" · no compose")}` : caps.why.docker!],
      ["firewall", f.ufw ? "ufw" : caps.can.firewall ? c.dim("none (lf setup installs ufw)") : c.dim(caps.why.firewall!)],
      ["landfall", f.landfall ? stampRow(f.landfall) : c.dim("not set up (lf setup)")],
    ];
    for (const [k, v] of rows) console.log(`${c.dim(k.padEnd(8))} ${v}`);
    if (f.support.note) (f.support.level === "eol" || f.support.level === "unsupported" ? warn : info)(f.support.note);
    if (f.docker) {
      console.log();
      await runScript(server, `docker ps --format 'table {{.Names}}\\t{{.Image}}\\t{{.Status}}' 2>/dev/null || true`);
    }
  },
});

export const serverUpgrade = defineCommand({
  name: "server upgrade",
  args: "[name]",
  summary: `Bring a server up to date with this landfall: run the upgrades it lacks.

The server notes in /opt/landfall/landfall.json the newest landfall that changed it and the upgrades it has.
When a newer landfall changes how files on the server look, it brings an upgrade. Each one is journaled:
\`lf undo\` reverts it. A server upgraded by a newer landfall than yours is refused: update lf first.`,
  options: {
    server: serverOpt,
    json: { type: "boolean", desc: "machine-readable output; changes nothing" },
    "dry-run": { type: "boolean", desc: "only show the pending upgrades" },
  },
  async run([name], o) {
    const { name: n, server } = namedServer(name, o);
    const { stdout } = await runScript(server, READ_STAMP, { capture: true });
    const st = stampOf(stdout);
    if (!st) return fail(`landfall has not set up ${n}: run \`lf setup ${n}\``);
    if (o.json) return printJson(st);
    const { text, note } = stampSummary(st);
    if (st.migration > LATEST_MIGRATION) fail(`${n}: ${note}. Update lf first.`);
    if (!st.pending.length) return ok(`${n} is up to date (landfall ${text})`);
    info(`${n}: landfall ${text}`);
    table(st.pending.map((m) => [`  ${m.id}`, m.what, c.dim(`since ${m.since}`)]));
    if (o["dry-run"] || !(await confirm(`run ${plural(st.pending.length, "upgrade")} on ${n}?`))) return;
    // Each migration checks the server's level itself: the script holds them all.
    const login = st.pending.some((m) => m.admin) ? await adminLogin(server, "upgrading the server") : server;
    step(`upgrading ${n}`);
    await runScript(login, PRELUDE + migrateScript());
    ok(`${n} is up to date (${plural(st.pending.length, "upgrade")} applied; \`lf undo\` reverts them)`);
  },
});

export const serverConfig = defineCommand({
  name: "server config",
  tenant: true,
  args: "[name]",
  summary: `Show every setting landfall uses for a server: its entry in landfall's config,
the main domain, Traefik settings, what ssh resolves (host, user, port, keys)
and the Host block in ~/.ssh/config. Only --root-login connects: it tries that login.

--cloud remembers the server's provider: ${CLOUD_IDS.join(", ")},
none (own hardware, another provider) or auto (forget it and detect again).
Where the provider's firewall is always in front, \`lf setup\` leaves ufw out.

--root-login names a Host from ~/.ssh/config that logs in to the same machine as
root or a sudo user. landfall uses it for root work (fail2ban, firewall, updates,
undo) when the server's own login has no passwordless sudo. auto forgets it:
landfall then tries root, the admin user and other Hosts for the same machine.

--private-ip sets the server's address in a private network, like 10.0.0.2.
An edge server (\`lf edge\`) sends a site's requests there. none forgets it.`,
  options: {
    server: serverOpt,
    cloud: { type: "string", desc: "remember the provider: an id, none or auto" },
    "root-login": { type: "string", desc: "the ssh alias for root work, or auto" },
    "private-ip": { type: "string", desc: "the address in a private network, or none" },
    json: { type: "boolean", desc: "machine-readable output" },
  },
  async run([n], o) {
    const { name, server } = namedServer(n, o);
    const via = o["root-login"];
    if (via !== undefined) {
      const alias = via === "auto" ? undefined : checkAlias(via);
      if (alias) {
        if (alias === server.host) fail(`${alias} is ${name}'s own login; --root-login names another Host in ~/.ssh/config`);
        const eff = effectiveSsh({ host: alias });
        const me = effectiveSsh(server);
        if (eff.hostname !== me.hostname || eff.port !== me.port) fail(`${alias} reaches ${eff.hostname}:${eff.port}, not ${name} (${me.hostname}:${me.port})`);
        if (!(await canLogin({ host: alias }))) warn(`${alias} does not log in with a key right now; saved anyway`);
      }
      const before = loadConfig().servers[name];
      const next = { ...server, rootAlias: alias };
      await updateConfig((fresh) => void patchServer(fresh, name, before, next));
      Object.assign(server, next);
      ok(alias ? `${c.bold(name)}: root work logs in as ${c.bold(alias)}` : `${c.bold(name)}: root login forgotten, landfall looks for one again`);
    }
    if (o["private-ip"] !== undefined) {
      const ip = checkPrivateIp(o["private-ip"]);
      const before = loadConfig().servers[name];
      if (ip) server.privateIp = ip;
      else delete server.privateIp;
      await updateConfig((fresh) => void patchServer(fresh, name, before, server));
      ok(ip ? `${c.bold(name)}: private address ${c.bold(ip)}` : `${c.bold(name)}: private address forgotten`);
    }
    if (o.cloud !== undefined) {
      const cloud = checkCloud(o.cloud);
      const before = loadConfig().servers[name];
      if (cloud) server.cloud = cloud;
      else delete server.cloud;
      await updateConfig((fresh) => void patchServer(fresh, name, before, server));
      const front = cloudFirewall(cloud);
      ok(
        !cloud
          ? `${c.bold(name)}: provider forgotten, landfall detects it again`
          : cloud === "none"
            ? `${c.bold(name)}: no provider`
            : `${c.bold(name)}: provider ${c.bold(cloudOf(cloud)!.name)}${front ? c.dim(` (${front} in front: setup leaves ufw out)`) : ""}`,
      );
    }
    const changed = [via, o.cloud, o["private-ip"]].some((v) => v !== undefined);
    if (changed && !o.json) return;
    if (o.json) return void printJson(await configView(name, server));
    const s = serverSettings(name);
    const row = (k: string, v: string) => console.log(`  ${c.dim(k.padEnd(10))} ${v}`);
    console.log(`${c.bold(name)}${s.isDefault ? c.dim(" (default)") : ""}`);
    console.log(`\n${c.bold("landfall")} ${c.dim(s.configFile)}`);
    if (!s.saved) row("entry", c.dim("none — an ssh alias landfall was not told about (lf server add)"));
    else for (const [k, v] of Object.entries(s.saved)) if (v !== undefined && k !== "dashboard" && k !== "domains" && k !== "tunnelOnly") row(k, String(v));
    if (!s.domains.length) row("domain", c.dim(`none (lf server domain ${name} example.com)`));
    s.domains.forEach((d, i) => row(i ? "" : s.domains.length > 1 ? "domains" : "domain", i ? d : `${d} ${c.dim(`(primary: new sites get <site>.${d})`)}`));
    row("new sites", `${s.tunnelOnly ? "no domain, tunnel only" : "get a domain"}${s.tunnelOnlyOwn ? "" : c.dim(" (landfall default, lf config)")}`);
    row("traefik", `${s.traefik.summary}${s.traefik.email ? `, ${s.traefik.email}` : ""} ${c.dim("(when landfall installs it)")}`);
    row("dashboard", s.traefik.dashboard ? `https://${s.traefik.dashboard}` : c.dim("off"));
    console.log(`\n${c.bold("ssh")} ${c.dim(`ssh -G ${s.saved?.host ?? name}`)}`);
    row("login", `${s.ssh.user}@${s.ssh.hostname}:${s.ssh.port}`);
    for (const k of s.ssh.keys) row("key", k.exists ? k.file : `${k.file} ${c.dim("(missing)")}`);
    if (s.ssh.block) {
      console.log(
        `\n${c.bold("ssh config")} ${c.dim(`${s.ssh.block.file}:${s.ssh.block.line}${s.ssh.block.managed ? ", written by landfall" : ", your own"}`)}`,
      );
      for (const l of s.ssh.block.text.split("\n")) console.log(`  ${l}`);
    } else console.log(`\n${c.bold("ssh config")} ${c.dim("no Host block; ssh uses its defaults")}`);
  },
});

export const serverDomain = defineCommand({
  name: "server domain",
  tenant: true,
  args: "[name] [domain...]",
  summary: `Show or set a server's main domains.

The first main domain is the primary: \`lf deploy\` serves a new site at
<site>.<primary>, \`--domain blog\` means blog.<primary>, and
\`lf traefik setup --dashboard traefik\` puts the dashboard at traefik.<primary>.
More main domains are listed and DNS-checked; use them with full names
(\`lf domains blog --add blog.other.org\`). Point a wildcard A record
(*.<domain>) at the server once per domain, and every site works without more DNS.

Domains given as arguments replace the list (the first becomes primary).
Without any, it lists them and, if there are none, suggests the base domains
the server's sites already use.

--tunnel-only makes new sites deploy with no domain unless -d gives one:
nothing is served on the internet, \`lf tunnel <site>\` reaches them.
--no-tunnel-only goes back to <site>.<primary>. Existing sites keep theirs.
Without either, the server follows landfall's default (\`lf config --tunnel-only\`).`,
  options: {
    server: serverOpt,
    add: { type: "string", short: "a", multiple: true, desc: "add a main domain (after the primary)" },
    primary: { type: "string", desc: "make this main domain the primary (added if new)" },
    rm: { type: "string", multiple: true, desc: "remove a main domain" },
    clear: { type: "boolean", desc: "forget all main domains" },
    "tunnel-only": { type: "boolean", desc: "new sites get no domain unless -d gives one (--no-tunnel-only)" },
    json: { type: "boolean", desc: "machine-readable output" },
  },
  async run(args, o) {
    // `lf server domain example.com` sets it on the default server; with -s, every argument is a domain.
    const cfg = loadConfig();
    const known = (a: string) => !!cfg.servers[a] || sshAliases().includes(a);
    const takesDomain = !!o.server || (args.length > 0 && !known(args[0]) && DOMAIN.test(args[0].replace(/^\*\./, "")));
    const n: string | undefined = takesDomain ? undefined : args[0];
    const given = takesDomain ? args : args.slice(1);
    const { name, server } = namedServer(n, o);
    const tunnelOnly: boolean | undefined = o["tunnel-only"];
    const changing = !!(given.length || o.add || o.rm || o.primary || o.clear);
    let next: string[] | undefined;
    if (changing) {
      const rm: string[] = (o.rm ?? []).map(checkDomain);
      const base = o.clear ? [] : given.length ? given.map(checkDomain) : (server.domains ?? []);
      next = withPrimary(editList(base, (o.add ?? []).map(checkDomain), rm), o.primary && checkDomain(o.primary))!;
      const missing = rm.filter((d) => !server.domains?.includes(d));
      if (missing.length) warn(`${missing.join(", ")} is not a main domain of ${name}`);
      const dropped = (server.domains ?? []).filter((d) => !next!.includes(d));
      if (dropped.length)
        await confirmRemoval(`Remove the main domain${dropped.length > 1 ? "s" : ""} ${dropped.join(", ")} of ${name}? Sites keep their domains.`);
    }
    if (changing || tunnelOnly !== undefined) {
      const saved = await updateConfig((fresh) => {
        const entry = { ...server };
        if (next) {
          if (next.length) entry.domains = next;
          else delete entry.domains;
        }
        if (tunnelOnly !== undefined) {
          // Follow the latest global default when the requested value matches it.
          if (tunnelOnly === (fresh.defaults?.tunnelOnly ?? false)) delete entry.tunnelOnly;
          else entry.tunnelOnly = tunnelOnly;
        }
        patchServer(fresh, name, cfg.servers[name], entry);
      });
      Object.assign(server, saved.servers[name]);
      server.domains = saved.servers[name].domains;
      server.tunnelOnly = saved.servers[name].tunnelOnly;
    }
    if (tunnelOnly !== undefined) {
      ok(
        tunnelOnly
          ? `new sites on ${c.bold(name)} get no domain: reach them with lf tunnel, or deploy with -d`
          : `new sites on ${c.bold(name)} get a domain again`,
      );
      if (!changing) return;
    }
    if (next) {
      ok(
        next.length
          ? `main domains of ${c.bold(name)}: ${next.map((d, i) => (i ? d : c.bold(d))).join(", ")}${next.length > 1 ? c.dim(" (first = primary)") : ""}`
          : `${name} has no main domain`,
      );
      if (!next.length) return;
    }
    const domains = server.domains ?? [];
    if (!domains.length) {
      const suggest = await suggestDomains(server);
      if (o.json) return void printJson({ name, domains, suggest });
      info(`${name} has no main domain yet`);
      for (const g of suggest) info(`${g.hosts} routed hosts use ${c.bold(g.domain)} — ${c.bold(`lf server domain ${name} --add ${g.domain}`)}`);
      if (!suggest.length) info(`set one: ${c.bold(`lf server domain ${name} example.com`)}`);
      return;
    }
    const dns = await Promise.all(domains.map((d) => domainDns(server, d)));
    if (o.json) return void printJson({ name, domains: domains.map((domain, i) => ({ domain, primary: i === 0, ...dns[i] })) });
    const width = Math.max(...domains.map((d) => d.length)) + 2;
    const records: string[] = [];
    domains.forEach((d, i) => {
      const r = dns[i];
      for (const x of [r.apex, r.wildcard]) {
        console.log(`${x.domain.padEnd(width)}  ${dnsLabel(x)}${x === r.apex && i === 0 && domains.length > 1 ? c.dim("  primary") : ""}`);
        if (!x.ok) records.push(`  ${x.domain}  A  ${r.ips[0] ?? "<server ip>"}`);
      }
    });
    if (records.length) console.log(c.dim(`\nadd these DNS records at your DNS provider:\n`) + records.join("\n"));
    const main = mainDomain(server)!;
    info(c.dim(`sites: lf deploy -d blog → blog.${main} · dashboard: lf traefik setup --dashboard traefik`));
  },
});
