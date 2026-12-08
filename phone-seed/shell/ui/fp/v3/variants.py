#!/usr/bin/env python3
"""#52 print variants in the Material/Pixel fingerprint style, drawn from scratch (no traced Google paths):
concentric open arcs around a low centre, even stroke, rounded caps, gaps, an asymmetric inner whorl.
Each variant() returns runs [(group, points)] in panel px around the sensor centre; group = fill order (0 core).
Imported by make-pixel.py and by the seed generator copy."""
import math


def arc(cx, cy, r, a0, a1, step=0.5):
    """Screen angles in degrees (0 right, 90 down, 270 up), a0 -> a1 in either direction."""
    n = max(4, int(abs(a1 - a0) / 180 * math.pi * r / step))
    return [(cx + r * math.cos(math.radians(a0 + (a1 - a0) * k / n)), cy + r * math.sin(math.radians(a0 + (a1 - a0) * k / n))) for k in range(n + 1)]


def bez(p0, p1, p2, p3, step=0.5):
    L = sum(math.dist(a, b) for a, b in ((p0, p1), (p1, p2), (p2, p3)))
    n = max(6, int(L / step))
    out = []
    for k in range(n + 1):
        t = k / n; u = 1 - t
        out.append((u**3 * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t**3 * p3[0],
                    u**3 * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t**3 * p3[1]))
    return out


def scaled(runs, k, dy=0.0):
    return [(g, [(x * k, y * k + dy) for x, y in p]) for g, p in runs]


def v1():
    """Arcs: five open concentric arcs around a low centre, each ending at its own angle (the gaps fall on a slant),
    the inner ones reaching further down the left, and a core that drops and sweeps right."""
    cx, cy = 0, 16
    return [
        (4, arc(cx, cy, 94, 228, 312)),
        (4, arc(cx, cy, 76, 200, 296)), (4, arc(cx, cy, 76, 310, 340)),
        (3, arc(cx, cy, 58, 166, 284)), (3, arc(cx, cy, 58, 300, 372)),
        (2, arc(cx, cy, 40, 146, 236)), (2, arc(cx, cy, 40, 252, 362)),
        (1, arc(cx, cy, 22, 186, 352)),
        (0, bez((0, cy - 6), (0, cy + 18), (6, cy + 42), (28, cy + 58))),
    ]


def v2():
    """S-whorl: the inner ridge runs up from the bottom, over the core, hooks down and up on the right and becomes the
    wide ridge that falls down the left; a loop with a long left leg and a short right one sits between; two brows."""
    cx, cy = 0, 18
    ra, rb, rc = 20, 38, 58
    hx, hr = (ra + rc) / 2, (rc - ra) / 2
    s = [
        (4, arc(cx, cy, 96, 222, 318)),                                            # brow
        (4, arc(cx, cy, 78, 198, 342)),                                            # second brow
        (2, bez((-14, cy + 62), (-34, cy + 46), (-rb, cy + 22), (-rb, cy))[:-1] + arc(cx, cy, rb, 180, 369)),   # loop
    ]
    p = bez((12, cy + 70), (-6, cy + 52), (-ra, cy + 26), (-ra, cy))[:-1]       # up from the bottom
    p += arc(cx, cy, ra, 180, 360)[:-1]                                           # over the core
    p += arc(hx, cy, hr, 180, 0)[:-1]                                             # the hook: a U on the right
    p += arc(cx, cy, rc, 360, 150)                                                # up, over, down the left
    s.append((1, p))
    s.append((0, bez((0, cy - 2), (0, cy + 16), (8, cy + 34), (26, cy + 44))))  # core J
    return s


def v3():
    """Spiral: a 1.3-turn spiral core, three open arcs around it with gaps, a brow."""
    cx, cy = 0, 14
    sp = []
    a0, turns = 90, 1.3
    n = 400
    for k in range(n + 1):
        t = k / n
        a = a0 + 360 * turns * t
        r = 6 + 30 * t
        sp.append((cx + r * math.cos(math.radians(a)), cy + r * math.sin(math.radians(a))))
    return [
        (4, arc(cx, cy, 88, 224, 316)),
        (3, arc(cx, cy, 70, 186, 268)), (3, arc(cx, cy, 70, 284, 356)),
        (2, arc(cx, cy, 52, 160, 300)), (2, arc(cx, cy, 52, 316, 388)),
        (0, sp),
    ]


VARIANTS = {"v1": v1, "v2": v2, "v3": v3}


def runs(name, R=98.0):
    """Scaled so the farthest drawn point sits at about R - stroke/2."""
    raw = VARIANTS[name]()
    far = max(math.hypot(x, y) for _, p in raw for x, y in p)
    return scaled(raw, (R - 5) / far)
