// Certificates by DNS challenge (lf traefik dns): Traefik proves a domain by a TXT record it sets through the DNS
// provider's API, so every server of a group gets its certificate, whichever one DNS points at. The provider's
// credentials live on the server only, in traefik/dns.env (mode 600); the local config keeps their names.
import { isCidr } from "../site/x-landfall";
import { fail } from "../lib/fail";
import { DNS_PROVIDERS } from "./dns-providers";

export { DNS_PROVIDERS };

/** A lego provider name, as Traefik's dnschallenge.provider takes it. */
const PROVIDER = /^[a-z][a-z0-9]{1,30}$/;
const VAR = /^[A-Z][A-Z0-9_]{0,63}$/;

export function checkDnsProvider(p: string) {
  if (!PROVIDER.test(p)) fail(`not a DNS provider name: ${p} (lego's name, like ${Object.keys(DNS_PROVIDERS).join(", ")})`);
  return p;
}

/**
 * The provider's credentials from what --token-stdin, --token or $LANDFALL_SECRET_TOKEN gave: one value for a provider
 * with one variable, else KEY=value lines. Values never appear in an error.
 */
export function parseDnsToken(provider: string, text: string): Record<string, string> {
  const known = DNS_PROVIDERS[provider];
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) fail("no token given: pipe it to --token-stdin, or set $LANDFALL_SECRET_TOKEN");
  const pairs = lines.every((l) => /^[A-Z][A-Z0-9_]*=/.test(l));
  let vars: Record<string, string>;
  if (!pairs) {
    if (lines.length > 1) fail("give one token, or KEY=value lines, one per variable");
    if (!known) fail(`landfall does not know ${provider}'s variables: give them as KEY=value lines (see lego's page for ${provider})`);
    if (known.vars.length > 1) fail(`${known.label} needs ${known.vars.join(", ")}: give them as KEY=value lines`);
    vars = { [known.vars[0]]: lines[0] };
  } else {
    vars = {};
    for (const l of lines) {
      const i = l.indexOf("=");
      const k = l.slice(0, i);
      if (!VAR.test(k)) fail(`not a variable name: ${k}`);
      if (k in vars) fail(`${k} is given twice`);
      vars[k] = l.slice(i + 1);
    }
    const missing = (known?.vars ?? []).filter((v) => !(v in vars));
    if (missing.length) fail(`${known!.label} needs ${missing.join(", ")} too`);
  }
  for (const [k, v] of Object.entries(vars)) {
    if (!v) fail(`${k} is empty`);
    // The env file quotes each value in single quotes: one inside would end it.
    if (/['\0]/.test(v)) fail(`${k} contains a character landfall cannot write to an env file (' or NUL)`);
  }
  return vars;
}

/** dns.env's content: KEY='value' lines, as docker compose's env_file reads them. */
export const dnsEnvFile = (vars: Record<string, string>) =>
  Object.entries(vars)
    .map(([k, v]) => `${k}='${v}'\n`)
    .join("");

/** What the journal and messages say about the credentials: the names, never the values. */
export const dnsVarsText = (vars: string[]) => vars.map((v) => `${v}=…`).join(" ");

/** lf traefik behind's addresses: IPs or CIDR ranges, at least one. */
export function checkBehind(list: string[]): string[] {
  const ips = [
    ...new Set(
      list
        .flatMap((v) => v.split(","))
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
  if (!ips.length) fail("name the load balancer's addresses, like lf traefik behind 10.0.0.0/16");
  const bad = ips.filter((v) => !isCidr(v));
  if (bad.length) fail(`not an IP address or CIDR range: ${bad.join(", ")}`);
  if (ips.some((v) => v === "0.0.0.0/0" || v === "::/0")) fail("trusting every address lets any client fake its own; name the load balancer's addresses");
  return ips;
}

/** How a server gets its certificates, as the web UI and lf traefik status show it. */
export function certMode(s: { dns?: { provider: string }; behind?: { ips: string[] } }): "http" | "dns" | "lb" {
  return s.dns ? "dns" : s.behind ? "lb" : "http";
}
