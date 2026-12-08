#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Read the lux-keyed stock tables exported by kernel/drafts/camera/more-sensors/decode_tuning.py
(`--export port/tmp/tuning/<module>`, one text file per table, a header line with the trigger
ranges) for make_tuning.py --lux. Only numbers are read; see kernel/drafts/camera/TUNING.md.

Trigger filter: the default branch of every outer level (custom trigger 0, DRC gain 1, IPE gamma
t1000 0). The innermost lux_idx and cct ranges are kept, because the IPA interpolates over them
the way the stock trigger trees do (inside a range: that table; in the gap between two ranges:
a linear blend; outside: the nearest).
"""
import glob
import os
import re

KV = re.compile(r"(\w+)=([-\d.]+)\.\.([-\d.]+)")


def triggers(header):
    """'a=1..2 b=3..4' -> dict; a repeated key keeps the last (innermost) range."""
    out = {}
    for k, lo, hi in KV.findall(header):
        out[k] = (float(lo), float(hi))
    return out


def default_branch(t):
    if "custom" in t and t["custom"][0] != 0:
        return False
    if "t1000" in t and t["t1000"][0] != 0:
        return False
    if "drc_gain" in t and not (t["drc_gain"][0] <= 1.0 <= t["drc_gain"][1]):
        return False
    return True


def lsc_tables(d):
    """[{lux, cct, r, g, b}] from lsc41_ife_NN.txt; g = mean of Gr and Gb."""
    out = []
    for f in sorted(glob.glob(os.path.join(d, "lsc41_ife_*.txt"))):
        lines = open(f).read().split("\n")
        t = triggers(lines[0])
        if not default_branch(t) or "lux_idx" not in t:
            continue
        ch, cur = {}, None
        for l in lines[1:]:
            m = re.match(r"# channel (\w+)", l)
            if m:
                cur = m.group(1)
                ch[cur] = []
            elif l and not l.startswith("#") and cur:
                ch[cur] += [float(x) for x in l.split()]
        if any(len(ch.get(c, [])) != 221 for c in ("R", "Gr", "Gb", "B")):
            continue
        g = [(a + b) / 2 for a, b in zip(ch["Gr"], ch["Gb"])]
        out.append({"lux": t["lux_idx"], "cct": t.get("cct", (1, 10000)),
                    "r": ch["R"], "g": g, "b": ch["B"]})
    out.sort(key=lambda e: (e["lux"][0], e["cct"][0]))
    return out


def ccm_tables(d):
    """[{lux, cct, m}] from cc13_ife.txt, or cc13_ipe.txt when the IFE copy has one matrix."""
    def read(name):
        p = os.path.join(d, name)
        if not os.path.exists(p):
            return []
        out, seen = [], set()
        for l in open(p):
            if l.startswith("#") or "|" not in l:
                continue
            head, vals = l.split("|", 1)
            t = triggers(head)
            if not default_branch(t) or "lux_idx" not in t:
                continue
            key = (t["lux_idx"], t.get("cct", (1, 10000)))
            if key in seen:          # some files list the tree twice
                continue
            seen.add(key)
            v = [float(x) for x in vals.split()]
            out.append({"lux": key[0], "cct": key[1], "m": v[:9]})
        return out
    ife = read("cc13_ife.txt")
    if len(ife) <= 1:
        ipe = read("cc13_ipe.txt")
        if len(ipe) > len(ife):
            return ipe, "cc13_ipe_v2"
    return ife, "cc13_ife_v2"


def gamma_tables(d):
    """[{lux, lut}] from gamma15_ipe_NN.txt (the IPE output curve, 257 entries of 10 bit,
    G column), default branch only."""
    out = []
    for f in sorted(glob.glob(os.path.join(d, "gamma15_ipe_*.txt"))):
        lines = open(f).read().split("\n")
        t = triggers(lines[0])
        if not default_branch(t) or "lux_idx" not in t:
            continue
        g = [float(l.split()[2]) for l in lines[1:] if l and not l.startswith("#")]
        if len(g) != 257:
            continue
        out.append({"lux": t["lux_idx"], "lut": [x / 1023.0 for x in g]})
    out.sort(key=lambda e: e["lux"][0])
    # identical lux ranges (other trigger levels): keep the first
    uniq, seen = [], set()
    for e in out:
        if e["lux"] not in seen:
            seen.add(e["lux"])
            uniq.append(e)
    return uniq


def black_levels(d):
    """[(gain, [R, Gr, Gb, B])] in 10-bit codes from blacklevel_ife.txt, gain = range midpoint."""
    out = []
    p = os.path.join(d, "blacklevel_ife.txt")
    if not os.path.exists(p):
        return out
    for l in open(p):
        if l.startswith("#") or "|" not in l:
            continue
        head, vals = l.split("|", 1)
        t = triggers(head)
        if not default_branch(t) or "gain" not in t:
            continue
        lo, hi = t["gain"]
        out.append(((lo + hi) / 2 if hi < 150 else lo, [float(x) for x in vals.split()][:4]))
    out.sort()
    return out


def noise_tables(d):
    """[(gain, sigma[64])]: noise standard deviation (12-bit units) against luma (12-bit / 64)
    from bpcabf41_ife.txt (8 header floats, then the 64-entry table)."""
    out = []
    p = os.path.join(d, "bpcabf41_ife.txt")
    if not os.path.exists(p):
        return out
    for l in open(p):
        if l.startswith("#") or "|" not in l:
            continue
        head, vals = l.split("|", 1)
        t = triggers(head)
        if not default_branch(t):
            continue
        v = [float(x) for x in vals.split()]
        if len(v) < 72:
            continue
        lo, hi = t.get("gain", (1, 1))
        out.append(((lo + hi) / 2 if hi < 150 else lo, v[8:72]))
    out.sort()
    return out
