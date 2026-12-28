set quiet := true
set shell := ['bash', '-euo', 'pipefail', '-c']

# Changes go out with `just nixos deploy wg-haproxy` (nixos/README.md).
host := env('VPS_HOST', 'root@212.147.241.182')

[private]
default:
    just -l vps

[doc('SSH into the VPS')]
ssh:
    ssh -p 2222 {{ host }}
