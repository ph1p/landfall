import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { checkAlias, checkInt, configDir, envVar, expandHome, patchServer, tildify, updateConfig, writeAtomic, type Server } from "../lib/config";
import { canLogin, dest, targetArgs } from "./ssh";
import { effectiveKey, effectiveSsh, hasManagedBlock, setIdentityFile, SSH_CONFIG, upsertHostBlock } from "./sshconfig";
import { c, fail, info, ok, readStdin, report, step, warn } from "../lib/term";

let askpass: string | undefined;

/**
 * An SSH_ASKPASS helper that answers with $LANDFALL_PASSWORD, so ssh/ssh-copy-id can
 * log in with a password typed into the dashboard or piped in. The password itself
 * only lives in the child's environment, never on disk.
 */
function askpassScript(): string {
  if (askpass) return askpass;
  // One fixed file, written once: it holds no secret, and a temp copy would outlive a killed lf.
  const f = join(configDir, "askpass");
  const body = `#!/bin/sh\nprintf '%s\\n' "$LANDFALL_PASSWORD"\n`;
  let old = "";
  try {
    old = fs.readFileSync(f, "utf8");
  } catch {}
  if (old !== body) {
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
    writeAtomic(f, body, 0o700);
  }
  return (askpass = f);
}

export const askpassEnv = (password: string) => ({ SSH_ASKPASS: askpassScript(), SSH_ASKPASS_REQUIRE: "force", LANDFALL_PASSWORD: password });

// $LANDFALL_PASSWORD, taken out of the environment at the first read: every program lf starts (git, builds, hooks)
// would inherit it otherwise. ssh-copy-id gets it back through askpassEnv only.
let envPassword: string | undefined;
let envRead = false;

/** The login password from --password-stdin or $LANDFALL_PASSWORD; undefined means ssh asks itself. */
export async function loginPassword(fromStdin?: boolean): Promise<string | undefined> {
  if (fromStdin) {
    const pw = (await readStdin()).replace(/\r?\n$/, "");
    if (!pw) fail("--password-stdin: nothing on stdin");
    return pw;
  }
  if (!envRead) {
    envRead = true;
    envPassword = envVar("PASSWORD") || undefined;
    delete process.env.LANDFALL_PASSWORD;
  }
  return envPassword;
}

export const keyFile = (name: string) => join(homedir(), ".ssh", `landfall_${checkAlias(name)}`);

export function ensureKey(name: string): { path: string; created: boolean } {
  const path = keyFile(name);
  return { path, created: keygen(path, `landfall-${name}`) };
}

/** An ed25519 pair at `path` unless one is there; `passphrase`: ssh-keygen asks for one. True if it made one. */
export function keygen(path: string, comment: string, passphrase = false): boolean {
  if (fs.existsSync(path)) return false;
  fs.mkdirSync(join(homedir(), ".ssh"), { recursive: true, mode: 0o700 });
  const r = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-f", path, "-C", comment, ...(passphrase ? [] : ["-N", ""])], { stdio: "inherit" });
  if (r.status !== 0) fail("ssh-keygen failed");
  return true;
}

/**
 * Key login for <login>, mutating login.key to the key that works:
 * a given --key, the server's ssh config key, or ~/.ssh/landfall_<name> (generated and
 * installed with the password once). Returns undefined when check-only and no key works yet.
 */
export async function ensureKeyLogin(name: string, login: Server, o: { check?: boolean; password?: string }): Promise<string | undefined> {
  const eff = effectiveSsh(login);
  let keyPath = login.key ? expandHome(login.key) : undefined;
  if (keyPath && !fs.existsSync(keyPath)) fail(`key not found: ${keyPath}`);
  if (keyPath && !fs.existsSync(`${keyPath}.pub`)) {
    // ssh-copy-id and setup's deploy user both need the public half.
    const pub = spawnSync("ssh-keygen", ["-y", "-f", keyPath], { encoding: "utf8" });
    if (pub.status !== 0) fail(`cannot read ${keyPath} (passphrase-protected keys need ssh-agent and a .pub next to it)`);
    fs.writeFileSync(`${keyPath}.pub`, pub.stdout, { mode: 0o644 });
  }
  let works = await canLogin(login);
  // A fresh --host whose key an earlier `setup --key-only` already installed.
  if (!works && !login.key && fs.existsSync(keyFile(name)) && (await canLogin({ ...login, key: keyFile(name) }))) {
    login.key = keyPath = keyFile(name);
    works = true;
  }
  if (works) {
    ok("key login works");
    keyPath ??= effectiveKey(login);
  } else if (o.check) {
    warn("no key login yet — `lf setup` would install a key first");
    report({ needsKey: true });
    return undefined;
  }
  let fresh = false;
  if (!keyPath && !o.check) {
    const key = ensureKey(name);
    keyPath = key.path;
    fresh = key.created;
    if (fresh) ok(`generated key ${tildify(keyPath)}`);
  }
  // Every failed key login counts toward sshd's PerSourcePenalties (OpenSSH 9.8+),
  // which then drops the password connection: only re-test a key that could work.
  const tested = login.key && expandHome(login.key);
  login.key = keyPath;
  if (!o.check && !(works && tested === keyPath) && (fresh || !(await canLogin(login)))) {
    step(`installing key on ${eff.hostname} (${o.password ? "with the given password" : `enter the ${eff.user} password once`})`);
    // ssh-copy-id takes the same -F/-p/-i flags; -i <key> installs <key>.pub.
    // -f: we know the key is not installed, skip its own test login.
    const env = o.password ? { ...process.env, ...askpassEnv(o.password) } : process.env;
    const r = spawnSync("ssh-copy-id", ["-f", ...targetArgs(login), dest(login)], { stdio: o.password ? ["ignore", "inherit", "inherit"] : "inherit", env });
    if (r.status !== 0 || !(await canLogin(login))) fail("could not log in with the key — check host, user and password");
    ok("key installed");
  }
  return keyPath;
}

/** How to log in to a server: --host/--user/--port/--key, else what is saved for it. A new --host logs in as root. */
export function loginFrom(name: string, o: { host?: string; user?: string; port?: string; key?: string }, existing?: Server): Server {
  return {
    host: o.host ?? existing?.host ?? name,
    user: o.user ?? (o.host ? "root" : existing?.user),
    port: o.port ? checkInt(o.port, "--port", 1, 65535) : existing?.port,
    key: o.key ?? existing?.key,
  };
}

/**
 * The landfall config entry for <name> after a key login works, writing `Host <name>`
 * to the ssh config (created if missing) unless the user owns that alias.
 */
const showLines = (lines: string[]) => {
  for (const l of lines) console.log(c.dim("    ") + l);
};

export function serverEntry(
  name: string,
  login: Server,
  keyPath: string,
  o: { existing?: Server; sshConfig: boolean; ownAlias: boolean; port?: string; keyGiven?: boolean },
): Server {
  const eff = effectiveSsh(login);
  const entry: Server = { ...o.existing, host: login.host };
  if (o.sshConfig && !o.ownAlias) {
    const w = upsertHostBlock({ alias: name, hostname: eff.hostname, user: login.user ?? eff.user, port: eff.port, key: keyPath });
    ok(`${w.created ? "created" : "updated"} ${tildify(SSH_CONFIG)} with ${c.bold(`Host ${name}`)} — try \`ssh ${name}\``);
    showLines(w.block.split("\n"));
    entry.host = name;
    delete entry.user;
    delete entry.port;
    delete entry.key;
  } else {
    if (login.user) entry.user = login.user;
    if (o.port) entry.port = Number(o.port);
    // The user's own Host block does not offer the key that works: add it there, so plain `ssh <name>` works too.
    const missing = o.keyGiven || keyPath !== effectiveKey({ host: login.host });
    const edit = missing && o.ownAlias && o.sshConfig ? setIdentityFile(name, keyPath) : undefined;
    if (edit) {
      ok(`added the key to your ${c.bold(`Host ${name}`)} in ${tildify(edit.file)} ${c.dim(`(backup: ${tildify(edit.backup)})`)}`);
      showLines([...edit.removed.map((l) => c.red(`- ${l}`)), c.green(`+ ${edit.added}`)]);
      delete entry.key;
    } else if (missing) entry.key = tildify(keyPath);
    if (o.ownAlias) info(c.dim(`kept your own ~/.ssh/config entry for ${name}; lf logs in as ${entry.user ?? eff.user}`));
  }
  return entry;
}

/**
 * Makes landfall log in to a configured server as another user: in its own Host block when that names the
 * login, else in the server's entry (which wins over ~/.ssh/config).
 */
export async function switchLogin(name: string, server: Server, user: string) {
  const eff = effectiveSsh(server);
  const key = effectiveKey(server);
  const next: Server = { ...server };
  if (!server.user && key && hasManagedBlock(server.host)) upsertHostBlock({ alias: server.host, hostname: eff.hostname, user, port: eff.port, key });
  else next.user = user;
  if (next.admin === user) delete next.admin;
  await updateConfig((cfg) => {
    if (cfg.servers[name]) patchServer(cfg, name, server, next);
  });
}
