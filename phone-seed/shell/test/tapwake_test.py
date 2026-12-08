#!/usr/bin/env python3
# Tap to wake (phone-shell.py, #93): the pocket guard (pocket_step: a hand over the under-display proximity sensor clears
# within POCKET_HOLD_S and the tap wakes; a pocket stays near and the tap is ignored) and the DoubleTap detector (repeated
# positions the kernel leaves out, slow taps). phone-shell.py needs GTK, so these are taken out of the source.   python3 shell/test/tapwake_test.py
import ast, os, unittest
SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "phone-shell.py")
tree = ast.parse(open(SRC).read())
CONSTS = ("POCKET_HOLD_S", "TAP_GAP", "TAP_MAX", "TAP_LONG", "TAP_DIST", "TAP_SLOP", "PANEL_W", "PANEL_H", "SENSOR_BOX", "EDGE_MARGIN", "STALE_FINGER_S")
keep = [n for n in tree.body if (isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in ("pocket_step", "DoubleTap", "on_sensor"))
        or (isinstance(n, ast.Assign) and any(getattr(e, "id", "") in CONSTS
                                              for t in n.targets for e in getattr(t, "elts", [t])))]
ns = {}
exec(compile(ast.Module(body=keep, type_ignores=[]), SRC, "exec"), ns)
step, HOLD = ns["pocket_step"], ns["POCKET_HOLD_S"]
DoubleTap = ns["DoubleTap"]
on_sensor = ns["on_sensor"]
C = {"slot": 47, "id": 57, "x": 53, "y": 54}
K = 8          # the S3910 reports 8640x19296, 8 units per panel px


def taps(*touches):
    """touches: (t_down, t_up, x, y[, x_end, y_end][, skip]) in panel px; skip leaves out the position events on
    landing, as the kernel does when a value repeats. Returns the result of each lift."""
    g = DoubleTap(1080 * K, 2412 * K, C)
    out = []
    for tc in touches:
        t0, t1, x, y = tc[:4]
        x1, y1 = (tc[4], tc[5]) if len(tc) > 5 else (x, y)
        skip = tc[-1] if isinstance(tc[-1], str) else ""
        g.feed(C["id"], 1, t0)
        if "x" not in skip:
            g.feed(C["x"], x * K, t0)
        if "y" not in skip:
            g.feed(C["y"], y * K, t0)
        if (x1, y1) != (x, y):
            g.feed(C["x"], x1 * K, t1)
            g.feed(C["y"], y1 * K, t1)
        out.append(g.feed(C["id"], -1, t1) or g.why)
    return out


def run(readings, t0=100.0, dt=0.1):
    """readings: proximity near per check, 0.1 s apart. Returns (verdict, seconds waited)."""
    since = 0.0
    for i, near in enumerate(readings):
        v, since = step(near, since, t0 + i * dt)
        if v != "wait":
            return v, round(i * dt, 2)
    return "wait", round((len(readings) - 1) * dt, 2)


class T(unittest.TestCase):
    def test_far_wakes_at_once(self):
        self.assertEqual(run([False]), ("wake", 0.0))

    def test_hand_over_the_sensor_clears_and_wakes(self):
        self.assertEqual(run([True, True, True, False]), ("wake", 0.3))

    def test_pocket_stays_near_and_is_ignored(self):
        v, waited = run([True] * 20)
        self.assertEqual(v, "ignore")
        self.assertGreaterEqual(waited, HOLD)
        self.assertLess(waited, HOLD + 0.15)

    def test_hold_is_short(self):
        self.assertLessEqual(HOLD, 1.0)

    # DoubleTap (#93)
    def test_tap_and_double(self):
        self.assertEqual(taps((0, 0.08, 500, 1200), (0.25, 0.32, 510, 1210)), ["tap", "double"])

    def test_same_x_as_the_last_touch_still_counts(self):
        # the kernel sends no x for a finger that lands at the slot's last x: that tap used to be dropped
        self.assertEqual(taps((0, 0.08, 500, 1200), (0.25, 0.32, 500, 1210, "x")), ["tap", "double"])

    def test_slow_tap_wakes_alone_but_is_no_half_of_a_double(self):
        self.assertEqual(taps((0, 0.5, 500, 1200), (0.6, 0.65, 500, 1200)), ["tap", "tap"])

    def test_long_press_and_moves_are_no_tap(self):
        self.assertEqual(taps((0, 0.9, 500, 1200)), ["long"])
        self.assertEqual(taps((0, 0.1, 500, 1200, 500, 1300)), ["moved"])

    def test_unknown_position_is_a_single_tap(self):
        # just after the device was opened the slot's last position is unknown
        self.assertEqual(taps((0, 0.08, 500, 1200, "xy"), (0.25, 0.32, 500, 1200, "xy")), ["tap", "tap"])

    def test_finger_on_the_sensor(self):
        self.assertTrue(on_sensor(540, 2182))           # the sensor's centre
        self.assertTrue(on_sensor(420, 2062))
        self.assertFalse(on_sensor(540, 1200))          # mid screen
        self.assertFalse(on_sensor(100, 2182))
        self.assertFalse(on_sensor(None, 2182))

    def test_stale_slot_does_not_poison_multi(self):
        g = DoubleTap(1080 * K, 2412 * K, C)
        # Slot 0 lands at t=0 and never lifts (missed lift across suspend)
        g.feed(C["slot"], 0, 0.0)
        g.feed(C["id"], 1, 0.0)
        g.feed(C["x"], 500 * K, 0.0)
        g.feed(C["y"], 1200 * K, 0.0)
        # 5 seconds later, user taps cleanly on slot 1 -> must still wake as "tap", not "multi"
        g.feed(C["slot"], 1, 5.0)
        g.feed(C["id"], 2, 5.0)
        g.feed(C["x"], 540 * K, 5.0)
        g.feed(C["y"], 1200 * K, 5.0)
        self.assertEqual(g.feed(C["id"], -1, 5.1), "tap")

    def test_edge_palm_does_not_block_tap(self):
        g = DoubleTap(1080 * K, 2412 * K, C)
        # Palm/finger resting on left bezel (x=20)
        g.feed(C["slot"], 0, 1.0)
        g.feed(C["id"], 1, 1.0)
        g.feed(C["x"], 20 * K, 1.0)
        g.feed(C["y"], 1400 * K, 1.0)
        # Thumb taps center on slot 1 -> must count as "tap", not "multi"
        g.feed(C["slot"], 1, 1.2)
        g.feed(C["id"], 2, 1.2)
        g.feed(C["x"], 540 * K, 1.2)
        g.feed(C["y"], 1200 * K, 1.2)
        self.assertEqual(g.feed(C["id"], -1, 1.3), "tap")

    def test_thumb_roll_within_slop_is_tap(self):
        # 60 px thumb roll during a tap should still register as a tap (TAP_SLOP = 75)
        self.assertEqual(taps((0, 0.1, 500, 1200, 500, 1260)), ["tap"])


if __name__ == "__main__":
    unittest.main(verbosity=1)
