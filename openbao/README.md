# openbao/ — the OpenBao secret store

Design: `docs/superpowers/specs/2026-12-12-openbao-secrets-design.md`
Plan: `docs/superpowers/plans/2026-12-12-openbao-stand-up.md`

Three OpenBao nodes outside Kubernetes form one Raft cluster. Clients use
`https://bao.vaderrp.com:8200`, a name with one A record per node.

| Host | Where | VMID | IP | Role |
|---|---|---|---|---|
| bao1 | meanie (LXC) | tbd | 192.168.7.40 | OpenBao Raft voter |
| bao2 | NUC (LXC) | tbd | 192.168.7.41 | OpenBao Raft voter |
| bao3 | TrueNAS (VM) | tbd | 192.168.7.42 | OpenBao Raft voter |

The addresses sit inside the Node VLAN's DHCP pool (.6-.191), like the forge
LXCs, because .192 and up belong to Cilium's load-balancer pools. UniFi holds a
fixed-IP reservation for each node's MAC so DHCP never hands them out.

- `just openbao smoke` (from WSL): DNS, certificate, health and port checks.
  `BAO_TOKEN=…` adds the Raft, mount, policy and auth checks;
  `BAO_SNAPSHOT_CHECK=1` adds the snapshot-age check.
- `just openbao ssh <1|2|3>`
