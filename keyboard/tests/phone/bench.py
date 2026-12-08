#!/usr/bin/python3
"""Engine timing on the phone: load, suggest per key (three-word context, typos too), glide (finger-like
traces in context, whole and partial paths), emoji keywords, memory.

  nice -n 10 taskset -c 0 python3 bench.py [TEXT_FILE] [N_LINES]

taskset -c 0 pins it to an A510 core (cpu0-3 on the SM8475; 4-6 are A710, 7 the X2). TEXT_FILE has
one utterance per line (default: the sentences below); the bench never writes anything."""
import os
import random
import re
import statistics
import sys
import time

R = os.environ.get("OSK_ROOT", "/usr/local/lib/phone-osk")
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.join(R, "osk"), os.path.join(R, "tests"), HERE]
import layouts  # noqa: E402
from engine import Engine  # noqa: E402

try:
    from swipegen import swipe_human
except ImportError:
    swipe_human = None


def status():
    if not os.path.exists("/proc/self/status"):
        return {}
    with open("/proc/self/status") as f:
        return {ln.split(":")[0]: int(ln.split()[1]) for ln in f if ln.startswith(("VmRSS", "RssAnon", "RssFile"))}


def pct(v, p):
    v = sorted(v)
    return v[min(len(v) - 1, int(len(v) * p))]


TEXT = ["i want to see you at the station tomorrow", "what are you going to do this weekend",
        "thank you so much for the help", "can we meet at the coffee shop later",
        "i think it is going to rain today", "becuase the meetign was moved to friday",
        "hey are you coming tonight", "ok sounds good see you soon", "on my way be there in ten",
        "did you get my message about dinner", "lol that is so funny", "i'll call you when i get home"]
path = sys.argv[1] if len(sys.argv) > 1 else None
nlines = int(sys.argv[2]) if len(sys.argv) > 2 else 300
if path:
    with open(path, encoding="utf-8") as f:
        TEXT = [ln.strip() for ln in f if ln.strip()][:nlines]
TOK = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)*")
sents = [TOK.findall(s) for line in TEXT for s in re.split(r"[.!?]+", line) if TOK.findall(s)]

s0 = status()
t = time.monotonic()
e = Engine(image=os.environ.get("BENCH_IMAGE") or None)
load = 1000 * (time.monotonic() - t)
s1 = status()
g = layouts.Geometry(360)
rows = g.place(layouts.letters())
c = g.letter_centers(rows)
e.set_layout(c, g.unit, g.row_h)
rng = random.Random(1)


def prev_of(toks, i):
    if i == 0:
        return ""
    ws = toks[max(0, i - 3):i]
    return " ".join((["<s>"] if i < 3 else []) + ws)


ts = []
for toks in sents:
    for i, w in enumerate(toks):
        prev = prev_of(toks, i)
        typed = w
        if len(w) > 3 and rng.random() < 0.2:           # a typo now and then (neighbour or dropped letter)
            j = rng.randrange(len(w))
            typed = w[:j] + w[j + 1:] if rng.random() < 0.5 else w[:j] + "q" + w[j + 1:]
        for k in range(len(typed) + 1):
            t = time.perf_counter()
            e.suggest(prev, typed[:k], None, n=6)
            ts.append(1000 * (time.perf_counter() - t))
s2 = status()

gl, gc, part, ok, n = [], [], [], 0, 0
if swipe_human:
    items = [(prev_of(toks, i), w.lower()) for toks in sents for i, w in enumerate(toks)
             if len(w) > 1 and w.isalpha() and e.known(w)][:400]
    import ctypes
    from engine import Result
    out = (Result * 12)()
    for prev, w in items:
        p = swipe_human(w, c, g.unit, rng, 0.25)
        t = time.perf_counter()
        r = e.glide(prev, p, n=4)
        gl.append(1000 * (time.perf_counter() - t))
        # the engine alone: the point array built before the clock starts
        flat = [v for q in p for v in q]
        arr = (ctypes.c_float * len(flat))(*flat)
        pb = prev.encode()
        t = time.perf_counter()
        e.L.kb_glide(e.h, pb, arr, len(p), out, 4)
        gc.append(1000 * (time.perf_counter() - t))
        n += 1
        ok += bool(r) and r[0][0].lower() == w
        for k in range(6, len(p), 6):
            t = time.perf_counter()
            e.glide(prev, p[:k], n=1)
            part.append(1000 * (time.perf_counter() - t))
s3 = status()

kw_ms = search_ms = None
try:
    from emojikw import EmojiKw
    t = time.monotonic()
    kw = EmojiKw(os.path.join(R, "data/emoji-kw.txt"))
    kw.for_word("pizza")
    kw_ms = 1000 * (time.monotonic() - t)
    t = time.perf_counter()
    kw.search("heart")
    search_ms = 1000 * (time.perf_counter() - t)
except Exception as ex:  # noqa: BLE001
    print("emojikw:", ex)
cpu = os.sched_getaffinity(0) if hasattr(os, "sched_getaffinity") else ["?"]
print(f"cpus {sorted(cpu)}; load {load:.0f} ms ({'image ' + os.environ['BENCH_IMAGE'] if os.environ.get('BENCH_IMAGE') else 'text files'})")
print(f"suggest n={len(ts)} median {statistics.median(ts):.3f} ms p99 {pct(ts, .99):.3f} p999 {pct(ts, .999):.3f} max {max(ts):.2f}")
if gl:
    print(f"glide n={n} top-1 {ok / n:.3f}: avg {statistics.mean(gl):.2f} p99 {pct(gl, .99):.2f} max {max(gl):.2f} ms; "
          f"partial n={len(part)} avg {statistics.mean(part):.2f} p99 {pct(part, .99):.2f} max {max(part):.2f} ms")
    print(f"glide engine call only: avg {statistics.mean(gc):.2f} p99 {pct(gc, .99):.2f} max {max(gc):.2f} ms")
if kw_ms:
    print(f"emoji keywords load {kw_ms:.0f} ms, first search {search_ms:.1f} ms")
print(f"memory KB: start {s0}; loaded {s1}; after typing {s2}; after glide {s3}")
