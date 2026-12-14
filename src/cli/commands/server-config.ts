import { defineCommand, serverOpt } from "../cmd";
import { namedServer } from "./server";
import { checkAlias, checkDomain, DOMAIN, editList, loadConfig, mainDomain, withPrimary, updateConfig, patchServer } from "../../core/lib/config";
import { checkPrivateIp } from "../../core/traefik/edge";
import { canLogin } from "../../core/ssh/ssh";
import { effectiveSsh, sshAliases } from "../../core/ssh/sshconfig";
import { checkCloud, CLOUD_IDS, cloudFirewall, cloudOf, domainDns, suggestDomains } from "../../core/server/facts";
import { c, confirmRemoval, dnsLabel, fail, info, ok, warn, printJson } from "../../core/lib/term";
import { configView, serverSettings } from "../../core/views/views";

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
