#!/usr/bin/env python3
# Back arm and recents slow-down (phone-shell.py, #187): BackEdge.arm_state (arm at BACK_ARM after a speed-scaled wait,
# retreat-to-cancel; ui/backhint.js backTracker is the same, test/backhint.test.mjs) and pause_speeds (the slow-down
# detector's two speeds). phone-shell.py needs GTK, so these are taken out of the source.   python3 shell/test/gesture_test.py
import ast, os, types, unittest
SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "phone-shell.py")
tree = ast.parse(open(SRC).read())
CONSTS = ("BACK_ARM", "BACK_ARM_MS_SLOW", "BACK_ARM_MS_FAST", "BACK_RETREAT", "BACK_REARM", "PAUSE_SLOW", "PAUSE_FAST",
          "PAUSE_DROP", "PAUSE_SHORT_MS")
keep, meth = [], {}
for n in tree.body:
    if isinstance(n, ast.Assign) and any(getattr(e, "id", "") in CONSTS for t in n.targets for e in getattr(t, "elts", [t])):
        keep.append(n)
    if isinstance(n, ast.ClassDef):
        for f in n.body:
            if isinstance(f, ast.FunctionDef) and f.name in ("arm_state", "pause_speeds"):
                keep.append(f)
ns = {}
exec(compile(ast.Module(body=keep, type_ignores=[]), SRC, "exec"), ns)


def edge():
    e = types.SimpleNamespace(t0=None, peak=0.0, trough=0.0, out=False)
    e.arm = lambda t, x, dy=0.0, v=0.3: ns["arm_state"](e, t, x, dy, v)
    return e


class Back(unittest.TestCase):
    def test_arms_after_wait(self):
        e = edge()
        self.assertFalse(e.arm(0, 0, v=0))
        self.assertFalse(e.arm(20, ns["BACK_ARM"] + 4, v=0))
        self.assertTrue(e.arm(ns["BACK_ARM_MS_SLOW"], ns["BACK_ARM"] + 6, v=0))

    def test_fast_finger_arms_early(self):
        e = edge()
        e.arm(0, 0, v=1.5)
        self.assertTrue(e.arm(12, 30, v=1.5))

    def test_retreat_cancels_and_rearm(self):
        e = edge()
        e.arm(0, 0)
        self.assertTrue(e.arm(150, 160))
        self.assertFalse(e.arm(250, 160 - ns["BACK_RETREAT"] - 1))
        self.assertTrue(e.out)
        self.assertTrue(e.arm(300, 160 - ns["BACK_RETREAT"] - 1 + ns["BACK_REARM"] + 1))

    def test_steep_never(self):
        e = edge()
        e.arm(0, 0)
        self.assertFalse(e.arm(200, 60, dy=200))


class Pause(unittest.TestCase):
    def speeds(self, pts):
        o = types.SimpleNamespace(samples=list(pts))
        return ns["pause_speeds"](o, pts[-1][0])

    def test_steady_drag_no_drop(self):
        pts = [(t, -0.25 * t) for t in range(0, 91, 8)]
        long_, now = self.speeds(pts)
        self.assertAlmostEqual(long_, now, places=2)
        self.assertFalse(now < ns["PAUSE_SLOW"] and now < long_ * ns["PAUSE_DROP"])

    def test_hard_stop_is_a_pause(self):
        pts = [(t, -0.8 * t) for t in range(0, 64, 8)] + [(t, -0.8 * 56 - 0.05 * (t - 56)) for t in range(64, 97, 8)]
        long_, now = self.speeds(pts)
        self.assertTrue(now < ns["PAUSE_SLOW"] and now < long_ * ns["PAUSE_DROP"], (long_, now))

    def test_fast_is_unpause(self):
        _, now = self.speeds([(t, -2.0 * t) for t in range(0, 41, 8)])
        self.assertGreater(now, ns["PAUSE_FAST"])


if __name__ == "__main__":
    unittest.main()
