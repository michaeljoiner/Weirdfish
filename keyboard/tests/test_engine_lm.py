"""The 4-gram model file (data/en.lm): context use, and a damaged or mismatched file must not crash
the engine (it falls back to the word list's unigram)."""
import os
import random
import shutil
import sys
import tempfile
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [R + "/osk"]
import engine as E  # noqa: E402

WORDS = os.path.join(R, "data", "en.words")
LM = os.path.join(R, "data", "en.lm")


def words(res):
    return [w for w, _s, _f in res]


class LmTest(unittest.TestCase):
    def test_context_changes_prediction(self):
        e = E.Engine()
        self.assertEqual(words(e.suggest("<s> how are", "", None, 3))[0], "you")
        self.assertNotEqual(words(e.suggest("<s> how are", "", None, 3)), words(e.suggest("\x01", "", None, 3)))
        # completion in context: "thank you so m" -> much
        self.assertEqual(words(e.suggest("thank you so", "m", None, 3))[0], "much")
        e.close()

    def test_bad_files(self):
        with open(LM, "rb") as f:
            good = f.read()
        rng = random.Random(3)
        with tempfile.TemporaryDirectory() as d:
            cases = {
                "truncated": good[:len(good) // 3],
                "header only": good[:600],
                "garbage": bytes(rng.randrange(256) for _ in range(4096)),
                "empty": b"",
            }
            # a model whose offsets point past the end
            bad = bytearray(good)
            bad[48 + 16 * 12: 48 + 16 * 12 + 8] = (len(good) * 2).to_bytes(8, "little")
            cases["bad offset"] = bytes(bad)
            for name, data in cases.items():
                p = os.path.join(d, "en.lm")
                with open(p, "wb") as f:
                    f.write(data)
                e = E.Engine(words=WORDS, lm=p)
                self.assertTrue(e.suggest("<s> how are", "", None, 3), name)
                self.assertTrue(e.suggest("going to", "th", None, 3), name)
                e.close()
            # the right model for another word list: not used
            w2 = os.path.join(d, "en.words")
            with open(WORDS, encoding="utf-8") as f:
                lines = f.readlines()
            lines[100], lines[101] = lines[101], lines[100]
            with open(w2, "w", encoding="utf-8") as f:
                f.writelines(lines)
            shutil.copy(LM, os.path.join(d, "en.lm"))
            e = E.Engine(words=w2, lm=os.path.join(d, "en.lm"))
            self.assertTrue(e.suggest("<s> how are", "", None, 3))
            e.close()

    def test_apostrophe_and_caps(self):
        e = E.Engine()
        r = e.suggest("<s>", "dont", None, 3)
        self.assertEqual(r[0][0], "don't")
        self.assertTrue(r[0][2] & E.AUTOCORRECT)
        # a real word without its apostrophe, when the context wants the contraction
        r = e.suggest("", "its", None, 3)
        self.assertTrue(r[0][2] & E.AUTOCORRECT and r[0][0] == "it's", r)
        # a possessive is not forced on a plural, and words typed in capitals stay
        r = e.suggest("all over the", "worlds", None, 3)
        self.assertFalse(r and r[0][2] & E.AUTOCORRECT and r[0][0] == "world's", r)
        r = e.suggest("i bought an", "SSD", None, 3)
        self.assertFalse(r and r[0][2] & E.AUTOCORRECT, r)
        # a dropped last letter and a doubled one
        self.assertEqual(e.suggest("", "helllo", None, 3)[0][0].lower(), "hello")
        self.assertEqual(e.suggest("<s> see you", "tomorow", None, 3)[0][0], "tomorrow")
        self.assertEqual(e.suggest("<s> i love that", "movi", None, 3)[0][0], "movie")
        e.close()


if __name__ == "__main__":
    unittest.main()
