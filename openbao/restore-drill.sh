#!/usr/bin/env bash
# Restore drill: just openbao restore-drill [hourly/<object>.snap]
# Restores a snapshot from s3.vaderrp.com/openbao-snapshots into a throwaway
# single-node OpenBao container (127.0.0.1 only), logs in as breakglass and
# compares kv/infra/canary with the live cluster. Exit 0 only if they match.
#
# Reads two lines: the seal key (base64, as kept in Vaultwarden) and the
# breakglass password. On a terminal it prompts for both without echo.
# Needs Docker, ssh to bao1 (the snapshot is read through its credential) and
# an admin login to the live cluster for the canary.
set -euo pipefail

: "${OPENBAO_VERSION:?}" "${SEAL_KEY_ID:?}" "${BAO1_IP:?}"
object="${1:-}"
live_addr=https://bao.vaderrp.com:8200
port=18200
name="bao-restore-drill-$$"

if [[ -t 0 ]]; then
    read -rsp "seal key (base64): " seal_b64; echo
    read -rsp "breakglass password: " bg_pw; echo
else
    IFS= read -r seal_b64
    IFS= read -r bg_pw
fi
[[ -n "$seal_b64" && -n "$bg_pw" ]] || { echo "restore-drill: need the seal key and the breakglass password" >&2; exit 1; }

work="$(mktemp -d)"
keydir="$(mktemp -d -p /dev/shm)"
cleanup() {
    docker rm -f "$name" >/dev/null 2>&1 || true
    rm -rf "$work" "$keydir"
}
trap cleanup EXIT

base64 -d <<<"$seal_b64" > "$keydir/seal.key"
[[ "$(stat -c %s "$keydir/seal.key")" == 32 ]] || { echo "restore-drill: the seal key is not 32 bytes" >&2; exit 1; }
chmod 0400 "$keydir/seal.key"

snap() { # rclone args...: run rclone on bao1 against the snapshot bucket
    # shellcheck disable=SC2029 # the arguments are meant to expand here
    ssh -o BatchMode=yes "root@$BAO1_IP" "set -a; . /etc/openbao/secrets/snapshot-s3.env; RCLONE_CONFIG=/dev/null rclone $*"
}
if [[ -z "$object" ]]; then
    object="hourly/$(snap lsf snap:openbao-snapshots/hourly/ | sort | tail -n 1)"
fi
[[ "$object" == */*.snap ]] || { echo "restore-drill: no snapshot found" >&2; exit 1; }
snap cat "snap:openbao-snapshots/$object" > "$work/drill.snap"
echo "restore-drill: restoring $object ($(stat -c %s "$work/drill.snap") bytes)"

mkdir -p "$work/data"
cat > "$work/drill.hcl" <<EOF
ui            = false
disable_mlock = true
api_addr      = "http://127.0.0.1:8200"
cluster_addr  = "http://127.0.0.1:8201"

listener "tcp" {
  address     = "0.0.0.0:8200"
  tls_disable = true
}

storage "raft" {
  path    = "/bao/drill/data"
  node_id = "drill"
}

seal "static" {
  current_key_id = "$SEAL_KEY_ID"
  current_key    = "file:///bao/unseal/seal.key"
}
EOF

docker run -d --name "$name" --user "$(id -u):$(id -g)" \
    -p "127.0.0.1:$port:8200" \
    -v "$work:/bao/drill" -v "$keydir:/bao/unseal:ro" \
    "ghcr.io/openbao/openbao:${OPENBAO_VERSION#v}" server -config=/bao/drill/drill.hcl >/dev/null

drill() { BAO_ADDR="http://127.0.0.1:$port" BAO_TOKEN="${tok:-}" bao "$@"; }
for _ in $(seq 1 30); do
    drill status >/dev/null 2>&1 && break
    [[ "$(drill status -format=json 2>/dev/null | jq -r .initialized)" == false ]] && break
    sleep 1
done

# Initialise only to get a token that may restore; the snapshot replaces all of it.
tok="$(drill operator init -recovery-shares=1 -recovery-threshold=1 -format=json | jq -r .root_token)"
for _ in $(seq 1 30); do
    [[ "$(drill status -format=json 2>/dev/null | jq -r .sealed)" == false ]] && break
    sleep 1
done
drill operator raft snapshot restore -force "$work/drill.snap"
tok=""

restored=""
for _ in $(seq 1 30); do
    tok="$(printf '%s' "$bg_pw" | drill write -field=token auth/userpass/login/breakglass password=- 2>/dev/null)" && break
    sleep 2
done
[[ -n "$tok" ]] || { echo "restore-drill: breakglass login on the restored node failed" >&2; exit 1; }
restored="$(drill kv get -mount=kv -field=value infra/canary)"

live="$(BAO_ADDR="$live_addr" bao kv get -mount=kv -field=value infra/canary)"
if [[ -n "$restored" && "$restored" == "$live" ]]; then
    echo "restore drill OK: $object restores and its canary matches the live cluster"
else
    echo "restore drill FAILED: the restored canary differs from the live cluster" >&2
    exit 1
fi
