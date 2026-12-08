#!/usr/bin/env python3
"""Raster assets for the fingerprint sensor UI v3 (board #52, direction A moved toward the Pixel UDFPS on Android 17).
PNG only, Pillow only (no numpy, no SVG). Used by shell/ui/fp-ui2.js and fp-ui2.css.

Usage: python3 -I make-assets.py [--accent RRGGBB]
Writes into this folder (fp/v3/) plus the two shared images one level up: fp/glyph.png (the enrol and Try it hero,
drawn by fp-ui.js glyph(): alpha = ridges, red = fill order core first, green 255) and fp/icon.png (Settings list).
Sprites are baked in the accent colour; a new accent means re-running this.

Geometry, panel px (1080x2412): sensor centre 540,2182, 171 px across; keep-out circle r 120 (fp-ui.js FP_KEEPOUT).
Every sensor sprite covers the 240 x 240 keep-out box. validate() refuses to finish unless:
  - nothing is drawn past r 119.5 in any sensor sprite;
  - the dwell ripple, the enrol track and its segments are empty inside r 88 (they may show beside the white disc,
    though fp-ui2 still keeps them dark until the frame is taken);
  - the print stays within r 109 (an 8 px shake then still ends inside r 118).
unlock-ripple.png is the only sprite that leaves the keep-out: the lock screen plays it after a match only."""
import math
import os
import random
import sys
from PIL import Image, ImageChops, ImageDraw, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
UP = os.path.dirname(HERE)
args = sys.argv[1:]
accent = "66ccff"
if "--accent" in args:
    i = args.index("--accent"); accent = args[i + 1].lstrip("#"); del args[i:i + 2]
ACC = tuple(int(accent[i:i + 2], 16) for i in (0, 2, 4))
TINT = tuple(int(c + (255 - c) * 0.55) for c in ACC)       # a light tone of the accent (Material "primary fixed dim")
ERR = (255, 120, 112)
WHITE = (255, 255, 255)
SS = 4
SIZE = 256                                                 # sensor sprites: 240 panel px at about 1 device px each


class Canvas:
    """Square canvas covering `extent` panel px at `size` px, supersampled SS times; draws alpha only."""

    def __init__(self, size=SIZE, extent=240):
        self.size, self.extent, self.m = size, extent, size * SS
        self.f = self.m / extent
        self.a = Image.new("L", (self.m, self.m), 0)
        self.d = ImageDraw.Draw(self.a)

    def p(self, x, y):
        return (x * self.f + self.m / 2, y * self.f + self.m / 2)

    def line(self, pts, w, v=255):
        """Discs stamped along the path: smooth edges and round caps (Pillow's wide joints come out ragged)."""
        r = w * self.f / 2
        step = max(1.0, r / 4)
        q = [self.p(x, y) for x, y in pts]
        for (x0, y0), (x1, y1) in zip(q, q[1:]):
            n = max(1, int(math.hypot(x1 - x0, y1 - y0) / step))
            for k in range(n + 1):
                x, y = x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n
                self.d.ellipse((x - r, y - r, x + r, y + r), fill=v)

    def dot(self, x, y, rad, v=255):
        cx, cy = self.p(x, y); r = rad * self.f
        self.d.ellipse((cx - r, cy - r, cx + r, cy + r), fill=v)

    def ring(self, r, w, v=255):
        cx, cy = self.p(0, 0); R = r * self.f; W = max(1, round(w * self.f))
        self.d.ellipse((cx - R - W / 2, cy - R - W / 2, cx + R + W / 2, cy + R + W / 2), outline=v, width=W)

    def disc(self, r, v=255):
        cx, cy = self.p(0, 0); R = r * self.f
        self.d.ellipse((cx - R, cy - R, cx + R, cy + R), fill=v)

    def alpha(self):
        return self.a.resize((self.size, self.size), Image.LANCZOS)


def band(size, extent, r_in, r_out):
    c = Canvas(size, extent); c.disc(r_out)
    if r_in > 0:
        c.disc(r_in, 0)
    return c.alpha()


def clamp(a, r_in=0.0, r_out=119.0, extent=240):
    return ImageChops.multiply(a, band(a.size[0], extent, r_in, r_out))


def scale_alpha(a, k):
    return a.point(lambda v: min(255, int(v * k + 0.5)))


def blur(a, px_panel, extent=240):
    return a.filter(ImageFilter.GaussianBlur(px_panel * a.size[0] / extent))


def compose(alpha, color):
    img = Image.new("RGBA", alpha.size, color + (0,)) if isinstance(color, tuple) else color.convert("RGBA")
    img.putalpha(alpha)
    return img


def vgrad(size, c0, c1):
    g = Image.linear_gradient("L").resize((size, size))
    return Image.merge("RGB", [g.point(lambda v, a=a, b=b: int(a + (b - a) * v / 255)) for a, b in zip(c0, c1)])


def save(img, name, where=HERE):
    img.save(os.path.join(where, name), optimize=True)


# ---------------------------------------------------------------- the print
def arc(r, cy, a0, a1, step=0.5):
    """Screen-angle arc in degrees (0 right, 90 down) around (0, cy)."""
    n = max(4, int(abs(a1 - a0) / 180 * math.pi * r / step))
    return [(r * math.cos(math.radians(a0 + (a1 - a0) * k / n)), cy + r * math.sin(math.radians(a0 + (a1 - a0) * k / n))) for k in range(n + 1)]


PRINT = "v2"            # the owner's pick from variants.py (S-whorl unless they chose otherwise)


def print_runs(R):
    """The print at radius R, fill groups 0 (core) .. 4 (outer). Geometry: variants.py (Pixel/Material style, drawn
    from scratch: concentric open arcs, even stroke, round caps, an asymmetric S whorl)."""
    sys.path.insert(0, HERE)                 # python3 -I leaves the script's folder off sys.path
    import variants
    return variants.runs(PRINT, R)


def draw(runs, w, size=SIZE, extent=240, value=None):
    c = Canvas(size, extent)
    for g, pts in runs:
        c.line(pts, w, 255 if value is None else value(g))
    return c.alpha()


def max_r(runs, w):
    return max(math.hypot(x, y) for _, p in runs for x, y in p) + w / 2


def sparkles(c, r_in, r_out, n, rmin, rmax, seed):
    rnd = random.Random(seed)
    for _ in range(n):
        r = r_in + (r_out - r_in) * rnd.random() ** 0.7
        t = rnd.random() * 2 * math.pi
        c.dot(r * math.cos(t), r * math.sin(t), rmin + (rmax - rmin) * rnd.random(), int(140 + 115 * rnd.random()))


def ripple_band(r_in, r_out, color):
    c = Canvas()
    steps = 24
    for k in range(steps):
        t = k / steps
        c.ring(r_in + (r_out - r_in) * t, (r_out - r_in) / steps + 0.6, int(255 * (1 - t) ** 1.6))
    return compose(clamp(blur(c.alpha(), 1.2), 88.5, 119), color)


def build():
    # prints: large (default, about 2x the v1 print across) and Pixel-proportioned, tint / white / error, AOD outline
    for tag, R, w in (("l", 98, 8.6), ("s", 76, 7.0)):
        runs = print_runs(R)
        assert max_r(runs, w) <= 108, (tag, max_r(runs, w))
        a = draw(runs, w)
        save(compose(a, TINT), f"glyph-{tag}.png")
        save(compose(a, WHITE), f"glyph-{tag}-w.png")
        save(compose(a, ERR), f"glyph-{tag}-err.png")
        save(compose(draw(runs, 4.0 if tag == "l" else 3.4), WHITE), f"glyph-{tag}-aod.png")
    # the translucent button (Android 17 QPR2): soft light-on-dark disc, faint top-lit edge
    c = Canvas(); c.disc(114)
    img = compose(clamp(scale_alpha(c.alpha(), 0.30), 0, 116), vgrad(SIZE, (64, 70, 86), (24, 26, 34)))
    e = Canvas(); e.ring(113.4, 1.4)
    img.alpha_composite(compose(clamp(scale_alpha(e.alpha(), 0.35), 0, 116), vgrad(SIZE, (255, 255, 255), (120, 130, 150))))
    save(img, "disc.png")
    # dwell ripple: accent band with sparkles, r 89.5..119
    d = ripple_band(89, 119, ACC)
    s = Canvas(); sparkles(s, 92, 117, 170, 0.6, 1.5, 7)
    d.alpha_composite(compose(clamp(s.alpha(), 88.5, 119), (235, 248, 255)))
    d.putalpha(clamp(d.getchannel("A"), 89.5, 119))
    save(d, "dwell.png")
    # enrol progress ring: dim track, and one butt-ended 7.5 degree segment (the module rotates 48 copies)
    t = Canvas(); t.ring(110, 6)
    save(compose(clamp(scale_alpha(t.alpha(), 0.22), 88.5, 119), WHITE), "track.png")
    sg = Canvas()
    for x, y in arc(110, 0, -90, -82.3, 0.3):
        sg.dot(x, y, 3.0)
    wedge = Canvas()
    wedge.d.polygon([wedge.p(x, y) for x, y in [(0, 0)] + arc(130, 0, -90, -82.4, 0.5)], fill=255)
    save(compose(ImageChops.multiply(clamp(sg.alpha(), 88.5, 119), wedge.alpha()), ACC), "seg.png")
    # check (confirm sheet, enrol, Try it)
    ck = Canvas()
    ck.line([(-34.2, 1.9), (-10.5, 25.6), (36.1, -23.8)], 11.5)
    save(compose(ck.alpha(), WHITE), "check.png")
    # the lock screen's unlock ripple: 1024 px for 1000 panel px, scaled up from the sensor after a match
    u = Canvas(1024, 1000)
    for k in range(36):
        tt = k / 36
        u.ring(420 + 70 * tt, 2.4, int(255 * tt ** 2.2))
    sparkles(u, 430, 492, 260, 1.2, 3.2, 11)
    save(compose(blur(u.alpha(), 2.5, 1000), TINT), "unlock-ripple.png")
    # shared: fp/glyph.png for fp-ui.js glyph() (alpha ridges, red = fill order core first, green 255), 512 px
    runs = print_runs(98)
    a = draw(runs, 8.6, 512)
    order = draw(runs, 8.6, 512, value=lambda g: int(25 + g * 55))      # 25, 80, 135, 190, 245
    # the order channel is antialiased against 0 at the stroke edges: a dilated copy keeps each edge in its group
    r_ch = order.filter(ImageFilter.MaxFilter(5))
    hero = Image.merge("RGBA", (r_ch, Image.new("L", a.size, 255), Image.new("L", a.size, 255), a))
    save(hero, "glyph.png", UP)
    # Settings list icon: the print, heavier strokes so it reads at 30 CSS px, white (the row dims it to .75)
    save(compose(draw(print_runs(100), 13.0, 256), WHITE), "icon.png", UP)


EFFECTS = ("dwell", "track", "seg")


def validate():
    lines, bad = [], []
    for n in sorted(os.listdir(HERE)):
        if not n.endswith(".png"):
            continue
        im = Image.open(os.path.join(HERE, n)); a = im.getchannel("A")
        if a.getbbox() is None:
            bad.append(f"{n}: blank"); continue
        if n.startswith("unlock"):
            lines.append(f"{n}: full-screen, after a match only"); continue
        s = im.size[0]; c = s / 2; px = a.load()
        out_n = in_n = 0; mr = 0.0
        for y in range(s):
            for x in range(s):
                v = px[x, y]
                if not v:
                    continue
                r = math.hypot(x + 0.5 - c, y + 0.5 - c) * 240 / s
                out_n += r > 119.5
                in_n += n.startswith(EFFECTS) and r < 88
                if v > 8:
                    mr = max(mr, r)
        msg = f"{n}: past r119.5 {out_n} px" + (f", inside r88 {in_n} px" if n.startswith(EFFECTS) else "") + f", drawn to r {mr:.1f}"
        if (n.startswith("glyph") and mr > 109) or out_n or in_n:
            bad.append(msg)
        lines.append(msg)
    if bad:
        raise SystemExit("FAILED keep-out validation:\n" + "\n".join(bad))
    return lines


if __name__ == "__main__":
    build()
    rep = validate()
    print("\n".join(rep)); print("ALL PASS")
