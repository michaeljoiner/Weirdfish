#!/usr/bin/env python3
"""Generates the raster assets for fp-ui2 (the new fingerprint sensor visuals). PNG only, no SVG.
Usage: python3 -I make-assets.py [OUTDIR] [--accent RRGGBB]   (default OUTDIR: this folder, shell/ui/fp/v2/)
Sprites are baked in the accent colour (CSS masks do not load from file:// and the shell's accent is one value),
so a new accent means re-running this. Panel geometry (1080x2412 panel px): the sensor is 171 px across, and every
effect sprite covers a 240 px box (radius 120, the keep-out circle) around the sensor centre. The disc itself
(radius 85.5) stays empty in the bloom, ripple and sweep sprites, so they can run during a capture; the glyph and
the check sit in the middle and the module hides them while a capture is held."""
import os
import sys
import numpy as np
from PIL import Image

args = sys.argv[1:]
accent = "66ccff"
if "--accent" in args:
    i = args.index("--accent")
    accent = args[i + 1].lstrip("#")
    del args[i:i + 2]
OUT = args[0] if args else os.path.dirname(os.path.abspath(__file__))
os.makedirs(OUT, exist_ok=True)
ACC = np.array([int(accent[i:i + 2], 16) for i in (0, 2, 4)], np.float64)
RED = np.array([255, 90, 95], np.float64)
WHITE = np.array([255, 255, 255], np.float64)
SS = 2  # supersample factor, box-averaged down


def save(name, rgb, alpha):
    """rgb: (3,) or (n,n,3) floats 0..255; alpha: (n,n) floats 0..1. Straight alpha PNG."""
    n = alpha.shape[0]
    img = np.zeros((n, n, 4))
    img[..., :3] = rgb
    img[..., 3] = np.clip(alpha, 0, 1) * 255
    Image.fromarray(img.round().astype(np.uint8), "RGBA").save(os.path.join(OUT, name), optimize=True)


def down(a, n):
    return a.reshape(n, SS, n, SS).mean(axis=(1, 3))


def grid(n):
    """Coordinates in -1..1 across the sprite, supersampled."""
    m = n * SS
    y, x = np.mgrid[0:m, 0:m].astype(np.float64)
    return (x + 0.5 - m / 2) / (m / 2), (y + 0.5 - m / 2) / (m / 2)


# ---- glyph: same loop-pattern field as ui/fp/make-glyph.py, white, alpha = ridges ----
def glyph_alpha(n, ridges, pitch, halfw, r0):
    x, y = grid(n)
    cy = -0.05
    dy = y - cy
    f = np.sqrt((x * (1 - 0.06 * dy)) ** 2 + (np.minimum(dy, 0) * 0.92) ** 2 + (np.maximum(dy, 0) * 0.30) ** 2)
    ang = np.arctan2(dy, x)
    f += 0.018 * np.sin(2.0 * ang + 0.7) * f
    k = (f - r0) / pitch
    idx = np.floor(k + 0.5)
    dist = np.abs(k - idx) * pitch
    px = 2.0 / (n * SS)
    line = np.clip((halfw - dist) / px + 0.5, 0, 1)
    pad = (x / 0.70) ** 2 + (y / 0.90) ** 2
    line *= np.clip((1.0 - pad) / 0.012, 0, 1)
    line *= (idx >= 0) & (idx <= ridges)
    ii = np.clip(idx, 0, ridges)
    nseg = 1 + np.floor(ii / 4)
    phase = np.mod(ii * 0.618034 + 0.37, 1.0)
    u = np.mod((ang + np.pi) / (2 * np.pi) * nseg + phase, 1.0)
    gapw = 0.018 + 0.03 / (ii + 1)
    edge = np.minimum(u, 1 - u)
    gaps = np.clip((edge - gapw / 2) * (2 * np.pi * (ii * pitch + 0.05)) / px + 0.5, 0, 1)
    gaps = np.where(ii == 0, 1.0, gaps)
    a = line * gaps
    # soft fade towards the outer edge so the glyph has no hard outline
    r = np.sqrt((x / 0.70) ** 2 + (y / 0.90) ** 2)
    a *= np.clip((1.0 - r) / 0.35 + 0.35, 0.0, 1.0)
    return down(a, n)


for n in (128, 256, 384):
    save(f"glyph-{n}.png", WHITE, glyph_alpha(n, 11, 0.066, 0.0155, 0.05))
# AOD glyph: fewer, thicker ridges, so it lights fewer pixels (OLED wear) and stays readable when dim
for n in (128, 256):
    save(f"glyph-aod-{n}.png", WHITE, glyph_alpha(n, 6, 0.105, 0.030, 0.06))


# ---- radial sprites (bloom, ripples, sweep) in plain Python: numpy gave wrong or all-zero results for these on this Mac
# (chained temporaries on big arrays inside functions), and a blank ripple looks exactly like "no effect". 256 px sprites
# cover a 240 px box (radius 120 panel px); alpha(rpx, theta) is averaged over SS x SS samples per pixel. ----
import math


def sprite(name, rgb, alpha_fn, n=256):
    vals = []
    for py in range(n):
        for px in range(n):
            tot = 0.0
            for sy in range(SS):
                for sx in range(SS):
                    x = (px + (sx + 0.5) / SS) / n * 2 - 1
                    y = (py + (sy + 0.5) / SS) / n * 2 - 1
                    tot += alpha_fn(math.hypot(x, y) * 120.0, math.atan2(y, x))
            vals.append(max(0, min(255, int(round(tot / (SS * SS) * 255)))))
    a = Image.new("L", (n, n))
    a.putdata(vals)
    im = Image.new("RGBA", (n, n), tuple(int(round(float(c))) for c in rgb) + (0,))
    im.putalpha(a)
    im.save(os.path.join(OUT, name), optimize=True)


def sat(t):
    return max(0.0, min(1.0, t))


# bloom: a soft halo, zero inside r 88 px (the white capture disc is 85.5), peak near 98 px, zero at 120
def bloom_a(r, th):
    if r < 98.0:
        return sat((r - 88.0) / 10.0) ** 2 * 0.9
    return sat(1 - (r - 98.0) / 22.0) ** 1.8 * 0.9


sprite("bloom-256.png", ACC * 0.55 + WHITE * 0.45, bloom_a)


# ripple ring: a soft thin ring near the box edge. CSS scales it from .84 to 1, so its peak travels 98..116 px; alpha is
# exactly zero inside sprite r .87 (88 px at the smallest CSS scale), so it never enters the disc
def ring_a(peak, width):
    def f(r, th):
        u = r / 120.0
        return math.exp(-(((u - peak) / width) ** 2)) * sat((1 - u) / 0.025) * sat((u - 0.87) / 0.03)
    return f


sprite("ripple-256.png", ACC * 0.5 + WHITE * 0.5, ring_a(0.965, 0.05))
sprite("ripple-red-256.png", RED, ring_a(0.955, 0.055))


# scan sweep: an annulus (r 92..118 px) whose brightness trails off over about 110 degrees. Head at angle 0, moving
# clockwise on screen (y down); the tail is behind it (counter-clockwise).
def sweep_a(r, th):
    across = sat((13.0 - abs(r - 105.0)) / 5.0) * (1.0 - 0.25 * sat((r - 92.0) / 26.0))
    back = (-th) % (2 * math.pi)
    tail = sat(1 - back / math.radians(110)) ** 1.6
    return across * tail * 0.95


sprite("sweep-256.png", ACC * 0.4 + WHITE * 0.6, sweep_a)


# ---- unlock check: a rounded polyline drawn with PIL (4x supersampled), plus a faint soft halo ----
# (drawn with ImageDraw because a numpy distance-field version gave wrong results on this Mac)
def check(n):
    from PIL import ImageDraw, ImageFilter
    big = n * 4
    pts = [(0.22, 0.54), (0.43, 0.74), (0.80, 0.30)]
    pts = [(x * big, y * big) for x, y in pts]
    r = 0.062 * big
    core = Image.new("L", (big, big), 0)
    dr = ImageDraw.Draw(core)
    dr.line(pts, fill=255, width=int(2 * r), joint="curve")
    for x, y in pts:
        dr.ellipse((x - r, y - r, x + r, y + r), fill=255)
    halo = core.filter(ImageFilter.GaussianBlur(0.05 * big)).point(lambda v: int(v * 0.55))
    core = core.resize((n, n), Image.LANCZOS)
    halo = halo.resize((n, n), Image.LANCZOS)
    return np.maximum(np.asarray(core, np.float64) / 255, np.asarray(halo, np.float64) / 255 * 0.45)


save("check-192.png", WHITE, check(192))
total = sum(os.path.getsize(os.path.join(OUT, f)) for f in os.listdir(OUT))
print(f"ok: {len(os.listdir(OUT))} files, {total / 1024:.0f} KB in {OUT}")


def validate():
    """Fails loudly on a blank or wrong sprite. Alpha is read back from the PNGs with PIL only (no numpy)."""
    import math
    # (file, scale the CSS draws it at, must have alpha somewhere, must be clear inside this radius in panel px)
    rules = [("bloom-256.png", 1.0, True, 87), ("ripple-256.png", 0.84, True, 87), ("ripple-red-256.png", 0.9, True, 80),
             ("sweep-256.png", 1.0, True, 87), ("check-192.png", 1.0, True, 0), ("glyph-256.png", 1.0, True, 0), ("glyph-aod-256.png", 1.0, True, 0)]
    for name, sc, needs, clear in rules:
        a = Image.open(os.path.join(OUT, name)).split()[3]
        w = a.size[0]
        px = a.load()
        mx_all = a.getextrema()[1]
        mx_in = 0
        if clear:
            for y in range(w):
                for x in range(w):
                    if math.hypot(x + .5 - w / 2, y + .5 - w / 2) / (w / 2) * 120 * sc <= clear:
                        mx_in = max(mx_in, px[x, y])
        ok = (mx_all > 100 or not needs) and mx_in <= 0
        print(f"  {name:20s} max alpha {mx_all:3d}, inside r<={clear}: {mx_in}  {'ok' if ok else 'FAIL'}")
        if not ok:
            sys.exit("sprite check failed: " + name)


validate()
