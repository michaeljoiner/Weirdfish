"""Key combinations for the text editing panel (Shift+arrows, Ctrl+A/C/X/Z, Ctrl+BackSpace).

The input method's virtual keyboard has no modifiers that GTK apps honor (phone-shell.py found
the same with wtype), so combinations go through a small uinput keyboard, like phone-shell's
Back key: Hyprland treats it as hardware and every toolkit sees real modifiers. It is opened the
first time the panel or a word delete needs it (group input may write /dev/uinput, see
83-phone-uinput.rules) and sends from a worker thread, so the short gaps between events never
stall drawing. Nothing runs while it is idle."""
import queue
import threading
import time

try:
    from evdev import UInput, ecodes as EV
except Exception:  # noqa: BLE001  (tests on the Mac, or python-evdev missing)
    UInput = EV = None

NAMES = {}
if EV is not None:
    NAMES = {"ctrl": EV.KEY_LEFTCTRL, "shift": EV.KEY_LEFTSHIFT, "left": EV.KEY_LEFT, "right": EV.KEY_RIGHT,
             "up": EV.KEY_UP, "down": EV.KEY_DOWN, "home": EV.KEY_HOME, "end": EV.KEY_END,
             "a": EV.KEY_A, "c": EV.KEY_C, "x": EV.KEY_X, "v": EV.KEY_V, "z": EV.KEY_Z,
             "backspace": EV.KEY_BACKSPACE, "delete": EV.KEY_DELETE,
             # the terminal row (#260): Esc, Tab, Alt and Ctrl/Alt with any letter, digit or common symbol
             "esc": EV.KEY_ESC, "tab": EV.KEY_TAB, "alt": EV.KEY_LEFTALT,
             "pageup": EV.KEY_PAGEUP, "pagedown": EV.KEY_PAGEDOWN}
    for _c in "bdefghijklmnopqrstuwy0123456789":
        NAMES[_c] = getattr(EV, f"KEY_{_c.upper()}")
    NAMES.update({"[": EV.KEY_LEFTBRACE, "]": EV.KEY_RIGHTBRACE, "\\": EV.KEY_BACKSLASH, "/": EV.KEY_SLASH,
                  "-": EV.KEY_MINUS, "=": EV.KEY_EQUAL, ".": EV.KEY_DOT, ",": EV.KEY_COMMA, ";": EV.KEY_SEMICOLON,
                  "'": EV.KEY_APOSTROPHE, "space": EV.KEY_SPACE})
GAP_S = 0.012     # between events: some apps ignored a key that arrived with its modifier


class Shortcuts:
    def __init__(self, log=None):
        self.dev = None
        self.failed = False
        self.q = None
        self.log = log or (lambda *a: None)

    @property
    def available(self):
        return EV is not None and not self.failed

    def open(self):
        """Create the device ahead of the first combination (the compositor needs a moment to
        add a new keyboard)."""
        if self.dev is not None or not self.available:
            return self.dev is not None
        try:
            self.dev = UInput({EV.EV_KEY: sorted(set(NAMES.values()))}, name="phone-osk-keys")
        except Exception as e:  # noqa: BLE001
            self.failed = True
            self.log("shortcuts: no uinput keyboard:", e)
            return False
        self.q = queue.Queue()
        threading.Thread(target=self._run, daemon=True).start()
        return True

    def send(self, combo, count=1):
        """combo: 'ctrl+shift+left'. Returns False when combinations cannot be sent."""
        if not self.open():
            return False
        keys = [NAMES[k] for k in combo.split("+") if k in NAMES]
        if keys:
            self.q.put((keys, count))
        return True

    def _run(self):
        while True:
            keys, count = self.q.get()
            try:
                mods, key = keys[:-1], keys[-1]
                for m in mods:
                    self.dev.write(EV.EV_KEY, m, 1)
                    self.dev.syn()
                if mods:
                    time.sleep(GAP_S)
                for _ in range(count):
                    self.dev.write(EV.EV_KEY, key, 1)
                    self.dev.syn()
                    self.dev.write(EV.EV_KEY, key, 0)
                    self.dev.syn()
                    if count > 1:
                        time.sleep(0.004)
                if mods:
                    time.sleep(GAP_S)
                for m in reversed(mods):
                    self.dev.write(EV.EV_KEY, m, 0)
                    self.dev.syn()
            except OSError as e:
                self.log("shortcuts:", e)
