"""Glide accuracy on synthetic paths.

  tests/glide_eval.py [N_WORDS] [AIM_SIGMA_IN_KEYS] [--human] [--partial] [--data DIR] [--lib PATH]
  tests/glide_eval.py --context FILE [--sents N] [--ctx 1|2|3] [--human] [--data DIR] [--lib PATH]

The first form glides the N most common words on their own (no context). --context glides every
word of held-out sentences (FILE: one utterance per line, from tools/prep-corpora.py) with the
words before it as context, the way the keyboard calls kb_glide; words of one letter, with digits
or unknown to the engine are skipped.
--human: finger-like traces (swipegen.swipe_human); --partial: also time kb_glide on growing
prefixes of each path, as the live preview calls it while the finger moves."""
import os
import random
import re
import sys
import time

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [R + "/osk", R + "/tests"]
from engine import Engine  # noqa: E402
from layouts import Geometry, letters  # noqa: E402
from swipegen import swipe, swipe_human  # noqa: E402


def arg(name, default):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


data = arg("--data", R + "/data")
lm = os.path.join(data, "en.lm")
if not os.path.exists(lm):
    lm = os.path.join(data, "en.bigrams")
e = Engine(words=os.path.join(data, "en.words"), bigrams=lm, lib=arg("--lib", None))
g = Geometry(float(arg("--width", "360")), row_h=int(arg("--rowh", "0")) or None)
rows = g.place(letters())
c = g.letter_centers(rows)
e.set_layout(c, g.unit, g.row_h)
pos = [a for i, a in enumerate(sys.argv[1:], 1) if not a.startswith("--") and sys.argv[i - 1] not in
       ("--data", "--lib", "--context", "--sents", "--ctx", "--width", "--rowh")]
human = "--human" in sys.argv
partial = "--partial" in sys.argv
sig = float(pos[1]) if len(pos) > 1 else 0.25
rng = random.Random(7)
ctx = int(arg("--ctx", "3"))

# (prev, word) pairs
items = []
if "--context" in sys.argv:
    tok = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)*")
    sents = []
    with open(arg("--context", None), encoding="utf-8") as f:
        for line in f:
            for s in re.split(r"[.!?]+", line.strip()):
                t = tok.findall(s)
                if t:
                    sents.append(t)
    random.Random(11).shuffle(sents)
    for toks in sents[:int(arg("--sents", "1500"))]:
        for i, w in enumerate(toks):
            lw = w.lower()
            if len(lw) < 2 or not lw.replace("'", "").isalpha() or not e.known(lw):
                continue
            if i == 0:
                prev = ""
            else:
                k = min(ctx, i)
                ws = toks[i - k:i]
                prev = " ".join((["<s>"] if i < ctx and ctx > 1 else []) + ws)
            items.append((prev, lw))
else:
    words = [ln.split("\t")[0] for ln in open(os.path.join(data, "en.words"))][:int(pos[0]) if pos else 1000]
    items = [("", w) for w in words if len(w) >= 2 and w.isalpha() and w.islower()]

t1 = t3 = 0
tt = worst = 0.0
pt, miss = [], []
for prev, w in items:
    p = swipe_human(w, c, g.unit, rng, sig) if human else swipe(w, c, g.unit, sig, rng)
    if partial:
        for k in range(2, len(p) + 1, 7):
            t = time.perf_counter()
            e.glide(prev, p[:k])
            pt.append(time.perf_counter() - t)
    t = time.perf_counter()
    r = e.glide(prev, p)
    dt = time.perf_counter() - t
    tt += dt
    worst = max(worst, dt)
    ws = [x[0].lower() for x in r]
    if ws[:1] == [w]:
        t1 += 1
    if w in ws[:3]:
        t3 += 1
    if ws[:1] != [w]:
        miss.append((prev, w, ws[:3]))
n = len(items)
print(f"n={n} top1={t1 / n:.3f} top3={t3 / n:.3f} avg={tt / n * 1000:.2f}ms worst={worst * 1000:.2f}ms")
if pt:
    pt.sort()
    print(f"partial: {len(pt)} calls avg={sum(pt) / len(pt) * 1000:.2f}ms p99={pt[int(len(pt) * 0.99)] * 1000:.2f}ms "
          f"worst={pt[-1] * 1000:.2f}ms")
print(miss[:25])
