import { S, http, plural, sv, tilde } from "../../lib/store";
import { expandHost, redirectHosts } from "../../../../core/traefik/redirects";
import { httpCert } from "../../../../core/traefik/cert-mode";
import type { Detected, ExposureCheck, GitInfo, Redeploy } from "../../lib/types";
import { loadGit } from "../../lib/api";
import { run } from "../../lib/jobs";
import { Btn, BtnGroup, Note, cx } from "../../ui/kit";
import { allows, hasRule, namesAt, ruleText } from "../../../../core/deploy/refs";
import { dialog, invalid, appNameError, words, domainOk, userError, passwordError, type Values } from "../../ui/dialog";
import { EnvTable, envUrl, NO_ENV_CHANGE, type EnvChange } from "../env";
import { DEPLOY_HOOKS, hookSource } from "../../../../core/app/hook-names";
import { hookChoice } from "../hooks";
import { defaultServer, mainDomain, tunnelOnly } from "./server-dialogs";
import { autoDomain, domainTaken, imageName, LOGIN_PAGE_HINT } from "./names";
import { DeployAside } from "./describe";
import { buildForm, buildLocalArgv, buildLocalField, buildsImages } from "./build-form";
import { openAfter } from "./deploy";
import { REACH_WORD, ReachDot, serverState } from "../shared";
import { type PickedRef, refArgs, refField } from "../pipeline/ref-picker";

interface DeployOpts {
  app?: Redeploy;
  upload?: boolean;
  files?: number;
  name?: string;
  /** An image deploy from an empty folder (deployImage): this machine's images, offered for the image field. */
  images?: string[];
  /** The server the form starts with, in place of the project's or the default: a drop on the map. */
  server?: string;
}

/**
 * Deploy a local folder (det from /api/fs or an upload). upload: a temporary folder, so no .landfall.json.
 * app: an existing app ({ server, name, domains }) this folder redeploys.
 */
export async function deployDialog(det: Detected, o: DeployOpts = {}) {
  const p = det.project;
  const re = o.app;
  const given = o.server ?? re?.server;
  // The default server only if it can take a deploy now; else the first that can.
  const def = defaultServer();
  const target = given ?? p?.server ?? (def && deployable(def) ? def : S.state.servers.find((s) => s.registered && serverState(s.name) === "ok")?.name) ?? "";
  // A group project deploys to its servers, also from an app or a drop on one of them; else to the one target.
  const group = p?.servers && (!given || p.servers.includes(given)) ? p.servers : target ? [target] : [];
  /** The servers picked, in order: the first is the primary. */
  const on = (v: Values) => v.servers as string[];
  const at = (v: Values) => on(v)[0];
  const name = re?.name ?? o.name ?? det.name;
  const image = det.kind === "image";
  /** Whether a deploy without a flag asks on the login page: what .landfall.json says, else what the app does now. */
  const hasForm = (server: string, app: string) => p?.auth?.form ?? !!S.overview[server]?.data?.apps.find((a) => a.meta.name === app)?.meta.form;
  // An image deploy without a name: the image's, as blog for ghcr.io/me/blog:1.2.
  const appName = (v: Values): string => v.name.trim() || (image ? imageName(v.image ?? "") : "");
  // A redeploy keeps the app's domains unless .landfall.json or the field names others.
  const keeps = re && !p?.domains ? re.domains : null;
  const keeping = (v: Values) => keeps && appName(v) === re?.name && at(v) === re?.server;
  const { fields: buildFields, argv: buildArgv, served } = buildForm(det);
  // An example's key with a value is only suggested (askable in core/app/env-vars): the CLI says it, the form leaves it out.
  const required = (det.required ?? []).filter((r) => r.example === undefined);
  // What the app's .env on the server has (names only): read for the target the dialog opens with.
  // None there, or the server not answering: nothing is claimed to be kept.
  const has = new Set<string>();
  if (required.length && (re || p?.server)) {
    const d = await http<{ vars: { key: string; length: number }[] }>(envUrl(target, name, false)).catch(() => undefined);
    for (const x of d?.vars ?? []) if (x.length) has.add(x.key);
  }
  const seeds = det.seeds ?? [];
  const sameTarget = (v: Values) => appName(v) === name && at(v) === target;
  // A static site has no .env; the mode field, when there is one, says which it deploys as.
  const hasEnv = (v: Values) => (v.mode || (det.kind === "static" ? "static" : "node")) === "node";
  const builds = (v: Values) => hasEnv(v) && buildsImages(det);
  /** What the domains field deploys to, as the CLI expands it: [domains] or an error. */
  const addresses = (v: Values): [string[], string?] => {
    const main = mainDomain(at(v));
    const typed = words(v.domains);
    if (!typed.length) return [keeping(v) ? keeps! : [appName(v) && autoDomain(at(v), appName(v))].filter(Boolean)];
    const out = typed.map((d) => expandHost(d, main));
    if (out.includes(undefined)) return [[], `@ means the main domain, and ${at(v)} has none`];
    const bad = out.find((d) => !domainOk(d!));
    if (bad) return [out as string[], `Not a domain: ${bad}`];
    return [out as string[], out.map((d) => domainTaken(at(v), d!)).find(Boolean)];
  };
  const hooks = hookChoice(det.hooks?.run, DEPLOY_HOOKS, "deploy", `From ${hookSource(det.hooks?.pm).file}.`);
  // What the deploy redirects without --redirect: .landfall.json's, else the app's.
  const savedRedirects = (p?.redirects ?? re?.redirects ?? []).join(" ");
  const sends = p?.sendImage === true ? "send" : p?.sendImage === false ? "pull" : "";
  // A git checkout: deploy its working tree, as always, or a clean export of a branch or tag (lf deploy --ref/--tag).
  // And what lf exposure check finds in the upload: shown beside the form, so nothing risky goes out unnoticed.
  const [g, x] = await Promise.all([
    o.upload || o.images ? undefined : loadGit(det.path, true),
    o.images ? undefined : http<ExposureCheck>(`/api/exposure?path=${encodeURIComponent(det.path)}`).catch(() => undefined),
  ]);
  const source = g?.repo ? sourceFields(g) : undefined;
  dialog({
    title: re ? `Redeploy ${name}` : name ? `Deploy ${name}` : "Deploy a Docker image",
    text:
      (o.images
        ? "Runs an image as an app. Not remembered here: Redeploy on the app asks for the image again."
        : o.upload
          ? `Uploaded ${plural(o.files ?? 0, "file")}. Not remembered: drop it again to redeploy.`
          : `From ${tilde(det.path)}${p ? " (settings from .landfall.json)" : ""}`) +
      (re ? `\nGoes live as a new release of ${name} on ${re.server}: volumes keep their data, and Roll back returns to the current one.` : ""),
    aside: <DeployAside d={det} g={g} x={x} />,
    sidebar: true,
    fields: [
      ...(source ? [source] : []),
      ...(image
        ? [
            {
              legend: "Image",
              fields: [
                {
                  name: "image",
                  label: "Image",
                  value: p?.image ?? "",
                  mono: true,
                  placeholder: "ghcr.io/you/app:1.2",
                  suggest: o.images,
                  required: "Which image? For example ghcr.io/you/app:1.2",
                  check: (x: string) => /\s/.test(x) && "One image reference, without spaces",
                  hint: "Public, from a registry the server is logged in to (Registries in the server's settings), or one only this machine's Docker has.",
                },
                {
                  name: "send",
                  label: "How the server gets it",
                  type: "select" as const,
                  value: sends,
                  options: [
                    { value: "", label: "Pull it, or send it when only this machine has it" },
                    { value: "send", label: "Send it from this machine (docker save)" },
                    { value: "pull", label: "Pull it on the server" },
                  ],
                  hint: "Sending needs no registry: this machine's Docker saves the image and the server loads it. lf deploy --send-image",
                },
              ],
            },
          ]
        : []),
      {
        legend: "App",
        fields: [
          {
            name: "name",
            label: "App name",
            value: name,
            required: !image && "Give the app a name",
            placeholder: image ? "the image's name" : undefined,
            check: (x: string) => x && appNameError(x),
            preview: (v: Values) => !v.name.trim() && appName(v) && `→ ${appName(v)}`,
            hint: re ? "Another name deploys a new app." : "",
          },
          {
            name: "servers",
            label: "Servers",
            type: "custom",
            value: group,
            check: (x: string[]) => !x.length && "Pick a server",
            render: (x: string[], set: (v: string[]) => void) => <ServerPicker value={x} set={set} group={p?.servers} det={det} />,
          },
        ],
      },
      {
        legend: "Address",
        when: served,
        fields: [
          {
            name: "domains",
            label: "Domains",
            value: (p?.domains ?? []).join(" "),
            off: (v) => v.noDomain,
            placeholder: keeps ? keeps.join(" ") || "none" : "empty: the address below",
            hint: mainDomain(target)
              ? "A bare name like blog is under the main domain, @ is the main domain itself. Others need an A record pointing at the server."
              : "Own domains need an A record pointing at the server.",
            check: (_, v) => addresses(v)[1],
            preview: (v) => {
              const [out, bad] = addresses(v);
              return bad ? "" : out.length ? `→ ${out.map((d) => `https://${d}`).join("  ")}` : "→ no domain: tunnel only";
            },
          },
          {
            name: "noDomain",
            label: "No domain: reach it through a tunnel only",
            type: "check",
            value: p?.domains ? !p.domains.length : re ? false : !!tunnelOnly(target),
            hint: "Nothing is served on the internet. Give it a domain later with Edit on the app.",
          },
          {
            name: "redirects",
            label: "Redirect to the first domain",
            value: savedRedirects,
            off: (v) => v.noDomain,
            placeholder: "www",
            hint: "Hosts that answer with a permanent redirect, path and query kept. www = www.<first domain>. lf deploy --redirect",
            check: (x, v) => {
              const bad = words(x).find((d) => !domainOk(d) && !/^[a-z0-9-]+$/i.test(d));
              if (bad) return `Not a domain: ${bad}`;
              const [out] = addresses(v);
              const both = redirectHosts(words(x), out[0]).find((d) => out.includes(d));
              return both && `${both} is a domain of the app: it cannot also redirect`;
            },
          },
        ],
      },
      ...buildFields,
      {
        legend: "Images",
        when: builds,
        fields: [{ ...buildLocalField(det), label: "Build them on this machine, not on the server" }],
      },
      // A folder left out of the upload, named like a volume: what the volume should hold (lf deploy --fill-volumes).
      ...(seeds.length
        ? [
            {
              legend: "Volumes",
              when: hasEnv,
              note: "Volumes keep their data across deploys and rollbacks. Back up, push and pull them in the app's Volumes box.",
              fields: [
                {
                  name: "fill",
                  type: "check" as const,
                  value: true,
                  label: `Fill ${seeds.join(", ")} with ${seeds.map((f) => `./${f}`).join(", ")} while empty`,
                  hint: `Left out of the upload. Only an empty volume is filled: data already there stays. lf deploy --fill-volumes`,
                },
              ],
            },
          ]
        : []),
      ...(required.length
        ? [
            {
              legend: "Environment",
              note: `What ${[...new Set(required.map((r) => r.from))].join(" and ")} asks for, set in the app's .env on the server. Your local .env is sent only for what is left empty here and the server's lacks.`,
              fields: required.map((r) => ({
                name: `env_${r.name}`,
                label: r.name,
                type: "password" as const,
                mono: true,
                hint: [
                  r.message,
                  has.has(r.name) ? "Empty: keeps the value the server's .env has." : r.local ? "Empty: your local .env's value." : r.optional && "Optional.",
                ]
                  .filter(Boolean)
                  .join(". "),
                check: (x: string, v: Values) =>
                  /[\r\n]/.test(x)
                    ? "One line: put multi-line text in a secret"
                    : // Compose would refuse to start without it.
                      !x && r.strict && !r.local && !has.has(r.name) && sameTarget(v) && (r.message || `${r.from} needs ${r.name}`),
              })),
            },
          ]
        : []),
      {
        legend: "More variables",
        collapsed: true,
        when: hasEnv,
        note: "Also set in the app's .env, e.g. SPRING_PROFILES_ACTIVE=prod or NODE_ENV=production. Change it later with Edit on the app.",
        fields: [
          {
            name: "env",
            type: "custom",
            value: NO_ENV_CHANGE,
            check: (x: EnvChange) => x.bad,
            render: (_: EnvChange, set: (v: EnvChange) => void) => <EnvTable n={target} onChange={set} />,
          },
        ],
      },
      ...hooks.fields,
      {
        legend: "Visitor login",
        note: p?.auth?.users?.length
          ? `.landfall.json sets ${plural(p.auth.users.length, "login")} on each deploy. One you type here is added, or replaces that user's.`
          : "Optional: visitors log in before they see the app. Edit on the app changes it later.",
        when: served,
        fields: [
          {
            row: [
              { name: "authUser", label: "User", value: "admin", placeholder: "admin", check: (x, v) => v.authPassword && userError(x || "admin") },
              { name: "authPassword", label: `Password (${S.state.rules.minPassword}+ characters)`, type: "password", check: (x) => x && passwordError(x) },
            ],
          },
          {
            name: "authForm",
            label: "Ask on a login page",
            type: "check",
            value: hasForm(target, name),
            when: (v: Values) => !!v.authPassword,
            hint: LOGIN_PAGE_HINT,
          },
        ],
      },
    ],
    ok: re ? "Redeploy" : "Deploy",
    command: (v) => {
      const r = argvOf(v);
      return Array.isArray(r) ? r : undefined;
    },
    onOk: (v) => {
      const r = argvOf(v);
      if (!Array.isArray(r)) return r;
      run(r, { server: on(v).join(","), cwd: det.path, after: openAfter });
    },
  });
  /** The lf deploy command the form's values make, or the field that stops it. */
  function argvOf(v: Values): string[] | ReturnType<typeof invalid> {
    const n = appName(v);
    if (!n) return invalid("name", "Give the app a name");
    if (appNameError(n)) return invalid("name", `${n} is no app name: lowercase letters, digits and dashes`);
    const argv = ["deploy", "-y", ...sv(on(v).join(",")), "-n", n];
    if (partial(on(v), p?.servers)) argv.push("--partial");
    if (image) {
      const ref = v.image.trim();
      if (ref !== p?.image) argv.push("--image", ref);
      if (v.send && v.send !== sends) argv.push(v.send === "send" ? "--send-image" : "--no-send-image");
    }
    if (served(v)) {
      const domains = words(v.domains);
      // The server's default would leave it unrouted though the box is unticked.
      if (!v.noDomain && !domains.length && !p?.domains?.length && !keeping(v) && tunnelOnly(at(v)))
        return invalid("domains", `${at(v)} gives new apps no domain: name one, or tick No domain`);
      argv.push(...(v.noDomain ? ["--no-domain"] : domains.flatMap((d) => ["-d", d])));
      const redirects = words(v.redirects);
      if (!v.noDomain && redirects.join(" ") !== savedRedirects)
        argv.push(...(redirects.length ? redirects.flatMap((d) => ["--redirect", d]) : ["--no-redirect"]));
    }
    argv.push(...buildArgv(v));
    for (const r of required) if (v[`env_${r.name}`]) argv.push("-e", `${r.name}=${v[`env_${r.name}`]}`);
    if (hasEnv(v)) for (const [k, x] of Object.entries((v.env as EnvChange).set)) argv.push("-e", `${k}=${x}`);
    // Only what the server's .env lacks: the CLI never sends the rest of the local .env.
    if (required.some((r) => r.local && !v[`env_${r.name}`])) argv.push("--local-env");
    if (seeds.length && hasEnv(v) && v.fill) argv.push("--fill-volumes");
    if (builds(v)) argv.push(...buildLocalArgv(det, v));
    // The login counts once there is a password; the user defaults to admin.
    if (served(v) && v.authPassword) argv.push("--auth-user", v.authUser.trim() || "admin", "--auth-password", v.authPassword);
    if (served(v) && v.authPassword && !!v.authForm !== hasForm(at(v), n)) argv.push(v.authForm ? "--auth-form" : "--no-auth-form");
    // An upload or an image's empty folder is thrown away: nothing to save .landfall.json in.
    if (o.upload || o.images) argv.push("--no-save");
    argv.push(...hooks.skip(v));
    if (source && v.source === "ref") argv.push(...refArgs(v.ref as PickedRef));
    return argv;
  }
}

/** Not known to be down, refused or behind: a deploy there can start. Not checked yet counts as yes. */
const deployable = (n: string) => {
  const st = serverState(n);
  return !st || st === "ok";
};

/** One server of the project's group: lf deploy --partial, which leaves the others behind. */
const partial = (on: string[], group?: string[]) => !!group && group.length > 1 && on.length === 1 && group.includes(on[0]);

/**
 * The servers a deploy goes to, in the order picked: the first is the primary (pinned services run there).
 * Several make a group; what lf deploy refuses for one is said before the start.
 */
function ServerPicker({ value, set, group, det }: { value: string[]; set: (v: string[]) => void; group?: string[]; det: Detected }) {
  const toggle = (n: string) => set(value.includes(n) ? value.filter((x) => x !== n) : [...value, n]);
  const several = value.length > 1;
  // lf deploy's rule: a service with its own certificate (not tls: lb) gets it by HTTP challenge on the server DNS points at only.
  const own = det.kind !== "compose" || !!det.analysis?.ownCerts;
  const http = several && own ? value.filter((n) => httpCert(S.state.servers.find((s) => s.name === n)?.saved ?? {})) : [];
  const kept = several ? (det.analysis?.groupKept ?? []) : [];
  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Servers">
        {S.state.servers.map((s) => {
          const i = value.indexOf(s.name);
          const st = serverState(s.name);
          // A server that cannot take the deploy cannot be picked; one picked already can still be taken out.
          const off = i < 0 && !deployable(s.name);
          return (
            <Btn
              key={s.name}
              cls={cx("sm", i >= 0 && "primary")}
              aria-pressed={i >= 0}
              disabled={off}
              title={off && st ? `${s.name}: ${REACH_WORD[st]}` : undefined}
              on={() => toggle(s.name)}
            >
              <ReachDot n={s.name} className="mr-1.5" />
              {s.name}
              {several && i === 0 && " · primary"}
            </Btn>
          );
        })}
      </div>
      <span className="text-sm text-dim">
        {several
          ? `A group: the same app on ${value.length} servers, ${value[0]} first. lf deploy -s ${value.join(",")}`
          : partial(value, group)
            ? `Only ${value[0]} of ${group!.join(", ")} (--partial): the others keep the release they run; lf sync brings them in line.`
            : "Pick more to run it on several servers."}
      </span>
      {http.length > 0 && (
        <Note kind="warn">
          {http.join(", ")} {http.length > 1 ? "get" : "gets"} certificates by HTTP challenge: only the server DNS points at would get one, so a deploy with
          domains is refused. Put an edge in front (lf edge add), mark the routed services <code>tls: lb</code> behind your own load balancer, or set up a DNS
          challenge under Traefik → Certificates on{" "}
          {http.map((n, i) => (
            <span key={n}>
              {i > 0 && ", "}
              <a href={`#/${encodeURIComponent(n)}/traefik`}>{n}</a>
            </span>
          ))}
          .
        </Note>
      )}
      {kept.length > 0 && (
        <Note kind="warn">
          Each server would hold its own copy, so lf deploy refuses: {kept.join("; ")}. Pin the service that owns it to the primary (
          <code>x-landfall.server: primary</code>), keep the data outside the servers, or mark a volume <code>x-landfall: {"{ local: true }"}</code> if each
          server may start empty.
        </Note>
      )}
      {several && <span className="text-sm text-dim">A group does not autodeploy: Deploy from CI (lf ci init) writes a job that deploys every server.</span>}
    </div>
  );
}

/** Why the project's git rule refuses the working tree (lf deploy without --ref), if it does. */
function treeRefused(g: GitInfo): string | undefined {
  const repo = g.repo!;
  const rule = g.rules[""];
  if (!hasRule(rule)) return undefined;
  if (!allows(rule, namesAt(repo.sha, g.refs, [{ name: repo.branch, kind: "branch" }])))
    return `The project deploys ${ruleText(rule)}; ${repo.branch ? `HEAD on ${repo.branch}` : "HEAD"} is not one`;
  if (rule.requireClean && repo.dirty) return `The project deploys only committed files, and ${plural(repo.dirty, "file")} changed: commit them or pick a ref`;
  return undefined;
}

/** The deploy form's Source section: the working tree, or a branch or tag of the checkout. */
function sourceFields(g: GitInfo) {
  const repo = g.repo!;
  const refused = treeRefused(g);
  const rule = g.rules[""];
  const tree = `Working tree${repo.dirty ? ` (${plural(repo.dirty, "change")})` : ""}`;
  return {
    legend: "Source",
    fields: [
      {
        name: "source",
        label: "Deploy",
        type: "custom" as const,
        value: refused ? "ref" : "tree",
        render: (x: string, set: (v: string) => void) => (
          <div className="grid gap-1">
            <BtnGroup label="What to deploy">
              <Btn cls={cx("sm", x === "tree" && "primary")} aria-pressed={x === "tree"} disabled={!!refused} title={refused} on={() => set("tree")}>
                {tree}
              </Btn>
              <Btn cls={cx("sm", x === "ref" && "primary")} aria-pressed={x === "ref"} on={() => set("ref")}>
                Git ref
              </Btn>
            </BtnGroup>
            <span className="text-sm text-dim">
              {x === "tree"
                ? `The folder as it is now, on ${repo.branch ?? "a detached HEAD"}${repo.dirty ? ", uncommitted changes included" : ""}.`
                : (refused ?? "A clean copy of a commit: nothing uncommitted, nothing ignored.")}
            </span>
          </div>
        ),
      },
      refField(g.refs, rule, { when: (v: Values) => v.source === "ref", hint: hasRule(rule) ? `The project deploys ${ruleText(rule)}.` : undefined }),
    ],
  };
}
