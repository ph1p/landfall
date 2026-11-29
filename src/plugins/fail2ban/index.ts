// fail2ban: what it bans, and banning, unbanning and tuning its jails. A built-in plugin.
import { definePlugin, type UiBlock } from "../../core/plugins/plugin-api";
import { IP } from "../../core/server/system";
import { isCidr } from "../../core/site/x-landfall";
import { BAN, CONFIG, type F2bStatus, JAIL, SETTINGS, TIME, UNBAN, duration, json, needRunning, noroot, status } from "./status";
import { CDN, NO_IPV6, WEB_JAILS, WEB_OFF, WEB_ON, printWeb, webBlocks, webJailRemove, webStatus } from "./web";

export default definePlugin({
  name: "fail2ban",
  summary: "What fail2ban bans; ban, unban and tune its jails.",
  aliases: { bans: "fail2ban", unban: "fail2ban unban", "bans unban": "fail2ban unban" },
  commands: [
    {
      name: "",
      summary: "Show what fail2ban blocks: its jails, their settings and the banned IPs.",
      options: { json },
      async run(ctx, _, o) {
        const st = await status(ctx);
        if (o.json) return ctx.json(st);
        if (st.fail2ban !== "running") {
          if (st.fail2ban === "noroot") ctx.fail(noroot(ctx));
          return ctx.log.info(st.fail2ban === "missing" ? `fail2ban is not installed on ${ctx.name}` : `fail2ban is not running on ${ctx.name}`);
        }
        const { bold, dim } = ctx.color;
        for (const j of st.jails) {
          const conf = [
            j.bantime !== undefined && `ban ${duration(j.bantime)}`,
            j.maxretry !== undefined && `after ${j.maxretry} failures`,
            j.findtime !== undefined && `in ${duration(j.findtime)}`,
          ];
          ctx.print(
            `${bold(j.name)}: ${j.banned} banned now${dim(` · ${j.total} in total · ${j.failed} failing · ${conf.filter(Boolean).join(" ")}`)}`,
            ...j.ips.map((ip) => `  ${ip}`),
          );
        }
        if (st.jails.some((j) => j.ips.length)) ctx.log.info(dim("lf fail2ban unban <ip> lets one in again"));
      },
    },
    {
      name: "unban",
      args: "<ip>",
      summary: "Let a banned IP in again (all jails that ban it). Undo bans it again.",
      async run(ctx, [ip]) {
        if (!ip) ctx.fail("usage: lf fail2ban unban <ip>");
        if (!IP.test(ip)) ctx.fail(`not an IP address: ${ip}`);
        const out = await ctx.script(UNBAN, { admin: "unbanning", env: { F2B_IP: ip } });
        const state = /^state (\w+)/m.exec(out)?.[1];
        if (state) needRunning(ctx, state as F2bStatus["fail2ban"]);
        const jails = (/^unbanned(.*)$/m.exec(out)?.[1] ?? "").split(/\s+/).filter(Boolean);
        if (!jails.length) ctx.fail(`${ip} is not banned on ${ctx.name}`);
        ctx.log.ok(`unbanned ${ip} (${jails.join(", ")})`);
      },
    },
    {
      name: "ban",
      args: "<ip>",
      summary: "Ban an IP now, in one jail (sshd unless --jail). Undo unbans it.",
      options: { jail: { type: "string", desc: "the jail to ban it in", default: "sshd" } },
      async run(ctx, [ip], o) {
        if (!ip) ctx.fail("usage: lf fail2ban ban <ip> [--jail <jail>]");
        if (!IP.test(ip)) ctx.fail(`not an IP address: ${ip}`);
        const jail = String(o.jail ?? "sshd");
        if (!JAIL.test(jail)) ctx.fail(`not a jail name: ${jail}`);
        await ctx.script(BAN, { admin: "banning", env: { F2B_JAIL: jail, F2B_IP: ip } });
        ctx.log.ok(`banned ${ip} in ${jail}`);
      },
    },
    {
      name: "config",
      args: "<jail>",
      summary: "Set how long a jail bans and after how many failures (in jail.d/50-landfall-<jail>.local). Undo restores it.",
      options: {
        bantime: { type: "string", desc: "how long a ban lasts: 600, 10m, 1h, 1d; -1 for good" },
        findtime: { type: "string", desc: "the window failures are counted in" },
        maxretry: { type: "string", desc: "failures in that window before a ban" },
      },
      async run(ctx, [jail], o) {
        if (!jail) ctx.fail("usage: lf fail2ban config <jail> [--bantime <t>] [--findtime <t>] [--maxretry <n>]");
        if (!JAIL.test(jail)) ctx.fail(`not a jail name: ${jail}`);
        for (const k of ["bantime", "findtime"])
          if (o[k] !== undefined && !TIME.test(o[k])) ctx.fail(`--${k} takes 600, 10m, 1h, 1d or 1w (-1 for good), not ${o[k]}`);
        if (o.maxretry !== undefined && !/^[1-9]\d*$/.test(o.maxretry)) ctx.fail(`--maxretry takes a positive number, not ${o.maxretry}`);
        if (o.bantime === undefined && o.findtime === undefined && o.maxretry === undefined)
          ctx.fail("nothing to change: give --bantime, --findtime or --maxretry");
        await ctx.script(CONFIG, {
          admin: "configuring fail2ban",
          env: { F2B_JAIL: jail, F2B_BANTIME: o.bantime, F2B_FINDTIME: o.findtime, F2B_MAXRETRY: o.maxretry },
        });
        ctx.log.ok(`fail2ban jail ${jail} updated`);
      },
    },
    {
      name: "web",
      args: "[on|off]",
      summary: "Ban web scanners (4xx answers) and, with --flood, floods from Traefik's access log. Without on or off: show it.",
      options: {
        flood: { type: "boolean", desc: "on: also ban clients sending more than 600 requests a minute" },
        ignore: { type: "string", desc: "on: never ban these addresses or networks, comma-separated (a CDN's ranges)" },
        json,
      },
      async run(ctx, [sub], o) {
        if (sub === undefined) {
          const w = (await webStatus(ctx)).web;
          if (o.json) return ctx.json(w);
          if (w.fail2ban === "noroot") ctx.fail(noroot(ctx));
          return printWeb(ctx, w);
        }
        if (sub !== "on" && sub !== "off") ctx.fail("usage: lf fail2ban web [on [--flood] [--ignore <ip|cidr>,…] | off]");
        if (sub === "off") {
          const out = await ctx.script(WEB_OFF, { admin: "turning off fail2ban's web jails" });
          return /^already off/m.test(out) ? ctx.log.info(`fail2ban's web jails are off on ${ctx.name}`) : ctx.log.ok("fail2ban no longer bans web clients");
        }
        const ignore = String(o.ignore ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const a of ignore) if (!isCidr(a)) ctx.fail(`--ignore takes IPs and networks (198.51.100.0/24), not ${a}`);
        const w = (await webStatus(ctx, "turning on fail2ban's web jails")).web;
        if (w.fail2ban === "noroot") ctx.fail(noroot(ctx));
        if (w.problem) ctx.fail(w.problem);
        ctx.log.warn(CDN);
        if (w.noIpv6) ctx.log.warn(NO_IPV6);
        await ctx.script(WEB_ON, {
          admin: "turning on fail2ban's web jails",
          env: { F2B_FLOOD: o.flood ? "1" : "0", F2B_IGNORE: ignore.join(" ") },
        });
        ctx.log.ok(`fail2ban bans web clients: 30 4xx answers in 2m${o.flood ? " or 600 requests in 1m" : ""} ban for 1h by default`);
        ctx.log.info(ctx.color.dim(`lf fail2ban config ${WEB_JAILS[0]}${o.flood ? ` (or ${WEB_JAILS[1]})` : ""} --maxretry <n> tunes it`));
      },
    },
    {
      name: "install",
      summary: "Install fail2ban (where landfall can) and start it with an sshd jail: lf harden fail2ban.",
      run: (ctx) => ctx.lf(["harden", "fail2ban"]),
    },
  ],
  panel: {
    label: "fail2ban",
    group: "Machine",
    icon: "ban",
    async load(ctx): Promise<UiBlock[]> {
      const { st, web } = await webStatus(ctx);
      if (st.fail2ban === "missing")
        return [
          {
            type: "note",
            kind: "info",
            text: "fail2ban is not installed. It bans addresses that keep failing to log in.",
            actions: [{ label: "Install fail2ban", argv: ["fail2ban", "install"], primary: true }],
          },
        ];
      if (st.fail2ban === "noroot")
        return [
          {
            type: "note",
            kind: "warn",
            text: "fail2ban answers root only. This login has no passwordless sudo, and no root key login works. Pick a root login under Settings, or add a Host with User root to ~/.ssh/config.",
          },
        ];
      if (st.fail2ban === "stopped")
        return [
          {
            type: "note",
            kind: "warn",
            text: "fail2ban is installed but not running.",
            actions: [{ label: "Start fail2ban", argv: ["fail2ban", "install"], primary: true }],
          },
        ];
      const banned = st.jails.flatMap((j) => j.ips.map((ip) => ({ ip, jail: j.name })));
      const jailNames = st.jails.map((j) => j.name);
      return [
        ...webBlocks(web),
        {
          type: "facts",
          items: [
            { label: "Status", value: { text: "running", kind: "ok" } },
            ...(st.version ? [{ label: "Version", value: st.version }] : []),
            { label: "Jails", value: st.jails.length },
            { label: "Banned now", value: banned.length },
            ...(web.on ? [{ label: "Web jails", value: { text: web.flood ? "scanners and floods" : "scanners", kind: "ok" as const } }] : []),
          ],
          actions: [
            {
              label: "Ban an IP",
              argv: ["fail2ban", "ban"],
              title: "Ban an IP",
              fields: [
                { name: "ip", label: "IP address", required: true, placeholder: "203.0.113.7" },
                ...(jailNames.length
                  ? [
                      {
                        name: "jail",
                        label: "Jail",
                        type: "select" as const,
                        options: jailNames,
                        value: jailNames.includes("sshd") ? "sshd" : jailNames[0],
                        flag: "--jail",
                      },
                    ]
                  : []),
              ],
            },
          ],
        },
        {
          type: "table",
          title: "Jails",
          columns: ["Jail", "Banned", "Total", "Failing", "Ban for", "After", "Within"],
          rows: st.jails.map((j) => ({
            cells: [{ text: j.name, mono: true }, j.banned, j.total, j.failed, duration(j.bantime), j.maxretry ?? "", duration(j.findtime)],
            actions: [
              {
                label: "Settings",
                argv: ["fail2ban", "config", j.name],
                title: `Settings of ${j.name}`,
                fields: SETTINGS.map((f) => ({
                  ...f,
                  value: f.name === "maxretry" ? String(j.maxretry ?? "") : duration(j[f.name as "bantime" | "findtime"]).replace("forever", "-1"),
                })),
              },
              ...webJailRemove(j.name, web),
            ],
          })),
          empty: "fail2ban runs no jails.",
        },
        {
          type: "table",
          title: "Banned IPs",
          columns: ["IP", "Jail"],
          rows: banned.map((b) => ({
            cells: [{ text: b.ip, mono: true }, b.jail],
            actions: [{ label: "Unban", argv: ["fail2ban", "unban", b.ip], confirm: `Let ${b.ip} in again?` }],
          })),
          empty: "Nobody is banned right now.",
        },
      ];
    },
  },
});
