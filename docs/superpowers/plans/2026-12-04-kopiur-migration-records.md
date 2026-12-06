# kopiur migration: pre-flight records

Plan: `docs/superpowers/plans/2026-12-04-kopiur-migration.md`. Recorded 2026-12-04 at 08:42–08:55 UTC (Task 1).

## Gate and repository state

- **S3 cutover gate: met.** All 35 ReplicationSources report `Successful`; the oldest `lastSyncTime` is 08:00:38 UTC. `KopiaMaintenance` `daily` completed at about 08:00 UTC, after the cutover.
- **Repository:** `s3` backend, bucket `volsync`. `Format version: 2`, epoch manager enabled, current epoch **261**.
- **Offsite copy:** `minio-gdrive-sync` (reads `https://s3.vaderrp.com:9000`, bucket list includes `volsync`) last completed about 04:30–06:35 UTC on 2026-12-04.
- **Snapshots:** 1,182 across 60 identities: 35 real ones (below) and 25 strays (further below).

## Decisions (made in the plan)

- `allowedNamespaces` is an explicit list.
- gramps-web and lubelogger stay UID 0, with `privilegedMode: true` and the `privileged-movers` namespace annotation on `default` and `tools`.
- No `APP_NAMESPACE` variable: kopiur's default hostname is the namespace.

## Retention policies (`kopia policy show`)

| Identity | Latest | Hourly | Daily | Weekly | Monthly | Annual |
| --- | --- | --- | --- | --- | --- | --- |
| `prowlarr@media:/data` (component; all defined for the target) | 10 | 24 | 7 | 4 | 6 | 0 |
| The 10 Drupal identities (`<release>-files`/`-private`) | 10 (global) | 24 | 7 | 4 (global) | 24 (global) | 3 (global) |

The Drupal chart sets only hourly and daily; the other four tiers come from kopia's global policy. **Task 14 writes all six Drupal tiers: latest 10, hourly 24, daily 7, weekly 4, monthly 24, annual 3.**

Every component identity is expected to match prowlarr's row, because the component declares every tier. Each Phase 3 batch re-checks its own identities with `kopia policy show` before switching.

## Identities and retention tags

"Without" lists the snapshots kopia's policy no longer keeps; they expire on the fork's next run. Each Phase 3 batch and Drupal site re-records its own full ID list right before it switches (Task 13 step 5, Task 15 step 3), because hourly pruning changes these sets every hour.

| Identity | Snapshots | With a retention tag | Without (IDs) | Oldest |
| --- | --- | --- | --- | --- |
| `atuin@default:/data` | 35 | 34 | `626cf227cb81` | 2026-07-31 |
| `bambuddy@tools:/data` | 35 | 34 | `865640611e2c` | 2026-07-31 |
| `bazarr@media:/data` | 35 | 34 | `b2c18f809cdd` | 2026-07-31 |
| `birdnet-go@tools:/data` | 35 | 34 | `0bae4cafbb95` | 2026-07-31 |
| `gatus@observability:/data` | 35 | 34 | `4b154a9effab` | 2026-07-31 |
| `gramps-web@default:/data` | 33 | 32 | `e653c7bf3c36` | 2026-09-30 |
| `healthchecks@observability:/data` | 35 | 34 | `823c96d44fe4` | 2026-07-31 |
| `kyronautopalvelu-files@kyronautopalvelu:/data` | 26 | 26 | – | 2026-12-01 |
| `kyronautopalvelu-private@kyronautopalvelu:/data` | 26 | 26 | – | 2026-12-01 |
| `leo-cal-files@leo-cal:/data` | 32 | 31 | `6d9458c2ef4f` | 2026-09-30 |
| `leo-cal-private@leo-cal:/data` | 33 | 32 | `79288b179def` | 2026-09-30 |
| `lubelogger@tools:/data` | 35 | 34 | `8957bb5a66bb` | 2026-07-31 |
| `maintainerr@media:/data` | 35 | 34 | `f84bac770fec` | 2026-07-31 |
| `medikabalans-admin-files@medikabalans:/data` | 24 | 24 | – | 2026-12-01 |
| `medikabalans-admin-private@medikabalans:/data` | 26 | 26 | – | 2026-12-01 |
| `n8n@tools:/data` | 35 | 34 | `142e436fc890` | 2026-07-31 |
| `ntfy@observability:/data` | 35 | 34 | `64286f53bb47` | 2026-07-31 |
| `paperless@tools:/data` | 35 | 34 | `30e3e66adf3c` | 2026-07-31 |
| `prowlarr@media:/data` | 35 | 34 | `c259f8645c79` | 2026-07-31 |
| `radarr@media:/data` | 36 | 32 | `2e8153655be2`, `b57367a73a7d`, `ae6b7dff6fad`, `8ab72da04b29` | 2026-07-31 |
| `readarr@media:/data` | 37 | 34 | `50e819f040fe`, `fcc8dd53fbab`, `259ac329d091` | 2026-07-31 |
| `ruoka-admin-files@ruoka:/data` | 26 | 26 | – | 2026-12-01 |
| `ruoka-admin-private@ruoka:/data` | 25 | 25 | – | 2026-12-01 |
| `ruskonkesateatteri-files@ruskonkesateatteri:/data` | 36 | 35 | `9ec830d77cc8` | 2026-06-30 |
| `ruskonkesateatteri-private@ruskonkesateatteri:/data` | 35 | 34 | `d3c97fdd0037` | 2026-06-30 |
| `seerr@media:/data` | 34 | 33 | `ab53d31244c3` | 2026-07-31 |
| `sonarr@media:/data` | 36 | 33 | `e897b284cb89`, `fc003e19de25`, `8c9ccac3e89f` | 2026-07-31 |
| `stalwart@mail:/data` | 35 | 34 | `920e3f944014` | 2026-07-31 |
| `subsarr@media:/data` | 31 | 30 | `6f5c7bd4a0b3` | 2026-10-31 |
| `synapse@matrix:/data` | 32 | 31 | `ffdd44360056` | 2026-10-31 |
| `taggarr@media:/data` | 35 | 34 | `c6b4ee2d69b6` | 2026-07-31 |
| `tainer@tools:/data` | 34 | 33 | `0492e480bc7a` | 2026-07-31 |
| `tautulli@media:/data` | 34 | 33 | `d91e1fd31a13` | 2026-07-31 |
| `trilium@tools:/data` | 35 | 34 | `41e12b23dec2` | 2026-07-31 |
| `wizarr@media:/data` | 36 | 34 | `eb5427a16d9a`, `a1c043a91f04` | 2026-07-31 |

### Stray identities written during the S3 cutover (2026-12-04 04:00–08:01 UTC)

| Written (UTC) | Identity | Files | Snapshot |
| --- | --- | --- | --- |
| 2026-12-04T04:00:53 | `nobody@volsync-src-tautulli-tmhr4:/data` | 74 | `85240e0fe637` |
| 2026-12-04T04:01:10 | `nobody@volsync-src-bambuddy-z2z2r:/data` | 126 | `cd45cecc9a9f` |
| 2026-12-04T04:01:10 | `nobody@volsync-src-leo-cal-files-8l2vj:/data` | 236 | `20a96109bbd8` |
| 2026-12-04T04:01:19 | `nobody@volsync-src-ruoka-admin-private-p42qt:/data` | 1 | `293427b1efa6` |
| 2026-12-04T04:01:29 | `nobody@volsync-src-medikabalans-admin-files-m25br:/data` | 186 | `95df83e05493` |
| 2026-12-04T04:01:45 | `root@volsync-src-gramps-web-4kjwm:/data` | 445 | `7bf3b9f8cac3` |
| 2026-12-04T04:01:46 | `nobody@volsync-src-ruskonkesateatteri-private-jkhm6:/data` | 1 | `82239fad6160` |
| 2026-12-04T04:03:21 | `nobody@volsync-src-maintainerr-m94tw:/data` | 289 | `0eac203fcdd6` |
| 2026-12-04T05:00:20 | `nobody@volsync-src-subsarr-vsxvc:/data` | 4 | `304985010115` |
| 2026-12-04T05:01:05 | `nobody@volsync-src-seerr-gxf6l:/data` | 17 | `4a119e1bb64e` |
| 2026-12-04T05:01:29 | `nobody@volsync-src-medikabalans-admin-files-rh4wp:/data` | 186 | `24c0e3e92aa1` |
| 2026-12-04T05:01:41 | `nobody@volsync-src-readarr-xtc46:/data` | 79 | `bb7b5238271f` |
| 2026-12-04T05:03:22 | `nobody@volsync-src-trilium-2n5p5:/data` | 536 | `d8ab2fb2fc67` |
| 2026-12-04T06:00:52 | `nobody@volsync-src-ruskonkesateatteri-files-zl2jg:/data` | 3814 | `72d47f2630a3` |
| 2026-12-04T06:01:27 | `nobody@volsync-src-taggarr-vlnq2:/data` | 351 | `245a7f5858db` |
| 2026-12-04T06:01:44 | `nobody@volsync-src-radarr-9z6lv:/data` | 90 | `e80ad8e48a9a` |
| 2026-12-04T06:01:52 | `root@volsync-src-lubelogger-jgt2q:/data` | 4 | `2155428e8211` |
| 2026-12-04T06:01:56 | `nobody@volsync-src-healthchecks-49xph:/data` | 1 | `0b6339e86c18` |
| 2026-12-04T06:02:47 | `nobody@volsync-src-sonarr-g96x9:/data` | 90 | `9ad50db7a096` |
| 2026-12-04T06:03:31 | `nobody@volsync-src-tainer-cjv2x:/data` | 12 | `3dfcd23d8e4a` |
| 2026-12-04T07:00:48 | `nobody@volsync-src-radarr-hp9xp:/data` | 90 | `e8f032a13776` |
| 2026-12-04T07:01:09 | `nobody@volsync-src-atuin-kjp9r:/data` | 4 | `67d3b701c884` |
| 2026-12-04T07:01:26 | `nobody@volsync-src-sonarr-zwwhw:/data` | 90 | `41fec54f0792` |
| 2026-12-04T07:01:56 | `nobody@volsync-src-seerr-w2rxz:/data` | 17 | `8c8be1fa6068` |
| 2026-12-04T08:01:57 | `nobody@volsync-src-synapse-jqjtx:/data` | 32 | `c491e8a17750` |

### prowlarr@media:/data, every snapshot (pilot baseline)

| Start (UTC) | Snapshot | Retention tags |
| --- | --- | --- |
| 2026-07-31T23:01:56 | `2712f834269a510de3e2162e251a11ff` | monthly-6 |
| 2026-08-31T23:02:08 | `1441a385c06e12c17044345fa34a7b32` | monthly-5 |
| 2026-09-30T23:02:15 | `f5dc906997d6f1832561c16bb9621119` | monthly-4 |
| 2026-10-31T23:02:55 | `5c7b03eb9781ad9811dbfc123e36a763` | monthly-3 |
| 2026-11-15T23:01:41 | `3c561b25c1cfe55b62109b0b0a13fdb6` | weekly-3 |
| 2026-11-22T23:02:04 | `c259f8645c79e20bbea08b7245611dba` | (none: would expire) |
| 2026-11-28T23:03:07 | `1ad5e9c8d7104d16379963bc3ff7f7d7` | daily-7,weekly-2 |
| 2026-11-29T23:04:46 | `6e4b10f5570402e3124c2222926cdc17` | daily-6 |
| 2026-11-30T23:02:39 | `04b3306e8aa16cb052a481e44f0ba009` | daily-5,monthly-2 |
| 2026-12-01T23:03:45 | `9cfe996ea204e76b988c232fcfee217b` | daily-4 |
| 2026-12-02T23:03:40 | `c647a795baf7d59b91d4974323bdf98e` | daily-3 |
| 2026-12-03T09:03:25 | `f91ad30e9c0a1de1d080df35a45ecc06` | hourly-24 |
| 2026-12-03T10:03:20 | `8c7b9a6c24ebd16cb3ec042c671bffec` | hourly-23 |
| 2026-12-03T11:03:13 | `e99452f441b9368f0c2354b114dc4d4c` | hourly-22 |
| 2026-12-03T12:03:29 | `234cc79d80c6491147ca8d23c14a47c1` | hourly-21 |
| 2026-12-03T13:03:12 | `dc4e95dd834bfe7884da2d610db1ca9e` | hourly-20 |
| 2026-12-03T14:03:45 | `2f269e82e5c32b7c683668ba958998bc` | hourly-19 |
| 2026-12-03T15:03:04 | `9d5f627661e828f3d46c9fb9daf2b18d` | hourly-18 |
| 2026-12-03T16:03:01 | `faeb728c12fb84391ac59ba7918eedda` | hourly-17 |
| 2026-12-03T17:03:20 | `b1d8fff08028533280ba86ac5d19a906` | hourly-16 |
| 2026-12-03T18:02:12 | `e7935e346390b6af617b9a8da70d8133` | hourly-15 |
| 2026-12-03T19:02:43 | `3e0faa947d81c22080eb731b0c6b0528` | hourly-14 |
| 2026-12-03T20:03:24 | `74b7afe9c7e86d247305894e0b3d8a5a` | hourly-13 |
| 2026-12-03T21:03:31 | `e401118071e654651d398b6aa890a176` | hourly-12 |
| 2026-12-03T22:03:34 | `6d07900f890c4d7c4db5fbdde0854233` | hourly-11 |
| 2026-12-03T23:03:42 | `3a5b44f9adb4310b8f33fb53cb3f06f5` | latest-10,hourly-10,daily-2 |
| 2026-12-04T00:03:26 | `a56c989b74010a380621e7ba25e45abe` | latest-9,hourly-9 |
| 2026-12-04T01:08:23 | `db9ca09695a3fd1d5bd2e7d6b8656131` | latest-8,hourly-8 |
| 2026-12-04T02:06:40 | `ac5eccf30e95290ce637bc04d73ddc20` | latest-7,hourly-7 |
| 2026-12-04T03:04:05 | `8e4c0536a3971e492b3e848d8ac2e1fd` | latest-6,hourly-6 |
| 2026-12-04T04:02:52 | `cb530ea846939b500f6f778176971a99` | latest-5,hourly-5 |
| 2026-12-04T05:05:16 | `824f225dcaa8a9964d7b518c64ee2806` | latest-4,hourly-4 |
| 2026-12-04T06:05:12 | `ee3915138adcaf02c21b8131ce2047c8` | latest-3,hourly-3 |
| 2026-12-04T07:07:20 | `3611d32c442eab04223702a8ab8c3946` | latest-2,hourly-2 |
| 2026-12-04T08:02:30 | `33072189505fecb8865feae3aa79194e` | latest-1,hourly-1,daily-1,weekly-1,monthly-1 |

**Finding: stray identities.** During the S3 cutover window, 25 fork mover runs wrote their snapshot under kopia's default identity (`nobody` or `root` at the mover pod's name) instead of `<app>@<namespace>`. Each one replaced that hour's correctly named snapshot. The data is valid, but kopia's retention never prunes these identities. They started at 04:00 UTC and the last is 08:01 UTC, before the NFS mount policy was removed at 08:24 UTC. Their hostnames map to no allowed namespace, so kopiur does not materialize them in app namespaces. Delete them once the cause is understood: `kopia snapshot delete --all-snapshots-for-source <identity> --delete`.

## Pilot gate 2 (Task 7, 2026-12-04 09:07–09:12 UTC)

- **Restore into a new claim:** a `Restore` from policy `prowlarr` into the scratch claim `prowlarr-verify` completed. It resolved kopiur's first snapshot `4cc9f1df`, ran as UID 568 (inherited from the snapshot), and its 787 files hash identically to the live `/config`.
- **Gap 3, populator on `local-path`: does not work.** The provisioner bound the claim to an empty volume within seconds, and kopiur stopped with `Ready=False reason=PopulateHijacked`. That is a loud failure, unlike VolSync's silent empty restore. The plan already avoids the populator, so nothing changes.
- **Gap 9, empty source: snapshotted, not skipped.** A policy on an empty claim produced a successful 0-byte snapshot. Deleting its `Snapshot` CR deleted the kopia snapshot. kopiur leaves kopia policies on `<user>@<host>` and `<user>@<host>:/data` after a policy is deleted; remove them with `kopia policy delete`.
- **Naming:** `restore` is also mariadb-operator's kind, so kubectl commands must use `restores.kopiur.home-operations.com`.

## Repository stall on an S3 connection reset (Task 9, 2026-12-04)

At 09:40 UTC a kopiur re-verify connect hit TrueNAS native S3's intermittent `Connection closed by foreign host`. kopiur 0.11.3 classed it `Unknown`, so `ClusterRepository/volsync` went `Failed`/`Stalled` and every backup behind it waited `Pending`. The `reverify-requested-at` annotation and a controller restart did not recover it; a no-op spec change did, within 30 seconds:

```sh
kubectl patch clusterrepository volsync --type merge -p '{"spec":{"health":{"probe":{"interval":"30m"}}}}'
```

Upstream: https://github.com/home-operations/kopiur/issues/830. Until it is fixed, a `KopiurRepositoryNotReady` alert needs that patch.

## S3 connection resets resolved (2026-12-04)

TrueNAS native S3 (`s3d`, 27.0.0-RC.1) dropped TLS handshakes when the hourly VolSync wave connected at once. That caused the stray identities and the repository stall above. Two changes fixed it:

- `s3d` `servers` raised from 5 to 12, the API maximum (`midclt call s3.update '{"servers": 12}'`, 10:56 UTC; this restarts `s3d`).
- The VolSync mover jitter widened from 0–30 s to 0–300 s (`cccd91a49`).

| Wave (UTC) | Client resets in the first 15 min | Stray snapshots |
| --- | --- | --- |
| 04:00–06:00 (`servers` 2) | 187–203 | 5–8 |
| 08:00–10:00 (`servers` 5) | 111–132 | 1–6 |
| 11:00 (`servers` 12) | 69 | 1 |
| 12:00 (`servers` 12, jitter 0–300 s) | 6 | 0 |

## Pilot gate 4: adoption and retention (Task 10, 2026-12-04 12:45 UTC)

- Before adoption kopia held 39 `prowlarr@media:/data` snapshots, and kopiur had rows for 33 of them. The 6 without a row were the month-ends 2026-07-31, 08-31, 09-30 and 10-31, and the weeklies 11-15 and 11-22. They sit outside the catalog's 1,000-row window.
- Switching prowlarr to `adoption: Adopt` adopted all 29 discovered rows. kopiur's GFS then deleted exactly the 3 snapshots expected with UTC day buckets: the 2026-12-03 10:03, 11:03 and 12:03 hourlies, leaving 36 (`8c7b9a6c`, `e99452f4`, `234cc79d`). `MassDeletionHeld` stayed `False` and no deletions were held.
- **Known gap.** A requested catalog rescan (`catalog-scan-requested-at`) did not materialize the 6 older snapshots: the window fills newest-first across all identities. kopiur pinned kopia's own retention to infinite, so snapshots without a row are never pruned. This costs storage, not data. About 6 per identity, around 200 in total, will need a one-off manual prune once every app is on kopiur (Phase 5).

## Maintenance handover (Task 11, 2026-12-04 12:51–12:59 UTC)

- The fork's `volsync-maintenance` Kustomization was removed (`e9b0b5e25`). Its `KopiaMaintenance` `daily`, the `kopia-maintenance-s3` policy and `volsync-maintenance-secret` were pruned. `kopiur-volsync-credentials` is unaffected.
- Managed maintenance was enabled (`492963c12`). The webhook first refused the `Maintenance`, because its namespace `storage` was not in `allowedNamespaces`; adding it fixed that (`82e09cc08`).
- kopiur ran a full cycle straight away, reclaiming 5.2 MB (`kopiur_maintenance_last_reclaimed_bytes`). A manual quick run (`kopiur maintenance run volsync -n storage`) also succeeded.
- kopia's maintenance owner moved from `maintenance@volsync` to `kopiur@kopiur-clusterrepository-volsync` without `takeoverPolicy: Force`. `LeaseOwned=True`.
- The pilot soak (Task 12) runs from 2026-12-04 13:00 to 2026-12-07 13:00 UTC.

## Phase 3: the component apps (Task 13, 2026-12-04 13:10–13:45 UTC)

The rollout started right after Task 11 instead of after the soak, by decision. Batches went back to back, each checked with a manual snapshot instead of a 24-hour wait.

| Batch | Apps | Commit |
| --- | --- | --- |
| 1 observability | gatus, healthchecks, ntfy | `83df40708` |
| 2 tools | bambuddy, birdnet-go, lubelogger (UID 0, privileged), n8n, paperless, tainer, trilium | `1aaf308ca` |
| 3–5 default, mail, matrix | atuin, gramps-web (UID 0, privileged), stalwart, synapse | `b2da192c0` |
| 6 media | bazarr, maintainerr, radarr, readarr, seerr, sonarr, subsarr, taggarr, tautulli, wizarr | `cc9725038` |

For all 24 apps: each identity resolved to `<app>@<namespace>:/data` before its first run; every claim kept its UID; every manual snapshot succeeded; and nothing was deleted beyond the expected prune (none was due). The repository stayed `Ready`. gatus's `VOLSYNC_PUID` is 568 while its pod runs as 1000, and kopiur warns about it, but its files are readable and the snapshot matches VolSync's (3 files, 6.77 MB, 0 errors).

Remaining VolSync sources: the 10 Drupal volumes (Phase 4). The row-less prune (`just kube kopiur-prune`) finds 2–7 row-less snapshots per app, all still inside retention, so 0 to delete today. It needs to run regularly from now on.

## Phase 4: drupal chart and canary (Tasks 14–15, 2026-12-04 16:20–16:45 UTC)

- operinko-labs/charts#49 (merged): `templates/kopiur.yaml` replaces `volsync.yaml`, with all six retention tiers (10/24/7/4/24/3) and `seed-volumes.sh` restoring with kopiur. Render tests pass 36/36.
- The chart was published as `0.13.0-rc.1` because three sites (leo-cal, ruoka-admin, ruskonkesateatteri) take their chart source from their own repos with `>=0.1.0`. Flux's `>=` skips pre-releases; a forced reconcile of leo-cal's source stayed on 0.12.0.
- **Canary: kyronautopalvelu on the rc (`7ed6ddcde`).** Both identities continued (`kyronautopalvelu-{files,private}@kyronautopalvelu:/data`), with all six tiers live, adoption deleting nothing unexpected, and manual snapshots succeeding. The Deployment generation was unchanged (no restart), and the site answered 200. Its VolSync ExternalSecret is deleted.
- **Reseed test.** A scratch policy `seedtest-files` (own identity, reading the live `kyronautopalvelu-files` claim) took one snapshot. `seed-volumes.sh kyronautopalvelu seedtest files` then created `seedtest-files`, bound it on talos4, restored it, and counted 120 files, the same as the live claim. All of it was cleaned up afterwards. The webhook refuses a second policy on an identity already in use.
- operinko-labs/charts#50 releases `0.13.0`. Merging it moves medikabalans, leo-cal, ruoka-admin and ruskonkesateatteri.

## Phase 4: the other four sites (Task 15, 2026-12-04 17:20–17:40 UTC)

- operinko-labs/charts#50 (merged) released `0.13.0`. `4224bfd2c` set kyronautopalvelu back to `>=0.13.0` and removed medikabalans' VolSync ExternalSecrets. Forced reconciles moved all five sites to `drupal@0.13.0`. No ReplicationSources remain in the cluster.
- **All eight identities continued** (`<release>-{files,private}@<namespace>:/data`): medikabalans-admin, leo-cal, ruoka-admin and ruskonkesateatteri. One manual snapshot per volume succeeded. Claim UIDs and Deployment generations are unchanged, so no site restarted.
- **One prune per medikabalans volume** (`da40aca2` at 09:00 and `e5fbb5e5` at 09:02 UTC). Each shared its hour with a 09:39 manual snapshot. Once the new snapshot pushed it out of the latest 10, no tier kept it. A recomputation of GFS over all snapshots, the new one included, marks exactly these two for pruning. `verify.py` had predicted prunes only from the snapshots that existed before the switch, so it flagged them.
- Sites: kyronautopalvelu.fi, medikabalans.fi, ruoka-admin and ruskonkesateatteri.fi answer 200. leo-cal's front page is Drupal's own 403 for anonymous visitors (`x-drupal-cache: HIT`); `/user/login` answers 200.
- leo-cal, ruoka-admin and ruskonkesateatteri still template their unused VolSync ExternalSecrets from their own repos.

## Phase 5: VolSync removed (Task 16, 2026-12-06)

- **Gate (17:30 UTC):**
  - `ClusterRepository` `volsync` `Ready`; all 35 `SnapshotPolicies` `Ready`, each with a last snapshot 49–58 minutes old.
  - No kopiur `Snapshot` created since 2026-12-04 18:00 UTC is `Failed`; kopiur's controller and both webhook pods are running and ready.
  - No ReplicationSources. Two ReplicationDestinations were left: `media/huntarr-dst` (2026-02-18) and `network/wg-easy-dst` (2026-05-08), restore leftovers of apps no longer in git. They were deleted by hand, at the user's call, before the change.
- **Removed:** `kubernetes/apps/storage/volsync/` (operator, mover-jitter admission policy, alert rules, Grafana dashboard), `kubernetes/components/volsync-kopia/`, the two `replicationdestination*.yaml.j2` templates, `scripts/add-volsync-component.ps1`, the `just kube volsync` and `volsync-restore` recipes and the VolSync half of `just kube snapshot`, and every `VOLSYNC_COPYMETHOD` / `VOLSYNC_SNAPSHOTCLASS` substitution.
- **Changed:** `storage/kopia` now `dependsOn` `kopiur-repository` instead of `volsync`. `AGENTS.md` describes the kopiur component.
- **Kept on purpose:** the `ClusterRepository` and bucket are still named `volsync`, and the component's substitution variables keep their `VOLSYNC_*` names.
- **After the merge:** delete the unmounted `volsync-src-*-cache` claims, and confirm that the VolSync CRDs, `volsync-mover-jitter` and the `VolSync*` alert rules are gone.
