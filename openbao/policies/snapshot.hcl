# The hourly snapshot timer (AppRole snapshot): take a Raft snapshot, nothing else.
path "sys/storage/raft/snapshot" {
  capabilities = ["read"]
}
