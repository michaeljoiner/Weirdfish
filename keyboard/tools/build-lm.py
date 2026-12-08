#!/usr/bin/env python3
"""Build the keyboard's word list (data/en.words) and its 4-gram language model (data/en.lm).

Usage: build-lm.py SRC_DIR CORP_DIR OUT_DIR [options]
  SRC_DIR   en_full.txt (FrequencyWords 2018) and scowl-2020.12.07/ (see README.md)
  CORP_DIR  NAME.train.txt files from tools/prep-corpora.py (only the train splits are read)
  --words N        vocabulary size (default 60000, at most 65000)
  --mix SPEC       corpora and the share of each one's lines to use, default
                   "tatoeba:0.5,topical:1,oasst:1,soda:0.06" (a weight above 1 repeats a corpus;
                   avoid it: it distorts the Kneser-Ney discounts of the highest order)
  --min A,B,C      bigrams, trigrams, 4-grams seen fewer times are dropped first (default 1,2,2)
  --size A,B,C     then keep this many of each, by weighted difference (default 1000000,1600000,1200000)
  --cache DIR      keep tokenised corpora here between runs
Needs numpy. Peak memory about 4 GB, about a minute on the Mac M4 with the defaults.

The model is interpolated modified Kneser-Ney (Chen and Goodman 1998, three discounts per order)
over sentences that start with <s>; words outside the vocabulary become <unk>. The lowest order
backs off to the word list's own unigram (FrequencyWords and the corpora blended), so every
word has a probability. Pruning (Seymore and Rosenfeld 1996) hands the mass of each dropped
n-gram back to the lower order through its context's backoff weight, recomputed the way SRILM
does after pruning, so the model stays normalised.

en.lm is little-endian and position independent (offsets, no pointers); the engine maps it
read-only. A header (magic "KBLM0001", version 2, nv, unk, order, TOPK, an FNV-1a hash of the
word list, the context counts, then the offset and size of each part) and 21 parts:
  q1 rank byrank          u16[nv]: -1000 ln P of the unigram; alphabetical rank of each word id;
                          the id of each rank (words by their lowercase bytes, <s> and <unk> last)
  c2off c2bow             u32[nv+1], f32[nv]: the one-word contexts, indexed by word id
  c3key c3off c3bow       u32[n3], u32[n3+1], i16[n3] (1000 ln bow): two-word contexts by key
  c4lo c4hi c4off c4bow   u32, u16, u32[n4+1], i16: three-word contexts by key (48 bits)
  e2 e3 e4                {u16 rank, u16 q} of each context's words, sorted by rank
  b2 t2 b3 t3 b4 t4       contexts with more than TOPK words (u32 index) and their TOPK best
                          ranks (u16, 0xFFFF padded), for next-word prediction
A context key packs its words 16 bits each, the last word lowest. Word ids are the line numbers
of en.words (1-based); 0 is <s>, nv-1 is <unk>."""
import collections
import hashlib
import os
import re
import struct
import sys
import time

import numpy as np

TOKEN = re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)*")
SENT = re.compile(r"[.!?]+")
SCOWL_SIZES = (10, 20, 35, 40, 50, 55, 60, 70)
SCOWL_KINDS = ("words", "upper", "contractions", "proper-names", "abbreviations")
SCOWL_SPELLINGS = ("english", "american")
EXTRA = """ok okay gonna wanna gotta lol btw omg thx pls plz yeah yep nope hmm huh uh um
wifi email emails online app apps blog selfie emoji smartphone website websites""".split()
SPLIT_STEMS = """don won isn aren doesn didn couldn wouldn shouldn wasn weren hasn haven
hadn ain mustn needn can""".split()
# common misspellings that must never become dictionary words
NEVER = set("alot im ive id ill youre theyre thats whats dont didnt doesnt isnt wasnt cant wont "
            "shouldnt wouldnt couldnt hes shes theres heres lets wheres whos arent werent havent "
            "hasnt hadnt aint youve youll theyll theyve weve wed itll thatll whatre".split())
TOPK = 12
MAGIC = 0x313030304D4C424B  # "KBLM0001"
VERSION = 2


def log(*a):
    print(f"[{time.strftime('%H:%M:%S')}]", *a, flush=True)


# ---------------- vocabulary ----------------

def read_scowl(root):
    forms = collections.defaultdict(set)
    for sp in SCOWL_SPELLINGS:
        for kind in SCOWL_KINDS:
            for size in SCOWL_SIZES:
                p = os.path.join(root, "final", f"{sp}-{kind}.{size}")
                if os.path.exists(p):
                    with open(p, encoding="latin-1") as f:
                        for line in f:
                            w = line.strip()
                            if w and re.fullmatch(r"[A-Za-z]+(?:'[A-Za-z]+)*", w):
                                forms[w.lower()].add(w)
    return forms


def read_fw(path):
    out = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            p = line.split()
            if len(p) == 2 and p[1].isdigit():
                out[p[0]] = int(p[1])
    return out


def corpus_lines(path, frac, rep):
    """Lines of a corpus file; frac < 1 keeps every line whose index falls in the share."""
    step = int(round(1 / frac)) if frac < 1 else 1
    for _ in range(rep):
        with open(path, encoding="utf-8") as f:
            for i, line in enumerate(f):
                if step == 1 or i % step == 0:
                    yield line


def sentences(line):
    for s in SENT.split(line):
        toks = TOKEN.findall(s)
        if toks:
            yield toks


def count_corpus(path, frac):
    uni = collections.Counter()
    cased = collections.defaultdict(collections.Counter)
    for line in corpus_lines(path, frac, 1):
        for toks in sentences(line):
            for i, t in enumerate(toks):
                lw = t.lower()
                uni[lw] += 1
                if i > 0 and t != lw:
                    cased[lw][t] += 1
                elif i > 0:
                    cased[lw][lw] += 1
    return uni, cased


def build_vocab(src, corp, mix, nwords, cache):
    scowl = read_scowl(os.path.join(src, "scowl-2020.12.07"))
    fw = read_fw(os.path.join(src, "en_full.txt"))
    fw_total = sum(fw.values())
    unis, casing = {}, collections.defaultdict(collections.Counter)
    for name, (frac, rep) in mix.items():
        key = os.path.join(cache, f"uni-{name}-{frac}.npz") if cache else None
        if key and os.path.exists(key):
            z = np.load(key, allow_pickle=True)
            uni, cased = z["uni"].item(), z["cased"].item()
        else:
            uni, cased = count_corpus(os.path.join(corp, f"{name}.train.txt"), frac)
            if key:
                np.savez(key, uni=np.array(uni, dtype=object), cased=np.array(dict(cased), dtype=object))
        unis[name] = (uni, rep)
        for lw, c in cased.items():
            casing[lw].update(c)
        log(f"vocab: {name} {sum(uni.values())} tokens, {len(uni)} types")
    # corpus share: each corpus by its token mass times its repeat count; Tatoeba's overused
    # names (Tom, Mary) are capped at 3x their subtitle share
    mass = {n: sum(u.values()) * r for n, (u, r) in unis.items()}
    tot_mass = sum(mass.values())
    pc = collections.Counter()
    for n, (u, r) in unis.items():
        tot = sum(u.values())
        for w, c in u.items():
            p = c / tot
            if n == "tatoeba" and w in fw:
                p = min(p, 3 * fw[w] / fw_total)
            pc[w] += p * mass[n] / tot_mass
    allowed = set(scowl) | set(EXTRA)
    # words the corpora use that SCOWL lacks (haha, xbox, pokemon): common in at least two
    # corpora or in one corpus and the subtitles
    seen_in = collections.Counter()
    for n, (u, r) in unis.items():
        tot = sum(u.values())
        for w, c in u.items():
            if c >= 20 and c / tot > 2e-6:
                seen_in[w] += 1
    added = []
    for w, k in seen_in.items():
        if w in allowed or w in NEVER or len(w) < 2 or "'" in w and w.split("'")[0] not in allowed:
            continue
        if k >= 2 or (k == 1 and fw.get(w, 0) >= 300):
            # not a contraction typed without its apostrophe (dont, thats)
            if any(w[:i] + "'" + w[i:] in allowed for i in range(1, len(w))):
                continue
            allowed.add(w)
            added.append(w)
    log(f"vocab: {len(added)} words added from the corpora, e.g. {sorted(added, key=lambda w: -pc[w])[:40]}")
    score = {}
    for lw in allowed:
        pf = fw.get(lw, 0) / fw_total
        p_c = pc.get(lw, 0)
        if "'" in lw or lw in SPLIT_STEMS:
            p = p_c
        else:
            p = 0.5 * pf + 0.5 * p_c
        if p > 0:
            score[lw] = p
    ranked = sorted(score, key=lambda w: (-score[w], w))[:nwords]

    def display(lw):
        forms = scowl.get(lw, {lw})
        if lw == "i" or lw.startswith("i'"):
            return "I" + lw[1:]
        c = casing.get(lw)
        if lw in forms:
            if c:
                best, n = c.most_common(1)[0]
                if best != lw and best in forms and n > 3 * c.get(lw, 0):
                    return best
            return lw
        if c:
            for form, _ in c.most_common():
                if form in forms:
                    return form
        return sorted(forms)[0]

    return ranked, score, display


# ---------------- n-gram counts ----------------

def tokenise(path, frac, rep, ids, unk):
    out = []
    buf = []
    for line in corpus_lines(path, frac, rep):
        for toks in sentences(line):
            buf.append(0)
            buf.extend(ids.get(t.lower(), unk) for t in toks)
        if len(buf) > 1 << 20:
            out.append(np.array(buf, dtype=np.uint16))
            buf = []
    if buf:
        out.append(np.array(buf, dtype=np.uint16))
    return np.concatenate(out) if out else np.zeros(0, np.uint16)


def ngram_codes(T, n):
    """Codes of the n-grams of T that do not cross a sentence start (<s> only first)."""
    m = len(T) - n + 1
    if m <= 0:
        return np.zeros(0, np.uint64)
    ok = np.ones(m, bool)
    code = T[:m].astype(np.uint64)
    for k in range(1, n):
        col = T[k:k + m]
        ok &= col != 0
        code = (code << np.uint64(16)) | col.astype(np.uint64)
    return code[ok]


def merge(a, b):
    """(codes, counts) pairs, codes sorted unique: their sum."""
    if a is None:
        return b
    c = np.concatenate([a[0], b[0]])
    n = np.concatenate([a[1], b[1]])
    o = np.argsort(c, kind="stable")
    c, n = c[o], n[o]
    first = np.ones(len(c), bool)
    first[1:] = c[1:] != c[:-1]
    idx = np.flatnonzero(first)
    return c[idx], np.add.reduceat(n, idx)


def count_ngrams_exact(T, order, chunk=8_000_000):
    """Like count_ngrams, but chunks split at sentence starts so nothing is counted twice."""
    starts = np.flatnonzero(T == 0)
    res = [None] * (order + 1)
    pos = 0
    while pos < len(T):
        end = pos + chunk
        if end >= len(T):
            end = len(T)
        else:
            k = np.searchsorted(starts, end)
            end = int(starts[k]) if k < len(starts) else len(T)
        part = T[pos:end]
        for n in range(1, order + 1):
            u, c = np.unique(ngram_codes(part, n), return_counts=True)
            res[n] = merge(res[n], (u, c.astype(np.int64)))
        pos = end
    return res


# ---------------- Kneser-Ney ----------------

def discounts(cnt):
    n = [int((cnt == k).sum()) for k in (1, 2, 3, 4)]
    if min(n) == 0:
        return np.array([0.5, 1.0, 1.5])
    y = n[0] / (n[0] + 2 * n[1])
    d = np.array([1 - 2 * y * n[1] / n[0], 2 - 3 * y * n[2] / n[1], 3 - 4 * y * n[3] / n[2]])
    return np.clip(d, 0.05, None)


def lookup(keys, table):
    """Index of each key in the sorted table, -1 when absent."""
    i = np.searchsorted(table, keys)
    i = np.minimum(i, len(table) - 1)
    hit = table[i] == keys if len(table) else np.zeros(len(keys), bool)
    return np.where(hit, i, -1)


def kneser_ney(raw, order, nv, p0):
    """raw[n] = (codes, counts). Returns per order (codes, interpolated prob) of every seen
    n-gram, unpruned, and the per-order discounts."""
    mask = lambda n: np.uint64((1 << (16 * n)) - 1)  # noqa: E731
    mod = [None] * (order + 1)
    for n in range(1, order + 1):
        codes, cnt = raw[n]
        if n == order:
            mod[n] = cnt.astype(np.float64)
            continue
        # continuation counts: distinct left neighbours, from the next order's types
        suf = raw[n + 1][0] & mask(n)
        su, sc = np.unique(suf, return_counts=True)
        m = np.zeros(len(codes))
        i = lookup(codes, su)
        m[i >= 0] = sc[i[i >= 0]]
        first = (codes >> np.uint64(16 * (n - 1))) & np.uint64(0xFFFF)
        bos = first == 0                        # starts at <s>: no left neighbour, raw count
        m[bos] = cnt[bos]
        mod[n] = m
    probs = [None] * (order + 1)
    disc = [None] * (order + 1)
    # unigram: drop <s> as a predicted word
    codes1 = raw[1][0]
    keep1 = codes1 != 0
    m1 = mod[1][keep1]
    c1 = codes1[keep1]
    D = discounts(np.rint(m1).astype(np.int64))
    disc[1] = D
    dd = np.where(m1 >= 3, D[2], np.where(m1 >= 2, D[1], D[0]))
    tot = m1.sum()
    gamma = float(np.minimum(dd, m1).sum() / tot)
    p1 = gamma * p0.copy()
    p1[c1.astype(np.int64)] += np.maximum(m1 - dd, 0) / tot
    p1[0] = 0
    p1 /= p1.sum()
    probs[1] = p1
    for n in range(2, order + 1):
        codes = raw[n][0]
        m = mod[n]
        D = discounts(np.rint(m).astype(np.int64))
        disc[n] = D
        dd = np.minimum(np.where(m >= 3, D[2], np.where(m >= 2, D[1], D[0])), m)
        ctx = codes >> np.uint64(16)
        first = np.ones(len(ctx), bool)
        first[1:] = ctx[1:] != ctx[:-1]
        gi = np.cumsum(first) - 1
        idx = np.flatnonzero(first)
        tot = np.add.reduceat(m, idx)
        gam = np.add.reduceat(dd, idx) / tot
        suf = codes & mask(n - 1)
        if n == 2:
            plo = probs[1][suf.astype(np.int64)]
        else:
            lo_codes, lo_p = probs[n - 1]
            j = lookup(suf, lo_codes)
            assert (j >= 0).all(), "lower order missing a suffix"
            plo = lo_p[j]
        p = (m - dd) / tot[gi] + gam[gi] * plo
        probs[n] = (codes, p)
        log(f"KN order {n}: {len(codes)} n-grams, {len(idx)} contexts, D={np.round(D, 3)}")
    return probs, mod


def groups(ctx):
    """Start index of each run of equal values in a sorted array, and each element's run."""
    first = np.ones(len(ctx), bool)
    first[1:] = ctx[1:] != ctx[:-1]
    return np.flatnonzero(first), np.cumsum(first) - 1


def prune_backoff(raw, probs, order, mins, targets):
    """Keep the n-grams seen at least mins[n] times, then the targets[n] of them that matter most
    by the weighted difference criterion (Seymore and Rosenfeld 1996: count times the log ratio of
    the explicit probability to the backoff estimate). Lower orders are pruned first, so each order
    is judged against the final lower model. Backoff weights make each context sum to 1."""
    mask = lambda n: np.uint64((1 << (16 * n)) - 1)  # noqa: E731
    kept = [None] * (order + 1)                 # (codes, p) sorted
    bows = [None] * (order + 1)                 # (ctx codes, bow) sorted
    p1 = probs[1]

    def pbo(n, codes):
        """Backoff-model probability of n-grams (codes) at order n, with what is kept."""
        if n == 1:
            return p1[codes.astype(np.int64)]
        kc, kp = kept[n]
        out = np.empty(len(codes))
        j = lookup(codes, kc)
        hit = j >= 0
        out[hit] = kp[j[hit]]
        miss = ~hit
        if miss.any():
            cm = codes[miss]
            bc, bw = bows[n]
            b = np.ones(len(cm))
            k = lookup(cm >> np.uint64(16), bc)
            b[k >= 0] = bw[k[k >= 0]]
            out[miss] = b * pbo(n - 1, cm & mask(n - 1))
        return out

    def backoff(kp, lo, idx):
        num = 1 - np.add.reduceat(kp, idx)
        den = 1 - np.add.reduceat(lo, idx)
        return np.clip(num, 1e-7, None) / np.clip(den, 1e-7, None)

    for n in range(2, order + 1):
        codes, p = probs[n]
        cnt = raw[n][1]
        keep = cnt >= mins[n]
        kc, kp, kn = codes[keep], p[keep], cnt[keep]
        lo = pbo(n - 1, kc & mask(n - 1))
        idx, gi = groups(kc >> np.uint64(16))
        bow = backoff(kp, lo, idx)
        if targets[n] and len(kc) > targets[n]:
            d = kn * (np.log(kp) - np.log(bow[gi] * lo))
            thr = np.partition(d, len(d) - targets[n])[len(d) - targets[n]]
            keep = d >= thr
            kc, kp, lo = kc[keep], kp[keep], lo[keep]
            idx, gi = groups(kc >> np.uint64(16))
            bow = backoff(kp, lo, idx)
        kept[n] = (kc, kp)
        bows[n] = ((kc >> np.uint64(16))[idx], bow)
        log(f"prune order {n}: kept {len(kc)} of {len(codes)} (min {mins[n]}, target {targets[n]}), "
            f"{len(idx)} contexts, bow median {np.median(bow):.3f}")
    return kept, bows


# ---------------- output ----------------

def fnv64(b):
    """FNV-1a 64 (the engine checks en.words against en.lm with it)."""
    h = 0xcbf29ce484222325
    for x in b:
        h = ((h ^ x) * 0x100000001b3) & 0xFFFFFFFFFFFFFFFF
    return h


def write_lm(path, nv, unk, words_low, p1, kept, bows, order):
    assert order == 4
    # alphabetical ranks: words by their lowercase bytes; <s> and <unk> last
    ids = list(range(1, nv - 1))
    ids.sort(key=lambda i: words_low[i].encode())
    byrank = np.array(ids + [0, unk], dtype=np.uint16)
    rank = np.zeros(nv, dtype=np.uint16)
    rank[byrank.astype(np.int64)] = np.arange(nv, dtype=np.uint16)

    def q(p):
        return np.clip(np.rint(-np.log(np.maximum(p, 1e-30)) * 1000), 0, 65535).astype(np.uint16)

    def qbow(b):
        return np.clip(np.rint(np.log(b) * 1000), -32768, 32767).astype(np.int16)

    q1 = q(p1)
    q1[0] = 65535
    parts = [("q1", q1), ("rank", rank), ("byrank", byrank)]
    ents, bigs = [], []
    for n in range(2, order + 1):
        kc, kp = kept[n]
        bc, bw = bows[n]
        ctx = kc >> np.uint64(16)
        r = rank[(kc & np.uint64(0xFFFF)).astype(np.int64)]
        o = np.lexsort((r, ctx))                # by context, then rank
        ctx, r, pp = ctx[o], r[o], kp[o]
        idx, _ = groups(ctx)
        assert len(bc) == len(idx) and (bc == ctx[idx]).all()
        cnt = np.diff(np.append(idx, len(ctx)))
        e = np.zeros(len(ctx), dtype=[("r", "<u2"), ("q", "<u2")])
        e["r"], e["q"] = r, q(pp)
        ents.append((f"e{n}", e))
        # contexts with more than TOPK successors list their TOPK best (no <unk>), 0xFFFF padded
        big = np.flatnonzero(cnt > TOPK)
        good = byrank[r.astype(np.int64)] != unk
        tops = np.full((len(big), TOPK), 0xFFFF, dtype=np.uint16)
        for j, b in enumerate(big):
            s0, s1 = idx[b], idx[b] + cnt[b]
            sel = np.flatnonzero(good[s0:s1])
            best = sel[np.argsort(-pp[s0:s1][sel], kind="stable")[:TOPK]]
            tops[j, :len(best)] = r[s0:s1][best]
        if n == 2:
            off = np.zeros(nv + 1, np.uint32)
            c = ctx[idx].astype(np.int64)
            n_of = np.zeros(nv, np.int64)
            n_of[c] = cnt
            off[1:] = np.cumsum(n_of)
            b2 = np.ones(nv, np.float32)
            b2[c] = bw
            parts += [("c2off", off), ("c2bow", b2)]
            bigs.append(("b2", c[big].astype(np.uint32)))
        elif n == 3:
            parts += [("c3key", ctx[idx].astype(np.uint32)),
                      ("c3off", np.append(idx, len(ctx)).astype(np.uint32)), ("c3bow", qbow(bw))]
            bigs.append(("b3", big.astype(np.uint32)))
        else:
            k = ctx[idx]
            parts += [("c4lo", (k & np.uint64(0xFFFFFFFF)).astype(np.uint32)),
                      ("c4hi", (k >> np.uint64(32)).astype(np.uint16)),
                      ("c4off", np.append(idx, len(ctx)).astype(np.uint32)), ("c4bow", qbow(bw))]
            bigs.append(("b4", big.astype(np.uint32)))
        bigs.append((f"t{n}", tops))
    parts += ents + bigs
    n3 = len(bows[3][0])
    n4 = len(bows[4][0])
    vhash = fnv64("\n".join(words_low[1:nv - 1]).encode())
    # header: magic, version, nv, unk, order, topk, vhash, n ctx3, n ctx4, number of parts, then the
    # offset and size of each part (order: see the names list)
    hdr_fmt = "<QIIIIIQIII" + "QQ" * len(parts)
    hsize = (struct.calcsize(hdr_fmt) + 63) & ~63
    offs, off = [], hsize
    for _, a in parts:
        offs.append((off, a.nbytes))
        off = (off + a.nbytes + 63) & ~63
    vals = [MAGIC, VERSION, nv, unk, order, TOPK, vhash, n3, n4, len(parts)]
    for o, sz in offs:
        vals += [o, sz]
    with open(path + ".tmp", "wb") as f:
        f.write(struct.pack(hdr_fmt, *vals).ljust(hsize, b"\0"))
        for (o, sz), (_, a) in zip(offs, parts):
            f.seek(o)
            f.write(np.ascontiguousarray(a).tobytes())
        f.truncate(off)
    os.replace(path + ".tmp", path)
    log(f"wrote {path}: {off / 1e6:.1f} MB; " + ", ".join(f"{nm} {sz / 1e6:.2f}" for (nm, _), (o, sz) in zip(parts, offs)))
    return [nm for nm, _ in parts]


def main():
    if len(sys.argv) < 4:
        sys.exit(__doc__)
    src, corp, out = sys.argv[1:4]

    def opt(name, default):
        return sys.argv[sys.argv.index(name) + 1] if name in sys.argv else default
    nwords = int(opt("--words", "60000"))
    assert nwords <= 65000
    mix = {}
    for part in opt("--mix", "tatoeba:0.5,topical:1,oasst:1,soda:0.06").split(","):
        name, w = part.split(":")
        w = float(w)
        mix[name] = (w, 1) if w < 1 else (1.0, int(round(w)))
    mins = [0, 0] + [int(x) for x in opt("--min", "1,2,2").split(",")]
    targets = [0, 0] + [int(float(x)) for x in opt("--size", "1000000,1600000,1200000").split(",")]
    order = 4
    cache = opt("--cache", None)
    if cache:
        os.makedirs(cache, exist_ok=True)
    os.makedirs(out, exist_ok=True)

    ranked, score, display = build_vocab(src, corp, mix, nwords, cache)
    nv = len(ranked) + 2
    unk = nv - 1
    ids = {w: i + 1 for i, w in enumerate(ranked)}
    words_low = ["<s>"] + ranked + ["<unk>"]
    with open(os.path.join(out, "en.words"), "w", encoding="utf-8") as f:
        for lw in ranked:
            f.write(f"{display(lw)}\t{max(1, int(score[lw] * 1e9))}\n")
    vh = hashlib.sha1("\n".join(ranked).encode()).hexdigest()[:12]
    Ts = []
    for name, (frac, rep) in mix.items():
        key = os.path.join(cache, f"tok-{name}-{frac}-{vh}.npy") if cache else None
        if key and os.path.exists(key):
            T = np.load(key)
        else:
            T = tokenise(os.path.join(corp, f"{name}.train.txt"), frac, 1, ids, unk)
            if key:
                np.save(key, T)
        log(f"tokens: {name} {len(T)} x{rep}, unk {np.mean(T == unk):.4f}")
        Ts += [T] * rep
    T = np.concatenate(Ts)
    del Ts
    raw = count_ngrams_exact(T, order)
    del T
    for n in range(1, order + 1):
        log(f"counts order {n}: {len(raw[n][0])} types, {int(raw[n][1].sum())} tokens")
    p0 = np.zeros(nv)
    for w, i in ids.items():
        p0[i] = score[w]
    p0[unk] = p0[1:unk].sum() * 0.01
    p0 /= p0.sum()
    probs, _mod = kneser_ney(raw, order, nv, p0)
    kept, bows = prune_backoff(raw, probs, order, mins, targets)
    write_lm(os.path.join(out, "en.lm"), nv, unk, words_low, probs[1], kept, bows, order)


if __name__ == "__main__":
    main()
