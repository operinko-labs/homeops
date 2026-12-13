#!/usr/bin/env bash
# Seed OpenBao's KV from the sources openbao/seed/map.yaml names, or check
# that it matches them. Values move through pipes and a private /dev/shm
# directory and are never printed; output names paths and fields only.
#
#   seed.sh --lint  [map]   check the map's shape
#   seed.sh --check [map]   compare every KV field with its source
#   seed.sh --write [map]   write fields missing from KV; keeps fields the map does not
#                           name, and replaces differing ones only on paths named in
#                           SEED_OVERWRITE=<path>[,<path>]; plans every path before writing
#
# Env: KV_MOUNT (default kv), BAO_ADDR, SOPS_AGE_KEY_FILE.
set -euo pipefail

mode=${1:-}
[[ $mode =~ ^--(lint|check|write)$ ]] || { echo "usage: seed.sh --lint|--check|--write [map.yaml]" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
root=$(git -C "$here" rev-parse --show-toplevel)
map=$(realpath "${2:-$here/map.yaml}")
kv=${KV_MOUNT:-kv}
export BAO_ADDR=${BAO_ADDR:-https://bao.vaderrp.com:8200}

umask 077
shm=$(mktemp -d /dev/shm/seed.XXXXXX)
trap 'rm -rf "$shm"' EXIT
yq -o json "$map" >"$shm/map.json"

# --- lint
jq -r '
    def src: if .bw then "\(.bw)/\(.property)" elif .sops and .secret then "\(.sops)/\(.secret)/\(.key)" elif .sops then "whole:\(.sops)" else null end;
    (.[] | select(.whole == null and (.field == null or .from == null)) | "no source: \(.path)#\(.field // "?")"),
    (.[] | select(.whole != null and (.field != null or .from != null)) | "whole and field together: \(.path)"),
    (.[] | (.from // empty), (.also // [])[] | select(src == null) | "bad source: \(tojson)"),
    ([.[] | select(.field) | "\(.path)#\(.field)"] | group_by(.)[] | select(length > 1) | "repeated path#field: \(.[0])"),
    ([.[] | (.from // empty), (.also // [])[], (.whole // empty) | src] | group_by(.)[] | select(length > 1) | "source used twice: \(.[0])"),
    ([.[] | select(.whole) | .path] as $w | .[] | select(.field and (.path as $p | $w | index($p))) | "field on a whole path: \(.path)#\(.field)")
' "$shm/map.json" >"$shm/lint"
if [[ -s $shm/lint ]]; then
    cat "$shm/lint" >&2
    exit 1
fi
if [[ $mode == --lint ]]; then
    echo "map OK"
    exit 0
fi

# --- read every source once
jq -r '[.[] | (.from // empty), (.also // [])[] | .bw // empty] | unique[]' "$shm/map.json" >"$shm/ids"
if [[ -s $shm/ids ]]; then
    # shellcheck disable=SC2016 # $id expands in the pod's shell
    kubectl -n external-secrets exec -i deploy/bitwarden-eso-provider -c sync-trigger -- \
        sh -c 'while read -r id; do curl -fsS "http://localhost:8087/object/item/$id"; echo; done' <"$shm/ids" \
        | jq -c 'select(.success) | .data | {(.id): .}' | jq -s 'add // {}' >"$shm/bw.json"
    found=$(jq length "$shm/bw.json")
    [[ $found -eq $(wc -l <"$shm/ids") ]] || { echo "seed: bw serve returned $found of $(wc -l <"$shm/ids") items" >&2; exit 1; }
else
    echo '{}' >"$shm/bw.json"
fi
echo '{}' >"$shm/sops.json"
: >"$shm/retired"
jq -r '[.[] | (.from // empty), (.also // [])[], (.whole // empty) | .sops // empty] | unique[]' "$shm/map.json" \
    | while read -r f; do
        # a deleted SOPS file is a retired source: its Secret is an ExternalSecret now and OpenBao the only copy
        if [[ ! -e $root/$f && ! -e $f ]]; then echo "$f" >>"$shm/retired"; continue; fi
        (cd "$root" && sops decrypt --output-type json "$f") >"$shm/doc.json"
        jq --arg f "$f" --slurpfile d "$shm/doc.json" '. + {($f): $d[0]}' "$shm/sops.json" >"$shm/sops.next"
        mv "$shm/sops.next" "$shm/sops.json"
    done
rm -f "$shm/doc.json"

# --- what KV should hold, the retired fields it keeps as they are, and the also refs that disagree with their entry
jq --slurpfile bw "$shm/bw.json" --slurpfile sops "$shm/sops.json" --rawfile retired "$shm/retired" '
    ($retired | split("\n") | map(select(. != ""))) as $gone
    | def gone: (.sops // null) as $f | $f != null and ($gone | index($f)) != null;
    def ref: if .bw then "\(.bw)/\(.property)" else "\(.sops)/\(.secret)/\(.key)" end;
    def live: [.from, (.also // [])[] | select(gone | not)];
    def val:
        . as $s
        | (if $s.bw then
            ($bw[0][$s.bw] // error("seed: no item \($s.bw)")) as $i
            | if $s.property == "note" then $i.notes
              elif ($s.property | startswith("login:")) then $i.login[$s.property | ltrimstr("login:")]
              else [$i.fields[]? | select(.name == $s.property) | .value]
                   | if length == 1 then .[0] else error("seed: \($s | ref) matches \(length) fields") end
              end
           else
            ($sops[0][$s.sops] // error("seed: no document \($s.sops)")) as $d
            | if ($d.stringData // {} | has($s.key)) then $d.stringData[$s.key]
              elif ($d.data // {} | has($s.key)) then $d.data[$s.key] | @base64d
              else error("seed: no key \($s | ref)") end
           end)
        | if . == null then error("seed: \($s | ref) is empty") else . end;
    {
        want: (reduce .[] as $e ({};
            if $e.whole then (if ($e.whole | gone) then . else .[$e.path] = $sops[0][$e.whole.sops] end)
            elif ($e | live | length) == 0 then .
            else .[$e.path][$e.field] = ($e | live[0] | val) end)),
        retired: ([.[] | select(.whole and (.whole | gone)) | {path}]
                  + [.[] | select(.field and (live | length) == 0) | {path, field}]),
        refs: [.[] | select(.field and (live | length) > 0) | {key: "\(.path)#\(.field)", ref: (live[0] | ref)}],
        also_diff: [.[] | select(.field) | . as $e | live | select(length > 1) | .[0] as $first | .[1:][]
                    | select(val != ($first | val))
                    | "ALSO-DIFF \($e.path)#\($e.field) \(ref)"]
    }' "$shm/map.json" >"$shm/want.json"
rm -f "$shm/bw.json" "$shm/sops.json" "$shm/retired"

# --- what KV holds now. A missing path reads as empty: exit 2 with "No value found" on stderr (kv get,
# table list), or exit 2 with an empty stderr and just {} on stdout (a -format=json list). Any other
# failed read, a silent one included, is recorded and stops the run, since an unreadable path would
# look empty and --write would clobber it.
bao token lookup >/dev/null
: >"$shm/readfail"
not_found() { # exit status, stdout, stderr file
    [[ $1 == 2 ]] && { grep -q 'No value found' "$3" || [[ ! -s $3 && $2 == '{}' ]]; }
}
list() {
    local out err rc=0
    err=$(mktemp "$shm/list.XXXXXX")
    out=$(bao list -format=json "$kv/metadata/$1" 2>"$err") || rc=$?
    if [[ $rc != 0 ]]; then
        not_found "$rc" "$out" "$err" || echo "${1:-/}" >>"$shm/readfail"
        rm -f "$err"
        return 0
    fi
    rm -f "$err"
    jq -r '.[]?' <<<"$out" | while read -r k; do
        if [[ $k == */ ]]; then list "$1$k"; else echo "$1$k"; fi
    done
}
echo '{}' >"$shm/have.json"
list "" | while read -r p; do
    rc=0
    bao kv get -mount="$kv" -format=json "$p" >"$shm/raw.json" 2>"$shm/get.err" || rc=$?
    if [[ $rc == 0 ]]; then
        jq '.data.data // {}' "$shm/raw.json" >"$shm/one.json"
    else
        not_found "$rc" "$(<"$shm/raw.json")" "$shm/get.err" || echo "$p" >>"$shm/readfail"
        echo '{}' >"$shm/one.json"
    fi
    jq --arg p "$p" --slurpfile d "$shm/one.json" '. + {($p): $d[0]}' "$shm/have.json" >"$shm/have.next"
    mv "$shm/have.next" "$shm/have.json"
done
rm -f "$shm/one.json" "$shm/raw.json" "$shm/get.err"
if [[ -s $shm/readfail ]]; then
    sed 's/^/seed: could not read /' "$shm/readfail" >&2
    exit 1
fi

same_values() { # values shared by two or more fields (8+ chars), named by reference
    jq -r '
        .refs as $refs | [.want | to_entries[] | .key as $p | .value | to_entries[]
            | select((.value | type) == "string" and (.value | length) >= 8)
            | {v: .value, k: "\($p)#\(.key)"}]
        | group_by(.v)[] | select(length > 1)
        | "SAME-VALUE " + (map(.k as $k | "\($k) (\(first($refs[] | select(.key == $k) | .ref) // "whole file"))") | join(", "))
    ' "$shm/want.json"
}

if [[ $mode == --check ]]; then
    jq -r --slurpfile have "$shm/have.json" '
        $have[0] as $h
        | (.want | to_entries[] | .key as $p | .value | to_entries[]
            | . as $f | if ($h[$p] // {} | has($f.key)) | not then "MISSING \($p)#\(.key)"
              elif $h[$p][.key] == .value then "OK \($p)#\(.key)"
              else "DIFF \($p)#\(.key)" end),
          (.retired[] | . as $r | (if $r.field then "\($r.path)#\($r.field)" else $r.path end) as $n
            | if (if $r.field then ($h[$r.path] // {} | has($r.field)) else ($h[$r.path] // {} | length) > 0 end)
              then "RETIRED \($n)" else "MISSING \($n)" end),
          .also_diff[],
          (.want as $w | .retired as $r | $h | to_entries[] | .key as $p | .value | keys[]
            | . as $k | select(($w[$p] // {} | has($k)) | not)
            | select([$r[] | select(.path == $p and (.field == null or .field == $k))] | length == 0)
            | "EXTRA \($p)#\($k)")
    ' "$shm/want.json" >"$shm/result"
    cat "$shm/result"
    same_values
    for s in OK MISSING DIFF ALSO-DIFF EXTRA; do printf '%s %s  ' "$s" "$(grep -c "^$s " "$shm/result" || true)"; done
    echo "RETIRED $(grep -c '^RETIRED ' "$shm/result" || true)"
    if grep -Eq '^(MISSING|DIFF|ALSO-DIFF) ' "$shm/result"; then exit 1; fi
    exit
fi

# --- write
if jq -e '.also_diff | length > 0' "$shm/want.json" >/dev/null; then
    jq -r '.also_diff[]' "$shm/want.json"
    echo "seed: refusing to write while an also ref disagrees with its entry" >&2
    exit 1
fi
jq -r '.retired[] | "RETIRED \(if .field then "\(.path)#\(.field)" else .path end)"' "$shm/want.json"
# Plan every path before writing any, so a refusal leaves KV untouched. kv put replaces the whole
# path, so each body starts from what KV holds: retired and unmapped fields stay as they are. A
# retired field that did not read back would be dropped, so its path is refused. OpenBao is the
# source of truth now, so a value that differs from its source is replaced only on a path named in
# SEED_OVERWRITE (comma-separated).
jq --arg ow "${SEED_OVERWRITE:-}" --slurpfile have "$shm/have.json" '
    ($ow | split(",") | map(select(. != ""))) as $named
    | .want as $W | .retired as $R | $have[0] as $H
    | [$named[] | select(. as $p | $W | has($p) | not)] as $bad
    | if ($bad | length) > 0 then error("seed: SEED_OVERWRITE names path(s) not in the map: \($bad | join(", "))") else . end
    | [$W | to_entries[] | .key as $p | .value as $w | ($H[$p] // {}) as $cur
        | [$R[] | select(.path == $p and .field) | .field | select(. as $k | $cur | has($k) | not)] as $lost
        | [$w | to_entries[] | select(.key as $k | .value as $v | ($cur | has($k)) and $cur[$k] != $v) | .key] as $diff
        | {path: $p, put: ($cur + $w),
           refuse: (if ($lost | length) > 0 then "retired field(s) not in KV: \($lost | join(", "))"
                    elif ($diff | length) > 0 and ($named | index($p) | not) then
                        "would replace field(s) that differ in KV: \($diff | join(", ")) (SEED_OVERWRITE=\($p) replaces them)"
                    else null end)}]
' "$shm/want.json" >"$shm/plan.json"
if jq -e 'any(.[]; .refuse)' "$shm/plan.json" >/dev/null; then
    jq -r '.[] | select(.refuse) | "seed: refusing to write \(.path): \(.refuse)"' "$shm/plan.json" >&2
    echo "seed: nothing written" >&2
    exit 1
fi
for p in $(jq -r '.[].path' "$shm/plan.json"); do
    jq --arg p "$p" '.[] | select(.path == $p) | .put' "$shm/plan.json" >"$shm/put.json"
    if jq -e --arg p "$p" --slurpfile w "$shm/put.json" '.[$p] == $w[0]' "$shm/have.json" >/dev/null; then
        echo "SAME $p"
    else
        bao kv put -mount="$kv" "$p" @"$shm/put.json" >/dev/null
        echo "WROTE $p ($(jq length "$shm/put.json") fields)"
    fi
    rm -f "$shm/put.json"
done
same_values
