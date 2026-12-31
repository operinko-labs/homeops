#!/usr/bin/env bash
# Idempotent runner apply: swap podman -> docker-ce, install config, register.
# Registration token is fetched lazily; pass FORGEJO_RUNNER_TOKEN env if re-registering.
set -euo pipefail
STAGING="$(cd "$(dirname "$0")" && pwd)"
# Pinned: community-scripts' update-apps.sh installs whatever release is newest by date, and on
# 2026-12-12 that swapped 13.2.0 for 12.13.3. Keep equal to apply-agy-runner.sh.
RUNNER_VERSION=13.2.0
FORGEJO_KEY=EB114F5E6C0DC2BCDD183550A4B61A2DC5923710
CHANGED=()
CACHE_CHANGED=()  # cache server changes restart only the cache server, not the runner
export DEBIAN_FRONTEND=noninteractive

# `dpkg -s` also succeeds for purged-but-not-purged packages (Status
# "deinstall ok config-files"), which would make the podman branch below fire on
# every run. Only a "installed" status counts.
pkg_installed() { dpkg-query -W -f='${db:Status-Status}' "$1" 2>/dev/null | grep -qx installed; }

# --- docker-ce instead of podman --------------------------------------------
if pkg_installed podman || pkg_installed podman-docker; then
  systemctl disable --now podman.socket podman 2>/dev/null || true
  apt-get purge -y -qq podman podman-docker
  apt-get autoremove --purge -y -qq
  CHANGED+=("removed podman")
fi
if ! pkg_installed docker-ce; then
  apt-get update -qq && apt-get install -y -qq ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin qemu-user-static
  systemctl enable --now docker
  CHANGED+=("installed docker-ce + qemu-user-static")
fi

# --- forgejo-runner binary (sha256 + Forgejo release key) -------------------
if [[ "$(/usr/local/bin/forgejo-runner --version 2>/dev/null)" != *"v$RUNNER_VERSION"* ]]; then
  pkg_installed gnupg || { apt-get update -qq; apt-get install -y -qq gnupg; }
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
  CHANGED+=("forgejo-runner v$RUNNER_VERSION")
  CACHE_CHANGED+=("forgejo-runner v$RUNNER_VERSION")
fi

# --- docker address pools ---------------------------------------------------
# Per-job networks (container.network: "") draw from the default pools, whose
# tail is 192.168.0.0/16 in /20s and would shadow LAN subnets. Keep them all in
# 172.16.0.0/12 as /24s (4096 networks). Restarting docker kills running jobs.
cat > /etc/docker/daemon.json.new <<'EOF'
{
  "default-address-pools": [{ "base": "172.16.0.0/12", "size": 24 }]
}
EOF
if ! cmp -s /etc/docker/daemon.json.new /etc/docker/daemon.json; then
  mv /etc/docker/daemon.json.new /etc/docker/daemon.json
  systemctl restart docker
  CHANGED+=("/etc/docker/daemon.json")
else
  rm /etc/docker/daemon.json.new
fi

# --- runner config -----------------------------------------------------------
mkdir -p /etc/forgejo-runner
if ! cmp -s "$STAGING/config.yaml" /etc/forgejo-runner/config.yaml 2>/dev/null; then
  install -m 600 "$STAGING/config.yaml" /etc/forgejo-runner/config.yaml
  CHANGED+=("/etc/forgejo-runner/config.yaml")
fi

# --- registration (once; .runner survives config changes) --------------------
if [[ ! -s /etc/forgejo-runner/.runner ]]; then
  : "${FORGEJO_RUNNER_TOKEN:?set FORGEJO_RUNNER_TOKEN to register}"
  (cd /etc/forgejo-runner && forgejo-runner register --no-interactive \
    --instance https://forgejo.vaderrp.com \
    --token "$FORGEJO_RUNNER_TOKEN" \
    --name "$(hostname)" \
    --labels "ubuntu-latest:docker://ghcr.io/catthehacker/ubuntu:act-latest,linux-amd64:docker://node:22-bookworm")
  CHANGED+=("registered runner")
fi

# --- systemd unit (replace community-scripts podman-flavored unit) ----------
cat > /etc/systemd/system/forgejo-runner.service.new <<'EOF'
[Unit]
Description=Forgejo Runner
After=docker.service network-online.target
Requires=docker.service

[Service]
User=root
WorkingDirectory=/etc/forgejo-runner
ExecStart=/usr/local/bin/forgejo-runner daemon --config /etc/forgejo-runner/config.yaml
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
if ! cmp -s /etc/systemd/system/forgejo-runner.service.new /etc/systemd/system/forgejo-runner.service; then
  mv /etc/systemd/system/forgejo-runner.service.new /etc/systemd/system/forgejo-runner.service
  systemctl daemon-reload
  CHANGED+=("forgejo-runner.service")
else
  rm /etc/systemd/system/forgejo-runner.service.new
fi

# --- weekly docker prune (CI leaks volumes/images; ZFS refquota = EDQUOT) --
cat > /etc/systemd/system/docker-prune.service.new <<'EOF'
[Unit]
Description=Prune unused Docker images, volumes and build cache
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
ExecStart=/usr/bin/docker system prune -af --volumes
EOF
cat > /etc/systemd/system/docker-prune.timer.new <<'EOF'
[Unit]
Description=Weekly Docker prune

[Timer]
OnCalendar=Sun *-*-* 04:00:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
for u in docker-prune.service docker-prune.timer; do
  if ! cmp -s /etc/systemd/system/$u.new /etc/systemd/system/$u; then
    mv /etc/systemd/system/$u.new /etc/systemd/system/$u
    systemctl daemon-reload
    CHANGED+=("$u")
  else
    rm /etc/systemd/system/$u.new
  fi
done
systemctl is-enabled --quiet docker-prune.timer || { systemctl enable --now docker-prune.timer; CHANGED+=("enabled docker-prune.timer"); }

# --- shared cache server (runner1 only: the recipe stages cache-server.yaml there) --
if [[ -f "$STAGING/cache-server.yaml" ]]; then
  if ! cmp -s "$STAGING/cache-server.yaml" /etc/forgejo-runner/cache-server.yaml 2>/dev/null; then
    install -m 600 "$STAGING/cache-server.yaml" /etc/forgejo-runner/cache-server.yaml
    CACHE_CHANGED+=("/etc/forgejo-runner/cache-server.yaml")
  fi
  cat > /etc/systemd/system/forgejo-runner-cache.service.new <<'EOF'
[Unit]
Description=Forgejo Runner cache server (shared by forgejo-runner1/2)
After=network-online.target
Wants=network-online.target

[Service]
User=root
ExecStart=/usr/local/bin/forgejo-runner cache-server --config /etc/forgejo-runner/cache-server.yaml
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
  if ! cmp -s /etc/systemd/system/forgejo-runner-cache.service.new /etc/systemd/system/forgejo-runner-cache.service; then
    mv /etc/systemd/system/forgejo-runner-cache.service.new /etc/systemd/system/forgejo-runner-cache.service
    systemctl daemon-reload
    CACHE_CHANGED+=("forgejo-runner-cache.service")
  else
    rm /etc/systemd/system/forgejo-runner-cache.service.new
  fi

  # Daily prune of superseded copies: the server only expires entries by age, and docker-prune doesn't see them.
  # Nothing here needs a restart, so it stays out of CHANGED and CACHE_CHANGED.
  install -m 755 "$STAGING/actcache-prune.py" /usr/local/bin/actcache-prune
  cat > /etc/systemd/system/actcache-prune.service <<'EOF'
[Unit]
Description=Delete superseded copies from the Actions cache

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I /usr/local/bin/actcache-prune
EOF
  cat > /etc/systemd/system/actcache-prune.timer <<'EOF'
[Unit]
Description=Daily Actions cache prune

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
  systemctl daemon-reload
  systemctl enable --now actcache-prune.timer
fi

if ((${#CHANGED[@]})); then
  systemctl enable --now forgejo-runner
  systemctl restart forgejo-runner
  printf 'changed: %s\n' "${CHANGED[@]}"
else
  echo "no changes"
fi
systemctl is-active --quiet forgejo-runner || { echo "runner failed to start" >&2; exit 1; }

# After the runner restart: a runner on the old config held the cache directory's bolt.db.
if [[ -f "$STAGING/cache-server.yaml" ]]; then
  systemctl is-enabled --quiet forgejo-runner-cache || { systemctl enable forgejo-runner-cache; CACHE_CHANGED+=("enabled forgejo-runner-cache.service"); }
  # Also when it is stopped or failed with nothing changed, so a retry after a failed start starts it.
  if ((${#CACHE_CHANGED[@]})) || ! systemctl is-active --quiet forgejo-runner-cache; then
    systemctl restart forgejo-runner-cache
    ((${#CACHE_CHANGED[@]})) && printf 'cache server changed: %s\n' "${CACHE_CHANGED[@]}"
  fi
  sleep 2
  systemctl is-active --quiet forgejo-runner-cache || { echo "cache server failed to start" >&2; exit 1; }
fi
