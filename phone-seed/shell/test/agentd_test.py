#!/usr/bin/env python3
# Checks for shell/agentd.py without a display or uinput: the finger is recorded, not injected.
#   python3 shell/test/agentd_test.py
import os
import re
import sys
import tempfile
import threading
import time
import unittest

RUN = tempfile.mkdtemp(prefix="agentd-")
os.environ["XDG_RUNTIME_DIR"] = RUN
os.environ["AGENTD_HEADLESS"] = "1"
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import agentd  # noqa: E402


class FakeFinger(agentd.Finger):
    def __init__(self, agent):
        super().__init__(agent)
        self.log = []

    def ensure(self):
        self.ui = True

    def _down(self, x, y):
        self.log.append(("down", round(x), round(y)))
        self.down_now = True

    def _move(self, x, y):
        self.log.append(("move", round(x), round(y)))

    def _up(self):
        self.log.append(("up",))
        self.down_now = False


def agent():
    a = agentd.Agent(agentd.NullOverlay())
    a.finger = FakeFinger(a)
    a.owner.start = lambda: True
    a.scale = 2.4
    a.glide = lambda x, y: True        # no 0.2-0.5 s cursor glide in tests
    return a


def screen(state):
    with open(os.path.join(RUN, "phone-screen"), "w") as f:
        f.write(state)


class T(unittest.TestCase):
    def setUp(self):
        screen("on")
        for f in ("phone-locked", "phone-auth-prompt"):
            try:
                os.unlink(os.path.join(RUN, f))
            except FileNotFoundError:
                pass

    def test_no_run_no_touch(self):
        a = agent()
        r = agentd.handle(a, {"op": "tap", "x": 1, "y": 1})
        self.assertEqual(r["code"], "norun")
        self.assertEqual(a.finger.log, [])

    def test_no_panel_watch_no_run(self):
        a = agent()
        a.owner.start = lambda: False
        self.assertEqual(agentd.handle(a, {"op": "begin"})["code"], "noguard")
        self.assertEqual(agentd.handle(a, {"op": "tap", "x": 1, "y": 1})["code"], "norun")

    def test_begin_never_clears_pause_or_stop(self):
        a = agent()
        a.begin("t")
        a.pause("The owner pressed Pause")
        # while the run lasts, a begin does not clear the pause; only the pill's Resume does
        self.assertEqual(agentd.handle(a, {"op": "begin"})["code"], "paused")
        self.assertEqual(agentd.handle(a, {"op": "resume"})["code"], "bad")     # no resume over the socket
        a.resume()                                                               # the pill's button
        self.assertTrue(agentd.handle(a, {"op": "begin"})["ok"])
        # (a pause ends with its run: test_a_pause_ends_with_its_run, board #140 item 1)
        a.stop("owner")
        self.assertEqual(agentd.handle(a, {"op": "begin"})["code"], "stopped")
        self.assertEqual(agentd.handle(a, {"op": "begin"})["code"], "stopped")                       # no new owner run
        self.assertTrue(agentd.handle(a, {"op": "begin", "newOwnerRun": True})["ok"])               # a new request: at once

    def test_action_cap_stops_the_run(self):
        a = agent()
        a.begin("t")
        a.actions = agentd.MAX_ACTIONS
        self.assertEqual(agentd.handle(a, {"op": "tap", "x": 1, "y": 1})["code"], "stopped")
        self.assertTrue(a.stopped)

    def test_a_stop_says_whose_it_was(self):
        # issue #6fa8c06b: the step cap and an unanswered pause told the agent "The owner pressed Stop", and the agent
        # told the owner so
        a = agent()
        a.begin("t")
        a.actions = agentd.MAX_ACTIONS
        r = agentd.handle(a, {"op": "tap", "x": 1, "y": 1})
        self.assertEqual(r["code"], "stopped")
        self.assertNotIn("owner pressed Stop", r["error"])
        self.assertIn("limit", r["error"])
        r = a.begin("t", owner_since=0)
        self.assertEqual(r["code"], "stopped")
        self.assertNotIn("owner pressed Stop", r["error"])
        a = agent()
        a.begin("t")
        a.pause("The owner pressed Pause")
        a.stop("pause timeout")
        self.assertIn("pause timeout", a.check()["error"])
        for by in ("owner", "power key"):
            a = agent()
            a.begin("t")
            agentd.handle(a, {"op": "stop", "by": by})
            self.assertTrue(a.check()["error"].startswith("The owner pressed Stop"), by)

    def test_power_key_pauses_until_unlock(self):
        # 2026-11-18: the power key locks and pauses the run; the unlock resumes it; during the pill's Pause it stops
        a = agent()
        a.begin("t")
        a.owner.on_key()
        time.sleep(0.1)
        self.assertFalse(a.stopped)
        self.assertEqual(a.paused, agentd.LOCK_PAUSE)
        self.assertEqual(agentd.handle(a, {"op": "tap", "x": 1, "y": 1})["code"], "paused")
        open(os.path.join(RUN, "phone-locked"), "w").close()
        a.owner.on_key()                        # the press that wakes the lock screen: nothing
        time.sleep(0.1)
        self.assertEqual(a.paused, agentd.LOCK_PAUSE)
        a.paused_at -= 3
        a.tick()
        self.assertEqual(a.paused, agentd.LOCK_PAUSE)  # still locked
        os.unlink(os.path.join(RUN, "phone-locked"))
        a.tick()
        self.assertIsNone(a.paused)
        self.assertTrue(agentd.handle(a, {"op": "tap", "x": 1, "y": 1})["ok"])
        a.pause("The owner pressed Pause")
        a.owner.on_key()
        time.sleep(0.1)
        self.assertTrue(a.stopped)

    def test_tap(self):
        a = agent()
        a.begin("t")
        self.assertEqual(agentd.handle(a, {"op": "tap", "x": 100, "y": 200}), {"ok": True})
        self.assertEqual(a.finger.log, [("down", 100, 200), ("up",)])

    def test_locked_refused_and_no_touch(self):
        a = agent()
        open(os.path.join(RUN, "phone-locked"), "w").close()
        r = agentd.handle(a, {"op": "tap", "x": 1, "y": 1})
        self.assertEqual(r["code"], "locked")
        self.assertEqual(a.finger.log, [])

    def test_auth_prompt_refused(self):
        a = agent()
        open(os.path.join(RUN, "phone-auth-prompt"), "w").close()
        self.assertEqual(agentd.handle(a, {"op": "tap", "x": 1, "y": 1})["code"], "auth")

    def test_screen_off_refused(self):
        a = agent()
        screen("aod")
        self.assertEqual(agentd.handle(a, {"op": "tap", "x": 1, "y": 1})["code"], "screen")

    def test_stop_wins_mid_swipe(self):
        a = agent()
        a.begin("t")
        res = {}
        th = threading.Thread(target=lambda: res.update(agentd.handle(a, {"op": "swipe", "x1": 500, "y1": 2000, "x2": 500, "y2": 400, "ms": 800})))
        th.start()
        time.sleep(0.2)
        a.stop("owner")
        th.join(2)
        self.assertFalse(res["ok"])
        self.assertEqual(res["code"], "stopped")
        self.assertEqual(a.finger.log[-1], ("up",))           # lifted, not left down
        moves = [e for e in a.finger.log if e[0] == "move"]
        self.assertLess(len(moves), 90)                       # cut short (800 ms at 120 Hz = 96)
        self.assertEqual(agentd.handle(a, {"op": "tap", "x": 1, "y": 1})["code"], "stopped")

    def test_pill_pause_then_resume(self):
        a = agent()
        a.begin("t")
        a.pause("The owner pressed Pause")      # the pill's Pause button: the only pause there is
        r = agentd.handle(a, {"op": "tap", "x": 1, "y": 1})
        self.assertEqual(r["code"], "paused")
        a.resume()          # the pill's Resume button
        self.assertTrue(agentd.handle(a, {"op": "tap", "x": 1, "y": 1})["ok"])

    def test_touching_the_screen_never_pauses_or_stops(self):
        # owner, 2026-11-08: "touching the screen must never pause or stop phone use". Nothing in agentd reads the panel:
        # the watch is the power key only, and only the pill's Pause, Stop (pill or card) or the power key end or hold a run.
        src = open(agentd.__file__).read()
        self.assertNotIn("TouchJudge", src)
        self.assertNotIn("Synaptics TouchComm", src)
        self.assertFalse(hasattr(agentd.Agent, "owner_touch"))
        self.assertIn('"/devices/virtual/" not in os.path.realpath', src)    # and never a virtual device as the key

    def test_a_stop_survives_a_server_restart_but_not_a_new_request(self):
        # the server forgets a Stop when it restarts and sends no newOwnerRun; agentd decides from its own Stop time
        a = agent()
        a.begin("t")
        a.stop("owner")
        old = (time.time() - 30) * 1000
        self.assertEqual(agentd.handle(a, {"op": "begin", "ownerSince": old})["code"], "stopped")   # the stopped request
        self.assertTrue(agentd.handle(a, {"op": "begin", "ownerSince": time.time() * 1000 + 5})["ok"])  # a new one

    def test_a_second_stop_is_quiet(self):
        a = agent()
        got = []
        a.emit = lambda ev: got.append(ev)
        a.begin("t")
        a.stop("owner")
        at = a.stopped_at
        for _ in range(5):
            a.stop("owner")                                         # a stale card tapped again and again
        self.assertEqual([e["ev"] for e in got].count("stopped"), 1)
        self.assertEqual(a.stopped_at, at)                          # the hold after a Stop does not grow with each tap

    def test_scroll_down_moves_finger_up(self):
        a = agent()
        a.begin("t")
        self.assertTrue(agentd.handle(a, {"op": "scroll", "dir": "down"})["ok"])
        d = a.finger.log[0]
        last_move = [e for e in a.finger.log if e[0] == "move"][-1]
        self.assertGreater(d[2], last_move[2])

    def test_back_starts_at_left_edge_and_travels_past_the_arm_distance(self):
        a = agent()
        a.begin("t")
        agentd.handle(a, {"op": "gesture", "name": "back"})
        d = a.finger.log[0]
        last_move = [e for e in a.finger.log if e[0] == "move"][-1]
        self.assertLess(d[1], agentd.EDGE_W_L * 2.4)
        self.assertGreater(last_move[1] - d[1], agentd.BACK_DIST_L * 2.4)

    def test_home_is_a_fast_flick_from_the_bottom(self):
        a = agent()
        a.begin("t")
        t0 = time.monotonic()
        agentd.handle(a, {"op": "gesture", "name": "home"})
        self.assertLess(time.monotonic() - t0, 0.5)
        self.assertGreater(a.finger.log[0][2], agentd.H - agentd.NAV_H_L * 2.4)

    def test_end_with_a_result_shows_it_on_the_pill(self):
        # owner, 2026-11-17: the answer on the computer-use UI instead of a notification
        class Rec(agentd.NullOverlay):
            def __init__(self):
                self.calls = []
            def result(self, text):
                self.calls.append(("result", text))
            def hide(self):
                self.calls.append(("hide",))
        a = agent()
        a.overlay = Rec()
        a.begin("t")
        agentd.handle(a, {"op": "end", "result": "The Eiffel Tower article is open."})
        self.assertIn(("result", "The Eiffel Tower article is open."), a.overlay.calls)
        self.assertNotIn(("hide",), a.overlay.calls)
        a.begin("t")
        agentd.handle(a, {"op": "end"})
        self.assertEqual(a.overlay.calls[-1], ("hide",))

    def test_bad_ops(self):
        a = agent()
        a.begin("t")
        self.assertEqual(agentd.handle(a, {"op": "nope"})["code"], "bad")
        self.assertEqual(agentd.handle(a, {"op": "key", "name": "rm -rf"})["code"], "bad")
        self.assertEqual(agentd.handle(a, {"op": "gesture", "name": "fly"})["code"], "bad")

    def test_pill_dodges_a_covered_target(self):
        # 11-07 live run: the pill covered YouTube's search box and every tap there was refused.
        class Ov(agentd.NullOverlay):
            def __init__(self):
                self.top, self.dodges, self.lag = True, 0, 0
            def in_pill(self, x, y):
                if self.lag:                       # the input region still shows the old place
                    self.lag -= 1
                    return True
                return y < 250 if self.top else y > 2000
            def dodge(self, y):
                self.dodges += 1
                self.top = not (y < agentd.H / 2)  # directional, as GtkOverlay.dodge
        a = agent()
        a.overlay = Ov()
        a.begin("t")
        r = agentd.handle(a, {"op": "tap", "x": 496, "y": 162})
        self.assertTrue(r["ok"], r)
        self.assertEqual(a.overlay.dodges, 1)
        self.assertIn(("down", 496, 162), a.finger.log)
        # a slow GTK thread: the first check after the move still sees the old rect -> refused (safe); the retry only
        # repeats the same move (no flip back over the target) and then taps
        a.overlay.top, a.overlay.lag = True, 3        # a lag of a few checks: waited out (up to 1.5 s), then the tap
        r = agentd.handle(a, {"op": "tap", "x": 300, "y": 150})
        self.assertTrue(r["ok"], r)
        a.overlay.top, a.overlay.lag = True, 40       # longer than the wait: refused (safe)
        r = agentd.handle(a, {"op": "tap", "x": 300, "y": 150})
        self.assertEqual(r["code"], "bad")
        a.overlay.lag = 0
        self.assertFalse(a.overlay.top)
        r = agentd.handle(a, {"op": "tap", "x": 300, "y": 150})
        self.assertTrue(r["ok"], r)
        self.assertFalse(a.overlay.top)
        self.assertIn(("down", 300, 150), a.finger.log)
        # a target the pill cannot get away from is still refused, and nothing touches the panel
        a.overlay.in_pill = lambda x, y: True
        n = len(a.finger.log)
        r = agentd.handle(a, {"op": "tap", "x": 500, "y": 1200})
        self.assertEqual(r["code"], "bad")
        self.assertEqual(len(a.finger.log), n)

    def test_pill_dodges_a_drag_along_its_band(self):
        # 2026-11-09 Pong demo: the pill (at the bottom by default) sat on the game's paddle and the drags along it
        # missed; a swipe whose start, middle or end is under the pill moves the pill first, as a tap does
        class Ov(agentd.NullOverlay):
            def __init__(self):
                self.top, self.dodges = False, 0
            def pill_at_top(self):
                return self.top
            def in_pill(self, x, y):
                return (y < 250) if self.top else (1950 < y < 2080)
            def dodge(self, y):
                self.dodges += 1
                self.top = not (y < agentd.H / 2)
        a = agent()
        a.overlay = Ov()
        a.begin("t")
        r = agentd.handle(a, {"op": "swipe", "x1": 200, "y1": 2010, "x2": 880, "y2": 2010})
        self.assertTrue(r["ok"], r)
        self.assertEqual(a.overlay.dodges, 1)
        self.assertTrue(a.overlay.top)
        # a drag in the lower middle leaves it at the top; one in the upper half brings it back down, off app top bars
        r = agentd.handle(a, {"op": "swipe", "x1": 300, "y1": 1500, "x2": 800, "y2": 1400})
        self.assertTrue(r["ok"], r)
        self.assertEqual(a.overlay.dodges, 1)
        r = agentd.handle(a, {"op": "swipe", "x1": 540, "y1": 900, "x2": 540, "y2": 500})
        self.assertTrue(r["ok"], r)
        self.assertFalse(a.overlay.top)

    def test_a_pause_ends_with_its_run(self):
        # board #140 item 1: end() kept self.paused, so the next begin answered "paused" with no pill on screen and the
        # tick's pause timeout later read as the owner's Stop
        a = agent()
        a.begin("t")
        a.pause("The owner pressed Pause")
        self.assertIsNotNone(a.paused)
        a.end()
        self.assertIsNone(a.paused)
        r = a.begin("t2")
        self.assertTrue(r.get("ok"), r)

    def test_a_run_the_server_left_ends(self):
        # board #140 item 3: phone-server died mid-run; the overlay, glow and power-key watch stayed for good
        a = agent()
        agentd.handle(a, {"op": "begin", "title": "t"})
        self.assertTrue(a.active)
        a.tick()
        self.assertTrue(a.active)                       # fresh: nothing to end
        agentd.handle(a, {"op": "status", "text": "Thinking"})
        a.started -= agentd.ORPHAN_S + 10
        a.last_seen -= agentd.ORPHAN_S - 5
        a.tick()
        self.assertTrue(a.active)                       # a request 85 s ago: still the server's
        a.last_seen -= 10
        a.tick()
        for _ in range(50):
            if not a.active:
                break
            time.sleep(0.02)
        self.assertFalse(a.active)
        # a paused run is the pause timeout's to end, not this
        b = agent()
        b.begin("t")
        b.pause("The owner pressed Pause")
        b.last_seen = b.started = time.monotonic() - agentd.ORPHAN_S - 10
        b.tick()
        time.sleep(0.1)
        self.assertTrue(b.active)

    @unittest.skipUnless(sys.platform.startswith("linux"), "MSG_DONTWAIT on a blocking AF_UNIX socket still blocks on macOS; agentd runs on Linux")
    def test_emit_never_waits_on_a_stuck_subscriber(self):
        # board #140 item 9: a blocking sendall to a phone-server that stopped reading held a Stop up
        import socket as so
        a = agent()
        good, good_peer = so.socketpair()
        stuck, stuck_peer = so.socketpair()
        stuck.setsockopt(so.SOL_SOCKET, so.SO_SNDBUF, 4096)
        a.subs = [good, stuck]
        stuck.setblocking(False)
        for _ in range(5000):                               # fill it: the peer never reads
            try:
                stuck.send(b"x" * 4096)
            except OSError:
                break
        stuck.setblocking(True)
        t0 = time.monotonic()
        a.emit({"ev": "stopped", "by": "owner"})
        self.assertLess(time.monotonic() - t0, 0.5)
        self.assertEqual(a.subs, [good])
        self.assertIn(b'"stopped"', good_peer.recv(200))
        for x in (good, good_peer, stuck, stuck_peer):
            x.close()

    def test_touch_name_is_one_idled_and_boostd_know(self):
        # board #144: the agent's finger must count as a touch for the refresh governor (idled) and the touch boost
        # (phone-boostd), or agent runs stay at 60 Hz with no boost
        here = os.path.dirname(os.path.abspath(__file__))
        idled = open(os.path.join(here, "..", "idled.py")).read()
        names = re.search(r"^TOUCH_NAMES = \(([^)]*)\)", idled, re.M).group(1)
        self.assertTrue(any(n.strip().strip('"') in agentd.TOUCH_NAME for n in names.split(",") if n.strip()), names)
        boostd = os.path.join(here, "..", "..", "..", "rootfs", "overlay", "usr", "local", "bin", "phone-boostd")
        if os.path.exists(boostd):
            exact = re.search(r"^NAMES = \(([^)]*)\)", open(boostd).read(), re.M).group(1)
            self.assertIn('"%s"' % agentd.TOUCH_NAME, exact)

    def test_veil_hides_the_overlay_for_the_screenshot(self):
        class Rec(agentd.NullOverlay):
            def __init__(self):
                self.calls = []
            def veil(self, on):
                self.calls.append(on)
        a = agent()
        a.overlay = Rec()
        self.assertEqual(agentd.handle(a, {"op": "veil", "on": True}), {"ok": True})
        self.assertEqual(agentd.handle(a, {"op": "veil", "on": False}), {"ok": True})
        self.assertEqual(a.overlay.calls, [True, False])
        self.assertEqual(a.actions, 0)                # not an action: no step, no limit

    def test_cursor_and_sweeps_are_shown(self):
        # 11-07, owner: "i wanna see a cursor": the cursor from the start of a run, a sweep for each screen read,
        # a pulse per typed chunk. Reading is not an action and shows nothing without a run.
        class Rec(agentd.NullOverlay):
            def __init__(self):
                self.calls = []
            def __getattr__(self, name):
                return lambda *a, **k: self.calls.append((name,) + a)
            def in_pill(self, x, y):
                return False
        a = agent()
        a.overlay = Rec()
        self.assertEqual(agentd.handle(a, {"op": "scan"}), {"ok": True})     # accepted from older servers, draws nothing
        self.assertNotIn(("scan",), a.overlay.calls)
        a.begin("t")
        self.assertIn(("place",) + agentd.REST, a.overlay.calls)
        self.assertEqual(a.cursor, agentd.REST)
        n = a.actions
        agentd.handle(a, {"op": "scan"})
        self.assertNotIn(("scan",), a.overlay.calls)                      # no sweep in a run either (owner, 11-08)
        self.assertEqual(a.actions, n)                                    # not counted against the run's limit
        agentd.handle(a, {"op": "tap", "x": 300, "y": 900})
        import subprocess as sp
        real = sp.run
        sp.run = lambda *x, **k: type("P", (), {"returncode": 0, "stderr": ""})()
        try:
            agentd.handle(a, {"op": "type", "text": "x" * 50, "mode": "keys"})   # three chunks of 24
            calls = []
            sp.run = lambda *x, **k: (calls.append(x[0]), type("P", (), {"returncode": 0, "stderr": "", "stdout": b"owner"})())[1]
            agentd.handle(a, {"op": "type", "text": "caf\u00e9 \U0001F44D"})       # paste, the default: one pulse
        finally:
            sp.run = real
        self.assertEqual(sum(1 for c in a.overlay.calls if c[0] == "key_pulse"), 4)
        self.assertIn(["wl-copy", "--sensitive", "--", "caf\u00e9 \U0001F44D"], calls)   # #1438
        self.assertIn(["wtype", "-M", "ctrl", "-k", "v", "-m", "ctrl"], calls)
        a.pause("The owner pressed Pause")
        n = len(a.overlay.calls)
        agentd.handle(a, {"op": "scan"})
        self.assertNotIn(("scan",), a.overlay.calls[n:])                  # paused: no sweep

    def test_along(self):
        self.assertEqual(agentd.along([(0, 0), (100, 0)], 1.0), (100, 0))
        self.assertEqual(agentd.along([(0, 0), (100, 0), (100, 100)], 0.75), (100, 50))


    # ---- the resident accessibility helper (board #140 item 8)
    def _helper(self, idle=30, timeout=1.0):
        here = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")
        code = ("import os, sys, time; sys.path.insert(0, %r); import agentd\n"
                "n = [0]\n"
                "def dump(pid):\n"
                "    n[0] += 1\n"
                "    if pid == 2: time.sleep(60)\n"
                "    if pid == 3: os._exit(1)\n"
                "    if pid == 4: print('noise on stdout')\n"
                "    return {'ok': True, 'items': [{'text': 'read %%d by %%d' %% (n[0], os.getpid())}]}\n"
                "sys.exit(agentd.a11y_serve(idle=%r, dump=dump))\n") % (here, idle)
        h = agentd.A11yHelper(cmd=[sys.executable, "-c", code], timeout=timeout)
        self.addCleanup(h.close)
        return h

    def test_a11y_helper_stays_for_the_next_read(self):
        h = self._helper(timeout=5.0)
        a, b = h.read(1), h.read(1)
        self.assertTrue(a["ok"] and b["ok"])
        self.assertNotIn("id", a)
        pa, pb = a["items"][0]["text"].split(" by "), b["items"][0]["text"].split(" by ")
        self.assertEqual((pa[0], pb[0]), ("read 1", "read 2"))
        self.assertEqual(pa[1], pb[1])                       # the same process answered both
        self.assertEqual((h.starts, h.kills), (1, 0))
        self.assertTrue(h.read(4)["ok"])                     # a library's print never lands in the answers
        self.assertEqual(h.read("x"), {"ok": False, "error": "bad pid"})

    def test_a11y_helper_is_killed_on_a_hang_and_the_next_read_works(self):
        h = self._helper(timeout=5.0)
        h.read(1)
        h.timeout = 0.6
        stuck = h.proc
        t0 = time.monotonic()
        r = h.read(2)
        self.assertFalse(r["ok"])
        self.assertIn("did not answer", r["error"])
        self.assertLess(time.monotonic() - t0, 3.0)
        self.assertIsNotNone(stuck.poll())                   # killed and reaped
        self.assertEqual(h.kills, 1)
        h.timeout = 5.0
        r = h.read(1)
        self.assertTrue(r["ok"])
        self.assertTrue(r["items"][0]["text"].startswith("read 1 by"))   # a new helper
        self.assertEqual(h.starts, 2)

    def test_a11y_helper_that_died_or_left_is_started_again(self):
        h = self._helper(idle=0.4, timeout=5.0)
        self.assertTrue(h.read(1)["ok"])
        first = h.proc
        time.sleep(1.0)                                      # past its idle time: it left by itself
        self.assertEqual(first.poll(), 0)
        self.assertTrue(h.read(1)["ok"])
        self.assertEqual(h.starts, 2)
        r = h.read(3)                                        # dies on every try: an error, not a loop
        self.assertFalse(r["ok"])
        self.assertEqual(h.starts, 3)                        # the live one died, one more try died too
        self.assertTrue(h.read(1)["ok"])

    def test_a11y_helper_that_cannot_start(self):
        h = agentd.A11yHelper(cmd=["/nonexistent/helper"], timeout=1.0)
        self.assertFalse(h.read(1)["ok"])

    def test_no_tick_while_idle(self):
        # board: agentd idles at 0 (no 1 s timer without a run, a pause or the virtual device)
        a = agent()
        starts = []
        a.tick_start = lambda: starts.append(1)
        a.finger.ui = None
        a.want_tick()
        a.want_tick()
        self.assertEqual(starts, [1])                   # one timer at a time
        self.assertFalse(a.tick())                      # idle: the timer removes itself
        self.assertFalse(a.ticking)
        self.assertTrue(a.begin("t")["ok"])
        self.assertEqual(starts, [1, 1])                # a run starts it again
        self.assertTrue(a.tick())
        a.end()
        self.assertEqual(starts, [1, 1])                # still running: no second timer
        a.finger.ui = True
        self.assertTrue(a.tick())                       # the virtual device is still held: keep ticking
        a.finger.ui = None
        self.assertFalse(a.tick())

    def test_failed_paste_gives_the_clipboard_back_and_ends_the_bubble(self):
        # bugaudit High 11 / Low: a wtype error left _clip_pending set (a later paste restored a stale clipboard) and
        # the typing bubble up for the rest of the run
        a = agent()
        calls, typed = [], []
        a.overlay.typing = lambda t: typed.append(t)

        class R:
            def __init__(self, rc, out=b""):
                self.returncode, self.stdout, self.stderr = rc, out, "no"
        def run(cmd, **kw):
            calls.append(cmd[0])
            return R(1) if cmd[0] == "wtype" else R(0, b"owner")
        real = agentd.subprocess.run
        agentd.subprocess.run = run
        try:
            res = a.op_type({"text": "hi"})
            self.assertEqual(res.get("code"), "bad")
            self.assertIsNone(typed[-1])
            for _ in range(50):
                if not getattr(a, "_clip_pending", True):
                    break
                time.sleep(0.02)
            self.assertFalse(a._clip_pending)
            typed.clear()
            self.assertEqual(a.op_type({"text": "hi", "mode": "keys"}).get("code"), "bad")
            self.assertIsNone(typed[-1])
        finally:
            agentd.subprocess.run = real

    def test_game_window_starts_tucked(self):
        # #39 P1: full-screen games start tucked at the right edge; normal apps do not
        self.assertTrue(agentd.is_game_window({"class": "gamescope", "title": "Celeste"}))
        self.assertTrue(agentd.is_game_window({"class": "steam_app_1145360", "title": "Hades"}))
        self.assertTrue(agentd.is_game_window({"class": "steam", "title": "Steam Big Picture Mode"}))
        self.assertTrue(agentd.is_game_window({"class": "retroarch", "fullscreen": 1}))
        self.assertFalse(agentd.is_game_window({"class": "retroarch", "fullscreen": 0}))
        self.assertFalse(agentd.is_game_window({"class": "chromium", "fullscreen": 1}))
        self.assertFalse(agentd.is_game_window({}))
        place = agentd.initial_pill_place({"class": "gamescope"}, {}, hl=1000.0)
        self.assertEqual(place[:2], ("dock", "right"))
        self.assertGreaterEqual(place[2], 120.0)
        self.assertLessEqual(place[2], 478.0)

    def test_remember_place_off_by_default(self):
        # #39 Decision 4: "Remember where I put it" is off by default
        self.assertFalse(agentd.remember_enabled({}))
        self.assertFalse(agentd.remember_enabled({"pillRemember": False}))
        self.assertTrue(agentd.remember_enabled({"pillRemember": True}))
        saved = {"pillPlace": ["free", 20, 260]}
        self.assertIsNone(agentd.load_saved_place(saved, wl=450, hl=1000))
        self.assertIsNone(agentd.initial_pill_place({"class": "chromium"}, saved, hl=1000, wl=450))
        enabled = {"pillRemember": True, "pillPlace": ["free", 20, 260]}
        self.assertEqual(agentd.load_saved_place(enabled, wl=450, hl=1000), ("free", 20.0, 260.0))
        docked = {"pillRemember": True, "pillPlace": ["dock", "left", 9999]}
        d = agentd.load_saved_place(docked, wl=450, hl=1000)
        self.assertEqual(d[:2], ("dock", "left"))
        self.assertLessEqual(d[2], 1000 * 0.55 - 72)
        self.assertIsNone(agentd.load_saved_place({"pillRemember": True, "pillPlace": ["dock", "top", 100]}))
        # game window still starts tucked even when remember is on with a free position
        gp = agentd.initial_pill_place({"class": "steam_app_730"}, enabled, hl=1000, wl=450)
        self.assertEqual(gp[:2], ("dock", "right"))

    def test_quick_menu_items(self):
        # #39 P1: long-press quick menu adapts to docked/screen/paused/remember state
        run = {"id": "r1", "state": "acting", "screen": True}
        items = dict(agentd.quick_menu_items(run, None, remember=False, agent_active=True, paused=False))
        self.assertIn("dock", items)
        self.assertIn("hide", items)
        self.assertIn("pause", items)
        self.assertIn("stop", items)
        self.assertEqual(items["remember"], "Remember where I put it")
        items2 = dict(agentd.quick_menu_items(run, ("dock", "right", 180), remember=True, agent_active=True, paused=True))
        self.assertIn("undock", items2)
        self.assertIn("resume", items2)
        self.assertEqual(items2["remember"], "Don't remember position")

    def test_label_debouncer_400ms(self):
        # #39 P1: 400 ms step-label debounce skips transient intermediate steps; needs/paused/terminal land at once
        d = agentd.LabelDebouncer(400)
        self.assertEqual(d.push("Reading the screen", "acting", 1000), ("Reading the screen", 0))
        # two rapid steps within 400 ms: neither lands immediately, only latest is queued
        self.assertEqual(d.push("Tapping Search", "acting", 1120), (None, 280))
        self.assertEqual(d.push("Typing query", "acting", 1250), (None, 150))
        self.assertEqual(d.flush(1350), (None, 50))
        self.assertEqual(d.flush(1400), ("Typing query", 0))
        # urgent / terminal states bypass debounce immediately
        self.assertEqual(d.push("Which Sam?", "needs", 1450), ("Which Sam?", 0))
        self.assertEqual(d.push("Paused", "paused", 1460), ("Paused", 0))
        self.assertEqual(d.push("Done", "done", 1470), ("Done", 0))
        # reduce motion check
        self.assertFalse(agentd.reduce_motion_enabled({}))
        self.assertTrue(agentd.reduce_motion_enabled({"accessibility": {"reduceMotion": True}}))
        self.assertTrue(agentd.reduce_motion_enabled({"effects": {"reduceMotion": True}}))


if __name__ == "__main__":
    unittest.main(verbosity=1)
