#!/usr/bin/env bash
# Runs on a NixOS OpenBao node, piped in by nixos.sh. Prints `current`, `stale`
# (running, but not the binary or config of the active system) or `stopped`, or
# the files that OpenBao needs and does not have.
set -euo pipefail

if [[ ! -s /etc/openbao/tls/fullchain.pem && -s /root/.ssh/bao-cert-sync ]]; then
    systemctl start bao-cert-sync >&2 || true
fi

missing=()
while read -r path; do
    [[ -s "$path" ]] || missing+=("$path")
done < <(systemctl cat openbao.service | sed -n 's/^ConditionPathExists=//p')
if [[ ${#missing[@]} -gt 0 ]]; then
    echo "${missing[*]}"
    exit
fi

pid="$(systemctl show openbao.service -p MainPID --value)"
if [[ "$pid" == 0 ]]; then
    echo stopped
elif [[ "$(tr '\0' ' ' <"/proc/$pid/cmdline")" == "$(systemctl cat openbao.service | sed -n 's/^ExecStart=//p') " ]]; then
    echo current
else
    echo stale
fi
