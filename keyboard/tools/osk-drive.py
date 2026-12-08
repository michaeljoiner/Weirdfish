#!/usr/bin/python3
"""osk-drive.py: drive phone-osk with injected touches, for tests on the phone (root).

One uinput touchscreen for the whole run (phone-touch makes a new one per gesture, 0.8 s each),
key positions from layouts.py and the keyboard's place from `hyprctl layers`. Prints the
CLOCK_MONOTONIC time of each finger lift, so it can be matched with PHONE_OSK_TRACE=1 lines.

  osk-drive.py type "hello world"     tap each character (letters layer; space; \\n = enter)
  osk-drive.py glide WORD             one glide through the letters of WORD (straight lines)
  osk-drive.py glideh WORD [SEED]     a finger-like glide: curved, corners cut, aim error, speed changes
  osk-drive.py key NAME               space bksp enter shift sym emoji abc mic sugg0 sugg1 sugg2
                                      tools clips edit onehand search translate settings (toolbar), chip
  osk-drive.py slide NAME DX DY MS    press NAME, move by DX DY logical px over MS ms, lift
                                      (slide bksp -100 0 400: delete words; slide space 80 0 300: cursor)
  osk-drive.py panel ROW COL          a cell of the edit or settings panel (4x4 or 5 rows)
  osk-drive.py hold NAME MS           long press (accents popup on letters)
  osk-drive.py tapxy X Y              logical px inside the keyboard surface
Several commands can follow each other: osk-drive.py type hi key sugg1 glide world
Needs HYPRLAND_INSTANCE_SIGNATURE and XDG_RUNTIME_DIR of the session (or runs hyprctl as the phone user (uid 1000))."""
import json
import os
import pwd
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "osk"))
import layouts  # noqa: E402
import prefs as Prefs  # noqa: E402
from evdev import AbsInfo, UInput, ecodes as e  # noqa: E402

PW, PH, S = 1080, 2412, 3
RATE = 120
MIC_W = 48
TOOLS_W = 40
TOOL_W = 44
TOOLS = ("clips", "edit", "onehand", "search", "translate", "settings")
try:
    PHONE_PW = pwd.getpwuid(1000)   # the phone user
    PHONE_USER, PHONE_HOME = PHONE_PW.pw_name, PHONE_PW.pw_dir
except KeyError:
    PHONE_USER, PHONE_HOME = os.environ.get("USER", ""), os.path.expanduser("~")
PREFS = os.path.join(PHONE_HOME, ".local/share/phone/keyboard/prefs.json")


def hypr(what):
    env = "export XDG_RUNTIME_DIR=/run/user/1000 HYPRLAND_INSTANCE_SIGNATURE=$(ls -t /run/user/1000/hypr | head -1); hyprctl -j " + what
    return json.loads(subprocess.run(["su", PHONE_USER, "-c", env], capture_output=True, text=True).stdout)


def transform():
    return hypr("monitors")[0].get("transform", 0)


def layer_rect():
    for mon in hypr("layers").values():
        for lv in mon["levels"].values():
            for l in lv:
                if l["namespace"] == "phone-osk":
                    return l["x"], l["y"], l["w"], l["h"]
    sys.exit("phone-osk is not shown")


class Finger:
    def __init__(self):
        caps = {e.EV_KEY: [e.BTN_TOUCH], e.EV_ABS: [
            (e.ABS_X, AbsInfo(0, 0, PW * 8 - 1, 0, 0, 0)), (e.ABS_Y, AbsInfo(0, 0, PH * 8 - 1, 0, 0, 0)),
            (e.ABS_PRESSURE, AbsInfo(0, 0, 255, 0, 0, 0)), (e.ABS_MT_SLOT, AbsInfo(0, 0, 9, 0, 0, 0)),
            (e.ABS_MT_TOUCH_MAJOR, AbsInfo(0, 0, 4095, 0, 0, 0)), (e.ABS_MT_TOUCH_MINOR, AbsInfo(0, 0, 4095, 0, 0, 0)),
            (e.ABS_MT_POSITION_X, AbsInfo(0, 0, PW * 8 - 1, 0, 0, 0)),
            (e.ABS_MT_POSITION_Y, AbsInfo(0, 0, PH * 8 - 1, 0, 0, 0)),
            (e.ABS_MT_TRACKING_ID, AbsInfo(0, 0, 65535, 0, 0, 0)), (e.ABS_MT_PRESSURE, AbsInfo(0, 0, 255, 0, 0, 0))]}
        self.ui = UInput(caps, name="osk-drive", input_props=[e.INPUT_PROP_DIRECT])
        self.tid = 1
        time.sleep(0.8)

    def _pos(self, x, y):
        x, y = int(x * 8), int(y * 8)
        for a, v in ((e.ABS_MT_POSITION_X, x), (e.ABS_MT_POSITION_Y, y), (e.ABS_X, x), (e.ABS_Y, y)):
            self.ui.write(e.EV_ABS, a, v)

    def _frame(self):
        self.ui.syn()
        time.sleep(1 / RATE)

    def down(self, x, y):
        self.tid += 1
        w = self.ui.write
        w(e.EV_ABS, e.ABS_MT_SLOT, 0)
        w(e.EV_ABS, e.ABS_MT_TRACKING_ID, self.tid)
        w(e.EV_ABS, e.ABS_MT_TOUCH_MAJOR, 40)
        w(e.EV_ABS, e.ABS_MT_PRESSURE, 60)
        w(e.EV_ABS, e.ABS_PRESSURE, 60)
        self._pos(x, y)
        w(e.EV_KEY, e.BTN_TOUCH, 1)
        self._frame()

    def move(self, x, y):
        self._pos(x, y)
        self._frame()

    def up(self):
        self.ui.write(e.EV_ABS, e.ABS_MT_TRACKING_ID, -1)
        self.ui.write(e.EV_KEY, e.BTN_TOUCH, 0)
        self.ui.write(e.EV_ABS, e.ABS_PRESSURE, 0)
        self.ui.syn()
        t = time.monotonic()
        print(f"up {t * 1000:.1f}", flush=True)
        time.sleep(1 / RATE)
        return t


class Driver:
    def __init__(self):
        global S
        # Logical to panel px: the monitor's scale (2.4 since the shell's scale change; was 3), not a constant.
        S = float(os.environ.get("OSK_SCALE", hypr("monitors")[0].get("scale", S)))
        self.lx, self.ly, self.lw, self.lh = layer_rect()
        self.rot = int(os.environ.get("OSK_ROT", transform()))
        prefs = Prefs.load(None, PREFS)
        screen_h = PW / S if self.rot in (1, 3) else PH / S
        # the keyboard works in design px (layouts.zoom); self.lw and every place below are design px
        self.z = layouts.zoom(self.lw, screen_h) if hasattr(layouts, "zoom") else 1.0
        self.lw /= self.z
        self.geo = layouts.Geometry(self.lw, screen_h=screen_h / self.z if self.rot in (1, 3) else None, prefs=prefs)
        self.rows = {n: self.geo.place(layouts.build(n, prefs)) for n in layouts.LAYERS}
        self.f = Finger()

    def px(self, x, y):
        """Layer-local logical px to portrait panel px (the touchscreen does not rotate)."""
        X, Y = (self.lx + x * self.z) * S, (self.ly + y * self.z) * S
        if self.rot == 1:          # checked on the phone: the other way round mirrors the rows
            return Y, PH - X
        if self.rot == 3:
            return PW - Y, X
        if self.rot == 2:
            return PW - X, PH - Y
        return X, Y

    def center(self, pred, layer="letters"):
        for row in self.rows[layer]:
            for k in row:
                if pred(k):
                    x, y, w, h = k.rect
                    return x + w / 2, y + h / 2
        raise KeyError

    def tap(self, x, y, hold=0.06):
        self.f.down(*self.px(x, y))
        time.sleep(hold)
        self.f.up()
        time.sleep(0.09)

    def named(self, name):
        cy = self.geo.strip_h / 2
        if name.startswith("sugg"):
            i = int(name[4:])
            sw = (self.lw - MIC_W - TOOLS_W) / 3
            return TOOLS_W + sw * i + sw / 2, cy
        if name == "mic":
            return self.lw - MIC_W / 2, cy
        if name == "tools":
            return TOOLS_W / 2, cy
        if name in TOOLS:
            return TOOLS_W + TOOLS.index(name) * TOOL_W + TOOL_W / 2, cy
        if name == "chip":
            return TOOLS_W + TOOL_W + 60, cy
        act = {"space": "space", "bksp": "bksp", "enter": "enter", "shift": "shift", "emoji": "emoji"}
        if name in act:
            return self.center(lambda k: k.action == act[name])
        if name == "sym":
            return self.center(lambda k: k.action == "layer")
        if name == "abc":
            return self.center(lambda k: k.action == "layer" and k.value == "letters", "symbols")
        return self.center(lambda k: k.action == "char" and k.value == name.lower())

    def type(self, text):
        for ch in text:
            if ch == " ":
                self.tap(*self.named("space"))
            elif ch == "\n":
                self.tap(*self.named("enter"))
            else:
                self.tap(*self.named(ch))

    def slide(self, name, dx, dy, ms):
        x, y = self.named(name)
        self.f.down(*self.px(x, y))
        n = max(2, int(ms / 1000 * RATE))
        for i in range(1, n + 1):
            self.f.move(*self.px(x + dx * i / n, y + dy * i / n))
        time.sleep(0.05)
        self.f.up()
        time.sleep(0.15)

    def glideh(self, word, seed=1):
        """A finger-like glide: each key aimed with an error of about 0.25 key, the path a smooth
        curve through those points (corners cut), a slow start, faster middle, 3 px jitter."""
        import math
        import random
        rnd = random.Random(seed)
        u = self.geo.unit
        keys = []
        for c in word:
            x, y = self.named(c)
            if keys and abs(keys[-1][0] - x) < 1 and abs(keys[-1][1] - y) < 1:
                continue
            keys.append((x + rnd.gauss(0, 0.22 * u), y + rnd.gauss(0, 0.18 * u)))
        if len(keys) < 2:
            keys.append((keys[0][0] + 3, keys[0][1]))
        pts = [keys[0]] + keys + [keys[-1]]

        def cr(p0, p1, p2, p3, t):        # Catmull-Rom, cuts corners a little
            return tuple(0.5 * (2 * p1[i] + (-p0[i] + p2[i]) * t + (2 * p0[i] - 5 * p1[i] + 4 * p2[i] - p3[i]) * t * t
                                + (-p0[i] + 3 * p1[i] - 3 * p2[i] + p3[i]) * t ** 3) for i in (0, 1))
        path = []
        for i in range(1, len(pts) - 2):
            seg = math.dist(pts[i], pts[i + 1])
            n = max(4, int(seg / 3))
            path += [cr(pts[i - 1], pts[i], pts[i + 1], pts[i + 2], k / n) for k in range(n)]
        path.append(keys[-1])
        total = sum(math.dist(a, b) for a, b in zip(path, path[1:]))
        kps = float(os.environ.get("OSK_GLIDE_KPS", "7.5"))
        dur = max(0.25, total / (kps * u))         # about 7.5 keys per second
        steps = max(8, int(dur * RATE))
        # resample by time with an ease in and out
        cum = [0.0]
        for a, b in zip(path, path[1:]):
            cum.append(cum[-1] + math.dist(a, b))
        out = []
        j = 0
        for k in range(steps + 1):
            f = k / steps
            # quick start and stop (a finger reaches speed within about 60 ms), steady between
            ramp = min(0.15, 0.06 / dur)
            d = total * (f * f / (2 * ramp * (1 - ramp)) if f < ramp else 1 - (1 - f) ** 2 / (2 * ramp * (1 - ramp))
                         if f > 1 - ramp else (f - ramp / 2) / (1 - ramp))
            while j < len(cum) - 2 and cum[j + 1] < d:
                j += 1
            seg = cum[j + 1] - cum[j] or 1
            t = (d - cum[j]) / seg
            x = path[j][0] + (path[j + 1][0] - path[j][0]) * t + rnd.gauss(0, 1.0)
            y = path[j][1] + (path[j + 1][1] - path[j][1]) * t + rnd.gauss(0, 1.0)
            out.append((x, y))
        self.f.down(*self.px(*out[0]))
        for p in out[1:]:
            self.f.move(*self.px(*p))
        self.f.up()
        time.sleep(0.15)

    def glide(self, word):
        pts = [self.named(c) for c in word]
        self.f.down(*self.px(*pts[0]))
        for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
            n = max(3, int(((x1 - x0) ** 2 + (y1 - y0) ** 2) ** 0.5 / 9))
            for i in range(1, n + 1):
                self.f.move(*self.px(x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n))
        self.f.up()
        time.sleep(0.15)


def main(argv):
    d = Driver()
    i = 0
    while i < len(argv):
        cmd = argv[i]
        if cmd == "type":
            d.type(argv[i + 1]); i += 2
        elif cmd == "typesym":        # characters from the ?123 layer (switch to it first)
            for ch in argv[i + 1]:
                d.tap(*d.center(lambda k, ch=ch: k.action == "char" and k.value == ch, "symbols"))
            i += 2
        elif cmd == "glide":
            d.glide(argv[i + 1]); i += 2
        elif cmd == "key":
            d.tap(*d.named(argv[i + 1])); i += 2
        elif cmd == "glideh":
            seed = int(argv[i + 2]) if i + 2 < len(argv) and argv[i + 2].isdigit() else 1
            d.glideh(argv[i + 1], seed); i += 3 if i + 2 < len(argv) and argv[i + 2].isdigit() else 2
        elif cmd == "slide":
            d.slide(argv[i + 1], float(argv[i + 2]), float(argv[i + 3]), float(argv[i + 4])); i += 5
        elif cmd == "editcell":       # text editing panel: editcell ROW COL (4 x 4 grid)
            r, c = int(argv[i + 1]), int(argv[i + 2])
            top = d.geo.strip_h + d.geo.pad_top
            rh = (d.geo.height - top - d.geo.pad_bottom) / 4
            cw = d.lw * 0.2
            x = c * cw + cw / 2 if c < 3 else 3 * cw + (d.lw - 3 * cw) / 2
            d.tap(x, top + r * rh + rh / 2); i += 3
        elif cmd == "setcell":        # settings panel: setcell ROW X_FRACTION (5 rows)
            r, fx = int(argv[i + 1]), float(argv[i + 2])
            top = d.geo.strip_h + d.geo.pad_top
            rh = (d.geo.height - top - d.geo.pad_bottom) / 5
            d.tap(d.lw * fx, top + r * rh + rh / 2); i += 3
        elif cmd == "hold":
            d.tap(*d.named(argv[i + 1]), hold=int(argv[i + 2]) / 1000); i += 3
        elif cmd == "tapxy":
            d.tap(float(argv[i + 1]), float(argv[i + 2])); i += 3
        elif cmd == "sleep":
            time.sleep(float(argv[i + 1])); i += 2
        else:
            sys.exit(f"unknown command {cmd}")
    time.sleep(0.2)


if __name__ == "__main__":
    main(sys.argv[1:])
