# The Camera and Photos stock icons (owner 2026-11-25, 8.2): Camera is a silver camera on a white plate; Photos is three
# overlapping coloured lights (red, green, blue, added like light, so the middle turns white) on a deep navy plate, so it
# no longer looks like a framed picture. Full bleed like every app icon (the shell masks the corners); drawn with PIL at
# 4x and scaled down; raster only (docs/ICONS.md). Mono versions are the white symbol on transparent.
#   python3 make-camera-photos-icons.py
#   writes theme/icons/camera.png, camera-mono.png and ../../apps/photos/icon.png, icon-mono.png
import os
from PIL import Image, ImageDraw, ImageChops, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
PHOTOS = os.path.normpath(os.path.join(HERE, "..", "..", "apps", "photos"))
N, SS = 256, 4
S = N * SS


def vgrad(size, top, bot):
    im = Image.new("RGB", size)
    d = ImageDraw.Draw(im)
    for y in range(size[1]):
        t = y / max(1, size[1] - 1)
        d.line([(0, y), (size[0], y)], fill=tuple(round(top[j] + (bot[j] - top[j]) * t) for j in range(3)))
    return im


def rrect_mask(box, r):
    m = Image.new("L", (S, S), 0)
    ImageDraw.Draw(m).rounded_rectangle(box, r, fill=255)
    return m


def ellipse_mask(box):
    m = Image.new("L", (S, S), 0)
    ImageDraw.Draw(m).ellipse(box, fill=255)
    return m


def camera():
    plate = vgrad((S, S), (255, 255, 255), (238, 240, 243))
    # geometry (fractions of the icon): body 64% wide, centred a bit low, a top hump for the viewfinder
    bx0, bx1, by0, by1 = 0.18 * S, 0.82 * S, 0.33 * S, 0.76 * S
    hump = (0.34 * S, 0.25 * S, 0.56 * S, 0.40 * S)
    body = ImageChops.lighter(rrect_mask((bx0, by0, bx1, by1), 0.09 * S), rrect_mask(hump, 0.05 * S))
    # soft shadow under the body
    sh = body.filter(ImageFilter.GaussianBlur(0.03 * S)).point(lambda v: v * 0.28)
    shadow = Image.new("L", (S, S), 0); shadow.paste(sh, (0, int(0.025 * S)))
    plate.paste((90, 98, 110), (0, 0), shadow)
    # brushed silver: a vertical gradient with a bright band, then a darker leatherette strip across the middle
    silver = vgrad((S, S), (236, 238, 241), (160, 166, 175))
    band = vgrad((S, S), (255, 255, 255), (255, 255, 255))
    bm = Image.new("L", (S, S), 0); ImageDraw.Draw(bm).rectangle((0, 0.30 * S, S, 0.40 * S), fill=90)
    silver.paste(band, (0, 0), bm.filter(ImageFilter.GaussianBlur(0.04 * S)))
    plate.paste(silver, (0, 0), body)
    strip = ImageChops.multiply(body, rrect_mask((bx0, 0.47 * S, bx1, 0.66 * S), 0))
    plate.paste((122, 128, 138), (0, 0), strip)
    # body outline (thin darker edge)
    edge = ImageChops.subtract(body, body.filter(ImageFilter.MinFilter(9)))
    plate.paste((128, 134, 144), (0, 0), edge)
    # lens: silver ring, dark barrel, glass with a highlight
    cx, cy = 0.50 * S, 0.555 * S
    def circ(r): return (cx - r, cy - r, cx + r, cy + r)
    plate.paste(vgrad((S, S), (250, 251, 252), (150, 156, 166)), (0, 0), ellipse_mask(circ(0.185 * S)))
    plate.paste((54, 58, 66), (0, 0), ellipse_mask(circ(0.150 * S)))
    plate.paste(vgrad((S, S), (44, 64, 96), (14, 18, 28)), (0, 0), ellipse_mask(circ(0.115 * S)))
    plate.paste((20, 24, 34), (0, 0), ellipse_mask(circ(0.055 * S)))
    hl = Image.new("L", (S, S), 0)
    ImageDraw.Draw(hl).ellipse((cx - 0.075 * S, cy - 0.085 * S, cx - 0.015 * S, cy - 0.035 * S), fill=200)
    plate.paste((255, 255, 255), (0, 0), hl.filter(ImageFilter.GaussianBlur(0.006 * S)))
    # shutter button and a small flash window
    plate.paste(vgrad((S, S), (250, 250, 251), (170, 175, 183)), (0, 0), rrect_mask((0.66 * S, 0.28 * S, 0.76 * S, 0.335 * S), 0.02 * S))
    plate.paste((236, 240, 246), (0, 0), rrect_mask((0.24 * S, 0.385 * S, 0.33 * S, 0.435 * S), 0.012 * S))
    out = plate.resize((N, N), Image.LANCZOS)
    out.save(os.path.join(HERE, "camera.png"))
    # mono: the camera shape in white with the lens cut out
    m = ImageChops.subtract(ImageChops.lighter(body, rrect_mask((0.66 * S, 0.28 * S, 0.76 * S, 0.335 * S), 0.02 * S)), ellipse_mask(circ(0.150 * S)))
    m = ImageChops.lighter(m, ellipse_mask(circ(0.090 * S)))
    mono = Image.new("LA", (S, S), (255, 0)); mono.putalpha(m)
    mono.resize((N, N), Image.LANCZOS).save(os.path.join(HERE, "camera-mono.png"))


def photos():
    plate = vgrad((S, S), (22, 30, 58), (8, 11, 24))
    r = 0.215 * S
    cx, cy = 0.50 * S, 0.53 * S
    centres = [(cx, cy - 0.12 * S), (cx - 0.105 * S, cy + 0.065 * S), (cx + 0.105 * S, cy + 0.065 * S)]
    colours = [(255, 64, 88), (52, 214, 120), (64, 132, 255)]
    light = Image.new("RGB", (S, S), (0, 0, 0))
    union = Image.new("L", (S, S), 0)
    for (x, y), c in zip(centres, colours):
        m = ellipse_mask((x - r, y - r, x + r, y + r))
        layer = Image.new("RGB", (S, S), (0, 0, 0)); layer.paste(c, (0, 0), m)
        light = ImageChops.add(light, layer)          # additive: overlaps mix like light, the centre goes white
        union = ImageChops.lighter(union, m)
    glow = union.filter(ImageFilter.GaussianBlur(0.05 * S)).point(lambda v: v * 0.45)
    plate.paste(light.filter(ImageFilter.GaussianBlur(0.05 * S)), (0, 0), glow)
    plate.paste(light, (0, 0), union)
    plate.resize((N, N), Image.LANCZOS).save(os.path.join(PHOTOS, "icon.png"))
    mono = Image.new("LA", (S, S), (255, 0))
    # mono: the three rings, so the shape still reads in one colour
    rings = Image.new("L", (S, S), 0)
    d = ImageDraw.Draw(rings)
    for (x, y) in centres: d.ellipse((x - r, y - r, x + r, y + r), outline=255, width=int(0.035 * S))
    mono.putalpha(rings)
    mono.resize((N, N), Image.LANCZOS).save(os.path.join(PHOTOS, "icon-mono.png"))


camera()
photos()
print("wrote camera.png, camera-mono.png, apps/photos/icon.png, icon-mono.png")
