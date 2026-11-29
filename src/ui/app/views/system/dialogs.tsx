import { sv } from "../../lib/store";
import type { SystemInfo } from "../../lib/types";
import { run } from "../../lib/jobs";
import { confirmDlg, dialog, keyError } from "../../ui/dialog";
import { size } from "../shared";

export function rebootDlg(n: string) {
  confirmDlg({
    title: `Reboot ${n}?`,
    text: "Its sites are offline for a minute or two. Waits until it is back and checks its containers run again.",
    ok: "Reboot",
    danger: true,
    onOk: () => run(["reboot", ...sv(n), "-y"], { server: n }),
  });
}

export function renameHost(n: string, old: string) {
  dialog({
    title: `Rename ${n}`,
    text: "The server's own host name: what its shell prompt and logs show. Your ssh alias stays as it is.",
    fields: [
      {
        name: "name",
        label: "Host name",
        value: old,
        placeholder: "web-1",
        mono: true,
        required: true,
        check: (x) => !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/i.test(x) && "Letters, digits and -, up to 63, no dots",
      },
    ],
    ok: "Rename",
    onOk: (v) => {
      const name = v.name.trim();
      if (name !== old) run(["hostname", name, ...sv(n)], { server: n });
    },
  });
}
export function changeTz(n: string, old: string) {
  dialog({
    title: `Time zone of ${n}`,
    text: "Cron jobs, logs and the clock in containers that read it follow it.",
    fields: [
      {
        name: "tz",
        label: "Time zone",
        value: old,
        placeholder: "Europe/Berlin, UTC",
        hint: `Yours is ${Intl.DateTimeFormat().resolvedOptions().timeZone}.`,
        required: true,
        check: (x) => !/^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/.test(x) && "A name like Europe/Berlin or UTC",
      },
    ],
    ok: "Change",
    onOk: (v) => {
      const tz = v.tz.trim();
      if (tz !== old) run(["timezone", tz, ...sv(n)], { server: n });
    },
  });
}
export function addSwapDlg(n: string, i: SystemInfo) {
  const gb = 1024 ** 3;
  // Rule of thumb: as much as memory up to 2 GB, never more than a tenth of the free disk.
  const pick = Math.max(0.5, Math.min(i.mem > 2 * gb ? 2 : 1, Math.floor((i.diskFree / gb / 10) * 2) / 2));
  dialog({
    title: `Add swap to ${n}`,
    text: `A swap file at /swapfile, on at boot. It keeps the server alive when memory runs out (slowly instead of killing processes). ${size(i.diskFree)} free on the disk.`,
    fields: [
      {
        name: "size",
        label: "Size",
        value: `${pick >= 1 ? pick + "G" : "512M"}`,
        placeholder: "1G, 512M",
        required: true,
        check: (x) => !/^\d+(\.\d+)?\s*[mg]$/i.test(x) && "A size like 1G or 512M",
      },
    ],
    ok: "Add swap",
    onOk: (v) => {
      run(["swap", v.size.trim(), ...sv(n)], { server: n });
    },
  });
}
export function logLimitDlg(n: string, d: NonNullable<SystemInfo["docker"]>) {
  dialog({
    title: `Docker log limit on ${n}`,
    text: "Caps the log Docker keeps per container. It applies to containers created afterwards: redeploy or restart sites to apply it to them.",
    fields: [
      {
        row: [
          {
            name: "size",
            label: "Per file",
            value: d.maxSize ?? "10m",
            placeholder: "10m",
            hint: "k, m or g. Empty: no limit.",
            check: (x) => x && !/^\d+[kmg]$/i.test(x) && "A size like 10m",
          },
          {
            name: "files",
            label: "Files kept",
            type: "number",
            value: String(d.maxFile ?? 3),
            placeholder: "3",
            required: true,
            check: (x) => !/^\d+$/.test(x) && "A number",
          },
        ],
      },
      { name: "restart", type: "check", label: "Restart Docker now", hint: "Sites go down for a moment. Otherwise it applies on Docker's next start." },
    ],
    ok: "Save",
    onOk: (v) => {
      const sz = v.size.trim().toLowerCase();
      run(["log-limit", sz || "off", "--files", v.files.trim(), ...(v.restart ? ["--restart", "-y"] : []), ...sv(n)], { server: n });
    },
  });
}
export function addKeyDlg(n: string, user = "", generate = false) {
  dialog({
    title: `Add an SSH key to ${n}`,
    text: "Paste a public key (the .pub file, one line), or make a new pair on this computer. Whoever holds the private key can log in.",
    fields: [
      {
        name: "generate",
        label: "Make a new key pair",
        type: "check",
        value: generate,
        hint: `Saved as ~/.ssh/${n}_<user>, without a passphrase (add one with ssh-keygen -p). Hand it to whoever logs in as that user.`,
      },
      {
        name: "key",
        label: "Public key",
        type: "textarea",
        value: "",
        placeholder: "ssh-ed25519 AAAA… name@laptop",
        when: (v) => !v.generate,
        required: "Paste the public key",
        check: keyError,
      },
      { name: "user", label: "User", value: user, placeholder: "the login user", hint: "Whose account it logs in to. Empty: the user landfall logs in as." },
    ],
    ok: "Add key",
    onOk: (v) => {
      const u = v.user.trim() ? ["--user", v.user.trim()] : [];
      if (v.generate) return void run(["keys", "add", "--generate", ...u, ...sv(n)], { server: n });
      const key = v.key.trim().split("\n")[0];
      run(["keys", "add", key, ...u, ...sv(n)], { server: n });
    },
  });
}
