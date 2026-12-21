import { APPS } from "./layout";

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
/** Shell: app env files the group or others can read; landfall writes them 600. Needs root. */
export const OPEN_ENV_FILES = String.raw`find ${APPS} -maxdepth 2 -type f -name '.env*' \( -perm -004 -o -perm -040 \)`;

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
# Clients that logged in with a password in the last 7 days and never with a key there: "user@addr=count …".
# Keys-only ssh locks them out (a monitoring probe, a backup job). The journal, else auth.log; "" without root.
password_logins() {
  { if command -v journalctl >/dev/null 2>&1 && S journalctl -q -n 0 >/dev/null 2>&1; then
      S journalctl -q --no-pager -o cat --since=-7d -t sshd -t sshd-session 2>/dev/null
    else S cat /var/log/auth.log /var/log/secure 2>/dev/null; fi; } \
    | awk '{ for (i = 1; i < NF; i++) if ($i == "Accepted") break
        if ($i != "Accepted" || $(i + 2) != "for" || $(i + 4) != "from") next
        k = $(i + 3) "@" $(i + 5)
        if ($(i + 1) == "publickey") key[k] = 1; else if ($(i + 1) == "password" || $(i + 1) ~ /^keyboard-interactive/) pw[k]++ }
      END { for (k in pw) if (!(k in key)) printf "%s=%d ", k, pw[k] }' || true
}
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
