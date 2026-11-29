// A deploy to a group of servers: which servers it covers, what site.json keeps of the group, pinned services that moved.
import { type ProjectConfig } from "../../../core/lib/project";
import { currentRelease, type SiteMeta } from "../../../core/site/meta";
import { groupMember, serverList } from "../../target";
import { fail, warn } from "../../../core/lib/term";

/** Pinned services whose live release, on any server of the group, ran them on another server than the primary. */
export function movedPins(pinned: { name: string }[], metas: (SiteMeta | undefined)[], primary: string): { name: string; was: string }[] {
  return pinned.flatMap((s) => {
    const was = metas.map((m) => m && currentRelease(m)?.services.find((x) => x.name === s.name)?.pin?.server).find((w) => w && w !== primary);
    return was ? [{ name: s.name, was }] : [];
  });
}

/** The group as site.json keeps it: with this server's name and where the pinned services run, when the release has any. */
export function pinGroup(g: SiteMeta["group"], self: string, ips: Record<string, string> | undefined): SiteMeta["group"] {
  if (!g) return g;
  const { self: _, ips: __, ...rest } = g;
  return ips ? { ...rest, self, ips } : rest;
}

/** site.json's group after a deploy: the whole group (also when --partial leaves a server out), and the servers that left it. */
export function groupMeta(old: SiteMeta["group"], servers: string[] | undefined, partial: boolean): SiteMeta["group"] {
  // One server: --partial deploys to part of the group, anything else ends it.
  if (!servers) return partial ? old : undefined;
  const left = [...new Set([...(old?.left ?? []), ...(old?.servers ?? [])])].filter((n) => !servers.includes(n));
  return left.length ? { servers, left } : { servers };
}

/**
 * -s <one server> of a site that runs on several: allowed with --partial only, since the servers then differ.
 * -y is not enough: it answers prompts, and this is no prompt.
 */
export function partOfGroup(project: Partial<ProjectConfig>, server: string | undefined, partial: boolean) {
  const g = groupMember(server, project);
  if (!g) return;
  const [one] = serverList(server!);
  if (!partial)
    fail(
      `${g.site} runs on ${g.servers.join(", ")}: a deploy to ${one} alone makes the servers differ. lf deploy deploys to all of them; --partial deploys to ${one} anyway`,
    );
  warn(`${g.site} runs on ${g.servers.join(", ")}: this deploys to ${one} only (drift; lf sync ${g.site} brings the others in line)`);
}
