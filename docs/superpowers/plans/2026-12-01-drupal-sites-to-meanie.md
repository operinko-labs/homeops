# Client Drupal sites onto meanie — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run all five client Drupal sites on talos4/talos5 with files on `local-path`, hourly VolSync backups, and volumes rebuilt from backup when a claim is recreated.

**Architecture:** The `drupal` chart (Forgejo `operinko-labs/charts`) gains three opt-in values: `affinity` (every pod, Dragonfly and the VolSync restore mover), `rollout.overlapping`, and `volsync.populator` (chart claims built from a ReplicationDestination). Each site then opts in through its HelmRelease values, in two releases: first backups on and pods on meanie while still on NFS, then the storage switch, where the new claims are populated from the latest kopia snapshot.

**Tech Stack:** Helm chart templates, Flux HelmRelease / ResourceSet, VolSync (kopia mover, volume populator), local-path-provisioner, Talos machine config.

**Spec:** `docs/superpowers/specs/2026-12-01-drupal-sites-to-meanie-design.md`

## Global Constraints

- Every new chart value defaults to today's behaviour. Sites follow chart releases automatically (OCIRepository semver, e.g. kyronautopalvelu `>=0.7.22`).
- New chart version: `0.10.0`.
- Placement label: `node-role.kubernetes.io/small: "true"` (talos4, talos5 only).
- Storage after the move: `storageClassName: local-path`, `accessMode: ReadWriteOnce`, sizes unchanged (files 5Gi, private 2Gi).
- leo-cal keeps stop-then-start deploys: no `rollout.overlapping`, no cache changes.
- Cutover order: ruoka-admin, leo-cal, ruskonkesateatteri, medikabalans, kyronautopalvelu. One site at a time; the next starts only after the previous one passes verification.
- Never delete an NFS claim or the last copy of a site's files before the site is verified on its new volume. Set `persistentVolumeReclaimPolicy: Retain` on a PV before deleting a claim that holds the only live copy.
- Commit messages and PR bodies: no `Co-Authored-By`, no mention of AI or Claude.
- Forgejo only (`forgejo.vaderrp.com`); `gh` can't reach it. PRs with `tea` (WSL, logged in). Chart and app-repo PRs are merged by Olli. homeops: commit to `main` and push to `origin` (Forgejo), never the `github` remote.
- Run helm and yq in WSL: `wsl.exe -d Ubuntu --exec bash -lc '…'`. Native binaries: `HELM=~/.local/share/mise/installs/aqua-helm-helm/latest/linux-amd64/helm`, `YQ=~/.local/share/mise/installs/aqua-mikefarah-yq/latest/yq` (the `helm`/`yq` on PATH are broken Windows shims). `kubectl`, `flux`, `talosctl` work from Windows bash.
- Repos: chart in WSL `~/scratch/charts` (that checkout is on another branch: use `git worktree add`); site repos in WSL `~/Sites/ruoka-admin`, `~/Sites/leo_cal`, `~/Sites/ruskonkesateatteri` (also: branch via `git worktree add` from `origin/main`, don't disturb the checkout); homeops at `C:\Users\ollie\homeops`.

| Site | Namespace | Release (fullname) | HelmRelease file |
|---|---|---|---|
| ruoka-admin | `ruoka` | `ruoka-admin` | ruoka-admin repo `deploy/k8s/overlays/main/helmrelease.yaml` |
| leo-cal | `leo-cal` | `leo-cal` | leo_cal repo `deploy/k8s/overlays/main/helmrelease.yaml` |
| ruskonkesateatteri | `ruskonkesateatteri` | `ruskonkesateatteri` | ruskonkesateatteri repo `deploy/k8s/overlays/main/helmrelease.yaml` |
| medikabalans | `medikabalans` | `medikabalans-admin` | homeops `kubernetes/apps/medikabalans/medikabalans/app/helmrelease.yaml` |
| kyronautopalvelu | `kyronautopalvelu` | `kyronautopalvelu` | homeops `kubernetes/apps/kyronautopalvelu/kyronautopalvelu/app/helmrelease.yaml` |

## Review Focus

1. **Stale restore state.** A ReplicationDestination left from the legacy restore mode (ruskonkesateatteri `restore-2`, leo-cal `restore-once`) must never feed a new claim; a new claim must be populated from a fresh restore. Pinned by `populator_existing_claim` (no RD while the NFS claim is in use) and by deleting leo-cal's RDs in Task 6.
2. **Uploads between the last backup and the switch.** They'd be lost silently. Pinned by the manual backup immediately before the switch and the file count/size comparison in the cutover procedure.
3. **A manual trigger left on a ReplicationSource stops hourly backups.** Pinned by the procedure removing `spec.trigger.manual` and checking `status.nextSyncTime` afterwards.
4. **Immutable `dataSourceRef`.** Helm can't add it to an existing claim, so any claim with the chart's name must be gone before populator mode renders it (leo-cal's claims, ruskonkesateatteri's stale local-path claims). Pinned in Tasks 6 and 7.
5. **The restored volume lands off meanie.** With `copyMethod: Direct`, VolSync's populator hands the restore mover's own PV to the new claim, so the PV stays on whichever node the mover ran on. Pinned by `populator_owned_claim` asserting `moverAffinity` equals `affinity`.

---

### Task 1: Chart test harness and `affinity` everywhere

**Files:**
- Create: `drupal/tests/render-test.sh`, `drupal/tests/compat-test.sh`, `drupal/tests/values/base.yaml`, `drupal/tests/values/affinity.yaml`, `drupal/tests/values/sites/{kyronautopalvelu,medikabalans-admin,ruoka-admin,ruskonkesateatteri,leo-cal}.yaml`
- Modify: `drupal/values.yaml`, `drupal/templates/deployment.yaml`, `drupal/templates/varnish-deployment.yaml`, `drupal/templates/cronjob.yaml`, `drupal/templates/varnish-ban-hook.yaml`, `drupal/templates/dragonfly.yaml`

**Interfaces:**
- Produces: value `affinity: {}` (a Kubernetes `Affinity` object). Rendered as `affinity:` on the Drupal and Varnish pod templates, the drush cron job pod template, the Varnish ban hook job pod template, and `spec.affinity` of the Dragonfly CR; omitted entirely when empty. Task 3 also uses it as the restore mover's `moverAffinity`.
- Produces: `tests/render-test.sh` with helpers `render <helm args…>` (renders release `t` in namespace `ns` with `tests/values/base.yaml` plus the args) and `check <name> <expected> <actual>` (prints `ok <name>` or `FAIL …`, exits non-zero at the end if any check failed). Tasks 2 and 3 add cases to it.
- Produces: `tests/compat-test.sh <base-ref>`: renders every `tests/values/sites/*.yaml` with the chart at `<base-ref>` (via `git archive`) and with the working tree, and fails on any diff.

- [ ] **Step 1: Create the worktree and branch**

`git -C ~/scratch/charts fetch origin && git -C ~/scratch/charts worktree add ~/scratch/charts-meanie -b feat/drupal-meanie origin/main`

- [ ] **Step 2: Capture the site fixtures**

For each row of the site table: `kubectl -n <ns> get hr <release> -o yaml | yq '.spec.values' > drupal/tests/values/sites/<release>.yaml`. These are today's live values, so the compat test proves the new chart renders them unchanged.

- [ ] **Step 3: Write the harness and the failing cases**

`base.yaml` sets the minimum for a render: `hostname: example.test`, `secretName: t-settings`, `image: {repository: r, tag: t}`. `affinity.yaml` holds a required `nodeAffinity` with one term: key `node-role.kubernetes.io/small`, operator `In`, values `["true"]`.

Cases:
- `affinity_default_absent`: `render` → `.spec.template.spec.affinity` is null on Deployment `t` and Deployment `t-varnish`; `.spec.jobTemplate.spec.template.spec.affinity` is null on CronJob `drush-cron`.
- `affinity_applied`: `render -f tests/values/affinity.yaml --set dragonfly.enabled=true --set varnish.banAfterRollout=true` → the first match-expression key is `node-role.kubernetes.io/small` on Deployment `t`, Deployment `t-varnish`, CronJob `drush-cron` (job pod template), Job `t-varnish-ban` and Dragonfly `t-dragonfly` (`.spec.affinity`).

- [ ] **Step 4: Run and see the failures**

Run: `cd ~/scratch/charts-meanie/drupal && HELM=… YQ=… bash tests/render-test.sh`
Expected: `affinity_default_absent` ok, `affinity_applied` FAIL (value not rendered yet).

- [ ] **Step 5: Implement**

`affinity: {}` in `values.yaml` with a comment: what it places, that the sites set the `small` label term, and that it also places the VolSync restore. In each template: `{{- with .Values.affinity }}` + `affinity:` + `toYaml . | nindent <n>`.

- [ ] **Step 6: Run both tests**

Run: `bash tests/render-test.sh && bash tests/compat-test.sh origin/main`
Expected: all `ok`; compat test prints no diff for all five sites.

- [ ] **Step 7: Commit**

`git add drupal && git commit -m "feat(drupal): place every pod with an affinity value"`

### Task 2: `rollout.overlapping`

**Files:**
- Modify: `drupal/templates/_helpers.tpl` (`drupal.overlappingRollout`), `drupal/values.yaml`, `drupal/templates/deployment.yaml` (the strategy comment), `drupal/tests/render-test.sh`

**Interfaces:**
- Produces: value `rollout.overlapping` (default `null`). `true` or `false` overrides; `null` keeps today's rule: overlap only when both claims are `ReadWriteMany`.

- [ ] **Step 1: Add failing cases**

The Deployment `t` `.spec.strategy.rollingUpdate` must be:
- `rollout_rwo_default`: default → `maxSurge: 0`, `maxUnavailable: "100%"`.
- `rollout_rwx_default`: both `storage.*.accessMode=ReadWriteMany` → `1` / `0`.
- `rollout_rwo_forced`: RWO + `rollout.overlapping=true` → `1` / `0`.
- `rollout_rwx_forced_off`: RWX + `rollout.overlapping=false` → `0` / `"100%"`.

- [ ] **Step 2: Run, expect `rollout_rwo_forced` and `rollout_rwx_forced_off` to FAIL**

- [ ] **Step 3: Implement**

In the helper, `kindIs "bool" .Values.rollout.overlapping` decides whether the override applies. Update the deployment comment: on RWO local-path the new pod lands on the same node (the PV's node affinity), where RWO lets both pods mount the volume. The prerequisites (per-release cache prefix, `varnish.banAfterRollout`) still apply.

- [ ] **Step 4: Run both tests; expect all ok and no compat diff**

- [ ] **Step 5: Commit** — `feat(drupal): let a release choose overlapping rollouts`

### Task 3: `volsync.populator`, docs, release 0.10.0

**Files:**
- Modify: `drupal/templates/volsync.yaml`, `drupal/templates/pvc.yaml`, `drupal/values.yaml`, `drupal/Chart.yaml` (`version: 0.10.0`), `README.md` (new section "Moving a site's volumes"), `drupal/tests/render-test.sh`

**Interfaces:**
- Consumes: `affinity` (Task 1).
- Produces: value `volsync.populator: false`. When `true`, per volume (files always; private only when `volsync.private.enabled`):
  - Chart-owned claim (no `existingClaim`): the PVC gets `dataSourceRef: {apiGroup: volsync.backube, kind: ReplicationDestination, name: <fullname>-files|-private}`. The ReplicationDestination of that name is rendered without `destinationPVC`, with `moverAffinity` = `.Values.affinity` when it's set; everything else as today, trigger `manual: restore-once`.
  - `existingClaim` set: no ReplicationDestination for that volume. The ReplicationSource is unchanged and backs up the existing claim.
  - `false`: today's output, byte for byte.

- [ ] **Step 1: Add failing cases**

- `populator_off_legacy`: `--set volsync.enabled=true` → RD `t-files` `.spec.kopia.destinationPVC == "t-files"`; PVC `t-files` `.spec.dataSourceRef` null.
- `populator_owned_claim`: `-f tests/values/affinity.yaml --set volsync.enabled=true,volsync.private.enabled=true,volsync.populator=true` → PVC `t-files` `.spec.dataSourceRef.kind == "ReplicationDestination"`, `.name == "t-files"`, `.apiGroup == "volsync.backube"`; same for `t-private`; RD `t-files` and `t-private` `.spec.kopia.destinationPVC` null; their `.spec.kopia.moverAffinity.nodeAffinity…matchExpressions[0].key == "node-role.kubernetes.io/small"`.
- `populator_private_off`: as above but `volsync.private.enabled=false` → PVC `t-private` `.spec.dataSourceRef` null; no ReplicationDestination `t-private`.
- `populator_existing_claim`: `--set volsync.enabled=true,volsync.private.enabled=true,volsync.populator=true,storage.files.existingClaim=x-files-rwx,storage.private.existingClaim=x-private-rwx` → count of `kind == "ReplicationDestination"` is 0; ReplicationSource `t-files` `.spec.sourcePVC == "x-files-rwx"`.

- [ ] **Step 2: Run, expect the three populator cases to FAIL**

- [ ] **Step 3: Implement the templates and `values.yaml` docs**

In `values.yaml`, document that populator mode needs at least one snapshot in the repository. A brand-new site keeps it off until its first backup.

- [ ] **Step 4: Write the README section "Moving a site's volumes"**

The procedure Tasks 6 and 10 run, for a release in populator mode:
1. If the volume's node is up: trigger a backup on both ReplicationSources (`kubectl -n NS patch replicationsource REL-files --type merge -p '{"spec":{"trigger":{"manual":"move-<unix-ts>"}}}'`, same for `-private`). Wait until `.status.lastManualSync` equals that value. Then remove the field (`--type json -p '[{"op":"remove","path":"/spec/trigger/manual"}]'`) and confirm `.status.nextSyncTime` is set.
2. `flux -n NS suspend hr REL`; `kubectl -n NS scale deploy REL --replicas 0`; `kubectl -n NS patch cronjob drush-cron -p '{"spec":{"suspend":true}}'`.
3. `kubectl patch pv <pv> -p '{"spec":{"persistentVolumeReclaimPolicy":"Retain"}}'` for both claims' PVs.
4. `kubectl -n NS delete pvc REL-files REL-private replicationdestination/REL-files replicationdestination/REL-private`.
5. `flux -n NS resume hr REL && flux -n NS reconcile hr REL --force`. The Helm upgrade recreates the RDs and claims, the restore runs on a `small` node, and the claims bind to the restored PVs. Then patch the cronjob back to `suspend: false`; the chart doesn't set `suspend`, so Helm leaves it as patched.
6. Verify the files (the cutover checks), then delete the retained old PVs.

Note in the section: this takes the site down for the restore time (Varnish keeps serving cached pages).

- [ ] **Step 5: Run both tests; expect all ok and no compat diff**

- [ ] **Step 6: Commit, push, open the PR**

Commit `feat(drupal): build volumes from VolSync backups (0.10.0)`. Push `feat/drupal-meanie` to `origin`. `tea pr create --repo operinko-labs/charts --base main --head feat/drupal-meanie`, with a body covering the three values and that the defaults are unchanged (compat test).

- [ ] **Step 7: Olli merges; confirm the release**

After the merge, wait for the release workflow (`mcp__forgejo-pr__watch` on the run, not curl loops). Then check that Harbor serves the version: `flux -n kyronautopalvelu reconcile source oci drupal` and `kubectl -n kyronautopalvelu get ocirepository drupal -o jsonpath='{.status.artifact.revision}'` starts with `0.10.0`. Every site picks up 0.10.0 with no change in behaviour; confirm with `kubectl get hr -A | grep -E 'kyron|medika|ruoka-admin|ruskon|leo-cal'` (all Ready).

### Task 4: The `small` label in Talos config

**Files:**
- Modify: `talos/nodes/talos4.yaml.j2`, `talos/nodes/talos5.yaml.j2` (homeops)

- [ ] **Step 1: Add `machine.nodeLabels`**

Add `nodeLabels: {node-role.kubernetes.io/small: "true"}` under `machine:` in both node patches.

- [ ] **Step 2: Render and check**

Run (WSL, in homeops): `just talos render-config talos4 | $YQ '.machine.nodeLabels'`
Expected: contains `node-role.kubernetes.io/small: "true"` alongside the base config's labels. Same for talos5.

- [ ] **Step 3: Apply and verify**

`just talos apply-node talos4`, then talos5. Expected: applied without a reboot. Then `kubectl get node talos4 talos5 -L node-role.kubernetes.io/small` shows `true` on both. If Talos refuses the label (restricted prefix), stop here, revert the patch, and report: the hand-set label stays and the risk goes in the handoff.

- [ ] **Step 4: Check headroom**

Run `kubectl describe node talos4 talos5 | grep -A6 'Allocated resources'`. Add up the requests of the pods that will move: Drupal, Varnish, Dragonfly and cron for each site not yet on talos4/5. Record the result in the commit message body. If memory requests would go past 85% on either node, stop and report before Task 5.

- [ ] **Step 5: Commit and push (homeops)** — `feat(talos): label talos4/talos5 as small in config`

### Cutover procedure (NFS sites: Tasks 5, 7, 8, 9)

Phase A, the prepare release (values change only):
- `affinity`: the `small` term (as in `tests/values/affinity.yaml`).
- `volsync.enabled: true`, `volsync.private.enabled: true`, `volsync.populator: true`. Keep `existingClaim`, `ReadWriteMany` and `pvc-rwx.yaml`.
- Site without kopia secrets: add `externalsecret-volsync.yaml` with two ExternalSecrets, `<release>-volsync-secret` and `<release>-private-volsync-secret`, copied from ruskonkesateatteri's (`bitwarden-fields`, item `a03efec6-9300-4e4e-a1d9-8d57aa1753b5`, same six keys), and list it in the kustomization.

Check after Phase A:
- All the site's pods (Drupal, Varnish, Dragonfly, the next cron run) are on talos4/5.
- `kubectl -n NS get replicationdestination` shows nothing for this release.
- Both ReplicationSources complete a sync: wait for the hourly run, or trigger one as in README step 1, including the field removal.
- The site serves pages.

Phase D, the switch (as soon as Phase A checks pass; keep the gap short):
1. Record, in the running Drupal pod: `find /var/www/html/web/sites/default/files -type f | wc -l` and `du -sb` of that directory, and the same for `/var/www/html/private_files`.
2. Trigger a backup on both ReplicationSources and remove the trigger field again (README step 1). Wait for both to complete.
3. Values: remove both `existingClaim`; `storageClassName: local-path`, `accessMode: ReadWriteOnce`; `rollout.overlapping: true`. Keep `pvc-rwx.yaml` in the kustomization. Update the HelmRelease comments that describe NFS.
4. After the upgrade, expect: new claims `<release>-files/-private` Bound on a talos4/5 PV, new RDs with `lastManualSync: restore-once`, the new pod running on that node, and the old pod gone after the new one is ready. ReplicationSources now point at the new claims.
5. Verification (spec):
   - The counts from step 1 match in the new pod.
   - Pages and an image load through Varnish (`curl -sI https://<host>/` and one `/sites/default/files/…` URL, from WSL).
   - `_ping.php` returns 200, and Loki has no `fs-scheme` slow lines for the host in the 15 minutes after the switch.
   - The next hourly backup from the new claims succeeds.
   - An image bump (the site's next normal deploy, or re-running its CI) rolls over with no 503s (Varnish `X-Cache` and status checked during the rollout).

Phase E, the cleanup (after verification): remove `pvc-rwx.yaml` from the kustomization and the repo. Flux prunes the NFS claims, and tns-csi deletes their datasets. Confirm the claims are gone.

### Task 5: ruoka-admin

**Files:** ruoka-admin repo, `deploy/k8s/overlays/main/{helmrelease.yaml,kustomization.yaml,externalsecret-volsync.yaml (create),pvc-rwx.yaml (delete in Phase E)}`

- [ ] **Step 1: Phase A PR**, including the new `externalsecret-volsync.yaml`. Olli merges. Run the Phase A checks.
- [ ] **Step 2: Phase D PR**, done promptly after a fresh backup. Olli merges. Run the switch checks and the verification.
- [ ] **Step 3: Phase E PR.** Olli merges. Confirm the NFS claims are gone.

### Task 6: leo-cal (the move procedure)

**Files:** leo_cal repo, `deploy/k8s/overlays/main/{helmrelease.yaml,kustomization.yaml,pvcs.yaml (delete)}`

leo-cal's claims are chart-named and already exist, so populator mode can't be added in place (immutable `dataSourceRef`). Its cutover is the README move procedure, with the values change merged while the HelmRelease is suspended.

- [ ] **Step 1: Prepare the PR, don't merge yet**

Values: `affinity` small, `volsync.populator: true` (volsync and private already on). No `rollout.overlapping`. Remove `pvcs.yaml` from the kustomization and the repo; it has `prune: disabled`, so this deletes nothing.

- [ ] **Step 2: Record counts, back up, take the site down**

Record the file counts and sizes (Phase D step 1). Then run README steps 1–4 (backup with field removal; suspend, scale to 0, suspend cron; PVs to Retain; delete the claims and both RDs).

- [ ] **Step 3: Olli merges the PR; then README step 5**

Expected: RDs recreated, restore pods on talos4/5, the claims Bound to the restored PVs on that node, the pod running there, cron unsuspended.

- [ ] **Step 4: Verify** (the Phase D step 5 list, minus the overlap check; a deploy is stop-then-start). Then delete the two retained talos7 PVs.

### Task 7: ruskonkesateatteri

**Files:** ruskonkesateatteri repo, `deploy/k8s/overlays/main/{helmrelease.yaml,kustomization.yaml,pvc-rwx.yaml (delete in Phase E)}`

- [ ] **Step 1: Before Phase A**

Confirm `ruskonkesateatteri-files-rwx` and `-private-rwx` have no `ownerReferences`. Phase A deletes the legacy RDs that currently name them as `destinationPVC`.

- [ ] **Step 2: Phase A PR.** Olli merges. Phase A checks; the legacy RDs are gone and the RWX claims still hold the same file count.

- [ ] **Step 3: Delete the stale claims before Phase D**

The stale local-path claims `ruskonkesateatteri-files` and `ruskonkesateatteri-private` carry the names Phase D will render. First confirm that no pod mounts them (`kubectl -n ruskonkesateatteri get pods -o jsonpath='{..claimName}'` lists only the `-rwx` claims). Then delete them; they are pre-NFS copies.

- [ ] **Step 4: Phase D PR**, then Phase E PR, as in Task 5.

### Task 8: medikabalans

**Files:** homeops `kubernetes/apps/medikabalans/medikabalans/app/{helmrelease.yaml,kustomization.yaml,externalsecret-volsync.yaml (create),pvc-rwx.yaml (delete in Phase E)}`

- [ ] **Step 1: Phase A.** Commit to homeops `main` and push. Reconcile with `flux -n medikabalans reconcile ks medikabalans --with-source` (app Kustomizations live in the app namespace). Run the Phase A checks.
- [ ] **Step 2: Phase D.** Same route.
- [ ] **Step 3: Phase E.** Same route.

### Task 9: kyronautopalvelu

**Files:** homeops `kubernetes/apps/kyronautopalvelu/kyronautopalvelu/app/{helmrelease.yaml,kustomization.yaml,externalsecret-volsync.yaml (create),pvc-rwx.yaml (delete in Phase E)}`

- [ ] **Steps 1–3:** as Task 8 (namespace `kyronautopalvelu`, ks `kyronautopalvelu`).

### Task 10: Move drill

- [ ] **Step 1:** Note which node ruoka-admin's claims are on: `kubectl get pv $(kubectl -n ruoka get pvc ruoka-admin-files -o jsonpath='{.spec.volumeName}') -o jsonpath='{.spec.nodeAffinity}'`.
- [ ] **Step 2:** Cordon that node (`kubectl cordon`) so the restore lands on the other one. Run the README move procedure end to end. Uncordon afterwards.
- [ ] **Step 3:** Verify: claims on the other node, matching file counts, site serving, next hourly backup succeeds. Note the restore time in the handoff. If any README step didn't work as written, fix the README in a chart PR.

### Task 11: Wrap-up

- [ ] **Step 1:** Update the memory note on Drupal sites (`project_drupal_sites_inventory.md`): all five sites on talos4/5 local-path, populator restore, move procedure in the charts README.
- [ ] **Step 2:** Check `kubectl get pvc -A | grep tns-nfs` for the five namespaces: none left.
