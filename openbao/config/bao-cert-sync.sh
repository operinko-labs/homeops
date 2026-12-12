#!/usr/bin/env bash
# Pull the OpenBao API certificate from the edge LXC (installed as
# /usr/local/bin/bao-cert-sync on bao1-bao3, run by bao-cert-sync.timer).
#
# lego on the edge is the only ACME client: the nodes never talk to Let's
# Encrypt and hold no Cloudflare token. The edge's authorized_keys pins this
# node's key to /usr/local/bin/bao-cert-export, which tars the two PEMs to
# stdout, so there is nothing to request and the key can do nothing else.
# OpenBao's listener has tls_auto_reload = true, so a swapped file is picked up
# without a restart.
set -Eeuo pipefail

readonly SRC_HOST="${SRC_HOST:-root@192.168.0.5}"
# The edge's own sshd is on 2222; its :22 is Traefik's stream to Forgejo.
readonly SRC_PORT="${SRC_PORT:-2222}"
readonly SSH_KEY="${SSH_KEY:-/root/.ssh/bao-cert-sync}"
readonly OUT="${OUT:-/etc/openbao/tls}"
readonly WORK="${WORK:-/var/lib/bao-cert-sync}"

log() { printf '%s %s\n' "$(date -Is)" "$*" >&2; }

main() {
    rm -rf "${WORK}/new"
    mkdir -p "${WORK}/new" "${OUT}"

    # BatchMode so an unknown edge host key fails outright instead of hanging;
    # UpdateHostKeys=no because ProtectHome makes known_hosts read-only.
    if ! ssh -T -o BatchMode=yes -o UpdateHostKeys=no -p "${SRC_PORT}" -i "${SSH_KEY}" "${SRC_HOST}" \
        | tar -xzf - -C "${WORK}/new"; then
        log "ERROR: could not fetch bundle from ${SRC_HOST}; leaving ${OUT} untouched"
        exit 1
    fi

    for f in fullchain.pem privkey.pem; do
        if [[ ! -s "${WORK}/new/${f}" ]]; then
            log "ERROR: ${f} missing or empty in fetched bundle; leaving ${OUT} untouched"
            exit 1
        fi
    done

    if cmp -s "${WORK}/new/fullchain.pem" "${OUT}/fullchain.pem" 2>/dev/null \
        && cmp -s "${WORK}/new/privkey.pem" "${OUT}/privkey.pem" 2>/dev/null; then
        exit 0
    fi

    # Key first, then chain, each by atomic rename, so OpenBao never reads a
    # half-written file. Readable by the openbao group only.
    local f
    for f in privkey.pem fullchain.pem; do
        install -m 0640 -o root -g openbao "${WORK}/new/${f}" "${OUT}/.${f}.tmp"
        mv -f "${OUT}/.${f}.tmp" "${OUT}/${f}"
    done

    log "installed new bundle in ${OUT} ($(openssl x509 -in "${OUT}/fullchain.pem" -noout -enddate))"
}

main "$@"
