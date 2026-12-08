#!/usr/bin/env python3
# phone-hapticd's strength (#67): the intensity -> drive voltage and FIFO level mapping stays inside the driver's caps
# and is stronger than before at every setting, the key tick plays at full scale, and every pattern the server lets
# through (shell/haptics.mjs PATTERNS) is one hapticd knows.   python3 shell/test/hapticd_test.py
import importlib.util, os, re, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("hapticd", os.path.join(HERE, "..", "hapticd.py"))
hd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(hd)


class Strength(unittest.TestCase):
    def test_caps(self):
        for i in range(0, 101):
            self.assertLessEqual(hd.vmax_for(i), 3600)        # the driver's max_vmax_mv
            self.assertLessEqual(hd.level_for(i), 1.0)        # FIFO full scale = the stock fifo_vmax_mv
        self.assertEqual(hd.vmax_for(100), 3600)
        self.assertEqual(hd.level_for(100), 1.0)
        self.assertEqual(hd.vmax_for(250), 3600)              # bad values clamp
        self.assertEqual(hd.level_for(-5), hd.level_for(0))

    def test_stronger_than_before_at_every_setting(self):
        for i in range(0, 101):
            self.assertGreaterEqual(hd.vmax_for(i), 1000 + 26 * i)
            self.assertGreaterEqual(hd.level_for(i), 0.25 + 0.75 * i / 100)

    def test_slider_still_goes_soft_to_strong(self):
        self.assertLess(hd.level_for(0), hd.level_for(50))
        self.assertLess(hd.level_for(50), hd.level_for(100))
        self.assertLess(hd.vmax_for(0), hd.vmax_for(100))

    def test_key_tick_full_scale(self):
        # the tick is a full-peak stock effect (1, not the half-peak 7); pop and texture keep 7 and stay soft
        self.assertEqual(hd.FIFO_EFFECTS["tick"], 1)
        self.assertEqual(hd.FIFO_EFFECTS["pop"], 7)
        self.assertNotIn("tick", hd.FIFO_GAIN)
        self.assertLess(hd.FIFO_GAIN["pop"], 1)

    def test_success_is_distinct(self):
        prims = lambda p: [s for s in hd.PATTERNS[p] if isinstance(s, str)]
        for other in ("tap", "click", "warning", "error", "double-click"):
            self.assertNotEqual(prims("success"), prims(other))
        self.assertIn("thud", prims("success"))


class Parity(unittest.TestCase):
    def test_server_patterns_known(self):
        src = open(os.path.join(HERE, "..", "haptics.mjs")).read()
        names = re.findall(r'"([a-z-]+)"', re.search(r"const PATTERNS = new Set\(\[(.*?)\]\)", src).group(1))
        self.assertTrue(names)
        for n in names:
            self.assertIn(n, hd.PATTERNS, n)
        for steps in hd.PATTERNS.values():
            for s in steps:
                self.assertTrue(isinstance(s, int) or s in hd.PRIMS, s)


if __name__ == "__main__":
    unittest.main()
