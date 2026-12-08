#!/usr/bin/python3
"""Policy tests for shell/gpuwatch.py (no GLib, no GPU): python3 -I shell/test/gpuwatch_test.py"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import gpuwatch as G  # noqa: E402

RECOVER = "msm_dpu ae01000.display-controller: [drm:recover_worker] *ERROR* 07030002: hangcheck recover!"
OOB = "platform 3d6a000.gmu: [drm:a6xx_gmu_set_oob] *ERROR* Timeout waiting for GMU OOB set GPU_SET: 0x0"


class Env:
    """Fake clock, screen, probe and restart. The probe is answered by hand with answer(rc, ms)."""

    def __init__(self, lit=True, mark=None):
        self.t, self.on, self.mark = 1000.0, lit, mark
        self.probes, self.restarts, self.logs = [], [], []

    def now(self):
        return self.t

    def lit(self):
        return self.on

    def probe(self, done):
        self.probes.append(done)

    def answer(self, rc, ms=150):
        done = self.probes.pop(0)
        self.t += ms / 1000.0
        done(rc, ms)

    def restart(self, why):
        self.restarts.append(why)

    def log(self, text):
        self.logs.append(text)

    def mark_read(self):
        return self.mark

    def mark_write(self, m):
        self.mark = m

    def mark_clear(self):
        self.mark = None


class Parse(unittest.TestCase):
    def test_record(self):
        self.assertEqual(G.parse("3,1234,5678901,-;" + RECOVER + "\n SUBSYSTEM=platform\n"),
                         (1234, 5.678901, RECOVER))

    def test_bad_record(self):
        self.assertIsNone(G.parse("no separator"))
        self.assertIsNone(G.parse("3,x,1,-;text"))

    def test_probe_result(self):
        self.assertEqual(G.probe_result(0, 90), "ok")
        self.assertEqual(G.probe_result(124, 2000), "dead")
        self.assertEqual(G.probe_result(1, 30), "error")
        self.assertEqual(G.probe_result(127, 5), "error")


class Policy(unittest.TestCase):
    def test_other_kernel_lines_do_nothing(self):
        e = Env()
        p = G.RecoverCheck(e)
        p.on_kernel(OOB)
        p.on_kernel("ath11k_pci 0000:01:00.0: msdu_done bit in attention is not set")
        self.assertEqual(e.probes, [])

    def test_self_test_marker_counts(self):
        e = Env()
        p = G.RecoverCheck(e)
        p.on_kernel("phone: gpuwatch self-test (not a GPU fault)")
        self.assertEqual(len(e.probes), 1)

    def test_recover_lit_renders(self):
        e = Env()
        p = G.RecoverCheck(e)
        p.on_kernel(RECOVER)
        self.assertEqual(len(e.probes), 1)
        e.answer(0, 120)
        self.assertEqual(e.restarts, [])
        self.assertIn("Hyprland renders", e.logs[-1])
        self.assertIsNone(e.mark)

    def test_recover_lit_dead_restarts_once(self):
        e = Env()
        p = G.RecoverCheck(e)
        p.on_kernel(RECOVER)
        e.answer(124, 2000)
        self.assertEqual(len(e.restarts), 1)
        self.assertIsNotNone(e.mark)
        # another recover soon after (the old shell is still exiting): no second restart
        e.t += 10
        p.on_kernel(RECOVER)
        e.answer(124, 2000)
        self.assertEqual(len(e.restarts), 1)

    def test_dark_screen_waits_for_the_wake(self):
        e = Env(lit=False)
        p = G.RecoverCheck(e)
        p.on_kernel(RECOVER)
        self.assertEqual(e.probes, [])
        self.assertIn("next wake", e.logs[-1])
        e.t += 60
        p.on_screen()            # still dark (aod or off)
        self.assertEqual(e.probes, [])
        e.on = True
        p.on_screen()
        p.on_screen()            # the file monitor fires more than once: one probe
        self.assertEqual(len(e.probes), 1)
        e.answer(124, 2000)
        self.assertEqual(len(e.restarts), 1)

    def test_two_recovers_one_check(self):
        e = Env(lit=False)
        p = G.RecoverCheck(e)
        p.on_kernel(RECOVER)
        p.on_kernel(RECOVER)
        e.on = True
        p.on_screen()
        self.assertEqual(len(e.probes), 1)

    def test_probe_error_never_restarts(self):
        e = Env()
        p = G.RecoverCheck(e)
        p.on_kernel(RECOVER)
        e.answer(1, 20)
        self.assertEqual(e.restarts, [])
        self.assertIn("no verdict", e.logs[-1])

    def test_new_shell_follows_up_and_does_not_loop(self):
        e = Env()
        p = G.RecoverCheck(e)
        p.on_kernel(RECOVER)
        e.answer(124, 2000)
        mark = e.mark
        # the restarted shell: same clock, the mark from the old one
        e2 = Env(mark=mark)
        e2.t = e.t + 4
        G.RecoverCheck(e2)
        self.assertEqual(len(e2.probes), 1)     # checks at once, the screen is on
        e2.answer(124, 2000)
        self.assertEqual(e2.restarts, [])
        self.assertIn("not restarting again", e2.logs[-1])
        self.assertIsNone(e2.mark)

    def test_new_shell_follow_up_ok_clears_mark(self):
        e = Env(mark={"t": 995.0, "recover": 990.0})
        G.RecoverCheck(e)
        e.answer(0, 100)
        self.assertIn("after the restart", e.logs[-1])
        self.assertIsNone(e.mark)

    def test_follow_up_probe_error_ends_the_follow_up(self):
        # bugaudit Medium: an "error" probe in follow mode kept follow set, and every later dead screen was "not
        # restarting again" for the life of the process
        e = Env(mark={"t": 995.0, "recover": 990.0})
        p = G.RecoverCheck(e)
        e.answer(1, 20)
        self.assertIsNone(e.mark)
        e.t += G.RESTART_GAP_S + 1
        p.on_kernel(RECOVER)
        e.answer(124, 2000)
        self.assertEqual(len(e.restarts), 1)

    def test_old_mark_is_ignored_and_cleared(self):
        e = Env(mark={"t": 1000.0 - G.FOLLOW_S - 1})
        G.RecoverCheck(e)
        self.assertEqual(e.probes, [])
        self.assertIsNone(e.mark)

    def test_restart_allowed_again_after_the_gap(self):
        e = Env()
        p = G.RecoverCheck(e)
        p.on_kernel(RECOVER)
        e.answer(124, 2000)
        e.t += G.RESTART_GAP_S + 1
        p.on_kernel(RECOVER)
        e.answer(124, 2000)
        self.assertEqual(len(e.restarts), 2)


class Kmsg(unittest.TestCase):
    def test_reads_from_the_end_without_blocking(self):
        r, w = os.pipe()
        os.set_blocking(r, False)
        try:
            k = G.KmsgTail.__new__(G.KmsgTail)
            k.fd = r               # a pipe stands in for /dev/kmsg (one record per write, as kmsg reads)
            self.assertEqual(k.read(), [])
            os.write(w, ("6,10,2000000,-;" + RECOVER + "\n").encode())
            self.assertEqual(k.read(), [(10, 2.0, RECOVER)])
        finally:
            os.close(w)
            os.close(r)

    def test_marks(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertIsNone(G.mark_read(d))
            G.mark_write(d, {"t": 5.0})
            self.assertEqual(G.mark_read(d), {"t": 5.0})
            G.mark_clear(d)
            self.assertIsNone(G.mark_read(d))
            G.mark_clear(d)     # twice is fine


if __name__ == "__main__":
    unittest.main()
