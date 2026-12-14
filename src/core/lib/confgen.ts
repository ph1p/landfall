// The config files landfall writes: one header line, and the text formats they share. No node: imports.

/** The words the ownership checks (OWN_TRAEFIK, the tenant scripts) look for in a file landfall wrote. */
export const MANAGED_MARK = "managed by landfall";

/** The first line of every config file landfall writes: who owns it and how to change it. */
export const managed = (how: string) => `# ${MANAGED_MARK} — ${how}`;

type Value = string | number | boolean;

/** One line of a config file: a newline in a value would start a line of its own, a setting nobody asked for. */
function line(key: string, value: Value, sep: string): string {
  const v = String(value);
  if (/[\r\n]/.test(key) || /[\r\n]/.test(v)) throw new Error(`a newline in the config value of ${key}`);
  return `${key}${sep}${v}`;
}

/**
 * An INI-style file (systemd units, fail2ban jails): the header, then `[section]` and `key<sep>value` lines.
 * The section "" holds keys before any section.
 */
export function ini(head: string, sections: Record<string, Record<string, Value>>, sep = " = "): string {
  const out = [head];
  for (const [name, keys] of Object.entries(sections)) {
    if (name) out.push(`${out.length > 1 ? "\n" : ""}[${name}]`);
    for (const [k, v] of Object.entries(keys)) out.push(line(k, v, sep));
  }
  return `${out.join("\n")}\n`;
}

/** A file of plain lines under the header. */
export const lines = (head: string, ...body: string[]) => `${[head, ...body].join("\n")}\n`;
