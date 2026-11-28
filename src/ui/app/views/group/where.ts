import { S, sv } from "../../lib/store";
import type { Field, Values } from "../../ui/dialog";

/** The groups landfall knows: from this folder's and the remembered projects' .landfall.json. */
export const knownGroups = () => S.state.groups ?? [];

/**
 * Where a change to server n's site goes: when the site is part of a group, a choice between every server
 * (lf <cmd> -s a,b) and n only, which leaves the servers different. Else n, with no field. `start` picks the
 * preselected one: every server for a change the group should share, n only for one that takes the site away.
 */
export function whereChoice(site: string, n: string, start: "all" | "one" = "all"): { fields: Field[]; sv: (v: Values) => string[] } {
  const g = knownGroups().find((x) => x.site === site && x.servers.includes(n));
  if (!g) return { fields: [], sv: () => sv(n) };
  return {
    fields: [
      {
        name: "where",
        label: "Servers",
        type: "select",
        value: start,
        options: [
          { value: "all", label: `Every server of the group: ${g.servers.join(", ")}` },
          { value: "one", label: `Only ${n}: the servers then differ` },
        ],
      },
    ],
    // A hidden field (an adopted site's Delete) leaves where unset: that server only.
    sv: (v) => (v.where === "all" ? ["-s", g.servers.join(",")] : sv(n)),
  };
}
