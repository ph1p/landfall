import { useEffect } from "react";
import { S, isTenant, server, sv, type Slot } from "../../lib/store";
import type { Overview } from "../../lib/types";
import { go, load, needs, pluginNameOf, SECTIONS, STORE } from "../../lib/api";
import { ifOk, run } from "../../lib/jobs";
import { Badge, Bone, Btn, Card, Dot, Empty, Note, Placeholder, Spin, cx, MONO } from "../../ui/kit";
import { MenuBtn } from "../../ui/menu";
import { addServer, setupFlow, setupWizard } from "../flows/setup";
import { PipelineView } from "../pipeline/pipeline";
import { GroupView } from "../group/group";
import { StatusDot, FactsLine, FactsNote, errorHint, can, connected, sections, Star, Ticks } from "../shared";
import { runCommand, forget, makeDefault, uninstall } from "../domains";
import { copy } from "../../ui/toast";
import { SystemView } from "../system/system";
import { rebootDlg } from "../system/dialogs";
import { UsersView } from "../users";
import { TenantsView } from "../tenants";
import { UpdatesView } from "../updates";
import { TunnelsView } from "../tunnels";
import { StatsView } from "../stats";
import { TrafficView } from "../traffic/traffic";
import { TraefikView } from "../settings/traefik";
import { SettingsView } from "../settings/settings";
import { FirewallView } from "../firewall";
import { HistoryView } from "../history";
import { HomeView } from "../home";
import { MapView } from "../map/map";
import { PluginView } from "../plugin";
import { oldLayoutError, stampSummary } from "../../../../core/lib/version";
import { AppsView } from "../apps/apps";
import { RotateCw } from "lucide-react";
import { SectionButtons } from "./sections";

const upgrade = (n: string) => void run(["server", "upgrade", n, "-y"], { server: n, after: ifOk(() => load(n, S.tab, true)) });

// ---- the open server ---------------------------------------------------------

export function Main() {
  const n = S.sel;
  const s = server();
  const shown = n ? sections(n) : [];
  const wrong = !!s && !shown.some(([t]) => t === S.tab);
  // A section this server has no use for (no docker, no ufw…): open the first one it has.
  useEffect(() => {
    if (wrong && shown[0]) location.replace(`#/${encodeURIComponent(n!)}/${shown[0][0]}`);
  });
  if (S.pipeline) return <PipelineView path={S.pipeline} />;
  if (S.group) return <GroupView app={S.group} />;
  if (S.map) return <MapView />;
  if (!n) return <HomeView />;
  if (!s) {
    return (
      <Card>
        <Empty title={`No server named ${n}`}>
          <p>It is not in landfall's list or in ~/.ssh/config (anymore).</p>
          <p>
            <Btn cls="primary" on={() => go(null)}>
              All servers
            </Btn>{" "}
            <Btn on={addServer}>Add a server</Btn>
          </p>
        </Empty>
      </Card>
    );
  }
  if (wrong) return null;
  const k = can(n);
  const ov = S.overview[n] ?? { loading: true };
  const o = ov.data;
  const traefik = o ? (
    o.traefik ? (
      <>
        <StatusDot status={o.traefik} />
        {o.proxy} {o.traefik.toLowerCase()}
      </>
    ) : o.ready ? (
      <>
        <Dot kind="down" />
        no traefik
      </>
    ) : null
  ) : ov.error ? null : (
    <Bone className="w-24" />
  );
  const sub = [s.target, s.registered ? "" : "from ~/.ssh/config", traefik].filter(Boolean);
  // Reloading with something already on screen: keep it, show a small spinner.
  // Stats reload every few seconds and say so themselves.
  const reloading = needs(S.tab).some((t) => t !== "stats" && S[STORE[t]][n]?.loading && S[STORE[t]][n]?.data);
  return (
    <>
      <div className="flex flex-wrap items-start gap-x-5 gap-y-3 mb-5.5">
        <div className="flex-[1_1_320px] min-w-0">
          <h1 className="m-0 text-[24px] font-[650] tracking-[-.02em] leading-tight">
            {n}
            {s.isDefault && (
              <>
                {" "}
                <Star />
              </>
            )}{" "}
            {isTenant(n) && (
              <>
                <Badge
                  title={`${s.saved?.user ?? "This login"} is a tenant on ${s.saved?.host ?? n}: its own Docker, apps and domains. The server's admin manages the rest.`}
                >
                  tenant
                </Badge>{" "}
              </>
            )}
            <span className="font-normal text-faint">/ {(shown.find(([t]) => t === S.tab) ?? SECTIONS.find(([t]) => t === S.tab)!)[1]}</span>
            {reloading && (
              <>
                {" "}
                <Spin role="img" aria-label="reloading" />
              </>
            )}
          </h1>
          <div className="text-dim text-md mt-1">
            {sub.map((x, i) => (
              <span key={i}>
                {i > 0 && " · "}
                {x}
              </span>
            ))}
          </div>
          <FactsLine n={n} />
        </div>
        <div className="flex flex-wrap gap-1.5 ml-auto">
          {(!k || k.setup) && (
            <>
              <Btn on={() => setupFlow([n])} title="lf setup --check: shows what is installed and what setup would change. Changes nothing.">
                Check
              </Btn>
              <Btn on={() => setupWizard([n])} title="Pick what setup installs; it checks first and asks before applying">
                Set up…
              </Btn>
            </>
          )}
          <Btn on={() => runCommand(n)} title="Run a shell command over ssh">
            Run
          </Btn>
          <Btn on={() => load(n, S.tab, true)} title="Reload" aria-label="Reload">
            <RotateCw className="inline-block size-3.5 -mt-px align-middle" aria-hidden="true" />
          </Btn>
          <MenuBtn
            title="More"
            cls=""
            items={[
              { label: "Server info", hint: "lf server info", run: () => run(["server", "info", n]) },
              (!k || k.docker) && { label: "Traefik status", hint: "lf traefik status", run: () => run(["traefik", "status", ...sv(n)]) },
              (!k || k.admin) && "-",
              (!k || k.admin) && { label: "Reboot", cls: "danger", hint: "lf reboot", run: () => rebootDlg(n) },
              !s.isDefault && { label: "Make default", title: "Commands without -s use it", run: () => makeDefault(n) },
              s.registered && "-",
              s.registered && { label: `Forget ${n}`, cls: "danger", hint: "lf server rm", run: () => forget(n) },
              s.registered &&
                !isTenant(n) &&
                (!k || k.docker) && {
                  label: "Uninstall landfall…",
                  cls: "danger",
                  hint: "lf server uninstall",
                  title: "Remove its apps, Traefik and what setup changed, then forget it",
                  run: () => uninstall(n),
                },
            ]}
          />
        </div>
      </div>
      <FactsNote n={n} />
      <LandfallNote n={n} />
      <div className="hidden max-[760px]:flex gap-1 p-1 pr-8 bg-hover rounded-md mb-4.5 overflow-x-auto scrollbar-none sticky -top-3.5 z-2 fade-end">
        <SectionButtons n={n} />
      </div>
      <View n={n} ov={ov} />
    </>
  );
}

/** The server's landfall is ahead of this one (update lf), or behind it (lf server upgrade). */
function LandfallNote({ n }: { n: string }) {
  const st = S.facts[n]?.data?.landfall;
  const note = st && stampSummary(st, S.state.updateCommand).note;
  // The error view below says the same, with the Upgrade button.
  if (!st || !note || oldLayoutError(S.overview[n]?.error ?? "")) return null;
  return (
    <Note kind="warn" className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <span className="flex-1 min-w-0">
        landfall on {n}: {note}
        {!st.newer && <span className="dim"> ({st.pending.map((m) => m.what).join("; ")})</span>}
      </span>
      {st.newer ? (
        <Btn cls="sm" title={`Copy: ${S.state.updateCommand}`} on={() => copy(S.state.updateCommand)}>
          Copy update command
        </Btn>
      ) : isTenant(n) ? (
        <span className="dim">The server's admin upgrades it.</span>
      ) : (
        <Btn cls="sm" title="lf server upgrade: journaled, lf undo reverts it" on={() => upgrade(n)}>
          Upgrade
        </Btn>
      )}
    </Note>
  );
}

function View({ n, ov }: { n: string; ov: Slot<Overview> }) {
  const o = ov.data;
  if (ov.error) return <ViewError n={n} error={ov.error} />;
  // Every tab waits for the facts too: they decide which tabs this server has, so none shows and then vanishes.
  if (!o || !connected(n)) return <Placeholder>connecting to {n}…</Placeholder>;
  // Docker did not answer: the lists below are empty, not known.
  const docker = o.docker && (
    <Note kind="bad">
      Docker on {n} does not answer, so its containers are not listed: <span className="mono">{o.docker}</span>
    </Note>
  );
  const plugin = pluginNameOf(S.tab);
  if (plugin) return <PluginView n={n} plugin={plugin} />;
  switch (S.tab) {
    case "apps":
      return (
        <>
          {docker}
          <AppsView n={n} o={o} />
        </>
      );
    case "tunnels":
      return (
        <>
          {docker}
          <TunnelsView n={n} o={o} />
        </>
      );
    case "stats":
      return <StatsView n={n} />;
    case "traffic":
      return <TrafficView n={n} />;
    case "traefik":
      return <TraefikView n={n} />;
    case "updates":
      return <UpdatesView n={n} />;
    case "firewall":
      return <FirewallView n={n} />;
    case "users":
      return <UsersView n={n} />;
    case "tenants":
      return <TenantsView n={n} />;
    case "system":
      return <SystemView n={n} />;
    case "settings":
      return <SettingsView n={n} />;
    default:
      return <HistoryView n={n} />;
  }
}

/** The overview failed: say why in words, offer the one action that fixes it first, keep the raw error one click away. */
function ViewError({ n, error }: { n: string; error: string }) {
  const retry = <Btn on={() => load(n, S.tab, true)}>Retry</Btn>;
  const raw = (
    <details className="mt-1.5">
      <summary className="cursor-pointer text-dim text-xs">ssh error</summary>
      <div className={cx(MONO, "mt-1 break-words")}>
        <Ticks text={error} />
      </div>
    </details>
  );
  if (oldLayoutError(error)) {
    return (
      <>
        <Note kind="warn">
          <b>{n} needs an upgrade.</b> It keeps its apps where landfall before 1.0 did. <span className="mono">lf server upgrade</span> moves them; it is
          journaled, and <span className="mono">lf undo</span> reverts it.
          {raw}
        </Note>
        <div className="flex flex-wrap gap-1.5">
          {isTenant(n) ? (
            <span className="dim self-center">The server's admin upgrades it.</span>
          ) : (
            <Btn cls="primary" on={() => upgrade(n)}>
              Upgrade
            </Btn>
          )}
          {retry}
        </div>
      </>
    );
  }
  const login = /permission denied/i.test(error);
  return (
    <>
      <Note kind="bad">
        <b>Cannot reach {n}.</b> {errorHint(error)}
        {raw}
      </Note>
      <div className="flex flex-wrap gap-1.5">
        {login ? (
          <>
            <Btn cls="primary" title="Check the login and what landfall needs, then offer the fix" on={() => setupFlow([n])}>
              Check
            </Btn>
            {retry}
          </>
        ) : (
          <>
            <Btn cls="primary" on={() => load(n, S.tab, true)}>
              Retry
            </Btn>
            <Btn title="Check the login and what landfall needs, then offer the fix" on={() => setupFlow([n])}>
              Check
            </Btn>
          </>
        )}
      </div>
    </>
  );
}
