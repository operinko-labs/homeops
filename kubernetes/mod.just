set quiet := true
set shell := ['bash', '-euo', 'pipefail', '-c']

kubernetes_dir := justfile_dir() + '/kubernetes'

[private]
default:
    just -l kube

[doc('Apply local Flux Kustomization')]
apply-ks ns ks:
    just kube render-local-ks "{{ ns }}" "{{ ks }}" | kubectl apply --server-side --force-conflicts --field-manager=kustomize-controller -f /dev/stdin

[doc('Browse a PVC')]
browse-pvc namespace claim:
    kubectl browse-pvc -n {{ namespace }} -i mirror.gcr.io/alpine:latest {{ claim }}

[doc('Delete local Flux Kustomization')]
delete-ks ns ks:
    just kube render-local-ks "{{ ns }}" "{{ ks }}" | kubectl delete -f /dev/stdin

[doc('Switch the mariadb-ha primary to another pod index')]
mariadb-switchover index:
    # Patch as the operator: Flux reverts fields owned by kubectl on its next
    # reconcile, which drops podIndex back to 0 and forces a switchover.
    kubectl -n database patch mariadb mariadb-ha --field-manager=mariadb-operator --type merge -p '{"spec":{"replication":{"primary":{"podIndex":{{ index }}}}}}'
    kubectl -n database wait mariadb mariadb-ha --for=jsonpath='{.status.currentPrimaryPodIndex}'={{ index }} --timeout=5m
    kubectl -n database wait mariadb mariadb-ha --for=condition=Ready --timeout=5m

[doc('Open a shell on a node')]
node-shell node:
    # kube-system: the sysadmin profile needs host namespaces and privileged,
    # which the cluster-wide baseline Pod Security level refuses everywhere
    # else; kube-system is its one exemption (talos/machineconfig.yaml.j2).
    kubectl debug node/{{ node }} -n kube-system -it --image="mirror.gcr.io/alpine:latest" --profile sysadmin
    # kubectl debug labels nothing to select on; its pods are named
    # node-debugger-<node>-<suffix>.
    kubectl get pods -n kube-system -o name | { grep "^pod/node-debugger-{{ node }}-" || true; } | xargs -r kubectl delete -n kube-system

[doc('Prune pods in Failed, Pending, or Succeeded state')]
prune-pods:
    for phase in Failed Pending Succeeded; do \
        kubectl delete pods -A --field-selector status.phase="$phase" --ignore-not-found=true; \
    done

[doc('Snapshot VolSync and kopiur PVCs')]
snapshot:
    #!/usr/bin/env bash
    set -euo pipefail
    # kopiur: a manual run is a Snapshot naming its policy, and never touches the schedule.
    stamp="$(date +%Y%m%d%H%M%S)"
    kubectl get snapshotpolicies.kopiur.home-operations.com -A --no-headers \
        -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name | while read -r ns name; do
        printf 'apiVersion: kopiur.home-operations.com/v1alpha1\nkind: Snapshot\nmetadata:\n  name: %s-manual-%s\nspec:\n  policyRef:\n    name: %s\n' \
            "$name" "$stamp" "$name" | kubectl -n "$ns" create -f -
    done
    # VolSync: a manual trigger pauses a source's schedule until it is removed again,
    # so clear the triggers once the syncs have run, or when the recipe exits early.
    trigger="$(date +%s)"
    mapfile -t sources < <(kubectl get replicationsources -A --no-headers -o custom-columns=NS:.metadata.namespace,NAME:.metadata.name)
    clear_triggers() {
        for source in "${sources[@]}"; do
            read -r ns name <<< "$source"
            kubectl -n "$ns" patch replicationsources "$name" --type json \
                -p '[{"op":"remove","path":"/spec/trigger/manual"}]' >/dev/null 2>&1 || true
        done
    }
    trap clear_triggers EXIT
    for source in "${sources[@]}"; do
        read -r ns name <<< "$source"
        kubectl -n "$ns" patch replicationsources "$name" --type merge \
            -p "{\"spec\":{\"trigger\":{\"manual\":\"${trigger}\"}}}"
    done
    for source in "${sources[@]}"; do
        read -r ns name <<< "$source"
        kubectl -n "$ns" wait replicationsources "$name" \
            --for=jsonpath='{.status.lastManualSync}'="${trigger}" --timeout=30m \
            || echo "warning: ${ns}/${name} did not finish within 30m"
    done

[doc('Suspend or resume Keda ScaledObjects')]
keda state:
    kubectl get scaledobjects --no-headers -A | while read -r ns name _; do \
        kubectl -n "$ns" annotate --field-manager flux-client-side-apply --overwrite so "$name" autoscaling.keda.sh/paused{{ if state != "suspend" { "-" } else { "=true" } }}; \
    done

[doc('Suspend or resume kopiur backups, restores and maintenance')]
backups state:
    #!/usr/bin/env bash
    set -euo pipefail
    state="{{ state }}"
    # Suspend Flux first so it doesn't revert the patch; resume it last.
    if [[ "$state" == "suspend" ]]; then
        flux -n storage suspend kustomization kopiur-repository
        kubectl patch clusterrepository volsync --type merge -p '{"spec":{"suspend":true}}'
    else
        kubectl patch clusterrepository volsync --type merge -p '{"spec":{"suspend":false}}'
        flux -n storage resume kustomization kopiur-repository
    fi

[doc('Prune old snapshots kopiur has no row for (dry run unless --delete)')]
kopiur-prune *args:
    python3 "$(git rev-parse --show-toplevel)/scripts/kopiur-prune-rowless.py" {{ args }}

[doc('Restore an app from its kopiur backups (offset 0 = latest)')]
restore ns app offset='0':
    #!/usr/bin/env bash
    set -euo pipefail
    claim=$(kubectl -n {{ ns }} get snapshotpolicy {{ app }} -o jsonpath='{.spec.sources[0].pvc.name}')
    # Run as the policy's backup mover: snapshots VolSync took record no identity to inherit.
    mover=$(kubectl -n {{ ns }} get snapshotpolicy {{ app }} -o jsonpath='{.spec.mover}')
    name="{{ app }}-manual-$(date +%s)"
    resume() {
        flux -n {{ ns }} resume helmrelease {{ app }}
        flux -n {{ ns }} reconcile helmrelease {{ app }} --force
    }
    echo "Suspending the HelmRelease and scaling {{ app }} down..."
    flux -n {{ ns }} suspend helmrelease {{ app }}
    # Never leave the app suspended, also when the restore fails.
    trap resume EXIT
    kubectl -n {{ ns }} scale deployment --replicas 0 --selector="app.kubernetes.io/instance={{ app }}"
    kubectl -n {{ ns }} wait pod --for=delete --selector="app.kubernetes.io/instance={{ app }}" --timeout=5m || true
    echo "Restoring ${claim} (offset {{ offset }})..."
    kubectl -n {{ ns }} apply -f - <<EOF
    apiVersion: kopiur.home-operations.com/v1alpha1
    kind: Restore
    metadata:
      name: ${name}
    spec:
      source:
        fromPolicy:
          name: {{ app }}
          offset: {{ offset }}
      target:
        pvcRef:
          name: ${claim}
      options:
        enableFileDeletion: true
      credentialProjection:
        enabled: true
      mover: ${mover}
    EOF
    # Full resource name: plain "restore" resolves to mariadb-operator's Restore.
    restore="restores.kopiur.home-operations.com/${name}"
    deadline=$((SECONDS + 7200))
    while :; do
        phase=$(kubectl -n {{ ns }} get "$restore" -o jsonpath='{.status.phase}')
        stalled=$(kubectl -n {{ ns }} get "$restore" -o jsonpath='{.status.conditions[?(@.type=="Stalled")].status}')
        [[ "$phase" == "Completed" ]] && break
        if [[ "$phase" == "Failed" || "$stalled" == "True" ]] || (( SECONDS > deadline )); then
            kubectl -n {{ ns }} get "$restore" -o jsonpath='{range .status.conditions[*]}{.type}={.status}: {.message}{"\n"}{end}' >&2
            exit 1
        fi
        sleep 10
    done
    kubectl -n {{ ns }} delete "$restore"

[doc('Suspend or resume VolSync')]
volsync state:
    flux -n storage {{ state }} kustomization volsync
    flux -n storage {{ state }} helmrelease volsync
    kubectl -n storage scale deployment volsync --replicas {{ if state != "suspend" { "1" } else { "0" } }}

[doc('Restore VolSync app')]
volsync-restore ns app previous='0':
    #!/usr/bin/env bash
    set -e
    # Gather variables
    if kubectl --namespace {{ ns }} get replicationsources/{{ app }} -o jsonpath='{.spec.restic}' | grep -q "{"; then
        accessor="restic"
        template="kubernetes/templates/replicationdestination.yaml.j2"
    else
        accessor="kopia"
        template="kubernetes/templates/replicationdestination-kopia.yaml.j2"
    fi

    claim=$(kubectl --namespace {{ ns }} get replicationsources/{{ app }} --output=jsonpath='{.spec.sourcePVC}')
    access_modes=$(kubectl --namespace {{ ns }} get replicationsources/{{ app }} --output=jsonpath="{.spec.${accessor}.accessModes}")
    storage_class_name=$(kubectl --namespace {{ ns }} get replicationsources/{{ app }} --output=jsonpath="{.spec.${accessor}.storageClassName}")
    puid=$(kubectl --namespace {{ ns }} get replicationsources/{{ app }} --output=jsonpath="{.spec.${accessor}.moverSecurityContext.runAsUser}")
    pgid=$(kubectl --namespace {{ ns }} get replicationsources/{{ app }} --output=jsonpath="{.spec.${accessor}.moverSecurityContext.runAsGroup}")
    repo_root=$(git rev-parse --show-toplevel)

    # Suspend Flux reconcilation
    echo "Suspending Flux HelmRelease..."
    flux -n {{ ns }} suspend helmrelease {{ app }}

    # Scale down
    echo "Scaling down deployments..."
    kubectl -n {{ ns }} scale deployment --replicas 0 --selector="app.kubernetes.io/instance={{ app }}"
    # Wait for pods to terminate
    kubectl -n {{ ns }} wait pod --for=delete --selector="app.kubernetes.io/instance={{ app }}" --timeout=2m

    # Render and Apply Restore Object
    # We cd to repo_root so minijinja-cli finds .minijinja.toml (checking if needed, but safer)
    (cd "$repo_root" && minijinja-cli "$template" -D APP={{ app }} -D NS={{ ns }} -D CLAIM=$claim -D ACCESS_MODES=$access_modes -D STORAGE_CLASS_NAME=$storage_class_name -D PUID=$puid -D PGID=$pgid -D PREVIOUS={{ previous }} | kubectl apply --server-side --filename -)

    # Wait for restore job to start
    echo "Waiting for restore job to start..."
    until kubectl -n {{ ns }} get job/volsync-dst-{{ app }}-manual &>/dev/null; do
        sleep 1
        echo -n "."
    done
    echo "Job started."
    # Wait for restore job to complete
    kubectl -n {{ ns }} wait job/volsync-dst-{{ app }}-manual --for=condition=complete --timeout=120m

    # Cleanup
    kubectl -n {{ ns }} delete replicationdestination {{ app }}-manual

    # Resume Flux reconcilation (which will scale up)
    echo "Resuming Flux HelmRelease..."
    flux -n {{ ns }} resume helmrelease {{ app }}
    flux -n {{ ns }} reconcile helmrelease {{ app }} --force

[doc('Sync ExternalSecrets')]
sync-es:
    kubectl get es --no-headers -A | while read -r ns name _; do \
        kubectl -n "$ns" annotate --field-manager flux-client-side-apply --overwrite es "$name" force-sync="$(date +%s)"; \
    done

[doc('Sync GitRepositories')]
sync-git:
    kubectl get gitrepo --no-headers -A | while read -r ns name _; do \
        kubectl -n "$ns" annotate --field-manager flux-client-side-apply --overwrite gitrepo "$name" reconcile.fluxcd.io/requestedAt="$(date +%s)"; \
    done

[doc('Sync HelmReleases')]
sync-hr:
    kubectl get hr --no-headers -A | while read -r ns name _; do \
        kubectl -n "$ns" annotate --field-manager flux-client-side-apply --overwrite hr "$name" reconcile.fluxcd.io/requestedAt="$(date +%s)" reconcile.fluxcd.io/forceAt="$(date +%s)"; \
    done

[doc('Sync Kustomizations')]
sync-ks:
    kubectl get ks --no-headers -A | while read -r ns name _; do \
        kubectl -n "$ns" annotate --field-manager flux-client-side-apply --overwrite ks "$name" reconcile.fluxcd.io/requestedAt="$(date +%s)"; \
    done

[doc('Sync OCIRepositories')]
sync-oci:
    kubectl get ocirepo --no-headers -A | while read -r ns name _; do \
        kubectl -n "$ns" annotate --field-manager flux-client-side-apply --overwrite ocirepo "$name" reconcile.fluxcd.io/requestedAt="$(date +%s)"; \
    done

[doc('View a secret')]
view-secret namespace secret:
    kubectl view-secret -n {{ namespace }} {{ secret }}

[private]
render-local-ks ns ks:
    flate build ks --no-progress --namespace "{{ ns }}" --path "{{ kubernetes_dir }}/flux/cluster" "{{ ks }}"