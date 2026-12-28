# AGENTS.md

This file provides guidance to coding agents (Claude Code, agy and the rest) when working with code in this repository.

## Overview

This is a GitOps homelab Kubernetes cluster running on [Talos Linux](https://github.com/siderolabs/talos) with [Flux CD](https://github.com/fluxcd/flux2) for continuous delivery. The cluster is 7 nodes (talos1–talos7, `192.168.7.21–27`), control-plane endpoint at `cluster.vaderrp.com`. Secrets live in [OpenBao](https://openbao.org) (`openbao/`), which in-cluster ExternalSecrets read; [SOPS](https://github.com/getsops/sops) (age key) remains for the off-cluster files until plan 3 retires it. Dev tooling is managed with [mise](https://mise.jdx.dev/).

## Commands

The task runner is **`just`**. Submodules are `bootstrap`, `kube`, `talos`, `vps`, `forge`, `openbao` and `nixos`.

### Talos

```sh
just talos render-config <node-ip-or-hostname>   # Render merged machine config for a node
just talos apply-node <node-ip-or-hostname>       # Apply config to a node
just talos reboot-node <node>
just talos reset-node <node>
just talos shutdown-node <node>
just talos upgrade-node <node>                    # Upgrade Talos on a node
just talos upgrade-k8s <version>                  # Upgrade Kubernetes cluster-wide
just talos gen-schematic-id                       # Generate Talos factory schematic ID
just talos download-image <version> <schematic>
```

### Kubernetes

```sh
just kube apply-ks <ns> <ks>       # Apply a local Flux Kustomization
just kube delete-ks <ns> <ks>
just kube render-local-ks <ns> <ks>
just kube sync-hr                  # Force-reconcile all HelmReleases
just kube sync-ks                  # Force-reconcile all Kustomizations
just kube sync-es                  # Force-sync all ExternalSecrets
just kube sync-git                 # Force-sync all GitRepositories
just kube sync-oci                 # Force-sync all OCIRepositories
just kube view-secret <ns> <secret>
just kube browse-pvc <ns> <claim>
just kube node-shell <node>
just kube prune-pods
just kube snapshot                 # Take a manual kopiur Snapshot of every backed-up PVC
just kube restore <ns> <app> [offset]   # Restore an app's PVC from kopiur (offset 0 = latest)
just kube backups <suspend|resume> # Suspend or resume kopiur backups, restores and maintenance
just kube kopiur-prune [--delete]  # Prune old snapshots kopiur has no row for (dry run by default)
just kube keda <suspend|resume>
just kube mariadb-switchover <index>
```

### Bootstrap (initial cluster setup only)

```sh
just bootstrap   # Runs all stages: talos → kube → kubeconfig → namespaces → resources → crds → apps
```

### Useful kubectl / flux one-liners

```sh
flux get ks -A            # Check Kustomization status
flux get hr -A            # Check HelmRelease status
flux reconcile ks <name> -n <app-namespace> --with-source   # cluster-meta / cluster-apps live in flux-system
kubectl -n <ns> get events --sort-by='.metadata.creationTimestamp'
```

### Validation & linting

Forgejo CI (`.forgejo/workflows/lint.yaml`) runs yamllint, kubeconform and ShellCheck on pushes to `main` and on pull requests. Run the same checks locally before committing:

```bash
yamllint .                    # Lint all YAML (config: .yamllint)
kubeconform -strict -ignore-missing-schemas \
  -ignore-filename-pattern '\.sops\.yaml$' \
  -ignore-filename-pattern 'config\.yaml$' \
  -ignore-filename-pattern 'values\.yaml$' \
  -ignore-filename-pattern 'lokirule\.yaml$' \
  -ignore-filename-pattern 'site-overview/app/sites\.yaml$' \
  -ignore-filename-pattern 'resources.(settings|kubernetes)\.yaml$' \
  -ignore-filename-pattern 'apps/.+/charts/' \
  -summary kubernetes/
shellcheck scripts/**/*.sh    # Lint shell scripts (config: .shellcheckrc)
```

## Architecture

### Directory structure

```
.
├── bootstrap/         # One-time cluster bootstrap: Helmfile for cilium, coredns, spegel, cert-manager, external-secrets, flux and friends
├── kubernetes/
│   ├── apps/          # All workloads, one subdirectory per namespace
│   ├── components/    # Reusable Kustomize components (kopiur, alerts, common)
│   └── flux/          # Flux entry point (cluster/ks.yaml → meta → apps)
├── talos/
│   ├── machineconfig.yaml.j2   # Base machine config template (minijinja)
│   ├── nodes/*.yaml.j2         # Per-node config patches
│   ├── secrets.sops.yaml       # SOPS-encrypted cluster secrets
│   └── talenv.yaml             # Talos + Kubernetes version pins (Renovate-managed)
├── forge/             # Forgejo, its runners, the edge Traefik, the agy reviewer and the security bot (hosts on meanie)
├── nixos/             # Hosts defined with NixOS: bao2 and the VPS (flake, deploy script, VM tests)
├── vps/               # UpCloud mail relay VPS (haproxy + postfix + WireGuard)
├── scripts/           # Shell/Python utility scripts
├── docs/              # Design specs and plans
└── apps/              # Custom applications and images built in this repo
    ├── log-aggregator/
    ├── tempest-mcp/
    ├── synapse/
    └── n8n-workflows/
```

### Flux GitOps flow

`kubernetes/flux/cluster/ks.yaml` is the root — it creates two top-level `Kustomization`s:
- `cluster-meta`: loads Helm repositories from `kubernetes/flux/meta/`
- `cluster-apps`: recursively applies everything under `kubernetes/apps/`

Each app lives at `kubernetes/apps/<namespace>/<app>/`:
- `ks.yaml` — Flux `Kustomization` (dependency ordering, kopiur component inclusion, postBuild substitutions)
- `app/` — actual Kubernetes manifests: `helmrelease.yaml`, `ocirepository.yaml`, `external-secret.yaml`, `httproute.yaml`, PVCs, etc.
- `app/kustomization.yaml` — lists all resources in the app directory

### Talos config generation

Machine configs are assembled by `just talos render-config <node>`:
1. `talos/secrets.sops.yaml` is decrypted with SOPS
2. `talos/machineconfig.yaml.j2` is rendered via minijinja (with `IS_CONTROLLER` set)
3. The per-node patch from `talos/nodes/<hostname>.yaml.j2` is applied on top

The resulting YAML is piped directly to `talosctl apply-config` — there are no committed rendered configs (the `talos/clusterconfig/` directory contains reference copies only).

### Secrets

- Kubernetes Secrets come from `ExternalSecret` resources reading OpenBao (KV v2 at `kv/`, `https://bao.vaderrp.com:8200`) through the `openbao` ClusterSecretStore. See `openbao/README.md` for the paths and how to add a value. Never commit a plain `Secret` or a new `*.sops.yaml` under `kubernetes/`
- SOPS is legacy until plan 3: it still encrypts `talos/`, `forge/`, `vps/`, `bootstrap/` and the Bitwarden provider's own secret (`kubernetes/apps/external-secrets/bitwarden-eso-provider/app/secret.sops.yaml`), with the age key at `age.key` (path set by `SOPS_AGE_KEY_FILE` in `.mise.toml`)
- Rules in `.sops.yaml`:
  - `talos/secrets.sops.yaml`: fully encrypted
  - `talos/*.sops.yaml`: MAC-only encrypted
  - `(bootstrap|kubernetes)/*.sops.yaml`: only `data`/`stringData` fields encrypted

### Networking

- **CNI**: Cilium (with BGP for load-balancer IPs)
- **Ingress**: Gateway API on Traefik: `gateway-internal` for LAN, `gateway-public` for the internet via cloudflared, both in the `network` namespace
- **DNS**: external-dns three times over: `cloudflare-dns` (public records in Cloudflare), `internal-dns` (`vaderrp.com` in Technitium over RFC2136) and `cluster-dns` (`cluster.local` in Technitium); CoreDNS inside the cluster
- **Tunnel**: cloudflared for public exposure

### Storage

- **PVC backups**: [kopiur](https://github.com/home-operations/kopiur) (`kubernetes/apps/storage/kopiur/`) backs up hourly into one Kopia repository, `ClusterRepository` `volsync` (bucket `volsync` on `s3.vaderrp.com`). Apps include the `kubernetes/components/kopiur/` component in their `ks.yaml`; the Drupal sites get theirs from the `drupal` chart. kopiur also owns repository maintenance
- **NFS**: media and download mounts from `192.168.7.198` (TrueNAS on the Node VLAN; `192.168.0.221` remains its Default-VLAN address for NUT and syslog)
- **Databases**: CloudNative-PG (Postgres), MariaDB (mariadb-operator), Dragonfly (Redis-compatible), all in the `database` namespace

### Container registry

All public registries are mirrored through Harbor at `harbor.vaderrp.com`. The mirror configuration is in `talos/machineconfig.yaml.j2`. Image pulls in-cluster hit Harbor rather than DockerHub/GHCR/etc. directly.

### App namespaces

`actions-runner-system`, `cert-manager`, `database`, `default`, `external-secrets`, `flux-system`, `gpro`, `kube-system`, `kyronautopalvelu`, `leo-cal`, `mail`, `matrix`, `media`, `medikabalans`, `network`, `observability`, `paikky`, `ruoka`, `ruskonkesateatteri`, `security`, `storage`, `tools`, `torn-tracker`

### Tooling versions

Managed in `.mise.toml` and `talos/talenv.yaml`. Renovate opens PRs for version bumps on Helm charts, container images, and CLI tools.

## Git conventions

The repo's home is Forgejo (`origin`, `forgejo.vaderrp.com/operinko-labs/homeops`); the GitHub copy (`github` remote) is a read-only mirror. All commits follow Conventional Commits format.

Every change reaches `main` through a pull request: push a branch and open the PR on Forgejo (`tea pr create`). Branch protection refuses direct pushes, admins included; only the Flux image-automation deploy key may push to `main`. A PR merges once its required checks pass:

- `Konflate`: [konflate](https://konflate.vaderrp.com) renders the PR's Flux tree at merge-base and head and posts the result as this status, plus a summary comment. It polls every 5 minutes, so the status can take a few minutes to appear.
- `Lint / YAML Lint`, `Lint / ShellCheck`, `Lint / Kubeconform` (the `pull_request` runs of `.forgejo/workflows/lint.yaml`).

No approval is required. Renovate's automerge goes through the same checks.

### Commit format

```
type(component): description
```

- **Types**: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`
- **Capitalization**: Nordic style — the description starts lowercase; only proper nouns are capitalized
- **Proper nouns**: Helm, Kubernetes, Flux, Talos, mise, SOPS, Homeops

## YAML style guide

All YAML in this repo follows these conventions:

- **Indentation**: 2 spaces (set in `.editorconfig`)
- **Document separator**: Always start files with `---`
- **Line length**: not checked (disabled in `.yamllint`)
- **Document-start marker**: Not required (disabled in yamllint)
- **Truthy values**: `true`/`false`/`on`/`off` are allowed bare
- **Boolean-like strings**: Quote strings that could be parsed as booleans: `"true"`, `"True"`
- **Inline compact syntax**: Use for simple objects: `{ drop: ["ALL"] }`, `{ type: RuntimeDefault }`
- **Inline arrays**: Use for single-item lists: `["ReadWriteOnce"]`
- **No trailing whitespace** (except in Markdown files)
- **Final newline**: Always
- **Comments**: At least 1 space between content and inline comment

### Kubernetes-specific YAML

- **yaml-language-server schema comments**: Add at top of files when a schema URL is available
- **YAML anchors**: Use `&name`/`*name` for repeated values (e.g., ports, probes)
- **Labels**: Always include `app.kubernetes.io/name` via Flux `commonMetadata`
- **Image tags**: Include full sha256 digest (`image:tag@sha256:...`)
- **Timezone**: `Europe/Helsinki` (via `TZ` env var)

## HelmRelease conventions

Prefer the app's own first-party Helm chart; the [bjw-s app-template](https://github.com/bjw-s-labs/helm-charts) chart, which many existing apps use, is the fallback when there is none.

- `apiVersion: helm.toolkit.fluxcd.io/v2`
- `spec.interval: 30m`, `spec.maxHistory: 2`
- `spec.chartRef` pointing to an OCIRepository (not inline chart)
- Install + upgrade remediation: `retries: 3`
- Security context pattern: `readOnlyRootFilesystem: true`, `allowPrivilegeEscalation: false`, `runAsNonRoot: true`, `drop: ["ALL"]`, `seccompProfile: RuntimeDefault`, `fsGroupChangePolicy: OnRootMismatch`
- Always set `resources.requests` and `resources.limits` (memory limits 2-4x requests typical)
- NFS mounts for shared media/downloads

## Flux Kustomization (ks.yaml) conventions

- `apiVersion: kustomize.toolkit.fluxcd.io/v1`
- `metadata.namespace: flux-system` in the file; the namespace's `kustomization.yaml` (`namespace: <ns>`) moves the live object into the app's namespace, so reconcile it there
- `spec.decryption.provider: sops` when the app has SOPS-encrypted files
- `spec.targetNamespace` set to actual app namespace
- `spec.prune: true`
- `spec.sourceRef: GitRepository/flux-system`
- `spec.interval: 30m`, `retryInterval: 1m`, `timeout: 5m`
- `commonMetadata.labels` with `app.kubernetes.io/name`
- Backed-up apps include the kopiur component, `dependsOn` `{ name: kopiur-repository, namespace: storage }`, and set `postBuild.substitute` for `APP`, `VOLSYNC_CAPACITY`, `VOLSYNC_STORAGECLASS`, `VOLSYNC_PUID`/`VOLSYNC_PGID`, etc. (the variables keep their VolSync-era names)
- Components referenced via relative paths: `../../../../components/kopiur`

## ExternalSecret conventions

- `apiVersion: external-secrets.io/v1`
- `refreshInterval: 1h`
- `target.creationPolicy: Owner`, `target.deletionPolicy: Retain`
- ClusterSecretStore ref: `openbao`
- `remoteRef.key: <namespace>/<app>` for one app's values, `shared/<name>` for values read across namespaces; `remoteRef.property` is the field
- KV field names use `_`, not `.` (the Vault provider reads a dotted property as a nested path); keep the dot in `secretKey` (`identity.pub` ← `identity_pub`)
- The Bitwarden stores (`bitwarden-fields`, `bitwarden-login`, `bitwarden-notes`) are retiring: nothing references them, and plan 3 removes them with `bitwarden-eso-provider`. Don't add new references

## HTTPRoute / Gateway API conventions

- `apiVersion: gateway.networking.k8s.io/v1`
- Labels: `route.scope: external` or `route.scope: internal`
- Annotations for `external-dns.alpha.kubernetes.io/target`, Gatus monitoring (`gatus.home-operations.com/*`), Gethomepage integration (`gethomepage.dev/*`)
- `parentRefs` to `gateway-internal` or `gateway-public` in the `network` namespace
- Domains: `vaderrp.com`, `erinko.fi`
- Traefik middleware filters referenced as `ExtensionRef`

## Shell scripts

- Shell: `bash` with `set -euo pipefail` (the `.justfile` sets it for every recipe)
- ShellCheck: SC1091 and SC2155 disabled (`.shellcheckrc`)
- Indentation: 4 spaces for `.sh` files (`.editorconfig`)

## Templating

- **minijinja-cli** for Jinja2 templates (`.j2` extension)
- Config (`.minijinja.toml`): `autoescape=none`, `trim-blocks=true`, `lstrip-blocks=true`, env vars available
- Used for: Talos machine configs, bootstrap resources
