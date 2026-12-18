import { useEffect } from "react";
import { S, isTenant, sv } from "../../lib/store";
import { ensure, fetchInto, load } from "../../lib/api";
import { TunnelBtn, ifOk, run } from "../../lib/jobs";
import { Actions, Body, Btn, Card, CardHead, Kv, MONO, Note, cx, pending } from "../../ui/kit";
import { MenuBtn } from "../../ui/menu";
import { confirmDlg, dialog, domainOk, passwordError, userError } from "../../ui/dialog";
import { P } from "./settings";
import { CertsCard } from "./certs";
import { RedirectsCard } from "./redirects";
import { RoutesCard } from "./routes";

/** Traefik on server n: its dashboard (domain and tunnel) and how landfall runs it. */
export function TraefikView({ n }: { n: string }) {
  const st = S.settings[n];
  useEffect(() => ensure("proxy", n, "/traefik"));
  const wait = pending(st, "reading the settings…");
  if (wait) return wait;
  const x = st!.data!;
  const reloadAll = () => (load(n, "traefik", true), load(n, "apps", true), fetchInto("proxy", n, "/traefik"));
  const reload = { server: n, after: ifOk(reloadAll) };
  const paths = S.state.paths;
  const dashboard = () =>
    dialog({
      title: `Traefik dashboard on ${n}`,
      text: "Serves the dashboard on a domain behind a login. Without one it stays reachable through an SSH tunnel only (Open via tunnel).\nRuns lf traefik setup, which reconfigures landfall's Traefik.",
      fields: [
        {
          name: "domain",
          label: "Domain",
          value: x.traefik.dashboard ?? "",
          mono: true,
          placeholder: x.domains[0] ? `traefik.${x.domains[0]}` : "traefik.example.com",
          hint: x.traefik.dashboard ? "Empty: take the dashboard off its domain." : "Needs an A record pointing at the server.",
          required: !x.traefik.dashboard && "Give a domain, or use the tunnel",
          check: (d) => d && !domainOk(d) && "Not a domain",
        },
        {
          legend: "Login",
          when: (v) => v.domain.trim(),
          fields: [
            {
              row: [
                { name: "user", label: "User", value: "admin", placeholder: "admin", check: (u) => userError(u || "admin") },
                {
                  name: "password",
                  label: `Password (${S.state.rules.minPassword}+ characters)`,
                  type: "password",
                  check: (pw) => pw && passwordError(pw),
                  hint: x.traefik.dashboard ? "Empty: keeps the current one." : "Empty: a generated one, shown in the output.",
                },
              ],
            },
          ],
        },
      ],
      ok: "Apply",
      onOk: (v) => {
        const d = v.domain.trim();
        const user = v.user.trim() || "admin";
        const argv = ["traefik", "setup", ...sv(n), "--dashboard", d || "off"];
        if (d) argv.push("--dashboard-user", user, ...(v.password ? ["--dashboard-password", v.password] : []));
        run(argv, reload);
      },
    });
  const traefikDialog = () =>
    dialog({
      title: `Traefik on ${n}`,
      text: "Runs lf traefik setup, which reconfigures landfall's Traefik and restarts it (a few seconds without traffic). The settings are remembered.",
      fields: [
        {
          name: "http3",
          label: "HTTP/3 (QUIC on 443/udp)",
          type: "check",
          value: x.traefik.http3,
          hint: "Faster on lossy and mobile connections; browsers that can't use it fall back to HTTP/2.",
        },
        {
          name: "accessLog",
          label: "Access log (JSON)",
          type: "check",
          value: x.traefik.accessLog,
          hint: "One line per request in Traefik's output: the Traffic tab counts them.",
        },
        {
          name: "mode",
          label: "Ports",
          type: "select",
          value: x.traefik.hostNetwork ? "host" : "docker",
          options: [
            { value: "docker", label: "Published by Docker (default)" },
            { value: "host", label: "Host network: real client IPs, ufw guards 80/443" },
          ],
        },
        { name: "image", label: "Image", value: x.traefik.image, placeholder: S.state.defaultImage },
        {
          name: "email",
          label: "Let's Encrypt e-mail (optional)",
          value: x.traefik.email ?? "",
          hint: "Only the account contact; Let's Encrypt no longer mails expiry warnings.",
        },
        { name: "staging", label: "Let's Encrypt staging CA (test certificates, browsers warn)", type: "check", value: x.traefik.staging },
      ],
      ok: "Apply",
      onOk: (v) => {
        const argv = [
          "traefik",
          "setup",
          ...sv(n),
          v.http3 ? "--http3" : "--no-http3",
          v.accessLog ? "--access-log" : "--no-access-log",
          v.mode === "host" ? "--host-network" : "--no-host-network",
          v.staging ? "--staging" : "--no-staging",
        ];
        if (v.image.trim()) argv.push("--image", v.image.trim());
        if (v.email.trim()) argv.push("--email", v.email.trim());
        run(argv, reload);
      },
    });
  // lf traefik setup refuses to touch a Traefik the server already had.
  const o = S.overview[n]?.data;
  const foreign = o?.adopted ? o.proxy : "";
  const ts = S.proxy[n]?.data;
  const ctr = ts ? ts.container : o?.traefik ? { name: o.proxy } : null;
  const apps = o?.apps.length ?? 0;
  const tenant = isTenant(n);
  const removeDlg = () =>
    dialog({
      title: `Remove Traefik from ${n}?`,
      text: `Stops it and removes its config.${apps ? ` ${apps === 1 ? "The app" : `All ${apps} apps`} will be unreachable until it is set up again.` : ""} lf undo puts it back.`,
      fields: [
        {
          name: "certs",
          type: "check",
          label: "Also delete the Let's Encrypt certificates",
          value: false,
          hint: "They come back from Let's Encrypt on the next install, within its rate limits.",
        },
      ],
      ok: "Remove it",
      danger: true,
      onOk: (v) => run(["traefik", "rm", ...sv(n), "-y", ...(v.certs ? ["--certs"] : [])], reload),
    });
  const useDlg = (name: string) =>
    dialog({
      title: `Route apps on ${n} through ${name}?`,
      text: "landfall reads its network, entrypoint and certificate resolver from its flags. Fill them in only when it is configured by a file. That Traefik is never changed.",
      fields: [
        { name: "network", label: "Docker network (optional)", value: "", mono: true, placeholder: "read from its flags" },
        { name: "entrypoint", label: "HTTPS entrypoint (optional)", value: "", mono: true, placeholder: "the one on :443" },
        { name: "resolver", label: "Certificate resolver (optional)", value: "", mono: true, placeholder: "read from its flags" },
      ],
      ok: "Use it",
      onOk: (v) =>
        run(
          ["traefik", "use", name, ...sv(n), ...(["network", "entrypoint", "resolver"] as const).flatMap((k) => (v[k].trim() ? [`--${k}`, v[k].trim()] : []))],
          reload,
        ),
    });
  const dash = o?.dashboard ?? { hosts: x.traefik.dashboard ? [x.traefik.dashboard] : [], tunnel: false };
  const removeDashboard = () =>
    confirmDlg({
      title: `Take the Traefik dashboard off ${dash.hosts.join(", ")}?`,
      text: "The domain stops serving the dashboard and its login goes. The dashboard stays reachable through the SSH tunnel only: it answers the server itself, never the internet, and lf edge reads Traefik through it.\nRuns lf traefik setup --dashboard off, which reconfigures landfall's Traefik. Put on a domain brings it back, with a new password unless you give one.",
      ok: "Remove from domain",
      danger: true,
      onOk: () => run(["traefik", "setup", ...sv(n), "--dashboard", "off"], reload),
    });
  const dashArgv = ["traefik", "dashboard", ...sv(n)];
  return (
    <>
      <Card>
        <CardHead>
          Dashboard{" "}
          <Actions>
            {!foreign && (
              <Btn cls="sm" on={dashboard}>
                {dash.hosts.length ? "Domain & login" : "Put on a domain"}
              </Btn>
            )}
            {!foreign && x.traefik.dashboard && (
              <Btn cls="sm" title="lf traefik setup --dashboard off: the domain stops serving it; the SSH tunnel stays" on={removeDashboard}>
                Remove from domain
              </Btn>
            )}
          </Actions>
        </CardHead>
        <Body>
          <Kv
            pairs={[
              [
                "domain",
                dash.hosts.length ? (
                  <>
                    {dash.hosts.map((h, k) => (
                      <span key={h}>
                        {k > 0 && ", "}
                        <a href={`https://${h}`} target="_blank" rel="noopener">
                          {h}
                        </a>
                      </span>
                    ))}{" "}
                    <span className="dim">(with its login)</span>
                  </>
                ) : (
                  <span className="dim">none{foreign ? "" : ": only through the tunnel"}</span>
                ),
              ],
              [
                "tunnel",
                dash.tunnel ? (
                  <>
                    <TunnelBtn n={n} argv={dashArgv} label="Open via tunnel" /> <span className={cx("dim", MONO)}>lf traefik dashboard</span>
                  </>
                ) : foreign ? (
                  <span className="dim">
                    route its dashboard (api@internal) to a domain, or run <span className={MONO}>lf traefik dashboard --port &lt;its api port&gt;</span>
                  </span>
                ) : (
                  <span className="dim">
                    none: <span className={MONO}>lf traefik setup</span> adds it
                  </span>
                ),
              ],
            ]}
          />
        </Body>
      </Card>
      <Card>
        <CardHead>
          Traefik
          <Actions>
            {ctr && (
              <Btn cls="sm" title="lf traefik logs -f: certificate errors show up here" on={() => run(["traefik", "logs", ...sv(n), "-f"], { server: n })}>
                Logs
              </Btn>
            )}
            {!foreign && (
              <Btn cls="sm" on={traefikDialog}>
                Settings
              </Btn>
            )}
            <MenuBtn
              title="More for Traefik"
              items={[
                ctr && !foreign
                  ? {
                      label: "Restart",
                      hint: "lf traefik restart",
                      run: () =>
                        confirmDlg({
                          title: `Restart Traefik on ${n}?`,
                          text: "Every app is unreachable for a few seconds.",
                          ok: "Restart",
                          danger: true,
                          onOk: () => run(["traefik", "restart", ...sv(n)], reload),
                        }),
                    }
                  : null,
                !tenant && (ctr || foreign) ? "-" : null,
                tenant
                  ? null
                  : foreign
                    ? {
                        label: `Stop using ${foreign}`,
                        cls: "danger",
                        hint: "lf traefik rm",
                        run: () =>
                          confirmDlg({
                            title: `Stop routing apps on ${n} through ${foreign}?`,
                            text: "It keeps running and keeps routing the apps until they are redeployed. lf traefik setup installs landfall's own afterwards.",
                            ok: "Stop using it",
                            danger: true,
                            onOk: () => run(["traefik", "rm", ...sv(n), "-y"], reload),
                          }),
                      }
                    : ctr
                      ? { label: "Remove Traefik", cls: "danger", hint: "lf traefik rm", run: removeDlg }
                      : null,
              ]}
            />
          </Actions>
        </CardHead>
        <Body>
          {foreign && (
            <Note>
              Apps go through <b className={MONO}>{foreign}</b>, a Traefik landfall did not install: it is configured in its own files. landfall changes it only
              when you turn its access log on or off.
            </Note>
          )}
          <Kv
            pairs={[
              ["image", x.traefik.summary],
              ["e-mail", x.traefik.email ?? "none"],
              [
                "HTTP/3",
                x.traefik.http3 ? (
                  <>
                    on <span className="dim">(443/udp)</span>
                  </>
                ) : (
                  <span className="dim">off</span>
                ),
              ],
              ["access log", x.traefik.accessLog ? "on (JSON)" : <span className="dim">off</span>],
              ["files", <span className={MONO}>{paths.traefik}/docker-compose.yml</span>],
              [
                "certificates",
                <>
                  <span className={MONO}>{paths.traefik}/letsencrypt/</span> <span className="dim">(kept on reinstall)</span>
                </>,
              ],
            ]}
          />
          <p className={cx("faint", P)}>
            Used when landfall installs or reconfigures its own Traefik. With a Traefik that was already there, landfall only writes{" "}
            <span className={MONO}>{paths.proxy}</span>.
          </p>
        </Body>
      </Card>
      {!foreign && !tenant && <CertsCard n={n} dns={x.traefik.dns} behind={x.traefik.behind} reload={reload} />}
      <RoutesCard n={n} useDlg={useDlg} />
      {!foreign && ts?.container && <RedirectsCard n={n} reload={reload} />}
    </>
  );
}
