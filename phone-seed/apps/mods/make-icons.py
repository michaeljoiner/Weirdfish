# Mods app icons (mods2 lane, 2026-11-18): a white paintbrush with a small sparkle on a coral to pink plate. Raster,
# full bleed 256 (the shell masks the corners), the glyph centred on the plate (docs/DESIGN-SYSTEM.md 2.6), a white mono
# glyph for the themed and tinted icon styles, and the in-app glyphs (72 px masks). Run from phone-seed/apps:
#   python3 mods/make-icons.py
from PIL import Image, ImageDraw, ImageFilter, ImageChops

S = 1024
C = S // 2


def brush_mask(Z=S):
    """The glyph as an L mask on a Z canvas, centred on its bounding box."""
    k = Z / 1024
    up = Image.new("L", (Z, Z), 0)
    d = ImageDraw.Draw(up)
    # upright brush, tip down: handle, a gap, the ferrule, the bristles ending in a curved point
    d.rounded_rectangle([(C - 40) * k, 150 * k, (C + 40) * k, 560 * k], radius=40 * k, fill=255)
    d.rounded_rectangle([(C - 66) * k, 580 * k, (C + 66) * k, 668 * k], radius=16 * k, fill=255)
    # bristles: a belly as wide as the ferrule that narrows to a soft point
    pts = []
    import math
    for i in range(41):
        t = i / 40                                   # 0 at the ferrule, 1 at the tip
        w = 70 * math.sin(math.pi * (0.5 + 0.5 * t)) ** 0.8 + 6
        pts.append((C + w, 686 + t * 250))
    for i in range(40, -1, -1):
        t = i / 40
        w = 70 * math.sin(math.pi * (0.5 + 0.5 * t)) ** 0.8 + 6
        pts.append((C - w, 686 + t * 250))
    d.polygon([(x * k, y * k) for x, y in pts], fill=255)
    rot = up.rotate(-45, resample=Image.BICUBIC, center=(C * k, C * k))
    # the sparkle in the empty corner above the bristles (top left once the tip points down left)
    sp = Image.new("L", (Z, Z), 0)
    star(ImageDraw.Draw(sp), 300 * k, 320 * k, 140 * k)
    g = ImageChops.lighter(rot, sp)
    x0, y0, x1, y1 = g.getbbox()
    crop = g.crop((x0, y0, x1, y1))
    f = 0.5 * Z / max(crop.size)                     # the glyph's larger side: 50% of the icon (44 to 52%)
    crop = crop.resize((max(1, round(crop.size[0] * f)), max(1, round(crop.size[1] * f))), Image.LANCZOS)
    out = Image.new("L", (Z, Z), 0)
    out.paste(crop, (int(round(C * k - crop.size[0] / 2)), int(round(C * k - crop.size[1] / 2))))
    return out


def star(d, cx, cy, r):
    """A four point sparkle (the Agents icon's shape), r from the centre to a point."""
    pts = []
    import math
    for i in range(64):
        a = i / 64 * 2 * math.pi
        # an astroid-like curve: points at 0, 90, 180, 270 degrees, deep waist between
        c, s = math.cos(a), math.sin(a)
        pts.append((cx + r * math.copysign(abs(c) ** 3.2, c), cy + r * math.copysign(abs(s) ** 3.2, s)))
    d.polygon(pts, fill=255)


def plate(top, bot):
    """Diagonal gradient, top left to bottom right, with a soft light at the top."""
    im = Image.new("RGB", (S, S))
    px = im.load()
    for y in range(S):
        for x in range(S):
            t = (x + y) / (2 * S)
            px[x, y] = tuple(int(top[i] + (bot[i] - top[i]) * t) for i in range(3))
    glow = Image.new("L", (S, S), 0)
    ImageDraw.Draw(glow).ellipse([-200, -520, S + 200, 380], fill=46)
    glow = glow.filter(ImageFilter.GaussianBlur(120))
    return Image.composite(Image.new("RGB", (S, S), (255, 255, 255)), im, glow)


def app_icon():
    m = brush_mask()
    im = plate((255, 128, 92), (226, 62, 122))
    shadow = m.filter(ImageFilter.GaussianBlur(18)).point(lambda v: int(v * 0.28))
    sh = Image.new("L", (S, S), 0)
    sh.paste(shadow, (0, 14))
    im = Image.composite(Image.new("RGB", (S, S), (120, 20, 50)), im, sh)
    im = Image.composite(Image.new("RGB", (S, S), (255, 255, 255)), im, m)
    im.resize((256, 256), Image.LANCZOS).save("mods/icon.png")
    mono = Image.new("RGBA", (S, S), (255, 255, 255, 0))
    mono.putalpha(m)
    mono.resize((256, 256), Image.LANCZOS).save("mods/icon-mono.png")


def glyph(draw_fn, name, n=72, s=4):
    Z = n * s
    im = Image.new("L", (Z, Z), 0)
    draw_fn(ImageDraw.Draw(im), Z)
    out = Image.new("RGBA", (Z, Z), (255, 255, 255, 0))
    out.putalpha(im)
    out.resize((n, n), Image.LANCZOS).save("mods/ic/" + name + ".png")


def add(d, Z):
    w = Z * .1
    d.rounded_rectangle([Z / 2 - w / 2, Z * .18, Z / 2 + w / 2, Z * .82], radius=w / 2, fill=255)
    d.rounded_rectangle([Z * .18, Z / 2 - w / 2, Z * .82, Z / 2 + w / 2], radius=w / 2, fill=255)


def more(d, Z):
    for x in (.22, .5, .78):
        d.ellipse([Z * x - Z * .075, Z * .425, Z * x + Z * .075, Z * .575], fill=255)


def sparkle(d, Z):
    star(d, Z * .44, Z * .56, Z * .36)
    star(d, Z * .78, Z * .22, Z * .14)


def brush_glyph(n=144):
    m = brush_mask(n * 4).resize((n, n), Image.LANCZOS)
    out = Image.new("RGBA", (n, n), (255, 255, 255, 0))
    out.putalpha(m)
    out.save("mods/ic/brush.png")


app_icon()
glyph(add, "add")
glyph(more, "more")
glyph(sparkle, "sparkle", 144)
brush_glyph()
