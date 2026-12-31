set quiet := true
set shell := ['bash', '-euo', 'pipefail', '-c']

forge_dir := justfile_dir() + '/forge'
forge_ip := '192.168.7.30'
# edge Traefik LXC (meanie VMID 120); took over npmplus's address on 2026-11-18.
# Its own sshd is on 2222 because Traefik's :22 stream belongs to Forgejo.
edge_ip := '192.168.0.5'
edge_ssh_port := '2222'
runner1_ip := '192.168.7.31'
runner2_ip := '192.168.7.32'
# agy runner LXC (meanie VMID 133): host-mode forgejo-runner, label agy, for agy-reviewer PR reviews
agy_runner_ip := '192.168.7.33'
# security-bot LXC (meanie VMID 134): host-mode forgejo-runner, label security-bot, for the Drupal security-update bot
security_bot_ip := '192.168.7.34'
# immich LXC (meanie VMID 143): Immich's Docker Compose stack
immich_ip := '192.168.0.4'

[private]
default:
    just -l forge

[doc('Apply Forgejo config to the forge LXC')]
apply-forgejo:
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge --check
    ssh root@{{ forge_ip }} 'mkdir -p -m 700 /root/.homeops-staging'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli {{ forge_dir }}/config/app.ini.j2 --format yaml - | ssh root@{{ forge_ip }} 'umask 077; cat > /root/.homeops-staging/app.ini'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli {{ forge_dir }}/config/signing.key.j2 --format yaml - | ssh root@{{ forge_ip }} 'umask 077; cat > /root/.homeops-staging/signing.key'
    scp -q {{ forge_dir }}/config/sshd-forgejo.conf {{ forge_dir }}/config/forgejo-robots.txt {{ forge_dir }}/apply-forgejo.sh root@{{ forge_ip }}:/root/.homeops-staging/
    ssh root@{{ forge_ip }} 'bash /root/.homeops-staging/apply-forgejo.sh; rc=$?; rm -rf /root/.homeops-staging; exit $rc'

[doc('Apply runner config: just forge apply-runner 1|2 (set FORGEJO_RUNNER_TOKEN to (re)register)')]
apply-runner n:
    #!/usr/bin/env bash
    set -euo pipefail
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge --check
    ip=$([ "{{ n }}" = "1" ] && echo "{{ runner1_ip }}" || echo "{{ runner2_ip }}")
    ssh root@$ip 'mkdir -p -m 700 /root/.homeops-staging'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli --strict {{ forge_dir }}/config/runner-config.yaml.j2 --format yaml - | ssh root@$ip 'umask 077; cat > /root/.homeops-staging/config.yaml'
    # runner1 also hosts the cache server both runners share
    if [ "{{ n }}" = "1" ]; then bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli --strict {{ forge_dir }}/config/runner-cache-server.yaml.j2 --format yaml - | ssh root@$ip 'umask 077; cat > /root/.homeops-staging/cache-server.yaml'; fi
    if [ "{{ n }}" = "1" ]; then scp -q {{ forge_dir }}/config/actcache-prune.py root@$ip:/root/.homeops-staging/; fi
    scp -q {{ forge_dir }}/apply-runner.sh root@$ip:/root/.homeops-staging/
    ssh root@$ip "FORGEJO_RUNNER_TOKEN='${FORGEJO_RUNNER_TOKEN:-}' bash /root/.homeops-staging/apply-runner.sh; rc=\$?; rm -rf /root/.homeops-staging; exit \$rc"

[doc('Apply the agy runner LXC: just forge apply-agy-runner (set FORGEJO_RUNNER_TOKEN, org scope, to register)')]
apply-agy-runner:
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge --check
    ssh root@{{ agy_runner_ip }} 'mkdir -p -m 700 /root/.homeops-staging'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli {{ forge_dir }}/config/agy-runner-config.yaml.j2 --format yaml - | ssh root@{{ agy_runner_ip }} 'umask 077; cat > /root/.homeops-staging/config.yaml'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge agy_reviewer_token | ssh root@{{ agy_runner_ip }} 'umask 077; cat > /root/.homeops-staging/token'
    cd {{ forge_dir }} && scp -q -r config/agy-review apply-agy-runner.sh root@{{ agy_runner_ip }}:/root/.homeops-staging/
    ssh root@{{ agy_runner_ip }} "FORGEJO_RUNNER_TOKEN='${FORGEJO_RUNNER_TOKEN:-}' bash /root/.homeops-staging/apply-agy-runner.sh; rc=\$?; rm -rf /root/.homeops-staging; exit \$rc"

[doc('Apply the security-bot LXC: just forge apply-security-bot (set FORGEJO_RUNNER_TOKEN, security-bot repo scope, to register)')]
apply-security-bot:
    #!/usr/bin/env bash
    set -euo pipefail
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge --check
    # The security-bot ServiceAccount's kubeconfig (kubernetes/apps/tools/security-bot): read-only on the five sites.
    server=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
    ca=$(kubectl -n tools get secret security-bot-token -o jsonpath='{.data.ca\.crt}')
    token=$(kubectl -n tools get secret security-bot-token -o jsonpath='{.data.token}' | base64 -d)
    [ -n "$server" ] && [ -n "$ca" ] && [ -n "$token" ] || { echo "security-bot-token is not populated yet" >&2; exit 1; }
    # The staging directory holds secrets: it goes whether the apply succeeds or not.
    trap 'ssh root@{{ security_bot_ip }} "rm -rf /root/.homeops-staging"' EXIT
    ssh root@{{ security_bot_ip }} 'mkdir -p -m 700 /root/.homeops-staging'
    for f in forgejo-token:security_bot_forgejo_token claude-token:security_bot_claude_token ntfy-token:security_bot_ntfy_token hc-url:security_bot_hc_url; do
        bash {{ justfile_dir() }}/openbao/infra-get.sh forge "${f#*:}" | ssh root@{{ security_bot_ip }} "umask 077; cat > /root/.homeops-staging/${f%%:*}"
    done
    cat <<EOF | ssh root@{{ security_bot_ip }} 'umask 077; cat > /root/.homeops-staging/kubeconfig'
    apiVersion: v1
    kind: Config
    clusters:
      - name: homeops
        cluster:
          server: "$server"
          certificate-authority-data: "$ca"
    users:
      - name: security-bot
        user:
          token: "$token"
    contexts:
      - name: security-bot
        context: { cluster: homeops, user: security-bot }
    current-context: security-bot
    EOF
    # The registration token goes over stdin into a 600 file, never onto a command line here or on the LXC.
    if [ -n "${FORGEJO_RUNNER_TOKEN:-}" ]; then
        printf '%s' "$FORGEJO_RUNNER_TOKEN" | ssh root@{{ security_bot_ip }} 'umask 077; cat > /root/.homeops-staging/runner-token'
    fi
    cd {{ forge_dir }} && scp -q -r config/security-bot config/security-bot-runner-config.yaml apply-security-bot.sh root@{{ security_bot_ip }}:/root/.homeops-staging/
    ssh root@{{ security_bot_ip }} 'bash /root/.homeops-staging/apply-security-bot.sh'

[doc('Apply Traefik + lego config to the edge LXC')]
apply-edge:
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge --check
    ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'mkdir -p -m 700 /root/.homeops-staging'
    { bash {{ justfile_dir() }}/openbao/infra-get.sh forge; sed '/^---$/d' {{ forge_dir }}/config/edge/routes.yaml; } | minijinja-cli --config-file {{ forge_dir }}/../.minijinja.toml {{ forge_dir }}/config/edge/dynamic.yaml.j2 --format yaml - | ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'umask 077; cat > /root/.homeops-staging/edge.yaml'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli --config-file {{ forge_dir }}/../.minijinja.toml {{ forge_dir }}/config/edge/lego.env.j2 --format yaml - | ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'umask 077; cat > /root/.homeops-staging/lego.env'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli --config-file {{ forge_dir }}/../.minijinja.toml {{ forge_dir }}/config/edge/selfcheck.env.j2 --format yaml - | ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'umask 077; cat > /root/.homeops-staging/selfcheck.env'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli --config-file {{ forge_dir }}/../.minijinja.toml {{ forge_dir }}/config/edge/unifi-sync.env.j2 --format yaml - | ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'umask 077; cat > /root/.homeops-staging/unifi-sync.env'
    sed '/^---$/d' {{ forge_dir }}/config/edge/routes.yaml | minijinja-cli --config-file {{ forge_dir }}/../.minijinja.toml {{ forge_dir }}/config/edge/dns-sync.env.j2 --format yaml - | ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'umask 077; cat > /root/.homeops-staging/dns-sync.env'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli --config-file {{ forge_dir }}/../.minijinja.toml {{ forge_dir }}/config/edge/dns-sync.key.j2 --format yaml - | ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'umask 077; cat > /root/.homeops-staging/dns-sync.key'
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge | minijinja-cli --config-file {{ forge_dir }}/../.minijinja.toml {{ forge_dir }}/config/wg0-npmplus.conf.j2 --format yaml - | ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'umask 077; cat > /root/.homeops-staging/wg0.conf'
    cd {{ forge_dir }} && scp -P {{ edge_ssh_port }} -q config/edge/versions.env config/edge/traefik.yaml config/edge/traefik.initd config/edge/edge-cert-hook.sh config/edge/edge-cert-renew.sh config/edge/logrotate-traefik config/edge/cert-export config/edge/bao-cert-export config/edge/traefik-warp-failclosed.patch config/edge/cf-unifi-sync config/edge/cf-unifi-sync.periodic config/edge/crowdsec.initd config/edge/crowdsec-hub-upgrade config/edge/edge-selfcheck config/edge/edge-selfcheck.periodic config/edge/edge-dns-sync apply-edge.sh root@{{ edge_ip }}:/root/.homeops-staging/
    cd {{ forge_dir }} && scp -P {{ edge_ssh_port }} -q -r config/edge/crowdsec root@{{ edge_ip }}:/root/.homeops-staging/
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge edge_crowdsec_bouncer_key | ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'umask 077; cat > /root/.homeops-staging/bouncer.key'
    ssh -p {{ edge_ssh_port }} root@{{ edge_ip }} 'sh /root/.homeops-staging/apply-edge.sh; rc=$?; rm -rf /root/.homeops-staging; exit $rc'

[doc('Apply the Immich stack to the immich LXC')]
apply-immich:
    bash {{ justfile_dir() }}/openbao/infra-get.sh immich --check
    bash {{ justfile_dir() }}/openbao/infra-get.sh immich --env | ssh root@{{ immich_ip }} 'umask 077; mkdir -p /opt/immich && cat > /opt/immich/.env.new && test -s /opt/immich/.env.new && mv /opt/immich/.env.new /opt/immich/.env'
    scp -q {{ forge_dir }}/config/immich/compose.yaml root@{{ immich_ip }}:/opt/immich/
    ssh root@{{ immich_ip }} 'cd /opt/immich && docker compose up -d --wait --remove-orphans'

[doc('One-time/idempotent Forgejo API-level state (org, mirrors, secrets)')]
setup:
    #!/usr/bin/env bash
    set -euo pipefail
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge --check
    umask 077
    d=$(mktemp -d /dev/shm/forge-setup.XXXXXX)
    trap 'rm -rf "$d"' EXIT
    bash {{ justfile_dir() }}/openbao/infra-get.sh forge --env >"$d/env"
    set -a
    source "$d/env"
    set +a
    bash {{ forge_dir }}/setup-forgejo.sh

[doc('SSH into the forge LXC')]
ssh:
    ssh root@{{ forge_ip }}
