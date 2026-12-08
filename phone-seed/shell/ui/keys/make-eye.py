#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Raster art for the show/hide password button in first-boot setup (setup.js, board task #339): an open eye
(the password is hidden, tap to show it) and a struck-through eye (it is shown, tap to hide it). White on
transparent PNGs that the CSS uses as masks, like make-keys.py (icons are raster, never SVG). Drawn at 4x and
scaled down with Lanczos. Kept apart from make-keys.py so its PNGs are not rewritten.
Run on the Mac: python3 make-eye.py (needs Pillow); the PNGs are committed next to it."""
import math
import os
from PIL import Image, ImageDraw

OUT = os.path.dirname(os.path.abspath(__file__))
SS = 4


def save(img, name, px):
    img = img.resize((px, px), Image.LANCZOS)
    rgba = Image.new("RGBA", (px, px), (255, 255, 255, 0))
    rgba.putalpha(img)
    rgba.save(os.path.join(OUT, name), optimize=True)


def lens(s, cx, cy, half_w, half_h):
    """Points of an almond (two circular arcs meeting at sharp corners left and right)."""
    # circle through (cx - half_w, cy), (cx + half_w, cy), (cx, cy - half_h)
    r = (half_w ** 2 + half_h ** 2) / (2 * half_h)
    a = math.asin(half_w / r)
    top, bot = [], []
    for i in range(0, 61):
        t = -a + 2 * a * i / 60
        top.append((cx + r * math.sin(t), cy + (r - half_h) - r * math.cos(t)))
        bot.append((cx - r * math.sin(t), cy - (r - half_h) + r * math.cos(t)))
    return top + bot


def eye(px=96, off=False):
    s = px * SS
    im = Image.new("L", (s, s), 0)
    d = ImageDraw.Draw(im)
    cx, cy = s / 2, s / 2
    w = int(s * 0.075)
    # outline = outer almond filled, inner almond cut out (no line joints, so no spikes at the corners)
    d.polygon(lens(s, cx, cy, s * 0.45, s * 0.28), fill=255)
    d.polygon(lens(s, cx, cy, s * 0.45 - w * 1.6, s * 0.28 - w), fill=0)
    r = s * 0.13
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=255)
    if off:
        # a slash from top left to bottom right, with a transparent gap beside it so it reads over the outline
        a, b = (s * 0.16, s * 0.14), (s * 0.84, s * 0.86)
        gap = Image.new("L", (s, s), 0)
        ImageDraw.Draw(gap).line([(a[0] + w * 0.9, a[1] - w * 0.9), (b[0] + w * 0.9, b[1] - w * 0.9)], fill=255, width=int(w * 1.4))
        im.paste(0, mask=gap)
        d.line([a, b], fill=255, width=w)
        for p in (a, b):
            d.ellipse([p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2], fill=255)
    save(im, "eye-off.png" if off else "eye.png", px)


if __name__ == "__main__":
    eye()
    eye(off=True)
    print("written: eye.png eye-off.png")
