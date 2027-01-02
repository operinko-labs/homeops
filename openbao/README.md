# openbao/ — the OpenBao secret store

Design: `docs/superpowers/specs/2026-12-12-openbao-secrets-design.md`
Plans: `docs/superpowers/plans/2026-12-12-openbao-stand-up.md` (stand-up),
`docs/superpowers/plans/2026-12-13-openbao-migrate-cluster.md` (cluster migration)

Three OpenBao nodes outside Kubernetes form one Raft cluster. Clients use
`https://bao.vaderrp.com:8200`, a name with one A record per node.

| Host | Where | VMID | IP | Role |
|---|---|---|---|---|
| bao1 | meanie (LXC, NixOS) | 142 | 192.168.7.40 | OpenBao Raft voter |
| bao2 | NUC (LXC, NixOS) | 141 | 192.168.7.41 | OpenBao Raft voter |
| bao3 | TrueNAS (VM, NixOS) | 8 | 192.168.7.42 | OpenBao Raft voter |

The addresses sit inside the Node VLAN's DHCP pool (.6-.191), like the forge
LXCs, because .192 and up belong to Cilium's load-balancer pools. UniFi holds a
fixed-IP reservation for each node's MAC so DHCP never hands them out.

- `just openbao smoke` (from WSL): DNS, certificate, health and port checks.
  `BAO_TOKEN=…` adds the Raft, mount, policy and auth checks;
  `BAO_SNAPSHOT_CHECK=1` adds the snapshot-age check.
- `just openbao ssh <1|2|3>`
- `nixos/README.md`: the nodes as NixOS hosts. `apply-node` works on Debian and NixOS nodes.

## Secrets in OpenBao

KV v2 is mounted at `kv/`, with one field per key:

| Path | Holds |
|---|---|
| `kv/<namespace>/<app>` | one app's own values |
| `kv/<namespace>/<item>` | values several apps in one namespace read (`gpro/gpro`) |
| `kv/shared/<name>` | values read across namespaces (`shared/volsync`, `shared/postgres-superuser`, `shared/cloudflare-dns`, …) |
| `kv/cluster/flux-deploy-key` | the Flux Forgejo deploy key |
| `kv/infra/{talos,forge,vps}` | the off-cluster secrets files, whole |

To add a value, write it from stdin so it stays out of shell history, then point an
ExternalSecret at it with `ClusterSecretStore` `openbao`, `remoteRef.key: <path without kv/>`
and `remoteRef.property: <field>`:

```sh
bao kv patch -mount=kv <path> <field>=-   # use `bao kv put` for a new path
```

Field names use `_`, not `.`, because the External Secrets Vault provider reads a dotted
property as a nested path. Keep the dot in the ExternalSecret's `secretKey`.

`openbao/seed/map.yaml` records where each value came from during the migration (plan 2:
`docs/superpowers/plans/2026-12-13-openbao-migrate-cluster.md`). `just openbao seed --check`
compares every field with its source byte for byte, and `--write` copies the ones missing from
KV. OpenBao is the source of truth now, so `--write` keeps fields the map does not name and
refuses a path where a field differs from its source, writing nothing until every path passes.
To replace such fields, name their paths: `SEED_OVERWRITE=infra/forge just openbao seed --write`
after editing `forge/secrets.sops.yaml`, say. A failed KV read stops the run rather than reading
as an empty path. A field whose SOPS files have all been deleted (its Secret is an ExternalSecret now)
shows as `RETIRED`: OpenBao holds the only copy, so `--check` only requires it to be there
(`MISSING` otherwise), and `--write` keeps it as it is, refusing a path where it cannot read the
field back. While any of a field's sources is left, that source is compared. Once plan 3 retires
SOPS and the Bitwarden provider, the map is history, not a source of truth.

App admin logins Olli signs in with keep a Vaultwarden copy so it can autofill them:
Grafana, Harbor, Stalwart, Bulwark and torn-tracker. Rotating one means updating both.

## Migration record (plan 2)

Every in-cluster Secret moved to OpenBao on 2026-12-12 and 2026-12-13. Values were copied,
not rotated: each flipped namespace's Secrets hashed the same before and after
(`just openbao secret-hash compare <ns>`, 32 snapshots, all `SAME`).

| When | PRs | What |
|---|---|---|
| 2026-12-12 | #2246, #2248, #2249, #2259, #2261 | stand-up: token review, monitoring, offsite snapshots, edge certificate and DNS, the cluster |
| 2026-12-12 | #2262, #2263 | the plan, seed map and `seed.sh`, the `openbao` store, the gatus canary |
| 2026-12-12/13 | #2265–#2269, #2270 | Vaultwarden-backed ExternalSecrets repointed namespace by namespace, then the alertmanager ClusterExternalSecrets |
| 2026-12-13 | leo_cal#66, paikky_calendar_export#27, ruoka-admin#66, ruskonkesateatteri#138 | the Drupal site repos' ExternalSecrets |
| 2026-12-13 | #2272/#2273, #2274–#2281, #2283/#2284 | SOPS Secrets under `kubernetes/` became ExternalSecrets in pairs: PR A set `kustomize.toolkit.fluxcd.io/prune: disabled`, PR B swapped the file, and External Secrets adopted the live Secret without deleting it |
| 2026-12-13 | #2282 | SOPS files and components nothing applied (`components/sops`, `alerts/github-status`, two alertmanager files) deleted |

No ExternalSecret or ClusterExternalSecret references a Bitwarden store any more.

### What plan 3 removes

- SOPS for `talos/`, `forge/`, `vps/` and `bootstrap/`: their recipes read OpenBao instead (`kv/infra/*`, `kv/cluster/flux-deploy-key`)
- the last SOPS file under `kubernetes/`, `external-secrets/bitwarden-eso-provider/app/secret.sops.yaml`, with `bitwarden-eso-provider` itself and its PushSecret store
- the Bitwarden ClusterSecretStores `bitwarden-fields`, `bitwarden-login` and `bitwarden-notes`
- `flux-system/sops-age`, every Flux Kustomization `decryption:` stanza and the `.sops.yaml` rules
- the migrated Vaultwarden items, except the admin logins above
- `openbao/seed/`, whose `map.yaml` becomes history

The adopted Secrets keep the `kustomize.toolkit.fluxcd.io/prune: disabled` annotation from their
SOPS days; it is harmless. Rotating the copied values is its own plan, written after plan 3.

## Provisioning

- **bao1 (meanie LXC 142) and bao2 (NUC LXC 141):** NixOS, not Debian. Build the template and create the container as in
  steps 1 and 2 of `nixos/README.md`, but with `--onboot 1` and without `link_down=1`; the address comes from the flake.
  `just nixos update` and `just nixos deploy bao1` (or `bao2`) update the OS.
- **Either of them on Debian again**, here bao1 on meanie: `pct create <free VMID> local:vztmpl/debian-13-standard_13.6-1_amd64.tar.zst --hostname bao1
  --unprivileged 1 --features nesting=1 --net0 name=eth0,bridge=node,ip=192.168.7.40/24,gw=192.168.7.1,type=veth
  --nameserver "192.168.5.8 192.168.5.9" --searchdomain vaderrp.com --rootfs rpool-zfs:8 --cores 1 --memory 1024
  --swap 512 --onboot 1 --ssh-public-keys <root keys of LXC 133, `ssh-` lines only>`, then
  `apt-get install openssh-server` inside. nftables works in the unprivileged container.
  For bao2, use `--hostname bao2`, `ip=192.168.7.41/24` and `--tags 7.41` (the NUC has the same `node` vnet and `rpool-zfs` storage; download the template
  first with `pveam download local debian-13-standard_13.6-1_amd64.tar.zst`).
- **bao3 (TrueNAS VM id 8):** NixOS, on the sparse 16 GiB zvol `Nakkiallas/Nodepool/bao3-nixos`. `just nixos image bao3` builds
  the disk; "The same for bao3" in `nixos/README.md` has the steps. `just nixos deploy bao3` updates the OS.
- **bao3 on Debian again:** Debian 13 generic cloud image on the sparse 16 GiB zvol `Nakkiallas/Nodepool/bao3`,
  1 vCPU, 1024 MiB, UEFI, autostart, VirtIO NIC on `br7` (Node VLAN) with MAC `bc:24:11:89:99:56`.
  First-boot config comes from a NoCloud seed ISO (`/mnt/Nakkiallas/Download/ISOs/bao3-seed.iso`, volume label
  `cidata`): `meta-data` (hostname), `user-data` (root's `authorized_keys` = the key in `nixos/modules/node-vlan.nix`, then
  `touch /etc/cloud/cloud-init.disabled`) and a v2 `network-config` (eth0 matched by MAC, 192.168.7.42/24, gw
  192.168.7.1, DNS 192.168.5.8/.9). Build it in WSL with
  `docker run --rm -v $PWD:/s -w /s alpine:3 sh -c 'apk add xorriso && xorriso -as mkisofs -o seed.iso -V cidata -J -r user-data meta-data network-config'`,
  then run `openbao/truenas-create-vm.sh` on TrueNAS (header has the command). The seed holds no secrets.
- **Every node, then:**
  1. `just openbao apply-node <n>` installs the package, config, firewall and cert-sync (OpenBao stays
     stopped without the seal key and certificate).
  2. Cert-sync key: `ssh-keygen -t ed25519 -N "" -C bao-cert-sync@baoN -f /root/.ssh/bao-cert-sync` on the
     node; append `command="/usr/local/bin/bao-cert-export",restrict <pubkey>` to root's `authorized_keys` on
     the edge (`ssh -p 2222 root@192.168.0.5`); pin the edge host key in the node's `known_hosts` after
     checking its fingerprint matches the one the workstation trusts.
  3. Seal key (the same 32 bytes on every node): it was generated on bao1 with
     `openssl rand -out /etc/openbao/unseal/<id>.key 32` and copied into Vaultwarden (secure note
     `openbao unseal <id>`, base64). Copy it to another node without it touching the workstation disk:
     `ssh root@192.168.7.40 cat /etc/openbao/unseal/<id>.key | just openbao place-secret <n> seal-key`.
  4. `just openbao apply-node <n>` again: OpenBao starts.
- **DNS:** edge-dns-sync owns the records (`dns_records` in `forge/config/edge/routes.yaml`, applied by
  `just forge apply-edge`): A `bao1/2/3` → the node IPs, and three A records for `bao` → all three.
- **UniFi:** a fixed-IP reservation for each node's MAC (bao1 `BC:24:11:9A:8C:43`, bao2 `BC:24:11:28:DA:23`, bao3 `bc:24:11:89:99:56`).

## Snapshots

`bao-snapshot.timer` runs at :15 every hour on every node. `bao-snapshot` exits unless its own node answers `/v1/sys/health` with 200, which only the active node does. The active node logs in with the AppRole `snapshot`, saves a Raft snapshot and uploads it to the bucket `openbao-snapshots` on `s3.vaderrp.com:9000`:

- `hourly/<yyyymmddThhmmZ>.snap`, kept 7 days
- `daily/<yyyy-mm-dd>.snap`, the first one each UTC day, kept 30 days

`minio-gdrive-sync` copies the bucket offsite. Each run pings the Healthchecks check "OpenBao snapshots" (cron `15 * * * *` UTC, 2 h grace, Local ntfy); a standby node never pings.

The bucket lives on TrueNAS native S3: owner `s3-openbao` (uid from `user.query`), with `s3-gdrive` granted `READONLY`. Its key is in `/mnt/Nakkiallas/s3/ops/creds.env` (root 600) as `OPENBAO_SNAPSHOT_AK`/`OPENBAO_SNAPSHOT_SK`. Each node holds three root 0400 files in `/etc/openbao/secrets/`:

- `snapshot-s3.env`: rclone `RCLONE_CONFIG_SNAP_*` variables plus `PING_URL`
- `snapshot-role-id`
- `snapshot-secret-id`: one per node, from `bao write -f auth/approle/role/snapshot/secret-id`

Write them with `just openbao place-secret <n> <file>`, streaming each value from its source (the TrueNAS creds file, the Healthchecks check URL, `bao`) so none is printed. Then run `just openbao apply-node <n>`, which enables the timer once all three exist. The AppRole only accepts logins from the three node addresses.

Check: `BAO_SNAPSHOT_CHECK=1 just openbao smoke` reads the newest `hourly/` object through bao1.

## Restore drill

`just openbao restore-drill [object]` (WSL, Docker) proves a snapshot restores. It starts a throwaway single-node OpenBao in Docker on 127.0.0.1:18200, initialises it with the production seal key, restores the snapshot with `-force` (default: the newest `hourly/` object, fetched through bao1), logs in as `breakglass` and compares `kv/infra/canary` with the live cluster. It prompts for the seal key (base64, from the Vaultwarden note `openbao unseal <id>`) and the breakglass password, or reads them from stdin as two lines. The container and temp files are removed on exit. No app moves to OpenBao before a drill has passed.

`just openbao snapshot` runs `bao-snapshot` on every node now; only the active node uploads.

Last passed: 2026-12-12, `hourly/20261212T2025Z.snap`.

## High availability

Tested 2026-12-12 with all three nodes in:

- **Leader stopped** (`systemctl stop openbao` on bao3): bao1 took over in 2 s, and reads through `bao.vaderrp.com` kept working. `OpenBaoDown` fired for bao3 alone after 5.5 min and cleared 48 s after it started again.
- **Node rebooted**, each coming back unsealed from its key file with no one touching it: bao1 (meanie host reboot); bao3 (VM) unsealed after 21 s and was back in step after 38 s; bao2 (the leader) unsealed after 12 s and was back after 29 s, with bao1 taking over. No canary read failed during either reboot.
- **Certificate renewed** (`edge-cert-renew bao --renew-force`, then `bao-cert-sync`): all three served the new serial within 40 s, with no OpenBao restart (`tls_auto_reload`).
- **No-op `just openbao upgrade`**: standbys, then step-down, then the old leader; 57 of 57 canary reads succeeded during the run.

The nodes are deliberately in no PBS backup job, and bao3's zvol has no snapshot task: a backup of the whole disk would hold the seal key next to the Raft data. The Raft snapshots are the backup, and a lost node is rebuilt (Runbooks).

## Runbooks

`just openbao status` shows each node's health and the Raft peers. Every `bao` command below needs an admin login in WSL (`bao login -method=oidc`, or `-method=userpass username=breakglass` if Authentik is down).

### Replace one dead node

Quorum holds with two of three, so the cluster keeps serving.

1. `bao operator raft remove-peer baoN` for the dead node.
2. Provision the node again (see Provisioning), with the same name and IP. Run `just openbao apply-node <n>`, then do the cert-sync key and `place-secret <n> seal-key`, and run `apply-node` again. The node joins by `retry_join` and unseals itself.
3. Place its snapshot secrets (Snapshots) with a new `secret-id`, and run `apply-node` once more to enable the timer.
4. `just openbao status`: three voters, one leader.

### Lost quorum (two nodes gone)

The survivor is up but unsealed with no leader, and every request fails.

- **If a lost node can come back** (a host reboot, a stopped container): bring it back. It rejoins and the cluster elects a leader. Nothing else is needed.
- **If neither can come back:** first confirm the lost nodes are gone for good, because a node left out of `peers.json` must never rejoin. Stop OpenBao on the survivor (`systemctl stop openbao`) and write `/var/lib/openbao/raft/raft/peers.json` (owner `openbao`) listing only that node:

  ```json
  [{ "id": "bao3", "address": "192.168.7.42:8201", "non_voter": false }]
  ```

  Start OpenBao. It becomes leader of a one-node cluster. Check the file is gone afterwards, so it is never read again. Then rebuild the other two as in "Replace one dead node", minus the `remove-peer` step. `peers.json` can commit Raft entries that were never committed, so use it only when no node can be brought back.
- **If the survivor's data is suspect:** rebuild from a snapshot (below).

### Rebuild from nothing

1. Provision three nodes and run `apply-node` on each (Provisioning). Place the seal key from Vaultwarden on every node: `read -rs k; printf %s "$k" | base64 -d | just openbao place-secret <n> seal-key; unset k` (paste at the silent prompt, so the key stays out of shell history), or pipe it from `bw`. Then run `apply-node` again. bao1 starts uninitialised, and the others wait in `retry_join`.
2. On bao1: `bao operator init -recovery-shares=5 -recovery-threshold=3`. Use its throwaway root token for the next step only.
3. `bao operator raft snapshot restore -force <newest.snap>`. Fetch the snapshot with `rclone` from `openbao-snapshots`, or from the Google Drive copy if TrueNAS is gone. The restore brings back the old data, recovery keys and auth config, so the new init's keys and root token become meaningless.
4. bao2 and bao3 join and unseal. Log in with the old credentials (OIDC or breakglass), then `just openbao status`, `just openbao repoint-k8s` if the cluster changed, `just openbao configure` (idempotent) and `BAO_TOKEN=… just openbao smoke`.
5. A snapshot is only readable with the seal key that was current when it was taken. Keep every retired seal key in Vaultwarden for 30 days, the life of the oldest daily snapshot.

### Seal key rotation

The static seal supports n-1 to n rotation: `current_key` takes the new key and `previous_key` the one storage is encrypted with now. The OpenBao docs do not say when storage stops needing the previous key, so this runbook tests that before dropping it.

1. On bao1: `openssl rand -out /etc/openbao/unseal/<new-id>.key 32` with `chown openbao:openbao` and `chmod 0400`. Store it in Vaultwarden as `openbao unseal <new-id>` (base64) and on paper. Copy it to the other nodes the same way as the original key, after changing `seal_key_id` in `mod.just` to `<new-id>` so that `place-secret` writes the new file name.
2. In `config/openbao.hcl.j2`, add `previous_key_id = "<old-id>"` and `previous_key = "file:///etc/openbao/unseal/<old-id>.key"` to the `seal "static"` block. Apply the standbys with `apply-node` one at a time, then `bao operator step-down` and apply the old leader. Check `just openbao status` after each.
3. Test on one standby: remove the `previous_*` lines from its rendered config by hand and restart it. If it unseals, storage is rewrapped. Remove the lines from the template, apply all nodes as in step 2, and delete `<old-id>.key` from every node. If it stays sealed, restore its config and ask upstream before going further.
4. Commit the new `seal_key_id`. Keep the old key in Vaultwarden for 30 days (see Rebuild from nothing).

### Upgrade OpenBao

Renovate bumps `versions.env`. Apply the standbys first, one at a time, waiting for each to come back unsealed and voting. Then `bao operator step-down` on the leader and apply it last. `just openbao upgrade` does this in that order. Run `just openbao smoke` before and after.
