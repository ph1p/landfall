import { sv } from "../../lib/store";
import { ifOk, run } from "../../lib/jobs";
import { Actions, Body, Card, CardHead, Kv, MONO, Sub, cx } from "../../ui/kit";
import { MenuBtn } from "../../ui/menu";
import { confirmDlg, dialog } from "../../ui/dialog";
import { P } from "./settings";
import { DNS_PROVIDERS } from "../../../../core/traefik/dns-providers";

/** How Traefik gets certificates: HTTP challenge, DNS challenge (lf traefik dns) or a load balancer in front (lf traefik behind). */
export function CertsCard({
  n,
  dns,
  behind,
  reload,
}: {
  n: string;
  dns?: { provider: string; vars: string[] } | null;
  behind?: { ips: string[]; proxyProtocol?: boolean } | null;
  reload: { server: string; after: ReturnType<typeof ifOk> };
}) {
  const label = (p: string) => DNS_PROVIDERS[p]?.label ?? p;
  const dnsDlg = () =>
    dialog({
      title: `Certificates by DNS challenge on ${n}`,
      text: "Traefik proves each domain with a TXT record it sets through your DNS provider's API. No open port is needed, so every server of a group gets its certificate.\nRuns lf traefik dns, which restarts Traefik. The token is written to the server only.",
      fields: [
        {
          name: "provider",
          label: "Provider",
          type: "select",
          value: dns?.provider && DNS_PROVIDERS[dns.provider] ? dns.provider : "cloudflare",
          options: [...Object.entries(DNS_PROVIDERS).map(([value, p]) => ({ value, label: p.label })), { value: "other", label: "Another lego provider" }],
        },
        {
          name: "other",
          label: "lego provider name",
          mono: true,
          when: (v) => v.provider === "other",
          check: (p) => !/^[a-z][a-z0-9]{1,30}$/.test(p) && "Not a provider name",
        },
        {
          name: "token",
          label: "API token",
          type: "password",
          when: (v) => v.provider !== "other" && DNS_PROVIDERS[v.provider]?.vars.length === 1,
          hint: "Needs the right to edit DNS records of your zones.",
        },
        {
          name: "lines",
          label: "Credentials (KEY=value, one per line)",
          type: "textarea",
          mono: true,
          when: (v) => v.provider === "other" || DNS_PROVIDERS[v.provider]?.vars.length !== 1,
          placeholder: DNS_PROVIDERS.route53.vars.map((k) => `${k}=…`).join("\n"),
        },
      ],
      ok: "Apply",
      onOk: (v) => {
        const p = v.provider === "other" ? v.other.trim() : v.provider;
        const secret = v.provider !== "other" && DNS_PROVIDERS[p]?.vars.length === 1 ? v.token : v.lines;
        run(["traefik", "dns", p, ...sv(n), "--token", secret, "-y"], reload);
      },
    });
  const behindDlg = () =>
    dialog({
      title: `Load balancer in front of ${n}`,
      text: "Traefik then believes these addresses about the client (X-Forwarded-For, PROXY protocol). Sites with x-landfall.tls: lb get plain HTTP from the balancer, which ends TLS.\nRuns lf traefik behind, which restarts Traefik.",
      fields: [
        {
          name: "ips",
          label: "Addresses (IPs or CIDR ranges, comma-separated)",
          mono: true,
          value: behind?.ips.join(", ") ?? "",
          placeholder: "10.0.0.0/16",
          required: "Name the balancer's addresses",
        },
        { name: "pp", label: "The balancer speaks the PROXY protocol", type: "check", value: !!behind?.proxyProtocol },
      ],
      ok: "Apply",
      onOk: (v) =>
        run(
          [
            "traefik",
            "behind",
            ...String(v.ips)
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            ...sv(n),
            ...(v.pp ? ["--proxy-protocol"] : []),
            "-y",
          ],
          reload,
        ),
    });
  const off = (what: "dns" | "behind", text: string) =>
    confirmDlg({
      title: what === "dns" ? `Back to the HTTP challenge on ${n}?` : `Remove the load balancer on ${n}?`,
      text,
      ok: "Turn off",
      danger: true,
      onOk: () => run(["traefik", what, "off", ...sv(n), "-y"], reload),
    });
  return (
    <Card>
      <CardHead>
        Certificates <Sub>how Let's Encrypt checks this server's domains</Sub>
        <Actions>
          <MenuBtn
            title="Change how certificates are made"
            items={[
              { label: dns ? "Change DNS provider" : "Use a DNS challenge", hint: "lf traefik dns", run: dnsDlg },
              dns
                ? {
                    label: "Back to the HTTP challenge",
                    hint: "lf traefik dns off",
                    run: () => off("dns", "Traefik deletes the DNS credentials and renews over port 80 again. Revoke the token at your provider yourself."),
                  }
                : null,
              "-",
              { label: behind ? "Change the load balancer" : "Behind a load balancer", hint: "lf traefik behind", run: behindDlg },
              behind
                ? {
                    label: "No load balancer",
                    cls: "danger",
                    hint: "lf traefik behind off",
                    run: () => off("behind", "Traefik trusts no forwarded headers again. Sites with tls: lb redirect to HTTPS."),
                  }
                : null,
            ]}
          />
        </Actions>
      </CardHead>
      <Body>
        <Kv
          pairs={[
            [
              "challenge",
              dns ? (
                <>
                  DNS via {label(dns.provider)} <span className={cx("dim", MONO)}>({dns.vars.join(", ")})</span>
                </>
              ) : (
                <>
                  HTTP <span className="dim">(Let's Encrypt asks this server on port 80)</span>
                </>
              ),
            ],
            [
              "load balancer",
              behind ? (
                <span className={MONO}>
                  {behind.ips.join(", ")}
                  {behind.proxyProtocol && <span className="dim"> · PROXY protocol</span>}
                </span>
              ) : (
                <span className="dim">none</span>
              ),
            ],
          ]}
        />
        <p className={cx("faint", P)}>
          With several servers for one site, use a DNS challenge or a load balancer: the HTTP challenge only works on the server DNS points at.
        </p>
      </Body>
    </Card>
  );
}
