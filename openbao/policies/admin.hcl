# Full administration: people (OIDC role admin, userpass breakglass).
path "*" {
  capabilities = ["create", "read", "update", "patch", "delete", "list", "sudo"]
}
