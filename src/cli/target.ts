import { resolveServer } from "../core/lib/config";
import { checkGroup, loadProject, projectGroup, projectServer, type ProjectConfig, tenantIn } from "../core/lib/project";
import { type ServerRef } from "../core/lib/config";
import { fail } from "../core/lib/term";

/** The server of -s, else the one in ./.landfall.json, else the default server. */
export const serverTarget = (o: { server?: string }) => projectServer(o.server);

/** Site + server from args, falling back to ./.landfall.json. */
export function siteTarget(name: string | undefined, server: string | undefined) {
  const site = name ?? loadProject(process.cwd())?.name;
  if (!site) fail("which site? pass a name or run inside a folder with .landfall.json");
  return { site: site!, ...projectServer(server) };
}

/** The names in `-s a,b`, trimmed; a list of several must name registered servers, each once. */
export function serverList(server: string): string[] {
  const names = server.split(",").map((n) => n.trim());
  if (names.some((n) => !n)) fail(`not a list of servers: ${server} (-s a,b)`);
  return names.length > 1 ? checkGroup(names, "-s") : names;
}

/** The servers of `-s a,b`, else of ./.landfall.json's `servers`, when there are several; else undefined. */
export function groupTarget(server: string | undefined): ServerRef[] | undefined {
  const names = server ? serverList(server) : projectGroup(loadProject(process.cwd()));
  if (names.length < 2) return undefined;
  // A tenant login sees its own server's part: reading several at once is the admin's.
  const t = tenantIn(names);
  if (t) fail(`${t} is a tenant login, which reads one server at a time: -s ${t}`);
  return names.map((n) => resolveServer(n));
}

/** The project's site and group when it runs on several servers and `server` names one of them: a change there drifts. */
export function groupMember(
  server: string | undefined,
  project: Partial<ProjectConfig> | undefined = loadProject(process.cwd()),
): { site: string; servers: string[] } | undefined {
  const servers = projectGroup(project);
  if (!server || servers.length < 2) return undefined;
  const one = serverList(server);
  return one.length === 1 && servers.includes(one[0]) ? { site: project?.name ?? "this site", servers } : undefined;
}

/**
 * Site + servers for the commands that read a group: `-s a,b`, else the servers in ./.landfall.json, else the one
 * server siteTarget would pick. `group` is true when there are several.
 */
export function siteTargets(name: string | undefined, server: string | undefined) {
  const site = name ?? loadProject(process.cwd())?.name;
  if (!site) fail("which site? pass a name or run inside a folder with .landfall.json");
  const group = groupTarget(server);
  return { site: site!, servers: group ?? [projectServer(server && serverList(server)[0])], group: !!group };
}
