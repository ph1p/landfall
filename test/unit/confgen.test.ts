import { describe, expect, test } from "vitest";
import { ini, lines, managed } from "../../src/core/lib/confgen";
import { OWN_TRAEFIK } from "../../src/core/ssh/templates";
import { traefikCompose, TLS_FILE } from "../../src/core/traefik/compose";

describe("config files", () => {
  test("every header says who owns the file, in the words the ownership checks look for", () => {
    expect(managed("lf harden")).toBe("# managed by landfall — lf harden");
    expect(OWN_TRAEFIK).toContain('"managed by landfall"');
    expect(traefikCompose({ image: "traefik:v3" } as any).split("\n")[0]).toBe("# managed by landfall — regenerate with `lf traefik setup`");
    expect(TLS_FILE.startsWith("# managed by landfall — ")).toBe(true);
  });

  test("ini: sections, repeated keys, keys before any section, the separator", () => {
    expect(ini(managed("x"), { "": { a: 1 }, sshd: { backend: "systemd", skip: undefined }, Service: { Environment: ["A=1", "B=2"] } })).toBe(
      "# managed by landfall — x\na = 1\n\n[sshd]\nbackend = systemd\n\n[Service]\nEnvironment = A=1\nEnvironment = B=2\n",
    );
    expect(ini("# h", { Service: { Delegate: "cpu memory" } }, "=")).toBe("# h\n[Service]\nDelegate=cpu memory\n");
    expect(lines("# h", "a", "b")).toBe("# h\na\nb\n");
  });

  test("a newline in a value is refused: it would add a setting of its own", () => {
    expect(() => ini("# h", { sshd: { backend: "systemd\nenabled = false" } })).toThrow(/newline/);
    expect(() => ini("# h", { "": { "a\nb": 1 } })).toThrow(/newline/);
  });
});
