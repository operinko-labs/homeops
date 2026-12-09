# Keeps vaderrp.com/wg-healthy on the WireGuard tunnel nodes whose tunnel to
# the VPS works, from the Leases the stalwart-wg-probe DaemonSet writes.
# Stalwart requires the label, so the descheduler moves it off a node that
# loses it. See docs/superpowers/specs/2026-12-09-per-node-wg-tunnels-design.md.
import json
import os
import ssl
import sys
import urllib.request
from datetime import datetime, timezone

TUNNEL = "vaderrp.com/wg-tunnel"
HEALTHY = "vaderrp.com/wg-healthy"
LAST_PASS = "vaderrp.com/last-pass"
STREAK = "vaderrp.com/pass-streak"

FRESH_S = 180  # a pass this recent counts as current
RISE = 3  # consecutive passes before a node gains the label
ANCHOR = 10  # consecutive passes (minutes) that prove the VPS is reachable
FALL_S = 600  # no pass for this long, while an anchor exists, loses the label


def _last_pass(ann):
    try:
        return datetime.strptime(ann[LAST_PASS], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
    except (KeyError, ValueError):
        return None


def _streak(ann):
    try:
        return int(ann.get(STREAK, 0))
    except ValueError:
        return 0


def guard_trips(tunnel_nodes, labelled, add, remove):
    """True if removing would leave no tunnel node labelled."""
    if not remove:
        return False
    return not ((labelled | add) - remove) & set(tunnel_nodes)


def decide(now, tunnel_nodes, labelled, leases):
    """Return (status, add, remove); status is "frozen", "guard" or "ok"."""
    age, streak = {}, {}
    for n in tunnel_nodes:
        ann = leases.get(n) or {}
        last = _last_pass(ann)
        age[n] = (now - last).total_seconds() if last else None
        streak[n] = _streak(ann) if last else 0
    fresh = {n for n in tunnel_nodes if age[n] is not None and age[n] <= FRESH_S}
    if not fresh:
        return "frozen", set(), set()
    passing = {n for n in fresh if streak[n] >= RISE}
    anchors = {n for n in fresh if streak[n] >= ANCHOR}
    failing = {
        n
        for n in tunnel_nodes
        if (age[n] is None or age[n] > FALL_S) and anchors - {n}
    }
    add = passing - labelled
    remove = failing & labelled
    if guard_trips(tunnel_nodes, labelled, add, remove):
        return "guard", set(), set()
    return "ok", add, remove


def main():
    sa = "/var/run/secrets/kubernetes.io/serviceaccount"
    # Not kubernetes.default.svc: with ndots:1, musl never tries the search
    # domains for a dotted name.
    api = "https://{}:{}".format(
        os.environ["KUBERNETES_SERVICE_HOST"], os.environ["KUBERNETES_SERVICE_PORT"]
    )
    with open(f"{sa}/token") as f:
        token = f.read()
    ctx = ssl.create_default_context(cafile=f"{sa}/ca.crt")

    def call(method, path, body=None, ctype="application/json"):
        req = urllib.request.Request(
            api + path,
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": f"Bearer {token}", "Content-Type": ctype},
        )
        with urllib.request.urlopen(req, context=ctx, timeout=20) as r:
            return json.load(r)

    nodes = call("GET", "/api/v1/nodes")["items"]
    tunnel_nodes = sorted(
        n["metadata"]["name"]
        for n in nodes
        if n["metadata"].get("labels", {}).get(TUNNEL) == "true"
    )
    labelled = {
        n["metadata"]["name"]
        for n in nodes
        if n["metadata"].get("labels", {}).get(HEALTHY) == "true"
    }
    items = call(
        "GET", "/apis/coordination.k8s.io/v1/namespaces/mail/leases"
        "?labelSelector=app.kubernetes.io%2Fname%3Dstalwart-wg-probe",
    )["items"]
    leases = {
        i["spec"].get("holderIdentity"): i["metadata"].get("annotations") or {} for i in items
    }

    status, add, remove = decide(datetime.now(timezone.utc), tunnel_nodes, labelled, leases)
    if status == "frozen":
        print(f"frozen: no tunnel passed in {FRESH_S}s")
        return 0
    if status == "guard":
        print("guard tripped: removal would leave no wg-healthy node")
        return 1
    # Additions first, so there is never a moment with fewer labels than needed.
    for name, value, verb in [(n, "true", "added") for n in sorted(add)] + [
        (n, None, "removed") for n in sorted(remove)
    ]:
        patch = {"metadata": {"labels": {HEALTHY: value}}}
        call("PATCH", f"/api/v1/nodes/{name}", patch, "application/merge-patch+json")
        print(f"{verb} {HEALTHY} {'to' if value else 'from'} {name}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
