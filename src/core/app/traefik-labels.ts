import { createHash } from "node:crypto";
import type { Match, RouteOpts, Service, AppMeta } from "./meta";
import { routeKey, type Router } from "./routing";
import { LB_ONLY, LOGIN_NAME, LOGIN_PATH, LOGOUT_PATH, type Proxy } from "../ssh/templates";

/** The Traefik (v3) rule that tells a matching request: the cookie among the Cookie header's pairs, or the header's exact value. */
function matchRule(m: Match): string {
  const re = (v: string) => v.replace(/\./g, "\\.");
  const parts: string[] = [];
  if (m.cookie) parts.push(`HeaderRegexp(\`Cookie\`, \`(^|;\\s*)${re(m.cookie)}(;|$)\`)`);
  if (m.header) {
    const [k, v] = m.header.split("=");
    parts.push(`Header(\`${k}\`, \`${v}\`)`);
  }
  return parts.join(" || ");
}

/** The login a router asks for: the Traefik middleware that holds it, and its htpasswd lines. */
export interface Login {
  middleware: string;
  users: string[];
  /** lf auth --form: the key that signs the sessions of the login page; none: the browser's prompt (HTTP basic auth). */
  key?: string;
}

/**
 * A router of its own for the redirect hosts: Traefik answers 301 (308 for other methods than GET) to `to`,
 * same path and query. No login or address check: it only points elsewhere.
 */
export function redirectLabels(app: string, s: Service, port: number, hosts: string[], to: string, proxy: Proxy): Record<string, string> {
  const r = routerName(app, s, port);
  const name = `${r}-redirect`;
  return {
    ...routerLabels(name, hosts, r, proxy, s.tls === "lb", [name]),
    [`traefik.http.middlewares.${name}.redirectregex.regex`]: "^https?://[^/]+(.*)",
    [`traefik.http.middlewares.${name}.redirectregex.replacement`]: `https://${to}\${1}`,
    [`traefik.http.middlewares.${name}.redirectregex.permanent`]: "true",
  };
}

/** Traefik's name for the router to port `port` of `s`, and for its load balancer service. */
export function routerName(app: string, s: Service, port: number) {
  // "_" can't be in an app name: blog + admin-web and blog-admin + web would both be blog-admin-web.
  // A route's router carries its port: blog_web_3001 next to blog_web.
  return `${app}_${s.name.toLowerCase().replace(/\./g, "-")}${port === s.port ? "" : `_${port}`}`;
}

/** The login of the router to port `port` of `s`: its own (lf auth --route), else the app's; none: it is public. */
export function routerLogin(meta: Pick<AppMeta, "name" | "auth" | "routeAuth" | "form">, s: Service, port: number): Login | undefined {
  const key = meta.form?.key;
  // An overview's meta comes without its key: never write that back.
  if (meta.form && !key) throw new Error(`the login page of ${meta.name} has no key`);
  const own = meta.routeAuth?.[routeKey(s.name, port)];
  if (own) return own.length ? { middleware: `${routerName(meta.name, s, port)}-auth`, users: own, ...(key && { key }) } : undefined;
  return meta.auth?.length ? { middleware: `${meta.name}-auth`, users: meta.auth, ...(key && { key }) } : undefined;
}

const hostRule = (hosts: string[]) => hosts.map((d) => `Host(\`${d}\`)`).join(" || ");

/**
 * A router `name` for `hosts` over HTTPS, handing requests to `service` through `middlewares`. With `lb`
 * (x-landfall.tls: lb) a load balancer in front ends TLS: the router listens on web (plain HTTP from the balancer),
 * asks for no certificate and first checks that the request comes from the balancer.
 */
function routerLabels(name: string, hosts: string[], service: string, proxy: Proxy, lb: boolean, middlewares: string[] = []): Record<string, string> {
  const chain = [...(lb ? [`${LB_ONLY}@docker`] : []), ...middlewares];
  return {
    [`traefik.http.routers.${name}.rule`]: hostRule(hosts),
    [`traefik.http.routers.${name}.entrypoints`]: lb ? "web" : proxy.entrypoint,
    ...(!lb && { [`traefik.http.routers.${name}.tls.certresolver`]: proxy.resolver }),
    [`traefik.http.routers.${name}.service`]: service,
    ...(chain.length && { [`traefik.http.routers.${name}.middlewares`]: chain.join(",") }),
  };
}

/** The load balancer settings of Traefik service `svc`: sticky sessions and Traefik's health check. */
function balancerLabels(svc: string, o: RouteOpts = {}): Record<string, string> {
  const lb = `traefik.http.services.${svc}.loadbalancer`;
  return {
    ...(o.sticky && {
      [`${lb}.sticky.cookie`]: "true",
      ...(typeof o.sticky === "string" && { [`${lb}.sticky.cookie.name`]: o.sticky }),
      [`${lb}.sticky.cookie.secure`]: "true",
      [`${lb}.sticky.cookie.httponly`]: "true",
    }),
    ...(o.healthcheck && {
      [`${lb}.healthcheck.path`]: o.healthcheck.path,
      ...(o.healthcheck.interval && { [`${lb}.healthcheck.interval`]: o.healthcheck.interval }),
      ...(o.healthcheck.timeout && { [`${lb}.healthcheck.timeout`]: o.healthcheck.timeout }),
    }),
  };
}

/**
 * Traefik labels for one router of `s`. In a traffic split, `split` names the router every member shares;
 * it hands requests to the weighted service of the file provider, and each member keeps its own load balancer.
 */
export function routeLabels(
  app: string,
  s: Service,
  { port, domains, allow, opts }: Pick<Router, "port" | "domains" | "allow" | "opts">,
  proxy: Proxy,
  login?: Login,
  split?: string,
): Record<string, string> {
  const svc = routerName(app, s, port);
  const r = split ?? svc;
  const out: Record<string, string> = {
    "traefik.enable": "true",
    "traefik.docker.network": proxy.network,
    [`traefik.http.services.${svc}.loadbalancer.server.port`]: String(port),
    ...balancerLabels(svc, opts),
  };
  // The address checks come first: a refused address never sees the login prompt, nor counts against the rate limit.
  const chain: string[] = [];
  const mw = (name: string, set: Record<string, string>) => {
    for (const [k, v] of Object.entries(set)) out[`traefik.http.middlewares.${name}.${k}`] = v;
    chain.push(name);
  };
  if (allow?.length) mw(`${r}-allow`, { "ipallowlist.sourcerange": allow.join(",") });
  if (opts?.ratelimit)
    mw(`${r}-ratelimit`, {
      "ratelimit.average": String(opts.ratelimit.average),
      ...(opts.ratelimit.burst !== undefined && { "ratelimit.burst": String(opts.ratelimit.burst) }),
    });
  const before = [...chain];
  if (login) mw(login.middleware, { "basicauth.users": login.users.join(",") });
  if (opts?.headers) mw(`${r}-headers`, Object.fromEntries(Object.entries(opts.headers).map(([k, v]) => [`headers.customresponseheaders.${k}`, v])));
  if (opts?.compress) mw(`${r}-compress`, { compress: "true" });
  if (opts?.retry) mw(`${r}-retry`, { "retry.attempts": String(opts.retry) });
  const service = split ? `${split}@file` : svc;
  const lb = s.tls === "lb";
  // With a login page a browser's session decides; a client that sends its login with the request still gets basic auth.
  const page = login?.key ? { ...login, key: login.key } : undefined;
  const main = page ? chain.map((m) => (m === page.middleware ? `${m}-check` : m)) : chain;
  Object.assign(out, routerLabels(r, domains, service, proxy, lb, main));
  if (split && s.match) Object.assign(out, matchLabels(`${svc}${MATCH_SUFFIX}`, svc, s.match, domains, proxy, main, lb));
  if (!page) return out;
  Object.assign(out, pageLabels(r, page, domains, service, proxy, lb, before));
  const basic = `${r}-basic`;
  Object.assign(out, basicLabels(basic, routerLabels(basic, domains, service, proxy, lb, chain)));
  if (split && s.match) {
    const match = `${svc}-basic${MATCH_SUFFIX}`;
    Object.assign(out, basicLabels(match, matchLabels(match, svc, s.match, domains, proxy, chain, lb)));
  }
  return out;
}

/** The name of a split member's x-landfall.match router: its own router name plus this. */
export const MATCH_SUFFIX = "-match";

/**
 * x-landfall.match: a second router to one member of a traffic split, for requests with its cookie or header.
 * Its rule is longer than the split's, so Traefik tries it first. It runs the split router's middlewares:
 * a cookie must never get around the address check or the login.
 */
function matchLabels(r: string, svc: string, m: Match, hosts: string[], proxy: Proxy, middlewares: string[], lb: boolean): Record<string, string> {
  return {
    ...routerLabels(r, hosts, svc, proxy, lb, middlewares),
    [`traefik.http.routers.${r}.rule`]: `(${hostRule(hosts)}) && (${matchRule(m)})`,
  };
}

/** A login's line by checksum: a session carries it, so a new password or a removed login ends its sessions. */
const loginPrint = (l: string) => `${l.slice(0, l.indexOf(":"))}:${createHash("sha256").update(l).digest("hex").slice(0, 16)}`;

/** The login page (login-plugin.ts): its router, and the middlewares that check and hand out sessions. */
function pageLabels(
  r: string,
  login: Login & { key: string },
  hosts: string[],
  service: string,
  proxy: Proxy,
  lb: boolean,
  before: string[],
): Record<string, string> {
  const name = `${r}-login`;
  const { middleware: mw, key } = login;
  const users = login.users.map(loginPrint).join(" ");
  const plugin = (m: string, set: Record<string, string>) =>
    Object.fromEntries(Object.entries(set).map(([k, v]) => [`traefik.http.middlewares.${mw}-${m}.plugin.${LOGIN_NAME}.${k}`, v]));
  return {
    ...plugin("check", { mode: "check", key, users }),
    ...plugin("form", { mode: "form" }),
    ...plugin("issue", { mode: "issue", key, users }),
    ...routerLabels(name, hosts, service, proxy, lb, [...before, `${mw}-form`, mw, `${mw}-issue`]),
    [`traefik.http.routers.${name}.rule`]: `(${hostRule(hosts)}) && (Path(\`${LOGIN_PATH}\`) || Path(\`${LOGOUT_PATH}\`))`,
    // Above every other router of these hosts, a split's match routers too: the path is landfall's own.
    [`traefik.http.routers.${name}.priority`]: "100000",
  };
}

/**
 * The labels of router `name`, only for requests that carry a basic auth login. Traefik ranks routers by
 * the length of their rule: one more than the router it stands in for, so a longer rule of another app still wins.
 */
function basicLabels(name: string, labels: Record<string, string>): Record<string, string> {
  const rule = `traefik.http.routers.${name}.rule`;
  return {
    ...labels,
    [rule]: `(${labels[rule]}) && HeaderRegexp(\`Authorization\`, \`(?i)^basic \`)`,
    [`traefik.http.routers.${name}.priority`]: String(labels[rule].length + 1),
  };
}
