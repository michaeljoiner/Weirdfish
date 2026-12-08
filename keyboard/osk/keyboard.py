"""The keyboard controller: touch handling (taps, rolling two-thumb taps, long press accents,
glide with a live preview, space-bar cursor, backspace repeat and slide-left word delete),
layers and pages (keys, emoji, emoji search, clipboard, text editing, settings), and the view
state the renderer draws. No GTK here: the window (main.py) feeds touches in and gives it a
scheduler, so the whole thing runs in tests on any machine."""
import math
import time

import layouts
import prefs as Prefs
from emoji import EmojiPage
from typist import Typist
import wl


def shortcuts_names():
    """Key names the uinput keyboard can send (empty on the Mac without python-evdev)."""
    import shortcuts
    return shortcuts.NAMES


LONG_PRESS_MS = 330
REPEAT_DELAY_MS = 380
REPEAT_MS = 55
FORGET_MS = 650
PIN_MS = 500
SHIFT_DOUBLE_S = 0.32
PREVIEW_S = 0.05             # glide preview: decode the path so far at most this often
DEL_START = 0.6              # backspace slide: key widths to the left before words are taken
DEL_STEP = 0.75              # ... then one more word every this many key widths
SLOP = 0.3                   # key widths a finger may drift before a long press no longer counts


class View:
    """Everything the renderer reads."""

    def __init__(self, geo, theme):
        self.geo = geo
        self.theme = theme
        self.rows = []
        self.layer = "letters"
        self.page = "keys"           # keys | emoji | clips | edit | settings
        self.shift = 0
        self.pressed = set()
        self.preview = None
        self.popup = None            # (key, alts, selected)
        self.trail = []
        self.suggestions = []
        self.strip_pressed = None
        self.panel_pressed = None    # index of the pressed cell on the edit or settings panel
        self.mic = "idle"            # idle | listening | busy
        self.mic_level = 0.0
        self.dict_text = ""          # dictation: the words heard so far
        self.toast = None
        self.clip_chip = None
        self.clips = []
        self.pinned = []
        self.enter_label = "return"
        self.space_label = ""
        self.show_hints = True
        self.emoji = None
        self.tools_open = False      # the toolbar instead of the suggestions
        self.glide_word = None       # live glide preview
        self.del_label = None        # backspace slide: what a lift would delete
        self.search = None           # emoji search query (None: not searching)
        self.search_results = []
        self.edit_select = False     # text editing panel: arrows extend the selection
        self.prefs = dict(Prefs.DEFAULTS)


class Touch:
    __slots__ = ("x0", "y0", "x", "y", "key", "mode", "timer", "points", "done", "slot", "cursor_x", "t0",
                 "preview_at", "preview_n", "del_n")

    def __init__(self, x, y):
        self.x0 = self.x = x
        self.y0 = self.y = y
        self.key = None
        self.mode = "tap"            # tap | glide | popup | cursor | repeat | delword | strip | emoji | panel ...
        self.timer = None
        self.points = [(x, y)]
        self.done = False            # the key already acted (rolling tap, repeat)
        self.slot = None
        self.cursor_x = x
        self.t0 = time.monotonic()
        self.preview_at = 0.0
        self.preview_n = 0
        self.del_n = 0


class Keyboard:
    def __init__(self, width, theme, sink, engine=None, scheduler=None, haptic=None, redraw=None,
                 emoji_data=None, emoji_recent=None, settings=None, prefs=None, shortcuts=None):
        self.screen_h = None
        self.prefs = dict(prefs or Prefs.DEFAULTS)
        if settings and not prefs:
            for k in ("glide", "autocorrect", "predict"):
                if k in settings:
                    self.prefs[k] = settings[k]
        self.terminal = False            # the focused field is a terminal: the terminal row shows (#260)
        self.term_mods = set()           # latched Ctrl / Alt from the terminal row, for the next key
        self.geo = layouts.Geometry(width, prefs=self.prefs)
        self.view = View(self.geo, theme)
        self.view.term_mods = self.term_mods
        self.view.prefs = self.prefs
        self.engine = engine
        self.typist = Typist(sink, engine)
        self.sched = scheduler           # sched.add(ms, fn) -> handle; sched.cancel(handle)
        self.haptic = haptic or (lambda name: None)
        self.redraw = redraw or (lambda: None)
        self.settings = settings or {"glide": True}
        self.view.vibrate = self.settings.get("haptics", True)
        self.shortcuts = shortcuts       # shortcuts.Shortcuts (uinput) or None
        self.touches = {}
        self.last_shift_tap = 0.0
        self.on_mic = None
        self.on_hide = None
        self.on_clip_paste = None
        self.on_resize = None            # called when the keyboard height changes
        self.on_prefs = None             # called with the prefs dict after the owner changed one
        self.on_vibrate = None           # the settings panel's Vibration switch was tapped (main.py saves it)
        self.on_pinned = None            # called with the pinned list after a change
        self.on_translate = None         # the toolbar's translate button (main.py)
        self.emoji_kw = None
        self.view.emoji = EmojiPage(emoji_data, emoji_recent)
        self._toast_timer = None
        self._apply_typist_options()
        self.set_layer("letters")

    # ---------- state ----------
    def set_width(self, width, screen_h=None):
        if abs(width - self.geo.width) < 0.5 and screen_h == self.screen_h:
            return
        self.screen_h = screen_h
        self._regeo(width)

    def _regeo(self, width=None):
        old = self.geo.height
        self.geo = layouts.Geometry(width or self.geo.width, screen_h=self.screen_h, prefs=self.prefs,
                                    terminal=self.terminal)
        self.view.geo = self.geo
        self.view.emoji.rows = None
        self.set_layer(self.view.layer)
        if self.geo.height != old and self.on_resize:
            self.on_resize()

    def set_prefs(self, changes):
        """The owner changed options on the settings panel (or they were reloaded)."""
        before = dict(self.prefs)
        self.prefs.update(changes)
        self.view.prefs = self.prefs
        if any(before.get(k) != self.prefs.get(k) for k in ("number_row", "height", "one_handed")):
            self._regeo()
        self._apply_typist_options()
        self.typist.configure(self.typist.purpose, self.typist.hint)
        self.typist.update()
        if self.on_prefs and before != self.prefs:
            self.on_prefs(dict(self.prefs))
        self.sync()

    def _apply_typist_options(self):
        self.typist.options = {k: self.prefs.get(k, True) for k in ("autocorrect", "predict", "emoji_suggest")}

    def set_emoji_kw(self, kw):
        self.emoji_kw = kw
        self.typist.emoji_kw = kw

    @property
    def height(self):
        return self.geo.height

    def set_layer(self, name):
        self.view.layer = name
        self.view.rows = self.geo.place(layouts.build(name, self.prefs, terminal=self.terminal))
        if name == "letters" and self.engine:
            self.engine.set_layout(self.geo.letter_centers(self.view.rows), self.geo.unit, self.geo.row_h)
        self.sync()

    def activate(self, purpose, hint):
        """A text field got focus (or changed type)."""
        self.typist.configure(purpose, hint)
        self.term_mods.clear()
        terminal = purpose == wl.PURPOSE_TERMINAL
        if terminal != self.terminal:
            self.terminal = terminal
            self._regeo()
        self.view.enter_label = "go" if purpose in (wl.PURPOSE_URL,) else "return"
        self.view.page = "keys"
        self.view.tools_open = False
        self.view.search = None
        want = self.typist.layer_for_purpose()
        if want != self.view.layer:
            self.set_layer(want)
        self.sync()

    def sync(self):
        self.view.shift = self.typist.shift
        self.view.suggestions = self.typist.suggestions
        self.redraw()

    def toast(self, text, ms=1800):
        self.view.toast = text
        if self.sched:
            if self._toast_timer:
                self.sched.cancel(self._toast_timer)
            self._toast_timer = self.sched.add(ms, self._clear_toast)
        self.redraw()

    def _clear_toast(self):
        self._toast_timer = None
        self.view.toast = None
        self.redraw()
        return False

    def hidden(self):
        """The keyboard went away: drop transient state and timers."""
        self.reset_touches()
        v = self.view
        v.page = "keys"
        v.tools_open = False
        v.search = None
        v.edit_select = False
        if self._toast_timer and self.sched:
            self.sched.cancel(self._toast_timer)
        self._toast_timer = None
        v.toast = None

    def reset_touches(self):
        for t in self.touches.values():
            self._cancel_timer(t)
        self.touches.clear()
        v = self.view
        v.pressed.clear()
        v.preview = v.popup = None
        v.trail = []
        v.strip_pressed = None
        v.panel_pressed = None
        v.glide_word = None
        v.del_label = None
        self.view.emoji.pressed = None

    # ---------- timers ----------
    def _timer(self, t, ms, fn):
        self._cancel_timer(t)
        if self.sched:
            t.timer = self.sched.add(ms, fn)

    def _cancel_timer(self, t):
        if t.timer is not None and self.sched:
            self.sched.cancel(t.timer)
        t.timer = None

    # ---------- touches ----------
    def down(self, seq, x, y):
        now = time.monotonic()
        for s, old in list(self.touches.items()):
            if now - old.t0 > 10.0:
                self._cancel_timer(old)
                self.touches.pop(s, None)
        t = Touch(x, y)
        self.touches[seq] = t
        v = self.view
        if v.page == "emoji":
            t.mode = "emoji"
            kind, payload = v.emoji.hit(v, x, y)
            v.emoji.pressed = (kind, payload) if kind else None
            t.slot = (kind, payload)
            if kind:
                self.haptic("tick")
            if kind == "bksp":
                self.typist.backspace()
                t.done = True
                self._timer(t, REPEAT_DELAY_MS, lambda: self._repeat(t))
            self.redraw()
            return
        if y < self.geo.strip_h:
            from render import strip_slots
            t.mode = "strip"
            for i, (sx, sw, kind, payload) in enumerate(strip_slots(v)):
                if sx <= x < sx + sw:
                    t.slot = (i, kind, payload)
                    v.strip_pressed = i
                    if kind == "sugg" and self.engine and payload.kind not in ("predict", "emoji", "revert"):
                        self._timer(t, FORGET_MS, lambda: self._forget(t))
                    break
            self.redraw()
            return
        if v.page == "clips":
            t.mode = "clips"
            from render import clip_rows
            for i, row in enumerate(clip_rows(v)):
                rx, ry, rw, rh = row[:4]
                if rx <= x < rx + rw and ry <= y < ry + rh:
                    t.slot = i
                    v.panel_pressed = i
                    self._timer(t, PIN_MS, lambda: self._pin(t))
                    self.redraw()
                    break
            return
        if v.page in ("edit", "settings"):
            from render import edit_cells, settings_cells
            cells = edit_cells(v) if v.page == "edit" else settings_cells(v)
            t.mode = "panel"
            for i, c in enumerate(cells):
                if c[0] <= x < c[0] + c[2] and c[1] <= y < c[1] + c[3]:
                    t.slot = c
                    v.panel_pressed = i
                    self.haptic("tick")
                    if v.page == "edit" and c[4] in ("left", "right", "up", "down", "bksp", "wordleft", "wordright"):
                        self._edit(c[4])
                        t.done = True
                        self._timer(t, REPEAT_DELAY_MS, lambda: self._edit_repeat(t))
                    break
            self.redraw()
            return
        # rolling: a second finger lands while the first is still down, so the first key fires now
        for other in list(self.touches.values()):
            if other is not t and other.mode == "tap" and not other.done and other.key is not None:
                self._fire(other)
                other.done = True
                v.pressed.discard(other.key)
        key = self.geo.hit(v.rows, x, y)
        t.key = key
        if key is None:
            return
        self.haptic("tick")
        v.pressed.add(key)
        v.preview = key
        if key.action == "bksp":
            t.mode = "repeat"
            self._backspace()
            t.done = True
            self._timer(t, REPEAT_DELAY_MS, lambda: self._repeat(t))
            self.sync()
            return
        if key.action == "space":
            t.mode = "tap"
        elif key.action == "char" and (key.alts or key.hint) and v.search is None:
            self._timer(t, LONG_PRESS_MS, lambda: self._long_press(t))
        self.redraw()

    def _backspace(self):
        v = self.view
        if v.search is not None:
            v.search = v.search[:-1]
            self._search_update()
            return
        self.typist.backspace()

    def _repeat(self, t):
        if self.touches.get(self._seq_of(t)) is not t or t.mode not in ("repeat", "emoji"):
            return False
        if self.view.page == "emoji":
            self.typist.backspace()
        else:
            self._backspace()
        self.haptic("tick")
        self.sync()
        self._timer(t, REPEAT_MS, lambda: self._repeat(t))
        return False

    def _seq_of(self, t):
        for s, v in self.touches.items():
            if v is t:
                return s
        return None

    def _long_press(self, t):
        t.timer = None
        if t.mode != "tap" or t.done or t.key is None:
            return False
        k = t.key
        alts = (k.hint or "") + "".join(c for c in (k.alts or "") if c != k.hint)
        if not alts:
            return False
        alts = k.value + alts if k.kind == "letter" else alts
        t.mode = "popup"
        self.haptic("press")
        sel = 1 if len(alts) > 1 and (k.kind == "letter" or k.row_scale != 1.0) else 0
        self.view.popup = (k, alts, sel)
        self.view.preview = None
        self.redraw()
        return False

    def _forget(self, t):
        t.timer = None
        if t.mode != "strip" or not t.slot:
            return False
        _i, kind, payload = t.slot
        if kind == "sugg" and self.engine:
            self.engine.forget(payload.text)
            t.mode = "consumed"
            self.haptic("press")
            self.view.strip_pressed = None
            self.typist.update()
            self.sync()
            self.toast(f"Removed “{payload.text}” from your words")
        return False

    def _pin(self, t):
        """Long press on a clipboard row: pin it (kept across restarts) or unpin it."""
        t.timer = None
        from render import clip_rows
        rows = clip_rows(self.view)
        if t.mode != "clips" or t.slot is None or t.slot >= len(rows):
            return False
        text, pinned = rows[t.slot][4], rows[t.slot][5]
        v = self.view
        if pinned:
            v.pinned = [p for p in v.pinned if p != text]
        else:
            v.pinned = [text] + [p for p in v.pinned if p != text][:Prefs.PIN_MAX - 1]
        t.mode = "consumed"
        v.panel_pressed = None
        self.haptic("press")
        if self.on_pinned:
            self.on_pinned(list(v.pinned))
        self.toast("Unpinned" if pinned else "Pinned: kept on this phone until you unpin it")
        return False

    def move(self, seq, x, y):
        t = self.touches.get(seq)
        if t is None:
            return
        v = self.view
        dx, dy = x - t.x, y - t.y
        t.x, t.y = x, y
        unit = self.geo.unit
        if t.mode == "emoji":
            if abs(y - t.y0) > 10 or t.slot == ("scroll", None):
                if t.slot and t.slot[0] in ("bksp",):
                    return
                t.slot = ("scroll", None)
                v.emoji.pressed = None
                v.emoji.scroll -= dy
                v.emoji.clamp(v)
                self.redraw()
            return
        if t.mode == "clips":
            if t.slot is not None and math.hypot(x - t.x0, y - t.y0) > 12:
                self._cancel_timer(t)
                t.slot = None
                v.panel_pressed = None
                self.redraw()
            return
        if t.mode == "popup":
            k, alts, sel = v.popup
            t.points.append((x, y))
            kx, ky, kw, kh = k.rect
            if (y > ky + kh * 1.6 or abs(x - (kx + kw / 2)) > unit * 4) and k.kind == "letter" \
                    and v.layer == "letters" and self.prefs.get("glide", True) and self.typist.glide_on \
                    and v.search is None and sum(1 for o in self.touches.values() if not o.done) == 1:
                # the finger held still, then went on across the keys: a glide after all
                v.popup = None
                t.mode = "glide"
                v.trail = t.points
                self.redraw()
                return
            from render import popup_cells
            cells = popup_cells(k, alts, v)
            for i, (cx, _cy, cw, _ch, _c) in enumerate(cells):
                if cx <= x < cx + cw:
                    sel = i
            if x < cells[0][0]:
                sel = 0
            if x >= cells[-1][0] + cells[-1][2]:
                sel = len(cells) - 1
            if sel != v.popup[2]:
                self.haptic("tick")
                v.popup = (k, alts, sel)
                self.redraw()
            return
        if t.mode == "glide":
            t.points.append((x, y))
            v.trail = t.points
            now = time.monotonic()
            if now - t.preview_at >= PREVIEW_S and len(t.points) - t.preview_n >= 3:
                t.preview_at = now
                t.preview_n = len(t.points)
                v.glide_word = self.typist.glide_preview(t.points)
            self.redraw()
            return
        if t.mode == "repeat" and t.key is not None and t.key.action == "bksp" and v.search is None:
            if t.x0 - x > unit * DEL_START:
                self._cancel_timer(t)
                t.mode = "delword"
        if t.mode == "delword":
            n = 0 if t.x0 - x <= unit * DEL_START * 0.5 else 1 + int(max(0.0, t.x0 - x - unit * DEL_START) / (unit * DEL_STEP))
            n = min(n, 30)
            if n != t.del_n:
                text = self.typist.words_back(n) if n else ""
                if text is not None and n and not text:
                    n = t.del_n                  # nothing more to take
                elif n != t.del_n:
                    t.del_n = n
                    self.haptic("tick")
                    if not n:
                        v.del_label = None
                    elif text is None:
                        v.del_label = f"Delete {n} word{'s' if n > 1 else ''}"
                    else:
                        v.del_label = "Delete “" + " ".join(text.split()) + "”"
                    self.redraw()
            return
        if t.mode == "tap" and t.key is not None and not t.done:
            dist = math.hypot(x - t.x0, y - t.y0)
            if t.timer is not None and dist > unit * SLOP and t.key.action == "char":
                # the finger is moving (a slow glide start): no accent popup
                self._cancel_timer(t)
            if t.key.action == "space" and abs(x - t.x0) > unit * 0.6:
                t.mode = "cursor"
                self._cancel_timer(t)
                t.cursor_x = t.x0
                v.preview = None
            elif (t.key.action == "char" and t.key.kind == "letter" and v.layer == "letters"
                  and dist > unit * 0.55 and sum(1 for o in self.touches.values() if not o.done) == 1
                  and self.prefs.get("glide", True) and self.typist.glide_on and v.search is None):
                t.mode = "glide"
                self._cancel_timer(t)
                v.pressed.discard(t.key)
                v.preview = None
                t.points.append((x, y))
                v.trail = t.points
                self.redraw()
                return
        if t.mode == "cursor":
            step = unit * 0.45
            while x - t.cursor_x >= step:
                t.cursor_x += step
                self.typist.cursor(1)
                self.haptic("tick")
            while t.cursor_x - x >= step:
                t.cursor_x -= step
                self.typist.cursor(-1)
                self.haptic("tick")
            self.sync()

    def up(self, seq, x=None, y=None):
        t = self.touches.pop(seq, None)
        if t is None:
            return
        if x is not None:
            t.x, t.y = x, y
        self._cancel_timer(t)
        v = self.view
        if t.mode == "emoji":
            v.emoji.pressed = None
            kind, payload = t.slot or (None, None)
            if kind == "emoji":
                self.typist.commit_text(payload)
                v.emoji.use(payload)
            elif kind == "cat":
                v.emoji.jump(v, payload)
            elif kind == "abc":
                v.page = "keys"
            elif kind == "search":
                self.start_search()
            self.sync()
            return
        if t.mode == "strip":
            v.strip_pressed = None
            if t.slot and abs(t.x - t.x0) < 30:
                self._strip_tap(*t.slot)
            self.sync()
            return
        if t.mode == "consumed":
            self.sync()
            return
        if t.mode == "clips":
            v.panel_pressed = None
            from render import clip_rows
            rows = clip_rows(v)
            if t.slot is not None and t.slot < len(rows):
                self.typist.commit_text(rows[t.slot][4])
                v.page = "keys"
            self.sync()
            return
        if t.mode == "panel":
            v.panel_pressed = None
            if t.slot and not t.done:
                if v.page == "edit":
                    self._edit(t.slot[4])
                else:
                    self._setting(t.slot[4], t.slot[5])
            self.sync()
            return
        if t.key is not None:
            v.pressed.discard(t.key)
        if v.preview is t.key:
            v.preview = None
        if t.mode == "glide":
            v.trail = []
            v.glide_word = None
            if len(t.points) >= 3:
                self.typist.glide(t.points)
            self.sync()
            return
        if t.mode == "delword":
            v.del_label = None
            if t.del_n:
                text = self.typist.words_back(t.del_n)
                if text is None:
                    if self.shortcuts and self.shortcuts.send("ctrl+backspace", t.del_n):
                        self.typist.unknown()
                elif text:
                    self.typist.delete_back(text)
                self.haptic("press")
            self.sync()
            return
        if t.mode == "popup":
            k, alts, sel = v.popup
            v.popup = None
            if v.search is not None:
                v.search += alts[sel]
                self._search_update()
            else:
                self.typist.char(alts[sel], t.x0, t.y0)
            self.sync()
            return
        if t.mode == "cursor" or t.done:
            self.sync()
            return
        if t.key is not None:
            self._fire(t)
        self.sync()

    def cancel(self, seq):
        t = self.touches.pop(seq, None)
        if t is None:
            return
        self._cancel_timer(t)
        v = self.view
        v.pressed.discard(t.key)
        v.preview = v.popup = None
        v.trail = []
        v.glide_word = None
        v.del_label = None
        v.strip_pressed = None
        v.panel_pressed = None
        self.redraw()

    def _fire(self, t):
        k = t.key
        ty = self.typist
        a = k.action
        v = self.view
        if v.search is not None and a in ("char", "space", "enter", "layer"):
            return self._search_key(k)
        if a == "char" and self.term_mods and self._term_send(k.value.lower()):
            pass
        elif a == "char":
            v.tools_open = False
            ty.char(k.value, t.x0, t.y0)
        elif a == "term":
            if k.value in ("ctrl", "alt"):
                self.term_mods ^= {k.value}
            else:
                self._term_send(k.value)
        elif a == "space":
            ty.space()
            if v.layer in ("symbols", "symbols2"):
                self.set_layer("letters")
        elif a == "enter":
            ty.enter()
        elif a == "shift":
            now = time.monotonic()
            if now - self.last_shift_tap < SHIFT_DOUBLE_S and ty.shift == 1:
                ty.double_shift()
            else:
                ty.tap_shift()
            self.last_shift_tap = now
        elif a == "layer":
            self.set_layer(k.value)
        elif a == "emoji":
            self.open_emoji()
        elif a == "onehand":
            side = self.prefs.get("one_handed")
            self.set_prefs({"one_handed": None if k.value == "off" else ("left" if side == "right" else "right")})
        self.sync()

    def _term_send(self, name):
        """A terminal row key, or a letter with Ctrl/Alt latched, as a real key press (uinput). The latch is
        used up either way. False when the key cannot be sent so (the caller types it normally)."""
        mods = [m for m in ("ctrl", "alt") if m in self.term_mods]
        self.term_mods.clear()
        sc = self.shortcuts
        if name == " ":
            name = "space"
        if not sc or name not in shortcuts_names():
            return False
        if sc.send("+".join(mods + [name])):
            self.typist.unknown()        # the field changed behind the typist's back
            self.haptic("press")
            return True
        return False

    # ---------- strip ----------
    def _strip_tap(self, _i, kind, payload):
        v = self.view
        if kind == "sugg":
            self.typist.pick(payload)
        elif kind == "mic" and self.on_mic:
            self.on_mic()
        elif kind == "tools":
            v.tools_open = not v.tools_open
            if v.page != "keys":
                v.page = "keys"
                v.tools_open = False
        elif kind == "clips":
            v.page = "keys" if v.page == "clips" else "clips"
        elif kind == "edit":
            v.page = "keys" if v.page == "edit" else "edit"
            if v.page == "edit" and self.shortcuts:
                self.shortcuts.open()           # the compositor needs a moment to add the device
        elif kind == "settings":
            v.page = "keys" if v.page == "settings" else "settings"
        elif kind == "onehand":
            side = self.prefs.get("one_handed")
            self.set_prefs({"one_handed": None if side else "right"})
        elif kind == "search":
            self.start_search()
        elif kind == "translate" and self.on_translate:
            self.on_translate()
        elif kind == "chip":
            v.clip_chip = None
            self.typist.commit_text(payload)
        elif kind == "result":
            self.typist.commit_text(payload)
            v.emoji.use(payload)
        elif kind == "close":
            v.search = None
            v.page = "emoji"
        if kind in ("clips", "edit", "settings", "onehand"):
            v.tools_open = True

    # ---------- emoji ----------
    def open_emoji(self):
        v = self.view
        v.search = None
        v.page = "emoji"
        v.emoji.scroll = 0
        v.emoji.layout(self.geo.width)
        if not v.emoji.recent:
            v.emoji.jump(v, "smileys")

    def start_search(self):
        """Emoji search: the letters type into a query shown in the strip; results follow it."""
        v = self.view
        v.page = "keys"
        v.search = ""
        v.search_results = []
        if v.layer != "letters":
            self.set_layer("letters")
        self._search_update()

    def _search_key(self, k):
        v = self.view
        if k.action == "char":
            v.search += k.value.lower()
        elif k.action == "space":
            if v.search and not v.search.endswith(" "):
                v.search += " "
        elif k.action == "enter":
            if v.search_results:
                self.typist.commit_text(v.search_results[0])
                v.emoji.use(v.search_results[0])
            v.search = None
        elif k.action == "layer":
            self.set_layer(k.value)
            return
        self._search_update()

    def _search_update(self):
        v = self.view
        if v.search is None:
            return
        q = v.search.strip()
        if not q:
            v.search_results = list(v.emoji.recent[:12])
        elif self.emoji_kw is not None:
            v.search_results = self.emoji_kw.search(q, n=24)
        else:
            v.search_results = []
        self.redraw()

    # ---------- text editing panel ----------
    def _edit_repeat(self, t):
        if self.touches.get(self._seq_of(t)) is not t or not t.slot:
            return False
        self._edit(t.slot[4])
        self._timer(t, REPEAT_MS * 2, lambda: self._edit_repeat(t))
        return False

    def _edit(self, action):
        v = self.view
        ty = self.typist
        sc = self.shortcuts
        sel = "shift+" if v.edit_select else ""
        combos = {"left": "left", "right": "right", "up": "up", "down": "down", "home": "home", "end": "end",
                  "wordleft": "ctrl+left", "wordright": "ctrl+right"}
        if action in combos:
            combo = sel + combos[action]
            if sc and sc.send(combo):
                pass
            elif not sel and action in ("left", "right", "up", "down", "home", "end"):
                ty.sink.key({"left": "Left", "right": "Right", "up": "Up", "down": "Down",
                             "home": "Home", "end": "End"}[action])
            else:
                return self.toast("Needs python-evdev and /dev/uinput")
            ty.unknown()
        elif action == "select":
            v.edit_select = not v.edit_select
        elif action == "selectall":
            if sc and sc.send("ctrl+a"):
                v.edit_select = True
                ty.unknown()
        elif action in ("copy", "cut"):
            if sc and sc.send("ctrl+" + ("c" if action == "copy" else "x")):
                v.edit_select = False
                if action == "cut":
                    ty.unknown()
                self.toast("Copied" if action == "copy" else "Cut")
        elif action == "paste":
            text = v.clips[0] if v.clips else None
            if text:
                ty.commit_text(text)
            elif sc and sc.send("ctrl+v"):
                ty.unknown()
            v.edit_select = False
        elif action == "undo":
            if sc and sc.send("ctrl+z"):
                ty.unknown()
        elif action == "bksp":
            ty.backspace()
        elif action == "abc":
            v.page = "keys"
            v.tools_open = False
            v.edit_select = False
        self.sync()

    # ---------- settings panel ----------
    def _setting(self, kind, payload):
        if kind == "toggle" and payload == "vibrate":
            if self.on_vibrate:
                self.on_vibrate()
        elif kind == "toggle":
            self.set_prefs({payload: not self.prefs.get(payload, False)})
        elif kind == "height":
            self.set_prefs({"height": payload})
        elif kind == "onehand":
            self.set_prefs({"one_handed": payload})
        elif kind == "done":
            self.view.page = "keys"
            self.view.tools_open = False
