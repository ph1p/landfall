// The DNS providers landfall names the variables for. No imports: the web page reads it too.

/** Others work by their lego name with KEY=value lines. */
export const DNS_PROVIDERS: Record<string, { label: string; vars: string[] }> = {
  cloudflare: { label: "Cloudflare", vars: ["CF_DNS_API_TOKEN"] },
  hetzner: { label: "Hetzner", vars: ["HETZNER_API_TOKEN"] },
  digitalocean: { label: "DigitalOcean", vars: ["DO_AUTH_TOKEN"] },
  route53: { label: "Route 53", vars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION"] },
};
