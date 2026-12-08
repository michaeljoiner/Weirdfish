# Settings row glyphs drawn as raster masks (ui lane; owner's rule: generated raster icons, never SVG).
# python3 make-glyphs.py -> automations.png (72 x 72, white on transparent, drawn at 4x)
from PIL import Image, ImageDraw
S, N = 288, 72
im = Image.new("L", (S, S), 0)
d = ImageDraw.Draw(im)
# a lightning bolt: Automations (board #63)
d.polygon([(170, 22), (66, 160), (138, 160), (110, 266), (222, 116), (148, 116), (182, 22)], fill=255)
out = Image.new("RGBA", (S, S), (255, 255, 255, 0))
out.putalpha(im)
out.resize((N, N), Image.LANCZOS).save("automations.png")
