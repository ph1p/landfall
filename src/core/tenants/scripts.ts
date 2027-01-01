// The scripts that change tenants: add, domains, limits, rights, stop/start, off and purge. Each returns a Job for asRoot.
import { ini, lines, managed, MANAGED_MARK } from "../lib/confgen";
import { shq } from "../lib/quote";
import { NETWORK, PRELUDE, USER_PUT, ROOT, APPS, STAMP_FILE, TENANTS, TENANTS_STATE as STATE_FILE, TRAEFIK_DIR } from "../ssh/templates";
import { TUNNEL_AUTH_FILE, TUNNEL_AUTH_SH, TUNNEL_LOCKED, TUNNEL_PASSWORD } from "../traefik/compose";
import { LOGIN_KEEP_SH } from "../traefik/login-plugin";
import { cleanRights, rightsText, type Rights } from "./policy";
import { checkLimits, routeYaml, tenantJson, type Job, type Limits, type TenantFile, type TenantsState } from "./tenants";

const LOCK = `${TENANTS}/.lock`;
const DROPIN = "/etc/systemd/system/user@.service.d/landfall-delegate.conf";
const APPARMOR = "/etc/apparmor.d/landfall-rootlesskit";
const COMPOSE = `${TRAEFIK_DIR}/docker-compose.yml`;
const COMPOSE_BEFORE = `${TENANTS}/traefik-compose.before.yml`;
/** Ubuntu 24.04 keeps unprivileged user namespaces from programs without a profile: rootless Docker needs one. */
const APPARMOR_PROFILE = lines(
  managed("lf tenant add; lf tenant off removes it"),
  "abi <abi/4.0>,",
  "include <tunables/global>",
  "",
  `"/usr/bin/rootlesskit" flags=(unconfined) {`,
  "  userns,",
  "  include if exists <local/landfall-rootlesskit>",
  "}",
);
/** User managers may limit cpu, memory and tasks: the tenant limits need it. */
/** The tenant's rootless dockerd: published ports through rootlesskit's builtin driver. */
const ROOTLESS_DROPIN = ini(managed("lf tenant add"), { Service: { Environment: "DOCKERD_ROOTLESS_ROOTLESSKIT_PORT_DRIVER=builtin" } }, "=");
const DELEGATE = ini(managed("lf tenant add; lf tenant off removes it"), { Service: { Delegate: "cpu cpuset io memory pids" } }, "=");

// Shared by scripts and undo shells: an undo runs with nothing but the PRELUDE.
const FN = String.raw`
as_user() { _u=$1; shift; _i=$(id -u "$_u"); runuser -u "$_u" -- env HOME="$(home_of "$_u")" XDG_RUNTIME_DIR=/run/user/$_i DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$_i/bus DOCKER_HOST=unix:///run/user/$_i/docker.sock "$@"; }
user_up() { systemctl start "user@$(id -u "$1").service"; for _ in $(seq 30); do [ -S "/run/user/$(id -u "$1")/bus" ] && return 0; sleep 1; done; return 1; }
t_ports() { [ ! -f "${TENANTS}/$1.json" ] || tr -d ' \n' < "${TENANTS}/$1.json" | grep -o '"ports":\[[^]]*\]' | grep -o '"[0-9][^"]*"' | tr -d '"' || true; }
# The account's expiry in days since 1970 (shadow's 8th field), empty for none.
t_expiry() { getent shadow "$1" 2>/dev/null | cut -d: -f8 || awk -F: -v u="$1" '$1 == u { print $8 }' /etc/shadow; }
# Puts back the expiry t_off kept; an empty one is none.
t_unexpire() {
  [ -f "${TENANTS}/$1.expire.disabled" ] || return 0
  usermod -e "$(cat "${TENANTS}/$1.expire.disabled")" "$1"
  rm -f "${TENANTS}/$1.expire.disabled"
}
# _mvkeys <user> <from suffix> <to suffix>: renames the user's authorized_keys files, as that user (a symlink stays one).
_mvkeys() {
  _h=$(home_of "$1")
  for _k in authorized_keys authorized_keys2; do
    [ ! -e "$_h/.ssh/$_k$2" ] && [ ! -L "$_h/.ssh/$_k$2" ] || runuser -u "$1" -- mv -fT "$_h/.ssh/$_k$2" "$_h/.ssh/$_k$3"
  done
}
t_off() {
  _r=${TRAEFIK_DIR}/dynamic/tenant-$1.yml
  [ ! -f "$_r" ] || mv -f "$_r" "${TENANTS}/$1.route.disabled"
  ! ufw_on || for _p in $(t_ports "$1"); do ufw --force delete allow "$_p" >/dev/null 2>&1 || true; done
  if id "$1" >/dev/null 2>&1; then
    as_user "$1" systemctl --user disable --now docker >/dev/null 2>&1 || true
    loginctl disable-linger "$1" || true
    usermod -L "$1"
    # A locked password does not stop key logins, and sshd may read keys from elsewhere (AuthorizedKeysFile):
    # an expired account logs in no way. The expiry it had is kept for t_on; a second t_off keeps the first one's.
    [ -f "${TENANTS}/$1.expire.disabled" ] || t_expiry "$1" >"${TENANTS}/$1.expire.disabled"
    usermod -e 1 "$1"
    _mvkeys "$1" "" .landfall-disabled
    if crontab -l -u "$1" >"${TENANTS}/$1.crontab.disabled" 2>/dev/null; then crontab -r -u "$1"; else rm -f "${TENANTS}/$1.crontab.disabled"; fi
    loginctl terminate-user "$1" 2>/dev/null || true
    systemctl stop "user@$(id -u "$1").service" 2>/dev/null || true
  fi
  [ ! -f "${TENANTS}/$1.json" ] || sed -i 's/"active": true/"active": false/' "${TENANTS}/$1.json"
}
t_on() {
  usermod -U "$1" 2>/dev/null || true
  t_unexpire "$1"
  _mvkeys "$1" .landfall-disabled ""
  [ ! -s "${TENANTS}/$1.crontab.disabled" ] || crontab -u "$1" "${TENANTS}/$1.crontab.disabled"
  rm -f "${TENANTS}/$1.crontab.disabled"
  loginctl enable-linger "$1"
  user_up "$1"
  as_user "$1" systemctl --user enable --now docker
  [ ! -f "${TENANTS}/$1.route.disabled" ] || mv -f "${TENANTS}/$1.route.disabled" "${TRAEFIK_DIR}/dynamic/tenant-$1.yml"
  ! ufw_on || for _p in $(t_ports "$1"); do ufw allow "$_p" >/dev/null; done
  sed -i 's/"active": false/"active": true/' "${TENANTS}/$1.json"
}
ufw_on() { LC_ALL=C ufw status 2>/dev/null | grep -q '^Status: active'; }
cron_off() {
  grep -qxF "$1" /etc/cron.deny 2>/dev/null || printf '%s\n' "$1" >> /etc/cron.deny
  if crontab -l -u "$1" >"${TENANTS}/$1.crontab.denied" 2>/dev/null; then crontab -r -u "$1"; else rm -f "${TENANTS}/$1.crontab.denied"; fi
}
cron_on() {
  drop_line /etc/cron.deny "$1"
  [ ! -s "${TENANTS}/$1.crontab.denied" ] || crontab -u "$1" "${TENANTS}/$1.crontab.denied"
  rm -f "${TENANTS}/$1.crontab.denied"
}
`;

const offShell = (user: string) => `${FN}\nt_off ${shq(user)}`;
const onShell = (user: string) => `${FN}\nt_on ${shq(user)}`;

const LOCKED = String.raw`
install -d -o root -g root -m 0751 ${TENANTS}
exec 9>>${LOCK}
command -v flock >/dev/null 2>&1 || { log "flock is missing (util-linux)"; exit 1; }
flock -w 60 9 || { log "another lf tenant command is running"; exit 1; }
same() { if [ -f "$1" ]; then [ "$(cat "$1")" = "$2" ]; else [ -z "$2" ]; fi; }
`;
const locked = (body: string) => [PRELUDE, LOGIN_KEEP_SH, FN, LOCKED, body].join("\n");
const job = (body: string, env: Record<string, string>): Job => ({ script: locked(body), env });

// What was read must still be there: two admins must not write over each other.
const UNCHANGED = String.raw`
same ${TENANTS}/"$U".json "$WAS" || { log "tenant $U changed meanwhile; run the command again"; exit 1; }
`;

const COLLISIONS = String.raw`
bt=$(printf '\140')
for d in $DOMAINS; do
  for f in ${TENANTS}/*.json; do
    [ -e "$f" ] || continue
    case "$f" in ${TENANTS}/"$U".json|${TENANTS}/state.json) continue ;; esac
    grep -qF "\"$d\"" "$f" && { log "$d belongs to tenant $(basename "$f" .json)"; exit 1; }
  done
  # A wildcard may cover the admin's hosts: lf passes them as EXCEPT, and the route skips them.
  case "$d" in \*.*) continue ;; esac
  h=$(printf '%s' "$d" | sed 's/[.]/[.]/g')
  [ -d ${APPS} ] && grep -rqsE "$bt$h$bt" ${APPS} && { log "$d is a domain of an app of the admin under ${APPS}"; exit 1; }
done
true
`;

const SERVERWIDE = String.raw`
[ -d /run/systemd/system ] || { log "tenants need systemd"; exit 1; }
[ "$(stat -fc %T /sys/fs/cgroup)" = cgroup2fs ] || { log "tenants need cgroup v2"; exit 1; }
command -v runuser >/dev/null 2>&1 || { log "runuser is missing (util-linux)"; exit 1; }
grep -qs "${MANAGED_MARK}" ${COMPOSE} || { log "the central Traefik is not landfall's own: run lf traefik setup first"; exit 1; }
docker inspect traefik >/dev/null 2>&1 || { log "the central traefik container is not running"; exit 1; }
PM=$(pkg_mgr)
case "$PM" in apt-get|dnf) ;; *) log "tenants need apt or dnf: Docker's rootless extras come from download.docker.com"; exit 1 ;; esac
for p in docker.io moby-engine; do pkg_has "$p" && { log "Docker from distro packages ($p) has no rootless extras; install docker-ce from download.docker.com"; exit 1; }; done
pkg_has docker-ce || { log "tenants need docker-ce from download.docker.com"; exit 1; }
[ "$FIREWALL" != ufw ] || ufw_on || { log "tenants can open their own ports; enable the firewall first (lf firewall enable)"; exit 1; }
# Ubuntu 25.04 and later ship a rootlesskit profile; a second one for the same binary makes AppArmor refuse its exec.
aa_covered() { for f in "$1"/*; do [ -f "$f" ] && [ "$(basename "$f")" != landfall-rootlesskit ] && grep -qs '/usr/bin/rootlesskit' "$f" && return 0; done; return 1; }
APPARMOR=0
[ "$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null || echo 0)" != 1 ] || aa_covered /etc/apparmor.d || APPARMOR=1
host_net() { docker inspect -f '{{.HostConfig.NetworkMode}}' traefik 2>/dev/null | grep -qx host; }

if [ ! -f ${STATE_FILE} ]; then
  log "first tenant: recording the server's state in ${STATE_FILE}"
  ST_ENABLED=$(date -u +%Y-%m-%dT%H:%M:%SZ); ST_ROOT=$(stat -c %a ${ROOT}); ST_MODES=""; UNDO_MODES="chmod $ST_ROOT ${ROOT};"
  for e in ${ROOT}/* ${ROOT}/.[!.]*; do
    [ -e "$e" ] && [ ! -L "$e" ] && [ "$e" != ${TENANTS} ] || continue
    m=$(stat -c %a "$e"); n=$(basename "$e")
    ST_MODES="$ST_MODES$([ -z "$ST_MODES" ] || echo ,)\"$n\": \"$m\""
    UNDO_MODES="$UNDO_MODES chmod $m $(printf %q "$e");"
  done
  # The login page's plugin is in the server's file only: compare and write with it.
  for v in TRAEFIK_BRIDGE TRAEFIK_OPEN TRAEFIK_HOST; do
    t=$(printf '%s' "${"$"}{!v}" | login_keep ${COMPOSE})
    printf -v "$v" '%s\n' "$t"
  done
  host_net && ST_HN=true || ST_HN=false
  if [ "$ST_HN" = false ] && ! printf '%s' "$TRAEFIK_BRIDGE" | cmp -s - ${COMPOSE}; then
    printf '%s' "$TRAEFIK_BRIDGE" | diff -u ${COMPOSE} - >&2 || true
    log "${COMPOSE} is not what lf traefik setup writes from this machine's settings (diff above): run lf traefik setup first"
    exit 1
  fi
  [ -e ${DROPIN} ] && ST_DD=false || ST_DD=true
  [ "$APPARMOR" = 1 ] && [ ! -e ${APPARMOR} ] && ST_AA=true || ST_AA=false
  ST_PKGS=""; ST_UFW=""; ST_SUM=""; ST_DONE=false
  write_state() {
    printf '{\n  "enabled": "%s",\n  "complete": %s,\n  "rootMode": "%s",\n  "modes": {%s},\n  "traefikHostNetwork": %s,\n  "delegateDropIn": %s,\n  "apparmorProfile": %s,\n  "packages": [%s],\n  "ufw": [%s],\n  "composeWritten": "%s"\n}\n' \
      "$ST_ENABLED" "$ST_DONE" "$ST_ROOT" "$ST_MODES" "$ST_HN" "$ST_DD" "$ST_AA" "$ST_PKGS" "$ST_UFW" "$ST_SUM" | _put ${STATE_FILE} 600
  }
  write_state
  record "tenants: recorded the server's state in ${STATE_FILE}" "mv -f ${STATE_FILE} ${STATE_FILE}.off"

  want="slirp4netns docker-ce-rootless-extras"
  if [ "$PM" = apt-get ]; then want="$want uidmap dbus-user-session"; else want="$want shadow-utils"; fi
  missing=""
  for p in $want; do pkg_has "$p" || missing="$missing $p"; done
  if [ -n "$missing" ]; then
    pkg_install $missing
    for p in $missing; do ST_PKGS="$ST_PKGS$([ -z "$ST_PKGS" ] || echo ,)\"$p\""; done
    record "installed$missing for rootless Docker"
    write_state
  fi
  command -v dockerd-rootless-setuptool.sh >/dev/null || { log "dockerd-rootless-setuptool.sh is missing after installing docker-ce-rootless-extras"; exit 1; }

  if [ "$ST_AA" = true ]; then
    printf '%s' ${shq(APPARMOR_PROFILE)} | _put ${APPARMOR} 644
    apparmor_parser -r ${APPARMOR}
    record "AppArmor: rootlesskit may use user namespaces" "apparmor_parser -R ${APPARMOR} 2>/dev/null || true; rm -f ${APPARMOR}"
  fi
  if [ "$ST_DD" = true ]; then
    install -d -m 0755 "$(dirname ${DROPIN})"
    printf '%s' ${shq(DELEGATE)} | _put ${DROPIN} 644
    systemctl daemon-reload
    record "systemd: user managers may limit cpu, memory and tasks" "rm -f ${DROPIN}; rmdir $(dirname ${DROPIN}) 2>/dev/null || true; systemctl daemon-reload"
  fi

  chmod 0751 ${ROOT}
  # The stamp stays readable: tenants read which landfall changed the server.
  for e in ${ROOT}/* ${ROOT}/.[!.]*; do [ -e "$e" ] && [ ! -L "$e" ] && [ "$e" != ${TENANTS} ] && [ "$e" != ${STAMP_FILE} ] && chmod o-rwx "$e" || true; done
  record "other users may enter ${ROOT} but see only tenants/ and landfall.json" "$UNDO_MODES"

  if ufw_on; then
    for r in 80/tcp 443/tcp 443/udp; do
      ufw_add allow "$r"
      [ "$UFW_NEW" = 0 ] || { ST_UFW="$ST_UFW$([ -z "$ST_UFW" ] || echo ,)\"$r\""; write_state; }
    done
  fi

  # Already on the host network as lf traefik setup wrote it: only the tunnel's password is new.
  if [ "$ST_HN" = false ] || printf '%s' "$TRAEFIK_OPEN" | cmp -s - ${COMPOSE}; then
    log "central Traefik: to the host network, a password on its dashboard tunnel (a short outage)"
    ${TUNNEL_AUTH_SH}
    cp -p ${COMPOSE} ${COMPOSE_BEFORE}
    [ ! -f ${TRAEFIK_DIR}/.landfall.sha256 ] || cp -p ${TRAEFIK_DIR}/.landfall.sha256 ${COMPOSE_BEFORE}.sha256
    undo="$(saved ${COMPOSE}); $(saved ${TRAEFIK_DIR}/.landfall.sha256); traefik_up --force-recreate"
    printf '%s' "$TRAEFIK_HOST" | _put ${COMPOSE} keep
    [ ! -f ${TRAEFIK_DIR}/.landfall.sha256 ] || (cd ${TRAEFIK_DIR} && sha256sum docker-compose.yml > .landfall.sha256)
    traefik_up --force-recreate
    record "central Traefik on the host network, its dashboard tunnel behind a password" "$undo"
    ST_SUM=$(sha256sum ${COMPOSE} | cut -d' ' -f1)
  elif ! ${TUNNEL_LOCKED}; then
    log "${COMPOSE} is not what lf traefik setup writes from this machine's settings: tenants reach its dashboard tunnel until lf traefik setup puts a password on it"
  fi
  ST_DONE=true
  write_state
elif ! grep -q '"complete": true' ${STATE_FILE}; then
  log "the first lf tenant add stopped halfway; lf tenant off rolls back what it changed, then add again"
  exit 1
fi
`;

const ADD = String.raw`
TJSON=${TENANTS}/"$U".json; TROOT=${TENANTS}/"$U"
if id "$U" >/dev/null 2>&1; then
  [ -d "$TROOT" ] || { log "user $U exists and is not a tenant; pick another name"; exit 1; }
  id -nG "$U" | tr ' ' '\n' | grep -qx docker && { log "$U is in the docker group, which is root; take it out first"; exit 1; }
fi
[ ! -f "$TJSON" ] || { log "$U is a tenant already"; exit 1; }
for f in ${TENANTS}/*.json; do
  [ -e "$f" ] && [ "$f" != ${STATE_FILE} ] || continue
  grep -q "\"port\": $PORT," "$f" && { log "port $PORT belongs to tenant $(basename "$f" .json)"; exit 1; }
done
[ -z "$(ss -ltnH "sport = :$PORT")" ] || { log "port $PORT is in use"; exit 1; }
${COLLISIONS}
${SERVERWIDE}

if ! id "$U" >/dev/null 2>&1; then
  useradd -m -U -s /bin/bash "$U"
  user_nopw "$U"
fi
install -d -o "$U" -g "$U" -m 0700 "$TROOT"
record "added tenant $U" "$OFF"
UID_=$(id -u "$U"); H=$(home_of "$U")
chmod 0700 "$H"
next_sub() { awk -F: 'BEGIN { m = 100000 } NF == 3 && $2 + $3 > m { m = $2 + $3 } END { print m }' "$1"; }
grep -q "^$U:" /etc/subuid || { s=$(next_sub /etc/subuid); usermod --add-subuids "$s-$((s + 65535))" "$U"; }
grep -q "^$U:" /etc/subgid || { s=$(next_sub /etc/subgid); usermod --add-subgids "$s-$((s + 65535))" "$U"; }
runuser -u "$U" -- sh -c 'umask 077; mkdir -p "$1/.ssh"; grep -qxF "$2" "$1/.ssh/authorized_keys" 2>/dev/null || printf "%s\n" "$2" >> "$1/.ssh/authorized_keys"' sh "$H" "$KEY"
for d in docker apps traefik traefik/letsencrypt traefik/dynamic; do install -d -o "$U" -g "$U" -m 0700 "$TROOT/$d"; done
loginctl enable-linger "$U"
user_up "$U"
runuser -u "$U" -- sh -c 'umask 077; c=$1/.config; mkdir -p "$c/docker" "$c/systemd/user/docker.service.d"
${USER_PUT}
printf "{\n  \"data-root\": \"%s/docker\",\n  \"ip\": \"127.0.0.1\"\n}\n" "$2" | put "$c/docker/daemon.json"
printf "%s" "$3" | put "$c/systemd/user/docker.service.d/landfall.conf"' sh "$H" "$TROOT" ${shq(ROOTLESS_DROPIN)}
[ -f "$H/.config/systemd/user/docker.service" ] || as_user "$U" dockerd-rootless-setuptool.sh install >&2
as_user "$U" docker context use rootless >/dev/null
as_user "$U" systemctl --user daemon-reload
as_user "$U" systemctl --user enable docker >/dev/null 2>&1
as_user "$U" systemctl --user restart docker
for _ in $(seq 60); do as_user "$U" docker info >/dev/null 2>&1 && break; sleep 1; done
as_user "$U" docker info >/dev/null 2>&1 || { log "the rootless Docker of $U does not answer"; exit 1; }

log "measuring the address the tenant's containers see"
as_user "$U" docker rm -f lf-probe >/dev/null 2>&1 || true
as_user "$U" docker run -d --name lf-probe -p "127.0.0.1:$PORT:80" traefik/whoami >/dev/null
addr=""
for _ in $(seq 30); do addr=$(curl -fsS "http://127.0.0.1:$PORT/" 2>/dev/null | awk '/^RemoteAddr:/ {print $2}') && [ -n "$addr" ] && break; sleep 1; done
as_user "$U" docker rm -f lf-probe >/dev/null
TRUSTED=$(printf %s "$addr" | sed 's/:[0-9]*$//; s/^\[//; s/\]$//')
[ -n "$TRUSTED" ] || { log "could not measure the address the tenant's containers see"; exit 1; }
as_user "$U" docker network inspect ${NETWORK} >/dev/null 2>&1 || as_user "$U" docker network create ${NETWORK} >/dev/null

printf %s "$JSON" | sed "s/@UID@/$UID_/; s/@TRUSTED@/$TRUSTED/" | _put "$TJSON" 640
chgrp "$U" "$TJSON"
printf %s "$ROUTE" | _put ${TRAEFIK_DIR}/dynamic/tenant-"$U".yml 644
[ -z "$LIMITS" ] || systemctl set-property "user-$UID_.slice" $LIMITS
log "tenant $U: 127.0.0.1:$PORT, containers see $TRUSTED"
`;

export interface AddTenant {
  user: string;
  key: string;
  domains: string[];
  /** The admin's hosts under its wildcards (sharedHosts): its route skips them. */
  except?: string[];
  port: number;
  limits: Limits;
  /** "ufw", or the provider firewall in front of the server. */
  firewall: string;
  /**
   * The central Traefik's compose file (centralCompose) on its own network, on the host's, and on the host's with a
   * password on the dashboard tunnel, plus that password (newTunnelAuth). Only the first tenant needs them.
   */
  traefik?: { bridge: string; open: string; host: string; auth: { TUNNEL_PW: string; TUNNEL_AUTH: string } };
}

const limitProps = (l: Limits) =>
  [l.memory && `MemoryMax=${l.memory}`, l.cpu && `CPUQuota=${l.cpu}`, l.tasks && `TasksMax=${l.tasks}`].filter(Boolean).join(" ");

export function addScript(t: AddTenant) {
  checkLimits(t.limits);
  const file: TenantFile = {
    user: t.user,
    uid: 0,
    port: t.port,
    domains: t.domains,
    ...(t.except?.length ? { except: t.except } : {}),
    active: true,
    trustedIP: "@TRUSTED@",
    created: new Date().toISOString(),
    ...(Object.keys(t.limits).length ? { limits: t.limits } : {}),
  };
  return job(ADD, {
    U: t.user,
    KEY: t.key,
    PORT: String(t.port),
    DOMAINS: t.domains.join(" "),
    JSON: tenantJson(file).replace('"uid": 0', '"uid": @UID@'),
    ROUTE: routeYaml(t.user, t.port, t.domains, t.except),
    LIMITS: limitProps(t.limits),
    FIREWALL: t.firewall,
    OFF: offShell(t.user),
    TRAEFIK_BRIDGE: t.traefik?.bridge ?? "",
    TRAEFIK_HOST: t.traefik?.host ?? "",
    TRAEFIK_OPEN: t.traefik?.open ?? "",
    TUNNEL_PW: t.traefik?.auth.TUNNEL_PW ?? "",
    TUNNEL_AUTH: t.traefik?.auth.TUNNEL_AUTH ?? "",
  });
}

const DOMAINS_SET = String.raw`
${UNCHANGED}
${COLLISIONS}
R=${TRAEFIK_DIR}/dynamic/tenant-"$U".yml
[ -f "$R" ] || R=${TENANTS}/"$U".route.disabled
undo="$(saved ${TENANTS}/"$U".json); $(saved "$R")"
printf %s "$JSON" | _put ${TENANTS}/"$U".json 640
chgrp "$U" ${TENANTS}/"$U".json
printf %s "$ROUTE" | _put "$R" 644
record "tenant $U: domains $SUMMARY" "$undo"
`;

/** New domains for a tenant; `except`: the admin's hosts under its wildcards (sharedHosts). */
export const domainsScript = (t: TenantFile, was: string, domains: string[], except: string[] = []) =>
  job(DOMAINS_SET, {
    U: t.user,
    WAS: was,
    DOMAINS: domains.join(" "),
    SUMMARY: domains.join(" ") + (except.length ? ` except ${except.join(" ")}` : ""),
    JSON: tenantJson({ ...t, domains, except: except.length ? except : undefined }),
    ROUTE: routeYaml(t.user, t.port, domains, except),
  });

const LIMITS_SET = String.raw`
${UNCHANGED}
# Each word quoted: the undo shell is eval'd as root later.
undo="$(saved ${TENANTS}/"$U".json); systemctl set-property user-$(id -u "$U").slice$(printf ' %q' $BEFORE)"
systemctl set-property "user-$(id -u "$U").slice" $LIMITS
printf %s "$JSON" | _put ${TENANTS}/"$U".json 640
chgrp "$U" ${TENANTS}/"$U".json
record "tenant $U: limits $LIMITS" "$undo"
`;

/** Limits without the ones set to none. */
export const cleanLimits = (l: Limits): Limits => Object.fromEntries(Object.entries(l).filter(([, v]) => v && v !== "none"));

/** Unset limits go back to none: systemd's own values for no limit. */
export function limitsScript(t: TenantFile, was: string, limits: Limits) {
  const full = (l: Limits = {}) => `MemoryMax=${l.memory ?? "infinity"} CPUQuota=${l.cpu ?? ""} TasksMax=${l.tasks ?? "infinity"}`;
  checkLimits({ ...t.limits, ...limits });
  const next = cleanLimits({ ...t.limits, ...limits });
  return job(LIMITS_SET, {
    U: t.user,
    WAS: was,
    LIMITS: full(next),
    BEFORE: full(t.limits),
    JSON: tenantJson({ ...t, limits: Object.keys(next).length ? next : undefined }),
  });
}

const RIGHTS_SET = String.raw`
${UNCHANGED}
case "$CRON" in
  off) cron_off "$U"; record "tenant $U: no cron jobs" "$FN_SH
cron_on $(printf %q "$U")" ;;
  on) cron_on "$U"; record "tenant $U: cron jobs allowed" "$FN_SH
cron_off $(printf %q "$U")" ;;
esac
for p in $OPEN; do
  ufw_on || continue
  ! ufw show added 2>/dev/null | grep -qx "ufw allow $p" || { log "ufw allows $p already; lf firewall shows the rule"; exit 1; }
  ufw_add allow "$p"
done
for p in $CLOSE; do
  ufw_on || continue
  ufw --force delete allow "$p" >/dev/null || log "ufw had no rule allow $p"
  record "ufw delete allow $p" "ufw allow $p >/dev/null"
done
undo=$(saved ${TENANTS}/"$U".json)
printf %s "$JSON" | _put ${TENANTS}/"$U".json 640
chgrp "$U" ${TENANTS}/"$U".json
record "tenant $U: rights $SUMMARY" "$undo"
`;

export function rightsScript(t: TenantFile, was: string, next: Rights) {
  const before = new Set(t.rights?.ports ?? []);
  const after = new Set(next.ports ?? []);
  const cron = (t.rights?.cron !== false) === (next.cron !== false) ? "" : next.cron === false ? "off" : "on";
  const rights = cleanRights(next);
  return job(RIGHTS_SET, {
    U: t.user,
    WAS: was,
    FN_SH: FN,
    CRON: cron,
    OPEN: [...after].filter((p) => !before.has(p)).join(" "),
    CLOSE: [...before].filter((p) => !after.has(p)).join(" "),
    SUMMARY: rightsText(rights),
    JSON: tenantJson({ ...t, rights }),
  });
}

const STOP = String.raw`
as_user "$U" systemctl --user stop docker docker.socket 2>/dev/null || as_user "$U" systemctl --user stop docker
record "stopped the Docker of tenant $U" "$FN_SH
user_up $(printf %q "$U"); as_user $(printf %q "$U") systemctl --user start docker"
`;
const START = String.raw`
user_up "$U"
as_user "$U" systemctl --user start docker
record "started the Docker of tenant $U" "$FN_SH
as_user $(printf %q "$U") systemctl --user stop docker"
`;

export const stopScript = (user: string) => job(STOP, { U: user, FN_SH: FN });
export const startScript = (user: string) => job(START, { U: user, FN_SH: FN });

const OFF_ONE = String.raw`
${UNCHANGED}
t_off "$U"
record "deactivated tenant $U; its data stays under ${TENANTS}/$U" "$ON"
`;
const ON_ONE = String.raw`
${UNCHANGED}
id "$U" >/dev/null 2>&1 || { log "the user $U is gone; only lf tenant rm $U --purge cleans up"; exit 1; }
t_on "$U"
record "restored tenant $U" "$OFF"
`;

export const deactivateScript = (user: string, was: string) => job(OFF_ONE, { U: user, WAS: was, ON: onShell(user) });
export const restoreScript = (user: string, was: string) => job(ON_ONE, { U: user, WAS: was, OFF: offShell(user) });

// t_purge <user>: the tenant's user, its Docker, data and every file landfall wrote for it. Callers reload systemd after.
const T_PURGE = String.raw`
t_purge() {
  if id "$1" >/dev/null 2>&1; then
    _uid=$(id -u "$1")
    # A deactivated tenant's account is expired, and systemd starts no user manager for it.
    t_unexpire "$1"
    if [ -f "$(home_of "$1")/.config/systemd/user/docker.service" ] && user_up "$1"; then
      as_user "$1" dockerd-rootless-setuptool.sh uninstall -f >&2 || log "the rootless Docker of $1 did not uninstall cleanly"
    fi
    t_off "$1"
    pkill -KILL -u "$1" 2>/dev/null || true
    rm -rf "/etc/systemd/system.control/user-$_uid.slice.d"
    user_del "$1"
    sed -i "/^$1:/d" /etc/subuid /etc/subgid
  else
    t_off "$1"
  fi
  [ ! -f /etc/cron.deny ] || drop_line /etc/cron.deny "$1"
  rm -rf ${TENANTS}/"$1" ${TENANTS}/"$1".json ${TENANTS}/"$1".route.disabled ${TENANTS}/"$1".crontab.disabled ${TENANTS}/"$1".crontab.denied ${TENANTS}/"$1".expire.disabled ${TRAEFIK_DIR}/dynamic/tenant-"$1".yml
}
`;

const PURGE = String.raw`
${UNCHANGED}
${T_PURGE}
t_purge "$U"
systemctl daemon-reload
record "deleted tenant $U, its user and all its data"
`;
export const purgeScript = (user: string, was: string) => job(PURGE, { U: user, WAS: was });

// $PKGS the first tenant installed: removed only when nothing else needs them.
const RM_PKGS = String.raw`
pkgs=""
for p in $PKGS; do pkg_has "$p" && pkgs="$pkgs $p"; done
if [ -n "$pkgs" ] && [ "$RM_PACKAGES" != 1 ]; then
  log "kept the packages$pkgs (--remove-packages removes them)"
elif [ -n "$pkgs" ]; then
  case "$(pkg_mgr)" in
    apt-get) n=$(apt-get remove -s $pkgs 2>/dev/null | grep -c '^Remv' || true)
      if [ "$n" = "$(echo $pkgs | wc -w)" ]; then DEBIAN_FRONTEND=noninteractive apt-get remove -y -q $pkgs >&2; record "removed the packages$pkgs"
      else log "kept the packages$pkgs: other packages need them"; fi ;;
    dnf) if rpm -e --test $pkgs >/dev/null 2>&1; then dnf remove -y $pkgs >&2; record "removed the packages$pkgs"
      else log "kept the packages$pkgs: other packages need them"; fi ;;
    *) log "kept the packages$pkgs: remove them by hand" ;;
  esac
fi
`;

const OFF_ALL = String.raw`
[ -f ${STATE_FILE} ] || { log "tenants are off already"; exit 1; }
same ${STATE_FILE} "$WAS" || { log "${STATE_FILE} changed meanwhile; run the command again"; exit 1; }
for f in ${TENANTS}/*.json; do
  [ -e "$f" ] && [ "$f" != ${STATE_FILE} ] || continue
  u=$(basename "$f" .json)
  grep -q '"active": true' "$f" || continue
  [ "$RM_TENANTS" = 1 ] || { log "tenant $u is active: lf tenant rm $u first, or pass --rm-tenants"; exit 1; }
  t_off "$u"
  record "deactivated tenant $u; its data stays under ${TENANTS}/$u" "$FN_SH
t_on $(printf %q "$u")"
done
for r in $UFW; do
  ufw --force delete allow "$r" >/dev/null || log "could not delete the ufw rule allow $r"
  record "ufw delete allow $r" "ufw allow $r >/dev/null"
done
if [ -f ${COMPOSE_BEFORE} ]; then
  [ "$(sha256sum ${COMPOSE} | cut -d' ' -f1)" = "$SUM" ] || log "${COMPOSE} changed since the first tenant; it goes back all the same"
  undo="$(saved ${COMPOSE}); $(saved ${TRAEFIK_DIR}/.landfall.sha256); $(saved ${COMPOSE_BEFORE}); $(saved ${COMPOSE_BEFORE}.sha256); traefik_up --force-recreate"
  new=$(login_keep ${COMPOSE} <${COMPOSE_BEFORE})
  cp -p ${COMPOSE_BEFORE} ${COMPOSE}
  [ ! -f ${COMPOSE_BEFORE}.sha256 ] || cp -p ${COMPOSE_BEFORE}.sha256 ${TRAEFIK_DIR}/.landfall.sha256
  # A login page loaded since then stays.
  (cd ${TRAEFIK_DIR} && sha256sum -c --status .landfall.sha256 2>/dev/null) && own=1 || own=""
  printf '%s\n' "$new" | _put ${COMPOSE} keep
  [ -z "$own" ] || (cd ${TRAEFIK_DIR} && sha256sum docker-compose.yml > .landfall.sha256)
  traefik_up --force-recreate
  rm -f ${COMPOSE_BEFORE} ${COMPOSE_BEFORE}.sha256
  record "central Traefik back as before the first tenant" "$undo"
fi
# The tunnel's password goes with the tenants, unless the compose file still asks for it.
if ! ${TUNNEL_LOCKED} && { [ -e ${TUNNEL_PASSWORD} ] || [ -e ${TUNNEL_AUTH_FILE} ]; }; then
  undo="$(saved ${TUNNEL_PASSWORD}); $(saved ${TUNNEL_AUTH_FILE})"
  rm -f ${TUNNEL_PASSWORD} ${TUNNEL_AUTH_FILE}
  record "removed the password of traefik's dashboard tunnel" "$undo"
fi
undo="chmod 0751 ${ROOT};"
printf '%s\n' "$MODES" | while read -r m n; do [ -z "$n" ] || [ ! -e ${ROOT}/"$n" ] || chmod "$m" ${ROOT}/"$n"; done
chmod "$ROOT_MODE" ${ROOT}
for e in ${ROOT}/* ${ROOT}/.[!.]*; do [ -e "$e" ] && [ ! -L "$e" ] && [ "$e" != ${TENANTS} ] && [ "$e" != ${STAMP_FILE} ] && undo="$undo chmod o-rwx $(printf %q "$e");" || true; done
record "modes under ${ROOT} back as before the first tenant" "$undo"
if [ "$AA" = true ] && [ -f ${APPARMOR} ]; then
  undo="$(saved ${APPARMOR}) && apparmor_parser -r ${APPARMOR}"
  apparmor_parser -R ${APPARMOR} 2>/dev/null || true
  rm -f ${APPARMOR}
  record "removed the AppArmor profile for rootlesskit" "$undo"
fi
if [ "$DD" = true ] && [ -f ${DROPIN} ]; then
  undo="$(saved ${DROPIN}) && systemctl daemon-reload"
  rm -f ${DROPIN}
  rmdir "$(dirname ${DROPIN})" 2>/dev/null || true
  systemctl daemon-reload
  record "removed the systemd delegation for user managers" "$undo"
fi
${RM_PKGS}
mv -f ${STATE_FILE} ${STATE_FILE}.off
record "tenants off" "mv -f ${STATE_FILE}.off ${STATE_FILE}"
`;

// After a plain off: every tenant, the packages and the tenants folder. Nothing of it can be undone.
const PURGE_ALL = String.raw`
[ ! -f ${STATE_FILE} ] || { log "tenants were turned on meanwhile; run the command again"; exit 1; }
${T_PURGE}
for f in ${TENANTS}/*.json; do
  [ -e "$f" ] || continue
  u=$(basename "$f" .json)
  t_purge "$u"
  record "deleted tenant $u, its user and all its data"
done
systemctl daemon-reload
${RM_PKGS}
rm -f ${TRAEFIK_DIR}/dynamic/tenant-*.yml
# The folder may be a mount point: empty it, then try to remove it.
rm -rf ${TENANTS}/* ${TENANTS}/.[!.]*
rmdir ${TENANTS} 2>/dev/null || true
record "deleted ${TENANTS}"
`;

export function offScript(st: TenantsState, was: string, o: { rmTenants?: boolean; removePackages?: boolean } = {}) {
  return job(OFF_ALL, {
    WAS: was,
    FN_SH: FN,
    RM_TENANTS: o.rmTenants ? "1" : "0",
    RM_PACKAGES: o.removePackages ? "1" : "0",
    // Servers that had their first tenant before kept "allow 80/tcp".
    UFW: st.ufw.map((r) => r.replace(/^allow /, "")).join(" "),
    SUM: st.composeWritten ?? "",
    MODES: Object.entries(st.modes ?? {})
      .map(([n, m]) => `${m} ${n}`)
      .join("\n"),
    ROOT_MODE: st.rootMode,
    AA: String(st.apparmorProfile),
    DD: String(st.delegateDropIn),
    PKGS: st.packages.join(" "),
  });
}

/** lf tenant off --purge, after the plain off: packages from state.json.off. */
export const purgeAllScript = (packages: string[]) => job(PURGE_ALL, { RM_PACKAGES: "1", PKGS: packages.join(" ") });
