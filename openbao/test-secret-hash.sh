#!/usr/bin/env bash
# Tests for secret-hash.sh against the live cluster (read-only).
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
export OPENBAO_FLIP_DIR
OPENBAO_FLIP_DIR=$(mktemp -d)
trap 'rm -rf "$OPENBAO_FLIP_DIR"' EXIT
fails=0
pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; fails=$((fails + 1)); }
run() { set +e; out=$("$here/secret-hash.sh" "$@" 2>&1); rc=$?; set -e; }

run snapshot observability
if [[ $rc == 0 ]]; then pass "snapshot succeeds"; else fail "snapshot succeeds: $out"; fi
run compare observability
if [[ $rc == 0 ]] && ! grep -qv '^SAME ' <<<"$out"; then pass "unchanged Secrets compare SAME"; else fail "unchanged Secrets compare SAME: $out"; fi

f="$OPENBAO_FLIP_DIR/observability.sha256"
sed -i '1s/ [0-9a-f]*$/ deadbeef/' "$f"
echo "nosuch-secret absent" >>"$f"
run compare observability
if [[ $rc == 1 ]]; then pass "a mismatch exits 1"; else fail "a mismatch exits 1 (exit $rc)"; fi
if grep -q '^CHANGED ' <<<"$out"; then pass "a changed hash is CHANGED"; else fail "a changed hash is CHANGED: $out"; fi
if grep -qx 'GONE nosuch-secret' <<<"$out"; then pass "absent before and after is GONE, not SAME"; else fail "absent before and after is GONE, not SAME: $out"; fi

KUBECONFIG=/nonexistent run compare observability
if [[ $rc != 0 ]] && ! grep -Eq '^(SAME|GONE) ' <<<"$out"; then pass "a kubectl failure fails, not GONE"; else fail "a kubectl failure fails, not GONE (exit $rc): $out"; fi
KUBECONFIG=/nonexistent run snapshot observability
if [[ $rc != 0 ]]; then pass "snapshot fails when kubectl fails"; else fail "snapshot fails when kubectl fails"; fi

echo "---"
if [[ $fails -eq 0 ]]; then echo "test-secret-hash: all passed"; else echo "test-secret-hash: $fails failed"; exit 1; fi
