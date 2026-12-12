#!/usr/bin/env bash
# Hourly Raft snapshot to s3.vaderrp.com/openbao-snapshots (bao-snapshot.timer).
# The timer runs on every node; only the active one takes and uploads the
# snapshot, so exactly one lands per hour whichever node leads.
set -euo pipefail

secrets=/etc/openbao/secrets
bucket=snap:openbao-snapshots
node="$(hostname -s)"
node_ip="$(hostname -I | awk '{print $1}')"

set -a
# shellcheck source=/dev/null
. "$secrets/snapshot-s3.env"
set +a

# The listener binds the node IP, not loopback: ask this node about itself.
code="$(curl -s -o /dev/null -w '%{http_code}' -m 10 \
    --resolve "$node.vaderrp.com:8200:$node_ip" "https://$node.vaderrp.com:8200/v1/sys/health" || true)"
if [[ "$code" != 200 ]]; then
    echo "bao-snapshot: $node is not active (health $code), nothing to do"
    exit 0
fi

tmp="$(mktemp --tmpdir bao-snapshot.XXXXXX)"
trap 'rm -f "$tmp"' EXIT
trap 'curl -fsS -m 10 --retry 3 -o /dev/null "$PING_URL/fail" || true' ERR

export BAO_ADDR="https://$node.vaderrp.com:8200"
BAO_TOKEN="$(bao write -field=token auth/approle/login \
    role_id=@"$secrets/snapshot-role-id" secret_id=@"$secrets/snapshot-secret-id")"
export BAO_TOKEN
bao operator raft snapshot save "$tmp"

ts="$(date -u +%Y%m%dT%H%MZ)"
day="$(date -u +%Y-%m-%d)"
rclone copyto "$tmp" "$bucket/hourly/$ts.snap"
if [[ -z "$(rclone lsf "$bucket/daily/$day.snap" 2>/dev/null)" ]]; then
    rclone copyto "$tmp" "$bucket/daily/$day.snap"
fi
rclone delete --min-age 7d "$bucket/hourly/"
rclone delete --min-age 30d "$bucket/daily/"

curl -fsS -m 10 --retry 3 -o /dev/null "$PING_URL"
echo "bao-snapshot: $node uploaded hourly/$ts.snap ($(stat -c %s "$tmp") bytes)"
