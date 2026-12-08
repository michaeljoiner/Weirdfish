"""Draw the keyboard in several states to PNG files (needs pycairo):
python3 tests/render_png.py OUT_DIR [THEME_ID] [WIDTH]"""
import os
import sys

R = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path[:0] = [os.path.join(R, "osk"), os.path.join(R, "tests")]
import cairo                      # noqa: E402
import render                     # noqa: E402
import theme as T                 # noqa: E402
from engine import Engine         # noqa: E402
from keyboard import Keyboard     # noqa: E402
from swipegen import swipe        # noqa: E402

out = sys.argv[1] if len(sys.argv) > 1 else "/tmp/osk"
tid = sys.argv[2] if len(sys.argv) > 2 else "graphite"
width = float(sys.argv[3]) if len(sys.argv) > 3 else 450
SCALE = 2.4
os.makedirs(out, exist_ok=True)
themes = os.path.join(os.path.dirname(R), "phone-seed/theme/themes")
v = {}
v.update(T.DEFAULT)
import re  # noqa: E402
v.update(dict(re.findall(r"--([\w-]+)\s*:\s*([^;]+);", open(os.path.join(themes, tid + ".css")).read())))
theme = T.Theme(tid, v)


class Sink:
    def __init__(self):
        self.text = ""

    def replace(self, d, t):
        self.text = self.text[:len(self.text) - len(d)] + t

    def backspace(self):
        self.text = self.text[:-1]

    def key(self, n):
        pass


class Sched:
    def __init__(self):
        self.fns = {}
        self.n = 0

    def add(self, ms, fn):
        self.n += 1
        self.fns[self.n] = fn
        return self.n

    def cancel(self, h):
        self.fns.pop(h, None)

    def fire_all(self):
        for h, fn in list(self.fns.items()):
            self.fns.pop(h, None)
            fn()


eng = Engine()
sched = Sched()
kb = Keyboard(width, theme, Sink(), eng, sched,
              emoji_data=os.path.join(R, "data/emoji.txt"), emoji_recent=None)
P = render.Painter(theme.font, "Apple Color Emoji" if sys.platform == "darwin" else render.EMOJI_FONT)
cache = render.KeyCache()


def shot(name):
    W, H = kb.geo.width, kb.geo.height
    surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, int(W * SCALE), int(H * SCALE))
    surf.set_device_scale(SCALE, SCALE)
    cr = cairo.Context(surf)
    render.draw(cr, kb.view, P, cache)
    surf.write_to_png(os.path.join(out, name + ".png"))


def center(ch):
    for row in kb.view.rows:
        for k in row:
            if k.value == ch:
                x, y, w, h = k.rect
                return x + w / 2, y + h / 2


kb.activate(0, 0)
kb.typist.reset("")
kb.sync()
shot("01-letters")
for ch in "hel":
    kb.down(1, *center(ch))
    kb.up(1)
kb.down(1, *center("p"))
shot("02-typing-bubble")
kb.up(1)
kb.down(1, *center("e"))
sched.fire_all()               # long press
kb.move(1, center("e")[0] + 40, center("e")[1] - 60)
shot("03-accents")
kb.up(1)
kb.typist.space()
kb.sync()
pts = swipe("world", eng and kb.geo.letter_centers(kb.view.rows), kb.geo.unit, 0.15)
kb.down(1, *pts[0])
for p in pts[1:]:
    kb.move(1, *p)
shot("04-glide-trail")
kb.up(1)
shot("05-after-glide")
kb.set_layer("symbols")
shot("06-symbols")
kb.set_layer("letters")
kb.view.page = "emoji"
kb.view.emoji.jump(kb.view, "smileys")
shot("07-emoji")
kb.view.page = "clips"
kb.view.clips = ["https://example.org/a/long/link/that/goes/on", "Meet at 7 by the station"]
shot("08-clips")
kb.view.page = "keys"
kb.set_layer("digits")
shot("09-digits")
kb.set_layer("numpad")
shot("09b-numpad")
print("text:", repr(kb.typist.sink.text))
# ---- 2026-10-17: toolbar, panels, one-handed, number row, previews, search, dictation ----
kb.set_layer("letters")
kb.typist.reset("")
kb.sync()
shot("10-toolbar")
kb.view.page = "edit"
kb.view.tools_open = True
shot("11-edit-panel")
kb.view.page = "settings"
shot("12-settings")
kb.view.page = "keys"
kb.view.tools_open = False
kb.set_prefs({"one_handed": "right", "number_row": True})
shot("13-onehand-numrow")
kb.set_prefs({"one_handed": None, "number_row": False})
kb.typist.reset("I want a ")
kb.sync()
pts = swipe("pizza", kb.geo.letter_centers(kb.view.rows), kb.geo.unit, 0.12)
kb.down(1, *pts[0])
for p in pts[1:]:
    kb.move(1, *p)
    kb.view.glide_word = kb.typist.glide_preview(kb.touches[1].points)
shot("14-glide-preview")
kb.up(1)
shot("15-after-glide-emoji")
kb.typist.reset("see you at the station tomorrow")
kb.sync()
x, y = center("bksp") if center("bksp") else (0, 0)
for row in kb.view.rows:
    for k in row:
        if k.action == "bksp":
            x, y = k.rect[0] + k.rect[2] / 2, k.rect[1] + k.rect[3] / 2
kb.down(1, x, y)
kb.move(1, x - kb.geo.unit * 2.5, y)
shot("16-bksp-slide")
kb.up(1)
kb.start_search()
for ch in "hea":
    kb.down(1, *center(ch))
    kb.up(1)
shot("17-emoji-search")
kb.view.search = None
kb.view.mic = "listening"
kb.view.mic_level = 0.6
kb.view.dict_text = "so i was thinking we could meet at the station around seven"
shot("18-dictation")
kb.view.mic = "idle"
kb.view.dict_text = ""
kb.view.page = "clips"
kb.view.pinned = ["alex@example.org"]
shot("19-clips-pinned")
kb.view.page = "keys"
print("text2:", repr(kb.typist.sink.text))
