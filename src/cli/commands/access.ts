import { defineCommand, envSecret, removal, secretOpts, secretOrAsk, serverOpt } from "../cmd";
import { expandDomain } from "../../core/lib/config";
import { loadProject, saveProject } from "../../core/lib/project";
import { updateProjectDomains, withRedirects } from "../../core/deploy/remembered";
import { currentRelease, hasLogins, type AppMeta } from "../../core/app/meta";
import { findRoute, appDomains, appMain, appRedirects, subDomains } from "../../core/app/routing";
import { changeApp } from "../../core/app/apply";
import { requireApp } from "../../core/app/app";
import { c, confirmRemoval, dnsHint, dnsLabel, fail, httpsLabel, info, ok, openUrl, passwordOption, warn, printJson } from "../../core/lib/term";
import { DEFAULT_USER, loginUser, newLogin } from "../../core/traefik/traefik";
import { enableLoginPage, newSessionKey, SESSION_DAYS } from "../../core/traefik/login-plugin";
import { appTarget } from "../target";
import { dnsView } from "../../core/views/views";
import { claimDomains, lookupDns } from "../../core/app/claim";
import { planDomains } from "../../core/app/domain-plan";
import { oneOrMany } from "../../core/lib/format";
import { overview } from "../../core/server/overview";

export const domains = defineCommand({
  name: "domains",
  tenant: true,
  group: "all",
  asksRemoval: true,
  reads: (_, o) => !(o.add || o.rm || o.set || o.redirect),
  args: "[app]",
  summary: `Show an app's domains with their DNS and HTTPS state, or change them.

Without flags it lists and checks; --add/--rm/--set/--redirect change the app (undoable)
and update .landfall.json of remembered projects. A redirect host answers with a
permanent redirect to the app's first domain, path and query kept.`,
  options: {
    server: serverOpt,
    add: { type: "string", short: "a", multiple: true, desc: "add a domain (`blog` = blog.<main domain>, `@` = the main domain); another app's moves here" },
    rm: { type: "string", multiple: true, desc: "remove a domain or a redirect" },
    set: { type: "string", multiple: true, desc: "replace all domains" },
    redirect: {
      type: "string",
      multiple: true,
      desc: "redirect a host permanently to the app's first domain (`www` = www.<first domain>); one of its domains turns into a redirect",
    },
    json: { type: "boolean", desc: "machine-readable output (listing)" },
  },
  async run([n], o) {
    const { app, name: serverName, server } = appTarget(n, o.server);
    const changing = !!(o.add || o.rm || o.set || o.redirect);
    // What may claim hosts from other apps needs the whole server: read it alongside the app.
    const all = o.add || o.set || o.redirect ? overview(server) : undefined;
    all?.catch(() => {});
    const { meta, proxy } = await requireApp(server, app, changing ? { deployed: "change the domains of" } : {});
    if (!changing) {
      const { hosts, to } = appRedirects(meta);
      const served = appDomains(meta);
      const { ips, domains: all } = await dnsView(server, [...served, ...hosts]);
      const rows = all.slice(0, served.length);
      const redirects = all.slice(served.length).map((r) => ({ ...r, to: to! }));
      if (o.json) return void printJson({ app, ips, domains: rows, redirects });
      for (const r of [...rows, ...redirects]) {
        const to = "to" in r ? ` ${c.dim("→")} ${r.to}` : "";
        console.log(`${c.cyan(`https://${r.domain}`)}${to}  ${dnsLabel(r)}  ${httpsLabel(r.https)}`);
      }
      if (meta.redirects?.length && !to) console.log(c.dim(`redirects of ${app} wait for a domain: ${meta.redirects.join(", ")}`));
      dnsHint([...rows, ...redirects], ips, "domain");
      return;
    }
    const main = appMain(meta);
    if (!main) fail(`no service of ${app} serves the app's domains: its compose.yaml sets them (x-landfall.domains)`);
    const plan = planDomains(meta, o, (d) => expandDomain(d, server));
    const { domains: next, redirects: nextRedirects, dropped, added, addedRedirects } = plan;
    if (!plan.changed) return ok(plan.missing.length ? `${plan.missing.join(", ")} not on ${app}: nothing to change` : "nothing to change");
    const left = next.length ? "" : ` ${app} keeps running, unreachable until it gets a domain again.`;
    const question = (on: string) =>
      `Remove ${dropped.join(", ")} from ${app} on ${on}? ${oneOrMany(dropped.length, "It stops", "They stop")} serving it.${left}`;
    if (await removal(o, dropped.length ? { server: serverName, question } : undefined)) return;
    if (plan.missing.length) warn(`${plan.missing.join(", ")} not on ${app}`);
    const services = currentRelease(meta)?.services ?? [];
    const claim = [...added, ...subDomains(services, added), ...addedRedirects];
    const move = await claimDomains(server, serverName, { app }, claim, proxy, { overview: await all });
    const dns = lookupDns(server, claim);
    await move();
    const what = `domains of ${app}: ${next.join(", ")}${nextRedirects.length ? `; redirects to ${next[0]}: ${nextRedirects.join(", ")}` : ""}`;
    await changeApp(server, app, proxy, what, (m) => {
      m.domains = next;
      if (nextRedirects.length) m.redirects = nextRedirects;
      else delete m.redirects;
    });
    updateProjectDomains(serverName, app, next, nextRedirects);
    const here = loadProject(process.cwd());
    if (here?.name === app) saveProject(process.cwd(), withRedirects({ ...here, domains: next }, nextRedirects));
    if (!next.length) ok(`${app} serves no domain now ${c.dim(`(lf domains ${app} --add <domain> routes it again)`)}`);
    if (!next.length && nextRedirects.length) info(c.dim(`${nextRedirects.join(", ")} redirect again once ${app} has a domain`));
    else ok(`${app} serves ${next.map((d) => c.cyan(`https://${d}`)).join(", ")}`);
    if (next.length && nextRedirects.length) ok(`${nextRedirects.map((d) => c.cyan(`https://${d}`)).join(", ")} ${c.dim("→")} https://${next[0]}`);
    (await dns)();
  },
});

export const auth = defineCommand({
  name: "auth",
  tenant: true,
  group: "all",
  reads: (_, o) => !(o.user || o.password || o["password-stdin"] || o["rm-user"] || o.off || o.public || o.form !== undefined),
  // One password for every server of a group, asked once.
  async askOnce(_, o) {
    if (o.user && !o.public) o.password = await secretOrAsk(await passwordOption(o), "password", `Password for ${o.user}:`);
  },
  args: "[app]",
  summary: `Protect an app with a password: the browser's prompt (HTTP basic auth), or a login page with --form.

  lf auth my-app --user anna             add or change a login (asks the password)
  lf auth my-app --rm-user anna          remove a login
  lf auth my-app --off                   remove all logins: the app is public again
  lf auth my-app                         show who can log in
  lf auth my-app -r admin --user bob     a login of its own on one route (admin.<domain>), in place of the app's
  lf auth my-app -r hooks --public       no login on one route, though the app asks for one
  lf auth my-app -r admin --off          the route asks for the app's login again
  lf auth my-app --form                  ask on a login page; a login lasts ${SESSION_DAYS} days per browser
  lf auth my-app --no-form               back to the browser's prompt`,
  options: {
    server: serverOpt,
    user: { type: "string", short: "u", desc: "login to add or change (default with --password: admin)" },
    ...secretOpts("password", "the password", "asked when missing", "p"),
    "rm-user": { type: "string", multiple: true, desc: "remove a login" },
    off: { type: "boolean", desc: "remove every login (with --route: its own, so it asks for the app's again)" },
    route: { type: "string", short: "r", desc: "one route instead of the app: its subdomain, a domain, service:port or service" },
    public: { type: "boolean", desc: "with --route: no login on it at all" },
    form: {
      type: "boolean",
      desc: `ask on a login page and keep visitors logged in for ${SESSION_DAYS} days, for the app and its routes (--no-form: the browser's prompt); the first one on a server restarts Traefik`,
    },
  },
  async run([n], o) {
    const { app, name: serverName, server } = appTarget(n, o.server);
    const { meta, proxy } = await requireApp(server, app, { deployed: "set logins for" });
    if (o.public && !o.route) fail("--public goes with --route; lf auth --off makes the whole app public");
    if (o.form !== undefined && o.route) fail(`--${o.form ? "" : "no-"}form is for the whole app and its routes: leave out --route`);
    // A group shares the key and the hash, so a login on one server counts on the others behind the same name.
    if (o.form) sessionKey ??= meta.form?.key || newSessionKey();
    const turn = o.form ? meta.form?.key !== sessionKey : o.form === false && !!meta.form;
    if (o.form && o.off) fail("--form needs a login, and --off removes it: use one of them");
    let key: string | undefined;
    if (o.route) {
      const r = findRoute(meta, o.route);
      if ("routes" in r) return fail(`${app} has no route ${o.route}${r.routes.length ? `; its routes: ${r.routes.join(", ")}` : ""}`);
      key = r.key;
    }
    const own = key ? meta.routeAuth?.[key] : meta.auth;
    const users = (own ?? []).map(loginUser);
    const given = await passwordOption(o);
    const user = o.user ?? (given ? DEFAULT_USER : undefined);
    // $LANDFALL_SECRET_PASSWORD only stands in for the question: alone it adds no login.
    const password = given ?? (user ? envSecret("password") : undefined);
    if (o.public && (user || o["rm-user"] || o.off)) fail("--public takes no logins: use it alone, or --off to drop the route's own ones");
    const logins = !!(user || o["rm-user"] || o.off || o.public);
    if (!logins && o.form === undefined) return void showLogins(app, meta, key);

    const where = key ? `${key} of ${app}` : app;
    let lines: string[] | undefined;
    if (!logins) lines = own;
    else if (o.public) lines = [];
    else if (!o.off) {
      const drop = new Set<string>(o["rm-user"] ?? []);
      for (const u of drop) if (!users.includes(u)) warn(`no login ${u} on ${where}`);
      if (user) drop.add(user);
      lines = (own ?? []).filter((l) => !drop.has(loginUser(l)));
      if (user) lines.push((hashed ??= await newLogin(user, password)));
      // No logins left: the app is public, a route asks for the app's again; only --public keeps [].
      if (!lines.length) lines = undefined;
    }
    if (o.form && !hasLogins({ auth: lines, routeAuth: meta.routeAuth })) fail(`${app} has no login to ask for: lf auth ${app} --user anna --form`);
    const same = lines?.join("\n") === own?.join("\n");
    // Also when the app has the page already: a newer landfall brings a newer page.
    if (same && !turn) {
      if (o.form) await enableLoginPage(serverName, server);
      return ok("nothing to change");
    }
    const now = (lines ?? []).map(loginUser);
    const gone = users.filter((u) => !now.includes(u));
    if (!same && !key && !now.length) await confirmRemoval(`Remove every login from ${app}? Anyone can open it then.`);
    else if (key && lines?.length === 0 && meta.auth?.length) await confirmRemoval(`Open ${where} without a login? Anyone can use it then.`);
    else if (gone.length) await confirmRemoval(`Remove the login${gone.length > 1 ? "s" : ""} ${gone.join(", ")} from ${where}?`);

    if (o.form) await enableLoginPage(serverName, server);
    const how = `${app} asks for its login ${o.form ? "on a page" : "with the browser's prompt"}`;
    const changed = lines?.length
      ? `login for ${where}: ${now.join(", ")}`
      : lines
        ? `${where} is public`
        : key
          ? `${where} asks for the app's login again`
          : `${app} is public again`;
    const said = [!same && changed, turn && how].filter(Boolean).join("; ");
    await changeApp(server, app, proxy, said, (m) => {
      if (turn) m.form = o.form ? { key: sessionKey! } : undefined;
      if (!key) return void (m.auth = lines);
      const all = { ...m.routeAuth };
      if (lines === undefined) delete all[key];
      else all[key] = lines;
      m.routeAuth = Object.keys(all).length ? all : undefined;
    });
    ok(said);
  },
});

/** The key and the htpasswd line of this run: on every server of a group the same ones. */
let sessionKey: string | undefined;
let hashed: string | undefined;

/** Who can log in to an app, and to the routes that have logins of their own; or to one route (`key`). */
function showLogins(app: string, meta: AppMeta, key?: string) {
  const names = (lines: string[]) => lines.map((l) => c.bold(loginUser(l))).join(", ");
  const appSays = meta.auth?.length ? `asks for a login: ${names(meta.auth)}` : "is public";
  if (key) {
    const own = meta.routeAuth?.[key];
    if (!own) return void console.log(`${key} of ${app} has no logins of its own: like the app, it ${appSays}`);
    return void console.log(
      own.length
        ? `${key} of ${app} asks for its own login: ${names(own)}`
        : `${key} of ${app} is public ${c.dim("(lf auth -r " + key + " --off asks for the app's login again)")}`,
    );
  }
  console.log(`${app} ${appSays}${meta.auth?.length ? "" : ` ${c.dim("(add a login with --user)")}`}`);
  if (meta.form) console.log(`  on a login page ${c.dim(`(a login lasts ${SESSION_DAYS} days; --no-form: the browser's prompt)`)}`);
  for (const [k, own] of Object.entries(meta.routeAuth ?? {})) console.log(`  ${k.padEnd(16)} ${own.length ? `its own login: ${names(own)}` : "public"}`);
}

export const open = defineCommand({
  name: "open",
  group: "primary",
  tenant: true,
  args: "[app]",
  summary: "Open an app in the browser.",
  options: { server: serverOpt },
  async run([n], o) {
    const { app, server } = appTarget(n, o.server);
    const { meta } = await requireApp(server, app);
    const domain = appDomains(meta)[0];
    if (!domain) fail(`${app} serves no domain`);
    const url = `https://${domain}`;
    console.log(c.cyan(url));
    openUrl(url);
  },
});
