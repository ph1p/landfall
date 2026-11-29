// A deploy's .env on each server: what the deploy sets, and what the project wants that the server lacks.
import { askable, missingVars, wantedVars } from "../../../core/site/env-vars";
import { dotenvLines, localEnv, mergeEnv, parseEnvPairs } from "../../../core/site/dotenv";
import { type SiteKind } from "../../../core/site/meta";
import { askSecret, c, fail, info, interactive } from "../../../core/lib/term";

type EnvPlan = {
  name: string;
  kind: SiteKind;
  /** The project folder the compose files and the local .env are read from. */
  root: string;
  /** The compose files the release runs, for the ${NAME:?} they want. */
  files: string[];
  /** An app beside a compose file: its example .env counts too. */
  app: boolean;
  /** A group: messages say which server. */
  group: boolean;
  /** -e pairs, --dotenv's text, --local-env. */
  env?: string[];
  dotenv?: Record<string, string>;
  localEnv?: boolean;
};

/**
 * Each server's .env, one call per server: undefined when the deploy changes nothing in it. What is asked for is
 * asked once, on the first server, and given to the others.
 */
export function envAsker(p: EnvPlan) {
  const answered: Record<string, string> = {};
  return async (prevEnv: string, exists: boolean, at: string, first: boolean) => {
    const { name } = p;
    let env: string | undefined;
    if (p.env?.length || p.dotenv) {
      env = prevEnv;
      if (p.dotenv) env = mergeEnv(env, p.dotenv);
      if (p.env?.length) env = mergeEnv(env, parseEnvPairs(p.env, true));
    }
    // What the project wants in its .env (compose's ${NAME:?}, an example .env's keys): asked for here,
    // or said before the upload rather than by compose or the app after it. A static site has no .env.
    if (p.kind === "static") return env;
    let missing = missingVars(wantedVars(p.root, p.files, { app: p.app }), parseEnvPairs(dotenvLines(env ?? prevEnv ?? "")));
    // The local .env is never sent as a whole: only what the project asks for and the server lacks, and only when told.
    const local = localEnv(p.root);
    if (p.localEnv) {
      const from = missing.filter((v) => local[v.name]);
      if (from.length) {
        env = mergeEnv(env ?? prevEnv ?? "", Object.fromEntries(from.map((v) => [v.name, local[v.name]])));
        if (first) info(c.dim(`from your local .env: ${from.map((v) => v.name).join(", ")}`));
        missing = missing.filter((v) => !from.includes(v));
      }
    }
    const fix = (vars: typeof missing) =>
      `deploy with ${vars.map((v) => `-e ${v.name}=…`).join(" ")} (or --dotenv${vars.some((v) => local[v.name]) ? ", --local-env" : ""})${exists ? `, or set it first: lf env -s ${at} ${name} ${vars[0].name}=…` : ""}`;
    const named = (vars: typeof missing) => [...Map.groupBy(vars, (v) => v.from)].map(([f, vs]) => `${vs.map((v) => v.name).join(", ")} (${f})`).join(", ");
    const needed = missing.filter((v) => !v.optional);
    if (needed.length && !interactive()) fail(`${name}'s .env on ${at} needs ${named(needed)}: ${fix(needed)}`);
    // An example's empty keys are asked for once (an empty answer keeps them asked no more); with -y only said.
    const asked = missing.filter((v) => askable(v) && (!v.optional || interactive()));
    const set: Record<string, string> = {};
    for (const v of asked) {
      if (v.name in answered) {
        set[v.name] = answered[v.name];
        continue;
      }
      const hint = local[v.name] ? " (empty: your local .env's)" : v.optional ? " (empty: none)" : "";
      set[v.name] = (await askSecret(`${v.name} for ${name}'s .env${v.message ? ` (${v.message})` : ""}${hint && c.dim(hint)}:`)) || local[v.name] || "";
      if (v.strict && !set[v.name]) fail(`${v.from} needs a value for ${v.name}`);
      answered[v.name] = set[v.name];
    }
    if (asked.length) env = mergeEnv(env ?? prevEnv ?? "", set);
    const unset = missing.filter((v) => !asked.includes(v));
    if (unset.length) info(c.dim(`not in ${name}'s .env${p.group ? ` on ${at}` : ""}: ${named(unset)}; ${fix(unset)}`));
    return env;
  };
}
