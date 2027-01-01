import { S, plural, tilde } from "../lib/store";
import type { Detected, Dns, Overview, AppStatus } from "../lib/types";
import { fetchInto, go, refreshState } from "../lib/api";
import { run, ifOk } from "../lib/jobs";
import { copy, toast } from "../ui/toast";
import { Btn, Dot } from "../ui/kit";
import { confirmDlg, dialog, domainOk, passwordError, promptDlg, userError, words, type Spec, type Values } from "../ui/dialog";
import { autoDomain, domainTaken, LOGIN_PAGE_HINT, ownDomains } from "./flows/names";
import { browse, openAfter } from "./flows/deploy";
import { buildForm, buildLocalArgv, buildLocalField, buildsImages } from "./flows/build-form";
import { mainDomain } from "./flows/server-dialogs";
import { Copy } from "lucide-react";
import { expandHost, redirectHosts } from "../../../core/traefik/redirects";
import { hasLogins } from "../../../core/app/meta";
import { DEPLOY_HOOKS } from "../../../core/app/hook-names";
import { hookChoice } from "./hooks";
import { whereChoice } from "./group/where";
import { EnvTable, NO_ENV_CHANGE, type EnvChange } from "./env";

// ---- domains & login ---------------------------------------------------------

/** What answers a host now, other than `app`: another app, or a server redirect. */
const servedByOther = (n: string, app: string, d: string): string | undefined => {
  const o = S.overview[n]?.data;
  return (
    o?.apps.find((s) => s.meta.name !== app && s.domains.includes(d))?.meta.name ??
    (o?.redirects.list.some((r) => r.host === d) ? "A server redirect" : undefined)
  );
};

/**
 * Everything about an app in one form: its domains, login, environment and, deployed from here, how it builds.
 * Each section that changed runs its own lf command, one after the other; a build change redeploys.
 */
export function appSettings(n: string, app: AppStatus) {
  const m = app.meta;
  const proj = m.adopted ? undefined : (S.state.projects ?? []).find((p) => p.server === n && p.name === m.name);
  if (!proj) return settingsDialog(n, app);
  delete S.det[proj.path];
  browse(proj.path).then(
    (x) => settingsDialog(n, app, proj.path, x.detected, proj.environment),
    () => settingsDialog(n, app),
  );
}

/** The values a form starts with. */
const defaults = (specs: Spec[]): Values =>
  Object.assign(
    {},
    ...specs.map((x) => ("fields" in x ? defaults(x.fields) : "row" in x ? defaults(x.row) : { [x.name]: x.value ?? (x.type === "check" ? false : "") })),
  );

function settingsDialog(n: string, app: AppStatus, path?: string, det?: Detected, environment?: string) {
  const { meta: m, main: svc } = app;
  const name = m.name;
  const managed = !m.adopted;
  const main = mainDomain(n);
  const free = autoDomain(n, name);
  const ips = S.dns[n]?.data?.ips ?? [];
  const users = (m.auth ?? []).map((a) => a.split(":")[0]);
  const hasLogin = (v: Values) => !!v.password || hasLogins(m);
  const own = ownDomains(n);
  const build = det && buildForm(det);
  const served = (v: Values) => !build || build.served(v);
  // The untouched form already asks for flags (a detected build not yet saved): only a change from them redeploys.
  const untouched = build ? build.argv(defaults(build.fields)).join("\0") : "";
  // Where the images build (lf deploy --build-local): only for a folder that builds some, deployed as an app.
  const images = (v: Values) => !!det && buildsImages(det) && (v.mode || (det.kind === "static" ? "static" : "node")) === "node";
  const local = (v: Values) => (det && images(v) ? buildLocalArgv(det, v) : []);
  const rebuilds = (v: Values) => !!build && (build.argv(v).join("\0") !== untouched || local(v).length > 0);
  const hooks = hookChoice(det?.hooks?.run, DEPLOY_HOOKS, "deploy", "A build change redeploys.");
  const where = whereChoice(name, n);
  // The domains the form asks for, as lf domains expands them: @ = the main domain, a bare name = a subdomain of it.
  const nextDomains = (v: Values) => {
    if (v.noDomain) return [];
    const next = words(v.domains).map((d) => expandHost(d, main) ?? d);
    if (v.free) next.push(free);
    if (v.apex) next.push(main!);
    return [...new Set(next)];
  };
  dialog({
    title: `Edit ${name}`,
    text: `On ${n}${path ? `, deployed from ${tilde(path)}${environment ? ` as its ${environment} environment` : ""}` : ""}. Saving runs one lf command per changed section${build ? "; a build change redeploys" : ""}.`,
    sidebar: true,
    fields: [
      ...where.fields,
      svc && {
        legend: "Domains",
        when: served,
        note: `Each domain needs an A record pointing at ${ips.join(", ") || "the server"}. Traefik fetches the certificate once it resolves.`,
        fields: [
          {
            name: "domains",
            label: "Domains (space separated)",
            value: m.domains.join(" "),
            mono: true,
            off: (v: Values) => v.noDomain,
            hint:
              [main && `@ means ${main}, a bare name a subdomain of it.`, own && `Yours to route: ${own.join(", ")}.`].filter(Boolean).join(" ") || undefined,
            check: (x: string) =>
              words(x)
                .map((d) =>
                  expandHost(d, main) === undefined
                    ? "@ means the main domain, and this server has none"
                    : !domainOk(expandHost(d, main)!)
                      ? `Not a domain: ${d}`
                      : domainTaken(n, expandHost(d, main)!),
                )
                .find(Boolean) || undefined,
          },
          {
            name: "redirects",
            label: "Redirect to the first domain (space separated)",
            value: (m.redirects ?? []).join(" "),
            mono: true,
            placeholder: "www",
            off: (v: Values) => v.noDomain,
            hint: "These answer with a permanent redirect to the first domain, path and query kept. www means www.<first domain>.",
            check: (x: string, v: Values) => {
              const next = nextDomains(v);
              const first = next[0];
              const bad = words(x).find((d) => !domainOk(d) && !/^[a-z0-9-]+$/i.test(d));
              if (bad) return `Not a domain: ${bad}`;
              const both = redirectHosts(words(x), first).find((d) => next.includes(d));
              if (both) return `${both} is a domain of the app: take it out there to redirect it`;
              if (words(x).length && !first) return "Redirects need a domain to point at";
            },
          },
          {
            name: "noDomain",
            label: "No domain: reach it through a tunnel only",
            type: "check",
            value: !m.domains.length,
            hint: "Nothing is served on the internet; the app keeps running. Open via tunnel reaches it.",
          },
          main &&
            !m.domains.includes(main) && {
              name: "apex",
              label: `Also serve ${main}`,
              type: "check",
              value: false,
              when: (v: Values) => !v.noDomain,
              hint: servedByOther(n, name, main) ? `${servedByOther(n, name, main)} serves it now and hands it over.` : "The main domain itself.",
            },
          free &&
            !m.domains.includes(free) && {
              name: "free",
              label: main ? `Also add ${free}` : `Also add the free address ${free}`,
              type: "check",
              value: false,
              when: (v: Values) => !v.noDomain,
              hint: main ? `Under the main domain: works once *.${main} points at the server.` : "Works right away, no DNS setup.",
            },
        ].filter(Boolean),
      },
      managed && {
        legend: "Visitor login",
        when: served,
        note: users.length
          ? `Visitors log in as ${users.join(", ")}. A new password for an existing user changes theirs.`
          : "Optional: visitors log in before they see the app.",
        fields: [
          { name: "off", label: "Remove the login: the app is public again", type: "check", value: false, when: () => users.length },
          {
            row: [
              {
                name: "user",
                label: "User",
                value: users[0] ?? "admin",
                off: (v: Values) => v.off,
                check: (x: string, v: Values) => v.password && userError(x || "admin"),
              },
              {
                name: "password",
                label: `Password (${S.state.rules.minPassword}+ characters)`,
                type: "password",
                placeholder: users.length ? "unchanged" : "none",
                off: (v: Values) => v.off,
                check: (x: string) => x && passwordError(x),
              },
            ],
          },
          {
            name: "form",
            label: "Ask on a login page",
            type: "check",
            value: !!m.form,
            when: (v: Values) => !v.off && hasLogin(v),
            hint: LOGIN_PAGE_HINT,
          },
        ],
      },
      managed && {
        legend: "Environment",
        note: `The app's .env on the server. Saving runs lf env ${name}, which recreates the services whose variables changed.`,
        fields: [
          {
            name: "env",
            type: "custom",
            value: NO_ENV_CHANGE,
            check: (x: EnvChange) => x.bad,
            render: (_: EnvChange, set: (v: EnvChange) => void) => <EnvTable n={n} app={name} onChange={set} />,
          },
        ],
      },
      managed &&
        m.kind !== "static" && {
          legend: "Secrets",
          note:
            (m.kind === "compose"
              ? "Files in the app's .secrets folder; compose.yaml mounts one with secrets: NAME: file: ./.secrets/NAME."
              : "Files every service reads at /run/secrets/NAME.") +
            ` Values never come back to this page. Saving runs lf secret ${name}, which restarts the services that use a changed one; multi-line files: lf secret --file NAME=path.`,
          fields: [
            {
              name: "secrets",
              type: "custom",
              value: NO_ENV_CHANGE,
              check: (x: EnvChange) => x.bad,
              render: (_: EnvChange, set: (v: EnvChange) => void) => <EnvTable n={n} app={name} onChange={set} secrets />,
            },
          ],
        },
      ...(build?.fields ?? []),
      det && buildsImages(det) && { legend: "Images", when: images, fields: [buildLocalField(det)] },
      ...hooks.fields.map((g) => ({ ...g, when: rebuilds })),
    ].filter(Boolean) as Spec[],
    ok: "Save",
    onOk: (v) => {
      const at = where.sv(v);
      const jobs: { argv: string[]; cwd?: string }[] = [];
      if (managed && served(v)) {
        const form = !!v.form !== !!m.form && hasLogin(v) ? [v.form ? "--form" : "--no-form", "-y"] : [];
        if (v.off) jobs.push({ argv: ["auth", name, ...at, "--off", "-y"] });
        else if (v.password) jobs.push({ argv: ["auth", name, ...at, "-u", v.user.trim() || "admin", "--password", v.password, ...form] });
        else if (form.length) jobs.push({ argv: ["auth", name, ...at, ...form] });
      }
      if (managed) {
        const e: EnvChange = v.env;
        const pairs = Object.entries(e.set).map(([k, x]) => `${k}=${x}`);
        const unset = e.unset.flatMap((k) => ["-u", k]);
        if (pairs.length || unset.length) jobs.push({ argv: ["env", name, ...at, ...pairs, ...unset] });
        const s: EnvChange | undefined = v.secrets;
        if (s && (Object.keys(s.set).length || s.unset.length)) {
          jobs.push({ argv: ["secret", name, ...at, ...Object.entries(s.set).map(([k, x]) => `${k}=${x}`), ...s.unset.flatMap((k) => ["-u", k])] });
        }
      }
      let domains: string[] | undefined;
      // lf domains --redirect / --rm for the redirects that changed; with no domain they stay as they are.
      const redirectArgs: string[] = [];
      // A redeploy takes the whole list instead: --redirect for each, --no-redirect for none.
      let deployRedirects: string[] = [];
      if (svc && served(v)) {
        const next = nextDomains(v);
        if (next.join(" ") !== m.domains.join(" ")) domains = next;
        if (!v.noDomain) {
          const was = m.redirects ?? [];
          const want = redirectHosts(words(v.redirects), next[0]);
          redirectArgs.push(...want.filter((d) => !was.includes(d)).flatMap((d) => ["--redirect", d]));
          redirectArgs.push(...was.filter((d) => !want.includes(d) && !next.includes(d)).flatMap((d) => ["--rm", d]));
          if (redirectArgs.length) deployRedirects = want.length ? want.flatMap((d) => ["--redirect", d]) : ["--no-redirect"];
        }
      }
      const flags = [...(build?.argv(v) ?? []), ...local(v)];
      const rebuild = rebuilds(v);
      // A redeploy takes the new domains along; run from the folder, both keep .landfall.json in step.
      if (rebuild) {
        const to = domains && (domains.length ? domains.flatMap((d) => ["-d", d]) : ["--no-domain"]);
        jobs.push({
          argv: ["deploy", "-y", ...at, ...(environment ? ["-E", environment] : []), "-n", name, ...flags, ...(to ?? []), ...deployRedirects, ...hooks.skip(v)],
          cwd: path,
        });
      } else if (domains || redirectArgs.length) {
        // None left: the app keeps running, unrouted.
        const args = !domains ? [] : domains.length ? domains.flatMap((d) => ["--set", d]) : m.domains.flatMap((d) => ["--rm", d]);
        jobs.push({ argv: ["domains", name, ...at, ...args, ...redirectArgs, "-y"], cwd: path });
      }
      if (!jobs.length) return void toast("Nothing changed");
      const chain = ([j, ...rest]: typeof jobs): unknown =>
        j && run(j.argv, { server: n, cwd: j.cwd, after: rest.length ? ifOk(() => chain(rest)) : j.argv[0] === "deploy" ? openAfter : undefined });
      chain(jobs);
    },
  });
}

/** Check the apps' and redirects' hosts (DNS and HTTPS): all of them once or when forced, else only hosts added since. Call it from an effect. */
export function ensureDns(n: string, o: Overview | undefined, force = false) {
  const slot = S.dns[n];
  if (slot?.loading || !o || (slot?.error && !force)) return;
  const hosts = [
    ...new Set([
      ...o.apps.flatMap((x) => [...x.domains, ...x.redirects]),
      ...o.redirects.list.map((r) => r.host),
      ...(o.tenants ?? []).flatMap((t) => t.domains),
    ]),
  ];
  const have = slot?.data;
  const url = (list: string[]) => `/dns?domains=${encodeURIComponent(list.join(","))}`;
  if (force || !have) return void (hosts.length && fetchInto("dns", n, url(hosts)));
  const missing = hosts.filter((h) => !have.domains.some((d) => d.domain === h));
  if (!missing.length) return;
  // Only the new hosts are fetched; the answer is merged into what is shown.
  fetchInto("dns", n, url(missing), (d) => {
    const x = d as Dns;
    x.domains = [...have.domains.filter((h) => !missing.includes(h.domain)), ...x.domains];
  });
}

/** An app's domain as a link, with a dot for its DNS and HTTPS check and a copy button; `to`: it redirects there. */
export function DomainChip({ n, d, to }: { n: string; d: string; to?: string }) {
  const c = S.dns[n]?.data?.domains.find((x) => x.domain === d);
  const url = `https://${d}`;
  let dot = "",
    title = "checking…";
  if (c) {
    const { status: st, ms, tls } = c.https;
    const via = to ? ` · redirects to ${to}` : "";
    const cert = tls ? (tls.valid ? ` · certificate ${plural(tls.days, "day")} left` : ` · certificate: ${tls.error}`) : "";
    if (!c.ips.length) ((dot = "down"), (title = "DNS: does not resolve"));
    else if (!c.ok) ((dot = "warn"), (title = `DNS points at ${c.ips.join(", ")}, not this server`));
    else if (st && st < 500 && tls && (!tls.valid || tls.days < 7)) ((dot = "warn"), (title = `HTTPS ${st}${cert}`));
    else if (st && st < 500) ((dot = "up"), (title = `HTTPS ${st}${st === 401 ? " (login required)" : ""} in ${ms} ms${cert}${via}`));
    else ((dot = "down"), (title = `HTTPS: ${st ?? c.https.error}`));
  }
  return (
    <span className="group inline-flex items-center gap-0.5 max-w-full">
      <Dot kind={dot} title={title} />
      <a
        href={url}
        target="_blank"
        rel="noopener"
        title={title}
        className="overflow-hidden text-ellipsis whitespace-nowrap"
        onClick={(e) => e.stopPropagation()}
      >
        {d}
      </a>
      {to && (
        <span className="faint whitespace-nowrap" title={`Redirects to ${to}, path and query kept`}>
          {" "}
          → {to}
        </span>
      )}
      <Btn
        cls="ghost px-[5px]! py-0! text-sm! min-w-6 min-h-6 text-faint! group-hover:text-fg! focus-visible:text-fg!"
        title="Copy the address"
        on={() => copy(url)}
      >
        <Copy className="size-3.5" aria-hidden="true" />
      </Btn>
    </span>
  );
}

export function runCommand(n: string) {
  promptDlg(
    `Run a command on ${n}`,
    "Runs through ssh as the server's login; output shows on the right.",
    { label: "Command", placeholder: "df -h", type: "text" },
    (cmd) => {
      if (cmd) run(["ssh", n, "--", cmd], { server: n });
    },
    "Run",
  );
}

export function forget(n: string) {
  confirmDlg({
    title: `Forget ${n}?`,
    text: "Removes it from landfall (and the Host block landfall wrote to ~/.ssh/config).\nNothing on the server is changed.",
    ok: `Forget ${n}`,
    danger: true,
    typeToConfirm: n,
    job: () => [["server", "rm", n, "-y"], { server: n, after: ifOk(() => go(null)) }],
  });
}

export function uninstall(n: string) {
  dialog({
    title: `Uninstall landfall from ${n}?`,
    final: true,
    text: "Deletes every app landfall deployed and forgets adopted ones (they keep running), stops landfall's Traefik, reverts what setup changed and deletes /opt/landfall with its journal. Then forgets the server here.\nDocker, packages and firewall rules from `lf firewall` stay.",
    fields: [
      { name: "volumes", type: "check", label: "Also delete the apps' named volumes (their data)" },
      { name: "keep", type: "check", label: "Keep the deploy user, ufw and ssh hardening" },
    ],
    ok: "Uninstall",
    danger: true,
    typeToConfirm: n,
    onOk: (v) =>
      run(["server", "uninstall", n, "-y", ...(v.volumes ? ["--volumes"] : []), ...(v.keep ? ["--keep-setup"] : [])], {
        server: n,
        after: ifOk(() => (go(null), refreshState())),
      }),
  });
}

export function makeDefault(n: string) {
  run(["server", "use", n], { server: n, after: ifOk(refreshState) });
}
