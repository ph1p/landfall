// The clients that keep ssh password login once it takes keys only (--allow-password): setup and Harden… share the field.
import type { Advice } from "../../lib/types";
import { words, type Field, type Values } from "../../ui/dialog";

/** user@address or user@network/bits, as --allow-password takes it (the CLI checks it fully). */
const ALLOW = /^[a-z_][a-z0-9_.-]*@[0-9a-f.:]+(\/\d{1,3})?$/i;
/** The clients the advice keeps passwords for: the values after --allow-password in its fixes. */
export const allowOf = (adv: Advice[]) => adv.flatMap((a) => (a.fix?.argv ?? []).filter((_, i, l) => l[i - 1] === "--allow-password"));
/** The passwords-for field: setup and lf harden take the same. Empty: keys only for everyone. */
export const allowField = (value: string, when: (v: Values) => unknown): Field => ({
  name: "allow",
  label: "Keep passwords for",
  value,
  mono: true,
  placeholder: "root@203.0.113.7",
  hint: "Clients that log in with a password, such as a monitoring probe: user@address or user@network/bits, space separated. Every other login takes keys only.",
  check: (x) => words(String(x)).find((w) => !ALLOW.test(w)) && "user@address or user@network/bits, e.g. root@203.0.113.7",
  when,
});
export const allowFlags = (x: unknown) => words(String(x ?? "")).map((w) => `--allow-password=${w}`);
