#!/usr/bin/env python3
# phone-autobright's brightnessctl fallback (#80): when logind's SetBrightness fails, the fallback runs on the main
# loop, so it must be bounded and must not raise (a stuck or missing brightnessctl froze or ended the daemon).
#   python3 shell/test/autobright_test.py
import importlib.util, os, subprocess, sys, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))
sys.dont_write_bytecode = True
spec = importlib.util.spec_from_file_location("autobright", os.path.join(HERE, "..", "autobright.py"))
ab = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ab)


class FailingBus:
    def call_sync(self, *a):
        raise ab.GLib.Error("logind refused")


def daemon():
    d = ab.AutoBright.__new__(ab.AutoBright)      # no D-Bus, no sensors
    d.bus = FailingBus()
    d.bl_dir = "/sys/class/backlight/panel0-backlight"
    return d


class Fallback(unittest.TestCase):
    def setUp(self):
        self.real = subprocess.run
        self.addCleanup(setattr, subprocess, "run", self.real)

    def test_brightnessctl_has_a_timeout(self):
        seen = {}
        def fake(argv, **kw):
            seen.update(kw, argv=argv)
        subprocess.run = fake
        daemon().set_raw(1200)
        self.assertEqual(seen["argv"][-1], "1200")
        self.assertTrue(0 < seen.get("timeout", 0) <= 5, seen)

    def test_hung_brightnessctl_does_not_raise(self):
        def fake(argv, **kw):
            raise subprocess.TimeoutExpired(argv, kw.get("timeout"))
        subprocess.run = fake
        daemon().set_raw(10)          # raised TimeoutExpired out of the main loop's callback before

    def test_missing_brightnessctl_does_not_raise(self):
        def fake(argv, **kw):
            raise FileNotFoundError("brightnessctl")
        subprocess.run = fake
        daemon().set_raw(10)


if __name__ == "__main__":
    unittest.main()
