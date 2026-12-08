# Messages app icons (passcode lane, board #67), raster (never SVG):
#   icon.png 256 full bleed (the shell masks the corners), icon-mono.png (white glyph on transparent),
#   ic/*.png 72 px white glyphs on transparent, used as CSS masks in the app (compose, send, back, picture).
# python3 make-icons.py
from PIL import Image, ImageDraw

def glyph(draw_fn, n=72, s=4):
    S = n * s
    im = Image.new("L", (S, S), 0)
    draw_fn(ImageDraw.Draw(im), S)
    out = Image.new("RGBA", (S, S), (255, 255, 255, 0))
    out.putalpha(im)
    return out.resize((n, n), Image.LANCZOS)

def bubble(dr, S, fill=255, k=1.0):
    """A rounded speech bubble with a tail at the lower left."""
    m = S * (1 - k) / 2
    x0, y0, x1, y1 = m + S * 0.14, m + S * 0.18, S - m - S * 0.14, S - m - S * 0.30
    dr.rounded_rectangle([x0, y0, x1, y1], radius=(y1 - y0) * 0.42, fill=fill)
    dr.polygon([(x0 + (x1 - x0) * 0.16, y1 - S * 0.04), (x0 + (x1 - x0) * 0.08, y1 + S * 0.14), (x0 + (x1 - x0) * 0.36, y1 - S * 0.02)], fill=fill)

# the app icon: a white bubble on a green plate, a soft top-to-bottom shade
S = 1024
im = Image.new("RGB", (S, S), (52, 199, 89))
d = ImageDraw.Draw(im)
for y in range(S):
    t = y / S
    d.line([(0, y), (S, y)], fill=(int(80 - 40 * t), int(214 - 30 * t), int(110 - 40 * t)))
bubble(d, S, fill=(255, 255, 255), k=0.92)
im.resize((256, 256), Image.LANCZOS).save("icon.png")
glyph(lambda dr, S: bubble(dr, S, 255, 0.92), 256).save("icon-mono.png")

def compose(dr, S):                                  # a pencil over a page corner
    w = S * 0.09
    dr.rounded_rectangle([S * 0.16, S * 0.22, S * 0.70, S * 0.84], radius=S * 0.08, outline=255, width=int(w))
    dr.line([(S * 0.44, S * 0.62), (S * 0.86, S * 0.20)], fill=255, width=int(w * 1.3))
    dr.polygon([(S * 0.40, S * 0.70), (S * 0.42, S * 0.58), (S * 0.52, S * 0.66)], fill=255)
glyph(compose).save("ic/compose.png")

def send(dr, S):                                     # an arrow up, as iOS's send button
    w = S * 0.12
    dr.line([(S / 2, S * 0.80), (S / 2, S * 0.26)], fill=255, width=int(w))
    dr.line([(S * 0.24, S * 0.48), (S / 2, S * 0.20), (S * 0.76, S * 0.48)], fill=255, width=int(w), joint="curve")
    for x, y in [(S / 2, S * 0.80), (S * 0.24, S * 0.48), (S * 0.76, S * 0.48), (S / 2, S * 0.20)]:
        dr.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=255)
glyph(send).save("ic/send.png")

def back(dr, S):                                     # a chevron left
    w = S * 0.11
    pts = [(S * 0.62, S * 0.18), (S * 0.30, S * 0.50), (S * 0.62, S * 0.82)]
    dr.line(pts, fill=255, width=int(w), joint="curve")
    for x, y in pts:
        dr.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=255)
glyph(back).save("ic/back.png")
def picture(dr, S):                                 # a framed picture: a sun and a hill (the add-a-picture button)
    w = int(S * 0.085)
    dr.rounded_rectangle([S * 0.14, S * 0.20, S * 0.86, S * 0.80], radius=S * 0.12, outline=255, width=w)
    dr.ellipse([S * 0.28, S * 0.32, S * 0.42, S * 0.46], fill=255)
    pts = [(S * 0.22, S * 0.70), (S * 0.46, S * 0.50), (S * 0.58, S * 0.60), (S * 0.68, S * 0.52), (S * 0.80, S * 0.66)]
    dr.line(pts, fill=255, width=w, joint="curve")
    for x, y in pts[1:-1]:
        dr.ellipse([x - w / 2, y - w / 2, x + w / 2, y + w / 2], fill=255)
glyph(picture).save("ic/picture.png")
print("written: icon.png icon-mono.png ic/compose.png ic/send.png ic/back.png ic/picture.png")
