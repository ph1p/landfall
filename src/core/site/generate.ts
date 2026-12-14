import { parse as parseYaml, parseDocument } from "yaml";
import { analyze } from "./analyze";
import { localCompose } from "./compose-config";
import { volumeName } from "./compose-edit";
import type { SiteKind } from "./meta";
import { routed } from "./routing";
import { yamlStr as q } from "../traefik/compose";
import { managed } from "../lib/confgen";

/** What serves a static site. */
export const STATIC_IMAGE = "nginx:alpine";

/** The services of a compose file with no app of its own (nothing built, nothing routed: databases, caches); undefined otherwise. */
export function backingServices(dir: string, file: string): string[] | undefined {
  let config: any;
  try {
    config = localCompose(dir, file);
  } catch {
    return;
  }
  const names = Object.keys(config?.services ?? {});
  if (!names.length) return;
  const a = analyze(config, dir, (d) => d, { auto: true });
  return a.services.some((s) => s.build || routed(s)) ? undefined : names;
}

/** The service name the app gets beside these backing services: app, unless one of them is called that. */
export const besideName = (backing: string[]) => ["app", "web", "site"].find((n) => !backing.includes(n)) ?? `app-${backing.length}`;

/**
 * A compose file of backing services with the generated app added to it: the app depends on them, and their
 * ports stay off the server's public interfaces (the app reaches them by service name). The user's file is kept
 * uninterpolated, so compose on the server fills its ${VARS} from the site's .env.
 */
export function besideCompose(raw: string, file: string, generated: string): string {
  const doc = parseDocument(raw);
  const gen = parseYaml(generated) ?? {};
  const backing = Object.keys((doc.toJS() as any)?.services ?? {});
  const name = besideName(backing);
  for (const s of backing) doc.deleteIn(["services", s, "ports"]);
  doc.setIn(["services", name], doc.createNode({ ...gen.services.app, depends_on: backing }));
  for (const [k, v] of Object.entries<any>(gen.volumes ?? {})) doc.setIn(["volumes", k], doc.createNode(v ?? {}));
  return `${managed(`${file} with the app added as ${name}; \`lf init\` writes one you can edit into your project`)}\n${doc.toString()}`;
}

/**
 * compose.yaml landfall writes for a site deployed without one.
 * port: where Traefik sends requests; none, a worker: it runs without a domain.
 */
export function generatedCompose(
  kind: Exclude<SiteKind, "compose">,
  o: { port?: number; image?: string; app?: string; volumes?: string[]; local?: string[]; sent?: boolean } = {},
): string {
  const head = `${managed(`lf deploy, for a ${kind === "static" ? "static folder" : kind === "image" ? "prebuilt image" : o.app ? `${o.app} app` : "Dockerfile"}; \`lf init\` writes one you can edit into your project`)}\nservices:\n`;
  if (kind === "static") {
    return `${head}  web:
    image: ${STATIC_IMAGE}
    restart: unless-stopped
    volumes:
      - ./public:/usr/share/nginx/html:ro
      - ./nginx.conf:/etc/nginx/conf.d/default.conf:ro
    x-landfall:
      port: 80
`;
  }
  const volumes = o.volumes ?? [];
  return `${head}  app:
    ${kind === "image" ? `image: ${q(o.image!)}${o.sent ? "\n    pull_policy: never" : ""}` : "build: ."}
    restart: unless-stopped${o.app ? "\n    init: true" : ""}
    env_file:
      - path: .env
        required: false
${volumes.length ? `    volumes:\n${volumes.map((v) => `      - ${q(`${volumeName(v)}:${v}`)}\n`).join("")}` : ""}${o.port ? `    x-landfall:\n      port: ${o.port}\n` : ""}${
    volumes.length
      ? `volumes:\n${volumes.map((v) => `  ${q(volumeName(v))}: ${o.local?.includes(volumeName(v)) ? "{ x-landfall: { local: true } }" : "{}"}\n`).join("")}`
      : ""
  }`;
}

export function nginxConf(spa: boolean): string {
  return `${managed("lf deploy, for a static folder")}
server {
  listen 80;
  server_name _;
  root /usr/share/nginx/html;
  index index.html;
  absolute_redirect off;

  gzip on;
  gzip_types text/plain text/css application/javascript application/json image/svg+xml application/xml;

  location ~* \\.(?:css|js|mjs|woff2?|ttf|otf|eot|svg|png|jpe?g|gif|webp|avif|ico)$ {
    expires 30d;
    add_header Cache-Control "public";
    try_files $uri =404;
  }

  location / {
    try_files $uri $uri/ $uri.html ${spa ? "/index.html" : "=404"};
  }

  error_page 404 /404.html;
  location = /404.html { internal; }
}
`;
}
