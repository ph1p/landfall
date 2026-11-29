import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { defineCommand, envSecret, parse } from "../../src/cli/cmd";
import { checkEmail, checkLoginName } from "../../src/core/lib/config";
import { secretEnv } from "../../src/core/lib/job";
import { decodeJobInput, encodeJobInput } from "../../src/core/lib/job-input";
import { dotenvLines, parseEnvPairs } from "../../src/core/site/dotenv";
import { shq, writeFileCmd } from "../../src/core/ssh/ssh";
import { PRELUDE } from "../../src/core/ssh/templates";
import { askSecret, confirmOverwrite, dnsHint, secretSources } from "../../src/core/lib/term";

const tmp = () => fs.mkdtempSync(join(tmpdir(), "landfall-test-"));

describe("shell quoting", () => {
  test("shq survives single quotes", async () => {
    const nasty = `it's "$(rm -rf /)" \`x\``;
    const out = spawnSync("sh", ["-c", `printf %s ${shq(nasty)}`]).stdout.toString();
    expect(out).toBe(nasty);
  });

  test("writeFileCmd writes bytes exactly, replacing the file, in its mode", () => {
    const dir = tmp();
    const f = join(dir, "f");
    const write = (content: string, mode?: string) =>
      spawnSync("bash", ["-c", `set -euo pipefail\n${PRELUDE}\n${writeFileCmd(f, content, mode)}`], { env: { PATH: process.env.PATH } }).status;
    const content = "a $b `c` 'd'\n\\e\n";
    expect(write("old, and longer than the new content\n")).toBe(0);
    expect(write(content, "600")).toBe(0);
    expect(fs.readFileSync(f, "utf8")).toBe(content);
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(write(content)).toBe(0);
    expect(fs.statSync(f).mode & 0o777).toBe(0o644);
    // No temp file is left behind.
    expect(fs.readdirSync(dir)).toEqual(["f"]);
  });

  test("compose_ok wants compose 2.24 or newer", () => {
    const ok = (v: string) => spawnSync("sh", ["-c", `${PRELUDE}\ncompose_ok ${shq(v)}`]).status === 0;
    expect(["2.24.0", "2.30.1", "2.100.0", "3.0", "10.1"].filter(ok)).toHaveLength(5);
    expect(["", "1.29.2", "2.9.0", "2.19.1", "2.23.9"].filter(ok)).toEqual([]);
  });
});

describe("secrets stay off the command line", () => {
  test("web jobs carry the whole original vector, not a lossy dotenv conversion", () => {
    const args = ["sites", "secret", "blog", "KEY=  synthetic  \r\n", "--dotenv=.env", "KEY=last"];
    expect(decodeJobInput(encodeJobInput(args)).argv).toEqual(args);
  });

  test("LANDFALL_SECRET_* is read where a command asks, never filled in as a flag", () => {
    const cmd = defineCommand({ name: "t", summary: "", options: { "dashboard-password": { type: "string", desc: "" } }, async run() {} });
    expect(secretEnv("dashboard-password")).toBe("LANDFALL_SECRET_DASHBOARD_PASSWORD");
    expect(envSecret("dashboard-password")).toBeUndefined();
    process.env.LANDFALL_SECRET_DASHBOARD_PASSWORD = "from-env";
    try {
      // A variable left set must not turn `lf auth blog` (a read) into a change.
      expect(parse(cmd, []).values["dashboard-password"]).toBeUndefined();
      expect(parse(cmd, ["--dashboard-password", "flag"]).values["dashboard-password"]).toBe("flag");
      expect(envSecret("dashboard-password")).toBe("from-env");
    } finally {
      delete process.env.LANDFALL_SECRET_DASHBOARD_PASSWORD;
    }
  });

  test("dotenv lines", () => {
    expect(parseEnvPairs(dotenvLines("# c\nexport A=1\n\nC=a=b\n"))).toEqual({ A: "1", C: "a=b" });
  });
});

describe("input checks", () => {
  test("login names and emails that reach remote files", () => {
    expect(checkLoginName("admin.me@x")).toBe("admin.me@x");
    expect(() => checkLoginName("a:b")).toThrow();
    expect(() => checkLoginName("a\nb")).toThrow();
    expect(checkEmail("me@example.com")).toBe("me@example.com");
    expect(() => checkEmail("me@example.com'; rm -rf /")).toThrow();
    expect(() => checkEmail("$(id)@x.com")).toThrow();
  });
});

describe("argument parsing", () => {
  const cmd = defineCommand({
    name: "t",
    summary: "",
    options: {
      "password-stdin": { type: "boolean", desc: "" },
      dotenv: { type: "string", desc: "" },
      domain: { type: "string", short: "d", desc: "" },
      env: { type: "string", short: "e", multiple: true, desc: "" },
    },
    async run() {},
  });

  test("two options that read stdin are refused", () => {
    expect(() => parse(cmd, ["--password-stdin", "--dotenv", "-"])).toThrow(/--password-stdin and --dotenv - both read stdin/);
    expect(parse(cmd, ["--password-stdin", "--dotenv", ".env"]).values.dotenv).toBe(".env");
  });

  test("an option that takes one value is refused twice; a list option and a repeated flag are not", () => {
    expect(() => parse(cmd, ["-d", "a.dev", "--domain=b.dev"])).toThrow(/--domain is given twice/);
    expect(parse(cmd, ["-e", "A=1", "-e", "B=2"]).values.env).toEqual(["A=1", "B=2"]);
    expect(parse(cmd, ["-y", "-y"]).values.yes).toBe(true);
  });
});

describe("output channels", () => {
  test("a hint goes to stderr: stdout carries results only", () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      dnsHint([{ ok: false }], ["203.0.113.7"], "domain");
      expect(out).not.toHaveBeenCalled();
      expect(String(err.mock.calls[0][0])).toContain("point an A record at 203.0.113.7");
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });
});

describe("no terminal to ask", () => {
  test("a secret's question names how to give it instead", async () => {
    expect(secretSources("auth-password")).toBe("--auth-password-stdin or $LANDFALL_SECRET_AUTH_PASSWORD");
    await expect(askSecret("Password for anna:", secretSources("password"))).rejects.toThrow(
      'missing value for "Password for anna:" (no TTY; --password-stdin or $LANDFALL_SECRET_PASSWORD)',
    );
    await expect(askSecret("value:")).rejects.toThrow("(no TTY; see --help for its -stdin option)");
  });

  test("a file that exists is not overwritten without -y; a new one needs no question", async () => {
    const dir = fs.mkdtempSync(join(tmpdir(), "lf-overwrite-"));
    try {
      const file = join(dir, ".env");
      await expect(confirmOverwrite(file, "pick another file")).resolves.toBeUndefined();
      fs.writeFileSync(file, "A=1\n");
      await expect(confirmOverwrite(file, "pick another file")).rejects.toThrow(`${file} exists. Overwrite it? Pass -y to confirm`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
