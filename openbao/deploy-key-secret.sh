#!/usr/bin/env bash
# Print the flux-system/flux-system Secret (Flux's read-only Forgejo deploy key)
# from kv/cluster/flux-deploy-key, for `just bootstrap resources`.
# Prints nothing and exits non-zero unless the read succeeds and all three keys are there.
set -euo pipefail

export BAO_ADDR=${BAO_ADDR:-https://bao.vaderrp.com:8200}
umask 077
d=$(mktemp -d /dev/shm/deploy-key.XXXXXX)
trap 'rm -rf "$d"' EXIT

bao kv get -mount=kv -format=json cluster/flux-deploy-key >"$d/raw"
jq -e '.data.data | (.identity | strings) and (.identity_pub | strings) and (.known_hosts | strings)' "$d/raw" >/dev/null 2>&1 ||
    { echo "deploy-key-secret: kv/cluster/flux-deploy-key needs identity, identity_pub and known_hosts" >&2; exit 1; }
jq '.data.data | {
    apiVersion: "v1", kind: "Secret", type: "Opaque",
    metadata: {name: "flux-system", namespace: "flux-system"},
    stringData: {identity: .identity, "identity.pub": .identity_pub, known_hosts: .known_hosts}
}' "$d/raw" >"$d/secret.json"
cat "$d/secret.json"
