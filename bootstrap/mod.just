set positional-arguments := true
set quiet := true
set shell := ['bash', '-euo', 'pipefail', '-c']

bootstrap_dir := justfile_dir() + '/bootstrap'
kubernetes_dir := justfile_dir() + '/kubernetes'
controller := `talosctl config info -o yaml | yq -e '.endpoints[0]'`
nodes := `talosctl config info -o yaml | yq -e '.nodes | join (" ")'`

[private]
default: bao talos kube (kubeconfig "node") wait namespaces resources crds apps kubeconfig openbao

[doc('Check the OpenBao login: the Talos config and the Flux deploy key come from OpenBao')]
bao:
    just log info "Running stage..." "stage" "$0"
    export BAO_ADDR="${BAO_ADDR:-https://bao.vaderrp.com:8200}"; \
    if ! bao token lookup >/dev/null 2>&1; then \
        just log fatal "log in first: bao login -method=oidc, or -method=userpass username=breakglass during a rebuild" "stage" "$0"; \
    fi

[doc('Install Talos')]
talos:
    just log info "Running stage..." "stage" "$0"
    for n in {{ nodes }}; do \
        if ! op=$(just talos apply-node "$n" --insecure 2>&1); then \
            if [[ "$op" == *"certificate required"* ]]; then \
                just log info "Talos already configured, skipping apply of config" "stage" "$0" "node" "$n"; \
                continue; \
            fi; \
            just log fatal "Failed to apply Talos configuration" "stage" "$0" "node" "$n" "output" "$op"; \
        fi; \
    done

[doc('Install Kubernetes')]
kube:
    just log info "Running stage..." "stage" "$0"
    until op=$(talosctl -n "{{ controller }}" bootstrap 2>&1 || true) && [[ "$op" == *"AlreadyExists"* ]]; do \
        just log info "Kubernetes bootstrap in progress. Retrying in 5 seconds..." "stage" "$0"; \
        sleep 5; \
    done

[doc('Fetch kubeconfig')]
kubeconfig lb="cilium":
    just log info "Running stage..." "stage" "$0"
    if ! talosctl kubeconfig -n "{{ controller }}" -f --force-context-name main {{ justfile_dir() }}; then \
        just log fatal "Failed to fetch kubeconfig" "stage" "$0"; \
    fi
    if [[ "{{ lb }}" != "cilium" ]]; then \
        if ! kubectl config set-cluster main --server "https://{{ controller }}:6443"; then \
            just log fatal "Failed to set kubectl cluster server address" "stage" "$0"; \
        fi; \
    fi

[doc('Wait for nodes to be not-ready')]
wait:
    just log info "Running stage..." "stage" "$0"
    if ! kubectl wait nodes --for=condition=Ready=True --all --timeout=10s &>/dev/null; then \
        until kubectl wait nodes --for=condition=Ready=False --all --timeout=10s &>/dev/null; do \
            just log info "Nodes not available, waiting for nodes to be available. Retrying in 5 seconds..." "stage" "$0"; \
            sleep 5; \
        done \
    fi

[doc('Apply Kubernetes namespaces')]
namespaces:
    just log info "Running stage..." "stage" "$0"
    find "{{ kubernetes_dir }}/apps" -mindepth 1 -maxdepth 1 -type d | while IFS= read -r dir; do \
        if ! kustomize build "$dir" | yq ea -e 'select(.kind == "Namespace")' | kubectl apply --server-side --field-manager bootstrap --force-conflicts -f -; then \
            just log fatal "Failed to apply namespace" "stage" "$0" "namespace" "$(basename "$dir")"; \
        fi; \
    done

[doc('Apply Kubernetes resources')]
resources:
    just log info "Running stage..." "stage" "$0"
    # Apply standard resources if not empty
    # template_out=$(just template "{{ bootstrap_dir }}/resources.yaml.j2" | grep -v '^[[:space:]]*$' || true); \
    # if [ -n "$template_out" ]; then \
    #     echo "$template_out" | kubectl apply --server-side --field-manager bootstrap --force-conflicts -f -; \
    # fi
    just log info "Applying secret..." "stage" "$0" "secret" "flux-system/flux-system"
    if ! bash {{ justfile_dir() }}/openbao/deploy-key-secret.sh | kubectl apply --server-side --field-manager bootstrap --force-conflicts -f -; then \
        just log fatal "Failed to apply the Flux deploy key" "stage" "$0"; \
    fi

[doc('Apply Helmfile CRDs')]
crds:
    just log info "Running stage..." "stage" "$0"
    # Apply standard Helmfile CRDs
    if ! helmfile -f "{{ bootstrap_dir }}/helmfile.d/00-crds.yaml" template -q | yq ea -e 'select(.kind == "CustomResourceDefinition")' | kubectl apply --server-side --field-manager bootstrap --force-conflicts -f -; then \
        just log fatal "Failed to apply crds" "stage" "$0"; \
    fi;
    # Apply Gateway API CRDs
    if [ -d "{{ kubernetes_dir }}/components/network/gateway/crds" ]; then \
        kubectl apply --server-side --field-manager bootstrap --force-conflicts -k "{{ kubernetes_dir }}/components/network/gateway/crds"; \
    fi

[doc('Apply Helmfile Apps')]
apps:
    just log info "Running stage..." "stage" "$0"
    if ! helmfile -f "{{ bootstrap_dir }}/helmfile.d/01-apps.yaml" sync --hide-notes; then \
        just log fatal "Failed to sync helmfile" "stage" "$0"; \
    fi

[doc('Point OpenBao Kubernetes auth at this cluster (last: repoint-k8s needs the final kubeconfig)')]
openbao:
    just log info "Running stage..." "stage" "$0"
    if ! just openbao repoint-k8s; then \
        just log fatal "Failed to point OpenBao Kubernetes auth at the cluster" "stage" "$0"; \
    fi
