import { managed } from "../lib/confgen";
import { shq } from "../lib/quote";

/** Everything landfall puts on a server lives below this root. */
export const ROOT = "/opt/landfall";
export const SITES = `${ROOT}/sites`;
export const TENANTS = `${ROOT}/tenants`;
/** Present while tenants are on: what the server was like before the first one. */
export const TENANTS_STATE = `${TENANTS}/state.json`;
export const TRAEFIK_DIR = `${ROOT}/traefik`;
/** Traefik's file provider reads every file here; landfall writes TLS_FILE, other files are yours (e.g. certificates). */
export const DYNAMIC_DIR = `${TRAEFIK_DIR}/dynamic`;
export const NETWORK = "web";
/** Traefik's dashboard for `lf traefik dashboard`: inside the container, or on the host's loopback in host mode. */
export const TUNNEL_PORT = 8080;
/** The middleware every x-landfall.tls: lb router starts with: only the balancer (lf traefik behind) may send plain HTTP. */
export const LB_ONLY = "lb-only";
/** The router that serves the dashboard on TUNNEL_PORT; `lf traefik dashboard` looks for it. */
export const TUNNEL_ROUTER = "dashboard-tunnel";
/** The major tag: every deploy and `lf update` gets the newest v3 release; v4 needs a config review. */
export const DEFAULT_TRAEFIK_IMAGE = "traefik:v3";
/** Present when sites go through a Traefik the server already had instead of landfall's own. */
export const PROXY_FILE = `${ROOT}/proxy.env`;
/** Shell test: the Traefik in TRAEFIK_DIR is landfall's own (its compose file carries landfall's mark). */
export const OWN_TRAEFIK = `grep -qs "managed by landfall" ${TRAEFIK_DIR}/docker-compose.yml`;
/** Shell test: landfall's own Traefik serves sites and defines LB_ONLY (set up by a landfall that knows it). */
export const HAS_LB_ONLY = `[ ! -f ${PROXY_FILE} ] && grep -qs 'traefik.http.middlewares.${LB_ONLY}.' ${TRAEFIK_DIR}/docker-compose.yml`;
/** Append-only log of every change landfall made, each with the shell that reverts it (lf log, lf undo). */
export const JOURNAL = `${ROOT}/journal.log`;
/** Backups `saved` keeps per file; undo of an older change leaves that file as it is. */
const KEEP_BACKUPS = 10;
/** Which landfall changed the server last, the newest one that ever did, and the migrations applied (lf server upgrade). */
export const STAMP_FILE = `${ROOT}/landfall.json`;

/**
 * Shell for STAMP_FILE, part of PRELUDE: {"newest": <the newest landfall that ever changed the server>, "migration": <applied>}.
 * LANDFALL_CLI (this lf's version) and LANDFALL_MIGRATION (the migrations it knows) come from runScript. Which landfall
 * changed the server last is the journal's last line.
 */
const STAMP_SH = String.raw`
# ver_gt <a> <b>: version a is newer than b (dotted numbers; a -prerelease suffix is ignored).
ver_gt() {
  awk -v a="$1" -v b="$2" 'BEGIN { sub(/-.*/, "", a); sub(/-.*/, "", b); n = split(a, x, "."); m = split(b, y, "."); if (m > n) n = m
    for (i = 1; i <= n; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 }; exit 1 }'
}
_stamp_get() { [ -f ${STAMP_FILE} ] || return 0; sed -n "s/.*\"$1\": *\"\{0,1\}\([^\",}]*\).*/\1/p" ${STAMP_FILE} 2>/dev/null | head -n1 || true; }
# _stamp_level: the migrations applied. Without landfall.json: $_stamp_fresh, which setup sets on a fresh server (nothing to migrate), else 0.
_stamp_fresh=
_stamp_level() { local l=$_stamp_fresh; [ ! -f ${STAMP_FILE} ] || l=$(_stamp_get migration); case "$l" in ''|*[!0-9]*) l=0 ;; esac; printf %s "$l"; }
# _stamp_write <level> <newest>: never fails a script.
_stamp_write() {
  printf '{"newest":"%s","migration":%s}\n' "$2" "$1" | _put ${STAMP_FILE} 2>/dev/null || log "warning: could not write ${STAMP_FILE}"
}
# _stamp: _journal calls it after a script's first change. Warns once per lf run (an earlier script of the run journaled
# the line before) when a newer landfall changed the server; raises newest when this lf is newer.
_STAMPED=
_stamp() {
  [ -z "$_STAMPED" ] || return 0
  _STAMPED=1
  [ "$(tail -n2 ${JOURNAL} 2>/dev/null | cut -f2)" != "$LANDFALL_RUN"$'\n'"$LANDFALL_RUN" ] || return 0
  local level newest
  level=$(_stamp_level)
  newest=$(_stamp_get newest)
  if { [ -n "$newest" ] && ver_gt "$newest" "$LANDFALL_CLI"; } || [ "$level" -gt "$LANDFALL_MIGRATION" ]; then
    log "warning: a newer landfall changed this server ($newest, migration $level), yours is $LANDFALL_CLI (migration $LANDFALL_MIGRATION). Update it: $LANDFALL_UPDATE"
  elif [ -z "$newest" ] || ver_gt "$LANDFALL_CLI" "$newest"; then
    _stamp_write "$level" "$LANDFALL_CLI"
  fi
}
# _set_migration <level> [what]: the migrations applied; newest stays. With <what> it is journaled, and its undo sets the level back.
_set_migration() {
  local prev
  prev=$(_stamp_level)
  _stamp_write "$1" "$(_stamp_get newest)"
  [ $# -lt 2 ] || record "landfall migration $1: $2" "_set_migration $prev"
}`;

/** sshd drop-in written by setup's hardening. */
export const SSHD_CONF = "/etc/ssh/sshd_config.d/00-landfall.conf";
/** sshd drop-in written by `lf harden ssh-options`. */
export const SSHD_OPTIONS_CONF = "/etc/ssh/sshd_config.d/01-landfall-options.conf";
/** Kernel settings written by `lf harden kernel`. */
export const SYSCTL_CONF = "/etc/sysctl.d/90-landfall.conf";

/** The Traefik that routes landfall's sites. */
export interface Proxy {
  container: string;
  network: string;
  entrypoint: string;
  resolver: string;
}
export const OWN_PROXY: Proxy = { container: "traefik", network: NETWORK, entrypoint: "websecure", resolver: "le" };

/** Shell: name of the proxy container. */
export const PROXY_CTR = `"$(sed -n 's/^container=//p' ${PROXY_FILE} 2>/dev/null | grep . || echo traefik)"`;

/** lf fail2ban web: the jail file. Its second line says which Traefik container it watches, and how it was turned on. */
export const F2B_WEB_JAIL = "/etc/fail2ban/jail.d/40-landfall-http.local";

/**
 * Shell for lf fail2ban web (src/plugins/fail2ban.ts). Its jails read Traefik's Docker log file, whose path changes
 * with every new container, and the host network needs other ban rules than a bridge.
 * f2b_web_write <flood 0|1> [ignore…]: writes the jail file for the running proxy.
 * f2b_web_refresh: does that again after landfall recreated Traefik. A no-op without the jail file or when nothing
 * changed; never fails the command around it, and is not journaled: it only follows the container. A stopped
 * fail2ban is not reloaded: its next start reads the new file.
 * traefik_up <dc up -d args>: recreates landfall's Traefik, then f2b_web_refresh. Scripts that recreate it use this.
 */
const F2B_WEB_SH = String.raw`
_f2b_proxy() { docker inspect -f '{{.Id}} {{.HostConfig.NetworkMode}} {{.LogPath}}' "$1" 2>/dev/null || true; }
f2b_web_write() {
  local p id net lp mode flood=$1 j act
  shift
  p=${PROXY_CTR}
  read -r id net lp <<EOF || true
$(_f2b_proxy "$p")
EOF
  [ -n "$lp" ] || { log "$p has no Docker log file to read"; return 1; }
  mode=bridge; [ "$net" != host ] || mode=host
  {
    echo ${shq(managed("lf fail2ban web. Rewritten when landfall recreates Traefik; lf fail2ban config <jail> tunes a jail."))}
    echo "# container=$id mode=$mode flood=$flood ignore=$(echo "$@" | tr ' ' ,)"
    for j in landfall-http $([ "$flood" != 1 ] || echo landfall-http-flood); do
      # Bridge: published ports pass FORWARD, never INPUT; DOCKER-USER is where Docker lets rules in first.
      # Host network: INPUT, 80 and 443 only, so a ban never takes ssh away.
      if [ "$mode" = host ]; then act="iptables-multiport[name=$j, port=\"80,443\", protocol=tcp]
         iptables-multiport[name=$j-udp, port=\"443\", protocol=udp]"
      else act="iptables-allports[name=$j, chain=DOCKER-USER, protocol=all]"; fi
      if [ "$j" = landfall-http ]; then set -- landfall-traefik 30 2m "$@"; else set -- landfall-traefik-flood 600 1m "$@"; fi
      printf '\n[%s]\nenabled = true\nfilter = %s\nlogpath = %s\nbackend = polling\nlogtimezone = UTC\nmaxretry = %s\nfindtime = %s\nbantime = 1h\n' "$j" "$1" "$lp" "$2" "$3"
      shift 3
      echo "ignoreip = 127.0.0.1/8 ::1 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 fc00::/7${"${*:+ $*}"}"
      echo "action = $act"
    done
  } | _put ${F2B_WEB_JAIL}
}
f2b_web_refresh() {
  [ -e ${F2B_WEB_JAIL} ] && [ -z "${"${LANDFALL_TENANT:-}"}" ] || return 0
  local h id net mode p=${PROXY_CTR}
  h=$(sed -n 's/^# container=//p' ${F2B_WEB_JAIL} | head -1)
  read -r id net _ <<EOF || true
$(_f2b_proxy "$p")
EOF
  mode=bridge; [ "$net" != host ] || mode=host
  case "$h" in "$id mode=$mode "*) return 0 ;; esac
  if can_root && f2b_web_write "$(printf %s "$h" | sed -n 's/.* flood=\([01]\).*/\1/p')" $(printf %s "$h" | sed -n 's/.* ignore=\([^ ]*\).*/\1/p' | tr , ' ') \
    && { ! $SUDO fail2ban-client ping >/dev/null 2>&1 || $SUDO fail2ban-client reload >/dev/null 2>&1; }; then log "fail2ban's web jails now read the log of $p"
  else log "warning: fail2ban's web jails still read the old log of $p: run lf fail2ban web on"; fi
}
traefik_up() { (cd ${TRAEFIK_DIR} && dc up -d "$@" >&2) || return; f2b_web_refresh; }
`;

/** Start of a script that reads the proxy: `$P` is its container; without one it prints NOPROXY and stops. */
export const PROXY_PRELUDE = `set +e
P=${PROXY_CTR}
if ! docker inspect "$P" >/dev/null 2>&1; then echo NOPROXY; exit 0; fi`;

/** `key=value` lines (or words) of PROXY_FILE; undefined when incomplete. */
export function parseProxy(text: string): Proxy | undefined {
  const kv = Object.fromEntries(
    text
      .split(/\s+/)
      .filter((w) => w.includes("=") && !w.startsWith("#"))
      .map((w) => [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)]),
  );
  const { container, network, entrypoint, resolver } = kv;
  return container && network && entrypoint && resolver ? { container, network, entrypoint, resolver } : undefined;
}

export const proxyFile = (p: Proxy) =>
  `# landfall routes its sites through this existing traefik; delete the file to let landfall run its own\n` +
  `container=${p.container}\nnetwork=${p.network}\nentrypoint=${p.entrypoint}\nresolver=${p.resolver}\n`;

/** Sets PRETTY_NAME, ID and VERSION_ID; needs kv(). Prints platform for systems that install their own way. */
export const OS_RELEASE = `PRETTY_NAME=unknown; ID=; VERSION_ID=; ID_LIKE=; . /etc/os-release 2>/dev/null
# Synology DSM has no os-release, only /etc/VERSION.
if [ -f /etc/synoinfo.conf ]; then
  productversion=; . /etc/VERSION 2>/dev/null
  ID=dsm; VERSION_ID=$productversion; PRETTY_NAME="Synology DSM $productversion"; kv platform synology
elif [ "$ID" = steamos ]; then PRETTY_NAME="SteamOS $VERSION_ID"; kv platform steamos
fi`;

/**
 * Prints `cloud=<id>` where the hypervisor's DMI strings name the provider (facts.ts CLOUDS has the ids).
 * The files are world-readable and local: no metadata request, nothing to install.
 */
export const CLOUD = String.raw`dmi=$(cd /sys/class/dmi/id 2>/dev/null && cat sys_vendor product_name bios_vendor bios_version chassis_asset_tag 2>/dev/null | tr '\n' ' ') || true
case "$dmi" in
  *OracleCloud*) kv cloud oracle ;;
  *"Amazon EC2"*|*amazon*) kv cloud aws ;;
  *"Google Compute Engine"*) kv cloud gcp ;;
  # Azure's chassis tag: Hyper-V anywhere else is "Microsoft Corporation" too.
  *7783-7084-3265-9085-8269-3286-77*) kv cloud azure ;;
  *"Alibaba Cloud"*) kv cloud alibaba ;;
  *Hetzner*) kv cloud hetzner ;;
  *DigitalOcean*) kv cloud digitalocean ;;
  *Vultr*) kv cloud vultr ;;
  *Linode*|*Akamai*) kv cloud linode ;;
  *Scaleway*) kv cloud scaleway ;;
  *UpCloud*) kv cloud upcloud ;;
esac`;

/** True when installed updates wait for a reboot: Debian's flag file, or needs-restarting on RHEL-likes (exit 1). */
export const REBOOT_NEEDED = String.raw`reboot_needed() { [ -f /var/run/reboot-required ] && return 0; command -v needs-restarting >/dev/null 2>&1 || return 1; needs-restarting -r >/dev/null 2>&1; [ $? = 1 ]; }`;

export const PKG_MGR = String.raw`pkg_mgr() { for m in apt-get dnf yum apk zypper; do command -v $m >/dev/null 2>&1 && { echo $m; return 0; }; done; echo none; }`;

/** Shell: users whose password field is empty (anyone could log in as them where passwords work). Needs root. */
export const EMPTY_PASSWORDS = String.raw`awk -F: '$2 == "" {print $1}' /etc/shadow`;
/** Shell: site env files the group or others can read; landfall writes them 600. Needs root. */
export const OPEN_ENV_FILES = String.raw`find ${SITES} -maxdepth 2 -type f -name '.env*' \( -perm -004 -o -perm -040 \)`;

/**
 * Read-only security checks shared by setup's probe, lf system and lf harden. Needs $SUDO (empty as
 * root, or where sudo would ask: then the root-only checks print nothing).
 */
export const SEC_CHECKS = String.raw`
S() { if [ -n "$SUDO" ]; then sudo -n "$@"; else "$@"; fi; }
# ufw.conf, not ufw status: that starts Python (slow) and needs root. ufw enable/disable write ENABLED.
ufw_state() {
  if ! command -v ufw >/dev/null 2>&1; then echo missing
  elif grep -qx 'ENABLED=yes' /etc/ufw/ufw.conf 2>/dev/null; then echo active
  else echo inactive; fi
}
password_users() { S awk -F: '$2 ~ /^\$/ {printf "%s ", $1}' /etc/shadow 2>/dev/null; }
# What sshd really uses (a Match block or an earlier file can override ours): "no", "" without root, else passwords work.
sshd_passwords() { S sshd -T 2>/dev/null | awk '$1 == "passwordauthentication" || $1 == "kbdinteractiveauthentication" {print $2}' | sort -u | tr -d '\n'; }
# sshd_opt <keyword>: the value sshd really uses, Include files and first-match-wins resolved; "" without root.
# awk reads to the end: an early exit would kill sshd -T with SIGPIPE, and pipefail fail the script.
sshd_opt() { S sshd -T 2>/dev/null | awk -v k="$1" '$1 == k && !f {print $2; f = 1}'; }
key_file_user() { printf %s "$1" | sed 's#^/root/.*#root#; s#^/home/\([^/]*\)/.*#\1#'; }
# Users with a key: keys-only ssh does not lock them out.
key_users() {
  for f in /root/.ssh/authorized_keys /home/*/.ssh/authorized_keys; do
    S grep -q '^[^#[:space:]]' "$f" 2>/dev/null && printf '%s ' "$(key_file_user "$f")"
  done; return 0
}
apt_auto_updates() { dpkg -s unattended-upgrades >/dev/null 2>&1 && apt-config dump 2>/dev/null | grep '^APT::Periodic::Unattended-Upgrade "1"' >/dev/null; }
# dnf 4's dnf-automatic-install.timer installs; the other timers only download unless automatic.conf says apply_updates.
dnf_applies() { grep -qiE '^[[:space:]]*apply_updates[[:space:]]*=[[:space:]]*(yes|true|1)' /etc/dnf/automatic.conf 2>/dev/null; }
dnf_auto_updates() {
  systemctl is-enabled -q dnf-automatic-install.timer 2>/dev/null \
    || { { systemctl is-enabled -q dnf-automatic.timer 2>/dev/null || systemctl is-enabled -q dnf5-automatic.timer 2>/dev/null; } && dnf_applies; }
}
# Alpine: crond runs a job that runs apk upgrade (lf harden updates puts one in /etc/periodic/daily).
apk_auto_updates() { pidof crond >/dev/null && { S cat /etc/periodic/*/* /etc/crontabs/root 2>/dev/null || true; } | grep 'apk .*upgrade' >/dev/null; }
`;

/** Shared shell helpers prepended to every remote script. */
/** Any image with sh, tar, find and chown does; landfall needs nothing of its own on the server. */
export const HELPER = "alpine:3";
/** Shell: one CTR line per container: name, status, compose project, compose service, image (and ports). */
export const ctrPs = (ports = false) =>
  String.raw`docker ps -a --format 'CTR\t{{.Names}}\t{{.Status}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}\t{{.Image}}${ports ? String.raw`\t{{.Ports}}` : ""}'`;
/** Shell helper for read-only probes: kv <key> <value> prints one key=value line. */
export const KV = String.raw`kv() { printf '%s=%s\n' "$1" "$2"; }`;
/** A `key=value` line of KV's output, as [key, trimmed value]; undefined for any other line. */
export function kvLine(line: string): [string, string] | undefined {
  const i = line.indexOf("=");
  return i > 0 ? [line.slice(0, i), line.slice(i + 1).trim()] : undefined;
}
/** Every `key=value` line of KV's output as one record; other lines are skipped. */
export const kvRecord = (out: string): Record<string, string> =>
  Object.fromEntries(
    out
      .split("\n")
      .map(kvLine)
      .filter((kv) => kv !== undefined),
  );

export const PRELUDE = String.raw`
# useradd, visudo, gpasswd and friends live in sbin, which a non-root PATH often lacks.
PATH="$PATH:/usr/sbin:/sbin"
log() { printf '\033[36m  ->\033[0m %s\n' "$*" >&2; }
SUDO=""; if [ -n "${"${LANDFALL_TENANT:-}"}" ]; then SUDO=_tenant_no_root; elif [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi
_tenant_no_root() { echo "error: this needs root; ask the admin of $LANDFALL_TENANT" >&2; exit 1; }
${SEC_CHECKS}
# Files a container wrote may be root's.
rmf() { rm -rf "$@" 2>/dev/null || $SUDO rm -rf "$@"; }
# A user's home: getent also asks LDAP and friends; /etc/passwd where there is no getent.
home_of() { local h; h=$(getent passwd "$1" 2>/dev/null | cut -d: -f6) || true; [ -n "$h" ] || h=$(awk -F: -v u="$1" '$1 == u { print $6 }' /etc/passwd); printf '%s' "$h"; }
# The distro's package manager, and installing with it.
${PKG_MGR}
${REBOOT_NEEDED}
pkg_cmd() { case "$(pkg_mgr)" in apk) echo "apk add" ;; apt-get) echo "apt-get install" ;; none) echo "install" ;; *) echo "$(pkg_mgr) install" ;; esac; }
pkg_has() {
  case "$(pkg_mgr)" in
    apt-get) dpkg -s "$1" ;;
    # --whatprovides: dnf5's plugin provides dnf-automatic under another name.
    dnf|yum|zypper) rpm -q --whatprovides "$1" ;;
    apk) apk info -e "$1" ;;
    *) false ;;
  esac >/dev/null 2>&1
}
# Whether this login can run root commands: it is root, or it may sudo (-K's password counts: its shim drops -n).
can_root() { [ "$SUDO" != _tenant_no_root ] && { [ -z "$SUDO" ] || { command -v sudo >/dev/null 2>&1 && sudo -n true 2>/dev/null; }; }; }
pkg_install() {
  if ! can_root; then
    if command -v sudo >/dev/null 2>&1; then
      echo "installing $* needs root: $(id -un) may not sudo without a password. Install it as root ($(pkg_cmd) $*), or give the sudo password with -K (\$LANDFALL_SUDO_PASSWORD)" >&2
    else
      echo "installing $* needs root: $(id -un) is not root and the server has no sudo. Install it as root ($(pkg_cmd) $*)" >&2
    fi
    return 1
  fi
  log "installing $*"
  case "$(pkg_mgr)" in
    # clean: apt-get keeps every downloaded .deb in /var/cache/apt/archives.
    apt-get) $SUDO apt-get update -q >&2 && $SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -q "$@" >&2 && { $SUDO apt-get clean || true; } ;;
    dnf) $SUDO dnf install -y "$@" >&2 ;;
    yum) $SUDO yum install -y "$@" >&2 ;;
    apk) $SUDO apk add --no-cache "$@" >&2 ;;
    zypper) $SUDO zypper -n install "$@" >&2 ;;
    *) log "no apt, dnf, yum, apk or zypper to install $*"; return 1 ;;
  esac
}
# What setup installs (rsync: redeploys send only what changed; busybox-suid: crontab for the deploy user).
# RHEL-likes and SUSE have no ufw/fail2ban in their base repos.
base_pkgs() {
  case "$(pkg_mgr)" in
    apt-get) echo "ca-certificates curl rsync ufw fail2ban unattended-upgrades" ;;
    apk) echo "ca-certificates curl rsync ufw busybox-suid" ;;
    none) ;;
    *) echo "ca-certificates curl rsync" ;;
  esac
}
# Resolved on first use: bootstrap sources this before docker is installed.
DC=""
dc() {
  [ -n "$DC" ] || DC=$(docker compose version >/dev/null 2>&1 && echo "docker compose" || echo docker-compose)
  $DC "$@"
}
# wait_ready <seconds> <container...>: until each runs, and is healthy if it has a healthcheck; 1 when one exits, turns unhealthy or time runs out.
wait_ready() {
  _end=$(( $(date +%s) + $1 )); shift
  for _c in "$@"; do
    while :; do
      _s=$(docker inspect -f '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' "$_c" 2>/dev/null || echo gone)
      case "$_s" in
        "running healthy"|"running ") break ;;
        exited*|dead*|gone|*unhealthy) return 1 ;;
      esac
      [ "$(date +%s)" -lt "$_end" ] || return 1
      sleep 1
    done
  done
}
# settled <seconds> [service...]: run in a Compose project after up. The containers must still run <seconds> later,
# not restarting and not restarted in between. One that exited 0 is done (a one-shot job). Else their logs and 1.
settled() {
  _t=$1; shift
  _ids=$(dc ps -a -q "$@" 2>/dev/null) || return 0
  [ -n "$_ids" ] || return 0
  _rc0=""; for _c in $_ids; do _rc0="$_rc0 $_c:$(docker inspect -f '{{.RestartCount}}' "$_c" 2>/dev/null || echo 0)"; done
  sleep "$_t"
  _bad=0
  for _c in $_ids; do
    _s=$(docker inspect -f '{{.State.Status}} {{.State.Restarting}} {{.RestartCount}} {{.State.ExitCode}} {{slice .Name 1}}' "$_c" 2>/dev/null) || continue
    set -- $_s; _st=$1 _rs=$2 _rc=$3 _ec=$4 _n=$5
    case "$_st $_rs:$_ec" in
      "running false:"*) case "$_rc0 " in *" $_c:$_rc "*) continue ;; esac; _why="restarted $_rc times" ;;
      "exited false:0") continue ;;
      restarting*|*" true:"*) _why="is restarting (exit code $_ec, restarted $_rc times)" ;;
      *) _why="$_st with exit code $_ec" ;;
    esac
    _bad=1; log "$_n $_why $_t seconds after it started, last logs:"; docker logs --tail 30 "$_c" >&2 2>&1 || true
  done
  [ "$_bad" = 0 ]
}
# The compose plugin's version, and whether a version has what sites need (2.24+: optional env_file, up --wait).
compose_v() { docker compose version --short 2>/dev/null | sed 's/^v//'; }
compose_ok() { case "$1" in 2.2[4-9]*|2.[3-9][0-9]*|2.[1-9][0-9][0-9]*|[3-9]*|[1-9][0-9]*) ;; *) return 1 ;; esac; }
# Deploy users reach docker via the docker group; bootstrap sets DOCKER="$SUDO docker".
DOCKER=docker
ensure_network() {
  $DOCKER network inspect "$1" >/dev/null 2>&1 && return 0
  $DOCKER network create "$1" >/dev/null
  record "created docker network $1" "docker network rm $1 >/dev/null 2>&1 || \$SUDO docker network rm $1 >/dev/null 2>&1 || log 'network $1 is still in use, kept'"
}
ensure_running() {
  [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ] && return 0
  log "$1 failed to start, last logs:"; docker logs --tail 30 "$1" >&2 || true; return 1
}
# svc <start|stop|restart|enable|disable> <name>; enable/disable: start at boot or not.
svc() {
  if [ -d /run/systemd/system ]; then $SUDO systemctl "$1" "$2"
  elif command -v rc-service >/dev/null 2>&1; then
    case "$1" in enable) $SUDO rc-update add "$2" default ;; disable) $SUDO rc-update del "$2" default ;; *) $SUDO rc-service "$2" "$1" ;; esac
  else log "no systemd or OpenRC: cannot $1 $2"; return 1; fi
}
# user_del <user> [keep-home]: userdel (busybox: deluser) refuses while the user has processes, so it retries.
user_del() {
  r=-r; [ $# -lt 2 ] || r=""
  [ "$(id -un)" = "$1" ] || $SUDO pkill -u "$1" 2>/dev/null || true
  for i in 1 2 3 4 5; do
    if command -v userdel >/dev/null 2>&1; then $SUDO userdel $r "$1" 2>/dev/null
    elif [ -n "$r" ]; then $SUDO deluser --remove-home "$1" 2>/dev/null
    else $SUDO deluser "$1" 2>/dev/null; fi
    id "$1" >/dev/null 2>&1 || return 0
    sleep 1
  done
  log "could not remove user $1"; return 1
}
# user_nopw <user>: no password, but not locked ('*'): sshd without PAM refuses locked accounts even for keys.
# busybox chpasswd reports success on stderr: its output shows only when it fails.
user_nopw() { $SUDO usermod -p '*' "$1" 2>/dev/null || { e=$(printf '%s:*\n' "$1" | $SUDO chpasswd -e 2>&1) || { log "$e"; return 1; }; }; }
sshd_reload() { $SUDO systemctl reload ssh 2>/dev/null || $SUDO systemctl reload sshd 2>/dev/null || $SUDO service ssh reload 2>/dev/null || true; }
# sshd_dropin <file> <what> <line>...: writes the lines to an sshd_config.d file and makes sshd_config include that folder.
# Tested with sshd -t, reloaded and journaled as <what>. A failed test puts both files back and returns 1.
sshd_dropin() {
  local file=$1 what=$2 want back=""
  shift 2
  want=$(printf '%s\n' "$@")
  if [ "$($SUDO cat "$file" 2>/dev/null || true)" != "$want" ]; then
    $SUDO install -d /etc/ssh/sshd_config.d
    back=$(saved "$file")
    printf '%s\n' "$want" | _put "$file" keep
  fi
  if ! grep -qE '^\s*Include\s+/etc/ssh/sshd_config.d' /etc/ssh/sshd_config; then
    if [ -n "$back" ]; then back="$back; "; fi
    back="$back$(saved /etc/ssh/sshd_config)"
    printf 'Include /etc/ssh/sshd_config.d/*.conf\n%s' "$($SUDO cat /etc/ssh/sshd_config)" | _put /etc/ssh/sshd_config keep
  fi
  [ -n "$back" ] || return 0
  log "$what"
  if $SUDO sshd -t; then
    sshd_reload
    record "$what" "$back; sshd_reload"
  else
    log "sshd config test failed, putting the old config back"
    eval "$back"
    return 1
  fi
}

# Journal. LANDFALL_RUN/LANDFALL_ACTOR/LANDFALL_CMD/LANDFALL_CLI (and LANDFALL_UPDATE, how to update lf) come from runScript. Writing it never fails a script.
_clean() { printf %s "$1" | tr '\t\n' '  '; }
_journal() { # _journal <do|undo> <what> <undo shell>
  line=$(printf '%s\t' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$LANDFALL_RUN" "$(_clean "$LANDFALL_ACTOR")" "$(id -un)" "$(_clean "$LANDFALL_CMD")" "$1" "$(_clean "$2")")
  line="$line$(printf %s "$3" | base64 | tr -d '\n')"$'\t'"$LANDFALL_CLI"
  if [ -w ${JOURNAL} ] || { [ ! -e ${JOURNAL} ] && [ -w ${ROOT} ]; }; then
    printf '%s\n' "$line" >> ${JOURNAL}
  elif ! can_root; then false
  else
    { $SUDO install -d ${ROOT} && printf '%s\n' "$line" | $SUDO tee -a ${JOURNAL} >/dev/null; } 2>/dev/null
  fi || { log "warning: could not write ${JOURNAL}"; return 0; }
  # A root (or sudo) first entry would leave the file root-owned, and deploy users could no longer
  # append; it belongs to whoever owns ${ROOT}.
  [ -O ${JOURNAL} ] && [ "$(id -u)" -ne 0 ] || $([ -z "$SUDO" ] || echo sudo -n) chown "$(stat -c %u:%g ${ROOT})" ${JOURNAL} 2>/dev/null || true
  [ "$1" != do ] || _stamp
}
${STAMP_SH}
# record <what> [undo shell]: journal a change; no undo shell = not reversible.
# Under the web UI it also says so (a report line): the UI offers lf undo for exactly the runs that can be undone.
record() {
  _journal do "$1" "$(shift; printf %s "$*")"
  [ $# -lt 2 ] || ! ( set +u; [ -n "$LANDFALL_REPORT" ] ) || printf '\036{"undoable":true}\n' >&2
}
# Run as $SUDO only when <dir> is not writable: deploy users own ${ROOT} and need no sudo.
_as() { if [ -w "$1" ]; then shift; "$@"; else shift; $SUDO "$@"; fi; }
# _put <file> [mode|keep]: stdin to <file>, mode 644 unless given. A temp file, then mv: readers never see half a file,
# a root-owned one is replaced too, and a secret is never readable by others (mktemp makes the temp file 600).
# keep: an existing file keeps its mode and owner (sshd_config is 600 on some systems, sudoers 440); a new one gets 644.
_put() {
  local d t m=644 o=""
  [ $# -lt 2 ] || m=$2
  d=$(dirname "$1")
  if [ "$m" = keep ]; then
    m=644
    if _as "$d" test -e "$1"; then
      m=$(_as "$d" stat -c %a "$1" 2>/dev/null || _as "$d" stat -f %Lp "$1") || return 1
      o=$(_as "$d" stat -c %u:%g "$1" 2>/dev/null || _as "$d" stat -f %u:%g "$1") || return 1
    fi
  fi
  t=$(_as "$d" mktemp "$d/.$(basename "$1").XXXXXX") || return 1
  { _as "$d" tee "$t" >/dev/null && _as "$d" chmod "$m" "$t" \
    && { [ -z "$o" ] || [ "$o" = "$(id -u):$(id -g)" ] || _as "$d" chown "$o" "$t"; } && _as "$d" mv -f "$t" "$1"; } \
    || { _as "$d" rm -f "$t"; return 1; }
  # SELinux: the temp file got the folder's label, which is not always the file's own.
  ! command -v restorecon >/dev/null 2>&1 || _as "$d" restorecon "$1" 2>/dev/null || true
}
# saved <file>: back the file up, print the shell that puts it back (or removes it if it was new).
saved() {
  d=$(dirname "$1"); b="$d/.$(basename "$1").landfall-$LANDFALL_RUN-$RANDOM"
  # $(saved ...) does not inherit set -e: fail explicitly so callers stop instead of journaling a missing backup.
  if _as "$d" test -e "$1"; then _as "$d" cp -p "$1" "$b" || return 1; printf 'restore_file %q %q' "$b" "$1"
  else printf '_as %q rm -f %q' "$d" "$1"; fi
  # Keep the newest ${KEEP_BACKUPS} backups per file: old ones pile up (and .env copies hold secrets).
  # By ctime: cp -p keeps the original's mtime, so mtime says nothing about when the backup was made.
  _as "$d" ls -1Atc "$d" 2>/dev/null | awk -v p=".$(basename "$1").landfall-" 'index($0, p) == 1' | tail -n +$((${KEEP_BACKUPS} + 1)) \
    | while IFS= read -r f; do _as "$d" rm -f "$d/$f"; done || true
}
restore_file() { # restore_file <backup> <file>
  d=$(dirname "$2")
  # Gone = an earlier undo already put it back and failed later on (retrying must get past it), or it was pruned.
  _as "$d" test -e "$1" || { log "backup $1 is gone (already restored, or older than the last ${KEEP_BACKUPS}), $2 left as is"; return 0; }
  _as "$d" cp -p "$1" "$2" && _as "$d" rm -f "$1"
}
drop_line() { # drop_line <file> <line>: remove an exact line, keeping the file's owner and mode
  $SUDO test -e "$1" || return 0
  # Root writes here: a symlink anywhere in the path (an old journal's authorized_keys in a user's home) could
  # point it at another file.
  [ "$($SUDO readlink -f -- "$1")" = "$1" ] || { log "$1 is reached through a symlink; landfall does not write through it"; return 1; }
  t=$($SUDO grep -vxF -- "$2" "$1" || true)
  { [ -z "$t" ] || printf '%s\n' "$t"; } | _put "$1" keep
}
# as_owner <user> <bash script> [args]: runs the script as <user>, with $1.. set to the args. For files in a home the
# user controls: written with the user's rights, a symlink there cannot point root at another file.
as_owner() {
  local u=$1 s=$2 c="set --" a
  shift 2
  for a; do c="$c $(printf %q "$a")"; done
  c="$c; $s"
  if [ "$(id -un)" = "$u" ]; then bash -c "$c"
  elif command -v runuser >/dev/null 2>&1; then $SUDO runuser -u "$u" -- bash -c "$c"
  else $SUDO su -s "$(command -v bash)" -c "$c" "$u"; fi
}
# Run as the key's user by key_add, key_drop and key_has, with $1 its home and $2 the key line.
_KEY_SH='umask 077; d="$1/.ssh"; f="$d/authorized_keys"
[ ! -L "$d" ] && [ ! -L "$f" ] || { echo "error: $d or $f is a symlink; landfall does not write through it" >&2; exit 2; }
'
# key_add <user> <key line>: appends the line to the user's authorized_keys, as that user; KEY_NEW=1 if it was not there.
key_add() {
  local h rc=0
  KEY_NEW=0
  h=$(home_of "$1")
  # An empty home would put the key in /.ssh.
  [ -n "$h" ] || { log "$1 has no home directory"; return 1; }
  as_owner "$1" "$_KEY_SH"'install -d -m 700 "$d"; chmod 700 "$d"
! grep -qxF -- "$2" "$f" 2>/dev/null || exit 3
printf "%s\n" "$2" >> "$f"; chmod 600 "$f"' "$h" "$2" || rc=$?
  case $rc in 0) KEY_NEW=1 ;; 3) ;; *) return 1 ;; esac
}
# key_drop <user> <key line>: removes the line from the user's authorized_keys, as that user. No user or file: nothing to do.
key_drop() {
  local h
  h=$(home_of "$1")
  [ -n "$h" ] || return 0
  as_owner "$1" "$_KEY_SH"'[ -e "$f" ] || exit 0
t=$(grep -vxF -- "$2" "$f" || true); n=$(mktemp "$d/.authorized_keys.XXXXXX")
{ [ -z "$t" ] || printf "%s\n" "$t"; } > "$n" && mv -f "$n" "$f" || { rm -f "$n"; exit 1; }' "$h" "$2"
}
# key_has <user> <key line>: whether the line is in the user's authorized_keys.
key_has() {
  local h
  h=$(home_of "$1")
  [ -n "$h" ] && as_owner "$1" "$_KEY_SH"'grep -qxF -- "$2" "$f" 2>/dev/null' "$h" "$2"
}
# key_grep <user> <text>: the lines of the user's authorized_keys that contain the text, read as that user.
key_grep() {
  local h
  h=$(home_of "$1")
  [ -z "$h" ] || as_owner "$1" "$_KEY_SH"'grep -F -- "$2" "$f" 2>/dev/null || true' "$h" "$2"
}
ufw_add() { # ufw_add [prepend | insert N] <rule...>: add a ufw rule, journaled with its delete; UFW_NEW=1 if it is new
  UFW_NEW=0
  out=$($SUDO ufw "$@") || return 1
  case "$1" in prepend) shift ;; insert) shift 2 ;; esac
  case "$out" in
    *Skipping*) ;;
    # ufw rewrote a rule that differed only in action/comment (limit 22 -> allow 22): deleting it
    # would drop a rule that existed before, so this is not reversible.
    *"Rule updated"*) record "ufw $* (replaced an existing rule)" ;;
    *) UFW_NEW=1; record "ufw $*" "\$SUDO ufw --force delete $(printf '%q ' "$@") >/dev/null" ;;
  esac
}
ufw_enable() {
  case "$($SUDO ufw status)" in
    *inactive*) $SUDO ufw --force enable >/dev/null; record "enabled ufw" '$SUDO ufw disable >/dev/null' ;;
  esac
}
${F2B_WEB_SH}
# With tenants on, others may enter ${ROOT} but nothing in it besides tenants/ (the first tenant set this).
# An entry made since, or a mode reset by setup's install -d, is closed again: each script starts with it.
tenants_private() {
  [ -f ${TENANTS_STATE} ] || return 0
  local e m me
  me=$(id -u)
  for e in ${ROOT} ${ROOT}/* ${ROOT}/.[!.]*; do
    [ -e "$e" ] && [ ! -L "$e" ] && [ "$e" != ${TENANTS} ] || continue
    [ "$me" = 0 ] || [ -O "$e" ] || continue
    m=$(stat -c %a "$e" 2>/dev/null) || continue
    if [ "$e" = ${ROOT} ]; then
      case "$m" in *[01]) ;; *) chmod o-rw "$e" ;; esac
    else
      case "$m" in *0) ;; *) chmod o-rwx "$e" ;; esac
    fi
  done 2>/dev/null || true
}
tenants_private`;
