# The Phone stock icon (board #89, passcode lane, 2026-11-07): full bleed like every app icon (the shell masks the
# corners), a green plate with the white "call" glyph of Google's Material Icons (Apache 2.0) on the design system's
# keyline: the glyph's box is 48% of the icon, centred (phone-seed/docs/design/tokens.json icons.app.keyline).
# The old icon was a small green tile on a dark plate, so the masked icon showed an icon inside an icon.
# Raster only: the path below is drawn here with PIL at 4x and scaled down; no SVG file is shipped.
#   python3 make-phone-icon.py      (writes phone.png and phone-mono.png next to this file)
import os, re
from PIL import Image, ImageDraw

HERE = os.path.dirname(os.path.abspath(__file__))
# Material Icons "call", 24 x 24 units (glyph box 3..21)
CALL = ("M6.62 10.79c1.44 2.83 3.76 5.14 6.59 6.59l2.2-2.2c.27-.27.67-.36 1.02-.24 1.12.37 2.33.57 3.57.57.55 0 1 .45 1 1V20"
        "c0 .55-.45 1-1 1-9.39 0-17-7.61-17-17 0-.55.45-1 1-1h3.5c.55 0 1 .45 1 1 0 1.25.2 2.45.57 3.57.11.35.03.74-.25 1.02l-2.2 2.2z")

def points(d, steps=24):
    """The path as one polygon: M, l, h, V, c (the commands this path uses), cubic curves flattened."""
    toks = re.findall(r"[A-Za-z]|-?\d*\.?\d+(?:e-?\d+)?", d)
    i, cmd, x, y, out = 0, None, 0.0, 0.0, []
    num = lambda: float(toks[i])
    while i < len(toks):
        if re.match(r"[A-Za-z]", toks[i]):
            cmd = toks[i]; i += 1
            if cmd in "zZ": continue
        if cmd == "M": x, y = float(toks[i]), float(toks[i + 1]); i += 2; out.append((x, y)); cmd = "L"
        elif cmd == "L": x, y = float(toks[i]), float(toks[i + 1]); i += 2; out.append((x, y))
        elif cmd == "l": x, y = x + float(toks[i]), y + float(toks[i + 1]); i += 2; out.append((x, y))
        elif cmd == "h": x += float(toks[i]); i += 1; out.append((x, y))
        elif cmd == "V": y = float(toks[i]); i += 1; out.append((x, y))
        elif cmd == "c":
            c1 = (x + float(toks[i]), y + float(toks[i + 1])); c2 = (x + float(toks[i + 2]), y + float(toks[i + 3]))
            e = (x + float(toks[i + 4]), y + float(toks[i + 5])); i += 6
            for s in range(1, steps + 1):
                t = s / steps; u = 1 - t
                out.append((u ** 3 * x + 3 * u * u * t * c1[0] + 3 * u * t * t * c2[0] + t ** 3 * e[0],
                            u ** 3 * y + 3 * u * u * t * c1[1] + 3 * u * t * t * c2[1] + t ** 3 * e[1]))
            x, y = e
        else: raise ValueError("path command " + str(cmd))
    return out

def glyph_mask(size, frac=0.48, ss=4):
    """White glyph alpha at size px, its 18-unit box scaled to frac of the icon and centred."""
    S = size * ss
    m = Image.new("L", (S, S), 0)
    k = S * frac / 18.0
    off = (S - 18 * k) / 2
    ImageDraw.Draw(m).polygon([((px - 3) * k + off, (py - 3) * k + off) for px, py in points(CALL)], fill=255)
    return m.resize((size, size), Image.LANCZOS)

N = 256
# plate: the iOS-like call green, a touch lighter at the top
plate = Image.new("RGB", (N, N))
d = ImageDraw.Draw(plate)
top, bot = (72, 220, 112), (40, 186, 80)
for yy in range(N):
    t = yy / (N - 1)
    d.line([(0, yy), (N, yy)], fill=tuple(round(top[j] + (bot[j] - top[j]) * t) for j in range(3)))
g = glyph_mask(N)
plate.paste((255, 255, 255), (0, 0), g)
plate.save(os.path.join(HERE, "phone.png"))
mono = Image.new("LA", (N, N), (255, 0))
mono.putalpha(g)
mono.save(os.path.join(HERE, "phone-mono.png"))
