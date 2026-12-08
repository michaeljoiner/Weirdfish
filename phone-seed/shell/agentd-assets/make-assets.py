#!/usr/bin/env python3
# Makes the phone-use agent's overlay pictures (shell/agentd.py): raster PNGs only, no SVG.
# Run on a machine with Pillow and numpy (the Mac): python3 make-assets.py [outdir]
# Output (premultiplied-safe straight alpha, sRGB):
#   cursor.png  160x160  the agent's finger: a bright core in a soft two-colour glow
#   ring.png    256x256  tap ripple: a thin bright ring with a soft outer bloom
#   dot.png      64x64   trail and swipe-path dot: soft round glow
#   edge.png      8x96   screen-edge glow strip (stretched along each edge while the agent drives)
#   press.png   160x160  the core while pressed: smaller, whiter
#   pointer.png 160x160  the agent's pointer (board #101): a white arrow with a dark outline in a violet-cyan glow,
#                        its tip at the centre of the picture (drawn centred on the touch point)
#   pointer-press.png    the same, a little smaller with a brighter glow, while the finger is down
#   glowstrip.png 2048x32 the screen-edge glow: violet, blue, cyan, pink repeating every 512 px along it, bright at the
#                        screen edge (y=0) and fading inward; drawn sliding along each edge (one texture per edge)
import os
import sys

import numpy as np
from PIL import Image

OUT = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.abspath(__file__))
# Agent colours: violet into cyan, so it never looks like the owner's own touch or the theme accent.
VIOLET = np.array([168, 120, 255], float)
CYAN = np.array([90, 220, 255], float)
WHITE = np.array([255, 255, 255], float)


def grid(n):
    c = (n - 1) / 2.0
    y, x = np.mgrid[0:n, 0:n]
    r = np.hypot(x - c, y - c) / c       # 0 at the centre, 1 at the edge
    ang = np.arctan2(y - c, x - c)
    return r, ang


def save(rgb, a, name):
    a = np.clip(a, 0, 1)
    img = np.dstack([np.clip(rgb, 0, 255), a * 255]).astype(np.uint8)
    Image.fromarray(img, "RGBA").save(os.path.join(OUT, name), optimize=True)


def cursor(n=160, core=0.2, name="cursor.png", white=0.0):
    r, ang = grid(n)
    t = (np.sin(ang * 1.0 + 0.6) + 1) / 2                 # colour sweeps across the glow
    col = VIOLET[None, None, :] * (1 - t[..., None]) + CYAN[None, None, :] * t[..., None]
    glow = np.exp(-((r / 0.62) ** 2) * 1.6) * 0.95         # soft halo
    rim = np.exp(-(((r - core - 0.035) / 0.03) ** 2)) * 0.9   # bright rim around the core
    inner = 1.0 / (1 + np.exp((r - core) / 0.012))         # solid core
    a = np.maximum(glow * (r < 1), np.maximum(rim, inner))
    mix = np.clip(inner * (0.55 + white) + rim * 0.35, 0, 1)[..., None]
    rgb = col * (1 - mix) + WHITE[None, None, :] * mix
    save(rgb, a, name)


def ring(n=256):
    r, ang = grid(n)
    t = (np.sin(ang + 1.2) + 1) / 2
    col = VIOLET[None, None, :] * (1 - t[..., None]) + CYAN[None, None, :] * t[..., None]
    band = np.exp(-(((r - 0.82) / 0.035) ** 2))
    bloom = np.exp(-(((r - 0.80) / 0.14) ** 2)) * 0.45
    a = np.maximum(band, bloom) * (r < 1)
    mix = (band * 0.45)[..., None]
    save(col * (1 - mix) + WHITE * mix, a, "ring.png")


def dot(n=64):
    r, _ = grid(n)
    a = np.exp(-((r / 0.5) ** 2) * 2.5) * (r < 1)
    col = VIOLET * 0.4 + CYAN * 0.6
    mix = np.exp(-((r / 0.2) ** 2))[..., None] * 0.6
    save(np.broadcast_to(col, (n, n, 3)) * (1 - mix) + WHITE * mix, a, "dot.png")


def edge(w=8, h=96):
    # a vertical strip: opaque-ish at the screen edge (x=0), fading inward; colour runs violet to cyan down its length
    x = np.linspace(0, 1, w)[None, :].repeat(h, 0)
    yy = np.linspace(0, 1, h)[:, None].repeat(w, 1)
    a = np.exp(-x * 3.2) * 0.75
    col = VIOLET[None, None, :] * (1 - yy[..., None]) + CYAN[None, None, :] * yy[..., None]
    save(col, a, "edge.png")


def pointer(n=160, name="pointer.png", scale=1.0, glow_gain=1.0):
    from PIL import ImageDraw, ImageFilter
    S = 4                                   # drawn 4x, scaled down: smooth edges
    big = n * S
    c = big // 2                            # the tip sits on the centre of the picture
    u = 1.25 * S * scale                    # arrow units -> pixels
    pts = [(0, 0), (0, 40), (10, 31), (17, 46), (24, 43), (17, 28), (30, 28)]
    poly = [(c + x * u, c + y * u) for x, y in pts]
    shape = Image.new("L", (big, big), 0)
    ImageDraw.Draw(shape).polygon(poly, fill=255)
    outline = shape.filter(ImageFilter.MaxFilter(int(3 * S) | 1))           # the dark rim, about 1.5 px wide
    glow = shape.filter(ImageFilter.GaussianBlur(9 * S)).point(lambda v: min(255, int(v * 2.2 * glow_gain)))
    g = np.asarray(glow, float) / 255
    o = np.asarray(outline, float) / 255
    f = np.asarray(shape, float) / 255
    y, x = np.mgrid[0:big, 0:big]
    t = np.clip((x + y - 2 * c) / (60 * u), 0, 1)[..., None]                 # violet at the tip, cyan further on
    gcol = VIOLET[None, None, :] * (1 - t) + CYAN[None, None, :] * t
    dark = np.array([27, 21, 48], float)
    rgb = gcol * (1 - o[..., None]) + dark[None, None, :] * o[..., None]
    rgb = rgb * (1 - f[..., None]) + WHITE[None, None, :] * f[..., None]
    a = np.maximum(np.maximum(g * 0.85, o), f)
    img = np.dstack([np.clip(rgb, 0, 255), np.clip(a, 0, 1) * 255]).astype(np.uint8)
    Image.fromarray(img, "RGBA").resize((n, n), Image.LANCZOS).save(os.path.join(OUT, name), optimize=True)


def glowstrip(L=2048, T=32, period=512):
    pal = np.array([[158, 107, 255], [77, 133, 255], [89, 219, 255], [242, 107, 217]], float)
    u = (np.arange(L) % period) / period * len(pal)
    i = np.floor(u).astype(int)
    f = u - i
    f = f * f * (3 - 2 * f)
    col = pal[i % len(pal)] * (1 - f[:, None]) + pal[(i + 1) % len(pal)] * f[:, None]      # L x 3
    y = np.arange(T, dtype=float)
    a = 0.85 * np.exp(-y / 1.4) + 0.26 * np.exp(-y / 5.0) + 0.11 * np.exp(-y / 13.0)
    a = np.clip(a / a[0] * 0.95, 0, 1)
    rgb = np.broadcast_to(col[None, :, :], (T, L, 3))
    save(rgb, np.broadcast_to(a[:, None], (T, L)), "glowstrip.png")


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    glowstrip()
    pointer()
    pointer(name="pointer-press.png", scale=0.9, glow_gain=1.5)
    cursor()
    cursor(core=0.13, name="press.png", white=0.35)
    ring()
    dot()
    edge()
    print("wrote", ", ".join(sorted(f for f in os.listdir(OUT) if f.endswith(".png"))), "to", OUT)
