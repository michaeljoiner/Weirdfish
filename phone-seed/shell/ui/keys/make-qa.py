#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Raster art for the lock screen's quick actions (lock.js, lock.css; issue #986, board #59): the flashlight and the
camera, white on transparent PNGs that the CSS uses as masks, like make-keys.py (no SVG on the lock screen, owner's
rule 2026-11-04). Drawn at 4x and scaled down with Lanczos. Kept apart from make-keys.py so its PNGs are not rewritten.
Run on the Mac: python3 make-qa.py (needs Pillow); the PNGs are committed next to it."""
import os
from PIL import Image, ImageDraw

OUT = os.path.dirname(os.path.abspath(__file__))
SS = 4


def canvas(px):
    return Image.new("L", (px * SS, px * SS), 0)


def save(img, name, px):
    img = img.resize((px, px), Image.LANCZOS)
    rgba = Image.new("RGBA", (px, px), (255, 255, 255, 0))
    rgba.putalpha(img)
    rgba.save(os.path.join(OUT, name), optimize=True)


def dot(d, p, w):
    d.ellipse([p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2], fill=255)


def torch(px=96, on=False):
    """A flashlight standing up: a wide head on top, a taper, a long handle with the switch cut out of it.
    Lit: the same shape filled, with three short rays over the head."""
    im = canvas(px)
    d = ImageDraw.Draw(im)
    s = px * SS
    w = s * 0.07
    head_t = s * (0.28 if on else 0.14)
    hx0, hx1 = s * 0.30, s * 0.70           # head
    nx0, nx1 = s * 0.40, s * 0.60           # handle
    head_b = head_t + s * 0.12
    taper_b = head_b + s * 0.13
    bottom = s * 0.90
    pts = [(hx0, head_t), (hx1, head_t), (hx1, head_b), (nx1, taper_b), (nx1, bottom), (nx0, bottom), (nx0, taper_b), (hx0, head_b)]
    if on:
        d.polygon(pts, fill=255)
    d.line(pts + [pts[0]], fill=255, width=int(w), joint="curve")
    for p in pts:
        dot(d, p, w)
    d.line([(hx0, head_b), (hx1, head_b)], fill=255, width=int(w * 0.8))
    # the switch: a small slot in the handle (cut out of the filled one)
    cx, sy = s / 2, taper_b + s * 0.10
    sw, sh = s * 0.035, s * 0.07
    d.rounded_rectangle([cx - sw, sy, cx + sw, sy + sh], radius=sw, fill=0 if on else 255)
    if on:
        for a, b in [((s * 0.50, s * 0.06), (s * 0.50, s * 0.17)), ((s * 0.27, s * 0.11), (s * 0.33, s * 0.20)),
                     ((s * 0.73, s * 0.11), (s * 0.67, s * 0.20))]:
            d.line([a, b], fill=255, width=int(w * 0.85))
            dot(d, a, w * 0.85)
            dot(d, b, w * 0.85)
    save(im, "torch-on.png" if on else "torch.png", px)


def camera(px=96):
    """A camera body seen from the back: a rounded box with a raised hump on top and the lens as a ring."""
    im = canvas(px)
    d = ImageDraw.Draw(im)
    s = px * SS
    w = s * 0.07
    x0, y0, x1, y1 = s * 0.12, s * 0.30, s * 0.88, s * 0.80
    d.rounded_rectangle([x0, y0, x1, y1], radius=s * 0.10, outline=255, width=int(w))
    # the hump over the lens, joined to the top edge
    hx0, hx1, ht = s * 0.36, s * 0.64, s * 0.19
    d.line([(hx0 - s * 0.04, y0 + w / 2), (hx0, ht), (hx1, ht), (hx1 + s * 0.04, y0 + w / 2)], fill=255, width=int(w), joint="curve")
    for p in [(hx0, ht), (hx1, ht)]:
        dot(d, p, w)
    # the lens
    cx, cy, r = s / 2, s * 0.555, s * 0.145
    d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=255, width=int(w))
    save(im, "camera.png", px)


def flip(px=96):
    """Switch camera: two arrows chasing each other round a circle (the top one right, the bottom one left)."""
    im = canvas(px)
    d = ImageDraw.Draw(im)
    s = px * SS
    w = s * 0.075
    c, r = s / 2, s * 0.30
    box = [c - r, c - r, c + r, c + r]
    d.arc(box, 200, 330, fill=255, width=int(w))
    d.arc(box, 20, 150, fill=255, width=int(w))
    import math
    for ang, sign in [(330, 1), (150, 1)]:
        a = math.radians(ang)
        tip = (c + r * math.cos(a), c + r * math.sin(a))
        # tangent direction of travel (clockwise in screen space: increasing angle)
        tx, ty = -math.sin(a), math.cos(a)
        nx, ny = math.cos(a), math.sin(a)
        L = s * 0.13
        p1 = (tip[0] + tx * L * 0.9, tip[1] + ty * L * 0.9)
        b1 = (tip[0] - nx * L * 0.55, tip[1] - ny * L * 0.55)
        b2 = (tip[0] + nx * L * 0.55, tip[1] + ny * L * 0.55)
        d.polygon([p1, b1, b2], fill=255)
    save(im, "flip.png", px)


if __name__ == "__main__":
    torch()
    torch(on=True)
    camera()
    flip()
    print("written: torch.png torch-on.png camera.png flip.png")
