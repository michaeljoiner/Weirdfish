"""Base data image (kbengine.c, issue #256): the engine must answer exactly the same with the image as from the
text files: when it builds the image, when it maps it, after learning, and when the image is truncated or stale.
Each run is its own process (one image per process)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

WORKER = r'''
import json, os, random, sys
R = sys.argv[1]; sys.path[:0] = [R + "/osk", R + "/tests"]
from engine import Engine
from layouts import Geometry, letters
from swipegen import swipe
image = sys.argv[2] or None; user = sys.argv[3] or None; save = sys.argv[4]
e = Engine(user=user, image=image)
g = Geometry(450); rows = g.place(letters()); c = g.letter_centers(rows); e.set_layout(c, g.unit, g.row_h)
ws = [l.split("\t")[0] for l in open(R + "/data/en.words")][:3000]
rng = random.Random(5); out = {"n": len(e)}
prevs = ["", "i", "going to", "<s> the", "thank", "of the"]
out["suggest"] = [e.suggest(rng.choice(prevs), w[:rng.randint(1, max(1, len(w)))], n=6) for w in rng.sample(ws, 400)]
out["typo"] = [e.suggest("", w[:-1] + "q", n=6) for w in rng.sample([w for w in ws if len(w) > 3], 150)]
out["predict"] = [e.suggest(p, "", n=6) for p in prevs]
gw = [w for w in ws[:800] if w.isalpha() and w.islower() and len(w) > 1]
out["glide"] = [e.glide("", swipe(w, c, g.unit, 0.22, rng), n=5) for w in rng.sample(gw, 150)]
for prev, w in (("i", "zorblax"), ("the", "zorblax"), ("going to", "frobnicate"), ("", "hello")):
    e.learn(prev, w)
out["after_learn"] = [e.suggest("the", "zor", n=6), e.suggest("going to", "", n=6), e.suggest("", "frob", n=6)]
out["known"] = [e.known(w) for w in ("zorblax", "the", "qqqq")]
e.save(save)
out["saved"] = sorted(open(save).read().splitlines())
print(json.dumps(out, default=lambda r: [r[0], round(float(r[1]), 4), r[2]] if isinstance(r, tuple) else str(r)))
'''


def run(image, user, save):
    env = dict(os.environ)
    env.pop("KBENGINE_IMAGE", None)
    p = subprocess.run([sys.executable, "-I", "-c", WORKER, R, image or "", user or "", save],
                       capture_output=True, text=True, env=env, timeout=120)
    if p.returncode != 0:
        raise AssertionError(p.stderr[-2000:])
    return json.loads(p.stdout)


class ImageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix="kbimg")
        cls.img = os.path.join(cls.tmp, "cache", "kb-base.img")
        cls.user = os.path.join(cls.tmp, "user.txt")
        with open(cls.user, "w") as f:
            f.write("w\tTeslaBot\t3\t1\nb\tthe\tteslabot\t2\nt\tgoing\tto\tteslabot\t2\nw\tthe\t5\t0\n")
        cls.ref = run(None, cls.user, os.path.join(cls.tmp, "s0"))

    def test_1_build_then_map(self):
        built = run(self.img, self.user, os.path.join(self.tmp, "s1"))
        self.assertTrue(os.path.exists(self.img))
        mapped = run(self.img, self.user, os.path.join(self.tmp, "s2"))
        self.assertEqual(built, self.ref)
        self.assertEqual(mapped, self.ref)

    def test_2_no_user_file(self):
        ref = run(None, None, os.path.join(self.tmp, "s3"))
        self.assertEqual(run(self.img, None, os.path.join(self.tmp, "s4")), ref)

    def test_3_truncated_image_falls_back(self):
        run(self.img, self.user, os.path.join(self.tmp, "s5"))
        size = os.path.getsize(self.img)
        with open(self.img, "r+b") as f:
            f.truncate(size // 2)
        self.assertEqual(run(self.img, self.user, os.path.join(self.tmp, "s6")), self.ref)
        self.assertEqual(os.path.getsize(self.img), size)       # rebuilt

    def test_4_garbage_header_falls_back(self):
        run(self.img, self.user, os.path.join(self.tmp, "s7"))
        with open(self.img, "r+b") as f:
            f.write(b"not an image" * 4)
        self.assertEqual(run(self.img, self.user, os.path.join(self.tmp, "s8")), self.ref)


if __name__ == "__main__":
    unittest.main()
