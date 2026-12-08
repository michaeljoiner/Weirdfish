# Power menu glyphs (ui lane, board #53): white on transparent, drawn at 4x and scaled down (raster, used as CSS masks).
# python3 make-icons.py  -> power.png, restart.png, emergency.png (96 x 96)
import math
from PIL import Image, ImageDraw
S, N = 384, 96
W = 30                     # stroke at 4x (7.5 px at 96)

def canvas():
    im = Image.new("L", (S, S), 0)
    return im, ImageDraw.Draw(im)

def arc(d, cx, cy, r, a0, a1, w):
    d.arc([cx - r, cy - r, cx + r, cy + r], a0, a1, fill=255, width=w)

def cap(d, x, y, w):
    d.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=255)

def save(im, name):
    out = Image.new("RGBA", (S, S), (255, 255, 255, 0))
    out.putalpha(im)
    out.resize((N, N), Image.LANCZOS).save(name)

# power: an open ring with a bar through its gap
im, d = canvas()
c, r = S / 2, 118
arc(d, c, c + 14, r, -60, 240, W)
for a in (-60, 240):
    t = math.radians(a)
    cap(d, c + r * math.cos(t) - (W / 2 - 1) * math.cos(t), c + 14 + r * math.sin(t) - (W / 2 - 1) * math.sin(t), W)
d.line([c, 52, c, 196], fill=255, width=W)
cap(d, c, 52, W); cap(d, c, 196, W)
save(im, "power.png")

# restart: a ring open at the top right with an arrowhead
im, d = canvas()
r = 116
arc(d, c, c, r, -40, 285, W)
t = math.radians(285)
ex, ey = c + r * math.cos(t), c + r * math.sin(t)
cap(d, c + r * math.cos(math.radians(-40)), c + r * math.sin(math.radians(-40)), W)
d.polygon([(ex + 70, ey + 4), (ex - 18, ey - 62), (ex - 18, ey + 66)], fill=255)
save(im, "restart.png")

# emergency: a six-armed star (the star of life's outline), solid
im, d = canvas()
for k in range(3):
    t = math.radians(90 + k * 60)
    dx, dy = math.cos(t) * 128, math.sin(t) * 128
    d.line([c - dx, c - dy, c + dx, c + dy], fill=255, width=64)
    for sx, sy in ((c - dx, c - dy), (c + dx, c + dy)):
        cap(d, sx, sy, 64)
save(im, "emergency.png")
