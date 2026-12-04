# VolSync to kopiur migration: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the VolSync fork (`ghcr.io/perfectra1n/volsync:v0.17.11`) with kopiur for every PVC backup in the cluster. Keep the existing Kopia repository in bucket `volsync` and every snapshot series in it.

**Architecture:**
- kopiur 0.11.3 runs in `storage`, with one `ClusterRepository` `volsync` that adopts the existing repository in place.
- A new `kubernetes/components/kopiur` component replaces `kubernetes/components/volsync-kopia`. It takes the same `postBuild` variables, so each app switches by changing its component path.
- The Drupal sites switch through a new operinko-labs/charts `drupal` chart version.
- VolSync keeps running for every app that hasn't moved yet. The two operators write to the same repository under different identities, which is ordinary multi-writer kopia.

**Tech stack:**
- Flux (Kustomization, HelmRelease, OCIRepository) and Kustomize components with `postBuild` substitution.
- The kopiur Helm chart, its CRDs (`kopiur.home-operations.com/v1alpha1`) and the `kubectl kopiur` plugin.
- SOPS (age), `just`, and kopia in the `storage/kopia` pod.

**Spec:** `docs/superpowers/specs/2026-12-04-kopiur-migration-design.md`

## Global Constraints

- **Versions:**
  - kopiur chart and app `0.11.3`, from `oci://ghcr.io/home-operations/charts/kopiur`.
  - CRD API `kopiur.home-operations.com/v1alpha1`.
  - `kubectl-kopiur` `0.11.3`.
- **Repository:**
  - backend S3, bucket `volsync`, endpoint `s3.vaderrp.com:9000`, TLS on, no prefix;
  - credential keys `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `KOPIA_PASSWORD`;
  - kopia format version 2, which no step may change.
  - Declare nothing under `ClusterRepository.spec.parameters`, and never set `objectLock`.
- **Identities:** every policy must resolve to the fork's identity, `<APP>@<namespace>:/data`:
  - the policy is named `${APP}`;
  - `spec.identity.username: ${APP}`;
  - the hostname is left at its default, which is the namespace;
  - `sources[0].sourcePathOverride: /data`.
- **Component retention:** `keepLatest: 10`, `keepHourly: 24`, `keepDaily: 7`, `keepWeekly: 4`, `keepMonthly: 6`, and no `keepAnnual`.
- **Drupal retention:** every tier is spelled out from the values recorded in Task 1. Never leave a tier unset, because an unset tier means 0 in kopiur.
- **Schedule:**
  - each app: cron `0 * * * *`, `concurrencyPolicy: Forbid`, `failedJobsHistoryLimit: 3`;
  - repository defaults: `timezone: Europe/Helsinki`, `jitter: 10m`.
- **Copy method:** `Direct`, with `sources[].readOnly` left at its default of `true`.
- **Mover cache:** `mode: Ephemeral`, `capacity: 8Gi`, `storageClassName: local-path`.
- **Ordering:**
  - Adoption starts as `Ignore` and changes to `Adopt` only after Task 10 passes.
  - Managed maintenance stays off until the fork's `KopiaMaintenance` is gone (Task 11).
- **Rollout pacing:** don't start Phase 3 until the pilot gates (Tasks 6 to 11) have passed and the pilot has soaked for 3 days.
- **Git:**
  - Commit homeops changes straight to `main` and push to the Forgejo `origin`.
  - operinko-labs/charts changes go through a Forgejo pull request.
  - Use Conventional Commits with lowercase descriptions, and no AI attribution.
- **Renovate:** never add kopiur to `.renovate/autoMerge.json5`. Every minor bump means reading kopiur's upgrade doc first.
- **Repo conventions** (from `AGENTS.md`):
  - HelmRelease `interval: 30m`, `maxHistory: 2`, install and upgrade `retries: 3`, and `chartRef` to an OCIRepository.
  - `ks.yaml` with `interval: 30m`, `retryInterval: 1m`, `prune: true` and `commonMetadata` `app.kubernetes.io/name`.
  - Every YAML file starts with `---` and has a schema comment.

## Review Focus

1. **A claim re-applied with a different `dataSourceRef`.** That field is immutable. Every existing claim must survive the component switch untouched, and nothing may recreate it empty. Task 5 pins this with `kustomize.toolkit.fluxcd.io/ssa: IfNotPresent`, and Task 6 asserts that the claim's UID doesn't change.
2. **A policy resolving to a different identity.** That starts a new series and silently strands the old history as discovered rows. Tasks 6, 13 and 15 assert `status.resolved.identity` before the first kopiur snapshot of each app.
3. **Adoption pruning history that kopia's own policy would keep.** This matters most for Drupal's hourly-and-daily-only chart. Task 10 compares the adopted set with the retention tags recorded beforehand. Tasks 13 and 15 repeat that comparison for every batch and site.
4. **A webhook outage blocking Flux.** The webhook fails closed for kopiur kinds, so with one replica a node drain blocks every kopiur apply. Task 3 sets 2 replicas with a PDB and asserts that both are Ready on different nodes.
5. **Two maintenance owners fighting.** A `KopiaMaintenance` left running would fight kopiur for the owner lease. Task 11 removes it before enabling managed maintenance, and asserts a single owner afterwards.

---

## File structure

| Path                                                       | Responsibility                                                                      | Task  |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------- | ----- |
| `docs/superpowers/plans/2026-12-04-kopiur-migration-records.md` | Pre-flight records: identities, retention tags, kopia policies, format, GDrive age | 1     |
| `.mise.toml`                                               | `kubectl-kopiur` CLI pin                                                            | 2     |
| `kubernetes/apps/storage/kopiur/ks.yaml`                   | Flux Kustomizations `kopiur` (operator) and `kopiur-repository`                     | 3, 4  |
| `kubernetes/apps/storage/kopiur/app/{kustomization,ocirepository,helmrelease}.yaml` | Operator chart, monitoring, webhook HA                       | 3     |
| `kubernetes/apps/storage/kopiur/repository/{kustomization,clusterrepository,secret.sops.yaml}` | `ClusterRepository` `volsync` and its credential Secret | 4, 11 |
| `kubernetes/apps/storage/kustomization.yaml`               | Lists `./kopiur/ks.yaml`                                                            | 3     |
| `kubernetes/components/kopiur/{kustomization,pvc,snapshotpolicy,snapshotschedule}.yaml` | Per-app backup component                                   | 5     |
| `kubernetes/apps/<ns>/<app>/ks.yaml` (25 files)            | Component path, `dependsOn`, adoption override                                      | 6, 13 |
| `kubernetes/mod.just`                                      | `snapshot`, `restore`, `backups` recipes                                            | 8, 16 |
| `kubernetes/apps/{default,tools}/namespace.yaml`           | `privileged-movers` annotation for the UID 0 movers                                 | 13    |
| `kubernetes/apps/storage/volsync/**`, `kubernetes/components/volsync-kopia/**`, `kubernetes/templates/replicationdestination*.yaml.j2`, `scripts/add-volsync-component.ps1` | Removed | 16 |
| operinko-labs/charts `drupal/templates/kopiur.yaml`, `drupal/values.yaml`, `drupal/scripts/seed-volumes.sh`, `drupal/README.md`, `drupal/Chart.yaml` | Drupal chart switch | 14 |
| `kubernetes/apps/<site>/<site>/app/{ocirepository,helmrelease,kustomization}.yaml`, `externalsecret-volsync.yaml` | Per-site rollout | 15 |

## Commands used throughout

- **WSL wrapper.** `kubectl kopiur`, `just`, `sops`, `flux build` and `kustomize` run in WSL:

  ```sh
  wsl.exe -d Ubuntu --exec bash -lc 'cd /mnt/c/Users/ollie/homeops && <cmd>'
  ```

  `mise` puts the tools on `PATH`.
- **kopia.** Kopia commands run in the Kopia UI pod:

  ```sh
  kubectl -n storage exec deploy/kopia -- kopia <args>
  ```

  Ignore the "too many index blobs" warning: it is structural, and maintenance is healthy.
- **Offline render of an app.** This applies `postBuild` substitution:

  ```sh
  flux build kustomization <app> -n <ns> --path ./kubernetes/apps/<ns>/<app>/app --kustomization-file ./kubernetes/apps/<ns>/<app>/ks.yaml --dry-run
  ```

- **Lint before every commit:**

  ```sh
  yamllint .
  kubeconform -strict -ignore-missing-schemas -ignore-filename-pattern '\.sops\.yaml$' -summary <changed dirs>
  ```

---

## Phase 0: prerequisites

### Task 1: pre-flight records and the S3 cutover gate

**Files:**
- Create: `docs/superpowers/plans/2026-12-04-kopiur-migration-records.md`

**Interfaces:**
- Produces:
  - Per identity: the snapshot IDs that carry a retention tag (the `(latest-1,hourly-3,...)` suffix in `kopia snapshot list`) and those that carry none.
  - The output of `kopia policy show <identity>`, with its effective retention.
  - The Drupal effective retention, which Task 14 writes into the chart.
  - Tasks 6, 10, 13 and 15 compare against these.

- [ ] **Step 1: Check the S3 cutover gate.**
  - Run `kubectl get replicationsources -A -o jsonpath='{range .items[*]}{.metadata.namespace}/{.metadata.name} {.status.lastSyncTime} {.status.latestMoverStatus.result}{"\n"}{end}'`.
    Expected: 35 rows, all `Successful`, every `lastSyncTime` within the last 2 hours.
  - Run `kubectl -n storage get jobs | grep kopia-maint`.
    Expected: at least one `Complete` run since the cutover.
  - Both held on 2026-12-04. Re-check on the day you start.
- [ ] **Step 2: Check the repository format.**
  - Run `kopia repository status`.
  - Expected: `Format version: 2`, epoch manager enabled.
  - Record the epoch number.
- [ ] **Step 3: Check that the offsite copy is fresh.**
  - Run `kubectl -n storage get cronjob,jobs | grep minio-gdrive-sync`.
  - Expected: the last job `Complete` within 24 hours.
  - Record its completion time. This copy is the only rollback for a mass deletion.
- [ ] **Step 4: Record every identity and its retention tags.**
  - Run `kopia snapshot list --all`.
  - In the records file, write one section per identity: the snapshot count, the IDs with a retention tag, and the IDs without one.
  - Expected: 35 identities, `<rs>@<ns>:/data`. torn-stats-tracker is already deleted.
- [ ] **Step 5: Record the kopia policies.**
  - Run `kopia policy show <identity>` for each of the 10 Drupal identities (`<release>-files@<ns>:/data`, `<release>-private@<ns>:/data`) and for `prowlarr@media:/data`.
  - Record the effective `Keep latest/hourly/daily/weekly/monthly/annual` values and where each came from (`(defined for this target)` or `(inherited from (global))`).
- [ ] **Step 6: Record the decisions.** This plan has already made them:
  - `allowedNamespaces` is an explicit list.
  - The UID 0 apps (gramps-web, lubelogger) stay root, with `privilegedMode: true` and the namespace annotation.
  - No `APP_NAMESPACE` variable: the hostname defaults to the namespace.
- [ ] **Step 7: Commit.**

  ```sh
  git add docs/superpowers/plans/2026-12-04-kopiur-migration-records.md
  git commit -m "docs(kopiur): record identities, retention and repository state before the migration"
  git push origin HEAD:main
  ```

---

## Phase 1: install, with nothing writing

### Task 2: `kubectl kopiur` through mise

**Files:**
- Modify: `.mise.toml` (the tool list, in alphabetical order with the other `github:` and `aqua:` entries)

**Interfaces:**
- Produces: `kubectl kopiur` on `PATH` in WSL. Linux only: the release has no Windows asset.

- [ ] **Step 1: Pin the CLI.** Add `"github:home-operations/kopiur" = "0.11.3"`.
- [ ] **Step 2: Verify it.**
  - Run `mise install && kubectl kopiur version` (in WSL).
  - Expected: a client version of `0.11.3`.
- [ ] **Step 3: Commit.** Commit `.mise.toml` with the message `build(mise): add the kubectl-kopiur plugin`.

### Task 3: kopiur operator

**Files:**
- Create: `kubernetes/apps/storage/kopiur/ks.yaml`, with only the `kopiur` Kustomization for now
- Create: `kubernetes/apps/storage/kopiur/app/kustomization.yaml`, `ocirepository.yaml` and `helmrelease.yaml`
- Modify: `kubernetes/apps/storage/kustomization.yaml`, to add `./kopiur/ks.yaml` after `./volsync/ks.yaml`

**Interfaces:**
- Produces:
  - The Flux Kustomization `kopiur` in namespace `storage`, with `wait: true`.
  - The 9 kopiur CRDs.
  - The webhook Service.
  - The ServiceMonitor, the PrometheusRule (13 `Kopiur*` alerts) and a GrafanaDashboard.

- [ ] **Step 1: Write the OCIRepository.**
  - `ocirepository.yaml`: url `oci://ghcr.io/home-operations/charts/kopiur`, `ref.tag: 0.11.3`.
  - Use `layerSelector` `{ mediaType: application/vnd.cncf.helm.chart.content.v1.tar+gzip, operation: copy }`, the same as `volsync/app/ocirepository.yaml`.
- [ ] **Step 2: Write the HelmRelease.** Follow the repo conventions, plus `install.crds: CreateReplace` and `upgrade.crds: CreateReplace`. The chart ships its CRDs in `crds/`, and Flux skips them on upgrade by default. Values:

  ```yaml
  maxConcurrentJobs: 10 # cluster-wide backstop under the repository's own cap of 8
  resources: { requests: { cpu: 50m, memory: 128Mi }, limits: { memory: 512Mi } }
  features:
    credentialProjection: { enabled: true }
  monitoring:
    serviceMonitor: { enabled: true }
    prometheusRule: { enabled: true, backupStaleAfterSeconds: 10800 }
    dashboards:
      enabled: true
      grafanaOperator:
        enabled: true
        matchLabels: { grafana.internal/instance: grafana }
  webhook:
    replicaCount: 2
    podDisruptionBudget: { enabled: true, minAvailable: 1 }
    topologySpreadConstraints:
      - { maxSkew: 1, topologyKey: kubernetes.io/hostname, whenUnsatisfiable: DoNotSchedule, labelSelector: { matchLabels: { app.kubernetes.io/component: webhook } } }
    resources: { requests: { cpu: 25m, memory: 64Mi }, limits: { memory: 256Mi } }
  ```

  Take the webhook pod's label key from `helm template` (Step 4). If the component label differs, use the one the chart renders.
- [ ] **Step 3: Write the Flux Kustomization.**
  - `ks.yaml`: Kustomization `kopiur`, `targetNamespace: storage`, path `./kubernetes/apps/storage/kopiur/app`.
  - Set `wait: true` and `timeout: 10m`.
  - Add `dependsOn` on `kube-prometheus-stack` in `observability`, for the ServiceMonitor and PrometheusRule CRDs.
- [ ] **Step 4: Render and lint.**
  - Run `helm template kopiur oci://ghcr.io/home-operations/charts/kopiur --version 0.11.3 -n storage -f <values> | grep -E '^kind:' | sort | uniq -c`.
    Expected: 2 webhook pods, PodDisruptionBudgets, ServiceMonitors, a PrometheusRule, a GrafanaDashboard, and no `kopiur-ui` objects.
  - Then run yamllint and kubeconform on `kubernetes/apps/storage/kopiur`.
- [ ] **Step 5: Commit and reconcile.**
  - Commit with the message `feat(kopiur): install the kopiur operator`, then push.
  - Run `flux reconcile ks kopiur -n storage --with-source`.
- [ ] **Step 6: Verify the operator.**
  - Run `kubectl get crd | grep kopiur.home-operations.com | wc -l`. Expected: `9`.
  - Run `kubectl -n storage get pods -l app.kubernetes.io/instance=kopiur -o wide`. Expected: the controller is Ready, and the 2 webhook pods are Ready on **different** nodes.
  - Run `kubectl -n storage get pdb`. Expected: a webhook PDB with `ALLOWED DISRUPTIONS 1`.
  - In Prometheus, `up{job=~".*kopiur.*"}` returns 1 for every target, and the `kopiur` rule group is loaded.
  - The Grafana dashboard "kopiur" exists.
  - VolSync is untouched: 35 ReplicationSources, all `Successful` on the next hourly run.

### Task 4: `ClusterRepository` `volsync`, with nothing writing

**Files:**
- Modify: `kubernetes/apps/storage/kopiur/ks.yaml`, to add the Kustomization `kopiur-repository` (`dependsOn: kopiur`, `wait: true`, `decryption.provider: sops`, path `./kubernetes/apps/storage/kopiur/repository`)
- Create: `kubernetes/apps/storage/kopiur/repository/kustomization.yaml`, `clusterrepository.yaml` and `secret.sops.yaml`

**Interfaces:**
- Produces:
  - `ClusterRepository/volsync`. Policies refer to it as `repository: { kind: ClusterRepository, name: volsync }`.
  - `Secret/kopiur-volsync-credentials` in `storage`.
  - App Kustomizations `dependsOn` `{ name: kopiur-repository, namespace: storage }`.

- [ ] **Step 1: Create the credential Secret.**
  - Copy `kubernetes/apps/storage/volsync/maintenance/secret.sops.yaml` to the new path.
  - Rename the Secret to `kopiur-volsync-credentials`.
  - Keep only `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `KOPIA_PASSWORD`.
  - Re-encrypt with `sops --encrypt --in-place` under the repo's `.sops.yaml` rules.
  - Why a copy: the spec referenced `volsync-maintenance-secret` directly, but Task 11 deletes that secret together with its Kustomization. This copy outlives it.
  - Verify with `sops -d <file> | yq '.stringData | keys'`. Expected: exactly those 3 keys, with values identical to the source.
- [ ] **Step 2: Write `clusterrepository.yaml`.**

  ```yaml
  spec:
    backend:
      s3:
        bucket: volsync
        endpoint: s3.vaderrp.com:9000
        auth: { secretRef: { name: kopiur-volsync-credentials, namespace: storage } }
    encryption:
      passwordSecretRef: { name: kopiur-volsync-credentials, namespace: storage, key: KOPIA_PASSWORD }
    allowedNamespaces:
      list: [default, mail, matrix, media, observability, tools, kyronautopalvelu, leo-cal, medikabalans, ruoka, ruskonkesateatteri]
    credentialProjection: { allowed: true }
    scheduleDefaults: { timezone: Europe/Helsinki, jitter: 10m }
    concurrency: { maxConcurrentJobs: 8 }
    moverDefaults:
      cache: { mode: Ephemeral, capacity: 8Gi, storageClassName: local-path }
    catalog:
      adoption: Ignore
      retain: { perIdentity: 60, maxAgeDays: 400 }
    maintenance: { enabled: false }
    health: { indexBlobWarnThreshold: 10000 } # 5,617 index blobs today, structural; still catches runaway growth
  ```

  - No `create` block, so an absent repository fails instead of being created.
  - No `parameters`.
  - `deletionProtection` stays at its default threshold of 10.
- [ ] **Step 3: Validate.** After the CRDs from Task 3 exist, run `flux build kustomization kopiur-repository -n storage ... --dry-run | kubectl apply --dry-run=server -f -`. Expected: `clusterrepository.kopiur.home-operations.com/volsync created (server dry run)`, with no webhook denial.
- [ ] **Step 4: Commit and reconcile.** Commit with the message `feat(kopiur): adopt the volsync kopia repository with nothing writing`, push, then run `flux reconcile ks kopiur-repository -n storage --with-source`.
- [ ] **Step 5: Verify the repository.**
  - Run `kubectl wait --for=condition=Ready clusterrepository/volsync --timeout=10m`. Expected: condition met.
  - Run `kubectl get clusterrepository volsync -o jsonpath='{.status.conditions}'`. Expected: `Connected=True`, and `MaintenanceOwned` not `True`.
  - Run `kubectl kopiur doctor -n media`. Expected: `ok    repositories ready`, and no FAIL lines.
  - Run `kubectl kopiur snapshots list --origin discovered -n media`. Expected: rows for the media identities. Their counts match the Task 1 records, up to `perIdentity: 60`.
  - `kubectl get clusterrepository volsync -o jsonpath='{.status.catalog.coverage}'` reads `Capped` or `Complete`.
  - `kopia repository status` still reports `Format version: 2` and the same epoch or later.
  - On the next hour, VolSync shows 35 `Successful`.

**Rollback:** delete `kubernetes/apps/storage/kopiur` from `storage/kustomization.yaml` and push. Discovered rows are forced to `Retain`, so nothing in the bucket is deleted.

---

## Phase 2: pilot `media/prowlarr`

### Task 5: the `kopiur` component

**Files:**
- Create: `kubernetes/components/kopiur/kustomization.yaml` (`kind: Component`, resources `pvc.yaml`, `snapshotpolicy.yaml`, `snapshotschedule.yaml`)
- Create: `kubernetes/components/kopiur/pvc.yaml`, `snapshotpolicy.yaml` and `snapshotschedule.yaml`

**Interfaces:**
- Consumes these `postBuild` variables, with the same defaults as `volsync-kopia`:
  - `APP`;
  - `VOLSYNC_CAPACITY:=5Gi`, `VOLSYNC_STORAGECLASS:=local-path` and `VOLSYNC_ACCESSMODES:=ReadWriteOnce`;
  - `VOLSYNC_PUID:=1000` and `VOLSYNC_PGID:=1000`.
- New variables:
  - `KOPIUR_ADOPTION:=Ignore`;
  - `KOPIUR_PRIVILEGED_MOVER:=false`.
- Ignores `VOLSYNC_COPYMETHOD` (always `Direct`), `VOLSYNC_SNAP_ACCESSMODES` and `VOLSYNC_SNAPSHOTCLASS`. They are dropped in Phase 5.
- Produces:
  - `SnapshotPolicy/${APP}`, `SnapshotSchedule/${APP}` and `PersistentVolumeClaim/${APP}` in the app namespace.
  - The claim name stays `${APP}`, exactly as `volsync-kopia`'s `sourcePVC` used it.

- [ ] **Step 1: Write `pvc.yaml`.**
  - Copy `volsync-kopia/pvc.yaml` **without** `dataSourceRef`.
  - Add the label `kustomize.toolkit.fluxcd.io/ssa: IfNotPresent`. Flux then never patches an existing claim, whose `dataSourceRef` is immutable, and creates an empty claim only when none exists.
- [ ] **Step 2: Write `snapshotpolicy.yaml`.**

  ```yaml
  spec:
    repository: { kind: ClusterRepository, name: volsync }
    sources:
      - pvc: { name: "${APP}" }
        sourcePathOverride: /data
    identity: { username: "${APP}" }
    copyMethod: Direct
    adoption: ${KOPIUR_ADOPTION:=Ignore}
    credentialProjection: { enabled: true }
    mover:
      privilegedMode: ${KOPIUR_PRIVILEGED_MOVER:=false}
      securityContext: { runAsUser: ${VOLSYNC_PUID:=1000}, runAsGroup: ${VOLSYNC_PGID:=1000} }
      podSecurityContext: { runAsUser: ${VOLSYNC_PUID:=1000}, runAsGroup: ${VOLSYNC_PGID:=1000}, fsGroup: ${VOLSYNC_PGID:=1000} }
    retention: { keepLatest: 10, keepHourly: 24, keepDaily: 7, keepWeekly: 4, keepMonthly: 6 }
  ```

- [ ] **Step 3: Write `snapshotschedule.yaml`.** It sets `policyRef: { name: "${APP}" }` and `schedule: { cron: "0 * * * *", concurrencyPolicy: Forbid }`, plus `failedJobsHistoryLimit: 3`.
- [ ] **Step 4: Render it the way prowlarr will use it.**
  - Point a scratch copy of `media/prowlarr/ks.yaml` at the new component, and run `flux build kustomization ... --dry-run` on it.
  - Expected:
    - a claim with no `dataSourceRef` and the `IfNotPresent` label;
    - a policy with `runAsUser: 568` and `adoption: Ignore`;
    - `privilegedMode: false`, a boolean rather than a string;
    - a schedule;
    - no ReplicationSource and no Secret.
  - Pipe the output to `kubectl apply --dry-run=server -f -`. Expected: every object `(server dry run)`, with no webhook denial.
- [ ] **Step 5: Cross-check against the migration tool.**
  - Run `kubectl get replicationsource prowlarr -n media -o yaml | kubectl kopiur migrate volsync -f - --repository volsync --repository-kind ClusterRepository`.
  - Expected: the accounting lists every field as mapped or ignored, with nothing UNMAPPABLE, and the pinned identity line reads `prowlarr@media:/data`.
  - Diff its `SnapshotPolicy` against Step 4's render. Any field the tool sets that the component lacks, apart from repository wiring, is a finding to resolve before Task 6.
- [ ] **Step 6: Commit the component.** Use the message `feat(kopiur): add the kopiur backup component`. No app uses it yet.

### Task 6: switch prowlarr (gate 1: continuity)

**Files:**
- Modify: `kubernetes/apps/media/prowlarr/ks.yaml`

**Interfaces:**
- Consumes: Task 5's component and Task 4's `kopiur-repository`.
- Produces: the pilot policy `media/prowlarr`, which Tasks 7 to 11 use.

- [ ] **Step 1: Record the before state.**
  - `kubectl -n media get pvc prowlarr -o jsonpath='{.metadata.uid}'`
  - The prowlarr section of the records (Task 1).
  - The VolSync `lastSyncTime`.
- [ ] **Step 2: Edit `ks.yaml`.**
  - Change `../../../../components/volsync-kopia` to `../../../../components/kopiur`.
  - Add `dependsOn: [{ name: kopiur-repository, namespace: storage }]`.
  - Leave the `postBuild` variables as they are.
- [ ] **Step 3: Commit and reconcile.** Commit with the message `feat(prowlarr): back up with kopiur`, push, then run `flux reconcile ks prowlarr -n media --with-source`.
- [ ] **Step 4: Verify that Flux swapped the objects.**
  - `kubectl -n media get replicationsource,replicationdestination prowlarr prowlarr-dst` gives NotFound for both.
  - `kubectl -n media get secret prowlarr-volsync-secret` gives NotFound.
  - The claim's UID equals Step 1's.
  - `kubectl -n media get snapshotpolicy,snapshotschedule prowlarr` shows both Ready.
- [ ] **Step 5: Assert the identity before any snapshot.**
  - Run `kubectl -n media get snapshotpolicy prowlarr -o jsonpath='{.status.resolved.identity}'`.
  - Expected: username `prowlarr`, hostname `media`, path `/data`.
  - If it differs, set `snapshotschedule.spec.schedule.suspend: true` with `kubectl patch` at once, fix the component, and only then continue.
- [ ] **Step 6: Take a manual snapshot.**
  - Run `kubectl kopiur snapshot now --policy prowlarr -n media --wait`. Expected: it succeeds.
  - Time the mover Job, and record it beside VolSync's previous run time. The ephemeral cache means a cold index pull.
- [ ] **Step 7: Check the series and the mover.**
  - `kopia snapshot list prowlarr@media:/data` shows the new snapshot as the newest entry of the same series.
  - The mover pod ran as UID 568 on the same node as prowlarr's pod. Check with `kubectl -n media get pods -o wide` while it runs, or from the Job's pod spec.
  - That run is also the Kopia 0.23.1 native-S3 check. It is enough together with Task 7's restore hash comparison.

### Task 7: gate 2, restores, the populator and empty claims

**Files:** none committed. The scratch manifests live in the scratchpad.

**Interfaces:**
- Consumes: policy `media/prowlarr`.
- Produces: the answers to spec gaps 3 and 9, written into the records file.

- [ ] **Step 1: Restore into a scratch claim.**
  - Apply a `Restore` `prowlarr-verify` in `media`:
    - `source.fromPolicy: { name: prowlarr }`;
    - `target.pvc: { name: prowlarr-verify, capacity: 5Gi, storageClassName: local-path, accessModes: [ReadWriteOnce] }`;
    - `mover.inheritSecurityContextFrom: { snapshot: {} }`;
    - `credentialProjection: { enabled: true }`.
  - Run `kubectl -n media wait --for=condition=Ready restore/prowlarr-verify --timeout=30m`. Expected: condition met.
- [ ] **Step 2: Compare it with the live data.**
  - Mount `prowlarr-verify` in a busybox pod on the same node.
  - Compare `find /data -type f | wc -l` and `find /data -type f -exec sha256sum {} + | sort -k2 | sha256sum` with the same commands in the prowlarr pod, run against the snapshot's moment.
  - Files changed since the snapshot (SQLite WAL) may differ. List any that do; everything else matches.
  - Delete the pod, the Restore and the claim.
- [ ] **Step 3: Test the populator.**
  - Apply a `Restore` with `target.populator: {}` and a scratch claim `prowlarr-populator` with `dataSourceRef` to that Restore, on `local-path`.
  - Start a pod that mounts it.
  - Expected outcomes:
    - Pass: the claim binds with data.
    - Fail: the claim binds empty, as VolSync did on ruoka-admin.
  - Record the result. **Gap 3 rule:** nothing in this plan relies on the populator either way, and Task 5's claim never uses one.
- [ ] **Step 4: Test an empty claim.**
  - Create the scratch claim `empty-probe`, a scratch policy `empty-probe` (same spec as the component, `identity.username: empty-probe`) and run `kubectl kopiur snapshot now --policy empty-probe -n media --wait`.
  - Record whether kopiur snapshots an empty source or fails on it (**gap 9**).
  - Delete the policy and the claim.
  - Delete any `empty-probe@media:/data` snapshot with `kopia snapshot delete --all-snapshots-for-source empty-probe@media:/data --delete`.

### Task 8: `just kube` recipes for kopiur

**Files:**
- Modify: `kubernetes/mod.just`

**Interfaces:**
- Produces:
  - `just kube restore <ns> <app> [offset='0']`;
  - `just kube backups <suspend|resume>`;
  - `just kube snapshot`, which also covers kopiur policies.
- The VolSync recipes `volsync`, `volsync-restore` and the ReplicationSource half of `snapshot` stay until Task 16.

- [ ] **Step 1: Write `restore ns app offset='0'`** as a bash shebang recipe with `set -euo pipefail`. It runs these steps in order:
  1. `flux -n {{ns}} suspend helmrelease {{app}}`.
  2. Scale the deployments with `app.kubernetes.io/instance={{app}}` to 0, and wait for their pods to go.
  3. Apply `Restore/{{app}}-manual-<epoch>` with:
     - `source.fromPolicy: { name: {{app}}, offset: {{offset}} }`;
     - `target.pvcRef: { name: <claim> }`, with the claim read from the policy's `spec.sources[0].pvc.name`;
     - `options.enableFileDeletion: true`, matching VolSync's restore;
     - `mover.inheritSecurityContextFrom: { snapshot: {} }`;
     - `credentialProjection: { enabled: true }`.
  4. `kubectl wait --for=condition=Ready restore/... --timeout=120m`.
  5. Delete the Restore.
  6. Resume the HelmRelease and force a reconcile.

  Use an EXIT trap that resumes the HelmRelease even when the restore fails, so an app is never left suspended.
- [ ] **Step 2: Write `backups state`.** It patches `clusterrepository/volsync` with `spec.suspend: true` or `false`, after suspending or resuming the Flux Kustomization `kopiur-repository` in `storage`, so Flux doesn't revert the patch.
- [ ] **Step 3: Extend `snapshot`.** After the existing VolSync part, loop `kubectl get snapshotpolicies -A` and run `kubectl kopiur snapshot now --policy "$name" -n "$ns"` for each, without `--wait`.
- [ ] **Step 4: Verify the recipes.**
  - `just --show kube::restore` renders.
  - Extract each shebang body and run `shellcheck -s bash` on it. Expected: clean.
- [ ] **Step 5: Restore prowlarr for real.**
  - Run `just kube restore media prowlarr 1`.
  - Expected: the Restore becomes Ready; prowlarr comes back up healthy (its UI loads, and the indexers are listed); the HelmRelease is not suspended afterwards.
  - Then run `just kube snapshot`. Expected: a kopiur Snapshot appears for prowlarr, and every ReplicationSource is still on its hourly schedule (`spec.trigger.manual` empty).
- [ ] **Step 6: Commit.** Use the message `feat(kube): add kopiur restore, backups and snapshot recipes`.

### Task 9: gate 3, alerts and dashboard

**Files:** none committed (scratch policy).

- [ ] **Step 1: Create a failing scratch policy.**
  - Create the scratch claim `alert-probe` holding one root-owned file with mode 600.
  - Create a scratch policy `alert-probe` running as UID 568, with a schedule of `*/5 * * * *`.
- [ ] **Step 2: Wait for the alerts.**
  - Wait for 3 failed runs.
  - Expected in Alertmanager: `KopiurLastBackupFailed` and `KopiurBackupConsecutiveFailures` firing for `media/alert-probe`, and ntfy delivers them as usual.
- [ ] **Step 3: Check the dashboard.** The Grafana "kopiur" dashboard shows prowlarr's last success and alert-probe's failures.
- [ ] **Step 4: Clean up.**
  - Delete the probe's policy, schedule and claim, and any `alert-probe@media:/data` snapshots.
  - Expected: the alerts resolve within 15 minutes.

### Task 10: gate 4, retention and adoption for prowlarr

**Files:**
- Modify: `kubernetes/apps/media/prowlarr/ks.yaml` (`postBuild.substitute.KOPIUR_ADOPTION: Adopt`)

**Interfaces:**
- Consumes: the prowlarr retention-tag records from Task 1.
- Produces: proof that component retention under kopiur keeps the same set as the fork's kopia policy. Task 13 relies on that proof to adopt directly.

- [ ] **Step 1: Re-record the prowlarr list.**
  - Run `kopia snapshot list prowlarr@media:/data` again. kopiur pinned kopia's retention to infinite, so the tags may now be gone; compare against Task 1.
  - Write down the expected kept set: the Task 1 IDs that had a retention tag, plus every snapshot taken since, recomputed under latest 10 / hourly 24 / daily 7 / weekly 4 / monthly 6.
- [ ] **Step 2: Turn on adoption.** Set `KOPIUR_ADOPTION: Adopt`, commit with the message `feat(prowlarr): adopt the existing kopia history into kopiur`, push and reconcile.
- [ ] **Step 3: Verify the adoption.**
  - After the next scheduled run and its prune, `kubectl kopiur snapshots list -n media | grep prowlarr` shows only `Produced` and `Adopted` rows, with no `Discovered` row for prowlarr.
  - Expected: the set of snapshot IDs left in `kopia snapshot list prowlarr@media:/data` equals Step 1's expected set, with no extra deletions.
  - `kopiur_snapshot_deletions_held` is 0 throughout.
- [ ] **Step 4: Stop on any difference.** If an ID outside the expected set was deleted:
  - set `KOPIUR_ADOPTION: Ignore` and stop;
  - the GDrive copy and the Task 1 records are the recovery path;
  - Phase 3 doesn't start.

### Task 11: maintenance handover

**Files:**
- Modify: `kubernetes/apps/storage/volsync/ks.yaml`, to delete the second document, the Kustomization `volsync-maintenance`
- Delete: `kubernetes/apps/storage/volsync/maintenance/` (`kopiamaintenance.yaml`, `kustomization.yaml`, `mutatingadmissionpolicy.yaml`, `secret.sops.yaml`)
- Modify: `kubernetes/apps/storage/kopiur/repository/clusterrepository.yaml` (`maintenance: { enabled: true, namespace: storage, takeoverPolicy: Never }`)

**Interfaces:**
- Produces: a managed `Maintenance` in `storage`, with the default schedule of quick maintenance every 6 hours and full maintenance daily. The maintenance owner becomes `kopiur@kopiur-clusterrepository-volsync`.

- [ ] **Step 1: Wait for a quiet window.** Check `kubectl -n storage get jobs | grep kopia-maint` shows no maintenance Job running.
- [ ] **Step 2: Remove the fork's maintenance.**
  - Remove the `volsync-maintenance` Kustomization and its directory.
  - Commit with the message `refactor(volsync): drop the fork's KopiaMaintenance ahead of kopiur maintenance`, push, and reconcile `cluster-apps` in `flux-system`.
  - Verify these are all NotFound:
    - `kubectl -n storage get kopiamaintenance daily`;
    - `kubectl get mutatingadmissionpolicy kopia-maintenance-s3`;
    - `kubectl -n storage get secret volsync-maintenance-secret`.
  - `kopiur-volsync-credentials` still exists.
- [ ] **Step 3: Enable kopiur maintenance.**
  - Set `maintenance.enabled: true`, commit with the message `feat(kopiur): hand repository maintenance to kopiur`, push and reconcile `kopiur-repository`.
  - Expected: `kubectl -n storage get maintenances` lists one, and its first quick run completes.
- [ ] **Step 4: Verify the owner.**
  - `kopia maintenance info` reports owner `kopiur@kopiur-clusterrepository-volsync`.
  - The ClusterRepository condition `MaintenanceOwned=True`.
  - If it yields with a lease-held condition: set `takeoverPolicy: Force`, commit, wait for `MaintenanceOwned=True`, then set it back to `Never` and commit.
- [ ] **Step 5: Check the first full run.**
  - After it, `kopiur_maintenance_last_reclaimed_bytes` has a value.
  - `kopia maintenance info` shows the last full cycle succeeded.
  - VolSync's 34 sources stay `Successful`. Their movers keep writing as a second kopia writer, which is fine.

### Task 12: soak

- [ ] **Step 1: Soak for 3 days.** The pass conditions are:
  - every hourly prowlarr Snapshot is `Succeeded`;
  - `KopiurBackupStale` never fires;
  - no new Discovered rows for prowlarr;
  - `talos3` etcd alerts no worse than the week before;
  - VolSync's 34 sources still `Successful`;
  - one full maintenance per day `Succeeded`.

  Record the results in the records file and commit it (`docs(kopiur): record the pilot soak`).

---

## Phase 3: the other 24 component apps

### Task 13: migrate the component apps by namespace

**Files:**
- Modify: `kubernetes/components/kopiur/snapshotpolicy.yaml` (`adoption: ${KOPIUR_ADOPTION:=Adopt}`)
- Modify: `kubernetes/apps/media/prowlarr/ks.yaml` (drop the `KOPIUR_ADOPTION` override)
- Modify: one `ks.yaml` per app, as listed in the batches below
- Modify: `kubernetes/apps/default/namespace.yaml` and `kubernetes/apps/tools/namespace.yaml` (annotation `kopiur.home-operations.com/privileged-movers: "true"`)

**Interfaces:**
- Consumes: the component (Task 5), the proof from Task 10, and the records from Task 1.

**Batches** (one commit each, in this order; the app name is `APP`, and the claim is `APP` too):

| Batch | Apps                                                                                                                      | Notes                                                           |
| ----- | ------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1     | observability: gatus, healthchecks, ntfy                                                                                  | gatus has no `dependsOn` volsync; add the kopiur one            |
| 2     | tools: bambuddy, birdnet-go, lubelogger, n8n, paperless, tainer, trilium                                                  | lubelogger: `KOPIUR_PRIVILEGED_MOVER: "true"` (UID 0)           |
| 3     | default: atuin, gramps-web                                                                                                | gramps-web: `KOPIUR_PRIVILEGED_MOVER: "true"` (UID 0)           |
| 4     | mail: stalwart                                                                                                            |                                                                 |
| 5     | matrix: matrix-stack (`APP: synapse`)                                                                                     | policy and identity `synapse@matrix:/data`                      |
| 6     | media: bazarr, maintainerr, radarr, readarr, seerr, sonarr, subsarr, taggarr, tautulli, wizarr                            |                                                                 |

- [ ] **Step 1: Flip the adoption default.** Change the component default to `Adopt` and remove prowlarr's override in the same commit: `refactor(kopiur): adopt existing history by default`. prowlarr's render is unchanged, which `flux build` confirms.
- [ ] **Step 2: Annotate the root-mover namespaces.** Add the annotation to the `default` and `tools` namespaces, and commit with the message `feat(kopiur): allow privileged movers in default and tools`.
- [ ] **Step 3: Switch each batch.** For every `ks.yaml` in the batch:
  - change the component path to `kopiur`;
  - replace `- name: volsync` with `- name: kopiur-repository` (keeping `namespace: storage`), or add it;
  - set `KOPIUR_PRIVILEGED_MOVER` where the table says so.
  - Then run `flux build ... --dry-run` for one app of the batch. Expected: no ReplicationSource, and a policy with the app's UID.
- [ ] **Step 4: Commit and reconcile.** Commit with the message `feat(<namespace>): back up with kopiur`, push, and reconcile each app's Kustomization in its namespace.
- [ ] **Step 5: Verify each app.**
  - The claim UID is unchanged.
  - `status.resolved.identity` equals `<APP>@<ns>:/data`. Check this before the first scheduled run (jitter is up to 10 minutes). On any mismatch, suspend that app's schedule at once.
  - The first scheduled Snapshot `Succeeded`.
  - After its prune, the kept IDs equal the Task 1 tagged set plus new snapshots, by the same comparison as Task 10.
- [ ] **Step 6: Watch the batch.**
  - etcd alerts are unchanged.
  - `kubectl get jobs -A | grep -c kopiur` never exceeds 8 running movers.
  - VolSync's remaining sources still `Successful`.
  - Wait 24 hours before starting the next batch.

---

## Phase 4: Drupal sites

### Task 14: drupal chart switch (operinko-labs/charts pull request)

**Files** (in `D:/Sites/charts`, on a branch from `origin/main`):
- Create: `drupal/templates/kopiur.yaml`, replacing `drupal/templates/volsync.yaml`, which is deleted
- Modify: `drupal/values.yaml`, `drupal/scripts/seed-volumes.sh`, `drupal/README.md` and `drupal/Chart.yaml` (the next minor version)

**Interfaces:**
- Consumes: the Drupal effective retention from Task 1, and the `ClusterRepository` `volsync`.
- Produces: per volume (`files`, and `private` when `volsync.private.enabled`):
  - `SnapshotPolicy/<release>-<volume>`, with `identity.username: <release>-<volume>`, `sourcePathOverride: /data`, `mover` UID/GID 82, `copyMethod: Direct`, `credentialProjection.enabled: true`, `adoption: Adopt`;
  - the hourly `SnapshotSchedule`.
- The `volsync:` values keys stay (`enabled`, `restore`, `private.enabled`, `cache.*`), so site HelmReleases don't change shape. `cache.capacity` and `cache.storageClassName` map to `mover.cache` with `mode: Ephemeral`.

- [ ] **Step 1: Write `templates/kopiur.yaml`.**
  - Set `retention` to **every** tier from the Task 1 record (expected latest 10 / hourly 24 / daily 7 / weekly 4 / monthly 24 / annual 3). Use whatever was recorded, never this guess.
  - Delete `templates/volsync.yaml` and its ReplicationDestination path. `restore: true` is no longer supported: the template fails with `{{ fail "volsync.restore is not supported with kopiur; use scripts/seed-volumes.sh" }}` when it is set.
- [ ] **Step 2: Render the chart.**
  - Run `helm template t ./drupal --set volsync.enabled=true --set volsync.private.enabled=true`.
  - Expected:
    - 2 SnapshotPolicies and 2 SnapshotSchedules;
    - all 6 retention tiers present on both;
    - no `volsync.backube` objects;
    - no Secret reference.
  - Run the chart repo's own lint/CI command. Expected: clean.
- [ ] **Step 3: Rewrite `seed-volumes.sh`.**
  - Its interface (arguments, node choice, file counts printed) stays the same.
  - Pausing: patch `snapshotschedule/<release>-<volume>` with `spec.schedule.suspend: true` instead of pausing ReplicationSources.
  - Restoring: apply a `Restore` with:
    - `source.fromPolicy: { name: <release>-<volume> }`;
    - `target.pvcRef` into the claim it pre-creates on the chosen node;
    - `mover.inheritSecurityContextFrom: { snapshot: {} }`;
    - `credentialProjection.enabled: true`.
  - Waiting: `kubectl wait --for=condition=Ready`.
  - Cleanup: drop the `volsync-src-*-cache` claim step.
  - Run `shellcheck` on it. Expected: clean.
- [ ] **Step 4: Update the README.** Change the "Seeding and moving a site's volumes" section to describe the kopiur flow.
- [ ] **Step 5: Open the pull request.**
  - Push the branch and open a Forgejo PR (`tea pr create`) titled `feat(drupal): back up volumes with kopiur`.
  - Wait for CI to go green, then ask the user to merge.
  - After the merge, confirm that the release CI published the new chart version.

### Task 15: roll the sites one at a time

**Files** (homeops, per site, starting with `leo-cal`, then kyronautopalvelu, medikabalans, ruoka, ruskonkesateatteri):
- Modify: `kubernetes/apps/<ns>/<site>/app/ocirepository.yaml`. Before the merge, pin `ref.semver` to the **current** version (one commit for all 5 sites). Then move each site to the new version in its own commit.
- Delete: `kubernetes/apps/<ns>/<site>/app/externalsecret-volsync.yaml`, and remove it from that `kustomization.yaml` in the same commit that moves the site.

- [ ] **Step 1: Pin all five sites first.**
  - Pin every site to its current chart version, and commit with the message `chore(drupal): pin the site charts ahead of the kopiur switch`.
  - Expected: no HelmRelease upgrades.
- [ ] **Step 2: Move one site.**
  - Set its `ref.semver` to the new version and delete its VolSync ExternalSecret.
  - Commit with the message `feat(<site>): back up with kopiur`, push, and reconcile.
- [ ] **Step 3: Verify the site.**
  - The site's ReplicationSources are gone, its claims keep their UIDs, and both policies resolve to `<release>-files@<ns>:/data` and `<release>-private@<ns>:/data`.
  - The first Snapshot of each `Succeeded`.
  - After the first prune, the kept IDs equal the Task 1 tagged set plus new snapshots.
  - The site answers 200, checked with WSL curl.
- [ ] **Step 4: Test a reseed on the first site only.** For `leo-cal`, run the new `seed-volumes.sh` to restore it onto the other meanie node and back.
  - Expected: the file counts match.
  - Expected: the site serves from each node.
- [ ] **Step 5: Wait before the next site.** Wait 24 hours, then repeat Steps 2 to 3. After the fifth site, return the `semver` pin to the repo's usual `>=` form, and commit.

---

## Phase 5: decommission

### Task 16: remove VolSync

**Files:**
- Delete:
  - `kubernetes/apps/storage/volsync/`;
  - the `./volsync/ks.yaml` line in `kubernetes/apps/storage/kustomization.yaml`;
  - `kubernetes/components/volsync-kopia/`;
  - `kubernetes/templates/replicationdestination.yaml.j2` and `replicationdestination-kopia.yaml.j2`;
  - `scripts/add-volsync-component.ps1`.
- Modify:
  - `kubernetes/mod.just`: delete `volsync` and `volsync-restore`, and reduce `snapshot` to the kopiur loop;
  - `AGENTS.md`: the VolSync mentions under Storage and the Kustomization conventions now describe the `kopiur` component;
  - `kubernetes/apps/storage/kopia/app/helmrelease.yaml`: the comment about `kopia-maint-daily`;
  - every `ks.yaml` that still sets `VOLSYNC_SNAPSHOTCLASS` or `VOLSYNC_COPYMETHOD`, to remove those lines.

- [ ] **Step 1: Confirm nothing still uses VolSync.**
  - `kubectl get replicationsources,replicationdestinations -A` returns `No resources found`.
  - `grep -rl volsync-kopia kubernetes/apps` returns nothing.
- [ ] **Step 2: Delete and edit the files above.**
  - Run `kustomize build kubernetes/apps/storage`, yamllint and kubeconform. Expected: clean.
  - `just --list kube` shows `snapshot`, `restore` and `backups`, and no `volsync*`.
- [ ] **Step 3: Commit and reconcile.** Commit with the message `chore(volsync): remove VolSync now that kopiur backs up every volume`, push, and reconcile `cluster-apps`.
- [ ] **Step 4: Verify the removal.**
  - `kubectl get crd | grep volsync.backube` returns nothing.
  - `kubectl get mutatingadmissionpolicy volsync-mover-jitter` gives NotFound.
  - The `VolSync*` alert rules are gone.
- [ ] **Step 5: Clean up leftover cache claims.**
  - Run `kubectl get pvc -A | grep volsync-src-.*-cache` and delete each claim it lists.
  - Expected: none left.
- [ ] **Step 6: Final check.**
  - All 35 policies show a last success within 2 hours (Grafana "kopiur", or `kopiur_policy_last_backup_success_timestamp_seconds`).
  - `kubectl kopiur doctor -n <ns>` is clean for every backed-up namespace.
- [ ] **Step 7: Update the records and the spec.** Mark the spec `Status: implemented` with a short "as built" note, covering the credential-Secret copy (Task 4) and the populator and empty-claim findings (Task 7). Commit with the message `docs(kopiur): mark the migration implemented`.

---

## Rollback reference

The spec's "Rollback" section is authoritative. In short:

- **One app:**
  - Annotate its kopiur Snapshots with `kopiur.home-operations.com/skip-snapshot-cleanup=true`.
  - Switch its `ks.yaml` back to `volsync-kopia` and its `dependsOn` back to `volsync`.
  - After the first VolSync run, confirm that `kopia policy show <identity>` has the fork's retention again.
  - Works until Task 16.
- **Maintenance** (until Task 16):
  - Restore the `volsync-maintenance` Kustomization from git history.
  - Set `maintenance.enabled: false` on the ClusterRepository.
  - Run `kopia maintenance set --owner maintenance@volsync`.
- **Everything:**
  - Roll back every app.
  - Set `clusterrepository/volsync` `spec.suspend: true` (`just kube backups suspend`), then remove `kubernetes/apps/storage/kopiur`.
  - The GDrive copy of bucket `volsync` is the last resort.
