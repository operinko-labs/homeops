# OpenBao as the single secret store (design)

Date: 2026-12-12. Status: decisions settled 2026-12-12, awaiting approval.

## Intent

Every secret Homeops uses moves into one OpenBao cluster. That covers the
SOPS files under `kubernetes/`, `bootstrap/`, `talos/`, `forge/` and `vps/`,
and the Vaultwarden items that External Secrets reads through the Bitwarden
provider. SOPS and the Bitwarden provider (`bitwarden-eso-provider`, the
`bw serve` sidecar) are retired at the end.

Why:

- **No secret ciphertext in the public repo.** The repo and its GitHub mirror
  are public, history included. The December 2026 post-quantum scare forced a
  re-encryption of every SOPS file and a long rotation list, because any
  ciphertext in git counts as exposed if its crypto falls. With OpenBao, git
  holds only paths.
- **One copy of each value.** The volsync S3 secret had 46 copies across SOPS,
  Vaultwarden fields and cluster Secrets. Rotation should mean one write.
- **Less fragile plumbing.** The `bw serve` sidecar has broken every
  ExternalSecret refresh once already (Bitwarden CLI 2026.7 host allowlist).
  External Secrets talks to OpenBao natively.

## Goals

- OpenBao survives **the loss of any one physical host** (meanie, NUC,
  TrueNAS) without anyone touching it.
- OpenBao survives **a full Kubernetes rebuild** untouched. Bootstrapping a
  new cluster needs one scripted OpenBao step, not a restore.
- Restarts and reboots need no human: nodes unseal themselves.
- Each secret value lives in exactly one KV path (app admin logins also keep
  a Vaultwarden copy; see Non-goals). Shared values (S3 keys,
  Postgres superuser, Harbor robot) live once under a shared path and many
  ExternalSecrets point at it.
- Off-cluster consumers (`just talos render-config`, `just forge …`,
  `just vps …`, `just bootstrap`) read from OpenBao instead of `sops -d`.
- Backups that can rebuild OpenBao from nothing, with a restore that has been
  run at least once before cut-over.

## Non-goals

- Dynamic secrets (database credentials, PKI, Transit). Easy to add later.
- Per-app least-privilege policies in the first pass. Today one Bitwarden
  account can read everything; the first OpenBao store matches that, and
  per-namespace policies come after the migration.
- Replacing Vaultwarden for personal passwords. Vaultwarden stays for
  personal passwords and OpenBao's recovery material (decided 2026-12-12).
  Any value the cluster uses lives only in OpenBao, and its Vaultwarden item
  is deleted once migrated, with one exception: app admin logins Olli signs
  in with (today Grafana, Harbor, Stalwart, Bulwark and torn-tracker) are
  kept in both, so Vaultwarden can still autofill them. Rotating one of those
  means updating both copies; `openbao/README.md` lists them.
- Rewriting git history. Old ciphertext stays in history; values on the open
  rotation list are rotated, not just moved.

## Anti-goals (failure even if it "works")

- An OpenBao outage blanks or deletes Kubernetes Secrets. Today's behaviour
  must hold: Secrets keep their last values while the store is unreachable
  (`deletionPolicy: Retain`, refresh failures keep the old data).
- A cluster rebuild needs OpenBao restored from backup.
- Any secret value, encrypted or not, lands in git again.
- One host holds the only copy of the unseal key or the recovery keys.
- OpenBao depends on something that runs inside the cluster to start, unseal
  or serve (Authentik, in-cluster DNS, cert-manager, Versity is fine only for
  backups).

## Constraints

- Physical hosts: meanie (Proxmox, also Forgejo, the edge Traefik and runners),
  the NUC (Proxmox, weakest: N6005 CPU, a single NVMe being replaced
  2026-12-12, also Plex/Tdarr and Vaultwarden), TrueNAS (DL380, storage, Versity
  S3, NFS). Each also runs Talos nodes, so none is outside the cluster's failure
  domains; three hosts give a three-voter Raft quorum.
- With two hosts down OpenBao has no quorum and is unavailable. Accepted:
  Secrets keep working, and with meanie and TrueNAS both down 5 of 7 Talos
  nodes are gone anyway.
- The Kubernetes CA changes on a rebuild and on `talosctl rotate-ca` (done
  2026-11-15). The OpenBao Kubernetes auth config holds that CA, so both events
  need the scripted re-point step.
- OpenBao 2.7.x is current. In 2.7 most built-in auto-unseal mechanisms became
  plugins; the static key seal is still built in. Standby nodes serve reads on
  Raft since 2.5.
- External Secrets' Vault provider takes one `server` URL.
- Repo conventions apply: everything through PRs on Forgejo, Renovate pins
  with `# renovate:` comments, `just` recipes, Conventional Commits.

## Approaches considered

**A. Three OpenBao nodes outside Kubernetes, one per physical host (picked).**
One Raft cluster of three voters: an LXC on meanie, an LXC on the NUC, and a
node on TrueNAS. Survives a host loss through quorum and a cluster rebuild
because it isn't in the cluster. Costs three hosts to maintain, kept cheap by
`just` recipes and Renovate-pinned versions like the edge Traefik.

**B. Three replicas in Kubernetes plus a restore path.** The OpenBao Helm
chart, replicas spread over the `vaderrp.com/hypervisor` label. Host loss is
handled the same way; a rebuild restores the latest Raft snapshot from S3
before External Secrets starts. Self-maintaining through Flux and Renovate,
but the rebuild path is a procedure only exercised in a disaster, and it
inverts the bootstrap order (OpenBao, then External Secrets, then kopiur,
whose restores need secrets from OpenBao).

**Dropped: one external OpenBao plus one in-cluster** (synced, or one
unsealing the other). Two systems to keep consistent for nothing A lacks.
**Dropped: a single external node.** Survives a rebuild but not a host loss.

Picked A because surviving a rebuild without a special procedure is the main
reason to leave SOPS, and its upkeep is a recipe plus Renovate.

## Design

### Nodes

| Node | Host | Form |
|------|------|------|
| bao1 | meanie | Debian LXC |
| bao2 | NUC | Debian LXC |
| bao3 | TrueNAS | small Debian VM, like the PBS VM (decided 2026-12-12) |

- Each node gets a static address on the Node VLAN (`192.168.7.0/24`) and
  DNS records `bao1/2/3.vaderrp.com` in Technitium, created outside the
  cluster so they exist during a rebuild.
- Small footprint: 1 vCPU, 512 MiB to 1 GiB RAM, a few GiB of disk each
  (builder sizes it). Raft data goes on the host's redundant storage (meanie
  rpool mirror, TrueNAS pool); the NUC's single disk is accepted because Raft
  replicates.
- The OpenBao version is pinned in `openbao/versions.env` with a
  `# renovate: datasource=github-releases depName=openbao/openbao` comment.
  All three nodes are plain Debian and install the official release binary
  or package at that version, so one `apply-node` recipe builds them all.

### Listeners and addresses (per-node cluster listeners)

Each node runs in direct-access mode, as the OpenBao HA docs recommend:

```hcl
listener "tcp" {
  address         = "<node-ip>:8200"   # API: clients, External Secrets, CLI
  cluster_address = "<node-ip>:8201"   # per-node cluster listener
  tls_cert_file   = "/etc/openbao/tls/fullchain.pem"
  tls_key_file    = "/etc/openbao/tls/privkey.pem"
  tls_auto_reload = true
}

api_addr     = "https://baoN.vaderrp.com:8200"
cluster_addr = "https://<node-ip>:8201"
```

- Port **8201** carries Raft replication and request forwarding between the
  three nodes. OpenBao secures it with its own mutual TLS (a self-signed
  ECDSA key the active node advertises through storage), so it needs no
  certificates from us. Only the three nodes may reach 8201.
- Port **8200** is the API. Reachable from the Node VLAN (Talos nodes) and the
  admin workstation. Nothing public. The forge and vps hosts need no access:
  their recipes render on the workstation and push over SSH.
- Request forwarding stays on (the default): a write sent to a standby is
  forwarded to the leader over 8201. Standby reads stay on (the default), so
  most External Secrets traffic is answered by whichever node it reaches.
- **API certificate:** a public-CA certificate covering
  `bao.vaderrp.com` and `bao1/2/3.vaderrp.com`, issued by DNS-01. Builder's
  call how: per-node lego like the edge, or delivered by the edge's existing
  cert-export path. It must keep renewing while the cluster is down.
- **One client address:** `bao.vaderrp.com` resolves to all three node IPs.
  Go clients (External Secrets, the `bao` CLI) dial the addresses in turn, so
  a dead node costs a connect timeout, not an outage. No load balancer and no
  floating IP, which the docs also discourage (redirect loops). Every node's
  `api_addr` stays its own name, so redirects (when a client opts out of
  forwarding) always land on a real node.
- `ui = true`, so values can be looked up in the browser at
  `https://bao.vaderrp.com:8200/ui`.
- Host firewalls (nftables on each node) enforce the
  port rules; UniFi zones are a second layer if the builder wants one.

### Storage and seal

- Integrated Raft, three voters, `node_id` = `bao1/2/3`, `retry_join` listing
  all three `leader_api_addr`s with `leader_tls_servername` set.
- **Static key seal** so every node unseals itself:

  ```hcl
  seal "static" {
    current_key_id = "<yyyymmdd>-1"
    current_key    = "file:///etc/openbao/unseal/<yyyymmdd>-1.key"
  }
  ```

  All three nodes share the key (32 random bytes, mode 0400, owned by the
  openbao user, outside the Raft data path and outside any backup that holds
  the Raft data). A copy lives in Vaultwarden as a secure note. Rotation uses
  `previous_key_id` / `previous_key`.
- The trade-off, accepted: someone who steals a node's whole disk gets the
  key and the data together. In exchange no reboot pages anyone.
- `bao operator init` with the static seal yields **recovery keys**
  (5 shares, threshold 3). They go in Vaultwarden and on paper, never on a
  node. The initial root token is revoked once auth methods and policies
  exist; `bao operator generate-root` with recovery keys is the way back.

### Auth and policies

- **Kubernetes auth** at `auth/kubernetes` for External Secrets. OpenBao uses
  the client's own service-account JWT as the reviewer JWT (no long-lived
  reviewer token), so the External Secrets service account gets
  `system:auth-delegator`. Config holds `kubernetes_host`
  (`https://cluster.vaderrp.com:6443`) and the cluster CA.
- Role `external-secrets`: bound to the External Secrets service account,
  policy `eso-read` (read on `kv/data/*`, list on `kv/metadata/*`). No write
  policy: the `bitwarden-push` store has no PushSecret using it.
- External Secrets logs in on every reconcile by default. With ~230 refs and
  two ClusterExternalSecrets fanned out to every namespace, the default 768h
  token TTL would pile tokens up in Raft. The role gets a short `token_ttl`
  (minutes, builder picks) and `token_max_ttl`; the builder may also turn on
  External Secrets' auth caching.
- Policy `snapshot` (`read` on `sys/storage/raft/snapshot`) for the snapshot
  timer, through a periodic token or AppRole on the snapshot node(s)
  (builder's call). That credential lives on disk; see Backups.
- **OIDC via Authentik** for people day to day, mapped to an `admin` policy.
- **Break-glass userpass** account `breakglass` with `admin`, password in
  Vaultwarden. Needed because Authentik runs in the cluster and is down during
  a rebuild.
- `just` recipes use the operator's `bao login` token (`~/.vault-token` /
  `BAO_TOKEN`); none store tokens.

### KV layout

KV v2 mounted at `kv/`.

| Path | Holds |
|------|-------|
| `kv/<namespace>/<app>` | an app's own secrets, one field per key |
| `kv/shared/<name>` | values used by many apps (`versity-volsync`, `postgres-superuser`, `harbor-robot`, `cloudflare-dns`, …) |
| `kv/cluster/flux-deploy-key` | the Flux Forgejo deploy key |
| `kv/infra/talos` | Talos machine secrets (today `talos/secrets.sops.yaml`) |
| `kv/infra/forge` | `forge/secrets.sops.yaml` |
| `kv/infra/vps` | `vps/` secrets |
| `kv/infra/bootstrap` | anything `bootstrap/` still needs |

ExternalSecrets reference `remoteRef.key: <path without kv/>` and
`property: <field>`. A ClusterSecretStore `openbao` replaces
`bitwarden-fields`, `bitwarden-login`, `bitwarden-notes`,
`bitwarden-credentials` and `bitwarden-push`.

### Kubernetes side

- `ClusterSecretStore/openbao`: Vault provider, `version: v2`,
  `path: kv`, server `https://bao.vaderrp.com:8200`, Kubernetes auth with role
  `external-secrets`.
- SOPS-only cluster secrets become ExternalSecrets in place.
- `kubernetes/components/sops/cluster-secrets.sops.yaml` is deleted, not
  migrated: nothing uses `postBuild.substituteFrom`, nothing references the
  component, and its one key (`SECRET_DOMAIN`) isn't secret.
- Existing refresh and retention settings stay (`refreshInterval: 1h`,
  `deletionPolicy: Retain`).
- OpenBao metrics (`/v1/sys/metrics`) scraped by kube-prometheus-stack with a
  ScrapeConfig; Gatus checks `/v1/sys/health` on each node; alerts for a
  sealed node, no leader, fewer than three voters, and snapshot age.

### Off-cluster consumers

- `just talos render-config`: `bao kv get -format=json kv/infra/talos`
  replaces `sops -d talos/secrets.sops.yaml` as the minijinja input. Same for
  `forge` (`kv/infra/forge`) and `vps` (`kv/infra/vps`). The JSON shape must
  match what the templates read today.
- **`just bootstrap`** replaces its SOPS applies. Those already point at
  `kubernetes/components/common/sops/…`, which no longer exists (also in
  `scripts/bootstrap-apps.sh`), so this fixes a broken path rather than
  replacing a working one.
  1. Require a `bao login` (break-glass during a real rebuild) **before the
     `talos` stage**, because `just talos apply-node` now reads OpenBao.
  2. Re-point `auth/kubernetes/config` at the new cluster's CA and host.
  3. Apply the Flux deploy key from `kv/cluster/flux-deploy-key`.
  4. Let the helmfile install External Secrets with `ClusterSecretStore/openbao`;
     everything else, kopiur's repository credentials included, arrives
     through External Secrets, so kopiur restores work as they do today.
- A `just openbao repoint-k8s` recipe runs step 2 alone, for
  `talosctl rotate-ca`.

### Backups and recovery

- Hourly `bao operator raft snapshot save` to the Versity bucket on
  `s3.vaderrp.com`, from a timer on one node (builder's call which, or all
  three with a lock), pinging Healthchecks like `update-lxcs`. The existing
  offsite sync carries the bucket to Google Drive. Keep 7 days of hourlies
  plus dailies for 30 days (builder may adjust).
- Secrets that stay on disk outside OpenBao, and nowhere else:
  - the unseal key (every node);
  - the snapshot node's OpenBao credential (`snapshot` policy only) and its S3
    credential, scoped to the snapshot bucket prefix;
  - a Cloudflare DNS token scoped to `vaderrp.com`, only if the builder
    chooses per-node lego for certificates.
  Each has a copy in Vaultwarden so a node can be rebuilt.
- Snapshots are encrypted by OpenBao's barrier; restoring needs the unseal key
  from Vaultwarden.
- Proxmox PBS also backs up the two LXCs; that is a convenience, not the
  recovery path.
- Recovery runbooks in `openbao/README.md`:
  - replace one dead node (new node joins via `retry_join`, remove the old
    peer with `bao operator raft remove-peer`);
  - lose quorum (recover from the surviving node's data with `peers.json`, or
    restore a snapshot);
  - rebuild from nothing (fresh nodes, same seal key, `raft snapshot restore`).
- **Done means:** a full restore from a snapshot into scratch nodes has been
  run and its secrets read back before any app is switched over.

### Repo layout

- New `openbao/` directory and `just openbao` module, shaped like `forge/`:
  `versions.env`, `config/openbao.hcl.j2`, `apply-node.sh`, recipes
  `apply-node <n>`, `upgrade` (rolling: standbys first, then step down the
  leader), `snapshot`, `restore`, `repoint-k8s`, `status`.
- Node configs hold no secrets; the unseal key and the snapshot S3 credential
  are placed once by hand from Vaultwarden (or by a recipe that reads them
  from Vaultwarden on the workstation and streams them over SSH, never via
  git).
- `AGENTS.md` sections on Secrets and ExternalSecret conventions are rewritten
  at the end.

## Migration

Each phase lands through its own PR(s) and is verified live before the next.

1. **Stand up.** Build bao1–bao3, init, static seal, auth methods, policies,
   KV mount, snapshots, monitoring. Run the restore drill.
2. **Seed.** A script (kept in `openbao/`, run from the workstation) reads
   every Vaultwarden item an ExternalSecret references (through `bw serve`)
   and every live SOPS file, and writes them to their KV paths, folding
   duplicate values into `kv/shared/`. It prints a mapping table (old
   reference → new path/field) for the PRs, never the values. Values still
   open on the December post-quantum rotation list (kept in the uncommitted
   2026-12-03 plan, not here, because this repo is public) are rotated on the
   way in instead of copied, one by one, each with its consumers checked. The
   Talos CA keys that were left alone in November stay out of scope.
3. **Canary.** Add `ClusterSecretStore/openbao` next to the Bitwarden stores.
   Switch one app's ExternalSecrets (gatus, as in the post-quantum canary).
   Verify the target Secret's data hash is unchanged (for rotated values,
   check the consumer works instead).
4. **Flip namespaces.** Repoint ExternalSecrets namespace by namespace, then
   the ClusterExternalSecrets. Before each merge, compare rendered Secret
   data hashes old vs new; after, check `refreshTime` on every ExternalSecret.
5. **Replace SOPS in the cluster.** Each `*.sops.yaml` under `kubernetes/`
   becomes an ExternalSecret (`cluster-secrets` is deleted); then the
   bootstrap stage.
6. **Off-cluster.** Talos, forge, vps and bootstrap recipes read from OpenBao.
   Prove each with a dry run (`talosctl apply-config --dry-run` shows no diff,
   `just forge apply-edge` is a no-op).
7. **Retire.** Remove `bitwarden-eso-provider`, the Bitwarden stores, the
   `sops-age` secret, `decryption:` stanzas, `kubernetes/components/sops`,
   `.sops.yaml` and the live `*.sops.yaml` files. `archive/` is deleted or
   left as dead history (builder asks). The ESO Vaultwarden account is
   disabled, and the Vaultwarden items that were migrated are deleted, except
   the app admin logins.

## Left to the builder

- Exact IPs, VMIDs and resource sizes.
- Certificate delivery for the API listener, within the rule that it keeps
  renewing while the cluster is down.
- Which node(s) run the snapshot timer and how they avoid double runs.
- PR granularity within each migration phase.
