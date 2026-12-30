# Immich LXC Implementation Plan

**Goal:** Move Immich from the TrueNAS app to CT 143 on meanie, with ML on the Arc and on OlliPC.

**Spec:** `docs/superpowers/specs/2026-12-30-immich-lxc-design.md`. Carried out inline in one session.

## Global constraints

- Immich server, both ML engines: v4.0.1. Postgres 18 with VectorChord 1.5.0. Images pinned by digest.
- The TrueNAS app, its volumes and its snapshots are never modified or started.
- Secrets are never printed or committed.

## Review focus

- A mount is missing at boot: the CT must not start against an empty library.
- OlliPC is off or asleep: ML jobs must finish on the Arc.
- An asset path in the database that the new mounts don't cover.
- Files that the unprivileged CT can read but not write or delete.
- Uploads from outside, through Cloudflare and the edge.

## Tasks

- [x] **1. Storage and CT.** NFS share for `ImmichUploads` (meanie only), fstab entry `/mnt/immich`, CT 143 with Docker.
      Verify: a write and delete from inside the CT on both mounts, `/dev/dri/renderD128` present.
- [x] **2. Database.** Clone the volume, `pg_dump` it, restore into CT 143. Verify: equal row counts per table.
- [x] **3. Stack.** `compose.yaml`, `.env`, start. Verify: `/api/server/ping`, version 4.0.1, every asset path prefix is
      mounted, a sample of originals and thumbnails exists.
- [x] **4. ML.** Portproxy and firewall on OlliPC. Verify: inference on the Arc, on OlliPC, and fallback with OlliPC unreachable.
- [x] **5. Cutover.** Secrets to OpenBao, `routes.yaml`, `just forge apply-immich` and `apply-edge`. Verify:
      `edge-smoke.sh`, `photos` and `immich-power-tools` load through the edge.
- [x] **6. Repo.** README, network map, Renovate rule, lint, PR.
