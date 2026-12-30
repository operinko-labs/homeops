# Immich on its own LXC on meanie

Approved by Olli on 2026-12-30.

**Why:** the TrueNAS app stopped starting after the 1.15.0 update, because the separate `immich-power-tools` app was
still attached to the Docker network TrueNAS tried to recreate. The data is intact. Immich moves off TrueNAS apps, with
working ML.

## Goals

- Immich v4.0.1 with the existing library, users and albums at the same address.
- ML on the LXC (OpenVINO on the Arc A310), and on OlliPC (CUDA, WSL, port 3003) whenever that is on.
- `immich-power-tools` moves along.

Non-goals: moving the photos off TrueNAS, Postgres 19, hardware transcoding.

## Approaches

| Approach | Verdict |
|---|---|
| Debian LXC with Immich's Docker Compose stack | **Chosen.** The supported install, on the exact version the database is at |
| NixOS LXC with `services.immich` | nixpkgs 26.11 has 3.4.3, and the database is already migrated to 4.0.1 |
| Repair the TrueNAS app | Works (stop power-tools, start Immich), but keeps the setup that broke |

## Design

- **CT 143 `immich`**, unprivileged Debian 13, 192.168.0.4 (below the DHCP range), 4 cores, 8 GB, 48 GB on `rpool-zfs`,
  pool `media`.
- **Storage:** `ImmichUploads` is its own ZFS dataset, which NFS clients of `Media` see as empty. It gets its own NFS
  share, limited to meanie. The `require-nfs-mounts.sh` hookscript keeps the CT down while a mount is missing.
  The database, model cache and `/cache` are on the LXC's SSD.
- **Database:** dumped from a ZFS clone of the stopped app's volume, so nothing since the 02:00 dump is lost and the
  original is never opened. Postgres stays at 18.
- **ML:** a HAProxy container spreads requests over OlliPC and the local engine, and skips one that is down. Added the same
  evening at Olli's request, because Immich itself only tries its URLs in order. Both must run the same Immich version, so Renovate never merges Immich updates by itself.
- **OlliPC:** WSL only publishes the port on localhost. A Windows portproxy on 192.168.0.84 plus a firewall rule for
  192.168.0.4 exposes it to the LXC alone, because the ML service has no authentication.
- **Config:** `forge/config/immich/compose.yaml`, secrets in `kv/infra/immich`, applied by `just forge apply-immich`.
- **Rollback:** the TrueNAS app stays stopped. Going back loses database changes made after the move.
