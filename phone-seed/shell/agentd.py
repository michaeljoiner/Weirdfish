#!/usr/bin/python3
# phone-agentd: the phone-use agent's hands and its visible cursor (board #37, docs/AGENT-USE.md).
#
# One process, so the Stop button and the finger can never disagree:
#  - a virtual touchscreen (uinput, created when a run starts, kept while it lasts) that taps, long presses,
#    swipes, scrolls and does the shell's own edge gestures (back, home, recents) like a finger;
#  - text through wtype (Wayland virtual keyboard) and named keys;
#  - an overlay (gtk4-layer-shell, OVERLAY layer), drawn like a desktop agent's (2026-11-17, owner: "glowing edges
#    crazy"): a light in the run's colours flowing round the screen's outline (breathing, with comets, while the agent
#    thinks; flaring on each touch), a pointer that glides with a short trail and stirs while thinking, lock-on brackets
#    before a tap, rings on the tap, the stroke of every swipe, typed words in a bubble by the pointer, and a pill with
#    the current step, Pause and Stop. The pill is the overlay's only input region: every other touch goes
#    through to the apps below, so the overlay never blocks the owner;
#  - the owner always wins: Stop (the pill or the Agents card) ends the run at once (a finger that is down is lifted
#    mid-gesture); the pill's Pause holds it until Resume. The power key locks the phone and pauses the run until the
#    unlock ("Paused while locked", 2026-11-18); during the pill's Pause it stops the run. Touching the screen never
#    pauses or stops a run (owner, 2026-11-08). The power key is read through python-evdev with no grab, only while a run is active.
#  - never on a locked phone: every action is refused while $XDG_RUNTIME_DIR/phone-locked exists, the screen is
#    not on, or an authentication prompt is up ($XDG_RUNTIME_DIR/phone-auth-prompt, the OS-wide "Confirm it's
#    you" sheet). The overlay hides itself while the lock screen or that prompt shows.
#
# Socket: $XDG_RUNTIME_DIR/phone-agentd.sock (mode 0600), one JSON object per line, one reply line per request.
#   {"op":"begin","title":"..."}          start a run (shows the overlay, makes the touch device)
#   {"op":"status","text":"...","state":"acting|looking|waiting|asking"}
#   {"op":"tap","x":540,"y":1200}          panel px, portrait, 0..1079 x 0..2411
#   {"op":"press","x":..,"y":..,"ms":600}  long press
#   {"op":"swipe","x1":..,"y1":..,"x2":..,"y2":..,"ms":300}
#   {"op":"scroll","dir":"down|up|left|right","x":..,"y":..,"amount":0.5}   amount = share of the screen
#   {"op":"gesture","name":"back|home|recents"}
#   {"op":"type","text":"...","mode":"paste|keys","replace":false}   {"op":"key","name":"Return|BackSpace|Tab|Escape|..."}
#   {"op":"look","x":..,"y":..,"w":..,"h":..}   show where the agent is looking (a brief glow box)
#   {"op":"scan"}   accepted and ignored: a screen read drew a sweep down the panel until the owner dropped it (11-08)
#   {"op":"end","result":"..."?}  {"op":"stop"}  {"op":"state"}      (Resume exists only as the pill's button: never over the socket)
#   begin needs "newOwnerRun":true after a Stop (the server sends it only for a session the owner started after it)
#   {"op":"subscribe"}   the connection then receives {"ev":"stopped|paused|resumed|ended", ...} lines
#   {"op":"session","runs":[{id, source, state, label, place, started, ended, screen, prompt, steps, ask, result, n}]}
#        the run registry's runs (shell/runs.mjs), most urgent first: the session pill (pill1 lane, 2026-11-18). The pill
#        shows the first one (swipe sideways for the others) for every agent run, with or without a screen run; the
#        buttons answer on the event line as {"ev":"run","id":..,"action":"stop|reply|undo|open|chat|more|retry|fold|hide"}
#   {"op":"pause"}   pause the screen run (as the pill's Pause); there is still no resume op
# Replies: {"ok":true,...} or {"ok":false,"code":"stopped|paused|locked|screen|auth|busy|bad","error":"..."}.
#
# Never install signal handlers that other processes are expected to send (phone-shell rule); SIGTERM ends us
# through GLib's default handling via systemd.
import json
import math
import os
import re
import socket
import subprocess
import sys
import threading
import time

RUN = os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid())
SOCK = os.path.join(RUN, "phone-agentd.sock")
LOCK_FLAG = os.path.join(RUN, "phone-locked")
AUTH_FLAG = os.path.join(RUN, "phone-auth-prompt")
SCREEN = os.path.join(RUN, "phone-screen")
OSK_GRANT = os.path.join(RUN, "phone-osk-grant")
# Touched around each paste (#1438): phone-server drops the Copied chip while it is fresh (shell/share.mjs), so a run never
# shows the agent's text or the owner's restored clipboard on screen.
PASTE_MARK = os.path.join(RUN, "phone-agent-paste")
ASSETS = os.path.join(os.path.dirname(os.path.abspath(__file__)), "agentd-assets")
W, H = 1080, 2412            # panel px
TOUCH_NAME = "phone-touch"   # the virtual touchscreen's name: idled.py TOUCH_NAMES and phone-boostd NAMES match it



def mark_paste():
    try:
        with open(PASTE_MARK, "w"):
            pass
        os.utime(PASTE_MARK)
    except OSError:
        pass


def pill_text_width(screen_w, z=1.0):
    """The pill's step width in logical px for a screen screen_w wide: about 24 characters of its text (185 px at zoom
    z 1), less on a narrow screen so the pill keeps 12 px clear of each edge. The rest of the pill is 179 px at z 1
    (padding 21, rim 2, dot 12, three gaps of 8, Pause 44, Stop 76)."""
    return int(max(100, min(185 * z, screen_w - 24 - 179 * z)))


def pill_zoom(scale):
    """How much larger than its CSS the pill is drawn at a display scale: its buttons stay about 7 mm on the 10T's
    panel (108 px; Apple's 44 pt) whatever the owner's text size, so at scale 2 they are 54 logical px, at 3 44."""
    return max(1.0, min(1.5, 2.45 / (scale or 2.4)))
REST = (W * 0.5, H * 0.62)   # where the cursor waits at the start of a run
RATE = 120                   # finger steps per second, like the real panel
SX = SY = 8                  # device units per panel px (the real Synaptics panel reports 8x)
IDLE_DROP = 30.0             # s after a run ends before the virtual device is removed
MAX_ACTIONS = 300            # per run; then the run stops and the owner has to start a new one (80 until 2026-11-08:
MAX_RUN_S = 2400             # long multi-step tasks hit it; the owner wants a run to go on until done or Stop)
                             # 40 min, the one cap for a run (runs.mjs RUN_MAX_MS, the voice brain's, a voice task's; #37):
                             # at 30 the screen run stopped while its brain, its task and the pill went on
PAUSE_STOP_S = 300           # a pause nobody resumes becomes a Stop
LOCK_PAUSE = "Paused while locked"   # the power key's pause; the unlock resumes it (tick)
ORPHAN_S = 90.0              # a run with no word from phone-server this long ends (board #140 item 3: a server that died
                             # mid-run left the overlay, glow and power-key watch up for good; its own idle end is 60 s)
INPUT_LOG = os.environ.get("PHONE_INPUT_LOG", "/var/log/phone-input.log")   # same line format as phone-input/guard.py
# The shell's gestures in logical px (phone-shell.py EDGE_WIDTH 16, BACK_DIST 64, NAV_HEIGHT 28, HOME_V 0.35 px/ms).
EDGE_W_L, BACK_DIST_L, NAV_H_L = 16, 64, 28


def log(*a):
    print("agentd:", *a, file=sys.stderr, flush=True)


def scale():
    """Logical-to-panel factor (2.4 by default, 3.0 on the owner's setup at times)."""
    try:
        out = subprocess.run(["hyprctl", "-j", "monitors"], capture_output=True, text=True, timeout=2).stdout
        return float(json.loads(out)[0].get("scale") or 2.4)
    except Exception:
        return 2.4


def blocked():
    """Why no action may run now, or None."""
    if os.path.exists(LOCK_FLAG):
        return ("locked", "The phone is locked. The agent never touches the lock screen; ask the owner to unlock it.")
    if os.path.exists(AUTH_FLAG):
        return ("auth", "A 'Confirm it's you' prompt is on screen; only the owner may answer it.")
    try:
        with open(SCREEN) as f:
            s = f.read().strip()
    except OSError:
        s = "on"
    if s != "on":
        return ("screen", "The screen is %s; the agent acts only on a lit, unlocked screen." % s)
    return None


def input_log(what, outcome):
    """One line per injected step, in phone-input/guard.py's format, to /var/log/phone-input.log when writable, and
    always to the journal."""
    line = "%s agentd holder=agent expect=unlocked live=%s %s: %s" % (
        time.strftime("%Y-%m-%dT%H:%M:%S%z"), "locked" if os.path.exists(LOCK_FLAG) else "unlocked", what, outcome)
    log(line)
    try:
        with open(INPUT_LOG, "a") as f:
            f.write(line + "\n")
    except OSError:
        pass


def ease(t):
    return 4 * t * t * t if t < 0.5 else 1 - (-2 * t + 2) ** 3 / 2


# The overlay's colour before the first run reads the theme (theme_accent below).
AGENT_DEFAULT = (0.55, 0.42, 1.0)
TAIL_S = 0.3             # a swipe's comet tail: how much of the path shows behind the finger, and how long it runs out


# Board #122 (owner, 2026-11-08): one colour, the theme's accent (the same as the Agents page's send button and links);
# who drives shows as the provider's logo in the pill, and the pill's title is the agent's name ("Agent" unless the
# owner renamed it). Read when the overlay shows, so a theme change or a rename is picked up by the next run.
PHONE_DIR = os.path.join(os.path.expanduser("~"), "phone")
SETTINGS_FILE = os.path.join(os.path.expanduser("~"), ".local/share/phone/settings.json")


def _hex_rgb(h):
    h = (h or "").strip()
    if len(h) == 7 and h[0] == "#":
        try:
            return tuple(int(h[i:i + 2], 16) / 255 for i in (1, 3, 5))
        except ValueError:
            return None
    return None


def _settings():
    try:
        with open(SETTINGS_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def theme_accent():
    """(r, g, b) of the theme's accent: Settings' own accent, else the active theme's --accent, else violet."""
    c = _hex_rgb(((_settings().get("appearance") or {}).get("accent")) or "")
    if c:
        return c
    try:
        with open(os.path.join(PHONE_DIR, "theme", "theme.css")) as f:
            import re
            # the last one wins, as in CSS: the dynamic theme's block (/* phone:dyn */) comes after the default
            # (2026-11-17: the first match gave the default grey while the shell showed the wallpaper's cyan)
            m = re.findall(r"--accent\s*:\s*(#[0-9a-fA-F]{6})", f.read())
            if m:
                return _hex_rgb(m[-1])
    except OSError:
        pass
    return AGENT_DEFAULT


def phone_name():
    n = " ".join(str(_settings().get("agentName") or "").split())
    return n[:24] if n else "Agent"


def provider_of(title):
    """The provider whose logo shows in the pill: the run's title is the caller (PHONE_AGENT_NAME, "Assistant" for voice,
    whose brain runs on OpenCode)."""
    t = (title or "").lower()
    for k in ("claude", "codex", "antigravity", "openrouter"):
        if k in t:
            return k
    if "gemini" in t:
        return "antigravity"
    return "opencode"


def ripple_life(r):
    """How long a ripple entry (t0, x, y, kind[, hold s]) stays drawn."""
    hold = r[4] if len(r) > 4 else 0.0
    return (0.45 if r[3] == "key" else 0.6) + hold


# ---------------------------------------------------------------- session pill policy (#39 P1 + Decision 4)
# Full-screen games start with the pill tucked at the right edge; "Remember where I put it" is off by default;
# long-press opens a quick menu; step labels debounce fast <400 ms churn while keeping terminal/needs immediate.
GAME_CLASS_RE = re.compile(r"^(gamescope.*|steam_app_\d+|hl_linux|.*\.exe)$", re.I)
BIG_PICTURE_RE = re.compile(r"^Steam Big Picture", re.I)
FULLSCREEN_GAME_RE = re.compile(
    r"^(retroarch|ppsspp.*|dolphin-emu|citra|yuzu|ryujinx|pcsx2|scummvm|gzdoom|minetest|luanti|supertux.*|waydroid\..*)$",
    re.I,
)
LABEL_DEBOUNCE_MS = 400
LABEL_SLIDE_S = 0.16


def is_game_window(win):
    """True when the focused Hyprland window is a game (or fullscreen game/emulator)."""
    if not isinstance(win, dict):
        return False
    cls = str(win.get("class") or win.get("initialClass") or "")
    title = str(win.get("title") or win.get("initialTitle") or "")
    if GAME_CLASS_RE.match(cls) or BIG_PICTURE_RE.match(title):
        return True
    fs = win.get("fullscreen")
    if fs in (1, 2, True) and FULLSCREEN_GAME_RE.match(cls):
        return True
    return False


def remember_enabled(cfg):
    """Decision 4: 'Remember where I put it' is off by default."""
    return isinstance(cfg, dict) and cfg.get("pillRemember") is True


def reduce_motion_enabled(cfg):
    if not isinstance(cfg, dict):
        return False
    a = cfg.get("accessibility")
    e = cfg.get("effects")
    return bool((isinstance(a, dict) and a.get("reduceMotion") is True)
                or (isinstance(e, dict) and e.get("reduceMotion") is True))


def load_saved_place(cfg, wl=None, hl=None):
    """Restore a saved pill placement ONLY when 'Remember where I put it' is enabled."""
    if not remember_enabled(cfg):
        return None
    p = cfg.get("pillPlace")
    if not isinstance(p, (list, tuple)) or len(p) != 3:
        return None
    kind = p[0]
    if kind == "dock" and p[1] in ("left", "right"):
        try:
            y = float(p[2])
        except (TypeError, ValueError):
            return None
        if not math.isfinite(y):
            return None
        if hl:
            y = max(hl * 0.12, min(hl * 0.55 - 72, y))
        return ("dock", p[1], y)
    if kind == "free":
        try:
            x, y = float(p[1]), float(p[2])
        except (TypeError, ValueError):
            return None
        if not (math.isfinite(x) and math.isfinite(y)):
            return None
        if wl:
            x = max(0.0, min(wl - 40.0, x))
        if hl:
            y = max(30.0, min(hl - 64.0, y))
        return ("free", x, y)
    return None


def initial_pill_place(win, cfg, hl, wl=None):
    """Starting placement for a new run: tucked at the right edge over full-screen games, else saved place if enabled."""
    if is_game_window(win):
        y = max(hl * 0.12, min(hl * 0.55 - 72, hl * 0.24)) if hl else 140.0
        return ("dock", "right", round(y, 1))
    return load_saved_place(cfg, wl=wl, hl=hl)


def active_window():
    """Focused Hyprland window dict, or {} when unavailable (tests / non-Hyprland)."""
    try:
        out = subprocess.run(["hyprctl", "-j", "activewindow"], capture_output=True, text=True, timeout=0.4).stdout
        w = json.loads(out)
        return w if isinstance(w, dict) else {}
    except Exception:
        return {}


def quick_menu_items(run, place, remember, agent_active=False, paused=False):
    """Long-press quick menu actions for the Session Pill: list of (verb, label)."""
    docked = bool(place) and place[0] == "dock"
    items = [("undock", "Undock pill") if docked else ("dock", "Dock to edge")]
    st = (run or {}).get("state") if isinstance(run, dict) else None
    is_live = agent_active or st in ("listening", "thinking", "acting", "needs", "paused")
    if run:
        items.append(("hide", "Hide for now"))
    if agent_active or (isinstance(run, dict) and run.get("screen") and is_live):
        items.append(("resume", "Resume") if (paused or st == "paused") else ("pause", "Pause"))
    if is_live:
        items.append(("stop", "Stop"))
    items.append(("remember", "Don't remember position" if remember else "Remember where I put it"))
    return items


class LabelDebouncer:
    """400 ms step-label debounce: skips transient intermediate steps shorter than min_ms, while immediately
    showing the first label, Needs you, Paused, and terminal states."""
    IMMEDIATE_STATES = frozenset({"needs", "paused", "done", "failed", "stopped"})

    def __init__(self, min_ms=LABEL_DEBOUNCE_MS):
        self.min_ms = int(min_ms)
        self.shown = None
        self.shown_ms = 0.0
        self.pending = None
        self.pending_state = None

    def reset(self):
        self.shown = None
        self.shown_ms = 0.0
        self.pending = None
        self.pending_state = None

    def push(self, label, state, now_ms):
        text = str(label or "").strip()
        if text == self.shown and self.pending is None:
            return None, 0
        elapsed = now_ms - self.shown_ms
        if self.shown is None or state in self.IMMEDIATE_STATES or elapsed >= self.min_ms:
            self.shown = text
            self.shown_ms = now_ms
            self.pending = None
            self.pending_state = None
            return text, 0
        self.pending = text
        self.pending_state = state
        return None, max(1, int(math.ceil(self.min_ms - elapsed)))

    def flush(self, now_ms):
        if self.pending is None:
            return None, 0
        elapsed = now_ms - self.shown_ms
        if elapsed < self.min_ms:
            return None, max(1, int(math.ceil(self.min_ms - elapsed)))
        text = self.pending
        self.pending = None
        self.pending_state = None
        if text == self.shown:
            return None, 0
        self.shown = text
        self.shown_ms = now_ms
        return text, 0


# ---------------------------------------------------------------- the finger

class Finger:
    """A persistent virtual touchscreen. Every move is checked against the run's abort flag, so Stop or an owner
    touch lifts the finger within one frame (8 ms)."""

    def __init__(self, agent):
        self.agent = agent
        self.ui = None
        self.down_now = False
        self.tid = 1
        self.drop_at = 0.0
        # A step's "may I still move?" check and the move itself happen under this lock, and so does abort's lift: a
        # Stop from another thread could otherwise land between the two and one move would go out after the lift
        # (agentd_test test_stop_wins_mid_swipe, 1 run in 7, 2026-11-08). Re-entrant: _ok() calls abort().
        self.mx = threading.RLock()

    def ensure(self):
        with self.mx:          # tick() drops the device on the GTK thread; never while a run is making it
            self._ensure()

    def _ensure(self):
        if self.ui is not None:
            return
        from evdev import AbsInfo, UInput, ecodes as e
        self.e = e
        caps = {
            e.EV_KEY: [e.BTN_TOUCH],
            e.EV_ABS: [
                (e.ABS_X, AbsInfo(0, 0, W * SX - 1, 0, 0, 0)),
                (e.ABS_Y, AbsInfo(0, 0, H * SY - 1, 0, 0, 0)),
                (e.ABS_PRESSURE, AbsInfo(0, 0, 255, 0, 0, 0)),
                (e.ABS_MT_SLOT, AbsInfo(0, 0, 9, 0, 0, 0)),
                (e.ABS_MT_TOUCH_MAJOR, AbsInfo(0, 0, 4095, 0, 0, 0)),
                (e.ABS_MT_TOUCH_MINOR, AbsInfo(0, 0, 4095, 0, 0, 0)),
                (e.ABS_MT_POSITION_X, AbsInfo(0, 0, W * SX - 1, 0, 0, 0)),
                (e.ABS_MT_POSITION_Y, AbsInfo(0, 0, H * SY - 1, 0, 0, 0)),
                (e.ABS_MT_TRACKING_ID, AbsInfo(0, 0, 65535, 0, 0, 0)),
                (e.ABS_MT_PRESSURE, AbsInfo(0, 0, 255, 0, 0, 0)),
            ],
        }
        # The same name as bin/phone-touch (board #144): idled (TOUCH_NAMES) and phone-boostd (NAMES) know it as a finger,
        # so the CPU gets its touch boost while the agent drives, as for the owner's finger. It was "phone-agent-touch",
        # which matched neither: agent scrolls got no boost (0 of 32 samples, now about half; the refresh was already
        # 120 Hz through another path, measured 2026-11-09 on #185).
        self.ui = UInput(caps, name=TOUCH_NAME, input_props=[e.INPUT_PROP_DIRECT])
        time.sleep(0.6)       # let the compositor pick the new device up (once per run, not per tap)

    def drop(self):
        with self.mx:
            self._drop()

    def _drop(self):
        if self.ui is not None:
            try:
                if self.down_now:
                    self._up()
                self.ui.close()
            except Exception as ex:
                log("drop:", ex)
            self.ui = None

    def _grant(self):
        # phone-osk shows the keyboard for a field only after a finger touched the screen (docs/KEYBOARD.md)
        try:
            with open(OSK_GRANT, "w") as f:
                f.write("%.3f" % time.monotonic())
        except OSError:
            pass

    def _syn(self):
        self.ui.syn()

    def _pos(self, x, y):
        e = self.e
        x = max(0, min(W * SX - 1, int(x * SX)))
        y = max(0, min(H * SY - 1, int(y * SY)))
        self.ui.write(e.EV_ABS, e.ABS_MT_POSITION_X, x)
        self.ui.write(e.EV_ABS, e.ABS_MT_POSITION_Y, y)
        self.ui.write(e.EV_ABS, e.ABS_X, x)
        self.ui.write(e.EV_ABS, e.ABS_Y, y)

    def _down(self, x, y):
        e = self.e
        self._grant()
        self.tid = (self.tid % 60000) + 1
        self.ui.write(e.EV_ABS, e.ABS_MT_SLOT, 0)
        self.ui.write(e.EV_ABS, e.ABS_MT_TRACKING_ID, self.tid)
        self.ui.write(e.EV_ABS, e.ABS_MT_TOUCH_MAJOR, 40)
        self.ui.write(e.EV_ABS, e.ABS_MT_TOUCH_MINOR, 30)
        self.ui.write(e.EV_ABS, e.ABS_MT_PRESSURE, 60)
        self.ui.write(e.EV_ABS, e.ABS_PRESSURE, 60)
        self._pos(x, y)
        self.ui.write(e.EV_KEY, e.BTN_TOUCH, 1)
        self._syn()
        self.down_now = True

    def _move(self, x, y):
        self._pos(x, y)
        self._syn()

    def _up(self):
        e = self.e
        self.ui.write(e.EV_ABS, e.ABS_MT_SLOT, 0)
        self.ui.write(e.EV_ABS, e.ABS_MT_TRACKING_ID, -1)
        self.ui.write(e.EV_ABS, e.ABS_PRESSURE, 0)
        self.ui.write(e.EV_KEY, e.BTN_TOUCH, 0)
        self._syn()
        self.down_now = False

    def abort(self):
        """Lift at once (called from any thread on Stop or an owner touch)."""
        with self.mx:
            try:
                if self.ui is not None and self.down_now:
                    self._up()
            except Exception as ex:
                log("abort:", ex)

    # The agent's checks run between every step; False means stop now (the finger is already up).
    def _ok(self):
        if self.agent.halted():
            self.abort()
            return False
        return True

    def sleep(self, s):
        end = time.monotonic() + s
        while time.monotonic() < end:
            if not self._ok():
                return False
            time.sleep(min(1 / RATE, max(0, end - time.monotonic())))
        return True

    def tap(self, x, y, hold=0.055):
        with self.mx:
            self._down(x, y)
        ok = self.sleep(hold)
        with self.mx:          # abort() may have lifted it already from another thread: lift once
            if self.down_now:
                self._up()
        return ok

    def path(self, pts, ms, hold=0.0):
        """Finger down at pts[0], through the points over ms, rest hold s, lift. pts in panel px."""
        steps = max(2, int(ms / 1000 * RATE))
        with self.mx:
            self._down(*pts[0])
        self.agent.overlay.finger(pts[0][0], pts[0][1], True)
        t0 = time.monotonic()
        for i in range(1, steps + 1):
            t = i / steps
            x, y = along(pts, t)
            with self.mx:
                if not self._ok():
                    return False
                self._move(x, y)
            self.agent.overlay.finger(x, y, True)
            nxt = t0 + i / RATE
            time.sleep(max(0, nxt - time.monotonic()))
        if hold and not self.sleep(hold):
            return False
        with self.mx:
            if self.down_now:
                self._up()
        return True


def along(pts, t):
    """Point at share t of a polyline, eased so the finger speeds up and slows like a real swipe."""
    t = ease(t) if len(pts) == 2 else t
    if len(pts) == 2:
        (x1, y1), (x2, y2) = pts
        return x1 + (x2 - x1) * t, y1 + (y2 - y1) * t
    segs = [math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]) for i in range(len(pts) - 1)]
    total = sum(segs) or 1
    d = t * total
    for i, s in enumerate(segs):
        if d <= s or i == len(segs) - 1:
            u = d / s if s else 1
            return pts[i][0] + (pts[i + 1][0] - pts[i][0]) * u, pts[i][1] + (pts[i + 1][1] - pts[i][1]) * u
        d -= s
    return pts[-1]


# ---------------------------------------------------------------- the owner's power key

# Touching the screen never pauses or stops a run (owner, 2026-11-08: "touching the screen must never pause or stop
# phone use"; a light touch used to pause it, then a hold or a drag did). A run ends when its task is done, on Stop (the
# pill or the Agents card), or on the power key, which is the hard stop and the reason this watch exists: without it a
# run does not start (fails closed). The panel itself is not read at all.
class OwnerWatch:
    """Reads the power key (pm8xxx pwrkey, no grab) while a run is active; a press stops the run."""

    def __init__(self):
        self.on_key = lambda: None
        self.keys = []
        self.stop_flag = False

    def start(self):
        """True when the power key is watched. Without it a run must not start (fail closed)."""
        if self.keys:
            return True
        try:
            import evdev
            from evdev import ecodes as e
            for p in evdev.list_devices():
                d = evdev.InputDevice(p)
                if "/devices/virtual/" not in os.path.realpath("/sys/class/input/%s/device" % os.path.basename(p)) \
                        and e.KEY_POWER in d.capabilities().get(e.EV_KEY, []):
                    self.keys.append(d)
                else:
                    d.close()
        except Exception as ex:
            log("owner watch:", ex)
        if not self.keys:
            log("owner watch: no power key device: refusing runs")
            return False
        self.stop_flag = False
        for d in self.keys:
            threading.Thread(target=self.key_loop, args=(d,), daemon=True).start()
        return True

    def key_loop(self, d):
        from evdev import ecodes as e
        try:
            for ev in d.read_loop():
                if self.stop_flag:
                    break
                if ev.type == e.EV_KEY and ev.code == e.KEY_POWER and ev.value == 1:
                    self.on_key()
        except OSError:
            pass

    def stop(self):
        self.stop_flag = True
        for k in self.keys:
            try:
                k.close()
            except Exception:
                pass
        self.keys = []


# ---------------------------------------------------------------- the agent (state + actions)

class Agent:
    def __init__(self, overlay):
        self.overlay = overlay
        self.finger = Finger(self)
        self.owner = OwnerWatch()
        self.owner.on_key = lambda: threading.Thread(target=self.power_key, daemon=True).start()
        self.lock = threading.Lock()        # one action at a time
        self.active = False
        self.stopped = False
        self.paused = None                  # reason string while paused
        self.title = ""
        self.subs = []                      # subscriber sockets (under subs_lock)
        self.subs_lock = threading.Lock()
        self.last_end = 0.0
        self.scale = 2.4
        self.cursor = None                  # panel px of the cursor at rest
        self.actions = 0
        self.started = 0.0
        self.stopped_at = 0.0
        self.stopped_wall = 0.0
        self.stopped_by = ""                # who stopped the run: "owner", "power key", or a limit ("limit", "pause timeout")
        self.paused_at = 0.0
        self.last_seen = 0.0                # monotonic time of the server's last request (handle), for ORPHAN_S
        # The once-a-second tick runs only while there is something to watch (a run, a pause, the virtual device
        # still held): idle, agentd has no timer at all (battery report 2026-11-07: 3.8% of a core while idle).
        self.tick_lock = threading.Lock()
        self.ticking = False
        self.tick_start = None              # set by the overlay's main loop: schedules tick() once a second

    def want_tick(self):
        with self.tick_lock:
            if self.ticking or self.tick_start is None:
                return
            self.ticking = True
        self.tick_start()

    # -- state --
    def halted(self):
        return self.stopped or self.paused is not None or blocked() is not None

    def emit(self, ev):
        # board #140 item 9: the list is shared with the socket threads (under a lock now), and a subscriber that does not
        # read (a hung phone-server) cannot hold a Stop up: one send that never blocks; a full buffer or a short write
        # drops that subscriber. (Not settimeout: its own thread is in recv on the same socket.)
        line = (json.dumps(ev) + "\n").encode()
        with self.subs_lock:
            subs = list(self.subs)
        dead = []
        for s in subs:
            try:
                if s.send(line, socket.MSG_DONTWAIT) != len(line):
                    dead.append(s)
            except OSError:
                dead.append(s)
        if dead:
            with self.subs_lock:
                self.subs = [s for s in self.subs if s not in dead]

    def begin(self, title="", new_owner_run=False, owner_since=0.0):
        """Start a run. Never clears a pause (only the owner's Resume on the pill does) and after a Stop only for a new
        session the owner started after it (the server's newOwnerRun), with no wait (owner, 2026-11-08: a minute's hold
        kept the next voice request off the phone). Fails closed without the panel watch."""
        if self.paused is not None:
            return {"ok": False, "code": "paused", "error": "Paused by the owner; only the owner can Resume (on the pill)."}
        # owner_since (epoch s): when the owner's current request began, from the server. agentd keeps the Stop's own
        # wall time, so a phone-server restart (which forgets the Stop) cannot leave every later request refused
        # (2026-11-08: after a restart the server sent no newOwnerRun and 13 of 20 bench tasks were "stopped").
        if self.stopped and not (new_owner_run or (owner_since and owner_since > self.stopped_wall)):
            return {"ok": False, "code": "stopped", "error": self.stop_error("A new run needs a new request from the owner.")}
        if self.active:
            return {"ok": True, "already": True}
        if not self.owner.start():
            return {"ok": False, "code": "noguard", "error": "The power key watch is not available, so the owner could not stop it: refusing to drive the phone."}
        self.active = True
        self.want_tick()
        self.stopped = False
        self.title = title or "Agent"
        self.scale = scale()
        self.actions = 0
        self.started = time.monotonic()
        self.overlay.show(self.title)
        # The cursor is on screen for the whole run (11-07, owner: "i wanna see a cursor"), not only from the first tap.
        self.cursor = REST
        self.overlay.place(*REST)
        # the virtual touchscreen now, in the background: it takes 0.6 s for the compositor to pick it up, which the
        # first tap used to wait for; now it overlaps the run's first step (opening the app)
        threading.Thread(target=self._warm_finger, daemon=True).start()
        input_log("begin %s" % self.title, "ok")
        return {"ok": True}

    def _warm_finger(self):
        if self.lock.acquire(timeout=2):
            try:
                self.finger.ensure()
            except Exception as ex:
                log("finger warm:", ex)
            finally:
                self.lock.release()

    def end(self, why="ended", result=None):
        was = self.active
        self.active = False
        # a pause ends with its run (board #140 item 1): it outlived the run, so the next begin answered "paused, Resume
        # on the pill" with no pill on screen, and 5 min later the tick's "pause timeout" stop read as the owner's Stop
        self.paused = None
        self.overlay.set_paused(False)
        self.owner.stop()
        self.finger.abort()
        if was and self.overlay.session_handoff():
            pass                            # the run registry's end state takes the pill over (session pill, pill1 lane)
        elif result and was:
            self.overlay.result(result)      # the answer on the pill for a few seconds, then the fade-out
        else:
            self.overlay.hide()
        self.last_end = time.monotonic()
        self.want_tick()                    # the virtual device is dropped IDLE_DROP later
        if was:
            self.emit({"ev": "ended", "why": why})
        return {"ok": True}

    def stop(self, by="owner"):
        """The Stop button (or the server's stop). Always wins: lifts the finger, refuses everything after. A Stop with
        nothing left to stop (already stopped, no run) does nothing and says nothing: on 2026-11-08 a stale Agents card
        took about 20 taps in bursts of 6 a second, each logged and re-broadcast."""
        if self.stopped and not self.active:
            self.finger.abort()
            return
        self.stopped = True
        self.stopped_at = time.monotonic()
        self.stopped_wall = time.time()
        self.stopped_by = by
        self.paused = None
        input_log("stop", "by %s" % by)
        self.finger.abort()
        log("stopped by", by)
        self.emit({"ev": "stopped", "by": by})
        self.overlay.flash_stop()
        self.end("stopped")

    def pause(self, why):
        if self.paused is None and self.active and not self.stopped:
            self.paused = why
            self.paused_at = time.monotonic()
            input_log("pause", why)
            self.finger.abort()
            self.emit({"ev": "paused", "why": why})
            self.overlay.set_paused(True)

    def power_key(self):
        """The power key during a run locks the phone: the run pauses and goes on by itself after the unlock (tick), in
        the app it was using (owner, 2026-11-18: after a lock it "was on the home screen"; until then the key stopped
        the run). A press that wakes the phone while it is paused that way does nothing; during the owner's own Pause
        (the pill) the key stops the run, as before. Stop stays on the pill and the Agents card."""
        if self.paused == LOCK_PAUSE:
            return
        if self.paused is not None:
            self.stop("power key")
            return
        self.pause(LOCK_PAUSE)

    def resume(self):
        """Only from the pill's Resume button (the owner's finger on our own surface)."""
        if self.paused is not None and not self.stopped:
            self.paused = None
            input_log("resume", "by owner")
            self.emit({"ev": "resumed"})
            self.overlay.set_paused(False)
        return {"ok": True}

    def stop_error(self, tail):
        """The words for a stopped run. Only the owner's Stop (the pill, the Agents card) or the power key is "the owner
        pressed Stop"; a limit or a pause nobody answered stopped it on its own (6fa8c06b: the agent told the owner they
        had pressed Stop when the action cap had ended the run)."""
        if self.stopped_by in ("owner", "power key"):
            return "The owner pressed Stop. " + tail
        return "The run was stopped (%s), not by the owner. %s" % (self.stopped_by or "server", tail)

    # -- actions --
    def check(self):
        if self.stopped:
            return {"ok": False, "code": "stopped", "error": self.stop_error("Do nothing more on the screen; tell the owner what was done so far.")}
        if self.paused is not None:
            return {"ok": False, "code": "paused", "error": self.paused + ". Wait for the owner (they can Resume on the pill) or ask them."}
        b = blocked()
        if b:
            return {"ok": False, "code": b[0], "error": b[1]}
        return None

    def act(self, req):
        op = req.get("op")
        if not self.active:
            # No run, no touch: a run starts only through begin (the server, for a session the owner started).
            return self.check() or {"ok": False, "code": "norun", "error": "No run is active: phone use runs only inside a request from the owner."}
        bad = self.check()
        if bad:
            input_log(op, "refused (%s)" % bad.get("code"))
            return bad
        if self.actions >= MAX_ACTIONS or time.monotonic() - self.started > MAX_RUN_S:
            self.stop("limit (%d steps or %d min)" % (MAX_ACTIONS, MAX_RUN_S // 60))
            return {"ok": False, "code": "stopped", "error": "This run reached its limit (%d steps or %d minutes) and stopped. Tell the owner what was done." % (MAX_ACTIONS, MAX_RUN_S // 60)}
        if not self.lock.acquire(timeout=10):
            return {"ok": False, "code": "busy", "error": "another action is still running"}
        try:
            self.finger.ensure()
            self.actions += 1
            fn = getattr(self, "op_" + op, None)
            if fn is None:
                return {"ok": False, "code": "bad", "error": "unknown op %r" % op}
            done = fn(req)
            what = op if op == "type" else op + " " + " ".join("%s=%s" % (k, req[k]) for k in ("x", "y", "x1", "y1", "x2", "y2", "dir", "name") if k in req)
            input_log(what if op != "type" else "type %d chars" % len(str(req.get("text", ""))),
                      "interrupted" if (done is False or (isinstance(done, dict) and done.get("ok") is False)) else "sent")
            if done is False or (isinstance(done, dict) and done.get("ok") is False):
                return done if isinstance(done, dict) else (self.check() or {"ok": False, "code": "stopped", "error": "interrupted"})
            out = {"ok": True}
            if isinstance(done, dict):
                out.update(done)
            return out
        except Exception as ex:
            log(op, "failed:", ex)
            return {"ok": False, "code": "bad", "error": "%s failed: %s" % (op, ex)}
        finally:
            self.lock.release()

    def glide(self, x, y):
        """Move the visible cursor to (x, y) before acting, at a speed that reads as deliberate."""
        start = self.cursor or REST
        d = math.hypot(x - start[0], y - start[1])
        ms = min(340, max(150, 130 + d * 0.16))     # 170 to 460 ms until 2026-11-08 (phone-use speed): still easy to follow
        self.overlay.glide(start, (x, y), ms)
        ok = self.finger.sleep(ms / 1000 + 0.03)
        self.cursor = (x, y)
        return ok

    def clear_pill(self, x, y):
        """The pill sits over app top bars (YouTube's search box, 11-07 live run): when a target is under it, the pill
        moves to the other edge first. True when (x, y) is free, False when stopped, None when still covered."""
        if not self.overlay.in_pill(x, y):
            if y < H / 2 and getattr(self.overlay, "pill_at_top", lambda: False)():
                self.overlay.dodge(y)          # back to the bottom, off the app's top bar; nothing to wait for
            return True
        self.overlay.dodge(y)
        # the move and the new input region land on the GTK thread (a layout, then apply_region 120 ms later): wait for
        # them up to 1.5 s. A fixed 0.25 s was too short on a busy frame clock and taps on a bottom tab bar (Photos'
        # Albums) were refused as "under the pill" again and again (cu lane battery, 2026-11-17)
        for _ in range(15):
            if not self.finger.sleep(0.1):
                return False
            if not self.overlay.in_pill(x, y):
                return True
        return None

    def op_tap(self, r):
        x, y = float(r["x"]), float(r["y"])
        free = self.clear_pill(x, y)
        if free is False:
            return False
        if free is None:
            return {"ok": False, "code": "bad", "error": "that point is under the agent's own Stop pill; scroll or pick another target"}
        if not self.glide(x, y):
            return False
        self.overlay.press(x, y)
        ok = self.finger.tap(x, y, hold=0.055)
        self.overlay.release(x, y)
        return ok

    def op_press(self, r):
        x, y = float(r["x"]), float(r["y"])
        free = self.clear_pill(x, y)
        if free is False:
            return False
        if free is None:
            return {"ok": False, "code": "bad", "error": "that point is under the agent's own Stop pill"}
        if not self.glide(x, y):
            return False
        hold = max(0.45, min(2.0, float(r.get("ms", 650)) / 1000))
        self.overlay.press(x, y, long=True, ms=hold * 1000)
        ok = self.finger.tap(x, y, hold=hold)
        self.overlay.release(x, y)
        return ok

    def op_swipe(self, r):
        pts = [(float(r["x1"]), float(r["y1"])), (float(r["x2"]), float(r["y2"]))]
        # a drag along the pill's band (a game's paddle at the bottom, 2026-11-09 Pong demo: the pill sat on the
        # paddle and took the drags) moves the pill first, as a tap does; its start, middle and end are checked
        mid = ((pts[0][0] + pts[1][0]) / 2, (pts[0][1] + pts[1][1]) / 2)
        for x, y in (pts[0], mid, pts[1]):
            free = self.clear_pill(x, y)
            if free is False:
                return False
            if free is None:
                return {"ok": False, "code": "bad", "error": "that swipe runs under the agent's own Stop pill; swipe a little higher or lower"}
        return self.swipe(pts, float(r.get("ms", 320)), float(r.get("hold", 0)) / 1000)

    def swipe(self, pts, ms, hold=0.0, glide=True):
        if glide and not self.glide(*pts[0]):
            return False
        self.overlay.path_begin(pts[0])
        ok = self.finger.path(pts, ms, hold)
        self.overlay.path_end()
        self.cursor = pts[-1]
        return ok

    def op_scroll(self, r):
        d = r.get("dir", "down")
        amt = max(0.1, min(0.8, float(r.get("amount", 0.45))))
        x = float(r.get("x", W * 0.5))
        y = float(r.get("y", H * 0.55))
        dx = dy = 0
        # "down" shows content further down: the finger moves up, like a person's thumb.
        if d == "down":
            dy = -H * amt
        elif d == "up":
            dy = H * amt
        elif d == "right":
            dx = -W * amt
        elif d == "left":
            dx = W * amt
        x1, y1 = x - dx / 2, y - dy / 2
        x2, y2 = x + dx / 2, y + dy / 2
        clampy = lambda v: max(H * 0.12, min(H * 0.9, v))
        clampx = lambda v: max(W * 0.08, min(W * 0.92, v))
        # A slow-ish drag with a short rest before the lift, so lists scroll by a predictable amount (no fling).
        return self.swipe([(clampx(x1), clampy(y1)), (clampx(x2), clampy(y2))], 420, hold=0.09)

    def op_gesture(self, r):
        s = self.scale
        name = r.get("name")
        if name == "back":
            y = H * 0.55
            x0 = max(2, EDGE_W_L * s * 0.3)
            pts = [(x0, y), (x0 + (BACK_DIST_L + 40) * s, y + 6)]
            self.overlay.edge_hint("left")
            return self.swipe(pts, 260, hold=0.06)
        if name == "home":
            y0 = H - max(3, NAV_H_L * s * 0.35)
            pts = [(W * 0.5, y0), (W * 0.5, H * 0.62)]
            return self.swipe(pts, 170)          # a flick: fast at the lift (over 0.35 logical px/ms)
        if name == "recents":
            y0 = H - max(3, NAV_H_L * s * 0.35)
            pts = [(W * 0.5, y0), (W * 0.5, H * 0.7)]
            return self.swipe(pts, 520, hold=0.45)
        return {"ok": False, "code": "bad", "error": "gesture must be back, home or recents"}

    def op_type(self, r):
        text = str(r.get("text", ""))
        if not text:
            return {"ok": False, "code": "bad", "error": "no text"}
        if len(text) > 2000:
            return {"ok": False, "code": "bad", "error": "text too long (2000 characters at most)"}
        if r.get("replace"):
            # replace what the field holds: select all first (ctrl+a), so the typed text takes its place
            p = subprocess.run(["wtype", "-M", "ctrl", "-k", "a", "-m", "ctrl"], capture_output=True, text=True, timeout=5)
            if p.returncode != 0:
                return {"ok": False, "code": "bad", "error": "wtype: " + (p.stderr.strip() or "failed")}
        self.overlay.typing(text)
        try:
            return self._type(text, r)
        finally:
            self.overlay.typing(None)       # a Stop or a wtype error must not leave the bubble up for the rest of the run

    def _type(self, text, r):
        # paste (the default since 2026-11-17, cu lane): the text goes in whole through the clipboard and ctrl+v. Typed
        # key by key through wtype, a character could drop (a "; " vanished from a 100-character string in the browser)
        # and anything outside the Basic Multilingual Plane came out wrong (an emoji became U+F44D): every wtype run is a
        # new virtual keyboard with its own keymap. keys: the old way, for apps where ctrl+v is not paste (a terminal)
        # or whose clipboard is not the session's (Android).
        if r.get("mode", "paste") == "paste":
            if self.cursor:
                self.overlay.key_pulse(*self.cursor)
            return self.paste(text)
        # In chunks, so Stop takes effect between them; each chunk pulses at the cursor (the field it tapped).
        for i in range(0, len(text), 24):
            if self.halted():
                return False
            if self.cursor:
                self.overlay.key_pulse(*self.cursor)
            p = subprocess.run(["wtype", "-d", "12", "--", text[i:i + 24]], capture_output=True, text=True, timeout=20)
            if p.returncode != 0:
                return {"ok": False, "code": "bad", "error": "wtype: " + (p.stderr.strip() or "failed")}
        return True

    def paste(self, text):
        """The text through the clipboard: the owner's clipboard is read first and put back after (text only; an image
        or a file list on the clipboard is not kept). wl-copy serves the selection from its own process."""
        if self.halted():
            return False
        gen = getattr(self, "_clip_gen", 0) + 1
        self._clip_gen = gen
        if getattr(self, "_clip_pending", False):
            old = self._clip_saved          # a paste a moment ago has not given the owner's clipboard back yet
        else:
            old = None
            try:
                p = subprocess.run(["wl-paste", "-n", "-t", "text/plain;charset=utf-8"], capture_output=True, timeout=2)
                old = p.stdout if p.returncode == 0 else None
            except Exception:
                old = None
            self._clip_saved, self._clip_pending = old, True
        mark_paste()

        def restore(wait=0.8):
            time.sleep(wait)         # the app reads the clipboard after the key; give it time before the owner's comes back
            if self._clip_gen != gen:
                return                   # a newer paste puts it back
            self._clip_pending = False
            mark_paste()
            try:
                if old:
                    subprocess.run(["wl-copy", "--"], input=old, capture_output=True, timeout=3)
                else:
                    subprocess.run(["wl-copy", "--clear"], capture_output=True, timeout=3)
            except Exception:
                pass
            mark_paste()
        err = None
        try:
            # --sensitive: phone-osk keeps the agent's text out of its clipboard history and strip (#1438). No pipes: with
            # --sensitive the serving child keeps them open, and a captured run waited out its timeout (2026-11-17)
            subprocess.run(["wl-copy", "--sensitive", "--", text], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=3, check=True)
        except Exception as e:
            err = "wl-copy: %s" % e
        if err is None:
            time.sleep(0.05)
            p = subprocess.run(["wtype", "-M", "ctrl", "-k", "v", "-m", "ctrl"], capture_output=True, text=True, timeout=5)
            if p.returncode != 0:
                err = "wtype: " + (p.stderr.strip() or "failed")
        # on an error too: the owner's clipboard comes back and _clip_pending ends, or a later paste would restore
        # this old copy over whatever the owner copied in between
        threading.Thread(target=restore, args=(0.8 if err is None else 0,), daemon=True).start()
        if err is not None:
            return {"ok": False, "code": "bad", "error": err}
        return True

    KEYS = {"Return", "BackSpace", "Tab", "Escape", "Delete", "Left", "Right", "Up", "Down", "Home", "End",
            "Page_Up", "Page_Down", "space"}

    def op_key(self, r):
        name = r.get("name", "")
        if name not in self.KEYS:
            return {"ok": False, "code": "bad", "error": "key must be one of " + ", ".join(sorted(self.KEYS))}
        n = max(1, min(30, int(r.get("repeat", 1))))
        for _ in range(n):
            if self.halted():
                return False
            p = subprocess.run(["wtype", "-k", name], capture_output=True, text=True, timeout=5)
            if p.returncode != 0:
                return {"ok": False, "code": "bad", "error": "wtype: " + (p.stderr.strip() or "failed")}
        return True

    def op_look(self, r):
        self.overlay.look(float(r.get("x", 0)), float(r.get("y", 0)), float(r.get("w", 0)), float(r.get("h", 0)))
        return True

    def tick(self):
        """Once a second: drop the virtual device a while after a run, so idle costs nothing; a pause nobody answers
        becomes a Stop."""
        # unlocked again (2 s after the key, so the lock it caused has landed; a long press for the power menu locks
        # nothing and goes on here too)
        if self.paused == LOCK_PAUSE and not self.stopped and time.monotonic() - self.paused_at > 2.0 and blocked() is None:
            self.paused = None
            input_log("resume", "unlocked")
            self.emit({"ev": "resumed", "by": "unlock"})
            self.overlay.set_paused(False)
        if self.paused is not None and time.monotonic() - self.paused_at > PAUSE_STOP_S:
            threading.Thread(target=self.stop, args=("pause timeout",), daemon=True).start()
        if self.active and self.paused is None and time.monotonic() - max(self.last_seen, self.started) > ORPHAN_S:
            self.last_seen = time.monotonic()       # once: end() takes a moment on its thread
            log("no word from phone-server for %d s: ending the run" % ORPHAN_S)
            threading.Thread(target=self.end, args=("no word from the server",), daemon=True).start()
        if not self.active and self.finger.ui is not None and time.monotonic() - self.last_end > IDLE_DROP:
            self.finger.drop()
        if self.active and blocked() and blocked()[0] in ("locked", "auth"):
            self.overlay.set_hidden_for_lock(True)
        else:
            self.overlay.set_hidden_for_lock(False)
        with self.tick_lock:
            if not self.active and self.paused is None and getattr(self.finger, "ui", None) is None:
                self.ticking = False        # nothing left to watch; begin() starts the tick again
                return False
        return True


# ---------------------------------------------------------------- the overlay

def make_overlay():
    """The GTK overlay when a display and layer shell are there; a no-op stand-in otherwise (tests, the Mac)."""
    if os.environ.get("AGENTD_HEADLESS") or not os.environ.get("WAYLAND_DISPLAY"):
        return NullOverlay()
    try:
        return GtkOverlay()
    except Exception as ex:
        log("overlay unavailable, running without it:", ex)
        return NullOverlay()


class NullOverlay:
    def __getattr__(self, name):
        return lambda *a, **k: None

    def in_pill(self, x, y):
        return False

    def session_handoff(self):
        return False


class GtkOverlay:
    """Draws from plain attributes the worker threads set; GTK calls go through GLib.idle_add."""

    def __init__(self, layer_shell=True):
        import gi
        gi.require_version("Gtk", "4.0")
        gi.require_version("Gdk", "4.0")
        gi.require_version("Graphene", "1.0")
        from gi.repository import Gdk, GLib, Graphene, Gtk
        LayerShell = None
        if layer_shell:
            gi.require_version("Gtk4LayerShell", "1.0")
            from gi.repository import Gtk4LayerShell as LayerShell
        import cairo
        self.Gdk, self.GLib, self.Graphene, self.Gtk, self.LS, self.cairo = Gdk, GLib, Graphene, Gtk, LayerShell, cairo
        self.agent = None
        self.tex = {}
        self.tick_id = None
        self.amb_src = None              # the 30 Hz ambient timer (glow flow, breathing, comets): only while a run shows
        self.steps = []                  # finished steps, newest last (kept, not shown: the pill shows the current step)
        self.cur_step = ""
        self.run_t0 = 0.0
        self.meta_src = None
        self.visible = False
        self.lock_hidden = False
        self.veiled = False
        self.alpha = 0.0                 # whole-overlay fade
        self.target_alpha = 0.0
        self.cur = None                  # (x, y) panel px of the cursor now
        self.motion = None               # (start, end, t0, ms)
        self.target = None               # (t0, x, y, ms, t_hit): the lock-on brackets where the next touch lands
        self.pressed = 0.0               # 0..1 press squash
        self.press_target = 0.0
        self.ripples = []                # [(t0, x, y, long)]
        self.paths = []                  # [[(t, x, y)...], finished_at]
        self.cur_path = None
        self.lookbox = None              # (t0, x, y, w, h)
        self.arrows = []                 # [(t0, start, end)]: the direction of a swipe or scroll
        self.edge_flash = None           # (t0, side)
        self.pill_rect = None            # logical px (x, y, w, h) of the pill
        # where the owner put the pill (2026-11-17, owner: "can we make that moveable, or able to push it off the edge"):
        # None (the default: centred at the bottom, dodge() flips it top or bottom), ("free", x, y) logical px of its
        # top left, or ("dock", "left"|"right", y): pushed off that edge, only a small tab with the dot shows
        self.pill_place = None
        # the session pill (pill1 lane, 2026-11-18): the run registry's runs (op session), the one shown, the card
        self.sess_runs = []
        self.sess_id = None              # the run the pill shows
        self.sess_pick = (None, 0.0)     # (id, until): a run the owner swiped to, kept while it is listed
        self.sess_seen = set()           # runs the pill has shown (a new run starts at the bottom)
        self.sess_folded = set()         # finished runs folded away
        self.sess_fold_src = None
        self.sess_tick_src = None
        self.sess_auto_card = set()      # runs whose question opened the card once by itself
        self.session_only = False        # the pill shows a run with no screen run under it: no glow, no pointer
        self.sess_state = None           # that run's state, for the dot (paint_top)
        self.card_open = False
        self.card_btns = []
        self.qmenu_open = False
        self.qmenu_btns = []
        self.long_pressed = False
        self.pill_remember_local = None  # local override until settings.json round-trips
        self.label_deb = LabelDebouncer(LABEL_DEBOUNCE_MS)
        self.label_deb_src = None
        self.label_deb_shimmer = False
        self.label_slide = None          # (t0, old_text, new_text): 160 ms GPU slide-up in paint_top
        self.drag = None
        self.result_mode = False         # the run is over and the pill shows the agent's answer (result())
        self.result_src = None
        self.k = 1 / 2.4                 # panel px -> logical px
        self.name = "Agent"
        self.accent, self.text_dark = AGENT_DEFAULT, False
        self.pal = palette(AGENT_DEFAULT)
        self.tilt = 0.0                  # degrees: the pointer leans against its motion while it glides
        self.vel = (0.0, 0.0, 0.0)       # (t, x, y) of the last frame, for the lean
        self.pulse_t0 = 0.0              # the edge glow brightens briefly on each touch
        self.mode = "think"              # think (the model is deciding, the screen is being read) or act
        self.think = 1.0                 # 0..1 eased toward the mode: breathing, comets, the cursor's stir
        self.phase = 0.0                 # the glow's flow position (integrated, so a speed change never jumps)
        self.phase_t = 0.0
        self.typed = None                # (t0, text, done_at): the text bubble at the cursor while typing
        self.pill_top = False            # the pill's valign is START (set on the GTK thread, read by the run's thread)
        self.fx = None                   # FxCache: the glow, dot and pointer textures for this accent and size
        self.fx_key = None
        self.fx_building = None
        self.n_paint = self.n_tick = 0     # counted per run, logged at the end of the fade-out
        self.last_draw = 0.0
        self.app = Gtk.Application(application_id="org.phone.agentd") if layer_shell else None
        if self.app is not None:
            self.app.connect("activate", self.build)

    def run(self, agent):
        self.agent = agent
        agent.tick_start = lambda: self.GLib.timeout_add(1000, agent.tick)
        agent.want_tick()
        self.app.hold()
        self.app.run([])

    def tex_of(self, name):
        if name not in self.tex:
            self.tex[name] = self.Gdk.Texture.new_from_filename(os.path.join(ASSETS, name))
        return self.tex[name]

    def build(self, app, win=None):
        Gtk, LS = self.Gtk, self.LS
        css = Gtk.CssProvider()
        # A dark glass pill with a hairline rim, like a desktop agent's "is using your computer" bar. Its controls are
        # touch size (owner, 2026-11-17: "the buttons are very small right now"): 44 px tall, Pause/Resume a 44 px
        # circle with its symbol drawn in CSS (no font needed), Stop a 76 px red pill.
        css.load_from_string("""
          window.agentov { background: transparent; }
          .pillwrap { border-radius: 29px; padding: 1px; background-color: rgba(255,255,255,0.13); }
          .pill { background: rgba(22,22,24,0.94); border-radius: 28px; padding: 5px 5px 5px 16px; font-family: "Geist", sans-serif; }
          .pill label.title { color: #fff; font-weight: 600; font-size: 13px; }
          .pill label.status { color: rgba(255,255,255,0.96); font-size: 15px; font-weight: 500; }
          .pill label.status.ghost { color: transparent; }
          .pill button { min-height: 44px; min-width: 44px; border-radius: 22px; padding: 0; font-weight: 600;
                         font-size: 15px; color: #fff; background: rgba(255,255,255,0.12); border: none; box-shadow: none; }
          .pill button.stop { background: #e5484d; padding: 0 14px; }
          .pill button:active { background: rgba(255,255,255,0.22); }
          .pill button.stop:active { background: #c93c40; }
          .pill .pbar { min-width: 4px; min-height: 15px; border-radius: 1.5px; background: #fff; }
          .pill .play { min-width: 0; min-height: 0; margin-left: 4px; border-style: solid; border-width: 8px 0 8px 13px;
                        border-color: transparent transparent transparent #fff; }
          .pillwrap.paused { background-color: rgba(255,190,90,0.7); }
          .pill label.meta { color: rgba(255,255,255,0.45); font-size: 11px; font-feature-settings: "tnum"; margin-left: 8px; }
          .pill label.step { color: rgba(255,255,255,0.45); font-size: 11px; }
          .pillwrap.docked { border-radius: 14px; }
          .pilltab { background: rgba(52,52,56,0.96); border-radius: 13px; min-width: 26px; min-height: 72px; }
          .pillwrap.docked { background-color: rgba(255,255,255,0.32); }
          .pill label.status.result { font-size: 14px; font-weight: 400; }
          .pill label.small { color: rgba(255,255,255,0.5); font-size: 12px; font-feature-settings: "tnum"; }
          .pill button.act { background: rgba(255,255,255,0.14); padding: 0 16px; }
          .pill button.act.warm { background: #f0a43a; color: #1c1205; }
          .card { background: rgba(22,22,24,0.96); border-radius: 25px; padding: 8px 16px 2px 16px; font-family: "Geist", sans-serif; }
          .card .handle { min-width: 36px; min-height: 4px; border-radius: 2px; background: rgba(255,255,255,0.28); margin-bottom: 6px; }
          .card label { color: rgba(255,255,255,0.92); font-size: 14px; }
          .card label.ctitle { color: #fff; font-size: 16px; font-weight: 600; }
          .card label.cmeta { color: rgba(255,255,255,0.5); font-size: 12px; font-feature-settings: "tnum"; }
          .card label.words { color: rgba(255,255,255,0.62); font-style: italic; }
          .card label.cstep { color: rgba(255,255,255,0.62); font-size: 13px; }
          .card label.cstep.now { color: #fff; }
          .card label.q { color: #fff; font-size: 15px; }
          .card button { min-height: 44px; border-radius: 22px; padding: 0 16px; font-weight: 600; font-size: 14px; color: #fff;
                         background: rgba(255,255,255,0.12); border: none; box-shadow: none; }
          .card button:active { background: rgba(255,255,255,0.22); }
          .card button.stop { background: #e5484d; }
          .card button.choice { background: rgba(240,164,58,0.16); color: #f6c27a; }
          .qmenu { background: rgba(22,22,24,0.97); border-radius: 25px; padding: 10px 14px; font-family: "Geist", sans-serif; }
          .qmenu label.qhead { color: rgba(255,255,255,0.52); font-size: 12px; font-weight: 600; margin-bottom: 2px; }
          .qmenu button { min-height: 44px; border-radius: 22px; padding: 0 16px; font-weight: 600; font-size: 14px; color: #fff;
                          background: rgba(255,255,255,0.12); border: none; box-shadow: none; }
          .qmenu button:active { background: rgba(255,255,255,0.22); }
          .qmenu button.stop { background: #e5484d; }
        """)
        Gtk.StyleContext.add_provider_for_display(self.Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        self.accent_css = Gtk.CssProvider()
        Gtk.StyleContext.add_provider_for_display(self.Gdk.Display.get_default(), self.accent_css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 1)
        if win is None:
            win = Gtk.Window(application=app, title="phone-agent")
        win.add_css_class("agentov")
        if LS is not None:
            LS.init_for_window(win)
            LS.set_layer(win, LS.Layer.OVERLAY)
            LS.set_namespace(win, "phone-agent")
            for edge in (LS.Edge.TOP, LS.Edge.BOTTOM, LS.Edge.LEFT, LS.Edge.RIGHT):
                LS.set_anchor(win, edge, True)
            LS.set_exclusive_zone(win, -1)
            LS.set_keyboard_mode(win, LS.KeyboardMode.NONE)
        ov = Gtk.Overlay()
        self.canvas = Canvas(self)
        ov.set_child(self.canvas)
        wrap = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        wrap.add_css_class("pillwrap")
        wrap.set_halign(Gtk.Align.CENTER)
        pill = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        pill.add_css_class("pill")
        # the card (session pill, pill1 lane): the same black shape grown upward, above the pill's row
        self.qmenu = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self.qmenu.add_css_class("qmenu")
        self.qmenu.set_visible(False)
        wrap.append(self.qmenu)
        self.card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        self.card.add_css_class("card")
        self.card.set_visible(False)
        wrap.append(self.card)
        wrap.append(pill)
        # At the bottom by default (owner via Coordinator, 2026-11-08: at the top it covered the app's "< Settings" back
        # link; every app's top bar is there); dodge() moves it to the top when a target is under it, and clear_pill()
        # brings it back down for a target in the upper half.
        wrap.set_valign(Gtk.Align.END)
        wrap.set_margin_top(46)
        # just above the home indicator: 150 put it on a game's paddle (2026-11-09 Pong demo: the letterboxed field's
        # paddle sits at 85% of the height); down here it covers only the bottom bars, and a tap there moves it (dodge)
        wrap.set_margin_bottom(BOTTOM_M)
        # the orb: a small swirl of the run's colours, quick while the agent thinks, slow while it acts, still and amber
        # while paused. This box only holds its place: the Top layer above the pill draws it (paint_top), because
        # redrawing any widget inside the pill made GTK redo the whole window (2026-11-17 stage: 15 to 30% of a core at
        # 30 Hz for the orb and the shimmer as pill widgets, 2% with them drawn on a layer)
        self.orb = Gtk.Box()
        self.orb.set_size_request(12, 16)
        self.orb.set_valign(Gtk.Align.CENTER)
        texts = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        texts.set_valign(Gtk.Align.CENTER)
        self.title_l = Gtk.Label(label="Agent", xalign=0)
        self.title_l.add_css_class("title")
        self.status_l = Gtk.Label(label="", xalign=0)
        self.status_l.add_css_class("status")
        # One size for the whole run (owner, 2026-11-08: "pill should be same size throughout. don't resize to show
        # text, just truncate and center vertically"): the step's width is fixed in show() (size_request, from the
        # screen's width) and its natural width capped at one character, so a long step ellipsizes and a short one
        # leaves the pill as it was. Pause, Resume and Stop have fixed widths too, so the Pause/Resume swap keeps it.
        self.status_l.set_max_width_chars(1)
        self.status_l.set_width_chars(1)
        self.status_l.set_valign(Gtk.Align.CENTER)
        self.status_l.set_single_line_mode(True)
        self.status_l.set_ellipsize(3)        # Pango END
        self.status_text = ""
        self.shimmer_on = False
        trow = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        # the provider chip: its logo before the phone's name (board #122)
        self.logo_i = Gtk.Image()
        self.logo_i.set_pixel_size(14)
        self.logo_i.add_css_class("prov")
        self.logo_i.set_visible(False)
        trow.append(self.logo_i)
        trow.append(self.title_l)
        self.meta_l = Gtk.Label(label="", xalign=0)
        self.meta_l.add_css_class("meta")
        trow.append(self.meta_l)
        # The pill says only what the agent is doing (owner, 2026-11-08: "it doesn't need to show computer or logo, just
        # what it is doing, will look better"): the name, logo, step count, timer and the ticked timeline are built (the
        # code still updates them) but not shown; the current step is the pill's one line, beside Pause and Stop.
        self.step_ls = []
        for _ in range(3):
            sl = Gtk.Label(label="", xalign=0)
            sl.add_css_class("step")
            sl.set_max_width_chars(28)
            sl.set_ellipsize(3)
            sl.set_visible(False)
            self.step_ls.append(sl)
        # the small grey line above the step: where it works and for how long ("Settings · 0:12"), from the run registry
        self.small_l = Gtk.Label(label="", xalign=0)
        self.small_l.add_css_class("small")
        self.small_l.set_ellipsize(3)
        self.small_l.set_max_width_chars(1)
        self.small_l.set_visible(False)
        texts.append(self.small_l)
        texts.append(self.status_l)
        texts.set_hexpand(True)
        self.texts = texts
        # Reply, Undo, Open, Retry: the one thing to do in that state (session pill)
        self.act_b = Gtk.Button(label="Reply")
        self.act_b.add_css_class("act")
        self.act_b.set_visible(False)
        self.act_b.connect("clicked", lambda *_: self._sess_button(getattr(self, "act_verb", "")))
        self.resume_b = Gtk.Button()
        play = Gtk.Box()
        play.add_css_class("play")
        play.set_halign(Gtk.Align.CENTER)
        play.set_valign(Gtk.Align.CENTER)
        self.resume_b.set_child(play)
        self.resume_b.update_property([Gtk.AccessibleProperty.LABEL], ["Resume"])
        self.resume_b.connect("clicked", lambda *_: self._resume_tap())
        self.resume_b.set_visible(False)
        # Pause on the pill (owner, 2026-11-08): the deliberate way to hold the run, now that a light touch does not
        self.pause_b = Gtk.Button()
        bars = Gtk.Box(spacing=4)
        bars.set_halign(Gtk.Align.CENTER)
        bars.set_valign(Gtk.Align.CENTER)
        for _ in range(2):
            bar = Gtk.Box()
            bar.add_css_class("pbar")
            bars.append(bar)
        self.pause_b.set_child(bars)
        self.pause_b.update_property([Gtk.AccessibleProperty.LABEL], ["Pause"])
        self.pause_b.connect("clicked", lambda *_: threading.Thread(target=self.agent.pause, args=("The owner pressed Pause",), daemon=True).start())
        stop = Gtk.Button(label="Stop")
        stop.add_css_class("stop")
        self.stop_b = stop
        for b, w in ((self.pause_b, 44), (self.resume_b, 44), (stop, 76)):
            b.set_size_request(w, 44)
            b.set_valign(Gtk.Align.CENTER)
        stop.connect("clicked", lambda *_: self._stop_tap())
        self.act_b.set_valign(Gtk.Align.CENTER)
        self.act_b.set_size_request(-1, 44)
        for w in (self.orb, texts, self.act_b, self.pause_b, self.resume_b, stop):
            pill.append(w)
        # the docked tab: what is left of the pill when the owner pushes it off a side edge; its dot is drawn by Top
        self.tab = Gtk.Box()
        self.tab.add_css_class("pilltab")
        self.tab_dot = Gtk.Box()
        self.tab_dot.set_size_request(12, 12)
        self.tab_dot.set_halign(Gtk.Align.CENTER)
        self.tab_dot.set_valign(Gtk.Align.CENTER)
        self.tab_dot.set_hexpand(True)
        self.tab.append(self.tab_dot)
        self.tab.set_visible(False)
        wrap.append(self.tab)
        # the owner moves the pill with a drag on it (its words; the buttons keep their taps), pushes it off the left or
        # right edge to dock it, and taps the tab to bring it back. A tap on the answer card (result()) closes it.
        drag = Gtk.GestureDrag()
        drag.connect("drag-begin", self._drag_begin)
        drag.connect("drag-update", self._drag_update)
        drag.connect("drag-end", self._drag_end)
        wrap.add_controller(drag)
        lp = Gtk.GestureLongPress()
        lp.connect("pressed", self._long_press)
        wrap.add_controller(lp)
        self.drag = None
        ov.add_overlay(wrap)
        # the Top layer: the orb and the shimmering words, drawn over the pill (takes no input)
        self.top = Top(self)
        ov.add_overlay(self.top)
        self.pill = wrap
        self.pill_inner = pill
        win.set_child(ov)
        win.connect("map", lambda *_: self.apply_region())
        self.win = win
        # The frame callback exists only while the overlay is shown: registered, it kept GTK's frame clock running at
        # the panel's 120 Hz even with the window hidden (no compositor frames, so GDK's fallback timer): 110 wakeups
        # a second and 3.6% of a core with no run (strace, 2026-11-07). show() adds it, the fade-out's end removes it.
        self.tick_id = self.canvas.add_tick_callback(self.on_tick)
        self.kb_top = None
        self._osk_watch()

    # -- the on-screen keyboard: the pill stays above it (issue #1436) --
    # phone-osk reads the panel's touches itself, so a pill drawn over its keys could not be tapped (a tap on Stop
    # typed a letter, 2026-11-17). It says when it shows or hides on D-Bus (sm.puri.OSK0 Visible, the squeekboard
    # interface); its height comes from hyprctl layers once it has mapped.
    def _osk_watch(self):
        try:
            from gi.repository import Gio
            bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        except Exception as ex:
            log("keyboard watch:", ex)
            return
        self._osk_bus = bus

        def changed(_c, _s, _p, _i, _m, params):
            try:
                iface, props, _inv = params.unpack()
                if iface == "sm.puri.OSK0" and "Visible" in props:
                    self._osk_visible(bool(props["Visible"]))
            except Exception as ex:
                log("keyboard watch:", ex)
        bus.signal_subscribe(None, "org.freedesktop.DBus.Properties", "PropertiesChanged", "/sm/puri/OSK0", None,
                             Gio.DBusSignalFlags.NONE, changed)

        def got(c, res):
            try:
                self._osk_visible(bool(c.call_finish(res).unpack()[0]))
            except Exception:
                pass                     # no keyboard running: nothing to keep clear of
        bus.call("sm.puri.OSK0", "/sm/puri/OSK0", "org.freedesktop.DBus.Properties", "Get",
                 self.GLib.Variant("(ss)", ("sm.puri.OSK0", "Visible")), None, Gio.DBusCallFlags.NONE, 1000, None, got)

    def _osk_visible(self, on):
        if not on:
            if self.kb_top is not None:
                self.kb_top = None
                self._kb_fit()
            return

        def find():
            # the layer maps a moment after the signal; a few tries, off the GTK thread
            for _ in range(6):
                try:
                    out = subprocess.run(["hyprctl", "-j", "layers"], capture_output=True, text=True, timeout=2).stdout
                    for mon in json.loads(out).values():
                        for ls in mon.get("levels", {}).values():
                            for l in ls:
                                if l.get("namespace") == "phone-osk" and l.get("h", 0) > 0:
                                    top = float(l["y"])
                                    self.idle(lambda: self._set_kb_top(top))
                                    return
                except Exception:
                    pass
                time.sleep(0.12)
        threading.Thread(target=find, daemon=True).start()

    def _set_kb_top(self, top):
        if top != self.kb_top:
            self.kb_top = top
            self._kb_fit()

    def _kb_fit(self):
        """Lay the pill out again for the keyboard (GTK thread): the owner's place is kept, only drawn higher."""
        if not hasattr(self, "pill"):
            return
        if self.pill_place is None:
            self.pill.set_margin_bottom(self._kb_bottom(self._wl()[1]))     # its valign (dodge's top or bottom) stays
            self.canvas.queue_draw()
        else:
            self._put(self.pill_place)
        log("pill: keyboard %s" % ("up, top %.0f" % self.kb_top if self.kb_top is not None else "down"))
        self.GLib.timeout_add(60, self.apply_region)

    def _kb_bottom(self, hl):
        """The pill's bottom margin: above the home indicator, or above the keyboard while it is up."""
        return BOTTOM_M if self.kb_top is None else max(BOTTOM_M, int(hl - self.kb_top) + 10)

    # -- input region: only the pill --
    def apply_region(self):
        surf = self.win.get_surface() if hasattr(self, "win") else None
        if surf is None:
            return False
        ok, b = self.pill.compute_bounds(self.win)
        region = self.cairo.Region()
        if ok and self.visible and not self.lock_hidden:
            r = (int(b.get_x()) - 4, int(b.get_y()) - 4, int(b.get_width()) + 8, int(b.get_height()) + 8)
            self.pill_rect = r
            region.union(self.cairo.RectangleInt(*r))
            # the buttons in panel px, for the state op (tests tap them)
            px = {}
            for name, wdg in (("pause", self.pause_b), ("resume", self.resume_b), ("stop", self.stop_b), ("act", self.act_b)) + tuple(
                    ("card_" + n, w) for n, w in getattr(self, "card_btns", [])) + tuple(
                    ("qmenu_" + n, w) for n, w in getattr(self, "qmenu_btns", [])):
                okb, bb = wdg.compute_bounds(self.win)
                if okb and wdg.get_mapped():
                    px[name] = [round(v / self.k) for v in (bb.get_x(), bb.get_y(), bb.get_width(), bb.get_height())]
            px["pill"] = [round(v / self.k) for v in r]       # the pill (or the docked tab) itself
            self.buttons_px = px
        else:
            self.pill_rect = None
            self.buttons_px = {}
        try:
            surf.set_input_region(region)
        except Exception as ex:
            log("input region:", ex)
        # the new region reaches the compositor with the surface's next commit: with nothing moving (a held run's
        # "Waiting for you", the docked tab) there was none, so the old region stayed and a tap on the tab went through
        # to the app below (2026-11-17). One frame commits it.
        self.top.queue_draw()
        return False

    def in_pill(self, x, y):
        r = self.pill_rect
        if not r or not self.visible:
            return False
        lx, ly = x * self.k, y * self.k
        return r[0] - 6 <= lx <= r[0] + r[2] + 6 and r[1] - 6 <= ly <= r[1] + r[3] + 6

    # -- thread-safe entry points --
    def idle(self, fn, *a):
        # default priority, not idle: a busy frame clock (GDK redraws run above idle priority) must not starve the
        # pill's updates (2026-11-07: the pill stopped changing while the overlay animated)
        self.GLib.idle_add(lambda: (fn(*a), False)[1], priority=self.GLib.PRIORITY_DEFAULT)

    def pill_at_top(self):
        if self.pill_place:
            return self.pill_place[2] < (H * self.k) / 2
        return self.pill_top            # not get_valign(): this runs on the run's thread, GTK is not thread-safe

    def dodge(self, y):
        """Move the pill away from panel row y: to the bottom for a target in the top half, else to the top. Directional
        and idempotent (passcode's review): a retry while the input region still lags waits for the same move instead of
        flipping the pill back over the target."""
        want = self.Gtk.Align.END if y < H / 2 else self.Gtk.Align.START
        def go():
            if self.pill_place:
                # where the owner put it: only up or down, to the other half, keeping its side
                wl, hl = self._wl()
                ok, b = self.pill.compute_bounds(self.win)
                bh = b.get_height() if ok else 60
                ny = hl - bh - BOTTOM_M if y < H / 2 else 46.0
                pl = self.pill_place
                self._put((pl[0], pl[1], ny) if pl[0] == "dock" else ("free", pl[1], ny))
                self.GLib.timeout_add(120, self.apply_region)
                return
            if self.pill.get_valign() != want:
                self.pill.set_valign(want)
                self.pill_top = want == self.Gtk.Align.START
                # a new valign only queues the pill's own allocation, and Gtk.Overlay places its children from their
                # valign in its own size_allocate: without a resize the pill stayed put until a label changed, and a
                # tap on a bottom tab bar (Player's Music tab, 2026-11-17) was refused as under the pill
                self.pill.queue_resize()
                self.canvas.queue_draw()            # the pill's glow moves with it
                self.GLib.timeout_add(120, self.apply_region)
        self.idle(go)

    # -- the owner moves the pill --
    def _wl(self):
        return W * self.k, H * self.k

    def _on_button(self, x, y):
        """Whether a press at (x, y) in the pill's own coordinates is on one of its buttons (they keep their taps)."""
        try:
            w = self.pill.pick(x, y, self.Gtk.PickFlags.DEFAULT)
        except Exception:
            return False
        while w is not None and w is not self.pill:
            if isinstance(w, self.Gtk.Button):
                return True
            w = w.get_parent()
        return False

    def _is_remembering(self):
        if isinstance(self.pill_remember_local, bool):
            return self.pill_remember_local
        return remember_enabled(_settings())

    def _persist_place(self, place=None):
        if not self._is_remembering():
            return
        pl = self.pill_place if place is None else place
        if self.agent is not None:
            ev = {"ev": "run", "action": "pill-settings", "pillPlace": list(pl) if pl else None}
            threading.Thread(target=self.agent.emit, args=(ev,), daemon=True).start()

    def _long_press(self, g, x, y):
        if self.result_mode or not self.visible or self._on_button(x, y):
            return
        if self.drag and self.drag[4]:
            return
        self.long_pressed = True
        self.drag = None
        if self.pill_place and self.pill_place[0] == "dock":
            self.undock(persist=False)
        self.set_qmenu(True)

    def set_qmenu(self, on):
        on = bool(on) and bool(self.visible)
        if on == self.qmenu_open and (not on or self.qmenu.get_visible()):
            return
        self.qmenu_open = on
        if on:
            self.card_open = False
            self._qmenu_fill()
        else:
            self.qmenu_btns = []
        self._put(self.pill_place)
        self.top.queue_draw()
        self.GLib.timeout_add(60, self.apply_region)

    def _qmenu_fill(self):
        Gtk = self.Gtk
        q = self.qmenu
        child = q.get_first_child()
        while child is not None:
            nxt = child.get_next_sibling()
            q.remove(child)
            child = nxt
        self.qmenu_btns = []
        head = Gtk.Label(label="Session pill", xalign=0)
        head.add_css_class("qhead")
        q.append(head)
        active = self.agent is not None and self.agent.active
        paused = active and self.agent.paused is not None
        r = self._sess_cur()
        items = quick_menu_items(r, self.pill_place, self._is_remembering(), agent_active=active, paused=paused)
        z = getattr(self, "z", 1.0)
        for verb, text in items:
            b = Gtk.Button(label=text)
            if verb == "stop":
                b.add_css_class("stop")
            b.get_child().set_ellipsize(3)
            b.set_size_request(-1, round(44 * z))
            b.connect("clicked", lambda _b, v=verb: self._qmenu_act(v))
            q.append(b)
            self.qmenu_btns.append((verb, b))

    def _qmenu_act(self, verb):
        self.set_qmenu(False)
        if verb == "dock":
            hl = self._wl()[1]
            y = max(hl * 0.12, min(hl * 0.55 - 72, hl * 0.24))
            self._put(("dock", "right", round(y, 1)))
            self._persist_place()
            self.GLib.timeout_add(60, self.apply_region)
        elif verb == "undock":
            if self.pill_place and self.pill_place[0] == "dock":
                self.undock()
            else:
                self._put(None)
                self._persist_place()
                self.GLib.timeout_add(60, self.apply_region)
        elif verb == "hide":
            if self.sess_id:
                self._sess_emit(self.sess_id, "hide")
                self.sess_folded.add(self.sess_id)
                self._sess_render()
        elif verb == "remember":
            nxt = not self._is_remembering()
            self.pill_remember_local = nxt
            if self.agent is not None:
                ev = {"ev": "run", "action": "pill-settings", "pillRemember": nxt,
                      "pillPlace": list(self.pill_place) if (nxt and self.pill_place) else None}
                threading.Thread(target=self.agent.emit, args=(ev,), daemon=True).start()
        else:
            self._card_verb(verb)

    def _drag_begin(self, g, x, y):
        log("pill: drag begin")
        self.long_pressed = False
        ok, b = self.pill.compute_bounds(self.win)
        if not ok:
            self.drag = None
            return
        self.drag_t0, self.drag_place, self.drag_btn = time.monotonic(), self.pill_place, self._on_button(x, y)
        self.drag = (b.get_x(), b.get_y(), b.get_width(), b.get_height(), False)
        if not (self.pill_place and self.pill_place[0] == "dock"):
            self.pill_w = b.get_width()         # its width as a pill, for the way back from the dock

    def _drag_update(self, g, dx, dy):
        if not self.drag:
            return
        bx, by, bw, bh, moved = self.drag
        if not moved and math.hypot(dx, dy) < 12:
            return
        if not moved:
            self.drag = (bx, by, bw, bh, True)
            if self.pill_place and self.pill_place[0] == "dock":
                return                          # a docked tab comes back on release
        if self.pill_place and self.pill_place[0] == "dock":
            return
        # several runs: a sideways swipe switches between them (on release) instead of moving the pill
        if len(self._sess_list()) > 1 and abs(dx) > abs(dy):
            return
        wl, hl = self._wl()
        x = max(0.0, min(wl - bw, bx + dx))
        y = max(30.0, min(hl - bh - 8, by + dy))
        self._put(("free", x, y))
        self.over = "left" if bx + dx < -bw * 0.3 else "right" if bx + dx + bw > wl + bw * 0.3 else None

    def _drag_end(self, g, dx, dy):
        d, self.drag = self.drag, None
        log("pill: drag end %.0f,%.0f moved=%s place=%s" % (dx, dy, bool(d and d[4]), (self.pill_place or ("default",))[0]))
        if self.long_pressed:
            self.long_pressed = False
            return
        if not d:
            return
        moved = d[4]
        if self.qmenu_open and not moved:
            if not getattr(self, "drag_btn", False):
                self.set_qmenu(False)
            return
        if self.result_mode and not moved:
            self.result_done()
            return
        if self.pill_place and self.pill_place[0] == "dock":
            if not moved or abs(dx) > 30:
                self.undock()
            return
        quick = time.monotonic() - getattr(self, "drag_t0", 0.0) < 0.32
        if not moved:
            # a tap on the pill's words opens the card (the buttons keep their own taps); on the card it folds it
            if not getattr(self, "drag_btn", False) and self.sess_id:
                self.card_by_owner = not self.card_open
                self.set_card(not self.card_open)
            return
        if len(self._sess_list()) > 1 and abs(dx) > abs(dy) and abs(dx) > 50:
            self.over = None
            self._sess_switch(1 if dx < 0 else -1)
            return
        if quick and abs(dy) > 40 and abs(dy) > abs(dx) and self.sess_id:
            # a flick: up opens the card, down folds it, or hides the run for now (the status bar dot stays)
            self.over = None
            self._put(self.drag_place)
            if dy < 0:
                self.card_by_owner = True
                self.set_card(True)
            elif self.card_open:
                self.set_card(False)
            else:
                self._sess_emit(self.sess_id, "hide")
                self.sess_folded.add(self.sess_id)
                self._sess_render()
            self.GLib.timeout_add(60, self.apply_region)
            return
        if moved and getattr(self, "over", None):
            # docked at the height the pill was dragged to (its centre), never off the top or bottom
            y = self.pill_place[2] if self.pill_place and self.pill_place[0] == "free" else d[1]
            # kept in the upper half: the on-screen keyboard reads the panel's touches itself, so a tab over its keys
            # could not be tapped (a tap there typed instead, 2026-11-17)
            hl = self._wl()[1]
            self._put(("dock", self.over, max(hl * 0.12, min(hl * 0.55 - 72, y + d[3] / 2 - 36))))
        self.over = None
        if moved:
            self._persist_place()
        self.GLib.timeout_add(60, self.apply_region)

    def undock(self, persist=True):
        side, y = self.pill_place[1], self.pill_place[2]
        wl, _hl = self._wl()
        pw = getattr(self, "pill_w", 0) or wl * 0.8
        self._put(("free", max(0.0, (wl - pw) / 2), y))
        if persist:
            self._persist_place()
        self.GLib.timeout_add(60, self.apply_region)

    def _put(self, place):
        """Lay the pill out for place (GTK thread)."""
        Gtk = self.Gtk
        self.pill_place = place
        docked = bool(place) and place[0] == "dock"
        self.pill_inner.set_visible(not docked and not self.card_open and not self.qmenu_open)
        self.tab.set_visible(docked)
        if docked:
            self.pill.add_css_class("docked")
        else:
            self.pill.remove_css_class("docked")
        self.qmenu.set_visible(bool(self.qmenu_open) and not docked)
        self.card.set_visible(bool(self.card_open) and not docked and not self.qmenu_open)
        if place is None:
            # full width with 10 px margins, 8 px above the home bar's 28 px gesture band (concept1.html, owner-approved
            # 2026-11-18): a swipe that starts on the pill moves the pill, never home or the assistant corner
            self.pill.set_halign(Gtk.Align.FILL)
            self.pill.set_valign(Gtk.Align.END)
            self.pill_top = False
            self.pill.set_margin_start(SIDE_M)
            self.pill.set_margin_end(SIDE_M)
            self.pill.set_margin_top(46)
            self.pill.set_margin_bottom(self._kb_bottom(self._wl()[1]))
        elif docked:
            self.pill.set_halign(Gtk.Align.START if place[1] == "left" else Gtk.Align.END)
            self.pill.set_valign(Gtk.Align.START)
            self.pill.set_margin_start(0)
            self.pill.set_margin_end(0)
            self.pill.set_margin_top(int(place[2]))
            self.pill.set_margin_bottom(0)
        else:
            # anywhere up or down, always full width; it follows the finger sideways only while dragged (toward the dock)
            self.pill.set_valign(Gtk.Align.START)
            if self.drag is not None:
                self.pill.set_halign(Gtk.Align.START)
                self.pill.set_margin_start(int(place[1]))
                self.pill.set_margin_end(0)
            else:
                self.pill.set_halign(Gtk.Align.FILL)
                self.pill.set_margin_start(SIDE_M)
                self.pill.set_margin_end(SIDE_M)
            y = place[2]
            if self.kb_top is not None:
                ok, b = self.pill.compute_bounds(self.win)
                bh = b.get_height() if ok and b.get_height() > 0 else 56
                y = max(30.0, min(y, self.kb_top - bh - 10))
            self.pill.set_margin_top(int(y))
            self.pill.set_margin_bottom(0)
        self.canvas.queue_draw()
        self.top.queue_draw()

    def result(self, text):
        """The run is over: the pill shows the agent's answer for a few seconds instead of a notification (owner,
        2026-11-17: "itd be better to just show them in our computer-use UI"). No glow, no pointer, no buttons; a tap
        closes it, and so does the next run."""
        text = " ".join(str(text or "").split())[:280]

        def go():
            if not self.visible and self.alpha == 0.0:
                return
            self.result_mode = True
            self.motion, self.target = None, None
            self.mode, self.think = "act", 0.0
            for b in (self.pause_b, self.resume_b, self.stop_b):
                b.set_visible(False)
            self.shimmer_on = False
            self.status_text = text
            self.status_l.remove_css_class("ghost")
            self.status_l.add_css_class("result")
            self.status_l.set_label(text)
            self.status_l.set_single_line_mode(False)
            self.status_l.set_wrap(True)
            self.status_l.set_lines(4)
            # wider than a step's one line: most answers fit in four lines
            self.status_l.set_size_request(int(W * self.k * 0.66), -1)
            if self.pill_place and self.pill_place[0] == "dock":
                self._put(None)
            self.canvas.queue_draw()
            self.top.queue_draw()
            self.GLib.timeout_add(80, self.apply_region)
            if self.result_src:
                self.GLib.source_remove(self.result_src)
            secs = max(5.0, min(12.0, 3.0 + len(text) / 18.0))
            self.result_src = self.GLib.timeout_add(int(secs * 1000), lambda: (self.result_done(), False)[1])
        self.idle(go)

    def _result_reset(self):
        self.result_mode = False
        if self.result_src:
            try:
                self.GLib.source_remove(self.result_src)
            except Exception:
                pass
            self.result_src = None
        self.status_l.remove_css_class("result")
        self.status_l.set_wrap(False)
        self.status_l.set_lines(-1)
        self.status_l.set_single_line_mode(True)
        self.status_l.set_size_request(pill_text_width(W * self.k, getattr(self, "z", 1.0)), -1)
        self.stop_b.set_visible(True)

    def result_done(self):
        """The answer card goes (its time is up, or the owner tapped it): the usual fade-out."""
        self.result_src = None
        if not self.result_mode or not self.visible:
            return
        # the card fades out as it is: resetting it first brought the Stop button and the run's one-line label back for
        # the fade (2026-11-18 recording: "Opening CNN now in th..." with Stop). The reset waits for the fade, or show().
        self.visible = False
        self.target_alpha = 0.0
        self._fast()
        self.apply_region()

        def later():
            if self.result_mode and not self.visible:
                self._result_reset()
            return False
        self.GLib.timeout_add(900, later)

    # -- the session pill (pill1 lane, 2026-11-18; port/research/agent-ui-2026-11-18/concept1.html) --
    # Every agent run shows here, not only screen runs: the run registry (shell/runs.mjs) sends its runs (op "session"),
    # most urgent first. With a screen run going, the pill is the computer-use pill as before plus the small line; with
    # none, the same black pill shows the run alone: no glow, no pointer, a dot in the state's colour (a check, a stop
    # square or "!" at the end), the place and time, the step, and the button for that state. A finished run shows for
    # 4 s (6 s with an action, 8 s failed, 3 s stopped) and folds. A tap or a flick up opens the card above it.
    FOLD_S = {"done": 4.0, "failed": 8.0, "stopped": 3.0}
    SMALL = {"needs": "waiting", "failed": "failed", "stopped": "stopped"}

    def session(self, runs):
        runs = [r for r in (runs or []) if isinstance(r, dict) and r.get("id")]
        self.idle(lambda: self._sess_set(runs))

    def _sess_set(self, runs):
        self.sess_runs = runs
        ids = {r["id"] for r in runs}
        self.sess_folded &= ids | {self.sess_id}
        self._sess_render()

    def _sess_list(self):
        return [r for r in self.sess_runs if r["id"] not in self.sess_folded]

    def _sess_cur(self):
        lst = self._sess_list()
        if not lst:
            return None
        pid, until = self.sess_pick
        if pid and time.monotonic() < until:
            for r in lst:
                if r["id"] == pid:
                    return r
        for r in lst:
            if r["id"] == self.sess_id and r.get("state") in ("done", "failed", "stopped"):
                return r            # its result time runs out before the next run takes the pill
        return lst[0]

    def _sess_switch(self, d):
        lst = self._sess_list()
        if len(lst) < 2:
            return
        ids = [r["id"] for r in lst]
        i = ids.index(self.sess_id) if self.sess_id in ids else 0
        nid = ids[(i + d) % len(ids)]
        self.sess_pick = (nid, time.monotonic() + 600)
        self._sess_render()

    def _sess_emit(self, rid, action, **kw):
        if self.agent is not None and rid:
            ev = {"ev": "run", "id": rid, "action": action}
            ev.update(kw)
            threading.Thread(target=self.agent.emit, args=(ev,), daemon=True).start()

    def _sess_button(self, verb):
        rid = self.sess_id
        if not rid or not verb:
            return
        log("pill: %s on %s" % (verb, rid))
        if verb in ("undo", "open", "chat", "more", "retry"):
            self.sess_folded.add(rid)
            self.set_card(False)
        if verb == "reply":
            self.set_card(False)
        self._sess_emit(rid, verb)
        self._sess_render()

    def _stop_tap(self):
        if self.agent is not None and self.agent.active:
            threading.Thread(target=self.agent.stop, args=("owner",), daemon=True).start()
        elif self.sess_id:
            self._sess_emit(self.sess_id, "stop")
            self._set_label("Stopping")

    def _resume_tap(self):
        if self.agent is not None:
            self.agent.resume()

    def _sess_small(self, r):
        st = r.get("state")
        place = str(r.get("place") or "")
        if st == "needs":
            tail = "waiting"
        elif st in ("failed", "stopped"):
            tail = st
        else:
            t0 = (r.get("started") or 0) / 1000.0
            t1 = (r.get("ended") or 0) / 1000.0 if st == "done" else time.time()
            el = max(0, int(t1 - t0)) if t0 else 0
            tail = ("%d s" % el if el < 60 else "%d:%02d" % (el // 60, el % 60)) if st == "done" else "%d:%02d" % (el // 60, el % 60)
            if st == "paused":
                tail = "paused " + tail
        n = len(self._sess_list())
        more = "  +%d" % (n - 1) if n > 1 else ""
        return (place + " · " if place else "") + tail + more

    def _sess_render(self):
        if not hasattr(self, "pill"):
            return
        r = self._sess_cur()
        active = self.agent is not None and self.agent.active
        if r is None:
            self.sess_id = None
            self.sess_state = None
            if self.qmenu_open:
                self.set_qmenu(False)
            if self.card_open:
                self.set_card(False)
            if self.small_l.get_visible() and active:
                self.small_l.set_visible(False)
            if self.session_only and self.visible:
                self._sess_hide()
            self._sess_ticker(False)
            return
        new = r["id"] not in self.sess_seen
        if new:
            self.sess_seen.add(r["id"])
            if len(self.sess_seen) > 200:
                self.sess_seen = set(list(self.sess_seen)[-100:])
        changed_run = r["id"] != self.sess_id
        self.sess_id = r["id"]
        st = r.get("state")
        # a tucked pill pops out when the run needs the owner's answer (#39 P1)
        if st == "needs" and self.pill_place and self.pill_place[0] == "dock":
            self.undock(persist=False)
        self.small_l.set_label(self._sess_small(r))
        self.small_l.set_visible(True)
        if active:
            # the computer-use pill: its words, Pause and Stop stay the agent's; the run adds its place and its question
            self.sess_state = None
            needs = st == "needs"
            self.act_b.set_visible(needs)
            if needs:
                self.act_verb = "reply"
                self.act_b.set_label("Reply")
                self.act_b.add_css_class("warm")
            self._sess_ticker(True)
            self._sess_card_auto(r)
            if self.card_open:
                self._card_fill(r)
            self.GLib.timeout_add(60, self.apply_region)
            return
        # session only: the same pill with no screen run under it
        if not self.session_only or not self.visible:
            self._sess_show(new or not self.visible)
        if changed_run:
            self._label_deb_reset()
        self.sess_state = st
        label = str(r.get("label") or "")
        if st in ("thinking", "listening") and label in ("", "Thinking", "Starting"):
            label = "Thinking"
        self._schedule_label(label, st, shimmer=st in ("thinking", "listening"))
        self._sess_buttons(r)
        if self.card_open or changed_run:
            if changed_run and self.card_open and not self._sess_card_auto(r):
                self._card_fill(r)
            elif self.card_open:
                self._card_fill(r)
        self._sess_card_auto(r)
        self._sess_fold_arm(r)
        self._sess_ticker(st not in ("done", "failed", "stopped"))
        self.top.queue_draw()
        self._ambient()
        self.GLib.timeout_add(60, self.apply_region)

    def _sess_buttons(self, r):
        st = r.get("state")
        acts = (r.get("result") or {}).get("actions") or []
        working = st in ("thinking", "acting", "listening")
        self.pause_b.set_visible(False)              # Pause is for screen runs only (the agent's own pill)
        self.resume_b.set_visible(False)
        self.stop_b.set_visible(working or st == "paused")
        self.act_b.remove_css_class("warm")
        verb, text = "", ""
        if st == "needs":
            verb, text = "reply", "Reply"
            self.act_b.add_css_class("warm")
        elif st == "done":
            for v, t in (("undo", "Undo"), ("open", "Open")):
                if v in acts:
                    verb, text = v, t
                    break
        elif st == "failed" and "retry" in acts:
            verb, text = "retry", "Retry"
        self.act_verb = verb
        self.act_b.set_label(text or "")
        self.act_b.set_visible(bool(verb))

    def _sess_show(self, at_bottom):
        """The pill comes up for a run with no screen run (GTK thread)."""
        self.k = 1 / (scale() or 2.4) if self.agent is None or not self.agent.active else self.k
        if self.result_mode:
            self._result_reset()
        self.session_only = True
        self.pill_remember_local = None
        if at_bottom or self.pill_place is None:
            self.card_open = False
            self.qmenu_open = False
            wl, hl = self._wl()
            self._put(initial_pill_place(active_window(), _settings(), hl, wl))
        self.size_pill(pill_zoom(1 / self.k))
        self.set_colours()
        self.visible = True
        self.target_alpha = 1.0
        self.win.set_visible(True)
        self._fast()
        if self.sess_tick_src is None:
            self._sess_ticker(True)

    def _sess_hide(self):
        self.set_qmenu(False)
        self.set_card(False)
        self._label_deb_reset()
        self.visible = False
        self.target_alpha = 0.0
        self._fast()
        self.apply_region()

        def later():
            if not self.visible:
                self.session_only = False
                self.sess_state = None
            return False
        self.GLib.timeout_add(900, later)

    def session_handoff(self):
        """The screen run ended while the registry still lists the request (any thread): the pill stays up as a session
        pill (no glow, no pointer) and the registry's done, stopped or failed state takes it over. True when it did."""
        if not self._sess_list():
            return False

        def go():
            self.session_only = True
            self.motion, self.target, self.typed = None, None, None
            self.cur = None
            self.canvas.queue_draw()
            self._sess_render()
        self.idle(go)
        return True

    def _sess_ticker(self, on):
        if on and self.sess_tick_src is None:
            self.sess_tick_src = self.GLib.timeout_add(1000, self._sess_tick)
        elif not on and self.sess_tick_src is not None:
            self.GLib.source_remove(self.sess_tick_src)
            self.sess_tick_src = None

    def _sess_tick(self):
        r = self._sess_cur()
        if r is None or not self.visible:
            self.sess_tick_src = None
            return False
        self.small_l.set_label(self._sess_small(r))
        if self.card_open and hasattr(self, "card_meta"):
            self.card_meta.set_label(self._sess_small(r))
        return True

    def _sess_fold_arm(self, r):
        st = r.get("state")
        if self.sess_fold_src is not None:
            self.GLib.source_remove(self.sess_fold_src)
            self.sess_fold_src = None
        if st not in self.FOLD_S:
            return
        secs = self.FOLD_S[st]
        if st == "done" and self.act_b.get_visible():
            secs = 6.0
        if self.card_open:
            if not getattr(self, "card_by_owner", False):
                # the card opened by itself (a question) and the run has ended: it goes back to the pill, which folds
                self.set_card(False)
                return
            secs = 15.0                     # the owner opened it to read: longer, but it never lingers
        rid = r["id"]

        def fold():
            self.sess_fold_src = None
            if self.sess_id != rid:
                return False
            if self.card_open:
                self.card_open = False
                self.pill_inner.set_visible(True)
                self._put(self.pill_place)
            self.sess_folded.add(rid)
            self._sess_emit(rid, "fold")
            self._sess_render()
            return False
        self.sess_fold_src = self.GLib.timeout_add(int(secs * 1000), fold)

    def _sess_card_auto(self, r):
        """Needs you opens the card once by itself (with a soft haptic, from the server)."""
        if r.get("state") == "needs" and r["id"] not in self.sess_auto_card and ((r.get("ask") or {}).get("choices")):
            self.sess_auto_card.add(r["id"])
            self.card_by_owner = False
            self.set_card(True)
            return True
        return False

    def set_card(self, on):
        """Open or fold the card: the same black shape grown upward over the pill (GTK thread)."""
        on = bool(on) and bool(self.sess_id)
        if on == self.card_open and (not on or self.card.get_visible()):
            if on:
                r = self._sess_cur()
                if r:
                    self._card_fill(r)
            return
        self.card_open = on
        if on:
            self.qmenu_open = False
        r = self._sess_cur()
        if on and r:
            self._card_fill(r)
        self.pill_inner.set_visible(not on and not self.qmenu_open and not (self.pill_place and self.pill_place[0] == "dock"))
        self._put(self.pill_place)
        if not on and r:
            self._sess_fold_arm(r)
        self.top.queue_draw()
        self.GLib.timeout_add(60, self.apply_region)

    def _card_fill(self, r):
        Gtk = self.Gtk
        c = self.card
        child = c.get_first_child()
        while child is not None:
            nxt = child.get_next_sibling()
            c.remove(child)
            child = nxt
        self.card_btns = []
        z = getattr(self, "z", 1.0)
        width = int(W * self.k - 2 * SIDE_M - 34)

        def label(text, cls, lines=1, sel=False):
            lb = Gtk.Label(label=text, xalign=0)
            lb.add_css_class(cls)
            lb.set_wrap(lines > 1)
            if lines > 1:
                lb.set_wrap_mode(2)       # Pango WORD_CHAR
                lb.set_lines(lines)
                # no fixed width: the card takes the screen's width less the margins, and a label never asks for more
                # (a fixed request plus long words made the card wider than a 320 px screen, 2026-11-18)
                lb.set_width_chars(8)
                lb.set_max_width_chars(28)
                lb.set_hexpand(True)
            lb.set_ellipsize(3)
            c.append(lb)
            return lb
        st = r.get("state")
        h = Gtk.Box()
        h.add_css_class("handle")
        h.set_halign(Gtk.Align.CENTER)
        c.append(h)
        prompt = " ".join(str(r.get("prompt") or "").split())
        ask = r.get("ask") or {}
        res = r.get("result") or {}
        if st == "needs":
            title = "Needs you"
        elif st in ("done", "failed", "stopped"):
            title = str(r.get("label") or st.capitalize())
        else:
            title = prompt[:60] or str(r.get("label") or "Working")
        label(title, "ctitle", 2)
        self.card_meta = label(self._sess_small(r) + ("  ·  swipe sideways" if len(self._sess_list()) > 1 else ""), "cmeta")
        if prompt and st not in ("needs",) and title != prompt[:60]:
            label("“%s”" % prompt[:140], "words", 2)
        elif prompt and st not in ("needs", "done", "failed", "stopped") and len(prompt) > 60:
            label("“%s”" % prompt[:140], "words", 2)
        if st == "needs":
            label(str(ask.get("q") or r.get("label") or "It has a question for you."), "q", 4)
            choices = [str(x)[:28] for x in (ask.get("choices") or [])][:4]
            if choices:
                row = Gtk.FlowBox()
                row.set_selection_mode(Gtk.SelectionMode.NONE)
                row.set_max_children_per_line(2)
                row.set_min_children_per_line(1)
                row.set_homogeneous(True)
                row.set_column_spacing(8)
                row.set_row_spacing(8)
                for ch in choices:
                    b = Gtk.Button(label=ch)
                    b.add_css_class("choice")
                    b.get_child().set_ellipsize(3)
                    b.connect("clicked", lambda _b, t=ch: (self._sess_emit(self.sess_id, "reply", text=t), self.set_card(False)))
                    row.append(b)
                    self.card_btns.append(("choice", b))
                c.append(row)
        elif st in ("done", "failed"):
            text = str(res.get("text") or "").strip()
            if text and text != r.get("label"):
                label(text, "res", 8)
        else:
            steps = [str(x) for x in (r.get("steps") or [])][-3:]
            for s_ in steps:
                label("✓  " + s_, "cstep")
            if st in ("thinking", "acting", "listening", "paused") and (not steps or steps[-1] != str(r.get("label") or "")):
                label(str(r.get("label") or ""), "cstep now")
        # the buttons wrap to a second row rather than overflow (three at text 1.3 on a 320 px screen did not fit)
        btns = Gtk.FlowBox()
        btns.set_selection_mode(Gtk.SelectionMode.NONE)
        btns.set_homogeneous(True)
        btns.set_min_children_per_line(1)
        btns.set_max_children_per_line(3)
        btns.set_column_spacing(8)
        btns.set_row_spacing(8)
        btns.set_margin_top(4)
        btns.set_margin_bottom(8)
        acts = res.get("actions") or []

        def btn(text, verb, cls=None):
            b = Gtk.Button(label=text)
            if cls:
                b.add_css_class(cls)
            b.get_child().set_ellipsize(3)
            b.set_size_request(-1, round(44 * z))
            b.connect("clicked", lambda *_: self._card_verb(verb))
            btns.append(b)
            self.card_btns.append((verb, b))
        screen = bool(r.get("screen")) and self.agent is not None and self.agent.active
        if st in ("thinking", "acting", "listening"):
            if screen:
                btn("Pause", "pause")
            if r.get("source") in ("agents", "automation") or (r.get("result") or {}).get("thread"):
                btn("Chat", "chat")
            btn("Stop", "stop", "stop")
        elif st == "paused":
            btn("Resume", "resume")
            btn("Stop", "stop", "stop")
        elif st == "needs":
            btn("Reply", "reply")
            btn("Stop", "stop", "stop")
        elif st == "done":
            for v, t in (("undo", "Undo"), ("open", "Open"), ("chat", "Chat"), ("more", "Ask more")):
                if v in acts:
                    btn(t, v)
        elif st == "failed":
            if "retry" in acts:
                btn("Retry", "retry")
            if "chat" in acts:
                btn("Chat", "chat")
        if btns.get_first_child() is not None:
            c.append(btns)
        else:
            btns.set_margin_bottom(0)

    def _card_verb(self, verb):
        if verb == "stop":
            self._stop_tap()
            self.set_card(False)
        elif verb == "pause":
            if self.agent is not None and self.agent.active:
                threading.Thread(target=self.agent.pause, args=("The owner pressed Pause",), daemon=True).start()
        elif verb == "resume":
            self._resume_tap()
        else:
            self._sess_button(verb)

    def size_pill(self, z):
        """The pill's sizes at zoom z (pill_zoom): its CSS sizes and the fixed widths, in the per-run provider."""
        self.z = z
        f = lambda v: "%.1fpx" % (v * z)
        self.accent_css.load_from_string(
            ".pillwrap { border-radius: %s; } .pill { border-radius: %s; padding: %s %s %s %s; }"
            " .pill label.status { font-size: %s; } .pill label.small { font-size: %.1fpx; }"
            " .pill button { min-height: %s; min-width: %s; border-radius: %s; font-size: %s; }"
            " .pill button.stop { padding: 0 %s; }"
            " .pill .pbar { min-width: %s; min-height: %s; }"
            " .pill .play { margin-left: %s; border-width: %s 0 %s %s; }"
            % (f(29), f(28), f(5), f(5), f(5), f(16), f(15), 12 * z, f(44), f(44), f(22), f(15), f(14), f(4), f(15),
               f(4), f(8), f(8), f(13)))
        self.orb.set_size_request(round(12 * z), round(16 * z))
        for b, w in ((self.pause_b, 44), (self.resume_b, 44), (self.stop_b, 76)):
            b.set_size_request(round(w * z), round(44 * z))
        # the pill spans the width now (10 px margins): the step takes what is left and ellipsizes
        self.status_l.set_size_request(60, -1)
        self.status_l.set_hexpand(True)

    def set_colours(self):
        """The run's colour: the theme's accent (board #122), calmed down (palette())."""
        self.accent = theme_accent()
        self.pal = palette(self.accent)
        self.text_dark = False

    def show(self, title):
        def go():
            self.k = 1 / (self.agent.scale or 2.4)
            if self.result_mode:
                self._result_reset()
            # a place the owner chose holds for the run; a new run starts where the pill always starts (a session pill
            # already up for this request keeps its place)
            was_session = self.session_only and self.visible
            self.session_only = False
            self.sess_state = None
            self.pill_remember_local = None
            self._label_deb_reset()
            if not was_session:
                self.qmenu_open = False
                wl, hl = self._wl()
                self._put(initial_pill_place(active_window(), _settings(), hl, wl))
            self.size_pill(pill_zoom(self.agent.scale))
            self.name = phone_name()
            self.title_l.set_label(self.name)
            self.set_colours()
            self.ensure_fx(W * self.k, H * self.k)
            logo = os.path.join(PHONE_DIR, "theme", "agents", provider_of(title) + ".svg")
            if os.path.exists(logo):
                self.logo_i.set_from_file(logo)
                self.logo_i.set_visible(True)
            else:
                self.logo_i.set_visible(False)
            self.tilt, self.vel = 0.0, (0.0, 0.0, 0.0)
            self.target, self.typed = None, None
            self.mode, self.think = "think", 1.0
            self._set_label("Starting")
            self.steps, self.cur_step = [], ""
            self.run_t0 = time.monotonic()
            self._show_steps()
            # the new run's count and time at once: _meta_tick draws nothing until visible, and the pill showed the
            # last run's "Step 10 . 0:26" for a second (2026-11-08 demo take)
            self.meta_l.set_label("0:00")
            if self.meta_src is None:
                self.meta_src = self.GLib.timeout_add(1000, self._meta_tick)
            self.pill.remove_css_class("paused")
            self.resume_b.set_visible(False)
            self.pause_b.set_visible(True)
            self.stop_b.set_visible(True)
            self.act_b.set_visible(False)
            self.visible = True
            self.target_alpha = 1.0
            self.win.set_visible(True)
            self._fast()
            self.GLib.timeout_add(80, self.apply_region)
            self._sess_render()             # the run's place and time on the small line
        self.idle(go)

    def hide(self):
        def go():
            self.visible = False
            self.target_alpha = 0.0
            self._fast()                 # the fade-out runs on the frame clock
            self.apply_region()
        self.idle(go)

    TRANSIENT = ("", "Starting", "Working", "Resuming")
    # Steps where the model is deciding or the screen is being read: the glow breathes, light runs round the edge, the
    # cursor stirs and the pill's words shimmer. Any other step is an action: a steady flow and a pulse on each touch.
    THINKING = ("Starting", "Working", "Resuming", "Thinking", "Checking the screen", "Confirmed")

    def set_status(self, text, state=None):
        text = (text or "").strip()

        def go():
            if text != self.cur_step:
                # the timeline keeps what was done ("Tapped 7"), not what was under way ("Tapping 7", "Checking the
                # screen"), and never the same line twice (11-07 demo: "Tapped Multiply" showed twice)
                done = self.cur_step and self.cur_step not in self.TRANSIENT and not self.cur_step.split(" ", 1)[0].endswith("ing")
                if done and (not self.steps or self.steps[-1] != self.cur_step):
                    self.steps = (self.steps + [self.cur_step])[-3:]
                self.cur_step = text
                self._show_steps()
            self.mode = "think" if (text in self.THINKING or state in ("looking", "waiting")) else "act"
            st = "paused" if text == "Paused" else ("stopped" if text == "Stopped" else (state or "acting"))
            self._schedule_label(text, st, shimmer=text in self.THINKING)
            self.GLib.timeout_add(60, self.apply_region)     # the pill may have changed width
            self._ambient()
        self.idle(go)

    def _label_deb_reset(self):
        self.label_deb.reset()
        self.label_slide = None
        if self.label_deb_src is not None:
            try:
                self.GLib.source_remove(self.label_deb_src)
            except Exception:
                pass
            self.label_deb_src = None

    def _schedule_label(self, text, state, shimmer=False):
        """Debounce fast <400 ms step-label churn while letting first/needs/paused/terminal labels land at once."""
        now_ms = time.monotonic() * 1000.0
        self.label_deb_shimmer = bool(shimmer)
        shown, wait_ms = self.label_deb.push(text, state, now_ms)
        if shown is not None:
            if self.label_deb_src is not None:
                try:
                    self.GLib.source_remove(self.label_deb_src)
                except Exception:
                    pass
                self.label_deb_src = None
            self._apply_label(shown, self.label_deb_shimmer)
        elif wait_ms > 0 and self.label_deb_src is None:
            self.label_deb_src = self.GLib.timeout_add(wait_ms, self._flush_label)

    def _flush_label(self):
        self.label_deb_src = None
        shown, wait_ms = self.label_deb.flush(time.monotonic() * 1000.0)
        if shown is not None:
            self._apply_label(shown, self.label_deb_shimmer)
        elif wait_ms > 0:
            self.label_deb_src = self.GLib.timeout_add(wait_ms, self._flush_label)
        return False

    def _apply_label(self, text, shimmer):
        old = self.status_text
        self.status_text = text
        self.shimmer_on = bool(shimmer)
        self.status_l.set_label(text)
        if old and text and old != text and not self.result_mode and not reduce_motion_enabled(_settings()):
            self.label_slide = (time.monotonic(), old, text)
            self.status_l.add_css_class("ghost")
            self._fast()
        else:
            self.label_slide = None
            if self.shimmer_on:
                self.status_l.add_css_class("ghost")
            else:
                self.status_l.remove_css_class("ghost")
        self.top.queue_draw()

    def _set_label(self, text):
        """Immediate label update (Start, Paused, Resuming, Stopped)."""
        self._label_deb_reset()
        self.label_deb.push(text, "stopped", time.monotonic() * 1000.0)
        self._apply_label(text, text in self.THINKING)

    def _show_steps(self):
        for i, sl in enumerate(self.step_ls):
            t = self.steps[i] if i < len(self.steps) else ""
            sl.set_label("✓  " + t if t else "")
            sl.set_visible(bool(t))

    def _meta_tick(self):
        """The pill's step count and elapsed time, once a second while it shows (idle: no timer)."""
        if not self.visible:
            self.meta_src = None
            return False
        el = int(time.monotonic() - self.run_t0)
        n = getattr(self.agent, "actions", 0) if self.agent else 0
        self.meta_l.set_label(("Step %d  ·  " % n if n else "") + "%d:%02d" % (el // 60, el % 60))
        return True

    def set_paused(self, on):
        def go():
            if on:
                self.pill.add_css_class("paused")
                self._set_label("Paused")
            else:
                self.pill.remove_css_class("paused")
                self._set_label("Resuming")
            self.resume_b.set_visible(on)
            self.pause_b.set_visible(not on)
            self.GLib.timeout_add(60, self.apply_region)
            self.top.queue_draw()
            self.canvas.queue_draw()                  # one frame of the still, dimmed glow; then nothing moves
            self._ambient()
        self.idle(go)

    def veil(self, on):
        """Hide the pill and the drawing for the agent's own screenshot (screen_look), so the model sees what is under
        them (2026-11-09: the pill hid a game's paddle). Back on its own after 3 s if the server never says so."""
        self.veiled = bool(on)
        def go():
            self.pill.set_opacity(0.0 if self.veiled else 1.0)
            self.canvas.queue_draw()
            self.top.queue_draw()
            if self.veiled:
                self.GLib.timeout_add(3000, lambda: (self.veil(False) if self.veiled else None, False)[1])
            else:
                self._ambient()
        self.idle(go)

    def set_hidden_for_lock(self, on):
        if on != self.lock_hidden:
            self.lock_hidden = on
            self.idle(self.apply_region)
            self.idle(self.canvas.queue_draw)        # hide or bring back the drawing too
            self.idle(self._ambient)

    def flash_stop(self):
        self.idle(lambda: self._set_label("Stopped"))

    def glide(self, a, b, ms):
        now = time.monotonic()
        self.motion = (a, b, now, ms / 1000)
        # the lock-on: brackets close in on where the touch will land while the cursor travels there
        self.target = (now, b[0], b[1], ms / 1000, None)
        self._kick()

    def place(self, x, y):
        self.motion = None
        self.cur = (x, y)

    def key_pulse(self, x, y):
        self.ripples.append((time.monotonic(), x, y, "key", 0.0))
        self._kick()

    def finger(self, x, y, down):
        self.motion = None
        self.cur = (x, y)
        if self.cur_path is not None:
            self.cur_path.append((time.monotonic(), x, y))
        self._kick()

    def press(self, x, y, long=False, ms=0):
        now = time.monotonic()
        self.press_target = 1.0
        self.pulse_t0 = now
        if self.target and math.hypot(self.target[1] - x, self.target[2] - y) < 4:
            self.target = self.target[:4] + (now,)
        # a long press draws its hold as a ring that fills over ms
        self.ripples.append((now, x, y, long, (ms / 1000.0) if long else 0.0))
        self._kick()

    def release(self, x, y):
        self.press_target = 0.0
        self._kick()

    def path_begin(self, p):
        now = time.monotonic()
        self.press_target = 1.0
        self.pulse_t0 = now
        if self.target:
            self.target = self.target[:4] + (now,)
        self.cur_path = [(now, p[0], p[1])]
        self._kick()

    def path_end(self):
        self.press_target = 0.0
        if self.cur_path:
            self.paths.append([self.cur_path, time.monotonic()])
            self.arrows.append((time.monotonic(), self.cur_path[0][1:], self.cur_path[-1][1:]))
        self.cur_path = None
        self._kick()

    def edge_hint(self, side):
        self.edge_flash = (time.monotonic(), side)
        self._kick()

    def typing(self, text):
        now = time.monotonic()
        if text:
            self.typed = (now, text, None)
        elif self.typed and self.typed[2] is None:
            self.typed = (self.typed[0], self.typed[1], now)
        self.set_status(("Typing “%s”" % (text if len(text) < 28 else text[:26] + "…")) if text else "")
        self._kick()

    def look(self, x, y, w, h):
        self.lookbox = (time.monotonic(), x, y, w, h)
        self._kick()

    # -- the glow's textures --
    def ensure_fx(self, w, h):
        """Build the glow, dot and pointer textures for this size and accent once (FxCache, in a thread: about half a
        second of cairo the first time); until then paint() draws the plain outline glow."""
        key = (int(round(w)), int(round(h)), tuple(round(c, 3) for c in self.accent))
        if self.fx_key == key or self.fx_building == key:
            return
        self.fx_building = key
        pal = self.pal

        def work():
            try:
                t0 = time.monotonic()
                surfs = build_fx(key[0], key[1], pal, self.cairo)
                log("glow textures built in %.0f ms" % ((time.monotonic() - t0) * 1000))
            except Exception as ex:
                log("glow textures failed:", ex)
                surfs = None

            def done():
                if self.fx_building != key:
                    return
                self.fx_building = None
                if surfs is not None:
                    self.fx = FxCache(surfs, self.Gdk, self.GLib)
                    self.fx_key = key
                    self.canvas.queue_draw()
                    self._ambient()
            self.idle(done)
        threading.Thread(target=work, daemon=True).start()

    # -- the frame clock while something moves; a 30 Hz timer for the ambient glow; nothing at all with no run --
    # Motion (a glide, ripples, swipe paths, fades, the touch pulse) runs on the frame clock. Between motions the glow
    # still flows and breathes, but slowly, so a 30 Hz timer redraws it (the frame clock would run at the panel's
    # 120 Hz). The glow is cached textures (FxCache), so a frame is a few dozen texture nodes and no path rasterizing:
    # the old stroked glow cost about 20 ms of CPU a frame (tmp/media/ui101/renderers.sh, 2026-11-07). Paused, hidden
    # for the lock screen or veiled, nothing moves and nothing redraws; after the fade-out no timer and no frame
    # callback exist at all.

    def _busy(self, now):
        return bool(self.motion or self.ripples or self.paths or self.cur_path or self.arrows or abs(self.tilt) > 0.05
                    or self.lookbox or self.alpha != self.target_alpha or now - self.pulse_t0 < 0.7
                    or (self.target and (self.target[4] is None or now - self.target[4] < 0.35))
                    or abs(self.pressed - self.press_target) > 0.01 or (self.edge_flash and now - self.edge_flash[0] < 0.5)
                    or (self.label_slide is not None and now - self.label_slide[0] < LABEL_SLIDE_S))

    def ambient_on(self):
        """Only while the agent thinks does anything move at rest (the breathing, the stir, the shimmer); acting at rest,
        paused, hidden or veiled, nothing redraws."""
        if self.session_only:
            return bool(self.visible and not self.lock_hidden and not self.veiled and self.shimmer_on)
        return bool(self.visible and not self.lock_hidden and not self.veiled and self.agent is not None
                    and self.agent.paused is None and (self.mode == "think" or self.think > 0.02))

    def _ambient(self):
        if self.amb_src is None and self.ambient_on():
            # a session-only pill (no glow) only breathes its dot and shimmers its words: 10 frames a second is plenty
            self.amb_src = self.GLib.timeout_add(AMBIENT_MS * 2 if self.session_only else AMBIENT_MS, self._amb_tick)

    def _amb_tick(self):
        self.amb_src = None
        if not self.ambient_on():
            return False
        if self.tick_id is None:            # the frame clock draws while it runs
            if not self.session_only:
                self.canvas.queue_draw()
            self.top.queue_draw()
        self._ambient()                     # again, at the current mode's rate
        return False

    def _kick(self):
        """Something fast started (any thread): back on the frame clock now."""
        if self.tick_id is None and (self.visible or self.alpha > 0):
            self.GLib.idle_add(lambda: (self._fast(), False)[1], priority=self.GLib.PRIORITY_DEFAULT)

    def _fast(self):
        if self.tick_id is None and hasattr(self, "canvas"):
            self.tick_id = self.canvas.add_tick_callback(self.on_tick)

    def step_state(self, now):
        """Advance everything that moves to time now (the frame clock's tick; the offscreen renderer calls it too)."""
        self.alpha += (self.target_alpha - self.alpha) * 0.18
        if abs(self.alpha - self.target_alpha) < 0.01:
            self.alpha = self.target_alpha
        self.pressed += (self.press_target - self.pressed) * 0.35
        if self.motion:
            a, b, t0, dur = self.motion
            t = min(1.0, (now - t0) / dur) if dur else 1.0
            e = ease(t)
            # a slight arc, like a hand moving rather than a robot sliding
            mx, my = (a[0] + b[0]) / 2, (a[1] + b[1]) / 2
            nx, ny = -(b[1] - a[1]), (b[0] - a[0])
            ln = math.hypot(nx, ny) or 1
            bow = min(60.0, math.hypot(b[0] - a[0], b[1] - a[1]) * 0.08)
            cx, cy = mx + nx / ln * bow, my + ny / ln * bow
            x = (1 - e) ** 2 * a[0] + 2 * (1 - e) * e * cx + e * e * b[0]
            y = (1 - e) ** 2 * a[1] + 2 * (1 - e) * e * cy + e * e * b[1]
            self.cur = (x, y)
            if t >= 1.0:
                self.motion = None
        # the lean: the pointer tilts against its sideways speed while it glides (a hand, not a sliding sprite), and
        # rights itself at rest
        if self.cur is not None:
            t1, x1, _y1 = self.vel
            dt = now - t1
            if 0 < dt < 0.1:
                vx = (self.cur[0] - x1) * self.k / dt          # logical px a second
                want = max(-10.0, min(10.0, vx * 0.012))
            else:
                want = 0.0
            self.tilt += (want - self.tilt) * 0.22
            if abs(self.tilt) < 0.05:
                self.tilt = 0.0
            self.vel = (now, self.cur[0], self.cur[1])
        self.ripples = [r for r in self.ripples if now - r[0] < ripple_life(r)]
        self.paths = [p for p in self.paths if now - p[1] < TAIL_S]
        self.arrows = []
        if self.lookbox and now - self.lookbox[0] > 1.2:
            self.lookbox = None
        if self.target and self.target[4] is not None and now - self.target[4] > 0.35:
            self.target = None
        if self.label_slide is not None and now - self.label_slide[0] >= LABEL_SLIDE_S:
            self.label_slide = None
            if not self.shimmer_on:
                self.status_l.remove_css_class("ghost")

    def on_tick(self, widget, clock):
        now = time.monotonic()
        self.n_tick += 1
        self.step_state(now)
        if self.alpha == 0.0 and not self.visible:
            if self.win.get_visible():
                self.win.set_visible(False)
                el = max(0.001, now - self.run_t0)
                log("overlay: %d frames drawn, %d frame-clock ticks in %.0f s (%.1f a second)"
                    % (self.n_paint, self.n_tick, el, self.n_paint / el))
                self.n_paint = self.n_tick = 0
            self.cur = None
            self.tick_id = None             # faded out: no frame callback, so no frame clock, until the next show()
            return False
        # at most about 60 frames a second during motion: the panel's 120 Hz doubles the cost for little to see
        if now - self.last_draw >= 0.0155:
            self.last_draw = now
            widget.queue_draw()
            self.top.queue_draw()
        if not self._busy(now):
            # nothing fast moving: the frame clock rests; the ambient timer keeps the glow flowing at 30 Hz, and
            # _kick() brings the frame clock back for the next motion
            self.tick_id = None
            self._ambient()
            return False
        return True


SIDE_M = 10              # logical px: the pill's margin from each side (it spans the width)
BOTTOM_M = 36            # logical px: above the home bar's 28 px gesture band, with 8 to spare
AMBIENT_MS = 50          # while the agent thinks: the glow breathes, the pointer stirs, the words shimmer (20 frames a second)
FX_Q = 1.5               # glow texture px per logical px (the panel is 2.4 to 3 px per logical px; the GPU scales)
SOFT_D = 20.0            # logical px: how far the soft glow reaches in from the edge


def palette(accent):
    """The run's one colour and two tints of it (owner, 2026-11-17: "i dont want the computer use UI to be too
    rainbow-y or neon, make it look really professional kinda like claude computer use or codex computer use"): the
    theme's accent (board #122) calmed down to a soft, unsaturated tone, a pale tint of it and a deeper one. A grey accent
    gives a warm clay tone like Claude's. [base, pale, deep], each (r, g, b) 0..1."""
    import colorsys
    h, s, v = colorsys.rgb_to_hsv(*accent)
    if s < 0.12:
        h, s = 0.045, 0.5
    s = min(0.48, max(0.3, s * 0.7))
    return [colorsys.hsv_to_rgb(h, s, 0.96), colorsys.hsv_to_rgb(h, s * 0.35, 1.0), colorsys.hsv_to_rgb(h, min(0.6, s * 1.2), 0.8)]


def edge_points(w, h):
    """The screen's real outline in logical px for a w x h screen (#212: the 10T's corners are continuous squircles,
    from the stock corner masks in shell/ui/panel.json), clockwise from the top left corner's top end; a rounded
    rectangle of radius GLOW_R when the file is missing."""
    try:
        with open(PANEL) as f:
            P = json.load(f)
        PW, PH, c = P["width"], P["height"], P["corners"]
        kx, ky = w / PW, h / PH
        pts = [(PW - x, y) for x, y in c["tr"]] + [(PW - x, PH - y) for x, y in reversed(c["br"])]
        pts += [(x, PH - y) for x, y in c["bl"]] + [(x, y) for x, y in reversed(c["tl"])]
        return [(x * kx, y * ky) for x, y in pts]
    except (OSError, ValueError, KeyError, TypeError):
        pts = []
        for cx, cy, a0 in ((w - GLOW_R, GLOW_R, -90), (w - GLOW_R, h - GLOW_R, 0), (GLOW_R, h - GLOW_R, 90), (GLOW_R, GLOW_R, 180)):
            for i in range(9):
                a = math.radians(a0 + i * 90 / 8)
                pts.append((cx + GLOW_R * math.cos(a), cy + GLOW_R * math.sin(a)))
        return pts


def build_fx(w, h, pal, cairo):
    """The cached pictures behind the overlay, as cairo surfaces (FxCache turns them into textures on the GTK thread):
    - glow: the edge light in the run's colour, a thin bright line with a soft glow inside it, cut into four strips (top,
      bottom, left, right) so a frame only touches the bands along the edge; soft: the soft part alone, drawn over it
      for a moment on each touch. Made by stroking the outline, wide and faint to narrow and bright (a blur's stand-in).
    - pointer: a neutral arrow (white, a dark hairline, a soft shadow) at 4x, tip at PTR_TIP."""
    q = FX_Q
    pts = edge_points(w, h)
    corner = max((y for x, y in pts if x < w * 0.3 and y < h * 0.3), default=GLOW_R)
    T = int(math.ceil((corner + SOFT_D + 6) * q))
    S = int(math.ceil((SOFT_D + 6) * q))
    PW, PH = int(math.ceil(w * q)), int(math.ceil(h * q))
    strips = [(0, 0, PW, T), (0, PH - T, PW, T), (0, T, S, PH - 2 * T), (PW - S, T, S, PH - 2 * T)]

    def outline(cr):
        cr.move_to(pts[0][0] * q, pts[0][1] * q)
        for x, y in pts[1:]:
            cr.line_to(x * q, y * q)
        cr.close_path()

    def layer(strokes, rgb):
        s = cairo.ImageSurface(cairo.FORMAT_ARGB32, PW, PH)
        cr = cairo.Context(s)
        cr.set_line_join(cairo.LINE_JOIN_ROUND)
        outline(cr)
        for width, a in strokes:
            cr.set_line_width(width * 2 * q)
            cr.set_source_rgba(rgb[0], rgb[1], rgb[2], a)
            cr.stroke_preserve()
        return s

    def cut(full):
        out = []
        for x, y, sw, sh in strips:
            s = cairo.ImageSurface(cairo.FORMAT_ARGB32, sw, sh)
            cr = cairo.Context(s)
            cr.set_source_surface(full, -x, -y)
            cr.paint()
            out.append(s)
        return out

    # inward depth profiles (logical px from the edge, alpha), widest first: many faint strokes, fainter inside, so the
    # glow fades out with no visible step
    n = 22
    soft = layer([(SOFT_D * ((n - i) / n) ** 1.6, 0.012 + 0.07 * (i / n)) for i in range(n)], pal[0])
    glow = cairo.ImageSurface(cairo.FORMAT_ARGB32, PW, PH)
    cr = cairo.Context(glow)
    cr.set_source_surface(soft, 0, 0)
    cr.paint()
    cr.set_source_surface(layer([(4.0, 0.16), (2.2, 0.4), (1.2, 0.85)], pal[0]), 0, 0)
    cr.paint()
    cr.set_source_surface(layer([(0.5, 0.55)], pal[1]), 0, 0)
    cr.paint()
    # the pointer at 4x: a soft shadow (stacked offset fills stand in for a blur), white body, dark hairline
    z = 4
    P = cairo.ImageSurface(cairo.FORMAT_ARGB32, PTR_BOX[0] * z, PTR_BOX[1] * z)
    cr = cairo.Context(P)
    cr.scale(z, z)
    cr.translate(*PTR_TIP)

    def arrow():
        cr.move_to(*ARROW_PTS[0])
        for p in ARROW_PTS[1:]:
            cr.line_to(*p)
        cr.close_path()
    cr.set_line_join(cairo.LINE_JOIN_ROUND)
    for i in range(6):
        cr.save()
        cr.translate(0.4, 1.8)
        arrow()
        cr.set_line_width(1.0 + i * 1.2)
        cr.set_source_rgba(0, 0, 0, 0.06)
        cr.stroke_preserve()
        cr.fill()
        cr.restore()
    arrow()
    cr.set_source_rgb(1, 1, 1)
    cr.fill_preserve()
    cr.set_line_width(1.3)
    cr.set_source_rgba(0.08, 0.08, 0.09, 0.95)
    cr.stroke()
    return {"strips": [(x / q, y / q, sw / q, sh / q) for x, y, sw, sh in strips], "glow": cut(glow), "soft": cut(soft),
            "pointer": P}


# The pointer (2026-11-08, desktop agent style): a crisp arrow, its tip on the touch point. Logical px, tip at (0, 0);
# its picture (build_fx) is PTR_BOX logical px with the tip at PTR_TIP.
ARROW_PTS = tuple((x * 1.15, y * 1.15) for x, y in ((0, 0), (0, 22.6), (5.6, 17.6), (9.5, 26.2), (13.4, 24.6), (9.6, 16.2), (16.9, 16.2)))
PTR_TIP = (9, 8)
PTR_BOX = (40, 52)
GLOW_R = 44.0
PANEL = os.path.join(os.path.dirname(os.path.abspath(__file__)), "ui", "panel.json")


class FxCache:
    """build_fx's surfaces as textures (made on the GTK thread)."""

    def __init__(self, s, Gdk, GLib):
        def tex(surf):
            surf.flush()
            data = GLib.Bytes.new(bytes(surf.get_data()))
            fmt = Gdk.MemoryFormat.B8G8R8A8_PREMULTIPLIED if sys.byteorder == "little" else Gdk.MemoryFormat.A8R8G8B8_PREMULTIPLIED
            return Gdk.MemoryTexture.new(surf.get_width(), surf.get_height(), fmt, data, surf.get_stride())
        self.strips = s["strips"]
        self.glow = [tex(x) for x in s["glow"]]
        self.soft = [tex(x) for x in s["soft"]]
        self.pointer = tex(s["pointer"])


try:
    import gi
    gi.require_version("Gtk", "4.0")
    gi.require_version("Graphene", "1.0")
    gi.require_version("Gdk", "4.0")
    from gi.repository import Graphene as _G, Gtk as _Gtk, Gdk as _Gdk
    gi.require_version("Gsk", "4.0")
    from gi.repository import Gsk as _Gsk, Pango as _Pango, GLib as _GLib

    class Canvas(_Gtk.Widget):
        def __init__(self, ov):
            super().__init__()
            self.ov = ov
            self.set_can_target(False)

        def do_snapshot(self, snap):
            ov = self.ov
            if ov.alpha <= 0.0 or ov.lock_hidden or ov.veiled or ov.result_mode or ov.session_only:
                return
            paint(self, snap, ov, self.get_width(), self.get_height(), time.monotonic())

    class Top(_Gtk.Widget):
        """The layer over the pill: its orb and, while thinking, its shimmering words."""

        def __init__(self, ov):
            super().__init__()
            self.ov = ov
            self.set_can_target(False)

        def do_snapshot(self, snap):
            ov = self.ov
            if ov.alpha <= 0.0 or ov.lock_hidden or ov.veiled:
                return
            paint_top(self, snap, ov, time.monotonic())

    def paint_top(widget, snap, ov, now):
        """Over the pill: the status dot (the run's colour, breathing while the agent thinks, amber while paused) and,
        while thinking, the words with a band of light running through them."""
        paused = ov.agent is not None and ov.agent.paused is not None
        fading = ov.alpha < 0.999
        if fading:
            snap.push_opacity(ov.alpha)
        ok, b = (ov.tab_dot if ov.tab.get_visible() else ov.orb).compute_bounds(widget)
        if (ov.card_open or getattr(ov, "qmenu_open", False)) and not ov.tab.get_visible():
            ok = False                      # the card or quick menu covers the pill's row: no dot (its bounds are stale)
        sst = getattr(ov, "sess_state", None) if ov.session_only else None
        if ok and b.get_width() > 1 and sst is not None:
            # the session pill's state: the shape changes with the colour (a check, a square, "!"), never colour alone
            x, y, w, h = b.get_x(), b.get_y(), b.get_width(), b.get_height()
            cx, cy = x + w / 2, y + h / 2
            z = getattr(ov, "z", 1.0)
            r = 4.5 * z
            if sst == "done":
                _disc(snap, cx, cy, 7.0 * z, _Gdk.RGBA(red=0.24, green=0.75, blue=0.42, alpha=1.0))
                seg = _path([(cx - 3.2 * z, cy + 0.2 * z), (cx - 0.9 * z, cy + 2.6 * z), (cx + 3.4 * z, cy - 2.4 * z)], close=False)
                snap.append_stroke(seg, _stroke(1.8 * z), _Gdk.RGBA(red=1, green=1, blue=1, alpha=1.0))
            elif sst == "stopped":
                snap.append_color(_Gdk.RGBA(red=0.62, green=0.62, blue=0.65, alpha=1.0), _rect(cx - r, cy - r, 2 * r, 2 * r))
            elif sst in ("failed", "needs"):
                col = _Gdk.RGBA(red=0.9, green=0.28, blue=0.3, alpha=1.0) if sst == "failed" else _Gdk.RGBA(red=0.96, green=0.64, blue=0.23, alpha=1.0)
                _disc(snap, cx, cy, 7.0 * z, col)
                snap.append_color(_Gdk.RGBA(red=0.08, green=0.06, blue=0.04, alpha=1.0), _rect(cx - 0.9 * z, cy - 4.0 * z, 1.8 * z, 5.0 * z))
                snap.append_color(_Gdk.RGBA(red=0.08, green=0.06, blue=0.04, alpha=1.0), _rect(cx - 0.9 * z, cy + 2.2 * z, 1.8 * z, 1.8 * z))
            elif sst == "paused":
                _disc(snap, cx, cy, r, _Gdk.RGBA(red=0.62, green=0.62, blue=0.65, alpha=1.0))
            else:
                th = 1.0 if sst in ("thinking", "listening") else 0.0
                br = 0.5 - 0.5 * math.cos(now * 2 * math.pi / 1.4)
                _disc(snap, cx, cy, (4.5 + 4.0 * th * br) * z, _rgba(ov.pal[0], 0.22 * th * (1 - br)))
                _disc(snap, cx, cy, r, _rgba(ov.pal[0], 1.0))
        elif ok and b.get_width() > 1:
            x, y, w, h = b.get_x(), b.get_y(), b.get_width(), b.get_height()
            cx, cy = x + w / 2, y + h / 2
            z = getattr(ov, "z", 1.0)
            if paused:
                _disc(snap, cx, cy, 4.5 * z, _Gdk.RGBA(red=1.0, green=0.74, blue=0.35, alpha=1.0))
            else:
                th = ov.think
                br = 0.5 - 0.5 * math.cos(now * 2 * math.pi / 1.4)
                _disc(snap, cx, cy, (4.5 + 4.0 * th * br) * z, _rgba(ov.pal[0], 0.22 * th * (1 - br)))
                _disc(snap, cx, cy, 4.5 * z, _rgba(ov.pal[0], 1.0))
        if ov.label_slide is not None and ov.status_text and not ov.card_open and not ov.qmenu_open and not ov.tab.get_visible():
            t0, old_txt, _new_txt = ov.label_slide
            p = max(0.0, min(1.0, (now - t0) / LABEL_SLIDE_S))
            e = ease(p)
            lab = ov.status_l
            ok, b = lab.compute_bounds(widget)
            if ok:
                new_lay = lab.get_layout()
                old_lay = new_lay.copy()
                old_lay.set_text(old_txt, -1)
                ox, oy = lab.get_layout_offsets()
                x0, y0 = b.get_x() + ox, b.get_y() + oy
                snap.push_clip(_rect(b.get_x() - 2, b.get_y() - 4, b.get_width() + 4, b.get_height() + 8))
                if e < 0.99:
                    snap.save()
                    snap.translate(_G.Point().init(x0, y0 - 8.0 * e))
                    snap.append_layout(old_lay, _Gdk.RGBA(red=1, green=1, blue=1, alpha=0.96 * (1.0 - e)))
                    snap.restore()
                snap.save()
                snap.translate(_G.Point().init(x0, y0 + 8.0 * (1.0 - e)))
                snap.append_layout(new_lay, _Gdk.RGBA(red=1, green=1, blue=1, alpha=0.96 * e))
                snap.restore()
                snap.pop()
        elif ov.shimmer_on and ov.status_text and not ov.card_open and not ov.qmenu_open and not ov.tab.get_visible():
            lab = ov.status_l
            ok, b = lab.compute_bounds(widget)
            if ok:
                layout = lab.get_layout()
                ox, oy = lab.get_layout_offsets()
                lw, lh = layout.get_pixel_size()
                x0, y0 = b.get_x() + ox, b.get_y() + oy
                snap.save()
                snap.translate(_G.Point().init(x0, y0))
                snap.append_layout(layout, _Gdk.RGBA(red=1, green=1, blue=1, alpha=0.55))
                # the band: a few slices of the words drawn brighter, strongest in the middle, about 1.6 s a pass
                pos = ((now * 0.62) % 1.0) * (lw + 120) - 60
                for j in range(-2, 3):
                    sx = pos + j * 10 - 5
                    if sx + 10 < 0 or sx > lw:
                        continue
                    a = 0.75 * math.exp(-(j / 1.6) ** 2)
                    snap.push_clip(_rect(sx, -2, 10, lh + 4))
                    snap.append_layout(layout, _Gdk.RGBA(red=1, green=1, blue=1, alpha=a))
                    snap.pop()
                snap.restore()
        if fading:
            snap.pop()

    _EDGE = [None, None]   # (w, h), Gsk.Path

    def _edge(w, h):
        if _EDGE[0] == (w, h):
            return _EDGE[1]
        _EDGE[:] = [(w, h), _path(edge_points(w, h))]
        return _EDGE[1]

    def _path(pts, close=True):
        b = _Gsk.PathBuilder.new()
        b.move_to(*pts[0])
        for p in pts[1:]:
            b.line_to(*p)
        if close:
            b.close()
        return b.to_path()

    _ARROW = None

    def _rgba(c, a):
        return _Gdk.RGBA(red=c[0], green=c[1], blue=c[2], alpha=max(0.0, min(1.0, a)))

    def _rect(x, y, w, h):
        return _G.Rect().init(x, y, w, h)

    def _rrect(x, y, w, h, r):
        # two steps: Gsk.RoundedRect().init_from_rect(...) chained hands back a wrapper over freed memory in
        # PyGObject (garbage bounds, pixman "invalid rectangle"; 2026-11-07)
        rr = _Gsk.RoundedRect()
        rr.init_from_rect(_rect(x, y, w, h), r)
        return rr

    def _stroke(width):
        s = _Gsk.Stroke.new(width)
        s.set_line_join(_Gsk.LineJoin.ROUND)
        s.set_line_cap(_Gsk.LineCap.ROUND)
        return s

    def _ring(snap, cx, cy, r, width, color):
        if r <= 0.5:
            return
        snap.append_border(_rrect(cx - r, cy - r, 2 * r, 2 * r, r), [width] * 4, [color] * 4)

    def _disc(snap, cx, cy, r, color):
        if r <= 0.5:
            return
        rr = _rrect(cx - r, cy - r, 2 * r, 2 * r, r)
        snap.push_rounded_clip(rr)
        snap.append_color(color, rr.bounds)
        snap.pop()

    def _tex(snap, tex, x, y, w, h, a=1.0):
        if a <= 0.01 or w <= 0.5 or h <= 0.5:
            return
        if a < 0.99:
            snap.push_opacity(a)
        snap.append_texture(tex, _rect(x, y, w, h))
        if a < 0.99:
            snap.pop()

    def _glow(snap, fx, layer, a):
        """The edge light: one strip texture per edge, with its alpha (an opacity group would cost an offscreen)."""
        if a <= 0.01:
            return
        for n, (x, y, sw, sh) in enumerate(fx.strips):
            _tex(snap, layer[n], x, y, sw, sh, min(1.0, a))

    def paint(widget, snap, ov, w, h, now):
        global _ARROW
        ov.n_paint += 1
        k = ov.k
        P = ov.pal
        A = P[0]
        fx = ov.fx
        white = (1.0, 1.0, 1.0)
        paused = ov.agent is not None and ov.agent.paused is not None
        dt = min(0.1, max(0.0, now - ov.phase_t)) if ov.phase_t else 0.0
        ov.phase_t = now
        ov.think += ((1.0 if ov.mode == "think" else 0.0) - ov.think) * min(1.0, dt * 5)
        th = 0.0 if paused else ov.think
        pulse = max(0.0, 1 - (now - ov.pulse_t0) / 0.6)
        pulse = pulse * pulse
        breath = 0.5 - 0.5 * math.cos(now * 2 * math.pi / 2.8)          # 0..1, a slow breath
        fading = ov.alpha < 0.999       # an opacity group costs an offscreen: only during the fade in and out
        if fading:
            snap.push_opacity(ov.alpha)
        # the edge: a thin soft light in the run's colour along the screen's real outline. It breathes a little while
        # the agent thinks, holds still while it acts, brightens for a moment on each touch, and dims while paused.
        if fx is not None:
            _glow(snap, fx, fx.glow, 0.4 if paused else 1.0 - 0.35 * th * (1 - breath))
            if pulse > 0.02:
                _glow(snap, fx, fx.soft, 0.9 * pulse)
        else:
            edge = _edge(w, h)
            if edge is not None:
                for sw, al in ((24, 0.06), (12, 0.1), (5, 0.22)):
                    snap.append_stroke(edge, _stroke(sw), _rgba(A, al))
                snap.append_stroke(edge, _stroke(2.2), _rgba(A, 0.8))
        if ov.edge_flash and now - ov.edge_flash[0] < 0.5:            # the back gesture's edge
            a = 1 - (now - ov.edge_flash[0]) / 0.5
            for bw, al in ((22, 0.06), (10, 0.12), (3, 0.5)):
                snap.append_color(_rgba(A, al * a), _rect(0, 0, bw, h))
        # the pill's shadow (the pill is its own widget above): neutral, so it lifts off any app
        pill = getattr(ov, "pill", None)
        if pill is not None and pill.get_opacity() > 0:
            ok, b = pill.compute_bounds(widget)
            if ok and b.get_width() > 1:
                rr = _rrect(b.get_x(), b.get_y(), b.get_width(), b.get_height(), b.get_height() / 2)
                snap.append_outset_shadow(rr, _Gdk.RGBA(red=0, green=0, blue=0, alpha=0.38), 0, 6, 0, 18)
        # where the agent is looking: a rounded highlight around the element, settling in as it fades
        if ov.lookbox:
            t0, x, y, bw, bh = ov.lookbox
            u = min(1.0, (now - t0) / 1.2)
            a = 1.0 if u < 0.6 else max(0.0, 1 - (u - 0.6) / 0.4)
            grow = 6 * (1 - ease(min(1.0, u / 0.25)))
            rr = _rrect(x * k - 4 - grow, y * k - 4 - grow, bw * k + 8 + 2 * grow, bh * k + 8 + 2 * grow, 12)
            snap.push_rounded_clip(rr)
            snap.append_color(_rgba(A, 0.08 * a), rr.bounds)
            snap.pop()
            snap.append_border(rr, [1.5] * 4, [_rgba(A, 0.8 * a)] * 4)
        # the target: four thin corner marks close in on where the touch will land while the pointer travels there,
        # then fade as it lands
        if ov.target:
            t0, x, y, dur, hit = ov.target
            cx, cy = x * k, y * k
            e = ease(min(1.0, (now - t0) / max(0.12, dur)))
            a = min(1.0, (now - t0) / 0.12)
            if hit is not None:
                v = min(1.0, (now - hit) / 0.3)
                a *= 1 - v
                half = 14
            else:
                half = 14 + 10 * (1 - e)
            arm = 6.0
            for sx, sy in ((-1, -1), (1, -1), (1, 1), (-1, 1)):
                px, py = cx + sx * half, cy + sy * half
                seg = _path([(px, py - sy * arm), (px, py), (px - sx * arm, py)], close=False)
                snap.append_stroke(seg, _stroke(3.4), _Gdk.RGBA(red=0, green=0, blue=0, alpha=0.22 * a))
                snap.append_stroke(seg, _stroke(1.6), _rgba(white, 0.92 * a))
        # swipes: a short tail behind the finger in the run's colour, thinning and fading
        for pts, _done in ov.paths + ([[ov.cur_path, now]] if ov.cur_path else []):
            tail = [(t, x * k, y * k) for t, x, y in pts if now - t < TAIL_S]
            if len(tail) < 2:
                continue
            pts2 = tail[::2] if tail[-1] in tail[::2] else tail[::2] + [tail[-1]]
            for (t1, x1, y1), (t2, x2, y2) in zip(pts2, pts2[1:]):
                u = min(1.0, (now - t2) / TAIL_S)
                snap.append_stroke(_path([(x1, y1), (x2, y2)], close=False), _stroke(0.6 + 3.0 * (1 - u)),
                                   _rgba(A, 0.75 * (1 - u) ** 1.4))
        # touches: a tap opens one ring in the run's colour over a faint disc; a long press fills a ring over its hold;
        # typing pulses a small ring at the field
        for r in ov.ripples:
            t0, x, y, lng = r[:4]
            hold = r[4] if len(r) > 4 else 0.0
            cx, cy = x * k, y * k
            age = now - t0
            if lng == "key":
                u = min(1.0, age / 0.45)
                _ring(snap, cx, cy, 6 + 10 * ease(u), 1.4, _rgba(A, 0.7 * (1 - u)))
            elif lng is True and hold and age < hold:
                u = age / hold
                _ring(snap, cx, cy, 22, 2.4, _rgba(white, 0.22))
                seg = max(2, int(48 * u))
                arc = [(cx + 22 * math.sin(2 * math.pi * u * i / seg), cy - 22 * math.cos(2 * math.pi * u * i / seg)) for i in range(seg + 1)]
                snap.append_stroke(_path(arc, close=False), _stroke(2.6), _rgba(A, 0.95))
                _disc(snap, cx, cy, 14, _rgba(A, 0.14))
            else:
                age -= hold
                u = min(1.0, max(0.0, age) / 0.5)
                _disc(snap, cx, cy, 16 * ease(min(1.0, u * 1.6)), _rgba(A, 0.16 * (1 - u)))
                _ring(snap, cx, cy, 8 + 22 * ease(u), 2.0 - 0.8 * u, _rgba(A, 0.9 * (1 - u) ** 1.3))
        # typing: the words appear in a small dark bubble by the pointer, a few letters at a time, with a caret
        if ov.typed and ov.cur is not None:
            t0, text, done_at = ov.typed
            fade = 1.0 if done_at is None else max(0.0, 1 - (now - done_at - 0.6) / 0.3)
            if fade <= 0.0:
                ov.typed = None
            else:
                shown = text[:max(1, min(len(text), int((now - t0) * 45) + 1))]
                if len(shown) > 26:
                    shown = "…" + shown[-25:]
                layout = widget.create_pango_layout(shown) if widget is not None else None
                if layout is not None:
                    layout.set_font_description(_Pango.FontDescription.from_string("Geist Medium %dpx" % round(14 * getattr(ov, "z", 1.0))))
                    tw, tl = layout.get_pixel_size()
                    x0 = ov.cur[0] * k + 14
                    y0 = ov.cur[1] * k + 30
                    bw, bh = tw + 26, tl + 14
                    x0 = max(8, min(w - bw - 8, x0))
                    if y0 + bh > h - 80:
                        y0 = ov.cur[1] * k - bh - 12
                    rr = _rrect(x0, y0, bw, bh, bh / 2)
                    snap.append_outset_shadow(rr, _Gdk.RGBA(red=0, green=0, blue=0, alpha=0.35 * fade), 0, 4, 0, 12)
                    snap.push_rounded_clip(rr)
                    snap.append_color(_Gdk.RGBA(red=0.09, green=0.09, blue=0.1, alpha=0.94 * fade), rr.bounds)
                    snap.pop()
                    snap.append_border(rr, [1.0] * 4, [_rgba(white, 0.14 * fade)] * 4)
                    snap.save()
                    snap.translate(_G.Point().init(x0 + 11, y0 + 7))
                    snap.append_layout(layout, _rgba(white, 0.96 * fade))
                    snap.restore()
                    if done_at is None and int(now * 2.2) % 2 == 0:
                        snap.append_color(_rgba(A, fade), _rect(x0 + 12 + tw, y0 + 7, 1.6, tl))
        # the pointer: leaning a little against its motion, pressed in while the finger is down, and stirring slightly
        # in place while the agent thinks (Codex's cursor does this)
        if ov.cur is not None:
            x, y = ov.cur[0] * k, ov.cur[1] * k
            if th > 0.02 and not ov.motion:
                x += th * 1.4 * math.sin(now * 3.1)
                y += th * 1.1 * math.sin(now * 2.3 + 1.0)
            s = (1 - 0.12 * ov.pressed) * getattr(ov, "z", 1.0)
            tilt = ov.tilt + th * 3.0 * math.sin(now * 2.1)
            snap.save()
            snap.translate(_G.Point().init(x, y))
            snap.rotate(tilt)
            snap.scale(s, s)
            if fx is not None:
                snap.append_texture(fx.pointer, _rect(-PTR_TIP[0], -PTR_TIP[1], PTR_BOX[0], PTR_BOX[1]))
            else:
                if _ARROW is None:
                    _ARROW = _path(ARROW_PTS)
                snap.append_fill(_ARROW, _Gsk.FillRule.WINDING, _rgba(white, 1.0))
                snap.append_stroke(_ARROW, _stroke(1.3), _Gdk.RGBA(red=0.08, green=0.08, blue=0.09, alpha=0.95))
            snap.restore()
        if fading:
            snap.pop()

except Exception:      # no GTK (the Mac, tests): the overlay is the stand-in
    Canvas = Top = None


# ---------------------------------------------------------------- AT-SPI (native apps)
# Read in a child so a slow or stuck app can never hang the finger or the overlay. One resident child
# (`agentd.py --a11y-serve`, board #140 item 8) answers every read of a burst: a Python start, the gi import and
# Atspi.init were paid on each read before (measured in the #140 note). It leaves after A11Y_IDLE_S without a request,
# is killed when a read passes A11Y_TIMEOUT_S, and the next read starts a new one. `agentd.py --a11y PID` still does
# one read and exits (by hand, and as the comparison).
# "button": what at-spi2-core names a push button since 2.50 (found 2026-11-15: GTK4 buttons came back as bare labels)
A11Y_ROLES = {"push button", "button", "toggle button", "check box", "radio button", "link", "menu item", "check menu item",
              "radio menu item", "entry", "password text", "text", "combo box", "list item", "page tab", "slider",
              "spin button", "switch", "tree item", "table cell", "icon", "menu", "search box"}
EDIT_ROLES = {"entry", "password text", "text", "search box", "spin button"}


_atspi = None


def _atspi_init():
    global _atspi
    if _atspi is None:
        import gi
        gi.require_version("Atspi", "2.0")
        from gi.repository import Atspi, GLib
        Atspi.init()
        _atspi = (Atspi, GLib)
    return _atspi


def a11y_dump(pid, fresh=False):
    """fresh: the resident helper has no main loop running between reads, so what libatspi cached at the last read is
    stale by now: the pending events are dispatched and the app's cache is dropped before the walk."""
    Atspi, GLib = _atspi_init()
    if fresh:
        ctx = GLib.MainContext.default()
        for _ in range(2000):
            if not ctx.iteration(False):
                break
    desk = Atspi.get_desktop(0)
    app = None
    for i in range(desk.get_child_count()):
        a = desk.get_child_at_index(i)
        try:
            if a is not None and a.get_process_id() == pid:
                app = a
                break
        except Exception:
            continue
    if app is None:
        return {"ok": False, "error": "the app in front has no accessibility tree (not a GTK/Qt app, or accessibility is off)"}
    if fresh:
        try:
            app.clear_cache()
        except Exception:
            pass
    S = Atspi.StateType
    items = []

    def walk(n, depth):
        if n is None or len(items) >= 400 or depth > 45:
            return
        try:
            st = n.get_state_set()
            role = n.get_role_name()
        except Exception:
            return
        if depth > 1 and not st.contains(S.SHOWING):
            return
        name = (n.get_name() or "").strip()
        try:
            ext = n.get_extents(Atspi.CoordType.WINDOW)
            box = (ext.x, ext.y, ext.width, ext.height)
        except Exception:
            box = None
        value = None
        if role in EDIT_ROLES:
            try:
                t = n.get_text_iface()
                if t is not None and role != "password text":
                    value = Atspi.Text.get_text(t, 0, min(200, Atspi.Text.get_character_count(t)))
            except Exception:
                pass
        if box and box[2] > 1 and box[3] > 1 and (role in A11Y_ROLES or (name and role in ("label", "heading", "static"))):
            items.append({"role": "textbox" if role in EDIT_ROLES else "button" if role == "push button" else role.replace(" ", "_"), "text": name or (value or ""),
                          "value": value, "x": box[0], "y": box[1], "w": box[2], "h": box[3],
                          "interactive": role in A11Y_ROLES, "editable": role in EDIT_ROLES and st.contains(S.EDITABLE),
                          "password": role == "password text", "focused": st.contains(S.FOCUSED),
                          "checked": st.contains(S.CHECKED) if role in ("check box", "toggle button", "switch", "radio button") else None,
                          # GTK4 sets SENSITIVE and never ENABLED (2026-11-17, Player: every row read "disabled")
                          "disabled": not (st.contains(S.ENABLED) or st.contains(S.SENSITIVE)), "selected": st.contains(S.SELECTED)})
        try:
            k = n.get_child_count()
        except Exception:
            k = 0
        for i in range(min(k, 300)):
            try:
                walk(n.get_child_at_index(i), depth + 1)
            except Exception:
                continue

    # Only the active window (the frame with ACTIVE), else the first frame.
    frames = [app.get_child_at_index(i) for i in range(app.get_child_count())]
    act = [f for f in frames if f is not None and f.get_state_set().contains(S.ACTIVE)] or frames[:1]
    for f in act:
        walk(f, 1)
    return {"ok": True, "items": items}


A11Y_TIMEOUT_S = 5.0
A11Y_IDLE_S = 90.0


def a11y_serve(idle=A11Y_IDLE_S, dump=None):
    """The resident helper: one JSON request per line on stdin ({"id", "pid"}), one JSON answer per line on stdout.
    Ends when stdin closes (agentd went away) or after `idle` seconds without a request."""
    import select
    out = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)                    # anything a library prints goes to stderr, never into the answers
    dump = dump or (lambda pid: a11y_dump(pid, fresh=True))
    buf = b""
    while True:
        while b"\n" not in buf:
            if not select.select([0], [], [], idle)[0]:
                return 0
            chunk = os.read(0, 65536)
            if not chunk:
                return 0
            buf += chunk
        line, buf = buf.split(b"\n", 1)
        rid = None
        try:
            req = json.loads(line)
            rid = req.get("id")
            ans = dump(int(req.get("pid", 0)))
        except Exception as ex:
            ans = {"ok": False, "error": "accessibility read failed: %s" % ex}
        ans["id"] = rid
        out.write(json.dumps(ans) + "\n")
        out.flush()


class A11yHelper:
    """agentd's side of the resident helper. read(pid) never takes longer than `timeout`: a helper that has not
    answered by then is killed (a stuck app holds its D-Bus call), and the next read starts a new one. A helper that
    left by itself (idle) or died is started again once, inside the same read."""

    def __init__(self, cmd=None, timeout=A11Y_TIMEOUT_S):
        self.cmd = cmd or [sys.executable, os.path.abspath(__file__), "--a11y-serve"]
        self.timeout = timeout
        self.lock = threading.Lock()
        self.proc = None
        self.seq = 0
        self.starts = 0
        self.kills = 0

    def _kill(self):
        p, self.proc = self.proc, None
        if p is None:
            return
        try:
            p.kill()
        except Exception:
            pass
        try:
            p.wait(timeout=2)
        except Exception:
            pass
        for f in (p.stdin, p.stdout):
            try:
                f.close()
            except Exception:
                pass

    def _ask(self, pid, end):
        """-> the answer, None when the helper is gone (start another), or "timeout"."""
        import select
        if self.proc is None or self.proc.poll() is not None:
            self._kill()
            self.proc = subprocess.Popen(self.cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0)
            self.starts += 1
        self.seq += 1
        rid = self.seq
        try:
            self.proc.stdin.write((json.dumps({"id": rid, "pid": pid}) + "\n").encode())
        except (BrokenPipeError, OSError):
            return None
        fd, buf = self.proc.stdout.fileno(), b""
        while True:
            left = end - time.monotonic()
            if left <= 0 or not select.select([fd], [], [], left)[0]:
                return "timeout"
            chunk = os.read(fd, 65536)
            if not chunk:
                return None
            buf += chunk
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                try:
                    ans = json.loads(line)
                except ValueError:
                    continue
                if isinstance(ans, dict) and ans.get("id") == rid:
                    ans.pop("id", None)
                    return ans

    def read(self, pid):
        try:
            pid = int(pid)
        except (TypeError, ValueError):
            return {"ok": False, "error": "bad pid"}
        with self.lock:
            end = time.monotonic() + self.timeout
            for _ in range(2):
                try:
                    ans = self._ask(pid, end)
                except Exception as ex:
                    self._kill()
                    return {"ok": False, "error": str(ex)}
                if ans == "timeout":
                    self._kill()
                    self.kills += 1
                    return {"ok": False, "error": "the app's accessibility tree did not answer within %g s" % self.timeout}
                if ans is not None:
                    return ans
                self._kill()
            return {"ok": False, "error": "the accessibility helper did not start"}

    def close(self):
        with self.lock:
            self._kill()


_a11y = A11yHelper()


def a11y(pid):
    return _a11y.read(pid)


# ---------------------------------------------------------------- socket

def serve(agent):
    try:
        os.unlink(SOCK)
    except FileNotFoundError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    old = os.umask(0o177)
    srv.bind(SOCK)
    os.umask(old)
    os.chmod(SOCK, 0o600)
    srv.listen(8)
    log("listening on", SOCK)
    while True:
        c, _ = srv.accept()
        threading.Thread(target=client, args=(agent, c), daemon=True).start()


def client(agent, c):
    buf = b""
    try:
        while True:
            d = c.recv(65536)
            if not d:
                break
            buf += d
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if not line.strip():
                    continue
                try:
                    req = json.loads(line)
                except ValueError:
                    c.sendall(b'{"ok":false,"code":"bad","error":"not JSON"}\n')
                    continue
                if req.get("op") == "subscribe":
                    with agent.subs_lock:
                        agent.subs.append(c)
                    c.sendall(b'{"ok":true}\n')
                    continue
                out = handle(agent, req)
                if "id" in req:
                    out["id"] = req["id"]
                c.sendall((json.dumps(out) + "\n").encode())
    except OSError:
        pass
    finally:
        with agent.subs_lock:
            if c in agent.subs:
                agent.subs.remove(c)
        try:
            c.close()
        except OSError:
            pass


def handle(agent, req):
    op = req.get("op")
    if op != "state":
        agent.last_seen = time.monotonic()      # the server is alive and driving (tick's ORPHAN_S)
    if op == "state":
        b = blocked()
        return {"ok": True, "active": agent.active, "stopped": agent.stopped, "paused": agent.paused, "limits": [MAX_ACTIONS, MAX_RUN_S],
                "blocked": b[0] if b else None, "actions": agent.actions, "cursor": agent.cursor,
                "buttons": agent.overlay.buttons_px if isinstance(getattr(agent.overlay, "buttons_px", None), dict) else None}
    if op == "begin":
        try:
            since = float(req.get("ownerSince") or 0) / 1000.0
        except (TypeError, ValueError):
            since = 0.0
        return agent.begin(str(req.get("title", ""))[:60], req.get("newOwnerRun") is True, since)
    if op == "end":
        res = req.get("result")
        return agent.end(result=str(res)[:400] if isinstance(res, str) and res.strip() else None)
    if op == "stop":
        agent.stop(str(req.get("by", "server")))
        return {"ok": True}
    if op == "status":
        agent.overlay.set_status(str(req.get("text", ""))[:120], req.get("state"))
        return {"ok": True}
    if op == "session":
        runs = req.get("runs")
        agent.overlay.session(runs if isinstance(runs, list) else [])
        return {"ok": True}
    if op == "pause":
        if not agent.active or agent.paused is not None:
            return {"ok": False, "code": "state", "error": "no running screen run to pause"}
        agent.pause("The owner pressed Pause")
        return {"ok": True}
    if op == "scan":
        return {"ok": True}         # the screen-read sweep is gone (owner, 2026-11-08); older servers still send it
    if op == "a11y":
        return a11y(req.get("pid", 0))
    if op == "veil":                # around the agent's screenshot (agentuse.mjs screenshot): hide, a frame, capture, show
        on = req.get("on") is True
        agent.overlay.veil(on)
        if on:
            time.sleep(0.09)        # the next frame without the pill (60 Hz at rest) before grim reads the screen
        return {"ok": True}
    if op in ("tap", "press", "swipe", "scroll", "gesture", "type", "key", "look"):
        return agent.act(req)
    return {"ok": False, "code": "bad", "error": "unknown op %r" % op}


def main():
    ov = make_overlay()
    agent = Agent(ov)
    threading.Thread(target=serve, args=(agent,), daemon=True).start()
    if isinstance(ov, NullOverlay):
        while True:
            time.sleep(1)
            agent.tick()
    else:
        ov.run(agent)


def wait_idle(limit):
    """ExecStop (phone-agentd.service): a restart or stop waits up to limit s for an active run to end, so a push never
    pulls the finger and the overlay out from under a run (2026-11-08: a restart mid-run left it paused and stale).
    Exits 0 at once when nothing runs or agentd does not answer."""
    end = time.monotonic() + limit
    while time.monotonic() < end:
        try:
            c = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            c.settimeout(2)
            c.connect(SOCK)
            c.sendall(b'{"op":"state"}\n')
            st = json.loads(c.recv(4096).decode().split("\n")[0])
            c.close()
        except Exception:
            return 0
        if not st.get("active") and not st.get("paused"):
            return 0
        time.sleep(0.5)
    print("agentd: a run was still active after %d s; stopping anyway" % limit, file=sys.stderr)
    return 0


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--wait-idle":
        sys.exit(wait_idle(float(sys.argv[2])))
    if len(sys.argv) == 2 and sys.argv[1] == "--a11y-serve":
        sys.exit(a11y_serve())
    if len(sys.argv) == 3 and sys.argv[1] == "--a11y":
        try:
            print(json.dumps(a11y_dump(int(sys.argv[2]))))
        except Exception as ex:
            print(json.dumps({"ok": False, "error": "accessibility read failed: %s" % ex}))
    else:
        main()
