// How a server gets certificates, from its saved settings only. No node: imports: the web page uses it too.

/** How a server gets its certificates, as the web UI and lf traefik status show it. */
export function certMode(s: { dns?: { provider: string }; behind?: { ips: string[] } }): "http" | "dns" | "lb" {
  return s.dns ? "dns" : s.behind ? "lb" : "http";
}

/**
 * Whether a server of a group gets a service's own certificate by HTTP challenge, which only the server DNS points at
 * passes. A load balancer in front (lf traefik behind) does not help: it only holds the certificate of a tls: lb service.
 */
export const httpCert = (s: { dns?: unknown }) => !s.dns;
