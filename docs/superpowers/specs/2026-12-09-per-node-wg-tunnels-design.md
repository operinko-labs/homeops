# A WireGuard tunnel on every worker, with Stalwart failing over by moving

Date: 2026-12-09. Status: design approved in brainstorming, not built.

## Why

Stalwart (namespace `mail`) sends all outbound mail through Postfix on the
UpCloud VPS (`172.16.8.2:25`), which it can only reach over WireGuard. Today
only talos7 (`172.16.8.1`, on TrueNAS) and talos5 (`172.16.8.3`, on meanie)
have tunnels. A `CiliumEgressGatewayPolicy` sends Stalwart's smarthost traffic
out of one labelled tunnel node, and the `stalwart-wg-gateway` CronJob picks
that node.

On 2026-12-08 outbound mail was down for about 23 hours. Stalwart ran on
talos7 while the gateway was talos5. A tunnel node routes `172.16.8.0/24` out
of its own wg0, so the traffic left talos7 locally with the pod's source
address, and the VPS dropped it. homeops#2185 makes the gateway follow
Stalwart's node when that node has a tunnel. Two weaknesses remain:

- the gateway choice checks only whether a node is Ready, not whether its
  tunnel works;
- a pod on a tunnel node can only leave through that node's own wg0, so the
  gateway cannot route around a broken tunnel.

Olli's goal: Stalwart runs on any worker, sends through its own node's tunnel,
and fails over automatically to a node whose tunnel works.

## Goals

- Every worker that can run Stalwart (talos4–7) has its own tunnel to the VPS.
- Stalwart's smarthost traffic leaves through the tunnel of the node it runs
  on. No egress gateway, no gateway-picking CronJob.
- The cluster knows which nodes have a working tunnel, measured on the same
  path Stalwart's traffic takes, not inferred from node Ready.
- When Stalwart's node loses its tunnel for long enough, Stalwart moves to a
  node whose tunnel works, without anyone acting.

## Non-goals

- Tunnels on the control planes (talos1–3). `allowSchedulingOnControlPlanes`
  is false, so Stalwart cannot run there.
- More inbound addresses. The VPS keeps reaching Stalwart through `172.16.8.10`
  (talos7) and `172.16.8.13` (talos5); see "Inbound mail" below.
- Moving `172.16.8.11` (traefik-wg) and `172.16.8.12` (LiveKit) off talos7.
- Switching talos7 from dial-in (UDM port-forward, VPS has its `Endpoint`) to
  dial-out like the others.
- Turning off Cilium's `egressGateway.enabled`. It restarts every agent, and
  an unused feature costs nothing; it can go later on its own.

## Anti-goals (a failure even if it works)

- **Stalwart evicted into Pending.** If the VPS is down, every probe fails.
  Removing the health label everywhere would leave Stalwart nowhere to run and
  take IMAP, JMAP and webmail down along with outbound mail. All-fail means
  "the VPS is the problem": change nothing.
- **Moving Stalwart for a short blip.** A move restarts Stalwart, and IMAP,
  webmail and inbound SMTP go down for about a minute. Stalwart queues
  outbound mail and retries, so a short tunnel blip only delays delivery. Olli
  picked the patient setting: about 10 minutes of failure before a node loses
  its label.
- **Another silent multi-hour outage.** Every state that leaves outbound mail
  stuck must alert.

## Constraints and facts the design rests on

- Cilium 1.18, native routing, legacy host routing, BPF masquerade. Cilium
  auto-detects a new wg0 as a device and masquerades pod traffic out of it to
  wg0's address, with no agent restart (talos5, 2026-12-06).
- A Cilium device change leaves long-lived UDP flows on that node (cloudflared
  QUIC, LiveKit) half-broken until those pods restart (talos5, 2026-12-06).
- Talos applies new network interfaces and `machine.nodeLabels` live, with no
  reboot (`just talos apply-node <node>`).
- Postfix `mynetworks = 172.16.8.0/24` and the VPS route
  `172.16.8.0/24 dev wg0` already cover any new tunnel address. The VPS's
  fail2ban `ignoreip` includes `172.16.8.0/24`, so a probe connecting to
  port 25 once a minute can't get a node banned.
- WireGuard gives each address to exactly one peer, so each tunnel owns its
  own `/32`s in the VPS config (`vps/config/wg0.conf.j2`).
- The `mail` namespace enforces Pod Security `baseline` (the cluster default),
  so a `hostNetwork` pod is refused there.
- `CiliumClusterwideNetworkPolicy` `stalwart-smarthost-only`
  (`smarthost-policy.yaml`) denies `172.16.8.2:25` to every pod except
  Stalwart's main controller (namespace `mail`, `app.kubernetes.io/name:
  stalwart`, `app.kubernetes.io/controller: stalwart`).
- The descheduler (0.34.0, Deployment, default 5-minute interval) already
  runs `RemovePodsViolatingNodeAffinity` for
  `requiredDuringSchedulingIgnoredDuringExecution`. It evicts only when the
  pod fits some other node.
- Stalwart is a single-replica app-template Deployment with the default
  `Recreate` strategy and the default 300 s not-ready/unreachable
  tolerations. All of its state is in Postgres, and its data dir is an
  `emptyDir`.

## Approaches

**Shared base, whichever approach.** A probe on every worker checks the
smarthost over the pod path. A labeler turns the probe results into the node
label `vaderrp.com/wg-healthy`, with hysteresis and a "never empty" rule.
Stalwart requires that label.

- **A. The descheduler moves Stalwart (picked).** When Stalwart's node loses
  the label, the descheduler's existing `RemovePodsViolatingNodeAffinity`
  evicts the pod on its next run (within 5 minutes), and only if another node
  fits. The least new code, and the eviction logic is already proven in this
  cluster. Cost: up to 5 extra minutes, which the patient setting makes
  irrelevant.
- **B. The labeler also deletes the pod.** It removes the label and deletes
  the Stalwart pod in the same run. About 5 minutes faster and independent of
  the descheduler. Cost: a custom script that evicts pods, duplicating what
  the descheduler does. Rejected: the speed is not wanted.
- **Health-aware egress gateway (rejected).** Keep the gateway and pick a
  node with a working tunnel. Once every worker has a tunnel, Stalwart's own
  node is always a tunnel node, and its traffic leaves locally before the
  gateway sees it (the 12-08 failure). The gateway could never be used.

Olli picked A.

## Design

### 1. Tunnels on talos4 and talos6

talos5's tunnel (`b26ac4251`) is the template.

| Node | Hypervisor | wg0 address | Dials | VPS `AllowedIPs` |
|------|------------|-------------|-------|------------------|
| talos7 | truenas | 172.16.8.1 | VPS dials in (UDM port-forward) | .1, .10, .11, .12 (unchanged) |
| talos5 | meanie | 172.16.8.3 | out | .3, .13 (unchanged) |
| talos4 | meanie | **172.16.8.4** | out | **.4** |
| talos6 | truenas | **172.16.8.6** | out | **.6** |

- New talos4/6 addresses match the node number. talos7 and talos5 keep theirs:
  renumbering them buys nothing, since Postfix trusts the whole `/24`.
- Keys: new `talos4_wg_private_key` and `talos6_wg_private_key` in
  `talos/secrets.sops.yaml` (generated with `wg genkey`); their public keys go
  in plain text in `vps/config/wg0.conf.j2`, as the existing peers' do.
- Each node patch (`talos/nodes/talos{4,6}.yaml.j2`) gets the same `wg0` block
  as talos5's: `mtu: 1420`, `addresses: [172.16.8.N/24]`, one peer (the VPS
  public key, `endpoint: 212.147.241.182:51820`, `allowedIPs:
  [172.16.8.2/32]`, `persistentKeepaliveInterval: 25s`), plus the node label
  `vaderrp.com/wg-tunnel: "true"`.
- Each also gets talos5's `machine.kubelet.nodeIP.validSubnets:
  [192.168.7.0/24]`, so the kubelet never picks the new wg0 address as the
  node IP (talos5 needed this, `4da5c3bc2`; talos7 has it too).
- VPS: two new `[Peer]` blocks with no `Endpoint` (they dial in), each
  `AllowedIPs = 172.16.8.N/32`.
- Comments in the talos5/talos7 node files and in `wg0.conf.j2` that say
  "two tunnels" or "the other" get updated.

### 2. Inbound mail stays on two addresses

The `stalwart-mail` Service uses `service.cilium.io/forwarding-mode: snat`, so
whichever tunnel node receives a VPS connection forwards it to Stalwart on any
node and gets the reply back. Inbound therefore never depends on Stalwart's
node. haproxy uses `.10` (talos7, truenas) first and `.13` (talos5, meanie) as
backup, one per physical host, so inbound already survives losing either
host. More addresses would only cover two specific VMs failing together, and
each would add a node address to Stalwart's PROXY v2 trust list, which lives
in Stalwart's database, not in git. `vps/config/haproxy.cfg` and the
Service's `externalIPs` do not change.

### 3. Probe: a DaemonSet on the pod path

- A DaemonSet `stalwart-wg-probe` in `mail`, `nodeSelector:
  vaderrp.com/wg-tunnel: "true"`, ordinary pod networking (not
  `hostNetwork`). Its traffic takes the same path as Stalwart's: pod →
  Cilium BPF masquerade → the node's wg0 → VPS. That is the path that broke
  on 12-08, and Pod Security `baseline` refuses `hostNetwork` in `mail`
  anyway.
- Once a minute it opens TCP to `172.16.8.2:25` with a short timeout, reads
  the `220` banner, sends `QUIT`, and closes. A probe passes only if the
  banner arrives.
- It records the result in a Lease `wg-probe-<node>` in `mail` (one per node,
  `holderIdentity` = node name). The probe pod finds its node name through
  the downward API. The Lease carries at least:
  - the time of the last pass;
  - the number of consecutive passes (reset to 0 on a failure).

  `kubectl -n mail get lease -l app.kubernetes.io/name=stalwart-wg-probe`
  then shows each tunnel's state at a glance.
- RBAC: a Role in `mail` with `get`, `create` and `update` on
  `coordination.k8s.io` leases. The probe writes leases only and touches
  nothing else.
- The smarthost deny policy gains an exception for the probe pods, and only
  them (they must reach `172.16.8.2:25`). Keep the "three disjoint selectors"
  structure; the probe's pod labels must be matched exactly, not by a broad
  `NotIn`.
- Python on `python:3.15-alpine`, like the existing gateway script; restricted
  security context (`runAsNonRoot`, read-only root, all capabilities dropped).

### 4. Labeler: `vaderrp.com/wg-healthy`, with hysteresis

A CronJob `stalwart-wg-health` in `mail`, every minute, written in the same
style as today's `stalwart-wg-gateway` script (stdlib `urllib`, in-cluster
token, `concurrencyPolicy: Replace`, `activeDeadlineSeconds: 50`). Each run:

1. Reads the `wg-tunnel` nodes and their `wg-probe-<node>` Leases.
2. Classifies each node:
   - **passing:** last pass within 3 minutes and at least 3 consecutive
     passes;
   - **failing:** no pass (or no Lease) in the last 10 minutes, **while some
     other node has passed continuously for those same 10 minutes** (a
     streak of at least 10 consecutive passes, its last within 3 minutes).
     A node counts as failing only when it fails while others succeed.
   - anything else is in the hysteresis band and keeps its current label
     state.
3. **Freeze:** if no node has a pass within the last 3 minutes, the VPS or
   all tunnels are down. Change nothing and log a fixed `frozen` line.
4. Adds the label to every passing node that lacks it, before any removal.
5. Removes the label from failing nodes.

The last label can never be removed, and that follows from the rules, with
no separate fallback. A node is failing only while another node has a
10-minute passing streak with its last pass inside 3 minutes. That node is
therefore passing too, and step 4 labels it before step 5 removes anything.
When no node passes at all, step 3 freezes. Before removing any label, the
script asserts that at least one node will stay labelled, and aborts the
run without changes if not: a guard against bugs, not a rule that should
ever trigger. It checks only removals, because during phase 2 bootstrap no
node is labelled yet until one has 3 passes, and that is normal.

Why "while others succeed" (a review finding, settled by the anti-goals).
After a VPS or home-WAN outage longer than 10 minutes, every node's last
pass is old, and the probes recover a minute or so apart. A wall-clock rule
would see the first node to recover as passing and every other node as
failing, strip their labels, and could evict Stalwart for nothing. With this
rule no node is failing until another has passed for 10 minutes straight, by
which time every working tunnel has recovered. The labeler stays stateless:
everything it needs is in the Leases. The price is that a tunnel broken
during such an outage is caught 10 minutes after the outage ends, not at
once.

The thresholds are constants at the top of the script. A node down for good
(NotReady, so its probe stops) ages out like a broken tunnel.

RBAC: a ClusterRole with `list` and `patch` on nodes (the label lives on
nodes), plus a Role in `mail` with `list` on leases. It never needs to
know where Stalwart runs.

### 5. Stalwart requires the label

In `kubernetes/apps/mail/stalwart/app/helmrelease.yaml`, under
`defaultPodOptions.affinity`:

```yaml
nodeAffinity:
  requiredDuringSchedulingIgnoredDuringExecution:
    nodeSelectorTerms:
      - matchExpressions:
          - {key: vaderrp.com/wg-healthy, operator: In, values: ["true"]}
```

The release has one controller, so this reaches only Stalwart's pod; the
`webui-job` and `migrate` Jobs are separate manifests and are not affected.
The descheduler profile needs no change. Tolerations stay at the default
300 s: that fits the patient setting, and a node-down failover then takes
about as long as a tunnel failover.

Expected timings:

- Tunnel broken on a Ready node: about 10 min until the label goes (plus up
  to 1 min for the labeler), up to 5 min for the descheduler, then about
  1 min for Stalwart to start: **about 12–17 minutes**.
- Node down: the taint manager evicts after 300 s and the ReplicaSet
  recreates the pod on a labelled node: **about 6–7 minutes**. The down node
  loses its label about 10 minutes later.
- VPS down: freeze. Nothing moves. Outbound mail queues in Stalwart, and
  inbound and external IMAP are down anyway because they come through the VPS.

A pod-path probe that fails for a reason of its own (crashloop, image pull)
makes its node look broken, and Stalwart may move off a working node. That
fails toward moving Stalwart, never toward Pending, and the alerts below
surface it.

### 6. Alerts

Add to `kubernetes/apps/mail/stalwart/app/lokirule.yaml`, matched on the
labeler's fixed log lines:

- `StalwartWgHealthFrozen` (critical, `for: 15m`): the labeler logged
  `frozen`. The VPS or every tunnel is down.
- `StalwartWgHealthRemoved` (warning): the labeler removed `wg-healthy` from
  a node. Names the node.
- `StalwartWgHealthGuardTripped` (critical): the labeler's "at least one
  label" guard aborted a run. That means a bug in the labeler.

The existing `StalwartSmarthostUnreachable` stays. It fires during any real
failover window, and that is fine.

### 7. Remove the egress gateway

Once every worker has a tunnel and Stalwart requires `wg-healthy`:

- delete `egress-gateway.yaml` and `wg-gateway.yaml` (CronJob, ConfigMap,
  ServiceAccount, ClusterRole/Binding, Role/Binding) and their entries in
  `kustomization.yaml`;
- remove the leftover `vaderrp.com/wg-gateway` node labels by hand
  (`kubectl label node talos{4..7} vaderrp.com/wg-gateway-`); nothing reads
  them any more;
- update the comments that describe the gateway: `smarthost-policy.yaml`
  ("the ones the egress gateway policy routes"), the Stalwart HelmRelease
  `mail` Service comment, and Cilium's `egressGateway` comment in
  `kubernetes/apps/kube-system/cilium/app/helmrelease.yaml`.

## Rollout

Each phase is its own PR, merged and verified before the next.

1. **Tunnels on talos4 and talos6.**
   - Add both VPS peers first, then `just vps apply`. That restarts
     `wg-quick@wg0` and bounces every tunnel for a few seconds. Do it in a
     quiet moment: Cilium devices on the nodes are untouched, so there is no
     device change.
   - Then one node at a time: `just talos apply-node talos4` (live, no
     reboot); check `wg show` on the VPS for a fresh handshake from
     `172.16.8.4`; restart the pods on that node that hold long-lived UDP
     (`cloudflare-tunnel` first, LiveKit if it's there); check cloudflared
     logs for `context canceled` and Gatus for burst failures. Repeat for
     talos6.
   - **Transition:** the egress gateway and #2185's CronJob still run. talos4
     and talos6 now carry `wg-tunnel`, so wherever Stalwart runs, its node is
     a tunnel node and the CronJob makes it the gateway. Its traffic leaves
     locally, which works. Check: Stalwart can still send after each node's
     apply (the `kubectl debug` + `nc 172.16.8.2 25` probe, or a test mail).
2. **Probe, labeler, policy exception, alerts.** No affinity yet, so the
   labels can't affect Stalwart. Verify: four Leases, all passing; all four
   workers labelled `wg-healthy`; no new policy-deny drops for the probe (Hubble is
   off, so `cilium-dbg monitor --type drop` on the node, or
   `cilium_drop_count_total`);
   Postfix logs one connect/QUIT per node per minute.
3. **Stalwart requires `wg-healthy`.** Only after phase 2 has labelled the
   nodes; on an unlabelled cluster the next restart would leave Stalwart
   Pending. Verify that Stalwart restarted onto a labelled node and sends.
4. **Remove the egress gateway** (section 7). Verify Stalwart still sends.
5. **Failover tests** (below).

**Rollback.** Phases 1–3 leave the gateway in place, so removing the affinity
(and, if needed, the probe and labeler) returns to today's behaviour. After
phase 4, a revert of that PR restores the gateway.

## Failover tests (phase 5)

Run in a quiet window. After each test, Stalwart must be Running and able to
send a test mail, and the labels must be back on all four workers.

1. **Tunnel down on a Ready node.** On the VPS, remove the peer of Stalwart's
   current node: `wg set wg0 peer <its public key> remove`. Expect:
   - its Lease stops passing, and the node loses `wg-healthy` about
     10 minutes later (`StalwartWgHealthRemoved` fires);
   - the descheduler evicts Stalwart within about 5 more minutes;
   - Stalwart starts on another node and its queued mail goes out.

   Restore with `systemctl restart wg-quick@wg0` on the VPS (bounces all
   tunnels for a few seconds). The node regains the label after 3 passes.
2. **Down to one tunnel, then none.** Remove the VPS peers of three workers, leaving
   Stalwart's node. After 10 minutes, only Stalwart's node is labelled.
   Then remove that one too: with no node passing, the labeler freezes
   after 3 minutes (`frozen`, then `StalwartWgHealthFrozen`), Stalwart's
   node keeps its label, and Stalwart is not evicted. Restore.
3. **Node down.** `just talos shutdown-node` Stalwart's node and keep it off
   for more than 10 minutes. `just talos reboot-node` is not enough: the node
   is back before the 300 s eviction and the 10-minute label timeout. Expect Stalwart on a labelled node after about 6–7 minutes, and the down
   node unlabelled after about 10 minutes. Bring it back; it is relabelled
   after 3 passes.
4. **VPS down.** `systemctl stop wg-quick@wg0` on the VPS for about 20 minutes
   (3 minutes until the freeze, plus the alert's `for: 15m`).
   Expect `frozen` logs and `StalwartWgHealthFrozen`, no label changes, and
   Stalwart never Pending (LAN webmail keeps working). Start it again, then
   watch 15 more minutes: still no label removed and no eviction while the
   probes recover one by one.

## Left to the builder

- The Lease encoding: annotations or `spec` fields, names and formats.
- Probe details: timeout (a few seconds), exact banner check, logging.
- The exact policy exception (labels on the probe pods and how the deny
  selectors exclude them), as long as only the probe pods gain access.
- Check against descheduler 0.34.0 that `RemovePodsViolatingNodeAffinity`
  still checks that the pod fits another node before evicting, and that
  `deschedulingInterval` is the chart's 5 minutes.
- Resource requests and limits for the probe and labeler, in line with the
  existing CronJob (`10m`/`32Mi`, limit `64Mi`).

## Known behaviour kept as is

- When a node is drained or Stalwart is evicted, the ReplicaSet starts the
  replacement while the old pod is still terminating, so two Stalwart pods
  can briefly share the Postgres store. That already happens on today's
  descheduler evictions and node failures; this design adds only the rare
  tunnel failover to it.
