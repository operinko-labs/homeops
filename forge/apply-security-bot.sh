#!/usr/bin/env bash
# Idempotent apply for the security-bot LXC (134). Three users: `runner` runs forgejo-runner's jobs (host mode), `secbot`
# runs the bot (security-run) and alone holds the Forgejo token, the ntfy token, the Healthchecks URL and the
# kubeconfig, and `claude` runs the Claude stages (security-fix) and holds only the Claude token. claude's traffic leaves
# only through tinyproxy's allowlist (nftables drops the rest), and Composer runs in rootless Podman. Pass
# FORGEJO_RUNNER_TOKEN (the operinko-labs/security-bot repo's registration token) to register.
set -euo pipefail
STAGING="$(cd "$(dirname "$0")" && pwd)"
RUNNER_VERSION=13.2.0  # keep equal to apply-runner.sh (forge/README.md "Upgrades")
FORGEJO_KEY=EB114F5E6C0DC2BCDD183550A4B61A2DC5923710
CLAUDE_CODE_VERSION=2.1.334  # security-fix.ts's CLI flags were checked on this version
COMPOSER_VERSION=2.11.4
COMPOSER_SHA256=564e8ef1c09f08d3e3244b652e61379ee5153a8ea014debce0490ac9f81ec8de  # getcomposer.org/download/<v>/composer.phar.sha256sum
KUBECTL_VERSION=1.37.0  # the cluster's (talos/talenv.yaml); rollout.ts runs kubectl
KUBECTL_SHA256=6129359f4e1f3848a5572ccb0b26cf28b8ca08cef38c95a765b2f64a2c961a2f  # dl.k8s.io/release/v<v>/bin/linux/amd64/kubectl.sha256
PROXY=http://192.168.7.34:3128
# Subordinate ids for rootless Podman, <start>:<count>. An unprivileged LXC maps only ids 0-65535, so the ranges sit
# inside that, above the real users' ids, below nobody (65534) and apart from each other.
declare -A SUBIDS=([secbot]=10000:25000 [claude]=35000:25000)
CHANGED=()
RESTART=()  # only runner binary/config/unit/registration changes restart it: a restart kills a running job
MIGRATE=()  # users whose subordinate ids changed: their Podman storage needs `podman system migrate`
export DEBIAN_FRONTEND=noninteractive

pkg_installed() { [[ "$(dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null)" == installed ]]; }
install_if_changed() {  # <src> <dest> <mode> <owner>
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
# Never run the bot with claude unconfined: stop the runner, so no job starts, and fail the apply.
egress_unconfined() {
  [[ -n "${1:-}" ]] && echo "$1" >&2
  systemctl disable -q --now forgejo-runner 2>/dev/null || true
  echo "nftables could not load — egress is NOT confined; stopping" >&2
  exit 1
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
node_ok() { command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'; }
if ! node_ok; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs
  node_ok || { echo "node $(node --version) is older than 22.18" >&2; exit 1; }
  CHANGED+=("nodejs $(node --version)")
fi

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
  sha256_ok "$tmp" "$KUBECTL_SHA256" || { echo "kubectl v$KUBECTL_VERSION: sha256 mismatch" >&2; rm -f "$tmp"; exit 1; }
  install -m 755 -o root -g root "$tmp" /usr/local/bin/kubectl
  rm -f "$tmp"
  CHANGED+=("kubectl v$KUBECTL_VERSION")
fi

# --- users ------------------------------------------------------------------------------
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
  (cd / && runuser -u "$u" -- env HOME="/home/$u" XDG_RUNTIME_DIR="/run/user/$(id -u "$u")" podman system migrate)
done

# --- egress: tinyproxy allowlist + nftables for claude ----------------------------------------
install_if_changed "$STAGING/security-bot/tinyproxy.conf" /etc/tinyproxy/tinyproxy.conf 644 root:root
install_if_changed "$STAGING/security-bot/tinyproxy.filter" /etc/tinyproxy/filter 644 root:root
systemctl enable -q tinyproxy
if changed /etc/tinyproxy/tinyproxy.conf || changed /etc/tinyproxy/filter; then
  systemctl restart tinyproxy
else
  systemctl start tinyproxy
fi
systemctl is-active -q tinyproxy || { echo "tinyproxy is not running" >&2; exit 1; }

install -d -m 755 /etc/nftables.d
install_if_changed "$STAGING/security-bot/nftables-claude.nft" /etc/nftables.d/security-bot.nft 644 root:root
install_stdin /etc/nftables.conf 755 root:root <<'EOF'
#!/usr/sbin/nft -f
# Managed by forge/apply-security-bot.sh; nftables.service loads it at boot.
flush ruleset
include "/etc/nftables.d/security-bot.nft"
EOF
claude_rules_loaded() { grep -Eq 'skuid .*drop' <<<"$(nft list chain inet security_bot output 2>/dev/null)"; }
systemctl enable -q nftables
if ! systemctl is-active -q nftables; then
  systemctl start nftables || egress_unconfined
elif changed /etc/nftables.conf || changed /etc/nftables.d/security-bot.nft || ! claude_rules_loaded; then
  systemctl reload nftables || egress_unconfined  # reload, not restart: a restart would restart the runner too
fi
claude_rules_loaded || egress_unconfined "the inet security_bot table is missing after the load"
# Loaded is not enough: claude must not reach Forgejo directly (the drop fails connect() at once).
if (cd / && runuser -u claude -- timeout 5 bash -c 'exec 3<>/dev/tcp/192.168.7.30/3000') 2>/dev/null; then
  egress_unconfined "claude opened a connection to 192.168.7.30:3000 past the rules"
fi

# --- the bot's code ---------------------------------------------------------------------
# /opt/security-bot holds the non-test modules, prompts/ beside security-fix.ts, sbx, security-handover and composer.phar,
# all root's: secbot, claude and runner can read and run them, never change them.
src="$STAGING/security-bot"
rm -rf /opt/security-bot.new && mkdir /opt/security-bot.new
for f in "$src"/*.ts; do [[ $f == *.test.ts ]] || cp "$f" /opt/security-bot.new/; done
cp -R "$src/prompts" "$src/sbx" "$src/security-handover" /opt/security-bot.new/
[[ -f /opt/security-bot/composer.phar ]] && cp -p /opt/security-bot/composer.phar /opt/security-bot.new/
chown -R root:root /opt/security-bot.new && chmod -R u=rwX,go=rX /opt/security-bot.new
chmod 755 /opt/security-bot.new/{security-run.ts,try-fix.ts,sbx,security-handover}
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
  sha256_ok "$tmp" "$COMPOSER_SHA256" || { echo "composer $COMPOSER_VERSION: sha256 mismatch" >&2; rm -f "$tmp"; exit 1; }
  install -m 755 -o root -g root "$tmp" /opt/security-bot/composer.phar
  rm -f "$tmp"
  CHANGED+=("composer $COMPOSER_VERSION")
fi

# security-run.ts's shebang carries the warning flag (Node >= 22.18 strips types by default); security-fix.ts has no
# shebang, so it gets a wrapper. security-handover runs as root: a root-owned copy, not a link into /opt.
ln -sfn /opt/security-bot/security-run.ts /usr/local/bin/security-run
ln -sfn /opt/security-bot/sbx /usr/local/bin/sbx
install_stdin /usr/local/bin/security-fix 755 root:root <<'EOF'
#!/bin/sh
exec /usr/bin/node --disable-warning=ExperimentalWarning /opt/security-bot/security-fix.ts "$@"
EOF
install_if_changed /opt/security-bot/security-handover /usr/local/sbin/security-handover 755 root:root

# --- state and run directories ---------------------------------------------------------------
# state.db and secbot's gate checkouts in /var/lib/security-bot (gate/ out of claude's reach); claude's work dirs in work/.
install -d -m 755 -o secbot -g secbot /var/lib/security-bot /var/lib/security-bot/work
install -d -m 700 -o secbot -g secbot /var/lib/security-bot/gate
# The run lock (/run/security-bot/run.lock); /run is a tmpfs, so tmpfiles makes the directory again at boot.
install_stdin /etc/tmpfiles.d/security-bot.conf 644 root:root <<'EOF'
d /run/security-bot 0750 secbot secbot -
EOF
systemd-tmpfiles --create /etc/tmpfiles.d/security-bot.conf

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

# sudo's env_reset drops any proxy variable, so claude's Podman (the site image pull) takes tinyproxy from here.
install -d -m 700 -o claude -g claude /home/claude/.config /home/claude/.config/containers
install_stdin /home/claude/.config/containers/containers.conf 644 claude:claude <<EOF
[engine]
env = ["HTTPS_PROXY=$PROXY", "HTTP_PROXY=$PROXY"]
EOF

# --- sudoers ------------------------------------------------------------------------------
cat > /etc/sudoers.d/security-bot.new <<'EOF'
# Jobs on this runner may start the bot's run as secbot in its three forms and nothing else ("" = no arguments).
# secbot may run a Claude stage and pull the site image as claude, and hand a work directory over as root;
# security-fix and security-handover check their own arguments. env_reset keeps the caller's environment out of each.
Defaults!/usr/local/bin/security-run env_reset
Defaults!/usr/local/bin/security-fix env_reset
Defaults!/usr/bin/podman env_reset
Defaults!/usr/local/sbin/security-handover env_reset
runner ALL=(secbot) NOPASSWD: /usr/local/bin/security-run "", /usr/local/bin/security-run --scan, /usr/local/bin/security-run --dry-run
secbot ALL=(claude) NOPASSWD: /usr/local/bin/security-fix, /usr/bin/podman pull *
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
mkdir -p /etc/forgejo-runner
install_if_changed "$STAGING/security-bot-runner-config.yaml" /etc/forgejo-runner/config.yaml 644 root:root
changed /etc/forgejo-runner/config.yaml && RESTART+=(config)
if [[ ! -s /home/runner/.runner ]]; then
  : "${FORGEJO_RUNNER_TOKEN:?set FORGEJO_RUNNER_TOKEN (the registration token of the security-bot repo) to register}"
  su - runner -c "forgejo-runner register --no-interactive --config /etc/forgejo-runner/config.yaml \
    --instance https://forgejo.vaderrp.com --token '$FORGEJO_RUNNER_TOKEN' --name security-bot --labels security-bot:host"
  CHANGED+=("registered runner"); RESTART+=(registration)
fi

# --- systemd unit ---------------------------------------------------------------------------
# Requires=nftables.service: if claude's egress rules fail to load at boot, the runner (so the bot) stays down.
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

if [[ ${#CHANGED[@]} -eq 0 ]]; then echo "security-bot: no changes"; else printf 'security-bot changed: %s\n' "${CHANGED[@]}"; fi
