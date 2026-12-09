# Tests for labeler.decide; run with `python3 -m unittest` in this directory.
import unittest
from datetime import datetime, timedelta, timezone

from labeler import decide, guard_trips

NOW = datetime(2026, 12, 9, 3, 0, tzinfo=timezone.utc)
NODES = ["talos4", "talos5", "talos6", "talos7"]


def lease(ago_s, streak):
    """Annotations of a Lease whose last pass was ago_s seconds ago."""
    if ago_s is None:
        return {"vaderrp.com/pass-streak": str(streak)}
    t = (NOW - timedelta(seconds=ago_s)).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {"vaderrp.com/last-pass": t, "vaderrp.com/pass-streak": str(streak)}


class Decide(unittest.TestCase):
    def test_bootstrap_is_noop(self):
        leases = {n: lease(30, 1) for n in NODES}
        self.assertEqual(decide(NOW, NODES, set(), leases), ("ok", set(), set()))

    def test_passing_nodes_labelled(self):
        leases = {n: lease(30, 3) for n in NODES}
        self.assertEqual(decide(NOW, NODES, set(), leases), ("ok", set(NODES), set()))

    def test_already_labelled_passing_node_unchanged(self):
        leases = {n: lease(30, 50) for n in NODES}
        self.assertEqual(decide(NOW, NODES, set(NODES), leases), ("ok", set(), set()))

    def test_broken_node_removed_when_other_is_anchor(self):
        leases = {n: lease(30, 20) for n in NODES}
        leases["talos7"] = lease(11 * 60, 0)
        self.assertEqual(decide(NOW, NODES, set(NODES), leases), ("ok", set(), {"talos7"}))

    def test_broken_node_kept_without_anchor(self):
        leases = {n: lease(30, 5) for n in NODES}
        leases["talos7"] = lease(11 * 60, 0)
        self.assertEqual(decide(NOW, NODES, set(NODES), leases), ("ok", set(), set()))

    def test_node_in_hysteresis_band_kept(self):
        leases = {n: lease(30, 20) for n in NODES}
        leases["talos7"] = lease(5 * 60, 0)
        self.assertEqual(decide(NOW, NODES, set(NODES), leases), ("ok", set(), set()))

    def test_unlabelled_recovering_node_waits_for_three_passes(self):
        leases = {n: lease(30, 20) for n in NODES}
        leases["talos7"] = lease(30, 2)
        self.assertEqual(
            decide(NOW, NODES, {"talos4", "talos5", "talos6"}, leases), ("ok", set(), set())
        )

    def test_all_stale_freezes(self):
        leases = {n: lease(20 * 60, 0) for n in NODES}
        self.assertEqual(decide(NOW, NODES, set(NODES), leases), ("frozen", set(), set()))

    def test_recovery_after_outage_removes_nothing(self):
        leases = {n: lease(20 * 60, 0) for n in NODES}
        leases["talos4"] = lease(10, 1)
        self.assertEqual(decide(NOW, NODES, set(NODES), leases), ("ok", set(), set()))

    def test_node_without_lease_removed_when_other_is_anchor(self):
        leases = {n: lease(30, 20) for n in NODES if n != "talos6"}
        self.assertEqual(decide(NOW, NODES, set(NODES), leases), ("ok", set(), {"talos6"}))

    def test_only_tunnel_nodes_considered(self):
        leases = {n: lease(30, 20) for n in NODES + ["talos1"]}
        status, add, remove = decide(NOW, NODES, set(), leases)
        self.assertEqual((status, remove), ("ok", set()))
        self.assertNotIn("talos1", add)

    def test_label_on_non_tunnel_node_left_alone(self):
        leases = {n: lease(30, 20) for n in NODES}
        status, add, remove = decide(NOW, NODES, set(NODES) | {"talos1"}, leases)
        self.assertEqual((status, add, remove), ("ok", set(), set()))

    def test_malformed_lease_is_no_pass(self):
        leases = {n: lease(30, 20) for n in NODES}
        leases["talos5"] = {"vaderrp.com/last-pass": "yesterday", "vaderrp.com/pass-streak": "x"}
        leases["talos6"] = {}
        self.assertEqual(
            decide(NOW, NODES, set(NODES), leases), ("ok", set(), {"talos5", "talos6"})
        )


class Guard(unittest.TestCase):
    # The rules never produce an emptying removal; the guard catches bugs.
    def test_removal_that_empties_trips(self):
        self.assertTrue(guard_trips(NODES, {"talos7"}, set(), {"talos7"}))

    def test_removal_with_a_survivor_passes(self):
        self.assertFalse(guard_trips(NODES, {"talos6", "talos7"}, set(), {"talos7"}))

    def test_removal_with_an_addition_passes(self):
        self.assertFalse(guard_trips(NODES, {"talos7"}, {"talos4"}, {"talos7"}))

    def test_no_removal_never_trips(self):
        self.assertFalse(guard_trips(NODES, set(), set(), set()))

    def test_label_on_non_tunnel_node_is_no_survivor(self):
        self.assertTrue(guard_trips(NODES, {"talos1", "talos7"}, set(), {"talos7"}))


if __name__ == "__main__":
    unittest.main()
