# openbao/ — the OpenBao secret store

Design: `docs/superpowers/specs/2026-12-12-openbao-secrets-design.md`
Plan: `docs/superpowers/plans/2026-12-12-openbao-stand-up.md`

Three OpenBao nodes outside Kubernetes form one Raft cluster. Clients use
`https://bao.vaderrp.com:8200`, a name with one A record per node.

| Host | Where | VMID | IP | Role |
|---|---|---|---|---|
| bao1 | meanie (LXC) | 140 | 192.168.7.40 | OpenBao Raft voter |
| bao2 | NUC (LXC) | tbd | 192.168.7.41 | OpenBao Raft voter |
| bao3 | TrueNAS (VM) | 8 | 192.168.7.42 | OpenBao Raft voter |

The addresses sit inside the Node VLAN's DHCP pool (.6-.191), like the forge
LXCs, because .192 and up belong to Cilium's load-balancer pools. UniFi holds a
fixed-IP reservation for each node's MAC so DHCP never hands them out.

- `just openbao smoke` (from WSL): DNS, certificate, health and port checks.
  `BAO_TOKEN=…` adds the Raft, mount, policy and auth checks;
  `BAO_SNAPSHOT_CHECK=1` adds the snapshot-age check.
- `just openbao ssh <1|2|3>`

## Provisioning

- **bao1 (meanie LXC 140):** `pct create 140 local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst --hostname bao1
  --unprivileged 1 --features nesting=1 --net0 name=eth0,bridge=node,ip=192.168.7.40/24,gw=192.168.7.1,type=veth
  --nameserver "192.168.5.8 192.168.5.9" --searchdomain vaderrp.com --rootfs rpool-zfs:8 --cores 1 --memory 1024
  --swap 512 --onboot 1 --ssh-public-keys <root keys of LXC 133, `ssh-` lines only>`, then
  `apt-get install openssh-server` inside. nftables works in the unprivileged container.
- **bao2 (NUC LXC):** the same, on the NUC's storage. `update-lxcs` covers meanie only, so bao2's OS updates
  are manual.
- **bao3 (TrueNAS VM id 8):** Debian 13 generic cloud image on the sparse 16 GiB zvol `Nakkiallas/Nodepool/bao3`,
  1 vCPU, 1024 MiB, UEFI, autostart, VirtIO NIC on `br7` (Node VLAN) with MAC `bc:24:11:89:99:56`.
  First-boot config comes from a NoCloud seed ISO (`/mnt/Nakkiallas/Download/ISOs/bao3-seed.iso`, volume label
  `cidata`): `meta-data` (hostname), `user-data` (root's `authorized_keys` = bao1's, then
  `touch /etc/cloud/cloud-init.disabled`) and a v2 `network-config` (eth0 matched by MAC, 192.168.7.42/24, gw
  192.168.7.1, DNS 192.168.5.8/.9). Build it in WSL with
  `docker run --rm -v $PWD:/s -w /s alpine:3 sh -c 'apk add xorriso && xorriso -as mkisofs -o seed.iso -V cidata -J -r user-data meta-data network-config'`,
  then run `openbao/truenas-create-vm.sh` on TrueNAS (header has the command). The seed holds no secrets.
- **Every node, then:**
  1. `just openbao apply-node <n>` installs the package, config, firewall and cert-sync (OpenBao stays
     stopped without the seal key and certificate).
  2. Cert-sync key: `ssh-keygen -t ed25519 -N "" -C bao-cert-sync@baoN -f /root/.ssh/bao-cert-sync` on the
     node; append `command="/usr/local/bin/bao-cert-export",restrict <pubkey>` to root's `authorized_keys` on
     the edge (`ssh -p 2222 root@192.168.0.5`); pin the edge host key in the node's `known_hosts` after
     checking its fingerprint matches the one the workstation trusts.
  3. Seal key (the same 32 bytes on every node): it was generated on bao1 with
     `openssl rand -out /etc/openbao/unseal/<id>.key 32` and copied into Vaultwarden (secure note
     `openbao unseal <id>`, base64). Copy it to another node without it touching the workstation disk:
     `ssh root@192.168.7.40 cat /etc/openbao/unseal/<id>.key | just openbao place-secret <n> seal-key`.
  4. `just openbao apply-node <n>` again: OpenBao starts.
- **DNS:** edge-dns-sync owns the records (`dns_records` in `forge/config/edge/routes.yaml`, applied by
  `just forge apply-edge`): A `bao1/2/3` → the node IPs, and three A records for `bao` → all three.
- **UniFi:** a fixed-IP reservation for each node's MAC (bao1 `BC:24:11:9A:8C:43`, bao3 `bc:24:11:89:99:56`).
