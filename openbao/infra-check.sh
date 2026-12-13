#!/usr/bin/env bash
# Prove infra-get.sh rebuilds each off-cluster SOPS file key for key, and fold
# the values infra-refs.yaml reads from shared paths out of kv/infra/*.
#
#   infra-check.sh          SAME <name>, or DIFF <name> <keys>; exit 1 on any DIFF
#   infra-check.sh --fold   once every folded field equals its ref target, drop it
#                           from kv/infra/<name>; if any differs, write nothing
#
# Prints key names and short hashes, never values. Needs an admin token and the
# SOPS age key. Goes when plan 3 deletes the SOPS files.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
repo=$(cd "$here/.." && pwd)
export BAO_ADDR=${BAO_ADDR:-https://bao.vaderrp.com:8200}
names=(talos forge vps)

umask 077
d=$(mktemp -d /dev/shm/infra-check.XXXXXX)
trap 'rm -rf "$d"' EXIT

hash() { sha256sum "$1" | cut -c1-16; }

check() {
    local n fails=0
    for n in "${names[@]}"; do
        sops decrypt --output-type json "$repo/$n/secrets.sops.yaml" | jq -S . >"$d/sops"
        if ! bash "$here/infra-get.sh" "$n" --json >"$d/raw" 2>"$d/err"; then
            echo "DIFF $n infra-get failed: $(tr '\n' ' ' <"$d/err")"
            fails=$((fails + 1))
            continue
        fi
        jq -S . "$d/raw" >"$d/bao"
        if [[ $(hash "$d/sops") == "$(hash "$d/bao")" ]]; then
            echo "SAME $n"
        else
            echo "DIFF $n $(jq -nr --slurpfile a "$d/sops" --slurpfile b "$d/bao" \
                '[($a[0] | keys[]), ($b[0] | keys[])] | unique | map(select($a[0][.] != $b[0][.])) | join(" ")')"
            fails=$((fails + 1))
        fi
    done
    [[ $fails -eq 0 ]] || exit 1
}

field_hash() { # json-file field
    jq -j --arg f "$2" '.[$f]' "$1" | sha256sum | cut -c1-16
}

fold() {
    local n field target path src differs=0
    yq -o json "$here/infra-refs.yaml" >"$d/refs"
    for n in "${names[@]}"; do
        bao kv get -mount=kv -format=json "infra/$n" >"$d/$n.raw"
        jq '.data.data' "$d/$n.raw" >"$d/$n.doc"
        : >"$d/$n.fold"
        while IFS=$'\t' read -r field target; do
            jq -e --arg f "$field" 'has($f)' "$d/$n.doc" >/dev/null || continue
            path=${target%%#*}
            src=${target#*#}
            bao kv get -mount=kv -format=json "$path" | jq '.data.data' >"$d/target"
            jq -e --arg f "$src" 'has($f)' "$d/target" >/dev/null || { echo "infra-check: kv/$path has no field $src" >&2; exit 1; }
            if [[ $(field_hash "$d/$n.doc" "$field") == "$(field_hash "$d/target" "$src")" ]]; then
                printf '%s\t%s\n' "$field" "$target" >>"$d/$n.fold"
            else
                echo "DIFFERS $n.$field ($(field_hash "$d/$n.doc" "$field")) $target ($(field_hash "$d/target" "$src"))"
                differs=$((differs + 1))
            fi
        done < <(jq -r --arg n "$n" '.[$n] // {} | to_entries[] | "\(.key)\t\(.value)"' "$d/refs")
    done
    [[ $differs -eq 0 ]] || { echo "infra-check: $differs folded fields differ from their targets; nothing written" >&2; exit 1; }
    for n in "${names[@]}"; do
        [[ -s $d/$n.fold ]] || continue
        jq --rawfile drop "$d/$n.fold" 'delpaths([$drop | split("\n")[] | select(. != "") | split("\t")[0] | [.]])' \
            "$d/$n.doc" >"$d/$n.new"
        bao kv put -mount=kv -cas="$(jq '.data.metadata.version' "$d/$n.raw")" "infra/$n" @"$d/$n.new" >/dev/null
        while IFS=$'\t' read -r field target; do echo "FOLDED $n.$field -> $target"; done <"$d/$n.fold"
    done
}

case ${1:-} in
    "") check ;;
    --fold) fold ;;
    *) echo "usage: infra-check.sh [--fold]" >&2; exit 1 ;;
esac
