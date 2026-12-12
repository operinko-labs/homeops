# OpenBao Cluster Migration Implementation Plan (plan 2 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every ExternalSecret in the cluster reads from `ClusterSecretStore/openbao`, and every SOPS file under `kubernetes/` except the Bitwarden provider's own credentials is an ExternalSecret, with every Kubernetes Secret's data unchanged.

**Architecture:** A committed seed map (`openbao/seed/map.yaml`) names, for each KV path and field, the one Vaultwarden field or SOPS key it comes from. It holds no values; the Vaultwarden item UUIDs are already public in the repo. `seed.sh` reads each value into a pipe (Vaultwarden through the in-cluster `bw serve`, SOPS through `sops -d`) and writes it to OpenBao, and `--check` proves every path matches its source byte for byte. `repoint.sh` rewrites ExternalSecret YAML from the same map, and `secret-hash.sh` proves a flip left each target Secret's data unchanged. Flips go namespace by namespace, each in its own PR, then the two ClusterExternalSecrets, then the four Drupal site repos, then the SOPS files.

**Tech Stack:** OpenBao 2.7.3 (KV v2 at `kv/`, role `external-secrets`), External Secrets 2.0.0 (Vault provider), bash, jq, yq 4, sops, kubectl, Flux.

**Spec:** `docs/superpowers/specs/2026-12-12-openbao-secrets-design.md` (sections KV layout, Kubernetes side, Anti-goals; migration phases 2–5). Plan 1: `docs/superpowers/plans/2026-12-12-openbao-stand-up.md`, live since 2026-12-12 (PR #2261).

**Later plans:**
- Plan 3: Talos, forge, vps and bootstrap recipes read OpenBao, then SOPS, `bitwarden-eso-provider`, the Bitwarden stores and the migrated Vaultwarden items are retired (phases 6–7).
- A rotation plan: the values still open on the December post-quantum list get new values, each now one OpenBao write. The list lives in the uncommitted `docs/superpowers/specs/2026-12-03-sops-post-quantum-design.md` and must not be copied into this repo.

## Global Constraints

- **No rotation in this plan** (Olli, 2026-12-12): every value moves unchanged, so each flip is proven by an unchanged Secret hash.
- KV layout from the spec: `kv/<namespace>/<app>` for one app's values, `kv/shared/<name>` for a value two or more namespaces use, `kv/cluster/flux-deploy-key`, `kv/infra/{talos,forge,vps,bootstrap}`. One field per key; field names follow the Secret key or Vaultwarden field they replace.
- Each value lives at exactly one path and field. Two Vaultwarden fields holding the same value fold into one KV field.
- `ClusterSecretStore/openbao`: Vault provider, `server: https://bao.vaderrp.com:8200`, `path: kv`, `version: v2`, Kubernetes auth at mount `kubernetes`, role `external-secrets`, service account `external-secrets/external-secrets`. No `caBundle`: the certificate is Let's Encrypt.
- ExternalSecrets keep `refreshInterval: 1h`, `target.creationPolicy: Owner`, `target.deletionPolicy: Retain` and their templates. Only the store reference, `remoteRef.key` (the path without `kv/`) and `remoteRef.property` (the field) change.
- The Bitwarden stores, `bitwarden-eso-provider`, `flux-system/sops-age` and every `decryption:` stanza stay until plan 3. `kubernetes/apps/external-secrets/bitwarden-eso-provider/app/secret.sops.yaml` is not migrated. `kubernetes/components/sops/cluster-secrets.sops.yaml` is deleted, not migrated.
- No secret value is printed, committed, logged, passed on argv or written to the workstation disk. Values travel through pipes, or as `@file` from `/dev/shm`. A hash of a Secret's data may be stored locally, mode 0600, outside the repo.
- Every change lands through a Forgejo PR. Each PR merges only with Olli's go-ahead. Cut each branch from a freshly pulled `main`, and rebase before merging. Site-repo PRs go to their own Forgejo repos.
- Run tools in WSL with `wsl.exe -d Ubuntu --exec bash -lc '…'`: `bao`, `sops` and `yq` are only on PATH in a login shell. Admin login: `~/.vault-token` from `bao login -method=oidc`.
- Shell: bash, `set -euo pipefail`, 4-space indent, passes ShellCheck (`.shellcheckrc`). Conventional Commits, lowercase descriptions, no AI attribution lines.

## Review Focus

1. **The External Secrets controller moves to another node.** Its fetches must still reach `bao.vaderrp.com:8200`: cluster DNS must resolve the name and the pod's egress source address must be inside the nodes' `192.168.7.0/24` allow rule on every node, including any node with an egress gateway or WireGuard tunnel. Pinned in Task 3 by repeating the canary sync with the controller on two different nodes.
2. **OpenBao loses quorum while ExternalSecrets refresh.** Target Secrets must keep their data (spec anti-goal). Pinned in Task 3 by stopping two nodes and forcing a gatus refresh.
3. **A SOPS-managed Secret is replaced by an ExternalSecret of the same name.** Flux must not prune the Secret out from under the ExternalSecret, and External Secrets must adopt it. Pinned by the SOPS canary in Task 7.
4. **Values that are not one plain line**: SSH keys, multi-line PEM, JSON blobs, values with trailing newlines, SOPS `data:` (base64) as well as `stringData:`. They must arrive byte-identical. Pinned by `seed.sh --check` (Task 2) and the hash comparison on every flip.
5. **Login churn**: about 130 ExternalSecrets each logging in on every refresh must not pile up leases in Raft. Pinned in Task 8 by counting `auth/kubernetes` leases after a full day on OpenBao.

---

### Task 1: The seed map

**Files:**
- Create: `openbao/seed/inventory.sh`, `openbao/seed/map.yaml`
- Modify: `openbao/mod.just` (recipe `seed-inventory`)

**Interfaces:**
- Consumes: the live cluster's ExternalSecrets and ClusterExternalSecrets; every `*.sops.yaml` git tracks outside `archive/`; item names (not values) from `bw serve`.
- Produces: `openbao/seed/map.yaml`, a YAML list. Each entry is either:

  ```yaml
  - path: shared/versity-volsync        # KV path without kv/
    field: access_key
    from: { bw: <item uuid>, property: <field name | username | password | note> }
    also: [{ bw: <uuid>, property: <name> }]   # optional: other refs that hold the same value
  - path: observability/gatus
    field: EDGE_TOKEN
    from: { sops: kubernetes/apps/observability/gatus/app/secret.sops.yaml, secret: gatus-edge-secret, key: EDGE_TOKEN }
  - path: infra/talos
    whole: { sops: talos/secrets.sops.yaml }    # the whole decrypted document becomes the data
  ```

  Every Bitwarden `(uuid, property)` that any ExternalSecret references appears exactly once, in a `from` or an `also`. Every key of every SOPS Secret in scope appears exactly once.

- [ ] **Step 1: Write `inventory.sh`.** It lists every Bitwarden reference in live ExternalSecrets, including the ClusterExternalSecrets' templates, with its namespaces, and reads each item's name from `bw serve`. That means `kubectl -n external-secrets exec deploy/bitwarden-eso-provider -c sync-trigger`, running a GET on `http://localhost:8087/object/item/<uuid>` with `jq` keeping only `.data.name`. It then lists each SOPS Secret's keys from the plaintext key names and prints a draft `map.yaml`. Path rules:
  - an item used in two or more namespaces → `shared/<slug of the item name>`;
  - otherwise → `<namespace>/<app>`, with the app from the ExternalSecret's `app.kubernetes.io/name` label, falling back to its directory;
  - `bootstrap/forgejo-deploy-key.sops.yaml` → `cluster/flux-deploy-key`;
  - `talos/`, `forge/` and `vps/secrets.sops.yaml` → `infra/<dir>` as `whole`.
  It writes `also` for nothing: folding needs values, and Task 2 reports those.
- [ ] **Step 2: Run it and review the draft.** Run: `just openbao seed-inventory > openbao/seed/map.yaml`. Expected:
  - 58 distinct items (40 field items, 17 logins, 1 note) across 396 live references;
  - the 24 SOPS files git tracks under `kubernetes/` other than `bitwarden-eso-provider` and `cluster-secrets` (the ignored `.decrypted~*` leftovers don't count);
  - the four files outside it.
  Fix paths by hand where the rules guess badly (a `shared/` slug, an app name), and keep the edits.
- [ ] **Step 3: Check the map parses.** Run: `yq -e 'length > 0' openbao/seed/map.yaml`. Expected: exit 0. The full shape check is Task 2's `--lint`.
- [ ] **Step 4: Commit.** `feat(openbao): add the seed map`. The map holds UUIDs, file paths and key names only.

### Task 2: Seed and check

**Files:**
- Create: `openbao/seed/seed.sh`, `openbao/seed/test-seed.sh`
- Modify: `openbao/mod.just` (recipe `seed` with flags `--lint`, `--check`, `--write`), `openbao/README.md` (section "Secrets in OpenBao")

**Interfaces:**
- Consumes: Task 1's `map.yaml`.
- Produces: `just openbao seed --lint|--check|--write`. Output lines:
  - `--check`: `OK <path>#<field>`, `MISSING <path>#<field>`, `DIFF <path>#<field>`, `ALSO-DIFF <path>#<field> <uuid>/<property>` (an `also` ref whose value differs from its `from`), `EXTRA <path>#<field>` (in OpenBao, not in the map).
  - `--write`: `WROTE <path> (n fields)` or `SAME <path>`.
  - Both end with a summary line, and with `SAME-VALUE` groups: refs mapped to different fields that hold equal values, listed by reference, never by value or hash.

- [ ] **Step 1: Write `test-seed.sh`.** It covers `--lint` on fixture maps under `openbao/seed/testdata/`, and the value-shape cases through a scratch KV mount `kv-seedtest/` on the live cluster:
  - one valid map;
  - one with a repeated `(path, field)`;
  - one with a source used twice;
  - a fixture SOPS file (encrypted to a throwaway age key in `/dev/shm`) holding a multi-line PEM, a JSON blob, a value with a trailing newline and a `data:` (base64) key.

  The test writes it with `--write`, expects `--check` to report `OK` for every field, and deletes the scratch mount at the end. Expected now: FAIL (no `seed.sh`).
- [ ] **Step 2: Implement `seed.sh`.**
  - **Reading values:** Bitwarden values come from the same `bw serve` GET: `.data.fields[] | select(.name==P).value`, `.data.login.username|password` or `.data.notes`. SOPS values come from `sops -d --output-type json`, base64-decoding `data:` keys.
  - **Writing:** each path is one `bao kv put -mount=kv <path> @/dev/shm/<tmp>.json`, written only when the stored version differs. The tmp file is mode 0600 and removed by a trap.
  - **`whole` entries:** the decrypted document is the data object as is.
  - **`--check`:** compares bytes in memory.
  - **Test hook:** `KV_MOUNT` overrides `kv` for the test.
- [ ] **Step 3: Run the tests.** Run: `bash openbao/seed/test-seed.sh`, then `just openbao seed --lint`. Expected: every case PASS, scratch mount gone, and `map OK` for the real map. The lint checks that every entry has `path` plus `field`+`from` or `whole`, that no `(path, field)` repeats, and that no source appears twice.
- [ ] **Step 4: Fold duplicates.** Run `just openbao seed --check`. For each `SAME-VALUE` group, decide whether it is one value (move the extra refs into `also` on one entry, under `shared/` if the namespaces differ) or a coincidence (leave it), and ledger each decision. Commit the map changes.
- [ ] **Step 5: Seed.** Run `just openbao seed --write`, then `--check`. Expected:
  - every field `OK`, no `ALSO-DIFF`, no `EXTRA` except `infra/canary`;
  - a second `--write` prints only `SAME`;
  - for each `whole` entry, `bao kv get -format=json kv/<path> | jq -S .data.data` equals `sops -d --output-type json <file> | jq -S .`, compared in a pipe.
- [ ] **Step 6: README.** Add a "Secrets in OpenBao" section covering:
  - the KV layout;
  - how to add a secret (write it with `bao kv put`, then reference it with `remoteRef.key`/`property`);
  - that `map.yaml` is a record of the migration, not a source of truth after plan 3;
  - the app admin logins kept in both Vaultwarden and OpenBao: Grafana, Harbor, Stalwart, Bulwark, torn-tracker.
- [ ] **Step 7: Commit.** `feat(openbao): seed OpenBao from Vaultwarden and SOPS`.

### Task 3: The store and the gatus canary

**Files:**
- Create: `kubernetes/apps/external-secrets/external-secrets/app/clustersecretstore-openbao.yaml`
- Modify: that directory's `kustomization.yaml`; `kubernetes/apps/observability/gatus/app/external-secret.yaml`
- Create: `openbao/secret-hash.sh`; modify `openbao/mod.just` (recipe `secret-hash`)

**Interfaces:**
- Consumes: Task 2's seeded paths; plan 1's role `external-secrets` and the `openbao-auth-delegator` ClusterRoleBinding.
- Produces:
  - `ClusterSecretStore/openbao`.
  - `just openbao secret-hash snapshot <ns>` and `just openbao secret-hash compare <ns>`. They store, per ExternalSecret target Secret in `<ns>`, the sha256 of `jq -S .data` in `~/.cache/openbao-flip/<ns>.sha256` (mode 0600). `compare` prints `SAME <secret>`, `CHANGED <secret>` or `GONE <secret>` and exits 1 on anything but `SAME`.
  - A refresh check: `just openbao secret-hash refreshed <ns>` lists any ExternalSecret that is not Ready or whose `status.refreshTime` is older than its last spec change.

- [ ] **Step 1: Write `secret-hash.sh`.** It only ever pipes Secret data into `sha256sum`. Test: `snapshot observability`, then `compare observability` prints only `SAME` lines.
- [ ] **Step 2: Add the store.** Apply the PR's Kustomization, then check `kubectl get clustersecretstore openbao`. Expected: Ready `True`, "store validated".
- [ ] **Step 3: Flip gatus.** `secret-hash snapshot observability`. In `gatus/app/external-secret.yaml`, point each entry at `openbao` with its path and field from the map. Open the PR, merge it after Olli's go-ahead, then run `just kube sync-es`. Expected:
  - `compare observability` prints `SAME` for every Secret;
  - `refreshed observability` is empty;
  - Gatus serves its endpoints;
  - `bao list sys/leases/lookup/auth/kubernetes/login` shows the controller's logins.
- [ ] **Step 4: Prove Review Focus 1.** Note the node the External Secrets controller runs on and force-sync gatus. Then cordon that node, delete the controller pod and wait for it to start on another node. Force-sync again and check the ExternalSecret's sync time moves forward. Uncordon. Expected: both syncs succeed.
- [ ] **Step 5: Prove Review Focus 2.** `systemctl stop openbao` on two nodes, then force-sync gatus. Expected: the ExternalSecret reports an error, `compare observability` still prints `SAME` and Gatus keeps working. Start both nodes and wait for `just openbao status` to show three voters. Force-sync again. Expected: Ready, `SAME`.
- [ ] **Step 6: Commit.** The store, the gatus change and `secret-hash.sh` go in one PR: `feat(openbao): add the store and flip gatus`.

### Task 4: The repoint tool

**Files:**
- Create: `openbao/seed/repoint.sh`, `openbao/seed/test-repoint.sh`, fixtures under `openbao/seed/testdata/repoint/`
- Modify: `openbao/mod.just` (recipe `repoint <dir|file>…`)

**Interfaces:**
- Consumes: Task 1's map; `ClusterSecretStore/openbao`.
- Produces: `just openbao repoint <paths…>`. It rewrites in place every ExternalSecret and ClusterExternalSecret it finds:
  - every `secretStoreRef`/`sourceRef.storeRef` naming `bitwarden-fields`, `bitwarden-login` or `bitwarden-notes` becomes `name: openbao`;
  - each `remoteRef.key: <uuid>` + `property: <p>` becomes `key: <path>` + `property: <field>`, found through `from` or `also`.

  It edits lines, so comments, anchors, ordering and indentation survive. It exits 1, changing nothing, if any reference is not in the map.

- [ ] **Step 1: Write `test-repoint.sh` with fixtures.** Cover:
  - a spec-level `secretStoreRef`;
  - per-entry `sourceRef.storeRef`;
  - a ClusterExternalSecret;
  - a templated ExternalSecret;
  - a login `username`/`password` pair;
  - the `note` property;
  - a ref only reachable through `also`;
  - an unmapped ref (expects exit 1 and an unchanged file);
  - an already-repointed file (expects no change).

  Each fixture has its expected output alongside. Expected now: FAIL.
- [ ] **Step 2: Implement `repoint.sh`.** It reads the map once with `yq -o json`, then edits each file with awk.
- [ ] **Step 3: Run the tests.** Run: `bash openbao/seed/test-repoint.sh`. Expected: every case PASS. Also run `just openbao repoint kubernetes/apps/observability/gatus`. Expected: no change, since gatus was flipped by hand in Task 3 and the tool must agree with that edit.
- [ ] **Step 4: Commit.** `feat(openbao): add the ExternalSecret repoint tool`.

### Task 5: Flip the homeops namespaces

**Files:**
- Modify: ExternalSecrets under `kubernetes/apps/` (63 live objects), then `kubernetes/apps/external-secrets/external-secrets-namespace/app/cluster-external-secrets.yaml`.

**Interfaces:**
- Consumes: Tasks 3 and 4.
- Produces: no homeops-sourced ExternalSecret references a Bitwarden store.

One PR per batch, in this order:
1. observability and tools and default
2. media
3. database, mail and matrix
4. storage, network, security, flux-system and torn-tracker
5. the client namespaces' homeops parts: gpro, kyronautopalvelu, medikabalans, leo-cal, paikky, ruoka, ruskonkesateatteri
6. the two ClusterExternalSecrets, which reach every namespace

For each batch:
- [ ] **Step 1: Snapshot.** `just openbao secret-hash snapshot <ns>` for every namespace in the batch. For batch 6, every namespace that has an `alertmanager-*` copy.
- [ ] **Step 2: Repoint and lint.** `just openbao repoint <the batch's app dirs>`, then `yamllint` and `kubeconform` on the changed files. Review the diff: only store names, keys and properties change.
- [ ] **Step 3: PR, merge, sync.** Merge after Olli's go-ahead, wait for the Kustomizations to reconcile, then run `just kube sync-es`.
- [ ] **Step 4: Verify.** For every namespace in the batch, `compare <ns>` prints only `SAME`, and `refreshed <ns>` is empty. If anything is `CHANGED` or `GONE`, revert the batch's PR before looking further.

After batch 6, run `kubectl get externalsecrets -A -o json` and filter with jq for any data entry whose store is `bitwarden-*`. Expected: only the 14 ExternalSecrets from the four site repos.

### Task 6: Flip the Drupal site repos

**Files (each in its own repo):** the ExternalSecrets under `deploy/k8s/overlays/main` in `leo-cal`, `paikky`, `ruoka-admin` and `ruskonkesateatteri`. The first three have WSL working copies in `~/Sites` (`leo_cal`, `ruoka-admin`, `ruskonkesateatteri`); clone `paikky` from Forgejo.

**Interfaces:**
- Consumes: Task 4's tool, run with the homeops map against the site repo's files.
- Produces: no ExternalSecret anywhere references a Bitwarden store.

- [ ] **Step 1: Per repo.**
  1. Pull its default branch fresh and snapshot its namespace.
  2. Run `just openbao repoint <site repo>/deploy/k8s` from homeops, and check the diff.
  3. Open a PR on that repo's Forgejo and merge it after Olli's go-ahead, waiting for its CI.
  4. Reconcile its `*-main` Kustomization and run `sync-es`.
  5. `compare` must print only `SAME`.
- [ ] **Step 2: Sweep.** Run the same jq filter as at the end of Task 5. Expected: nothing.

### Task 7: Replace the SOPS files under `kubernetes/`

**Files:**
- Delete: the 24 in-scope `*.sops.yaml` under `kubernetes/apps/` and `kubernetes/components/alerts/github-status/`, and `kubernetes/components/sops/cluster-secrets.sops.yaml`.
- Create: one `external-secret.yaml` (or an addition to an existing one) per replaced Secret, with the same target name and keys. Update each directory's `kustomization.yaml`.

**Interfaces:**
- Consumes: Task 2's seeded SOPS paths; `secret-hash`.
- Produces: only `bitwarden-eso-provider/app/secret.sops.yaml` is left under `kubernetes/`.

- [ ] **Step 1: SOPS canary on `observability/gatus/app/secret.sops.yaml`.**
  1. Snapshot `observability`.
  2. **PR A:** add the annotation `kustomize.toolkit.fluxcd.io/prune: disabled` to the SOPS Secret with `sops set`, so its MAC stays valid. Merge and reconcile, then check the live Secret carries the annotation.
  3. **PR B:** delete the SOPS file and add an ExternalSecret named `gatus-edge-secret`, with the same keys, on `openbao`. Merge and reconcile.

  Expected:
  - the Secret is never deleted (watch `kubectl get secret -w` through the reconcile);
  - External Secrets adopts it: an ownerReference to the ExternalSecret appears;
  - `compare observability` prints `SAME`.

  If adoption fails, rule and ledger the alternative before going further (`creationPolicy: Merge`, then switching to `Owner`).
- [ ] **Step 2: The rest, in batches.** Use the two-PR pattern from Step 1, with the same batches as Task 5. Special cases:
  - **`flux-system`'s `flux-webhook` and `flux-image-automation-ssh`:** these go last and alone, and only once `flux get sources git -A` is Ready before and after.
  - **`storage/kopiur/repository`'s `kopiur-volsync-credentials`:** after its flip, run `just kube snapshot` for one app and check that the snapshot completes.
  - **`components/alerts/github-status`:** the component lands in several namespaces, so snapshot each of them.
- [ ] **Step 3: Delete `cluster-secrets`.** Delete `kubernetes/components/sops/cluster-secrets.sops.yaml` in its own PR. Check first: `grep -rn cluster-secrets kubernetes/` finds no reference, and nothing uses `substituteFrom`.
- [ ] **Step 4: Sweep.** Run `git ls-files 'kubernetes/**/*.sops.yaml'`. Expected: only `kubernetes/apps/external-secrets/bitwarden-eso-provider/app/secret.sops.yaml`. Every snapshotted namespace prints only `SAME`.

### Task 8: Settle and record

**Files:**
- Modify: `openbao/README.md`, `AGENTS.md` (Secrets and ExternalSecret conventions: new ExternalSecrets use `openbao`; SOPS is legacy until plan 3)

- [ ] **Step 1: A day later, check the steady state.**
  - every ExternalSecret is Ready and refreshed within the last 70 minutes;
  - `bao list sys/leases/lookup/auth/kubernetes/login | wc -l` stays under 300, from about 130 ExternalSecrets with 10-minute tokens;
  - the snapshot timer and `BAO_SNAPSHOT_CHECK=1 just openbao smoke` are green;
  - the Bitwarden stores are still Ready but referenced by nothing.
- [ ] **Step 2: Docs.**
  - **AGENTS.md:** the ExternalSecret conventions now say `ClusterSecretStore` `openbao`, with `remoteRef.key: <namespace>/<app>` or `shared/<name>`. The Bitwarden stores are listed as retiring.
  - **README:** gains the flip record (dates, PRs) and a "what plan 3 removes" list.
- [ ] **Step 3: Commit.** `docs(openbao): record the cluster migration`.

---

## Done for plan 2

- No ExternalSecret, in homeops or any site repo, references `bitwarden-fields`, `bitwarden-login` or `bitwarden-notes`.
- `just openbao seed --check` prints only `OK` (plus `EXTRA infra/canary`).
- Under `kubernetes/`, only the Bitwarden provider's own SOPS file is left.
- Every flipped namespace's `secret-hash compare` was `SAME`, and nothing was rotated.
- Plan 3 and the rotation plan are written next.
