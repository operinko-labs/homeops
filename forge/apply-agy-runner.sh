#!/usr/bin/env bash
# Idempotent apply for the agy runner LXC (133): Node 22, forgejo-runner in host mode as user `runner`, the agy-review
# script, the agy-reviewer token, and the agy CLI. Pass FORGEJO_RUNNER_TOKEN (an org-scope token) to register.
set -euo pipefail
STAGING="$(cd "$(dirname "$0")" && pwd)"
RUNNER_VERSION=13.2.0  # keep equal to forgejo-runner1/2 (forge/README.md "Upgrades")
FORGEJO_KEY=EB114F5E6C0DC2BCDD183550A4B61A2DC5923710
CHANGED=()
RESTART=()  # only runner binary/config/unit/registration changes restart it: a restart kills a running review
export DEBIAN_FRONTEND=noninteractive

pkg_installed() { dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null | grep -qx installed; }
install_if_changed() {  # <src> <dest> <mode> <owner>
  if ! cmp -s "$1" "$2" 2>/dev/null; then
    install -m "$3" -o "${4%%:*}" -g "${4##*:}" "$1" "$2"
    CHANGED+=("$2")
  fi
}

# --- packages -----------------------------------------------------------------
for p in git jq curl ca-certificates gnupg; do
  pkg_installed "$p" || { apt-get update -qq; apt-get install -y -qq git jq curl ca-certificates gnupg; CHANGED+=("base packages"); break; }
done
node_ok() { command -v node >/dev/null && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=18)?0:1)'; }
if ! node_ok; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null
  apt-get install -y -qq nodejs
  node_ok || { echo "node $(node --version) is older than 22.18" >&2; exit 1; }
  CHANGED+=("nodejs $(node --version)")
fi

# --- runner user ----------------------------------------------------------------
id runner >/dev/null 2>&1 || { useradd --create-home --shell /bin/bash runner; CHANGED+=("user runner"); }

# --- forgejo-runner binary (sha256 + Forgejo release key) ------------------------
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

# --- runner config + registration --------------------------------------------------
mkdir -p /etc/forgejo-runner
install_if_changed "$STAGING/config.yaml" /etc/forgejo-runner/config.yaml 644 root:root && [[ " ${CHANGED[*]} " == *" /etc/forgejo-runner/config.yaml "* ]] && RESTART+=(config) || true
if [[ ! -s /home/runner/.runner ]]; then
  : "${FORGEJO_RUNNER_TOKEN:?set FORGEJO_RUNNER_TOKEN (org-scope registration token) to register}"
  su - runner -c "forgejo-runner register --no-interactive --config /etc/forgejo-runner/config.yaml \
    --instance https://forgejo.vaderrp.com --token '$FORGEJO_RUNNER_TOKEN' --name agy-runner --labels agy:host"
  CHANGED+=("registered runner"); RESTART+=(registration)
fi

# --- agy-review script + token ------------------------------------------------------
mkdir -p /opt/agy-review
if ! diff -rq -x lib.test.ts "$STAGING/agy-review" /opt/agy-review >/dev/null 2>&1; then
  rm -rf /opt/agy-review.new && cp -r "$STAGING/agy-review" /opt/agy-review.new
  rm -f /opt/agy-review.new/lib.test.ts
  chown -R root:root /opt/agy-review.new && chmod -R a+rX,go-w /opt/agy-review.new
  chmod 755 /opt/agy-review.new/agy-review.ts /opt/agy-review.new/agy-watch.sh /opt/agy-review.new/vendor/antigravity/bin/antigravity-delegate
  rm -rf /opt/agy-review && mv /opt/agy-review.new /opt/agy-review
  CHANGED+=("/opt/agy-review")
fi
ln -sfn /opt/agy-review/agy-review.ts /usr/local/bin/agy-review
ln -sfn /opt/agy-review/agy-watch.sh /usr/local/bin/agy-watch
install -d -m 750 -o root -g runner /etc/agy-review
install_if_changed "$STAGING/token" /etc/agy-review/token 400 runner:runner

# --- agy CLI for runner (it updates itself; sign-in is manual, see forge/README.md) ----
if [[ ! -x /home/runner/.local/bin/agy ]]; then
  su - runner -c 'curl -fsSL https://antigravity.google/cli/install.sh | bash' >/dev/null
  CHANGED+=("agy CLI")
fi

# antigravity-delegate runs agy with a private home (--gemini-dir). agy 1.5.2x keeps its sign-in inside the home
# (antigravity-cli/antigravity-oauth-token), so point the private home at the one `agy` writes when you sign in.
linked=$(su - runner -c 'src=$HOME/.gemini/antigravity-cli/antigravity-oauth-token
  dst=$HOME/.local/state/spider-antigravity/gemini/antigravity-cli/antigravity-oauth-token
  if [ -f "$src" ] && [ ! -e "$dst" ]; then mkdir -p -m 700 "$(dirname "$dst")"; ln -s "$src" "$dst"; echo yes; fi')
[[ "$linked" == yes ]] && CHANGED+=("agy sign-in link for the delegate's home")

# --- systemd unit --------------------------------------------------------------------
cat > /etc/systemd/system/forgejo-runner.service.new <<'EOF'
[Unit]
Description=Forgejo Runner (host mode, label agy)
After=network-online.target
Wants=network-online.target

[Service]
User=runner
WorkingDirectory=/home/runner
Environment=PATH=/home/runner/.local/bin:/usr/local/bin:/usr/bin:/bin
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
fi
systemctl is-active -q forgejo-runner || { echo "forgejo-runner is not running" >&2; exit 1; }

if [[ ${#CHANGED[@]} -eq 0 ]]; then echo "agy-runner: no changes"; else printf 'agy-runner changed: %s\n' "${CHANGED[@]}"; fi
