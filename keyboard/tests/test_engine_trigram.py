"""Two- and three-word context, learned trigrams and old user files (engine only)."""
import os
import sys
import tempfile
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [R + "/osk"]
from engine import Engine  # noqa: E402


def words(res):
    return [w for w, _s, _f in res]


class TrigramTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.e = Engine()

    def test_two_word_prev(self):
        self.assertTrue(Engine.two_word_prev)
        self.assertEqual(Engine.prev_words, 3)
        self.assertIn("be", words(self.e.suggest("going to", "", None, 3)))
        self.assertIn("to", words(self.e.suggest("know how", "", None, 3)))
        # sentence start context: "<s> how"
        self.assertIn("are", words(self.e.suggest("<s> how", "", None, 3)))

    def test_three_word_prev(self):
        # the 4-gram context decides what two words alone cannot
        self.assertEqual(words(self.e.suggest("it's going to", "", None, 3))[0], "be")
        self.assertEqual(words(self.e.suggest("<s> how are", "", None, 3))[0], "you")
        self.assertEqual(words(self.e.suggest("what do you", "", None, 3))[0], "think")

    def test_odd_prevs(self):
        for p in ["", "\x01", " ", "  to ", "zzqx going", "<s>", "<s> zzqx", "a b c d to", "x" * 200]:
            self.assertTrue(self.e.suggest(p, "", None, 3), p)
            self.e.suggest(p, "th", None, 4)

    def test_learn_trigram_and_reload(self):
        e = Engine()
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "user.tsv")
            for _ in range(6):
                e.learn("going to", "zorbify")
            e.learn("going", "<s>")                     # never learned
            self.assertIn("zorbify", words(e.suggest("going to", "", None, 3)))
            self.assertTrue(e.save(path))
            with open(path) as fh:
                text = fh.read()
            self.assertIn("t\tgoing\tto\tzorbify\t6\n", text)
            self.assertNotIn("<s>\t", text.replace("t\t<s>", ""))
            e2 = Engine(user=path)
            self.assertIn("zorbify", words(e2.suggest("going to", "", None, 3)))
            e2.forget("zorbify")
            self.assertNotIn("zorbify", words(e2.suggest("going to", "", None, 3)))
            e2.close()
        e.close()

    def test_old_user_file(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "user.tsv")
            with open(path, "w") as f:
                f.write("# old\nw\tFlorp\t3\t1\nb\tthe\tFlorp\t3\n")
            e = Engine(user=path)
            self.assertTrue(e.known("florp"))
            self.assertIn("Florp", words(e.suggest("the", "flo", None, 4)))
            e.close()


if __name__ == "__main__":
    unittest.main()
