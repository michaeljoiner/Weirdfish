"""Prediction and autocorrect quality on held-out text.

  python3 tests/predict_eval.py DATA [--test FILE] [--ctx 1|2|3] [--sents N] [--lib PATH] [--adapt]

DATA holds en.words and en.lm (or the older en.bigrams). FILE has one utterance per line
(default DATA/holdout.txt); tools/prep-corpora.py writes tatoeba.test.txt (Tatoeba sentences
whose id is 7 mod 400, the split used since 2026-10-17), topical.test.txt (Topical-Chat test
conversations, in order) and oasst.test.txt (OpenAssistant prompts). Lines split into sentences
at . ! ? the way osk/typist.py does.

--ctx N passes the last N words of the sentence as prev, "<s>" first near its start (3 for the
4-gram engine, 2 for the trigram one, 1 for older engines).
--adapt learns each word after it is scored (kb_learn), as the keyboard does while the owner
types: the score then includes the learned counts and the session cache.
Reports:
  next   next-word top-1 and top-3 after a space (the 3 strip slots)
  ksr    keystroke savings: letters are typed one by one and the word is picked as soon as it
         shows in the 3-slot strip (strip order copied from typist.Typist.compute); a pick costs
         one tap and brings its space
  fix    one typo per word (neighbour key, dropped letter, swap, doubled letter, missing
         apostrophe), touch points from the key layout: share fixed by autocorrect on space,
         share changed to a wrong word
  false  correctly typed words (all held-out tokens) that autocorrect would change
  time   kb_suggest per call through ctypes (median, p99, worst)"""
import math
import os
import random
import re
import sys
import time

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [R + "/osk"]
import engine as E  # noqa: E402
from layouts import Geometry, letters  # noqa: E402

TOKEN = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)*")
SENT = re.compile(r"[.!?]+")


def arg(name, default):
    return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default


def strip_for(eng, prev, typed, touches=None):
    if not typed:
        return [w.lower() for w, _s, _f in eng.suggest(prev, "", None, n=3)[:3]]
    res = eng.suggest(prev, typed, touches, n=6)
    res = sorted(res, key=lambda r: -(r[1] + (2.5 if r[2] == E.COMPLETION else 0)
                                      + (100 if r[2] & E.AUTOCORRECT else 0)))
    ranked = []
    for w, _s, f in res:
        if f & E.UNKNOWN:
            continue
        if w.lower() not in ranked:
            ranked.append(w.lower())
    if not ranked:
        return [typed]
    center, rest = ranked[0], ranked[1:]
    if center == typed:
        return rest[:1] + [center] + rest[1:2]
    return [typed, center] + rest[:1]


def load_sents(path, n, shuffle):
    sents = []
    with open(path, encoding="utf-8") as f:
        for line in f:
            for s in SENT.split(line.strip().replace("’", "'")):
                toks = TOKEN.findall(s)
                if toks:
                    sents.append(toks)
    if shuffle:
        random.Random(11).shuffle(sents)
    return sents[:n]


def main():
    data = sys.argv[1]
    ctx = int(arg("--ctx", "3"))
    nsent = int(arg("--sents", "5000"))
    lib = arg("--lib", None)
    adapt = "--adapt" in sys.argv
    test = arg("--test", os.path.join(data, "holdout.txt"))
    lm = os.path.join(data, "en.lm")
    if not os.path.exists(lm):
        lm = os.path.join(data, "en.bigrams")
    eng = E.Engine(words=os.path.join(data, "en.words"), bigrams=lm, lib=lib)
    g = Geometry(450)
    rows = g.place(letters())
    centers = g.letter_centers(rows)
    eng.set_layout(centers, g.unit, g.row_h)
    unit = g.unit
    neigh = {c: [d for d in centers if d != c and d != "'" and
                 math.hypot(centers[c][0] - centers[d][0], centers[c][1] - centers[d][1]) < 1.3 * unit]
             for c in centers if c != "'"}
    # in order when learning (a conversation is one person's stream), shuffled otherwise
    sents = load_sents(test, nsent, shuffle=not adapt)
    rng = random.Random(11)

    def prev_of(toks, i):
        if i == 0:
            return ""
        k = min(ctx, i)
        words = toks[i - k:i]
        if i < ctx and ctx > 1:
            words = ["<s>"] + words
        return " ".join(words)

    times = []
    raw = eng.suggest

    def timed(*a, **k):
        t = time.perf_counter()
        r = raw(*a, **k)
        times.append(time.perf_counter() - t)
        return r
    eng.suggest = timed

    n_next = top1 = top3 = 0
    ks_used = ks_base = 0
    oov = 0
    for toks in sents:
        for i, tok in enumerate(toks):
            w = tok.lower()
            prev = prev_of(toks, i)
            pred = [x[0].lower() for x in eng.suggest(prev, "", None, n=3)]
            n_next += 1
            top1 += pred[:1] == [w]
            top3 += w in pred[:3]
            oov += not eng.known(w)
            cost = len(w) + 1
            for k in range(len(w)):
                strip = pred[:3] if k == 0 else strip_for(eng, prev, w[:k])
                if w in strip:
                    cost = k + 1
                    break
            ks_used += cost
            ks_base += len(w) + 1
            if adapt:
                eng.learn(prev, tok)

    def touch(ch, noise=0.12):
        cx, cy = centers[ch]
        return (cx + rng.gauss(0, noise * unit), cy + rng.gauss(0, noise * unit))

    kinds = ["neighbour", "drop", "swap", "double", "apostrophe"]
    RW = [0, 0, 0]                # real-word typos: fixed, changed to another word, count
    stats = {k: [0, 0, 0, 0, 0] for k in kinds}   # typos, fixed, wrong word, typo is a word, ... and fixed
    false = tot = false_oov = tot_oov = 0
    for toks in sents:
        for i, tok in enumerate(toks):
            prev = prev_of(toks, i)
            if all(c.lower() in centers for c in tok):
                tches = [touch(c.lower()) for c in tok]
                res = eng.suggest(prev, tok, tches, n=4)
                o = not eng.known(tok)
                tot += 1
                tot_oov += o
                if res and res[0][2] & E.AUTOCORRECT and res[0][0].lower() != tok.lower():
                    false += 1
                    false_oov += o
            w = tok
            if "'" in w and w.islower() and eng.known(w) and len(w) >= 3:
                # contractions typed without the apostrophe (dont, youre, its)
                kind, typed = "apostrophe", w.replace("'", "")
                tches = [touch(c) for c in typed]
            else:
                if len(w) < 3 or not w.isalpha() or not w.islower() or not eng.known(w):
                    continue
                kind = kinds[rng.randrange(4)]
                j = rng.randrange(len(w))
                if kind == "neighbour":
                    nb = rng.choice(neigh[w[j]])
                    (ax, ay), (bx, by) = centers[w[j]], centers[nb]
                    f = rng.uniform(0.55, 0.8)
                    typed = w[:j] + nb + w[j + 1:]
                    tches = [touch(c) for c in w]
                    tches[j] = (ax + (bx - ax) * f + rng.gauss(0, 0.05 * unit), ay + (by - ay) * f + rng.gauss(0, 0.05 * unit))
                elif kind == "drop":
                    typed = w[:j] + w[j + 1:]
                    tches = [touch(c) for c in typed]
                elif kind == "swap":
                    j = min(j, len(w) - 2)
                    if w[j] == w[j + 1]:
                        continue
                    typed = w[:j] + w[j + 1] + w[j] + w[j + 2:]
                    tches = [touch(c) for c in typed]
                else:
                    typed = w[:j + 1] + w[j] + w[j + 1:]
                    tches = [touch(c) for c in typed]
            st = stats[kind]
            st[0] += 1
            if eng.known(typed):
                st[3] += 1
                res = eng.suggest(prev, typed, tches, n=4)
                if kind == "apostrophe":
                    # its -> it's, ill -> I'll: only the context can tell
                    st[4] += bool(res and res[0][2] & E.AUTOCORRECT and res[0][0].lower() == w)
                elif res and res[0][2] & E.AUTOCORRECT:
                    # a slip that made another real word (form for from): fixed only from the context (board #90)
                    RW[0 if res[0][0].lower() == w else 1] += 1
                RW[2] += kind != "apostrophe"
                continue
            res = eng.suggest(prev, typed, tches, n=4)
            if res and res[0][2] & E.AUTOCORRECT:
                if res[0][0].lower() == w:
                    st[1] += 1
                else:
                    st[2] += 1

    times.sort()
    n = len(sents)
    print(f"data={data} test={os.path.basename(test)} ctx={ctx} adapt={int(adapt)} sentences={n} words={n_next} "
          f"oov={oov / n_next:.3f}")
    print(f"next  top1={top1 / n_next:.3f} top3={top3 / n_next:.3f}")
    print(f"ksr   {1 - ks_used / ks_base:.3f}")
    T = [sum(st[i] for k, st in stats.items() if k != "apostrophe") for i in range(4)]
    nonword = T[0] - T[3]
    print(f"fix   all={T[1] / T[0]:.3f} nonword={T[1] / max(1, nonword):.3f} wrong={T[2] / max(1, nonword):.3f} "
          f"(typos {T[0]}, real-word typos {T[3]}; apostrophe kind not included)")
    print(f"realword fixed={RW[0] / max(1, RW[2]):.3f} wrong={RW[1] / max(1, RW[2]):.3f} n={RW[2]}")
    for k, st in stats.items():
        nw = st[0] - st[3]
        print(f"      {k:10s} fixed={st[1] / max(1, nw):.3f} wrong={st[2] / max(1, nw):.3f} n={nw} (real words {st[3]}"
              + (f", fixed {st[4] / max(1, st[3]):.3f})" if k == "apostrophe" else ")"))
    print(f"false {false / tot:.4f} of {tot} words; oov {false_oov}/{tot_oov}")
    print(f"time  median={1000 * times[len(times) // 2]:.3f}ms p99={1000 * times[int(len(times) * 0.99)]:.3f}ms "
          f"worst={1000 * times[-1]:.3f}ms ({len(times)} calls)")


if __name__ == "__main__":
    main()
