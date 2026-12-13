#!/usr/bin/env bash
# Print kv/infra/<name> with the fields openbao/infra-refs.yaml reads from other KV
# paths folded in, so a value two consumers share is stored once.
#
#   infra-get.sh <name>           YAML: one `key: "<JSON string>"` line per field
#   infra-get.sh <name> --json    one JSON object
#   infra-get.sh <name> --env     one `key='value'` line per field, to source
#   infra-get.sh <name> --check   read everything, print nothing
#   infra-get.sh <name> <field>   that field's value, raw, with no added newline
#
# Every read happens before anything is printed: on any failure stdout stays
# empty and the exit status is non-zero, so a pipe into a host gets nothing.
# Needs an admin token (~/.vault-token or BAO_TOKEN): eso-read cannot read infra/.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
refs=${INFRA_REFS:-$here/infra-refs.yaml}
export BAO_ADDR=${BAO_ADDR:-https://bao.vaderrp.com:8200}

die() { echo "infra-get: $*" >&2; exit 1; }

[[ $# -eq 1 || $# -eq 2 ]] || die "usage: infra-get.sh <name> [--json|--env|--check|<field>]"
name=$1
mode=${2:-}
[[ $name =~ ^[a-z0-9-]+$ ]] || die "bad name: $name"
case $mode in "" | --json | --env | --check) ;; --*) die "unknown option: $mode" ;; esac

umask 077
d=$(mktemp -d /dev/shm/infra-get.XXXXXX)
trap 'rm -rf "$d"' EXIT

kvget() { # path out-file: the document's fields as a JSON object
    bao kv get -mount=kv -format=json "$1" >"$d/raw" || die "cannot read kv/$1"
    jq -e '.data.data | objects' "$d/raw" >"$2" 2>/dev/null || die "kv/$1 holds no document"
}

kvget "infra/$name" "$d/doc"
yq -o json "$refs" >"$d/allrefs" || die "cannot parse $refs"
# Written to a file first: a jq failure inside < <(…) would go unseen and drop the ref fields.
jq -r --arg n "$name" '.[$n] // {} | if type != "object" then error("not a map") else to_entries[] end
    | if (.value | type) != "string" then error("not a string") else "\(.key)\t\(.value)" end' \
    "$d/allrefs" >"$d/refs.tsv" 2>/dev/null || die "refs for $name in $refs must map <field> to \"<path>#<field>\""

while IFS=$'\t' read -r field target; do
    path=${target%%#*}
    src=${target#*#}
    [[ $path != "$target" && -n $path && -n $src ]] || die "$name.$field: ref '$target' is not <path>#<field>"
    if jq -e --arg f "$field" 'has($f)' "$d/doc" >/dev/null; then
        die "$name.$field is folded into $target; remove it from kv/infra/$name"
    fi
    cache="$d/path-$(printf '%s' "$path" | sha256sum | cut -c1-16)"
    [[ -e $cache ]] || kvget "$path" "$cache"
    jq -e --arg f "$src" 'has($f)' "$cache" >/dev/null || die "$name.$field: kv/$path has no field $src"
    jq --arg f "$field" --slurpfile s "$cache" --arg sf "$src" '.[$f] = $s[0][$sf]' "$d/doc" >"$d/next"
    mv "$d/next" "$d/doc"
done <"$d/refs.tsv"

jq -e 'all(.[]; type == "string")' "$d/doc" >/dev/null || die "kv/infra/$name holds a value that is not a string"
jq -e 'all(keys[]; test("\\A[A-Za-z_][A-Za-z0-9_]*\\z"))' "$d/doc" >/dev/null || die "kv/infra/$name has a field name that is not a shell identifier"

case $mode in
    "") jq -r 'to_entries[] | "\(.key): \(.value | tojson)"' "$d/doc" ;;
    --json) jq . "$d/doc" ;;
    --env) jq -r 'to_entries[] | "\(.key)=\(.value | @sh)"' "$d/doc" ;;
    --check) ;;
    *)
        jq -e --arg f "$mode" 'has($f)' "$d/doc" >/dev/null || die "kv/infra/$name has no field $mode"
        jq -j --arg f "$mode" '.[$f]' "$d/doc"
        ;;
esac
