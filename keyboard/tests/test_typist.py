"""Typing logic against a fake text field: python3 -m unittest discover tests"""
import os
import sys
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(R, "osk"), os.path.join(R, "tests")]

from engine import Engine            # noqa: E402
from layouts import Geometry, letters  # noqa: E402
from typist import Typist            # noqa: E402
from swipegen import swipe           # noqa: E402
import wl                            # noqa: E402

ENGINE = Engine()
GEO = Geometry(450)
ROWS = GEO.place(letters())
CENTERS = GEO.letter_centers(ROWS)
ENGINE.set_layout(CENTERS, GEO.unit, GEO.row_h)


class Field:
    """A text field: replace() edits text before the cursor, keys apply too."""

    def __init__(self):
        self.text = ""

    def replace(self, deleted, text):
        assert self.text.endswith(deleted), (self.text, deleted)
        self.text = self.text[:len(self.text) - len(deleted)] + text

    def backspace(self):
        self.text = self.text[:-1]

    def key(self, name):
        if name == "Return":
            self.text += "\n"


def make(purpose=wl.PURPOSE_NORMAL, hint=0, engine=ENGINE):
    f = Field()
    t = Typist(f, engine)
    t.configure(purpose, hint)
    t.reset("")
    return f, t


def type_(t, s):
    for ch in s:
        if ch == " ":
            t.space()
        elif ch == "\b":
            t.backspace()
        elif ch == "\n":
            t.enter()
        else:
            c = CENTERS.get(ch.lower())
            t.char(ch, *(c if c else (None, None)))


class TypistTest(unittest.TestCase):
    def test_autocap_and_autocorrect(self):
        f, t = make()
        type_(t, "teh cat ")
        self.assertEqual(f.text, "The cat ")

    def test_i_and_contractions(self):
        f, t = make()
        type_(t, "so i think im fine ")
        self.assertEqual(f.text, "So I think I'm fine ")

    def test_dont(self):
        f, t = make()
        type_(t, "dont go ")
        self.assertEqual(f.text, "Don't go ")

    def test_undo_autocorrect(self):
        eng = Engine()       # this test teaches the engine "teh"
        eng.set_layout(CENTERS, GEO.unit, GEO.row_h)
        f, t = make(engine=eng)
        type_(t, "hi teh ")
        self.assertEqual(f.text, "Hi the ")
        t.backspace()
        self.assertEqual(f.text, "Hi teh")
        type_(t, " ")
        self.assertEqual(f.text, "Hi teh ")    # not corrected again

    def test_double_space_period(self):
        f, t = make()
        type_(t, "ok  then")
        self.assertEqual(f.text, "Ok. Then")

    def test_punctuation_after_pick(self):
        f, t = make()
        type_(t, "hel")
        best = [s for s in t.suggestions if s.kind == "best"][0]
        t.pick(best)
        self.assertTrue(f.text.endswith(" "))
        t.char(".")
        self.assertEqual(f.text, best.text + ". ")
        self.assertEqual(t.shift, 1)

    def test_known_word_untouched(self):
        f, t = make()
        type_(t, "the form ")
        self.assertEqual(f.text, "The form ")

    def test_password_no_correction(self):
        f, t = make(wl.PURPOSE_PASSWORD)
        type_(t, "teh ")
        self.assertEqual(f.text, "teh ")
        self.assertEqual(t.suggestions, [])

    def test_terminal_plain(self):
        f, t = make(wl.PURPOSE_TERMINAL)
        type_(t, "ls teh\n")
        self.assertEqual(f.text, "ls teh\n")

    def test_backspace_rejoins_word(self):
        f, t = make()
        type_(t, "hello wor\b\b\b")
        self.assertEqual(f.text, "Hello ")
        t.backspace()
        self.assertEqual(t.word, "Hello")

    def test_prediction_after_space(self):
        f, t = make()
        type_(t, "i want ")          # "how " gives much, many, did with the trigram model
        words = [s.text for s in t.suggestions]
        self.assertIn("to", words)

    def test_strip_order(self):
        f, t = make()
        type_(t, "teh")
        kinds = [s.kind for s in t.suggestions]
        self.assertEqual(kinds[:2], ["verbatim", "best"])
        self.assertEqual(t.suggestions[1].text, "The")

    def test_glide_inserts_spaces(self):
        f, t = make()
        for w in ("hello", "world"):
            t.glide(swipe(w, CENTERS, GEO.unit, 0.0))
        self.assertEqual(f.text, "Hello world")
        t.char(".")
        self.assertEqual(f.text, "Hello world.")

    def test_glide_enabled_for_url_and_sensitive_disabled_for_secrets(self):
        _, t_url = make(wl.PURPOSE_URL)
        self.assertTrue(t_url.glide_on)
        self.assertFalse(t_url.correct_on)
        _, t_sens = make(wl.PURPOSE_NORMAL, wl.HINT_SENSITIVE)
        self.assertTrue(t_sens.glide_on)
        self.assertFalse(t_sens.learn_on)
        for p, h in ((wl.PURPOSE_PASSWORD, 0), (wl.PURPOSE_PIN, 0), (wl.PURPOSE_TERMINAL, wl.HINT_HIDDEN), (wl.PURPOSE_NORMAL, wl.HINT_HIDDEN)):
            _, tx = make(p, h)
            self.assertFalse(tx.glide_on)

    def test_glide_in_terminal_lowercase_no_correction(self):
        f, t = make(wl.PURPOSE_TERMINAL)
        self.assertTrue(t.glide_on)
        self.assertFalse(t.correct_on or t.suggest_on or t.learn_on or t.autocap_on)
        for w in ("hello", "world"):
            t.glide(swipe(w, CENTERS, GEO.unit, 0.0))
        self.assertEqual(f.text, "hello world")

    def test_glide_alternative_replaces(self):
        f, t = make()
        t.glide(swipe("good", CENTERS, GEO.unit, 0.0))
        alt = [s for s in t.suggestions if s.kind == "alt"][0]
        t.pick(alt)
        self.assertEqual(f.text, alt.text + " ")

    def test_backspace_after_glide_deletes_word(self):
        f, t = make()
        type_(t, "hi ")
        t.glide(swipe("there", CENTERS, GEO.unit, 0.0))
        t.backspace()
        self.assertEqual(f.text, "Hi ")

    def test_app_moved_cursor(self):
        f, t = make()
        type_(t, "hello ")
        t.app_state("Something else entirely wor", wl.PURPOSE_NORMAL, 0)
        self.assertEqual(t.word, "wor")
        self.assertTrue(t.suggestions)

    def test_unknown_context(self):
        f, t = make()
        t.app_state(None, wl.PURPOSE_NORMAL, 0)
        type_(t, "teh ")
        self.assertEqual(f.text.lower(), "the ")

    def test_learning(self):
        eng = Engine()
        f, t = make(engine=eng)
        self.assertFalse(eng.known("zorbly"))
        type_(t, "zorbly ")
        type_(t, "zorbly ")
        self.assertTrue(eng.known("zorbly"))
        eng.close()

    def test_caps_lock(self):
        f, t = make()
        t.tap_shift()            # auto shift on: turns it off
        t.double_shift()
        type_(t, "ok ")
        self.assertEqual(f.text, "OK ")


class SpeedTest(unittest.TestCase):
    def test_suggest_fast(self):
        import time
        words = ["t", "th", "the", "becuase", "recieve", "somethign", "internationl", "xqzt"]
        t0 = time.perf_counter()
        for _ in range(20):
            for w in words:
                ENGINE.suggest("the", w, [CENTERS.get(c) for c in w])
        per = (time.perf_counter() - t0) / (20 * len(words))
        # 10 ms budget on the phone's A510 cores; the Mac is roughly 10x faster
        self.assertLess(per, 0.001, per)



class PhraseTest(unittest.TestCase):
    def test_dictation_phrase_spacing_and_case(self):
        class S:
            t = ""
            def replace(self, d, x): self.t = self.t[:len(self.t) - len(d)] + x
            def backspace(self): self.t = self.t[:-1]
            def key(self, n): pass
        from typist import Typist
        s = S(); s.t = "fine"
        t = Typist(s, None); t.reset("fine")
        t.autocap_on = True
        t.commit_text("Sounds good", phrase=True)
        self.assertEqual(s.t, "fine sounds good")
        s.t = "Done. "; t.reset("Done. "); t.autocap_on = True
        t.commit_text("ok then", phrase=True)
        self.assertEqual(s.t, "Done. Ok then")


if __name__ == "__main__":
    unittest.main()
