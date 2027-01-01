import { managed } from "../lib/confgen";
import { EJECT_FILE } from "./compose-config";
import { builtImage, projectName, SECRETS_DIR, volumeDir, type Release, type RouteOpts, type Service, type AppMeta } from "./meta";
import { routed, routePlan, splitGroups } from "./routing";
import { redirectLabels, routeLabels, routerLogin, routerName } from "./traefik-labels";
import { ipHost } from "../lib/format";
import { fail } from "../lib/term";
import { autoscaleComment } from "./scale";
import { OWN_PROXY, type Proxy } from "../ssh/templates";
import { composeEscape, yamlStr } from "../traefik/compose";

/**
 * Every app is a Compose project. A release folder holds the user's compose.yaml as they wrote
 * it (or one landfall generated for a static folder, a Dockerfile or an image) and landfall's
 * compose.override.yaml, which adds Traefik's labels, the proxy network and the project name.
 * `cd /opt/landfall/apps/<app>/current && docker compose up -d` runs it without landfall.
 */

const q = yamlStr;
/** Network key of the proxy network in the override; its `name:` is the real one. */
const PROXY_KEY = "landfall-proxy";

/** One service in an override: the image it runs, its lines before the labels, and its labels. */
interface ServicePart {
  name: string;
  build?: boolean;
  image?: string;
  lines: string[];
  labels: Record<string, string>;
}

/** Secrets the override hands out: a compose.yaml names the ones it uses itself; the one landfall generates gets every one. */
const overrideSecrets = (meta: AppMeta) => (meta.kind === "dockerfile" || meta.kind === "image" ? (meta.secrets ?? []) : []);

/**
 * What a release adds to its compose.yaml that runs anywhere: the proxy network on routed services next to
 * the networks they had, Traefik's labels, its secrets. lf eject writes only this; overrideYaml adds the server's part.
 */
function traefikLayer(meta: AppMeta, r: Release, proxy: Proxy): ServicePart[] {
  const plan = routePlan(r.services, meta.domains);
  const secrets = overrideSecrets(meta);
  const groups = splitGroups(meta, r.services);
  // A group's pinned services: on their server published on its private address, elsewhere none run and the
  // others reach them by name at that address. Outside a group (no self) they run like any service.
  const { self, ips = {} } = meta.group ?? {};
  const away = (s: Service) => !!(self && s.pin && s.pin.server !== self);
  const elsewhere = r.services.filter(away);
  return r.services.map((s) => {
    const lines: string[] = [];
    const labels: Record<string, string> = {};
    // A plain compose.yaml publishes its ports for local use; Traefik routes them.
    if (s.unpublish) lines.push("    ports: !reset []");
    else if (self && s.pin && !away(s)) {
      lines.push("    ports:", ...s.pin.expose.map((p) => `      - ${q(`${ipHost(ips[self])}:${p}:${p}`)}`));
    }
    if (secrets.length) lines.push("    secrets:", ...secrets.map((k) => `      - ${q(k)}`));
    // lf scale: the key compose.yaml uses, so Compose never sees two counts.
    // lf autoscale: autoscale.sh finds the count by its comment and changes it in place.
    const scale = away(s) ? 0 : meta.scale?.[s.name];
    const mark = meta.autoscale?.[s.name] ? ` ${autoscaleComment(s.name)}` : "";
    if (scale !== undefined) lines.push(...(s.scaleKey ? [`    scale: ${scale}${mark}`] : ["    deploy:", `      replicas: ${scale}${mark}`]));
    const hosts = away(s) ? [] : elsewhere.filter((p) => p.networks.some((n) => s.networks.includes(n)));
    if (hosts.length) lines.push("    extra_hosts:", ...hosts.map((p) => `      - ${q(`${p.name}:${ips[p.pin!.server]}`)}`));
    if (routed(s)) {
      lines.push("    networks:", ...s.networks.map((n) => `      ${q(n)}: {}`), `      ${PROXY_KEY}: {}`);
      if (s.own) labels["traefik.docker.network"] = proxy.network;
      // A main service with no domains left stays up, unrouted; so do its subdomain routes.
      else
        for (const router of plan)
          if ((router.service === s.name || router.members?.includes(s.name)) && router.domains.length) {
            // A split's members carry its one router (the lead's); each keeps its own load balancer,
            // with its own port, sticky cookie and Traefik health check.
            const g = router.members && groups.find((g) => g.members[0].service.name === router.service);
            const lead = g ? g.members[0].service : s;
            const at = g ? { ...router, port: s.port!, opts: compact({ ...router.opts, sticky: s.opts?.sticky, healthcheck: s.opts?.healthcheck }) } : router;
            Object.assign(labels, routeLabels(meta.name, s, at, proxy, routerLogin(meta, lead, router.port), g?.name));
            if (router.main && lead === s && meta.redirects?.length)
              Object.assign(labels, redirectLabels(meta.name, s, router.port, meta.redirects, router.domains[0], proxy));
          }
    }
    return { name: s.name, build: !!s.build, lines, labels };
  });
}

/** `o` without its undefined keys; undefined when none is left. */
const compact = (o: RouteOpts): RouteOpts | undefined => {
  const out = Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  return Object.keys(out).length ? out : undefined;
};

/**
 * The file provider's part of a release's traffic splits (traefik/dynamic/app-<app>.yml): one weighted
 * service per split over its members' load balancers. Undefined when it splits nothing.
 */
export function splitFile(meta: AppMeta, r: Release): string | undefined {
  const groups = splitGroups(meta, r.services);
  if (!groups.length) return undefined;
  const lines = [managed(`rewritten on every deploy and lf weight of app ${meta.name}.`), "http:", "  services:"];
  for (const g of groups) {
    lines.push(`    ${q(g.name)}:`, "      weighted:", "        services:");
    for (const m of g.members)
      lines.push(`          - name: ${q(`${routerName(meta.name, m.service, m.service.port!)}@docker`)}`, `            weight: ${m.weight}`);
    const sticky = g.members.map((m) => m.service.opts?.sticky).find(Boolean);
    if (sticky)
      lines.push(
        "        sticky:",
        "          cookie:",
        ...(typeof sticky === "string" ? [`            name: ${q(sticky)}`] : []),
        "            secure: true",
        "            httpOnly: true",
      );
    // Traefik skips a member whose health check fails only when every member has one.
    if (g.members.every((m) => m.service.opts?.healthcheck)) lines.push("        healthCheck: {}");
  }
  return lines.join("\n") + "\n";
}

/** An override file: `header`, the project name, the services that add something, and what they use. */
function overrideText(header: string[], meta: AppMeta, r: Release, parts: ServicePart[], proxy: Proxy, volumes: string[] = []): string {
  const services = parts.flatMap((p) => {
    const labels = Object.entries(p.labels);
    const body = [
      ...(p.image ? [`    image: ${q(p.image)}`] : []),
      ...p.lines,
      ...(labels.length ? ["    labels:", ...labels.map(([k, v]) => `      ${q(k)}: ${q(composeEscape(v))}`)] : []),
    ];
    // Ejected, a service with nothing routed has nothing to add.
    return body.length ? [`  ${q(p.name)}:`, ...body] : [];
  });
  const lines = [...header, `name: ${q(projectName(meta))}`, services.length ? "services:" : "services: {}", ...services];
  if (r.services.some(routed)) lines.push("networks:", `  ${PROXY_KEY}:`, `    name: ${q(proxy.network)}`, "    external: true");
  const secrets = overrideSecrets(meta);
  if (secrets.length) lines.push("secrets:", ...secrets.flatMap((k) => [`  ${q(k)}:`, `    file: ${q(`./${SECRETS_DIR}/${k}`)}`]));
  if (volumes.length)
    lines.push(
      "volumes:",
      ...volumes.flatMap((k) => [`  ${q(k)}:`, "    driver_opts:", "      type: none", "      o: bind", `      device: ${q(volumeDir(meta.name, k))}`]),
    );
  return lines.join("\n") + "\n";
}

/**
 * landfall's compose.override.yaml for a release: the project name (named volumes belong to
 * it, so it never changes), per-release tags for built images, the proxy network on routed
 * services next to the networks they had, Traefik's labels, and landfall.* on every service.
 */
export function overrideYaml(meta: AppMeta, r: Release, proxy: Proxy = OWN_PROXY): string {
  const parts = traefikLayer(meta, r, proxy).map((p) => ({
    ...p,
    image: p.build ? builtImage(meta.name, p.name, r.id) : r.digests?.[p.name],
    labels: { ...p.labels, "landfall.managed": "true", "landfall.app": meta.name },
  }));
  const header = [managed("rewritten on every deploy, rollback and domain change. Edit compose.yaml instead.")];
  // Bound to the app's folder: the data sits next to its releases, and `docker volume` still lists it.
  return overrideText(header, meta, r, parts, proxy, meta.adopted ? [] : (meta.volumes ?? []));
}

/** lf eject's compose.traefik.yaml: the part of the override that runs anywhere; compose.yaml builds its images, Docker keeps its volumes. */
export function ejectYaml(meta: AppMeta, r: Release, proxy: Proxy): string {
  const g = splitGroups(meta, r.services)[0];
  if (g)
    fail(
      `${g.members.map((m) => m.service.name).join(" and ")} split the traffic by weight, which needs Traefik's file provider on landfall's server: lf eject cannot write it as labels`,
    );
  const header = [
    `# What landfall added to ${meta.name} on its server (lf eject): the Traefik labels, the proxy network and the`,
    `# project name, for your own Traefik. docker compose -f compose.yaml -f ${EJECT_FILE} up -d`,
  ];
  // The login page is a plugin of landfall's Traefik: your own one asks with basic auth, for the same logins.
  return overrideText(header, meta, r, traefikLayer({ ...meta, form: undefined }, r, proxy), proxy);
}

/** The first line of a release's compose.yaml once pinYaml is merged into it. */
export const PIN_MARK = "# landfall named the project and pinned the images it built here: docker compose -f compose.yaml finds them too";

/**
 * What a release's compose.yaml gets merged in: the project name and the tags of the images the release built.
 * The override has them as well, but `docker compose -f compose.yaml` (or a project loaded from the `current`
 * symlink without it) would otherwise be named after the folder and build again, which fails without the sources.
 */
export function pinYaml(meta: AppMeta, r: Release): string {
  const builds = r.services.filter((s) => s.build);
  const services = builds.flatMap((s) => [`  ${q(s.name)}:`, `    image: ${q(builtImage(meta.name, s.name, r.id))}`]);
  return [`name: ${q(projectName(meta))}`, ...(services.length ? ["services:", ...services] : [])].join("\n") + "\n";
}
