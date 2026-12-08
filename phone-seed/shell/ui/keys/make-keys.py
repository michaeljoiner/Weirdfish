#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Raster art for the passcode keys (passcode.js, passcode.css): white on transparent PNGs that the CSS uses as
masks, so one image takes any colour (the lock screen's white, Settings' theme text). Drawn at 4x and scaled down
with Lanczos for clean edges. No SVG on the passcode screens (owner's rule for this task, 2026-11-04).
Run on the Mac: python3 make-keys.py (needs Pillow); the PNGs are committed next to it."""
import math
import os
from PIL import Image, ImageDraw, ImageFilter

OUT = os.path.dirname(os.path.abspath(__file__))
SS = 4                      # supersampling


def canvas(px):
    return Image.new("L", (px * SS, px * SS), 0)


def save(img, name, px):
    img = img.resize((px, px), Image.LANCZOS)
    rgba = Image.new("RGBA", (px, px), (255, 255, 255, 0))
    rgba.putalpha(img)
    rgba.save(os.path.join(OUT, name), optimize=True)


def glow(px=256):
    """The press glow: a soft disc that fades out, a little brighter near the rim of the key."""
    im = Image.new("L", (px, px), 0)
    c = (px - 1) / 2
    data = []
    for y in range(px):
        for x in range(px):
            r = math.hypot(x - c, y - c) / c
            a = 0.0
            if r < 1:
                a = (1 - r) ** 1.6 * 0.85 + math.exp(-((r - 0.62) / 0.12) ** 2) * 0.35
            data.append(int(max(0, min(1, a)) * 255))
    im.putdata(data)
    rgba = Image.new("RGBA", (px, px), (255, 255, 255, 0))
    rgba.putalpha(im.filter(ImageFilter.GaussianBlur(2)))
    rgba.save(os.path.join(OUT, "glow.png"), optimize=True)


def back(px=96):
    """Delete: a tag shape pointing left with an x in it."""
    im = canvas(px)
    d = ImageDraw.Draw(im)
    s = px * SS
    w = s * 0.075
    l, r, t, b, tip = s * 0.10, s * 0.90, s * 0.24, s * 0.76, s * 0.34
    pts = [(tip, t), (r, t), (r, b), (tip, b), (l, s / 2)]
    d.line(pts + [pts[0]], fill=255, width=int(w), joint="curve")
    for p in pts:
        d.ellipse([p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2], fill=255)
    cx, cy, k = s * 0.60, s / 2, s * 0.11
    d.line([(cx - k, cy - k), (cx + k, cy + k)], fill=255, width=int(w))
    d.line([(cx - k, cy + k), (cx + k, cy - k)], fill=255, width=int(w))
    save(im, "back.png", px)


def shift(px=96, on=False):
    """Shift: an outlined arrow up; filled when caps are on."""
    im = canvas(px)
    d = ImageDraw.Draw(im)
    s = px * SS
    pts = [(s * 0.5, s * 0.14), (s * 0.86, s * 0.52), (s * 0.66, s * 0.52), (s * 0.66, s * 0.84),
           (s * 0.34, s * 0.84), (s * 0.34, s * 0.52), (s * 0.14, s * 0.52)]
    if on:
        d.polygon(pts, fill=255)
    w = s * 0.07
    d.line(pts + [pts[0]], fill=255, width=int(w), joint="curve")
    for p in pts:
        d.ellipse([p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2], fill=255)
    save(im, "shift-on.png" if on else "shift.png", px)


def enter(px=96):
    """Done: an arrow right (the unlock key of the letter keyboard)."""
    im = canvas(px)
    d = ImageDraw.Draw(im)
    s = px * SS
    w = s * 0.085
    d.line([(s * 0.16, s / 2), (s * 0.80, s / 2)], fill=255, width=int(w))
    d.line([(s * 0.56, s * 0.26), (s * 0.82, s / 2), (s * 0.56, s * 0.74)], fill=255, width=int(w), joint="curve")
    for p in [(s * 0.16, s / 2), (s * 0.56, s * 0.26), (s * 0.82, s / 2), (s * 0.56, s * 0.74)]:
        d.ellipse([p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2], fill=255)
    save(im, "enter.png", px)


def padlock(px=96, open_=False):
    """The header glyph: a padlock, closed, or open for the moment of the unlock."""
    im = canvas(px)
    d = ImageDraw.Draw(im)
    s = px * SS
    w = s * 0.085
    bx0, by0, bx1, by1 = s * 0.20, s * 0.44, s * 0.80, s * 0.90
    d.rounded_rectangle([bx0, by0, bx1, by1], radius=s * 0.11, fill=255)
    cx, r = s / 2, s * 0.19
    top = s * 0.12
    if open_:
        cx += s * 0.0
        shift_up = s * 0.08
        d.arc([cx - r, top - shift_up, cx + r, top + 2 * r - shift_up], 180, 360, fill=255, width=int(w))
        d.line([(cx - r + w / 2, top + r - shift_up), (cx - r + w / 2, by0 - s * 0.14)], fill=255, width=int(w))
        d.line([(cx + r - w / 2, top + r - shift_up), (cx + r - w / 2, by0)], fill=255, width=int(w))
    else:
        d.arc([cx - r, top, cx + r, top + 2 * r], 180, 360, fill=255, width=int(w))
        d.line([(cx - r + w / 2, top + r), (cx - r + w / 2, by0)], fill=255, width=int(w))
        d.line([(cx + r - w / 2, top + r), (cx + r - w / 2, by0)], fill=255, width=int(w))
    # keyhole cut out
    d.ellipse([cx - s * 0.05, s * 0.58, cx + s * 0.05, s * 0.68], fill=0)
    d.rectangle([cx - s * 0.022, s * 0.63, cx + s * 0.022, s * 0.76], fill=0)
    save(im, "lock-open.png" if open_ else "lock.png", px)


if __name__ == "__main__":
    glow()
    back()
    shift()
    shift(on=True)
    enter()
    padlock()
    padlock(open_=True)
    print("written:", sorted(f for f in os.listdir(OUT) if f.endswith(".png")))
