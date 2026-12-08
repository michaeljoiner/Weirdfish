#!/usr/bin/env python3
"""Generates the fingerprint glyph for the phone's enroll and unlock UI (fingerprint lane, 2026-11-04). Raster only.
fp-glyph.png (RGBA, 512x512): alpha = the ridge lines, red = the fill order (0 = first: the core, 255 = last: the edge),
green = 255 on ridges. The page draws it on a canvas and lights ridges whose order <= progress.
Usage: python3 make-glyph.py OUTDIR"""
import sys
import numpy as np
from PIL import Image

N = 512                      # output size; the line mask is supersampled 2x2 and box-averaged
RIDGES = 11


def field(n):
    y, x = np.mgrid[0:n, 0:n].astype(np.float64)
    x = (x + 0.5 - n / 2) / (n / 2)
    y = (y + 0.5 - n / 2) / (n / 2)
    cy = -0.05
    dy = y - cy
    # arches on top, near-vertical sides below: the level sets are upside-down U shapes (a loop pattern)
    f = np.sqrt((x * (1 - 0.06 * dy)) ** 2 + (np.minimum(dy, 0) * 0.92) ** 2 + (np.maximum(dy, 0) * 0.30) ** 2)
    f += 0.018 * np.sin(2.0 * np.arctan2(dy, x) + 0.7) * f
    pitch, r0 = 0.066, 0.05
    k = (f - r0) / pitch
    idx = np.floor(k + 0.5)
    dist = np.abs(k - idx) * pitch
    ang = np.arctan2(dy, x)
    return x, y, dy, idx, dist, ang


def mask(n):
    x, y, dy, idx, dist, ang = field(n)
    px = 2.0 / n
    line = np.clip((0.0155 - dist) / px + 0.5, 0, 1)
    pad = (x / 0.70) ** 2 + ((y + 0.0) / 0.90) ** 2
    line *= np.clip((1.0 - pad) / 0.012, 0, 1)
    line *= (idx >= 0) & (idx <= RIDGES)
    # breaks: per ridge, a few short gaps at angles from a fixed hash of the ridge index (vectorised, no randomness)
    ii = np.clip(idx, 0, RIDGES)
    nseg = 1 + np.floor(ii / 4)
    phase = np.mod(ii * 0.618034 + 0.37, 1.0)
    u = np.mod((ang + np.pi) / (2 * np.pi) * nseg + phase, 1.0)        # position along the ridge, per segment
    gapw = 0.018 + 0.03 / (ii + 1)                                   # fraction of a segment
    edge = np.minimum(u, 1 - u)
    gaps = np.clip((edge - gapw / 2) * (2 * np.pi * (ii * 0.066 + 0.05)) / px + 0.5, 0, 1)
    gaps = np.where(ii == 0, 1.0, gaps)
    return line * gaps


hi = mask(N * 2)
alpha = hi.reshape(N, 2, N, 2).mean(axis=(1, 3))
x, y, dy, idx, dist, ang = field(N)
t = (np.angle(np.exp(1j * (ang + np.pi / 2))) + np.pi) / (2 * np.pi)   # 0 at the top, then around
order = np.clip((np.clip(idx, 0, RIDGES) + t * 0.98) / (RIDGES + 1), 0, 1)
img = np.zeros((N, N, 4), np.float64)
img[..., 0] = order * 255
img[..., 1] = 255
img[..., 2] = 255
img[..., 3] = alpha * 255
im = Image.fromarray(img.round().astype(np.uint8), "RGBA")
out = sys.argv[1] if len(sys.argv) > 1 else "."
im.save(out + "/fp-glyph.png", optimize=True)
# a preview of the half-filled glyph, for checking by eye
a = np.asarray(im).astype(np.float64)
lit = a[..., 0] <= 0.5 * 255
prev = np.zeros((512, 512, 3))
prev[...] = (16, 18, 24)
col = np.where(lit[..., None], np.array([255, 70, 90]), np.array([110, 114, 124]))
al = a[..., 3:4] / 255
prev = prev * (1 - al) + col * al
Image.fromarray(prev.astype(np.uint8)).save(out + "/fp-glyph-preview.png")
print("ok")
# icon.png: the same glyph in plain white (for <img> use: the ring hint), 256 px
w = np.asarray(im).astype(np.float64).copy()
w[..., 0:3] = 255
Image.fromarray(w.astype(np.uint8), "RGBA").resize((256, 256), Image.LANCZOS).save(out + "/fp-icon.png", optimize=True)
