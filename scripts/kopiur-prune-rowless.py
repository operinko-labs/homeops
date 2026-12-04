#!/usr/bin/env python3
"""Prune old kopia snapshots that kopiur cannot see.

kopiur's catalog materializes at most 1,000 snapshots per scan (newest first,
round-robin across identities), so an adopted identity's oldest snapshots get
no Snapshot row. kopiur's retention only prunes rows, and it pins kopia's own
retention to infinite, so those snapshots would otherwise stay forever.

For every SnapshotPolicy with `adoption: Adopt`, this computes the policy's
GFS retention over ALL of the identity's kopia snapshots (UTC buckets, as
kopiur uses) and deletes the snapshots that have no row and that retention
would not keep. Snapshots with a row are left to kopiur.

Dry run by default; pass --delete to delete.
"""
import argparse
import json
import subprocess
import sys
from datetime import datetime, timezone

KOPIA = ["kubectl", "-n", "storage", "exec", "deploy/kopia", "--", "kopia"]
TIERS = [  # (retention field, bucket format)
    ("keepLatest", None),
    ("keepHourly", "%Y-%m-%d %H"),
    ("keepDaily", "%Y-%m-%d"),
    ("keepWeekly", "week"),
    ("keepMonthly", "%Y-%m"),
    ("keepAnnual", "%Y"),
]


def run_json(cmd):
    return json.loads(subprocess.run(cmd, check=True, capture_output=True, text=True).stdout)


def parse_time(value):
    value = value.replace("Z", "+00:00")
    if "." in value:  # trim nanoseconds to what fromisoformat accepts
        head, rest = value.split(".", 1)
        frac, tz = rest[:6], rest[rest.index("+"):] if "+" in rest else "+00:00"
        value = f"{head}.{frac}{tz}"
    return datetime.fromisoformat(value).astimezone(timezone.utc)


def bucket(dt, fmt, snap_id):
    if fmt is None:
        return snap_id
    if fmt == "week":
        year, week, _ = dt.isocalendar()
        return f"{year}-W{week:02d}"
    return dt.strftime(fmt)


def gfs_keep(snaps, retention):
    """IDs that GFS retention keeps; snaps sorted newest first."""
    keep = set()
    for field, fmt in TIERS:
        limit = retention.get(field) or 0
        seen = set()
        for s in snaps:
            if len(seen) >= limit:
                break
            key = bucket(s["time"], fmt, s["id"])
            if key not in seen:
                seen.add(key)
                keep.add(s["id"])
    return keep


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--delete", action="store_true", help="delete instead of listing")
    args = parser.parse_args()

    policies = run_json(["kubectl", "get", "snapshotpolicies.kopiur.home-operations.com", "-A", "-o", "json"])["items"]
    rows = run_json(["kubectl", "get", "snapshots.kopiur.home-operations.com", "-A", "-o", "json"])["items"]
    row_ids = {r.get("status", {}).get("snapshot", {}).get("kopiaSnapshotID") for r in rows}
    kopia = run_json(KOPIA + ["snapshot", "list", "--all", "--json"])

    total = 0
    for p in policies:
        spec = p["spec"]
        if spec.get("adoption") != "Adopt":
            continue
        ns = p["metadata"]["namespace"]
        user = spec.get("identity", {}).get("username", p["metadata"]["name"])
        host = spec.get("identity", {}).get("hostname", ns)
        path = spec["sources"][0].get("sourcePathOverride")
        if not path:
            print(f"skip {ns}/{p['metadata']['name']}: no sourcePathOverride", file=sys.stderr)
            continue
        snaps = sorted(
            ({"id": s["id"], "time": parse_time(s["startTime"])} for s in kopia
             if (s["source"]["userName"], s["source"]["host"], s["source"]["path"]) == (user, host, path)),
            key=lambda s: s["time"], reverse=True)
        keep = gfs_keep(snaps, spec.get("retention", {}))
        prune = [s for s in snaps if s["id"] not in row_ids and s["id"] not in keep]
        rowless = sum(1 for s in snaps if s["id"] not in row_ids)
        print(f"{user}@{host}:{path}: {len(snaps)} snapshots, {rowless} without a row, {len(prune)} to prune")
        for s in prune:
            print(f"  {'delete' if args.delete else 'would delete'} {s['id']} {s['time']:%Y-%m-%d %H:%M} UTC")
            if args.delete:
                subprocess.run(KOPIA + ["snapshot", "delete", s["id"], "--delete"],
                               check=True, capture_output=True)
        total += len(prune)
    print(f"{'deleted' if args.delete else 'would delete'} {total} snapshot(s)")


if __name__ == "__main__":
    main()
