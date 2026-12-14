import fs from "node:fs";
import { defineCommand, serverOpt, splitAssignments } from "../cmd";
import { siteTarget } from "../target";
import { writeAtomic } from "../../core/lib/config";
import { secretUsers } from "../../core/site/compose-config";
import { SECRET_NAME, SECRETS_DIR } from "../../core/site/meta";
import { bytes } from "../../core/server/facts";
import { changeSite } from "../../core/site/apply";
import { composeCmd, liveConfig, readSecrets } from "../../core/site/live";
import { requireSite, siteDir } from "../../core/site/site";
import { envEntries, envView, maskedEnv, mergeEnv, parseEnvPairs, readEnvFile } from "../../core/site/dotenv";
import { shq, writeFileCmd } from "../../core/ssh/ssh";
import { c, confirmOverwrite, fail, info, ok, table, printJson } from "../../core/lib/term";

/** The site name and the KEY=VALUE pairs of `[name] [KEY=VALUE...]`, over the lines of --dotenv. */
async function namedPairs(pos: string[], dotenv: string | undefined, oneLine = false) {
  const {
    names: [n],
    pairs,
  } = splitAssignments(pos);
  return { n, set: { ...(dotenv ? await readEnvFile(dotenv) : {}), ...parseEnvPairs(pairs, oneLine) } };
}

export const sitesEnv = defineCommand({
  name: "env",
  tenant: true,
  group: "all",
  reads: (pos, o) => !pos.some((p) => p.includes("=")) && !o.unset && !o.dotenv,
  primaryWhen: (_, o) => o.pull !== undefined,
  args: "[name] [KEY=VALUE...]",
  summary: "Show or change a site's .env; services whose environment changed are recreated.",
  options: {
    server: serverOpt,
    unset: { type: "string", short: "u", multiple: true, desc: "remove KEY" },
    dotenv: { type: "string", desc: "also set the KEY=VALUE lines of this file; - reads stdin (keeps values out of ps)" },
    reveal: { type: "boolean", desc: "show the values (hidden by default)" },
    keys: { type: "boolean", desc: "list the variable names only" },
    json: { type: "boolean", desc: "machine-readable output (values only with --reveal)" },
    pull: { type: "string", desc: "write the site's .env to this local file (mode 600; - prints it)" },
  },
  async run(pos, o) {
    const { n, set } = await namedPairs(pos, o.dotenv, true);
    const { site, server } = siteTarget(n, o.server);
    const { env } = await requireSite(server, site, { deployed: "manage the .env of" });
    if (!Object.keys(set).length && !o.unset?.length) {
      if (o.pull === "-") return void process.stdout.write(env);
      if (o.pull) {
        await confirmOverwrite(o.pull, "pick another file");
        writeAtomic(o.pull, env, 0o600);
        fs.chmodSync(o.pull, 0o600);
        return ok(`wrote ${envEntries(env).length} variables of ${site} to ${o.pull}`);
      }
      if (o.json) return printJson(envView(env, o.reveal));
      if (o.keys)
        return void process.stdout.write(
          envEntries(env)
            .map((e) => e.key + "\n")
            .join(""),
        );
      if (!envEntries(env).length) return void process.stderr.write(c.dim("(empty)\n"));
      if (o.reveal) return void process.stdout.write(env);
      process.stdout.write(maskedEnv(env));
      return void process.stderr.write(c.dim("values hidden: --reveal shows them\n"));
    }
    const next = mergeEnv(env, set, o.unset ?? []);
    const keys = [...Object.keys(set), ...(o.unset ?? []).map((k: string) => `-${k}`)];
    await composeCmd(
      server,
      site,
      "up -d --wait --quiet-pull",
      `u=$(saved .env)
record ${shq(`env ${site} ${keys.join(" ")}`)} "cd ${siteDir(site)} && $u && cd -P current && dc up -d"
${writeFileCmd(".env", next, "600")}`,
    );
    ok(`updated env of ${site}`);
  },
});

export const sitesSecret = defineCommand({
  name: "secret",
  tenant: true,
  group: "all",
  reads: (pos, o) => !pos.some((p) => p.includes("=")) && !o.unset && !o.dotenv && !o.file,
  args: "[name] [NAME=VALUE...]",
  summary: "List or change a site's secret files; services read them at /run/secrets/<NAME>.",
  options: {
    server: serverOpt,
    unset: { type: "string", short: "u", multiple: true, desc: "remove NAME" },
    file: { type: "string", multiple: true, desc: "NAME=path: the content of a local file (keys, certificates)" },
    dotenv: { type: "string", desc: "also set the NAME=VALUE lines of this file; - reads stdin (keeps values out of ps)" },
    json: { type: "boolean", desc: "machine-readable list (names and sizes, never values)" },
    force: { type: "boolean", desc: "remove a secret its compose.yaml still uses" },
  },
  async run(pos, o) {
    const { n, set: pairs } = await namedPairs(pos, o.dotenv);
    const set = {
      ...pairs,
      ...Object.fromEntries(
        Object.entries(parseEnvPairs(o.file ?? [])).map(([k, f]) => {
          if (!fs.existsSync(f)) fail(`--file ${k}=${f}: no such file`);
          return [k, fs.readFileSync(f, "utf8")];
        }),
      ),
    };
    const unset: string[] = o.unset ?? [];
    for (const k of [...Object.keys(set), ...unset]) if (!SECRET_NAME.test(k)) fail(`"${k}" cannot name a secret: use letters, digits, _ . -`);
    const { site, server } = siteTarget(n, o.server);
    const changing = Object.keys(set).length > 0 || unset.length > 0;
    // Independent reads: one round trip's wait instead of three.
    const [{ meta, proxy }, have, config] = await Promise.all([
      requireSite(server, site, { deployed: "manage the secrets of" }),
      readSecrets(server, site),
      changing ? liveConfig(server, site) : undefined,
    ]);
    if (meta.kind === "static") fail(`${site} serves static files: it has no service to give a secret to`);

    if (!changing) {
      if (o.json) return printJson({ secrets: have });
      if (!have.length) return void process.stderr.write(c.dim(`(none) set one with: lf secret ${site} NAME=value\n`));
      return table(have.map((h) => [h.key, c.dim(bytes(h.size)), c.dim(`/run/secrets/${h.key}`)]));
    }

    const missing = unset.filter((k) => !have.some((h) => h.key === k));
    if (missing.length) fail(`${site} has no secret ${missing.join(", ")}`);
    const generated = meta.kind === "dockerfile" || meta.kind === "image";
    const used = secretUsers(config, unset);
    if (!generated && used.length && !o.force) fail(`${used.join(", ")} still use ${unset.join(", ")}: take it out of compose.yaml first, or pass --force`);
    // Same file, new content: compose sees no change, so whoever mounts it starts again to read it.
    const recreate = secretUsers(config, Object.keys(set));
    const files = {
      ...Object.fromEntries(Object.entries(set).map(([k, v]) => [`${SECRETS_DIR}/${k}`, v])),
      ...Object.fromEntries(unset.map((k) => [`${SECRETS_DIR}/${k}`, null])),
    };
    const keys = [...Object.keys(set), ...unset.map((k) => `-${k}`)];
    await changeSite(
      server,
      site,
      proxy,
      `secret ${site} ${keys.join(" ")}`,
      (m) => {
        if (!generated) return;
        const names = new Set([...(m.secrets ?? []), ...Object.keys(set)]);
        for (const k of unset) names.delete(k);
        m.secrets = [...names].sort();
        if (!m.secrets.length) delete m.secrets;
      },
      { files, recreate },
    );
    ok(`updated secrets of ${site}${recreate.length ? `, restarted ${recreate.join(", ")}` : ""}`);
    const unused = generated ? [] : Object.keys(set).filter((k) => !secretUsers(config, [k]).length);
    if (unused.length) {
      info("compose.yaml uses a secret once it names it, e.g.:");
      console.log(
        c.dim(
          [
            "services:",
            "  app:",
            `    secrets: [${unused.join(", ")}]`,
            "secrets:",
            ...unused.flatMap((k) => [`  ${k}:`, `    file: ./${SECRETS_DIR}/${k}`]),
          ].join("\n"),
        ),
      );
    }
  },
});
