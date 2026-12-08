# Calculator, Voice Recorder and Reminders icons (ui lane, board #57): raster, full bleed 256 (the shell masks the
# corners), plus white mono glyphs and the in-app glyphs (72 px masks). Run from phone-seed/apps.
from PIL import Image, ImageDraw
S = 1024
def grad(top, bot):
    im = Image.new("RGB", (S, S)); d = ImageDraw.Draw(im)
    for y in range(S):
        t = y / S; d.line([(0, y), (S, y)], fill=tuple(int(top[i] + (bot[i] - top[i]) * t) for i in range(3)))
    return im, d
def mask(draw_fn, n=72, s=4):
    Z = n * s; im = Image.new("L", (Z, Z), 0); draw_fn(ImageDraw.Draw(im), Z)
    out = Image.new("RGBA", (Z, Z), (255, 255, 255, 0)); out.putalpha(im); return out.resize((n, n), Image.LANCZOS)
def save(im, p): im.resize((256, 256), Image.LANCZOS).save(p)

# Calculator: graphite, a 3 x 4 grid of keys, the last column orange
im, d = grad((70, 72, 78), (36, 37, 41))
for r in range(4):
    for c in range(3):
        x, y = 312 + c * 200, 257 + r * 170          # centred: columns 312..712, rows 257..767 around 512 (#89)
        col = (255, 159, 10) if c == 2 else ((165, 165, 170) if r == 0 else (96, 98, 104))
        d.rounded_rectangle([x - 72, y - 62, x + 72, y + 62], radius=60, fill=col)
save(im, "calculator/icon.png")
def calc_mono(dr, Z):
    k = Z / 1024
    for r in range(4):
        for c in range(3):
            x, y = (312 + c * 200) * k, (257 + r * 170) * k
            dr.rounded_rectangle([x - 72 * k, y - 62 * k, x + 72 * k, y + 62 * k], radius=60 * k, fill=255)
mask(calc_mono, 256).save("calculator/icon-mono.png")

# Voice Recorder: deep red to black, white sound bars around a red dot
im, d = grad((44, 44, 48), (16, 16, 18))
bars = [180, 300, 460, 300, 520, 380, 240, 420, 260, 160]
for i, h in enumerate(bars):
    x = 152 + i * 80
    d.rounded_rectangle([x - 22, 512 - h / 2, x + 22, 512 + h / 2], radius=22, fill=(235, 235, 240))
d.ellipse([382, 382, 642, 642], fill=(255, 59, 48))
save(im, "recorder/icon.png")
def rec_mono(dr, Z):
    k = Z / 1024
    for i, h in enumerate(bars):
        if 3 <= i <= 6: continue
        x = (152 + i * 80) * k
        dr.rounded_rectangle([x - 22 * k, (512 - h / 2) * k, x + 22 * k, (512 + h / 2) * k], radius=22 * k, fill=255)
    dr.ellipse([382 * k, 382 * k, 642 * k, 642 * k], fill=255)
mask(rec_mono, 256).save("recorder/icon-mono.png")

# Reminders: white, three rows of a coloured ring and a grey line
im, d = grad((255, 255, 255), (238, 239, 243))
for i, col in enumerate([(10, 132, 255), (255, 59, 48), (255, 159, 10)]):
    y = 300 + i * 212
    d.ellipse([170, y - 68, 306, y + 68], outline=col, width=26)
    d.rounded_rectangle([370, y - 30, 860, y + 30], radius=30, fill=(198, 200, 208))
save(im, "reminders/icon.png")
def rem_mono(dr, Z):
    k = Z / 1024
    for i in range(3):
        y = (300 + i * 212) * k
        dr.ellipse([170 * k, y - 68 * k, 306 * k, y + 68 * k], outline=255, width=int(26 * k))
        dr.rounded_rectangle([370 * k, y - 30 * k, 860 * k, y + 30 * k], radius=30 * k, fill=255)
mask(rem_mono, 256).save("reminders/icon-mono.png")

# in-app glyphs
def play(dr, Z): dr.polygon([(Z * .3, Z * .18), (Z * .3, Z * .82), (Z * .82, Z * .5)], fill=255)
def pause(dr, Z):
    for x in (.28, .58): dr.rounded_rectangle([Z * x, Z * .2, Z * (x + .15), Z * .8], radius=Z * .04, fill=255)
def more(dr, Z):
    for x in (.22, .5, .78): dr.ellipse([Z * x - Z * .08, Z * .42, Z * x + Z * .08, Z * .58], fill=255)
def flag(dr, Z):
    dr.rounded_rectangle([Z * .22, Z * .14, Z * .3, Z * .88], radius=Z * .04, fill=255)
    dr.polygon([(Z * .3, Z * .16), (Z * .8, Z * .3), (Z * .3, Z * .5)], fill=255)
def add(dr, Z):
    w = Z * .11
    dr.rounded_rectangle([Z / 2 - w / 2, Z * .18, Z / 2 + w / 2, Z * .82], radius=w / 2, fill=255)
    dr.rounded_rectangle([Z * .18, Z / 2 - w / 2, Z * .82, Z / 2 + w / 2], radius=w / 2, fill=255)
for name, fn in (("play", play), ("pause", pause), ("more", more)): mask(fn).save("recorder/ic/" + name + ".png")
for name, fn in (("flag", flag), ("add", add), ("more", more)): mask(fn).save("reminders/ic/" + name + ".png")
