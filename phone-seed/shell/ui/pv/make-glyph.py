# Settings > Privacy row glyph (ui lane, board #54): a raised hand, white on transparent, drawn at 4x and scaled down.
# Raster, used as a CSS mask on the row's colour tile (settings.js rowIcon). python3 make-glyph.py -> hand.png (72 x 72)
from PIL import Image, ImageDraw
S, N = 288, 72
im = Image.new("L", (S, S), 0)
d = ImageDraw.Draw(im)
# palm
d.rounded_rectangle([82, 128, 214, 250], radius=56, fill=255)
# four fingers
for x, top in ((86, 58), (118, 36), (150, 42), (182, 70)):
    d.rounded_rectangle([x, top, x + 28, 170], radius=14, fill=255)
# thumb, angled out to the left
th = Image.new("L", (S, S), 0)
ImageDraw.Draw(th).rounded_rectangle([118, 120, 146, 230], radius=14, fill=255)
th = th.rotate(38, center=(132, 228), resample=Image.BICUBIC)
im = Image.composite(Image.new("L", (S, S), 255), im, th)
out = Image.new("RGBA", (S, S), (255, 255, 255, 0))
out.putalpha(im)
out.resize((N, N), Image.LANCZOS).save("hand.png")
