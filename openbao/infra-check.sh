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
read -ra names <<<"${INFRA_NAMES:-talos forge vps}"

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

field_hash() { # json-file field: hashes the JSON encoding, so "1" and 1 differ
    jq -c --arg f "$2" '.[$f]' "$1" | sha256sum | cut -c1-16
}

die() { echo "infra-check: $*" >&2; exit 1; }

fold() {
    local n field target path src differs=0
    yq -o json "${INFRA_REFS:-$here/infra-refs.yaml}" >"$d/refs"
    for n in "${names[@]}"; do
        bao kv get -mount=kv -format=json "infra/$n" >"$d/$n.raw"
        jq -e '.data.data | objects' "$d/$n.raw" >"$d/$n.doc" 2>/dev/null || die "kv/infra/$n holds no document"
        jq -r --arg n "$n" '.[$n] // {} | if type != "object" then error("not a map") else to_entries[] end
            | if (.value | type) != "string" then error("not a string") else "\(.key)\t\(.value)" end' \
            "$d/refs" >"$d/$n.refs" 2>/dev/null || die "refs for $n must map <field> to \"<path>#<field>\""
        : >"$d/$n.fold"
        while IFS=$'\t' read -r field target; do
            jq -e --arg f "$field" 'has($f)' "$d/$n.doc" >/dev/null || continue
            path=${target%%#*}
            src=${target#*#}
            bao kv get -mount=kv -format=json "$path" >"$d/target.raw"
            jq -e '.data.data | objects' "$d/target.raw" >"$d/target" 2>/dev/null || die "kv/$path holds no document"
            jq -e --arg f "$src" 'has($f)' "$d/target" >/dev/null || die "kv/$path has no field $src"
            if [[ $(field_hash "$d/$n.doc" "$field") == "$(field_hash "$d/target" "$src")" ]]; then
                printf '%s\t%s\n' "$field" "$target" >>"$d/$n.fold"
            else
                echo "DIFFERS $n.$field ($(field_hash "$d/$n.doc" "$field")) $target ($(field_hash "$d/target" "$src"))"
                differs=$((differs + 1))
            fi
        done <"$d/$n.refs"
    done
    [[ $differs -eq 0 ]] || die "$differs folded fields differ from their targets; nothing written"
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
