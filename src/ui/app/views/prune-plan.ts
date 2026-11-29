import type { DiskUsage, PrunePlan } from "../lib/types";
import { kept, reclaimable, removable, removableVolumes } from "../../../core/server/reclaim";

/** The boxes the Clean up dialog offers: --all, --logs, --volumes. */
export interface PruneChoice {
  all?: unknown;
  logs?: unknown;
  volumes?: unknown;
}

/**
 * What the Clean up dialog shows for a server's `lf prune` plan, with the sizes the disk view already has.
 * Sizes and sorts the plan's volumes in place: the plan comes unsized.
 */
export function prunePlan(p: PrunePlan, d: DiskUsage) {
  const sizes = new Map(d.volumes.map((v) => [v.name, v.size]));
  for (const v of p.volumes ?? []) v.size = sizes.get(v.name) ?? 0;
  p.volumes?.sort((a, b) => b.size - a.size);
  const left = p.leftovers ?? [];
  const logs = { root: d.root, size: d.logs.reduce((t, l) => t + (l.size ?? 0), 0), journal: d.journald };
  const keep = (
    [
      [kept(p, "release").length, "for rollback"],
      [kept(p, "undo").length, "for undo"],
      [kept(p, "used").length, "in use"],
    ] as const
  )
    .filter(([k]) => k)
    .map(([k, w]) => `${k} ${w}`)
    .join(", ");
  return {
    images: removable(p),
    tagged: kept(p, "tagged"),
    volumes: removableVolumes(p),
    leftovers: left,
    logs,
    /** What stays and why, e.g. "2 for rollback, 1 in use". */
    keep,
    /** Bytes the plan frees as the ticked boxes make it: --all frees the tagged images too. */
    most: (v: PruneChoice) =>
      reclaimable({
        ...p,
        images: v.all ? p.images.map((i) => (i.keep === "tagged" ? { ...i, keep: undefined } : i)) : p.images,
        logs: v.logs ? logs : undefined,
        volumes: v.volumes ? p.volumes : undefined,
        leftovers: v.volumes ? left : undefined,
      }),
  };
}

/** The `lf prune` flags for the ticked boxes. */
export const pruneFlags = (v: PruneChoice) => [...(v.all ? ["--all"] : []), ...(v.logs ? ["--logs"] : []), ...(v.volumes ? ["--volumes"] : [])];
