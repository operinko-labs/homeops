#!/usr/bin/env bash
# Smoke test for the OpenBao cluster: bash openbao/smoke.sh
#
# Checks DNS, the API certificate, health and the port rules of bao1-bao3 from
# the workstation. With BAO_TOKEN set it also checks Raft peers, mounts, policies
# and auth; with BAO_SNAPSHOT_CHECK=1 it checks the newest snapshot's age.
# Run from WSL (needs dig, openssl, curl, jq, nc). Exits non-zero on any FAIL.
set -uo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
fails=0

check() { # name got expected
    if [[ "$2" == "$3" ]]; then echo "OK   $1 $2"; else echo "FAIL $1 got=$2 expected=$3"; fails=$((fails + 1)); fi
}

# Node IPs come from mod.just so there is one source of truth.
declare -A ip
for n in 1 2 3; do
    ip[$n]="$(sed -nE "s/^bao${n}_ip := '([0-9.]+)'.*/\1/p" "$here/mod.just")"
    [[ -n "${ip[$n]}" ]] || { echo "FAIL could not read bao${n}_ip from mod.just"; exit 1; }
done

check_dns() {
    local n want got
    for n in 1 2 3; do
        check "dns bao$n" "$(dig +short "bao$n.vaderrp.com" A | sort | paste -sd,)" "${ip[$n]}"
    done
    want="$(printf '%s\n' "${ip[1]}" "${ip[2]}" "${ip[3]}" | sort | paste -sd,)"
    got="$(dig +short bao.vaderrp.com A | sort | paste -sd,)"
    check "dns bao" "$got" "$want"
}

check_tls() {
    local n pem sans end
    for n in 1 2 3; do
        pem="$(timeout 10 openssl s_client -connect "${ip[$n]}:8200" -servername "bao$n.vaderrp.com" \
            -verify_return_error -verify_hostname "bao$n.vaderrp.com" </dev/null 2>/dev/null \
            | openssl x509 2>/dev/null)"
        if [[ -z "$pem" ]]; then
            check "tls bao$n verified" "no-verified-cert" "verified"
            continue
        fi
        check "tls bao$n verified" "verified" "verified"
        sans="$(openssl x509 -noout -ext subjectAltName <<<"$pem" | grep -oE 'DNS:[^,]+' | sed 's/DNS://' | sort | paste -sd,)"
        if [[ ",$sans," == *",bao.vaderrp.com,"* && ",$sans," == *",bao$n.vaderrp.com,"* ]]; then
            check "tls bao$n sans" ok ok
        else
            check "tls bao$n sans" "$sans" "bao.vaderrp.com+bao$n.vaderrp.com"
        fi
        if openssl x509 -noout -checkend $((14 * 86400)) <<<"$pem" >/dev/null; then
            end=ok
        else
            end="expires-within-14d"
        fi
        check "tls bao$n expiry" "$end" ok
    done
}

health() { # n [query]
    curl -s -m 10 --resolve "bao$1.vaderrp.com:8200:${ip[$1]}" "https://bao$1.vaderrp.com:8200/v1/sys/health${2:-}" \
        -o /tmp/bao-health.$$ -w '%{http_code}' 2>/dev/null || true
}

check_health() {
    local n code active=0
    for n in 1 2 3; do
        code="$(health "$n" '?standbyok=true')"
        check "health bao$n http" "$code" 200
        check "health bao$n initialized" "$(jq -r .initialized /tmp/bao-health.$$ 2>/dev/null)" true
        check "health bao$n sealed" "$(jq -r .sealed /tmp/bao-health.$$ 2>/dev/null)" false
        [[ "$(health "$n")" == 200 ]] && active=$((active + 1))
    done
    check "health active nodes" "$active" 1
    rm -f /tmp/bao-health.$$
}

port() { # ip port -> open|closed
    nc -z -w 3 "$1" "$2" >/dev/null 2>&1 && echo open || echo closed
}

check_firewall() {
    local n
    for n in 1 2 3; do
        check "port bao$n 8200" "$(port "${ip[$n]}" 8200)" open
        check "port bao$n 8201" "$(port "${ip[$n]}" 8201)" closed
    done
}

check_auth() {
    [[ -n "${BAO_TOKEN:-}" ]] || { echo "SKIP auth checks (BAO_TOKEN unset)"; return; }
    echo "SKIP auth checks (added in Task 5)"
}

check_snapshot() {
    [[ "${BAO_SNAPSHOT_CHECK:-}" == 1 ]] || { echo "SKIP snapshot check (BAO_SNAPSHOT_CHECK unset)"; return; }
    echo "SKIP snapshot check (added in Task 7)"
}

check_dns
check_tls
check_health
check_firewall
check_auth
check_snapshot

echo "---"
if [[ "$fails" -eq 0 ]]; then echo "smoke OK"; else echo "smoke FAILED: $fails check(s)"; fi
[[ "$fails" -eq 0 ]]
