#!/usr/bin/env bash
# Tests for repoint.sh: each fixture in testdata/repoint/in must come out as
# its twin in testdata/repoint/want; an unmapped reference changes no file.
# shellcheck disable=SC2015 # pass and fail always return 0
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
data="$here/testdata/repoint"
export SEED_MAP="$data/map.yaml"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; fails=$((fails + 1)); }

cp -r "$data/in" "$tmp/in"
if out=$("$here/repoint.sh" "$tmp/in" 2>&1); then pass "repoint exits 0 on mapped refs"; else fail "repoint exits 0 on mapped refs: $out"; fi
for want in "$data"/want/*.yaml; do
    name=$(basename "$want")
    if diff -u "$want" "$tmp/in/$name" >"$tmp/diff"; then pass "$name"; else fail "$name"; cat "$tmp/diff"; fi
done

if out=$("$here/repoint.sh" "$tmp/in" 2>&1) && diff -r "$data/want" "$tmp/in" >/dev/null; then
    pass "a second run changes nothing"
else
    fail "a second run changes nothing: $out"
fi

cp -r "$data/unmapped" "$tmp/unmapped"
if out=$("$here/repoint.sh" "$tmp/unmapped" 2>&1); then
    fail "unmapped ref exits 1"
else
    pass "unmapped ref exits 1"
    grep -q '99999999-9999-9999-9999-999999999999/token' <<<"$out" && pass "unmapped ref is named" || fail "unmapped ref is named: $out"
fi
diff -r "$data/unmapped" "$tmp/unmapped" >/dev/null && pass "unmapped run changes no file" || fail "unmapped run changes no file"

echo "---"
if [[ $fails -eq 0 ]]; then echo "test-repoint: all passed"; else echo "test-repoint: $fails failed"; exit 1; fi
