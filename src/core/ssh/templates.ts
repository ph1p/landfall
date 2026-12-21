import { F2B_WEB_SH } from "./proxy-shell";
import { JOURNAL, KEEP_BACKUPS, ROOT, STAMP_FILE, TENANTS, TENANTS_STATE } from "./layout";
import { PKG_MGR, REBOOT_NEEDED, SEC_CHECKS } from "./probes";

export * from "./layout";
export * from "./proxy-shell";
export * from "./probes";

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
# _stamp_write <level> <newest>: never fails a script. A tenant leaves the server's stamp to its admin.
_stamp_write() {
  [ -z "${"${LANDFALL_TENANT:-}"}" ] || return 0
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

/**
 * put <file>: write stdin to the file through a temporary file and a rename, as the user running it (sh, no sudo).
 * For files in a user's home, where root must not write. No single quotes: it goes inside sh -c '...'.
 */
export const USER_PUT = String.raw`put() { t=$(mktemp "$(dirname "$1")/.$(basename "$1").XXXXXX") && cat > "$t" && mv -f "$t" "$1" || { rm -f "$t"; exit 1; }; }`;

/** Shared shell helpers prepended to every remote script. */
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
# The compose plugin's version, and whether a version has what apps need (2.24+: optional env_file, up --wait).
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
# The body of _put, one sh run under one sudo: a sudo per step would log each one and ask the policy each time.
# GNU stat on servers; the BSD form lets the unit tests run it on macOS.
_PUT_SH='m=$2 o=""
if [ "$m" = keep ]; then
  m=644
  if [ -e "$1" ]; then
    m=$(stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1") && o=$(stat -c %u:%g "$1" 2>/dev/null || stat -f %u:%g "$1") || exit 1
  fi
fi
t=$(mktemp "$(dirname "$1")/.$(basename "$1").XXXXXX") || exit 1
# A bind-mounted file (/etc/hostname in a container) cannot be renamed over: it is written in place instead.
{ cat > "$t" && chmod "$m" "$t" && { [ -z "$o" ] || chown "$o" "$t"; } \
  && { mv -f "$t" "$1" 2>/dev/null || { cat "$t" > "$1" && rm -f "$t"; }; }; } || { rm -f "$t"; exit 1; }
# SELinux: the temp file got the label of the folder, which is not always the one of the file.
! command -v restorecon >/dev/null 2>&1 || restorecon "$1" 2>/dev/null || true'
_put() {
  [ $# -ge 2 ] || set -- "$1" 644
  _as "$(dirname "$1")" sh -c "$_PUT_SH" sh "$1" "$2"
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
add_line() { # add_line <file> <line>...: append the lines, keeping the file's owner and mode
  local f=$1
  shift
  { $SUDO cat "$f" 2>/dev/null || true; printf '%s\n' "$@"; } | _put "$f" keep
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
${USER_PUT}
t=$(grep -vxF -- "$2" "$f" || true)
{ [ -z "$t" ] || printf "%s\n" "$t"; } | put "$f"' "$h" "$2"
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
# With tenants on, others may enter ${ROOT} but nothing in it besides tenants/ and the stamp (the first tenant set this).
# An entry made since, or a mode reset by setup's install -d, is closed again: each script starts with it. A stamp an
# older landfall closed opens again: tenants read it.
tenants_private() {
  [ -f ${TENANTS_STATE} ] || return 0
  local e m me
  me=$(id -u)
  for e in ${ROOT} ${ROOT}/* ${ROOT}/.[!.]*; do
    [ -e "$e" ] && [ ! -L "$e" ] && [ "$e" != ${TENANTS} ] || continue
    [ "$me" = 0 ] || [ -O "$e" ] || continue
    if [ "$e" = ${STAMP_FILE} ]; then chmod a+r "$e"; continue; fi
    m=$(stat -c %a "$e" 2>/dev/null) || continue
    if [ "$e" = ${ROOT} ]; then
      case "$m" in *[01]) ;; *) chmod o-rw "$e" ;; esac
    else
      case "$m" in *0) ;; *) chmod o-rwx "$e" ;; esac
    fi
  done 2>/dev/null || true
}
tenants_private
`;
