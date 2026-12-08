# Per-node WireGuard tunnels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give talos4–7 each a WireGuard tunnel to the VPS, have Stalwart send
through its own node's tunnel, and move Stalwart off a node whose tunnel has
failed, using a health label, required node affinity and the descheduler.

**Architecture:** Talos node patches plus VPS peers add the tunnels. A
pod-network DaemonSet probes `172.16.8.2:25` and writes one Lease per node.
A CronJob turns the Leases into `vaderrp.com/wg-healthy` with hysteresis.
Stalwart requires the label, and the existing egress gateway is removed last.

**Tech Stack:** Talos 1.x machine config (minijinja + SOPS), WireGuard,
Cilium 1.18, Flux/Kustomize, Python 3 stdlib on `python:3.15-alpine`, Loki
rules.

**Spec:** `docs/superpowers/specs/2026-12-09-per-node-wg-tunnels-design.md`

## Global Constraints

- Four PRs, one per rollout phase 1–4. Each is merged (agy-reviewer
  approval, Konflate + 3 Lint checks) and verified live before the next
  starts. Phase 5 (failover tests) is left for Olli.
- New tunnel addresses: talos4 `172.16.8.4`, talos6 `172.16.8.6`. Keys
  `talos4_wg_private_key` and `talos6_wg_private_key` in
  `talos/secrets.sops.yaml`.
- Probe: once a minute, TCP to `172.16.8.2:25`. A pass requires the `220`
  banner. Lease `wg-probe-<node>` in `mail`.
- Labeler thresholds: fresh = last pass ≤ 180 s ago; passing = fresh and
  streak ≥ 3; anchor = fresh and streak ≥ 10; failing = last pass > 600 s
  ago (or none) while some *other* node is an anchor; freeze = no node
  fresh; guard only when removing.
- Conventional Commits with a lowercase description; no AI attribution in
  commits or PR bodies.
- Run cluster tools from WSL: `wsl.exe -d Ubuntu --exec bash -lc '…'`
  (`just` needs `wsl -e zsh -ic`).

## Review Focus

- A probe that can't write its Lease (API error) must log and keep probing,
  never crash-loop. Test: `write_lease` failure path in `test_probe.py`.
- A Lease whose annotations are missing or malformed (first run, hand
  edits) counts as "no pass", never crashes the labeler. Test:
  `test_malformed_lease_is_no_pass`.
- Nodes that are not `wg-tunnel` (control planes) are never labelled. Test:
  `test_only_tunnel_nodes_considered`.
- After an all-fail outage, the first node to recover must not strip the
  others' labels. Test: `test_recovery_after_outage_removes_nothing`.
- Bootstrap (no labels, streaks < 3) is a no-op, not a guard trip. Test:
  `test_bootstrap_is_noop`.

---

### Task 1 (PR 1): Tunnels on talos4 and talos6

**Files:**
- Modify: `talos/secrets.sops.yaml` (add the two keys via `sops set`)
- Modify: `talos/nodes/talos4.yaml.j2`, `talos/nodes/talos6.yaml.j2`
- Modify: `talos/nodes/talos5.yaml.j2`, `talos/nodes/talos7.yaml.j2` (comments only)
- Modify: `vps/config/wg0.conf.j2`
- Create: this plan file

- [ ] Generate two X25519 keypairs in WSL with
  `openssl genpkey -algorithm x25519 -outform DER | tail -c 32 | base64`
  (public: `openssl pkey -inform DER -pubout -outform DER | tail -c 32 | base64`).
  Store the private keys with
  `sops set talos/secrets.sops.yaml '["talos4_wg_private_key"]' '"<key>"'`.
- [ ] Copy talos5's `kubelet.nodeIP.validSubnets`, `wg0` block and
  `vaderrp.com/wg-tunnel` label into talos4/talos6 with their addresses.
- [ ] Add two `[Peer]` blocks (no `Endpoint`) to `wg0.conf.j2`, each with
  `AllowedIPs = 172.16.8.N/32`.
- [ ] Verify: `just talos render-config talos4 | grep -A12 wg0` renders the
  key and the peer; `sops -d vps/secrets.sops.yaml | minijinja-cli vps/config/wg0.conf.j2 --format yaml -`
  renders four cluster peers; `yamllint`.
- [ ] Commit, push, open the PR, address review, merge.
- [ ] Live: `just vps apply`; then for talos4, then talos6:
  `just talos apply-node <node>`; on the VPS, `wg show wg0 latest-handshakes`
  shows the new peer; `kubectl get node <node> -L vaderrp.com/wg-tunnel` is
  `true`; delete the node's `cloudflare-tunnel` pod; check cloudflared logs
  for `context canceled`; check Stalwart still reaches the smarthost.

### Task 2 (PR 2): Probe, labeler, policy exception, alerts

**Files:**
- Create: `kubernetes/apps/mail/stalwart/app/wg-health/probe.py`
- Create: `kubernetes/apps/mail/stalwart/app/wg-health/labeler.py`
- Create: `kubernetes/apps/mail/stalwart/app/wg-health/test_labeler.py`, `test_probe.py`
- Create: `kubernetes/apps/mail/stalwart/app/wg-health.yaml` (DaemonSet, CronJob, SAs, RBAC)
- Modify: `kubernetes/apps/mail/stalwart/app/kustomization.yaml` (resource + `configMapGenerator` `stalwart-wg-health-scripts` from both .py files)
- Modify: `kubernetes/apps/mail/stalwart/app/smarthost-policy.yaml` (rule 2 `NotIn: [stalwart, stalwart-wg-probe]`)
- Modify: `kubernetes/apps/mail/stalwart/app/lokirule.yaml`

**Interfaces:**
- Lease `wg-probe-<node>`, annotations `vaderrp.com/last-pass` (RFC 3339 UTC,
  absent until the first pass) and `vaderrp.com/pass-streak` (decimal int).
- `labeler.decide(now: datetime, tunnel_nodes: list[str], labelled: set[str], leases: dict[str, dict]) -> tuple[str, set[str], set[str]]`
  returns `(status, add, remove)`. `status` is `"frozen"`, `"guard"` or
  `"ok"`; `leases` maps node → its annotations dict.
- `probe.probe(host: str, port: int, timeout: float) -> bool`;
  `probe.next_annotations(prev: dict, ok: bool, now: datetime) -> dict`.
- Fixed log lines: `frozen: no tunnel passed in 180s`,
  `removed vaderrp.com/wg-healthy from <node>`,
  `added vaderrp.com/wg-healthy to <node>`,
  `guard tripped: removal would leave no wg-healthy node`.

- [ ] Write `test_labeler.py` (stdlib `unittest`) with:
  `test_bootstrap_is_noop` (streaks 1, no labels → ok, no changes);
  `test_passing_nodes_labelled` (streak 3 fresh → add);
  `test_broken_node_removed_when_other_is_anchor` (A streak 10 fresh, B last
  pass 11 min ago → remove B);
  `test_broken_node_kept_without_anchor` (A streak 5, B 11 min old → B kept);
  `test_all_stale_freezes` (all last passes > 180 s → frozen, no changes);
  `test_recovery_after_outage_removes_nothing` (A streak 1 fresh, B/C/D
  20 min old, all labelled → nothing removed);
  `test_guard_only_on_removal` (constructed case where `remove` would empty
  the set → `guard`);
  `test_only_tunnel_nodes_considered`;
  `test_malformed_lease_is_no_pass`.
- [ ] Write `test_probe.py`: `next_annotations` increments the streak and
  sets last-pass on success, resets the streak and keeps last-pass on
  failure; `probe` returns True against a local socket server that sends
  `220 x\r\n`, and False for `554` or a refused port.
- [ ] Run `python3 -m unittest` in `wg-health/`: FAIL (no modules).
- [ ] Implement `probe.py` (loop forever: probe, compute annotations, GET
  then PUT/POST the Lease with `holderIdentity` and `renewTime`; on any
  API error log and continue; sleep 60 s) and `labeler.py` (`decide` +
  `main` that lists nodes and leases, patches labels: adds first, then
  removals; exit 1 on `guard`).
- [ ] Run the tests: PASS.
- [ ] Write `wg-health.yaml`: DaemonSet `stalwart-wg-probe` (pod label
  `app.kubernetes.io/name: stalwart-wg-probe`, nodeSelector
  `vaderrp.com/wg-tunnel: "true"`, `NODE_NAME` from `spec.nodeName`,
  restricted security context, `10m`/`32Mi`, limit `64Mi`); Role
  (`get`/`create`/`update` leases) for it; CronJob `stalwart-wg-health`
  (every minute, `concurrencyPolicy: Replace`, `activeDeadlineSeconds: 50`);
  ClusterRole (`list`/`patch` nodes) and Role (`list` leases) for it. Image
  as in `wg-gateway.yaml`.
- [ ] Policy, alerts (`StalwartWgHealthFrozen` critical `for: 15m`,
  `StalwartWgHealthRemoved` warning, `StalwartWgHealthGuardTripped`
  critical), kustomization.
- [ ] Verify: `kustomize build` of the app dir succeeds; yamllint;
  kubeconform.
- [ ] PR, review, merge. Live: four Leases with rising streaks; after about
  3 min all four workers labelled; `cilium-dbg monitor --type drop` shows no
  probe drops; VPS mail log shows the probe connects.

### Task 3 (PR 3): Stalwart requires `wg-healthy`

**Files:** Modify `kubernetes/apps/mail/stalwart/app/helmrelease.yaml`
(`defaultPodOptions.affinity.nodeAffinity` as in spec §5).

- [ ] Precondition: all four workers carry `wg-healthy=true`.
- [ ] Edit, render (`flux-local` not needed; `yamllint`), PR, review, merge.
- [ ] Live: Stalwart restarted onto a labelled node, Ready, and reaches
  the smarthost (debug `nc` probe); Stalwart logs show a successful
  delivery.

### Task 4 (PR 4): Remove the egress gateway

**Files:** Delete `egress-gateway.yaml`, `wg-gateway.yaml`; modify
`kustomization.yaml`, `smarthost-policy.yaml` comment, `helmrelease.yaml`
Service comment, `kubernetes/apps/kube-system/cilium/app/helmrelease.yaml`
`egressGateway` comment.

- [ ] Edit, lint, PR, review, merge.
- [ ] Live: the CiliumEgressGatewayPolicy and CronJob are gone; remove
  `vaderrp.com/wg-gateway` labels by hand; Stalwart reaches the smarthost.
