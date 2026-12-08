"""Key layouts and geometry. Pure Python, shared by the window, the renderer and the tests.

A layout is a list of rows; a row is a list of Key. Widths are in key units (a letter key is
1); every row of a layout is 10 units wide. Layers: letters, symbols, symbols2, digits (number
pad), phone. The emoji page is drawn separately (emoji.py)."""

# Long-press alternates. The first entry of a top-row letter is its digit (Gboard style).
ALTS = {
    "q": "1", "w": "2", "e": "3èéêëēėę", "r": "4", "t": "5", "y": "6ÿ", "u": "7ûüùúū",
    "i": "8îïíīįì", "o": "9ôöòóœøōõ", "p": "0",
    "a": "àáâäæãåā", "s": "ßśš", "d": "", "l": "ł", "z": "žźż", "c": "çćč", "n": "ñń",
    ".": ",?!'\"-:;@#/", ",": "", "-": "–—_", "'": "\"‘’", "!": "¡", "?": "¿", "$": "€£¥¢₹",
    "0": "°∅", "%": "‰", "/": "\\", "*": "★†", "=": "≠≈", "<": "≤«", ">": "≥»",
}

TOP_DIGITS = dict(zip("qwertyuiop", "1234567890"))


NUMBER_ROW_SCALE = 0.8      # the number row is a little shorter than a letter row


class Key:
    __slots__ = ("label", "action", "value", "width", "kind", "alts", "rect", "hint", "row_scale")

    def __init__(self, label, action="char", value=None, width=1.0, kind="letter", alts=None, hint=None):
        self.label = label
        self.action = action          # char shift bksp layer space enter emoji
        self.value = label if value is None else value
        self.width = width
        self.kind = kind              # letter | mod | space | enter | sym
        self.alts = ALTS.get(label, "") if alts is None and action == "char" else (alts or "")
        self.hint = hint
        self.rect = (0, 0, 0, 0)
        self.row_scale = 1.0

    def __repr__(self):
        return f"Key({self.label!r})"


def _chars(s, kind="letter", hints=True):
    return [Key(c, kind=kind, hint=TOP_DIGITS.get(c) if hints else None) for c in s]


def bottom_row(switch_label, switch_to, purpose_key=",", numpad=False):
    """The bottom row; on the symbol pages the emoji key gives way to 1234, the number pad (Gboard)."""
    return [Key(switch_label, "layer", switch_to, 1.5, "mod"),
            Key(purpose_key, kind="sym"),
            Key("1234", "layer", "numpad", 1.0, "mod") if numpad else Key("emoji", "emoji", None, 1.0, "mod"),
            Key("space", "space", " ", 4.0, "space"),
            Key(".", kind="sym"),
            Key("enter", "enter", None, 1.5, "enter")]


def number_row():
    """The optional row of digits above the letters (Settings: Number row); long press gives
    the symbol Gboard puts there."""
    row = [Key(c, kind="sym", alts=a) for c, a in zip("1234567890", "!@#$%^&*()")]
    for k in row:
        k.row_scale = NUMBER_ROW_SCALE
    return row


TERM_ROW_SCALE = NUMBER_ROW_SCALE     # the terminal row matches the number row's height


def terminal_row():
    """Keys a terminal needs that a phone keyboard lacks (board #260). Shown above every page while the focused
    field says it is a terminal (text-input purpose terminal: foot). Ctrl and Alt latch for the next key; the
    others are sent as real keys through the uinput keyboard (shortcuts.py)."""
    spec = [("esc", "esc"), ("tab", "tab"), ("ctrl", "ctrl"), ("alt", "alt"),
            ("\u2190", "left"), ("\u2193", "down"), ("\u2191", "up"), ("\u2192", "right")]
    row = [Key(label, "term", value, kind="mod") for label, value in spec]
    row += [Key(c, kind="sym", alts="") for c in "|~/"]
    for k in row:
        k.width = 10 / len(row)
        k.row_scale = TERM_ROW_SCALE
    return row


def letters(numrow=False):
    return ([number_row()] if numrow else []) + [
        _chars("qwertyuiop", hints=not numrow),
        [Key("", "pad", width=0.5, kind="pad")] + _chars("asdfghjkl") + [Key("", "pad", width=0.5, kind="pad")],
        [Key("shift", "shift", None, 1.5, "mod")] + _chars("zxcvbnm") + [Key("bksp", "bksp", None, 1.5, "mod")],
        bottom_row("?123", "symbols"),
    ]


def symbols():
    return [
        _chars("1234567890", "sym"),
        _chars("@#$_&-+()/", "sym"),
        [Key("=\\<", "layer", "symbols2", 1.5, "mod")] + _chars("*\"':;!?", "sym") + [Key("bksp", "bksp", None, 1.5, "mod")],
        bottom_row("ABC", "letters", numpad=True),
    ]


def symbols2():
    return [
        _chars("~`|•√π÷×¶∆", "sym"),
        _chars("£¢€¥^°={}\\", "sym"),
        [Key("?123", "layer", "symbols", 1.5, "mod")] + _chars("%©®™✓[]", "sym") + [Key("bksp", "bksp", None, 1.5, "mod")],
        bottom_row("ABC", "letters", numpad=True),
    ]


def numpad():
    """The 1234 page of the symbol layers (Gboard): digits in a 3x3 pad with 0 below, operators on the left,
    space, backspace and enter on the right; ABC goes back to the letters, ?123 to the symbols."""
    side, mid = 1.6, (10 - 2 * 1.6) / 3
    rows = [
        [Key("+", kind="mod", alts="±")] + _chars("123", "sym") + [Key("%", kind="mod", alts="‰")],
        [Key("-", kind="mod", alts="–—_")] + _chars("456", "sym") + [Key("space", "space", " ", kind="space")],
        [Key("*", kind="mod", alts="/×÷")] + _chars("789", "sym") + [Key("bksp", "bksp", None, kind="mod")],
        [Key("ABC", "layer", "letters", kind="mod"), Key(",", kind="sym", alts=""), Key("0", kind="sym", alts=""),
         Key(".", kind="sym", alts=""), Key("enter", "enter", None, kind="enter")],
    ]
    for r in rows:
        for i, k in enumerate(r):
            k.width = side if i in (0, len(r) - 1) else mid
            if k.kind == "sym":
                k.alts = ""
    return rows


def digits(phone=False):
    w = 10 / 4
    last = "*0#" if phone else ",0."
    rows = [
        _chars("123", "sym") + [Key("-", kind="mod")],
        _chars("456", "sym") + [Key("space", "space", " ", kind="space")],
        _chars("789", "sym") + [Key("bksp", "bksp", None, kind="mod")],
        _chars(last, "sym") + [Key("enter", "enter", None, kind="enter")],
    ]
    if phone:
        rows[0][3] = Key("+", kind="mod")
    for r in rows:
        for k in r:
            k.width = w
            k.alts = ""
    return rows


LAYERS = {"letters": letters, "symbols": symbols, "symbols2": symbols2, "numpad": numpad,
          "digits": digits, "phone": lambda: digits(True)}

# Key height option, like Gboard's Keyboard height setting (extra short to tall).
HEIGHTS = {"xs": 0.86, "s": 0.93, "m": 1.0, "l": 1.08, "xl": 1.16}

# Every size in this file and in render.py is in design px: a 360 px wide portrait phone, 804 px tall
# (Android dp on a typical phone). zoom() turns them into the compositor's logical px, so the keyboard keeps its
# size on the glass when the shell's scale changes (scale 3 is 1, scale 2 is 1.5). It was drawn 1:1 in logical px
# until 2026-11-17 and shrank to 24% of the screen when the shell went from scale 3 to 2.
DESIGN_W = 360


def zoom(width, screen_h=None):
    """Logical px per design px for a surface `width` wide on a screen `screen_h` tall (None: unknown)."""
    short = min(width, screen_h) if screen_h else width
    return max(0.75, min(3.0, short / DESIGN_W))
ONE_HAND_FRAC = 0.82        # one-handed mode: the keys take this share of the width


def build(name, prefs=None, terminal=False):
    """Rows of layer `name` with the owner's options (number row), and the terminal row on top in a terminal."""
    rows = letters(numrow=bool((prefs or {}).get("number_row"))) if name == "letters" else LAYERS[name]()
    if terminal and name in ("letters", "symbols", "symbols2", "numpad"):
        rows = [terminal_row()] + rows
    return rows


def side_keys():
    """One-handed mode: the column on the free side (switch side, back to full width)."""
    return [Key("swap", "onehand", "swap", 1.0, "side"), Key("full", "onehand", "off", 1.0, "side")]


class Geometry:
    """Places a layout in a surface of width w. Heights in logical px.

    Options (prefs): number_row (adds a shorter row of digits to the letters), height (s, m, l,
    xl: scales the rows), one_handed (None, "left", "right": keys narrower, on that side, with a
    column of two buttons on the other)."""

    def __init__(self, width, strip_h=48, row_h=None, pad_top=2, pad_bottom=10, screen_h=None, prefs=None,
                 terminal=False):
        prefs = prefs or {}
        self.terminal = bool(terminal)
        landscape = bool(screen_h and width > screen_h)
        if landscape and row_h is None:
            # landscape: a full-height keyboard would leave the app a sliver (360 px tall
            # screen), so rows and the strip get shorter, as on Gboard
            strip_h, pad_top, pad_bottom = 34, 2, 3
            row_h = max(32, min(40, round(screen_h * 0.1)))
        self.width = width
        self.landscape = landscape
        self.number_row = bool(prefs.get("number_row"))
        self.one_handed = prefs.get("one_handed") if prefs.get("one_handed") in ("left", "right") and not landscape else None
        self.keys_w = width * ONE_HAND_FRAC if self.one_handed else width
        self.keys_x = width - self.keys_w if self.one_handed == "right" else 0.0
        self.unit = self.keys_w / 10.0
        self.strip_h = strip_h
        scale = HEIGHTS.get(prefs.get("height"), 1.0) if not landscape else 1.0
        # Gboard proportions (2026-11-17, port/logs/night/keyboard.md): a row is 58 px on a 360 px phone (keys
        # 47 tall, 31 wide), strip 48; with the nav bar the keyboard takes about 40% of a portrait screen.
        self.row_h = row_h or round(max(50, min(64, width / 10.0 * 1.61)) * scale)
        self.pad_top = pad_top
        self.pad_bottom = pad_bottom
        extra = (NUMBER_ROW_SCALE if self.number_row else 0) + (TERM_ROW_SCALE if self.terminal else 0)
        self.height = round(strip_h + pad_top + (4 + extra) * self.row_h + pad_bottom)

    def place(self, rows):
        y = self.strip_h + self.pad_top
        for row in rows:
            total = sum(k.width for k in row)
            h = self.row_h * (row[0].row_scale if row else 1.0)
            x = self.keys_x + (self.keys_w - total * self.unit) / 2
            for k in row:
                w = k.width * self.unit
                k.rect = (x, y, w, h)
                x += w
            y += h
        if self.one_handed:
            # the side column: two buttons over the full key height, on the free side
            top = self.strip_h + self.pad_top
            col_w = self.width - self.keys_w
            col_x = 0.0 if self.one_handed == "right" else self.keys_w
            half = (y - top) / 2
            swap, full = side_keys()
            swap.rect = (col_x, top, col_w, half)
            full.rect = (col_x, top + half, col_w, half)
            for row in rows:          # in every row; hit() picks the one under the finger
                row += [swap, full]
        return rows

    def hit(self, rows, x, y):
        """The key under (x, y); touches in gaps and pads go to the nearest key in the row."""
        if y < self.strip_h or not rows:
            return None
        row = rows[-1]
        for r in rows:
            if r and y < r[0].rect[1] + r[0].rect[3]:
                row = r
                break
        best, bd = None, 1e9
        for k in row:
            if k.kind == "pad":
                continue
            kx, ky, kw, kh = k.rect
            if k.kind == "side" and not ky <= y < ky + kh:
                continue
            d = 0 if kx <= x < kx + kw else min(abs(x - kx), abs(x - kx - kw))
            if d < bd:
                best, bd = k, d
        return best

    def letter_centers(self, rows):
        out = {}
        for row in rows:
            for k in row:
                if k.action == "char" and len(k.value) == 1 and ("a" <= k.value <= "z" or k.value == "'"):
                    x, y, w, h = k.rect
                    out[k.value] = (x + w / 2, y + h / 2)
        return out
