# Checks, once a minute, that this node reaches Postfix on the VPS
# (172.16.8.2:25) through its own WireGuard tunnel, and records the result in
# the Lease wg-probe-<node> in mail for the stalwart-wg-health labeler. It
# runs as an ordinary pod, so its traffic takes Stalwart's path: Cilium
# masquerades it out of the node's wg0.
import json
import os
import signal
import socket
import ssl
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

LAST_PASS = "vaderrp.com/last-pass"
STREAK = "vaderrp.com/pass-streak"
HOST, PORT, TIMEOUT, INTERVAL = "172.16.8.2", 25, 10.0, 60
MAX_GAP_S = 150  # a longer gap between passes breaks the streak


def probe(host, port, timeout):
    """True if the server greets with an SMTP 220 banner."""
    try:
        with socket.create_connection((host, port), timeout=timeout) as s:
            s.settimeout(timeout)
            banner = s.recv(512)
            ok = banner.startswith(b"220")
            if ok:
                try:
                    s.sendall(b"QUIT\r\n")
                    s.recv(512)
                except OSError:
                    pass
            return ok
    except OSError:
        return False


def next_annotations(prev, ok, now):
    """The Lease annotations after one probe result."""
    ann = {}
    if ok:
        ann[LAST_PASS] = now.strftime("%Y-%m-%dT%H:%M:%SZ")
        try:
            streak = int(prev.get(STREAK, 0))
            last = datetime.strptime(prev[LAST_PASS], "%Y-%m-%dT%H:%M:%SZ").replace(
                tzinfo=timezone.utc
            )
        except (KeyError, ValueError):
            streak = 0
        else:
            # After a restart or an API outage the old streak says nothing
            # about the tunnel now: count only unbroken minutes.
            if (now - last).total_seconds() > MAX_GAP_S:
                streak = 0
        ann[STREAK] = str(streak + 1)
    else:
        if LAST_PASS in prev:
            ann[LAST_PASS] = prev[LAST_PASS]
        ann[STREAK] = "0"
    return ann


def exit_on_sigterm():
    """Exit on SIGTERM: as a container's PID 1, Python would ignore it."""
    signal.signal(signal.SIGTERM, lambda _sig, _frame: sys.exit(0))


def run_once(read, write, check, log, now):
    """One probe cycle; API errors are logged, never raised."""
    try:
        prev = read()
    except Exception as e:  # noqa: BLE001 - keep probing whatever the API does
        log(f"lease read failed: {e}")
        return
    ok = check()
    ann = next_annotations(prev, ok, now())
    log(f"probe {'passed' if ok else 'failed'}, streak {ann[STREAK]}")
    try:
        write(ann)
    except Exception as e:  # noqa: BLE001
        log(f"lease write failed: {e}")


def main():
    exit_on_sigterm()
    node = os.environ["NODE_NAME"]
    name = f"wg-probe-{node}"
    sa = "/var/run/secrets/kubernetes.io/serviceaccount"
    api = "https://{}:{}".format(
        os.environ["KUBERNETES_SERVICE_HOST"], os.environ["KUBERNETES_SERVICE_PORT"]
    )
    base = "/apis/coordination.k8s.io/v1/namespaces/mail/leases"
    ctx = ssl.create_default_context(cafile=f"{sa}/ca.crt")
    state = {}

    def call(method, path, body=None):
        with open(f"{sa}/token") as f:  # re-read: projected tokens rotate
            token = f.read()
        req = urllib.request.Request(
            api + path,
            method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, context=ctx, timeout=20) as r:
            return json.load(r)

    def read():
        try:
            state["lease"] = call("GET", f"{base}/{name}")
        except urllib.error.HTTPError as e:
            if e.code != 404:
                raise
            state["lease"] = None
            return {}
        return state["lease"]["metadata"].get("annotations") or {}

    def write(ann):
        stamp = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")
        lease = state["lease"] or {
            "apiVersion": "coordination.k8s.io/v1",
            "kind": "Lease",
            "metadata": {
                "name": name,
                "namespace": "mail",
                "labels": {"app.kubernetes.io/name": "stalwart-wg-probe"},
            },
            "spec": {"holderIdentity": node},
        }
        lease["metadata"]["annotations"] = ann
        lease["spec"]["holderIdentity"] = node
        lease["spec"]["renewTime"] = stamp
        if state["lease"] is None:
            call("POST", base, lease)
        else:
            call("PUT", f"{base}/{name}", lease)

    while True:
        run_once(
            read,
            write,
            lambda: probe(HOST, PORT, TIMEOUT),
            lambda line: print(line, flush=True),
            lambda: datetime.now(timezone.utc),
        )
        time.sleep(INTERVAL)


if __name__ == "__main__":
    main()
