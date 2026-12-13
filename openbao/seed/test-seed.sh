#!/usr/bin/env bash
# Tests for seed.sh: --lint on fixture maps, and --write/--check against a
# scratch KV mount on the live cluster with dummy values of awkward shapes.
# Needs an admin `bao login`. Cleans up the scratch mount whatever happens.
# shellcheck disable=SC2015 # pass and fail always return 0, so A && pass || fail is an if-else
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
seed="$here/seed.sh"
data="$here/testdata"
export BAO_ADDR=${BAO_ADDR:-https://bao.vaderrp.com:8200}
export KV_MOUNT=kv-seedtest
shm=$(mktemp -d /dev/shm/seedtest.XXXXXX)
fails=0

cleanup() {
    bao secrets disable "$KV_MOUNT" >/dev/null 2>&1 || true
    rm -rf "$shm"
}
trap cleanup EXIT

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; fails=$((fails + 1)); }
expect() { # name, command-output, grep pattern (extended), want-match(1|0)
    if grep -Eq -- "$3" <<<"$2"; then [[ $4 == 1 ]] && pass "$1" || fail "$1: unexpected /$3/: $(grep -E -- "$3" <<<"$2" | head -3 | tr '\n' ';')"; else [[ $4 == 0 ]] && pass "$1" || fail "$1: missing /$3/"; fi
}
run() { # run seed.sh, capture output and exit status
    set +e
    out=$("$seed" "$@" 2>&1)
    rc=$?
    set -e
}

# --- lint
run --lint "$data/lint-ok.yaml"
[[ $rc == 0 ]] && expect "lint accepts a valid map" "$out" '^map OK$' 1 || fail "lint accepts a valid map (exit $rc: $out)"
run --lint "$data/lint-dup-field.yaml"
[[ $rc == 1 ]] && expect "lint refuses a repeated path#field" "$out" 'repeated.*ns/app#token' 1 || fail "lint refuses a repeated path#field (exit $rc)"
run --lint "$data/lint-dup-source.yaml"
[[ $rc == 1 ]] && expect "lint refuses a source used twice" "$out" 'twice.*00000000-0000-0000-0000-000000000001/token' 1 || fail "lint refuses a source used twice (exit $rc)"
run --lint "$data/lint-no-source.yaml"
[[ $rc == 1 ]] && expect "lint refuses an entry without a source" "$out" 'no source.*ns/app#token' 1 || fail "lint refuses an entry without a source (exit $rc)"

# --- values: encrypt the dummy fixtures to a throwaway age key
age-keygen -o "$shm/age.key" 2>/dev/null
export SOPS_AGE_KEY_FILE="$shm/age.key"
recipient=$(age-keygen -y "$shm/age.key")
(cd "$shm" && sops encrypt --age "$recipient" --encrypted-regex '^(data|stringData)$' \
    --input-type yaml --output-type yaml "$data/shapes.secret.yaml" >"$shm/shapes.sops.yaml")
(cd "$shm" && sops encrypt --age "$recipient" --input-type yaml --output-type yaml \
    "$data/shapes.whole.yaml" >"$shm/whole.sops.yaml")
src() { printf '{sops: %s, secret: shapes, key: %s}' "$shm/shapes.sops.yaml" "$1"; }
cat >"$shm/map.yaml" <<EOF
---
- {path: shapes/app, field: plain, from: $(src plain), also: [$(src plain_copy)]}
- {path: shapes/app, field: pem, from: $(src pem)}
- {path: shapes/app, field: json, from: $(src json)}
- {path: shapes/app, field: trailing_newline, from: $(src trailing_newline)}
- {path: shapes/app, field: dotted_key, from: $(src dotted.key)}
- {path: shapes/app, field: b64, from: $(src b64)}
- {path: shapes/whole, whole: {sops: $shm/whole.sops.yaml}}
EOF
bao secrets enable -path="$KV_MOUNT" kv-v2 >/dev/null

# A new kv-v2 mount refuses requests for a moment on each node while it
# upgrades itself; wait for five clean write+delete rounds in a row.
ok=0
for _ in $(seq 60); do
    if bao kv put -mount="$KV_MOUNT" probe x=y >/dev/null 2>&1 && bao kv metadata delete -mount="$KV_MOUNT" probe >/dev/null 2>&1; then
        ok=$((ok + 1)); [[ $ok -ge 5 ]] && break
    else
        ok=0; sleep 1
    fi
done
# The probe's delete reaches every node a moment later; until then a list can still show it.
ok=0
for _ in $(seq 30); do
    if bao list -format=json "$KV_MOUNT/metadata/" 2>/dev/null | jq -e 'type == "array" and any(.[]; . == "probe")' >/dev/null; then
        ok=0; sleep 1
    else
        ok=$((ok + 1)); [[ $ok -ge 5 ]] && break
    fi
done

run --write "$shm/map.yaml"
expect "write creates the field path" "$out" '^WROTE shapes/app \(6 fields\)$' 1
expect "write creates the whole path" "$out" '^WROTE shapes/whole \(3 fields\)$' 1
expect "write prints no values" "$out" 'just-a-line|BEGIN PRIVATE|harbor.example|hello' 0

run --check "$shm/map.yaml"
[[ $rc == 0 ]] && pass "check exits 0 when everything matches" || fail "check exits 0 when everything matches (exit $rc: $out)"
expect "check: every field OK" "$out" '^(MISSING|DIFF|ALSO-DIFF|EXTRA) ' 0
expect "check: pem is byte-identical" "$out" '^OK shapes/app#pem$' 1
expect "check: trailing newline kept" "$out" '^OK shapes/app#trailing_newline$' 1
expect "check: data: key decoded" "$out" '^OK shapes/app#b64$' 1
expect "check: whole path matches" "$out" '^OK shapes/whole#multi$' 1
[[ $(bao kv get -mount="$KV_MOUNT" -field=trailing_newline shapes/app | od -An -c | tr -d ' \n') == 'endswithanewline\n' ]] \
    && pass "stored value keeps its trailing newline" || fail "stored value keeps its trailing newline"
[[ $(bao kv get -mount="$KV_MOUNT" -field=b64 shapes/app) == 'hello, base64' ]] \
    && pass "data: value stored decoded" || fail "data: value stored decoded"

run --write "$shm/map.yaml"
expect "second write changes nothing" "$out" '^WROTE ' 0
expect "second write reports SAME" "$out" '^SAME shapes/app$' 1

bao kv patch -mount="$KV_MOUNT" shapes/app plain=tampered >/dev/null
bao kv put -mount="$KV_MOUNT" stray x=y >/dev/null
sed -i 's/also: \[{sops: \([^,]*\), secret: shapes, key: plain_copy}\]/also: [{sops: \1, secret: shapes, key: other}]/' "$shm/map.yaml"
run --check "$shm/map.yaml"
[[ $rc == 1 ]] && pass "check exits 1 on a mismatch" || fail "check exits 1 on a mismatch (exit $rc)"
expect "check reports DIFF" "$out" '^DIFF shapes/app#plain$' 1
expect "check reports ALSO-DIFF" "$out" '^ALSO-DIFF shapes/app#plain .*shapes\.sops\.yaml/shapes/other$' 1
expect "check reports EXTRA" "$out" '^EXTRA stray#x$' 1
expect "check prints no values" "$out" 'tampered|just-a-line|something-else' 0

set +e; out=$(BAO_TOKEN=not-a-token "$seed" --check "$shm/map.yaml" 2>&1); rc=$?; set -e
[[ $rc != 0 ]] && pass "check fails on a bad token" || fail "check fails on a bad token"
expect "a bad token is not reported as MISSING fields" "$out" '^MISSING ' 0

# --- a SOPS file that has been deleted (its Secret moved to an ExternalSecret) is a retired
# source: OpenBao is then the only copy, so it is neither compared nor overwritten
pem=$(bao kv get -mount="$KV_MOUNT" -field=pem shapes/app)
cat >"$shm/retired.yaml" <<EOF
---
- {path: shapes/app, field: plain, from: $(src plain)}
- {path: shapes/app, field: pem, from: {sops: $shm/gone.sops.yaml, secret: shapes, key: pem}}
- {path: shapes/whole, whole: {sops: $shm/gone-whole.sops.yaml}}
EOF
export SEED_OVERWRITE=shapes/app # plain was tampered with above; put it back
run --write "$shm/retired.yaml"
unset SEED_OVERWRITE
[[ $rc == 0 ]] && pass "write runs with a retired source" || fail "write runs with a retired source (exit $rc: $out)"
expect "write reports the retired field" "$out" '^RETIRED shapes/app#pem$' 1
expect "write reports the retired whole path" "$out" '^RETIRED shapes/whole$' 1
[[ $(bao kv get -mount="$KV_MOUNT" -field=pem shapes/app) == "$pem" ]] \
    && pass "write keeps a retired field beside a live one" || fail "write keeps a retired field beside a live one"
[[ $(bao kv get -mount="$KV_MOUNT" -field=multi shapes/whole 2>/dev/null) != "" ]] \
    && pass "write leaves a retired whole path alone" || fail "write leaves a retired whole path alone"
run --check "$shm/retired.yaml"
[[ $rc == 0 ]] && pass "check exits 0 with retired sources" || fail "check exits 0 with retired sources (exit $rc: $out)"
expect "check reports the retired field" "$out" '^RETIRED shapes/app#pem$' 1
expect "check does not call a retired field EXTRA" "$out" '^EXTRA shapes/(app#pem|whole#)' 0
expect "check still compares the live field" "$out" '^OK shapes/app#plain$' 1

# a field stays live while any of its sources is: a deleted from falls back to a live also
cat >"$shm/also.yaml" <<EOF
---
- {path: shapes/app, field: plain, from: {sops: $shm/gone.sops.yaml, secret: shapes, key: plain}, also: [$(src plain_copy)]}
EOF
run --check "$shm/also.yaml"
expect "a live also keeps the field compared" "$out" '^OK shapes/app#plain$' 1
expect "a live also keeps the field from retiring" "$out" '^RETIRED shapes/app#plain$' 0

# a retired field or path must still be in OpenBao, since it is the only copy
cat >"$shm/lost.yaml" <<EOF
---
- {path: shapes/lost, field: x, from: {sops: $shm/gone.sops.yaml, secret: shapes, key: x}}
- {path: shapes/lostwhole, whole: {sops: $shm/gone-whole.sops.yaml}}
EOF
run --check "$shm/lost.yaml"
[[ $rc == 1 ]] && pass "check exits 1 when a retired source is not in KV" || fail "check exits 1 when a retired source is not in KV (exit $rc)"
expect "check reports a lost retired field as MISSING" "$out" '^MISSING shapes/lost#x$' 1
expect "check reports a lost retired path as MISSING" "$out" '^MISSING shapes/lostwhole$' 1

# write refuses a path whose retired field it cannot read back, rather than drop it
cat >"$shm/mixed.yaml" <<EOF
---
- {path: shapes/mixed, field: live, from: $(src plain)}
- {path: shapes/mixed, field: old, from: {sops: $shm/gone.sops.yaml, secret: shapes, key: old}}
EOF
run --write "$shm/mixed.yaml"
[[ $rc != 0 ]] && pass "write refuses a path whose retired field is not in KV" || fail "write refuses a path whose retired field is not in KV (exit $rc)"
expect "write names the path it refused" "$out" 'refusing to write shapes/mixed' 1
bao kv get -mount="$KV_MOUNT" shapes/mixed >/dev/null 2>&1 \
    && fail "write leaves the refused path unwritten" || pass "write leaves the refused path unwritten"

# OpenBao is the source of truth now: write keeps fields the map does not name, and refuses to
# replace a value that differs in KV unless SEED_OVERWRITE names its path
cat >"$shm/truth.yaml" <<EOF
---
- {path: shapes/truth, field: plain, from: $(src plain)}
- {path: shapes/truth2, field: json, from: $(src json)}
EOF
run --write "$shm/truth.yaml"
printf 'hand-added' | bao kv patch -mount="$KV_MOUNT" shapes/truth extra=- >/dev/null
run --write "$shm/truth.yaml"
[[ $rc == 0 ]] && pass "write runs beside a hand-added field" || fail "write runs beside a hand-added field (exit $rc: $out)"
[[ $(bao kv get -mount="$KV_MOUNT" -field=extra shapes/truth 2>/dev/null) == hand-added ]] \
    && pass "write keeps a field the map does not name" || fail "write keeps a field the map does not name"
printf 'changed-in-bao' | bao kv patch -mount="$KV_MOUNT" shapes/truth plain=- >/dev/null
printf 'changed-too' | bao kv patch -mount="$KV_MOUNT" shapes/truth2 json=- >/dev/null
run --write "$shm/truth.yaml"
[[ $rc != 0 ]] && pass "write refuses to replace a value that differs in KV" || fail "write refuses to replace a value that differs in KV (exit $rc)"
expect "write names the differing field" "$out" 'refusing to write shapes/truth: .*plain' 1
expect "write names every refused path before writing" "$out" 'refusing to write shapes/truth2: .*json' 1
[[ $(bao kv get -mount="$KV_MOUNT" -field=plain shapes/truth) == changed-in-bao ]] \
    && pass "write leaves the differing value as it is" || fail "write leaves the differing value as it is"

# SEED_OVERWRITE names the paths it may replace; any other differing path still refuses, before anything is written
export SEED_OVERWRITE=shapes/truth
run --write "$shm/truth.yaml"
[[ $rc != 0 ]] && pass "an unnamed differing path still refuses the write" || fail "an unnamed differing path still refuses the write (exit $rc)"
expect "the unnamed path is the one refused" "$out" 'refusing to write shapes/truth2' 1
[[ $(bao kv get -mount="$KV_MOUNT" -field=plain shapes/truth) == changed-in-bao ]] \
    && pass "a refused write writes no path at all" || fail "a refused write writes no path at all"
export SEED_OVERWRITE=shapes/nope
run --write "$shm/truth.yaml"
[[ $rc != 0 ]] && expect "SEED_OVERWRITE refuses a path not in the map" "$out" 'SEED_OVERWRITE.*shapes/nope' 1 \
    || fail "SEED_OVERWRITE refuses a path not in the map (exit $rc)"

# a KV read that fails (not a missing path) must stop the write, not read as an empty path
mkdir -p "$shm/bin"
cat >"$shm/bin/bao" <<EOF
#!/usr/bin/env bash
if [[ " \$* " == *" kv get "* && " \$* " == *" shapes/truth "* ]]; then echo "Error: 503 Service Unavailable" >&2; exit 2; fi
exec $(command -v bao) "\$@"
EOF
chmod +x "$shm/bin/bao"
export SEED_OVERWRITE=shapes/truth,shapes/truth2
PATH="$shm/bin:$PATH" run --write "$shm/truth.yaml"
[[ $rc != 0 ]] && pass "write stops on a failed KV read" || fail "write stops on a failed KV read (exit $rc)"
expect "write names the path it could not read" "$out" 'could not read shapes/truth\b' 1
[[ $(bao kv get -mount="$KV_MOUNT" -field=json shapes/truth2) == changed-too ]] \
    && pass "a failed read writes nothing" || fail "a failed read writes nothing"

# so must one that dies silently (killed, or any exit but 2 with nothing on stderr)
cat >"$shm/bin/bao" <<EOF
#!/usr/bin/env bash
if [[ " \$* " == *" kv get "* && " \$* " == *" shapes/truth "* ]]; then exit 137; fi
if [[ " \$* " == *" list "* && " \$* " == *"/metadata/shapes/ "* ]]; then exit 2; fi
exec $(command -v bao) "\$@"
EOF
PATH="$shm/bin:$PATH" run --write "$shm/truth.yaml"
[[ $rc != 0 ]] && pass "write stops on a silent KV failure" || fail "write stops on a silent KV failure (exit $rc)"
expect "a silent list failure is named" "$out" 'could not read shapes/$' 1
[[ $(bao kv get -mount="$KV_MOUNT" -field=json shapes/truth2) == changed-too ]] \
    && pass "a silent failure writes nothing" || fail "a silent failure writes nothing"
sed -i '/metadata\/shapes\//d' "$shm/bin/bao"
PATH="$shm/bin:$PATH" run --write "$shm/truth.yaml"
expect "a silent get failure is named" "$out" 'could not read shapes/truth\b' 1

run --write "$shm/truth.yaml"
unset SEED_OVERWRITE
[[ $rc == 0 ]] && pass "SEED_OVERWRITE with both paths replaces them" || fail "SEED_OVERWRITE with both paths replaces them (exit $rc: $out)"
run --check "$shm/truth.yaml"
expect "the replaced field matches its source again" "$out" '^OK shapes/truth#plain$' 1
expect "the other replaced field matches too" "$out" '^OK shapes/truth2#json$' 1
expect "the hand-added field survives the overwrite" "$out" '^EXTRA shapes/truth#extra$' 1

echo "---"
if [[ $fails -eq 0 ]]; then echo "test-seed: all passed"; else echo "test-seed: $fails failed"; exit 1; fi
