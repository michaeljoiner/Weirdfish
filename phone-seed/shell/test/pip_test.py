#!/usr/bin/env python3
# The floating video's grip (phone-shell.py PipGrip, #247 and #35): which corner a release snaps to, a throw off the
# edge, the close X's corner, and what counts as coming back to the app whose video floats. phone-shell.py needs GTK,
# so these are taken out of the source, as gesture_test does.   python3 shell/test/pip_test.py
import ast, os, unittest
SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "phone-shell.py")
tree = ast.parse(open(SRC).read())
FUNCS = ("pip_snap_target", "pip_off_edge", "pip_in_close", "pip_back_to_source", "pip_owner_class", "pip_lost_by_page",
         "pip_may_reenter")
keep = []
for n in tree.body:
    if isinstance(n, ast.Assign) and any(getattr(t, "id", "").startswith("PIP_") for t in n.targets):
        keep.append(n)
    if isinstance(n, ast.FunctionDef) and n.name in FUNCS:
        keep.append(n)
ns = {"os": os}
exec(compile(ast.Module(body=keep, type_ignores=[]), SRC, "exec"), ns)

# the phone at 2.4: 450 x 1005, a 225 x 127 window; PipGrip.corners_for with the status bar 30 and the nav bar 22
SW, SH, W, H = 450, 1005, 225, 127
CORNERS = (SW, SH, 12, SW - W - 12, 30 + 12, SH - 22 - H - 16)


class Snap(unittest.TestCase):
    def test_nearest_corner_when_let_go_still(self):
        self.assertEqual(ns["pip_snap_target"](20, 60, W, H, 0, 0, CORNERS), (12, 42))
        self.assertEqual(ns["pip_snap_target"](200, 60, W, H, 0, 0, CORNERS), (SW - W - 12, 42))
        self.assertEqual(ns["pip_snap_target"](20, 700, W, H, 0, 0, CORNERS), (12, SH - 22 - H - 16))
        self.assertEqual(ns["pip_snap_target"](200, 700, W, H, 0, 0, CORNERS), (SW - W - 12, SH - 22 - H - 16))

    def test_a_flick_carries_it_across(self):
        # let go left of centre, flung right at 1.5 px/ms: the right corner (iOS)
        self.assertEqual(ns["pip_snap_target"](60, 700, W, H, 1.5, 0, CORNERS)[0], SW - W - 12)
        # let go low, flung up hard: the top
        self.assertEqual(ns["pip_snap_target"](200, 600, W, H, 0, -2.5, CORNERS)[1], 42)


class Edge(unittest.TestCase):
    def test_a_third_past_the_edge_closes(self):
        self.assertTrue(ns["pip_off_edge"](-W * 0.4, W, SW, -200, 0.0))
        self.assertTrue(ns["pip_off_edge"](SW - W * 0.6, W, SW, 200, 0.0))
        self.assertFalse(ns["pip_off_edge"](-10, W, SW, -60, 0.0))

    def test_a_throw_toward_the_near_edge_closes_a_drag_back_does_not(self):
        self.assertTrue(ns["pip_off_edge"](40, W, SW, -120, -0.9))
        self.assertFalse(ns["pip_off_edge"](40, W, SW, -20, -0.9))      # too short to be a throw
        self.assertFalse(ns["pip_off_edge"](200, W, SW, -120, -0.9))    # thrown left from the right: a move


class Taps(unittest.TestCase):
    def test_close_x_corner(self):
        self.assertTrue(ns["pip_in_close"](5, 5))
        self.assertTrue(ns["pip_in_close"](43, 43))
        self.assertFalse(ns["pip_in_close"](44, 10))
        self.assertFalse(ns["pip_in_close"](120, 60))     # the rest of the video: back into its page

    def test_back_to_source(self):
        f = ns["pip_back_to_source"]
        self.assertTrue(f("home", "abc", "abc"))          # the switcher or a quick switch back to the app
        self.assertFalse(f("abc", "abc", "abc"))          # still on it (the page's own button)
        self.assertFalse(f("home", "def", "abc"))         # another app
        self.assertFalse(f("home", "abc", None))          # not known whose it is

    def test_owner_class(self):
        f = ns["pip_owner_class"]
        # Chromium's PiP window on the phone (#60): class "", same pid as the web app it came from
        yt = {"class": "chrome-m.youtube.com__-Default", "pid": 7, "address": "0xa"}
        pip = {"class": "", "pid": 7, "address": "0xb"}
        other = {"class": "kitty", "pid": 9, "address": "0xc"}
        self.assertEqual(f(pip, [other, yt, pip]), "chrome-m.youtube.com__-Default")
        self.assertEqual(f(pip, [other, pip]), "")                       # nothing of its own process
        self.assertEqual(f({"class": "mpv", "pid": 3, "address": "0xd"}, [yt]), "mpv")


class Again(unittest.TestCase):
    """#63: YouTube's autoplay closes Chromium's PiP at the next video while the sound goes on; it floats again."""
    YT = "chrome-m.youtube.com__-Default"

    def test_dropped_by_the_page_not_the_owner(self):
        f, owner = ns["pip_lost_by_page"], ns["PIP_OWNER_S"]
        self.assertTrue(f("abc", self.YT, 0.0, 100.0))               # no tap, X, throw or return: the page did it
        self.assertFalse(f("abc", self.YT, 99.5, 100.0))             # the owner's tap or X just before
        self.assertTrue(f("abc", self.YT, 100.0 - owner - 0.1, 100.0))
        self.assertFalse(f(None, self.YT, 0.0, 100.0))               # not known whose it was
        self.assertFalse(f("abc", "mpv", 0.0, 100.0))                # not a browser: no page to ask

    def test_floats_again_only_unlocked_off_screen_and_soon(self):
        f, win = ns["pip_may_reenter"], ns["PIP_REENTER_S"]
        lost = ("abc", 100.0)
        self.assertTrue(f(lost, 101.0, "home", False, False))
        self.assertFalse(f(lost, 101.0, "home", False, True))        # locked: at the unlock
        self.assertFalse(f(lost, 101.0, "home", True, False))        # floating already
        self.assertFalse(f(lost, 101.0, "abc", False, False))        # its app in front: the video is in its page
        self.assertFalse(f(lost, 100.0 + win + 1, "home", False, False))   # too late
        self.assertFalse(f(None, 101.0, "home", False, False))

    def test_tries_end_inside_the_window(self):
        self.assertLess(max(ns["PIP_REENTER_AT"]), ns["PIP_REENTER_S"])


if __name__ == "__main__":
    unittest.main()
