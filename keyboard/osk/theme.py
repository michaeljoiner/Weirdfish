"""Keyboard colors from the active phone theme (~/phone/theme/themes/<id>.css plus the accent
override in ~/.local/share/phone/settings.json), the same source bin/keyboard-theme used for
squeekboard."""
import json
import os
import re

HOME = os.path.expanduser("~")
SETTINGS = os.path.join(HOME, ".local/share/phone/settings.json")
THEMES = os.environ.get("PHONE_THEMES", os.path.join(HOME, "phone/theme/themes"))
# The theme as applied: the theme file plus the "From wallpaper" colors and the accent swatch
# (shell/appearance.mjs writes it). Read first; the theme file is the fallback.
THEME_CSS = os.environ.get("PHONE_THEME_CSS", os.path.join(HOME, "phone/theme/theme.css"))

DEFAULT = {"bg": "#0A0A0B", "surface": "#131315", "surface-2": "#1E1E21", "surface-3": "#141416",
           "text": "#EDEDEA", "text-dim": "#8E8E94", "accent": "#EDEDEA", "accent-text": "#0A0A0B",
           "border": "#222225", "radius-sm": "12px", "font": '"Geist", sans-serif'}


def parse_color(s, vars_=None, depth=0):
    """'#rgb', '#rrggbb', '#rrggbbaa', 'rgb()/rgba()', 'var(--x)' -> (r, g, b, a) floats."""
    s = (s or "").strip()
    m = re.match(r"var\(--([\w-]+)\)", s)
    if m and vars_ is not None and depth < 5:
        return parse_color(vars_.get(m.group(1), ""), vars_, depth + 1)
    if s.startswith("#"):
        h = s[1:]
        if len(h) in (3, 4):
            h = "".join(c * 2 for c in h)
        if len(h) in (6, 8):
            try:
                v = [int(h[i:i + 2], 16) / 255 for i in range(0, len(h), 2)]
            except ValueError:
                return None
            return tuple(v + [1.0] * (4 - len(v)))
    m = re.match(r"rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+%?))?\s*\)", s)
    if m:
        a = m.group(4)
        alpha = 1.0 if a is None else (float(a[:-1]) / 100 if a.endswith("%") else float(a))
        return (int(float(m.group(1))) / 255, int(float(m.group(2))) / 255, int(float(m.group(3))) / 255, alpha)
    return None


def mix(a, b, t):
    return tuple(a[i] + (b[i] - a[i]) * t for i in range(4))


def luminance(c):
    def ch(v):
        return v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4
    return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2])


def load(settings=SETTINGS, themes=THEMES, applied=THEME_CSS):
    try:
        with open(settings) as f:
            s = json.load(f)
    except (OSError, ValueError):
        s = {}
    app = s.get("appearance") or {}
    tid = app.get("theme") or "graphite"
    v = dict(DEFAULT)
    for path in ((applied, os.path.join(themes, f"{tid}.css")) if applied else (os.path.join(themes, f"{tid}.css"),)):
        try:
            css = open(path).read()
        except OSError:
            continue
        v.update(dict(re.findall(r"--([\w-]+)\s*:\s*([^;}]+)[;}]", css)))
        break
    if isinstance(app.get("accent"), str) and app["accent"].startswith("#"):
        v["accent"] = app["accent"]
    kb = s.get("keyboard") or {}
    return Theme(tid, v), {**haptic_flags(s), "glide": kb.get("glide", True),
                           "autocorrect": kb.get("autocorrect", True), "predict": kb.get("predict", True)}


def haptic_flags(s=None):
    """Key vibration from settings.json (a dict, or read from SETTINGS when None): "haptics" is what the keys do
    (the Haptics master switch and Keyboard vibration both on), "haptics_all" and "kb_vibrate" the two switches."""
    if s is None:
        try:
            with open(SETTINGS) as f:
                s = json.load(f)
        except (OSError, ValueError):
            s = {}
    h = s.get("haptics") if isinstance(s.get("haptics"), dict) else {}
    on_all, on_kb = bool(h.get("enabled", True)), bool(h.get("keyboard", True))
    return {"haptics": on_all and on_kb, "haptics_all": on_all, "kb_vibrate": on_kb}


class Theme:
    def __init__(self, tid, v):
        self.id = tid
        col = lambda k, d: parse_color(v.get(k, ""), v) or parse_color(DEFAULT.get(k, d), v) or parse_color(d)  # noqa: E731
        self.text = col("text", "#EDEDEA")
        self.dim = col("text-dim", "#8E8E94")
        bg = col("bg", "#0A0A0B")
        surface = col("surface", "#131315")
        key = col("surface-2", "#1E1E21")
        self.dark = luminance(bg[:3] + (1,)) < 0.3
        self.accent = col("accent", "#EDEDEA")
        self.on_accent = col("accent-text", "#0A0A0B")
        # Gboard's scheme (Material You, 2026-11-17): letter keys clearly lighter than the keyboard behind them
        # in the dark (white keys on a light grey in the light), function keys (shift, backspace, ?123, emoji)
        # tinted with the accent, Enter filled with it.
        if self.dark:
            self.bg = mix(bg, surface, 0.6)
            self.key = mix(key, self.text, 0.10)
        else:
            self.bg = mix(mix(bg, key, 0.75), self.text, 0.03)
            self.key = mix(surface, (1, 1, 1, 1), 0.5)
        if abs(luminance(self.key) - luminance(self.bg)) < 0.01:
            self.key = mix(self.key, self.text, 0.08)
        # an accent close to the text colour (graphite, oled) gives a plain grey: the mod keys then sit between
        # the keys and the background instead of matching the letters
        tint = 0.0 if abs(luminance(self.accent) - luminance(self.text)) < 0.05 else (0.24 if self.dark else 0.16)
        self.mod = mix(mix(self.key, self.bg, 0.45 if self.dark else 0.35), self.accent, tint)
        self.pressed = mix(self.key, self.text, 0.22)
        self.bubble = mix(self.key, self.text, 0.12) if self.dark else self.key
        self.border = col("border", "#222225")
        self.shadow = (0, 0, 0, 0.35 if self.dark else 0.24)
        m = re.match(r"\s*([\d.]+)px", v.get("radius-sm", "") or "")
        self.radius = max(6.0, min(10.0, float(m.group(1)) * 0.65 if m else 8.0))
        self.font = (v.get("font") or "Geist").split(",")[0].strip().strip("\"'") or "Geist"
        self.mono = (v.get("font-mono") or "monospace").split(",")[0].strip().strip("\"'")
