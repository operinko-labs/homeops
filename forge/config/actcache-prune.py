#!/usr/bin/env python3
"""Delete superseded copies from the runners' shared Actions cache (actcache-prune.timer on forgejo-runner1).

Workflows that end a cache key in a commit or lockfile hash save a new full copy per hash, and the cache server
only expires entries by age (7 days unused, 30 days used), so the copies fill the LXC's ZFS refquota. Restores take
the newest match, so keep the newest copy per repo, key without its hash, version and branch or PR.

Only the files are removed: the server holds bolt.db locked, and a lookup that finds the file missing drops the
record and reports a miss.
"""
import argparse
import json
import os
import re
import time

ROOT = "/root/.cache/actcache"
# "-<hash>" only: buildkit's blobs ("...-sha256:<digest>") are parts of one cache, not copies of each other.
HASH = re.compile(r"-[0-9a-f]{40,64}$")
MIN_AGE = 2 * 3600  # a running job may still be downloading an older copy


def records(db):
    """The cache entries in bolt.db: JSON values, read from the raw file. Pages may hold stale ones, so newest wins."""
    # An upload's commit can leave usedAt as it was and only set complete.
    def age(r):
        return r.get("usedAt", 0), bool(r.get("complete"))

    raw, found = open(db, "rb").read(), {}
    for m in re.finditer(rb'\{"id":\d+,', raw):
        try:
            r, _ = json.JSONDecoder().raw_decode(raw[m.start():m.start() + 8192].decode("utf-8", "replace"))
        except ValueError:
            continue
        if r["id"] not in found or age(r) > age(found[r["id"]]):
            found[r["id"]] = r
    return found.values()


def superseded(root, now):
    seen = set()
    for r in sorted(records(f"{root}/bolt.db"), key=lambda r: -r["id"]):
        path = f"{root}/cache/{r['id'] % 255:02x}/{r['id']}"
        if not r.get("complete") or not HASH.search(r["key"]):
            continue
        try:
            st = os.stat(path)
        except FileNotFoundError:
            continue
        group = (r["repo"], HASH.sub("", r["key"]), r["version"], r.get("writeIsolationKey", ""))
        if group not in seen:
            seen.add(group)
            continue
        if now - max(r.get("usedAt", 0), st.st_mtime) >= MIN_AGE:
            yield path, st.st_size, r


def main():
    parser = argparse.ArgumentParser(description="Delete superseded copies from the shared Actions cache.")
    parser.add_argument("--dry-run", action="store_true", help="only list what would be deleted")
    dry, count, size = parser.parse_args().dry_run, 0, 0
    for path, n, r in list(superseded(ROOT, time.time())):
        if dry:
            print(f"{n / 1e6:7.0f} MB  {r['repo']}  {r['key'][:60]}  {r.get('writeIsolationKey') or '-'}")
        else:
            try:
                os.remove(path)
            except FileNotFoundError:  # the server's own cleanup got there first
                continue
        count, size = count + 1, size + n
    print(f"{'would delete' if dry else 'deleted'} {count} superseded cache copies, {size / 1e9:.1f} GB")


if __name__ == "__main__":
    main()
