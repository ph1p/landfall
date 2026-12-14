// Traefik's own compose file, and the YAML and label quoting the generated files share.
import { managed } from "../lib/confgen";
import { ACCESS_LOG_FLAGS } from "./traffic-merge";
import { DYNAMIC_DIR, NETWORK, TRAEFIK_DIR, TUNNEL_PORT, LB_ONLY, TUNNEL_ROUTER } from "../ssh/templates";

/** Compose interpolates `$` in label values; `$$` is a literal one. */
export const composeEscape = (s: string) => s.replace(/\$/g, "$$$$");
/** A YAML string: JSON's double-quoted form is valid YAML. */
export const yamlStr = (s: string) => JSON.stringify(s);

export interface TraefikOpts {
  email?: string;
  image: string;
  staging: boolean;
  /** network_mode: host — traefik binds 80/443 itself, so it sees real client IPs (also IPv6) and ufw guards it. */
  hostNetwork?: boolean;
  /** HTTP/3 (QUIC) on websecure; bridge mode also publishes 443/udp. */
  http3?: boolean;
  /** The JSON access log on stdout that lf traffic reads; on unless false. */
  accessLog?: boolean;
  dashboard?: { host: string; htpasswd: string };
  /** A tenant's Traefik: TLS passed through from the central one, on 127.0.0.1:port only. */
  tenant?: { uid: number; port: number; trustedIP: string };
  /** Certificates by DNS challenge with this lego provider; its credentials are in dns.env beside the compose file. */
  dnsProvider?: string;
  /** A load balancer or proxy in front: Traefik believes these addresses about the client (and their PROXY protocol). */
  behind?: { ips: string[]; proxyProtocol?: boolean };
  /**
   * The tunnel entrypoint asks for the login in TUNNEL_AUTH_FILE. On the host network every local user reaches
   * 127.0.0.1:8080, tenants included, and the API lists every router and domain: with tenants on, the tunnel needs one.
   */
  tunnelAuth?: boolean;
}

/** The dashboard tunnel's password in plain text, mode 600: lf traefik dashboard prints it, lf edge reads the API with it. */
export const TUNNEL_PASSWORD = `${TRAEFIK_DIR}/tunnel.password`;
/** The tunnel's basic auth middleware (tunnel-auth@file), mode 600: the hash stays out of the container's labels. */
export const TUNNEL_AUTH_FILE = `${DYNAMIC_DIR}/tunnel-auth.yml`;
/** The user the tunnel asks for. */
export const TUNNEL_USER = "admin";
/** The tunnel router's middlewares carry this when the tunnel asks for a login. */
export const TUNNEL_AUTH = "tunnel-auth@file";
/** Shell test: Traefik's compose file puts the tunnel behind its login. */
export const TUNNEL_LOCKED = `grep -q '${TUNNEL_AUTH}' ${TRAEFIK_DIR}/docker-compose.yml 2>/dev/null`;

/** The file provider's config for TUNNEL_AUTH_FILE. */
export const tunnelAuthYaml = (htpasswd: string) => `${managed("the dashboard tunnel's login; lf traefik dashboard prints it")}
http:
  middlewares:
    tunnel-auth:
      basicAuth:
        users:
          - ${yamlStr(htpasswd)}
`;

/**
 * Writes the tunnel's password and its middleware from $TUNNEL_PW and $TUNNEL_AUTH, unless the server has both
 * already: every admin machine then uses the one password on the server. Both belong to the owner of the Traefik
 * folder, so the deploy login reads the password when a root script wrote it. Run it before the compose file
 * changes: lf undo goes backwards and puts the compose file back before it removes the middleware.
 */
export const TUNNEL_AUTH_SH = `if [ ! -s ${TUNNEL_PASSWORD} ] || [ ! -s ${TUNNEL_AUTH_FILE} ]; then
  tu1=$(saved ${TUNNEL_PASSWORD})
  tu2=$(saved ${TUNNEL_AUTH_FILE})
  printf '%s\\n' "$TUNNEL_PW" | _put ${TUNNEL_PASSWORD} 600
  printf '%s' "$TUNNEL_AUTH" | _put ${TUNNEL_AUTH_FILE} 600
  chown "$(stat -c %u:%g ${TRAEFIK_DIR})" ${TUNNEL_PASSWORD} ${TUNNEL_AUTH_FILE} 2>/dev/null || true
  record "set a password on traefik's dashboard tunnel" "$tu1; $tu2"
fi
`;

/** The file beside Traefik's compose file with the DNS provider's credentials (lf traefik dns), mode 600. */
export const DNS_ENV = "dns.env";

/** dynamic/landfall.yml: hosts no router serves get no certificate, so they look like nothing is there. */
export const TLS_FILE = `${managed("rewritten by `lf traefik setup`; other files in this folder are yours")}
tls:
  options:
    default:
      # Refuse the handshake for a name no certificate covers: no 404, no warning about a bad certificate.
      sniStrict: true
`;

export function traefikCompose(o: TraefikOpts): string {
  const t = o.tenant;
  if (t) o = { ...o, hostNetwork: false, http3: false, dashboard: undefined, dnsProvider: undefined, behind: undefined, tunnelAuth: undefined };
  const b = o.behind?.ips.length ? o.behind : undefined;
  const cmd = [
    "--providers.docker=true",
    "--providers.docker.exposedbydefault=false",
    `--providers.docker.network=${NETWORK}`,
    "--providers.file.directory=/etc/traefik/dynamic",
    ...(t
      ? []
      : [
          "--entrypoints.web.address=:80",
          "--entrypoints.web.http.redirections.entrypoint.to=websecure",
          "--entrypoints.web.http.redirections.entrypoint.scheme=https",
        ]),
    "--entrypoints.websecure.address=:443",
    // Only the central Traefik's address may say who the client is: any other, and a container could fake it.
    ...(t ? [`--entrypoints.websecure.proxyProtocol.trustedIPs=${t.trustedIP}`] : []),
    ...(b
      ? [
          ...["web", "websecure"].map((e) => `--entrypoints.${e}.forwardedHeaders.trustedIPs=${b.ips.join(",")}`),
          ...(b.proxyProtocol ? ["web", "websecure"].map((e) => `--entrypoints.${e}.proxyProtocol.trustedIPs=${b.ips.join(",")}`) : []),
          // Routers on web (x-landfall.tls: lb) come before the redirect to HTTPS: the balancer already ended TLS.
          "--entrypoints.web.http.redirections.entrypoint.priority=1",
        ]
      : []),
    "--entrypoints.websecure.http.tls.certresolver=le",
    "--certificatesresolvers.le.acme.storage=/letsencrypt/acme.json",
    // Port 80 belongs to the central Traefik: a tenant proves its domains over TLS.
    // A DNS challenge needs no port at all: every server of a group gets its certificate, whichever one DNS points at.
    t
      ? "--certificatesresolvers.le.acme.tlschallenge=true"
      : o.dnsProvider
        ? `--certificatesresolvers.le.acme.dnschallenge.provider=${o.dnsProvider}`
        : "--certificatesresolvers.le.acme.httpchallenge.entrypoint=web",
    "--log.level=INFO",
    // JSON lines: lf traffic aggregates them on the server; plain log lines without color codes for lf certs.
    ...(o.accessLog === false ? [] : ACCESS_LOG_FLAGS),
    "--log.nocolor=true",
  ];
  // Optional: Let's Encrypt no longer mails expiry warnings, the address is only an account contact.
  if (o.email) cmd.push(`--certificatesresolvers.le.acme.email=${o.email}`);
  if (o.http3) cmd.push("--entrypoints.websecure.http3=true");
  if (o.staging) cmd.push("--certificatesresolvers.le.acme.caserver=https://acme-staging-v02.api.letsencrypt.org/directory");
  const labels: string[] = [];
  // The dashboard always answers on the tunnel entrypoint (`lf traefik dashboard`), only to the host itself:
  // bridge mode sees the tunnel come from the network's gateway, which install writes to .env.
  cmd.push("--api.dashboard=true", `--entrypoints.tunnel.address=${o.hostNetwork ? "127.0.0.1" : ""}:${TUNNEL_PORT}`);
  labels.push(
    "traefik.enable=true",
    `traefik.http.routers.${TUNNEL_ROUTER}.rule=PathPrefix(\`/\`)`,
    `traefik.http.routers.${TUNNEL_ROUTER}.entrypoints=tunnel`,
    `traefik.http.routers.${TUNNEL_ROUTER}.service=api@internal`,
    `traefik.http.routers.${TUNNEL_ROUTER}.middlewares=tunnel-only${o.tunnelAuth ? `,${TUNNEL_AUTH}` : ""}`,
    // A tenant's tunnel comes through a relay container on the network.
    `traefik.http.middlewares.tunnel-only.ipallowlist.sourcerange=127.0.0.1/32,${t ? "${LANDFALL_SUBNET:-127.0.0.1/32}" : "${LANDFALL_GATEWAY:-127.0.0.1}/32"}`,
  );
  // On the host network the container publishes no port: without a service of its own, the docker provider fails
  // ("port is missing") and drops every router of this container, the tunnel's too. This one is never routed to.
  if (o.hostNetwork) labels.push(`traefik.http.services.${TUNNEL_ROUTER}.loadbalancer.server.port=${TUNNEL_PORT}`);
  // tls: lb routers listen on port 80 next to the redirect: they answer the balancer and the server itself, others get 403.
  // PROXY protocol hands Traefik the visitor's address, not the balancer's: there (and without lf traefik behind) all pass,
  // and the cloud firewall must keep the others out.
  const lbFrom = b && !b.proxyProtocol ? [...b.ips, "127.0.0.1/32", "${LANDFALL_GATEWAY:-127.0.0.1}/32"] : ["0.0.0.0/0", "::/0"];
  if (!t) labels.push(`traefik.http.middlewares.${LB_ONLY}.ipallowlist.sourcerange=${lbFrom.join(",")}`);
  if (o.dashboard) {
    labels.push(
      `traefik.http.routers.dashboard.rule=Host(\`${o.dashboard.host}\`)`,
      "traefik.http.routers.dashboard.entrypoints=websecure",
      "traefik.http.routers.dashboard.service=api@internal",
      "traefik.http.routers.dashboard.middlewares=dashboard-auth",
      `traefik.http.middlewares.dashboard-auth.basicauth.users=${composeEscape(o.dashboard.htpasswd)}`,
    );
  }
  return `${managed("regenerate with `lf traefik setup`")}
services:
  traefik:
    image: ${o.image}
    container_name: traefik
    restart: unless-stopped
${o.dnsProvider ? `    env_file:\n      - ./${DNS_ENV}\n` : ""}    command:
${cmd.map((c) => `      - ${yamlStr(c)}`).join("\n")}
${
  o.hostNetwork
    ? "    network_mode: host\n"
    : `    ports:
${t ? `      - "127.0.0.1:${t.port}:443"` : '      - "80:80"\n      - "443:443"'}
${o.http3 ? '      - "443:443/udp"\n' : ""}`
}    volumes:
      - ${t ? `/run/user/${t.uid}/docker.sock` : "/var/run/docker.sock"}:/var/run/docker.sock:ro
      - ./letsencrypt:/letsencrypt
      - ./dynamic:/etc/traefik/dynamic:ro
${o.hostNetwork ? "" : `    networks:\n      - ${NETWORK}\n`}${labels.length ? `    labels:\n${labels.map((l) => `      - ${yamlStr(l)}`).join("\n")}\n` : ""}${
    // Host mode still reaches sites by their IP on the web network (providers.docker.network).
    o.hostNetwork ? "" : `networks:\n  ${NETWORK}:\n    external: true\n`
  }`;
}
