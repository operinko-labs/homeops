#!/usr/bin/env bash
# Print a draft openbao/seed/map.yaml: one entry per value that an
# ExternalSecret reads from Vaultwarden or a live SOPS file holds, with the KV
# path and field it moves to. Reads item names, never values, from the
# in-cluster `bw serve`; SOPS key names are plaintext, so nothing is decrypted.
set -euo pipefail

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
cd "$root"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# SOPS files that are not migrated: the Bitwarden provider's own credentials
# (plan 3), cluster-secrets (deleted) and the github-status alert component
# (commented out of components/alerts, so nothing applies it).
skip_sops='^kubernetes/(apps/external-secrets/bitwarden-eso-provider/|components/sops/|components/alerts/github-status/)'

# 1. Every Bitwarden reference: namespace, app, store, item, property.
#    ClusterExternalSecrets count once, with namespace "*"; their copies are skipped.
kubectl get externalsecrets -A -o json | jq -r '
    .items[]
    | select([.metadata.ownerReferences[]?.kind] | index("ClusterExternalSecret") | not)
    | .metadata.namespace as $ns
    | (.metadata.labels["app.kubernetes.io/name"]
       // (.metadata.labels["kustomize.toolkit.fluxcd.io/name"] | values | sub("-main$"; ""))
       // .metadata.name) as $app
    | .spec.secretStoreRef.name as $top
    | .spec.data[]?
    | [$ns, $app, (.sourceRef.storeRef.name // $top), .remoteRef.key, (.remoteRef.property // "")]
    | @tsv' >"$tmp/refs.tsv"
kubectl get clusterexternalsecrets -o json | jq -r '
    .items[]
    | .metadata.name as $app
    | .spec.externalSecretSpec
    | .secretStoreRef.name as $top
    | .data[]?
    | ["*", $app, (.sourceRef.storeRef.name // $top), .remoteRef.key, (.remoteRef.property // "")]
    | @tsv' >>"$tmp/refs.tsv"
if awk -F'\t' '$3 !~ /^bitwarden-(fields|login|notes)$/' "$tmp/refs.tsv" | grep -q .; then
    echo "inventory: references to stores other than bitwarden-{fields,login,notes}:" >&2
    awk -F'\t' '$3 !~ /^bitwarden-(fields|login|notes)$/' "$tmp/refs.tsv" | sort -u >&2
    exit 1
fi

# 2. Item names, in one exec; the full items stay inside this pipe.
cut -f4 "$tmp/refs.tsv" | sort -u >"$tmp/ids"
# shellcheck disable=SC2016 # $id expands in the pod's shell
kubectl -n external-secrets exec -i deploy/bitwarden-eso-provider -c sync-trigger -- \
    sh -c 'while read -r id; do curl -fsS "http://localhost:8087/object/item/$id"; echo; done' <"$tmp/ids" \
    | jq -c 'select(.success) | {id: .data.id, name: .data.name}' >"$tmp/names.jsonl"
if [[ $(wc -l <"$tmp/names.jsonl") -ne $(wc -l <"$tmp/ids") ]]; then
    echo "inventory: bw serve returned $(wc -l <"$tmp/names.jsonl") of $(wc -l <"$tmp/ids") items" >&2
    exit 1
fi

# 3. SOPS Secrets under kubernetes/: path, secret name, keys.
git ls-files 'kubernetes/*.sops.yaml' | grep -Ev "$skip_sops" | while read -r f; do
    [[ $(yq 'document_index' "$f" | sort -u | wc -l) -eq 1 ]] || { echo "inventory: $f has more than one document" >&2; exit 1; }
    yq -o json -I0 '{"file": filename, "secret": .metadata.name, "keys": ((.stringData // {} | keys) + (.data // {} | keys))}' "$f"
done >"$tmp/sops.jsonl"

# 4. Build the map.
jq -n -r \
    --rawfile refs "$tmp/refs.tsv" \
    --slurpfile names "$tmp/names.jsonl" \
    --slurpfile sops "$tmp/sops.jsonl" '
    def slug: ascii_downcase | gsub("[^a-z0-9]+"; "-") | ltrimstr("-") | rtrimstr("-");
    def itemslug: slug | sub("-secrets?$"; "");
    def field: gsub("\\."; "_");
    ($names | map({(.id): .name}) | add) as $name
    # one row per (item, property) with every app that reads it
    | [$refs | split("\n")[] | select(length > 0) | split("\t")
        | {ns: .[0], app: .[1], store: .[2], id: .[3],
           property: (if .[2] == "bitwarden-notes" then "note"
                      elif .[2] == "bitwarden-login" then "login:" + .[4] else .[4] end)}]
    | group_by([.id, .property])
    | map(. as $g
        | ($g | map(.ns) | unique) as $nss
        | ($g | map([.ns, .app]) | unique) as $apps
        # many namespaces: shared/<item>; many apps in one namespace: <ns>/<item>
        | {path: (if ($nss | length) > 1 or $nss[0] == "*" then "shared/" + ($name[$g[0].id] | itemslug)
                  elif ($apps | length) > 1 then $g[0].ns + "/" + ($name[$g[0].id] | itemslug)
                  else $g[0].ns + "/" + $g[0].app end),
           field: ($g[0].property | ltrimstr("login:") | field),
           prefix: ($name[$g[0].id] | itemslug),
           from: {bw: $g[0].id, property: $g[0].property, item: $name[$g[0].id]}})
    | . + ($sops | map(. as $s
        | ($s.file | capture("^kubernetes/apps/(?<ns>[^/]+)/(?<app>[^/]+)/")) as $p
        | $s.keys[] | {path: ($p.ns + "/" + $p.app), field: field, prefix: ($s.secret | itemslug),
                       from: {sops: $s.file, secret: $s.secret, key: .}}))
    # a field name two sources share at one path gets its source as a prefix
    | group_by([.path, .field])
    | map(if length > 1 then map(.field = .prefix + "_" + .field) else . end)
    | flatten
    | map(del(.prefix))
    | sort_by(.path, .field)
    | .' >"$tmp/map.json"

# The deploy key and the off-cluster files go in as fixed entries.
{
    echo "---"
    echo "# KV paths (without kv/) and the one source each value is seeded from."
    echo "# Values never appear here. Drafted by inventory.sh, then edited by hand."
    jq '.
        + [("identity", "identity.pub", "known_hosts") as $k
           | {path: "cluster/flux-deploy-key", field: ($k | gsub("\\."; "_")),
              from: {sops: "bootstrap/forgejo-deploy-key.sops.yaml", secret: "flux-system", key: $k}}]
        + [("talos", "forge", "vps") as $d | {path: ("infra/" + $d), whole: {sops: ($d + "/secrets.sops.yaml")}}]' \
        "$tmp/map.json" | yq -p json -o yaml '(.[] | select(has("from")) | .from) style="flow" | (.[] | select(has("whole")) | .whole) style="flow"'
}
