# Versity → TrueNAS native S3 migration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the versitygw app `s3` with the TrueNAS 27 native S3 service (`s3d`) behind the same endpoint, `https://s3.vaderrp.com:9000`, with the same secrets. Consumers change only their access key ID, which they switch inside the cutover freeze.

**Architecture:** Native S3 first runs beside Versity on `192.168.7.198:9010`. Its buckets are datasets under `Nakkiallas/s3native`, and every Versity account becomes a local user holding the same secret under a new native-generated access key ID. Native refuses Versity's IDs, which are lowercase and short. rclone on TrueNAS pre-copies all 7 buckets. In a short freeze, Versity moves off `:9000` to `:9003`, a catch-up `rclone sync` runs, and native takes over `:9000`. Versity stays stopped with its data intact for a soak week as the rollback path, then is decommissioned.

**Tech Stack:** TrueNAS 27 `midclt` (`s3.*`, `s3.accesskey.*`, `sharing.s3.*`, `user.*`, `app.*`), rclone on TrueNAS, aws-cli in WSL Docker, kubectl/flux, `just kube volsync`.

**Spec:** No separate spec; the decision was made in conversation on 2026-12-03. Baseline: [2026-09-28-minio-to-versity-s3-design.md](../specs/2026-09-28-minio-to-versity-s3-design.md) (the September cutover pattern). Native test method: [2026-11-01-truenas-native-s3-bakeoff.md](2026-11-01-truenas-native-s3-bakeoff.md). The findings are summarised below.

### Findings this plan relies on (2026-12-03, TrueNAS 27.0.0-RC.1)

- **Clients that passed against native:** kopia 0.22.3 (mover image `ghcr.io/perfectra1n/volsync:v0.17.11`): validate-provider, snapshots, 100% verify, a byte-identical restore and full maintenance. rclone 1.76.0: copy, sync with deletes, server-side CopyObject and 6 GiB UploadPartCopy, streamed multipart. boto3 1.43.126 / s3transfer 0.19.3 (the barman sidecar's versions): all upload modes. minio-go (warp).
- **Faster on native:** small-object PUT ×2.6, GET ×5, HEAD ×14, LIST ×2.9, kopia verify 16 s vs 67 s. Large-object PUT was the same.
- **Native quirks:**
  - All ETags are opaque UUIDs, single PUTs included, whatever `multipart_etag` says.
  - Deletes leave empty directories. These show up as phantom CommonPrefixes, and DeleteBucket answers 409.
  - `aws s3 cp` multipart fails (NotImplemented on `x-amz-mp-object-size`).
  - Versioning and object lock are licence-gated. They're not needed: kopia does its own retention.
- **Key import:** `s3.accesskey.create` accepts a caller-supplied `access_key` and `secret`. **But (found 2026-12-03, Task 1):** `access_key` must match `^[A-Z0-9]{16,128}$`, so no Versity ID fits. Secrets (16–128 printable ASCII) carry over unchanged.
- **Health check:** native S3 has no `/healthz`. `/healthz` and `/` both answer 403 with S3 XML.
- **Bucket management:** a key with `manage_buckets` needs its account to hold the `SHARING_S3_WRITE` role through a privilege. This plan doesn't need it, because buckets are created with `sharing.s3.create`.
- **Service config kept from the test:** listener `192.168.7.198:9010` TLS, certificate `11` (`s3_acme2`), `servers: 2`, `managed_root_dataset: ""`. The service is stopped and disabled.

### Inventory (2026-12-03)

| Bucket | Size | Objects | Versity owner | Native owner | Other native grants | gdrive-sync read |
|---|---|---|---|---|---|---|
| cloudnative-pg | 350G | 217,992 | ncpg-access | s3-ncpg | | yes |
| harbor | 66G | 59,843 | harbor | s3-harbor | | no |
| volsync | 76G | 22,116 | volsync | s3-volsync | s3-sites READWRITE | yes |
| mariadb | 4.8G | 61 | ncpg-access | s3-mariadb | | yes |
| n8n | 76M | 3,850 | n8n-access-key | s3-n8n | | yes |
| parsedmarc | 3.4M | 173 | volsync | s3-parsedmarc | | yes |
| synapse-media | 12K | 0 | synapse-media | s3-synapse | | yes |

**Key split (user request, 2026-12-03):** consumers that shared another account's key but have their own Vaultwarden item get their own native user and a fresh native-generated key: parsedmarc (`d0d98bdc`, was volsync), mariadb (`ed32aa71`, was ncpg-access), and the five Drupal sites' VolSync (`a03efec6`, was volsync). The volsync key stays shared by its three SOPS consumers: the VolSync component secret, KopiaMaintenance and the kopia UI.

- **Versity accounts** (in `/mnt/Nakkiallas/s3/iam/users.json`, which holds the secrets): `gdrive-sync` (userplus), `harbor`, `n8n-access-key`, `ncpg-access`, `synapse-media`, `volsync`, plus the root key `root-3ffd1c4c`, whose secret is in the `ix-s3-versity-1` container args.
- **Consumers on `https://s3.vaderrp.com:9000`:**
  - CNPG ObjectStores (`objectstore.yaml`, `objectstore18.yaml`, `objectstore-torn-tracker.yaml`)
  - mariadb `ha/backup.yaml`
  - Harbor `regionendpoint`
  - Synapse `synapse-s3.yaml` and the `synapse-s3-drain` CronJob (both boto3)
  - `minio-gdrive-sync`
  - VolSync ReplicationSources, KopiaMaintenance `volsync/daily` and the kopia UI (endpoint in Vaultwarden/SOPS)
  - n8n (credential in its UI)
  - parsedmarc
  - Gatus `S3 gateway` (`/healthz`)

## Global Constraints

- The endpoint stays `https://s3.vaderrp.com:9000`, path-style, region `us-east-1`, and every secret stays the same. Only the access key IDs change, and only at the places listed in Task 5 (5 SOPS files, 6 Vaultwarden items, the n8n credential). Consumers keep the old IDs until the cutover freeze, because Versity only knows the old ones.
- Versity's data (`Nakkiallas/s3/buckets`, `Nakkiallas/s3/iam`) is read-only to this plan until Task 7, and Task 7 deletes nothing without the user's explicit yes.
- **Secrets:** they are read on TrueNAS from `users.json` and the container args into root-only files under `/root/s3migrate/` (mode 700/600). They are never printed, never passed on a command line visible in `ps`, and never committed. Remove `/root/s3migrate/` in Task 7.
- **Bucket datasets:** `Nakkiallas/s3native/<bucket>` with `compression=lz4`, `xattr=sa`, `recordsize=1M`, `sync=disabled` (inherited from the parent), created only with `sharing.s3.create`. `managed_root_dataset` stays `""`.
- **Native users:** password-disabled local users `s3-<account>` with shell `/usr/sbin/nologin` and home `/var/empty`. The names are fixed in Task 1.
- **Busy windows to avoid** for pre-copy load and the cutover (all UTC):
  - VolSync every hour at `:00`
  - KopiaMaintenance at 00:00, 08:00 and 16:00
  - CNPG base backups at 00:00 and 00:30
  - mariadb PhysicalBackup at 02:30
  - synapse drain at 01:30 (03:30 Helsinki)
  - gdrive-sync at 04:30
  - n8n at 21:00
  - any scrub (`zpool status Nakkiallas`)
- **Cutover window:** start the freeze at `HH:15` on a day when nothing above lands before `HH:59`. Use 09:15Z–10:00Z, or 11:15Z–12:00Z on a weekday. The user must be reachable.
- **Commits:** Conventional Commits, Nordic capitalisation, straight to `main`, pushed to Forgejo `origin`. No AI attribution.

## Review Focus

1. **gdrive-sync mass re-upload.** rclone compares size and modtime, because the crypt remote has no hashes. Copied objects must carry the Versity modtime, or 500 GB goes back up to Drive. This is tested in Task 3, step 4.
2. **Writes landing on Versity after the final sync.** A WAL segment or kopia blob written there would be lost. The fix is the ordering in Task 6: Versity leaves `:9000` before the catch-up. Archive continuity is checked in Task 7, step 1.
3. **A consumer missed in the key-ID switch.** It would keep sending its old ID and get 403 from native. Task 5 checks every location's current ID against the old one before the freeze, and Task 7, step 3 exercises every consumer after it. (The original concern, native refusing Versity's IDs, came true in Task 1.)
4. **gdrive-sync permissions.** gdrive-sync must stay read-only, and every owner must keep full access. The matrix is in Task 2, step 3.
5. **Certificate renewal.** `s3_acme2` expires 2026-12-27. `s3d` must serve the renewed certificate without a manual restart. Checked in Task 7, step 6.

---

### Task 1: Accounts and keys on native S3

**Files:** none (TrueNAS state only)

**Interfaces:**
- Produces:
  - local users `s3-admin` 3003, `s3-gdrive` 3004, `s3-harbor` 3005, `s3-n8n` 3006, `s3-ncpg` 3007, `s3-synapse` 3008, `s3-volsync` 3009, `s3-parsedmarc` 3010, `s3-mariadb` 3011, `s3-sites` 3012
  - split keys (`split <user>`) with a native-generated ID **and secret** for `s3-parsedmarc`, `s3-mariadb` and `s3-sites`, stored as `NEW_PARSEDMARC_AK/SK`, `NEW_MARIADB_AK/SK` and `NEW_SITES_AK/SK` in `newkeys.env`
  - one access key per user, holding the secret of Versity accounts `root-3ffd1c4c`, `gdrive-sync`, `harbor`, `n8n-access-key`, `ncpg-access`, `synapse-media` and `volsync` respectively, under a native-generated 20-character ID (key names `migrated <versity account>`)
  - `/root/s3migrate/newkeys.env` (root 600): `OLD_<ACCOUNT>_AK`, `NEW_<ACCOUNT>_AK` and `<ACCOUNT>_SK` for each account, where `<ACCOUNT>` is the Versity name uppercased with `-` → `_` (`ROOT`, `GDRIVE_SYNC`, `HARBOR`, `N8N_ACCESS_KEY`, `NCPG_ACCESS`, `SYNAPSE_MEDIA`, `VOLSYNC`)
  - `/root/s3migrate/rclone.env`: rclone env-var config for remotes `VERSITY` (old root key, `https://s3.vaderrp.com:9000`) and `NATIVE` (new root key, `https://s3.vaderrp.com:9010`), with `provider=Other`, `force_path_style=true` and `region=us-east-1`

- [ ] **Step 1: Preflight.**
  - `midclt call system.version` shows 27.0.0-RC.1 or later.
  - `zfs list -o avail Nakkiallas` shows at least 600G.
  - `zpool status Nakkiallas` shows no scrub running.
  - `curl -fsS https://s3.vaderrp.com:9000/healthz` returns 200.
- [ ] **Step 2: Parent dataset.** Run `zfs create -o compression=lz4 -o xattr=sa -o recordsize=1M -o sync=disabled Nakkiallas/s3native`. Add no periodic snapshot task.
- [ ] **Step 3: Users.** Create the seven users with `user.create`, using the fields from the bake-off plan's Task 2, step 1. Record each uid.
- [ ] **Step 4: Key import.** `/root/s3migrate/import-keys.py` uses the `truenas_api_client` Python client, so secrets never reach a command line. It reads `users.json` and the root secret (`docker inspect ix-s3-versity-1`) and calls `s3.accesskey.create {"name":"migrated <account>","username":<s3-user>,"secret":<secret>}` with no `access_key`, so native generates the ID. Results go to `newkeys.env`.
  - Start the service: `midclt call -j service.control START s3`, keeping `enable` false for now.
- [ ] **Step 5: Verify.** `midclt call s3.accesskey.query | jq 'length'` equals 7, and `rclone lsd` on `:9010` succeeds with every new key.
- [ ] **Step 6: Health check.**
  - Result: `/healthz` and `/` both return 403, so Task 7 changes the Gatus check.
  - `ss -ltnp | grep -E ':(9000|9010)\b'` shows Versity on 9000 and `s3d` on 9010.

### Task 2: Buckets and grants

**Interfaces:**
- Consumes: Task 1's users and uids.
- Produces: 7 buckets on `:9010` with the same names as on Versity. Owners and grants follow the inventory table's native columns: gdrive-sync gets `READONLY` on every bucket except `harbor`, and `s3-sites` gets `READWRITE` on `volsync`. `s3-admin` gets a global `READWRITE` grant (`s3.update {"global_grants": [...]}`), which stands in for Versity's root.

- [ ] **Step 1: Create the buckets.**
  - Run `sharing.s3.create {"name":<b>,"dataset":"Nakkiallas/s3native/<b>","owner":<s3-user>,"grants":[...]}` for each bucket.
  - Keep the defaults `multipart_etag: MINTED` and `object_ownership: BUCKET_OWNER_ENFORCED`. Objects written by `s3-admin` during the copy then belong to the bucket owner.
- [ ] **Step 2: Global grant and properties.**
  - Set the `s3-admin` global grant.
  - `zfs get -r -o name,value sync Nakkiallas/s3native` shows `disabled` on all 8 datasets.
- [ ] **Step 3: Permission matrix.**
  - Write `/root/s3migrate/matrix.sh`, run from WSL aws-cli with keys pulled into a mode-600 temp dir that is deleted at the end. For each owner key against its own bucket, put, get, list and delete of `matrix/probe` must all succeed.
  - gdrive-sync: list and get succeed on its 6 buckets; put and delete are denied; listing `harbor` is denied.
  - The sites key can put, get, list and delete on `volsync`, and is denied on `parsedmarc`.
  - The harbor key is denied on `volsync`. The volsync key is denied on `parsedmarc`, and the ncpg key on `mariadb`, because both moved to their own keys.
  - Every expectation prints PASS. Any FAIL stops the plan.

### Task 3: Pre-copy and verification

**Interfaces:**
- Consumes: `/root/s3migrate/rclone.env` and Task 2's buckets.
- Produces: native buckets that match Versity as of the copy time, and `/root/s3migrate/precopy-<bucket>.log`.

- [ ] **Step 1: Copy.**
  - In a root `tmux` session on TrueNAS, run: `set -a; . /root/s3migrate/rclone.env; rclone copy versity:<b> native:<b> --metadata --transfers 16 --checkers 32 --log-file /root/s3migrate/precopy-<b>.log --log-level INFO`.
  - Order: the small buckets first, then `volsync`, `harbor`, and `cloudnative-pg` last.
  - Respect the busy windows. Pause between buckets rather than straddle an `:00`.
- [ ] **Step 2: Object counts.** `rclone size versity:<b>` and `rclone size native:<b>` must match in count and bytes for every bucket (writes since the copy explain small drifts; re-run the copy and compare again).
- [ ] **Step 3: Content check.** Run `rclone check versity:<b> native:<b> --download --one-way` for every bucket, harbor and cloudnative-pg last. It must report 0 differences. `--download` is required, because native ETags aren't MD5s.
- [ ] **Step 4: Modtime check (Review Focus 1).** `diff <(rclone lsl versity:<b> | sort -k4) <(rclone lsl native:<b> | sort -k4)` must be empty for every bucket gdrive-sync reads. If modtimes differ, stop. Find why `--metadata` didn't carry `X-Amz-Meta-Mtime` before going on.
- [ ] **Step 5: Spot-read with a real client.** From WSL Docker, open the native copy read-only with the mover image (`kopia repository connect s3 --readonly` against `:9010` with the volsync key and that repo's password from `volsync-maintenance-secret`). `kopia snapshot list --all` must list the same snapshots as against `:9000`. Disconnect afterwards.

### Task 4: Pre-flight for the untested consumers

**Files:** throwaway manifests in the session scratchpad only

**Interfaces:**
- Consumes: Task 2's service. Adds the temporary buckets `registry-bench` (owner `s3-harbor`) and `pg-bench` (owner `s3-ncpg`).

- [ ] **Step 1: Harbor's driver.** Run the bake-off plan's Task 6, steps 1–2 against `registry-bench`: CopyObject, UploadPartCopy of a 6 GiB object, then `distribution/distribution:3.0.0` push, pull and re-push of an image of at least 3 GiB. The digest must match.
- [ ] **Step 2: barman end to end.** Run the bake-off plan's Task 5, steps 1–4 against `pg-bench`: a throwaway `bench-pg` with WAL archive, an on-demand Backup, and a `bench-pg-restore` that contains the post-backup rows.
- [ ] **Step 3: Clean up.**
  - `sharing.s3.delete` both buckets, then `zfs destroy -r` their datasets.
  - `kubectl -n database get cluster` shows only `postgres17`, `postgres18` and `torn-tracker-pg`.
  - If step 1 or 2 failed, stop and bring the failure to the user before Task 6.

### Task 5: Stage the key-ID switch

**Files:**
- Modify (SOPS; committed locally here, pushed in Task 6):
  - `kubernetes/components/volsync-kopia/secret.sops.yaml`: `AWS_ACCESS_KEY_ID` (volsync)
  - `kubernetes/apps/storage/volsync/maintenance/secret.sops.yaml`: `AWS_ACCESS_KEY_ID` (volsync)
  - `kubernetes/apps/storage/kopia/app/secret.sops.yaml`: `accessKeyID` (volsync)
  - `kubernetes/apps/storage/kopia/app/config.sops.yaml`: `accessKeyID` inside the `repository.config` JSON (volsync). Found at cutover: `keycheck.sh` matches field names only, so it can't see this one. Check it with a value-level scan.
  - `kubernetes/apps/database/cloudnative-pg/app/operator/secret.sops.yaml`: `aws-access-key-id` (ncpg-access)
- Create, in the git-ignored plan workspace `.superpowers/sdd/2026-12-03-versity-to-truenas-native-s3/` and not in the repo:
  - `keycheck.sh`: compares every location below against the old/new IDs and prints only MATCH-OLD, MATCH-NEW or MISMATCH per location
  - `vw-keyswitch.py`: modes `--check`, `--apply` and `--revert`

**Interfaces:**
- Consumes: `newkeys.env`, copied to `~/.s3migrate/newkeys.env` in WSL (dir 700, file 600).
- Vaultwarden custom fields to switch: they're edited through `bw serve` (`kubectl -n external-secrets port-forward svc/bitwarden-eso-provider 8087`), with `GET`/`PUT /object/item/<id>` and then `POST /sync`.

  | Item | Field(s) | Old account | New key |
  |---|---|---|---|
  | `a03efec6` | `aws_access_key_id` + `aws_secret_access_key` | volsync (the 5 Drupal sites: kyronautopalvelu, medikabalans-admin, leo-cal, ruskonkesateatteri, ruoka-admin) | SITES (ID and secret) |
  | `9ae12023` | `volsync_access_key` | volsync | VOLSYNC |
  | `9ae12023` | `gdrive_sync_access_key` | gdrive-sync | GDRIVE_SYNC |
  | `9ae12023` | `root_access_key` | root | ROOT |
  | `84fb75c3` | `aws_access_key` | harbor | HARBOR |
  | `9389193a` | `s3_access_key` | synapse-media | SYNAPSE_MEDIA |
  | `d0d98bdc` | `aws_access_key_id` + `aws_secret_access_key` | volsync (parsedmarc) | PARSEDMARC (ID and secret) |
  | `ed32aa71` | `aws-access-key-id` + `aws-secret-access-key` | ncpg-access (mariadb) | MARIADB (ID and secret) |

  `--revert` restores each item's old ID and, for the three split items, its old secret. The old values are captured to `~/.s3migrate/vw-backup.json` (600) by `--check`.

- Produces:
  - one local, unpushed commit `chore(s3): switch the S3 access key IDs to the TrueNAS native S3 keys`
  - `vw-keyswitch.py --check` reporting every field as MATCH-OLD
  - the new n8n key ID, ready to hand to the user at cutover
- Also at cutover: TrueNAS `/mnt/Nakkiallas/s3/ops/creds.env` lines `VOLSYNC_AK`, `GDRIVE_SYNC_AK` and `NCPG_AK` get the new IDs.

- [ ] **Step 1: Check the current values.** `keycheck.sh --sops` decrypts the 4 SOPS fields with `sops -d --extract` and `vw-keyswitch.py --check` reads the 8 Vaultwarden fields. Every location must report MATCH-OLD against the account in the tables above. A MISMATCH means an unknown consumer or account: find it before continuing.
- [ ] **Step 2: Stage the SOPS edits.**
  - For each file, run `sops set <file> '["stringData"]["<field>"]' '"<NEW id>"'` (use `data` instead if the file uses `data`).
  - `keycheck.sh --sops` reports MATCH-NEW for all 4.
  - Commit locally and **do not push**.
- [ ] **Step 3: Rehearse the Vaultwarden switch.** Run `vw-keyswitch.py --apply --dry-run`. It prints the item/field pairs it would change (11: eight IDs plus three secrets) and no values.

### Task 6: Cutover

**Interfaces:**
- Consumes: everything above, with the pre-copy refreshed within the last 2 hours (re-run the Task 3, step 1 command; it only transfers the delta).
- Produces: native S3 serving `https://s3.vaderrp.com:9000`, and Versity stopped with its data intact.

- [ ] **Step 1: Go/no-go.**
  - The time is inside the cutover window.
  - `kubectl get backups.postgresql.cnpg.io -A` shows nothing running.
  - `kubectl get jobs -A | grep -E 'volsync-src|kopia'` shows no active jobs.
  - Record `pg_stat_archiver` (`last_archived_wal`, `failed_count`) for `postgres17`, `postgres18` and `torn-tracker-pg`.
- [ ] **Step 2: Freeze the cluster side.**
  - `just kube volsync suspend`
  - `flux -n storage suspend kustomization volsync-maintenance`
  - `kubectl -n storage patch kopiamaintenance daily --type merge -p '{"spec":{"enabled":false}}'`
  - `flux -n storage suspend helmrelease kopia`
  - `kubectl -n storage scale deploy kopia --replicas 0`
- [ ] **Step 3: Move Versity off `:9000`.**
  - Read `midclt call app.config s3 | jq .network`. In the S3 API port mapping, change only the host port 9000 → 9003, keep every other key, and send the whole `network` section with `midclt call -j app.update s3 '{"values":{"network":…}}'`.
  - `ss -ltnp` shows nothing on `:9000` and Versity on `:9003`.
  - From this point, consumers get connection refused. CNPG queues WAL locally, and Harbor can't serve uncached layers.
- [ ] **Step 4: Catch-up.**
  - With `RCLONE_CONFIG_VERSITY_ENDPOINT=https://s3.vaderrp.com:9003`, run `rclone sync versity:<b> native:<b> --metadata --transfers 16 --checkers 32` for all 7 buckets.
  - Then `rclone check versity:<b> native:<b> --size-only` must report 0 differences for each.
  - Note the elapsed time; the target is under 15 minutes.
- [ ] **Step 5: Native takes `:9000`.**
  - `midclt call s3.update '{"listeners":[{"address":"192.168.7.198","port":9000,"tls":true}]}'`, then `midclt call service.update s3 '{"enable": true}'`.
  - `ss -ltnp` shows `s3d` on `:9000`, and `curl` against `https://s3.vaderrp.com:9000/` returns S3 XML with a valid certificate.
- [ ] **Step 6: Switch the key IDs.**
  - `git pull --rebase origin main && git push origin main` (Task 5's commit), then `flux -n flux-system reconcile source git flux-system` and `just kube sync-ks`. First run `flux -n storage resume kustomization volsync` and leave its HelmRelease suspended. App Kustomizations depend on it, so the `volsync-kopia` secret doesn't land while it is suspended.
  - `vw-keyswitch.py --apply`. It ends with `POST /sync`. Then run `just kube sync-es`.
  - Hand the user the new n8n key ID; they update the n8n S3 credential in its UI.
  - Update the three `creds.env` lines on TrueNAS.
  - Harbor's `harbor-registry` Secret is rendered by Helm from `harbor-secret`. Run `flux -n storage reconcile helmrelease harbor`; the upgrade rolls the registry.
  - Restart Synapse, which reads its key only at start: `kubectl rollout restart` on the `matrix` workloads labelled `app.kubernetes.io/name=synapse-main`.
  - Run-per-job consumers pick up their new Secret on the next run with no action: VolSync movers, KopiaMaintenance, mariadb backups, CNPG barman, parsedmarc, gdrive-sync and the synapse drain. The kopia UI picks it up when it is scaled back to 1 in step 8.
  - `observability/loki-secret` also reads `ed32aa71`, but Loki uses filesystem storage, so it's an unused leftover. It will hold the mariadb key; leave it.
  - `keycheck.sh --cluster` scans every Secret in the cluster for keys matching `(?i)access.?key` whose value equals an old ID. It must find none.
- [ ] **Step 7: Stop Versity.**
  - `midclt call -j app.stop s3`.
  - Leave the app installed and its port at 9003. Rollback (below) restores 9000.
- [ ] **Step 8: Unfreeze.**
  - `just kube volsync resume`, then the two `flux resume` commands that mirror step 2. Flux restores `enabled: true` on KopiaMaintenance.
  - `kubectl -n storage scale deploy kopia --replicas 1`, because Flux didn't restore it after the September resume.
  - Check `kubectl -n storage get deploy volsync kopia`: both are 1/1.

### Task 7: Verification (cutover day, then next morning)

**Files:**
- Modify: `kubernetes/apps/storage/s3/app/dnsendpoint.yaml:8` (the comment now says the TrueNAS native S3 service)
- Modify: `kubernetes/apps/observability/gatus/app/gatus-config.yaml`, the `S3 gateway` endpoint. Native has no `/healthz` (Task 1, step 6), so the URL becomes `https://s3.vaderrp.com:9000/` and the condition `[STATUS] == 403`.

- [ ] **Step 1: WAL archiving (Review Focus 2).**
  - For each of the 3 clusters: `pg_stat_archiver.last_archived_time` is after the step 5 time, and `last_failed_time` is earlier than `last_archived_time`.
  - The Cluster condition `ContinuousArchiving` is `True`.
  - `rclone lsf native:cloudnative-pg/<server>/wals/ -R` shows consecutive segment names from the Task 6, step 1 `last_archived_wal` onwards, with no gap.
- [ ] **Step 2: VolSync.** After the next `:00`, every ReplicationSource has `lastSyncTime` after the cutover, and `kubectl get pods -A | grep volsync-src` shows no failures. The next KopiaMaintenance run completes.
- [ ] **Step 3: Live consumers.**
  - Harbor: pull an image not cached in Harbor through `harbor.vaderrp.com`, and push a small test tag to a project.
  - Synapse: send an image in a Matrix room; the object appears in `synapse-media`.
  - n8n: run the S3 workflow manually in its UI (the user does this).
  - parsedmarc: its pod logs show no S3 errors.
- [ ] **Step 4: Next morning.**
  - mariadb's 02:30Z PhysicalBackup is `Complete`.
  - The 04:30Z `minio-gdrive-sync` job log shows a transferred volume in line with a normal day, not ~500 GB.
  - CNPG's 00:00Z/00:30Z base backups are `completed`.
- [ ] **Step 5: Gatus.** Apply the gatus-config change listed under Files. After reconcile, `S3 gateway` is green.
- [ ] **Step 6: Certificate (Review Focus 5).** After `s3_acme2` renews (before 2026-12-27), `openssl s_client -connect s3.vaderrp.com:9000 </dev/null 2>/dev/null | openssl x509 -noout -enddate` shows the new expiry. If it still shows the old one, run `midclt call -j service.control RESTART s3` and record that the renewal needs a restart.
- [ ] **Step 7: Commit.** Commit the dnsendpoint comment and the Gatus change as `chore(s3): point the s3 endpoint at the TrueNAS native S3 service`. Push to `origin` and reconcile `cluster-apps`.

### Task 8: Soak and decommission (no earlier than 7 days after cutover)

- [ ] **Step 1: Soak check.** For 7 days, no S3-related alerts, VolSync stays green and gdrive-sync runs normally. Otherwise roll back or fix before going on.
- [ ] **Step 2: Rescue files that live inside `Nakkiallas/s3`.**
  - `/mnt/Nakkiallas/s3/ops/creds.env` sits in the dataset that step 3 destroys. Move it to `/mnt/Nakkiallas/s3native/.ops/creds.env` (root 600). It already holds the new IDs (Task 6, step 6).
  - `ls -la /mnt/Nakkiallas/s3` must show nothing else besides `buckets`, `iam` and `ops`.
- [ ] **Step 3: Remove Versity (ask first).**
  - Show the user `midclt call app.query '[["name","=","s3"]]'`, `zfs list -r Nakkiallas/s3` and `ls -la /mnt/Nakkiallas/s3`.
  - On their yes: `midclt call -j app.delete s3`, then `zfs destroy -r Nakkiallas/s3`.
  - Delete the snapshot task for `Nakkiallas/s3/iam` (id 1).
  - `rm -rf /root/s3migrate`.
  - The `root_*` fields in Vaultwarden item 9ae12023 now describe `s3-admin`; note that in the item.
- [ ] **Step 4: Memory.** Update memory note `project-minio-to-versity-migration`, or replace it with a native S3 note: cutover date, accounts → users map, port history (Versity on 9003 until deletion), and the quirks from Findings.

## Rollback (any time before Task 8, step 3)

1. Run the Task 6, step 2 freeze.
2. `midclt call s3.update '{"listeners":[{"address":"192.168.7.198","port":9010,"tls":true}]}'`.
3. Put Versity's host port back to 9000 with the same `app.update` pattern as Task 6, step 3, then `midclt call -j app.start s3`.
4. `rclone sync native:<b> versity:<b> --metadata` for all 7 buckets, with `NATIVE` on `:9010` and `VERSITY` on `:9000`.
5. Put the old key IDs back:
   - `flux -n storage resume kustomization volsync` first: every app Kustomization depends on it, so while it is suspended the `volsync-kopia` component secret can't reach the `*-volsync-secret`s. Keep the volsync HelmRelease suspended at 0 replicas until step 6.
   - `git revert` both key-ID commits, `3bc127f33` (kopia `config.sops.yaml`, `repository.config`) and `371642ea2` (the other 4 SOPS files). Push, then `just kube sync-ks`.
   - `vw-keyswitch.py --revert`, then `just kube sync-es`.
   - The user restores the n8n credential. Restore `creds.env` from `creds.env.pre-native`.
   - Repeat the Task 6, step 6 restarts.
   - `keycheck.sh --cluster new` finds none. Also run the value-level scan (`deepscan2.sh` in the plan workspace, with the `NEW_*` IDs) because only it sees the ID embedded in `kopia-config`'s `repository.config` JSON.
6. Unfreeze as in Task 6, step 8, then re-run the Task 7, steps 1–2 checks against Versity.
