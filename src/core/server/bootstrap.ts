// The scripts that set a server up: bootstrap, the read-only probe before it, sshd hardening, the compose plugin.
import {
  ROOT,
  APPS,
  OLD_APPS,
  TENANTS_STATE,
  TRAEFIK_DIR,
  NETWORK,
  PROXY_FILE,
  OWN_TRAEFIK,
  JOURNAL,
  STAMP_FILE,
  SSHD_CONF,
  SSHD_ALLOW_CONF,
  OS_RELEASE,
  CLOUD,
  KV,
} from "../ssh/templates";

/** Keys-only sshd (root keeps key login unless it was off), journaled; also run by lf harden. Needs PRELUDE. */
export const HARDEN_SSH = String.raw`
harden_ssh() {
log "hardening sshd (keys only)"
# Keys only with key login off (PubkeyAuthentication no, maybe in an Include file) locks everyone out.
if [ "$(sshd_opt pubkeyauthentication)" = no ]; then
  log "warning: sshd refuses keys (PubkeyAuthentication no, check: sudo sshd -T); leaving password login on"
  return 0
fi
# Never loosen an admin's stricter root login setting.
root_login=prohibit-password
if [ "$(sshd_opt permitrootlogin)" = no ]; then root_login=no; fi
# The exceptions first: a client allowed a password never sees a moment of keys only.
[ -z "${"${ALLOW_CONF:-}"}" ] || allow_passwords
# 00- so it wins over cloud-init's 50-cloud-init.conf: sshd keeps the first value it reads.
# A failed sshd -t leaves the old config: carry on to the warning below.
sshd_dropin ${SSHD_CONF} "hardened sshd (keys only, root login $root_login)" \
  'PasswordAuthentication no' 'KbdInteractiveAuthentication no' "PermitRootLogin $root_login" || true
pw=$(sshd_passwords)
[ -z "$pw" ] || [ "$pw" = no ] || log "warning: sshd still accepts passwords; a Match block or another file in /etc/ssh overrides ${SSHD_CONF} (check: sudo sshd -T)"
[ -z "${"${ALLOW_CONF:-}"}" ] || allow_verify
}
# What sshd applies to a connection: sshd_for <user> <addr> [keyword]. A made-up client shows the settings for everyone else.
sshd_for() { S sshd -T -C "user=$1,host=$2,addr=$2" 2>/dev/null | awk -v k="${"${3:-}"}" 'k == "" || ($1 == k && !f) {print; f = (k != "")}'; }
# Password login for the clients in $ALLOW_CONF (Match blocks), keys only for everyone else. Kept only if sshd takes
# it and nobody else's settings change (an OpenSSH before 8.0 lets a Match block in an Include file leak).
allow_passwords() {
  local file=${SSHD_ALLOW_CONF} back before ok=1
  [ "$($SUDO cat "$file" 2>/dev/null || true)" != "$ALLOW_CONF" ] || return 0
  before=$(sshd_for lf-check 192.0.2.1)
  back=$(saved "$file")
  $SUDO install -d /etc/ssh/sshd_config.d
  printf '%s\n' "$ALLOW_CONF" | _put "$file" keep
  if ! $SUDO sshd -t; then ok=0
  elif [ "$(sshd_for lf-check 192.0.2.1)" != "$before" ]; then
    log "the Match blocks would change sshd's settings for other logins too (an OpenSSH before 8.0?)"; ok=0
  fi
  if [ $ok = 0 ]; then
    eval "$back"
    log "left ${SSHD_ALLOW_CONF} as it was; ssh hardening stopped before passwords went off"
    exit 1
  fi
  sshd_reload
  record "sshd: passwords only for $(allow_who)" "$back; sshd_reload"
}
allow_who() { printf '%s\n' "$ALLOW_CHECK" | awk 'NF {printf "%s%s@%s", n++ ? ", " : "", $1, $2}'; }
# Each allowed client really gets a password once keys only is on (an earlier Match block for it would win).
allow_verify() {
  local u a bad=""
  while read -r u a; do
    [ -z "$u" ] || [ "$(sshd_for "$u" "$a" passwordauthentication)" = "passwordauthentication yes" ] || bad="$bad $u@$a"
  done <<ALLOW
$ALLOW_CHECK
ALLOW
  [ -z "$bad" ] || { log "sshd refuses passwords for$bad: an earlier Match block wins (check: sudo sshd -T -C user=<user>,host=<addr>,addr=<addr>; lf undo turns passwords back on)"; exit 1; }
}
harden_ssh
`;

/** Where setup puts the official compose plugin when the distro has none (or only v1). */
export const COMPOSE_PLUGIN = "/usr/local/lib/docker/cli-plugins/docker-compose";

/** Downloads the newest compose plugin to COMPOSE_PLUGIN, keeping the old one for undo. Needs PRELUDE. */
export const COMPOSE_INSTALL = String.raw`
compose_install() {
  arch=$(uname -m); case "$arch" in armv7l) arch=armv7 ;; armv6l) arch=armv6 ;; esac
  f=${COMPOSE_PLUGIN}
  command -v sha256sum >/dev/null || command -v shasum >/dev/null || { log "neither sha256sum nor shasum is installed: cannot check the docker compose download"; return 1; }
  # The tag first, so the binary and its checksum come from the same release.
  rel=https://github.com/docker/compose/releases
  tag=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "$rel/latest") || return 1
  tag=$(basename "$tag")
  case "$tag" in v[0-9]*) ;; *) log "could not tell the latest docker compose release ($tag)"; return 1 ;; esac
  url="$rel/download/$tag/docker-compose-linux-$arch"
  want=$(curl -fsSL "$url.sha256" | awk '{ print $1 }') || return 1
  $SUDO mkdir -p "$(dirname $f)" || return 1
  $SUDO curl -fsSL -o $f.new "$url" || { $SUDO rm -f $f.new; return 1; }
  have=$({ sha256sum $f.new 2>/dev/null || shasum -a 256 $f.new; } | awk '{ print $1 }')
  if [ -z "$want" ] || [ "$have" != "$want" ]; then
    $SUDO rm -f $f.new
    log "docker compose $tag: the download does not match its published sha256 (want $want, got $have)"
    return 1
  fi
  $SUDO chmod 755 $f.new
  # A dot name: docker reads every docker-* file there as a plugin, and lists the backup as a broken one.
  b="$(dirname $f)/.docker-compose.landfall-$LANDFALL_RUN"
  if [ -f $f ]; then $SUDO mv $f "$b"; undo="\$SUDO mv $b $f"; else undo="\$SUDO rm -f $f"; fi
  $SUDO mv $f.new $f
  # Each is a whole compose binary: only the newest 2 stay (older landfall named them docker-compose.landfall-*).
  ls -1At "$(dirname $f)" | grep -E '^\.?docker-compose\.landfall-' | tail -n +3 | while IFS= read -r old; do $SUDO rm -f "$(dirname $f)/$old"; done || true
  record "installed docker compose $(docker compose version --short 2>/dev/null) to $f" "$undo"
}
`;

/** /opt/landfall/README: how to run everything here without landfall. Rewritten by every setup. */
const SERVER_README = `This server is run by landfall (https://www.npmjs.com/package/landfall).
Everything here works without it: it is plain Docker Compose.

${TRAEFIK_DIR}/          Traefik: docker-compose.yml, letsencrypt/ (certificates), dynamic/ (file provider)
${APPS}/<app>/        one Compose project per app
  .env                    the app's environment (lf env), mode 600
  app.json               landfall's notes: domains, releases
  current -> releases/<id>   the live release
  releases/<id>/compose.yaml           the app's compose file as deployed, with its project name and built images
  releases/<id>/compose.override.yaml  landfall's: Traefik labels, proxy network, project name
${JOURNAL}           every change landfall made, with the shell that undoes it
${STAMP_FILE}        the newest landfall that changed this server, and the upgrades applied (lf server upgrade)

Run an app by hand:
  cd ${APPS}/<app>/current && docker compose ps     (logs, restart, up -d, down …)
Roll back by hand:
  cd ${APPS}/<app> && ln -sfn releases/<id> current && cd -P current && docker compose up -d

Named volumes (databases, uploads) belong to the project, not the release: they survive
deploys and rollbacks. "lf apps rm" keeps them; "lf apps rm --volumes" deletes them.

Groups: an app can run on several servers ("servers" in the project's .landfall.json). Each
server has its own copy of everything above; app.json's "group" names the servers and those
that left. The first one is the primary: hooks that run once run there, the others are compared
with it. A change made here by hand (another release, docker compose up --scale) makes this
server differ from the others: "lf apps info" shows it as drift, "lf sync" brings it back.
`;

/**
 * Idempotent bootstrap: Docker, deploy user with our key, firewall, SSH hardening.
 * Env: PUBKEY DEPLOY_USER SSH_PORT HARDEN FIREWALL
 */
export const BOOTSTRAP = String.raw`
# A fresh server (no apps dir yet) needs no migration: its first journaled change stamps the latest level.
# ${OLD_APPS} is where landfall before 1.0 kept apps: that server is not fresh, migration 1 moves them.
new_apps=$([ -d ${APPS} ] || [ -d ${OLD_APPS} ] || echo 1)
[ -z "$new_apps" ] || _stamp_fresh=$LANDFALL_MIGRATION
${COMPOSE_INSTALL}
if ! can_root; then
  echo "setup needs root or sudo for $(id -un) (try: lf setup <name> --user root, or -K for the sudo password)" >&2
  exit 1
fi
# ufw only where setup turns it on: behind a provider's firewall, or with --no-firewall, it would sit there unused.
# fail2ban only where ssh passwords stay on: with keys only there is nothing to guess (lf harden fail2ban adds it).
# PACKAGES=0 (setup --minimal): none of them.
keys_only=0; if [ "$HARDEN" = 1 ] || [ "$(sshd_passwords)" = no ]; then keys_only=1; fi
missing=""; for p in $([ "$PACKAGES" != 1 ] || base_pkgs); do
  if [ "$p" = ufw ] && [ "$FIREWALL" != 1 ]; then continue; fi
  if [ "$p" = fail2ban ] && [ "$keys_only" = 1 ]; then continue; fi
  pkg_has "$p" || missing="$missing $p"
done
if [ -n "$missing" ]; then
  log "installing base packages:$missing"
  pkg_install $missing
  case " $missing " in *" fail2ban "*)
    f2b_start >/dev/null 2>&1 || log "could not start fail2ban (systemctl status fail2ban)" ;;
  esac
  record "installed packages$missing"
fi

if ! command -v docker >/dev/null 2>&1; then
  log "installing docker"
  os_id=$(. /etc/os-release 2>/dev/null; echo "$ID")
  case "$(pkg_mgr):$os_id" in
    apk:*) pkg_install docker && $SUDO rc-update add docker default >/dev/null 2>&1; $SUDO service docker start >/dev/null 2>&1 || true ;;
    # get.docker.com knows centos/rhel/fedora, not their rebuilds: those take Docker's centos repo.
    dnf:rocky|dnf:almalinux|dnf:ol|dnf:centos) $SUDO dnf -y -q install dnf-plugins-core >/dev/null \
      && $SUDO dnf config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo >/dev/null \
      && $SUDO dnf -y install docker-ce docker-ce-cli containerd.io docker-compose-plugin >&2 ;;
    # Docker publishes no checksum for this script: trust rests on TLS to get.docker.com. The packages it
    # installs come from Docker's repo and are checked against its GPG key by the package manager.
    *) curl -fsSL https://get.docker.com | $SUDO sh >&2 ;;
  esac
  # Docker's script installs with apt-get itself and leaves its .debs in the cache.
  [ "$(pkg_mgr)" != apt-get ] || $SUDO apt-get clean || true
  record "installed docker"
fi
$SUDO systemctl enable --now docker >/dev/null 2>&1 || $SUDO service docker start >/dev/null 2>&1 || true
$SUDO docker info >/dev/null 2>&1 || log "docker is installed but not running: what follows needs it (systemctl status docker)"
# Distro docker packages (docker.io, moby) often lack compose 2.24+ or ship older: Docker's own repo has the newest plugin, everyone else gets the release binary.
if ! compose_ok "$(compose_v)"; then
  log "installing the newest docker compose"
  if pkg_has docker-ce && pkg_install docker-compose-plugin; then record "installed docker-compose-plugin"
  else compose_install || log "could not install docker compose; install it, then re-run setup"; fi
fi

if [ -n "$DEPLOY_USER" ]; then
  if ! id "$DEPLOY_USER" >/dev/null 2>&1; then
    log "creating user $DEPLOY_USER"
    $SUDO useradd -m -s /bin/bash "$DEPLOY_USER"
    user_nopw "$DEPLOY_USER"
    record "created user $DEPLOY_USER" "user_del $DEPLOY_USER"
  fi
  case " $(id -nG "$DEPLOY_USER") " in
    *" docker "*) ;;
    *) $SUDO usermod -aG docker "$DEPLOY_USER"
       record "added $DEPLOY_USER to group docker" "case \" \$(id -nG $DEPLOY_USER 2>/dev/null) \" in *' docker '*) \$SUDO gpasswd -d $DEPLOY_USER docker >/dev/null 2>&1 || \$SUDO delgroup $DEPLOY_USER docker ;; esac" ;;
  esac
  # Written as $DEPLOY_USER, not root: a symlink in a home the user controls cannot point root at another file.
  key_add "$DEPLOY_USER" "$PUBKEY"
  [ "$KEY_NEW" = 0 ] || record "authorized landfall's key for $DEPLOY_USER" "key_drop $(printf %q "$DEPLOY_USER") $(printf %q "$PUBKEY")"
  OWNER="$DEPLOY_USER"
else
  OWNER="$(id -un)"
fi

log "preparing ${ROOT}"
new_traefik=$([ -d ${TRAEFIK_DIR} ] || echo 1)
$SUDO install -d -o "$OWNER" -g "$OWNER" ${ROOT} ${APPS} ${TRAEFIK_DIR}
$SUDO chown "$OWNER:$OWNER" ${JOURNAL} 2>/dev/null || true
_put ${ROOT}/README <<'LANDFALL_README'
${SERVER_README}LANDFALL_README
# install -d set 0755 on the dirs: with tenants on, close them again.
$SUDO bash -c "$(declare -f tenants_private); tenants_private" || true
# ${ROOT} itself stays: it holds the journal. Each dir is only removed if setup created it.
[ -z "$new_apps" ] || record "created ${APPS}" "_as ${ROOT} rmdir ${APPS}"
[ -z "$new_traefik" ] || record "created ${TRAEFIK_DIR}" "_as ${ROOT} rm -rf ${TRAEFIK_DIR}"

DOCKER="$SUDO docker" ensure_network ${NETWORK}

if [ "$FIREWALL" = 1 ] && command -v ufw >/dev/null 2>&1; then
  log "configuring firewall (ssh $SSH_PORT, 80, 443)"
  ufw_add allow "$SSH_PORT/tcp"
  ufw_add allow 80/tcp
  ufw_add allow 443/tcp
  [ "$HTTP3" != 1 ] || ufw_add allow 443/udp
  ufw_enable
fi

if [ "$HARDEN" = 1 ] && [ -d /etc/ssh ]; then
${HARDEN_SSH}
fi
log "bootstrap done"
`;

/**
 * Read-only inventory of what setup would touch, one `key=value` per line
 * (`listen=` repeats). Runs before bootstrap so setup can skip finished parts
 * and refuse steps that would break services already on the server.
 * Env: PUBKEY DEPLOY_USER
 */
export const PROBE = String.raw`
set +e
${KV}
yn() { if "$@" >/dev/null 2>&1; then echo 1; else echo 0; fi; }
${OS_RELEASE}
kv os "$PRETTY_NAME"
kv os_id "$ID"
kv os_version "$VERSION_ID"
${CLOUD}
kv sudo "$(yn S true)"
kv pkg "$(pkg_mgr)"
missing=""; for p in $(base_pkgs); do pkg_has "$p" || missing="$missing $p"; done
kv pkgs_missing "$missing"
kv docker "$(docker --version 2>/dev/null | sed 's/,.*//')"
kv docker_podman "$(docker --version 2>/dev/null | grep -qi podman && echo 1)"
kv docker_running "$(yn S docker info)"
kv compose "$(compose_v)"
kv compose_v1 "$(docker-compose version --short 2>/dev/null)"
kv docker_ce "$(pkg_has docker-ce && echo 1)"
if [ -n "$DEPLOY_USER" ] && id "$DEPLOY_USER" >/dev/null 2>&1; then
  kv user 1
  kv user_docker "$(id -nG "$DEPLOY_USER" | tr ' ' '
' | grep -cx docker)"
  home=$(home_of "$DEPLOY_USER")
  kv user_key "$(yn S grep -qxF "$PUBKEY" "$home/.ssh/authorized_keys")"
else
  kv user 0
fi
kv root_dir "$(yn test -d ${APPS})"
kv apps "$(ls ${APPS} 2>/dev/null | wc -l | tr -d ' ')"
kv network "$(yn S docker network inspect ${NETWORK})"
kv proxy "$(grep -v '^#' ${PROXY_FILE} 2>/dev/null | tr '\n' ' ')"
kv ufw "$(ufw_state)"
kv tenants "$(yn test -f ${TENANTS_STATE})"
# Without root sshd -T prints nothing: then our file is all there is to go by.
pw=$(sshd_passwords)
if [ -f ${SSHD_CONF} ] && { [ -z "$pw" ] || [ "$pw" = no ]; }; then kv hardened 1; else kv hardened 0; fi
kv password_auth "$(sshd_opt passwordauthentication)"
kv pubkey_auth "$(sshd_opt pubkeyauthentication)"
kv password_users "$(password_users)"
kv key_users "$(key_users)"
kv password_logins "$(password_logins)"
f=${TRAEFIK_DIR}/docker-compose.yml
if [ ! -f "$f" ]; then kv traefik_compose none
elif ${OWN_TRAEFIK}; then kv traefik_compose landfall
else kv traefik_compose foreign; fi
kv traefik_container "$(S docker inspect -f '{{.State.Status}} {{index .Config.Labels "com.docker.compose.project.working_dir"}}' traefik 2>/dev/null)"
kv publish_80 "$(S docker ps --filter publish=80 --format '{{.Names}}' 2>/dev/null | tr '
' ' ')"
kv publish_443 "$(S docker ps --filter publish=443 --format '{{.Names}}' 2>/dev/null | tr '
' ' ')"
# A traefik someone else runs on 443: its flags tell how to route apps through it.
for n in $(S docker ps --filter publish=443 --format '{{.Names}}' 2>/dev/null); do
  S docker inspect -f 'foreign_proxy={{.Name}}|{{.Config.Image}}|{{range $k, $v := .NetworkSettings.Networks}}{{$k}},{{end}}|{{join .Args " "}}' "$n" 2>/dev/null
done
S ufw show added 2>/dev/null | sed -n 's/^ufw /ufw_rule=/p'
kv ufw_in "$(sed -n 's/^DEFAULT_INPUT_POLICY="*\([A-Z]*\).*/\1/p' /etc/default/ufw 2>/dev/null)"
kv ssh_port "$(sshd_opt port)"
# Where a private network may be: the default route's interface and source, and every interface's IPv4 address.
kv route4 "$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \([^ ]*\).* src \([0-9.]*\).*/\1 \2/p' | head -n1)"
kv addrs4 "$(ip -4 -o addr show scope global 2>/dev/null | awk '{sub(/\/.*/, "", $4); printf "%s=%s ", $2, $4}')"
# Published container ports skip ufw only while Docker manages iptables/ip6tables NAT.
kv docker_fw "$(S docker info -f '{{.FirewallBackend.Driver}}' 2>/dev/null)"
kv docker_nat4 "$(yn S iptables -t nat -n -L DOCKER)"
kv docker_nat6 "$(yn S ip6tables -t nat -n -L DOCKER)"
S docker ps --format '{{.Ports}}' 2>/dev/null | tr ',' '\n' | sed -nE 's/^ *(.*):([0-9]+)->[0-9]+\/(tcp|udp)$/published=\3 \1:\2 docker/p' | sort -u
if command -v ss >/dev/null 2>&1; then
  S ss -Hltunp 2>/dev/null | awk '{print "listen=" $1 " " $5 " " $7}'
else
  S netstat -ltunp 2>/dev/null | awk '$1 ~ /^tcp/ {print "listen=tcp " $4 " " $7} $1 ~ /^udp/ {print "listen=udp " $4 " " $6}'
fi
exit 0
`;
