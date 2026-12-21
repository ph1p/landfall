import fs from "node:fs";
import { defineCommand, runWith } from "../cmd";
import { checkDomain, checkEmail, defaults, loadConfig, mainDomain, withPrimary, updateConfig, patchServer, tildify, type Server } from "../../core/lib/config";
import { allowEnv, securityNotes } from "../../core/server/security";
import { parseAllow } from "../../core/server/password-logins";
import { migrateScript } from "../../core/ssh/migrations";
import { canLogin, runScript } from "../../core/ssh/ssh";
import { effectiveSsh, hasManagedBlock, sshAliases } from "../../core/ssh/sshconfig";
import { assess, printChecks, probeServer, type Check, type Part } from "../../core/server/inventory";
import { checkCloud, cloudFirewall, cloudFor, cloudOf, detectPrivateIp, PLATFORM, support } from "../../core/server/facts";
import { ensureKey, ensureKeyLogin, loginFrom, loginPassword, serverEntry } from "../../core/ssh/login";
import { DEFAULT_TRAEFIK_IMAGE, PRELUDE } from "../../core/ssh/templates";
import { BOOTSTRAP } from "../../core/server/bootstrap";
import { latestCompose, latestDocker } from "../../core/server/updates";
import { askSudo, rootLogin, sudoNote } from "../../core/ssh/privilege";
import { ask, c, confirm, confirmRisky, fail, info, interactive, ok, report, step, warn } from "../../core/lib/term";
import { DEFAULT_USER, describeTraefik, installTraefik, traefikSettings, useProxy, type TraefikInstall } from "../../core/traefik/traefik";

export const keygen = defineCommand({
  name: "keygen",
  tenant: true,
  args: "<name>",
  summary: "Create an ed25519 key pair at ~/.ssh/landfall_<name> (skips if it exists) and print the public key.",
  async run([name]) {
    if (!name) fail("usage: lf keygen <name>");
    const { path, created } = ensureKey(name);
    ok(`${created ? "created" : "key exists:"} ${tildify(path)}`);
    console.log(fs.readFileSync(`${path}.pub`, "utf8").trim());
  },
});

/** Parts setup may change: everything wanted, minus conflicts the user did not accept. */
async function decide(checks: Check[], force?: boolean): Promise<Set<Part>> {
  const apply = new Set<Part>();
  for (const ch of checks) {
    if (ch.status === "off") continue;
    if (ch.status !== "conflict") apply.add(ch.part);
    else if (ch.part === "traefik") warn(`skipping traefik: ${ch.detail} (free it, then \`lf traefik setup\`)`);
    else if (force || (await confirmRisky(`${ch.label}: ${ch.detail}. Apply anyway?`))) apply.add(ch.part);
    else warn(`skipping ${ch.label}: ${ch.detail} (--force to apply)`);
  }
  return apply;
}

/** Asks for the traefik settings no flag set, on a first install in a terminal. */
async function askTraefik(server: Server, o: TraefikInstall) {
  step("traefik settings (enter keeps the default)");
  o.image ??= server.traefikImage ?? (await ask("traefik image", DEFAULT_TRAEFIK_IMAGE));
  if (o.hostNetwork === undefined && server.hostNetwork === undefined) {
    info(c.dim("host network: traefik sees real client IPs (also IPv6) and ufw guards 80/443; default publishes the ports via Docker"));
    o.hostNetwork = await confirm("run traefik on the host network?", false);
  }
  if (o.email === undefined && server.email === undefined && defaults().email === undefined) {
    const typed = (await ask("Let's Encrypt e-mail (optional)", "")).trim();
    o.email = typed ? checkEmail(typed) : undefined;
  }
  const domain = mainDomain(server);
  o.dashboard ??=
    (await ask(`dashboard domain, behind basic auth (optional${domain ? ", `off` for none" : ""})`, domain ? `traefik.${domain}` : "")) || undefined;
  if (o.dashboard === "off") o.dashboard = undefined;
}

/** Runs setup from another command, with setup's defaults for what `o` leaves out. */
export const setupServer = (name: string, o: Record<string, unknown>) => runWith(setup, [name], o);

export const setup = defineCommand({
  name: "setup",
  args: "<name>",
  summary: `Prepare a server: SSH key, Docker, firewall, deploy user, Traefik.

Turns a fresh box into a deploy target (safe to re-run):
  1. create a dedicated SSH key (~/.ssh/landfall_<name>) and install it (asks for the password once)
  2. install Docker, rsync, firewall (ufw: ssh/80/443), unattended-upgrades; fail2ban only if ssh passwords stay on (--no-harden)
  3. create a deploy user with docker access, disable SSH password login
  4. write \`Host <name>\` to ~/.ssh/config so \`ssh <name>\` just works
  5. install Traefik with automatic Let's Encrypt certificates

Works on existing ssh aliases too: \`lf setup vps\`.

Before changing anything, setup inspects the server and only does what is
missing. Steps that would break services already running there are skipped:
  - firewall, if enabling ufw would block public TCP/UDP ports in use
    (host services, or container ports when Docker's NAT doesn't skip ufw),
    or if the provider's firewall is always in front (AWS, Google Cloud, Azure,
    Oracle, Alibaba): then ufw is not installed at all (--firewall adds it)
  - ssh hardening, if other users still log in with a password, or a client
    (a monitoring probe, a backup job) did in the last 7 days: --allow-password
    <user>@<address> keeps passwords for that client alone
  - traefik, if ports 80/443 or the name are taken by something else;
    a Traefik already running there is used instead (lf traefik use)
Use --check to only see that report, --force to apply firewall/hardening anyway.

--minimal is the smallest setup: Docker (if it is missing), /opt/landfall and the
Docker network. No Traefik, no deploy user, no packages, no firewall, no ssh
change. Apps then serve no domain: reach them with lf tunnel. Add a part back
with its flag (--minimal --harden), or run lf setup again without --minimal.
In a terminal, a first Traefik install asks for image, host network, e-mail and
dashboard unless given as flags.`,
  options: {
    host: { type: "string", desc: "IP or hostname of a new server" },
    user: { type: "string", short: "u", desc: "initial login user (default: root for --host, else ssh config)" },
    port: { type: "string", short: "p", desc: "ssh port" },
    key: { type: "string", short: "i", desc: "use this private key instead of generating one" },
    minimal: { type: "boolean", desc: "only Docker and /opt/landfall: no traefik, deploy user, packages, firewall or ssh hardening" },
    "deploy-user": { type: "string", desc: "user landfall deploys as (empty = keep login user; default: deploy)" },
    email: { type: "string", desc: "contact e-mail for the Let's Encrypt account (optional)" },
    harden: { type: "boolean", desc: "disable ssh password auth (--no-harden to skip)" },
    "allow-password": {
      type: "string",
      multiple: true,
      desc: "keep ssh password login for this client only, user@address or user@network/bits (e.g. a monitoring probe)",
    },
    firewall: { type: "boolean", desc: "enable ufw (--no-firewall to skip); skipped by default behind a provider firewall (AWS, Google Cloud, Azure, …)" },
    cloud: { type: "string", desc: "the provider, if detection is wrong: aws, gcp, azure, hetzner, … none, or auto to detect again; remembered" },
    traefik: { type: "boolean", desc: "install traefik (--no-traefik to skip)" },
    "ssh-config": { type: "boolean", desc: "write Host block to ~/.ssh/config (--no-ssh-config)", default: true },
    staging: { type: "boolean", desc: "Let's Encrypt staging CA, remembered (--no-staging to switch back)" },
    domain: { type: "string", desc: "main domain: apps default to <app>.<domain> (lf server domain)" },
    dashboard: { type: "string", desc: "traefik dashboard domain (`traefik` = traefik.<main domain>)" },
    image: { type: "string", desc: `traefik image, remembered (default: ${DEFAULT_TRAEFIK_IMAGE})` },
    "host-network": { type: "boolean", desc: "run traefik on the host network: real client IPs, ufw applies; remembered" },
    http3: { type: "boolean", desc: "traefik serves HTTP/3 on 443/udp, on by default; remembered (--no-http3)" },
    check: { type: "boolean", desc: "only report what is set up and what setup would change" },
    force: { type: "boolean", desc: "apply firewall/ssh hardening despite conflicts" },
    "key-only": { type: "boolean", desc: "only install the ssh key, change nothing else" },
    "password-stdin": { type: "boolean", desc: "read the login password from stdin instead of asking (also: $LANDFALL_PASSWORD)" },
  },
  async run([name], o) {
    if (!name) fail("usage: lf setup <name> [--host <ip>]");
    const cfg = loadConfig();
    const existing = cfg.servers[name];
    // --minimal turns every optional part off; a part's own flag turns it back on.
    const minimal = !!o.minimal;
    const wantUser: string = o["deploy-user"] ?? (minimal ? "" : "deploy");
    const harden: boolean = o.harden ?? !minimal;
    const allowPassword = ((o["allow-password"] ?? []) as string[]).map(parseAllow);
    const wantTraefik: boolean = o.traefik ?? !minimal;
    // --cloud auto forgets what was set; without --cloud the remembered provider stays.
    const cloudSet = o.cloud === undefined ? existing?.cloud : checkCloud(o.cloud);
    // Never shadow a Host entry the user wrote themselves (e.g. `Host vps`).
    const isOwnAlias = sshAliases().includes(name) && !hasManagedBlock(name);

    const login = loginFrom(name, o, existing);
    // Re-running setup on a server we already set up: landfall now logs in as the
    // deploy user, but bootstrapping needs root, which kept key-only access.
    // Root may be locked: then the sudo user that bootstrapped it the first time.
    if (!o.user && wantUser && effectiveSsh(login).user === wantUser) {
      const admin = await rootLogin({ ...login, admin: existing?.admin }, { fresh: true });
      if (admin) login.user = admin.user;
      else warn(`${wantUser} can't change the system and root's key login does not work; pass -u <a sudo user> if setup fails`);
    }
    const eff = effectiveSsh(login);
    step(`setting up ${c.bold(name)} ${c.dim(`(${eff.user}@${eff.hostname}:${eff.port})`)}`);
    let stage = 0;
    const next = (msg: string) => step(`[${++stage}/5] ${msg}`);

    // 1. key-based access
    next("ssh key");
    const keyPath = await ensureKeyLogin(name, login, { check: o.check, password: await loginPassword(o["password-stdin"]) });
    if (!keyPath || o["key-only"]) return;
    const pubkey = fs.readFileSync(`${keyPath}.pub`, "utf8").trim();
    const deployUser: string = wantUser === eff.user ? "" : wantUser;

    // 2. inspect before touching anything
    next("checking what is already set up");
    const probeEnv = { PUBKEY: pubkey, DEPLOY_USER: deployUser };
    const [probe, dockerLatest, composeLatest] = await Promise.all([probeServer(login, probeEnv), latestDocker(), latestCompose()]);
    Object.assign(probe.values, { docker_latest: dockerLatest ?? "", compose_latest: composeLatest ?? "" });
    // The port sshd listens on, which differs from eff.port behind port forwarding.
    const sshPort = Number(probe.values.ssh_port) || eff.port;
    // Behind a provider firewall ufw only repeats its rules: left out unless asked for.
    const cloud = cloudOf(cloudFor({ cloud: cloudSet }, probe.values.cloud));
    const front = cloudFirewall(cloud?.id);
    const firewall: boolean = o.firewall ?? (!front && !minimal);
    const checks = assess(probe, {
      sshPort,
      loginUser: eff.user,
      deployUser,
      firewall,
      cloudFirewall: o.firewall === undefined && !minimal ? front : undefined,
      harden,
      allowPassword,
      traefik: wantTraefik,
      packages: !minimal,
    });
    const traefik = checks.find((ch) => ch.part === "traefik");
    const tOpts: TraefikInstall = {
      email: o.email && checkEmail(o.email),
      staging: o.staging,
      image: o.image,
      hostNetwork: o["host-network"],
      http3: o.http3,
      dashboard: o.dashboard,
      dashboardUser: DEFAULT_USER,
    };
    const ownTraefik = traefik && !traefik.proxy && traefik.status !== "conflict" && traefik.status !== "off";
    if (ownTraefik) traefik.detail += c.dim(` · ${describeTraefik(traefikSettings(existing ?? login, tOpts))}`);
    const os = support(probe.values.os_id ?? "", probe.values.os_version ?? "", probe.values.pkg ?? "none", undefined, probe.values.platform);
    const provider = cloud ? ` · ${cloud.name}${cloudSet ? " (set)" : ""}` : cloudSet ? " · no provider (set)" : "";
    info(`os: ${probe.values.os ?? "unknown"}${probe.values.pkg ? c.dim(` · ${probe.values.pkg}`) : ""}${c.dim(provider)}`);
    if (os.note) (os.level === "eol" || os.level === "unsupported" ? warn : info)(os.note);
    // Setup installs packages; without a package manager there is nothing it can do safely,
    // so only what deploys need (docker, traefik) is worth showing.
    const refuse =
      probe.values.pkg === "none" &&
      `setup cannot change this server: ${PLATFORM[probe.values.platform ?? ""]?.name ?? "it has no apt, dnf, yum, apk or zypper"}${existing ? "" : `. Register it with \`lf server add ${name}\``}`;
    const shown = refuse ? checks.filter((ch) => ch.part === "docker" || ch.part === "traefik") : checks;
    printChecks(shown);
    report({ checks: shown.map(({ part, label, status, detail }) => ({ part, label, status, detail })), ...(refuse && { refuse }) });
    if (o.check) return void (refuse && warn(refuse));
    if (refuse) fail(refuse);
    // Setup changes the system, so it needs root. Without it: ask for the sudo password, or stop before any change.
    if (probe.values.sudo !== "1")
      await askSudo(login, "setup", "log in as root or a sudo user (-u <user>), or give the sudo password with -K or $LANDFALL_SUDO_PASSWORD");
    if (eff.user !== "root") sudoNote("setup", login);
    const apply = await decide(checks, o.force);
    const firstTraefik = ownTraefik && traefik.status === "todo" && interactive();
    let domain = o.domain ? checkDomain(o.domain) : existing && mainDomain(existing);
    // Asked with the other traefik settings: the dashboard defaults to traefik.<domain>.
    if (domain === undefined && firstTraefik) {
      const typed = await ask("main domain for apps, e.g. example.com (optional)", "");
      domain = typed.trim() ? checkDomain(typed) : undefined;
    }
    if (firstTraefik) {
      await askTraefik({ ...(existing ?? login), domains: withPrimary(existing?.domains, domain) }, tOpts);
      info(`traefik: ${describeTraefik(traefikSettings(existing ?? login, tOpts))}${tOpts.dashboard ? `, dashboard ${tOpts.dashboard}` : ""}`);
    }
    const changes = checks.filter((ch) => ch.status !== "done" && apply.has(ch.part)).length;
    if (changes && !(await confirm(`apply the ${changes} change${changes === 1 ? "" : "s"} above?`))) return;

    // 3. bootstrap, only if something is missing
    const bootstrap: Part[] = ["packages", "docker", "layout", "user", "firewall", "harden"];
    if (checks.some((ch) => bootstrap.includes(ch.part) && ch.status !== "done" && apply.has(ch.part))) {
      next("bootstrapping (docker, firewall, users, ssh hardening)");
      // A fresh server starts at the latest migration (BOOTSTRAP); an existing one gets the migrations it lacks.
      await runScript(login, PRELUDE + BOOTSTRAP + migrateScript(), {
        oldLayout: true,
        env: {
          PUBKEY: pubkey,
          DEPLOY_USER: deployUser,
          SSH_PORT: sshPort,
          HARDEN: apply.has("harden"),
          ...allowEnv(allowPassword),
          FIREWALL: apply.has("firewall"),
          HTTP3: (tOpts.http3 ?? existing?.http3) !== false,
          PACKAGES: apply.has("packages"),
        },
      });
      ok("server bootstrapped");
    } else {
      next("bootstrap");
      ok("already bootstrapped, nothing to change");
    }

    let target: Server = { ...login };
    if (deployUser) {
      const asDeploy: Server = { ...login, user: deployUser };
      if (await canLogin(asDeploy)) {
        ok(`deploy user ${c.bold(deployUser)} ready`);
        target = asDeploy;
      } else warn(`cannot log in as ${deployUser}; staying with ${eff.user}`);
    }

    // 4. ssh config + landfall config
    next("ssh config + landfall config");
    const entry = serverEntry(name, target, keyPath, { existing, sshConfig: o["ssh-config"], ownAlias: isOwnAlias, port: o.port, keyGiven: !!o.key });
    if (domain) entry.domains = withPrimary(entry.domains, domain);
    if (cloudSet) entry.cloud = cloudSet;
    else delete entry.cloud;
    if (eff.user !== "root" && effectiveSsh(target).user !== eff.user) entry.admin = eff.user;
    // Only on a new server: afterwards the address is what lf server config or lf network made it, also none.
    const privateIp = existing ? undefined : detectPrivateIp(probe.values.route4, probe.values.addrs4);
    if (privateIp) {
      entry.privateIp = privateIp;
      info(`private address: ${privateIp} ${c.dim(`(lf server config ${name} --private-ip <ip|none> changes it)`)}`);
    }
    await updateConfig((fresh) => {
      patchServer(fresh, name, existing, entry);
      fresh.default ??= name;
    });

    // 5. traefik
    next("traefik");
    if (traefik?.proxy) {
      if (apply.has("traefik") && traefik.status === "todo") await useProxy(entry, traefik.proxy);
      else ok(traefik.detail);
    } else if (apply.has("traefik"))
      // With tenants, Traefik stays on the host network, its tunnel behind a password (as lf traefik setup does).
      await installTraefik(name, entry, probe.tenants ? { ...tOpts, hostNetwork: true, tunnelAuth: true } : tOpts);
    else info(c.dim("skipped"));

    if (!wantTraefik && !traefik?.proxy && !probe.values.traefik_container) {
      console.error(`\n${c.green("Done.")} No Traefik on ${c.bold(name)}: apps serve no domain.\n`);
      console.error(`  lf deploy ./app --server ${name}     ${c.dim("# runs it; no domain")}`);
      console.error(`  lf tunnel <app> --server ${name}    ${c.dim("# opens it on localhost; also any other container")}`);
      console.error(`  lf traefik setup --server ${name}    ${c.dim("# later: domains and HTTPS")}\n`);
    } else if (domain) {
      console.error(`\n${c.green("Done.")} Point ${c.bold(domain)} and ${c.bold(`*.${domain}`)} (A records) at ${c.bold(eff.hostname)}, then:\n`);
      console.error(`  lf deploy ./dist --domain blog --server ${name}   ${c.dim(`# https://blog.${domain}`)}`);
      console.error(`  lf server domain ${name}                          ${c.dim("# check the DNS")}\n`);
    } else {
      console.error(`\n${c.green("Done.")} Point a domain's A record at ${c.bold(eff.hostname)}, then:\n`);
      console.error(`  lf deploy ./dist --domain example.com --server ${name}\n`);
    }
    if (front && !firewall)
      info(
        `open 80 and 443 (tcp${(tOpts.http3 ?? existing?.http3) !== false ? ", and 443/udp for HTTP/3" : ""}) in the ${front}: landfall cannot do that from the server`,
      );
    await securityNotes(name, entry, login);
  },
});
