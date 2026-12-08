#!/usr/bin/python3
"""Policy tests for shell/refreshgov.py (no GLib, no panel): python3 shell/test/refreshgov_test.py"""
import errno
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import refreshgov as R  # noqa: E402


class FakePanel:
    def __init__(self, cur=120, top=120):
        self.cur, self.top, self.writes, self.err, self.present = cur, top, [], 0, True
        self.raise_writes = []

    def set_raise(self, on):
        self.raise_writes.append(on)
        return True

    def read(self):
        return (self.cur, self.top) if self.present else None

    def write(self, hz):
        if self.err:
            return self.err
        if hz > self.top:
            return errno.EINVAL
        self.writes.append(hz)
        self.cur = hz
        return 0


class Env:
    """Fake clock and one-shot timers: run(t) advances time and fires what is due, in order."""

    def __init__(self):
        self.t, self.timers, self.n = 100.0, {}, 0
        self.settings = {}

    def now(self):
        return self.t

    def add(self, ms, cb):
        self.n += 1
        self.timers[self.n] = (self.t + ms / 1000.0, cb)
        return self.n

    def remove(self, i):
        self.timers.pop(i, None)

    def cfg(self, k, d):
        return self.settings.get(k, d)

    def run(self, secs):
        end = self.t + secs
        while True:
            due = sorted((at, i) for i, (at, _) in self.timers.items() if at <= end)
            if not due:
                break
            at, i = due[0]
            self.t = max(self.t, at)
            cb = self.timers.pop(i)[1]
            cb()
        self.t = end


def make(cur=120, top=120):
    env, panel = Env(), FakePanel(cur, top)
    env.gear = 0
    g = R.Governor(panel, env.cfg, env.add, env.remove, env.now, gear=lambda: env.gear)
    return env, panel, g


class Policy(unittest.TestCase):
    def test_screen_on_drops_after_hold(self):
        env, p, g = make()
        g.screen("on")
        self.assertEqual(len(env.timers), 1)
        env.run(1.9)
        self.assertEqual(p.cur, 120)
        env.run(0.3)
        self.assertEqual(p.cur, 60)
        self.assertEqual(env.timers, {})      # nothing left running while still

    def test_touch_raises_at_once_and_holds(self):
        env, p, g = make(cur=60)
        g.screen("on")
        p.cur = 60
        g.cur = None
        g.touch()
        self.assertEqual(p.writes, [120])
        for _ in range(200):                   # a drag: 200 events over 2 s
            env.run(0.01)
            g.touch()
        self.assertEqual(p.writes, [120])      # no write per event
        self.assertEqual(len(env.timers), 1)   # one timer, not one per event
        env.run(1.9)
        self.assertEqual(p.cur, 120)
        env.run(0.3)
        self.assertEqual(p.cur, 60)
        self.assertEqual(p.writes, [120, 60])

    def test_touch_during_hold_rearms_for_the_rest(self):
        env, p, g = make()
        g.screen("on")
        env.run(1.0)
        g.touch()
        env.run(1.5)                           # 2.5 s after screen on, 1.5 after the touch
        self.assertEqual(p.cur, 120)
        env.run(0.6)
        self.assertEqual(p.cur, 60)

    def test_busy_hint_outlasts_the_hold(self):
        env, p, g = make()
        g.screen("on")
        g.touch()
        env.run(0.5)
        g.busy(4.0)                            # a 4 s motion starts half a second after the touch
        env.run(3.9)
        self.assertEqual(p.cur, 120)           # past the 2 s hold, still high
        env.run(0.2)
        self.assertEqual(p.cur, 60)
        self.assertEqual(env.timers, {})

    def test_busy_hint_raises_from_60_and_is_capped(self):
        env, p, g = make()
        g.screen("on")
        env.run(2.5)
        self.assertEqual(p.cur, 60)
        g.busy(100)                            # capped at BUSY_MAX
        self.assertEqual(p.cur, 120)
        env.run(R.BUSY_MAX - 0.1)
        self.assertEqual(p.cur, 120)
        env.run(0.2)
        self.assertEqual(p.cur, 60)

    def test_soon_hint_raises_and_only_extends(self):
        env, p, g = make()
        g.screen("on")
        env.run(2.5)
        self.assertEqual(p.cur, 60)
        g.soon(0.6)                            # the server sends a banner: up before the page's first frame
        self.assertEqual(p.cur, 120)
        env.run(0.5)
        g.busy(4.0)                            # a live wallpaper moment runs on
        g.soon(0.6)                            # a banner meanwhile must not cut it short
        env.run(3.9)
        self.assertEqual(p.cur, 120)
        env.run(0.2)
        self.assertEqual(p.cur, 60)
        self.assertEqual(env.timers, {})
        g.soon(0)                              # nothing, not an end
        g.soon("x")
        self.assertEqual(p.cur, 60)

    def test_soon_hint_drops_after_it_ends(self):
        env, p, g = make()
        g.screen("on")
        env.run(2.5)
        g.soon(0.6)
        env.run(0.55)
        self.assertEqual(p.cur, 120)
        env.run(0.1)
        self.assertEqual(p.cur, 60)
        g.screen("off")
        g.soon(0.6)                            # screen off: nothing
        self.assertEqual(p.writes, [60, 120, 60])

    def test_busy_hint_ignored_when_off_or_disabled(self):
        env, p, g = make()
        g.screen("off")
        g.busy(3)
        self.assertEqual(p.writes, [])
        env.settings["adaptiveRefresh"] = False
        g.screen("on")
        g.busy(3)
        self.assertEqual(env.timers, {})

    def test_screen_off_and_aod_stop_everything(self):
        for st in ("off", "aod"):
            env, p, g = make()
            g.screen("on")
            g.screen(st)
            self.assertEqual(env.timers, {})
            g.touch()                          # tap to wake while dark
            self.assertEqual(env.timers, {})
            self.assertEqual(p.writes, [])

    def test_mode_ceiling(self):
        env, p, g = make(cur=60, top=60)       # Battery saver: DRM mode 60
        g.screen("on")
        g.touch()
        env.run(3)
        self.assertEqual(p.writes, [])
        env, p, g = make(cur=90, top=90)       # owner picked 90
        g.screen("on")
        env.run(3)
        self.assertEqual(p.cur, 60)
        g.touch()
        self.assertEqual(p.cur, 90)

    def test_modeset_resets_panel_behind_our_back(self):
        env, p, g = make()
        g.screen("on")
        env.run(3)
        self.assertEqual(p.cur, 60)
        p.cur = 120                            # rotation modeset: prepare() ran again
        env.run(5)
        g.touch()                              # new burst: look at the panel, it is at 120 already
        self.assertEqual(p.writes, [60])
        env.run(3)
        self.assertEqual(p.cur, 60)            # and the drop still happens

    def test_ceiling_lowered_by_modeset_while_high(self):
        env, p, g = make()
        g.screen("on")
        g.touch()
        p.cur, p.top = 60, 60                  # saver switched the mode
        g.touch()
        env.run(0.6)
        g.touch()
        self.assertEqual(p.cur, 60)
        self.assertEqual(p.writes, [])

    def test_disabled_keeps_mode_rate_and_reenable_drops(self):
        env, p, g = make()
        env.settings["adaptiveRefresh"] = False
        g.screen("on")
        g.touch()
        env.run(5)
        self.assertEqual(p.writes, [])
        env.settings["adaptiveRefresh"] = True
        g.settings_changed()
        env.run(3)
        self.assertEqual(p.cur, 60)
        env.settings["adaptiveRefresh"] = False
        g.settings_changed()
        self.assertEqual(p.cur, 120)           # off means the mode's rate

    def test_app_cap(self):
        env, p, g = make(cur=60)
        g.screen("on")
        g.cur = None
        g.focus("steam_app_620")
        g.touch()
        self.assertEqual(p.cur, 60)            # game: 60 even while touching
        g.focus("phone.shell")
        self.assertEqual(p.cur, 60)            # raised by the next touch, not by focus
        g.touch()
        self.assertEqual(p.cur, 120)
        g.focus("gamescope")                   # cap arrives while high: lowered at once
        self.assertEqual(p.cur, 60)

    def test_cap_setting_overrides(self):
        env, p, g = make()
        env.settings["refreshCaps"] = {"steam_app_": 90, "mpv": 60}
        g.screen("on")
        g.focus("steam_app_1")
        self.assertEqual(p.cur, 90)
        g.focus("MPV")
        self.assertEqual(p.cur, 60)
        g.focus("firefox")
        g.touch()
        self.assertEqual(p.cur, 120)

    def test_game_pacing_holds_the_rate_the_cap_needs(self):
        env, p, g = make()
        env.pin = None
        g.pin_rate = lambda: env.pin
        g.screen("on")
        env.run(2.5)
        self.assertEqual(p.cur, 60)
        env.pin = 120                          # phone-steam-run: 40 fps needs 120 Hz
        g.focus("gamescope")
        self.assertEqual(p.cur, 120)           # at once, no touch needed (touches are grabbed in a game)
        env.run(10)
        self.assertEqual(p.cur, 120)           # the hold does not drop it
        self.assertEqual(env.timers, {})
        env.gear = 10                          # thermal ceiling wins at the next look
        g.touch()
        env.run(2.5)
        self.assertEqual(p.cur, 60)
        env.gear = 0
        env.pin = None                         # game ended: Steam focused, back to the rest rate after a touch
        g.focus("steam")
        g.touch()
        self.assertEqual(p.cur, 120)
        env.run(2.5)
        self.assertEqual(p.cur, 60)

    def test_game_quits_without_a_touch_drops_after_the_hold(self):
        env, p, g = make()
        env.pin = 120
        g.pin_rate = lambda: env.pin
        g.screen("on")
        g.focus("gamescope")
        env.run(10)
        self.assertEqual(p.cur, 120)
        env.pin = None                         # the game exits by itself (controller, crash): no touch at all
        g.focus("steam")
        env.run(2.5)
        self.assertEqual(p.cur, 60)

    def test_game_pacing_60_keeps_60(self):
        env, p, g = make()
        g.pin_rate = lambda: 60
        g.screen("on")
        g.focus("gamescope")
        g.touch()
        self.assertEqual(p.cur, 60)
        g.focus("firefox")                     # pin only applies to game classes
        self.assertIsNone(g.pin)

    def test_kernel_without_the_file(self):
        env, p, g = make()
        p.present = False
        g.screen("on")
        self.assertEqual(env.timers, {})
        g.touch()
        self.assertEqual(env.timers, {})

    def test_write_errors_do_not_stick(self):
        env, p, g = make(cur=60)
        g.screen("on")
        p.err = errno.ENODEV
        g.cur = None
        g.touch()
        self.assertIsNone(g.cur)
        p.err = 0
        env.run(0.6)
        g.touch()
        self.assertEqual(p.cur, 120)

    def test_thermal_ceiling(self):
        env, p, g = make(cur=60)
        g.screen("on")
        env.run(2.2)
        env.gear = 10                          # thermald: gear 10, stock limits the rate from here
        env.run(1.0)
        g.touch()
        self.assertEqual(p.cur, 60)            # touch does not raise while hot
        env.run(2.2)
        env.gear = 9
        env.run(1.0)
        g.touch()                              # next burst looks again
        self.assertEqual(p.cur, 120)

    def test_hold_setting(self):
        env, p, g = make()
        env.settings["refreshHold"] = 5
        g.screen("on")
        env.run(4.5)
        self.assertEqual(p.cur, 120)
        env.run(0.6)
        self.assertEqual(p.cur, 60)


class FocusParse(unittest.TestCase):
    def test_lines(self):
        env, p, g = make()
        f = R.Focus(g, lambda fd, cb: 1)

        class S:
            chunks = [b"workspace>>1\nactivewindow>>steam_app_9,Half-Li", b"fe\nactivewindowv2>>0x1\nactivewindow>>,\n"]

            def recv(self, n):
                return self.chunks.pop(0)

        f.sock = S()
        seen = []
        g.focus = seen.append
        f.on_data()
        f.on_data()
        self.assertEqual(seen, ["steam_app_9", ""])


class TouchRaise(unittest.TestCase):
    def test_on_with_screen_off_when_dark(self):
        env, p, g = make()
        g.screen("on")
        self.assertEqual(p.raise_writes, [True])
        g.touch(); env.run(0.1); g.touch()
        self.assertEqual(p.raise_writes, [True])      # written once, not per touch or sync
        g.screen("off")
        self.assertEqual(p.raise_writes, [True, False])

    def test_off_for_a_game_cap_and_back(self):
        env, p, g = make()
        g.screen("on")
        g.focus("steam_app_123")
        self.assertEqual(p.raise_writes, [True, False])
        g.focus("org.chromium.Chromium")
        self.assertEqual(p.raise_writes, [True, False, True])

    def test_off_when_hot(self):
        env, p, g = make()
        g.screen("on")
        env.gear = R.THERMAL_GEAR_CAP
        env.run(3.0)                                  # past the hold: the drop's sync sees the gear
        g.touch()
        self.assertEqual(p.raise_writes[-1], False)

    def test_off_when_adaptive_refresh_is_off(self):
        env, p, g = make()
        g.screen("on")
        env.settings["adaptiveRefresh"] = False
        g.settings_changed()
        self.assertEqual(p.raise_writes, [True, False])

    def test_panel_without_touch_raise(self):
        env, p, g = make()
        p.set_raise = lambda on: False                # an older kernel: nothing recorded, retried later
        g.screen("on")
        self.assertIsNone(g.raised)


if __name__ == "__main__":
    unittest.main()
