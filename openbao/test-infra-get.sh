#!/usr/bin/env bash
# Tests for infra-get.sh against a fake `bao` that serves fixture documents.
# Needs no OpenBao: run it anywhere with jq and yq.
# shellcheck disable=SC2015 # pass and fail always return 0, so A && pass || fail is an if-else
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
get="$here/infra-get.sh"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fails=0

pass() { echo "PASS $1"; }
fail() { echo "FAIL $1"; fails=$((fails + 1)); }
run() { # run infra-get.sh, capture stdout, stderr and exit status
    set +e
    out=$("$get" "$@" 2>"$tmp/err")
    rc=$?
    set -e
    err=$(cat "$tmp/err")
}
refused() { # name: the last run failed, printed nothing, and said why on stderr
    [[ $rc != 0 && -z $out ]] && pass "$1" || fail "$1 (exit $rc, stdout ${#out} bytes, stderr: $err)"
}

# --- fake bao: `kv get ... <path>` prints {"data":{"data":<fixture>}} from $FIX/<path with / as _>.json;
# a .fail file makes it fail like an unreachable server, a missing file like an unknown path.
mkdir -p "$tmp/bin" "$tmp/fix"
cat >"$tmp/bin/bao" <<'EOF'
#!/usr/bin/env bash
case "$1 $2" in
    "token lookup") exit 0 ;;
    "kv get") ;;
    *) echo "fake bao: unexpected call: $*" >&2; exit 64 ;;
esac
path=${!#}
f="$FIX/${path//\//_}"
if [[ -e $f.fail ]]; then echo "Error making API request. Code: 503. Errors: * Vault is sealed" >&2; exit 1; fi
if [[ ! -e $f.json ]]; then echo "No value found at kv/data/$path" >&2; exit 2; fi
jq '{data: {data: .}}' "$f.json"
EOF
chmod +x "$tmp/bin/bao"
export PATH="$tmp/bin:$PATH" FIX="$tmp/fix"

pem=$'-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIExample\n-----END PRIVATE KEY-----\n'
jq -n --arg pem "$pem" '{
    pem: $pem,
    quoted: "a \"quoted\" #value: x",
    lead: "  leading spaces",
    v_yes: "yes", v_null: "null", v_oct: "0123", v_exp: "1e3",
    uni: "Kyrön äöå ✓ 日本"
}' >"$FIX/infra_t.json"
jq -n '{val: "from-shared", other: "unused"}' >"$FIX/shared_x.json"
jq -n '{folded: "stale copy", a: "b"}' >"$FIX/infra_dup.json"
jq -n '{a: "b"}' >"$FIX/infra_miss.json"
jq -n '{a: "b"}' >"$FIX/infra_nofield.json"
touch "$FIX/infra_down.fail"
jq -n '{a: "b"}' >"$FIX/infra_refdown.json"
touch "$FIX/shared_down.fail"
cat >"$tmp/refs.yaml" <<'EOF'
t: { folded: "shared/x#val" }
dup: { folded: "shared/x#val" }
miss: { f: "shared/nope#val" }
nofield: { f: "shared/x#nosuchfield" }
refdown: { f: "shared/down#val" }
EOF
export INFRA_REFS="$tmp/refs.yaml"
want=$(jq -S '. + {folded: "from-shared"}' "$FIX/infra_t.json")

# --- YAML mode
run t
[[ $rc == 0 ]] && [[ $(yq -o json <<<"$out" | jq -S .) == "$want" ]] && pass "yaml mode round-trips every awkward value" || fail "yaml mode round-trips every awkward value (exit $rc: $err)"
cat_doc=$(printf '%s\nroutes:\n  - name: a\n    url: "http://x"\n' "$out" | yq -o json)
[[ $(jq -r '.routes[0].name' <<<"$cat_doc") == a && $(jq -r '.pem' <<<"$cat_doc") == "$(jq -r '.pem' "$FIX/infra_t.json")" ]] \
    && pass "yaml output concatenates with another YAML fragment" || fail "yaml output concatenates with another YAML fragment"
[[ $(jq -r '.folded' <<<"$want") == from-shared && $(jq 'has("folded")' "$FIX/infra_t.json") == false ]] \
    && [[ $(yq -o json <<<"$out" | jq -r '.folded') == from-shared ]] && pass "a ref field carries its target's value" || fail "a ref field carries its target's value"

# --- refusals: nothing on stdout, non-zero exit
run dup
refused "a ref field still present in the infra document is refused"
grep -q 'infra-get: dup.folded is folded into shared/x#val; remove it from kv/infra/dup' <<<"$err" && pass "the folded-field message names the fix" || fail "the folded-field message names the fix ($err)"
run miss
refused "a ref to a missing path is refused"
run nofield
refused "a ref to a missing field is refused"
run down
refused "a failed read of the infra document is refused"
run refdown
refused "a failed read of a ref target is refused"
run dup --json
refused "json mode refuses too"
run dup --env
refused "env mode refuses too"
run down pem
refused "field mode refuses a failed read"
run nosuchname
refused "an unknown infra name is refused"

# --- json mode
run t --json
[[ $rc == 0 && $(jq -S . <<<"$out") == "$want" ]] && pass "json mode prints the merged document" || fail "json mode prints the merged document"

# --- env mode
run t --env
envout=$out
if [[ $rc == 0 ]] && (
    # shellcheck disable=SC1090 # the file is generated above
    source <(printf '%s\n' "$envout")
    for k in $(jq -r 'keys[]' <<<"$want"); do
        exp=$(jq -j --arg k "$k" '.[$k]' <<<"$want"; printf x) # the x keeps a trailing newline
        [[ ${!k} == "${exp%x}" ]] || { echo "  $k differs" >&2; exit 1; }
    done
    [[ $pem == *$'\n' ]]
); then pass "env mode sources to every value, the multi-line one too"; else fail "env mode sources to every value, the multi-line one too"; fi

# --- field mode
set +e
"$get" t pem >"$tmp/field" 2>"$tmp/err"
rc=$?
set -e
[[ $rc == 0 && $(sha256sum <"$tmp/field") == $(printf '%s' "$pem" | sha256sum) ]] && pass "field mode prints the value's exact bytes" || fail "field mode prints the value's exact bytes (exit $rc)"
run t folded
[[ $rc == 0 && $out == from-shared ]] && pass "field mode reads a ref field" || fail "field mode reads a ref field"
run t nosuchfield
refused "field mode refuses an unknown field"

# --- check mode
run t --check
[[ $rc == 0 && -z $out ]] && pass "check mode prints nothing on success" || fail "check mode prints nothing on success (exit $rc)"
run down --check
refused "check mode fails on a failed read"

[[ $fails -eq 0 ]] && echo "all passed" || { echo "$fails failed"; exit 1; }
