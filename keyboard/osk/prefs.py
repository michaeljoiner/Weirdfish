"""The keyboard's own options, set from its settings panel (the gear in the toolbar):
~/.local/share/phone/keyboard/prefs.json. Pinned clipboard items live next to it in
pinned.json (only what the owner pinned; recent copies stay in memory).

settings.json (`keyboard.glide`, `keyboard.autocorrect`, `keyboard.predict`) gives the defaults
until the owner changes an option on the panel; from then on prefs.json holds every option."""
import json
import os

DIR = os.path.expanduser("~/.local/share/phone/keyboard")
PATH = os.path.join(DIR, "prefs.json")
PINNED = os.path.join(DIR, "pinned.json")
PIN_MAX = 20

DEFAULTS = {
    "number_row": False,
    "height": "m",            # s m l xl (layouts.HEIGHTS)
    "one_handed": None,       # None, "left", "right"
    "glide": True,
    "autocorrect": True,
    "predict": True,
    "emoji_suggest": True,
}


def _read(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _write(path, data):
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path + ".tmp", "w", encoding="utf-8") as f:
            json.dump(data, f)
        os.replace(path + ".tmp", path)
        return True
    except OSError:
        return False


def load(settings=None, path=None):
    """The effective options: defaults < settings.json keyboard keys < prefs.json."""
    out = dict(DEFAULTS)
    for k in ("glide", "autocorrect", "predict"):
        if settings and k in settings:
            out[k] = bool(settings[k])
    own = _read(path or PATH, {})
    if isinstance(own, dict):
        for k, v in own.items():
            if k in DEFAULTS:
                out[k] = v
    return out


def save(prefs, path=None):
    return _write(path or PATH, {k: prefs.get(k, v) for k, v in DEFAULTS.items()})


def load_pinned(path=None):
    p = _read(path or PINNED, [])
    return [s for s in p if isinstance(s, str)][:PIN_MAX] if isinstance(p, list) else []


def save_pinned(items, path=None):
    return _write(path or PINNED, list(items)[:PIN_MAX])
