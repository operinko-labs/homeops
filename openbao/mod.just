set quiet := true
set shell := ['bash', '-euo', 'pipefail', '-c']

openbao_dir := justfile_dir() + '/openbao'
# Node VLAN addresses (static, inside the .6-.191 DHCP pool like the forge LXCs;
# .192 and up belong to Cilium's load-balancer pools).
bao1_ip := '192.168.7.40'
bao2_ip := '192.168.7.41'
bao3_ip := '192.168.7.42'

[private]
default:
    just -l openbao

[private]
node-ip n:
    case "{{ n }}" in 1) echo "{{ bao1_ip }}" ;; 2) echo "{{ bao2_ip }}" ;; 3) echo "{{ bao3_ip }}" ;; *) echo "node must be 1, 2 or 3" >&2; exit 1 ;; esac

[doc('Smoke-test the OpenBao cluster (set BAO_TOKEN for the auth checks, BAO_SNAPSHOT_CHECK=1 for the snapshot check)')]
smoke:
    bash {{ openbao_dir }}/smoke.sh

[doc('SSH into an OpenBao node: just openbao ssh 1|2|3')]
ssh n:
    ssh root@$(just openbao node-ip {{ n }})

# Admin workstation (OlliPC, fixed in UniFi): the only SSH source, and an API source.
admin_ip := '192.168.0.84'
# Static seal key id: the key file is /etc/openbao/unseal/<id>.key on every node.
seal_key_id := '20261212-1'

[private]
render-vars n:
    #!/usr/bin/env bash
    set -euo pipefail
    source {{ openbao_dir }}/versions.env
    printf 'node_name: bao%s\nnode_ip: "%s"\nadmin_ip: "%s"\nseal_key_id: "%s"\nopenbao_version: "%s"\nnodes:\n' \
        "{{ n }}" "$(just openbao node-ip {{ n }})" "{{ admin_ip }}" "{{ seal_key_id }}" "${OPENBAO_VERSION#v}"
    for m in 1 2 3; do printf '  - { name: bao%s, ip: "%s" }\n' "$m" "$(just openbao node-ip $m)"; done

[private]
render n template:
    just openbao render-vars {{ n }} | minijinja-cli --config-file {{ openbao_dir }}/../.minijinja.toml --strict {{ openbao_dir }}/config/{{ template }} --format yaml -

[doc('Render every node template and check the result')]
render-check:
    #!/usr/bin/env bash
    set -euo pipefail
    fails=0
    want() { if grep -qF -- "$2" <<<"$1"; then echo "OK   $3"; else echo "FAIL $3: missing $2"; fails=$((fails + 1)); fi; }
    for n in 1 2 3; do
        ip=$(just openbao node-ip $n)
        hcl=$(just openbao render $n openbao.hcl.j2) || { echo "FAIL bao$n openbao.hcl.j2 did not render"; fails=$((fails + 1)); continue; }
        want "$hcl" "node_id = \"bao$n\"" "bao$n node_id"
        want "$hcl" "api_addr     = \"https://bao$n.vaderrp.com:8200\"" "bao$n api_addr"
        want "$hcl" "cluster_addr = \"https://$ip:8201\"" "bao$n cluster_addr"
        want "$hcl" "cluster_address = \"$ip:8201\"" "bao$n cluster_address"
        want "$hcl" 'seal "static"' "bao$n static seal"
        [[ $(grep -c 'retry_join {' <<<"$hcl") == 3 ]] && echo "OK   bao$n retry_join x3" || { echo "FAIL bao$n retry_join count"; fails=$((fails + 1)); }
        nft=$(just openbao render $n nftables.conf.j2) || { echo "FAIL bao$n nftables.conf.j2 did not render"; fails=$((fails + 1)); continue; }
        want "$nft" "tcp dport 8201" "bao$n nft 8201 rule"
        want "$nft" "policy drop" "bao$n nft default drop"
    done
    [[ $fails -eq 0 ]] && echo "render-check OK" || { echo "render-check FAILED: $fails"; exit 1; }

[doc('Apply config to an OpenBao node: just openbao apply-node 1|2|3')]
apply-node n:
    #!/usr/bin/env bash
    set -euo pipefail
    source {{ openbao_dir }}/versions.env
    ip=$(just openbao node-ip {{ n }})
    # Not `if ssh …`: that would take a failed connection for a Debian node.
    os=$(ssh root@$ip 'if [ -e /etc/NIXOS ]; then echo nixos; else echo other; fi')
    if [[ "$os" == nixos ]]; then exec just nixos deploy bao{{ n }}; fi
    ssh root@$ip 'rm -rf /root/.homeops-staging; mkdir -p -m 700 /root/.homeops-staging'
    for t in openbao.hcl nftables.conf; do
        just openbao render {{ n }} $t.j2 | ssh root@$ip "umask 077; cat > /root/.homeops-staging/$t"
    done
    cd {{ openbao_dir }} && scp -q config/bao-cert-sync.sh config/bao-cert-sync.service config/bao-cert-sync.timer config/bao-snapshot.sh config/bao-snapshot.service config/bao-snapshot.timer apply-node.sh root@$ip:/root/.homeops-staging/
    ssh root@$ip "OPENBAO_VERSION='${OPENBAO_VERSION#v}' NODE_NAME='bao{{ n }}' SEAL_KEY_ID='{{ seal_key_id }}' bash /root/.homeops-staging/apply-node.sh; rc=\$?; rm -rf /root/.homeops-staging; exit \$rc"

[doc('Write a secret from stdin to a node, never echoed: just openbao place-secret 1|2|3 seal-key|snapshot-role-id|snapshot-secret-id|snapshot-s3.env')]
place-secret n name:
    #!/usr/bin/env bash
    set -euo pipefail
    case "{{ name }}" in
        seal-key) dest="/etc/openbao/unseal/{{ seal_key_id }}.key"; owner=openbao:openbao ;;
        snapshot-role-id|snapshot-secret-id|snapshot-s3.env) dest="/etc/openbao/secrets/{{ name }}"; owner=root:root ;;
        *) echo "unknown secret name: {{ name }}" >&2; exit 1 ;;
    esac
    [[ -t 0 ]] && { echo "pipe the secret into stdin" >&2; exit 1; }
    ip=$(just openbao node-ip {{ n }})
    ssh root@$ip "set -e; getent group openbao >/dev/null || { echo 'openbao is not installed yet: run just openbao apply-node {{ n }} first' >&2; exit 1; }
        umask 077; tmp=\$(mktemp $(dirname $dest)/.place.XXXXXX); cat > \"\$tmp\"
        [ -s \"\$tmp\" ] || { rm -f \"\$tmp\"; echo 'empty secret refused' >&2; exit 1; }
        chown $owner \"\$tmp\"; chmod 0400 \"\$tmp\"; mv -f \"\$tmp\" $dest; echo 'placed $dest'"

[doc('Apply mounts, policies and auth methods (needs an admin login in WSL)')]
configure:
    bash {{ openbao_dir }}/configure.sh

[doc('Point Kubernetes auth at the current cluster (after a rebuild or talosctl rotate-ca)')]
repoint-k8s:
    #!/usr/bin/env bash
    set -euo pipefail
    export BAO_ADDR="${BAO_ADDR:-https://bao.vaderrp.com:8200}"
    host=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
    [[ "$host" == "https://cluster.vaderrp.com:6443" ]] || { echo "kubectl points at $host, not the homeops cluster" >&2; exit 1; }
    kubectl config view --raw --minify -o jsonpath='{.clusters[0].cluster.certificate-authority-data}' | base64 -d \
        | bao write auth/kubernetes/config kubernetes_host="$host" kubernetes_ca_cert=- disable_local_ca_jwt=true >/dev/null
    echo "repoint-k8s: auth/kubernetes now trusts $host"

[doc('Set the breakglass password (prompts; paste it from Vaultwarden)')]
breakglass-password:
    #!/usr/bin/env bash
    set -euo pipefail
    export BAO_ADDR="${BAO_ADDR:-https://bao.vaderrp.com:8200}"
    read -rsp "breakglass password: " pw; echo
    read -rsp "again: " pw2; echo
    [[ -n "$pw" && "$pw" == "$pw2" ]] || { echo "empty or mismatched" >&2; exit 1; }
    printf '%s' "$pw" | bao write auth/userpass/users/breakglass password=- token_policies=admin token_ttl=1h token_max_ttl=4h >/dev/null
    echo "breakglass password set"

[doc('Show OpenBao node health and Raft peers')]
status:
    #!/usr/bin/env bash
    export BAO_ADDR="${BAO_ADDR:-https://bao.vaderrp.com:8200}"
    for n in 1 2 3; do printf 'bao%s ' $n; curl -s -m 5 https://bao$n.vaderrp.com:8200/v1/sys/health?standbyok=true | jq -c '{initialized,sealed,standby,version}' || echo unreachable; done
    bao operator raft list-peers 2>/dev/null || echo "(log in to see Raft peers)"

[doc('Create/update the Authentik OIDC client and give it to OpenBao (secret never printed)')]
oidc-client:
    #!/usr/bin/env bash
    set -euo pipefail
    export BAO_ADDR="${BAO_ADDR:-https://bao.vaderrp.com:8200}"
    line=$(kubectl -n security exec -i deploy/authentik -- ak shell < {{ openbao_dir }}/authentik-oidc.py 2>/dev/null | grep '^OIDC ')
    read -r _ id secret <<<"$line"
    [[ -n "$id" && -n "$secret" ]] || { echo "oidc-client: Authentik did not return a client" >&2; exit 1; }
    printf '%s' "$secret" | bao write auth/oidc/config oidc_client_secret=- oidc_client_id="$id" \
        oidc_discovery_url=https://auth.vaderrp.com/application/o/openbao/ default_role=admin >/dev/null
    echo "oidc-client: OpenBao uses Authentik client $id"

[doc('Prove a snapshot restores (prompts for the seal key and breakglass password)')]
restore-drill object='':
    #!/usr/bin/env bash
    set -euo pipefail
    source {{ openbao_dir }}/versions.env
    OPENBAO_VERSION="$OPENBAO_VERSION" SEAL_KEY_ID={{ seal_key_id }} BAO1_IP={{ bao1_ip }} \
        bash {{ openbao_dir }}/restore-drill.sh {{ object }}

[doc('Take a snapshot now (every node runs it; only the active one uploads)')]
snapshot:
    #!/usr/bin/env bash
    set -euo pipefail
    for ip in {{ bao1_ip }} {{ bao2_ip }} {{ bao3_ip }}; do
        ssh -o BatchMode=yes -o ConnectTimeout=5 root@$ip 'systemctl start bao-snapshot.service && journalctl -u bao-snapshot.service -n 5 -o cat --no-pager | grep "bao-snapshot:" | tail -n 1' || echo "$ip: unreachable"
    done

[doc('Roll versions.env out: standbys one at a time, then step the leader down and apply it (needs an admin login)')]
upgrade:
    #!/usr/bin/env bash
    set -euo pipefail
    export BAO_ADDR="${BAO_ADDR:-https://bao.vaderrp.com:8200}"
    health() { curl -s -m 5 -o /dev/null -w '%{http_code}' "https://bao$1.vaderrp.com:8200/v1/sys/health" || true; }
    # Autopilot keeps calling a node healthy for up to 10s after it stops
    # answering, so one passing check right after a restart proves nothing.
    ready() { # n: unsealed, and autopilot sees it healthy with one failure to spare
        c=$(health "$1"); [[ "$c" == 200 || "$c" == 429 ]] || return 1
        bao operator raft autopilot state -format=json 2>/dev/null \
            | jq -e --arg n "bao$1" '.Healthy and .FailureTolerance >= 1 and .Servers[$n].Healthy' >/dev/null
    }
    wait_ready() { # n: ready for 8 checks in a row (~16s, past autopilot's 10s threshold), within 3 minutes
        ok=0
        for _ in $(seq 90); do
            if ready "$1"; then ok=$((ok + 1)); [[ $ok -ge 8 ]] && return 0; else ok=0; fi
            sleep 2
        done
        echo "upgrade: bao$1 did not come back unsealed and in step with the leader" >&2; exit 1
    }
    leader=""
    for n in 1 2 3; do
        c=$(health $n)
        case "$c" in
            200) leader=$n ;;
            429) ;;
            *) echo "upgrade: bao$n is not healthy (health $c); fix it before upgrading" >&2; exit 1 ;;
        esac
        ready $n || { echo "upgrade: autopilot does not report bao$n healthy with a failure to spare" >&2; exit 1; }
    done
    [[ -n "$leader" ]] || { echo "upgrade: no active node" >&2; exit 1; }
    # A NixOS node takes OpenBao from nixpkgs, and its build fails if that is not
    # the version in versions.env. Find out before any node has been touched.
    for n in 1 2 3; do
        os=$(ssh root@$(just openbao node-ip $n) 'if [ -e /etc/NIXOS ]; then echo nixos; else echo other; fi')
        if [[ "$os" == nixos ]]; then just nixos build bao$n; fi
    done
    for n in 1 2 3; do
        [[ $n == "$leader" ]] && continue
        echo "upgrade: applying standby bao$n"
        just openbao apply-node $n
        wait_ready $n
    done
    echo "upgrade: stepping down bao$leader"
    BAO_ADDR="https://bao$leader.vaderrp.com:8200" bao operator step-down
    for _ in $(seq 30); do [[ "$(health $leader)" == 429 ]] && break; sleep 2; done
    [[ "$(health $leader)" == 429 ]] || { echo "upgrade: bao$leader is still active after step-down" >&2; exit 1; }
    echo "upgrade: applying former leader bao$leader"
    just openbao apply-node $leader
    wait_ready $leader
    just openbao status

[doc('Draft the OpenBao seed map from live ExternalSecrets and SOPS key names (prints YAML)')]
seed-inventory:
    bash {{ openbao_dir }}/seed/inventory.sh

[doc('Seed OpenBao from openbao/seed/map.yaml: just openbao seed --lint|--check|--write')]
seed mode:
    bash {{ openbao_dir }}/seed/seed.sh {{ mode }}

[doc('Read an off-cluster secrets document from kv/infra: just openbao infra talos|forge|vps [--json|--env|--check|<field>]')]
infra name *args:
    bash {{ openbao_dir }}/infra-get.sh {{ name }} {{ args }}

[doc('Compare kv/infra with the SOPS files, or fold shared values: just openbao infra-check [--fold]')]
infra-check *args:
    bash {{ openbao_dir }}/infra-check.sh {{ args }}

[doc('Hash ExternalSecret target Secrets around a flip: just openbao secret-hash snapshot|compare|refreshed <ns>')]
secret-hash mode ns:
    bash {{ openbao_dir }}/secret-hash.sh {{ mode }} {{ ns }}

[no-cd]
[doc('Point ExternalSecrets at ClusterSecretStore/openbao using the seed map: just openbao repoint <path>…')]
repoint +paths:
    bash {{ openbao_dir }}/seed/repoint.sh {{ paths }}
