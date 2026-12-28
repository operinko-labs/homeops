#!/usr/bin/env bash
# Idempotent apply for the security-bot LXC (134). Three users: `runner` runs forgejo-runner's jobs (host mode), `secbot`
# runs the bot (security-run) and alone holds the Forgejo token, the ntfy token, the Healthchecks URL and the
# kubeconfig, and `claude` runs the Claude stages (security-fix) and holds only the Claude token. claude's traffic, and
# that of its subordinate uids, leaves only through tinyproxy's allowlist (nftables drops the rest), and Composer runs in
# rootless Podman. To register the runner, the recipe stages the security-bot repo's registration token as runner-token.
#
# Root never writes under a directory another user can write: every install goes into a root-only directory, and what
# lives in secbot's or claude's own directories is made by that user (runuser), so a planted link can't redirect it.
set -euo pipefail
STAGING="$(cd "$(dirname "$0")" && pwd)"
RUNNER_VERSION=13.2.0  # keep equal to apply-runner.sh (forge/README.md "Upgrades")
FORGEJO_KEY=EB114F5E6C0DC2BCDD183550A4B61A2DC5923710
# Each sha256 below must be bumped together with its version: the apply refuses a download that doesn't match.
# Claude Code stays pinned (security-fix.ts's CLI flags were checked on this version); Renovate never automerges it.
# renovate: datasource=npm depName=@anthropic-ai/claude-code
CLAUDE_CODE_VERSION=2.1.354
# getcomposer.org/download/<version>/composer.phar.sha256sum
# renovate: datasource=github-releases depName=composer/composer
COMPOSER_VERSION=2.11.4
COMPOSER_SHA256=564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de
# The cluster's version: the same dependency as talos/talenv.yaml's kubernetesVersion, so they move together.
# dl.k8s.io/release/v<version>/bin/linux/amd64/kubectl.sha256
# renovate: datasource=docker depName=ghcr.io/siderolabs/kubelet
KUBECTL_VERSION=1.37.0
KUBECTL_SHA256=6129359f4e1f3848a5572ccb0b26cf28b8ca08cef38c95a765b2f64a2c961a2f
# The image scanner secbot runs. The sha256 is the Linux-64bit.tar.gz line of the release's
# trivy_<version>_checksums.txt. Upstream releases have been tampered with before, so check the new release's signature
# (its .sigstore.json, `cosign verify-blob`) when bumping.
# renovate: datasource=github-releases depName=aquasecurity/trivy extractVersion=^v(?<version>\S+)$
TRIVY_VERSION=0.77.0
TRIVY_SHA256=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6
# The egress self-test sends a UDP datagram here (Forgejo's address, the discard port). A dropped send fails at once
# with EPERM; a dropped TCP connect would only time out, which a slow network does too.
PROBE_DEST=192.168.7.30/9
# Subordinate ids for rootless Podman, <start>:<count>. An unprivileged LXC maps only ids 0-65535, so the ranges sit
# inside that, above the real users' ids, below nobody (65534) and apart from each other. claude's range is also in
# nftables-claude.nft's claude_uids: a container uid is a host uid too, and must be confined like claude.
declare -A SUBIDS=([secbot]=10000:25000 [claude]=35000:25000)
CHANGED=()
RESTART=()  # only runner binary/config/unit/registration changes restart it: a restart kills a running job
MIGRATE=()  # users whose subordinate ids changed: their Podman storage needs `podman system migrate`
export DEBIAN_FRONTEND=noninteractive

pkg_installed() { [[ "$(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null)" == installed ]]; }
# <dir>: owned by root, and no one else can add, remove or replace its entries (a group-writable directory passes only
# when its group is root or has no members), so nothing in it can be a link another user planted.
root_only_dir() {
  local uid gid mode
  read -r uid gid mode < <(stat -c '%u %g %a' "$1" 2>/dev/null || echo "- - 0")
  if [[ -d "$1" && ! -L "$1" && $uid == 0 ]] && (((8#$mode & 8#002) == 0)) \
    && { (((8#$mode & 8#020) == 0)) || [[ $gid == 0 ]] \
      || { [[ -z "$(getent group "$gid" | cut -d: -f4)" ]] && ! awk -F: -v g="$gid" '$4 == g { f = 1 } END { exit !f }' /etc/passwd; }; }; then
    return 0
  fi
  echo "refusing to write under $1: it is not a root-only directory" >&2
  exit 1
}
install_if_changed() {  # <src> <dest> <mode> <owner>
  root_only_dir "$(dirname "$2")"
  if ! cmp -s "$1" "$2" 2>/dev/null; then
    install -m "$3" -o "${4%%:*}" -g "${4##*:}" "$1" "$2"
    CHANGED+=("$2")
  elif [[ "$(stat -c '%a %U:%G' "$2")" != "$3 $4" ]]; then
    chmod "$3" "$2" && chown "$4" "$2"
    CHANGED+=("$2 owner/mode")
  fi
}
install_stdin() {  # <dest> <mode> <owner>: install_if_changed for the content on stdin
  local tmp
  tmp=$(mktemp)
  cat >"$tmp"
  install_if_changed "$tmp" "$@"
  rm -f "$tmp"
}
changed() { [[ " ${CHANGED[*]} " == *" $1 "* ]]; }  # <dest>: did this run change it?
sha256_ok() { [[ -f "$1" ]] && echo "$2  $1" | sha256sum -c --quiet >/dev/null 2>&1; }  # <file> <sha256>
as_user() { local u=$1; shift; (cd / && runuser -u "$u" -- env HOME="/home/$u" XDG_RUNTIME_DIR="/run/user/$(id -u "$u")" "$@"); }
# Never run the bot with claude unconfined: stop the runner, so no job starts, and fail the apply.
egress_unconfined() {
  [[ -n "${1:-}" ]] && echo "$1" >&2
  systemctl disable -q --now forgejo-runner 2>/dev/null || true
  echo "nftables could not load — egress is NOT confined; stopping" >&2
  exit 1
}
# <who> <command...>: the command, run with `bash -c '<send a datagram to PROBE_DEST>'` appended, must fail with EPERM,
# which only the nftables drop gives.
probe_blocked() {
  local who=$1 out
  shift
  if out=$("$@" bash -c "echo probe >/dev/udp/$PROBE_DEST" 2>&1); then
    egress_unconfined "$who sent a datagram to $PROBE_DEST past the rules"
  fi
  [[ $out == *"Operation not permitted"* ]] || egress_unconfined "$who: the send to $PROBE_DEST failed without EPERM: $out"
}

# --- staged secrets (from the recipe) -------------------------------------------------
for f in forgejo-token ntfy-token hc-url kubeconfig claude-token; do
  [[ -s "$STAGING/$f" ]] || { echo "staging has no $f (run this through just forge apply-security-bot)" >&2; exit 1; }
done

# --- packages -------------------------------------------------------------------------
# dbus-user-session: rootless Podman reaches the user's systemd through it, which sbx's --memory/--pids-limit need.
PKGS=(git jq curl ca-certificates gnupg sudo podman uidmap passt fuse-overlayfs dbus-user-session tinyproxy nftables)
missing=()
for p in "${PKGS[@]}"; do pkg_installed "$p" || missing+=("$p"); done
if [[ ${#missing[@]} -gt 0 ]]; then
  apt-get update -qq
  apt-get install -y -qq "${PKGS[@]}"
  CHANGED+=("packages: ${missing[*]}")
fi
# Containers reach tinyproxy as host.containers.internal, which Podman maps to pasta's --map-guest-addr (the host's
# own address, 192.168.7.34) only from 5.3 on; older Podman points it at an address that loops back into the container.
podman_ver=$(podman version --format '{{.Client.Version}}')
[[ "$(printf '%s\n' 5.3.0 "$podman_ver" | sort -V | head -n1)" == 5.3.0 ]] \
  || { echo "podman $podman_ver is older than 5.3: containers could not reach tinyproxy" >&2; exit 1; }
# pasta needs /dev/net/tun, which an unprivileged CT has only if Proxmox passes it in (pct set 134 --dev0 /dev/net/tun).
[[ -c /dev/net/tun ]] || { echo "/dev/net/tun is missing: on meanie, pct set 134 --dev0 /dev/net/tun and reboot the CT" >&2; exit 1; }
node_ok() { command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'; }
if ! node_ok; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs
  node_ok || { echo "node $(node --version) is older than 22.18" >&2; exit 1; }
  CHANGED+=("nodejs $(node --version)")
fi

# Local relays: anything that carries data out for another user escapes the skuid rule. A mail transfer agent (the
# Proxmox Debian template ships postfix) takes claude's `sendmail` and sends it on as postfix, so none may stay.
mtas=()
for p in postfix exim4 exim4-base exim4-config exim4-daemon-light exim4-daemon-heavy; do pkg_installed "$p" && mtas+=("$p"); done
if [[ ${#mtas[@]} -gt 0 ]]; then
  # Stop it first: the purge deletes postfix.service before stopping it, which leaves master listening on :25.
  systemctl stop postfix.service exim4.service 2>/dev/null || true
  apt-get purge -y -qq "${mtas[@]}" >/dev/null
  apt-get autoremove -y -qq >/dev/null
  CHANGED+=("purged ${mtas[*]}")
fi
mta=$(dpkg-query -W -f='${db:Status-Status} ${Package} ${Provides}\n' 2>/dev/null | awk '$1 == "installed" && /mail-transport-agent/ { print $2 }')
[[ -z "$mta" && ! -e /usr/sbin/sendmail && ! -e /usr/lib/sendmail ]] || { echo "a mail transfer agent is still installed: ${mta:-sendmail}" >&2; exit 1; }
# systemd-resolved would answer any user's lookups (varlink, D-Bus): a DNS relay past the rules. Proxmox writes
# resolv.conf with the LAN resolver, so the CT doesn't need it.
! pkg_installed systemd-resolved || { echo "systemd-resolved is installed: it relays DNS for claude; remove it" >&2; exit 1; }

# --- Claude Code (pinned; security-fix turns its updater off) ------------------------------
cc_version() { npm ls -g --depth=0 --json @anthropic-ai/claude-code 2>/dev/null | jq -r '.dependencies["@anthropic-ai/claude-code"].version // empty'; }
if [[ "$(cc_version)" != "$CLAUDE_CODE_VERSION" ]]; then
  npm install -g --no-fund --no-audit --loglevel=error "@anthropic-ai/claude-code@$CLAUDE_CODE_VERSION" >/dev/null
  CHANGED+=("claude-code $CLAUDE_CODE_VERSION")
fi
PATH=/usr/local/bin:/usr/bin:/bin command -v claude >/dev/null || { echo "claude is not on security-fix's PATH" >&2; exit 1; }

# --- kubectl (rollout checks, as secbot with /etc/security-bot/kubeconfig) ------------------
if [[ "$(/usr/local/bin/kubectl version --client -o json 2>/dev/null | jq -r .clientVersion.gitVersion)" != "v$KUBECTL_VERSION" ]]; then
  tmp=$(mktemp)
  curl -fsSL -o "$tmp" "https://dl.k8s.io/release/v$KUBECTL_VERSION/bin/linux/amd64/kubectl"
  sha256_ok "$tmp" "$KUBECTL_SHA256" || { echo "kubectl v$KUBECTL_VERSION: sha256 mismatch (bump KUBECTL_SHA256 with the version)" >&2; rm -f "$tmp"; exit 1; }
  install_if_changed "$tmp" /usr/local/bin/kubectl 755 root:root
  rm -f "$tmp"
fi

# --- users ------------------------------------------------------------------------------
root_only_dir /home
for u in runner secbot claude; do
  id "$u" >/dev/null 2>&1 || { useradd --create-home --shell /bin/bash "$u"; CHANGED+=("user $u"); }
  chmod 700 "/home/$u"
done

# Rootless Podman: claude runs sbx, secbot runs the gate's Composer. Each gets its own range, clear of every other
# entry and of every real user or group id, so a container id never lands on someone else's files.
set_subids() {  # <subuid|subgid> <user> <start:count>
  local file=/etc/$1 ids=/etc/passwd user=$2 start=${3%%:*} count=${3##*:} clash
  [[ $1 == subgid ]] && ids=/etc/group
  [[ -e $file ]] || install -m 644 -o root -g root /dev/null "$file"
  [[ "$(grep "^$user:" "$file")" == "$user:$3" ]] && return 0
  clash=$(awk -F: -v u="$user" -v s="$start" -v e="$((start + count))" '$1 != u && $2 < e && $2 + $3 > s' "$file"
    awk -F: -v s="$start" -v e="$((start + count))" '$3 >= s && $3 < e' "$ids")
  [[ -z "$clash" ]] || { printf '%s %s:%s overlaps:\n%s\n' "$file" "$user" "$3" "$clash" >&2; exit 1; }
  { grep -v "^$user:" "$file" || true; echo "$user:$3"; } >"$file.new"
  install -m 644 -o root -g root "$file.new" "$file" && rm -f "$file.new"
  CHANGED+=("$file $user"); MIGRATE+=("$user")
}
for u in secbot claude; do
  set_subids subuid "$u" "${SUBIDS[$u]}"
  set_subids subgid "$u" "${SUBIDS[$u]}"
done

# Lingering keeps each user's systemd and /run/user/<uid> up without a login: rootless Podman needs both.
for u in secbot claude; do
  [[ -e /var/lib/systemd/linger/$u ]] || { loginctl enable-linger "$u"; CHANGED+=("linger $u"); }
  systemctl start "user@$(id -u "$u").service"
done
for u in $(printf '%s\n' "${MIGRATE[@]}" | sort -u); do
  as_user "$u" podman system migrate
done

# --- egress: tinyproxy allowlist + nftables for claude and its subordinate uids --------------------
install_if_changed "$STAGING/security-bot/tinyproxy.conf" /etc/tinyproxy/tinyproxy.conf 644 root:root
install_if_changed "$STAGING/security-bot/tinyproxy.filter" /etc/tinyproxy/filter 644 root:root
# tinyproxy binds 192.168.7.34, which isn't there yet when network.target is reached: at boot it exits with "Could not
# create listening sockets" and stays down until the next apply. Wait for the network, and retry if it still loses.
install -d -m 755 -o root -g root /etc/systemd/system/tinyproxy.service.d
install_stdin /etc/systemd/system/tinyproxy.service.d/wait-online.conf 644 root:root <<'EOF'
[Unit]
After=network-online.target
Wants=network-online.target

[Service]
Restart=on-failure
RestartSec=5
EOF
changed /etc/systemd/system/tinyproxy.service.d/wait-online.conf && systemctl daemon-reload
systemctl enable -q tinyproxy
if changed /etc/tinyproxy/tinyproxy.conf || changed /etc/tinyproxy/filter; then
  systemctl restart tinyproxy
else
  systemctl start tinyproxy
fi
systemctl is-active -q tinyproxy || { echo "tinyproxy is not running" >&2; exit 1; }

# The rules name claude's subordinate range literally: it must be the one SUBIDS gives claude.
start=${SUBIDS[claude]%%:*} count=${SUBIDS[claude]##*:}
grep -qxF "define claude_uids = { \"claude\", $start-$((start + count - 1)) }" "$STAGING/security-bot/nftables-claude.nft" \
  || egress_unconfined "nftables-claude.nft's claude_uids does not match claude's subordinate ids ($start-$((start + count - 1)))"
root_only_dir /etc
install -d -m 755 -o root -g root /etc/nftables.d
install_if_changed "$STAGING/security-bot/nftables-claude.nft" /etc/nftables.d/security-bot.nft 644 root:root
install_stdin /etc/nftables.conf 755 root:root <<'EOF'
#!/usr/sbin/nft -f
# Managed by forge/apply-security-bot.sh; nftables.service loads it at boot.
flush ruleset
include "/etc/nftables.d/security-bot.nft"
EOF
claude_rules_loaded() { grep -Eq "skuid \\{ [0-9]+, $start-$((start + count - 1)) \\} .*drop" <<<"$(nft list chain inet security_bot output 2>/dev/null)"; }
systemctl enable -q nftables
if ! systemctl is-active -q nftables; then
  systemctl start nftables || egress_unconfined
elif changed /etc/nftables.conf || changed /etc/nftables.d/security-bot.nft || ! claude_rules_loaded; then
  systemctl reload nftables || egress_unconfined  # reload, not restart: a restart would restart the runner too
fi
claude_rules_loaded || egress_unconfined "the inet security_bot table is missing after the load"
# Loaded is not enough: neither claude nor a uid from its subordinate range (uid 1 in `podman unshare` is the range's
# first id) may send anywhere but the proxy.
probe_blocked claude as_user claude timeout 5
probe_blocked "claude's subordinate uid $start" as_user claude timeout 60 podman unshare setpriv --reuid=1 --regid=1 --clear-groups

# --- the bot's code ---------------------------------------------------------------------
# /opt/security-bot holds the non-test modules, prompts/ beside security-fix.ts, sbx, security-handover, security-load
# and composer.phar,
# all root's: secbot, claude and runner can read and run them, never change them.
root_only_dir /opt
src="$STAGING/security-bot"
rm -rf /opt/security-bot.new && mkdir /opt/security-bot.new
for f in "$src"/*.ts; do [[ $f == *.test.ts ]] || cp "$f" /opt/security-bot.new/; done
cp -R "$src/prompts" "$src/sbx" "$src/security-handover" "$src/security-load" /opt/security-bot.new/
[[ -f /opt/security-bot/composer.phar ]] && cp -p /opt/security-bot/composer.phar /opt/security-bot.new/
chown -R root:root /opt/security-bot.new && chmod -R u=rwX,go=rX /opt/security-bot.new
chmod 755 /opt/security-bot.new/{security-run.ts,try-fix.ts,sbx,security-handover,security-load}
if ! diff -r /opt/security-bot.new /opt/security-bot >/dev/null 2>&1; then
  rm -rf /opt/security-bot && mv /opt/security-bot.new /opt/security-bot
  CHANGED+=("/opt/security-bot")
else
  rm -rf /opt/security-bot.new
fi

# Composer: sbx and the gate mount it into the site's image as /usr/local/bin/composer.
if ! sha256_ok /opt/security-bot/composer.phar "$COMPOSER_SHA256"; then
  tmp=$(mktemp)
  curl -fsSL -o "$tmp" "https://getcomposer.org/download/$COMPOSER_VERSION/composer.phar"
  sha256_ok "$tmp" "$COMPOSER_SHA256" || { echo "composer $COMPOSER_VERSION: sha256 mismatch (bump COMPOSER_SHA256 with the version)" >&2; rm -f "$tmp"; exit 1; }
  install_if_changed "$tmp" /opt/security-bot/composer.phar 755 root:root
  rm -f "$tmp"
fi

# security-run.ts's shebang carries the warning flag (Node >= 22.18 strips types by default); security-fix.ts has no
# shebang, so it gets a wrapper. security-handover (run as root) and security-load (a sudoers target) are root-owned
# copies, not links into /opt.
root_only_dir /usr/local/bin
ln -sfn /opt/security-bot/security-run.ts /usr/local/bin/security-run
ln -sfn /opt/security-bot/sbx /usr/local/bin/sbx
install_stdin /usr/local/bin/security-fix 755 root:root <<'EOF'
#!/bin/sh
exec /usr/bin/node --disable-warning=ExperimentalWarning /opt/security-bot/security-fix.ts "$@"
EOF
install_if_changed /opt/security-bot/security-handover /usr/local/sbin/security-handover 755 root:root
install_if_changed /opt/security-bot/security-load /usr/local/bin/security-load 755 root:root

# --- state and run directories ---------------------------------------------------------------
# state.db, secbot's gate checkouts and Trivy's cache in /var/lib/security-bot (gate/ and trivy/ out of claude's reach);
# claude's work dirs in work/. Root makes only the top directory (in root's /var/lib); secbot makes what goes inside it.
root_only_dir /var/lib
install -d -m 755 -o secbot -g secbot /var/lib/security-bot
as_user secbot sh -c 'cd /var/lib/security-bot && mkdir -p work gate trivy && chmod 755 work && chmod 700 gate trivy'
# The run lock (/run/security-bot/run.lock); /run is a tmpfs, so tmpfiles makes the directory again at boot.
install_stdin /etc/tmpfiles.d/security-bot.conf 644 root:root <<'EOF'
d /run/security-bot 0750 secbot secbot -
EOF
systemd-tmpfiles --create /etc/tmpfiles.d/security-bot.conf

# --- Trivy (image scans, as secbot) -----------------------------------------------------------
# Only root and secbot's group can run the binary: claude gets no scanner. The wrapper points it at secbot's cache and
# keeps the usage report and release check off. It leaves the caller's directory: a trivy.yaml or .trivyignore there
# could hide findings.
root_only_dir /usr/local
install -d -m 755 -o root -g root /usr/local/libexec
if [[ "$(/usr/local/libexec/trivy --version 2>/dev/null | head -n1)" != "Version: $TRIVY_VERSION" ]]; then
  tmp=$(mktemp -d)
  curl -fsSL -o "$tmp/trivy.tar.gz" "https://github.com/aquasecurity/trivy/releases/download/v$TRIVY_VERSION/trivy_${TRIVY_VERSION}_Linux-64bit.tar.gz"
  sha256_ok "$tmp/trivy.tar.gz" "$TRIVY_SHA256" || { echo "trivy $TRIVY_VERSION: sha256 mismatch (bump TRIVY_SHA256 with the version)" >&2; rm -rf "$tmp"; exit 1; }
  tar -xzf "$tmp/trivy.tar.gz" -C "$tmp" --no-same-owner trivy
  install_if_changed "$tmp/trivy" /usr/local/libexec/trivy 750 root:secbot
  rm -rf "$tmp"
fi
# The mode is what keeps claude out, so check it on every apply, not only on a new version.
if [[ "$(stat -c '%a %U:%G' /usr/local/libexec/trivy)" != "750 root:secbot" ]]; then
  chown root:secbot /usr/local/libexec/trivy && chmod 750 /usr/local/libexec/trivy
  CHANGED+=("/usr/local/libexec/trivy owner/mode")
fi
install_stdin /usr/local/bin/trivy 755 root:root <<'EOF'
#!/bin/sh
export TRIVY_CACHE_DIR=/var/lib/security-bot/trivy TRIVY_DISABLE_TELEMETRY=true TRIVY_SKIP_VERSION_CHECK=true
# Root would leave files in the cache that secbot can't read or replace.
[ "$(id -u)" != 0 ] || { echo "trivy: run it as secbot, not root" >&2; exit 1; }
cd / || exit
exec /usr/local/libexec/trivy "$@"
EOF

# security-handover chowns trees claude wrote, as root: claude must not be able to plant links to others' files there.
install_stdin /etc/sysctl.d/60-security-bot.conf 644 root:root <<'EOF'
fs.protected_hardlinks = 1
fs.protected_symlinks = 1
EOF
sysctl -q -p /etc/sysctl.d/60-security-bot.conf >/dev/null 2>&1 || true  # an unprivileged LXC may not write these
for k in fs.protected_hardlinks fs.protected_symlinks; do
  [[ "$(sysctl -n "$k" 2>/dev/null)" == 1 ]] \
    || echo "WARNING: $k is not 1, and this LXC cannot set it (it is the host kernel's): set it on meanie" >&2
done

# --- secrets: each readable only by its user ----------------------------------------------
install -d -m 711 -o root -g root /etc/security-bot
for f in forgejo-token ntfy-token hc-url kubeconfig; do
  install_if_changed "$STAGING/$f" "/etc/security-bot/$f" 400 secbot:secbot
done
install_if_changed "$STAGING/claude-token" /etc/security-bot/claude-token 400 claude:claude

# --- sudoers ------------------------------------------------------------------------------
root_only_dir /etc/sudoers.d
cat > /etc/sudoers.d/security-bot.new <<'EOF'
# Jobs on this runner may start the bot's run as secbot in its three forms and nothing else ("" = no arguments).
# secbot may run a Claude stage as claude, load the site image it pulled into claude's podman (security-load takes no
# arguments and reads the archive from stdin), and hand a work directory over as root; security-fix and
# security-handover check their own arguments. env_reset keeps the caller's environment out of each.
Defaults!/usr/local/bin/security-run env_reset
Defaults!/usr/local/bin/security-fix env_reset
Defaults!/usr/local/bin/security-load env_reset
Defaults!/usr/local/sbin/security-handover env_reset
runner ALL=(secbot) NOPASSWD: /usr/local/bin/security-run "", /usr/local/bin/security-run --scan, /usr/local/bin/security-run --dry-run
secbot ALL=(claude) NOPASSWD: /usr/local/bin/security-fix, /usr/local/bin/security-load ""
secbot ALL=(root) NOPASSWD: /usr/local/sbin/security-handover
EOF
chmod 440 /etc/sudoers.d/security-bot.new
visudo -cqf /etc/sudoers.d/security-bot.new || { echo "sudoers check failed" >&2; rm -f /etc/sudoers.d/security-bot.new; exit 1; }
if ! cmp -s /etc/sudoers.d/security-bot.new /etc/sudoers.d/security-bot; then
  mv /etc/sudoers.d/security-bot.new /etc/sudoers.d/security-bot; CHANGED+=("/etc/sudoers.d/security-bot")
else
  rm /etc/sudoers.d/security-bot.new
fi

# --- forgejo-runner binary (sha256 + Forgejo release key) ------------------------------------
if [[ "$(/usr/local/bin/forgejo-runner --version 2>/dev/null)" != *"v$RUNNER_VERSION"* ]]; then
  tmp=$(mktemp -d)
  base="https://code.forgejo.org/forgejo/runner/releases/download/v$RUNNER_VERSION/forgejo-runner-$RUNNER_VERSION-linux-amd64"
  curl -fsSL -o "$tmp/forgejo-runner" "$base"
  curl -fsSL -o "$tmp/forgejo-runner.sha256" "$base.sha256"
  curl -fsSL -o "$tmp/forgejo-runner.asc" "$base.asc"
  (cd "$tmp" && echo "$(cut -d' ' -f1 forgejo-runner.sha256)  forgejo-runner" | sha256sum -c --quiet)
  export GNUPGHOME="$tmp/gnupg"; mkdir -m 700 "$GNUPGHOME"
  gpg -q --keyserver hkps://keys.openpgp.org --recv-keys "$FORGEJO_KEY"
  gpg -q --verify "$tmp/forgejo-runner.asc" "$tmp/forgejo-runner"
  unset GNUPGHOME
  install -m 755 "$tmp/forgejo-runner" /usr/local/bin/forgejo-runner
  rm -rf "$tmp"
  CHANGED+=("forgejo-runner v$RUNNER_VERSION"); RESTART+=(binary)
fi

# --- runner config + registration ------------------------------------------------------------
install -d -m 755 -o root -g root /etc/forgejo-runner
install_if_changed "$STAGING/security-bot-runner-config.yaml" /etc/forgejo-runner/config.yaml 644 root:root
changed /etc/forgejo-runner/config.yaml && RESTART+=(config)
if [[ ! -s /home/runner/.runner ]]; then
  [[ -s "$STAGING/runner-token" ]] || { echo "set FORGEJO_RUNNER_TOKEN (the registration token of the security-bot repo) to register" >&2; exit 1; }
  # The token goes in on stdin, never on a command line any user could read in /proc. Interactive register reads the
  # instance, the token and the name; the label comes from config.yaml.
  { echo https://forgejo.vaderrp.com; cat "$STAGING/runner-token"; echo; echo security-bot; } \
    | su - runner -c 'rm -f .runner && forgejo-runner register --config /etc/forgejo-runner/config.yaml'
  [[ -s /home/runner/.runner ]] || { echo "forgejo-runner register did not write ~runner/.runner" >&2; exit 1; }
  CHANGED+=("registered runner"); RESTART+=(registration)
fi

# --- systemd unit ---------------------------------------------------------------------------
# Requires=nftables.service: if claude's egress rules fail to load at boot, the runner (so the bot) stays down.
root_only_dir /etc/systemd/system
cat > /etc/systemd/system/forgejo-runner.service.new <<'EOF'
[Unit]
Description=Forgejo Runner (host mode, label security-bot)
After=network-online.target nftables.service tinyproxy.service
Wants=network-online.target
Requires=nftables.service

[Service]
User=runner
WorkingDirectory=/home/runner
Environment=PATH=/usr/local/bin:/usr/bin:/bin
ExecStart=/usr/local/bin/forgejo-runner daemon --config /etc/forgejo-runner/config.yaml
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
if ! cmp -s /etc/systemd/system/forgejo-runner.service.new /etc/systemd/system/forgejo-runner.service; then
  mv /etc/systemd/system/forgejo-runner.service.new /etc/systemd/system/forgejo-runner.service
  systemctl daemon-reload
  CHANGED+=("forgejo-runner.service"); RESTART+=(unit)
else
  rm /etc/systemd/system/forgejo-runner.service.new
fi
systemctl enable -q forgejo-runner
if [[ ${#RESTART[@]} -gt 0 ]]; then
  systemctl restart forgejo-runner
else
  systemctl start forgejo-runner  # back up after an earlier apply stopped it on an egress failure
fi
systemctl is-active -q forgejo-runner || { echo "forgejo-runner is not running" >&2; exit 1; }

# --- listeners ------------------------------------------------------------------------------
# Only sshd (or systemd holding its socket) on :22 and tinyproxy on :3128 may listen. claude reaches neither but the
# proxy; anything else listening is a relay nobody planned for.
listeners=$(ss -Hltnup)
unknown=$(awk '{
  port = $5; sub(/.*:/, "", port)
  name = $0; sub(/.*users:\(\("/, "", name); sub(/".*/, "", name)
  if (!((port == "22" && (name ~ /^sshd/ || name == "systemd")) || (port == "3128" && name == "tinyproxy"))) print
}' <<<"$listeners")
[[ -z "$unknown" ]] || { printf 'unexpected listeners:\n%s\nall listeners:\n%s\n' "$unknown" "$listeners" >&2; exit 1; }

if [[ ${#CHANGED[@]} -eq 0 ]]; then echo "security-bot: no changes"; else printf 'security-bot changed: %s\n' "${CHANGED[@]}"; fi
