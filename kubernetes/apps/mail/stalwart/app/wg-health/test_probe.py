# Tests for probe.py; run with `python3 -m unittest` in this directory.
import signal
import socket
import threading
import unittest
from datetime import datetime, timezone

from probe import exit_on_sigterm, next_annotations, probe, run_once

NOW = datetime(2026, 12, 9, 3, 0, tzinfo=timezone.utc)
LAST, STREAK = "vaderrp.com/last-pass", "vaderrp.com/pass-streak"


def server(greeting):
    """A one-shot TCP server on localhost; returns its port."""
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    s.listen(1)

    def serve():
        conn, _ = s.accept()
        with conn:
            conn.sendall(greeting)
            try:
                conn.recv(64)
            except OSError:
                pass
        s.close()

    threading.Thread(target=serve, daemon=True).start()
    return s.getsockname()[1]


def closed_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class Probe(unittest.TestCase):
    def test_220_banner_passes(self):
        self.assertTrue(probe("127.0.0.1", server(b"220 wg-haproxy ESMTP\r\n"), 2))

    def test_554_banner_fails(self):
        self.assertFalse(probe("127.0.0.1", server(b"554 5.5.0 no\r\n"), 2))

    def test_refused_fails(self):
        self.assertFalse(probe("127.0.0.1", closed_port(), 2))

    def test_silent_server_times_out(self):
        self.assertFalse(probe("127.0.0.1", server(b""), 0.5))


class Annotations(unittest.TestCase):
    def test_pass_sets_time_and_increments(self):
        ann = next_annotations({LAST: "2026-12-09T02:59:00Z", STREAK: "4"}, True, NOW)
        self.assertEqual(ann, {LAST: "2026-12-09T03:00:00Z", STREAK: "5"})

    def test_pass_after_a_gap_restarts_streak(self):
        # Node or API down for 30 min: the old streak says nothing about now.
        ann = next_annotations({LAST: "2026-12-09T02:30:00Z", STREAK: "50"}, True, NOW)
        self.assertEqual(ann, {LAST: "2026-12-09T03:00:00Z", STREAK: "1"})

    def test_pass_after_one_missed_write_continues(self):
        ann = next_annotations({LAST: "2026-12-09T02:58:00Z", STREAK: "7"}, True, NOW)
        self.assertEqual(ann[STREAK], "8")

    def test_pass_with_unparsable_time_restarts_streak(self):
        ann = next_annotations({LAST: "soon", STREAK: "50"}, True, NOW)
        self.assertEqual(ann[STREAK], "1")

    def test_first_pass(self):
        self.assertEqual(next_annotations({}, True, NOW), {LAST: "2026-12-09T03:00:00Z", STREAK: "1"})

    def test_failure_resets_streak_and_keeps_time(self):
        ann = next_annotations({LAST: "2026-12-09T02:59:00Z", STREAK: "4"}, False, NOW)
        self.assertEqual(ann, {LAST: "2026-12-09T02:59:00Z", STREAK: "0"})

    def test_first_failure_has_no_time(self):
        self.assertEqual(next_annotations({}, False, NOW), {STREAK: "0"})

    def test_garbage_streak_restarts(self):
        self.assertEqual(next_annotations({STREAK: "x"}, True, NOW)[STREAK], "1")


class RunOnce(unittest.TestCase):
    def test_lease_write_failure_is_logged_not_raised(self):
        def failing_write(_ann):
            raise OSError("api down")

        logs = []
        run_once(lambda: {}, failing_write, lambda: True, logs.append, lambda: NOW)
        self.assertTrue(any("lease write failed" in line for line in logs))

    def test_lease_read_failure_skips_write(self):
        # Writing from scratch would reset the streak and drop the last pass.
        def failing_read():
            raise OSError("api down")

        written, logs = [], []
        run_once(failing_read, written.append, lambda: True, logs.append, lambda: NOW)
        self.assertEqual(written, [])
        self.assertTrue(any("lease read failed" in line for line in logs))

    def test_result_is_written(self):
        written = []
        run_once(lambda: {STREAK: "2"}, written.append, lambda: False, lambda _l: None, lambda: NOW)
        self.assertEqual(written, [{STREAK: "0"}])


class Sigterm(unittest.TestCase):
    # As PID 1 the probe would ignore SIGTERM and wait out the grace period.
    def test_sigterm_exits(self):
        old = signal.getsignal(signal.SIGTERM)
        try:
            exit_on_sigterm()
            with self.assertRaises(SystemExit):
                signal.getsignal(signal.SIGTERM)(signal.SIGTERM, None)
        finally:
            signal.signal(signal.SIGTERM, old)


if __name__ == "__main__":
    unittest.main()
