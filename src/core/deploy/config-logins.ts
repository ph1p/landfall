// The logins .landfall.json names ("auth"): their ${VARIABLES} filled in, and the htpasswd lines a deploy gives the app.
import fs from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import bcrypt from "bcryptjs";
import { checkLoginName, MIN_PASSWORD } from "../lib/config";
import { PROJECT_FILE, type ProjectConfig } from "../lib/project";
import { fail } from "../lib/term";
import { DEFAULT_USER, htpasswd, loginUser } from "../traefik/traefik";

const WHERE = `${PROJECT_FILE}: auth`;

/** A login of the project file. `missing`: variables of its password that are not set here. */
export interface ConfigLogin {
  user: string;
  password: string;
  missing: string[];
  /** The password stands in the file itself. */
  plain: boolean;
}

/** The app's htpasswd lines with `login` in place of that user's old one. */
export function withLogin(auth: string[] | undefined, login?: string): string[] | undefined {
  if (!login || auth?.includes(login)) return auth;
  const user = loginUser(login);
  return [...(auth ?? []).filter((l) => loginUser(l) !== user), login];
}

/** This shell's variables, then those of the project's .env. An empty one counts as not set: CI passes a missing secret so. */
function variables(dir: string): (name: string) => string | undefined {
  let file: NodeJS.Dict<string> | undefined;
  const read = () => {
    try {
      return parseEnv(fs.readFileSync(join(dir, ".env"), "utf8"));
    } catch {
      return {};
    }
  };
  return (name) => process.env[name] || (file ??= read())[name] || undefined;
}

/** The logins of a project, except those of `skip` (named on the command line). `dir`: the folder whose .env has the variables. */
export function configLogins(auth: ProjectConfig["auth"], dir: string, skip?: string): ConfigLogin[] {
  if (auth === undefined) return [];
  if (!auth || typeof auth !== "object" || Array.isArray(auth))
    fail(`${WHERE} must be an object, like { "users": [{ "user": "anna", "password": "\${ANNA_PASSWORD}" }], "form": true }`);
  if (auth.form !== undefined && typeof auth.form !== "boolean") fail(`${WHERE}.form must be true or false`);
  if (auth.users !== undefined && !Array.isArray(auth.users)) fail(`${WHERE}.users must be a list of { "user", "password" }`);
  const value = variables(dir);
  const seen = new Set<string>();
  const out: ConfigLogin[] = [];
  for (const [i, u] of (auth.users ?? []).entries()) {
    const at = `${WHERE}.users[${i}]`;
    if (!u || typeof u.password !== "string" || !u.password || (u.user !== undefined && typeof u.user !== "string"))
      fail(`${at} needs a "password" and may have a "user", both as text`);
    const fill = (text: string) => {
      const missing: string[] = [];
      const filled = text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => value(name) ?? (missing.push(name), ""));
      return { filled, missing };
    };
    const user = fill(u.user ?? DEFAULT_USER);
    if (user.missing.length) fail(`${at}.user: ${user.missing.join(", ")} is not set, in this shell or in .env`);
    checkLoginName(user.filled, `${at}.user`);
    if (seen.has(user.filled)) fail(`${WHERE}.users names ${user.filled} twice`);
    seen.add(user.filled);
    if (user.filled === skip) continue;
    const password = fill(u.password);
    if (!password.missing.length && password.filled.length < MIN_PASSWORD)
      fail(`${at}: the password of ${user.filled} needs at least ${MIN_PASSWORD} characters`);
    out.push({ user: user.filled, password: password.filled, missing: password.missing, plain: !/\$\{[A-Za-z_][A-Za-z0-9_]*\}/.test(u.password) });
  }
  return out;
}

/**
 * The htpasswd lines to set for these logins on every server of `apps` (their current lines). An unchanged password keeps
 * its line: a new hash would end that user's sessions on each deploy. A login whose variable is not set here keeps the one
 * the app has, so a teammate or CI can deploy without it; `kept` names those.
 */
export async function loginLines(logins: ConfigLogin[], apps: { server: string; auth?: string[] }[]): Promise<{ lines: string[]; kept: ConfigLogin[] }> {
  const lines: string[] = [];
  const kept: ConfigLogin[] = [];
  for (const l of logins) {
    const have = apps.map((a) => a.auth?.find((x) => loginUser(x) === l.user));
    if (l.missing.length) {
      const without = apps.filter((_, i) => !have[i]).map((a) => a.server);
      if (without.length)
        fail(
          `${WHERE}: the password of ${l.user} needs ${l.missing.join(", ")}, set in this shell or in .env: ${without.join(", ")} has no login ${l.user} yet`,
        );
      kept.push(l);
      continue;
    }
    let line: string | undefined;
    for (const x of new Set(have)) if (x && (await bcrypt.compare(l.password, x.slice(l.user.length + 1)))) line ??= x;
    lines.push(line ?? (await htpasswd(l.user, l.password)));
  }
  return { lines, kept };
}
