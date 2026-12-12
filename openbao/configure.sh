#!/usr/bin/env bash
# Idempotent OpenBao configuration: just openbao configure (from WSL, logged in with admin).
# Mounts, policies and auth methods are created if missing and their settings
# rewritten every run. Secrets are never set here: the breakglass password
# (just openbao breakglass-password) and the OIDC client (just openbao oidc-client)
# have their own recipes, and repoint-k8s writes the Kubernetes CA.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
export BAO_ADDR="${BAO_ADDR:-https://bao.vaderrp.com:8200}"
node_cidrs="192.168.7.40/32,192.168.7.41/32,192.168.7.42/32"

enable_auth() { # type
    bao auth list -format=json | jq -e --arg p "$1/" 'has($p)' >/dev/null || bao auth enable "$1"
}

# KV v2 at kv/
bao secrets list -format=json | jq -e 'has("kv/")' >/dev/null || bao secrets enable -path=kv kv-v2

for f in "$here"/policies/*.hcl; do
    bao policy write "$(basename "$f" .hcl)" "$f" >/dev/null
done

# People: OIDC through Authentik for every day, userpass breakglass for when Authentik is down.
enable_auth userpass
enable_auth oidc
# Only members of "authentik Admins" get in (bound_claims needs a JSON body).
bao write auth/oidc/role/admin - >/dev/null <<'JSON'
{
  "user_claim": "sub",
  "groups_claim": "groups",
  "bound_claims_type": "string",
  "bound_claims": { "groups": ["authentik Admins"] },
  "oidc_scopes": ["openid", "email", "profile"],
  "allowed_redirect_uris": [
    "https://bao.vaderrp.com:8200/ui/vault/auth/oidc/oidc/callback",
    "http://localhost:8250/oidc/callback"
  ],
  "token_policies": ["admin"],
  "token_ttl": "8h",
  "token_max_ttl": "24h"
}
JSON

# External Secrets: Kubernetes auth with the client's own JWT as reviewer.
enable_auth kubernetes
bao write auth/kubernetes/role/external-secrets >/dev/null \
    bound_service_account_names=external-secrets \
    bound_service_account_namespaces=external-secrets \
    token_policies=eso-read \
    token_ttl=10m \
    token_max_ttl=20m

# Snapshot timer: AppRole bound to the three node addresses.
enable_auth approle
bao write auth/approle/role/snapshot >/dev/null \
    token_policies=snapshot \
    token_ttl=5m \
    token_max_ttl=10m \
    token_bound_cidrs="$node_cidrs" \
    secret_id_bound_cidrs="$node_cidrs" \
    secret_id_ttl=0

echo "configure: done"
