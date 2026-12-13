# OpenBao: Retire SOPS and Bitwarden Implementation Plan (plan 3 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The Talos, forge, vps and bootstrap recipes read their secrets from OpenBao, every value is stored once, and SOPS, `bitwarden-eso-provider`, the Bitwarden stores and the migrated Vaultwarden items are gone.

**Architecture:** One helper, `openbao/infra-get.sh`, reads `kv/infra/<name>` and adds the fields `openbao/infra-refs.yaml` points at other KV paths, so a value that two consumers share lives at one path. It prints the merged document in the shapes the recipes need (YAML for minijinja, one raw field, or shell assignments), and each recipe swaps `sops -d …` for it. `openbao/infra-check.sh` proves the helper's output equals the decrypted SOPS file key for key, before and after the duplicates are folded and again before each recipe switches. Once every consumer reads OpenBao, the SOPS files, the Bitwarden provider and the seed tooling are deleted.

**Tech Stack:** OpenBao 2.7.3 (KV v2 at `kv/`), bash, jq, yq 4, minijinja-cli, talosctl, kubectl, Flux, External Secrets 2.0 (Vault provider), Vaultwarden `bw serve` (in the `bitwarden-eso-provider` pod, until Task 6 removes it).

**Spec:** `docs/superpowers/specs/2026-12-12-openbao-secrets-design.md` (sections Off-cluster consumers, Bootstrap, Anti-goals; migration phases 6–7). Plan 1: `docs/superpowers/plans/2026-12-12-openbao-stand-up.md` (#2261). Plan 2: `docs/superpowers/plans/2026-12-13-openbao-migrate-cluster.md` (#2263–#2285); its removal list is in `openbao/README.md` under "What plan 3 removes".

**Later plans:** a rotation plan gives new values to everything still open on the December post-quantum list, each now one OpenBao write. The list lives in the uncommitted `docs/superpowers/specs/2026-12-03-sops-post-quantum-design.md` and must not be copied into this repo.

## Global Constraints

- Plan 3 starts once plan 2's Task 8 step 1 (the steady-state check, due 2026-12-14) has passed.
- **No rotation in this plan.** Values move unchanged, so every switch is proven by equal hashes.
- **One copy per value** (Olli, 2026-12-13): a value that `kv/infra/*` shares with another consumer is read from one path. The fold list:

  | Field the recipes read | Read from |
  |---|---|
  | `talos.harbor_robot_secret`, `forge.harbor_robot_password`, `forge.harbor_password` | `shared/harbor#robot_secret` |
  | `forge.edge_cloudflare_dns_token` | `shared/cloudflare-dns#api_token` |
  | `forge.edge_dns_tsig_algorithm` | `shared/technitium-tsig#tsig_algorithm` |
  | `forge.edge_oidc_client_id`, `forge.edge_oidc_client_secret`, `forge.edge_oidc_encryption_secret` | `shared/traefik-oidc#client_id`, `#client_secret`, `#encryption_secret` (new; moved from `network/traefik` `username`, `password`, `OIDC_ENCRYPTION_SECRET`) |
  | `forge.edge_gatus_token` | `shared/gatus-edge#token` (new; moved from `observability/gatus#GATUS_EDGE_TOKEN`) |
  | `forge.cloudflare_account_id` | `shared/cloudflare-account#account_id` (new; moved from `default/homepage#HOMEPAGE_VAR_CLOUDFLARED_ACCOUNTID`) |

- `forge.gh_com_readonly_pat` and `forge.github_mirror_pat` stay two fields, though they hold the same value today. `GH_COM_TOKEN` is exposed to pull_request workflows and must be a read-only PAT (`forge/setup-forgejo.sh`), so folding them would make the overlap permanent. Replacing it with a real read-only PAT is rotation work, outside this plan.
- The field names the templates and `forge/setup-forgejo.sh` read do not change. The helper rebuilds the exact key set of today's SOPS files.
- `archive/` is deleted (Olli, 2026-12-13). Git history keeps it.
- KV writes go through a 0600 file in `/dev/shm` passed as `@file`, or through stdin. No value is printed, committed, logged, passed on argv or written to the workstation disk. A hash of a value or document may be printed.
- Off-cluster recipes run as the admin (`~/.vault-token` from `bao login -method=oidc`, or `BAO_TOKEN` from the `breakglass` userpass during a rebuild). `eso-read` keeps its deny on `kv/{data,metadata}/{infra,cluster}/*`.
- Every change lands through a Forgejo PR, cut from a freshly pulled `main` and rebased before merge. Recipes that push to hosts (`just forge apply-*`, `just vps apply`, `just talos apply-node`) run only from a branch rebased onto `origin/main`.
- Run tools in WSL: `wsl.exe -d Ubuntu --exec bash -lc '…'`. `bao` needs `BAO_ADDR=https://bao.vaderrp.com:8200`, which every script defaults.
- Shell: bash, `set -euo pipefail`, 4-space indent, ShellCheck clean (`.shellcheckrc`). Conventional Commits, lowercase descriptions, no AI attribution lines.

## Review Focus

1. **OpenBao refuses a read halfway through a recipe** (expired token, a node down, a typo in the refs file). Today `sops -d … | minijinja-cli … | ssh … 'cat > file'` still runs `ssh` and stages an empty or partial file; with OpenBao an expired token makes that likely, and an empty `wg0.conf` or Traefik config would install. Every switched recipe must fail before anything reaches a host. Pinned in Task 2 (the helper prints nothing and exits non-zero on any failed read) and Task 3 (each recipe runs `infra-get.sh <name> --check` first; a run with `BAO_TOKEN=invalid` stops before `ssh`).
2. **Values that are not one plain line**: multi-line PEM keys in `infra/talos`, the forge signing key, values with quotes, `#`, `: `, leading spaces or a trailing newline, and strings YAML reads as other types (`yes`, `null`, `0123`, `1e3`). Each must reach minijinja as the same string, byte for byte. Pinned in Task 2 by fixtures through a fake `bao`, and by `infra-check.sh` (key-for-key hash against SOPS).
3. **A rebuild with no cluster**: bootstrap reads OpenBao as `breakglass` before Kubernetes exists. Pinned in Task 4 by rendering every node's Talos config with a `breakglass` token in `BAO_TOKEN` (not `~/.vault-token`) and comparing hashes.
4. **A stray encrypted file after the `decryption:` stanzas go**: Flux would apply `ENC[…]` strings and the whole Kustomization would fail. Pinned in Task 7 by `git ls-files '*.sops.yaml'` and a grep for `sops:` metadata, both empty, before the PR, and by Konflate showing no resource other than Kustomization specs changing.
5. **Something still reads a Bitwarden store when the provider goes**: an ExternalSecret, ClusterExternalSecret or PushSecret on `bitwarden-*` would go NotReady. Pinned in Task 6 by counting every reference to a `bitwarden-*` store across those kinds (expected 0) before the PR, and the not-Ready ExternalSecret count (expected unchanged) after.

---

### Task 1: Move the three app-held shared values to `kv/shared/`

The Traefik OIDC client, the Gatus edge token and the Cloudflare account id are read by forge as well as by one app each. Copy them to `shared/` paths, repoint the three ExternalSecrets, and once the target Secrets are proven unchanged, remove the old fields.

**Files:**
- Modify: `kubernetes/apps/network/traefik/app/external-secret-oidc.yaml` (3 refs)
- Modify: `kubernetes/apps/observability/gatus/app/external-secret.yaml` (the `GATUS_EDGE_TOKEN` ref)
- Modify: `kubernetes/apps/default/homepage/app/external-secret.yaml` (the `HOMEPAGE_VAR_CLOUDFLARED_ACCOUNTID` ref)

**Interfaces:**
- Produces: `kv/shared/traefik-oidc` {`client_id`, `client_secret`, `encryption_secret`}, `kv/shared/gatus-edge` {`token`}, `kv/shared/cloudflare-account` {`account_id`}, which Task 2's refs file reads.

- [ ] **Step 1: Confirm nothing else reads the fields being moved**

Run: `git grep -n -A1 -E 'key: (network/traefik|observability/gatus|default/homepage)$' -- kubernetes | grep -E 'property: (username|password|OIDC_ENCRYPTION_SECRET|GATUS_EDGE_TOKEN|HOMEPAGE_VAR_CLOUDFLARED_ACCOUNTID)$'`
Expected: exactly the five refs listed above (3 in `external-secret-oidc.yaml`, 1 in gatus, 1 in homepage). Note that `network/traefik` has other fields `external-secret.yaml` reads; they stay.

- [ ] **Step 2: Snapshot the three namespaces**

Run: `just openbao secret-hash snapshot network`, then the same for `observability` and `default`.
Expected: each prints its snapshot count, with no error.

- [ ] **Step 3: Copy the values**

For each new path, build the JSON document from the source path's fields with jq into a 0600 file under `/dev/shm`, `bao kv put -mount=kv <path> @<file>`, then delete the file. Field mapping as in the Global Constraints table.

- [ ] **Step 4: Prove the copies equal their sources**

For each of the five fields compare `sha256sum` of `bao kv get -format=json` → `jq -j '.data.data.<field>'` on source and destination.
Expected: five equal pairs.

- [ ] **Step 5: Repoint the ExternalSecrets**

Change only `remoteRef.key` and `remoteRef.property`: traefik `network/traefik`→`shared/traefik-oidc` with `username`→`client_id`, `password`→`client_secret`, `OIDC_ENCRYPTION_SECRET`→`encryption_secret`; gatus `observability/gatus#GATUS_EDGE_TOKEN`→`shared/gatus-edge#token`; homepage `default/homepage#HOMEPAGE_VAR_CLOUDFLARED_ACCOUNTID`→`shared/cloudflare-account#account_id`. `secretKey` stays.

- [ ] **Step 6: Lint, commit, PR**

Run: `yamllint` on the three files, then the repo's kubeconform command from `AGENTS.md`.
Expected: no errors.

```bash
git add kubernetes/apps/network/traefik/app/external-secret-oidc.yaml kubernetes/apps/observability/gatus/app/external-secret.yaml kubernetes/apps/default/homepage/app/external-secret.yaml
git commit -m "refactor(openbao): read the shared OIDC client, Gatus edge token and Cloudflare account id from kv/shared"
```

Open the PR on Forgejo, wait for Konflate and the Lint checks, merge on green.

- [ ] **Step 7: Prove the target Secrets are unchanged**

After Flux applies the merge: `just kube sync-es`, then `just openbao secret-hash refreshed <ns>` and `just openbao secret-hash compare <ns>` for network, observability and default.
Expected: every ExternalSecret refreshed after the merge; every Secret SAME.

- [ ] **Step 8: Remove the old fields**

For `network/traefik`, `observability/gatus` and `default/homepage`: read the document into `/dev/shm`, `jq 'del(...)'` the moved fields, `bao kv put -mount=kv <path> @<file>`. Then force a refresh and compare again.
Expected: `secret-hash compare` SAME for all three namespaces; `bao kv get` of each path no longer lists the moved fields.

---

### Task 2: The infra helper, the refs file and the fold

**Files:**
- Create: `openbao/infra-get.sh`
- Create: `openbao/infra-refs.yaml`
- Create: `openbao/infra-check.sh`
- Create: `openbao/test-infra-get.sh`
- Modify: `openbao/mod.just` (recipes `infra` and `infra-check`)

**Interfaces:**
- Consumes: the `shared/*` paths from Task 1; `kv/infra/{talos,forge,vps}` as plan 2 seeded them (whole SOPS documents, every value a string).
- Produces:
  - `openbao/infra-refs.yaml`: a map `<name>: {<field>: <path>#<field>}` holding exactly the fold list from the Global Constraints.
  - `bash openbao/infra-get.sh <name>`: the merged document as one YAML line per field, `<key>: <JSON-encoded string>` (a JSON string is a valid YAML double-quoted scalar, so this concatenates with other YAML, which the edge recipe needs).
  - `bash openbao/infra-get.sh <name> --json`: the merged document as one JSON object.
  - `bash openbao/infra-get.sh <name> --env`: one `<key>=<shell-quoted value>` line per field (jq `@sh`), for `source <(…)`.
  - `bash openbao/infra-get.sh <name> --check`: reads everything, prints nothing, exit 0.
  - `bash openbao/infra-get.sh <name> <field>`: that field's value raw, with no added newline (`jq -j`).
  - In every mode the helper exits non-zero with **empty stdout** if any read fails, if a ref target is missing, or if a field the refs file names is also present in `kv/infra/<name>` (message: `infra-get: <name>.<field> is folded into <path>#<field>; remove it from kv/infra/<name>`).
  - `bash openbao/infra-check.sh`: for each of talos, forge, vps, compares `sha256sum` of `sops decrypt --output-type json <name>/secrets.sops.yaml | jq -S .` and of `infra-get.sh <name> --json | jq -S .`, printing `SAME <name>` or `DIFF <name> <keys that differ or are missing>`. Exit 1 on any DIFF.
  - `bash openbao/infra-check.sh --fold`: for each ref whose field is still in `kv/infra/<name>`, compares hashes of the two values; if every pair is equal, rewrites each infra document without those fields (one `bao kv put … @file` per document) and prints `FOLDED <name>.<field> -> <path>#<field>`; if any pair differs, prints `DIFFERS …` for each and writes nothing.
  - `just openbao infra <name> *args` and `just openbao infra-check *args` wrap the two scripts.

- [ ] **Step 1: Write the failing tests**

`openbao/test-infra-get.sh` puts a fake `bao` first on `PATH`. It answers `token lookup` and `kv get -format=json` from fixture JSON in a temp dir, and fails (exit 2, "No value found" on stderr) for an unknown path. It needs no OpenBao. Cases, each with `expect` lines in the style of `openbao/seed/test-seed.sh`:
- YAML mode round-trips through `yq -o json` to the same object as the fixtures, for values: a multi-line PEM with a trailing newline, `a "quoted" #value: x`, `  leading spaces`, `yes`, `null`, `0123`, `1e3`, and a non-ASCII string.
- The YAML output concatenated with a routes-style YAML fragment parses as one document holding both.
- A ref field appears with its target's value; the fixture `infra` document lacks it.
- A ref field that is also present in the infra fixture: exit non-zero, empty stdout, the `is folded into` message.
- A ref whose target path is missing: exit non-zero, empty stdout.
- `kv get` failing with exit 1 and `503` on stderr: exit non-zero, empty stdout.
- `--env`: `source`d in a subshell, every variable equals its fixture value, including the multi-line one.
- `<field>` mode: output bytes equal the fixture value exactly (compare `sha256sum` with `printf '%s'` of the expected value).
- `--check`: prints nothing, exit 0; exit non-zero when a read fails.

- [ ] **Step 2: Run them and watch them fail**

Run: `bash openbao/test-infra-get.sh`
Expected: FAIL, `openbao/infra-get.sh` not found.

- [ ] **Step 3: Implement `openbao/infra-get.sh` and write `openbao/infra-refs.yaml`**

Read every source first into a `0700` temp dir under `/dev/shm` (`umask 077`, so files are `0600`; removed on exit); print only after every read succeeded, so a failure leaves stdout empty. Parse the refs file with `yq -o json`.

- [ ] **Step 4: Run the tests until they pass**

Run: `bash openbao/test-infra-get.sh`
Expected: every case PASS, final line `all passed`.

- [ ] **Step 5: Implement `openbao/infra-check.sh` and the two recipes**

- [ ] **Step 6: Check the helper against SOPS before folding**

Run: `just openbao infra-check`
Expected: exit 1. talos and forge fail with the `is folded into` message (their documents still hold the ref fields); vps prints `SAME vps`.

- [ ] **Step 7: Fold**

Run: `just openbao infra-check --fold`
Expected: 10 `FOLDED` lines (talos 1, forge 9), no `DIFFERS`.

- [ ] **Step 8: Check again after the fold**

Run: `just openbao infra-check`
Expected: `SAME talos`, `SAME forge`, `SAME vps`, exit 0.

- [ ] **Step 9: ShellCheck, commit, PR**

Run: `docker run --rm -v "$PWD:/mnt" -w /mnt koalaman/shellcheck:stable openbao/infra-get.sh openbao/infra-check.sh openbao/test-infra-get.sh`
Expected: no output.

```bash
git add openbao/infra-get.sh openbao/infra-refs.yaml openbao/infra-check.sh openbao/test-infra-get.sh openbao/mod.just
git commit -m "feat(openbao): read infra documents with shared values folded in"
```

---

### Task 3: Talos, forge and vps recipes read OpenBao

**Files:**
- Modify: `talos/mod.just` (`render-config`, `machine-image`)
- Modify: `forge/mod.just` (every `sops` line: 22, 23, 33, 40, 41, 48–54, 57, 62)
- Modify: `vps/mod.just` (`apply`)
- Modify: `forge/setup-forgejo.sh` (header comment: env comes from `infra-get.sh forge --env`)
- Modify: comments naming SOPS as the source: `forge/apply-edge.sh:133,140,263,305,319`, `forge/config/edge/edge-selfcheck:66`, `forge/config/edge/dynamic.yaml.j2:2`, `forge/config/edge/selfcheck.env.j2:3`, `forge/config/edge/unifi-sync.env.j2:3`, `forge/apply-forgejo.sh:39`, `talos/machineconfig.yaml.j2:258`

**Interfaces:**
- Consumes: Task 2's `infra-get.sh` modes.
- Mapping: `sops -d X/secrets.sops.yaml` → `bash {{ justfile_dir() }}/openbao/infra-get.sh X` (YAML mode); `sops -d --extract '["k"]' …` → `infra-get.sh forge k`; `sops exec-env … 'bash setup-forgejo.sh'` → a `#!/usr/bin/env bash` recipe with `set -euo pipefail` that writes `infra-get.sh forge --env` to a `0600` file in a `0700` `/dev/shm` dir (removed on exit), then runs `set -a; source "$file"; set +a; bash …/setup-forgejo.sh`. Not `source <(…)`: bash ignores a failed process substitution there, and `setup-forgejo.sh` would run with empty values. Each recipe that pushes to a host starts with `bash …/openbao/infra-get.sh <name> --check`. `render-config` reads `infra-get.sh talos` once into a `0600` file in a `0700` `/dev/shm` dir (removed on exit) and feeds both minijinja calls from it: today the second read sits inside `@<(…)`, whose exit status `pipefail` ignores, so a failed read there would render an empty `privateKey` on talos4–talos7 and the patch would still succeed.

- [ ] **Step 1: Record the baseline renders on `main`**

On a clean checkout of `origin/main`, for each node in `talos/nodes/*.yaml.j2` run `just talos render-config <node> | sha256sum`; for each `minijinja-cli` pipeline and each `--extract` in `forge/mod.just` and `vps/mod.just`'s `apply`, run it with the `| ssh …` tail replaced by `| sha256sum`. Save the `<target> <hash>` lines to `~/.cache/openbao-plan3/renders.main` (0600).
Expected: one line per node (7) and per forge/vps target, no errors.

- [ ] **Step 2: A recipe with an invalid token stops before ssh (failing check)**

Run: `BAO_TOKEN=invalid just vps apply 2>&1 | head -5` with `VPS_HOST=root@127.0.0.1` so nothing can reach the real host.
Expected on `main`: decryption succeeds whatever the token, and the run fails only at `ssh` to 127.0.0.1. Nothing checks OpenBao yet.

- [ ] **Step 3: Switch the recipes**

Apply the mapping to every listed line, add the `--check` first line to `forge` `apply-forgejo`, `apply-runner*`, `apply-agy*`, `apply-edge`, `setup`, `vps apply` and the Talos `render-config`, and update the comments.

- [ ] **Step 4: Prove the renders are unchanged**

Repeat Step 1's commands on the branch into `renders.branch` and `diff` the two files.
Expected: no difference.

- [ ] **Step 5: Prove a refused read stops the recipe**

Run: `BAO_TOKEN=invalid VPS_HOST=root@127.0.0.1 just vps apply` and `BAO_TOKEN=invalid just talos render-config talos1`. The forge recipes hard-code their host IPs, so don't run them with a bad token. Instead run `grep -A2 -E '^(apply-[a-z-]+|setup)( n)?:' forge/mod.just` and check that every recipe body starts with the `--check` line.
Expected: both runs exit non-zero at the `--check` line with a `permission denied` or `infra-get:` message, and no `ssh` or `scp` runs. Every forge recipe that pushes or runs setup starts with `--check`.

- [ ] **Step 6: Talos dry run**

For each node: `just talos render-config <node> | talosctl -e <node> -n <node> apply-config --dry-run -f /dev/stdin`.
Expected: `Dry run summary` with no config changes on all 7 nodes.

- [ ] **Step 7: ShellCheck, commit, PR, merge**

```bash
git add talos forge vps
git commit -m "feat(openbao): talos, forge and vps recipes read secrets from OpenBao"
```

- [ ] **Step 8: Apply the edge from the merged main**

After merge, from a fresh `main`: `just forge apply-edge`.
Expected: the run ends with the edge self-check green, and `curl -sI https://forgejo.vaderrp.com` answers 200; Traefik, lego and the DNS sync units report no config change.

---

### Task 4: Bootstrap reads OpenBao

**Files:**
- Create: `openbao/deploy-key-secret.sh`
- Modify: `bootstrap/mod.just` (`default` stage list, `resources`)
- Delete: `scripts/bootstrap-apps.sh` (nothing calls it; it applies the deleted `components/common/sops` files)

**Interfaces:**
- Consumes: `kv/cluster/flux-deploy-key` {`identity`, `identity_pub`, `known_hosts`}; `just openbao repoint-k8s`.
- Produces: `bash openbao/deploy-key-secret.sh`: prints the `flux-system/flux-system` Secret manifest with `stringData` keys `identity`, `identity.pub`, `known_hosts`, or exits non-zero with empty stdout.
- New stage order: `default: bao talos kube (kubeconfig "node") wait namespaces resources crds apps kubeconfig openbao`. `openbao` runs last because `repoint-k8s` refuses any server but `https://cluster.vaderrp.com:6443`, and `kubeconfig "node"` points kubectl at the controller IP until the final `kubeconfig`; ExternalSecrets retry until it runs. `bao` defaults `BAO_ADDR` to `https://bao.vaderrp.com:8200` (nothing else in `just bootstrap` sets it), runs `bao token lookup`, and stops with "log in first: bao login -method=oidc, or -method=userpass username=breakglass during a rebuild" if it fails. `openbao` runs `just openbao repoint-k8s`. `resources` pipes `deploy-key-secret.sh` to `kubectl apply --server-side --field-manager bootstrap --force-conflicts -f -` and applies nothing from SOPS.

- [ ] **Step 1: Write the failing check**

Run: `bash openbao/deploy-key-secret.sh | yq -o json '.stringData | map_values(@base64)' | jq -S . | sha256sum` and the live `kubectl -n flux-system get secret flux-system -o json | jq -S '.data' | sha256sum` (the live Secret holds exactly those three keys).
Expected: the first fails (script missing).

- [ ] **Step 2: Implement `openbao/deploy-key-secret.sh`, then rerun Step 1**

Expected: equal hashes.

- [ ] **Step 3: Rework `bootstrap/mod.just` and delete `scripts/bootstrap-apps.sh`**

- [ ] **Step 4: Prove the rebuild path works as breakglass**

In a subshell: `export BAO_ADDR=https://bao.vaderrp.com:8200`, then `export BAO_TOKEN=$(bao login -method=userpass -no-store -token-only username=breakglass)` (two commands: in one `export`, the login would run before `BAO_ADDR` is set) (exported, so the child commands and `bao token revoke -self` use breakglass, not `~/.vault-token`) (password prompted, pasted from Vaultwarden), then `just bootstrap bao`, Step 1's `deploy-key-secret.sh | yq … | jq -S . | sha256sum` pipeline, and `just talos render-config <node> | sha256sum` for all 7 nodes. Revoke the token afterwards with `bao token revoke -self`.
Expected: the `bao` stage passes; the hashes equal Step 2's and Task 3's `renders.main`.

- [ ] **Step 5: Lint, commit, PR, merge**

```bash
git add openbao/deploy-key-secret.sh bootstrap/mod.just scripts/bootstrap-apps.sh
git commit -m "feat(bootstrap): log in to OpenBao and apply the Flux deploy key from it"
```

---

### Task 5: Delete the migrated Vaultwarden items

Needs `bw serve` in the `bitwarden-eso-provider` pod, so it runs before Task 6.

**Files:** none in git.

- [ ] **Step 1: List the migrated items**

From `openbao/seed/map.yaml`, list each distinct `bw:` UUID with its `item:` name and the KV path or paths it went to (46 items). Look up each item through `bw serve` (`GET /object/item/<id>`) and keep only its name, type, folder, which of `login.username`, `login.password`, `login.totp` and `notes` are set, its `fields[].name` list and its URI count; then name every part the map's `property` values do not cover as NOT MIGRATED. Write the list, without values, to `~/.cache/openbao-plan3/vw-items.txt`.
Expected: 46 lines.

- [ ] **Step 2: Olli picks the admin logins to keep (stop)**

Show Olli the list. He names the app admin logins that stay (the spec keeps "app admin logins"). An item with a NOT MIGRATED part is kept unless Olli says that part is dead: those values are in neither OpenBao nor git (2026-12-13: 22 of the 46 items have one). Record his list in the ledger.

Olli's answers for the 22 items with NOT MIGRATED parts (2026-12-13):

| Decision | Items |
|---|---|
| Keep in Vaultwarden | `harbor-secret`, `mail.erinko.fi`, `konflate-secret`, `Tainer`, `technitium.vaderrp.com`, `torn-tracker-secret` |
| Migrate the NOT MIGRATED parts (Step 3), then trash | `site-overview-secret`, `talos-pat` |
| Trash (leftovers dead) | `dragonfly-secret`, `matrix-synapse-secret`, `ruoka-secret`, `ruskonkesateatteri-secret`, `birdnet-go-secret`, `cloudflared-secret`, `gpro-secret`, `kometa-secret`, `leocal-secret`, `mariadb-secret`, `medikabalans-secret`, `s3.vaderrp.com (Varsity)`, `stalwart-secret`, `volsync-secret` |

His answers for the 24 fully migrated items (2026-12-13): keep `cloudnative-pg-secret`, `grafana-admin-secret` and `TrueNAS Backup Encryption`; trash the other 21 (`authentik-secret`, `bazarr-secret`, `radarr-secret`, `log-aggregator-secret`, `paikky-secret`, `prowlarr-secret`, `readarr-secret`, `sonarr-secret`, `spotarr-secret`, `traefik-oicd-secret`, `plex-secret` and the other 10 fields-only items). So 9 items stay, 35 go straight to the trash, and 2 are migrated and then trashed (46). Olli confirmed the two items that could hold a last copy: `ruoka-secret`'s admin password never worked (he logs in with drush from the pod and sets a new password when he needs one), and `s3.vaderrp.com (Varsity)` is dead because TrueNAS native S3 replaced Versity. Task 6 rewrites the comment at `forge/setup-forgejo.sh:117-122`, which names that item as the source of truth for the ruoka repo's `RUOKA_ADMIN_*` secrets. Say instead that the admin login comes from a drush login in the pod, and that the repo secrets are set by hand.

- [ ] **Step 3: Migrate the leftovers Olli kept**

Copy each NOT MIGRATED part into KV through a `0600` file in a `0700` `/dev/shm` dir, the same way as Task 1 Step 3, and add to existing documents with `bao kv patch`:
- `site-overview-secret`: fields `sg_key_kyronautopalvelu`, `sg_key_medikabalans`, `sg_key_leo_cal`, `sg_key_ruoka_admin`, `sg_key_ruskonkesateatteri` → `tools/site-overview`, same field names.
- `talos-pat`: `login.username` → `username`, `login.password` → `password`, and fields `github_package_read_pat`, `docker_username`, `forgejo_user` → `infra/talos-pat`, a new path. `infra/` because nothing in the cluster reads them, and `eso-read` denies it.

Run `just openbao secret-hash snapshot tools` first. After copying, compare `sha256sum` of each source and destination value, then force a refresh with `just kube sync-es` and run `just openbao secret-hash compare tools`.
Expected: equal pairs (5 for site-overview, 5 for talos-pat); `compare tools` SAME, because the ExternalSecret maps only its named fields.

- [ ] **Step 4: Move the rest to the trash**

For each item not kept: `DELETE /object/item/<id>` through `bw serve`. This soft-deletes; Vaultwarden keeps trashed items for 30 days.
Expected: one success per item; `GET /list/object/items` no longer returns them.

- [ ] **Step 5: Prove nothing in the cluster lost a value**

Run: `kubectl get externalsecret -A -o json | jq '[.items[] | select(.status.conditions[0].status != "True")] | length'` after `just kube sync-es`.
Expected: `0` (nothing reads Vaultwarden any more).

---

### Task 6: Retire `bitwarden-eso-provider`, the Bitwarden stores and the seed tooling

**Files:**
- Delete: `kubernetes/apps/external-secrets/bitwarden-eso-provider/` (ks, HelmRelease, OCIRepository, `push-secret-store.yaml`, `secret.sops.yaml`)
- Modify: `kubernetes/apps/external-secrets/kustomization.yaml` (drop `./bitwarden-eso-provider/ks.yaml`)
- Delete: `openbao/seed/` (map, inventory, seed, repoint, their tests and testdata; the map stays in git history)
- Modify: `openbao/mod.just` (drop `seed-inventory`, `seed`, `repoint`; keep `secret-hash`)
- Modify: the `ClusterSecretStoreNotReady` comment in the external-secrets PrometheusRule and the forgejo-runner `pvc.yaml:4` comment (plan 2 deferred minors), the `Bitwarden` comments left in 15 files under `kubernetes/apps` (`git grep -l -i bitwarden -- kubernetes/apps`), and `forge/setup-forgejo.sh:117-122` (`ruoka-secret` is trashed in Task 5; the new text is in Task 5 Step 2)

- [ ] **Step 1: Count every reference to a Bitwarden store**

Run: `kubectl get externalsecret,clusterexternalsecret,pushsecret -A -o json | jq '[.items[] | .. | objects | (.secretStoreRef?, .storeRef?, (.secretStoreRefs? // [])[]) | objects | .name | select(tostring | startswith("bitwarden-"))] | length'` (store references sit in `secretStoreRef`, `data[].sourceRef.storeRef` and a PushSecret's `secretStoreRefs[]`)
Expected: `0`.

- [ ] **Step 2: Record the not-Ready ExternalSecret count**

Run the Task 5 Step 5 command.
Expected: `0`.

- [ ] **Step 3: Delete the files, edit the recipes and comments, commit, PR, merge**

Konflate should show only the bitwarden-eso-provider Kustomization and its children removed.

```bash
git add -A kubernetes/apps openbao forge/setup-forgejo.sh
git commit -m "chore(external-secrets): remove bitwarden-eso-provider and the OpenBao seed tooling"
```

- [ ] **Step 4: Prove the stores and the provider are gone**

After Flux reconciles: `kubectl get clustersecretstore` and `kubectl -n external-secrets get deploy,secret | grep -i bitwarden`.
Expected: only `openbao` in the store list; no Bitwarden deployment or Secret. The not-Ready count from Step 2 is still `0`.

- [ ] **Step 5: Olli disables the ESO Vaultwarden account (stop)**

Olli disables the account `bitwarden-eso-provider` logged in with, in the Vaultwarden admin panel. Record it in the ledger.

---

### Task 7: Retire SOPS

**Files:**
- Delete: `talos/secrets.sops.yaml`, `forge/secrets.sops.yaml`, `vps/secrets.sops.yaml`, `bootstrap/forgejo-deploy-key.sops.yaml`, `.sops.yaml`, `openbao/infra-check.sh` (and the `infra-check` recipe)
- Modify: every file under `kubernetes/apps` with a `decryption:` stanza (76: 72 `ks.yaml` and 4 `app/resourceset.yaml` in leo-cal, paikky, ruoka-admin and ruskonkesateatteri) and `kubernetes/flux/cluster/ks.yaml` (3 stanzas, one inside the patch that adds it to every child Kustomization)
- Modify: `kubernetes/apps/flux-system/flux-instance/app/helmrelease.yaml` (drop the `--sops-age-secret=sops-age` patch)
- Modify: `.mise.toml` (drop `SOPS_AGE_KEY_FILE` and `aqua:getsops/sops`; keep `age` only if something else uses it, otherwise drop it too)
- Modify: `.forgejo/workflows/lint.yaml`, `.github/workflows/lint.yaml`, `AGENTS.md` (drop the `\.sops\.yaml$` kubeconform ignore), `.yamllint` (drop `*.sops.yaml`)
- Modify: `AGENTS.md` (Overview, directory tree, Talos config generation, Secrets, proper nouns, ks and ExternalSecret conventions: no SOPS or Bitwarden), `README.md` (5, 109), `forge/README.md` (21, 55, 190, 221, 242, 258), `openbao/README.md` (plan 3 record; seed paragraph gone)

- [ ] **Step 1: Prove nothing encrypted is left**

Run: `git ls-files -- '*.sops.yaml' ':!archive'` and `git grep -l -E '^sops:' -- ':!archive'` after deleting the five files.
Expected: both empty (`archive/` goes in Task 8).

- [ ] **Step 2: Remove the stanzas, the flag, the tooling lines and the docs**

Run afterwards: `git grep -n -i -E 'sops|age\.key' -- ':!archive' ':!docs'`
Expected: no matches except `.gitignore`'s `/age.key`, `.vscode/settings.json` (Olli's local editor file, left alone), the live `autoposter-sops` Secret name in `kubernetes/apps/media/autoposter/` (external-secret and HelmRelease; do not rename it), and the migration record in `openbao/README.md`. Any other match is a comment or doc line this task rewrites (the line numbers above are from 2026-12-13 and will drift).

- [ ] **Step 3: Lint, commit, PR**

Run yamllint, kubeconform and ShellCheck as in `AGENTS.md`.
Expected: clean. Konflate: only Kustomization specs, the four ResourceSets and the flux-instance HelmRelease change.

```bash
git commit -am "chore: retire SOPS"
```

- [ ] **Step 4: After merge, delete the live `sops-age` Secret**

Wait until `kubectl -n flux-system get deploy kustomize-controller -o json | jq '.spec.template.spec.containers[0].args'` no longer lists `--sops-age-secret`. Then `kubectl -n flux-system delete secret sops-age`, and `flux get ks -A | grep -v True`.
Expected: no Kustomization not Ready.

- [ ] **Step 5: Olli decides about `age.key` (stop)**

The age key still decrypts the SOPS files in public git history, whose values are unrotated until the rotation plan. Olli chooses: keep it offline (Vaultwarden attachment) until rotation finishes, or shred it now. Record the choice.

---

### Task 8: Delete `archive/`

**Files:**
- Delete: `archive/`
- Modify: any lint config or ignore that names `archive/` (`.yamllint`, the kubeconform commands, `.gitignore`), only where the entry exists

- [ ] **Step 1: Confirm nothing reads it**

Run: `git grep -n 'archive/' -- ':!archive' ':!docs'`
Expected: only lint or ignore entries.

- [ ] **Step 2: Delete, drop the entries, lint, commit, PR, merge**

```bash
git rm -r -q archive
git commit -am "chore: delete archive"
```

Expected: Konflate reports 0 resources changed.

---

## Closing check

- `git grep -n -i -E 'sops|bitwarden' -- ':!docs'`: no matches outside `.gitignore`, `.vscode/settings.json`, the `autoposter-sops` Secret name in `kubernetes/apps/media/autoposter/`, the migration record in `openbao/README.md` and `forge/setup-forgejo.sh:28` (the mirror of the private `bitwarden-eso-provider` repo, which stays until Olli archives that repo).
- `kubectl get externalsecret -A` all Ready; `kubectl get clustersecretstore` lists only `openbao`.
- `just talos render-config talos1 | sha256sum` still matches `renders.main`.
- Update the `project_openbao` memory: plan 3 done, what remains (rotation).
