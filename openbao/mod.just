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
