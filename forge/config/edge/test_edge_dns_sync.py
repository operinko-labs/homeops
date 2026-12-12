"""Tests for edge-dns-sync's planning: python -I forge/config/edge/test_edge_dns_sync.py"""
import importlib.machinery
import importlib.util
import os
import sys
import unittest

sys.dont_write_bytecode = True  # no __pycache__ beside the deployed files

_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "edge-dns-sync")
_loader = importlib.machinery.SourceFileLoader("edge_dns_sync", _path)
_spec = importlib.util.spec_from_loader("edge_dns_sync", _loader)
sync = importlib.util.module_from_spec(_spec)
_loader.exec_module(sync)

TARGET = "192.168.0.5"
AXFR = """\
vaderrp.com.		3600	IN	SOA	ns1.vaderrp.com. hostadmin.vaderrp.com. 1 900 300 604800 900
vaderrp.com.		3600	IN	NS	ns1.vaderrp.com.
tdarr.vaderrp.com.	3600	IN	A	192.168.0.5
_edge.tdarr.vaderrp.com. 3600	IN	TXT	"managed-by=edge"
Cups.vaderrp.com.	3600	IN	A	192.168.0.5
grafana.vaderrp.com.	300	IN	A	192.168.7.100
k8s-int.a-grafana.vaderrp.com. 300 IN	TXT	"heritage=external-dns,external-dns/owner=internal"
www.vaderrp.com.	3600	IN	CNAME	tdarr.vaderrp.com.
_edge.myspeed.vaderrp.com. 3600	IN	TXT	"managed-by=edge"
myspeed.vaderrp.com.	3600	IN	A	192.168.0.5
vaderrp.com.		3600	IN	SOA	ns1.vaderrp.com. hostadmin.vaderrp.com. 1 900 300 604800 900
"""


def with_records(extra):
    """AXFR with extra records inside the zone, before its closing SOA."""
    head, closing = AXFR.rstrip("\n").rsplit("\n", 1)
    return f"{head}\n{extra}{closing}\n"


def plan(hosts, axfr=AXFR, **kw):
    return sync.plan(hosts, sync.parse_axfr(axfr), TARGET, **kw)


class ParseAxfr(unittest.TestCase):
    def test_names_are_lowercased_without_the_trailing_dot(self):
        recs = sync.parse_axfr(AXFR)
        self.assertEqual(recs["cups.vaderrp.com"]["A"], {"192.168.0.5"})

    def test_txt_keeps_its_text_without_quotes(self):
        recs = sync.parse_axfr(AXFR)
        self.assertEqual(recs["_edge.tdarr.vaderrp.com"]["TXT"], {"managed-by=edge"})

    def test_a_transfer_cut_off_before_the_closing_soa_raises(self):
        with self.assertRaises(SystemExit):
            sync.parse_axfr(AXFR.rsplit("vaderrp.com.\t\t3600\tIN\tSOA", 1)[0])

    def test_a_failed_transfer_raises(self):
        with self.assertRaises(SystemExit):
            sync.parse_axfr("; Transfer failed.\n")


class Plan(unittest.TestCase):
    def test_owned_host_with_the_right_address_needs_nothing(self):
        p = plan(["tdarr.vaderrp.com", "myspeed.vaderrp.com"])
        self.assertEqual((p.create, p.adopt, p.fix, p.delete, p.conflicts), ([], [], [], [], []))

    def test_missing_host_is_created(self):
        p = plan(["tdarr.vaderrp.com", "myspeed.vaderrp.com", "peanut.vaderrp.com"])
        self.assertEqual(p.create, ["peanut.vaderrp.com"])

    def test_hand_made_record_with_the_right_address_is_adopted(self):
        p = plan(["cups.vaderrp.com", "tdarr.vaderrp.com", "myspeed.vaderrp.com"])
        self.assertEqual(p.adopt, ["cups.vaderrp.com"])

    def test_other_record_types_beside_the_a_record_do_not_block_adoption(self):
        axfr = with_records("cups.vaderrp.com. 3600 IN TYPE65282 \\# 4 01020304\n")
        p = plan(["cups.vaderrp.com", "tdarr.vaderrp.com", "myspeed.vaderrp.com"], axfr)
        self.assertEqual((p.adopt, p.conflicts), (["cups.vaderrp.com"], []))

    def test_name_with_only_other_record_types_gets_an_a_record(self):
        axfr = with_records("new.vaderrp.com. 3600 IN TXT \"hello\"\n")
        p = plan(["new.vaderrp.com", "tdarr.vaderrp.com", "myspeed.vaderrp.com"], axfr)
        self.assertEqual((p.create, p.conflicts), (["new.vaderrp.com"], []))

    def test_record_pointing_elsewhere_is_a_conflict_and_left_alone(self):
        p = plan(["grafana.vaderrp.com", "tdarr.vaderrp.com", "myspeed.vaderrp.com"])
        self.assertEqual(p.conflicts, ["grafana.vaderrp.com"])
        self.assertEqual((p.create, p.adopt, p.fix), ([], [], []))

    def test_cname_is_a_conflict(self):
        p = plan(["www.vaderrp.com", "tdarr.vaderrp.com", "myspeed.vaderrp.com"])
        self.assertEqual(p.conflicts, ["www.vaderrp.com"])

    def test_owned_host_pointing_elsewhere_is_fixed(self):
        axfr = AXFR.replace("tdarr.vaderrp.com.\t3600\tIN\tA\t192.168.0.5", "tdarr.vaderrp.com.\t3600\tIN\tA\t192.168.0.9")
        p = plan(["tdarr.vaderrp.com", "myspeed.vaderrp.com"], axfr)
        self.assertEqual(p.fix, ["tdarr.vaderrp.com"])

    def test_owned_host_that_gained_a_cname_is_a_conflict_not_a_fix(self):
        axfr = with_records("tdarr.vaderrp.com. 3600 IN CNAME elsewhere.vaderrp.com.\n")
        p = plan(["tdarr.vaderrp.com", "myspeed.vaderrp.com"], axfr)
        self.assertEqual((p.conflicts, p.fix), (["tdarr.vaderrp.com"], []))

    def test_owned_host_no_longer_routed_is_deleted(self):
        p = plan(["tdarr.vaderrp.com"])
        self.assertEqual(p.delete, ["myspeed.vaderrp.com"])

    def test_unowned_records_are_never_deleted(self):
        p = plan(["tdarr.vaderrp.com", "myspeed.vaderrp.com"])
        self.assertNotIn("cups.vaderrp.com", p.delete)
        self.assertNotIn("grafana.vaderrp.com", p.delete)

    def test_hosts_outside_the_zone_are_skipped(self):
        p = plan(["tdarr.vaderrp.com", "myspeed.vaderrp.com", "photos.erinko.fi"])
        self.assertEqual(p.skipped, ["photos.erinko.fi"])
        self.assertEqual(p.create, [])

    def test_an_empty_host_list_is_refused(self):
        with self.assertRaises(SystemExit):
            plan([])

    def test_deleting_more_than_three_needs_force(self):
        axfr = with_records("".join(
            f"_edge.h{n}.vaderrp.com. 3600 IN TXT \"managed-by=edge\"\nh{n}.vaderrp.com. 3600 IN A 192.168.0.5\n"
            for n in range(3)
        ))
        with self.assertRaises(SystemExit):
            plan(["cups.vaderrp.com"], axfr)
        self.assertEqual(len(plan(["cups.vaderrp.com"], axfr, force=True).delete), 5)


class Nsupdate(unittest.TestCase):
    def test_script_for_each_kind_of_change(self):
        p = sync.Plan(create=["new.vaderrp.com"], adopt=["old.vaderrp.com"], fix=["moved.vaderrp.com"],
                      delete=["gone.vaderrp.com"])
        script = sync.nsupdate_script(p, "192.168.5.8", TARGET)
        self.assertEqual(script, """\
server 192.168.5.8
zone vaderrp.com
update add new.vaderrp.com 3600 A 192.168.0.5
update add _edge.new.vaderrp.com 3600 TXT "managed-by=edge"
update add _edge.old.vaderrp.com 3600 TXT "managed-by=edge"
update delete moved.vaderrp.com A
update add moved.vaderrp.com 3600 A 192.168.0.5
update delete gone.vaderrp.com A
update delete _edge.gone.vaderrp.com TXT
send
""")

    def test_no_changes_means_no_script(self):
        self.assertIsNone(sync.nsupdate_script(sync.Plan(), "192.168.5.8", TARGET))


class OwnTargets(unittest.TestCase):
    """`host=ip,ip` entries (routes.yaml dns_records) point somewhere other than the edge."""
    BAO = "bao.vaderrp.com=192.168.7.40,192.168.7.41,192.168.7.42"

    def test_host_with_its_own_targets_is_created_with_every_address(self):
        p = plan(["tdarr.vaderrp.com", self.BAO])
        self.assertEqual(p.create, ["bao.vaderrp.com"])
        script = sync.nsupdate_script(p, "192.168.5.8", TARGET)
        for ip in ("192.168.7.40", "192.168.7.41", "192.168.7.42"):
            self.assertIn(f"update add bao.vaderrp.com 3600 A {ip}", script)
        self.assertNotIn("update add bao.vaderrp.com 3600 A 192.168.0.5", script)

    def test_owned_host_missing_an_address_is_fixed(self):
        axfr = with_records('bao.vaderrp.com. 3600 IN A 192.168.7.40\n'
                            '_edge.bao.vaderrp.com. 3600 IN TXT "managed-by=edge"\n')
        p = plan(["tdarr.vaderrp.com", self.BAO], axfr)
        self.assertEqual(p.fix, ["bao.vaderrp.com"])
        script = sync.nsupdate_script(p, "192.168.5.8", TARGET)
        self.assertIn("update delete bao.vaderrp.com A", script)
        self.assertIn("update add bao.vaderrp.com 3600 A 192.168.7.42", script)

    def test_hand_made_records_with_exactly_those_addresses_are_adopted(self):
        axfr = with_records("bao1.vaderrp.com. 3600 IN A 192.168.7.40\n")
        p = plan(["tdarr.vaderrp.com", "bao1.vaderrp.com=192.168.7.40"], axfr)
        self.assertEqual(p.adopt, ["bao1.vaderrp.com"])

    def test_hand_made_record_with_another_address_is_a_conflict(self):
        axfr = with_records("bao1.vaderrp.com. 3600 IN A 192.168.7.99\n")
        p = plan(["tdarr.vaderrp.com", "bao1.vaderrp.com=192.168.7.40"], axfr)
        self.assertEqual(p.conflicts, ["bao1.vaderrp.com"])

    def test_bare_hosts_still_point_at_the_edge(self):
        p = plan(["tdarr.vaderrp.com", "myspeed.vaderrp.com", self.BAO])
        self.assertEqual((p.fix, p.delete), ([], []))


    def test_empty_address_list_is_refused_not_pointed_at_the_edge(self):
        with self.assertRaises(SystemExit):
            plan(["tdarr.vaderrp.com", "bao.vaderrp.com="])

if __name__ == "__main__":
    unittest.main()
