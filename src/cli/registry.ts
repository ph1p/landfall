import { aliases } from "./aliases";
import type { Command } from "./cmd";
import { auth, domains, open } from "./commands/access";
import { config } from "./commands/config";
import { deploy } from "./commands/deploy";
import { autodeploy } from "./commands/autodeploy";
import { ciInit, ciRm } from "./commands/ci";
import { gitKey, gitTrack } from "./commands/git";
import { promote, refs } from "./commands/refs";
import { eject, init } from "./commands/init";
import { serverAdd, serverInfo, serverList, serverRemove, serverSsh, serverUninstall, serverUpgrade, serverUse } from "./commands/server";
import { serverConfig, serverDomain } from "./commands/server-config";
import { firewallAllow, firewallDeny, firewallDisable, firewallEnable, firewallRemove, firewallStatus, firewallUpdate } from "./commands/firewall";
import { historyLog, historyUndo } from "./commands/history";
import { sync } from "./commands/sync";
import { edge, edgeAdd, edgeRemove } from "./commands/edge";
import { network, networkAdd, networkRemove } from "./commands/network";
import { keygen, setup } from "./commands/setup";
import { sitesInfo, sitesList, sitesLogs, sitesRemove, sitesAdopt, sitesRestart, releaseRemove, sitesRollback, sitesStart, sitesStop } from "./commands/sites";
import { sitesEnv, sitesSecret } from "./commands/env";
import { sitesTunnel, tunnelsList } from "./commands/tunnels";
import { diskCmd, statsCmd } from "./commands/stats";
import { certsCmd, checkCmd, trafficCmd } from "./commands/traffic";
import { pruneCmd, rebootCmd } from "./commands/manage";
import {
  hostnameCmd,
  keysAdd,
  keysList,
  keysRemove,
  logLimitCmd,
  servicesList,
  servicesLogs,
  servicesRestart,
  servicesStart,
  servicesStop,
  swapCmd,
  systemCmd,
  timezoneCmd,
} from "./commands/system";
import { hardenCmd, securityCmd } from "./commands/security";
import { usersAdd, usersList, usersPasswd, usersRemove, usersSudo } from "./commands/users";
import {
  tenantAdd,
  tenantDomains,
  tenantInviteCmd,
  tenantLimits,
  tenantList,
  tenantOff,
  tenantRemove,
  tenantRestore,
  tenantRights,
  tenantStart,
  tenantStop,
} from "./commands/tenant";
import { ui } from "./commands/ui";
import { pluginAdd, pluginNew, pluginRemove, pluginsList } from "./commands/plugins";
import { volumeAdd, volumeBackup, volumeBackupRemove, volumeList, volumePull, volumePush, volumeRemove, volumeRestore } from "./commands/volume";
import { update, updatesList } from "./commands/updates";
import { scanCmd } from "./commands/scan";
import { autoscale, scale, weight } from "./commands/scale";
import { registryList, registryLoginCmd, registryLogoutCmd } from "./commands/registries";
import { redirectAdd, redirectRemove, redirectsList } from "./commands/redirects";
import {
  traefikAccessLog,
  traefikBehind,
  traefikDashboard,
  traefikDns,
  traefikLogs,
  traefikRemove,
  traefikRestart,
  traefikSetup,
  traefikStatus,
  traefikStrictTls,
  traefikUse,
} from "./commands/traefik";

/** Registration only: importing commands must never start the CLI. */
export const commands: Command[] = [
  setup,
  init,
  eject,
  deploy,
  refs,
  promote,
  gitTrack,
  gitKey,
  ciInit,
  ciRm,
  autodeploy,
  sitesList,
  sitesInfo,
  sitesLogs,
  sitesEnv,
  sitesSecret,
  scale,
  autoscale,
  weight,
  sitesRollback,
  sync,
  edge,
  edgeAdd,
  edgeRemove,
  releaseRemove,
  sitesRestart,
  sitesStop,
  sitesStart,
  sitesRemove,
  sitesAdopt,
  sitesTunnel,
  tunnelsList,
  redirectsList,
  redirectAdd,
  redirectRemove,
  registryList,
  registryLoginCmd,
  registryLogoutCmd,
  volumeList,
  volumeBackup,
  volumePull,
  volumePush,
  volumeRestore,
  volumeBackupRemove,
  volumeAdd,
  volumeRemove,
  domains,
  auth,
  open,
  updatesList,
  scanCmd,
  update,
  serverAdd,
  serverList,
  serverInfo,
  serverUpgrade,
  statsCmd,
  diskCmd,
  trafficCmd,
  certsCmd,
  checkCmd,
  pruneCmd,
  rebootCmd,
  systemCmd,
  securityCmd,
  hardenCmd,
  servicesList,
  servicesRestart,
  servicesStart,
  servicesStop,
  servicesLogs,
  keysList,
  keysAdd,
  keysRemove,
  usersList,
  usersAdd,
  usersRemove,
  usersPasswd,
  usersSudo,
  tenantAdd,
  tenantList,
  tenantDomains,
  tenantLimits,
  tenantRights,
  tenantInviteCmd,
  tenantStop,
  tenantStart,
  tenantRemove,
  tenantRestore,
  tenantOff,
  swapCmd,
  hostnameCmd,
  timezoneCmd,
  logLimitCmd,
  serverConfig,
  serverDomain,
  serverUse,
  serverRemove,
  serverUninstall,
  serverSsh,
  traefikSetup,
  traefikUse,
  traefikStatus,
  traefikDashboard,
  traefikRestart,
  traefikAccessLog,
  traefikDns,
  traefikBehind,
  traefikStrictTls,
  traefikLogs,
  traefikRemove,
  firewallStatus,
  firewallEnable,
  firewallDisable,
  firewallAllow,
  firewallDeny,
  firewallUpdate,
  firewallRemove,
  network,
  networkAdd,
  networkRemove,
  historyLog,
  historyUndo,
  keygen,
  config,
  ui,
  pluginsList,
  pluginAdd,
  pluginRemove,
  pluginNew,
];

/** Shorthands → canonical command names. */

export { aliases };

export const byName = new Map(commands.map((cmd) => [cmd.name, cmd]));

/** Flags that may come before the command (`lf -y deploy`, `lf -s vps ls`): -y, -K, -h, and -s/-E with their value. */
const LEAD_FLAG = /^(-[yKh]+|--(yes|ask-sudo|help)|-[sE].+|--(server|environment)=.*)$/;
const LEAD_VALUE = /^(-[sE]|--(server|environment))$/;

/** How many of argv's first words are flags for the command that follows. */
function leadingFlags(argv: string[]): number {
  let i = 0;
  while (i < argv.length) {
    if (LEAD_FLAG.test(argv[i])) i++;
    else if (LEAD_VALUE.test(argv[i]) && i + 1 < argv.length) i += 2;
    else break;
  }
  return i;
}

/**
 * The command argv names, and its arguments: flags before the command go first in `rest`. `lead` counts them and
 * `prefix` the command's words, so rest[i] is argv[i < lead ? i : i + prefix].
 */
export function find(argv: string[]): { cmd?: Command; rest: string[]; prefix: number; lead: number } {
  const lead = leadingFlags(argv);
  const words = argv.slice(lead);
  for (const n of [3, 2, 1]) {
    const key = words.slice(0, n).join(" ");
    const cmd = byName.get(aliases[key] ?? key);
    if (cmd && words.length >= n) return { cmd, rest: [...argv.slice(0, lead), ...words.slice(n)], prefix: n, lead };
  }
  return { rest: argv, prefix: 0, lead: 0 };
}
