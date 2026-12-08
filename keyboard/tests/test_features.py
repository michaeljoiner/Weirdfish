"""2026-10-17 features: toolbar, panels, options, backspace slide, revert, emoji search."""
import os
import sys
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(R, "osk"), os.path.join(R, "tests")]

import prefs as Prefs                     # noqa: E402
from render import strip_slots, edit_cells, settings_cells, clip_rows  # noqa: E402
from test_keyboard import setup, tap, center  # noqa: E402


class FakeShortcuts:
    def __init__(self):
        self.sent = []

    def open(self):
        return True

    def send(self, combo, count=1):
        self.sent.append((combo, count))
        return True


class FakeKw:
    def for_word(self, w, n=1):
        return ["🍕"] if w == "pizza" else []

    def search(self, q, n=40):
        return ["❤️", "💔"] if q.startswith("hea") else []


def strip_tap(kb, kind):
    for x, w, k, _p in strip_slots(kb.view):
        if k == kind:
            kb.down(9, x + w / 2, 20)
            kb.up(9, x + w / 2, 20)
            return
    raise KeyError(kind)


class FeatureTest(unittest.TestCase):
    def test_toolbar_when_empty_and_suggestions_when_typing(self):
        f, s, kb, _ = setup()
        kb.typist.before = None
        kb.typist.update()
        kb.sync()
        kinds = [k for _x, _w, k, _p in strip_slots(kb.view)]
        self.assertEqual(kinds[:7], ["tools", "clips", "edit", "onehand", "search", "translate", "settings"])
        tap(kb, "h")
        kinds = [k for _x, _w, k, _p in strip_slots(kb.view)]
        self.assertIn("sugg", kinds)
        strip_tap(kb, "tools")
        self.assertTrue(kb.view.tools_open)
        tap(kb, "i")
        self.assertFalse(kb.view.tools_open)

    def test_number_row_height_one_handed(self):
        f, s, kb, _ = setup()
        h0 = kb.height
        saved = []
        kb.on_prefs = saved.append
        kb.set_prefs({"number_row": True})
        self.assertGreater(kb.height, h0)
        tap(kb, "1")
        self.assertTrue(f.text.endswith("1"))
        kb.set_prefs({"height": "xl", "number_row": False})
        self.assertGreater(kb.height, h0)
        kb.set_prefs({"one_handed": "left", "height": "m"})
        x, _y = center(kb, "p")
        self.assertLess(x, kb.geo.width * 0.82)
        tap(kb, "onehand")                      # the swap button: to the right
        self.assertEqual(kb.prefs["one_handed"], "right")
        self.assertTrue(saved and saved[-1]["one_handed"] == "right")

    def test_settings_panel_toggles(self):
        f, s, kb, _ = setup()
        kb.view.page = "settings"
        cell = next(c for c in settings_cells(kb.view) if c[4] == "toggle" and c[5] == "autocorrect")
        kb.down(1, cell[0] + 5, cell[1] + 5)
        kb.up(1)
        self.assertFalse(kb.prefs["autocorrect"])
        self.assertFalse(kb.typist.correct_on)

    def test_settings_panel_vibration_and_done(self):
        f, s, kb, _ = setup()
        kb.view.page = "settings"
        calls = []
        kb.on_vibrate = lambda: calls.append(1)
        cells = settings_cells(kb.view)
        vib = next(c for c in cells if c[4] == "toggle" and c[5] == "vibrate")
        self.assertTrue(vib[7])
        kb.down(1, vib[0] + 5, vib[1] + 5)
        kb.up(1)
        self.assertEqual(calls, [1])
        self.assertNotIn("vibrate", kb.prefs)          # settings.json's switch, not a prefs.json option
        kb.view.vibrate = False
        self.assertFalse(next(c for c in settings_cells(kb.view) if c[5] == "vibrate")[7])
        # no two cells overlap, and Done still closes the panel
        for i, a in enumerate(cells):
            for b in cells[i + 1:]:
                self.assertFalse(a[0] < b[0] + b[2] - 0.01 and b[0] < a[0] + a[2] - 0.01
                                 and a[1] < b[1] + b[3] - 0.01 and b[1] < a[1] + a[3] - 0.01, (a[4:7], b[4:7]))
        done = next(c for c in cells if c[4] == "done")
        kb.down(1, done[0] + 5, done[1] + 5)
        kb.up(1)
        self.assertEqual(kb.view.page, "keys")

    def test_backspace_slide_deletes_words(self):
        f, s, kb, _ = setup()
        for ch in "see you at":
            tap(kb, ch)
        tap(kb, "space")
        x, y = center(kb, "bksp")
        kb.down(1, x, y)                      # deletes the space at once
        kb.move(1, x - kb.geo.unit * 1.5, y)  # two words
        self.assertIn("you at", kb.view.del_label)
        kb.up(1)
        self.assertEqual(f.text, "See ")
        self.assertIsNone(kb.view.del_label)

    def test_backspace_slide_unknown_text_uses_ctrl_backspace(self):
        f, s, kb, _ = setup()
        sc = kb.shortcuts = FakeShortcuts()
        kb.typist.before = None
        x, y = center(kb, "bksp")
        kb.down(1, x, y)
        kb.move(1, x - kb.geo.unit * 0.7, y)
        kb.up(1)
        self.assertEqual(sc.sent, [("ctrl+backspace", 1)])

    def test_revert_autocorrect_from_strip(self):
        f, s, kb, _ = setup()
        for ch in "teh":
            tap(kb, ch)
        tap(kb, "space")
        self.assertEqual(f.text, "The ")
        first = kb.view.suggestions[0]
        self.assertEqual((first.kind, first.text), ("revert", "Teh"))
        kb.typist.pick(first)
        self.assertEqual(f.text, "Teh ")

    def test_emoji_suggestion_and_search(self):
        f, s, kb, _ = setup()
        kb.set_emoji_kw(FakeKw())
        for ch in "pizza":
            tap(kb, ch)
        em = kb.view.suggestions[-1]
        self.assertEqual((em.kind, em.text), ("emoji", "🍕"))
        kb.typist.pick(em)
        self.assertEqual(f.text, "Pizza 🍕 ")
        kb.start_search()
        for ch in "hea":
            tap(kb, ch)
        self.assertEqual(kb.view.search, "hea")
        self.assertEqual(f.text, "Pizza 🍕 ")          # letters went to the query
        strip_tap(kb, "result")
        self.assertEqual(f.text, "Pizza 🍕 ❤️")

    def test_edit_panel_keys(self):
        f, s, kb, _ = setup()
        sc = kb.shortcuts = FakeShortcuts()
        kb.view.page = "edit"
        cells = {c[4]: c for c in edit_cells(kb.view)}
        for name in ("select", "left", "selectall", "copy"):
            c = cells[name]
            kb.down(1, c[0] + 5, c[1] + 5)
            kb.up(1)
        self.assertEqual([x[0] for x in sc.sent], ["shift+left", "ctrl+a", "ctrl+c"])

    def test_pinned_clips_first(self):
        f, s, kb, _ = setup()
        kb.view.clips = ["b", "a"]
        kb.view.pinned = ["a"]
        rows = clip_rows(kb.view)
        self.assertEqual([(r[4], r[5]) for r in rows], [("a", True), ("b", False)])

    def test_prefs_roundtrip(self):
        import tempfile
        d = tempfile.mkdtemp()
        p = os.path.join(d, "prefs.json")
        Prefs.save({"number_row": True, "height": "l"}, p)
        got = Prefs.load({"glide": False}, p)
        self.assertTrue(got["number_row"])
        self.assertEqual(got["height"], "l")
        self.assertTrue(got["glide"])                  # prefs.json wins once written
        self.assertFalse(Prefs.load({"glide": False}, os.path.join(d, "none.json"))["glide"])


class StateTest(unittest.TestCase):
    def test_stale_empty_report_does_not_capitalize(self):
        f, s, kb, _ = setup()
        ty = kb.typist
        ty.before = None                       # Chromium: no surrounding text at activation
        for ch in "i want":
            tap(kb, ch)
            ty.app_state("", 0, 0, from_us=True)   # a stale echo right after our commit
        self.assertNotIn("W", f.text)

    def test_report_after_editing_key_counts(self):
        f, s, kb, _ = setup()
        ty = kb.typist
        ty.unknown()
        ty.app_state("", 0, 0, from_us=True)
        self.assertEqual(ty.before, "")
        self.assertEqual(ty.shift, 1)


class TranslateTest(unittest.TestCase):
    def test_replace_tail(self):
        f, s, kb, _ = setup()
        for ch in "good morning":
            tap(kb, ch)
        self.assertEqual(kb.typist.paragraph(), "Good morning")
        self.assertTrue(kb.typist.replace_tail("Good morning", "Buenos días"))
        self.assertEqual(f.text, "Buenos días")
        self.assertFalse(kb.typist.replace_tail("nope", "x"))


class SlowGlideTest(unittest.TestCase):
    def test_slow_glide_start_is_not_a_long_press(self):
        from swipegen import swipe
        f, s, kb, _ = setup()
        pts = swipe("tomorrow", kb.geo.letter_centers(kb.view.rows), kb.geo.unit, 0.05)
        kb.down(1, *pts[0])
        kb.move(1, pts[0][0] + kb.geo.unit * 0.4, pts[0][1])   # drifts before the timer fires
        s.fire()                                               # the long-press time passes
        self.assertIsNone(kb.view.popup)
        for p in pts[1:]:
            kb.move(1, *p)
        kb.up(1)
        self.assertEqual(f.text, "Tomorrow")

    def test_hold_then_glide(self):
        from swipegen import swipe
        f, s, kb, _ = setup()
        pts = swipe("station", kb.geo.letter_centers(kb.view.rows), kb.geo.unit, 0.0)
        kb.down(1, *pts[0])
        s.fire()                                               # held: accent popup
        self.assertIsNotNone(kb.view.popup)
        for p in pts[1:]:
            kb.move(1, *p)
        kb.up(1)
        self.assertIsNone(kb.view.popup)
        self.assertEqual(f.text, "Station")


if __name__ == "__main__":
    unittest.main()
