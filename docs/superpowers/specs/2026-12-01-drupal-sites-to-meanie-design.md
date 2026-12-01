# Client Drupal sites onto meanie, off NFS

Date: 2026-12-01

## Why

On 2026-12-01 (10:58–11:29 UTC) kyronautopalvelu.fi served Varnish guru
meditation pages while Drupal itself was up. The chain was:

1. Tdarr (CT 110 on meanie) ran a burst of transcodes, writing ~20–50 MB/s
   over NFS into TrueNAS's HDD RAIDZ1 pool (Nakkiallas; consumer SLOG, no PLP).
2. NFS sync writes on the same pool slowed to seconds. Drupal's `_ping.php`
   creates and deletes a file in `sites/default/files` on every call; those
   steps took 1–7 s (Loki, `{job="syslog",app="drupal"} |= "fs-scheme"`).
3. Varnish's probe (3 s timeout, 3 of 5) marked the backend sick and 503'd
   everything not in cache.

Every site on `tns-nfs` (kyronautopalvelu, medikabalans, ruoka-admin,
ruskonkesateatteri) failed in the same minutes; earlier bursts hit at 09:15
and 22:45–23:15 UTC. talos6/talos7 are themselves VMs on TrueNAS, so pods
there share that host's pressure too.

Olli has wanted this move for a while; this incident settles it.

## Goals

- All five client Drupal sites run entirely on meanie's worker nodes
  (talos4, talos5): the Drupal pod, Varnish, Dragonfly, drush cron and the
  chart's hook jobs.
- Files and private files live on `local-path` on those nodes (275 GB
  `u-local-storage` volume each, on meanie's PLP SSD pool), not on NFS.
- Every site has hourly VolSync/kopia backups.
- Moving a site to the other meanie node is one step: delete the PVC (and
  pod); the PVC is rebuilt from the latest backup wherever the pod lands.
- Deploys stay zero-downtime (new pod starts before the old one stops) for
  the four sites that have that today. leo-cal keeps stop-then-start.

## Non-goals

- TrueNAS hardware (SLOG/SSD pool), Tdarr scheduling, the Versity zombie
  processes.
- Moving the kopia repositories off TrueNAS (Versity S3). Backups are hourly
  and async; their latency doesn't touch serving.
- MariaDB placement. `mariadb-ha` primary is on talos5, replicas on talos4
  and talos7 with semi-sync (one ack needed, talos4 normally answers first).
- The `ruoka` frontend deployment (no PVC; re-clones on start).
- Varnish probe tuning. With local storage the fs checks are fast again.

## Anti-goals

- Losing uploaded files during cutover.
- A chart release that changes behaviour for a site that hasn't opted in.
  Sites follow chart releases automatically (OCIRepository semver ranges), so
  every new value must default to today's behaviour.
- Sites surviving node maintenance by moving automatically. Accepted:
  a reboot of talos4/5 means a few minutes of cached-pages-only for the sites
  on it; a lost node means a manual one-step move from backup.

## Accepted risk

meanie becomes the single host for all client sites (today TrueNAS already
is, through NFS and the talos6/7 VMs).

## Approaches

1. **local-path on talos4/5 + VolSync populator + same-node overlapping
   rollouts.** Chosen. Uses storage and backup tooling the cluster already
   runs; matches the homeops `volsync-kopia` component pattern.
2. NFS server on meanie's host (export from `tank`). Keeps pods mobile
   without restores, but it's still NFS, runs by hand on the hypervisor
   outside GitOps. Rejected: against the point of the move.
3. Replicated block storage (Longhorn / LINSTOR) across talos4/5. Both
   replicas would sit on the same meanie SSD pool; a heavy new component for
   what VolSync already gives. Rejected.

## Where things live

| Site | HelmRelease lives in | Today |
|---|---|---|
| kyronautopalvelu | homeops `kubernetes/apps/kyronautopalvelu/` | tns-nfs RWX, volsync off |
| medikabalans | homeops `kubernetes/apps/medikabalans/` | tns-nfs RWX, volsync off |
| ruoka-admin | Forgejo `operinko-labs/ruoka-admin` `deploy/k8s/overlays/main` | tns-nfs RWX, volsync off |
| ruskonkesateatteri | Forgejo `operinko-labs/ruskonkesateatteri` `deploy/k8s/overlays/main` | tns-nfs RWX, volsync on (backs up the RWX claims); stale local-path claims `ruskonkesateatteri-files/-private` still exist |
| leo-cal | Forgejo `operinko-labs/leo_cal` `deploy/k8s/overlays/main` | local-path RWO on talos7 (TrueNAS zvol), volsync on; `pvcs.yaml` pre-dates the chart |

Chart: Forgejo `operinko-labs/charts`, `drupal/` (0.9.7 today). Working
copies of the site repos are in WSL `~/Sites/<dir>`.

Change routes: chart and site repos via Forgejo PR (Olli merges); homeops by
commit to main.

## Design

### Chart (new minor release)

All new values default to current behaviour.

- **Placement.** One value (e.g. `nodeSelector` and/or `affinity`) applied to
  every pod the chart creates: Drupal deployment, Varnish deployment,
  Dragonfly CR, drush cron CronJob, Varnish ban hook job. Sites set it to
  `node-role.kubernetes.io/small: "true"` (talos4/talos5 carry that label).
- **Build volumes from backup.** When `volsync.enabled` and the chart owns the
  claim (no `existingClaim`), the files/private PVCs get
  `dataSourceRef: {apiGroup: volsync.backube, kind: ReplicationDestination,
  name: ...}`, and the ReplicationDestinations switch from the current
  `destinationPVC` restore-into-existing-claim form to the populator form
  (as in homeops `kubernetes/components/volsync-kopia/`). Effect: a missing
  PVC is recreated and filled from the latest snapshot on whichever node the
  pod is scheduled to.
- **Overlapping rollout on RWO.** Today `drupal.overlappingRollout` is true
  only when both claims are RWX. Add an explicit switch (default: current
  rule) so local-path RWO sites can use `maxSurge: 1, maxUnavailable: 0`. The
  local-path PV's node affinity puts the new pod on the same node, where RWO
  allows both pods to mount the volume. Its prerequisites (own Dragonfly,
  per-release cache prefix keyed on `DRUPAL_RELEASE`,
  `varnish.banAfterRollout`) exist on the four NFS sites. leo-cal has none of
  them (caches in MariaDB, no prefix, no ban), so leo-cal keeps stop-then-start
  deploys (Olli, 2026-12-01). It moves to meanie and gets the populator and
  placement, but not the overlap switch, and no cache changes.

### Per site

- kopia repository secret for sites without one (kyronautopalvelu,
  medikabalans, ruoka-admin), following the existing
  `externalsecret-volsync.yaml` pattern in ruskonkesateatteri / leo_cal.
- The `node-role.kubernetes.io/small=true` label on talos4/talos5 was applied
  by hand and is not in the Talos configs in git. A rebuilt node would come
  back without it and the sites would not schedule. My call: add it to the
  talos4/talos5 node patches as part of this work.
- Values: storage `local-path` / `ReadWriteOnce`, no `existingClaim`,
  `volsync.enabled: true` (files and private), placement on `small`,
  overlapping rollout on (all but leo-cal).
- Remove `pvc-rwx.yaml` / leo-cal's `pvcs.yaml` from the kustomization only
  after the site is verified on the new volumes; old claims are deleted by
  hand afterwards (the chart's `keep` policy and pruning rules exist for this).

### Cutover, one site at a time

Order: ruoka-admin, leo-cal, ruskonkesateatteri, medikabalans,
kyronautopalvelu (least client-facing first; leo-cal second because its
cutover *is* the one-step move procedure).

1. Make sure the current volume (NFS claim, or leo-cal's talos7 local-path
   claim) has a kopia snapshot: enable volsync on it first where it's off and
   let one run complete.
2. Trigger a manual snapshot immediately before switching, so only uploads in
   the last minute or two are at risk (upload rates on these sites are low;
   no maintenance mode).
3. Switch the values. The new chart-owned PVCs are built from that snapshot
   on talos4 or talos5 (scheduler picks; no per-site pinning).
   - ruskonkesateatteri: delete the stale local-path claims of the same name
     first, after confirming they're the unused pre-NFS copies.
   - leo-cal: the target claim name equals the current one, so the cutover is
     snapshot, then delete PVC + pod.
4. Verify (below), then retire the old claims.

### Verification per site

- Drupal, Varnish, Dragonfly and cron pods on talos4/5; PVCs `local-path`,
  bound on talos4/5.
- File count and total size of files/private match the old volume.
- Site serves pages and images through Varnish; `_ping.php` 200 with no
  `fs-scheme` slow logs.
- First hourly VolSync snapshot from the new volume succeeds.
- A deploy (image bump) rolls over with no 503s (leo-cal: cached pages keep
  serving during its stop-then-start).

Once, on one site: the move drill. Delete PVC + pod, confirm it comes back
on the other meanie node with its files.

## Left to the builder

- Exact value names and schema for placement and the rollout switch.
- How the chart migrates existing `destinationPVC` ReplicationDestinations to
  the populator form without disturbing sites that haven't switched.
- The populator's behaviour with an empty kopia repository (first install of
  a new site) — verify, and handle if it blocks PVC creation.
- What makes a deleted chart PVC come back (Helm upgrade / HelmRelease drift
  detection / forced reconcile); the move procedure must be one documented
  command or step.
- kopia repo naming/bucket for the three new secrets.
- Checking talos4/5 have CPU/memory request headroom for the pods that move
  (talos4 requests ~32% CPU / 46% memory, talos5 ~25% / 45% today).

## As built (2026-12-01)

The populator design above did not survive contact with the cluster:

- local-path-provisioner v0.0.32 binds an empty volume to a claim with a
  VolSync `dataSourceRef` before the restore runs, and the populator then
  reports success. A ReplicationDestination without `destinationPVC` or
  `sourceIdentity` also asks for the wrong kopia identity
  (`<rd>-<ns>@<ns>`). Two ruoka-admin cutovers came up empty and were
  rolled back.
- Instead, drupal chart >= 0.11 has `volsync.restore` (default `false` since
  0.12.0: no restore into a live claim), and
  `drupal/scripts/seed-volumes.sh` in operinko-labs/charts. It creates each
  chart-named claim, restores the latest backup into it (explicit
  `sourceIdentity`, on a `vaderrp.com/client-sites` node, all volumes on one
  node), fails on an empty restore, and pauses the release's backups while
  it runs. Cutover = seed while the site still serves from NFS, then switch
  the values; the release adopts the seeded claims. A move to the other node
  uses the same script (charts README "Seeding and moving a site's
  volumes"); the drill takes about 3.5 minutes of downtime.
- Placement label is `vaderrp.com/client-sites=true`, set by Talos
  `machine.nodeLabels`: NodeRestriction stops a node setting
  `node-role.kubernetes.io/*`, so that one could never be re-applied after a
  rebuild.
- The kopia mover cache moved from an emptyDir on node `/var` to a
  local-path claim (`volsync.cache`, 0.11.1): several movers at `:00` on
  talos5 caused DiskPressure and evictions.
- Known risk, not handled: if a node's local-storage disk is wiped while the
  Node and PV objects survive, the pods start on empty directories and the
  hourly backups snapshot them. The good snapshots age out within the 7-day
  retention.
