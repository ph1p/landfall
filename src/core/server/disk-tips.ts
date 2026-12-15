// Where to free disk space, worked out from what `lf disk` measured. No node imports: the web UI shares it.

import type { DiskUsage } from "./stats";
import { bytes, pct, plural } from "../lib/format";

const MB = 1024 * 1024;

export interface DiskTip {
  /** One sentence: what takes the space. */
  text: string;
  /** The lf command that frees it, as argv after `lf` (the server option is the caller's). */
  lf?: string[];
  /** Bytes it frees at most, when known. */
  frees?: number;
}

/** Tips for this server, biggest win first. Empty when nothing stands out. */
export function diskTips(d: DiskUsage): DiskTip[] {
  const tips: DiskTip[] = [];
  const df = (type: string) => d.dockerDf.find((x) => x.type.toLowerCase() === type);
  const images = df("images");
  if (images && images.reclaimable >= 200 * MB)
    tips.push({
      text: `Images no container uses take ${bytes(images.reclaimable)}. Clean-up keeps the ones for rollback and undo.`,
      lf: ["prune"],
      frees: images.reclaimable,
    });
  const cache = df("build cache");
  if (cache && cache.reclaimable >= 200 * MB)
    tips.push({
      text: `The build cache holds ${bytes(cache.reclaimable)}. Builds get slower once until it fills again.`,
      lf: ["prune", "--all"],
      frees: cache.reclaimable,
    });
  const unused = d.volumes.filter((v) => !v.links && v.size > 0);
  const unusedSize = unused.reduce((s, v) => s + v.size, 0);
  if (unusedSize >= 50 * MB)
    tips.push({
      text: `${plural(unused.length, "volume")} no container mounts hold ${bytes(unusedSize)}. Clean-up deletes only those no site owns. Check the list first: the data is gone for good.`,
      lf: ["prune", "--volumes", "--dry-run"],
      frees: unusedSize,
    });
  const logs = d.logs.reduce((s, l) => s + (l.size ?? 0), 0);
  if (logs >= 100 * MB)
    tips.push({
      text: `Container logs take ${bytes(logs)}. Empty them, then cap them (lf log-limit 10m) so they stop growing.`,
      lf: ["prune", "--logs"],
      frees: logs,
    });
  if (d.journald >= 500 * MB)
    tips.push({
      text: `The systemd journal takes ${bytes(d.journald)}. Clean-up with logs shrinks it to its newest 100M.`,
      lf: ["prune", "--logs"],
      frees: d.journald - 100 * MB,
    });
  for (const s of d.sites)
    if (s.releases > 2 && s.releasesSize >= 100 * MB)
      tips.push({
        text: `${s.name} keeps ${plural(s.releases, "release")} (${bytes(s.releasesSize)}) for rollback. Keeping 2 is enough to go back once.`,
        lf: ["release", "rm", s.name, "--keep", "2"],
        frees: Math.round((s.releasesSize * (s.releases - 2)) / s.releases),
      });
  tips.sort((a, b) => (b.frees ?? 0) - (a.frees ?? 0));
  const full = d.disks.filter((x) => pct(x.used, x.total) >= 85);
  for (const x of full)
    tips.unshift({ text: `${x.mount} is ${pct(x.used, x.total)}% full: ${bytes(x.available)} left. Docker and deploys fail once it runs out.` });
  return tips;
}

/** Read-only shell commands that find what landfall does not track. sudo -n is used when it works without a password. */
export const DISK_FINDERS: { label: string; title: string; cmd: string }[] = [
  {
    label: "Largest folders",
    title: "The 25 largest folders, two levels below /, on the root filesystem only",
    cmd: "$(sudo -n true 2>/dev/null && echo sudo -n) du -xh -d 2 / 2>/dev/null | sort -rh | head -25",
  },
  {
    label: "Large files",
    title: "Files over 100 MB on the root filesystem, largest first",
    cmd: "$(sudo -n true 2>/dev/null && echo sudo -n) find / -xdev -type f -size +100M -exec du -h {} + 2>/dev/null | sort -rh | head -25",
  },
  {
    label: "Old files",
    title: "Files over 10 MB not changed in 180 days, outside /usr and Docker's own folders",
    cmd: "$(sudo -n true 2>/dev/null && echo sudo -n) find / -xdev -type f -size +10M -mtime +180 -not -path '/usr/*' -not -path '/var/lib/docker/*' -not -path '/var/lib/containerd/*' -not -path '/snap/*' -exec du -h {} + 2>/dev/null | sort -rh | head -25",
  },
  {
    label: "Package caches",
    title: "Space taken by package manager caches and old logs (apt, dnf, yum, apk, zypper)",
    cmd: "$(sudo -n true 2>/dev/null && echo sudo -n) du -sh /var/cache/apt /var/cache/dnf /var/cache/yum /var/cache/apk /var/cache/zypp /var/log 2>/dev/null | sort -rh",
  },
];
