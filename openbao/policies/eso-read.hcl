# External Secrets (Kubernetes auth role external-secrets): read every KV secret, write nothing.
path "kv/data/*" {
  capabilities = ["read"]
}

path "kv/metadata/*" {
  capabilities = ["read", "list"]
}
