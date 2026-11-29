# Helpers for "Try it locally" (docs/pages/try-locally.md): Docker containers as landfall test servers.
# Load them into bash or zsh with `. ./try.sh`. Everything lives in $LANDFALL_TRY (default ~/landfall-try).
#
#   try_up <name> <ssh port> <https port>   start a test server (container landfall-try-<name>)
#   try_cert <name> [tenant]                a self-signed certificate for *.localhost (or <tenant>.localhost)
#   try_ip <name>                           the server's address on Docker's network
#   try_files [name]                        copy the server's /opt/landfall to $LANDFALL_TRY/files/<name>
#   try_down                                remove every test server

LANDFALL_TRY=${LANDFALL_TRY:-$HOME/landfall-try}
LANDFALL_TRY_IMAGE=${LANDFALL_TRY_IMAGE:-https://github.com/ph1p/landfall.git#main:test/e2e/ubuntu}

# lf keeps its servers and ssh aliases here, not in ~/.config/landfall and ~/.ssh/config (this shell only)
export LANDFALL_CONFIG_DIR="$LANDFALL_TRY/cfg" LANDFALL_SSH_CONFIG="$LANDFALL_TRY/ssh_config"

mkdir -p "$LANDFALL_TRY"
# one key that only the test servers accept
[ -f "$LANDFALL_TRY/key" ] || ssh-keygen -q -t ed25519 -N "" -C landfall-try -f "$LANDFALL_TRY/key"
# the test servers' host keys stay out of ~/.ssh/known_hosts
[ -f "$LANDFALL_SSH_CONFIG" ] || printf 'Host *\n  UserKnownHostsFile %s/known_hosts\n' "$LANDFALL_TRY" >"$LANDFALL_SSH_CONFIG"

try_up() {
  if [ $# -ne 3 ]; then
    echo "usage: try_up <name> <ssh port> <https port>" >&2
    return 2
  fi
  if ! docker image inspect landfall-try >/dev/null 2>&1; then
    echo "building the image landfall-try (once, a few minutes)" >&2
    docker build -q -t landfall-try "$LANDFALL_TRY_IMAGE" >/dev/null || return
  fi
  # --privileged: it runs its own Docker. --cgroupns=private: systemd gets its own cgroups (tenants need them).
  # The volumes keep Docker's data off the container's own file system. Ports listen on this machine only.
  docker run -d --privileged --cgroupns=private --name "landfall-try-$1" --label landfall-try \
    -v /var/lib/docker -v /var/lib/containerd -v /opt/landfall/tenants \
    -p "127.0.0.1:$2:22" -p "127.0.0.1:$3:443" -e AUTHORIZED_KEY="$(cat "$LANDFALL_TRY/key.pub")" \
    landfall-try >/dev/null || return
  printf 'starting %s ' "$1" >&2
  until docker exec "landfall-try-$1" docker info >/dev/null 2>&1; do
    printf . >&2
    sleep 1
  done
  printf ' ready: ssh on port %s, https://*.localhost:%s\n' "$2" "$3" >&2
  printf 'next:  lf setup %s --host 127.0.0.1 --port %s --key %s/key --email you@example.com --staging -y\n' "$1" "$2" "$LANDFALL_TRY" >&2
}

try_cert() {
  local dir=/opt/landfall/traefik/dynamic san="DNS:localhost,DNS:*.localhost" owner=""
  if [ -n "${2:-}" ]; then
    dir="/opt/landfall/tenants/$2/traefik/dynamic" san="DNS:$2.localhost,DNS:*.$2.localhost" owner="$2"
  fi
  docker exec "landfall-try-$1" sh -c 'set -e; cd "$1"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 365 -subj /CN=landfall-try \
      -addext "subjectAltName=$2" -keyout key.pem -out cert.pem 2>/dev/null
    printf "tls:\n  certificates:\n    - certFile: /etc/traefik/dynamic/cert.pem\n      keyFile: /etc/traefik/dynamic/key.pem\n" >local.yml
    [ -z "$3" ] || chown "$3": key.pem cert.pem local.yml' sh "$dir" "$san" "$owner" &&
    echo "certificate for ${san//DNS:/} on $1" >&2
}

try_ip() {
  docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "landfall-try-$1"
}

try_files() {
  local name=${1:-demo}
  rm -rf "$LANDFALL_TRY/files/$name" && mkdir -p "$LANDFALL_TRY/files" &&
    docker cp -q "landfall-try-$name:/opt/landfall" "$LANDFALL_TRY/files/$name" &&
    echo "$LANDFALL_TRY/files/$name" >&2
}

try_down() {
  docker ps -aq --filter label=landfall-try | while read -r id; do docker rm -fv "$id" >/dev/null; done
  echo "removed the test servers; rm -rf $LANDFALL_TRY removes keys, config and sites" >&2
}
