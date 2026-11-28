// How a server gets certificates, from its saved settings only. No node: imports: the web page uses it too.

/** How a server gets its certificates, as the web UI and lf traefik status show it. */
export function certMode(s: { dns?: { provider: string }; behind?: { ips: string[] } }): "http" | "dns" | "lb" {
  return s.dns ? "dns" : s.behind ? "lb" : "http";
}
