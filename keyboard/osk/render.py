"""Cairo drawing of the keyboard. The same code draws into the GTK window on the phone and into
PNG files in the tests (tests/render_png.py). The key layer is cached per layer, shift state,
theme and size, so a key press repaints one cached image plus the pressed key and its bubble."""
import math

import cairo

try:  # PangoCairo gives shaping and font fallback (emoji); the toy API is the test fallback
    import gi
    gi.require_version("Pango", "1.0")
    gi.require_version("PangoCairo", "1.0")
    from gi.repository import Pango, PangoCairo
except (ImportError, ValueError):
    Pango = PangoCairo = None

MIC_W = 48
TOOLS_W = 40
TOOL_W = 44
EMOJI_FONT = "Noto Color Emoji"


class Painter:
    def __init__(self, font="Geist", emoji_font=EMOJI_FONT):
        self.font = font
        self.emoji_font = emoji_font
        self._layouts = {}

    def _layout(self, cr, s, size, weight):
        lay = PangoCairo.create_layout(cr)
        fd = Pango.FontDescription.from_string(f"{self.font} {'Bold' if weight == 'bold' else 'Medium' if weight == 'medium' else ''} {size}px".replace("  ", " "))
        fd.set_absolute_size(size * Pango.SCALE)
        lay.set_font_description(fd)
        lay.set_text(s, -1)
        return lay

    def measure(self, cr, s, size, weight="normal", emoji=False):
        if PangoCairo:
            lay = self._layout(cr, s, size, weight)
            _ink, log = lay.get_pixel_extents()
            return log.width
        self._toy(cr, size, weight, emoji)
        return cr.text_extents(s).x_advance

    def _toy(self, cr, size, weight, emoji):
        cr.select_font_face(self.emoji_font if emoji else self.font, cairo.FONT_SLANT_NORMAL,
                            cairo.FONT_WEIGHT_BOLD if weight == "bold" else cairo.FONT_WEIGHT_NORMAL)
        cr.set_font_size(size)

    def text(self, cr, s, cx, cy, size, color, weight="normal", align="center", max_w=None, emoji=False):
        """Draw s centered vertically on cy; align center (on cx), left (from cx) or right."""
        if not s:
            return 0
        w = self.measure(cr, s, size, weight, emoji)
        if max_w and w > max_w:
            # shrink a little, then cut with an ellipsis
            size2 = max(size * 0.8, size * max_w / w)
            w = self.measure(cr, s, size2, weight, emoji)
            size = size2
            while w > max_w and len(s) > 2:
                s = s[:-2] + "…"
                w = self.measure(cr, s, size, weight, emoji)
        x = cx - w / 2 if align == "center" else cx if align == "left" else cx - w
        cr.set_source_rgba(*color)
        if PangoCairo:
            lay = self._layout(cr, s, size, weight)
            _ink, log = lay.get_pixel_extents()
            cr.move_to(x, cy - log.height / 2)
            PangoCairo.show_layout(cr, lay)
            cr.new_path()      # drop the current point: an icon drawn next with arc() joined it with a line
        else:
            self._toy(cr, size, weight, emoji)
            fe = cr.font_extents()
            cr.move_to(x, cy + (fe[0] - fe[1]) / 2)
            cr.show_text(s)
            cr.new_path()
        return w


def text_tail(P, cr, s, size, max_w, weight="normal"):
    """The end of s that fits max_w (dictation shows the newest words)."""
    if P.measure(cr, s, size, weight) <= max_w:
        return s
    lo, hi = 0, len(s)
    while lo < hi:
        mid = (lo + hi) // 2
        if P.measure(cr, "…" + s[mid:], size, weight) <= max_w:
            hi = mid
        else:
            lo = mid + 1
    return "…" + s[lo:]


def rrect(cr, x, y, w, h, r):
    r = min(r, w / 2, h / 2)
    cr.new_sub_path()
    cr.arc(x + w - r, y + r, r, -math.pi / 2, 0)
    cr.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
    cr.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
    cr.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
    cr.close_path()


# ---------- glyphs drawn as paths (UI symbols, not app icons) ----------

def _stroke(cr, color, width=2.0):
    cr.set_source_rgba(*color)
    cr.set_line_width(width)
    cr.set_line_cap(cairo.LINE_CAP_ROUND)
    cr.set_line_join(cairo.LINE_JOIN_ROUND)
    cr.stroke()


def icon_shift(cr, cx, cy, s, color, state):
    cr.move_to(cx, cy - s * 0.5)
    cr.line_to(cx + s * 0.5, cy + s * 0.02)
    cr.line_to(cx + s * 0.22, cy + s * 0.02)
    cr.line_to(cx + s * 0.22, cy + s * 0.42)
    cr.line_to(cx - s * 0.22, cy + s * 0.42)
    cr.line_to(cx - s * 0.22, cy + s * 0.02)
    cr.line_to(cx - s * 0.5, cy + s * 0.02)
    cr.close_path()
    if state:
        cr.set_source_rgba(*color)
        cr.fill_preserve()
    _stroke(cr, color, 1.8)
    if state == 2:
        cr.move_to(cx - s * 0.22, cy + s * 0.62)
        cr.line_to(cx + s * 0.22, cy + s * 0.62)
        _stroke(cr, color, 2.0)


def icon_bksp(cr, cx, cy, s, color):
    w, h = s * 1.1, s * 0.78
    x0 = cx - w / 2
    cr.move_to(x0, cy)
    cr.line_to(x0 + h * 0.45, cy - h / 2)
    cr.line_to(x0 + w, cy - h / 2)
    cr.line_to(x0 + w, cy + h / 2)
    cr.line_to(x0 + h * 0.45, cy + h / 2)
    cr.close_path()
    _stroke(cr, color, 1.8)
    xm = x0 + h * 0.45 + (w - h * 0.45) / 2
    d = h * 0.2
    cr.move_to(xm - d, cy - d)
    cr.line_to(xm + d, cy + d)
    cr.move_to(xm + d, cy - d)
    cr.line_to(xm - d, cy + d)
    _stroke(cr, color, 1.8)


def icon_enter(cr, cx, cy, s, color, label="return"):
    if label == "search":
        r = s * 0.3
        cr.arc(cx - s * 0.08, cy - s * 0.08, r, 0, 2 * math.pi)
        cr.move_to(cx - s * 0.08 + r * 0.72, cy - s * 0.08 + r * 0.72)
        cr.line_to(cx + s * 0.42, cy + s * 0.42)
        _stroke(cr, color, 2.0)
        return
    if label in ("go", "send"):
        cr.move_to(cx - s * 0.42, cy)
        cr.line_to(cx + s * 0.4, cy)
        cr.move_to(cx + s * 0.08, cy - s * 0.32)
        cr.line_to(cx + s * 0.4, cy)
        cr.line_to(cx + s * 0.08, cy + s * 0.32)
        _stroke(cr, color, 2.0)
        return
    cr.move_to(cx + s * 0.42, cy - s * 0.4)
    cr.line_to(cx + s * 0.42, cy + s * 0.08)
    cr.line_to(cx - s * 0.42, cy + s * 0.08)
    cr.move_to(cx - s * 0.16, cy - s * 0.18)
    cr.line_to(cx - s * 0.42, cy + s * 0.08)
    cr.line_to(cx - s * 0.16, cy + s * 0.34)
    _stroke(cr, color, 2.0)


def icon_emoji(cr, cx, cy, s, color):
    r = s * 0.46
    cr.arc(cx, cy, r, 0, 2 * math.pi)
    _stroke(cr, color, 1.7)
    cr.arc(cx, cy + r * 0.05, r * 0.55, math.pi * 0.15, math.pi * 0.85)
    _stroke(cr, color, 1.7)
    for dx in (-0.33, 0.33):
        cr.arc(cx + r * dx, cy - r * 0.25, s * 0.055, 0, 2 * math.pi)
        cr.set_source_rgba(*color)
        cr.fill()


def icon_mic(cr, cx, cy, s, color):
    w, h = s * 0.36, s * 0.56
    rrect(cr, cx - w / 2, cy - h * 0.72, w, h, w / 2)
    _stroke(cr, color, 1.8)
    cr.arc(cx, cy - h * 0.2, s * 0.32, math.pi * 0.05, math.pi * 0.95)
    cr.move_to(cx, cy + s * 0.12)
    cr.line_to(cx, cy + s * 0.34)
    _stroke(cr, color, 1.8)


def icon_clip(cr, cx, cy, s, color):
    w, h = s * 0.62, s * 0.8
    rrect(cr, cx - w / 2, cy - h / 2 + s * 0.06, w, h, s * 0.08)
    _stroke(cr, color, 1.7)
    rrect(cr, cx - w * 0.28, cy - h / 2 - s * 0.02, w * 0.56, s * 0.16, s * 0.05)
    cr.set_source_rgba(*color)
    cr.fill()


def icon_stop(cr, cx, cy, s, color):
    rrect(cr, cx - s * 0.22, cy - s * 0.22, s * 0.44, s * 0.44, s * 0.08)
    cr.set_source_rgba(*color)
    cr.fill()


def icon_tools(cr, cx, cy, s, color):
    d = s * 0.2
    for ox in (-1, 1):
        for oy in (-1, 1):
            rrect(cr, cx + ox * d * 1.15 - d, cy + oy * d * 1.15 - d, 2 * d * 0.85, 2 * d * 0.85, d * 0.4)
    cr.set_source_rgba(*color)
    cr.fill()


def icon_edit(cr, cx, cy, s, color):
    # a text cursor between two arrows
    cr.move_to(cx, cy - s * 0.38)
    cr.line_to(cx, cy + s * 0.38)
    cr.move_to(cx - s * 0.1, cy - s * 0.38)
    cr.line_to(cx + s * 0.1, cy - s * 0.38)
    cr.move_to(cx - s * 0.1, cy + s * 0.38)
    cr.line_to(cx + s * 0.1, cy + s * 0.38)
    for sgn in (-1, 1):
        x0 = cx + sgn * s * 0.22
        x1 = cx + sgn * s * 0.48
        cr.move_to(x0, cy)
        cr.line_to(x1, cy)
        cr.move_to(x1 - sgn * s * 0.12, cy - s * 0.12)
        cr.line_to(x1, cy)
        cr.line_to(x1 - sgn * s * 0.12, cy + s * 0.12)
    _stroke(cr, color, 1.7)


def icon_onehand(cr, cx, cy, s, color):
    rrect(cr, cx - s * 0.42, cy - s * 0.3, s * 0.84, s * 0.6, s * 0.08)
    _stroke(cr, color, 1.6)
    for i in range(3):
        for j in range(2):
            cr.rectangle(cx - s * 0.04 + i * s * 0.14, cy - s * 0.16 + j * s * 0.16, s * 0.09, s * 0.09)
    cr.set_source_rgba(*color)
    cr.fill()


def icon_search(cr, cx, cy, s, color):
    r = s * 0.28
    cr.arc(cx - s * 0.08, cy - s * 0.08, r, 0, 2 * math.pi)
    cr.move_to(cx - s * 0.08 + r * 0.72, cy - s * 0.08 + r * 0.72)
    cr.line_to(cx + s * 0.4, cy + s * 0.4)
    _stroke(cr, color, 1.8)


def icon_gear(cr, cx, cy, s, color):
    r1, r2 = s * 0.42, s * 0.3
    n = 8
    for i in range(2 * n):
        a = math.pi * i / n
        r = r1 if i % 2 == 0 else r2
        a0, a1 = a - math.pi / (2 * n) * 0.8, a + math.pi / (2 * n) * 0.8
        if i == 0:
            cr.move_to(cx + r * math.cos(a0), cy + r * math.sin(a0))
        else:
            cr.line_to(cx + r * math.cos(a0), cy + r * math.sin(a0))
        cr.line_to(cx + r * math.cos(a1), cy + r * math.sin(a1))
    cr.close_path()
    _stroke(cr, color, 1.6)
    cr.arc(cx, cy, s * 0.12, 0, 2 * math.pi)
    _stroke(cr, color, 1.6)


def icon_close(cr, cx, cy, s, color):
    d = s * 0.28
    cr.move_to(cx - d, cy - d)
    cr.line_to(cx + d, cy + d)
    cr.move_to(cx + d, cy - d)
    cr.line_to(cx - d, cy + d)
    _stroke(cr, color, 2.0)


def icon_arrow(cr, cx, cy, s, color, direction):
    """direction: left right up down; a small chevron."""
    d = s * 0.3
    pts = {"left": [(d * 0.5, -d), (-d * 0.5, 0), (d * 0.5, d)], "right": [(-d * 0.5, -d), (d * 0.5, 0), (-d * 0.5, d)],
           "up": [(-d, d * 0.5), (0, -d * 0.5), (d, d * 0.5)], "down": [(-d, -d * 0.5), (0, d * 0.5), (d, -d * 0.5)]}[direction]
    cr.move_to(cx + pts[0][0], cy + pts[0][1])
    for x, y in pts[1:]:
        cr.line_to(cx + x, cy + y)
    _stroke(cr, color, 2.2)


def icon_swap(cr, cx, cy, s, color):
    d = s * 0.36
    for sgn, yy in ((1, -s * 0.14), (-1, s * 0.14)):
        cr.move_to(cx - sgn * d, cy + yy)
        cr.line_to(cx + sgn * d, cy + yy)
        cr.move_to(cx + sgn * d - sgn * s * 0.12, cy + yy - s * 0.1)
        cr.line_to(cx + sgn * d, cy + yy)
        cr.line_to(cx + sgn * d - sgn * s * 0.12, cy + yy + s * 0.1)
    _stroke(cr, color, 1.7)


def icon_expand(cr, cx, cy, s, color):
    d = s * 0.34
    for sx, sy in ((-1, -1), (1, 1)):
        cr.move_to(cx + sx * d, cy + sy * d * 0.3)
        cr.line_to(cx + sx * d, cy + sy * d)
        cr.line_to(cx + sx * d * 0.3, cy + sy * d)
        cr.move_to(cx + sx * d, cy + sy * d)
        cr.line_to(cx + sx * d * 0.25, cy + sy * d * 0.25)
    _stroke(cr, color, 1.7)


def icon_globe(cr, cx, cy, s, color):
    r = s * 0.42
    cr.arc(cx, cy, r, 0, 2 * math.pi)
    cr.move_to(cx - r, cy)
    cr.line_to(cx + r, cy)
    cr.save()
    cr.translate(cx, cy)
    cr.scale(0.45, 1.0)
    cr.arc(0, 0, r, 0, 2 * math.pi)
    cr.restore()
    _stroke(cr, color, 1.5)


TOOL_ICONS = {"clips": icon_clip, "edit": icon_edit, "onehand": icon_onehand, "search": icon_search,
              "translate": icon_globe, "settings": icon_gear}
TOOLS = ("clips", "edit", "onehand", "search", "translate", "settings")


# ---------- the strip ----------

def strip_slots(view):
    """[(x, w, kind, payload)] for the suggestion strip, used for drawing and hit tests."""
    W = view.geo.width
    if view.search is not None:
        close_w = 44
        box_w = min(150, W * 0.38)
        out = [(0, box_w, "query", view.search)]
        x = box_w + 2
        for em in view.search_results:
            if x + 40 > W - close_w:
                break
            out.append((x, 40, "result", em))
            x += 40
        return out + [(W - close_w, close_w, "close", None)]
    if view.mic == "listening" or view.mic == "busy":
        return [(0, W - MIC_W, "status", None), (W - MIC_W, MIC_W, "mic", None)]
    out = [(0, TOOLS_W, "tools", None)]
    if view.suggestions and not view.tools_open and view.page == "keys":
        n = len(view.suggestions)
        avail = W - MIC_W - TOOLS_W
        sw = avail / 3
        x0 = TOOLS_W + ((avail - sw * n) / 2 if n < 3 else 0)
        out += [(x0 + i * sw, sw, "sugg", s) for i, s in enumerate(view.suggestions)]
        return out + [(W - MIC_W, MIC_W, "mic", None)]
    x = TOOLS_W
    if view.clip_chip and view.page == "keys" and not view.tools_open:
        out.append((x, TOOL_W, "clips", None))
        x += TOOL_W + 4
        out.append((x, min(W - x - MIC_W - 8, 220), "chip", view.clip_chip))
    else:
        for kind in TOOLS:
            if x + TOOL_W > W - MIC_W:
                break
            out.append((x, TOOL_W, kind, None))
            x += TOOL_W
    return out + [(W - MIC_W, MIC_W, "mic", None)]


def draw_strip(cr, view, P):
    t = view.theme
    h = view.geo.strip_h
    cy = h / 2
    slots = strip_slots(view)
    for i, (x, w, kind, payload) in enumerate(slots):
        if view.strip_pressed == i:
            cr.set_source_rgba(*t.pressed[:3], 0.6)
            rrect(cr, x + 3, 5, w - 6, h - 10, t.radius)
            cr.fill()
        if kind == "sugg":
            if payload.kind == "emoji":
                P.text(cr, payload.text, x + w / 2, cy, 22, t.text, emoji=True)
            else:
                bold = payload.kind in ("best", "glide")
                text = f"“{payload.text}”" if payload.kind in ("verbatim", "revert") else payload.text
                P.text(cr, text, x + w / 2, cy, 17, t.text if bold else mix_dim(t), "bold" if bold else "normal",
                       max_w=w - 12)
            if i < len(slots) - 2:
                cr.set_source_rgba(*t.dim[:3], 0.35)
                cr.rectangle(x + w - 0.5, cy - 10, 1, 20)
                cr.fill()
        elif kind == "mic":
            if view.mic == "listening":
                lvl = max(0.0, min(1.0, view.mic_level))
                cr.set_source_rgba(*t.accent[:3], 0.25)
                cr.arc(x + w / 2, cy, 16 + 5 * lvl, 0, 2 * math.pi)
                cr.fill()
                cr.set_source_rgba(*t.accent)
                cr.arc(x + w / 2, cy, 15, 0, 2 * math.pi)
                cr.fill()
                icon_stop(cr, x + w / 2, cy, 22, t.on_accent)
            else:
                icon_mic(cr, x + w / 2, cy, 22, t.dim if view.mic == "busy" else t.text)
        elif kind == "tools":
            on = view.tools_open or view.page in ("clips", "edit", "settings")
            if on:
                cr.set_source_rgba(*t.key)
                cr.arc(x + w / 2, cy, 15, 0, 2 * math.pi)
                cr.fill()
            icon_tools(cr, x + w / 2, cy, 20, t.text if on else t.dim)
        elif kind in TOOL_ICONS:
            on = view.page == kind or (kind == "onehand" and view.prefs.get("one_handed"))
            if on:
                cr.set_source_rgba(*t.key)
                rrect(cr, x + 4, 6, w - 8, h - 12, t.radius)
                cr.fill()
            TOOL_ICONS[kind](cr, x + w / 2, cy, 20, t.text if on else mix_dim(t))
        elif kind == "chip":
            cr.set_source_rgba(*t.key)
            rrect(cr, x, 7, w, h - 14, (h - 14) / 2)
            cr.fill()
            P.text(cr, payload.replace("\n", " "), x + 14, cy, 14, t.text, align="left", max_w=w - 28)
        elif kind == "status":
            if view.dict_text:
                s = text_tail(P, cr, view.dict_text, 16, w - 24)
                P.text(cr, s, x + 14, cy, 16, t.text, align="left")
            else:
                label = view.toast or ("Listening…" if view.mic == "listening" else "Transcribing…")
                P.text(cr, label, x + 16, cy, 16, t.dim, align="left", max_w=w - 24)
        elif kind == "query":
            cr.set_source_rgba(*t.key)
            rrect(cr, x + 6, 6, w - 8, h - 12, (h - 12) / 2)
            cr.fill()
            icon_search(cr, x + 22, cy, 16, t.dim)
            q = payload or ""
            if q:
                P.text(cr, text_tail(P, cr, q, 15, w - 48), x + 34, cy, 15, t.text, align="left")
            else:
                P.text(cr, "Search emoji", x + 34, cy, 14, t.dim, align="left", max_w=w - 44)
        elif kind == "result":
            P.text(cr, payload, x + w / 2, cy, 22, t.text, emoji=True)
        elif kind == "close":
            icon_close(cr, x + w / 2, cy, 20, t.dim)
    if view.search is not None and len(slots) == 2:
        P.text(cr, "No emoji found" if (view.search or "").strip() else "", slots[0][1] + 12, cy, 14, t.dim, align="left")
    overlay = view.glide_word or view.del_label
    if overlay:
        # glide preview and backspace slide: one word or label over the strip, as on Gboard
        cr.set_source_rgba(*t.bg)
        cr.rectangle(0, 0, view.geo.width, h)
        cr.fill()
        bold = bool(view.glide_word)
        P.text(cr, overlay, view.geo.width / 2, cy, 20 if bold else 16, t.text if bold else t.dim,
               "bold" if bold else "normal", max_w=view.geo.width - 24)
    elif view.toast and view.mic not in ("listening", "busy"):
        # a short message over the strip ("Removed from your words", "Voice typing is not set up")
        cr.set_source_rgba(*t.bg)
        cr.rectangle(0, 0, view.geo.width - MIC_W, h)
        cr.fill()
        P.text(cr, view.toast, (view.geo.width - MIC_W) / 2, cy, 15, t.dim, max_w=view.geo.width - MIC_W - 16)


def mix_dim(t):
    return tuple(t.text[i] * 0.72 + t.bg[i] * 0.28 for i in range(3)) + (1,)


# ---------- keys ----------

# Gboard's gaps: about 15% of the key pitch across, a little under 20% of the row down (design px, layouts.zoom)
GAP_X, GAP_Y = 2.7, 5.5


def key_box(k):
    x, y, w, h = k.rect
    return x + GAP_X, y + GAP_Y, w - 2 * GAP_X, h - 2 * GAP_Y


def key_fill(k, t, pressed=False):
    if pressed:
        return t.pressed
    if k.kind == "enter":
        return t.accent
    if k.kind in ("mod", "side"):
        return t.mod
    return t.key


def draw_key(cr, k, view, P, pressed=False):
    t = view.theme
    if k.kind == "pad":
        return
    x, y, w, h = key_box(k)
    if not pressed and k.kind != "enter":
        cr.set_source_rgba(*t.shadow[:3], t.shadow[3] * 0.5)
        rrect(cr, x, y + 1, w, h, t.radius)
        cr.fill()
    latched = k.action == "term" and k.value in getattr(view, "term_mods", ())   # Ctrl / Alt waiting for a key
    cr.set_source_rgba(*(t.accent if latched and not pressed else key_fill(k, t, pressed)))
    rrect(cr, x, y, w, h, t.radius)
    cr.fill()
    cx, cy = x + w / 2, y + h / 2
    fg = t.on_accent if (k.kind == "enter" or latched) and not pressed else t.text
    a = k.action
    if a == "shift":
        icon_shift(cr, cx, cy, 19, fg, view.shift)
    elif a == "bksp":
        icon_bksp(cr, cx, cy, 21, fg)
    elif a == "enter":
        icon_enter(cr, cx, cy, 21, fg, view.enter_label)
    elif a == "emoji":
        icon_emoji(cr, cx, cy, 21, fg)
    elif a == "onehand":
        (icon_swap if k.value == "swap" else icon_expand)(cr, cx, cy, 22, fg)
    elif a == "space":
        if view.space_label:
            P.text(cr, view.space_label, cx, cy, 13, t.dim, max_w=w - 16)
        elif k.width < 3:              # the number pad's narrow space key gets the open-box sign
            d = 9
            cr.move_to(cx - d, cy - 2)
            cr.line_to(cx - d, cy + 3)
            cr.line_to(cx + d, cy + 3)
            cr.line_to(cx + d, cy - 2)
            _stroke(cr, fg, 1.8)
    elif a == "layer":
        P.text(cr, k.label, cx, cy, 16 if w > 40 or len(k.label) < 4 else 13, fg, "medium", max_w=w - 4)
    else:
        label = k.label
        if k.kind == "letter" and label.isalpha():
            label = label.upper() if view.shift else label
        size = 25 if k.kind == "letter" else 20 if k.row_scale != 1.0 else 24 if k.width > 2 else 22
        if a == "term" and len(label) > 1:
            size = 14                  # esc tab ctrl alt on the narrow terminal row keys (#260)
        # A digit hint sits in the key's top-right corner, small, with the letter a little lower so the two
        # never touch (at 10 px, 7 px in, it ran into the letter: "W2", owner 2026-10-27).
        hinted = bool(k.hint and view.show_hints)
        P.text(cr, label, cx, cy + (1 if k.kind == "letter" else 0) + (h * 0.06 if hinted else 0), size, fg)
        if hinted:
            P.text(cr, k.hint, x + w - 4.5, y + 8, 9.5, t.dim, align="right")


class KeyCache:
    """The drawn keys of the last few views (lower and upper case, the symbol layers), so an auto-capital flip or a
    layer switch blits a kept image instead of drawing every key in Python on that keystroke (#151). One entry
    is about 3 MB at 1080 px wide; four cover a typing session's usual round of views."""
    SIZE = 4

    def __init__(self):
        self.entries = []          # [(sig, surface)], most recent last
        self.rows = None           # the rows list last seen and what it shows: a layer switch builds a new list
        self.rows_sig = None       # (keyboard.set_layer), so the image is keyed on content, not on the list's id()

    def clear(self):
        self.entries = []
        self.rows = self.rows_sig = None

    def _rows_sig(self, rows):
        if rows is not self.rows:
            self.rows = rows
            self.rows_sig = tuple((k.label, k.action, k.value, k.kind, k.hint, k.rect, k.row_scale)
                                  for row in rows for k in row)
        return self.rows_sig

    def get(self, cr, view, P):
        sig = (self._rows_sig(view.rows), view.shift, view.theme.id, view.theme.accent, view.theme.key, view.geo.width, view.geo.height,
               view.enter_label, view.space_label, view.show_hints, cr.get_matrix().xx,
               tuple(sorted(getattr(view, "term_mods", ()))))
        for i, (s, surf) in enumerate(self.entries):
            if s == sig:
                if i != len(self.entries) - 1:
                    self.entries.append(self.entries.pop(i))
                return surf
        target = cr.get_target()
        sx, sy = target.get_device_scale()
        m = cr.get_matrix()           # main.py scales design px to logical px (layouts.zoom)
        sx, sy = sx * m.xx, sy * m.yy
        W, H = view.geo.width, view.geo.height
        surf = target.create_similar_image(cairo.FORMAT_ARGB32, int(math.ceil(W * sx)), int(math.ceil(H * sy)))
        surf.set_device_scale(sx, sy)
        c = cairo.Context(surf)
        c.set_source_rgba(*view.theme.bg)
        c.paint()
        seen = set()
        for row in view.rows:
            for k in row:
                if id(k) not in seen:          # the one-handed side keys sit in every row
                    seen.add(id(k))
                    draw_key(c, k, view, P)
        surf.flush()
        self.entries.append((sig, surf))
        if len(self.entries) > self.SIZE:
            self.entries.pop(0)
        return surf


def bubble_body(cr, t, x, y, w, h):
    """A floating surface (key preview, accent popup): a soft two-step shadow and a hairline edge, so a white
    bubble still reads over the white keys of a light theme (it vanished into the top row, 2026-11-17)."""
    r = t.radius + 2
    for grow, dy, a in ((3, 3, 0.35), (1, 1.5, 0.6)):
        cr.set_source_rgba(*t.shadow[:3], t.shadow[3] * a)
        rrect(cr, x - grow / 2, y + dy - grow / 2, w + grow, h + grow, r + grow / 2)
        cr.fill()
    cr.set_source_rgba(*t.bubble)
    rrect(cr, x, y, w, h, r)
    cr.fill_preserve()
    cr.set_source_rgba(*t.text[:3], 0.10 if t.dark else 0.14)
    cr.set_line_width(1)
    cr.stroke()


def draw_bubble(cr, k, view, P):
    """Gboard-style preview above a pressed letter: a taller key with a big letter."""
    t = view.theme
    x, y, w, h = key_box(k)
    bw = w + 12
    bh = min(h * 1.2, y - 5)           # the top row's preview stays inside the surface (over the strip)
    bx = max(2, min(view.geo.width - bw - 2, x + w / 2 - bw / 2))
    by = y - bh - 4
    bubble_body(cr, t, bx, by, bw, bh)
    label = k.label.upper() if view.shift and k.label.isalpha() else k.label
    P.text(cr, label, bx + bw / 2, by + bh / 2, 34, t.text)


def popup_cells(k, alts, view):
    """Cells of the long-press popup above key k: [(x, y, w, h, char)]."""
    x, y, w, h = key_box(k)
    cw = max(w, 34)
    n = len(alts)
    total = cw * n
    px = max(2, min(view.geo.width - total - 2, x + w / 2 - total / 2))
    py = max(5, y - h - 8)          # the top row's popup stays inside the surface
    return [(px + i * cw, py, cw, h + 2, ch) for i, ch in enumerate(alts)]


def draw_popup(cr, k, alts, sel, view, P):
    t = view.theme
    cells = popup_cells(k, alts, view)
    x0, y0 = cells[0][0], cells[0][1]
    W = cells[-1][0] + cells[-1][2] - x0
    H = cells[0][3]
    bubble_body(cr, t, x0 - 4, y0 - 4, W + 8, H + 8)
    for i, (cx, cy, cw, ch_, c) in enumerate(cells):
        if i == sel:
            cr.set_source_rgba(*t.accent)
            rrect(cr, cx + 1, cy, cw - 2, ch_, t.radius)
            cr.fill()
        label = c.upper() if view.shift and c.isalpha() else c
        P.text(cr, label, cx + cw / 2, cy + ch_ / 2, 24, t.on_accent if i == sel else t.text)


def draw_trail(cr, pts, view):
    if len(pts) < 2:
        return
    t = view.theme
    n = len(pts)
    tail = pts[-60:]
    for i in range(1, len(tail)):
        a = i / len(tail)
        cr.set_source_rgba(*t.accent[:3], 0.25 + 0.6 * a)
        cr.set_line_width(2 + 5 * a)
        cr.set_line_cap(cairo.LINE_CAP_ROUND)
        cr.move_to(*tail[i - 1])
        cr.line_to(*tail[i])
        cr.stroke()
    _ = n


def draw(cr, view, P, cache):
    """Full frame."""
    t = view.theme
    if view.page == "emoji":
        view.emoji.draw(cr, view, P)
        return
    surf = cache.get(cr, view, P)
    cr.set_source_surface(surf, 0, 0)
    cr.paint()
    draw_strip(cr, view, P)
    if view.page == "clips":
        draw_clips(cr, view, P)
        return
    if view.page == "edit":
        draw_panel(cr, view, P, edit_cells(view))
        return
    if view.page == "settings":
        draw_panel(cr, view, P, settings_cells(view))
        return
    for k in view.pressed:
        draw_key(cr, k, view, P, pressed=True)
    if view.popup:
        draw_popup(cr, *view.popup, view, P)
    elif view.preview is not None and view.preview.kind in ("letter", "sym") and not view.trail:
        draw_bubble(cr, view.preview, view, P)
    if view.trail:
        draw_trail(cr, view.trail, view)
    _ = t


# ---------- clipboard panel ----------

CLIP_ROW_H = 40


def clip_rows(view):
    """[(x, y, w, h, text, pinned)]: pinned items first, then this session's copies."""
    g = view.geo
    top = g.strip_h + 4
    n = max(1, int((g.height - top - 4) // CLIP_ROW_H))
    items = [(p, True) for p in view.pinned] + [(c, False) for c in view.clips if c not in view.pinned]
    return [(8, top + i * CLIP_ROW_H, g.width - 16, CLIP_ROW_H - 5, text, pinned)
            for i, (text, pinned) in enumerate(items[:n])]


def icon_pin(cr, cx, cy, s, color):
    cr.arc(cx, cy - s * 0.15, s * 0.22, 0, 2 * math.pi)
    cr.set_source_rgba(*color)
    cr.fill()
    cr.move_to(cx, cy)
    cr.line_to(cx, cy + s * 0.42)
    _stroke(cr, color, 1.6)


def draw_clips(cr, view, P):
    t = view.theme
    g = view.geo
    cr.set_source_rgba(*t.bg)
    cr.rectangle(0, g.strip_h, g.width, g.height - g.strip_h)
    cr.fill()
    rows = clip_rows(view)
    if not rows:
        P.text(cr, "Copied text shows up here", g.width / 2, g.strip_h + 60, 15, t.dim)
        P.text(cr, "Kept in memory only. Long press an item to pin it.", g.width / 2, g.strip_h + 86, 13, t.dim,
               max_w=g.width - 24)
    for i, (x, y, w, h, text, pinned) in enumerate(rows):
        cr.set_source_rgba(*(t.pressed if view.panel_pressed == i else t.key))
        rrect(cr, x, y, w, h, t.radius)
        cr.fill()
        pad = 30 if pinned else 14
        if pinned:
            icon_pin(cr, x + 16, y + h / 2, 16, t.accent)
        P.text(cr, text.replace("\n", " ").strip(), x + pad, y + h / 2, 15, t.text, align="left", max_w=w - pad - 14)


# ---------- text editing and settings panels ----------
# A cell: (x, y, w, h, action, payload, label, active)

def _panel_box(view):
    g = view.geo
    top = g.strip_h + g.pad_top
    return top, g.height - top - g.pad_bottom


EDIT_GRID = [
    [("home", "Home"), ("up", None), ("end", "End"), ("selectall", "Select all")],
    [("left", None), ("select", "Select"), ("right", None), ("copy", "Copy")],
    [("wordleft", "Word"), ("down", None), ("wordright", "Word"), ("cut", "Cut")],
    [("abc", "ABC"), ("undo", "Undo"), ("bksp", None), ("paste", "Paste")],
]


def edit_cells(view):
    W = view.geo.width
    top, H = _panel_box(view)
    rh = H / 4
    cw = W * 0.2
    out = []
    for r, row in enumerate(EDIT_GRID):
        for c, (action, label) in enumerate(row):
            x = c * cw if c < 3 else 3 * cw
            w = cw if c < 3 else W - 3 * cw
            out.append((x, top + r * rh, w, rh, action, None, label, action == "select" and view.edit_select))
    return out


def settings_cells(view):
    W = view.geo.width
    top, H = _panel_box(view)
    rh = H / 5
    p = view.prefs
    half = W / 2
    out = []
    # "vibrate" is not a prefs.json option: it is settings.json haptics.keyboard, the same switch as
    # Settings > Haptics > Keyboard vibration (view.vibrate is what the keys do now, master switch included)
    toggles = [("number_row", "Number row"), ("glide", "Glide typing"), ("autocorrect", "Autocorrect"),
               ("predict", "Suggestions"), ("emoji_suggest", "Emoji in strip"), ("vibrate", "Vibration")]
    for i, (key, label) in enumerate(toggles):
        r, c = divmod(i, 2)
        on = bool(getattr(view, "vibrate", True)) if key == "vibrate" else bool(p.get(key))
        out.append((c * half, top + r * rh, half, rh, "toggle", key, label, on))
    lw = W * 0.26
    for r, (kind, label, opts) in enumerate((("height", "Height", [("xs", "XS"), ("s", "S"), ("m", "M"), ("l", "L"),
                                                                   ("xl", "XL")]),
                                            ("onehand", "One hand", [(None, "Off"), ("left", "Left"), ("right", "Right")]))):
        y = top + (3 + r) * rh
        out.append((0, y, lw, rh, "label", None, label, False))
        done_w = W * 0.22 if kind == "onehand" else 0     # Done ends the One hand row
        sw = (W - lw - done_w) / len(opts)
        cur = p.get("height", "m") if kind == "height" else p.get("one_handed")
        for i, (val, lab) in enumerate(opts):
            out.append((lw + i * sw, y, sw, rh, kind, val, lab, cur == val))
        if done_w:
            out.append((W - done_w, y, done_w, rh, "done", None, "Done", False))
    return out


EDIT_ICONS = {"up": "up", "down": "down", "left": "left", "right": "right"}


def draw_panel(cr, view, P, cells):
    t = view.theme
    g = view.geo
    top, _H = _panel_box(view)
    cr.set_source_rgba(*t.bg)
    cr.rectangle(0, g.strip_h, g.width, g.height - g.strip_h)
    cr.fill()
    for i, (x, y, w, h, action, payload, label, active) in enumerate(cells):
        if action == "label":
            P.text(cr, label, x + 12, y + h / 2, 14, t.dim, "medium", align="left", max_w=w - 16)
            continue
        bx, by, bw, bh = x + GAP_X, y + GAP_Y * 0.6, w - 2 * GAP_X, h - 2 * GAP_Y * 0.6
        pressed = view.panel_pressed == i
        seg = action in ("height", "onehand")
        fill = t.pressed if pressed else (t.accent if active and (seg or action == "select") else
                                          t.accent if action == "done" else t.key)
        cr.set_source_rgba(*fill)
        rrect(cr, bx, by, bw, bh, t.radius)
        cr.fill()
        fg = t.on_accent if fill is t.accent else t.text
        cx, cy = bx + bw / 2, by + bh / 2
        if action == "toggle":
            P.text(cr, label, bx + 12, cy, 14, fg, align="left", max_w=bw - 60)
            sw, sh = 34, 20
            sx, sy = bx + bw - sw - 10, cy - sh / 2
            cr.set_source_rgba(*(t.accent if active else t.mod))
            rrect(cr, sx, sy, sw, sh, sh / 2)
            cr.fill()
            cr.set_source_rgba(*(t.on_accent if active else t.dim))
            cr.arc(sx + (sw - sh / 2 if active else sh / 2), cy, sh / 2 - 3, 0, 2 * math.pi)
            cr.fill()
        elif action in EDIT_ICONS:
            icon_arrow(cr, cx, cy, 24, fg, EDIT_ICONS[action])
        elif action == "bksp":
            icon_bksp(cr, cx, cy, 20, fg)
        elif action in ("wordleft", "wordright"):
            icon_arrow(cr, cx + (-14 if action == "wordleft" else 14), cy, 18, fg, "left" if action == "wordleft" else "right")
            P.text(cr, label, cx + (6 if action == "wordleft" else -6), cy, 13, fg)
        else:
            P.text(cr, label, cx, cy, 15, fg, "medium", max_w=bw - 8)
