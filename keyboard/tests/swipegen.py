"""Synthetic glide paths for tests: a finger path through the key centers of a word, with
Gaussian aim error at each letter, rounded corners (Chaikin smoothing) and dense sampling,
like the touch samples the window collects."""
import math
import random


def chaikin(pts, rounds=2):
    for _ in range(rounds):
        out = [pts[0]]
        for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
            out.append((0.75 * x0 + 0.25 * x1, 0.75 * y0 + 0.25 * y1))
            out.append((0.25 * x0 + 0.75 * x1, 0.25 * y0 + 0.75 * y1))
        out.append(pts[-1])
        pts = out
    return pts


def round_corners(pts, r):
    """Cut each corner with a quadratic curve starting r px before it and ending r px after."""
    if len(pts) < 3:
        return pts
    out = [pts[0]]
    for a, b, c in zip(pts, pts[1:], pts[2:]):
        def toward(p, q, d):
            L = math.hypot(q[0] - p[0], q[1] - p[1]) or 1
            d = min(d, L / 2)
            return (p[0] + (q[0] - p[0]) * d / L, p[1] + (q[1] - p[1]) * d / L)
        s, e = toward(b, a, r), toward(b, c, r)
        for i in range(9):
            t = i / 8
            out.append(((1 - t) ** 2 * s[0] + 2 * (1 - t) * t * b[0] + t * t * e[0],
                        (1 - t) ** 2 * s[1] + 2 * (1 - t) * t * b[1] + t * t * e[1]))
    out.append(pts[-1])
    return out


def densify(pts, step=3.0):
    out = [pts[0]]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        d = math.hypot(x1 - x0, y1 - y0)
        n = max(1, int(d / step))
        for i in range(1, n + 1):
            out.append((x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n))
    return out


def swipe(word, centers, key_w, sigma=0.22, rng=None, corner=0.6):
    rng = rng or random.Random(1)
    pts = []
    last = None
    for ch in word.lower():
        if ch not in centers or ch == last:
            continue
        cx, cy = centers[ch]
        pts.append((cx + rng.gauss(0, sigma * key_w), cy + rng.gauss(0, sigma * key_w)))
        last = ch
    if len(pts) == 1:
        pts.append((pts[0][0] + 1, pts[0][1]))
    return densify(round_corners(pts, corner * key_w))


def swipe_human(word, centers, key_w, rng=None, sigma=0.25, hz=120.0):
    """A finger-like glide: aim error at each letter, start and end up to 0.4 key off, corners cut
    with a random radius, overshoot past sharp turns, speed that drops near the letters and
    turns, samples at the touchscreen rate (about 120 Hz) with a little sensor jitter."""
    rng = rng or random.Random(1)
    via = []
    last = None
    for ch in word.lower():
        if ch not in centers or ch == last:
            continue
        cx, cy = centers[ch]
        via.append((cx + rng.gauss(0, sigma * key_w), cy + rng.gauss(0, sigma * key_w)))
        last = ch
    if not via:
        return []
    if len(via) == 1:
        via.append((via[0][0] + 1, via[0][1]))
    # start and end a little off the first and last key
    for i in (0, -1):
        a = rng.uniform(0, 2 * math.pi)
        r = rng.uniform(0, 0.4) * key_w
        via[i] = (via[i][0] + r * math.cos(a), via[i][1] + r * math.sin(a))
    # overshoot past sharp turns
    pts = [via[0]]
    for a, b, c in zip(via, via[1:], via[2:]):
        ux, uy = b[0] - a[0], b[1] - a[1]
        vx, vy = c[0] - b[0], c[1] - b[1]
        lu, lv = math.hypot(ux, uy) or 1, math.hypot(vx, vy) or 1
        cos = (ux * vx + uy * vy) / (lu * lv)
        if cos < 0.3 and rng.random() < 0.6:
            o = rng.uniform(0.1, 0.35) * key_w
            pts.append((b[0] + ux / lu * o, b[1] + uy / lu * o))
        else:
            pts.append(b)
    pts.append(via[-1])
    path = densify(round_corners(pts, rng.uniform(0.4, 1.0) * key_w), step=1.0)
    # speed: slow near the via points, fast between; integrate time and sample at hz
    base = rng.uniform(14, 24) * key_w          # px per second at full speed
    out, t_next, t = [path[0]], 1.0 / hz, 0.0
    for (x0, y0), (x1, y1) in zip(path, path[1:]):
        d = math.hypot(x1 - x0, y1 - y0)
        near = min(math.hypot(x1 - vx_, y1 - vy_) for vx_, vy_ in via) / key_w
        v = base * (0.35 + min(1.0, near))
        t += d / v
        while t >= t_next:
            out.append((x1 + rng.gauss(0, 0.6), y1 + rng.gauss(0, 0.6)))
            t_next += 1.0 / hz
    out.append(path[-1])
    # touch down and lift: a few nearly still samples at both ends
    out = [out[0]] * rng.randint(1, 3) + out + [out[-1]] * rng.randint(0, 2)
    return out
