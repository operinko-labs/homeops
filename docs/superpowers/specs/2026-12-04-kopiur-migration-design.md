# VolSync (perfectra1n fork) to kopiur: evaluation and migration design

Date: 2026-12-04
Status: implemented. Every PVC backup ran on kopiur from 2026-12-04, and
VolSync was removed on 2026-12-06.

## As built

The plan (`docs/superpowers/plans/2026-12-04-kopiur-migration.md`) and its
records (`...-records.md`) hold the detail. Where the build differs from this
design:

- **Credential Secret.** `ClusterRepository` `volsync` reads
  `Secret/kopiur-volsync-credentials` in `storage`, a SOPS copy of the three
  keys (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `KOPIA_PASSWORD`) from
  the old `volsync-maintenance-secret`, not that secret itself. The copy
  outlived the maintenance Kustomization, which Task 11 deleted.
- **Populator on `local-path` does not work.** A `Restore` through the volume
  populator onto a `local-path` claim stops with `PopulateHijacked`: the
  provisioner binds an empty volume first. Restores use `pvcRef` onto an
  existing claim (`just kube restore`, the drupal chart's `seed-volumes.sh`),
  never the populator.
- **Empty claims are snapshotted, not skipped.** An empty source produces a
  successful 0-byte snapshot. kopiur leaves kopia policies behind when a
  policy is deleted; remove them with `kopia policy delete`.
- **Catalog cap.** One scan materializes at most 1,000 snapshots, so older
  snapshots have no row and are never adopted or pruned by kopiur;
  `just kube kopiur-prune` applies retention to them.
- **Maintenance.** kopiur owns it (`allowedNamespaces` includes `storage` for
  the managed `Maintenance`).

## Recommendation

**Go, with conditions.** Replace VolSync with kopiur as soon as the native S3
cutover has passed its own checks: VolSync green on the new keys for a few
hourly runs, and one successful `KopiaMaintenance` run. Waiting for that keeps
the two changes far enough apart that a failure can be traced to one of them.
Pilot one app first and widen the rollout only once the pilot gates in the
"Phase 2" section pass.

Reasons:

1. **The repository and its history carry over as they are.** kopiur adopts a
   fork-kopia repository in place. It uses the same bucket and password, runs
   no `create`, and pins each policy's kopia identity to the fork's
   `<rs>@<ns>:/data`. The next kopiur snapshot then continues the same series.
   Nothing is copied or converted (see "Reusing the repository").
2. **It is where the fork's effort went.** perfectra1n wrote the Kopia mover in
   the fork and is kopiur's top human contributor (242 commits), with onedr0p
   next (74). The fork is 408 commits behind upstream, and its last release is
   11 months old. kopiur has shipped 79 releases since 2026-06-04 (0.11.3 on
   2026-12-02, 841 commits on `main`), and bug reports are closed within days.
   It is a home-operations project with a first-party Helm chart, so it matches
   the first-party, self-maintaining preference.
3. **Several hand-built parts become built-in features.**
   - Schedule jitter and a per-repository concurrency cap replace the
     `volsync-mover-jitter` MutatingAdmissionPolicy.
   - Managed maintenance replaces `KopiaMaintenance` and the
     `kopia-maintenance-s3` policy that injects the secret.
   - A repository-level `suspend` pauses backups, restores and maintenance,
     which `just kube volsync suspend` never did.
   - A per-policy "last success" metric replaces the
     `volsync_volume_out_of_sync` gauge. That gauge goes stale when a
     ReplicationSource is deleted.
   - A circuit breaker pauses movers while S3 is down, instead of the hourly
     flood of failed `volsync-src-*` pods seen in the 2026-09-28 outage.
4. **Kopia 0.23.1** replaces the fork mover's 0.22.3. The in-cluster Kopia UI
   already runs 0.23.1 against this repository.

The conditions come from what makes kopiur riskier than staying put:

- It is **alpha** (`v1alpha1`). Its README says the CRD surface may still
  change between releases.
- It is a large surface: 9 CRDs, a fail-closed webhook and about 1,300
  `Snapshot` CRs in etcd.
- Its volume populator will very likely fail on `local-path` the same way
  VolSync's does.
- Its retention semantics differ in one way that matters: an unset bucket
  means 0, where VolSync falls back to kopia's defaults. Getting this wrong on
  adopted history deletes snapshots irreversibly.

Each of these has a mitigation below. None is a blocker.

## Current setup, as found on 2026-12-03/04

### Operator

- `kubernetes/apps/storage/volsync/` runs `ghcr.io/perfectra1n/volsync:v0.17.11`.
  The chart is `charts-mirror/volsync-perfectra1n` 0.18.2, with a
  post-renderer to fix metrics. `wait: true` holds back the 26 dependent
  Kustomizations.
- `app/mutatingadmissionpolicy.yaml` holds two policies:
  - `volsync-mover-jitter` adds a 0–30 s sleep initContainer to
    `volsync-src-*` Jobs.
  - `volsync-mover-nfs` mounts the TrueNAS NFS path
    `/mnt/Nakkiallas/Nodepool/Volsync` at `/repository` in every VolSync Job.
    It is left over from a filesystem repository: the repository is on S3 now.
- `app/prometheusrule.yaml` has two alerts, `VolSyncComponentAbsent` and
  `VolSyncVolumeOutOfSync`. `app/grafanadashboard.yaml` is Grafana dashboard
  21356.
- `app/volsync-cronjob.yaml` (RD refresh) and `app/volsync-cache-cleanup.yaml`
  are **not** listed in `app/kustomization.yaml`, so they are dead files.
- `maintenance/` holds the `KopiaMaintenance` `daily` in namespace `storage`
  (schedule `0 */8 * * *`), its `volsync-maintenance-secret` (SOPS), and the
  `kopia-maintenance-s3` policy that injects that secret into `kopia-maint-*`
  Jobs.

### Per-app component

`kubernetes/components/volsync-kopia/` is used by 29 app `ks.yaml` files. It
contains:

- `secret.sops.yaml`, a per-app copy of the same repository credentials named
  `${APP}-volsync-secret` (`KOPIA_PASSWORD`, `KOPIA_REPOSITORY`,
  `KOPIA_S3_ENDPOINT`, `KOPIA_S3_BUCKET`, `AWS_*`);
- `pvc.yaml`, which sets `dataSourceRef` to the ReplicationDestination
  `${APP}-dst`;
- the ReplicationDestination `${APP}-dst` (`restore-once`, `sourceIdentity`
  set to `${APP}`);
- a ReplicationSource with an hourly `0 * * * *` schedule and retention latest
  10 / hourly 24 / daily 7 / weekly 4 / monthly 6 / yearly 0.

Its variables are `APP`, `VOLSYNC_CAPACITY`, `VOLSYNC_STORAGECLASS`,
`VOLSYNC_COPYMETHOD`, `VOLSYNC_PUID`, `VOLSYNC_PGID`, `VOLSYNC_ACCESSMODES`,
`VOLSYNC_SNAP_ACCESSMODES` and `VOLSYNC_CLAIM`. Two `ks.yaml` files also set
`VOLSYNC_SNAPSHOTCLASS: csi-rbd-snapclass`, which the component never reads.

### Drupal sites

The five Drupal sites back up through the operinko-labs/charts `drupal` chart
(`templates/volsync.yaml`): one ReplicationSource each for `<release>-files`
and `<release>-private`.

- UID/GID 82, `Direct` copy, an 8Gi `local-path` cache claim.
- `retain` sets only `hourly: 24` and `daily: 7`, so kopia's defaults fill in
  the other tiers.
- Credentials come from ExternalSecrets on Vaultwarden item `a03efec6`, among
  others.
- `volsync.restore: false`. Restores and moves go through
  `drupal/scripts/seed-volumes.sh`, which pauses the release's sources,
  creates the claim on the chosen node, restores the latest snapshot into it
  with a ReplicationDestination, counts the files and cleans up.

### Live state

| Item                    | Value                                                                                                                                                                                                                                                                                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ReplicationSources      | **39**: 29 from the component and 10 from Drupal. All are `copyMethod: Direct` on `local-path`. Mover UIDs: 1000, 568, 82, 65534, 10091, and 0 (gramps-web, lubelogger).                                                                                                                                                          |
| ReplicationDestinations | 31                                                                                                                                                                                                                                                                                                                                 |
| Kopia repository        | `s3://volsync`: format version 2, index v2, epoch manager on (epoch 260), BLAKE2B-256-128, AES256-GCM-HMAC-SHA256. Maintenance owner `maintenance@volsync`.                                                                                                                                                                      |
| Snapshots               | **1,221 across 36 identities**, all `<rs>@<ns>:/data`. The oldest are from 2026-06-30. `torn-stats-tracker@default:/data` (31 snapshots) has no ReplicationSource any more.                                                                                                                                                      |
| Sources with no data    | `default/audiobookshelf`, `media/configarr`, `tools/headlamp` and `media/spotarr` have **no snapshots at all**. The fork mover logs "Directory is empty skipping backup", `OPERATION_RESULT: FAILURE` and exit 0, and no alert fires. See "Found along the way".                                                                    |
| Storage                 | StorageClasses `local-path` (default, `WaitForFirstConsumer`), `tns-iscsi` and `tns-nfs`. VolumeSnapshotClasses exist only for the tns-csi classes.                                                                                                                                                                              |
| Kopia UI                | `storage/kopia` (`ghcr.io/home-operations/kopia:0.23.1`). It reads the repository directly through its own `kopia-config` and `kopia-secret`, and does not depend on VolSync.                                                                                                                                                     |

### `just kube` recipes

- `volsync suspend|resume` suspends the Flux Kustomization and HelmRelease and
  scales the controller to 0. It does not pause maintenance or the Kopia UI.
- `volsync-restore ns app [previous]` suspends the HelmRelease, scales the app
  down, renders `.taskfiles/volsync/resources/replicationdestination-kopia.yaml.j2`
  (`destinationPVC` set to the claim, `sourceIdentity` and `previous`), waits
  for `volsync-dst-<app>-manual`, deletes the ReplicationDestination and
  resumes the release.
- `snapshot` patches every ReplicationSource with a manual trigger. It is
  **broken today**: see "Found along the way".

## kopiur in brief

[home-operations/kopiur](https://github.com/home-operations/kopiur) is a Rust
operator on kube-rs, licensed AGPL-3.0-only. The current release is 0.11.3, and
it pins Kopia 0.23.1. It ships a first-party OCI Helm chart
(`oci://ghcr.io/home-operations/charts/kopiur`, cosign-signed, images pinned by
digest), a `kubectl kopiur` plugin (krew, Homebrew, GitHub release archives)
and optionally the `kopiur-ui` web console.

Its 9 CRDs are in the `kopiur.home-operations.com/v1alpha1` group:

| CRD                                              | Role                                                                                                                                                                                                  |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Repository` / `ClusterRepository`               | Backend, encryption password and credentials. Settings for movers, schedules, catalog, maintenance, concurrency and deletion protection. `ClusterRepository` adds an `allowedNamespaces` gate.          |
| `SnapshotPolicy`                                 | What to back up: sources, identity, GFS retention, mover settings, hooks, verification.                                                                                                                |
| `SnapshotSchedule`                               | Cron with `H` support, jitter, timezone and concurrency policy. It creates `Snapshot` CRs.                                                                                                              |
| `Snapshot`                                       | One kopia snapshot as an object, with a finalizer and a `deletionPolicy`. Rows produced by kopiur, rows adopted into a policy and rows discovered in the repository are all `Snapshot` CRs.             |
| `Restore`                                        | Source: `snapshotRef`, `fromPolicy` (with `asOf` and `offset`) or a raw `identity`. Target: `pvc` (a new claim), `pvcRef` (an existing claim), `populator` or `streamExec`.                            |
| `Maintenance`                                    | Quick and full maintenance with an ownership lease. One is created by default for each repository.                                                                                                     |
| `RepositoryReplication` / `SnapshotReplication`  | A blob mirror to a second backend, or a snapshot copy into another repository. Not needed here.                                                                                                        |

Other parts that matter for this cluster:

- **Metrics and alerts.** It exports `kopiur_policy_last_backup_success_timestamp_seconds`,
  `kopiur_snapshot_consecutive_failures`, `kopiur_repository_breaker_open`,
  `kopiur_repo_catalog_coverage` and the `kopiur_snapshot_deletions_*`
  gauges, among others. The chart bundles a ServiceMonitor and a
  PrometheusRule with 13 alerts (`KopiurBackupStale`, `KopiurLastBackupFailed`,
  `KopiurBackupConsecutiveFailures`, `KopiurRepositoryNotReady`,
  `KopiurRepositoryBreakerOpen`, `KopiurRestoreFailed` and others). It also has
  a dashboard that can render as a grafana-operator `GrafanaDashboard`. All of
  these are off by default.
- **VolSync migration.** `kubectl kopiur migrate volsync` translates fork-kopia
  ReplicationSources and ReplicationDestinations. It works offline from Git
  (`-f`, `--out-dir`) and prints how it handled every field (mapped,
  UNMAPPABLE or ignored).
- **How it reaches S3.** kopiur reaches the backend only through the kopia
  binary, with no S3 client of its own. The native S3 quirks are therefore the
  ones Kopia 0.22.3 already passed on 2026-12-03 (see below).

## Reusing the repository

**Yes, as it is, and with all history.** What the evidence shows:

- **kopiur treats a fork-kopia repository as kopia.** Its migration docs say a
  fork-kopia repository is adopted in place: the same backend, the same
  password, no `create` block, and every existing snapshot kept, which
  surfaces as an `origin: discovered` `Snapshot` CR.
- **Identities line up.** kopiur's defaults are `username` = the policy name,
  `hostname` = the namespace and `sourcePath` = `/pvc/<pvc>`. The fork writes
  `<rs>@<ns>:/data`. Naming each SnapshotPolicy after the ReplicationSource and
  setting `sources[0].sourcePathOverride: /data` reproduces the fork's identity
  exactly. The migration tool does this and prints the pinned identity. For
  safety, the component should also set `spec.identity` explicitly.
- **Adoption is exact-match only.** A discovered snapshot is adopted into a
  policy only when `username`, `hostname` and `sourcePath` all match the
  policy's resolved identity. The webhook rejects later identity edits on a
  policy that has history.
- **The format is fine.** It is version 2 with the epoch manager on. kopiur
  only changes epoch parameters that are declared under `spec.parameters`, and
  this design declares none, so nothing upgrades the format implicitly.
  Kopia 0.23.1 (the Kopia UI) and 0.22.3 (the VolSync movers) already share
  this repository. During the mixed period the pilot checks
  `kopia repository status` (format version 2) before and after.
- **Catalog sizing.** 1,221 snapshots is more than the 1,000-row scan window,
  so `status.catalog.coverage` reads `Capped`. Every snapshot ID is still
  known, so stale rows still expire. Adopted rows leave the catalog and stop
  counting. Bound the leftover discovered rows with
  `catalog.retain.perIdentity` and `maxAgeDays`. Removing a row never deletes
  data.
- **The native S3 quirks don't affect it.**
  - Opaque UUID ETags and phantom CommonPrefixes: kopia addresses blobs by its
    own content hashes, and it passed full tests on native S3 (snapshot, 100%
    verify, restore with an identical tree hash, full maintenance).
  - No bucket policies: kopiur needs none.
  - Licence-gated versioning: this only rules out kopiur's optional
    `objectLock` (ransomware protection), which needs a versioned bucket. Don't
    enable it.
  - kopiur pins Kopia 0.23.1, not the 0.22.3 that was tested. Pilot gate 1
    re-runs the same checks with 0.23.1.

## Feature map

| VolSync today                                                                                                     | kopiur equivalent                                                                                                                                                                                                                                         | Status                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| One Kopia repository `s3://volsync`, credentials copied into 29 SOPS secrets, 10 ExternalSecrets and 1 maintenance secret | One `ClusterRepository` `volsync`. `credentialProjection` copies one source Secret in `storage` into the app namespace for each run and deletes it afterwards.                                                                                              | Equivalent and simpler: one credential source to rotate                                                                      |
| `ReplicationSource` per app (component)                                                                           | `SnapshotPolicy` + `SnapshotSchedule` per app (new component)                                                                                                                                                                                             | Equivalent                                                                                                                   |
| `trigger.schedule: 0 * * * *`                                                                                     | `schedule.cron: "0 * * * *"`, with timezone and jitter inherited from `scheduleDefaults`                                                                                                                                                                  | Equivalent                                                                                                                   |
| `volsync-mover-jitter` policy (0–30 s sleep)                                                                      | `scheduleDefaults.jitter` plus `concurrency.maxConcurrentJobs` on the repository                                                                                                                                                                          | Better: it spreads the 39 `:00` movers that pressure etcd and node `/var`                                                    |
| `retain` latest/hourly/daily/weekly/monthly/yearly, enforced by kopia policy on each run                           | `retention` `keepLatest`, `keepHourly`, `keepDaily`, `keepWeekly`, `keepMonthly`, `keepAnnual`, enforced by kopiur's GFS over `Snapshot` CRs. kopia's own retention is set to infinite.                                                                     | Equivalent, **with a semantic difference** (gap 1)                                                                           |
| `copyMethod: Direct` on `local-path` RWO                                                                          | `copyMethod: Direct`, with the mover placed on the source's node automatically (`sourceColocation: Auto`)                                                                                                                                                 | Equivalent. The default is `Snapshot`, so set `Direct` explicitly.                                                          |
| `copyMethod: Snapshot`/`Clone` (unused; no snapshot class for `local-path`)                                       | `Snapshot` (the default) and `Clone`, with consistency groups                                                                                                                                                                                             | Available for `tns-*` claims if ever needed                                                                                  |
| `moverSecurityContext` from `VOLSYNC_PUID`/`PGID`                                                                 | `mover.securityContext` + `mover.podSecurityContext`, or `inheritSecurityContextFrom: { pvcConsumer: {} }`                                                                                                                                                | Equivalent. Root movers (UID 0) need a namespace opt-in (gap 4).                                                             |
| Mover cache: `volsync-src-<app>-cache` claims; Drupal sets `cacheCapacity`/`cacheStorageClassName`               | `moverDefaults.cache` / `mover.cache` with `capacity`, `storageClassName`, `mode: Ephemeral\|Persistent` and budgets for content and metadata                                                                                                            | Equivalent. Persistent on `local-path` is open (gap 2).                                                                      |
| `KopiaMaintenance` + secret-injection policy, owner `maintenance@volsync`                                         | A managed `Maintenance` per repository (quick every 6h, full daily at 03:00, both with jitter). It takes over kopia's maintenance owner on first run.                                                                                                       | Better. The fork's `KopiaMaintenance` must be gone first (they would fight over the owner).                                  |
| Bootstrap restore of a new claim: `pvc.yaml` `dataSourceRef` pointing at `${APP}-dst`                             | `Restore` with `source.fromPolicy`, `target.populator: {}` and `onMissingSnapshot: Continue` (deploy-or-restore)                                                                                                                                          | **Gap 3**: the populator is very likely broken on `local-path`, as VolSync's is                                              |
| `just kube volsync-restore ns app [previous]`                                                                     | `Restore` with `source.fromPolicy` + `offset` (or `asOf`) and `target.pvcRef`, or `kubectl kopiur` restore commands. The mover is placed next to the claim, and `inheritSecurityContextFrom: { snapshot: {} }` runs it as the backup's recorded UID.       | Equivalent. The recipe gets rewritten.                                                                                       |
| `seed-volumes.sh` (Drupal restore or move to a node)                                                              | `Restore` with `target.pvc` (kopiur creates the claim, sized explicitly) or `pvcRef` into a claim the script pre-creates on the chosen node. Pausing becomes `SnapshotSchedule.spec.schedule.suspend` or `SnapshotPolicy.spec.suspend`.                  | Equivalent. The script gets rewritten in operinko-labs/charts.                                                               |
| `just kube snapshot`                                                                                              | `kubectl kopiur snapshot now --policy <p>`, or `kubectl create` of a `Snapshot`. A manual run never touches the schedule.                                                                                                                                 | Better: it also fixes the broken recipe                                                                                      |
| `just kube volsync suspend\|resume`                                                                               | `ClusterRepository.spec.suspend: true` pauses backups, restores, maintenance, pins and prunes                                                                                                                                                              | Better: maintenance is paused too                                                                                            |
| `VolSyncComponentAbsent`                                                                                          | `absent(up{job=~"kopiur.*"})` (own rule) + `KopiurRepositoryNotReady` / `KopiurReconcileErrorsHigh`                                                                                                                                                       | Equivalent                                                                                                                   |
| `VolSyncVolumeOutOfSync` (a gauge that goes stale on deleted ReplicationSources)                                  | `KopiurBackupStale` (`backupStaleAfterSeconds`; set it to about 3h for hourly backups), `KopiurLastBackupFailed`, `KopiurBackupConsecutiveFailures`                                                                                                       | Better: the series follow the live objects                                                                                   |
| Grafana dashboard 21356                                                                                           | The chart's dashboard rendered as a `GrafanaDashboard` (`monitoring.dashboards.grafanaOperator.enabled`)                                                                                                                                                  | Equivalent                                                                                                                   |
| S3 outage: hourly failing movers, about 3k alert events (2026-09-28)                                              | Health probe and circuit breaker: the repository goes `Degraded`, backups pause, it reconnects on a 120–1800 s backoff                                                                                                                                    | Better                                                                                                                       |
| Kopia UI (`storage/kopia`)                                                                                        | Keep it: it uses the repository directly. Optional later: `kopiur-ui` behind the Authentik/traefik-oidc header proxy, or `Repository.spec.server`.                                                                                                       | Unchanged                                                                                                                    |
| Offsite copy (`minio-gdrive-sync` rclone of bucket `volsync`)                                                     | Unchanged, since it is the same bucket. `RepositoryReplication` is a possible later replacement.                                                                                                                                                          | Unchanged                                                                                                                    |
| `volsync-mover-nfs` policy (NFS `/repository` mount)                                                              | None needed: the repository is on S3                                                                                                                                                                                                                      | Drop it                                                                                                                      |
| Fork `actions`, `policyConfig`, shallow restore                                                                   | Unused here                                                                                                                                                                                                                                               | Not applicable                                                                                                               |

## Gaps and risks

1. **Retention semantics (data-loss risk).** kopiur sets kopia's own retention
   to infinite and prunes with its GFS, and a bucket left unset means 0.
   Under VolSync, an unset tier inherits kopia's defaults (latest 10, weekly 4,
   monthly 24, annual 3).
   - The component already declares every tier, so it maps one-to-one
     (`yearly: 0` becomes no `keepAnnual`).
   - The **Drupal chart sets only hourly and daily**. Its effective policy
     today is probably latest 10 / hourly 24 / daily 7 / weekly 4 / monthly 24
     / annual 3. A kopiur policy with only `keepHourly` and `keepDaily` would
     prune the weekly, monthly and annual history the moment the rows are
     adopted, since retention prunes skip the mass-deletion breaker.
   - Mitigation:
     - Record `kopia policy show <identity>` for every identity before
       cutover.
     - Write the full effective retention into each SnapshotPolicy.
     - Cut over with `adoption: Ignore`, and switch to `Adopt` only after the
       first kopiur prune leaves the expected set behind.
2. **A persistent mover cache on `local-path`.** A `Persistent` cache claim on
   `local-path` is tied to one node. When the app moves, the colocated mover
   would need the source's node and the cache's node at once. VolSync has the
   same problem, which is why the dead `volsync-cache-cleanup` CronJob exists
   and why `seed-volumes.sh` deletes stale caches. kopiur's docs don't cover
   this case. Use `mode: Ephemeral` with `capacity` and
   `storageClassName: local-path`: a fresh claim on the mover's node for each
   run, kept off node `/var`, which also avoids the 2026-12-01 DiskPressure
   evictions. The cost is a cold index pull on every run. The pilot measures
   it against today's run times (20 s–4.5 min). If it hurts, open an upstream
   issue for cache claims that follow the source's node.
3. **Bootstrap restore on `local-path`.** kopiur's populator uses the same
   prime-PVC-and-rebind pattern as VolSync. On local-path-provisioner v0.0.32,
   the provisioner bound an empty PV to the real claim before the restore ran,
   twice, on ruoka-admin. This component never tested it, so today's
   `${APP}-dst` populator may already be restoring nothing. Plan for the
   populator not to work:
   - The new component's claim has no `dataSourceRef`.
   - Restores are explicit: a `Restore` with `target.pvcRef` into the claim,
     with the app scaled down, run by `just kube restore`.
   - A whole-cluster rebuild therefore needs a restore pass per app before the
     apps start. That matches what actually works today.
   - The pilot also tries the populator on a scratch claim, so this is
     settled by evidence.
4. **Root movers.** gramps-web and lubelogger back up as UID 0. kopiur refuses
   a root mover unless the namespace carries the annotation
   `kopiur.home-operations.com/privileged-movers` (on `default` and `tools`),
   and it adds `DAC_OVERRIDE` only with `privilegedMode: true`. Prefer moving
   those apps to their real UID where the image allows. Otherwise annotate the
   two namespaces in Git.
5. **Alpha API.** Expect CRD renames (ADR-0004 already documents one round of
   breaking renames).
   - Pin the chart to a minor version.
   - Turn off Renovate automerge for kopiur.
   - Read the "upgrade" doc on every minor bump.
   - The chart installs the CRDs, and Flux applies them server-side, as kopiur's GitOps notes
     require because the Repository CRDs exceed the client-side
     annotation limit.
6. **The webhook fails closed.** `failurePolicy: Fail` covers only kopiur's own
   kinds. While the webhook is down, Flux cannot apply SnapshotPolicies,
   SnapshotSchedules or ClusterRepositories, and other kinds are unaffected.
   Run 2 webhook replicas with the chart's PDB. A drain then can't take the
   only replica out, which is the same lesson as the external-secrets webhook
   in homeops PR #1779.
7. **Snapshot CRs in etcd.** Expect about 1,300 CRs of a few KiB each. Each
   hour adds about 39 creates and 39 prunes, and each mover adds a short-lived
   projected Secret. That is small next to the existing load, and spreading the
   movers over the hour with jitter more than offsets it. Watch the `talos3`
   etcd alerts during the rollout anyway.
8. **Credential projection needs wider RBAC.** The operator needs cluster-wide
   Secret `create`, `patch` and `delete`
   (`features.credentialProjection.enabled`). The alternative keeps a Secret
   with one fixed name in every app namespace, which is today's sprawl
   renamed. For a single-owner homelab, projection is the better trade.
9. **Empty sources.** The fork skips empty directories and reports success.
   Whether kopiur snapshots an empty source or fails on it is unverified; the
   pilot checks it. The 4 empty sources need fixing on their own either way.
10. **Same maintainers.** The fork and kopiur both depend mostly on
    perfectra1n, alongside onedr0p and home-operations. kopiur has the broader
    base and is the one under active work, so this is no worse than today.
11. **A new CLI.** `kubectl kopiur` is useful for restores and checks. Add it
    to `.mise.toml` with the `github:home-operations/kopiur` backend
    (GoReleaser archives), so Renovate keeps it current.

## Target design

### Operator

`kubernetes/apps/storage/kopiur/` holds the operator.

- `ocirepository.yaml` points at `oci://ghcr.io/home-operations/charts/kopiur`
  (pulled through Harbor's ghcr mirror).
- `helmrelease.yaml` sets:
  - `monitoring.serviceMonitor`, `prometheusRule` and
    `dashboards.grafanaOperator` on, with `backupStaleAfterSeconds: 10800`;
  - `features.credentialProjection.enabled: true`;
  - webhook replicas 2;
  - `maxConcurrentJobs` as a cluster-wide backstop.
- The operator namespace is `storage`, next to the source Secret.
- `ks.yaml` keeps `wait: true` (app Kustomizations `dependsOn` it the way they
  depend on `volsync` today), with `timeout: 10m`.

### Repository

`kubernetes/apps/storage/kopiur/repository/` holds one `ClusterRepository`,
`volsync`:

- `backend.s3`: bucket `volsync`, endpoint `s3.vaderrp.com:9000` over TLS, no
  prefix (matching `KOPIA_REPOSITORY`; the migration tool's offline mode can
  confirm the parsed backend from the decrypted secret);
- `auth.secretRef` and `encryption.passwordSecretRef`, each with
  `namespace: storage`, pointing at one Secret with the `AWS_*` and
  `KOPIA_PASSWORD` keys. Start by referencing the existing
  `volsync-maintenance-secret` (the same keys and values), and rename it
  later.
- `allowedNamespaces`: an explicit list of the backed-up namespaces, or a
  `backups.vaderrp.com/kopiur: "true"` label selector;
- `credentialProjection.allowed: true`;
- `scheduleDefaults`: `timezone: Europe/Helsinki`, `jitter: 10m`;
- `concurrency.maxConcurrentJobs`: start at 8;
- `moverDefaults.cache`: `mode: Ephemeral`, `capacity: 8Gi`,
  `storageClassName: local-path`;
- `catalog.retain`: `perIdentity: 60`, `maxAgeDays: 400`. Set `adoption` to
  `Ignore` while migrating and to `Adopt` afterwards (see Phase 2).
- `maintenance.enabled: false` until Phase 2's handover;
- `deletionProtection.threshold`: keep the default of 10.

### Per-app component

`kubernetes/components/kopiur/` takes the same `postBuild` variables, so each
`ks.yaml` only changes its component path:

- **`pvc.yaml`**: the same claim **without** `dataSourceRef`, labelled
  `kustomize.toolkit.fluxcd.io/ssa: IfNotPresent`. Existing bound claims keep
  their immutable `dataSourceRef` to the old ReplicationDestination
  untouched, and new claims come up empty for an explicit restore.
- **`snapshotpolicy.yaml`**, named `${APP}`:
  - `repository: { kind: ClusterRepository, name: volsync }`;
  - `sources: [{ pvc: { name: ${VOLSYNC_CLAIM:=${APP}} }, sourcePathOverride: /data }]`;
  - `identity: { username: ${APP}, hostname: <namespace> }`. The namespace is
    not a `postBuild` variable today, so either add `APP_NAMESPACE` or rely on
    the default hostname, which is the namespace. Decide this in the plan.
  - `copyMethod: Direct`;
  - `mover.securityContext` and `podSecurityContext` from
    `VOLSYNC_PUID`/`PGID`;
  - `credentialProjection.enabled: true`;
  - `retention`: `keepLatest: 10`, `keepHourly: 24`, `keepDaily: 7`,
    `keepWeekly: 4`, `keepMonthly: 6`.
- **`snapshotschedule.yaml`**: `policyRef: ${APP}`, `cron: "0 * * * *"`,
  `concurrencyPolicy: Forbid`, `failedJobsHistoryLimit: 3`.
- **No per-app Secret.**

### Drupal chart

A new drupal chart version replaces `templates/volsync.yaml` with the same
pair of resources, one per volume:

- `identity.username: <release>-files` (and `-private`) with
  `sourcePathOverride: /data`;
- **every retention tier spelled out** from the recorded kopia policy;
- the 8Gi cache as an ephemeral `local-path` volume;
- `seed-volumes.sh` rewritten around `Restore` (`target.pvcRef` into the claim
  it pre-creates on the chosen node; `inheritSecurityContextFrom: { snapshot: {} }`
  or UID 82), pausing with `schedule.suspend`.

The site ExternalSecrets for VolSync can go once projection is in use.

### `just kube` recipes

| Recipe                          | What it does                                                                                                                                                                              |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `snapshot`                      | For every SnapshotPolicy: `kubectl kopiur snapshot now --policy <p> -n <ns>`.                                                                                                             |
| `backups <suspend\|resume>`     | Suspends or resumes the Flux Kustomization that owns the `ClusterRepository`, then patches `spec.suspend`.                                                                               |
| `restore ns app [offset]`       | Suspends the HelmRelease, scales the app down, applies a `Restore` (`fromPolicy: ${app}`, `offset`, `target.pvcRef`, `snapshot: {}` inherit), waits for it to succeed, then resumes.     |

## Migration phases

### Phase 0: prerequisites (once the native S3 cutover is verified)

- The native S3 cutover is finished and verified: VolSync on the new keys has
  been green for a few hourly runs, and one `KopiaMaintenance` run has
  succeeded. No longer soak is needed before starting.
- Run `kopia policy show` for every identity and save the output in the plan.
- Run `kopia repository status`: format version 2.
- Confirm the latest GDrive copy of bucket `volsync` is fresh. It is the only
  rollback for an accidental mass deletion.
- Decide:
  - the `allowedNamespaces` form (list or label);
  - what to do about the UID 0 apps;
  - whether `APP_NAMESPACE` becomes a `postBuild` variable.

### Phase 1: install, with nothing writing

- Deploy the operator and the `ClusterRepository` `volsync` with
  `maintenance.enabled: false` and `adoption: Ignore`.
- Check that:
  - it reaches `Ready`;
  - `kubectl kopiur doctor` is clean;
  - discovered `Snapshot` rows show up in each app namespace (coverage
    `Capped`);
  - the format version is unchanged;
  - VolSync carries on undisturbed.
- Rollback: delete the kopiur Kustomization. Discovered rows are
  `deletionPolicy: Retain`, so this deletes no data.

### Phase 2: pilot `media/prowlarr`

prowlarr is a small SQLite configuration that is easy to rebuild, runs as
UID 568 and has history from 2026-07-31.

1. Switch `media/prowlarr/ks.yaml` from `volsync-kopia` to `kopiur`. Flux
   prunes the ReplicationSource, the ReplicationDestination and the per-app
   Secret, keeps the claim, and creates the policy and the schedule.
2. **Gate 1, continuity.** The policy's `status.resolved.identity` reads
   `prowlarr@media:/data`. `kubectl kopiur snapshot now --policy prowlarr --wait`
   succeeds. `kopia snapshot list prowlarr@media:/data` shows the new snapshot
   in the same series. The mover ran as 568 on prowlarr's node. The run time
   with an ephemeral cache is acceptable. This is also the Kopia 0.23.1
   native S3 check.
3. **Gate 2, restores.**
   - A `Restore` with `target.pvc` (a scratch claim) matches the live data,
     checked by file counts and hashes.
   - A `just kube restore media prowlarr 1` into the real claim brings
     prowlarr back.
   - A populator `Restore` on a scratch `local-path` claim settles gap 3.
   - A scratch policy on an empty claim settles gap 9.
4. **Gate 3, alerts.** A scratch policy with a deliberately wrong UID fires
   `KopiurLastBackupFailed` and `KopiurBackupConsecutiveFailures`. The
   dashboard shows the pilot.
5. **Gate 4, retention.** Switch prowlarr to `adoption: Adopt`. Check that the
   adopted rows plus the pruned set equal what the recorded kopia policy would
   keep. Check that `kopiur_snapshot_deletions_held` stays 0.
6. **Maintenance handover.**
   - Remove the `volsync-maintenance` Kustomization, which deletes
     `KopiaMaintenance` `daily` and its injection policy.
   - Set `maintenance.enabled: true` on the `ClusterRepository`.
   - The owner moves from `maintenance@volsync` to
     `kopiur@kopiur-clusterrepository-volsync`. On a single-cluster repository
     kopiur re-stamps the old owner itself; if it yields, use
     `takeoverPolicy: Force` once and then set it back to `Never`.
   - Check `kopia maintenance info` and `kopiur_maintenance_last_reclaimed_bytes`
     after the first full run.
   - VolSync movers writing to the repository meanwhile are a normal
     multi-writer kopia setup.
7. Soak for 3 days.

### Phase 3: the other 28 component apps

- Move them in batches by namespace (`observability`, `tools`, `default`,
  `mail`, `matrix`, `media`). Before each batch, record the identities and the
  kopia policy, and check that `adoption` is set as planned.
- For the root movers, add the namespace annotation in Git, or move the apps
  to non-root.
- Watch etcd and mover concurrency.

### Phase 4: Drupal sites (operinko-labs/charts, pull request)

- Ship the new chart version with the full retention and the rewritten
  `seed-volumes.sh`.
- Roll it out one site at a time, starting with leo-cal.
- Each site's OCIRepository tracks `semver >=`, so pin the sites first and
  move them deliberately.

### Phase 5: decommission

Remove from homeops:

- the `volsync` Kustomization, which deletes the HelmRelease and its CRDs;
  ReplicationSources and ReplicationDestinations must already be gone;
- the policies under `app/` and `maintenance/`, the PrometheusRule and the
  dashboard;
- the dead `volsync-cronjob.yaml` and `volsync-cache-cleanup.yaml`;
- `kubernetes/components/volsync-kopia/`;
- `.taskfiles/volsync/`, `scripts/add-volsync-component.ps1`, the old `just`
  recipes, and the VolSync mentions in `AGENTS.md`.

Also:

- Delete leftover `volsync-src-*-cache` claims.
- Keep the Secret the repository references.
- Rename `VOLSYNC_*` variables only in a separate, later change.

## Rollback

Every phase keeps the data in the same repository under the same identities,
so rolling back only changes which operator writes the next snapshot.

- **One app.** Steps 1–2 prevent data loss, and step 3 brings VolSync back.
  1. Annotate the app's kopiur `Snapshot` CRs with
     `kopiur.home-operations.com/skip-snapshot-cleanup: "true"`. Produced rows
     default to `deletionPolicy: Delete`.
  2. Set `onScheduleDelete: Retain` (the default) and leave it unchanged.
  3. Switch the app's `ks.yaml` back to `volsync-kopia`. Flux recreates the
     ReplicationSource, which continues the same `<app>@<ns>:/data` series.
  4. After the first VolSync run, confirm with `kopia policy show` that the
     fork re-applied its retention to that identity. kopiur had set it to
     infinite. If the fork did not, set the policy by hand.
- **Maintenance.** Delete or disable the managed `Maintenance`, restore the
  `volsync-maintenance` Kustomization, and set the owner back with
  `kopia maintenance set --owner maintenance@volsync`.
- **Everything.**
  1. Do the per-app rollback for every app.
  2. Set the `ClusterRepository` to `suspend: true`, then remove kopiur. The
     default `onNamespaceDelete: Orphan`, discovered rows' forced `Retain`, and
     the skip annotation together mean no kopia data is deleted.
  3. The last resort for an accidental mass deletion is the GDrive copy of
     bucket `volsync`.

## Found along the way (pre-existing, independent of this migration)

1. **`just kube snapshot` stops all scheduled backups.** It patches every
   ReplicationSource with `trigger.manual: "$(date +%s)"`. Inside single quotes
   that is a literal string, and the same literal every time, so the second
   run triggers nothing. Setting `trigger.manual` also disables the hourly
   `schedule` until the field is removed again. Running it once silently stops
   all 39 hourly backups. Fix the recipe, or don't use it, until kopiur
   replaces it.
2. **Four sources back up nothing:** audiobookshelf, configarr, headlamp and
   spotarr. Their claims are empty, so the fork skips the backup, reports
   success, and they have no snapshots at all.
   - audiobookshelf and configarr have no pod mounting the claim right now.
   - spotarr mounts it at `/data`, and headlamp at `/build/plugins`.

   Either these apps keep their state somewhere else, or their claims were
   populated empty. Check each one.
3. **An orphaned identity.** `torn-stats-tracker@default:/data` has 31
   snapshots and no source. Nothing prunes it. Under kopiur it shows up as
   discovered rows in `default`. Decide whether to keep it or delete it with
   `kopia snapshot delete`.
4. **Dead and vestigial config.** `volsync-cronjob.yaml` and
   `volsync-cache-cleanup.yaml` are not in the kustomization. The
   `volsync-mover-nfs` policy still mounts the old NFS repository path into
   every mover. The unused `VOLSYNC_SNAPSHOTCLASS: csi-rbd-snapclass` is set in
   two `ks.yaml` files. The `volsync-mover-jitter` policy sets a `namespace`
   on a cluster-scoped object.

## References

- kopiur docs: <https://kopiur.home-operations.com/>. The pages used here
  were: Migrating from VolSync, Repositories, Backups, Restores, Copy methods,
  Maintenance, Movers, Security context, GitOps, Observability and Repository
  health.
- kopiur ADR-0003 (design), ADR-0006 (mass-deletion protection) and ADR-0007
  (repository circuit breaker).
- Native S3 test results and the cutover plan:
  `docs/superpowers/plans/2026-12-03-versity-to-truenas-native-s3.md`.
- Drupal on meanie: `docs/superpowers/specs/2026-12-01-drupal-sites-to-meanie-design.md`.
