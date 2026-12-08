"""The terminal row (#260): shown only for a terminal field, keys go out as real key presses."""
import os
import sys
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(R, "osk"), os.path.join(R, "tests")]

import keyboard as K               # noqa: E402
import wl                          # noqa: E402
from test_keyboard import setup, tap   # noqa: E402

NAMES = {n: 1 for n in "ctrl alt esc tab left right up down space".split()}
NAMES.update({c: 1 for c in "abcdefghijklmnopqrstuvwxyz"})


class FakeShortcuts:
    def __init__(self):
        self.sent = []

    def send(self, combo, count=1):
        self.sent.append(combo)
        return True


class TerminalRowTest(unittest.TestCase):
    def setUp(self):
        self._names = K.shortcuts_names
        K.shortcuts_names = lambda: NAMES
        self.f, self.s, self.kb, self.haps = setup()
        self.sc = self.kb.shortcuts = FakeShortcuts()
        self.plain_h = self.kb.height
        self.resized = []
        self.kb.on_resize = lambda: self.resized.append(self.kb.height)

    def tearDown(self):
        K.shortcuts_names = self._names

    def term(self):
        self.kb.activate(wl.PURPOSE_TERMINAL, 0)
        self.kb.typist.reset("")

    def test_row_only_in_a_terminal(self):
        self.assertNotIn("term", {k.action for row in self.kb.view.rows for k in row})
        self.term()
        self.assertEqual([k.value for k in self.kb.view.rows[0]][:4], ["esc", "tab", "ctrl", "alt"])
        self.assertGreater(self.kb.height, self.plain_h)
        self.assertEqual(self.resized, [self.kb.height])
        self.kb.activate(wl.PURPOSE_NORMAL, 0)
        self.assertEqual(self.kb.height, self.plain_h)
        self.assertNotIn("term", {k.action for row in self.kb.view.rows for k in row})

    def test_row_stays_on_symbol_pages(self):
        self.term()
        h = self.kb.height
        tap(self.kb, "symbols")
        self.assertEqual(self.kb.view.rows[0][0].value, "esc")
        self.assertEqual(self.kb.height, h)

    def test_esc_tab_arrows(self):
        self.term()
        for v in ("esc", "tab", "up", "left"):
            tap(self.kb, v)
        self.assertEqual(self.sc.sent, ["esc", "tab", "up", "left"])
        self.assertEqual(self.f.text, "")

    def test_ctrl_latch_then_letter(self):
        self.term()
        tap(self.kb, "ctrl")
        self.assertEqual(self.kb.term_mods, {"ctrl"})
        tap(self.kb, "c")
        self.assertEqual(self.sc.sent, ["ctrl+c"])
        self.assertEqual(self.kb.term_mods, set())
        self.assertEqual(self.f.text, "")
        tap(self.kb, "l")                      # latch used up: a plain letter types normally
        self.assertEqual(self.f.text, "l")

    def test_ctrl_alt_and_toggle_off(self):
        self.term()
        tap(self.kb, "ctrl")
        tap(self.kb, "ctrl")                   # second tap releases the latch
        self.assertEqual(self.kb.term_mods, set())
        tap(self.kb, "ctrl")
        tap(self.kb, "alt")
        tap(self.kb, "left")
        self.assertEqual(self.sc.sent, ["ctrl+alt+left"])

    def test_symbols_in_row_type(self):
        self.term()
        tap(self.kb, "|")
        tap(self.kb, "~")
        self.assertEqual(self.f.text, "|~")
        self.assertEqual(self.sc.sent, [])

    def test_no_uinput_falls_back_to_typing(self):
        K.shortcuts_names = lambda: {}
        self.term()
        tap(self.kb, "ctrl")
        tap(self.kb, "c")
        self.assertEqual(self.f.text, "c")
        self.assertEqual(self.kb.term_mods, set())


if __name__ == "__main__":
    unittest.main()
