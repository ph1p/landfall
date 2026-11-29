import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { UNDO_STEP } from "../../src/core/ssh/journal";
import { ROOT } from "../../src/core/ssh/templates";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// As root (id -u stubbed), with stat stubbed: <owner> <group> <mode> for the root dir and the journal.
function trusted(dir: string, journal: string, o: { link?: boolean } = {}) {
  const base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "lf-journal-")));
  made.push(base);
  const root = join(base, "landfall");
  fs.mkdirSync(root);
  if (o.link) fs.symlinkSync("/etc/passwd", join(root, "journal.log"));
  else fs.writeFileSync(join(root, "journal.log"), "");
  const script = `
id() { case "$1" in -u) echo 0 ;; -nG) case "$2" in deploy) echo "deploy docker" ;; *) echo "$2" ;; esac ;; esac; }
stat() { case "$3" in *.log) set -- "$1" "$2" $J ;; *) set -- "$1" "$2" $D ;; esac
  case "$2" in %U) echo "$3" ;; %G) echo "$4" ;; %a) echo "$5" ;; esac; }
${UNDO_STEP.replaceAll(ROOT, root)}
journal_trusted && echo trusted`;
  const r = spawnSync("bash", ["-c", script], { env: { ...process.env, D: dir, J: journal } });
  return r.stdout.toString() + r.stderr.toString();
}

test("lf undo runs nothing as root from a journal that someone who cannot become root could write", () => {
  // The usual server: ROOT and the journal belong to a deploy user in the docker group.
  expect(trusted("deploy deploy 755", "deploy deploy 644")).toBe("trusted\n");
  expect(trusted("root root 755", "root root 644")).toBe("trusted\n");
  expect(trusted("root docker 775", "root root 644")).toBe("trusted\n");
  expect(trusted("deploy deploy 755", "eve eve 644")).toMatch(/written by eve .*cannot become root/);
  expect(trusted("deploy deploy 755", "deploy deploy 666")).toMatch(/mode 666/);
  expect(trusted("deploy eve 775", "deploy deploy 644")).toMatch(/group eve/);
  expect(trusted("deploy deploy 755", "deploy deploy 644", { link: true })).toMatch(/symlink/);
});

test("an older journal's authorized_keys undo runs as the home's owner, not as root", async () => {
  const { currentUndo } = await import("../../src/core/ssh/journal");
  // The lines addKey and removeKey recorded before key_add/key_drop, as bash wrote them.
  const old = (kind: string) =>
    spawnSync("bash", ["-c", kind], {
      env: { ...process.env, KEY: "ssh-ed25519 AAAAC3Nz anna@laptop", f: "/home/anna/.ssh/authorized_keys" },
    }).stdout.toString();
  const readd = old(`printf '%s' "printf '%s\\n' $(printf %q "$KEY") | \\$SUDO tee -a $(printf %q "$f") >/dev/null"`);
  const drop = old(`printf '%s' "drop_line $(printf %q "$f") $(printf %q "$KEY")"`);
  expect(readd).toContain("| $SUDO tee -a /home/anna/.ssh/authorized_keys");
  const run = (undo: string) =>
    spawnSync("bash", [
      "-c",
      `stat() { echo anna; }\nkey_add() { echo "add $1 [$2]"; }\nkey_drop() { echo "drop $1 [$2]"; }\n${UNDO_STEP}\n${currentUndo(undo)}`,
    ]).stdout.toString();
  expect(run(readd)).toBe("add anna [ssh-ed25519 AAAAC3Nz anna@laptop]\n");
  expect(run(drop)).toBe("drop anna [ssh-ed25519 AAAAC3Nz anna@laptop]\n");
  // Anything else runs as it was recorded.
  expect(currentUndo("drop_line /etc/hosts 1.2.3.4\\ x")).toBe("drop_line /etc/hosts 1.2.3.4\\ x");
});
