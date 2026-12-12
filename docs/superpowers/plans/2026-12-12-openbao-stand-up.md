# OpenBao Stand-up Implementation Plan (plan 1 of 3)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A three-node OpenBao Raft cluster outside Kubernetes (bao1 on meanie, bao2 on the NUC, bao3 on TrueNAS) that unseals itself, is reachable at `https://bao.vaderrp.com:8200`, is configured as code, backs itself up hourly, has a tested restore, and is monitored. No app uses it yet.

**Architecture:** A new `openbao/` directory and `just openbao` module shaped like `forge/`: Jinja templates rendered on the workstation and pushed over SSH by idempotent `apply-*.sh` scripts. The edge LXC issues the API certificate and the nodes pull it, exactly like `scripts/technitium-cert-sync/`. A smoke script (`openbao/smoke.sh`, modelled on `forge/edge-smoke.sh`) is written first and is the test every task extends.

**Tech Stack:** OpenBao 2.7.x (official `.deb` from GitHub releases), Debian 13, nftables, systemd timers, rclone, minijinja-cli, just, lego on the edge, kube-prometheus-stack `ScrapeConfig`/`PrometheusRule`, Gatus.

**Spec:** `docs/superpowers/specs/2026-12-12-openbao-secrets-design.md` (sections Nodes, Listeners and addresses, Storage and seal, Auth and policies, KV layout, Backups and recovery, Repo layout; migration phase 1).

**Later plans** (written once this one is live, because they depend on its paths and on the seed script's mapping output):
- Plan 2: seed script, `ClusterSecretStore/openbao`, gatus canary, namespace flips, SOPS files under `kubernetes/` replaced (migration phases 2–5).
- Plan 3: Talos, forge, vps and bootstrap recipes on OpenBao, then retire SOPS, `bitwarden-eso-provider` and the migrated Vaultwarden items (phases 6–7).

## Global Constraints

- OpenBao version pinned in `openbao/versions.env` as `OPENBAO_VERSION=v2.7.<latest patch at Task 1>` with `# renovate: datasource=github-releases depName=openbao/openbao`; all three nodes run that version.
- Nodes are plain Debian 13: bao1 = unprivileged LXC on meanie, bao2 = unprivileged LXC on the NUC, bao3 = small Debian VM on TrueNAS. Each has a static Node VLAN (`192.168.7.0/24`) address.
- Names: `bao1.vaderrp.com`, `bao2.vaderrp.com`, `bao3.vaderrp.com`; client name `bao.vaderrp.com` = three A records, one per node.
- Listener per node: `address = "<ip>:8200"`, `cluster_address = "<ip>:8201"`; `api_addr = "https://baoN.vaderrp.com:8200"`; `cluster_addr = "https://<ip>:8201"`; `ui = true`; request forwarding and standby reads left at their defaults (on).
- Port 8201: only the three node IPs. Port 8200: Node VLAN `192.168.7.0/24` plus the admin workstation. Nothing public.
- Raft: `node_id` = `bao1|bao2|bao3`, three voters, `retry_join` for all three with `leader_tls_servername`.
- Seal: `seal "static"` with one shared 32-byte key at `/etc/openbao/unseal/<key-id>.key`, mode 0400, owner `openbao`, outside the Raft path. Copy in Vaultwarden. Recovery keys: 5 shares, threshold 3, Vaultwarden + paper, never on a node. Root token revoked at the end of Task 5.
- Secrets allowed on node disks, and nothing else: the unseal key (all nodes); the snapshot AppRole `role_id`/`secret_id` and the snapshot bucket's S3 credential (all nodes, since all run the snapshot timer). No Cloudflare token on any node.
- KV v2 mounted at `kv/`. Policies `admin`, `eso-read`, `snapshot`. Auth: `userpass` (`breakglass` only), `oidc` (Authentik), `kubernetes` (role `external-secrets`, `token_ttl=10m`, `token_max_ttl=20m`), `approle` (role `snapshot`).
- No secret value in git, rendered output, CI logs or commit messages. Recipes stream secrets over SSH from stdin.
- Every change lands through a Forgejo PR; Conventional Commits, lowercase descriptions, no AI attribution lines.
- Shell: bash, `set -euo pipefail`, 4-space indent, passes `shellcheck` (repo `.shellcheckrc`).

## Review Focus

1. **A node reboots** (Proxmox host update, TrueNAS update): it must come back unsealed and rejoin Raft with no human. Pinned by the reboot test in Task 5.
2. **The leader dies while clients read through `bao.vaderrp.com`**: reads must keep working within seconds via another node. Pinned by the leader-stop test in Task 5.
3. **The edge renews the certificate**: nodes must serve the new one without a restart. Pinned by the forced-renew test in Task 3.
4. **The snapshot timer fires on all three nodes, or leadership changes mid-hour**: exactly one snapshot per hour must be uploaded. Pinned by the three-node timer test in Task 7.
5. **Someone on the LAN probes the ports**: 8201 must be closed to everything except the other nodes, and 8200 must not answer from outside the allowed ranges. Pinned by the firewall checks in `smoke.sh` (Task 1, run in Tasks 4 and 5).

---

### Task 1: `openbao/` module skeleton and the smoke test

**Files:**
- Create: `openbao/mod.just`, `openbao/versions.env`, `openbao/README.md`, `openbao/smoke.sh`
- Modify: `.justfile` (add `mod openbao "openbao"` after `mod forge "forge"`)

**Interfaces:**
- Produces: `openbao/mod.just` variables `bao1_ip`, `bao2_ip`, `bao3_ip` (the chosen addresses) and a private helper `node_ip n` mapping `1|2|3` to them; recipe `smoke` running `bash openbao/smoke.sh`; `openbao/smoke.sh` with sections that later tasks extend, each a function: `check_dns`, `check_tls`, `check_health`, `check_firewall`, `check_auth` (runs only when `BAO_TOKEN` is set), `check_snapshot` (only when `BAO_SNAPSHOT_CHECK=1`).

- [ ] **Step 1: Choose the three Node VLAN addresses**

Pick three free addresses in `192.168.7.0/24` (proposal: `192.168.7.40`–`.42`). Check each is unused: no ping/ARP answer, no UniFi client or DHCP reservation, not in `talos/nodes/*.yaml.j2`, `forge/mod.just` or `vps/`. Record them in `openbao/mod.just` and the README host table (columns as in `forge/README.md`: Host, Where, VMID, IP, Role).

- [ ] **Step 2: Write `openbao/smoke.sh`**

Same `check name got expected` helper and `fails` counter as `forge/edge-smoke.sh`; exits non-zero on any FAIL. Checks:
- `check_dns`: each `baoN.vaderrp.com` resolves to its IP from `mod.just`; `bao.vaderrp.com` resolves to exactly those three IPs (sorted compare).
- `check_tls`: for each node, `openssl s_client -connect <ip>:8200 -servername baoN.vaderrp.com` verifies against the system trust store, the SAN list contains `bao.vaderrp.com` and `baoN.vaderrp.com`, and expiry is more than 14 days away.
- `check_health`: `curl https://baoN.vaderrp.com:8200/v1/sys/health?standbyok=true` returns HTTP 200 with `initialized=true` and `sealed=false` on all three; exactly one node returns 200 without `standbyok` (the active node).
- `check_firewall`: from the workstation, TCP connect to `<ip>:8201` times out or is refused on all three; TCP connect to `<ip>:8200` succeeds.

The script reads node IPs from `openbao/mod.just` (grep the `baoN_ip :=` lines) so there is one source of truth.

- [ ] **Step 3: Run the smoke test and confirm it fails**

Run: `just openbao smoke` (from WSL)
Expected: FAIL on every DNS, TLS, health and firewall check (nothing exists yet), exit code 1.

- [ ] **Step 4: Pin the version**

`openbao/versions.env` holds `OPENBAO_VERSION` with the Renovate comment from Global Constraints; look up the latest `v2.7.x` tag on `github.com/openbao/openbao/releases`. Confirm the release ships `bao_<ver>_linux_amd64.deb` (or the equivalent `.deb` name) and a checksums file; record the asset name pattern in a comment.

- [ ] **Step 5: shellcheck and commit**

Run: `shellcheck openbao/smoke.sh` → no output.
Commit: `feat(openbao): add the openbao module and its smoke test`.

---

### Task 2: Edge issues the OpenBao certificate

**Files:**
- Modify: `forge/config/edge/edge-cert-renew.sh` (new set `bao`), `forge/mod.just` and `forge/apply-edge.sh` only if the new forced-command file needs copying/installing, `forge/edge-smoke.sh` (SAN check for the bao bundle), `forge/README.md` (manual-state list)
- Create: `forge/config/edge/bao-cert-export`

**Interfaces:**
- Produces: on the edge LXC, lego certificate directory for `bao.vaderrp.com` with SANs `bao.vaderrp.com`, `bao1.vaderrp.com`, `bao2.vaderrp.com`, `bao3.vaderrp.com`; forced command `/usr/local/bin/bao-cert-export` that tars `fullchain.pem` and `privkey.pem` of that set to stdout (`tar -czhf -`, same as `cert-export`); one `authorized_keys` line per node key, `command="/usr/local/bin/bao-cert-export",restrict`.

- [ ] **Step 1: Add the SAN check to `forge/edge-smoke.sh`**

The bundle's SANs are read the same way the existing technitium SAN check reads `_.dns.vaderrp.com` (on the edge, via `ssh -p 2222`); expected set exactly `bao.vaderrp.com bao1.vaderrp.com bao2.vaderrp.com bao3.vaderrp.com`.

- [ ] **Step 2: Run it and confirm it fails**

Run: `bash forge/edge-smoke.sh 192.168.0.5` → FAIL on the bao SAN check only.

- [ ] **Step 3: Add the `bao` set**

`edge-cert-renew.sh`: `all | bao) run -d bao.vaderrp.com -d bao1.vaderrp.com -d bao2.vaderrp.com -d bao3.vaderrp.com "$@" || failed=1 ;;`. Add `bao-cert-export` beside `cert-export`, installed by `apply-edge.sh` the same way. Confirm `edge-cert-hook` ignores or handles a set Traefik doesn't serve (Traefik must not start serving this cert on its routes).

- [ ] **Step 4: Apply and issue**

Run: `just forge apply-edge`, then on the edge `edge-cert-renew bao`.
Run: `bash forge/edge-smoke.sh 192.168.0.5` → all OK.

- [ ] **Step 5: Commit**

`feat(forge): issue the OpenBao certificate on the edge`.

---

### Task 3: Node configuration templates and `apply-node`

**Files:**
- Create: `openbao/config/openbao.hcl.j2`, `openbao/config/nftables.conf.j2`, `openbao/config/bao-cert-sync.sh`, `openbao/config/bao-cert-sync.service`, `openbao/config/bao-cert-sync.timer`, `openbao/apply-node.sh`
- Modify: `openbao/mod.just` (recipes `apply-node n`, `place-secret n name`, `ssh n`), `openbao/README.md`

**Interfaces:**
- Consumes: Task 1 `node_ip`; Task 2 forced command on `root@192.168.0.5` port 2222.
- Produces:
  - `just openbao apply-node <1|2|3>`: renders the templates with `node_name`, `node_ip`, `peer_ips`, `admin_ip`, `seal_key_id`, `openbao_version`, stages them like `forge/mod.just` (`/root/.homeops-staging`), runs `apply-node.sh`, removes staging. Idempotent.
  - `just openbao place-secret <n> <name>`: reads stdin, writes `/etc/openbao/secrets/<name>` (or `/etc/openbao/unseal/<key-id>.key` for `name=seal-key`) mode 0400 owner `openbao`, never echoes. Names used later: `seal-key`, `snapshot-role-id`, `snapshot-secret-id`, `snapshot-s3.env`.
  - Node paths: config `/etc/openbao/openbao.hcl`, data `/var/lib/openbao/raft`, TLS `/etc/openbao/tls/{fullchain,privkey}.pem`, cert-sync key `/root/.ssh/bao-cert-sync`.

- [ ] **Step 1: Render test**

For each n, `minijinja-cli` renders `openbao.hcl.j2` without undefined variables (`--strict`), and the rendered file contains `node_id = "baoN"`, `api_addr = "https://baoN.vaderrp.com:8200"`, `cluster_addr = "https://<ip>:8201"`, three `retry_join` blocks and `seal "static"`. Put this as a `render-check` recipe in `mod.just`; run it, expect FAIL (templates missing).

- [ ] **Step 2: Write the templates**

- `openbao.hcl.j2`: values from Global Constraints; `retry_join` per peer with `leader_api_addr = "https://baoX.vaderrp.com:8200"` and `leader_tls_servername = "baoX.vaderrp.com"`; listener TLS files above with `tls_auto_reload = true`; listener `telemetry { unauthenticated_metrics_access = true }`; top-level `telemetry { prometheus_retention_time = "24h" disable_hostname = true }`.
- `nftables.conf.j2`: inet filter, default drop on input; allow established, loopback, ICMP, SSH 22 from the admin workstation and the LAN admin range used for the other LXCs, 8200 from `192.168.7.0/24` and `admin_ip`, 8201 from `peer_ips` only.
- `bao-cert-sync.sh`: adapted from `scripts/technitium-cert-sync/technitium-cert-sync.sh` (same fetch, atomic swap, only when changed); no PKCS#12 step; target `/etc/openbao/tls/`, owner `openbao`; `tls_auto_reload` picks the change up. Timer daily plus `OnBootSec=2min`.
- `apply-node.sh`: installs the pinned `.deb` only when the installed version differs, after verifying its SHA-256 against the release checksums file; installs nftables, rclone, jq; writes the files; `systemctl enable --now nftables bao-cert-sync.timer openbao`; refuses to start `openbao` if the seal key file is missing (prints the `place-secret` command instead).

- [ ] **Step 3: Run the render check**

Run: `just openbao render-check` → PASS for all three nodes. `shellcheck openbao/*.sh openbao/config/*.sh` → clean.

- [ ] **Step 4: Commit**

`feat(openbao): add node templates and apply-node`.

---

### Task 4: Provision the three nodes

Manual host steps plus applies; the user does any step needing the Proxmox or TrueNAS UI, Technitium UI or Vaultwarden.

**Files:**
- Modify: `openbao/README.md` (provisioning section: exact `pct create` lines, the TrueNAS VM settings, DNS records, seal-key procedure), `openbao/mod.just` (VMIDs as comments)

**Interfaces:**
- Consumes: Task 3 `apply-node`, `place-secret`; Task 2 `bao-cert-export`.
- Produces: three running hosts with SSH as root by key, `openbao` installed and running, uninitialized.

- [ ] **Step 1: bao1 on meanie**

`pct create` from `debian-13-standard`, unprivileged, `nesting=1`, bridge `node`, static IP from Task 1, `rpool-zfs` 8G, 1 core, 1024 MiB, onboot. Same conventions as LXC 133 in `forge/README.md`. Confirm nftables works inside the unprivileged CT (`nft list ruleset`); if it doesn't, use the Proxmox per-CT firewall with the same rules and note it in the README.

- [ ] **Step 2: bao2 on the NUC**

After the NUC reinstall is finished and verified. Same as bao1, NUC storage. Note in the README that `update-lxcs` covers meanie only, so bao2 OS updates are manual or a NUC copy of that job.

- [ ] **Step 3: bao3 on TrueNAS**

Debian 13 VM: 1 vCPU, 1024 MiB, 16 GiB zvol on `Nakkiallas`, NIC on the Node VLAN bridge, autostart. Root SSH by key. Check against the TrueNAS minimum-memory setting (16 GB reserve since 2026-12-05) that the VM fits.

- [ ] **Step 4: DNS and cert-sync keys**

User adds in the Technitium UI (zone `vaderrp.com`, records unowned so neither external-dns nor edge-dns-sync touches them): A `bao1/2/3` → node IPs, and three A records for `bao` → all three IPs. On each node generate `/root/.ssh/bao-cert-sync` (ed25519); add the three public keys to the edge `authorized_keys` with the Task 2 forced command; pin the edge host key in each node's `known_hosts` the way `scripts/technitium-cert-sync/README.md` describes.

- [ ] **Step 5: Seal key**

On the workstation: `openssl rand 32 | base64` → user saves it as the Vaultwarden secure note `openbao unseal <key-id>` (key id `yyyymmdd-1`). Then per node: `bw get notes <id> | base64 -d | just openbao place-secret <n> seal-key` (or paste from the vault into stdin). Never write it to the workstation disk.

- [ ] **Step 6: Apply all three**

Run: `just openbao apply-node 1`, `2`, `3`.
Run: `just openbao smoke`
Expected: DNS, TLS and firewall checks OK; health checks FAIL with `initialized=false` (init is Task 5).

- [ ] **Step 7: Commit**

`docs(openbao): record node provisioning`.

---

### Task 5: Initialise, verify HA behaviour, configure as code

**Files:**
- Create: `openbao/configure.sh`, `openbao/policies/admin.hcl`, `openbao/policies/eso-read.hcl`, `openbao/policies/snapshot.hcl`, `kubernetes/apps/external-secrets/external-secrets/app/openbao-auth-delegator.yaml`
- Modify: `openbao/mod.just` (recipes `configure`, `repoint-k8s`, `status`), `openbao/smoke.sh` (`check_auth`, Raft peers, HA tests), `kubernetes/apps/external-secrets/external-secrets/app/kustomization.yaml`, `openbao/README.md`

**Interfaces:**
- Consumes: Task 4 nodes.
- Produces:
  - `just openbao configure` (needs `BAO_TOKEN` with admin): idempotently enables `kv` (kv-v2 at `kv/`), the three policies from files, `userpass` with user `breakglass` (password read from stdin only on first creation or with `--reset`), `oidc` (Authentik discovery URL, client id/secret read from stdin, role `admin` → policy `admin`), `kubernetes` auth plus role `external-secrets` (bound SA `external-secrets`, namespace `external-secrets`, policy `eso-read`, `token_ttl=10m`, `token_max_ttl=20m`), `approle` with role `snapshot` (policy `snapshot`, `token_ttl=5m`, `token_bound_cidrs` = the three node IPs, `secret_id_ttl=0`).
  - `just openbao repoint-k8s`: writes `auth/kubernetes/config` with `kubernetes_host=https://cluster.vaderrp.com:6443` and the CA from the current kubeconfig (`kubectl config view --raw --minify`), no reviewer JWT (client JWT is used).
  - Policies: `eso-read` = `read` on `kv/data/*`, `list` on `kv/metadata/*`; `snapshot` = `read` on `sys/storage/raft/snapshot`; `admin` = full admin.
  - `ClusterRoleBinding` `openbao-auth-delegator`: `system:auth-delegator` → SA `external-secrets/external-secrets`.

- [ ] **Step 1: Extend the smoke test**

`check_auth` (with `BAO_TOKEN`): `bao operator raft list-peers` shows bao1–bao3, all voters, one leader; `kv/` is type `kv` version 2; policies `admin`, `eso-read`, `snapshot` exist; `auth/kubernetes/role/external-secrets` has `token_ttl` 600; a Kubernetes login with `kubectl create token external-secrets -n external-secrets --duration=10m` succeeds and its token can read `kv/data/infra/canary`. Run: FAIL (not initialised).

- [ ] **Step 2: Initialise (user present)**

On bao1: `bao operator init -recovery-shares=5 -recovery-threshold=3`. The user copies the recovery keys and root token into Vaultwarden and onto paper straight from the terminal; nothing is logged or saved to a file. bao2 and bao3 join through `retry_join`.

- [ ] **Step 3: Configure**

Merge the auth-delegator manifest through a PR first. The user creates an OAuth2/OIDC provider and application `openbao` in the Authentik UI (as for Forgejo in `forge/README.md`) with redirect URIs `https://bao.vaderrp.com:8200/ui/vault/auth/oidc/oidc/callback` and `http://localhost:8250/oidc/callback`, scopes `openid email profile`, and records it in the README's manual-state list. Then, with the root token in `BAO_TOKEN`: `just openbao configure`, `just openbao repoint-k8s`, write the canary `bao kv put kv/infra/canary value=<random>`. Log in as `breakglass` and via OIDC once each; then `bao token revoke <root>`.

- [ ] **Step 4: HA tests (Review Focus 1 and 2)**

- Reboot bao2 (`pct reboot`): within 2 minutes `/v1/sys/health` on bao2 says unsealed and `list-peers` shows it as a voter again, with nobody touching it.
- Find the leader, `systemctl stop openbao` on it, and run a loop of `bao kv get kv/infra/canary` against `https://bao.vaderrp.com:8200` with a 1 s interval: every read after a new leader is elected (≤ 15 s) succeeds; then start it again and it rejoins as a standby.
Record timings in the README.

- [ ] **Step 5: Run the smoke test**

Run: `BAO_TOKEN=$(bao login -method=userpass -token-only username=breakglass) just openbao smoke`
Expected: all checks OK.

- [ ] **Step 6: Commit**

`feat(openbao): initialise and configure auth, policies and kv`.

---

### Task 6: Monitoring

**Files:**
- Create: `kubernetes/apps/observability/kube-prometheus-stack/app/scrapeconfig-openbao.yaml`, `kubernetes/apps/observability/kube-prometheus-stack/app/prometheusrule-openbao.yaml`
- Modify: `kubernetes/apps/observability/kube-prometheus-stack/app/kustomization.yaml`, `kubernetes/apps/observability/gatus/app/gatus-config.yaml`

**Interfaces:**
- Consumes: Task 3 telemetry listener settings.
- Produces: Prometheus job `openbao` with `instance` = `bao1|bao2|bao3`; alerts `OpenBaoDown`, `OpenBaoSealed`, `OpenBaoNoLeader`, `OpenBaoRaftPeersMissing`; Gatus endpoints `openbao-bao1..3`.

- [ ] **Step 1: Confirm metric names**

`curl -s "https://bao1.vaderrp.com:8200/v1/sys/metrics?format=prometheus"` and note the actual names for unsealed state, active/leader state and Raft peer count (OpenBao may keep the `vault_` prefix). Use only names that appear in that output.

- [ ] **Step 2: Write the rules and a promtool test**

Rules: `OpenBaoDown` = `up{job="openbao"} == 0` for 5m; `OpenBaoSealed` = unsealed metric == 0 for 2m; `OpenBaoNoLeader` = no instance active for 2m; `OpenBaoRaftPeersMissing` = peer count < 3 for 10m. Severity labels as in the repo's existing PrometheusRules. Run `promtool check rules` on the rule group (extract the `spec.groups` to a temp file) → passes.

- [ ] **Step 3: ScrapeConfig and Gatus**

ScrapeConfig modelled on `scrapeconfig-proxmox-hosts.yaml`: `scheme: https`, `metricsPath: /v1/sys/metrics`, `params: { format: ["prometheus"] }`, static targets `baoN.vaderrp.com:8200` with `instance` labels. Gatus: one endpoint per node, `https://baoN.vaderrp.com:8200/v1/sys/health?standbyok=true`, conditions `[STATUS] == 200` and `[BODY].sealed == false`, grouped with the other infrastructure endpoints.

- [ ] **Step 4: Lint, PR, verify**

Run: `yamllint` and the `kubeconform` command from `AGENTS.md` → clean. After merge: `up{job="openbao"}` = 1 for all three instances in Prometheus; Gatus shows three green endpoints; stop openbao on one node for 6 minutes in a quiet moment → `OpenBaoDown` fires and resolves.

- [ ] **Step 5: Commit**

`feat(observability): monitor OpenBao`.

---

### Task 7: Hourly snapshots

**Files:**
- Create: `openbao/config/bao-snapshot.sh`, `openbao/config/bao-snapshot.service`, `openbao/config/bao-snapshot.timer`
- Modify: `openbao/apply-node.sh` (install and enable the timer), `kubernetes/apps/storage/minio-gdrive-sync/app/cronjob.yaml` (`BUCKETS` gains `openbao-snapshots`), `openbao/smoke.sh` (`check_snapshot`), `openbao/README.md`

**Interfaces:**
- Consumes: Task 5 AppRole `snapshot`; Task 3 `place-secret`.
- Produces: bucket `openbao-snapshots` on `s3.vaderrp.com` with keys `hourly/<UTC yyyymmddThhmmZ>.snap` and `daily/<yyyy-mm-dd>.snap`; Healthchecks check "OpenBao snapshots" (hourly schedule, 2 h grace, Local ntfy channel).

- [ ] **Step 1: Bucket, user, check**

Create bucket `openbao-snapshots` and a Versity user limited to it with the `versitygw admin` container command recorded in memory/README (`create-user`, bucket owner). Create the Healthchecks check. Place `snapshot-s3.env` (rclone S3 env vars + `PING_URL`) and the AppRole ids on all three nodes with `place-secret` (`bao write -f auth/approle/role/snapshot/secret-id` creates one `secret_id` per node).

- [ ] **Step 2: Write `check_snapshot`, run it, see it fail**

With `BAO_SNAPSHOT_CHECK=1` and the bucket credential in the environment: newest object under `hourly/` is younger than 2 h. Run → FAIL (bucket empty).

- [ ] **Step 3: Write `bao-snapshot.sh`**

- Exit 0 at once unless `curl -s -o /dev/null -w '%{http_code}' https://baoN.vaderrp.com:8200/v1/sys/health` (the node's own name, `--resolve` to its own IP, since the listener binds the node IP and not loopback) is `200`, i.e. this node is active. This makes running on all three nodes safe.
- AppRole login → `bao operator raft snapshot save` to a temp file → `rclone copyto` to `hourly/<ts>.snap`; if no `daily/<today>.snap` exists, copy it there too.
- Prune: `rclone delete --min-age 7d hourly/`, `--min-age 30d daily/`.
- Ping `PING_URL` on success, `PING_URL/fail` on error; remove the temp file in a trap.
Timer: `OnCalendar=*-*-* *:15:00` (clear of the kopiur :00 run), `RandomizedDelaySec=60`, `Persistent=true`.

- [ ] **Step 4: Three-node test (Review Focus 4)**

Apply all three nodes, trigger `systemctl start bao-snapshot.service` on all three within the same minute: exactly one new `hourly/` object appears and only the active node's journal shows an upload. Step the leader down (`bao operator step-down`), trigger again on all three: again exactly one object, now from the new leader.

- [ ] **Step 5: Smoke and commit**

Run: `BAO_SNAPSHOT_CHECK=1 just openbao smoke` → all OK. Commit `feat(openbao): take hourly Raft snapshots`, and the `minio-gdrive-sync` change in its own PR (`feat(minio-gdrive-sync): sync OpenBao snapshots offsite`).

---

### Task 8: Restore drill and runbooks

**Files:**
- Create: `openbao/restore-drill.sh`
- Modify: `openbao/mod.just` (recipes `restore-drill`, `snapshot`), `openbao/README.md` (runbooks)

**Interfaces:**
- Consumes: Task 7 bucket layout; the seal key from Vaultwarden on stdin.
- Produces: `just openbao restore-drill [object]` that proves a snapshot restores; `just openbao snapshot` that takes an on-demand snapshot through the same script path.

- [ ] **Step 1: Write `restore-drill.sh`**

Runs in WSL with Docker: starts a throwaway single-node OpenBao from `ghcr.io/openbao/openbao:<OPENBAO_VERSION without v>` with Raft storage in a temp dir, TLS disabled on 127.0.0.1 only, and the static seal key read from stdin into a tmpfs file; initialises it; restores the given snapshot (default: newest `hourly/`) with `bao operator raft snapshot restore -force`; logs in as `breakglass` (password from stdin, second line) and reads `kv/data/infra/canary`; compares it with the live cluster's value; tears everything down in a trap. Exit 0 only if the values match.

- [ ] **Step 2: Run the drill**

Run: `{ bw get notes <seal-note> | base64 -d; …breakglass password…; } | just openbao restore-drill`. Expected: `restore drill OK`, exit 0, no containers or temp dirs left behind. This is the spec's gate: no app is switched to OpenBao until this has passed.

- [ ] **Step 3: Write the runbooks**

In `openbao/README.md`: replace one dead node (provision, `apply-node`, it joins by `retry_join`; `bao operator raft remove-peer` for the old one); lost quorum (stop survivors, `peers.json` recovery on the most up-to-date node, or rebuild from snapshot); rebuild from nothing (provision three nodes, same seal key, init one, `snapshot restore -force`, the others join); seal key rotation (`previous_key_id`/`previous_key`); OpenBao upgrade (bump `versions.env`, `apply-node` standbys first, then `bao operator step-down` and apply the old leader). Each runbook names the exact recipes.

- [ ] **Step 4: Commit**

`feat(openbao): add the restore drill and runbooks`.

---

### Task 9: Upgrade recipe and Renovate

**Files:**
- Modify: `openbao/mod.just` (recipe `upgrade`), `.renovaterc.json5` or `.renovate/*` only if a custom manager is needed to read `openbao/versions.env` (check how `forge/config/edge/versions.env` is already picked up and reuse that manager)

**Interfaces:**
- Consumes: Task 3 `apply-node`; Task 5 `status`.
- Produces: `just openbao upgrade`: applies the two standbys one at a time (waiting for each to report unsealed and voter), then steps the leader down and applies it; aborts if any node is not healthy before it starts.

- [ ] **Step 1: Confirm Renovate sees the pin**

Run Renovate's local dry run or check the dependency dashboard issue: `openbao/openbao` appears as a dependency of `openbao/versions.env`. If not, extend the manager that handles `forge/config/edge/versions.env` to match `openbao/versions.env`.

- [ ] **Step 2: Write `upgrade` and test it as a no-op**

Run: `just openbao upgrade` with the current version → every node is applied, no package reinstalls, the leader changes once, `just openbao smoke` stays green throughout (run it in a loop in a second terminal).

- [ ] **Step 3: Commit**

`feat(openbao): add the rolling upgrade recipe`.

---

## Done for plan 1

- `BAO_TOKEN=… BAO_SNAPSHOT_CHECK=1 just openbao smoke` all OK.
- Restore drill passed and recorded in the README with its date.
- Alerts and Gatus endpoints live.
- Root token revoked; recovery keys and seal key in Vaultwarden and on paper.
- Plan 2 is written next, from `kv/` as it now exists.
