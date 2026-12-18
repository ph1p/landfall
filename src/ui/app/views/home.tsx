import { S, ago, plural, render, tilde } from "../lib/store";
import { go } from "../lib/api";
import { Badge, Bone, Btn, Card, CardHead, Actions, Body, Kv, Spin, Dot, Sub, cmds, cx } from "../ui/kit";

const RECENT = 6;
import { addServer } from "./flows/setup";
import { defaultsDialog } from "./flows/server-dialogs";
import { deployFrom, redeploy } from "./flows/deploy";
import { folderDialog } from "./flows/folder";
import { GitLink } from "./pipeline/links";
import { awaitingReach, ReachDot, REACH_KIND, REACH_WORD, Star, reachCount, reachRank, serverState } from "./shared";

const H3 = "m-0 mb-2 text-xs font-medium text-faint uppercase tracking-[.04em]";

export function HomeView() {
  const st = S.state;
  const list = st.servers;
  const own = list.filter((s) => s.registered).sort((a, b) => reachRank(a.name) - reachRank(b.name));
  const d = st.defaults;
  const def = d.default ?? undefined;
  const count = reachCount(list);
  const stat = (k: keyof typeof count, word: string) =>
    count[k] ? (
      <span>
        <Dot kind={REACH_KIND[k]} />
        {count[k]} {word}
      </span>
    ) : null;
  const status = S.reaching ? (
    <span>
      <Spin className="size-2.5!" /> checking ssh login…
    </span>
  ) : S.reachedAt ? (
    <>
      {stat("ok", REACH_WORD.ok)}
      {stat("upgrade", REACH_WORD.upgrade)}
      {stat("login", REACH_WORD.login)}
      {stat("down", REACH_WORD.down)}
    </>
  ) : null;
  const projects = st.projects ?? [];
  const recent = S.allRecent ? projects : projects.slice(0, RECENT);
  const paths = (l: { path: string; what: string }[]) => (
    <dl className="m-0 text-sm">
      {l.map((x, i) => [
        <dt key={`t${x.path}`} className={cx("mono wrap-anywhere text-fg", i ? "mt-2" : "mt-0")}>
          {x.path}
        </dt>,
        <dd key={`d${x.path}`} className="mt-px mx-0 mb-0 text-dim">
          {cmds(x.what)}
        </dd>,
      ])}
    </dl>
  );
  const cheats: [string, string][] = [
    ["lf deploy ./dist -d blog", "a folder, Dockerfile project or image, with HTTPS"],
    [`lf ls${def ? "" : " -s <server>"}`, "apps, and what else Traefik routes"],
    ["lf logs blog -f", "follow an app's logs"],
    ["lf undo", "revert the last change"],
    ["lf config", "these defaults, and where landfall puts things"],
    ["lf help", "every command"],
  ];
  const width = Math.max(...cheats.map(([c]) => c.length));
  const cols = "grid grid-cols-[repeat(auto-fit,minmax(320px,1fr))]";
  return (
    <div className="pt-1">
      <h1 className="m-0 mb-1.5 text-[24px] font-[650] tracking-[-.02em] leading-tight">Overview</h1>
      <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-dim text-md mb-5">
        {plural(own.length, "server")}
        {own.length < list.length && <span className="faint">+ {list.length - own.length} from ~/.ssh/config</span>}
        {status && (
          <>
            <span className="w-px h-3.5 bg-line-strong" />
            {status}
          </>
        )}
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(230px,1fr))] gap-3">
        {own
          .filter((s) => !awaitingReach(s.name))
          .map((s) => {
            const st = serverState(s.name);
            const tenants = S.overview[s.name]?.data?.tenants?.length;
            return (
              <button
                key={s.name}
                type="button"
                className="block text-left px-4.5 py-4 rounded-lg bg-panel border border-line shadow-xs w-full transition-colors hover:bg-hover hover:border-line-strong"
                onClick={() => go(s.name, "apps")}
              >
                <div className="font-semibold text-[14px] flex items-center gap-1.5">
                  <ReachDot n={s.name} className="mr-0" />
                  {s.name}
                  {s.isDefault && <Star />}
                  {s.saved?.tenant && <Badge title="A tenant login: its own Docker and apps, under the domains the admin gave it">tenant</Badge>}
                </div>
                <div className="text-faint text-sm mt-0.5 overflow-hidden text-ellipsis">{s.target}</div>
                {!!tenants && <div className="text-dim text-xs mt-1">{plural(tenants, "tenant")}</div>}
                {st && st !== "ok" && <div className={cx("text-xs mt-1", REACH_KIND[st] === "warn" ? "text-warn" : "text-bad")}>{REACH_WORD[st]}</div>}
              </button>
            );
          })}
        {own
          .filter((s) => awaitingReach(s.name))
          .map((s) => (
            <div key={s.name} role="presentation" className="px-4.5 py-4 rounded-lg bg-panel border border-line shadow-xs">
              <Bone className="w-28 h-3.5" />
              <Bone className="block w-40 h-2.5 mt-2" />
            </div>
          ))}
        <button
          type="button"
          className="grid place-items-center min-h-17 w-full rounded-lg border-[1.5px] border-dashed border-line-strong bg-transparent shadow-none text-dim hover:text-accent hover:border-accent hover:bg-accent-bg"
          onClick={addServer}
        >
          + Add server
        </button>
      </div>
      <p className="faint text-sm mt-2.5">
        The dot shows whether landfall's ssh login works (hover for why not); nothing else connects until you open a server. Any ~/.ssh/config alias works as a
        server.
      </p>
      <div className={cx(cols, "gap-5 mt-7 mb-5 items-start [&>.card]:mt-0!")}>
        <Card>
          <CardHead>
            Recent deploys {projects.length > 0 && <Sub>{recent.length < projects.length ? `${recent.length} of ${projects.length}` : projects.length}</Sub>}
            <Actions>
              <Btn cls="sm" on={() => folderDialog(st.cwd)} title="Pick a folder, a recent project, or drop one here">
                Choose folder…
              </Btn>
            </Actions>
          </CardHead>
          {recent.length ? (
            <ul className="list-none m-0 p-0">
              {recent.map((r) => (
                <li key={r.path} className="flex items-center gap-3 px-4.5 py-2.5 border-b border-line last:border-b-0">
                  <div className="flex-1 min-w-0">
                    <b>{r.name}</b>{" "}
                    <span className="dim">
                      →{" "}
                      <a href={`#/${encodeURIComponent(r.server)}`} title={`The apps on ${r.server}`}>
                        {r.server}
                      </a>
                      {r.domains[0] ? ` · ${r.domains[0]}` : " · tunnel only"}
                      {r.inGit && (
                        <>
                          {" · "}
                          <GitLink p={r} />
                        </>
                      )}
                    </span>
                    <div className="faint mono text-xs! overflow-hidden text-ellipsis whitespace-nowrap" title={r.path}>
                      {tilde(r.path)} · {ago(r.at)}
                    </div>
                  </div>
                  <div className="flex gap-1 shrink-0">
                    <Btn cls="sm" title="Change the name, server, domains or build, then deploy" on={() => deployFrom(r.path)}>
                      Deploy…
                    </Btn>
                    <Btn
                      cls="sm"
                      title={`Deploy ${tilde(r.path)} again with the same settings (lf deploy)`}
                      on={() => redeploy(r.path, r.server, r.name, r.kind, r.environment)}
                    >
                      Redeploy
                    </Btn>
                  </div>
                </li>
              ))}
              {projects.length > RECENT && (
                <li className="px-4.5 py-2">
                  <Btn cls="ghost sm" on={() => ((S.allRecent = !S.allRecent), render())}>
                    {S.allRecent ? "Show fewer" : `Show all ${projects.length}`}
                  </Btn>
                </li>
              )}
            </ul>
          ) : (
            <Body className="dim">Nothing deployed from this machine yet. Folders you deploy show up here to deploy again.</Body>
          )}
        </Card>
        <Card>
          <CardHead>
            Defaults <Sub>for every server, unless it sets its own</Sub>
            <Actions>
              <Btn cls="sm" on={defaultsDialog} title="lf config">
                Edit
              </Btn>
            </Actions>
          </CardHead>
          <Body>
            <Kv
              pairs={[
                ["Default server", def ? <a href={`#/${encodeURIComponent(def)}`}>{def}</a> : <span className="dim">none: commands need -s</span>],
                ["New apps", d.tunnelOnly ? "no domain, tunnel only" : "get a domain"],
                ["Let's Encrypt e-mail", d.email ? <span className="mono">{d.email}</span> : <span className="dim">none</span>],
                ["Releases kept", String(d.keep)],
                ["Saved in", <span className="mono">{d.configFile}</span>],
              ]}
            />
          </Body>
        </Card>
      </div>
      <details className="group/ref mt-5 rounded-lg border border-line bg-panel">
        <summary className="cursor-pointer select-none px-4.5 py-3 text-md text-dim hover:text-fg">
          <h2 className="inline m-0 text-md font-normal">Where landfall puts things, and the commands behind this page</h2>
        </summary>
        <div className={cx(cols, "border-t border-line")}>
          <div className="pt-3.5 px-4.5 pb-4">
            <h3 className={H3}>On this machine</h3>
            {paths(d.locations.local)}
          </div>
          <div className="pt-3.5 px-4.5 pb-4 border-l border-line narrow:border-l-0 narrow:border-t">
            <h3 className={H3}>On each server</h3>
            {paths(d.locations.server)}
          </div>
        </div>
        <div className="px-4.5 py-4 border-t border-line text-md text-dim">
          Everything here runs an <code>lf</code> command, shown above its output, so you can do the same in a terminal:
          <pre className="mt-2.5 mb-0 font-mono text-[12.5px] leading-[1.7] text-fg whitespace-pre-wrap">
            {cheats.map(([cmd, what]) => (
              <span key={cmd}>
                {cmd.padEnd(width + 2)}
                <span className="text-faint"># {what}</span>
                {"\n"}
              </span>
            ))}
          </pre>
        </div>
      </details>
    </div>
  );
}
