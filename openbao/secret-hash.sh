#!/usr/bin/env bash
# Prove an ExternalSecret flip left its Secrets' data unchanged.
#
#   secret-hash.sh snapshot  <ns>  hash every ExternalSecret target Secret's data
#   secret-hash.sh compare   <ns>  SAME / CHANGED / GONE against the snapshot
#   secret-hash.sh refreshed <ns>  ExternalSecrets not Ready or not synced to their spec
#
# Secret data only ever goes into sha256sum. Snapshots live in
# ~/.cache/openbao-flip/<ns>.sha256 (mode 0600), outside the repo.
set -euo pipefail

mode=${1:-}
ns=${2:-}
[[ $mode =~ ^(snapshot|compare|refreshed)$ && -n $ns ]] || { echo "usage: secret-hash.sh snapshot|compare|refreshed <namespace>" >&2; exit 2; }
dir=${OPENBAO_FLIP_DIR:-$HOME/.cache/openbao-flip}
file="$dir/$ns.sha256"

targets() {
    kubectl -n "$ns" get externalsecrets -o json | jq -r '.items[] | .spec.target.name // .metadata.name' | sort -u
}
hash_of() { # the sha256 of one Secret's sorted data, or "absent"; a kubectl error fails
    local json
    json=$(kubectl -n "$ns" get secret "$1" --ignore-not-found -o json) || return 1
    if [[ -n $json ]]; then
        jq -S '.data // {}' <<<"$json" | sha256sum | cut -d' ' -f1
    else
        echo absent
    fi
}

case $mode in
    snapshot)
        umask 077
        mkdir -p "$dir"
        targets | while read -r s; do h=$(hash_of "$s"); echo "$s $h"; done >"$file.tmp"
        mv "$file.tmp" "$file"
        echo "snapshot: $(wc -l <"$file") Secrets in $ns"
        ;;
    compare)
        [[ -f $file ]] || { echo "compare: no snapshot for $ns" >&2; exit 2; }
        bad=0
        while read -r s h; do
            now=$(hash_of "$s")
            if [[ $now == absent ]]; then echo "GONE $s"; bad=1
            elif [[ $now == "$h" ]]; then echo "SAME $s"
            else echo "CHANGED $s"; bad=1; fi
        done <"$file"
        exit "$bad"
        ;;
    refreshed)
        kubectl -n "$ns" get externalsecrets -o json | jq -r '
            .items[]
            | select(([.status.conditions[]? | select(.type == "Ready" and .status == "True")] | length == 0)
                     or ((.status.syncedResourceVersion // "") | split("-")[0]) != (.metadata.generation | tostring))
            | "\(.metadata.name) ready=\([.status.conditions[]? | select(.type == "Ready") | .status][0] // "?") synced=\(.status.syncedResourceVersion // "-") generation=\(.metadata.generation)"'
        ;;
esac
