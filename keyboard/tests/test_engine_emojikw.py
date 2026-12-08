"""Emoji keywords (osk/emojikw.py, data/emoji-kw.txt)."""
import os
import sys
import time
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [R + "/osk"]
from emojikw import EmojiKw  # noqa: E402


class EmojiKwTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.k = EmojiKw()
        t = time.perf_counter()
        cls.k.for_word("pizza")
        cls.load_ms = 1000 * (time.perf_counter() - t)

    def test_for_word(self):
        self.assertEqual(self.k.for_word("pizza"), ["🍕"])
        self.assertEqual(self.k.for_word("love")[0], "❤️")
        self.assertIn("🔥", self.k.for_word("fire"))
        self.assertIn("☕", self.k.for_word("Coffee"))
        self.assertTrue(self.k.for_word("dogs"))             # plural -> dog
        self.assertTrue(self.k.for_word("dancing"))          # -ing -> dance
        self.assertLessEqual(len(self.k.for_word("happy", n=2)), 2)

    def test_skips(self):
        for w in ["the", "and", "you", "for", "hi", "", "x", "12", "qzxv"]:
            self.assertEqual(self.k.for_word(w), [], w)

    def test_search(self):
        self.assertEqual(self.k.search("red heart")[0], "❤️")
        self.assertIn("👍", self.k.search("thumb"))
        self.assertIn("🐱", self.k.search("cat fa"))
        self.assertEqual(self.k.search(""), [])
        self.assertEqual(self.k.search("zzzz qqq"), [])
        self.assertLessEqual(len(self.k.search("face", n=10)), 10)

    def test_missing_file(self):
        k = EmojiKw("/nonexistent/emoji-kw.txt")
        self.assertEqual(k.for_word("pizza"), [])
        self.assertEqual(k.search("pizza"), [])

    def test_load_time(self):
        self.assertLess(self.load_ms, 200)


if __name__ == "__main__":
    unittest.main()
