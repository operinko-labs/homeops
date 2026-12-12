# External Secrets (Kubernetes auth role external-secrets): read every KV secret, write nothing.
path "kv/data/*" {
  capabilities = ["read"]
}

path "kv/metadata/*" {
  capabilities = ["read", "list"]
}

# Off-cluster secrets (Talos, forge, vps) and the Flux deploy key are read by the
# operator's recipes, never by External Secrets.
path "kv/data/infra/*" {
  capabilities = ["deny"]
}

path "kv/metadata/infra/*" {
  capabilities = ["deny"]
}

path "kv/data/cluster/*" {
  capabilities = ["deny"]
}

path "kv/metadata/cluster/*" {
  capabilities = ["deny"]
}

# The smoke and restore-drill canary stays readable (the most specific path wins).
path "kv/data/infra/canary" {
  capabilities = ["read"]
}
