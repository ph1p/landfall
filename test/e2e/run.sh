#!/usr/bin/env bash
# End-to-end test against a throwaway "server" container (sshd + dockerd).
# Exercises setup → traefik → static/dockerfile/image/compose deploys → rollback → env → adopt → rm.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
WORK=$(mktemp -d "${TMPDIR:-/tmp}/landfall-e2e.XXXXXX")
NAME=${E2E_NAME:-landfall-e2e}
SSH_PORT=${SSH_PORT:-2222}
HTTPS_PORT=${HTTPS_PORT:-18443}

cleanup() {
  [ -z "${UI_PID:-}" ] || kill "$UI_PID" 2>/dev/null || true
  [ -z "${TUNNEL_PID:-}" ] || kill "$TUNNEL_PID" 2>/dev/null || true
  [ "${KEEP:-}" = 1 ] && { echo "kept container $NAME and $WORK"; return; }
  docker rm -fv "$NAME" "$NAME-tn" "$NAME-fresh" "$NAME-deb" "$NAME-fedora" "$NAME-rocky" "$NAME-m1" "$NAME-m2" "$NAME-m3" "$NAME-w1" "$NAME-w2" >/dev/null 2>&1 || true
  [ -z "${FRESH_PORT:-}" ] || ssh-keygen -R "[127.0.0.1]:$FRESH_PORT" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

pass() { printf '\033[32mPASS\033[0m %s\n' "$*"; }
die() { printf '\033[31mFAIL\033[0m %s\n' "$*"; exit 1; }
# lf ui in the background on $UI_PORT, logging to $WORK/<name>.log; sets UI, JAR (cookies-<name>) and UI_PID.
# node itself, not the lf function: $! of a backgrounded function is a subshell that kill leaves node behind.
start_ui() {
  UI_PORT=${UI_PORT:-4799}
  UI="http://127.0.0.1:$UI_PORT" JAR="$WORK/cookies-$1"
  node "$ROOT/dist/cli.mjs" ui --port "$UI_PORT" --no-open >"$WORK/$1.log" 2>&1 &
  UI_PID=$!
  for _ in $(seq 1 30); do [ -s "$LANDFALL_CONFIG_DIR/ui-token" ] && curl -s "$UI/" >/dev/null && return; sleep 0.2; done
  cat "$WORK/$1.log"; die "lf ui did not start"
}

# E2E_ONLY="volumes ui" runs setup, then only these sections and the ones whose apps they use.
SECTIONS="static exposure spa dockerfile secrets environments node image autoscale compose volumes domains main updates stats traffic prune
  system versions git security traefik remove firewall undo ui fail2ban-web undo-all uninstall tenants multi edge pin network fresh debian dnf"
needs() {
  case $1 in
    environments) echo secrets ;;
    updates | traffic | prune | fail2ban-web) echo dockerfile ;;
    versions | exposure) echo static ;;
    domains | traefik | remove) echo image ;;
    # main's traefik setup is the later run that keeps undo from reverting setup's traefik.
    undo) echo static dockerfile main firewall ;;
    # security leaves fail2ban installed and stopped: the advice whose fix button ui presses.
    ui) echo dockerfile image domains security ;;
    # The edge sits in front of multi's two servers.
    edge) echo multi ;;
    # The pinned service runs on multi's first server.
    pin) echo multi ;;
  esac
}
ONLY=" "
for s in ${E2E_ONLY//,/ }; do
  [ "$s" = setup ] || [[ " $(echo $SECTIONS) " == *" $s "* ]] || die "E2E_ONLY: no section $s (setup $(echo $SECTIONS))"
  ONLY+="$s $(needs "$s") "
done
want() { [ -z "${E2E_ONLY:-}" ] || [[ "$ONLY" == *" $1 "* ]]; }
# Not grep -q: it stops reading at the first match, and under pipefail the writer's SIGPIPE fails the check.
has() { grep "$@" >/dev/null; }
lf() { node "$ROOT/dist/cli.mjs" "$@"; }
srv() { docker exec "$NAME" "$@"; }
ufw_added() { docker exec "$NAME" ufw show added; }
get() { curl -sk --max-time 10 --resolve "$1:$HTTPS_PORT:127.0.0.1" "https://$1:$HTTPS_PORT${2:-/}"; }
# code <host> [/path] [curl args...]
code() {
  local host=$1 path=/; shift
  [[ ${1-} == /* ]] && { path=$1; shift; }
  curl -sk -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$host:$HTTPS_PORT:127.0.0.1" "$@" "https://$host:$HTTPS_PORT$path"
}
# Traefik answers only hosts it has a certificate for, and Let's Encrypt cannot issue one for
# *.test: give it a self-signed one, the way users drop their own certs into dynamic/.
trust_test_hosts() { # [container]
  docker exec "${1:-$NAME}" sh -c 'd=/opt/landfall/traefik/dynamic && cp /e2e/cert.pem /e2e/key.pem $d/ &&
    printf "tls:\n  certificates:\n    - certFile: /etc/traefik/dynamic/cert.pem\n      keyFile: /etc/traefik/dynamic/key.pem\n" > $d/e2e.yml'
}
# preload <container>: hand it box's images, so its setup and deploys skip the registry. A missing image is pulled as usual.
preload() {
  for i in traefik:v3 busybox:1.37; do docker exec "$NAME" docker save "$i" 2>/dev/null | docker exec -i "$1" docker load >/dev/null 2>&1 || true; done
}
expect() { # expect <host> <path> <needle>
  for _ in $(seq 1 20); do get "$1" "$2" | has "$3" && { pass "https://$1$2 contains '$3'"; return; }; sleep 1; done
  echo "got: $(get "$1" "$2" | head -c 300)"; die "https://$1$2 does not contain '$3'"
}

ssh-keygen -q -t ed25519 -N "" -f "$WORK/key"
export LANDFALL_CONFIG_DIR="$WORK/cfg" LANDFALL_SSH_CONFIG="$WORK/ssh_config"
printf 'Host *\n  UserKnownHostsFile %s/known_hosts\n' "$WORK" > "$LANDFALL_SSH_CONFIG"

docker build -q -t landfall-e2e "$ROOT/test/e2e" >/dev/null
docker rm -fv "$NAME" >/dev/null 2>&1 || true
docker run -d --privileged --name "$NAME" -p "$SSH_PORT:22" -p "$HTTPS_PORT:443" \
  -e AUTHORIZED_KEY="$(cat "$WORK/key.pub")" landfall-e2e >/dev/null
for _ in $(seq 1 30); do docker exec "$NAME" docker info >/dev/null 2>&1 && break; sleep 1; done

echo "== setup"
lf setup box --host 127.0.0.1 --port "$SSH_PORT" --key "$WORK/key" --email test@example.com --staging --no-firewall -y
trust_test_hosts
{ docker exec "$NAME" grep -q "sniStrict: true" /opt/landfall/traefik/dynamic/landfall.yml; } || die "strict tls written"; pass "strict tls written"
[ "$(ssh -F "$LANDFALL_SSH_CONFIG" -o BatchMode=yes box "id -un")" = deploy ] || die "ssh box not deploy"; pass "ssh box logs in as deploy"
{ lf setup box --no-firewall -y 2>&1 | has "already bootstrapped"; } || die "setup re-run skips bootstrap"; pass "setup re-run skips bootstrap"
{ ! lf setup box --no-firewall --check 2>&1 | grep -E '→|!'; } || die "check shows nothing to do"; pass "check shows nothing to do"
docker exec "$NAME" gpasswd -d deploy docker >/dev/null
{ lf setup box --no-firewall --check 2>&1 | has "exists, add docker group"; } || die "check finds partial user"; pass "check finds partial user"
lf setup box --no-firewall -y >/dev/null 2>&1
{ docker exec "$NAME" id -nG deploy | has -w docker; } || die "setup repairs partial user"; pass "setup repairs partial user"
{ docker exec "$NAME" docker inspect traefik | has acme-staging; } || die "staging remembered"; pass "staging remembered"
# Docker without compose (distro packages often ship it separately): setup notices and installs it.
docker exec "$NAME" mv /usr/local/libexec/docker/cli-plugins/docker-compose /root/docker-compose.off
{ lf setup box --no-firewall --check 2>&1 | has "install compose"; } || die "check finds missing compose"; pass "check finds missing compose"
lf setup box --no-firewall -y >/dev/null 2>&1
{ docker exec "$NAME" docker compose version >/dev/null 2>&1; } || die "setup installs compose"; pass "setup installs compose"
lf undo -s box -y >/dev/null 2>&1
{ ! docker exec "$NAME" test -e /usr/local/lib/docker/cli-plugins/docker-compose; } || die "undo removes the installed compose"; pass "undo removes the installed compose"
docker exec "$NAME" mv /root/docker-compose.off /usr/local/libexec/docker/cli-plugins/docker-compose
{ lf traefik status | has 'Up'; } || die "traefik running"; pass "traefik running"

# The user's own Host block whose key file is gone: server add points it at the key that works.
printf 'Host ownbox\n  HostName 127.0.0.1\n  Port %s\n  User root\n  IdentityFile %s/gone\n' "$SSH_PORT" "$WORK" >> "$LANDFALL_SSH_CONFIG"
lf server add ownbox -i "$WORK/key" >"$WORK/own.log" 2>&1 || { cat "$WORK/own.log"; die "server add own alias"; }
{ has -x "  IdentityFile $WORK/key" "$LANDFALL_SSH_CONFIG" && ! has "$WORK/gone" "$LANDFALL_SSH_CONFIG" && [ -e "$LANDFALL_SSH_CONFIG.landfall-bak" ]; } \
  || { cat "$LANDFALL_SSH_CONFIG"; die "own Host block gets the key"; }
[ "$(ssh -F "$LANDFALL_SSH_CONFIG" -o BatchMode=yes ownbox id -un)" = root ] || die "ssh ownbox with the added key"
{ lf server config ownbox | has "your own"; } || die "server config shows the Host block"
pass "server add fixes the key of an own Host block, server config shows it"
lf server rm ownbox -y >/dev/null

[ "${STOP_AFTER_SETUP:-}" = 1 ] && exit 0
if want static; then echo "== static"
mkdir -p "$WORK/pages/dist" && cd "$WORK/pages"
echo '<h1>v1</h1>' > dist/index.html
echo old > dist/old.txt
echo secret > dist/notes.txt && echo '{"exclude":["dist/notes.txt"]}' > .landfall.json
echo draft > dist/draft.html && echo draft.html > dist/.gitignore
out=$(lf deploy -d pages.test -y 2>&1) || { echo "$out"; die "deploy static site"; }
has "upload: 4 files" <<<"$out" || { echo "$out"; die "first deploy says what it uploads"; }
expect pages.test / v1
[ "$(code pages.test /notes.txt)" = 404 ] && [ "$(code pages.test /draft.html)" = 200 ] || die "exclude leaves files out, .gitignore only with --gitignore"
pass "exclude leaves files out, .gitignore only with --gitignore"
{ grep -q '"pages.test"' .landfall.json; } || die ".landfall.json written"; pass ".landfall.json written"
echo '<h1>v2</h1>' > dist/index.html   # same second as v1 on purpose: release ids must not collide
rm dist/old.txt
out=$(lf deploy --gitignore -y 2>&1) || { echo "$out"; die "redeploy static site"; }
has "only what changed" <<<"$out" || die "redeploy sends only changes"; pass "redeploy sends only changes"
expect pages.test / v2
[ "$(code pages.test /draft.html)" = 404 ] && [ "$(code pages.test /notes.txt)" = 404 ] && grep -q '"gitignore": true' .landfall.json || die "--gitignore with rsync, saved"
pass "--gitignore leaves out what .gitignore ignores, also with rsync, and is saved"
[ "$(code pages.test /nope)" = 404 ] || die "unknown path 404s"; pass "unknown path 404s"
[ "$(code pages.test /old.txt)" = 404 ] || die "a file deleted locally is gone after redeploy"; pass "a file deleted locally is gone after redeploy"
lf rollback -y
expect pages.test / v1
[ "$(code pages.test /old.txt)" = 200 ] || die "the older release keeps its files"; pass "the older release keeps its files"
lf release rm -y >/dev/null || die "release rm"
expect pages.test / v1
[ "$(docker exec "$NAME" ls /opt/landfall/apps/pages/releases | wc -l)" -eq 1 ] || die "release rm keeps only the live release"
{ ! lf rollback -y >/dev/null 2>&1; } || die "rollback to a removed release"
pass "release rm deletes all but the live release"
# --json: stdout is the result alone, for a CI job to read the URL from; progress goes to stderr.
out=$(lf deploy --json -y 2>"$WORK/json.err") || { cat "$WORK/json.err"; die "deploy --json"; }
jq -e '.app == "pages" and .url == "https://pages.test" and .urls == ["https://pages.test"] and (.release | length > 0) and (.run | length > 0) and .environment == null' <<<"$out" >/dev/null ||
  { echo "$out"; die "deploy --json prints the result"; }
has "live" <"$WORK/json.err" || die "deploy --json keeps progress on stderr"
pass "deploy --json prints only the result on stdout"
# A host no app serves has no certificate: the handshake fails, no 404 and no wrong certificate.
[ "$(code nope.invalid)" = 000 ] || die "unknown host answered"; pass "unknown host fails the handshake"
{ lf ls | has pages; } || die "apps list shows app"; pass "apps list shows app"
out=$(lf deploy -d 'pages.test`)' -y 2>&1) && die "deploy accepts a bad domain"
echo "$out" | has uploading && die "deploy uploads before checking the domain"
lf deploy --keep abc -y >/dev/null 2>&1 && die "deploy accepts --keep abc"
pass "deploy rejects bad input"
fi

if want exposure; then echo "== exposure"
mkdir -p "$WORK/exp/.claude" && cd "$WORK/exp"
echo '<h1>exp</h1>' > index.html && echo '{}' > .claude/settings.local.json
cat > .landfall.json <<JSON
{"name": "exp", "hooks": {"predeploy": "node $ROOT/dist/cli.mjs exposure check"}}
JSON
out=$(lf exposure check 2>&1) && die "exposure check passes .claude"
has ".claude/" <<<"$out" || { echo "$out"; die "exposure check names .claude"; }
lf exposure check --allow .claude/ >/dev/null 2>&1 || die "exposure check --allow"; pass "exposure check flags .claude, --allow accepts it"
out=$(lf deploy -y 2>&1) && die "deploy goes on after a failed exposure check"
srv test ! -e /opt/landfall/apps/exp || die "the predeploy check stops the upload"; pass "a predeploy exposure check stops the deploy"
srv sh -c 'mkdir -p /opt/landfall/apps/pages/current/.git && echo x > /opt/landfall/apps/pages/current/dump.sql'
out=$(lf security -s box --json) || die "security --json"
{ has '"id": "release-files:pages"' <<<"$out" && has '"path": ".git/"' <<<"$out" && has '"path": "dump.sql"' <<<"$out"; } \
  || { echo "$out"; die "security finds files in a release"; }
srv rm -rf /opt/landfall/apps/pages/current/.git /opt/landfall/apps/pages/current/dump.sql
{ ! lf security -s box --json | has '"release-files:'; } || die "no release advice once the files are gone"
pass "security finds .git and a dump in a release"
cd "$WORK"
fi

if want spa; then echo "== spa"
mkdir -p "$WORK/spa/build" && cd "$WORK/spa"
echo '<div id=app>spa</div>' > build/index.html
lf deploy -d spa.test --spa -y
expect spa.test /deep/link spa
fi

if want dockerfile; then echo "== dockerfile"
mkdir -p "$WORK/app" && cd "$WORK/app"
cat > Dockerfile <<'EOF'
FROM busybox:1.37
EXPOSE 8000
CMD sh -c 'mkdir -p /www && echo "app $GREETING" > /www/index.html && httpd -f -p 8000 -h /www'
EOF
lf deploy -d app.test -e GREETING=hello -y
expect app.test / "app hello"
lf env GREETING=world -y
expect app.test / "app world"
lf env 2>/dev/null | grep -qx 'GREETING=•••••••• (5)' || die "lf env hides values"
lf env --reveal | grep -qx 'GREETING=world' || die "lf env --reveal"
[ "$(lf env --keys)" = GREETING ] || die "lf env --keys"
lf env --pull "$WORK/pulled.env" -y >/dev/null && grep -qx 'GREETING=world' "$WORK/pulled.env" || die "lf env --pull"
pass "lf env hides, reveals, lists and pulls"
# A release that does not come up: the app is put back at once, .env too, and the release goes.
cp Dockerfile "$WORK/Dockerfile.ok"
printf 'HEALTHCHECK --interval=1s --retries=1 CMD false\n' >> Dockerfile
{ ! lf deploy -e GREETING=broken -y >"$WORK/broken.log" 2>&1; } || die "a release that does not start fails the deploy"
{ has "is back as it was" "$WORK/broken.log"; } || { cat "$WORK/broken.log"; die "failed start puts the app back"; }
expect app.test / "app world"
lf env --reveal | grep -qx 'GREETING=world' || die ".env put back"
[ "$(docker exec "$NAME" ls /opt/landfall/apps/app/releases | wc -l)" -eq 1 ] || die "failed release removed"
{ lf history 2>&1 | has "undid: deploy app release"; } || die "the rolled back deploy is marked undone"
pass "a release that does not start goes back to the one before, with its .env"
cp "$WORK/Dockerfile.ok" Dockerfile
docker exec "$NAME" mkdir /opt/landfall/apps/.app.deploying
{ ! lf deploy -y >"$WORK/locked.log" 2>&1 && has "another deploy or change of app is running" "$WORK/locked.log"; } || { cat "$WORK/locked.log"; die "deploy lock"; }
docker exec "$NAME" rmdir /opt/landfall/apps/.app.deploying
pass "one deploy of an app at a time"
lf deploy --build-local -y >"$WORK/local.log" 2>&1 || { cat "$WORK/local.log"; die "deploy --build-local"; }
{ has "built here, sent" "$WORK/local.log" && ! grep -q "building app$" "$WORK/local.log"; } || { cat "$WORK/local.log"; die "--build-local builds here"; }
expect app.test / "app world"
pass "--build-local builds the image here and sends it"
fi

if want secrets; then echo "== secrets"
# A file under /run/secrets, read once at start: changing it must restart the service.
mkdir -p "$WORK/vault" && cd "$WORK/vault"
cat > Dockerfile <<'EOF'
FROM busybox:1.37
EXPOSE 8000
CMD sh -c 'mkdir -p /www && echo "token $(cat /run/secrets/TOKEN 2>/dev/null || echo none)" > /www/index.html && httpd -f -p 8000 -h /www'
EOF
lf deploy -d vault.test -y >/dev/null 2>&1 || die "vault deploy"
expect vault.test / "token none"
lf secret TOKEN=s3cret -y >/dev/null 2>&1 || die "lf secret"
expect vault.test / "token s3cret"
lf secret TOKEN=rotated -y >/dev/null 2>&1 || die "lf secret rotates"
expect vault.test / "token rotated"
lf secret | grep -q '^TOKEN' || die "lf secret lists"
lf secret --json | grep -q rotated && die "lf secret --json shows a value"
lf undo -y >/dev/null 2>&1 || die "undo secret"
expect vault.test / "token s3cret"
lf deploy -y >/dev/null 2>&1 || die "vault redeploy"
expect vault.test / "token s3cret"
lf secret -u TOKEN -y >/dev/null 2>&1 || die "lf secret -u"
expect vault.test / "token none"
pass "lf secret mounts, rotates, undoes and survives a redeploy"
fi

if want environments; then echo "== environments"
# The same folder deployed again as its own app, with its own secrets.
lf deploy -E staging -d vault-staging.test -y >/dev/null 2>&1 || die "deploy -E staging"
expect vault-staging.test / "token none"
LANDFALL_ENV=staging lf secret TOKEN=stg -y >/dev/null 2>&1 || die "lf secret in an environment"
expect vault-staging.test / "token stg"
expect vault.test / "token none"
grep -q '"vault-staging.test"' .landfall.json && grep -q '"environments"' .landfall.json || die "environment saved in .landfall.json"
lf deploy -y >/dev/null 2>&1 || die "vault redeploy keeps environments"
grep -q '"environments"' .landfall.json || die "a deploy without -E keeps environments"
lf apps rm vault-staging -y >/dev/null 2>&1 || die "apps rm vault-staging"
{ ! lf ls | has vault-staging; } || die "staging removed"
expect vault.test / "token none"
pass "environments deploy and manage their own app"
# compose.staging.yaml layers on compose.yaml for -E staging only, as docker compose -f a -f b would.
mkdir -p "$WORK/layers" && cd "$WORK/layers"
printf 'services:\n  web:\n    image: busybox:1.37\n    environment: { MODE: base }\n    command: sh -c "mkdir -p /www && echo mode $$MODE > /www/index.html && httpd -f -p 8000 -h /www"\n    x-landfall: { port: 8000 }\n' > compose.yaml
printf 'services:\n  web:\n    environment: { MODE: staging }\n' > compose.staging.yaml
lf deploy -d layers.test -y >/dev/null 2>&1 || die "deploy layers"
lf deploy -E staging -d layers-staging.test -y >/dev/null 2>&1 || die "deploy layers -E staging"
expect layers.test / "mode base"
expect layers-staging.test / "mode staging"
docker exec "$NAME" sh -c 'cd /opt/landfall/apps/layers-staging/current && docker compose config' | has "MODE: staging" || die "the release's compose.yaml holds the merge"
lf apps rm layers -y >/dev/null 2>&1; lf apps rm layers-staging -y >/dev/null 2>&1
pass "compose.<env>.yaml layers on compose.yaml"
fi

if want node; then echo "== node"
# No Dockerfile: landfall writes one; the build runs on the server, the app gets PORT and HOST.
mkdir -p "$WORK/node" && cd "$WORK/node"
echo '{"name":"node-app","scripts":{"build":"echo built > built.txt"}}' > package.json
echo 'require("http").createServer((q, r) => r.end(`node ${process.env.PORT} ${require("fs").readFileSync("built.txt", "utf8").trim()} v1`)).listen(process.env.PORT, process.env.HOST)' > server.js
out=$(lf deploy -d node.test --start "node server.js" --port 4000 -y 2>&1) || { echo "$out"; die "node deploy"; }
expect node.test / "node 4000 built v1"
{ grep '"start": "node server.js"' .landfall.json >/dev/null; } || die "start saved"; pass "start command saved"
sed -i.bak 's/v1/v2/' server.js && rm server.js.bak
lf deploy -y >/dev/null
expect node.test / "node 4000 built v2"
lf init >/dev/null
{ grep '^CMD node server.js$' Dockerfile >/dev/null && grep 'init: true' compose.yaml >/dev/null; } || die "init writes the Dockerfile"; pass "init writes the Dockerfile"
fi

if want image; then echo "== image"
cd "$WORK"
lf deploy --no-save -n who --image traefik/whoami:v1.11 --port 80 -d who.test -y
expect who.test / "Hostname"
{ lf apps info who | has who-app-1; } || die "apps info"; pass "apps info"
{ lf logs who -n 5 >/dev/null; } || die "logs"; pass "logs"
# No --port: the port comes from the image's EXPOSE.
lf deploy --no-save -n who2 --image traefik/whoami:v1.11 -d who2.test -y
expect who2.test / "Hostname"; pass "image port from EXPOSE"
# An image that exists only here: sent over ssh, never pulled.
docker pull -q traefik/whoami:v1.11 >/dev/null && docker tag traefik/whoami:v1.11 lf-e2e-local:1
lf deploy --no-save -n sent --image lf-e2e-local:1 --send-image -d sent.test -y
expect sent.test / "Hostname"
{ docker exec "$NAME" docker image ls --format '{{.Repository}}' | has -x sent-app; } || die "sent image tagged per release"
pass "send a local image"
docker image rm -f lf-e2e-local:1 >/dev/null
lf apps rm who2 -y >/dev/null 2>&1 && lf apps rm sent -y >/dev/null 2>&1 || die "remove who2 and sent"
fi

if want autoscale; then echo "== autoscale"
cd "$WORK"
lf deploy --no-save -n auto --image traefik/whoami:v1.11 --port 80 -d auto.test -y >/dev/null 2>&1 || die "deploy auto"
running() { srv docker ps -q --filter label=com.docker.compose.project=auto --filter label=com.docker.compose.service=app | wc -l | tr -d ' '; }
lf autoscale auto app=2-3 -y >"$WORK/as.log" 2>&1 || { cat "$WORK/as.log"; die "autoscale on"; }
{ [ "$(running)" = 2 ] && srv crontab -u deploy -l | has -F "# landfall autoscale auto:" && srv test -x /opt/landfall/apps/auto/autoscale.sh; } || die "autoscale on: min count, cron line, script"
srv grep -q "replicas: 2 # lf autoscale app" /opt/landfall/apps/auto/current/compose.override.yaml || die "the override marks the count"
pass "autoscale on starts the minimum and adds the cron line"
{ ! lf scale auto app=3 -y >"$WORK/as.log" 2>&1 && has "scales on its own" "$WORK/as.log"; } || die "lf scale refuses an autoscaled service"
lf autoscale auto app=1-3 -y >/dev/null 2>&1 || die "autoscale new range"
lf autoscale auto --now >"$WORK/as.log" 2>&1 || { cat "$WORK/as.log"; die "autoscale --now"; }
{ [ "$(running)" = 1 ] && has "app: 2 -> 1" "$WORK/as.log"; } || { cat "$WORK/as.log"; die "an idle service goes down to one fewer"; }
srv grep -q "replicas: 1 # lf autoscale app" /opt/landfall/apps/auto/current/compose.override.yaml || die "the script rewrites the override's count"
[ "$(lf autoscale auto --json | jq -r '.services[0].replicas')" = 1 ] || die "app.json keeps the script's count"
expect auto.test / "Hostname"
pass "an idle service scales down, app.json and the override follow"
lf autoscale auto app=off -y >/dev/null 2>&1 || die "autoscale off"
{ ! srv crontab -u deploy -l 2>/dev/null | has -F "# landfall autoscale auto:" && ! srv test -e /opt/landfall/apps/auto/autoscale.sh; } || die "off removes the cron line and the script"
lf undo -s box -y >/dev/null 2>&1 && srv crontab -u deploy -l | has -F "# landfall autoscale auto:" || die "undo turns it back on"
lf apps rm auto -y >/dev/null 2>&1 || die "remove auto"
{ ! srv crontab -u deploy -l 2>/dev/null | has -F "# landfall autoscale auto:"; } || die "apps rm removes the cron line"
pass "autoscale off and undo; apps rm removes its cron line"
fi

if want compose; then echo "== compose"
# lf init writes the files; the same compose.yaml runs locally and on the server.
mkdir -p "$WORK/stack" && cd "$WORK/stack"
stack_app() { printf 'FROM busybox:1.37\nEXPOSE 8000\nCMD sh -c "mkdir -p /www && echo stack %s > /www/index.html && httpd -f -p 8000 -h /www"\n' "$1" > Dockerfile; }
stack_app v1
lf init --postgres >/dev/null || die "init"
{ has "127.0.0.1:8000:8000" compose.override.yaml && has "x-landfall" compose.yaml; } || die "init writes compose files"
cp compose.yaml "$WORK/c1" && cp compose.override.yaml "$WORK/o1"
{ lf init 2>&1 | has "nothing to change"; } && cmp -s compose.yaml "$WORK/c1" && cmp -s compose.override.yaml "$WORK/o1" || die "init again changes nothing"
pass "init writes compose.yaml and compose.override.yaml, a second init changes nothing"
# compose.yaml requires POSTGRES_PASSWORD: -e on the first deploy must satisfy it.
lf deploy -d stack.test -e POSTGRES_PASSWORD=pw1 -y >"$WORK/stack.log" 2>&1 || { cat "$WORK/stack.log"; die "deploy compose app"; }
expect stack.test / "stack v1"
[ -z "$(srv docker port stack-db-1)" ] && [ -z "$(srv docker port stack-app-1)" ] || die "compose.override.yaml ports stay local"
{ ! srv docker inspect -f '{{json .NetworkSettings.Networks}}' stack-db-1 | has '"web"'; } || die "db stays off the proxy network"
pass "only the routed service is on Traefik's network, nothing is published"
psql() { srv docker exec stack-db-1 psql -U app -tAc "$1"; }
for _ in $(seq 1 30); do psql "select 1" >/dev/null 2>&1 && break; sleep 1; done
psql "create table t (x int); insert into t values (42)" >/dev/null
stack_app v2
lf deploy -y >/dev/null 2>&1 || die "redeploy compose app"
expect stack.test / "stack v2"
lf rollback -y >/dev/null 2>&1 || die "rollback compose app"
expect stack.test / "stack v1"
[ "$(psql "select x from t")" = 42 ] || die "data survives deploys and rollbacks"; pass "data survives deploys and rollbacks"
{ lf logs stack db -n 20 | has -i postgres; } || die "logs of one service"; pass "logs of one service"
lf restart stack db -y >/dev/null 2>&1 || die "restart one service"
lf apps rm stack -y >/dev/null 2>&1
{ srv docker volume ls -q | has -x stack_db; } || die "rm keeps the volume"
# The local .env is not sent unless asked, and then only what the project asks for.
printf 'POSTGRES_PASSWORD=pw1\nLOCAL_ONLY=x\n' > .env
{ ! lf deploy -y >"$WORK/local.log" 2>&1 && has -- "--local-env" "$WORK/local.log"; } || { cat "$WORK/local.log"; die "deploy without the local .env"; }
lf deploy --local-env -y >"$WORK/local.log" 2>&1 || { cat "$WORK/local.log"; die "deploy again with --local-env"; }
{ lf env stack --keys | has -x POSTGRES_PASSWORD && ! lf env stack --keys | has LOCAL_ONLY; } || die "--local-env takes only what is asked for"
rm .env; pass "deploy --local-env takes what the project asks for from the local .env, nothing else"
for _ in $(seq 1 30); do psql "select 1" >/dev/null 2>&1 && break; sleep 1; done
[ "$(psql "select x from t")" = 42 ] || die "an app deployed again finds its data"
lf volume backup stack db >"$WORK/pgbak.log" 2>&1 || { cat "$WORK/pgbak.log"; die "volume backup of postgres"; }
{ has "pausing stack-db-1" "$WORK/pgbak.log" && [ "$(srv docker inspect -f '{{.State.Status}}' stack-db-1)" = running ]; } || { cat "$WORK/pgbak.log"; die "a database is paused while backed up, and runs again"; }
pass "volume backup pauses the database using the volume, then it runs again"
lf apps rm stack --volumes -y >"$WORK/rmv.log" 2>&1 || { cat "$WORK/rmv.log"; die "apps rm --volumes"; }
{ ! srv docker volume ls -q | has -x stack_db; } || die "rm --volumes deletes it"
srv sh -c 'ls /opt/landfall/apps/stack/backups/db-*-before-rm.tar.gz' >/dev/null && ! srv test -e /opt/landfall/apps/stack/app.json || die "rm --volumes backs the volume up first"
lf undo -s box -y >/dev/null 2>&1 && srv docker run --rm -v stack_db:/v busybox:1.37 test -f /v/PG_VERSION || die "undo brings the deleted volume back"
srv docker volume rm stack_db >/dev/null && srv rm -rf /opt/landfall/apps/stack
pass "apps rm keeps volumes, --volumes deletes them (backed up first, undo brings them back)"
fi

if want volumes; then echo "== volumes"
mkdir -p "$WORK/vols/seed/sub" && cd "$WORK/vols"
printf 'services:\n  app:\n    image: busybox:1.37\n    command: sleep 3600\n    volumes: [data:/data]\nvolumes:\n  data:\n' > compose.yaml
lf deploy -n vols --no-domain -y >"$WORK/vols.log" 2>&1 || { cat "$WORK/vols.log"; die "deploy vols"; }
vol() { srv docker run --rm -v vols_data:/v busybox:1.37 sh -c "cd /v && $1"; }
vol 'echo old > old && chown -R 1000:1000 /v'
{ lf volumes vols | has 'app:/data'; } || die "volumes lists the mount"; pass "volumes lists the mount"
echo new > seed/new && echo x > seed/sub/x
lf volume push vols data seed -y >"$WORK/push.log" 2>&1 || { cat "$WORK/push.log"; die "volume push"; }
[ "$(vol 'find . -type f | sort | tr "\n" " "')" = "./new ./sub/x " ] || die "push replaces the contents"
[ "$(vol 'stat -c %u sub/x')" = 1000 ] || die "pushed files get the volume root's owner"
[ "$(srv docker inspect -f '{{.State.Running}}' vols-app-1)" = true ] || die "push starts the service again"
pass "volume push replaces the contents, owned like the volume, service running"
lf undo -s box -y >/dev/null 2>&1 || die "undo push"
[ "$(vol 'cat old')" = old ] && [ -z "$(vol 'ls new 2>/dev/null || true')" ] || die "undo restores the volume"; pass "undo restores the volume"
lf volume backup vols >/dev/null 2>&1 || die "volume backup"
lf volume pull vols data --into "$WORK/vols/out" >/dev/null 2>&1 && [ "$(cat "$WORK/vols/out/old")" = old ] || die "volume pull --into"
vol 'rm old'
lf volume restore vols data -y >/dev/null 2>&1 && [ "$(vol 'cat old')" = old ] || die "volume restore"
pass "volume backup, pull and restore"
bak=$(srv sh -c 'cd /opt/landfall/apps/vols/backups && ls data-*.tar.gz | head -n 1')
{ ! lf volume backup rm vols nope.tar.gz -y >/dev/null 2>&1; } || die "backup rm refuses a backup that is not there"
lf volume backup rm vols "$bak" -y >/dev/null 2>&1 && ! srv test -e "/opt/landfall/apps/vols/backups/$bak" || die "volume backup rm"
pass "volume backup rm deletes a listed backup only"
lf volume add app:/cache --as cache >/dev/null 2>&1 && has 'cache:/cache' < compose.yaml || die "volume add writes compose.yaml"
lf deploy -n vols --no-domain -y >/dev/null 2>&1 && { lf volumes vols | has 'app:/cache'; } || die "volume add mounts it"
lf volume rm cache --data -y >/dev/null 2>&1 && ! has cache < compose.yaml && srv docker volume ls -q | has -x vols_cache || die "volume rm --data keeps a mounted volume"
lf deploy -n vols --no-domain -y >/dev/null 2>&1 && lf volume rm vols cache --data -y >/dev/null 2>&1 && ! { srv docker volume ls -q | has -x vols_cache; } || die "volume rm --data deletes an unused one"
lf undo -s box -y >/dev/null 2>&1 && { lf volumes vols | has unused; } || die "undo brings the deleted volume back"
pass "volume add and rm edit compose.yaml, --data deletes an unused volume, undo brings it back"
lf volume backup vols --schedule hourly --keep 2 >"$WORK/sched.log" 2>&1 || { cat "$WORK/sched.log"; die "volume backup --schedule"; }
{ lf volumes vols | has 'hourly, keep 2'; } && srv sh -c 'crontab -u deploy -l | grep -q "backups/backup.sh .*# landfall backup vols: hourly, keep 2"' || die "the schedule is a crontab line"
srv sh -c 'cd /opt/landfall/apps/vols/backups && for i in 1 2 3; do touch data-20200101-00000$i.tar.gz; done && sh backup.sh' || die "backup.sh runs by hand"
[ "$(srv sh -c 'ls /opt/landfall/apps/vols/backups | grep -c "^data-[0-9]*-[0-9]*\.tar\.gz$"')" = 2 ] && srv test ! -e /opt/landfall/apps/vols/backups/data-20200101-000002.tar.gz || die "backup.sh keeps the newest 2"
lf undo -s box -y >/dev/null 2>&1 && { lf volumes vols | has 'scheduled backups: none'; } || die "undo stops the schedule"
lf volume backup vols --schedule daily >/dev/null 2>&1 || die "volume backup --schedule daily"
pass "scheduled backups: a crontab line, backup.sh keeps the newest, undo stops it"
# Offsite: the deploy user copies to itself over ssh, once it has a key the target takes.
lf volume backup vols --schedule daily --offsite deploy@127.0.0.1:offsite >"$WORK/off.log" 2>&1 && has "cannot log in to deploy@127.0.0.1" "$WORK/off.log" || { cat "$WORK/off.log"; die "--offsite says when the server cannot log in"; }
srv sh -c 'cd /opt/landfall/apps/vols/backups && su deploy -s /bin/sh -c "sh backup.sh"' >"$WORK/off.log" 2>&1 || true; has 'failed: offsite' "$WORK/off.log" || { cat "$WORK/off.log"; die "a failed offsite copy is its status line"; }
srv su deploy -s /bin/sh -c 'cp ~/.ssh/authorized_keys ~/.ssh/ak.e2e && ssh-keygen -q -t ed25519 -N "" -f ~/.ssh/id_ed25519 && cat ~/.ssh/id_ed25519.pub >> ~/.ssh/authorized_keys'
srv sh -c 'cd /opt/landfall/apps/vols/backups && su deploy -s /bin/sh -c "sh backup.sh"' | has ' ok$' || die "backup.sh copies offsite"
[ "$(srv sh -c 'ls ~deploy/offsite | grep -c "^data-.*\.tar\.gz$"')" = "$(srv sh -c 'ls /opt/landfall/apps/vols/backups | grep -c "^data-.*\.tar\.gz$"')" ] || die "offsite mirrors the backups"
{ lf volumes vols | has 'offsite deploy@127.0.0.1:offsite'; } || die "volumes shows the offsite target"
srv su deploy -s /bin/sh -c 'rm -rf ~/offsite ~/.ssh/id_ed25519 ~/.ssh/id_ed25519.pub && mv ~/.ssh/ak.e2e ~/.ssh/authorized_keys'
pass "scheduled backups mirror to an offsite target, a failed copy shows in the status line"
lf apps rm vols -y >/dev/null 2>&1
srv sh -c 'ls /opt/landfall/apps/vols/backups/data-*.tar.gz' >/dev/null && ! srv test -e /opt/landfall/apps/vols/app.json || die "rm keeps backups"
! srv sh -c 'crontab -u deploy -l 2>/dev/null | grep -q "landfall backup vols:"' || die "rm stops scheduled backups"
lf deploy -n vols --no-domain -y >/dev/null 2>&1 && { lf volumes vols | has 'newest'; } || die "an app deployed again finds its backups"
lf apps rm vols --volumes -y >/dev/null 2>&1 && ! { srv docker volume ls -q | has -x vols_data; } && ! srv test -e /opt/landfall/apps/vols/app.json || die "rm --volumes deletes the volumes"
srv sh -c 'ls /opt/landfall/apps/vols/backups/data-*-before-rm.tar.gz' >/dev/null || die "rm --volumes keeps the backups, one more of each volume"
lf undo -s box -y >/dev/null 2>&1 && srv docker volume ls -q | has -x vols_data || die "undo of rm --volumes brings the volume back"
srv docker volume rm vols_data >/dev/null && srv rm -rf /opt/landfall/apps/vols
pass "apps rm keeps backups with the volumes; --volumes deletes the volumes, undo brings them back"
# A folder left out of the upload, named like an empty volume, fills it with --fill-volumes; one with data stays.
mkdir -p "$WORK/fill/data" && cd "$WORK/fill" && echo one > data/hi && echo '{"exclude":["/data/"]}' > .landfall.json
printf 'services:\n  app:\n    image: busybox:1.37\n    command: sleep 3600\n    volumes: [data:/data]\nvolumes:\n  data:\n' > compose.yaml
lf deploy -n fill --no-domain -y >"$WORK/fill.log" 2>&1 && has -- "--fill-volumes" "$WORK/fill.log" || { cat "$WORK/fill.log"; die "deploy says how to fill"; }
fill() { srv docker run --rm -v fill_data:/v busybox:1.37 cat /v/hi 2>/dev/null || true; }
[ -z "$(fill)" ] || die "no fill without --fill-volumes"
lf deploy -n fill --no-domain --fill-volumes -y >"$WORK/fill.log" 2>&1 && [ "$(fill)" = one ] || { cat "$WORK/fill.log"; die "deploy --fill-volumes"; }
echo two > data/hi
lf deploy -n fill --no-domain --fill-volumes -y >/dev/null 2>&1 && [ "$(fill)" = one ] || die "--fill-volumes leaves a volume with data alone"
lf apps rm fill --volumes -y >/dev/null 2>&1
pass "deploy --fill-volumes fills an empty volume from its left-out folder, only while empty"
# Volumes live in the app's folder.
mkdir -p "$WORK/vdir" && cd "$WORK/vdir"
printf 'services:\n  app:\n    image: busybox:1.37\n    command: sleep 3600\n    volumes: [data:/data]\nvolumes:\n  data:\n' > compose.yaml
vd=/opt/landfall/apps/vdir/volumes/data
lf deploy -n vdir --no-domain -y >"$WORK/vdir.log" 2>&1 || { cat "$WORK/vdir.log"; die "deploy vdir"; }
[ "$(srv docker volume inspect -f '{{index .Options "device"}}' vdir_data)" = $vd ] || die "the volume lives in the app's folder"
srv docker exec vdir-app-1 sh -c 'echo new > /data/hi' && [ "$(srv cat $vd/hi)" = new ] || die "the container writes into the folder"
lf deploy -n vdir --no-domain -y >"$WORK/vdir.log" 2>&1 && [ "$(srv cat $vd/hi)" = new ] || { cat "$WORK/vdir.log"; die "a redeploy keeps it"; }
lf volumes vdir | has "/opt/landfall/apps/vdir/volumes" || die "lf volumes names the folder"
lf rollback vdir -y >/dev/null 2>&1 && lf undo -s box -y >/dev/null 2>&1 && [ "$(srv docker exec vdir-app-1 cat /data/hi)" = new ] || die "rollback and undo keep the folder's volume"
lf apps rm vdir -y >/dev/null 2>&1 && [ "$(srv cat $vd/hi)" = new ] && ! srv test -e /opt/landfall/apps/vdir/app.json || die "apps rm keeps the folder's volume"
lf deploy -n vdir --no-domain -y >/dev/null 2>&1 && [ "$(srv docker exec vdir-app-1 cat /data/hi)" = new ] || die "an app deployed again finds its volume"
lf apps rm vdir --volumes -y >/dev/null 2>&1 && [ "$(srv ls /opt/landfall/apps/vdir)" = backups ] && ! { srv docker volume ls -q | has -x vdir_data; } || die "apps rm --volumes deletes the folder, all but its backups"
srv rm -rf /opt/landfall/apps/vdir
pass "volumes live in the app's folder: an older one moves in, rollback, undo and rm keep it"
# A port published on the server is refused before anything changes.
mkdir -p "$WORK/leaky" && cd "$WORK/leaky"
printf 'services:\n  db:\n    image: busybox:1.37\n    command: sleep 3600\n    ports: ["5433:5432"]\n  web:\n    image: traefik/whoami:v1.11\n    x-landfall: { port: 80 }\n' > compose.yaml
out=$(lf deploy -d leaky.test --no-save -y 2>&1) && die "deploy publishes a port"
{ has "publishes 5433:5432" <<<"$out" && ! srv test -e /opt/landfall/apps/leaky; } || { echo "$out"; die "published port refused"; }
pass "a published port is refused before any change"
# A Compose project started by hand behind landfall's Traefik, adopted.
srv sh -c 'mkdir -p /srv/ext2 && cd /srv/ext2 && cat > compose.yaml <<"EOF"
services:
  web:
    image: traefik/whoami:v1.11
    networks: [web]
    labels:
      - traefik.enable=true
      - traefik.docker.network=web
      - traefik.http.routers.ext2.rule=Host(`ext2.test`)
      - traefik.http.routers.ext2.entrypoints=websecure
      - traefik.http.routers.ext2.tls=true
networks:
  web:
    external: true
EOF
docker compose up -d >/dev/null 2>&1'
expect ext2.test / Hostname
{ lf ls | has "lf adopt"; } || die "ls offers adopt"
lf adopt ext2 -y >/dev/null 2>&1 || die "adopt"
{ lf ls | has -E 'ext2.*Up' && lf apps info ext2 | has /srv/ext2; } || die "adopted app listed"
lf restart ext2 -y >/dev/null 2>&1 || die "restart adopted"
expect ext2.test / Hostname
lf deploy -n ext2 --no-save -y >/dev/null 2>&1 && die "deploy over an adopted app"
lf apps rm ext2 -y >/dev/null 2>&1 || die "forget adopted"
{ srv test -f /srv/ext2/compose.yaml && ! srv test -e /opt/landfall/apps/ext2; } || die "rm forgets, keeps its folder"
pass "adopt makes a hand-run project an app; rm forgets it and keeps its folder"
# A plain compose.yaml (no x-landfall): the HTTP ports it publishes or exposes are routed, the rest stays inside.
mkdir -p "$WORK/auto" && cd "$WORK/auto"
cat > compose.yaml <<'EOF'
services:
  web:
    image: traefik/whoami:v1.11
    ports: ["8080:80"]
  api:
    image: traefik/whoami:v1.11
    command: ["--port", "9000", "--name", "api"]
    expose: ["9000"]
  db:
    image: busybox:1.37
    command: sleep 3600
    ports: ["5432:5432"]
EOF
cp compose.yaml "$WORK/auto.orig"
out=$(lf deploy -d auto.test -y 2>&1) || { echo "$out"; die "deploy plain compose"; }
{ has "web:80" <<<"$out" && has "api.auto.test" <<<"$out" && ! has "db:5432" <<<"$out"; } || { echo "$out"; die "deploy prints the route plan"; }
expect auto.test / Hostname
expect api.auto.test / "Name: api"
{ [ -z "$(srv docker port auto-web-1)" ] && [ -z "$(srv docker port auto-db-1)" ] && cmp -s compose.yaml "$WORK/auto.orig"; } \
  || die "published ports stay local, compose.yaml untouched"
pass "a plain compose.yaml is routed: main port on the domain, others on subdomains, nothing published"
# Leaving landfall: the release runs with plain docker compose.
srv sh -c 'cd /opt/landfall/apps/auto/current && docker compose up -d --force-recreate >/dev/null 2>&1' || die "docker compose up in current"
expect api.auto.test / "Name: api"
pass "docker compose up -d in current runs the app without landfall"
lf apps rm auto -y >/dev/null 2>&1
# A private port: never routed, reached with lf tunnel <app> <name>.
mkdir -p "$WORK/priv" && cd "$WORK/priv"
cat > compose.yaml <<'EOF'
services:
  web:
    image: busybox:1.37
    command: sh -c 'mkdir -p /a /b && echo app > /a/index.html && mkdir -p /b/admin && echo admin > /b/admin/index.html && httpd -p 80 -h /a && httpd -f -p 9000 -h /b'
    x-landfall: { port: 80, private: { admin: { port: 9000, path: /admin/ } } }
  ops:
    image: busybox:1.37
    command: sh -c 'mkdir -p /c && echo ops > /c/index.html && httpd -f -p 9100 -h /c'
    x-landfall: { private: { ops: 9100 } }
EOF
out=$(lf deploy -d priv.test --no-save -y 2>&1) || { echo "$out"; die "deploy private port"; }
has "lf tunnel <app> admin" <<<"$out" || { echo "$out"; die "deploy lists the private port"; }
expect priv.test / app
node "$ROOT/dist/cli.mjs" tunnel priv admin -l 18099 >"$WORK/tunnel.log" 2>&1 &
TUNNEL_PID=$!
for _ in $(seq 1 30); do curl -s http://127.0.0.1:18099/admin/ | has admin && break; sleep 0.5; done
got=$(curl -s http://127.0.0.1:18099/admin/ || true); kill $TUNNEL_PID 2>/dev/null || true; wait $TUNNEL_PID 2>/dev/null || true
[ "$got" = admin ] || { cat "$WORK/tunnel.log"; die "lf tunnel <app> <private name>"; }
has "localhost:18099/admin/" "$WORK/tunnel.log" || { cat "$WORK/tunnel.log"; die "lf tunnel prints the private port's path"; }
pass "a private port is not routed, lf tunnel priv admin opens it at its path"
# A service reached only privately: its name opens its private port, though its image exposes none.
node "$ROOT/dist/cli.mjs" tunnel priv ops -l 18098 >"$WORK/tunnel.log" 2>&1 &
TUNNEL_PID=$!
for _ in $(seq 1 30); do curl -s http://127.0.0.1:18098/ | has ops && break; sleep 0.5; done
got=$(curl -s http://127.0.0.1:18098/ || true); kill $TUNNEL_PID 2>/dev/null || true; wait $TUNNEL_PID 2>/dev/null || true
[ "$got" = ops ] || { cat "$WORK/tunnel.log"; die "lf tunnel <app> <private service>"; }
pass "lf tunnel priv ops opens the private port of a service with no routed one"
# An app the server does not have: a landfall error naming its apps, never a raw cd error.
out=$(lf logs prvi -n 5 2>&1) && die "logs of a missing app fails"
{ has "no app prvi" <<<"$out" && has "did you mean priv? lf logs priv -n 5" <<<"$out" && ! has "No such file" <<<"$out"; } || { echo "$out"; die "logs of a missing app"; }
out=$(lf tunnel prvi admin 2>&1) && die "tunnel to a missing app fails"
has "no app prvi" <<<"$out" || { echo "$out"; die "tunnel to a missing app"; }
pass "a missing app names the server's apps and the close one"
lf apps rm priv -y >/dev/null 2>&1
cd "$WORK"
fi

if want domains; then echo "== password, domains, free address"
lf auth who -u bob -p secretpw1 >/dev/null
for _ in $(seq 1 20); do [ "$(code who.test)" = 401 ] && break; sleep 1; done
[ "$(code who.test)" = 401 ] || die "auth asks for a login"; pass "auth asks for a login"
[ "$(code who.test -u bob:secretpw1)" = 200 ] || die "auth lets bob in"; pass "auth lets bob in"
# The login page: a plugin landfall loads into its Traefik, a session cookie in place of the prompt.
lf auth who --form -y || die "auth --form"
page() { code who.test "$@" -H 'Accept: text/html'; }
for _ in $(seq 1 30); do [ "$(page)" = 303 ] && break; sleep 1; done
[ "$(page)" = 303 ] || { srv docker logs --tail 20 traefik; page; die "a browser without a session goes to the login page"; }
[ "$(code who.test)" = 401 ] || die "a client without a login gets 401"
[ "$(code who.test -u bob:secretpw1)" = 200 ] || die "basic auth still works next to the page"
[ "$(code who.test -u bob:wrong)" = 401 ] || die "basic auth refuses a wrong password next to the page"
[ "$(code who.test /.landfall/login)" = 200 ] || die "the login page answers"
[ "$(code who.test /.landfall/login -d 'user=bob&password=wrong')" = 401 ] || die "the page refuses a wrong password"
[ "$(code who.test /.landfall/login -d 'user=bob&password=secretpw1' -H 'Sec-Fetch-Site: cross-site')" = 403 ] || die "the page refuses a login from another site"
jar="$WORK/login.jar"; rm -f "$jar"
[ "$(code who.test '/.landfall/login?to=%2Fa' -c "$jar" -d 'user=bob&password=secretpw1')" = 303 ] || die "the page logs bob in"
[ "$(code who.test -b "$jar")" = 200 ] || die "the session opens the app"
seen=$(curl -sk --max-time 10 -b "$jar" -H 'Authorization: Bearer abc' --resolve "who.test:$HTTPS_PORT:127.0.0.1" "https://who.test:$HTTPS_PORT/")
{ has "Bearer abc" <<<"$seen" && ! has "__Host-landfall" <<<"$seen"; } || { echo "$seen"; die "the app gets its own Authorization header and never the session"; }
[ "$(page -H 'Cookie: __Host-landfall=626f62.9999999999.00')" = 303 ] || die "a forged session is refused"
pass "auth --form: login page, session, basic auth for clients"
lf traefik setup -y >/dev/null 2>&1 || die "traefik setup with the login page"
for _ in $(seq 1 20); do [ "$(code who.test -b "$jar")" = 200 ] && break; sleep 1; done
[ "$(code who.test -b "$jar")" = 200 ] || die "traefik setup keeps the login page"; pass "traefik setup keeps the login page"
lf auth who -u bob -p secretpw2 >/dev/null || die "a new password"
for _ in $(seq 1 20); do [ "$(code who.test -b "$jar")" = 401 ] && break; sleep 1; done
[ "$(code who.test -b "$jar")" = 401 ] || die "a new password ends the sessions"; pass "a new password ends the sessions"
lf auth who --no-form || die "auth --no-form"
for _ in $(seq 1 20); do [ "$(page)" = 401 ] && break; sleep 1; done
[ "$(page)" = 401 ] || die "auth --no-form brings the prompt back"; pass "auth --no-form brings the prompt back"
lf auth who --off -y >/dev/null
for _ in $(seq 1 20); do [ "$(code who.test)" = 200 ] && break; sleep 1; done
[ "$(code who.test)" = 200 ] || die "auth --off"; pass "auth --off makes it public again"
mkdir -p "$WORK/formapp/dist" && echo '<h1>form app</h1>' > "$WORK/formapp/dist/index.html"
out=$(cd "$WORK/formapp" && lf deploy -d form.test --auth-form -y 2>&1) && die "deploy --auth-form without a login"
has "has no login to ask for" <<<"$out" || { echo "$out"; die "deploy --auth-form says that a login is missing"; }
(cd "$WORK/formapp" && lf deploy -d form.test --auth-user bob --auth-password secretpw1 --auth-form -y) || die "deploy --auth-form"
fpage() { code form.test -H 'Accept: text/html'; }
for _ in $(seq 1 30); do [ "$(fpage)" = 303 ] && break; sleep 1; done
[ "$(fpage)" = 303 ] || die "deploy --auth-form asks on the login page"
(cd "$WORK/formapp" && lf deploy -y) || die "redeploy with a login page"
[ "$(fpage)" = 303 ] || die "a redeploy keeps the login page"; pass "deploy --auth-form: the login page from the first release on, a redeploy keeps it"
# Logins in .landfall.json, their password a variable: of the shell, else of the folder's .env.
(cd "$WORK/formapp" && node -e '
  const fs = require("fs"), p = JSON.parse(fs.readFileSync(".landfall.json", "utf8"));
  p.auth = { users: [{ user: "carl", password: "${E2E_CARL}" }], form: true };
  fs.writeFileSync(".landfall.json", JSON.stringify(p, null, 2));') || die "write auth to .landfall.json"
out=$(cd "$WORK/formapp" && lf deploy -y 2>&1) && die "deploy with a new login whose variable is not set"
has "E2E_CARL" <<<"$out" || { echo "$out"; die "deploy names the variable that is not set"; }
echo 'E2E_CARL=carlspw12' > "$WORK/formapp/.env"
(cd "$WORK/formapp" && lf deploy -y) || die "deploy with a login of .landfall.json"
for _ in $(seq 1 20); do [ "$(code form.test -u carl:carlspw12)" = 200 ] && break; sleep 1; done
[ "$(code form.test -u carl:carlspw12)" = 200 ] || die "a login of .landfall.json gets in"
[ "$(code form.test -u bob:secretpw1)" = 200 ] || die "a login of .landfall.json leaves the others"
has 'E2E_CARL' < "$WORK/formapp/.landfall.json" || die ".landfall.json keeps the variable"
pass "a login of .landfall.json, its password from .env"
rm "$WORK/formapp/.env"
(cd "$WORK/formapp" && lf deploy -y) || die "deploy without the variable of a login the app has"
[ "$(code form.test -u carl:carlspw12)" = 200 ] || die "a login stays without its variable"; pass "a login stays when its variable is not set"
lf domains who --add who2.test >/dev/null 2>&1
expect who2.test / "Hostname"
{ lf domains who --json | has '"who2.test"'; } || die "domains lists the new one"; pass "domains --add"
lf domains who --redirect who2.test >/dev/null 2>&1 || die "domains --redirect"
loc() { curl -sk -o /dev/null -w '%{http_code} %{redirect_url}' --max-time 10 --resolve "$1:$HTTPS_PORT:127.0.0.1" "https://$1:$HTTPS_PORT$2"; }
for _ in $(seq 1 20); do [ "$(loc who2.test '/a/b?c=1')" = "301 https://who.test/a/b?c=1" ] && break; sleep 1; done
[ "$(loc who2.test '/a/b?c=1')" = "301 https://who.test/a/b?c=1" ] || { loc who2.test '/a/b?c=1'; die "redirect host answers 301 to the first domain"; }
{ lf domains who --json | tr -d ' \n' | has '"redirects":\[{"domain":"who2.test"'; } || die "domains --json lists redirects"
lf domains who --add who2.test >/dev/null 2>&1
for _ in $(seq 1 20); do [ "$(code who2.test)" = 200 ] && break; sleep 1; done
[ "$(code who2.test)" = 200 ] || die "--add turns a redirect back into a domain"; pass "domains --redirect: 301 with path and query, --add serves it again"
# A server redirect: no app behind the host, Traefik's file provider answers.
lf redirect add old.test https://who.test/docs -y >/dev/null 2>&1 || die "redirect add"
for _ in $(seq 1 20); do [ "$(loc old.test '/a?b=1')" = "301 https://who.test/docs/a?b=1" ] && break; sleep 1; done
[ "$(loc old.test '/a?b=1')" = "301 https://who.test/docs/a?b=1" ] || { loc old.test '/a?b=1'; die "server redirect answers 301 with path and query"; }
{ lf redirects --json | tr -d ' \n' | has '"host":"old.test","to":"https://who.test/docs"'; } || die "redirects --json"
lf redirect rm old.test -y >/dev/null 2>&1 || die "redirect rm"
for _ in $(seq 1 20); do [ "$(loc old.test /)" != "301 https://who.test/docs/" ] && break; sleep 1; done
[ "$(loc old.test /)" != "301 https://who.test/docs/" ] || die "redirect rm stops the redirect"
lf undo -y >/dev/null 2>&1 || die "undo of redirect rm"
for _ in $(seq 1 20); do [ "$(loc old.test /)" = "301 https://who.test/docs/" ] && break; sleep 1; done
[ "$(loc old.test /)" = "301 https://who.test/docs/" ] || die "undo brings the redirect back"
# An app that takes the host over takes it off the server's redirects.
lf domains who --add old.test -y >/dev/null 2>&1 || die "an app claims a server redirect's host"
{ lf redirects --json | has '"old.test"'; } && die "the claimed host left the server redirects"
lf domains who --rm old.test -y >/dev/null 2>&1
pass "redirect add/rm: 301 with path and query, undo, an app claims the host"
# A compose project of the user's own, routed by the same Traefik.
docker exec "$NAME" docker run -d --name ext-web-1 --label com.docker.compose.project=ext --label com.docker.compose.project.working_dir=/root/ext \
  --label 'traefik.http.routers.ext.rule=Host(`ext.test`)' busybox:1.37 sleep 3600 >/dev/null
out=$(lf ls 2>&1); { has "not deployed by landfall" <<<"$out" && has "ext.test" <<<"$out" && has "/root/ext" <<<"$out"; } || { echo "$out"; die "ls shows other containers"; }
{ lf ls --json --others | has '"ext.test"'; } || die "ls --json --others"
out=$(lf domains who --add ext.test 2>&1); { has "also routed to ext" <<<"$out"; } || { echo "$out"; die "taken by another container warns"; }
lf domains who --rm ext.test -y >/dev/null 2>&1
docker exec "$NAME" docker rm -f ext-web-1 >/dev/null
pass "apps list shows containers landfall did not deploy, their domains warn"
mkdir -p "$WORK/free" && cd "$WORK/free" && echo '<h1>free</h1>' > index.html
lf deploy -y >/dev/null
free=$(node --input-type=module -e 'console.log(JSON.parse((await import("node:fs")).readFileSync(".landfall.json", "utf8")).domains[0])')
[[ "$free" == free.127-0-0-1.sslip.io ]] || die "no domain gives an sslip.io address (got $free)"
expect "$free" / free
pass "deploy without a domain uses $free"
{ grep -q '"path": ".*'"$(basename "$WORK")"'/free"' "$LANDFALL_CONFIG_DIR/projects.json"; } || die "project remembered"; pass "project remembered"
cd "$WORK"
fi

if want main; then echo "== main domain"
lf server domain box box.test >/dev/null 2>&1 || die "server domain"
lf server domain box --add other.test >/dev/null 2>&1 || die "server domain --add"
{ lf server config box --json | tr -d ' \n' | has '"domains":\["box.test","other.test"\]'; } || die "main domains remembered"; pass "main domains remembered, first is primary"
lf server domain box --primary other.test >/dev/null 2>&1 && lf server domain box --primary box.test >/dev/null 2>&1
{ lf server domain box --json | has '"primary": true'; } || die "server domain --json"
lf server domain box --rm other.test >/dev/null 2>&1 && die "server domain --rm without -y"
lf server domain box --rm other.test -y >/dev/null 2>&1
{ lf server config box --json | tr -d ' \n' | has '"domains":\["box.test"\]'; } || die "server domain --rm"; pass "server domain --add/--primary/--rm"
mkdir -p "$WORK/main" && cd "$WORK/main" && echo '<h1>main</h1>' > index.html
lf deploy -y >/dev/null
expect main.box.test / main
pass "deploy with a main domain serves <app>.<domain>"
lf domains main --add @ -y >/dev/null 2>&1 || die "domains --add @"
expect box.test / main
pass "domains --add @ serves the main domain"
mkdir -p "$WORK/apex" && cd "$WORK/apex" && echo '<h1>apex</h1>' > index.html
lf deploy -d @ -y >/dev/null 2>&1 || die "deploy -d @ takes the main domain"
expect box.test / apex
{ ! lf domains main --json | has '"box.test"' && lf domains main --json | has '"main.box.test"'; } || die "main hands box.test over"
pass "deploy -d @ moves the main domain, the old app keeps its others"
lf domains apex --rm @ -y >/dev/null 2>&1 || die "domains --rm the only domain"
lf deploy -y >/dev/null 2>&1 || die "redeploy an app with no domain"
{ [ "$(code box.test)" = 404 ] && [ -n "$(docker exec "$NAME" docker ps -q --filter label=landfall.app=apex)" ] && ! lf domains apex --json | has '"box.test"'; } \
  || die "app without domains stays up, unrouted"; pass "domains --rm takes the main domain off an app, redeploys keep it unrouted"
lf domains apex --add apex2.test >/dev/null 2>&1 && lf domains main --add @ -y >/dev/null 2>&1 || die "move back"
expect box.test / main
{ ! grep -q '"box.test"' .landfall.json; } || die "move updates the old app's .landfall.json"
# A checkout that still lists it (a teammate's, an old commit) must not take it back.
sed -i.bak 's/"apex2.test"/"apex2.test", "box.test"/' .landfall.json
out=$(lf deploy -y 2>&1) && die "redeploy from .landfall.json takes the domain back"
{ has "deploy with -d" <<<"$out"; } || { echo "$out"; die "redeploy hint"; }; pass ".landfall.json domains never move"
lf apps rm apex -y >/dev/null
cd "$WORK/main"
lf domains main --add extra >/dev/null 2>&1
{ lf domains main --json | has '"extra.box.test"'; } || die "domains --add extra"; pass "domains --add extra means extra.box.test"
lf traefik setup --dashboard traefik --dashboard-password dashpw1 >/dev/null 2>&1 || die "traefik dashboard"
for _ in $(seq 1 20); do [ "$(code traefik.box.test)" = 401 ] && break; sleep 1; done
[ "$(code traefik.box.test)" = 401 ] || die "dashboard at traefik.<domain> asks for a login"
[ "$(code traefik.box.test -u admin:dashpw1)" != 401 ] || die "dashboard lets admin in"
pass "traefik dashboard at traefik.box.test"
lf traefik setup >/dev/null 2>&1
{ docker exec "$NAME" grep -q traefik.box.test /opt/landfall/traefik/docker-compose.yml; } || die "dashboard kept on re-run"; pass "traefik setup keeps the dashboard"
lf traefik setup --dashboard off >/dev/null 2>&1
{ ! docker exec "$NAME" grep -q traefik.box.test /opt/landfall/traefik/docker-compose.yml; } || die "dashboard off"; pass "--dashboard off removes it"
lf apps rm main -y >/dev/null
lf server domain box --clear -y >/dev/null
cd "$WORK"
fi

if want updates; then echo "== os and updates"
{ lf info --json | has '"id": "alpine"'; } || die "server info detects the os"; pass "server info detects alpine"
out=$(lf updates --no-refresh --json) || die "updates"
{ echo "$out" | has '"mgr": "apk"' && echo "$out" | has '"name": "traefik"'; } || { echo "$out" | head -40; die "updates lists packages and images"; }
pass "updates lists apk packages and images"
{ echo "$out" | has 'built on the server: redeploy to rebuild'; } || { echo "$out" | head -60; die "updates marks images built on the server"; }
pass "updates marks images built on the server"
fi

if want stats; then echo "== stats"
out=$(lf stats --json) || die "stats"
{ echo "$out" | has '"docker": true' && echo "$out" | has '"name": "traefik"' && echo "$out" | has '"cpus": '; } || { echo "$out" | head -60; die "stats lists host and containers"; }
pass "stats lists host and containers"
{ lf stats 2>&1 | has Containers; } || die "stats prints"; pass "stats prints"
out=$(lf disk --json) || die "disk"
{ echo "$out" | has '"type": "Images"' && echo "$out" | has '"logs"'; } || { echo "$out" | head -60; die "disk sums up docker"; }
pass "disk sums up docker"
fi

if want traffic; then echo "== traffic, certs, check"
{ docker exec "$NAME" docker inspect traefik | has 'accesslog.format=json'; } || die "traefik logs json"; pass "traefik writes a json access log"
get app.test /nope >/dev/null; get app.test / >/dev/null
out=$(lf traffic --since 1h --json) || die "traffic"
{ echo "$out" | node -e 'const t = JSON.parse(require("fs").readFileSync(0, "utf8")); const a = t.apps.find((s) => s.app === "app"); process.exit(t.format === "json" && a && a.requests >= 2 && a.classes["4xx"] >= 1 ? 0 : 1)'; } || { echo "$out" | head -60; die "traffic counts app's requests"; }
pass "traffic counts app's requests"
{ lf traffic app --since 1h 2>&1 | has /nope; } || die "traffic app lists the failing path"; pass "traffic app lists the failing path"
out=$(lf certs --json) || die "certs"
{ echo "$out" | node -e 'const r = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exit(r.domains.some((d) => d.domain === "app.test" && d.cert?.path?.endsWith("cert.pem") && d.cert.days > 0) ? 0 : 1)'; } || { echo "$out" | head -60; die "certs finds the file certificate"; }
pass "certs finds app.test's certificate"
out=$(lf check app.test --resolve "127.0.0.1:$HTTPS_PORT" --json) && die "check fails on a self-signed certificate"
{ echo "$out" | has '"status": 200' && echo "$out" | has '"valid": false'; } || { echo "$out"; die "check reads status and certificate"; }
pass "check: status 200, self-signed certificate fails"
fi

if want prune; then echo "== prune"
junk=$(printf 'FROM scratch\nLABEL junk=%s\n' "$RANDOM" | docker exec -i "$NAME" docker build -q - 2>/dev/null | tail -n1)
[ -n "$junk" ] || die "build a dangling image"
out=$(lf prune --dry-run --json) || die "prune --dry-run"
{ echo "$out" | node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); const id = process.argv[1]; process.exit(p.images.some((i) => i.id === id && !i.keep) && p.images.some((i) => i.keep === "used") && !p.images.some((i) => !i.keep && i.tags.some((t) => /^app-/.test(t))) ? 0 : 1)' "$junk"; } \
  || { echo "$out" | tail -60; die "prune plan: dangling goes, used and built images stay"; }
pass "prune plan: dangling goes, used and built images stay"
lf prune -y >/dev/null 2>&1 || die "prune"
{ ! docker exec "$NAME" docker image inspect "$junk" >/dev/null 2>&1; } || die "prune removes the dangling image"
{ docker exec "$NAME" docker image ls --format '{{.Repository}}' | grep -q '^app-'; } || die "prune keeps built images"
{ lf history 2>&1 | has "pruned"; } || die "prune is journaled"
pass "prune removes unused images, keeps built images, journals it"
log=$(docker exec "$NAME" sh -c 'docker inspect -f "{{.LogPath}}" $(docker ps -q | head -n1)')
docker exec "$NAME" sh -c "head -c 200000 /dev/zero >> '$log' && : > '$log.1'"
out=$(lf prune --logs --dry-run --json) || die "prune --logs --dry-run"
# deploy has no sudo here: no log sizes in the plan, emptying them goes through root's key login.
{ echo "$out" | node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exit(p.logs && !p.logs.root && p.logs.size === 0 ? 0 : 1)'; } || { echo "$out"; die "prune plan: no log sizes without root"; }
lf prune --logs -y >/dev/null 2>&1 || die "prune --logs"
[ "$(docker exec "$NAME" stat -c %s "$log")" -lt 200000 ] || die "prune --logs empties container logs"
{ ! docker exec "$NAME" test -e "$log.1"; } || die "prune --logs removes rotated logs"
{ lf history 2>&1 | has "container logs and the journal"; } || die "prune --logs is journaled"
pass "prune --logs empties container logs, journals it"
# As root the plan measures the logs, and emptying them needs no second login.
lf server add rootbox --host 127.0.0.1 --port "$SSH_PORT" --user root -i "$WORK/key" >/dev/null 2>&1 || die "server add rootbox"
docker exec "$NAME" sh -c "head -c 200000 /dev/zero >> '$log'"
out=$(lf prune --logs --dry-run --json -s rootbox) || die "prune --logs --dry-run as root"
{ echo "$out" | node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); process.exit(p.logs && p.logs.root && p.logs.size >= 200000 ? 0 : 1)'; } || { echo "$out"; die "prune plan as root: log sizes"; }
lf prune --logs -y -s rootbox >/dev/null 2>&1 || die "prune --logs as root"
[ "$(docker exec "$NAME" stat -c %s "$log")" -lt 200000 ] || die "prune --logs as root empties container logs"
lf server rm rootbox -y >/dev/null 2>&1
pass "prune --logs as root: sizes in the plan, logs emptied"
# Unused networks go, landfall's stays; --volumes deletes unowned volumes, keeps an app's.
docker exec "$NAME" sh -c 'docker network create junknet && docker volume create junkvol && docker volume create --label com.docker.compose.project=app appvol' >/dev/null
# What lf apps rm --volumes leaves: a folder with only the removed app's backups.
docker exec "$NAME" sh -c 'mkdir -p /opt/landfall/apps/gone/backups && head -c 4096 /dev/urandom > /opt/landfall/apps/gone/backups/data-20200101-000000.tar.gz && chown -R deploy /opt/landfall/apps/gone'
out=$(lf prune --volumes --dry-run --json) || die "prune --volumes --dry-run"
{ echo "$out" | node -e 'const p = JSON.parse(require("fs").readFileSync(0, "utf8")); const v = (n) => p.volumes.find((x) => x.name === n); process.exit(p.networks.includes("junknet") && !p.networks.includes("web") && v("junkvol") && !v("junkvol").keep && v("appvol")?.keep === "app" && p.leftovers.some((l) => l.app === "gone") ? 0 : 1)'; } \
  || { echo "$out" | tail -40; die "prune plan: junk network and volume and a removed app's backups go, the app's volume stays"; }
lf prune --volumes -y >/dev/null 2>&1 || die "prune --volumes"
{ ! docker exec "$NAME" docker network inspect junknet >/dev/null 2>&1 && docker exec "$NAME" docker network inspect web >/dev/null 2>&1; } || die "prune removes unused networks, keeps web"
{ ! docker exec "$NAME" docker volume inspect junkvol >/dev/null 2>&1 && docker exec "$NAME" docker volume inspect appvol >/dev/null 2>&1; } || die "prune --volumes removes junkvol, keeps appvol"
[ -z "$(docker exec "$NAME" sh -c 'for d in /opt/landfall/apps/*/; do [ -e "$d/app.json" ] || echo "$d"; done')" ] || die "prune --volumes deletes a removed app's backups"
docker exec "$NAME" docker volume rm appvol >/dev/null
pass "prune removes unused networks and with --volumes unowned volumes and removed apps' backups"
fi

if want system; then echo "== system"
# deploy has no sudo here: root's keys and daemon.json come through root's key login.
out=$(lf system -s box --json) || die "system --json"
{ echo "$out" | has '"init": "openrc"' && echo "$out" | has '"mine": true' && echo "$out" | has '"driver": "json-file"'; } || { echo "$out" | head -60; die "system lists init, keys, docker logs"; }
pass "system lists init, keys and docker logs"
ssh-keygen -q -t ed25519 -N "" -C e2e-extra -f "$WORK/extra" </dev/null
lf keys add "$WORK/extra.pub" --user root -s box >/dev/null 2>&1 || die "keys add"
{ docker exec "$NAME" grep -q e2e-extra /root/.ssh/authorized_keys; } || die "keys add writes the key"; pass "keys add"
lf keys rm e2e-extra -s box -y >/dev/null 2>&1 || die "keys rm"
{ ! docker exec "$NAME" grep -q e2e-extra /root/.ssh/authorized_keys; } || die "keys rm drops the key"
lf undo -s box -y >/dev/null 2>&1 || die "undo keys rm"
{ docker exec "$NAME" grep -q e2e-extra /root/.ssh/authorized_keys; } || die "undo puts the key back"; pass "keys rm, undo puts it back"
out=$(lf keys rm "$(ssh-keygen -lf "$WORK/key.pub" | awk '{print $2}')" --user root -s box -y 2>&1) && die "keys rm own key refused"
{ grep -q "this machine logs in with" <<<"$out"; } || die "keys rm own key refused: $out"; pass "keys rm refuses this machine's key"
old=$(docker exec "$NAME" hostname)
lf hostname e2e-box -s box >/dev/null 2>&1 || die "hostname"
[ "$(docker exec "$NAME" hostname)" = e2e-box ] || die "hostname changes the name"
lf undo -s box -y >/dev/null 2>&1 || die "undo hostname"
[ "$(docker exec "$NAME" hostname)" = "$old" ] || die "undo restores the host name"; pass "hostname, undo restores it"
lf log-limit 10m --files 2 -s box >/dev/null 2>&1 || die "log-limit"
{ docker exec "$NAME" grep -q '"max-size": *"10m"' /etc/docker/daemon.json; } || die "log-limit writes daemon.json"
{ lf system -s box --json | has '"maxSize": "10m"'; } || die "system shows the limit"
lf undo -s box -y >/dev/null 2>&1 || die "undo log-limit"
{ ! docker exec "$NAME" grep -qs max-size /etc/docker/daemon.json; } || die "undo restores daemon.json"; pass "log-limit, undo restores daemon.json"
# deploy gets sudo with a password: root work then goes through it, given by $LANDFALL_SUDO_PASSWORD.
shadow=$(docker exec "$NAME" grep '^deploy:' /etc/shadow)
docker exec "$NAME" sh -c 'apk add -q sudo >/dev/null && echo deploy:e2e-sudo | chpasswd 2>/dev/null && echo "deploy ALL=(ALL) ALL" > /etc/sudoers.d/e2e && chmod 440 /etc/sudoers.d/e2e'
out=$(LANDFALL_SUDO_PASSWORD=e2e-sudo lf hostname e2e-sudo -s box 2>&1) || die "hostname with the sudo password: $out"
{ grep -q "runs as root: sudo as deploy with the password given" <<<"$out"; } || die "says how it gets root: $out"
[ "$(docker exec "$NAME" hostname)" = e2e-sudo ] || die "hostname through sudo"
out=$(LANDFALL_SUDO_PASSWORD=e2e-sudo lf undo -s box -y 2>&1) || die "undo through sudo: $out"
[ "$(docker exec "$NAME" hostname)" = "$old" ] || die "undo through sudo restores the host name"
{ ! docker exec "$NAME" sh -c 'ls /tmp/landfall-askpass.* 2>/dev/null' | has askpass; } || die "askpass helper left behind"
pass "sudo with a password: hostname, undo"
docker exec "$NAME" sh -c "sed -i '/^deploy:/d' /etc/shadow && printf '%s\n' '$shadow' >> /etc/shadow && rm /etc/sudoers.d/e2e"
fi

if want versions; then echo "== landfall versions"
ver=$(node -p "require('$ROOT/package.json').version")
stamp() { srv cat /opt/landfall/landfall.json; }
restore() { printf '%s\n' "$saved" | docker exec -i "$NAME" sh -c 'cat > /opt/landfall/landfall.json'; }
{ stamp | has "\"newest\":\"$ver\"" && lf server upgrade box --json | has -E '"pending": \[\]'; } || { stamp; die "setup stamps the server, up to date"; }
pass "setup writes landfall.json with this version and every upgrade"
{ srv cat /opt/landfall/apps/pages/app.json | has -E "\"landfall\": *\"$ver\""; } || die "a release names the landfall that deployed it"
pass "a release names the landfall that deployed it"
{ lf history -s box | has "landfall $ver"; } || die "history names the landfall of each run"; pass "history names the landfall of each run"
saved=$(stamp)
srv sed -i 's/"migration":[0-9]*/"migration":99/' /opt/landfall/landfall.json
{ lf server upgrade box --json | has '"newer": true'; } || die "server upgrade --json sees a newer server"
{ lf server info box | has "a newer landfall"; } || die "server info names the newer landfall"
out=$(lf server upgrade box -y 2>&1) && die "server upgrade refuses a server a newer landfall upgraded"
{ grep -q "Update lf first" <<<"$out"; } || die "server upgrade says to update lf: $out"
restore
pass "server upgrade refuses a server a newer landfall upgraded"
srv sed -i 's/"newest":"[^"]*"/"newest":"99.0.0"/' /opt/landfall/landfall.json
out=$(lf log-limit 10m --files 2 -s box 2>&1) || die "log-limit with a newer landfall on the server: $out"
{ grep -q "a newer landfall changed this server (99.0.0" <<<"$out" && [ "$(grep -c "a newer landfall" <<<"$out")" = 1 ] && stamp | has '"newest":"99.0.0"'; } \
  || die "an older lf warns once, newest stays: $out"
lf undo -s box -y >/dev/null 2>&1 || die "undo log-limit"
restore
pass "an older lf warns and keeps going"
fi

if want git; then echo "== git"
# A repository the server fetches itself: deploy --git needs no local folder.
mkdir -p "$WORK/repo" && cd "$WORK/repo"
git init -q -b main && git config user.email e2e@example.com && git config user.name e2e
page() { printf 'services:\n  web:\n    image: busybox:1.37\n    command: sh -c "mkdir -p /www && echo %s > /www/index.html && httpd -f -p 8000 -h /www"\n    x-landfall: { port: 8000 }\n' "$1" > compose.yaml; }
page "git one" && git add -A && git commit -qm one && git tag v1.0.0
page "git two" && git commit -qam two
git clone -q --bare . "$WORK/app.git"
docker cp "$WORK/app.git" "$NAME:/srv/app.git" && srv chown -R deploy /srv/app.git
mkdir -p "$WORK/empty" && cd "$WORK/empty"
lf deploy --git /srv/app.git -n gitapp -d gitapp.test -y >"$WORK/git.log" 2>&1 || { cat "$WORK/git.log"; die "deploy --git"; }
expect gitapp.test / "git two"
{ srv cat /opt/landfall/apps/gitapp/app.json | has -E '"source": *"server"'; } || die "the release says the server fetched it"
srv test -d /opt/landfall/repos/local-srv-app/mirror.git || die "the server keeps a mirror"
[ -z "$(ls -A "$WORK/empty")" ] || die "deploy --git writes nothing here"
pass "deploy --git fetches on the server and deploys the default branch"
lf deploy --git '/srv/app.git#v1.0.0' -n gitapp -y >"$WORK/git.log" 2>&1 || { cat "$WORK/git.log"; die "deploy --git #tag"; }
expect gitapp.test / "git one"
{ srv cat /opt/landfall/apps/gitapp/app.json | has -E '"tag": *"v1.0.0"'; } || die "the release names the tag"
{ ! lf deploy --git '/srv/app.git#nope' -n gitapp -y >"$WORK/git.log" 2>&1 && has "no branch, tag or commit nope" "$WORK/git.log"; } || { cat "$WORK/git.log"; die "unknown ref refused"; }
pass "deploy --git deploys a tag and refuses an unknown ref"
{ lf git key gh:acme/shop -s box --json | has '"publicKey": "ssh-ed25519 '; } || die "git key prints the public key"
srv test -f /opt/landfall/repos/github.com-acme-shop/key || die "the private key stays on the server"
lf git key gh:acme/shop -s box --rm -y >/dev/null 2>&1 || die "git key --rm"
{ ! srv test -e /opt/landfall/repos/github.com-acme-shop/key; } || die "git key --rm removes the key"
pass "git key makes a deploy key on the server and removes it"
lf apps rm gitapp -y >/dev/null 2>&1 || die "apps rm gitapp"
# Auto-deploy: an app the server builds follows its branch; new commits deploy, config changes wait for lf deploy.
mkdir -p "$WORK/gitauto" && cd "$WORK/gitauto"
git init -q -b main && git config user.email e2e@example.com && git config user.name e2e
printf 'FROM busybox:1.37\nCOPY index.html /www/index.html\nEXPOSE 8000\nCMD httpd -f -p 8000 -h /www\n' > Dockerfile
echo "auto one" > index.html && git add -A && git commit -qm one
git clone -q --bare . "$WORK/gitauto.git"
docker cp "$WORK/gitauto.git" "$NAME:/srv/auto.git" && srv chown -R deploy /srv/auto.git
# The commits that follow are made on the server, as deploy, and pushed to the repository it fetches.
asdeploy() { srv su deploy -s /bin/sh -c "$1"; }
srv sh -c 'mkdir -p /srv/auto-work && chown deploy /srv/auto-work' && asdeploy 'git clone -q /srv/auto.git /srv/auto-work'
push() { asdeploy "cd /srv/auto-work && git -c user.email=e2e@x -c user.name=e2e commit -qam '$1' && git push -q origin main"; }
# deploy has no sudo here: a setuid crontab comes preinstalled, as root would install it.
# jq is missing: lf autodeploy installs it through the root key login.
srv apk add -q busybox-suid >/dev/null
srv apk del -q jq >/dev/null 2>&1 || true
mkdir -p "$WORK/empty2" && cd "$WORK/empty2"
lf deploy --git /srv/auto.git -n gitauto -d gitauto.test -y >"$WORK/auto.log" 2>&1 || { cat "$WORK/auto.log"; die "deploy --git gitauto"; }
expect gitauto.test / "auto one"
lf autodeploy gitauto -s box --every 5m >"$WORK/auto.log" 2>&1 || { cat "$WORK/auto.log"; die "autodeploy on"; }
{ srv su deploy -s /bin/sh -c 'crontab -l' | has "# landfall autodeploy gitauto: every 5m"; } || die "autodeploy writes the cron line"
srv test -x /opt/landfall/apps/gitauto/autodeploy.sh || die "autodeploy writes the script"
pass "autodeploy turns on: cron line and script"
lf autodeploy gitauto -s box --now >"$WORK/auto.log" 2>&1 || { cat "$WORK/auto.log"; die "autodeploy --now, nothing new"; }
expect gitauto.test / "auto one"
asdeploy 'echo "auto two" > /srv/auto-work/index.html' && push two
lf autodeploy gitauto -s box --now >"$WORK/auto.log" 2>&1 || { cat "$WORK/auto.log"; die "autodeploy --now"; }
expect gitauto.test / "auto two"
{ lf autodeploy gitauto -s box --json | has '"result": "deployed"'; } || die "autodeploy --json shows the deploy"
{ srv cat /opt/landfall/apps/gitauto/app.json | has -E '"source": *"auto"'; } || { lf apps info gitauto -s box --json | has '"source": "auto"'; } || die "the release says auto"
pass "autodeploy deploys a new commit of its branch"
# A second commit, with no lf in between: the script follows the release it deployed itself.
asdeploy 'echo "auto two b" > /srv/auto-work/index.html' && push twob
lf autodeploy gitauto -s box --now >"$WORK/auto.log" 2>&1 || { cat "$WORK/auto.log"; die "a second autodeploy in a row"; }
expect gitauto.test / "auto two b"
{ lf autodeploy gitauto -s box --json | has '"result": "deployed"'; } || { lf autodeploy gitauto -s box --json; die "the second autodeploy deployed"; }
# Its undo goes back to the release the first one deployed.
lf undo -s box -y >/dev/null 2>&1 || die "undo the second autodeploy"
expect gitauto.test / "auto two"
pass "autodeploy deploys twice in a row, and lf undo goes back one"
lf rollback gitauto -s box -y >/dev/null 2>&1 || die "rollback gitauto"
expect gitauto.test / "auto one"
lf autodeploy gitauto -s box --now >/dev/null 2>&1 || die "autodeploy after rollback"
expect gitauto.test / "auto one"
pass "autodeploy leaves a rollback alone until a new commit"
asdeploy 'echo "auto three" > /srv/auto-work/index.html && printf "services:\\n  web:\\n    build: .\\n" > /srv/auto-work/compose.yaml && cd /srv/auto-work && git add compose.yaml' && push three
lf autodeploy gitauto -s box --now >/dev/null 2>&1 || true
expect gitauto.test / "auto one"
{ lf autodeploy gitauto -s box --json | has '"result": "skipped-config"'; } || { lf autodeploy gitauto -s box --json; die "a config change is skipped"; }
pass "autodeploy skips a commit that changes compose.yaml"
lf autodeploy gitauto -s box --off >/dev/null 2>&1 || die "autodeploy --off"
{ ! srv su deploy -s /bin/sh -c 'crontab -l 2>/dev/null' | has "landfall autodeploy gitauto:"; } || die "autodeploy --off removes the cron line"
{ ! srv test -e /opt/landfall/apps/gitauto/autodeploy.sh; } || die "autodeploy --off removes the script"
lf undo -s box -y >/dev/null 2>&1 || die "undo autodeploy --off"
{ srv su deploy -s /bin/sh -c 'crontab -l' | has "landfall autodeploy gitauto:"; } || die "undo puts the cron line back"
pass "autodeploy --off stops it, lf undo turns it back on"
lf apps rm gitauto -y -s box >/dev/null 2>&1 || die "apps rm gitauto"
{ ! srv su deploy -s /bin/sh -c 'crontab -l 2>/dev/null' | has "landfall autodeploy gitauto:"; } || die "apps rm removes the cron line"
pass "apps rm removes the auto-deploy cron line"
cd "$ROOT"
fi

if want security; then echo "== security"
# A user who logs in with a password only, and sshd taking passwords again.
docker exec "$NAME" sh -c 'rm -f /etc/ssh/sshd_config.d/00-landfall.conf && adduser -D alice && echo alice:e2e-pw | chpasswd'
out=$(lf security -s box --json) || die "security --json"
{ echo "$out" | has '"passwordLogin": true' && echo "$out" | has '"id": "password-login"' && echo "$out" | has '"--generate"'; } \
  || { echo "$out"; die "security finds password login and offers a key for alice"; }
{ lf security -s box 2>&1 | has "SSH accepts passwords"; } || die "security prints the advice"; pass "security finds password login, offers a key for alice"
out=$(lf harden ssh -s box 2>&1) && die "harden ssh refuses to lock alice out"
{ grep -q "alice" <<<"$out"; } || die "harden ssh names alice: $out"; pass "harden ssh refuses to lock alice out"
{ lf setup box --no-firewall --check 2>&1 | has "alice would lose"; } || die "setup --check sees alice too"; pass "setup --check sees alice too"
mkdir -p "$WORK/home"
HOME="$WORK/home" lf keys add --generate -u alice -s box </dev/null >"$WORK/gen.log" 2>&1 || { cat "$WORK/gen.log"; die "keys add --generate"; }
[ -f "$WORK/home/.ssh/box_alice" ] || die "keys add --generate writes ~/.ssh/box_alice"
[ "$(ssh -F "$LANDFALL_SSH_CONFIG" -o BatchMode=yes -o IdentitiesOnly=yes -i "$WORK/home/.ssh/box_alice" -p "$SSH_PORT" alice@127.0.0.1 id -un)" = alice ] \
  || die "alice logs in with the new key"; pass "keys add --generate: alice logs in with the new key"
{ ! lf setup box --no-firewall --check 2>&1 | has "would lose"; } || die "setup --check: alice has a key now"; pass "setup --check agrees: alice has a key"
{ lf setup box --check --cloud aws 2>&1 | has "AWS security group is in front"; } || die "setup --cloud aws leaves ufw to the provider"
{ ! lf setup box --check --cloud none 2>&1 | has "is in front"; } || die "setup --cloud none"; pass "setup --cloud sets the provider"
lf server config box --cloud gcp 2>&1 | has "provider Google Cloud" || die "server config --cloud"
{ lf server info box --json | tr -d ' \n' | has '"cloud":{"id":"gcp"'; } || die "server info shows the provider that was set"
lf server config box --cloud auto 2>&1 | has "detects it again" || die "server config --cloud auto"
{ ! lf server config box --json | has '"cloud"'; } || die "server config --cloud auto forgets it"; pass "server config --cloud remembers the provider without setup"
lf harden ssh -s box -y >"$WORK/harden.log" 2>&1 || { cat "$WORK/harden.log"; die "harden ssh"; }
{ lf security -s box --json | has '"passwordLogin": false'; } || die "harden ssh turns passwords off"
{ ! lf security -s box --json | has '"password-login"'; } || die "no password advice after harden"; pass "harden ssh: keys only"
lf undo -s box -y >/dev/null 2>&1 || die "undo harden"
{ lf security -s box --json | has '"passwordLogin": true'; } || die "undo turns passwords back on"; pass "undo harden turns passwords back on"
lf harden ssh -s box -y >/dev/null 2>&1 || die "harden ssh again"
lf harden fail2ban -s box >"$WORK/f2b.log" 2>&1 || { cat "$WORK/f2b.log"; die "harden fail2ban"; }
{ docker exec "$NAME" fail2ban-client ping | has pong && lf security -s box --json | has '"fail2ban": "running"'; } \
  || die "harden fail2ban runs it"; pass "harden fail2ban installs and starts it"
lf undo -s box -y >/dev/null 2>&1 || die "undo fail2ban"
{ ! docker exec "$NAME" fail2ban-client ping >/dev/null 2>&1; } || die "undo stops fail2ban"; pass "undo stops fail2ban"
{ lf security -s box --json | has '"id": "auto-updates"'; } || die "security finds no apk updates"
lf harden updates -s box >"$WORK/upd.log" 2>&1 || { cat "$WORK/upd.log"; die "harden updates on alpine"; }
{ lf security -s box --json | has '"autoUpdates": true' && docker exec "$NAME" pidof crond >/dev/null; } || die "harden updates: cron job and crond"
pass "harden updates on alpine: daily apk upgrade, crond running"
lf undo -s box -y >/dev/null 2>&1 || die "undo apk updates"
{ lf security -s box --json | has '"autoUpdates": false' && ! docker exec "$NAME" test -e /etc/periodic/daily/landfall-upgrade; } \
  || die "undo apk updates"; pass "undo removes the apk upgrade job"
# Opt-in parts: an account without a password, an app .env others can read, sshd options, kernel settings.
srv sh -c 'adduser -D bob && passwd -d bob >/dev/null && mkdir -p /opt/landfall/apps/sec && echo K=v > /opt/landfall/apps/sec/.env && chmod 644 /opt/landfall/apps/sec/.env'
out=$(lf security -s box --json) || die "security --json"
{ has '"id": "empty-passwords"' <<<"$out" && has '"id": "open-env"' <<<"$out"; } || { echo "$out"; die "security finds bob and the open .env"; }
pass "security finds an account without a password and an open .env"
lf harden accounts secrets ssh-options kernel -s box >"$WORK/opt.log" 2>&1 || { cat "$WORK/opt.log"; die "harden accounts secrets ssh-options kernel"; }
[ "$(srv awk -F: '$1 == "bob" {print $2}' /etc/shadow)" = "*" ] || die "harden accounts locks bob's empty password"
[ "$(srv stat -c %a /opt/landfall/apps/sec/.env)" = 600 ] || die "harden secrets: only the owner reads .env"
srv grep -q '^X11Forwarding no' /etc/ssh/sshd_config.d/01-landfall-options.conf || die "harden ssh-options writes its drop-in"
srv grep -q '^net.ipv4.tcp_syncookies = 1' /etc/sysctl.d/90-landfall.conf || die "harden kernel writes its sysctl file"
out=$(lf security -s box --json)
{ ! has '"empty-passwords"' <<<"$out" && ! has '"open-env"' <<<"$out"; } || { echo "$out"; die "no advice after harden"; }
pass "harden accounts, secrets, ssh-options and kernel"
lf undo -s box -y >/dev/null 2>&1 || die "undo harden opt-in parts"
[ "$(srv stat -c %a /opt/landfall/apps/sec/.env)" = 644 ] || die "undo gives .env its old mode back"
[ -z "$(srv awk -F: '$1 == "bob" {print $2}' /etc/shadow)" ] || die "undo gives bob his empty password back"
{ ! srv test -e /etc/sysctl.d/90-landfall.conf && ! srv test -e /etc/ssh/sshd_config.d/01-landfall-options.conf; } || die "undo removes the files"
pass "undo takes the opt-in parts back"
out=$(lf harden time -s box 2>&1) && die "harden time without timedatectl"
has "chrony or ntpd" <<<"$out" || die "harden time says what to install: $out"; pass "harden time refuses clearly without systemd"
srv sh -c 'deluser bob 2>/dev/null; rm -rf /opt/landfall/apps/sec'
fi

if want traefik; then echo "== traefik host network"
lf traefik setup --host-network --image traefik:v3.6 >/dev/null 2>&1 || die "traefik setup --host-network"
{ lf updates -s box --no-refresh 2>&1 | has "newer version traefik:v3."; } || die "updates names the newer traefik tag"; pass "updates names the newer traefik tag"
{ [ "$(docker exec "$NAME" docker inspect -f '{{.HostConfig.NetworkMode}}' traefik)" = host ]; } || die "traefik on host network"; pass "traefik on host network"
expect who.test / "Hostname"
{ grep -q '"hostNetwork": true' "$LANDFALL_CONFIG_DIR/config.json"; } || die "host network remembered"; pass "host network remembered"
{ ! lf setup box --no-firewall --check 2>&1 | grep -E '→|!'; } || die "check accepts own host-network traefik"; pass "check accepts own host-network traefik"
out=$(lf traefik status 2>&1); { echo "$out" | has 'network host'; } || { echo "$out"; die "status shows host network"; }; pass "status shows host network"
lf traefik setup --no-host-network >/dev/null 2>&1 || die "traefik back to published ports"
expect who.test / "Hostname"
pass "traefik back to published ports"
echo "== traefik dns and behind"
printf %s fake-e2e-token | lf traefik dns cloudflare --token-stdin -y >/dev/null 2>&1 || die "traefik dns cloudflare"
docker exec "$NAME" sh -c 'grep -q dnschallenge.provider=cloudflare /opt/landfall/traefik/docker-compose.yml && [ "$(stat -c %a /opt/landfall/traefik/dns.env)" = 600 ]' \
  || die "dns challenge flag and dns.env (600)"; pass "dns challenge flag and dns.env (600)"
{ ! lf history 2>&1 | has fake-e2e-token; } || die "token kept out of the journal"; pass "token kept out of the journal"
expect who.test / "Hostname"
lf traefik dns off -y >/dev/null 2>&1 || die "traefik dns off"
docker exec "$NAME" sh -c '[ ! -e /opt/landfall/traefik/dns.env ] && grep -q httpchallenge /opt/landfall/traefik/docker-compose.yml' || die "dns off"; pass "dns off removes the credentials"
lf undo -y >/dev/null 2>&1 || die "undo dns off"
docker exec "$NAME" grep -q fake-e2e-token /opt/landfall/traefik/dns.env || die "undo restores dns.env"; pass "undo restores dns.env"
lf traefik dns off -y >/dev/null 2>&1 || die "traefik dns off again"
lf traefik behind 10.0.0.0/8 -y >/dev/null 2>&1 || die "traefik behind"
docker exec "$NAME" grep -q 'forwardedHeaders.trustedIPs=10.0.0.0/8' /opt/landfall/traefik/docker-compose.yml || die "behind trusts the range"
expect who.test / "Hostname"
pass "behind trusts the range"
lf traefik behind off -y >/dev/null 2>&1 || die "traefik behind off"
lf traefik rm -y >/dev/null 2>&1 || die "traefik rm"
docker exec "$NAME" sh -c '! docker inspect traefik >/dev/null 2>&1 && [ ! -e /opt/landfall/traefik/docker-compose.yml ] && [ -d /opt/landfall/traefik/letsencrypt ]' \
  || die "traefik rm stops traefik, certificates stay"; pass "traefik rm stops traefik, certificates stay"
lf undo -y >/dev/null 2>&1 || die "undo traefik rm"
expect who.test / "Hostname"
pass "undo puts the removed traefik back"
fi

if want remove; then echo "== remove"
lf apps rm who -y
lf ls | has who && die "who still listed" || pass "app removed"
fi

if want firewall; then echo "== firewall"
# deploy has no sudo here, so these go through root's key login.
{ lf firewall -s box 2>&1 | has "firewall on box: off"; } || die "firewall status"; pass "firewall status shows off"
lf firewall allow 5432 --from 10.0.0.0/8 -s box >/dev/null
{ ufw_added | has -x "ufw allow from 10.0.0.0/8 to any port 5432"; } || die "firewall allow"; pass "firewall allow --from"
lf firewall enable -s box >/dev/null 2>&1 || lf firewall enable -s box --force >/dev/null
[ "$(docker exec "$NAME" ufw status | head -1)" = "Status: active" ] || die "firewall enable"; pass "firewall enable keeps ssh"
out=$(lf firewall deny 22 -s box 2>&1) && die "deny ssh refused"
{ grep -q "blocks ssh port 22" <<<"$out"; } || die "deny ssh refused: $out"; pass "deny ssh refused"
lf firewall update 1 --action deny -s box >/dev/null
{ ufw_added | head -2 | has -x "ufw deny from 10.0.0.0/8 to any port 5432"; } || die "firewall update"; pass "firewall update moves a deny first"
{ lf firewall -s box --json | has '"action": "deny"'; } || die "firewall --json"; pass "firewall status --json"
lf firewall rm "deny from 10.0.0.0/8 to any port 5432" -s box -y >/dev/null
{ ! ufw_added | has 5432; } || die "firewall rm"; pass "firewall rm"
lf firewall disable -s box -y >/dev/null
[ "$(docker exec "$NAME" ufw status | head -1)" = "Status: inactive" ] || die "firewall disable"; pass "firewall disable"
ssh -F "$LANDFALL_SSH_CONFIG" -o BatchMode=yes box true || die "ssh after firewall"; pass "ssh still works"
fi

if want undo; then echo "== history and undo"
out=$(lf history -s box -n 200 2>&1)
for want in "created user deploy" "installed traefik" "deploy app release" "ufw allow from 10.0.0.0/8"; do
  { grep -q "$want" <<<"$out"; } || { echo "$out"; die "history shows: $want"; }
done; pass "history shows setup, traefik, deploys and firewall"
lf firewall allow 7000 -s box >/dev/null
lf undo -s box -y >/dev/null 2>&1 || die "undo firewall allow"
{ ! ufw_added | has 7000; } || die "undo removes the rule"; pass "undo removes a firewall rule"
{ lf history -s box 2>&1 | has "undone"; } || die "history marks undone"; pass "history marks the step undone"
cd "$WORK/pages"
echo '<h1>v3</h1>' > dist/index.html
# A server without rsync still takes the redeploy, whole, and says how to get it.
srv mv /usr/bin/rsync /usr/bin/rsync.off
rc=0; out=$(lf deploy -y 2>&1) || rc=$?
srv mv /usr/bin/rsync.off /usr/bin/rsync
[ $rc = 0 ] || { echo "$out"; die "redeploy to a server without rsync"; }
has "has no rsync" <<<"$out" || { echo "$out"; die "redeploy names the missing rsync"; }
expect pages.test / v3
pass "redeploy without rsync on the server uploads everything"
lf undo -y >/dev/null 2>&1 || die "undo redeploy"
# The static section's deploy --json left v2 live.
expect pages.test / v2
pass "undo of a redeploy brings the previous release back"
mkdir -p "$WORK/und/dist" && cd "$WORK/und" && echo '<h1>und</h1>' > dist/index.html
lf deploy -d und.test -y >"$WORK/und.log" 2>&1 || { cat "$WORK/und.log"; die "deploy und"; }
expect und.test / und
lf undo -y >/dev/null 2>&1 || die "undo new app"
{ ! lf ls | has und && ! docker exec "$NAME" test -e /opt/landfall/apps/und; } || die "undo removes a new app"; pass "undo removes a new app"
cd "$WORK/app"
lf env GREETING=undo -y >/dev/null 2>&1
expect app.test / "app undo"
lf undo -y >/dev/null 2>&1 || die "undo env"
expect app.test / "app world"
pass "undo of env restores .env"
# Backups are pruned to the newest 10 per file, and the one undo needs survives.
docker exec "$NAME" sh -c 'cd /opt/landfall/apps/app && for i in $(seq 1 12); do cp -p .env ..env.landfall-old-$i; done'
lf env GREETING=prune -y >/dev/null 2>&1
expect app.test / "app prune"
n=$(docker exec "$NAME" sh -c 'ls -A /opt/landfall/apps/app | grep -c "^\.\.env\.landfall-"')
[ "$n" -le 10 ] || die "backups pruned (have $n)"
lf undo -y >/dev/null 2>&1 || die "undo env after pruning"
expect app.test / "app world"
pass "old backups are pruned, undo still works"
# A new app in a dir that already held files: undo removes only what landfall wrote.
docker exec "$NAME" sh -c 'mkdir -p /opt/landfall/apps/pre && echo mine > /opt/landfall/apps/pre/notes.txt && chown -R deploy /opt/landfall/apps/pre'
mkdir -p "$WORK/pre/dist" && cd "$WORK/pre" && echo '<h1>pre</h1>' > dist/index.html
lf deploy -d pre.test -y >/dev/null 2>&1
expect pre.test / pre
lf undo -y >/dev/null 2>&1 || die "undo app in existing dir"
docker exec "$NAME" sh -c 'd=/opt/landfall/apps/pre; [ "$(cat $d/notes.txt)" = mine ] && [ ! -e $d/app.json ] && [ ! -e $d/releases ] && [ ! -e $d/current ]' \
  || die "undo keeps foreign files"
pass "undo of an app in an existing dir keeps what was there"
docker exec "$NAME" rm -rf /opt/landfall/apps/pre
cd "$WORK/app"
lf traefik setup --no-staging >/dev/null 2>&1
{ ! docker exec "$NAME" docker inspect traefik | has acme-staging; } || die "traefik left staging"
lf undo -y >/dev/null 2>&1 || die "undo traefik setup"
{ docker exec "$NAME" docker inspect traefik | has acme-staging; } || die "undo restores traefik config"; pass "undo restores the traefik config"
out=$(lf undo 1 -s box </dev/null 2>&1) && die "undo refuses when later runs changed the same things"
{ grep -q "later runs changed the same things" <<<"$out"; } || { echo "$out"; die "undo names the clashing runs"; }
pass "undo refuses when later runs changed the same things"
# No TTY and no -y: shows what it would do, then cancels.
out=$(lf undo 1 -s box --force </dev/null 2>&1) && die "undo without -y cancels"
{ grep -q "later runs build on it" <<<"$out" && grep -q "created user deploy" <<<"$out"; } || { echo "$out"; die "undo preview"; }
pass "undo previews and needs a yes"
cd "$WORK/app"
lf start -y >/dev/null 2>&1
{ ! lf history -s box -n 1 --json | has '"undo"'; } || die "start on a running app is not reversible"
lf stop -y >/dev/null 2>&1 && lf undo -y >/dev/null 2>&1 || die "undo stop"
expect app.test / "app world"
pass "start/stop only journal an undo when they changed something"
lf firewall enable -s box >/dev/null 2>&1 || lf firewall enable -s box --force >/dev/null
ref=$(lf history -s box -n 100 --json | node --input-type=module -e 'const runs = JSON.parse((await import("node:fs")).readFileSync(0, "utf8"));
for (const r of runs) { const i = r.steps.findIndex((s) => /^ufw allow 22\/tcp/.test(s.what) && !s.undone); if (i >= 0) { console.log(`${r.n}.${i + 1}`); break; } }')
[ -n "$ref" ] || die "find the ssh rule step"
out=$(lf undo "$ref" -s box -y 2>&1) && die "undo refuses to drop the ssh rule"
{ grep -q "lock you out" <<<"$out" && ufw_added | has "22/tcp"; } || { echo "$out"; die "undo ssh guard"; }
pass "undo refuses to remove the ssh rule while ufw is on"
fi

if want ui; then echo "== web dashboard"
start_ui ui
[ "$(curl -s -o /dev/null -w '%{http_code}' "$UI/api/state")" = 401 ] || die "ui needs the login link"
curl -s -c "$JAR" -o /dev/null "$UI/login?t=$(cat "$LANDFALL_CONFIG_DIR/ui-token")"
[ "$(curl -s -o /dev/null -w '%{http_code}' -b "$JAR" -H 'Host: evil.test' "$UI/api/state")" = 403 ] || die "ui refuses a foreign Host"
{ curl -s -b "$JAR" "$UI/" | has "<title>landfall</title>"; } || die "ui serves the page"
{ curl -s -b "$JAR" "$UI/api/state" | has '"name":"box"'; } || die "ui lists servers"
{ curl -s -b "$JAR" "$UI/api/servers/box" | has '"ready":true'; } || die "ui reads a server"
job=$(curl -s -b "$JAR" -H 'content-type: application/json' -d '{"argv":["ls","-s","box"],"server":"box"}' "$UI/api/jobs" | node --input-type=module -e 'console.log(JSON.parse((await import("node:fs")).readFileSync(0, "utf8")).id)')
{ curl -s -N --max-time 30 -b "$JAR" "$UI/api/jobs/$job/events" | has '"code":0'; } || die "ui runs a job and streams it"
{ curl -s -b "$JAR" "$UI/api/jobs/$job" | has 'app'; } || die "ui job output"
{ curl -s -b "$JAR" "$UI/api/servers/box/facts" | has '"pkg":"apk"'; } || die "ui reads facts"
{ curl -s -b "$JAR" "$UI/api/servers/box/stats" | has '"containers":'; } || die "ui reads stats"
{ curl -s -b "$JAR" "$UI/api/servers/box/traffic?since=1h" | has '"format":"json"'; } || die "ui reads traffic"
{ curl -s -b "$JAR" "$UI/api/servers/box/certs" | has '"domains":'; } || die "ui reads certs"
{ curl -s -b "$JAR" "$UI/api/fs?path=$WORK/free" | has '"kind":"static"'; } || die "ui browses folders"
mkdir -p "$WORK/up" && echo '<h1>up</h1>' > "$WORK/up/index.html"
up=$(curl -s -b "$JAR" -F "file=@$WORK/up/index.html" -F "path=up/index.html" "$UI/api/upload")
{ echo "$up" | has '"kind":"static"'; } || { echo "$up"; die "ui takes an upload"; }
upath=$(echo "$up" | node --input-type=module -e 'console.log(JSON.parse((await import("node:fs")).readFileSync(0, "utf8")).path)')
job=$(curl -s -b "$JAR" -H 'content-type: application/json' -d '{"argv":["deploy","-y","-s","box","-n","up","-d","up.test","--no-save"],"server":"box","cwd":"'"$upath"'"}' "$UI/api/jobs" | node --input-type=module -e 'console.log(JSON.parse((await import("node:fs")).readFileSync(0, "utf8")).id)')
{ curl -s -N --max-time 60 -b "$JAR" "$UI/api/jobs/$job/events" | has '"code":0'; } || die "ui deploys an upload"
expect up.test / up
json() { node --input-type=module -e "const i = JSON.parse((await import('node:fs')).readFileSync(0, 'utf8')); console.log($1)"; }
vj=$(curl -s -b "$JAR" "$UI/api/servers/box/volumes?app=up")
{ has -F '"volumes":[]' <<<"$vj" && has -F '"backups":[]' <<<"$vj"; } || { echo "$vj"; die "ui reads an app's volumes"; }
{ curl -s -b "$JAR" "$UI/api/servers/box/volumes?app=up&sizes=0" | has -F '"volumes":[]'; } || die "ui reads an app's volumes without sizes"
# Forms check names with the CLI's own rules: a dotted variable name passes both.
{ curl -s -b "$JAR" "$UI/api/state" | json 'new RegExp(i.rules.envName).test("app.port") && new RegExp(i.rules.secretName).test("db-pass")' | has -x true; } \
  || die "ui serves the CLI's env and secret name rules"
# The same private transport carries aliases, exact whitespace and multiline secret files.
payload=$(node --input-type=module -e 'console.log(JSON.stringify({argv:["apps","secret","app","UI_TOKEN=  synthetic-ui-token  ","UI_CERT=synthetic-ui-cert\nsecond line\n","-s","box","-y"],server:"box"}))')
created=$(curl -s -b "$JAR" -H 'content-type: application/json' -d "$payload" "$UI/api/jobs")
{ ! has "synthetic-ui-" <<<"$created"; } || die "ui creation metadata reveals a value"
job=$(json i.id <<<"$created")
events=$(curl -s -N --max-time 60 -b "$JAR" "$UI/api/jobs/$job/events")
{ has '"code":0' <<<"$events" && ! has "synthetic-ui-" <<<"$events"; } || die "ui secret job or done metadata"
{ [ "$(docker exec "$NAME" cat /opt/landfall/apps/app/.secrets/UI_TOKEN)" = "  synthetic-ui-token  " ]; } || die "ui secret whitespace changed"
actual=$(docker exec "$NAME" base64 /opt/landfall/apps/app/.secrets/UI_CERT | tr -d '\n')
expected=$(printf 'synthetic-ui-cert\nsecond line\n' | base64 | tr -d '\n')
[ "$actual" = "$expected" ] || die "ui multiline secret bytes changed"
for endpoint in "/api/state" "/api/jobs/$job"; do
  { ! curl -s -b "$JAR" "$UI$endpoint" | has "synthetic-ui-"; } || die "ui metadata reveals secret values"
done
# Inline env flags work alongside a dotenv file, explicit values still win, and metadata masks them.
printf 'GREETING=from-file\n' > "$WORK/ui.env"
payload=$(node --input-type=module -e 'console.log(JSON.stringify({argv:["deploy","--env=GREETING=synthetic-ui-env","--dotenv",process.argv[1],"-s","box","-y","--no-save"],server:"box",cwd:process.argv[2]}))' "$WORK/ui.env" "$WORK/app")
created=$(curl -s -b "$JAR" -H 'content-type: application/json' -d "$payload" "$UI/api/jobs")
{ ! has "synthetic-ui-env" <<<"$created"; } || die "ui inline env metadata reveals a value"
job=$(json i.id <<<"$created")
{ curl -s -N --max-time 120 -b "$JAR" "$UI/api/jobs/$job/events" | has '"code":0'; } || die "ui inline env deploy"
expect app.test / "app synthetic-ui-env"
# Reject command stdin without echoing arbitrary argument values.
status=$(curl -s -b "$JAR" -o "$WORK/invalid-job.json" -w '%{http_code}' -H 'content-type: application/json' \
  -d '{"argv":["env","app","--dotenv=-"]}' "$UI/api/jobs")
[ "$status" = 400 ] || die "ui command stdin is not rejected"
pass "web dashboard preserves secret bytes, masks aliases/inline env, and rejects command stdin"
# A security fix button: the advice's argv, run as a job.
argv=$(curl -s -b "$JAR" "$UI/api/servers/box/system" | json 'JSON.stringify(i.advice.find((a) => a.id === "fail2ban").fix.argv)')
job=$(curl -s -b "$JAR" -H 'content-type: application/json' -d '{"argv":'"$argv"',"server":"box"}' "$UI/api/jobs" | json i.id)
{ curl -s -N --max-time 120 -b "$JAR" "$UI/api/jobs/$job/events" | has '"code":0'; } || die "ui runs a security fix: $argv"
{ curl -s -b "$JAR" "$UI/api/servers/box/system" | json '!i.advice.some((a) => a.id === "fail2ban") && i.fail2ban' | has -x running; } \
  || die "ui fix starts fail2ban"; pass "ui security fix button starts fail2ban"
kill "$UI_PID"; wait "$UI_PID" 2>/dev/null || true
pass "web dashboard: login, host check, servers, jobs"
fi

if want fail2ban-web; then echo "== fail2ban web jails"
# After ui: ui wants fail2ban stopped, as security leaves it.
f2bweb() { lf fail2ban web -s box --json; }
jailfile=/etc/fail2ban/jail.d/40-landfall-http.local
logpath() { srv sed -n 's/^logpath *= *//p' $jailfile | head -n1; }
lf harden fail2ban -s box >"$WORK/f2bw.log" 2>&1 || { cat "$WORK/f2bw.log"; die "harden fail2ban"; }
get app.test /nope >/dev/null; get app.test / >/dev/null
{ f2bweb | has '"on": false'; } || die "fail2ban web starts off"
lf fail2ban web on --flood --ignore 198.51.100.0/24 -s box -y >"$WORK/f2bw.log" 2>&1 || { cat "$WORK/f2bw.log"; die "fail2ban web on"; }
has "CDN" "$WORK/f2bw.log" || die "web on warns about CDNs"
out=$(srv fail2ban-client status) || die "fail2ban-client status"
{ has landfall-http <<<"$out" && has landfall-http-flood <<<"$out"; } || { echo "$out"; die "web on starts both jails"; }
{ f2bweb | tr -d ' \n' | has '"on":true,"flood":true,"ignore":\["198.51.100.0/24"\],"mode":"bridge","stale":false'; } || { f2bweb; die "fail2ban web --json"; }
[ "$(logpath)" = "$(srv docker inspect -f '{{.LogPath}}' traefik)" ] || die "the jail reads traefik's log file"
pass "fail2ban web on: both jails read traefik's log, bans go to DOCKER-USER"
# The filters on what Traefik and Docker really write: every line parses, the 404 matches.
get app.test /nope-again >/dev/null
out=$(srv fail2ban-regex "$(logpath)" /etc/fail2ban/filter.d/landfall-traefik.conf) || { echo "$out"; die "fail2ban-regex on traefik's log"; }
has -E '^Lines: [0-9]+ lines, 0 ignored, [1-9][0-9]* matched' <<<"$out" || { echo "$out"; die "the filter parses traefik's log and matches its 404s"; }
out=$(srv fail2ban-regex "$(logpath)" /etc/fail2ban/filter.d/landfall-traefik-flood.conf) || die "fail2ban-regex flood"
# Traefik's own log lines share the file: not every line is a request.
has -E '^Lines: [0-9]+ lines, 0 ignored, ([3-9]|[1-9][0-9]+) matched' <<<"$out" || { echo "$out"; die "the flood filter matches every request"; }
pass "fail2ban-regex: the filters parse traefik's live log"
inner='{"ClientAddr":"203.0.113.9:4711","ClientHost":"203.0.113.9","DownstreamStatus":404,"RequestHost":"x\",\"ClientHost\":\"198.51.100.66","RequestPath":"/wp-login.php"}'
line=$(node -e 'process.stdout.write(JSON.stringify({ log: process.argv[1] + "\n", stream: "stdout", time: new Date().toISOString() }))' "$inner")
printf '%s\n' "$line" | docker exec -i "$NAME" sh -c 'cat > /tmp/f2b-fixture.log'
out=$(srv fail2ban-regex -v /tmp/f2b-fixture.log /etc/fail2ban/filter.d/landfall-traefik.conf) || { echo "$out"; die "fail2ban-regex fixture"; }
# -v lists each hit as "|  <host>  <time>"; the matched line itself holds both addresses.
{ has -E '^Lines: 1 lines, 0 ignored, 1 matched' <<<"$out" && has -E '^\|\s+203\.0\.113\.9\s' <<<"$out" && ! has -E '^\|\s+198\.51\.100\.66\s' <<<"$out"; } \
  || { echo "$out"; die "a 404 bans its client, never the address in the Host header"; }
pass "fail2ban-regex: a 404 names its client, a Host header cannot name another"
lf fail2ban ban 203.0.113.9 --jail landfall-http -s box -y >/dev/null 2>&1 || die "fail2ban ban --jail landfall-http"
{ srv iptables -S DOCKER-USER | has -- '-j f2b-landfall-http' && srv iptables -S f2b-landfall-http | has 203.0.113.9; } \
  || { srv iptables -S; die "the ban sits in DOCKER-USER"; }
pass "a ban by hand blocks HTTP(S) in DOCKER-USER"
# landfall recreates traefik on the host network. The deploy login cannot reach root here: the jails cannot follow, landfall says so.
lf traefik setup --host-network >"$WORK/f2bw.log" 2>&1 || { cat "$WORK/f2bw.log"; die "traefik setup --host-network"; }
has "fail2ban's web jails still read the old log of traefik: run lf fail2ban web on" "$WORK/f2bw.log" || { cat "$WORK/f2bw.log"; die "setup warns the jails stay behind"; }
{ f2bweb | has '"stale": true'; } || die "fail2ban web: stale after a recreate without root"
lf fail2ban web on --flood --ignore 198.51.100.0/24 -s box -y >/dev/null 2>&1 || die "web on with traefik on the host network"
{ [ "$(logpath)" = "$(srv docker inspect -f '{{.LogPath}}' traefik)" ] && srv grep -q 'mode=host' $jailfile && srv grep -q 'iptables-multiport' $jailfile; } \
  || { srv cat $jailfile; die "web on: host network bans in INPUT on 80/443"; }
{ f2bweb | tr -d ' \n' | has '"mode":"host","stale":false'; } || die "fail2ban web: host mode"
pass "without root the jails stay behind and landfall says so; web on bans in INPUT on 80/443"
# With sudo, the next recreate takes the jails along: new log file, bans back in DOCKER-USER.
srv sh -c 'apk add -q sudo >/dev/null && echo "deploy ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/e2e-f2b && chmod 440 /etc/sudoers.d/e2e-f2b'
lf traefik setup --no-host-network >"$WORK/f2bw.log" 2>&1 || { cat "$WORK/f2bw.log"; die "traefik setup --no-host-network"; }
srv rm -f /etc/sudoers.d/e2e-f2b
{ has "fail2ban's web jails now read the log of traefik" "$WORK/f2bw.log" && [ "$(logpath)" = "$(srv docker inspect -f '{{.LogPath}}' traefik)" ] && srv grep -q 'mode=bridge' $jailfile; } \
  || { cat "$WORK/f2bw.log"; srv cat $jailfile; die "the jails follow traefik back"; }
{ srv fail2ban-client status | has landfall-http-flood; } || die "both jails run after the refresh"
pass "the jails follow a traefik landfall recreates: log file and where bans go"
# Recreated by hand: landfall says so, web on fixes it.
srv sh -c 'cd /opt/landfall/traefik && docker compose up -d --force-recreate >/dev/null 2>&1'
{ f2bweb | has '"stale": true'; } || die "fail2ban web sees a traefik recreated by hand"
lf fail2ban web on --flood --ignore 198.51.100.0/24 -s box -y >/dev/null 2>&1 || die "web on again"
{ f2bweb | has '"stale": false' && [ "$(logpath)" = "$(srv docker inspect -f '{{.LogPath}}' traefik)" ]; } || die "web on follows the new log"
pass "a traefik recreated by hand is seen, web on follows it"
lf fail2ban web off -s box -y >/dev/null 2>&1 || die "fail2ban web off"
{ ! srv fail2ban-client status | has landfall-http && ! srv test -e $jailfile; } || die "web off removes the jails"
lf undo -s box -y >/dev/null 2>&1 || die "undo web off"
{ srv fail2ban-client status | has landfall-http-flood; } || die "undo web off brings both jails back"
lf fail2ban web off -s box -y >/dev/null 2>&1 || die "fail2ban web off again"
{ ! srv fail2ban-client status | has landfall-http && f2bweb | has '"on": false'; } || die "web off again"
pass "web off removes the jails, undo brings them back"
srv sh -c 'rm -f /tmp/f2b-fixture.log'
fi

if want undo-all; then echo "== undo everything"
lf undo --all -s box -y >"$WORK/undo.log" 2>&1 || { cat "$WORK/undo.log"; die "undo --all"; }
docker exec "$NAME" sh -c '! id deploy 2>/dev/null && [ ! -e /opt/landfall/apps ] && [ ! -e /etc/ssh/sshd_config.d/00-landfall.conf ]' \
  || die "undo --all removes user, layout and hardening"
{ ! docker exec "$NAME" docker network inspect web >/dev/null 2>&1 && [ -z "$(docker exec "$NAME" docker ps -aq)" ]; } \
  || die "undo --all removes containers and network"
# The deploy user is gone now, so look at the journal directly.
{ docker exec "$NAME" grep -q "$(printf '\tundo\t')" /opt/landfall/journal.log; } || die "journal kept"
pass "undo --all leaves the server as it was, journal kept"
# landfall logged in as deploy: it switched to the login that removed the user.
has "lf now logs in to box as" "$WORK/undo.log" || { cat "$WORK/undo.log"; die "undo --all switches the login"; }
{ lf history -s box 2>/dev/null | has "created user deploy"; } || die "lf still reaches the server after undo --all"
pass "undo --all removes the deploy user and logs in as root from then on"
fi

if want uninstall; then echo "== uninstall"
lf server uninstall box --volumes -y >"$WORK/uninstall.log" 2>&1 || { cat "$WORK/uninstall.log"; die "server uninstall"; }
{ [ -z "$(docker exec "$NAME" docker ps -aq)" ] && docker exec "$NAME" test ! -e /opt/landfall; } || die "uninstall removes apps, traefik and /opt/landfall"
{ ! has '"box"' "$LANDFALL_CONFIG_DIR/config.json" && ! has "landfall:box" "$LANDFALL_SSH_CONFIG"; } || die "uninstall forgets box"
pass "server uninstall removes apps, traefik and /opt/landfall, forgets the server"
fi

if want multi; then echo "== multi: one app on a group of two servers"
# Two servers of their own: the group's changes stay out of box, and E2E_ONLY=multi needs only setup.
# Ports no other section uses: ssh keeps one host key per port in $WORK/known_hosts.
M1_SSH=${M1_SSH:-2229} M2_SSH=${M2_SSH:-2230} M1_HTTPS=${M1_HTTPS:-18447} M2_HTTPS=${M2_HTTPS:-18448}
ssh_of() { if [ "$1" = m1 ]; then echo "$M1_SSH"; else echo "$M2_SSH"; fi; }
https_of() { if [ "$1" = m1 ]; then echo "$M1_HTTPS"; else echo "$M2_HTTPS"; fi; }
for n in m1 m2; do
  docker rm -fv "$NAME-$n" >/dev/null 2>&1 || true
  docker run -d --privileged --name "$NAME-$n" -p "$(ssh_of $n):22" -p "$(https_of $n):443" -e AUTHORIZED_KEY="$(cat "$WORK/key.pub")" landfall-e2e >/dev/null
done
for n in m1 m2; do
  for _ in $(seq 1 30); do docker exec "$NAME-$n" docker info >/dev/null 2>&1 && break; sleep 1; done
  preload "$NAME-$n"
  lf setup "$n" --host 127.0.0.1 --port "$(ssh_of $n)" --key "$WORK/key" --email test@example.com --staging --no-firewall -y >"$WORK/$n.log" 2>&1 \
    || { cat "$WORK/$n.log"; die "setup $n"; }
  trust_test_hosts "$NAME-$n"
done
# The containers' addresses on Docker's bridge are their private addresses.
ip_of() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$NAME-$1"; }
for n in m1 m2; do
  [ "$(jq -r ".servers.$n.privateIp" "$LANDFALL_CONFIG_DIR/config.json")" = "$(ip_of $n)" ] || die "setup finds $n's private address"
done
pass "setup finds the private addresses"
# tls: lb routes plain HTTP (the balancer in front ends TLS): ask each server's port 80 from inside its container.
expect_on() { # expect_on <server> <host> <path> <needle>
  for _ in $(seq 1 20); do docker exec "$NAME-$1" curl -s --max-time 10 -H "Host: $2" "http://127.0.0.1$3" | has "$4" && { pass "$1: http://$2$3 contains '$4'"; return; }; sleep 1; done
  die "$1: http://$2$3 does not contain '$4'"
}
both() { expect_on m1 "$@"; expect_on m2 "$@"; }
release_of() { docker exec "$NAME-$1" readlink /opt/landfall/apps/grp/current | xargs basename; }
health() { lf apps info grp --json | jq -r .health; }
mkdir -p "$WORK/grp" && cd "$WORK/grp"
grp_app() { printf 'FROM busybox:1.37\nEXPOSE 8000\nCMD sh -c "mkdir -p /www && echo grp %s \\$GREETING > /www/index.html && httpd -f -p 8000 -h /www"\n' "$1" > Dockerfile; }
grp_app v1
# postdeploy with "on": "all" runs in the running container of every server, once both run the release.
echo '{"servers":["m1","m2"],"hooks":{"postdeploy":{"run":"echo $LANDFALL_SERVER $LANDFALL_SERVERS > /tmp/pd","on":"all"}}}' > .landfall.json
postdeployed() { docker exec "$NAME-$1" sh -c 'docker exec "$(docker ps -q --filter label=com.docker.compose.project=grp | head -1)" cat /tmp/pd'; }

{ ! lf deploy -d grp.test -y >"$WORK/grp.log" 2>&1 && has "by HTTP challenge" "$WORK/grp.log" && has "tls: lb in a compose.yaml" "$WORK/grp.log"; } \
  || { cat "$WORK/grp.log"; die "group deploy refuses HTTP challenge"; }
pass "a group deploy refuses domains whose certificates come by HTTP challenge"
# Behind a load balancer that ends TLS: the compose file says so, each server trusts the balancer.
printf 'services:\n  app:\n    build: .\n    env_file: [.env]\n    x-landfall: { port: 8000, tls: lb }\n' > compose.yaml
for n in m1 m2; do lf traefik behind 127.0.0.1 -s "$n" -y >/dev/null 2>&1 || die "traefik behind $n"; done

lf deploy -d grp.test -e GREETING=hi -y >"$WORK/grp.log" 2>&1 || { cat "$WORK/grp.log"; die "group deploy"; }
both grp.test / "grp v1 hi"
has "switching m1 (primary)" "$WORK/grp.log" || { cat "$WORK/grp.log"; die "the primary switches first"; }
# health ok: both answer, run the app and match the primary's release.
{ [ "$(health)" = ok ] && jq -e '.servers == ["m1","m2"]' .landfall.json >/dev/null; } || die "both servers on one release"
v1=$(release_of m1)
pass "a group deploy builds on the primary, relays the image and switches both"
for n in m1 m2; do [ "$(postdeployed $n)" = "$n m1,m2" ] || { cat "$WORK/grp.log"; die "postdeploy on: all runs on $n"; }; done
pass "a postdeploy hook with on: all runs on every server"

# m2 refuses to start the next release once: m1 goes back to the release it ran, m2 keeps it.
grp_app v2
docker exec "$NAME-m2" sh -c 'mv /usr/local/bin/docker /usr/local/bin/docker.real && touch /e2e/fail-up && cat > /usr/local/bin/docker <<"EOF"
#!/bin/sh
if [ -e /e2e/fail-up ] && [ "$1" = compose ]; then case " $* " in *" up "*) rm -f /e2e/fail-up; echo "e2e: up refused" >&2; exit 1 ;; esac; fi
exec /usr/local/bin/docker.real "$@"
EOF
chmod +x /usr/local/bin/docker'
{ ! lf deploy -y >"$WORK/grp.log" 2>&1 && has "putting m1 back" "$WORK/grp.log"; } || { cat "$WORK/grp.log"; die "a failed switch fails the group deploy"; }
both grp.test / "grp v1 hi"
{ [ "$(release_of m1)" = "$v1" ] && [ "$(release_of m2)" = "$v1" ] && [ "$(health)" = ok ]; } || die "both back on $v1"
docker exec "$NAME-m2" mv /usr/local/bin/docker.real /usr/local/bin/docker
pass "a server that fails to switch puts the servers before it back"

# --partial: m2 alone gets v3 and the group drifts. A plain lf sync would take v3 back: it refuses.
grp_app v3
{ ! lf deploy -s m2 -y >/dev/null 2>&1; } || die "-s one server of the group needs --partial"
lf deploy -s m2 --partial -y >"$WORK/grp.log" 2>&1 || { cat "$WORK/grp.log"; die "partial deploy"; }
expect_on m1 grp.test / "grp v1 hi"
expect_on m2 grp.test / "grp v3 hi"
[ "$(health)" = drift ] || die "partial deploy shows drift"
{ ! lf sync grp -y >"$WORK/grp.log" 2>&1 && has "newer than m1" "$WORK/grp.log"; } || { cat "$WORK/grp.log"; die "sync refuses to take a newer release back"; }
lf sync grp -s m2,m1 -y >"$WORK/grp.log" 2>&1 || { cat "$WORK/grp.log"; die "lf sync"; }
expect_on m1 grp.test / "grp v3 hi"
[ "$(health)" = ok ] || die "sync brings m1 in line"
pass "--partial drifts the group, lf sync from the newer server brings it back"

# A change runs on every server under one run id; lf undo reverts it on each.
lf env GREETING=there -y >"$WORK/grp.log" 2>&1 || { cat "$WORK/grp.log"; die "group env"; }
both grp.test / "grp v3 there"
run=$(lf history --json -s m1 | jq -r '.[0].id')
[ "$(lf history --json -s m2 | jq -r '.[0].id')" = "$run" ] || die "one run id on both servers"
lf undo "$run" -y >"$WORK/grp.log" 2>&1 || { cat "$WORK/grp.log"; die "group undo"; }
both grp.test / "grp v3 hi"
pass "lf env changes every server under one run, lf undo <run> reverts both"

lf apps rm grp -y >/dev/null 2>&1 || die "remove grp on the group"
for n in m1 m2; do ! docker exec "$NAME-$n" test -e /opt/landfall/apps/grp || die "apps rm on $n"; done
pass "apps rm removes the app from every server of the group"

if want edge; then echo "== edge: a third server's Traefik in front of the group"
M3_SSH=${M3_SSH:-2231} M3_HTTPS=${M3_HTTPS:-18449}
docker rm -fv "$NAME-m3" >/dev/null 2>&1 || true
docker run -d --privileged --name "$NAME-m3" -p "$M3_SSH:22" -p "$M3_HTTPS:443" -e AUTHORIZED_KEY="$(cat "$WORK/key.pub")" landfall-e2e >/dev/null
for _ in $(seq 1 30); do docker exec "$NAME-m3" docker info >/dev/null 2>&1 && break; sleep 1; done
preload "$NAME-m3"
lf setup m3 --host 127.0.0.1 --port "$M3_SSH" --key "$WORK/key" --email test@example.com --staging --no-firewall -y >"$WORK/m3.log" 2>&1 \
  || { cat "$WORK/m3.log"; die "setup m3"; }
trust_test_hosts "$NAME-m3"
for n in m1 m2 m3; do lf server config "$n" --private-ip "$(ip_of $n)" >/dev/null 2>&1 || die "private ip of $n"; done
EDGE_IP=$(ip_of m3)
mkdir -p "$WORK/edg" && cd "$WORK/edg"
# Each copy answers with its container's name: requests through the edge show which server took them.
edg_app() {
  printf 'services:\n  web:\n    image: busybox:1.37\n    command: sh -c "mkdir -p /www && echo edg %s $$HOSTNAME > /www/index.html && httpd -f -p 8000 -h /www"\n    x-landfall: { port: 8000, tls: lb, healthcheck: / }\n' "$1" > compose.yaml
}
edg_app v1
echo '{"servers":["m1","m2"]}' > .landfall.json
lf deploy -d edg.test -y >"$WORK/edg.log" 2>&1 || { cat "$WORK/edg.log"; die "deploy edg to the group"; }
{ ! lf edge add m3 >"$WORK/edg.log" 2>&1 && has "lf traefik behind $EDGE_IP -s m1" "$WORK/edg.log"; } || { cat "$WORK/edg.log"; die "edge add refuses a server that does not trust it"; }
for n in m1 m2; do lf traefik behind 127.0.0.1 "$EDGE_IP" -s "$n" -y >/dev/null 2>&1 || die "traefik behind the edge on $n"; done
lf edge add m3 -y >"$WORK/edg.log" 2>&1 || { cat "$WORK/edg.log"; die "edge add"; }
[ "$(jq -r .edge .landfall.json)" = m3 ] || die ".landfall.json keeps the edge"
pass "lf edge add puts m3 in front of m1 and m2 once both trust it"
via_edge() { HTTPS_PORT=$M3_HTTPS get edg.test; }
# Six requests through the edge: the round robin reaches both servers, a server gone makes the rest answer.
answers() { for _ in 1 2 3 4 5 6; do via_edge; done | sort -u | wc -l | tr -d ' '; }
# Traefik reloads the edge's file a moment after it changes.
answers_become() { for _ in $(seq 1 20); do [ "$(answers)" = "$1" ] && return; sleep 1; done; false; }
answers_become 2 || { via_edge; die "the edge sends requests to both servers"; }
pass "the edge sends requests to both servers"
# The edge's access log names the server behind each answer: the web UI's Edge card counts them per server.
ups=$(lf traffic -s m3 --json | jq -r '[.hosts[] | select(.host == "edg.test") | .upstreams[]?.addr | sub(":[0-9]+$"; "")] | unique | join(",")')
[ "$ups" = "$(printf '%s\n' "$(ip_of m1)" "$(ip_of m2)" | LC_ALL=C sort | paste -sd, -)" ] || die "lf traffic on the edge names both servers (got $ups)"
pass "the edge's traffic says which server answered"
ev=$(lf edge --stats --since 1h --json)
jq -e '.since == 3600 and .healthcheck.interval != null and ([.servers[].requests.count > 0] | all)' >/dev/null <<<"$ev" || { echo "$ev"; die "lf edge --stats counts each server's requests"; }
pass "lf edge --stats counts what each server answered"
[ "$(jq -r '[.servers[].name] | join(",")' <<<"$ev")" = m1,m2 ] || die "lf edge --json lists both"
lf edge m2=off -y >/dev/null 2>&1 || die "lf edge m2=off"
answers_become 1 || die "m2 off: one server answers"
{ ! lf edge m1=off -y >"$WORK/edg.log" 2>&1 && has -- "--force" "$WORK/edg.log"; } || die "the last server on needs --force"
lf edge m2=on -y >/dev/null 2>&1 || die "lf edge m2=on"
pass "lf edge turns a server off and on, never the last one without --force"
# The health check takes a stopped server out; the other keeps answering.
docker exec "$NAME-m2" sh -c 'docker stop $(docker ps -q --filter label=com.docker.compose.project=edg)' >/dev/null
for _ in $(seq 1 20); do lf edge --json | jq -e '.servers[] | select(.name == "m2") | .healthy == false' >/dev/null && break; sleep 1; done
codes=$(for _ in 1 2 3 4 5 6; do HTTPS_PORT=$M3_HTTPS code edg.test; echo; done | sort -u | tr -d '\n')
[ "$codes" = 200 ] || die "with m2 down the edge answers from m1 (got $codes)"
docker exec "$NAME-m2" sh -c 'docker start $(docker ps -aq --filter label=com.docker.compose.project=edg)' >/dev/null
pass "the edge's health check takes a stopped server out"
# A deploy drains each server while it switches: a client asking all the while gets no error.
edg_app v2
( while [ ! -e "$WORK/edg.done" ]; do HTTPS_PORT=$M3_HTTPS code edg.test; echo; sleep 0.2; done ) >"$WORK/edg.codes" &
LOOP=$!
lf deploy -y >"$WORK/edg.log" 2>&1 || { touch "$WORK/edg.done"; cat "$WORK/edg.log"; die "group deploy behind the edge"; }
touch "$WORK/edg.done"; wait $LOOP
{ lf history -s m3 --json | has "edge edg: drain m1" && lf history -s m3 --json | has "edge edg: drain m2"; } || die "the deploy takes each server out of the edge"
bad=$(grep -cv '^200$' "$WORK/edg.codes" || true)
[ "$bad" = 0 ] || { sort "$WORK/edg.codes" | uniq -c; die "requests failed during the deploy behind the edge"; }
HTTPS_PORT=$M3_HTTPS expect edg.test / "edg v2"
[ "$(lf edge --json | jq -r '[.servers[] | select(.drain or .off)] | length')" = 0 ] || die "both back on the edge"
pass "a group deploy drains each server: $(wc -l <"$WORK/edg.codes" | tr -d ' ') requests, no error"
# The web UI's group view reads the same: the group with its edge, and the edge's traffic per server.
start_ui ui-edge
curl -s -c "$JAR" -o /dev/null "$UI/login?t=$(cat "$LANDFALL_CONFIG_DIR/ui-token")"
gv=$(curl -s -b "$JAR" "$UI/api/group/edg")
[ "$(jq -r '[.edge.server, (.edge.view.servers | map(.name) | join(","))] | join(" ")' <<<"$gv")" = "m3 m1,m2" ] || { echo "$gv"; die "ui reads the group with its edge"; }
{ curl -s -b "$JAR" "$UI/api/servers/m3/traffic?since=1h" | jq -e '[.hosts[] | select(.host == "edg.test") | .upstreams[]?] | length > 0' >/dev/null; } \
  || die "ui reads the edge's traffic per server"
# The same group view in a browser: its edge card, and which servers each dialog's command goes to.
node "$ROOT/test/e2e/group-view.mjs" "$UI" "$(cat "$LANDFALL_CONFIG_DIR/ui-token")" edg m3 || die "the group view in a browser"
kill "$UI_PID"; wait "$UI_PID" 2>/dev/null || true; UI_PID=
pass "the web UI reads the group, its edge and which server answered"
lf edge rm -y >/dev/null 2>&1 || die "lf edge rm"
for _ in $(seq 1 20); do [ "$(HTTPS_PORT=$M3_HTTPS code edg.test)" = 404 ] && break; sleep 1; done
[ "$(HTTPS_PORT=$M3_HTTPS code edg.test)" = 404 ] || die "edge rm stops routing edg"
[ "$(jq -r '.edge // empty' .landfall.json)" = "" ] || { cat .landfall.json; die "edge rm forgets the edge in .landfall.json"; }
pass "lf edge rm takes the edge away"
lf apps rm edg -y >/dev/null 2>&1 || die "remove edg"
lf server rm m3 -y >/dev/null 2>&1 || true
docker rm -fv "$NAME-m3" >/dev/null 2>&1 || true
ssh-keygen -R "[127.0.0.1]:$M3_SSH" -f "$WORK/known_hosts" >/dev/null 2>&1 || true
fi

if want pin; then echo "== pin: a service that runs only on the group's primary"
mkdir -p "$WORK/pin" && cd "$WORK/pin"
# db keeps its data in a volume on m1; web runs on both servers and reaches db by its name.
cat > compose.yaml <<'EOF2'
services:
  web:
    image: busybox:1.37
    command: sh -c "mkdir -p /www && echo pin web > /www/index.html && httpd -f -p 8000 -h /www"
    x-landfall: { port: 8000, tls: lb }
  db:
    image: busybox:1.37
    command: sh -c "httpd -f -p 5000 -h /data"
    volumes: [data:/data]
    x-landfall: { server: primary, expose: [5000] }
volumes:
  data:
EOF2
echo '{"servers":["m1","m2"]}' > .landfall.json
lf server config m1 --private-ip none >/dev/null 2>&1 || die "forget m1's private ip"
{ ! lf deploy -d pin.test -y >"$WORK/pin.log" 2>&1 && has "lf server config m1 --private-ip" "$WORK/pin.log"; } || { cat "$WORK/pin.log"; die "a pin needs the primary's private address"; }
for n in m1 m2; do lf server config "$n" --private-ip "$(ip_of $n)" >/dev/null 2>&1 || die "private ip of $n"; done
lf deploy -d pin.test -y >"$WORK/pin.log" 2>&1 || { cat "$WORK/pin.log"; die "deploy pin to the group"; }
has "pulling on m2 by digest" "$WORK/pin.log" || { cat "$WORK/pin.log"; die "m2 pulls by the digests m1 got"; }
for n in m1 m2; do docker exec "$NAME-$n" grep -q 'image: "busybox@sha256:' /opt/landfall/apps/pin/current/compose.override.yaml || die "$n runs busybox by the digest m1 got"; done
both pin.test / "pin web"
pinned() { docker exec "$NAME-$1" docker ps -q --filter label=com.docker.compose.project=pin --filter "label=com.docker.compose.service=$2"; }
{ [ -n "$(pinned m1 db)" ] && [ -z "$(pinned m2 db)" ]; } || die "db runs on m1 only"
docker exec "$NAME-m1" sh -c "docker exec $(pinned m1 db) sh -c 'echo shared > /data/index.html'"
for n in m1 m2; do
  got=$(docker exec "$NAME-$n" sh -c "docker exec \$(docker ps -q --filter label=com.docker.compose.project=pin --filter label=com.docker.compose.service=web | head -1) wget -qO- http://db:5000/")
  [ "$got" = shared ] || die "web on $n reads db on m1 (got $got)"
done
pass "a pinned service runs on the primary; web on both servers reaches it by its name"
{ ! lf scale pin db=2 -y >"$WORK/pin.log" 2>&1 && has "pinned to m1" "$WORK/pin.log"; } || { cat "$WORK/pin.log"; die "scale refuses more than one pinned container"; }
pass "lf scale refuses to run a pinned service more than once"
lf apps rm pin -y >/dev/null 2>&1 || die "remove pin"
fi

cd "$WORK"
for n in m1 m2; do
  lf server rm "$n" -y >/dev/null 2>&1 || true
  docker rm -fv "$NAME-$n" >/dev/null 2>&1 || true
  ssh-keygen -R "[127.0.0.1]:$(ssh_of $n)" -f "$WORK/known_hosts" >/dev/null 2>&1 || true
done
fi

if want network; then echo "== network: WireGuard between two servers"
# Ubuntu boxes with systemd: wg-quick@ needs it. Both are reached at 127.0.0.1, so each names the other's
# endpoint wrong and no handshake happens here; the check is that the interfaces, keys and journal are right.
W1_SSH=${W1_SSH:-2232} W2_SSH=${W2_SSH:-2233}
docker build -q -t landfall-e2e-tenants "$ROOT/test/e2e/ubuntu" >/dev/null
for n in w1 w2; do
  p=$W1_SSH; [ $n = w2 ] && p=$W2_SSH
  docker rm -fv "$NAME-$n" >/dev/null 2>&1 || true
  docker run -d --name "$NAME-$n" --privileged --cgroupns=private -p "$p:22" -e AUTHORIZED_KEY="$(cat "$WORK/key.pub")" landfall-e2e-tenants >/dev/null
  for _ in $(seq 1 60); do ssh-keyscan -p "$p" 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
  lf server add $n --host 127.0.0.1 --port "$p" --user root -i "$WORK/key" </dev/null >"$WORK/net.log" 2>&1 || { cat "$WORK/net.log"; die "server add $n"; }
done
wg_on() { docker exec "$NAME-$1" wg show lf-lan "${@:2}"; }
lf network add lan w1 w2 >"$WORK/net.log" 2>&1 || { cat "$WORK/net.log"; die "network add"; }
for n in w1 w2; do
  docker exec "$NAME-$n" systemctl is-active --quiet wg-quick@lf-lan || die "wg-quick@lf-lan runs on $n"
  docker exec "$NAME-$n" grep -q PrivateKey /etc/wireguard/lf-lan.conf && die "the file on $n holds no private key"
  [ "$(wg_on $n peers | wc -l)" -eq 1 ] || die "$n has the other server as its one peer"
done
[ "$(wg_on w1 public-key)" = "$(docker exec "$NAME-w2" sed -n 's/^PublicKey = //p' /etc/wireguard/lf-lan.conf)" ] || die "w2 knows w1's public key"
lf network lan --json | jq -e '[.servers[] | .up] == [true, true]' >/dev/null || die "lf network lan: both up"
[ "$(jq -r .servers.w1.privateIp "$LANDFALL_CONFIG_DIR/config.json")" = 10.77.0.1 ] || die "w1's private address is its network address"
pass "network add: wg-quick up on both, each the other's peer, keys stayed on the servers"

lf network rm lan w2 -y >"$WORK/net.log" 2>&1 || { cat "$WORK/net.log"; die "network rm"; }
for n in w1 w2; do docker exec "$NAME-$n" test -e /etc/wireguard/lf-lan.key && die "the key on $n is gone"; done
lf network --json | jq -e 'length == 0' >/dev/null || die "a network of one server is removed"
lf undo -s w1 -y >"$WORK/net.log" 2>&1 || { cat "$WORK/net.log"; die "undo on w1"; }
docker exec "$NAME-w1" systemctl is-active --quiet wg-quick@lf-lan || die "lf undo brings the network back on w1"
pass "network rm: both left, lf undo brings it back"
docker rm -fv "$NAME-w1" "$NAME-w2" >/dev/null 2>&1 || true
fi

if want fresh; then echo "== fresh server with password"
FRESH_PORT=${FRESH_PORT:-2223}
docker rm -fv "$NAME-fresh" >/dev/null 2>&1 || true
docker run -d --privileged --name "$NAME-fresh" -p "$FRESH_PORT:22" -e ROOT_PASSWORD=hunter2 landfall-e2e >/dev/null
for _ in $(seq 1 30); do docker exec "$NAME-fresh" docker info >/dev/null 2>&1 && break; sleep 1; done
preload "$NAME-fresh"
# Things setup must not break: a password user and a service on port 80.
docker exec "$NAME-fresh" sh -c 'adduser -D alice && echo alice:pw | chpasswd' >/dev/null 2>&1
docker exec -d "$NAME-fresh" nc -lk -p 80
printf '#!/bin/sh\necho hunter2\n' > "$WORK/askpass" && chmod +x "$WORK/askpass"
mkdir -p "$WORK/home"
# server add: password from stdin, ssh config that does not exist yet, then an existing key file without .pub.
NEWCFG="$WORK/new/ssh_config"
# Without an ssh config file, ssh uses the real ~/.ssh/known_hosts: drop this throwaway port's key before and after.
forget_fresh() { ssh-keygen -R "[127.0.0.1]:$FRESH_PORT" >/dev/null 2>&1 || true; }
forget_fresh
echo hunter2 | HOME="$WORK/home2" LANDFALL_SSH_CONFIG="$NEWCFG" node "$ROOT/dist/cli.mjs" server add plain --host 127.0.0.1 --port "$FRESH_PORT" --password-stdin >/dev/null 2>&1 \
  || die "server add with password"
[ "$(ssh -F "$NEWCFG" -o BatchMode=yes plain "id -un")" = root ] || die "ssh plain"; pass "server add installs a key with the password and creates the ssh config"
rm "$WORK/home2/.ssh/landfall_plain.pub"
HOME="$WORK/home2" LANDFALL_SSH_CONFIG="$NEWCFG" node "$ROOT/dist/cli.mjs" server add keyed --host 127.0.0.1 --port "$FRESH_PORT" -i "$WORK/home2/.ssh/landfall_plain" </dev/null >/dev/null 2>&1 \
  || die "server add with a key file"
{ [ "$(ssh -F "$NEWCFG" -o BatchMode=yes keyed "id -un")" = root ] && grep -q "landfall_plain$" "$NEWCFG"; } || die "ssh keyed"; pass "server add logs in with a given key file"
# No setup at all: a container started by hand is listed and a tunnel reaches it.
docker exec "$NAME-fresh" docker run -d --name bare traefik/whoami:v1.11 >/dev/null 2>&1 || die "start a plain container"
plain() { HOME="$WORK/home2" LANDFALL_SSH_CONFIG="$NEWCFG" node "$ROOT/dist/cli.mjs" "$@"; }
out=$(plain ls -s plain --others --json 2>/dev/null)
{ has '"ready": false' <<<"$out" && has '"container": "bare"' <<<"$out"; } || { echo "$out"; die "ls --others lists a plain container before setup"; }
plain tunnel bare -s plain -l 18096 >"$WORK/bare-tunnel.log" 2>&1 &
TUNNEL_PID=$!
for _ in $(seq 1 30); do curl -s http://127.0.0.1:18096/ | has Hostname && break; sleep 0.5; done
got=$(curl -s http://127.0.0.1:18096/ || true); kill $TUNNEL_PID 2>/dev/null || true; wait $TUNNEL_PID 2>/dev/null || true
has Hostname <<<"$got" || { cat "$WORK/bare-tunnel.log"; die "tunnel to a plain container before setup"; }
pass "before any setup a plain container is listed and lf tunnel reaches it"
# A login user outside the docker group: the list says why it is empty. Once in the group, the next call sees
# the containers at once, although the shared ssh connection still has the old groups.
docker exec "$NAME-fresh" sh -c 'install -d -m 700 -o alice -g alice /home/alice/.ssh && install -m 600 -o alice -g alice /root/.ssh/authorized_keys /home/alice/.ssh/authorized_keys'
plain server add al --host 127.0.0.1 --port "$FRESH_PORT" -u alice -i "$WORK/home2/.ssh/landfall_plain" </dev/null >/dev/null 2>&1 || die "server add as alice"
out=$(plain ls -s al --others --json 2>"$WORK/al.err")
{ has '"docker": "permission denied' <<<"$out" && has "Docker on al does not answer" "$WORK/al.err"; } || { echo "$out"; cat "$WORK/al.err"; die "ls says docker does not answer"; }
docker exec "$NAME-fresh" addgroup alice docker
out=$(plain ls -s al --others --json 2>/dev/null)
{ has '"container": "bare"' <<<"$out" && ! has '"docker":' <<<"$out"; } || { echo "$out"; die "ls after joining the docker group"; }
docker exec "$NAME-fresh" sh -c 'docker rm -f bare >/dev/null; delgroup alice docker; rm -rf /home/alice/.ssh'
lf server rm al -y >/dev/null 2>&1
pass "no Docker access is said, and a new group works without waiting for the ssh connection to close"
lf server rm plain -y >/dev/null 2>&1; lf server rm keyed -y >/dev/null 2>&1; forget_fresh
# Same steps as the dashboard: install the key with the password, then check and apply with the key only.
# HOME keeps the generated ~/.ssh/landfall_fresh out of the real home; askpass types the password.
FRESH=(setup fresh --host 127.0.0.1 --port "$FRESH_PORT")
HOME="$WORK/home" SSH_ASKPASS="$WORK/askpass" SSH_ASKPASS_REQUIRE=force \
  node "$ROOT/dist/cli.mjs" "${FRESH[@]}" --key-only -y </dev/null >/dev/null 2>&1 || die "setup --key-only"
docker exec "$NAME-fresh" test ! -e /opt/landfall || die "--key-only changed nothing else"; pass "--key-only installs only the key"
{ HOME="$WORK/home" node "$ROOT/dist/cli.mjs" "${FRESH[@]}" --check </dev/null 2>&1 | has "key login works"; } \
  || die "check uses the installed key"; pass "check uses the installed key"
HOME="$WORK/home" node "$ROOT/dist/cli.mjs" "${FRESH[@]}" --no-firewall -y </dev/null 2>"$WORK/fresh.log" \
  || { cat "$WORK/fresh.log"; die "fresh setup"; }
cat "$WORK/fresh.log"
{ grep -q "skipping traefik: port 80 is in use by nc" "$WORK/fresh.log"; } || die "traefik skipped on busy port 80"; pass "traefik skipped on busy port 80"
{ ! docker exec "$NAME-fresh" docker inspect traefik >/dev/null 2>&1 && docker exec "$NAME-fresh" netstat -ltnp | has ':80 .*nc'; } || die "port 80 service untouched"; pass "port 80 service untouched"
{ docker exec "$NAME-fresh" sshd -T | grep -x >/dev/null 'passwordauthentication yes'; } || die "hardening skipped for alice"; pass "hardening skipped for password user alice"
HOME="$WORK/home" node "$ROOT/dist/cli.mjs" setup fresh --no-traefik --no-firewall --force -y </dev/null >/dev/null 2>&1 || die "setup --force"
[ -f "$WORK/home/.ssh/landfall_fresh" ] || die "key generated"; pass "key generated"
# Host block holds an absolute key path: HOME differs from the passwd home here.
[ "$(ssh -F "$LANDFALL_SSH_CONFIG" -o BatchMode=yes fresh "id -un")" = deploy ] || die "ssh fresh as deploy"; pass "ssh fresh logs in as deploy"
{ docker exec "$NAME-fresh" sshd -T | grep -x >/dev/null 'passwordauthentication no'; } || die "password auth disabled"; pass "password auth disabled"
HOME="$WORK/home" node "$ROOT/dist/cli.mjs" server uninstall fresh -y </dev/null >"$WORK/fresh-un.log" 2>&1 || { cat "$WORK/fresh-un.log"; die "uninstall fresh"; }
docker exec "$NAME-fresh" sh -c '! id deploy 2>/dev/null && [ ! -e /opt/landfall ] && [ ! -e /etc/ssh/sshd_config.d/00-landfall.conf ]' || die "uninstall reverts setup"
{ docker exec "$NAME-fresh" sshd -T | grep -x >/dev/null 'passwordauthentication yes'; } || die "uninstall turns password auth back on"
pass "server uninstall reverts setup: deploy user, ssh hardening"
docker exec "$NAME-fresh" pkill nc || true
# Minimal: Docker and /opt/landfall only. Apps deploy with no domain and a tunnel reaches them.
HOME="$WORK/home" node "$ROOT/dist/cli.mjs" "${FRESH[@]}" --minimal -y </dev/null >"$WORK/minimal.log" 2>&1 || { cat "$WORK/minimal.log"; die "setup --minimal"; }
docker exec "$NAME-fresh" sh -c '[ -d /opt/landfall/apps ] && ! id deploy 2>/dev/null && ! docker inspect traefik >/dev/null 2>&1' \
  || { cat "$WORK/minimal.log"; die "minimal setup: only the layout"; }
{ docker exec "$NAME-fresh" sshd -T | grep -x >/dev/null 'passwordauthentication yes'; } || die "minimal setup leaves sshd alone"
# The earlier full setup left its packages: the plan is what shows that minimal installs none.
{ has "base packages  *disabled" "$WORK/minimal.log" && has "No Traefik on fresh" "$WORK/minimal.log"; } || { cat "$WORK/minimal.log"; die "minimal setup says there is no Traefik"; }
pass "setup --minimal: /opt/landfall, no traefik, deploy user, firewall, packages or ssh change"
mkdir -p "$WORK/minapp" && echo "minimal app" > "$WORK/minapp/index.html"
(cd "$WORK/minapp" && HOME="$WORK/home" node "$ROOT/dist/cli.mjs" deploy -s fresh --no-save -y </dev/null >"$WORK/min-deploy.log" 2>&1) || { cat "$WORK/min-deploy.log"; die "deploy without traefik"; }
docker exec "$NAME-fresh" grep -q '"domains": *\[\]' /opt/landfall/apps/minapp/app.json || { cat "$WORK/min-deploy.log"; die "deploy without traefik: no domain"; }
HOME="$WORK/home" node "$ROOT/dist/cli.mjs" tunnel minapp -s fresh -l 18097 >"$WORK/min-tunnel.log" 2>&1 &
MINTUN=$!
got=""; for _ in $(seq 1 20); do got=$(curl -s --max-time 2 localhost:18097/ || true); [ -n "$got" ] && break; sleep 0.5; done
kill $MINTUN 2>/dev/null || true
[ "$got" = "minimal app" ] || { cat "$WORK/min-deploy.log" "$WORK/min-tunnel.log"; die "tunnel to an app on a server without traefik"; }
pass "without traefik an app deploys with no domain and lf tunnel reaches it"
HOME="$WORK/home" node "$ROOT/dist/cli.mjs" server uninstall fresh -y </dev/null >"$WORK/fresh-un.log" 2>&1 || { cat "$WORK/fresh-un.log"; die "uninstall minimal"; }
mkdir -p "$WORK/freshapp" && echo "fresh app" > "$WORK/freshapp/index.html"
(cd "$WORK/freshapp" && echo hunter2 | HOME="$WORK/home" node "$ROOT/dist/cli.mjs" deploy -s fresh --host 127.0.0.1 --ssh-port "$FRESH_PORT" \
  --password-stdin -d fresh.test --no-save -y >"$WORK/fresh-deploy.log" 2>&1) || { cat "$WORK/fresh-deploy.log"; die "deploy sets up a new server"; }
docker exec "$NAME-fresh" sh -c 'id deploy >/dev/null && docker inspect traefik >/dev/null && [ -f /opt/landfall/apps/freshapp/app.json ]' \
  || { cat "$WORK/fresh-deploy.log"; die "deploy --host: setup, traefik, app"; }
pass "deploy --host sets up a new server with the password, then deploys"
fi

if want tenants; then echo "== tenants: rootless Docker per user"
# Ubuntu with systemd and docker-ce: what rootless Docker needs. Its own box, so tenant off can be compared with before.
TN_SSH=${TN_SSH:-2228}; TN_HTTPS=${TN_HTTPS:-18446}
docker build -q -t landfall-e2e-tenants "$ROOT/test/e2e/ubuntu" >/dev/null
docker rm -fv "$NAME-tn" >/dev/null 2>&1 || true
# Its own cgroup namespace: rootless dockerd finds user.slice at the root, as on a real server.
# Volumes for Docker's images: no overlay on overlay.
docker run -d --name "$NAME-tn" --privileged --cgroupns=private \
  -v /var/lib/docker -v /var/lib/containerd -v /opt/landfall/tenants -p "$TN_SSH:22" -p "$TN_HTTPS:443" \
  -e AUTHORIZED_KEY="$(cat "$WORK/key.pub")" landfall-e2e-tenants >/dev/null
for _ in $(seq 1 60); do docker exec "$NAME-tn" docker info >/dev/null 2>&1 && ssh-keyscan -p "$TN_SSH" 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
preload "$NAME-tn"
tn() { docker exec "$NAME-tn" "$@"; }
as() { ssh -F "$LANDFALL_SSH_CONFIG" -o BatchMode=yes "$@"; }
tdocker() { local u=$1; shift; as "$u" "docker -H unix:///run/user/\$(id -u)/docker.sock $*"; }
tget() { curl -sk --max-time 10 --resolve "$1:$TN_HTTPS:127.0.0.1" "https://$1:$TN_HTTPS/"; }
texpect() {
  for _ in $(seq 1 30); do tget "$1" | has "$2" && return; sleep 1; done
  echo "got: $(tget "$1" | head -c 300)"; die "https://$1 does not contain '$2'"
}
state() { tn sh -c 'stat -c "%a %n" /opt/landfall /opt/landfall/* | grep -v /opt/landfall/tenants; docker inspect -f "{{.HostConfig.NetworkMode}}" traefik; ufw show added'; }
lf setup tbox --host 127.0.0.1 --port "$TN_SSH" --key "$WORK/key" --email test@example.com --staging -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "setup tbox"; }
# The login page's plugin is in this server's Traefik only: the first tenant and tenant off must keep it.
mkdir -p "$WORK/tpage/dist" && echo '<h1>page</h1>' > "$WORK/tpage/dist/index.html"
(cd "$WORK/tpage" && lf deploy -s tbox -d page.test -y >"$WORK/tn.log" 2>&1) || { cat "$WORK/tn.log"; die "deploy before the first tenant"; }
lf auth tpage -s tbox -u bob -p secretpw1 --form -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "auth --form before the first tenant"; }
plugin() { tn grep -q 'localPlugins.landfall-login' /opt/landfall/traefik/docker-compose.yml; }
plugin || die "auth --form loads the plugin"
state >"$WORK/tn-before.txt"
lf tenant ls -s tbox --json | has '"on": false' || die "tenant ls on a server without tenants"
for u in anna ben; do ssh-keygen -q -t ed25519 -N "" -f "$WORK/$u"; done

out=$(lf tenant add anna -s tbox --key "$WORK/anna.pub" -d anna.test -y 2>&1) && die "-y alone accepts the first tenant's outage"
has "pass --force" <<<"$out" || die "the first tenant asks for --force: $out"
lf tenant add anna -s tbox --key "$WORK/anna.pub" -d anna.test -d '*.anna.test' --memory 256M --force >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "tenant add anna"; }
{ has "lf tenant invite anna" "$WORK/tn.log"; } || die "tenant add says what comes next"
[ "$(tn docker inspect -f '{{.HostConfig.NetworkMode}}' traefik)" = host ] || die "central Traefik on the host network"
lf tenant add ben -s tbox --key "$WORK/ben.pub" -d ben.test -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "tenant add ben"; }
out=$(lf tenant add carl -s tbox --key "$WORK/ben.pub" -d blog.anna.test -y 2>&1) && die "a domain of another tenant"
has "of tenant anna" <<<"$out" || die "domain clash: $out"
plugin || die "the first tenant drops the login page's plugin"
pass "tenant add: two tenants, a domain only once, central Traefik on the host network"
lf tenant domains ben -s tbox --add ben2.test >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "tenant domains --add"; }
lf tenant ls -s tbox --json | has '"ben2.test"' || die "tenant ls shows the added domain"
tn grep -q ben2.test /opt/landfall/traefik/dynamic/tenant-ben.yml || die "the route passes the added domain"
lf tenant domains ben -s tbox --rm ben2.test >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "tenant domains --rm"; }
lf tenant ls -s tbox --json | has '"ben2.test"' && die "tenant ls still shows the removed domain"
pass "tenant domains: add and remove a domain"

for u in anna ben; do
  lf server add "$u" --host 127.0.0.1 --port "$TN_SSH" --user "$u" -i "$WORK/$u" </dev/null >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "server add $u"; }
  has "is a tenant on" "$WORK/tn.log" || { cat "$WORK/tn.log"; die "server add notices the tenant login $u"; }
  lf traefik setup -s "$u" --email test@example.com --staging -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "traefik setup as $u"; }
  tn sh -c "d=/opt/landfall/tenants/$u/traefik/dynamic && cp /e2e/cert.pem /e2e/key.pem \$d/ &&
    printf 'tls:\n  certificates:\n    - certFile: /etc/traefik/dynamic/cert.pem\n      keyFile: /etc/traefik/dynamic/key.pem\n' > \$d/e2e.yml && chown -R $u: \$d"
done
mkdir -p "$WORK/tapp/dist" && echo '<h1>anna blog</h1>' > "$WORK/tapp/dist/index.html"
(cd "$WORK/tapp" && lf deploy -s anna -d blog.anna.test -y >"$WORK/tn.log" 2>&1) || { cat "$WORK/tn.log"; die "deploy as anna"; }
texpect blog.anna.test "anna blog"
pass "a tenant sets up its Traefik and deploys; the central Traefik passes its domain through"
lf auth tapp -s anna -u bob -p secretpw1 --form -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "auth --form as a tenant"; }
tpage() { HTTPS_PORT=$TN_HTTPS code blog.anna.test -H 'Accept: text/html'; }
for _ in $(seq 1 30); do [ "$(tpage)" = 303 ] && break; sleep 1; done
[ "$(tpage)" = 303 ] || { tdocker anna logs --tail 20 traefik; die "the login page as a tenant: $(tpage)"; }
lf auth tapp -s anna --off -y >/dev/null 2>&1 || die "auth --off as a tenant"
texpect blog.anna.test "anna blog"
pass "a tenant loads the login page into its own Traefik"

# The admin takes a host under anna's wildcard: anna's route leaves it out, her other hosts stay hers.
trust_test_hosts "$NAME-tn"
mkdir -p "$WORK/tadm/dist" && echo '<h1>admin site</h1>' > "$WORK/tadm/dist/index.html"
(cd "$WORK/tadm" && lf deploy -s tbox -d adm.anna.test -y >"$WORK/tn.log" 2>&1) || { cat "$WORK/tn.log"; die "the admin deploys under anna's wildcard"; }
has "leaves out adm.anna.test" "$WORK/tn.log" || { cat "$WORK/tn.log"; die "deploy says anna's route leaves the host out"; }
texpect adm.anna.test "admin site"
texpect blog.anna.test "anna blog"
lf tenant ls -s tbox --json | has '"except"' || die "tenant ls shows the admin's host"
lf tenant domains anna -s tbox --add anna2.test >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "tenant domains with an admin host"; }
tn grep -q '!HostSNI(`adm.anna.test`)' /opt/landfall/traefik/dynamic/tenant-anna.yml || die "tenant domains keeps the admin's host out"
lf tenant domains anna -s tbox --rm anna2.test >/dev/null 2>&1 || die "tenant domains --rm anna2.test"
out=$(cd "$WORK/tapp" && lf deploy -s anna --name adm -d adm.anna.test -y 2>&1) && die "anna deploys on the admin's host"
has "serves an app of the admin" <<<"$out" || die "anna on the admin's host: $out"
pass "the admin keeps a host under a tenant's wildcard; the tenant's route leaves it out"

lf prune -s anna --logs -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "prune --logs as a tenant"; }
pass "a tenant empties its own container logs"

out=$(cd "$WORK/tapp" && lf deploy -s ben -d shop.anna.test -y 2>&1) && die "ben deploys on anna's domain"
has "not among your domains" <<<"$out" || die "ben on anna's domain: $out"
tdocker ben run -d --name hijack --network web -l traefik.enable=true -l "'traefik.http.routers.hj.rule=Host(\`blog.anna.test\`)'" \
  -l traefik.http.routers.hj.entrypoints=websecure -l traefik.http.routers.hj.tls=true -l traefik.http.services.hj.loadbalancer.server.port=80 \
  traefik/whoami >/dev/null || die "ben runs a container"
sleep 3; tget blog.anna.test | has "anna blog" || die "ben's label takes anna's domain"
for id in $(tdocker anna ps -q); do tdocker ben ps -aq | has -x "$id" && die "ben sees anna's container $id"; done
tdocker anna ps --format '{{.Names}}' | has -x hijack && die "anna sees ben's container"
pass "a tenant routes only its domains and sees only its containers"

out=$(lf firewall -s ben 2>&1) && die "lf firewall as a tenant"
has "tenant" <<<"$out" || die "firewall as a tenant: $out"
for f in /opt/landfall/journal.log /opt/landfall/tenants/anna.json; do
  as ben "head -c1 $f" >/dev/null 2>&1 && die "ben reads $f"
done
for d in /opt/landfall/apps /opt/landfall/tenants/anna; do
  as ben "ls $d" >/dev/null 2>&1 && die "ben lists $d"
done
pass "a tenant cannot run admin commands or read the admin's or another tenant's files"

# The central Traefik's API on 127.0.0.1:8080 lists every router: on the host network every local user reaches it.
code=$(as ben "curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://127.0.0.1:8080/api/rawdata" || true)
[ "$code" = 401 ] || die "a tenant reads the central Traefik's API without a password: $code"
as ben "head -c1 /opt/landfall/traefik/tunnel.password" >/dev/null 2>&1 && die "ben reads the tunnel's password"
[ "$(tn stat -c %a /opt/landfall/traefik/tunnel.password)" = 600 ] || die "tunnel.password is not mode 600"
[ "$(tn stat -c %a /opt/landfall/traefik/dynamic/tunnel-auth.yml)" = 600 ] || die "tunnel-auth.yml is not mode 600"
code=$(tn sh -c 'printf "user = \"admin:%s\"\n" "$(cat /opt/landfall/traefik/tunnel.password)" | curl -s -o /dev/null -w "%{http_code}" --max-time 5 -K - http://127.0.0.1:8080/api/rawdata')
[ "$code" = 200 ] || die "the tunnel's password does not open the API: $code"
pw=$(tn cat /opt/landfall/traefik/tunnel.password)
lf traefik setup -s tbox -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "traefik setup with tenants"; }
[ "$(tn cat /opt/landfall/traefik/tunnel.password)" = "$pw" ] || die "traefik setup changes the tunnel's password"
tn grep -q 'tunnel-only,tunnel-auth@file' /opt/landfall/traefik/docker-compose.yml || die "traefik setup drops the tunnel's password"
[ "$(tn docker inspect -f '{{.HostConfig.NetworkMode}}' traefik)" = host ] || die "traefik setup with tenants leaves the host network"
pass "with tenants, the dashboard tunnel asks for a password that only the admin reads"

uid=$(tn id -u anna)
[ "$(tn systemctl show "user-$uid.slice" -p MemoryMax --value)" = 268435456 ] || die "anna's memory limit"
tdocker ben run -d --name open -p 9876:80 traefik/whoami >/dev/null || die "ben publishes a port"
for _ in $(seq 1 10); do tn curl -sf -o /dev/null http://127.0.0.1:9876 && break; sleep 1; done
tn curl -sf -o /dev/null http://127.0.0.1:9876 || die "ben's port answers on the box"
ip=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$NAME-tn")
docker run --rm alpine wget -q -O /dev/null -T 3 "http://$ip:9876" 2>/dev/null && die "ben's port 9876 open from outside"
pass "limits on the tenant's slice; ufw keeps a tenant's published port closed"

out=$(lf tenant rights ben -s tbox --open 20001/tcp 2>&1) && die "a tenant port in the Traefik range"
has "local ports" <<<"$out" || die "rights --open 20001: $out"
lf tenant rights ben -s tbox --open 9877/tcp >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "rights --open 9877/tcp"; }
out=$(lf tenant rights anna -s tbox --open 9877/tcp 2>&1) && die "one port for two tenants"
has "open for tenant ben" <<<"$out" || die "rights --open twice: $out"
tdocker ben run -d --name pub -p 0.0.0.0:9877:80 traefik/whoami >/dev/null || die "ben publishes 9877"
for _ in $(seq 1 10); do docker run --rm alpine wget -q -O /dev/null -T 3 "http://$ip:9877" 2>/dev/null && break; sleep 1; done
docker run --rm alpine wget -q -O /dev/null -T 3 "http://$ip:9877" 2>/dev/null || die "ben's opened port 9877 is closed from outside"
lf tenant rights ben -s tbox --json | has '"9877/tcp"' || die "rights --json lists 9877/tcp"
lf tenant rights ben -s tbox --close 9877/tcp >/dev/null 2>&1 || die "rights --close 9877/tcp"
tn ufw show added | has 9877 && die "ufw still allows 9877 after --close"
lf tenant rights anna -s tbox --no-cron >/dev/null 2>&1 || die "rights --no-cron"
tn grep -qx anna /etc/cron.deny || die "anna in cron.deny"
lf tenant rights anna -s tbox --json | has '"cron": false' || die "rights --json says cron off"
lf undo -s tbox -y >/dev/null 2>&1 || die "undo rights --no-cron"
tn grep -qsx anna /etc/cron.deny && die "undo takes anna out of cron.deny"
out=$(lf tenant invite anna -s tbox)
has "lf server add anna --host 127.0.0.1 --port $TN_SSH --user anna" <<<"$out" || die "invite: $out"
has "HostName 127.0.0.1" <<<"$out" && has "lf deploy -s anna -d www.anna.test" <<<"$out" || die "invite ssh config and deploy: $out"
pass "tenant rights open and close a public port, turn cron off and back; tenant invite"

out=$(lf traefik setup -s tbox --no-host-network -y 2>&1) && die "traefik off the host network with tenants"
has "tenant" <<<"$out" || die "traefik --no-host-network: $out"
pass "the central Traefik stays on the host network while there are tenants"

lf tenant rights ben -s tbox --open 9877/tcp >/dev/null 2>&1 || die "rights --open 9877/tcp again"
lf tenant rm ben -s tbox -y >/dev/null 2>&1 || die "tenant rm ben"
as ben true 2>/dev/null && die "ben logs in after tenant rm"
tn ufw show added | has 9877 && die "tenant rm leaves ben's port 9877 open"
lf tenant ls -s tbox --json | has '"active": false' || die "ben listed as removed"
lf undo -s tbox -y >/dev/null 2>&1 || die "undo tenant rm"
for _ in $(seq 1 30); do tdocker ben ps -q >/dev/null 2>&1 && break; sleep 1; done
for _ in $(seq 1 30); do tdocker ben ps --format '{{.Names}}' | has traefik && break; sleep 1; done
tdocker ben ps --format '{{.Names}}' | has traefik || die "undo brings ben's Docker back"
tdocker ben ps -a --format '{{.Names}}' | has open || die "undo keeps ben's containers"
tn ufw show added | has 9877 || die "undo opens ben's port 9877 again"
lf tenant rm ben -s tbox --purge -y >/dev/null 2>&1 || die "tenant rm --purge"
tn id ben >/dev/null 2>&1 && die "purge leaves the user"
tn test -e /opt/landfall/tenants/ben && die "purge leaves ben's files"
tn ufw show added | has 9877 && die "purge leaves ben's port 9877 open"
pass "tenant rm locks the tenant out and closes its ports, undo brings both back, --purge deletes it"

out=$(lf tenant off -s tbox -y 2>&1) && die "tenant off with an active tenant"
has "active: anna" <<<"$out" || die "tenant off with anna: $out"
lf tenant rm anna -s tbox -y >/dev/null 2>&1 || die "tenant rm anna"
lf tenant off -s tbox -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "tenant off"; }
state >"$WORK/tn-after.txt"
diff "$WORK/tn-before.txt" "$WORK/tn-after.txt" || die "tenant off leaves the server as before"
plugin || die "tenant off drops the login page's plugin"
tn test -e /opt/landfall/traefik/tunnel.password && die "tenant off leaves the tunnel's password"
tn test -e /opt/landfall/traefik/dynamic/tunnel-auth.yml && die "tenant off leaves the tunnel's middleware"
lf undo -s tbox -y >/dev/null 2>&1 || die "undo tenant off"
tn test -s /opt/landfall/traefik/tunnel.password || die "undo tenant off brings the tunnel's password back"
tn test -f /opt/landfall/tenants/state.json || die "undo tenant off brings the state back"
pass "tenant off waits for the tenants, puts the server back as before, and can be undone"
out=$(lf tenant off -s tbox -y 2>&1) || { echo "$out"; die "tenant off again"; }
has "lf tenant off --purge deletes all of it" <<<"$out" || die "tenant off names what is left: $out"
lf tenant off -s tbox --purge -y >"$WORK/tn.log" 2>&1 || { cat "$WORK/tn.log"; die "tenant off --purge"; }
tn id anna >/dev/null 2>&1 && die "off --purge leaves the user anna"
[ -z "$(tn ls -A /opt/landfall/tenants 2>/dev/null)" ] || die "off --purge leaves files: $(tn ls -A /opt/landfall/tenants)"
tn grep -q '^anna:' /etc/subuid && die "off --purge leaves anna in /etc/subuid"
state >"$WORK/tn-after.txt"
diff "$WORK/tn-before.txt" "$WORK/tn-after.txt" || die "off --purge leaves the server as before"
out=$(lf tenant off -s tbox --purge -y 2>&1) && die "off --purge with nothing left"
has "nothing of tenants is left" <<<"$out" || die "off --purge twice: $out"
pass "tenant off names what it leaves, --purge deletes it all"
docker rm -fv "$NAME-tn" >/dev/null
fi

if want debian; then echo "== debian: automatic updates"
# apt's unattended-upgrades and no init system, which the Alpine box cannot show. No 20auto-upgrades: they start off.
DEB_PORT=${DEB_PORT:-2224}
docker build -q -t landfall-e2e-debian "$ROOT/test/e2e/debian" >/dev/null
docker rm -fv "$NAME-deb" >/dev/null 2>&1 || true
docker run -d --name "$NAME-deb" -p "$DEB_PORT:22" -e AUTHORIZED_KEY="$(cat "$WORK/key.pub")" landfall-e2e-debian >/dev/null
for _ in $(seq 1 30); do ssh-keyscan -p "$DEB_PORT" 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
lf server add deb --host 127.0.0.1 --port "$DEB_PORT" -i "$WORK/key" </dev/null >"$WORK/deb.log" 2>&1 || { cat "$WORK/deb.log"; die "server add deb"; }
{ lf security -s deb --json | has '"id": "auto-updates"'; } || die "security finds no automatic updates"; pass "security finds no automatic updates on debian"
out=$(lf services restart ssh -s deb -y 2>&1) && die "services without systemd"
{ grep -q "no systemd or OpenRC" <<<"$out"; } || die "services without systemd: $out"; pass "services refuse without systemd or OpenRC"
lf harden updates -s deb >"$WORK/deb.log" 2>&1 || { cat "$WORK/deb.log"; die "harden updates"; }
{ lf security -s deb --json | has '"autoUpdates": true'; } || die "harden updates turns them on"; pass "harden updates turns on unattended-upgrades"
lf undo -s deb -y >/dev/null 2>&1 || die "undo updates"
{ lf security -s deb --json | has '"autoUpdates": false'; } || die "undo turns them off"; pass "undo turns automatic updates off"
fi

if want dnf; then echo "== dnf: automatic updates"
# systemd as PID 1. Fedora's dnf5 has one timer and automatic.conf; Rocky 9's dnf 4 has an installing timer.
port=2225
for base in fedora:42 rockylinux:9; do
  n=${base%%:*}; n=${n%linux}
  docker build -q --build-arg BASE=$base -t "landfall-e2e-rpm:$n" "$ROOT/test/e2e/rpm" >/dev/null
  docker rm -fv "$NAME-$n" >/dev/null 2>&1 || true
  docker run -d --name "$NAME-$n" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw -p "$port:22" \
    -e AUTHORIZED_KEY="$(cat "$WORK/key.pub")" "landfall-e2e-rpm:$n" >/dev/null
  for _ in $(seq 1 60); do ssh-keyscan -p "$port" 127.0.0.1 >/dev/null 2>&1 && break; sleep 1; done
  lf server add "$n" --host 127.0.0.1 --port "$port" -i "$WORK/key" </dev/null >"$WORK/$n.log" 2>&1 || { cat "$WORK/$n.log"; die "server add $n"; }
  { lf security -s "$n" --json | has '"id": "auto-updates"'; } || die "$n: security finds no automatic updates"
  lf harden updates -s "$n" >"$WORK/$n.log" 2>&1 || { cat "$WORK/$n.log"; die "$n: harden updates"; }
  { lf security -s "$n" --json | has '"autoUpdates": true'; } || die "$n: harden updates turns them on"
  lf undo -s "$n" -y >/dev/null 2>&1 || die "$n: undo updates"
  { lf security -s "$n" --json | has '"autoUpdates": false'; } || die "$n: undo turns them off"
  pass "$n: harden updates turns on dnf-automatic, undo turns it off"
  docker rm -fv "$NAME-$n" >/dev/null; port=$((port + 1))
done
fi

echo; pass "e2e checks${E2E_ONLY:+: $E2E_ONLY}"
