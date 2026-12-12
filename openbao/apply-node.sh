#!/usr/bin/env bash
# Runs on an OpenBao node from /root/.homeops-staging (pushed by
# `just openbao apply-node <n>`). Idempotent: installs the pinned OpenBao
# package, writes config, firewall and cert-sync, and starts OpenBao once the
# seal key and the API certificate are in place.
set -euo pipefail

S=/root/.homeops-staging
: "${OPENBAO_VERSION:?OPENBAO_VERSION must be set (without the leading v)}"
: "${NODE_NAME:?NODE_NAME must be set}"
: "${SEAL_KEY_ID:?SEAL_KEY_ID must be set}"
CHANGED=""

install_file() { # src dest mode owner:group [restart]
    if ! cmp -s "$1" "$2" 2>/dev/null; then
        install -D -m "$3" -o "${4%:*}" -g "${4#*:}" "$1" "$2"
        CHANGED="$CHANGED $(basename "$2")"
        [[ "${5:-}" == restart ]] && RESTART=1
    fi
    chown "$4" "$2"
    chmod "$3" "$2"
}
RESTART=0

# --- packages
need=()
for p in nftables rclone jq curl ca-certificates openssl; do
    grep -q 'install ok installed' <<<"$(dpkg-query -W -f='${Status}' "$p" 2>/dev/null)" || need+=("$p")
done
if [[ ${#need[@]} -gt 0 ]]; then
    apt-get update -qq
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need[@]}"
    CHANGED="$CHANGED apt:${need[*]}"
fi

have="$(dpkg-query -W -f='${Version}' openbao 2>/dev/null || true)"
if [[ "$have" != "$OPENBAO_VERSION" ]]; then
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    deb="openbao_${OPENBAO_VERSION}_linux_amd64.deb"
    base="https://github.com/openbao/openbao/releases/download/v${OPENBAO_VERSION}"
    curl -fsSL -o "$tmp/$deb" "$base/$deb"
    curl -fsSL -o "$tmp/checksums.txt" "$base/checksums.txt"
    (cd "$tmp" && grep " ${deb}\$" checksums.txt | sha256sum -c --quiet -) \
        || { echo "apply-node: checksum mismatch for $deb" >&2; exit 1; }
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "$tmp/$deb"
    CHANGED="$CHANGED openbao:${have:-none}->${OPENBAO_VERSION}"
    RESTART=1
fi

# The package's unit must read the config this script writes.
if ! grep -q -- '/etc/openbao/openbao.hcl' <<<"$(systemctl cat openbao.service 2>/dev/null)"; then
    echo "apply-node: openbao.service does not point at /etc/openbao/openbao.hcl; check the package's unit" >&2
    systemctl cat openbao.service >&2 || true
    exit 1
fi

# --- directories
install -d -m 0750 -o root -g openbao /etc/openbao /etc/openbao/tls /etc/openbao/unseal
install -d -m 0700 -o root -g root /etc/openbao/secrets
install -d -m 0700 -o openbao -g openbao /var/lib/openbao /var/lib/openbao/raft

# --- config and firewall
install_file "$S/openbao.hcl" /etc/openbao/openbao.hcl 0640 root:openbao restart
nft -c -f "$S/nftables.conf"
if ! cmp -s "$S/nftables.conf" /etc/nftables.conf; then
    install -m 0755 -o root -g root "$S/nftables.conf" /etc/nftables.conf
    CHANGED="$CHANGED nftables.conf"
    systemctl enable -q nftables
    systemctl restart nftables
else
    systemctl enable -q --now nftables
fi

# --- certificate sync from the edge
install_file "$S/bao-cert-sync.sh" /usr/local/bin/bao-cert-sync 0755 root:root
install_file "$S/bao-cert-sync.service" /etc/systemd/system/bao-cert-sync.service 0644 root:root
install_file "$S/bao-cert-sync.timer" /etc/systemd/system/bao-cert-sync.timer 0644 root:root
systemctl daemon-reload
systemctl enable -q --now bao-cert-sync.timer
if [[ ! -s /etc/openbao/tls/fullchain.pem ]]; then
    if [[ -f /root/.ssh/bao-cert-sync ]]; then
        systemctl start bao-cert-sync.service || true
    else
        echo "apply-node: no /root/.ssh/bao-cert-sync key yet; see openbao/README.md (Provisioning)"
    fi
fi

# --- hourly snapshots (all nodes; the script exits unless this node is active)
install_file "$S/bao-snapshot.sh" /usr/local/bin/bao-snapshot 0755 root:root
install_file "$S/bao-snapshot.service" /etc/systemd/system/bao-snapshot.service 0644 root:root
install_file "$S/bao-snapshot.timer" /etc/systemd/system/bao-snapshot.timer 0644 root:root
systemctl daemon-reload
snap_missing=()
for f in snapshot-s3.env snapshot-role-id snapshot-secret-id; do
    [[ -s "/etc/openbao/secrets/$f" ]] || snap_missing+=("$f")
done
if [[ ${#snap_missing[@]} -eq 0 ]]; then
    systemctl enable -q --now bao-snapshot.timer
else
    systemctl disable -q --now bao-snapshot.timer 2>/dev/null || true
    echo "apply-node: snapshot timer off, missing in /etc/openbao/secrets: ${snap_missing[*]} (see openbao/README.md)"
fi

# --- start OpenBao only when it can come up
missing=()
[[ -s "/etc/openbao/unseal/${SEAL_KEY_ID}.key" ]] || missing+=("seal key: just openbao place-secret <n> seal-key")
[[ -s /etc/openbao/tls/fullchain.pem ]] || missing+=("API certificate: bao-cert-sync has not run")
if [[ ${#missing[@]} -gt 0 ]]; then
    systemctl disable -q --now openbao 2>/dev/null || true
    printf 'apply-node: %s: openbao not started, missing:\n' "$NODE_NAME"
    printf '  - %s\n' "${missing[@]}"
else
    systemctl enable -q openbao
    if [[ "$RESTART" == 1 ]] || ! systemctl is-active -q openbao; then
        systemctl restart openbao
        CHANGED="$CHANGED restart:openbao"
    fi
fi

echo "apply-node: ${NODE_NAME} changed:${CHANGED:- nothing}"
