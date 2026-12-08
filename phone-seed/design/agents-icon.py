# Agents app icon (#297), "Terminal spark": a rounded terminal window on charcoal, three dots in its top bar,
# a '>_' prompt and a small four-point amber spark at the cursor.
# Full bleed, no corners (the shell masks the shape), symbol in the centre 60% (docs/ICONS.md).
# Run from phone-seed/apps/agents: python3 ../../design/agents-icon.py [size]   (writes icon.png, icon-mono.png, icon-1024.png)
import math, sys
from PIL import Image, ImageDraw, ImageChops
N, S = 1024, 2                       # output size, supersample factor
M = N * S
def lerp(a, b, t): return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))
def k(v): return round(v * S)
A, B = (0x1E, 0x1F, 0x24), (0x2A, 0x2C, 0x33)   # background, top left to bottom right
AMBER = (0xFF, 0xB5, 0x47)
WIN, BAR = (0x3B, 0x3E, 0x48), (0x32, 0x35, 0x3E)  # window body, top bar
DOT = (0x6B, 0x6F, 0x7C)
bg = Image.new("RGB", (M, M))
px = bg.load()
for y in range(M):
    for x in range(M):
        px[x, y] = lerp(A, B, (x + y) / (2 * (M - 1)))
# window: centre 60% is x,y in 205..819
X0, X1, Y0, Y1, BARH, RAD = 207, 817, 272, 752, 92, 64
win = Image.new("L", (M, M), 0)
ImageDraw.Draw(win).rounded_rectangle((k(X0), k(Y0), k(X1), k(Y1)), k(RAD), fill=255)
bar = Image.new("L", (M, M), 0)
ImageDraw.Draw(bar).rectangle((0, k(Y0), M, k(Y0 + BARH)), fill=255)
bar = ImageChops.multiply(bar, win)
out = Image.composite(Image.new("RGB", (M, M), WIN), bg, win)
out = Image.composite(Image.new("RGB", (M, M), BAR), out, bar)
# glyph mask: prompt + spark (the mono icon), dots drawn separately
g = Image.new("L", (M, M), 0)
d = ImageDraw.Draw(g)
def line(p, q, w):
    d.line([(k(p[0]), k(p[1])), (k(q[0]), k(q[1]))], fill=255, width=k(w))
    for c in (p, q): d.ellipse((k(c[0] - w / 2), k(c[1] - w / 2), k(c[0] + w / 2), k(c[1] + w / 2)), fill=255)
W = 44
line((318, 482), (418, 566), W); line((418, 566), (318, 650), W)     # >
line((462, 664), (566, 664), W)                                      # _
def spark(cx, cy, R, p=0.55, steps=720):
    pts = []
    for i in range(steps):
        t = 2 * math.pi * i / steps
        c, s = math.cos(t), math.sin(t)
        pts.append((k(cx + R * math.copysign(abs(c) ** (2 / p), c)), k(cy + R * math.copysign(abs(s) ** (2 / p), s))))
    return pts
d.polygon(spark(652, 520, 92), fill=255)                             # the spark at the cursor
out = Image.composite(Image.new("RGB", (M, M), AMBER), out, g)
dd = ImageDraw.Draw(out)
for x in (268, 318, 368):
    dd.ellipse((k(x - 14), k(Y0 + BARH / 2 - 14), k(x + 14), k(Y0 + BARH / 2 + 14)), fill=DOT)
out = out.resize((N, N), Image.LANCZOS)
g = g.resize((N, N), Image.LANCZOS)
size = int(sys.argv[1]) if len(sys.argv) > 1 else 256
out.resize((size, size), Image.LANCZOS).save("icon.png", optimize=True)
out.save("icon-1024.png")
mono = Image.new("LA", (N, N), (255, 0))
mono.putalpha(g)
mono.resize((size, size), Image.LANCZOS).save("icon-mono.png", optimize=True)
