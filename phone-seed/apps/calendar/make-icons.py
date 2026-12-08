# Calendar app icons (ui lane, board #65), raster (never SVG):
#   icon.png 256 full bleed (the shell masks the corners), icon-mono.png (white glyph on transparent),
#   ic/*.png 72 px white glyphs on transparent, used as CSS masks in the app (add, calendars, prev, next).
# python3 make-icons.py
from PIL import Image, ImageDraw, ImageFilter

def glyph(draw_fn, n=72, s=4):
    S = n * s
    im = Image.new("L", (S, S), 0)
    draw_fn(ImageDraw.Draw(im), S)
    out = Image.new("RGBA", (S, S), (255, 255, 255, 0))
    out.putalpha(im)
    return out.resize((n, n), Image.LANCZOS)

# the app icon: a white page with a red band and two rings, a 3 x 3 grid of day marks, today's in red
S = 1024
im = Image.new("RGB", (S, S), (248, 248, 250))
d = ImageDraw.Draw(im)
for y in range(S):                                   # a soft top-to-bottom shade
    v = int(252 - 14 * y / S)
    d.line([(0, y), (S, y)], fill=(v, v, v + 2))
d.rectangle([0, 0, S, 300], fill=(242, 64, 58))
for x in (330, 694):
    d.rounded_rectangle([x - 26, 150, x + 26, 330], radius=26, fill=(250, 250, 252))
cell, x0, y0 = 170, 342, 470                         # centred on the page: 342..682 around x 512 (#89, was 257)
for r in range(3):
    for c in range(3):
        cx, cy = x0 + c * cell, y0 + r * cell
        col = (242, 64, 58) if (r, c) == (1, 1) else (88, 92, 104)
        d.rounded_rectangle([cx - 44, cy - 44, cx + 44, cy + 44], radius=22, fill=col)
im.resize((256, 256), Image.LANCZOS).save("icon.png")

def mono(dr, S):
    k = S / 1024
    dr.rounded_rectangle([170 * k, 200 * k, 854 * k, 860 * k], radius=90 * k, outline=255, width=int(56 * k))
    dr.rectangle([170 * k, 320 * k, 854 * k, 376 * k], fill=255)
    for x in (360, 664):
        dr.rounded_rectangle([(x - 30) * k, 130 * k, (x + 30) * k, 280 * k], radius=30 * k, fill=255)
    for r in range(2):
        for c in range(3):
            cx, cy = (330 + c * 182) * k, (520 + r * 170) * k
            dr.rounded_rectangle([cx - 40 * k, cy - 40 * k, cx + 40 * k, cy + 40 * k], radius=16 * k, fill=255)
glyph(mono, 256).save("icon-mono.png")

def add(dr, S):
    w = S * 0.11
    dr.rounded_rectangle([S / 2 - w / 2, S * 0.18, S / 2 + w / 2, S * 0.82], radius=w / 2, fill=255)
    dr.rounded_rectangle([S * 0.18, S / 2 - w / 2, S * 0.82, S / 2 + w / 2], radius=w / 2, fill=255)
glyph(add).save("ic/add.png")

def cals(dr, S):                                     # stacked calendars: three rounded bars
    w = S * 0.1
    for i, y in enumerate((0.3, 0.5, 0.7)):
        dr.ellipse([S * 0.16, S * y - w * 0.75, S * 0.16 + w * 1.5, S * y + w * 0.75], fill=255)
        dr.rounded_rectangle([S * 0.34, S * y - w / 2, S * 0.84, S * y + w / 2], radius=w / 2, fill=255)
glyph(cals).save("ic/cals.png")

def chev(left):
    def f(dr, S):
        w = int(S * 0.1)
        a, b, c = (S * 0.62, S * 0.2), (S * 0.32, S * 0.5), (S * 0.62, S * 0.8)
        if not left:
            a, b, c = (S - a[0], a[1]), (S - b[0], b[1]), (S - c[0], c[1])
        dr.line([a, b, c], fill=255, width=w, joint="curve")
        for p in (a, b, c):
            dr.ellipse([p[0] - w / 2, p[1] - w / 2, p[0] + w / 2, p[1] + w / 2], fill=255)
    return f
glyph(chev(True)).save("ic/prev.png")
glyph(chev(False)).save("ic/next.png")
