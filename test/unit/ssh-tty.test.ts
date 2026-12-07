import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, test, vi } from "vitest";

const calls: string[][] = [];
vi.mock("node:child_process", async (orig) => {
  const real = await orig<typeof import("node:child_process")>();
  const spawn = (_cmd: string, args: string[] = []) => {
    calls.push(args);
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: () => {} });
    setImmediate(() => (child.stdout.end(), child.stderr.end(), child.emit("close", 0)));
    return child;
  };
  return { ...real, spawn };
});

const { sshExec } = await import("../../src/core/ssh/ssh");
const { sshTty } = await import("../../src/cli/commands/server");
const s = { host: "example.com", user: "deploy" };

/** The ssh flag that decides the TTY, and what follows the destination. */
async function sent(cmd: string[], o?: { tty?: boolean }) {
  calls.length = 0;
  await sshExec(s, cmd, o);
  const args = calls[0];
  return { flag: args.find((a) => /^-t+$|^-T$/.test(a)), remote: args.slice(args.indexOf("deploy@example.com") + 1) };
}

describe("lf ssh and a TTY", () => {
  test("-t after -- asks for a TTY and is not sent as the command", () => {
    expect(sshTty(["-t", "htop"], false)).toEqual({ tty: true, rest: ["htop"] });
    expect(sshTty(["-tt", "htop"], false)).toEqual({ tty: true, rest: ["htop"] });
    expect(sshTty(["ls", "-t"], false)).toEqual({ tty: false, rest: ["ls", "-t"] });
    expect(sshTty(["ls"], true)).toEqual({ tty: true, rest: ["ls"] });
  });

  test("a forced TTY passes ssh -tt, even without a local terminal", async () => {
    const tty = process.stdin.isTTY;
    process.stdin.isTTY = false;
    try {
      expect((await sent(["htop"], { tty: true })).flag).toBe("-tt");
      // Without -t nothing changes: no terminal, no TTY.
      const plain = await sent(["htop"]);
      expect(plain.flag).toBe("-T");
      expect(plain.remote.at(-1)).toBe("htop");
    } finally {
      process.stdin.isTTY = tty;
    }
  });
});
