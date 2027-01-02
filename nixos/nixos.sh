#!/usr/bin/env bash
# Build and deploy the NixOS hosts from WSL: the `just nixos` recipes call this.
#
# Nix runs in Docker, with its store in the volume homeops-nix, so the
# workstation needs no Nix install. The container gets a copy of the files Nix
# needs and no credentials; SSH happens out here.
set -euo pipefail

image=nixos/nix:2.35.4@sha256:f159a58f390677f41e8e900a74b6e2f9c7f27b364122ae6acf7a652ce6c551c0
root="$(cd "$(dirname "$0")/.." && pwd)"
flake="path:/src?dir=nixos"

src="$(mktemp -d)"
trap 'rm -rf "$src"' EXIT

die() { echo "nixos: $*" >&2; exit 1; }

# Tracked and new files, but nothing gitignored, so no key can end up in the store.
stage() {
    git -C "$root" ls-files -z --cached --others --exclude-standard -- nixos openbao vps/config .minijinja.toml \
        | tar -C "$root" --null -T - -cf - | tar -C "$src" -xf -
}

nix_run() { # [docker options --] command…
    local opts=()
    if [[ " $* " == *" -- "* ]]; then
        while [[ "$1" != "--" ]]; do opts+=("$1"); shift; done
        shift
    fi
    docker run --rm -i -v homeops-nix:/nix -v "$src:/src" -e NIX_CONFIG=$'experimental-features = nix-command flakes' \
        "${opts[@]}" "$image" "$@"
}

# The chmod is on the container's own device node: it lets Nix's build users use KVM.
nix_run_kvm() { # nix build arguments…
    [[ -e /dev/kvm ]] || die "this needs /dev/kvm"
    nix_run --device /dev/kvm -- sh -c 'chmod 666 /dev/kvm && exec nix build "$@"' sh \
        --no-link --no-write-lock-file --option system-features "kvm nixos-test benchmark big-parallel" "$@"
}

build() { # host attribute -> store path
    nix_run nix build --no-link --print-out-paths --no-write-lock-file \
        "$flake#nixosConfigurations.$1.config.system.build.$2"
}

deploy() {
    local host="$1" ip port out missing
    out="$(build "$host" toplevel)"
    # shellcheck disable=SC2016 # ${…} is for Nix
    read -r ip port <<<"$(nix_run nix eval --raw --no-write-lock-file "$flake#nixosConfigurations.$host.config.homeops" \
        --apply 'c: "${c.address} ${toString c.sshPort}"')"
    [[ "$(ssh -p "$port" "root@$ip" 'test -e /etc/NIXOS && hostname')" == "$host" ]] || die "$ip is not the NixOS host $host"

    # Send only the store paths the host lacks.
    missing="$(nix_run nix-store -qR "$out" | ssh -p "$port" "root@$ip" 'xargs nix-store --check-validity --print-invalid')"
    if [[ -n "$missing" ]]; then
        echo "nixos: copying $(wc -l <<<"$missing") store paths to $host"
        # shellcheck disable=SC2086 # one argument per store path
        nix_run nix-store --export $missing | ssh -p "$port" "root@$ip" 'nix-store --import >/dev/null'
    fi

    # shellcheck disable=SC2029 # $out is meant to expand here
    ssh -p "$port" "root@$ip" "nix store diff-closures /run/current-system $out
        nix-env -p /nix/var/nix/profiles/system --set $out && $out/bin/switch-to-configuration switch"
    if [[ "$host" == bao* ]]; then restart_openbao "$host" "$ip"; fi
    echo "nixos: $host runs $out"
}

# A switch leaves OpenBao running on its old binary and config. Restart it when
# those changed, but only while the other two nodes can hold quorum.
restart_openbao() { # host ip
    local host="$1" ip="$2" state n code
    state="$(ssh "root@$ip" bash -s <"$root/nixos/openbao-state.sh")"
    case "$state" in
        current) return ;;
        stale | stopped) ;;
        *) echo "nixos: OpenBao not started, missing: $state (see nixos/README.md)"; return ;;
    esac
    # Starting a stopped node can't cost quorum, so only a restart needs healthy peers.
    if [[ "$state" == stale ]]; then
        for n in 1 2 3; do
            [[ "bao$n" == "$host" ]] && continue
            code="$(health "bao$n")"
            [[ "$code" == 200 || "$code" == 429 ]] \
                || die "$host is switched, but OpenBao there is $state and bao$n is not healthy ($code), so it was not restarted"
        done
    fi
    ssh "root@$ip" 'systemctl restart openbao'
    for _ in $(seq 30); do
        code="$(health "$host")"
        if [[ "$code" == 200 || "$code" == 429 ]]; then echo "nixos: OpenBao restarted, health $code"; return; fi
        sleep 2
    done
    die "OpenBao on $host did not come back unsealed (health $code)"
}

health() { curl -s -m 5 -o /dev/null -w '%{http_code}' "https://$1.vaderrp.com:8200/v1/sys/health" || true; }

[[ $# -ge 1 ]] || die "usage: nixos.sh build|deploy|image <host>, or test|update"
[[ "$1" == test || "$1" == update || $# -eq 2 ]] || die "$1 needs a host"
stage

case "$1" in
    build) build "$2" toplevel ;;
    deploy) deploy "$2" ;;
    image)
        if [[ "$2" == bao[12] ]]; then # the containers; the other hosts are VMs
            out="$(build "$2" tarball)"
            dest="$HOME/nixos-$2.tar.xz"
            nix_run sh -c "cat $out/tarball/*.tar.xz" >"$dest"
        else
            out="$(nix_run_kvm --print-out-paths "$flake#nixosConfigurations.$2.config.system.build.image")"
            dest="$HOME/nixos-$2.img.xz"
            nix_run sh -c "cat $out/*.img" | xz -T0 -3 >"$dest"
        fi
        echo "nixos: wrote $dest"
        ;;
    test)
        nix_run_kvm -L "$flake#checks.x86_64-linux.openbao" "$flake#checks.x86_64-linux.vps"
        ;;
    update)
        nix_run nix flake update --flake "$flake"
        cat "$src/nixos/flake.lock" >"$root/nixos/flake.lock"
        ;;
    *) die "unknown command $1" ;;
esac
