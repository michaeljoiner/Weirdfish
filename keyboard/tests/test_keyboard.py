"""Touch handling through the controller, with a manual scheduler."""
import os
import sys
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(R, "osk"), os.path.join(R, "tests")]

import theme as T                 # noqa: E402
from engine import Engine         # noqa: E402
from keyboard import Keyboard     # noqa: E402
from swipegen import swipe        # noqa: E402
from test_typist import Field     # noqa: E402

ENGINE = Engine()


class Sched:
    def __init__(self):
        self.fns, self.n = {}, 0

    def add(self, ms, fn):
        self.n += 1
        self.fns[self.n] = fn
        return self.n

    def cancel(self, h):
        self.fns.pop(h, None)

    def fire(self):
        for h, fn in list(self.fns.items()):
            if self.fns.pop(h, None):
                fn()


def setup():
    f = Field()
    s = Sched()
    haps = []
    kb = Keyboard(450, T.Theme("graphite", dict(T.DEFAULT)), f, ENGINE, s, haps.append,
                  emoji_data=os.path.join(R, "data/emoji.txt"))
    kb.activate(0, 0)
    kb.typist.reset("")
    return f, s, kb, haps


def center(kb, value):
    for row in kb.view.rows:
        for k in row:
            if k.value == value or k.action == value:
                x, y, w, h = k.rect
                return x + w / 2, y + h / 2
    raise KeyError(value)


def tap(kb, value, seq=1):
    kb.down(seq, *center(kb, value))
    kb.up(seq)


class KeyboardTest(unittest.TestCase):
    def test_taps_and_haptics(self):
        f, s, kb, haps = setup()
        for ch in "hi":
            tap(kb, ch)
        tap(kb, "space")
        self.assertEqual(f.text, "Hi ")
        self.assertEqual(haps.count("tick"), 3)

    def test_haptic_on_key_down(self):
        f, s, kb, haps = setup()
        kb.down(1, *center(kb, "h"))
        self.assertEqual(haps, ["tick"])          # on the finger down, before the key commits on lift
        self.assertEqual(f.text, "")
        kb.up(1)
        self.assertEqual(haps, ["tick"])

    def test_rolling_taps(self):
        f, s, kb, _ = setup()
        kb.down(1, *center(kb, "o"))
        kb.down(2, *center(kb, "k"))     # second thumb before the first lifts
        kb.up(1)
        kb.up(2)
        self.assertEqual(f.text, "Ok")

    def test_long_press_accent(self):
        f, s, kb, _ = setup()
        tap(kb, "space")
        x, y = center(kb, "e")
        kb.down(1, x, y)
        s.fire()
        self.assertIsNotNone(kb.view.popup)
        kb.up(1)
        self.assertTrue(f.text.endswith("3"))       # top row: the digit is preselected

    def test_backspace_repeat(self):
        f, s, kb, _ = setup()
        for ch in "abcd":
            tap(kb, ch)
        kb.down(1, *center(kb, "bksp"))
        s.fire()
        s.fire()
        kb.up(1)
        self.assertEqual(f.text, "A")

    def test_glide(self):
        f, s, kb, _ = setup()
        pts = swipe("hello", kb.geo.letter_centers(kb.view.rows), kb.geo.unit, 0.1)
        kb.down(1, *pts[0])
        for p in pts[1:]:
            kb.move(1, *p)
        self.assertEqual(kb.view.trail[-1], pts[-1])
        kb.up(1)
        self.assertEqual(f.text, "Hello")
        self.assertEqual(kb.view.trail, [])

    def test_space_cursor(self):
        f, s, kb, _ = setup()
        keys = []
        f.key = keys.append
        x, y = center(kb, "space")
        kb.down(1, x, y)
        kb.move(1, x - 30, y)
        kb.move(1, x - 100, y)
        kb.up(1)
        self.assertTrue(keys and all(k == "Left" for k in keys))
        self.assertEqual(f.text, "")

    def test_numpad_from_symbols(self):
        f, s, kb, _ = setup()
        tap(kb, "symbols")
        tap(kb, "numpad")
        self.assertEqual(kb.view.layer, "numpad")
        tap(kb, "4")
        tap(kb, "2")
        tap(kb, "space")
        self.assertEqual(kb.view.layer, "numpad")
        tap(kb, "letters")
        self.assertEqual(kb.view.layer, "letters")
        self.assertTrue(f.text.startswith("42"))

    def test_symbols_then_space_returns(self):
        f, s, kb, _ = setup()
        tap(kb, "layer")
        self.assertEqual(kb.view.layer, "symbols")
        tap(kb, "1")
        tap(kb, "space")
        self.assertEqual(kb.view.layer, "letters")
        self.assertEqual(f.text, "1 ")

    def test_suggestion_tap(self):
        f, s, kb, _ = setup()
        for ch in "teh":
            tap(kb, ch)
        from render import strip_slots
        for i, (x, w, kind, p) in enumerate(strip_slots(kb.view)):
            if kind == "sugg" and p.kind == "best":
                kb.down(1, x + w / 2, 20)
                kb.up(1, x + w / 2, 20)
                break
        self.assertEqual(f.text, "The ")

    def test_emoji_page(self):
        f, s, kb, _ = setup()
        tap(kb, "emoji")
        self.assertEqual(kb.view.page, "emoji")
        from emoji import TOP_H
        cell = kb.geo.width / 8
        kb.down(1, cell / 2, TOP_H + 28 + cell / 2)
        kb.up(1)
        self.assertEqual(f.text, "😀")
        kb.down(1, 20, kb.geo.height - 20)     # ABC
        kb.up(1)
        self.assertEqual(kb.view.page, "keys")
        tap(kb, "emoji")
        kb.down(1, kb.geo.width / 2, 20)       # the search pill on top
        kb.up(1)
        self.assertEqual((kb.view.page, kb.view.search), ("keys", ""))

    def test_shift_double_tap_locks(self):
        f, s, kb, _ = setup()
        tap(kb, "space")
        kb.typist.shift = 0
        tap(kb, "shift")
        tap(kb, "shift")
        self.assertEqual(kb.typist.shift, 2)


if __name__ == "__main__":
    unittest.main()
