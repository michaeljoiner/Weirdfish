# SPDX-License-Identifier: MIT
# Documents app icons (board #352, 2026-11-25): a white page with a folded corner and text lines on a teal plate.
# Raster, full bleed 256 (the shell masks the corners), the glyph centred (docs/DESIGN-SYSTEM.md 2.6), a white mono
# glyph for the themed and tinted icon styles, and the in-app glyphs (72 px masks, used in currentColor). Run from
# phone-seed/apps:
#   python3 documents/make-icons.py
from PIL import Image, ImageDraw, ImageFilter

S = 1024


def page_mask(Z=S, lines=True):
    """The page glyph as an L mask on a Z canvas: about 50% of the icon high, centred."""
    k = Z / 1024
    m = Image.new("L", (Z, Z), 0)
    d = ImageDraw.Draw(m)
    x0, y0, x1, y1, fold, r = 330 * k, 250 * k, 694 * k, 774 * k, 120 * k, 34 * k
    # the sheet without its top right corner
    d.rounded_rectangle([x0, y0, x1, y1], radius=r, fill=255)
    d.polygon([(x1 - fold, y0 - 2), (x1 + 2, y0 - 2), (x1 + 2, y0 + fold)], fill=0)
    d.rectangle([x1 - fold, y0 - 2, x1 + 2, y0 + r], fill=0)
    d.rectangle([x1 - r, y0 - 2, x1 + 2, y0 + fold], fill=0)
    d.polygon([(x1 - fold, y0), (x1 - fold, y0 + fold), (x1, y0 + fold)], fill=255)
    # the fold itself, cut out so it reads as a flap
    d.line([(x1 - fold, y0), (x1 - fold, y0 + fold - 18 * k), (x1, y0 + fold - 18 * k)], fill=0, width=int(16 * k))
    if lines:
        w = 30 * k
        for i, (a, b) in enumerate([(398, 560), (398, 626), (398, 626), (398, 626), (398, 540)]):
            y = 420 * k + i * 70 * k
            d.rounded_rectangle([a * k, y, b * k, y + w], radius=w / 2, fill=0)
    return m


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
    m = page_mask()
    im = plate((70, 200, 214), (16, 122, 160))
    shadow = m.filter(ImageFilter.GaussianBlur(18)).point(lambda v: int(v * 0.28))
    sh = Image.new("L", (S, S), 0)
    sh.paste(shadow, (0, 14))
    im = Image.composite(Image.new("RGB", (S, S), (8, 70, 96)), im, sh)
    im = Image.composite(Image.new("RGB", (S, S), (255, 255, 255)), im, m)
    im.resize((256, 256), Image.LANCZOS).save("documents/icon.png")
    mono = Image.new("RGBA", (S, S), (255, 255, 255, 0))
    mono.putalpha(m)
    mono.resize((256, 256), Image.LANCZOS).save("documents/icon-mono.png")


def glyph(draw_fn, name, n=72, s=4):
    Z = n * s
    im = Image.new("L", (Z, Z), 0)
    draw_fn(ImageDraw.Draw(im), Z, im)
    out = Image.new("RGBA", (Z, Z), (255, 255, 255, 0))
    out.putalpha(im)
    out.resize((n, n), Image.LANCZOS).save("documents/ic/" + name + ".png")


def search(d, Z, _im):
    w = Z * .085
    d.ellipse([Z * .16, Z * .16, Z * .64, Z * .64], outline=255, width=int(w))
    d.line([(Z * .58, Z * .58), (Z * .84, Z * .84)], fill=255, width=int(w * 1.1))
    d.ellipse([Z * .84 - w * .55, Z * .84 - w * .55, Z * .84 + w * .55, Z * .84 + w * .55], fill=255)


def share(d, Z, _im):
    w = Z * .075
    # the tray: open at the top
    d.line([(Z * .3, Z * .42), (Z * .2, Z * .42), (Z * .2, Z * .88), (Z * .8, Z * .88), (Z * .8, Z * .42), (Z * .7, Z * .42)], fill=255, width=int(w), joint="curve")
    # the arrow up out of it
    d.line([(Z * .5, Z * .1), (Z * .5, Z * .62)], fill=255, width=int(w))
    d.line([(Z * .33, Z * .26), (Z * .5, Z * .1), (Z * .67, Z * .26)], fill=255, width=int(w), joint="curve")


def more(d, Z, _im):
    for x in (.22, .5, .78):
        d.ellipse([Z * x - Z * .075, Z * .425, Z * x + Z * .075, Z * .575], fill=255)


def doc(d, Z, im):
    im.paste(page_mask(Z), (0, 0))


app_icon()
glyph(search, "search")
glyph(share, "share")
glyph(more, "more")
glyph(doc, "doc", 144)
