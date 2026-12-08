"""Content-driven panel refresh rate (used by phone-idled; docs/POWER.md, "Refresh rate").

The RM692E5 panel scans its own RAM at 60, 90 or 120 Hz. The kernel (panel driver patch "refresh") switches
that scan rate seamlessly with stock's timing-switch command: no modeset, no black frame, the DRM mode stays at
the rate the owner picked (Settings > Display, or Battery saver's 60). Frames and vblank events follow the
panel's TE, so the compositor and every client simply see the new rate. This module is the policy:

  touch         raise to the ceiling at once (/sys/bus/mipi-dsi/devices/*/refresh_max: the DRM mode's rate,
                capped by the focused app's limit), before the first frame the touch causes is drawn
  no touch      HOLD seconds after the last touch (long enough for a fling or a page animation to end) drop
                to 60 Hz. A still screen then scans at half rate: 12 to 27 mA less (gpu lane, 2026-10-17)
  busy hint     a motion that outlasts the hold (phone-shell writes $XDG_RUNTIME_DIR/phone-refresh-busy, the
                seconds it will run) keeps the ceiling until it ends, capped at BUSY_MAX
  soon hint     phone-server writes $XDG_RUNTIME_DIR/phone-refresh-soon when it sends a page an event that starts
                a motion without a finger, so the switch is done before the page asks for its first frame
  screen on     the panel comes up at the DRM mode's rate (prepare()); the same hold runs, so a lit screen
                nobody touches (a notification, an alarm) drops too
  app limits    the focused window's class picks a ceiling (games draw at most 60 fps: no use scanning twice
                as fast), from Hyprland's event socket, as stock's per-app limits. `refreshCaps` in
                settings.json maps a class prefix to Hz and extends or overrides DEFAULT_CAPS
  game pacing   a game's frame cap needs a panel rate it divides (40 fps judders at 60 Hz: 17, 33, 17 ms). While
                a game class (DEFAULT_CAPS) is focused and bin/phone-steam-run has written the rate its cap needs
                to $XDG_RUNTIME_DIR/phone-game-hz (120 for 40 fps, 60 for 60 or 30, 90 for 45), the panel holds that
                rate instead of dropping to 60 (touches are grabbed in a game, so nothing else would raise it).
                Read once per focus change. The thermal ceiling still wins
  thermal       from thermal gear 10 (shell/thermald.py, $XDG_RUNTIME_DIR/phone-thermal-gear) the ceiling is
                60 Hz. Stock's gear table (sys_thermal_control_config.xml, kernel/drafts/hygiene/
                STOCK-CONFIG-FACTS.md 1.2) limits the refresh rate from gear 10 without naming the rate, and its
                thermallevel_to_fps.xml maps the hottest levels to 60 fps. Read once per touch burst

  touch raise   the panel driver can raise to the mode's rate itself on a finger-down (kernel patch 0160,
                sysfs touch_raise), 4 ms sooner on average than this governor's write after the event reaches
                userspace (#155 item 5: 24 rounds per arm on the lock screen, 60 -> 120 Hz in a mean 39.9 ms with,
                44.0 without; worst 58 against 81). It knows no policy, so it is on only while this governor would
                raise to that same rate: screen on, adaptiveRefresh on, no app cap, no thermal ceiling. Written
                only on a change. A thermal step up is seen at the next touch burst, so the burst that sees it
                may still start at the mode's rate for a frame or two.
Nothing runs while the screen is off or nothing happens: one one-shot timer exists only between a touch and
the drop (re-armed at most once per HOLD while touches go on), the event socket costs nothing between window
changes. Settings (read at every decision): adaptiveRefresh (default true), refreshHold (seconds, default 2),
refreshCaps. Everything degrades to "panel stays at the mode's rate" if the kernel has no `refresh` file.
"""
import errno
import glob
import json
import os
import socket
import time

HOLD = 2.0          # seconds after the last touch before the drop
LOW = 60            # Hz when idle (the panel's lowest timing)
BURST_GAP = 0.5     # a touch after this much quiet starts a burst: look at the panel itself once
BUSY_MAX = 8.0      # longest busy hint honoured (seconds), so a stuck sender cannot pin the ceiling
DEFAULT_CAPS = {"steam_app_": 60, "gamescope": 60}   # class prefix -> highest Hz while focused
THERMAL_GEAR_CAP = 10   # thermal gear from which the ceiling is LOW
GAME_HZ = "phone-game-hz"   # in XDG_RUNTIME_DIR: the panel rate the running game's frame cap needs (bin/phone-steam-run)


def game_hz():
    """The rate bin/phone-steam-run asked for, or None."""
    run = os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid()
    try:
        with open(os.path.join(run, GAME_HZ)) as f:
            return int(f.read().strip() or 0) or None
    except (OSError, ValueError):
        return None


def thermal_gear():
    """phone-thermald's gear (0 = cool); 0 when it does not run."""
    run = os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid()
    try:
        with open(os.path.join(run, "phone-thermal-gear")) as f:
            return int(f.read().strip() or 0)
    except (OSError, ValueError):
        return 0


class Panel:
    """The DSI panel's sysfs files (kernel patch drivers/gpu/drm/panel rm692e5 "refresh")."""

    def __init__(self):
        self.dir = None

    def find(self):
        for d in glob.glob("/sys/bus/mipi-dsi/devices/*"):
            if os.path.exists(d + "/refresh") and os.path.exists(d + "/refresh_max"):
                self.dir = d
                return True
        self.dir = None
        return False

    def read(self):
        """(rate now, ceiling) in Hz, or None (no attribute, panel gone)."""
        if not self.dir and not self.find():
            return None
        try:
            with open(self.dir + "/refresh") as f:
                cur = int(f.read())
            with open(self.dir + "/refresh_max") as f:
                top = int(f.read())
            return cur, top
        except (OSError, ValueError):
            self.dir = None
            return None

    def set_raise(self, on):
        """The driver's touch_raise (kernel patch 0160); False when the kernel has none."""
        if not self.dir and not self.find():
            return False
        try:
            with open(self.dir + "/touch_raise", "w") as f:
                f.write("1" if on else "0")
            return True
        except OSError:
            return False

    def write(self, hz):
        """0 on success, else an errno: ENODEV panel off, EBUSY AOD, EINVAL above the mode."""
        if not self.dir and not self.find():
            return errno.ENOENT
        try:
            with open(self.dir + "/refresh", "w") as f:
                f.write(str(hz))
            return 0
        except OSError as e:
            return e.errno or errno.EIO


class Governor:
    def __init__(self, panel, cfg, timer_add, timer_remove, clock, log=lambda *a: None, gear=thermal_gear,
                 pin_rate=game_hz):
        self.panel, self.cfg, self.add, self.remove, self.clock, self.log = panel, cfg, timer_add, timer_remove, clock, log
        self.gear = gear
        self.pin_rate = pin_rate
        self.pin = None          # Hz a focused game holds the panel at (game pacing), None = drop to LOW
        self.hot = False         # thermal gear at or above THERMAL_GEAR_CAP when last looked
        self.on = False          # screen on (not off, not always-on display)
        self.timer = 0
        self.last = 0.0          # clock() of the last touch
        self.busy_until = 0.0    # clock() until which a busy hint keeps the ceiling
        self.cap = None          # Hz limit of the focused window, None = none
        self.cur = None          # panel rate as last seen
        self.top = None          # ceiling as last seen
        self.klass = ""
        self.raised = None       # touch_raise as last written, None = not yet

    # ---- helpers ---------------------------------------------------------
    def enabled(self):
        return self.cfg("adaptiveRefresh", True) is True

    def hold(self):
        try:
            return max(0.5, float(self.cfg("refreshHold", HOLD)))
        except (TypeError, ValueError):
            return HOLD

    def high(self):
        top = self.top or 120
        if self.hot:
            return LOW
        return min(top, self.cap) if self.cap else top

    def low(self):
        """Where the panel rests with no touch: LOW, or the focused game's pacing rate."""
        return min(self.pin, self.high()) if self.pin else LOW

    def caps(self):
        caps = dict(DEFAULT_CAPS)
        extra = self.cfg("refreshCaps", None)
        if isinstance(extra, dict):
            caps.update({str(k): v for k, v in extra.items() if isinstance(v, (int, float))})
        return caps

    def sync(self):
        """Read the panel: a modeset (Battery saver, rotation) and a screen on put it back at the mode's rate."""
        r = self.panel.read()
        self.cur, self.top = r if r else (None, None)
        if r is not None:
            hot = self.gear() >= THERMAL_GEAR_CAP
            if hot != self.hot:
                self.log("thermal ceiling %s" % ("%d Hz" % LOW if hot else "off"))
            self.hot = hot
            self.update_raise()
        return r is not None

    def update_raise(self):
        """touch_raise on exactly while a touch here would raise to the mode's rate (see the header)."""
        want = bool(self.on and self.enabled() and self.top and self.high() == self.top)
        if want == self.raised:
            return
        setter = getattr(self.panel, "set_raise", None)
        if setter and setter(want):
            self.raised = want
            self.log("touch raise %s" % ("on" if want else "off"))

    def set(self, hz):
        hz = max(LOW, min(hz, self.top or hz))
        if hz == self.cur:
            return
        err = self.panel.write(hz)
        if err == 0:
            self.log("refresh %s -> %d Hz" % (self.cur, hz))
            self.cur = hz
        elif err == errno.EINVAL:
            self.sync()                   # the mode changed under us (ceiling lower now)
        else:
            self.cur = None               # panel off, AOD, or no kernel support: look again next time

    def arm(self, secs):
        if not self.timer:
            self.timer = self.add(int(secs * 1000) + 1, self.tick)

    def disarm(self):
        if self.timer:
            self.remove(self.timer)
            self.timer = 0

    # ---- events ------------------------------------------------------------
    def touch(self):
        """Touchscreen input (every event of a gesture: cheap when nothing changes)."""
        if not self.on or not self.enabled():
            return
        now = self.clock()
        burst = now - self.last > BURST_GAP
        self.last = now
        if burst or self.cur is None:
            if not self.sync():
                return
        if self.cur != self.high():
            self.set(self.high())
        self.arm(self.hold())

    def busy(self, secs):
        """A motion that runs on without a finger (phone-shell's busy hint: the live wallpaper's moments last about
        4 s, longer than the hold after the lift): keep the ceiling until it ends. WebKit paces the home page by the
        DRM mode's 120 Hz, so at a 60 Hz scan it misses every other frame and draws at 30 fps, while a plain
        client gets 60 (es2gears, 2026-10-21). secs is capped at BUSY_MAX; 0 ends an earlier hint."""
        if not self.on or not self.enabled():
            return
        now = self.clock()
        try:
            secs = max(0.0, min(BUSY_MAX, float(secs)))
        except (TypeError, ValueError):
            return
        self.busy_until = now + secs
        if secs <= 0:
            return                        # the running timer drops on its own schedule
        if self.cur is None and not self.sync():
            return
        if self.cur != self.high():
            self.set(self.high())
        self.arm(secs)

    def soon(self, secs):
        """A motion without a finger is about to start: phone-server writes $XDG_RUNTIME_DIR/phone-refresh-soon when
        it sends a page an event that starts one (a tray, a banner, the HUD, the charging toast, the assistant).
        Raise the ceiling now, before the page asks for its first frame: a 60 -> 120 Hz write blocks for 2 to 9 ms
        and the next vblank then comes 9 to 27 ms after it (median 18, tools/perf/hzswitch.py), so the page's own
        busy hint, sent with that first frame request, made the first frame wait longer than staying at 60 would
        (issue #581). The server is 20 to 30 ms ahead of the page. Extends a running busy hint, never shortens
        it; capped at BUSY_MAX."""
        if not self.on or not self.enabled():
            return
        try:
            secs = max(0.0, min(BUSY_MAX, float(secs)))
        except (TypeError, ValueError):
            return
        if secs <= 0:
            return
        now = self.clock()
        self.busy_until = max(self.busy_until, now + secs)
        if self.cur is None and not self.sync():
            return
        if self.cur != self.high():
            self.set(self.high())
        self.arm(self.busy_until - now)

    def tick(self):
        self.timer = 0
        if not self.on or not self.enabled():
            return False
        left = max(self.hold() - (self.clock() - self.last), self.busy_until - self.clock())
        if left > 0.05:
            self.arm(left)                # touched again meanwhile
            return False
        if self.sync():                   # a modeset since our last write resets the panel: look first
            self.set(self.low())
        return False

    def screen(self, state):
        """phone-idled's screen state: on, aod or off."""
        self.disarm()
        self.on = state == "on"
        self.cur = self.top = None
        if not self.on:
            self.update_raise()
        if self.on and self.enabled() and self.sync():
            self.last = self.clock()
            self.arm(self.hold())         # prepare() brought the panel up at the mode's rate

    def settings_changed(self):
        if not self.on:
            return
        self.update_raise()
        if self.enabled():
            if self.sync():
                self.last = self.clock()
                self.arm(self.hold())
        else:
            self.disarm()
            if self.sync():
                self.set(self.high())     # off means the mode's rate, always

    def focus(self, klass):
        """Class of the focused window (Hyprland activewindow event)."""
        self.klass = klass
        cap = None
        low = klass.lower()
        for prefix, hz in self.caps().items():
            if prefix and low.startswith(prefix.lower()):
                cap = int(hz)
                break
        pin = self.pin_rate() if cap is not None else None
        if pin:
            cap = pin                     # the game's own pacing rate replaces the class cap
        if cap == self.cap and pin == self.pin:
            return
        self.cap, self.pin = cap, pin
        self.update_raise()
        if pin:
            self.log("game pacing %d Hz (%s)" % (pin, klass))
        if not (self.on and self.enabled()):
            return
        if pin:
            if self.cur is None:
                self.sync()
            if not self.timer:            # no touch hold running: go to the game's rate now
                self.set(self.low())
        else:
            if self.cur is not None and self.cur > self.high():
                self.set(self.high())
            if self.cur is not None and self.cur > self.low() and not self.timer:
                # a pinned game quit on its own (no touch to start the hold): drop after the usual hold, not never
                self.last = self.clock()
                self.arm(self.hold())


class Focus:
    """Hyprland's event socket (socket2): the focused window's class, nothing in between window changes."""

    RETRY = 30.0    # seconds between connection attempts without a screen on (Hyprland may be restarting)

    def __init__(self, gov, io_add_watch, clock=None):
        self.gov, self.io_add_watch = gov, io_add_watch
        self.clock = clock or time.monotonic
        self.sock = None
        self.tried = -1e9
        self.buf = b""

    def connected(self):
        return self.sock is not None

    def _dir(self):
        run = os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid()
        dirs = glob.glob(run + "/hypr/*/.socket2.sock")
        return os.path.dirname(max(dirs, key=os.path.getmtime)) if dirs else None

    def current(self, d):
        """The focused window's class right now, over the request socket (one round trip, no fork)."""
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(1.0)
            s.connect(d + "/.socket.sock")
            s.sendall(b"j/activewindow")
            data = b""
            while True:
                chunk = s.recv(4096)
                if not chunk:
                    break
                data += chunk
            s.close()
            return str((json.loads(data) or {}).get("class", ""))
        except (OSError, ValueError):
            return ""

    def connect(self, force=False):
        """Connect if not yet. Without force (a touch while unconnected) at most every RETRY seconds."""
        if self.sock:
            return True
        now = self.clock()
        if not force and now - self.tried < self.RETRY:
            return False
        self.tried = now
        d = self._dir()
        if not d:
            return False
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(1.0)
            s.connect(d + "/.socket2.sock")
            s.setblocking(False)
        except OSError:
            return False
        self.sock = s
        self.buf = b""
        self.io_add_watch(s.fileno(), self.on_data)
        self.gov.focus(self.current(d))
        return True

    def drop(self):
        if self.sock:
            try:
                self.sock.close()
            except OSError:
                pass
        self.sock = None

    def on_data(self):
        """True to stay watched, False when the socket ended (Hyprland restarted)."""
        try:
            data = self.sock.recv(4096)
        except BlockingIOError:
            return True
        except OSError:
            data = b""
        if not data:
            self.drop()
            self.gov.focus("")
            return False
        self.buf += data
        *lines, self.buf = self.buf.split(b"\n")
        for ln in lines:
            if ln.startswith(b"activewindow>>"):
                self.gov.focus(ln[len(b"activewindow>>"):].decode("utf-8", "replace").split(",", 1)[0])
        return True
