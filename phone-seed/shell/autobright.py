#!/usr/bin/python3
# Auto-brightness: follow the ambient light sensor and set the backlight, the way Android's adaptive
# brightness does. Opt-in: runs only while "autoBrightness": true in ~/.local/share/phone/settings.json
# (Settings > Display).
#
# Sensor. The front light sensor is a TCS3701 behind the OLED. The sensor DSP (SLPI) publishes it as
# the "wise_light" data type (iio-sensor-proxy picks it with SSC_LIGHT_DATA_TYPE=wise_light, see
# /etc/systemd/system/iio-sensor-proxy.service.d/10-ssc.conf) and applies the factory calibration from
# the persist registry itself (alsps_platform.als.fac_cal scale 868.879). Before 2026-10-19 the proxy
# read "lux_aod", stock's always-on-display switch, whose value is a state (0 or 1), not lux:
# auto-brightness saw "1 lux" everywhere and sat at its floor.
#
# The panel's own light. The DSP driver has a low and a high brightness algorithm and picks one from
# the panel brightness the host tells it (stock sends every change, msg 1808; shell/ssclight.py). Told
# the true level, its high brightness algorithm (DBV 1450 and up) read 20 to 45 times the low one in
# the same dark room and rose with the screen (the feedback that would drive the panel to full), and
# rounds of such messages ended in an SLPI crash (2026-10-19 21:29). So this service tells it 0 once
# per screen-on (low brightness algorithm, flat within 10 percent up to DBV 1500; one message, at most
# one per 5 s, one retry, never while the SLPI is down; "alsBrightnessHint": false in settings.json turns
# it off, and the reading then follows the screen) and takes the rest of
# the leak out itself: LEAK_LUX at full brightness, scaled by the panel's luminance (measured: +1 lux at
# DBV 1500, +5 at 2000, +14 at 2500, +21 at 3000, +31 at 3515 over a 10 lux room, home screen).
#
# Curve. Target luminance per lux (BASE_NITS, a phone-typical curve in the shape of Android's
# config_autoBrightnessLevels/DisplayValuesNits) interpolated in log lux and log luminance, then mapped
# to DBV through the panel's own luminance curve (PANEL_ALPHA: stock's fingerprint dim-layer table,
# which holds the panel's relative luminance per DBV; DBV is far from linear in light: 50 percent DBV
# is about a quarter of the light). Indoors (10 to 300 lux) this lands at 63 to 78 percent (DBV 2199 to 2747).
# Retuned 2026-11-18 (owner: "the screen is often too dim"): the first curve (95 nits at 100 lux, DBV 1536) was
# too dim for him; his three slider corrections on 2026-11-08 hit the +3 stop clamp at 10 lux and put 30 to 300
# lux at DBV 2447, after which auto went off. The new base sits on those corrections. Lux here is what the low
# brightness algorithm reports, and it reads low: a daylit room read 9 to 30 lux with the hint and 136 to 157 on
# a fresh stream without it (the same minute, also with the panel black in AOD; port/logs/night/autobright.md).
# The curve is fitted to the readings as they come, not to true lux.
#
# Learning (Android's short and long term models). When the owner moves the brightness slider while
# auto is on (shell/system.mjs writes the level to $XDG_RUNTIME_DIR/phone-brightness-user), that level
# is taken as a correction at the current light: it holds at once (short term, until the light changes
# by more than about 2.5x or the screen was off for 10 minutes), and 2.5 s after the last slider move
# the curve bends toward it around that light level (long term, kept in
# ~/.local/share/phone/autobright.json; `autobright.py curve` prints it, `autobright.py reset` clears it).
# Version 2 since the retune: a version 1 file (corrections to the old, dimmer base) is ignored.
#
# Manual brightness (auto off). The owner's slider level is kept in ~/.local/share/phone/brightness-level and put
# back once per boot. Before 2026-11-18 nothing did: systemd-backlight restores the level it saw at shutdown, which
# was the always-on display's dark step (400) or an idle dim, the next AOD saved that as the owner's level, and the
# phone came up at about 7 nits after every reboot. Battery saver's 40 percent cap applies to the restore too.
#
# Smoothing. Brighten fast, dim slowly: a fast and a slow average of the light; the level goes up when
# the fast one has stayed 15 percent above the current light for 0.8 s and down when the slow one has
# stayed 25 percent below for 4 s. Changes ramp in perceptual steps, up at 3 stops a second, down at
# 0.4. Samples taken within 0.6 s of a level change are skipped (the panel and the DSP settle).
#
# Event driven. No polling timer: the light sensor is claimed (iio-sensor-proxy samples only while
# claimed) when the setting is on and the panel is lit, and released otherwise. The settings file,
# $XDG_RUNTIME_DIR/phone-screen (on, aod, off) and the slider file are watched with file monitors.
# Timers exist only while a ramp runs, after a slider move, and while HBM is on or resting.
#
# Levels are raw backlight values. The panel's range for sustained use ends at NORMAL_MAX (3515,
# stock's oplus,dsi-brightness-normal-max-level); 3516 to 4095 is its high brightness mode (HBM).
# HBM policy, like stock's (outdoor only, never when hot), numbers are ours unless noted:
#   enter   light at or above hbmLux (settings, default 10000 lux), screen on
#   level   NORMAL_MAX at hbmLux up to the panel's maximum at 4 x hbmLux (log scale)
#   leave   below 60% of hbmLux (hysteresis), screen off or AOD, thermal gear 8 or more (stock's
#           gear table turns HBM off from gear 8, kernel/drafts/hygiene/STOCK-CONFIG-FACTS.md 1.2;
#           gear from shell/thermald.py), or after HBM_MAX_S of continuous HBM, then HBM_REST_S
#           at the normal maximum before it may come back
#   off     "autoBrightnessHbm": false
import json
import math
import glob
import os
import subprocess
import sys
import time

import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ssclight  # noqa: E402

DATA = os.path.expanduser("~/.local/share/phone")
SETTINGS = os.path.join(DATA, "settings.json")
LEARNED = os.path.join(DATA, "autobright.json")
RUN = os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid()
SCREEN = os.path.join(RUN, "phone-screen")
GEAR = os.path.join(RUN, "phone-thermal-gear")
THERMAL_CAP = os.path.join(RUN, "phone-thermal-bright-cap")   # raw cap from thermald.py while it caps brightness
OWNER_LEVEL = os.path.join(DATA, "brightness-level")      # the owner's last slider level (raw), kept across boots
RESTORED = os.path.join(RUN, "phone-bright-restored")     # once per boot: the owner's level was put back
SAVER_ON = os.path.join(RUN, "phone-saver-on")            # bin/power-profile saver
SAVER_BRIGHT = os.path.join(RUN, "phone-saver-bright")    # percent saver took away; power-profile normal restores it
SAVER_PCT = 40                                            # bin/power-profile saver's brightness cap
USER = os.path.join(RUN, "phone-brightness-user")    # written by shell/system.mjs on slider moves
NORMAL_MAX = 3515          # top of the panel's range for sustained use (DBV)
MIN_LEVEL = 36             # lowest automatic level (stock's dim-layer table starts here)
HINT_GAP = 5.0             # s between light-level hints at least
LEAK_LUX = 31.0            # the panel's own light in the reading at DBV 3515 (low brightness algorithm)

# Panel: DBV -> fingerprint dim-layer alpha (stock DT, oplus,dsi-ofp-brightness of the BOE RM692E5).
# The layer keeps what the eye sees constant while the panel jumps to HBM for the fingerprint spot, so
# (1 - alpha/255)^2.2 is the panel's luminance at that DBV relative to that HBM level. UNVERIFIED with
# a light meter; it is the best curve the stock data gives.
PANEL_ALPHA = [(36, 0xed), (60, 0xec), (90, 0xeb), (140, 0xea), (200, 0xe8), (300, 0xe4), (458, 0xe0),
               (605, 0xdb), (743, 0xcf), (912, 0xc8), (1062, 0xbf), (1187, 0xb6), (1393, 0xa0),
               (1611, 0x9b), (1787, 0x92), (2000, 0x8b), (2200, 0x80), (2400, 0x70), (2600, 0x60),
               (2800, 0x50), (3000, 0x4a), (3200, 0x40), (3400, 0x36), (3515, 0x2e)]
# Target luminance (nits, with NORMAL_MAX taken as NITS_MAX) per ambient lux.
# DBV on the panel table: 0 lux 684, 1 lux 968, 3 lux 1311, 10 lux 2199, 30 lux 2400, 100 lux 2555, 300 lux 2747,
# 1000 lux 3049, 3000 lux 3345, 10000 lux 3515 (then HBM). Before 2026-11-18: 2.5, 5, 10, 22, 45, 95, 150, 260, 380.
NITS_MAX = 500.0
BASE_NITS = [(0, 15.0), (1, 30.0), (3, 70.0), (10, 167.0), (30, 217.0), (100, 260.0), (300, 320.0),
             (1000, 375.0), (3000, 445.0), (10000, 500.0)]
CURVE_VERSION = 2

FAST_TAU, SLOW_TAU = 0.6, 4.0          # s, light averages
UP_RATIO, UP_HOLD = 1.15, 0.8          # brighten when fast > light x 1.15 (+1 lux) for 0.8 s
DOWN_RATIO, DOWN_HOLD = 0.75, 4.0      # dim when slow < light x 0.75 (-1 lux) for 4 s
UP_RATE, DOWN_RATE = 3.0, 0.4          # stops per second while ramping
RAMP_MS = 100
SETTLE = 0.6                           # s after a level change whose samples are skipped
# s after the screen-on hint whose samples are skipped. The low algorithm's first readings after a wake climb for
# about 2 s (2026-11-18: 8, 15, 20 lux; 6, 8; 11, 15; 10, 19 in a steady room), and deciding on the first one
# dimmed every wake and brightened again a second later. The level from before the screen went off holds meanwhile.
WAKE_SETTLE = 2.0
LEARN_DELAY = 2500                     # ms after the last slider move
LEARN_RATE, LEARN_WIDTH = 0.7, 0.35    # share of the correction kept, width in decades of lux
LEARN_MAX = 3.0                        # stops either way
SHORT_RANGE = 0.4                      # decades of lux the short-term correction holds for
SHORT_OFF_S = 600                      # screen off this long drops the short-term correction
HBM_LUX = 10000.0          # UNVERIFIED for this sensor behind the panel: tune from outdoor readings
HBM_EXIT = 0.6             # leave below this share of the enter threshold
HBM_SPAN = 4.0             # full HBM at HBM_SPAN x the enter threshold
HBM_GEAR = 8               # stock: HBM off from thermal gear 8
HBM_MAX_S = 600
HBM_REST_S = 120


def log(msg):
    print(msg, flush=True)


def settings():
    try:
        with open(SETTINGS) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def enabled():
    return settings().get("autoBrightness") is True


def backlight():
    """(sysfs dir, max_brightness) of the panel backlight, or (None, NORMAL_MAX)."""
    for d in glob.glob("/sys/class/backlight/*"):
        try:
            with open(d + "/max_brightness") as f:
                return d, int(f.read())
        except (OSError, ValueError):
            pass
    return None, NORMAL_MAX


def read_int(path):
    try:
        with open(path) as f:
            return int(f.read().strip() or 0)
    except (OSError, ValueError):
        return None


def write_text(path, text):
    tmp = path + ".tmp"
    try:
        with open(tmp, "w") as f:
            f.write(text)
        os.replace(tmp, path)
    except OSError as e:
        log("autobright: cannot write %s: %s" % (path, e))


def thermal_gear():
    return read_int(GEAR) or 0


def screen_on():
    # The always-on display (bin/aod) keeps the panel lit but dim: count it as off, or the
    # light sensor would raise the brightness again.
    if os.path.exists(os.path.join(RUN, "phone-aod")):
        return False
    # DRM connector dpms of the built-in panel; no such file means "assume on".
    for f in glob.glob("/sys/class/drm/card*-DSI-*/dpms"):
        try:
            with open(f) as fh:
                return fh.read().strip().lower() != "off"
        except OSError:
            pass
    return True


# ---- panel and curve, in stops (log2 of luminance) ---------------------------------------------
_PANEL = [(d, 2.2 * math.log2(1.0 - a / 255.0)) for d, a in PANEL_ALPHA]
_PANEL = [(d, s - _PANEL[-1][1]) for d, s in _PANEL]          # 0 stops at NORMAL_MAX


def interp(x, pts):
    if x <= pts[0][0]:
        return pts[0][1]
    for (x0, y0), (x1, y1) in zip(pts, pts[1:]):
        if x <= x1:
            return y0 + (y1 - y0) * (x - x0) / (x1 - x0)
    return pts[-1][1]


def level_stops(dbv):
    """Luminance of a DBV in stops below NORMAL_MAX (0 at 3515)."""
    if dbv < MIN_LEVEL:
        return _PANEL[0][1] + math.log2(max(1, dbv) / MIN_LEVEL)
    return interp(min(dbv, NORMAL_MAX), _PANEL)


def stops_level(stops):
    """DBV for a luminance in stops below NORMAL_MAX (inverse of level_stops), MIN_LEVEL..NORMAL_MAX."""
    if stops <= _PANEL[0][1]:
        return MIN_LEVEL
    for (d0, s0), (d1, s1) in zip(_PANEL, _PANEL[1:]):
        if stops <= s1:
            return round(d0 + (d1 - d0) * (stops - s0) / (s1 - s0)) if s1 > s0 else d1
    return NORMAL_MAX


def lux_x(lux):
    return math.log10(max(0.0, lux) + 1.0)


KNOTS = [lux_x(lx) for lx, _ in BASE_NITS]
BASE = [math.log2(n / NITS_MAX) for _, n in BASE_NITS]


class Curve:
    """The base curve plus the learned per-knot offsets (stops)."""

    def __init__(self):
        self.off = [0.0] * len(KNOTS)
        self.points = 0
        try:
            with open(LEARNED) as f:
                d = json.load(f)
            if d.get("version") == CURVE_VERSION and len(d.get("stops", [])) == len(KNOTS):
                self.off = [max(-LEARN_MAX, min(LEARN_MAX, float(v))) for v in d["stops"]]
                self.points = int(d.get("points", 0))
        except (OSError, ValueError, TypeError):
            pass

    def stops(self, lux):
        return interp(lux_x(lux), list(zip(KNOTS, (b + o for b, o in zip(BASE, self.off)))))

    def learn(self, lux, want):
        """Bend the curve toward `want` stops at `lux`, keeping it rising with the light."""
        x0 = lux_x(lux)
        d = want - self.stops(lux)
        for k, xk in enumerate(KNOTS):
            w = math.exp(-0.5 * ((xk - x0) / LEARN_WIDTH) ** 2)
            self.off[k] = max(-LEARN_MAX, min(LEARN_MAX, self.off[k] + LEARN_RATE * w * d))
        y = [b + o for b, o in zip(BASE, self.off)]
        i0 = min(range(len(KNOTS)), key=lambda k: abs(KNOTS[k] - x0))
        for k in range(i0 + 1, len(y)):
            y[k] = max(y[k], y[k - 1])
        for k in range(i0 - 1, -1, -1):
            y[k] = min(y[k], y[k + 1])
        self.off = [v - b for v, b in zip(y, BASE)]
        self.points += 1
        tmp = LEARNED + ".tmp"
        try:
            with open(tmp, "w") as f:
                json.dump({"version": CURVE_VERSION, "lux": [lx for lx, _ in BASE_NITS],
                           "stops": [round(v, 3) for v in self.off], "points": self.points,
                           "updated": int(time.time())}, f)
            os.replace(tmp, LEARNED)
        except OSError as e:
            log("autobright: cannot save %s: %s" % (LEARNED, e))
        return d


def hbm_enter(cfg):
    v = cfg.get("hbmLux", HBM_LUX)
    return float(v) if isinstance(v, (int, float)) and v > 0 else HBM_LUX


def hbm_level(lux, enter, normal, top):
    t = math.log(max(1.0, lux / enter)) / math.log(HBM_SPAN)
    return round(normal + min(1.0, t) * (top - normal))


class AutoBright:
    def __init__(self):
        self.bus = Gio.bus_get_sync(Gio.BusType.SYSTEM)
        self.proxy = Gio.DBusProxy.new_sync(
            self.bus, Gio.DBusProxyFlags.NONE, None, "net.hadess.SensorProxy",
            "/net/hadess/SensorProxy", "net.hadess.SensorProxy")
        self.proxy.connect("g-properties-changed", self.on_props)
        # iio-sensor-proxy forgets every claim when it restarts: claim again when it comes back
        self.proxy.connect("notify::g-name-owner", self.on_owner)
        self.panel = ssclight.PanelLight()
        self.curve = Curve()
        self.bl_dir, self.top = backlight()
        self.claimed = False
        self.reset_light()
        self.level = None          # last level written by us
        self.wanted = None         # the level we wanted at the last write, before the thermal cap (#142)
        self.cur = None            # ramp position, stops
        self.target = None         # stops (or None in HBM)
        self.short = None          # (lux, stops offset) short-term correction
        self.off_since = None      # monotonic time the panel went off
        self.sync_id = self.ramp_id = self.learn_id = self.user_id = self.retry_id = 0
        self.want_hint = False
        self.int_run, self.retried, self.untrusted = 0, False, False
        self.hint_at = -HINT_GAP
        self.user_level = None
        self.hbm_since = None      # monotonic time HBM was entered, None when not in HBM
        self.rest_until = 0.0      # no HBM before this monotonic time
        self.hbm_timer = 0
        self.monitors = []
        for path, cb in ((SETTINGS, self.on_change), (SCREEN, self.on_change), (USER, self.on_user)):
            try:
                m = Gio.File.new_for_path(path).monitor_file(Gio.FileMonitorFlags.NONE, None)
                m.connect("changed", cb)
                self.monitors.append(m)
            except GLib.Error:
                pass
        self.restore_owner()
        self.sync()

    def reset_light(self):
        self.amb = self.fast = self.slow = None
        self.t_last = self.up_since = self.down_since = None
        self.settle_until = 0.0

    # ---- state -----------------------------------------------------------------------------
    def on_change(self, *_):
        if not self.sync_id:      # one read after a burst of writes
            self.sync_id = GLib.timeout_add(300, self.sync_later)

    def sync_later(self):
        self.sync_id = 0
        self.sync()
        return False

    def call(self, name):
        try:
            self.proxy.call_sync(name, None, Gio.DBusCallFlags.NONE, -1)
            return True
        except GLib.Error:
            return False

    def sync(self):
        on = enabled()
        lit = screen_on()
        want = on and lit
        now = time.monotonic()
        if want and not self.claimed:
            if self.off_since is not None and now - self.off_since > SHORT_OFF_S:
                self.short = None
            self.off_since = None
            # The hint goes out with the first sample, when the sensor stream is surely running (sent
            # before the stream it was sometimes lost: one of 12 soak cycles read 1399 lux in a 10 lux room).
            # A screen-state flap (bin/power-key sleep) releases before any sample, so it sends nothing.
            # Samples until the hint and SETTLE after it are skipped.
            self.want_hint = True
            self.int_run, self.retried, self.untrusted = 0, False, False
            self.claimed = self.call("ClaimLight")
            self.reset_light()
            self.settle_until = now + 30.0    # until the hint is out (hint_now sets the real end)
            self.cur = self.target = None
            log("autobright: on, level %s, curve %d learned points" % (self.read_level(), self.curve.points))
        elif not want and self.claimed:
            self.call("ReleaseLight")
            self.claimed = False
            self.stop_ramp()
            self.want_hint = False
            self.off_since = now
            log("autobright: off (%s)" % ("screen off" if on else "setting off"))
        if not on:
            self.short = None
        if not want:
            self.leave_hbm(rest=False)

    def hint(self, retry=False):
        """Tell the DSP 'panel brightness 0' (one message; see the header). At most one per HINT_GAP s,
        one retry after 2 s, nothing while the SLPI is down, off with "alsBrightnessHint": false."""
        if not retry:
            if self.retry_id:
                return
            now = time.monotonic()
            if now - self.hint_at < HINT_GAP:
                return
            self.hint_at = now
        if not self.hint_on():
            return
        ok = self.panel.send(0)
        log("<7>autobright: light-level hint 0 %s%s" % ("sent" if ok else "failed", " (retry)" if retry else ""))
        if not ok and not retry:
            self.retry_id = GLib.timeout_add(2000, self.hint_retry)

    @staticmethod
    def hint_on():
        return settings().get("alsBrightnessHint", True) is True

    def hint_retry(self):
        self.retry_id = 0
        if self.claimed:
            self.hint(retry=True)
            self.settle_until = time.monotonic() + SETTLE
        return False

    def on_owner(self, *_):
        self.claimed = False
        if self.proxy.get_name_owner():
            self.sync()

    # ---- backlight -------------------------------------------------------------------------
    def read_level(self):
        """The backlight level now (any writer)."""
        if self.bl_dir is None:
            return NORMAL_MAX
        v = read_int(self.bl_dir + "/actual_brightness")
        return v if v is not None else NORMAL_MAX

    def write(self, level):
        level = max(1, min(self.top, int(level)))
        self.wanted = level
        cap = read_int(THERMAL_CAP)
        if cap:                    # thermald caps brightness: stay under it instead of ramping over it (#142)
            level = min(level, max(1, cap))
        if level == self.level:
            return
        self.level = level
        self.set_raw(level)
        self.settle_until = time.monotonic() + SETTLE

    def set_raw(self, level):
        try:
            self.bus.call_sync("org.freedesktop.login1", "/org/freedesktop/login1/session/auto",
                               "org.freedesktop.login1.Session", "SetBrightness",
                               GLib.Variant("(ssu)", ("backlight", os.path.basename(self.bl_dir or ""), level)),
                               None, Gio.DBusCallFlags.NONE, 2000, None)
        except GLib.Error:
            # bounded (#80): this runs on the main loop, a stuck brightnessctl froze every ramp and sensor update
            try:
                subprocess.run(["brightnessctl", "-q", "-c", "backlight", "set", str(level)], check=False, timeout=3)
            except (OSError, subprocess.SubprocessError) as e:
                print("autobright: brightnessctl failed: %s" % e, file=sys.stderr, flush=True)

    def restore_owner(self):
        """Once per boot, with auto off: put the owner's last slider level back (see the header). With the
        always-on view up, or idled's dim before the timeout, it goes where those keep the level to come back to."""
        if os.path.exists(RESTORED):
            return
        try:
            open(RESTORED, "w").close()
        except OSError:
            pass
        lvl = read_int(OWNER_LEVEL)
        if enabled() or not lvl or lvl <= 0:
            return
        lvl = min(lvl, NORMAL_MAX)
        if os.path.exists(SAVER_ON):
            cap = (SAVER_PCT * NORMAL_MAX + 50) // 100
            if lvl > cap:
                if not os.path.exists(SAVER_BRIGHT):
                    write_text(SAVER_BRIGHT, "%d\n" % round(lvl * 100 / NORMAL_MAX))
                lvl = cap
        for keeper in (os.path.join(RUN, "phone-aod"), os.path.join(RUN, "phone-idle-dim")):
            if os.path.exists(keeper):
                write_text(keeper, "%d\n" % lvl)
                log("autobright: owner's level %d put back (in %s)" % (lvl, os.path.basename(keeper)))
                return
        cur = read_int(self.bl_dir + "/brightness") if self.bl_dir else None   # actual_brightness is 0 while off
        if cur != lvl:
            self.set_raw(lvl)
            log("autobright: owner's level %d put back (boot level was %s)" % (lvl, cur))

    # ---- light -----------------------------------------------------------------------------
    def on_props(self, _proxy, changed, _invalidated):
        if "LightLevel" not in changed.unpack():
            return
        if not screen_on():
            self.sync()
            return
        if not self.claimed or not enabled():
            return
        v = self.proxy.get_cached_property("LightLevel")
        if v is None:
            return
        if self.wanted is not None and self.level is not None and self.hbm_since is None:
            cap = read_int(THERMAL_CAP)
            if min(self.wanted, cap or self.wanted) != self.level:
                self.write(self.wanted)        # the thermal cap came, moved or went: follow it
        now = time.monotonic()
        if self.want_hint:
            self.want_hint = False
            self.hint()
            self.settle_until = time.monotonic() + WAKE_SETTLE
            return
        if now < self.settle_until or self.retry_id:
            return
        raw = float(v.unpack())
        # Lost hint check. The low brightness algorithm reports fractions (9.44, 11.83), the high one whole
        # numbers (1399, 1431 in a 10 lux room). About one screen-on in eight the DSP stayed on the high one
        # although the hint was acknowledged (soak 2026-10-19). Three whole readings of 50 lux or more in a
        # row: one retry after 2 s; still so after it: hold the level until the screen goes off.
        self.int_run = self.int_run + 1 if raw >= 50 and raw == int(raw) else 0
        if self.int_run >= 3 and self.hint_on():
            if not self.retried:
                self.retried, self.int_run = True, 0
                log("autobright: light readings look uncompensated (%.0f lux), hint again in 2 s" % raw)
                self.retry_id = GLib.timeout_add(2000, self.hint_retry)
                return
            if not self.untrusted:
                log("autobright: light readings still uncompensated after the retry, level held")
            self.untrusted = True
        if self.untrusted:
            return
        if self.int_run:
            return                              # wait for the run to settle either way
        lux = max(0.0, raw - LEAK_LUX * 2.0 ** level_stops(self.read_level()))
        if self.amb is None:
            self.amb = self.fast = self.slow = lux
            self.t_last = now
            self.decide(first=True)
            return
        dt = max(0.0, now - self.t_last)
        self.t_last = now
        self.fast += (lux - self.fast) * (1.0 - math.exp(-dt / FAST_TAU))
        self.slow += (lux - self.slow) * (1.0 - math.exp(-dt / SLOW_TAU))
        changed = False
        if self.fast > self.amb * UP_RATIO + 1.0:
            self.up_since = self.up_since or now
            if now - self.up_since >= UP_HOLD:
                self.amb, changed = self.fast, True
        else:
            self.up_since = None
        if not changed and self.slow < self.amb * DOWN_RATIO - 1.0:
            self.down_since = self.down_since or now
            if now - self.down_since >= DOWN_HOLD:
                self.amb, changed = self.slow, True
        else:
            self.down_since = None
        if changed:
            self.up_since = self.down_since = None
            self.decide()

    def short_term(self):
        if self.short is None or self.amb is None:
            return 0.0
        if abs(lux_x(self.amb) - lux_x(self.short[0])) > SHORT_RANGE:
            log("autobright: light moved to %.0f lux, short-term correction dropped" % self.amb)
            self.short = None
            return 0.0
        return self.short[1]

    def decide(self, first=False):
        cfg = settings()
        normal = min(self.top, NORMAL_MAX)
        if self.hbm_allowed(self.amb, cfg):
            self.enter_hbm()
            self.stop_ramp()
            self.target = None
            self.cur = 0.0
            lvl = hbm_level(self.amb, hbm_enter(cfg), normal, self.top)
            log("autobright: %.0f lux -> HBM %d" % (self.amb, lvl))
            self.write(lvl)
            return
        self.leave_hbm(rest=False)
        self.target = self.curve.stops(self.amb) + self.short_term()
        lvl = stops_level(self.target)
        log("autobright: %.0f lux -> %d (%d%%)%s" % (self.amb, lvl, round(lvl * 100 / NORMAL_MAX),
                                                     ", short-term %+.2f stops" % self.short[1] if self.short else ""))
        if first or self.cur is None:
            # from the level the wake restored (the one before sleep): ramp, don't jump
            now_lvl = self.read_level()
            if 0 < now_lvl <= NORMAL_MAX and self.hbm_since is None:
                self.cur = level_stops(now_lvl)
                self.level = now_lvl
                self.start_ramp()
            else:
                self.cur = self.target
                self.write(lvl)
        else:
            self.start_ramp()

    # ---- ramp ------------------------------------------------------------------------------
    def start_ramp(self):
        if not self.ramp_id:
            self.ramp_t = time.monotonic()
            self.ramp_id = GLib.timeout_add(RAMP_MS, self.ramp_step)

    def stop_ramp(self):
        if self.ramp_id:
            GLib.source_remove(self.ramp_id)
            self.ramp_id = 0

    def ramp_step(self):
        if self.target is None or self.cur is None or not self.claimed or not screen_on():
            self.ramp_id = 0         # not while the always-on view or screen-off takes over (it owns the level)
            return False
        now = time.monotonic()
        dt, self.ramp_t = now - self.ramp_t, now
        if self.target > self.cur:
            self.cur = min(self.target, self.cur + UP_RATE * dt)
        else:
            self.cur = max(self.target, self.cur - DOWN_RATE * dt)
        self.write(stops_level(self.cur))
        if self.cur == self.target:
            self.ramp_id = 0
            return False
        return True

    # ---- the owner's corrections -----------------------------------------------------------
    def on_user(self, _m, _f, _o, event):
        if event not in (Gio.FileMonitorEvent.CHANGED, Gio.FileMonitorEvent.CREATED,
                         Gio.FileMonitorEvent.CHANGES_DONE_HINT):
            return
        lvl = read_int(USER)
        if lvl is not None and lvl > 0 and lvl != read_int(OWNER_LEVEL):
            write_text(OWNER_LEVEL, "%d\n" % lvl)      # kept for the next boot (restore_owner)
        if lvl is None or lvl <= 0 or not self.claimed or self.amb is None or self.hbm_since is not None:
            return
        self.stop_ramp()
        self.level = self.wanted = lvl         # the slider wrote it already
        self.settle_until = time.monotonic() + SETTLE
        self.cur = self.target = level_stops(lvl)
        self.short = (self.amb, self.target - self.curve.stops(self.amb))
        self.user_level = lvl
        if self.learn_id:
            GLib.source_remove(self.learn_id)
        self.learn_id = GLib.timeout_add(LEARN_DELAY, self.learn)

    def learn(self):
        self.learn_id = 0
        if self.user_level is None or self.amb is None:
            return False
        want = level_stops(self.user_level)
        d = self.curve.learn(self.amb, want)
        self.short = (self.amb, want - self.curve.stops(self.amb))
        log("autobright: owner set %d at %.0f lux (%+.2f stops from the curve), learned; short-term %+.2f"
            % (self.user_level, self.amb, d, self.short[1]))
        self.user_level = None
        return False

    # ---- HBM ------------------------------------------------------------------------------
    def hbm_allowed(self, lux, cfg):
        if self.top <= NORMAL_MAX or cfg.get("autoBrightnessHbm", True) is not True:
            return False
        need = hbm_enter(cfg) * (HBM_EXIT if self.hbm_since is not None else 1.0)
        if lux < need or time.monotonic() < self.rest_until:
            return False
        return thermal_gear() < HBM_GEAR       # read only when the light asks for HBM

    def enter_hbm(self):
        if self.hbm_since is None:
            self.hbm_since = time.monotonic()
            self.arm(HBM_MAX_S, self.hbm_expired)

    def leave_hbm(self, rest):
        if self.hbm_timer:
            GLib.source_remove(self.hbm_timer)
            self.hbm_timer = 0
        if self.hbm_since is not None and rest:
            self.rest_until = time.monotonic() + HBM_REST_S
            self.arm(HBM_REST_S, self.rest_over)
        self.hbm_since = None

    def arm(self, secs, cb):
        if self.hbm_timer:
            GLib.source_remove(self.hbm_timer)
        self.hbm_timer = GLib.timeout_add_seconds(secs, cb)

    def hbm_expired(self):
        self.hbm_timer = 0
        self.leave_hbm(rest=True)
        if self.claimed and self.amb is not None:
            self.cur = None
            self.decide()
        return False

    def rest_over(self):
        self.hbm_timer = 0
        if self.claimed and self.amb is not None:
            self.decide()
        return False


def show_curve():
    c = Curve()
    print("lux     base  learned  level  percent   (%d learned points, %s)" % (c.points, LEARNED))
    for lux in (0, 1, 3, 10, 30, 50, 100, 200, 300, 500, 1000, 3000, 10000):
        b = interp(lux_x(lux), list(zip(KNOTS, BASE)))
        s = c.stops(lux)
        lvl = stops_level(s)
        print("%-7d %5.2f  %+6.2f  %5d  %5.1f%%" % (lux, b, s - b, lvl, lvl * 100 / NORMAL_MAX))


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "curve":
        show_curve()
        sys.exit(0)
    if len(sys.argv) > 1 and sys.argv[1] == "reset":
        try:
            os.unlink(LEARNED)
        except FileNotFoundError:
            pass
        print("learned curve cleared; restart phone-autobright to drop it from the running service")
        sys.exit(0)
    # Keep a reference. An unreferenced instance is freed at once, and with it the file monitors
    # (their inotify watches go) and the sensor proxy with its signal handlers: the service then
    # sat idle and never followed the light (found 2026-10-19, the panel stuck at 95% indoors).
    app = AutoBright()
    GLib.MainLoop().run()
