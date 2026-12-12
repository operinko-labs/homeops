#!/usr/bin/env bash
# Point ExternalSecrets and ClusterExternalSecrets that read the Bitwarden
# stores at ClusterSecretStore/openbao, using openbao/seed/map.yaml to turn each
# (item, property) into a KV path and field. Edits lines in place, so comments,
# anchors, ordering and indentation survive. All or nothing: one unmapped
# reference and no file changes.
#
#   repoint.sh <file|dir>…      (SEED_MAP overrides the map)
set -euo pipefail

[[ $# -gt 0 ]] || { echo "usage: repoint.sh <file|dir>…" >&2; exit 2; }
here=$(cd "$(dirname "$0")" && pwd)
map=${SEED_MAP:-$here/map.yaml}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

# "<item>/<property>" -> {path, field}, for every from and also ref
yq -o json "$map" | jq '
    [.[] | select(.field) | . as $e | .from, (.also // [])[] | select(.bw)
     | {key: "\(.bw)/\(.property)", value: {path: $e.path, field: $e.field}}] | from_entries' >"$tmp/lookup.json"

for p in "$@"; do
    [[ -e $p ]] || { echo "repoint: not found: $p" >&2; exit 2; }
done
for p in "$@"; do
    if [[ -d $p ]]; then find "$p" -type f -name '*.yaml'; else echo "$p"; fi
done | sort -u >"$tmp/files"

# every Bitwarden ref: file, store, key (line, alias or value), property (line, value)
while read -r f; do
    grep -Eq '^kind: (Cluster)?ExternalSecret$' "$f" || continue
    # shellcheck disable=SC2016 # $s and $top are yq variables
    yq -o json -I0 '
        select(.kind == "ExternalSecret" or .kind == "ClusterExternalSecret")
        | (.spec.externalSecretSpec // .spec) as $s
        | ($s.secretStoreRef.name // "") as $top
        | $s.data[]?
        | {"store": (.sourceRef.storeRef.name // $top),
           "kline": (.remoteRef.key | line), "alias": (.remoteRef.key | alias), "key": (.remoteRef.key | explode(.)),
           "pline": (.remoteRef.property | line), "prop": (.remoteRef.property // "")}' "$f" \
        | jq -c --arg f "$f" '. + {file: $f}'
done <"$tmp/files" >"$tmp/refs.jsonl"

jq -s --slurpfile lookup "$tmp/lookup.json" '
    map(select(.store | test("^bitwarden-(fields|login|notes)$"))
        | .ref = "\(.key)/\(if .store == "bitwarden-login" then "login:" + .prop
                           elif .store == "bitwarden-notes" then "note" else .prop end)"
        | .to = $lookup[0][.ref])' "$tmp/refs.jsonl" >"$tmp/refs.json"

# OpenBao needs a property to pick one field; a ref without one would read the whole path.
if jq -e 'map(select(.to == null or .pline == 0)) | length > 0' "$tmp/refs.json" >/dev/null; then
    jq -r '.[] | select(.to == null) | "repoint: unmapped \(.file): \(.ref)"' "$tmp/refs.json" >&2
    jq -r '.[] | select(.to != null and .pline == 0) | "repoint: no remoteRef.property (add it first) \(.file): \(.key)"' "$tmp/refs.json" >&2
    echo "repoint: nothing changed" >&2
    exit 1
fi

# one tab-separated edit per line: file, line, yaml key, old token, new value
jq -r '.[]
    | [.file, .kline, "key", (if .alias != .key then "*" + .alias else .key end), .to.path],
      (select(.prop != .to.field) | [.file, .pline, "property", .prop, .to.field])
    | @tsv' "$tmp/refs.json" >"$tmp/edits.tsv"

n=0
while read -r f; do
    grep -Eq '^kind: (Cluster)?ExternalSecret$' "$f" || continue
    n=$((n + 1))
    awk -F'\t' -v f="$f" '$1 == f {print $2 "\t" $3 "\t" $4 "\t" $5}' "$tmp/edits.tsv" >"$tmp/edits.$n"
    EDITS="$tmp/edits.$n" perl -e '
        my %e;
        open(my $fh, "<", $ENV{EDITS}) or die "$!\n";
        while (<$fh>) { chomp; my ($l, $k, $o, $n) = split /\t/; push @{ $e{$l} }, [$k, $o, $n]; }
        my $file = $ARGV[0];
        while (<>) {
            for my $x (@{ delete $e{$.} // [] }) {
                my ($k, $o, $n) = @$x;
                s/(\b\Q$k\E:\s*(?:&[\w-]+\s+)?)(["\x27]?)\Q$o\E\2(?=[\s,}]|$)/$1$n/
                    or die "repoint: no $k \"$o\" on line $. of $file\n";
            }
            s/(\bname:\s*)(["\x27]?)bitwarden-(?:fields|login|notes)\2(?=[\s,}]|$)/$1openbao/g;
            print;
        }
        die "repoint: edits left over on lines " . join(",", sort { $a <=> $b } keys %e) . " of $file\n" if %e;' "$f" >"$tmp/out.$n"
    echo "$f" >"$tmp/target.$n"
done <"$tmp/files"

# every file rewrote cleanly: now replace them
for ((i = 1; i <= n; i++)); do
    f=$(cat "$tmp/target.$i")
    if ! cmp -s "$tmp/out.$i" "$f"; then
        cat "$tmp/out.$i" >"$f"
        echo "repointed $f ($(wc -l <"$tmp/edits.$i") edits)"
    fi
done
