#!/usr/bin/python3
"""phone-thermald: the comfort and battery-heat policy (user service). The kernel keeps the silicon safe.

Split of work (details and sources: docs/POWER.md "Thermal", kernel/drafts/thermal/README.md):

  kernel (DT)   hardware protection with stock's numbers: the xo-therm and PMIC trips, the GPU and CPU
                junction trips, the firmware limiter (dcvsh). Nothing here duplicates that.
  this daemon   what stock's userspace does with the shell (skin) temperature: a ladder of "gears"
                from OnePlus's own sys_thermal_control_config.xml, one gear per degree above 35 C,
                that steps CPU, GPU, brightness and background work down as the phone warms.

Skin temperature. This phone has no surface sensor. Stock fits one from several thermistors inside
horae (its config is encrypted, so the weights are not readable). Ours is a low-passed blend of the
battery (it sits behind the back cover and follows what the hand feels, and stock uses it directly for
its high-temperature protection), the hot-pocket thermistor (the one stock's charger driver names
skin_temp_chan), and the two board thermistors next to the SoC. The blend sums to 1, so at rest every
sensor and the estimate agree. The weights and the 120 s time constant are ours (tools/perf/thermalrun.sh
logs show why the SoC-side sensors get little weight: they run 10 to 15 C above the battery in a game).

Gear = floor(T - 35), T = the higher of the battery and the skin estimate. Inferred from four stock
numbers that all line up with a gear (sys_thermal_config.xml preheat 40 and heat 44 C, sys_high_temp_protect
first step 46 and threshold 49 C = gears 5, 9, 11, 14). Gears step up at once, down one at a time after
the reading has stayed 2 C below the gear's mark (stock's first step is 46 in, 44 out) for 30 s.

What a gear asks for comes from stock's tables: the cpu level 0..9, gpu level 1..4, brightness level
0..11 and background restriction level per gear, one table for ordinary apps (stock's default scene) and
one for games (stock's PUBG and Honor of Kings entries: no cap until 45 C). A game is a foreground
window of class gamescope, steam_app_*, hl_linux or *.exe (docs/STEAM.md). The percentages a cpu or gpu
level stands for are ours: stock keeps that table in its perf HAL, which is not in the configuration files.

Applying it: bin/power-profile thermal L B P G (percent caps per cluster, GPU), memd `hot N` (0..3
from the restriction level: 1 = allow list ignored, 2 = inhibitors ignored too, 3 = same), a brightness
cap (3 percent per stock brightness level, restored when the gear drops), one notification.
The gear is also written to $XDG_RUNTIME_DIR/phone-thermal-gear for other daemons.

Cost: nothing runs for it with the screen off on battery at gear 0 except one sysfs pass every 120 s;
20 s with the screen on or a charger in; 10 s while a gear is active. All reads are sysfs.

Override in ~/.local/share/phone/thermal.json: {"offset": 0.0, "tau": 120, "hyst": 2.0,
"weights": {"battery": .6, "hot-pocket": .3, "skin-msm": .05, "wide-rfc": .05}}.
Turn it off with "thermalPolicy": false in settings.json (read every tick).

  thermald.py          run the service
  thermald.py once     print the readings, the estimate, the gear and the caps; change nothing
"""
import glob
import json
import math
import os
import re
import signal
import subprocess
import sys
import time

HOME = os.path.expanduser("~")
RUN = os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid()
SETTINGS = os.path.join(HOME, ".local/share/phone/settings.json")
CONF = os.path.join(HOME, ".local/share/phone/thermal.json")
PHONE = os.path.join(HOME, "phone")
POWER_PROFILE = os.path.join(PHONE, "bin/power-profile")
MEMD = os.path.join(PHONE, "shell/memd.py")
NOTIFY = os.path.join(PHONE, "bin/notify")
BAT = "/sys/class/power_supply/qcom-battmgr-bat"
SCREEN = os.path.join(RUN, "phone-screen")
BRIGHT_FILE = os.path.join(RUN, "phone-thermal-bright")   # "<owner's percent> <percent we set>" while capped
CAP_FILE = os.path.join(RUN, "phone-thermal-bright-cap")   # raw backlight cap, read by autobright.py (#142)
GEAR_FILE = os.path.join(RUN, "phone-thermal-gear")
GAME_FILE = os.path.join(RUN, "phone-game")   # "PID CLASS" while a Steam game is in front (bin/phone-steam-touch)

GEAR_BASE = 35.0       # gear = floor(T - 35)
HYST = 2.0             # C below a gear's mark before it can be left
COOL_HOLD = 30.0       # seconds the reading must stay below the exit mark, per gear
TAU = 120.0            # seconds, low pass of the skin estimate
NOTIFY_GAP = 600.0
# kernel thermal zone type -> weight in the skin estimate; "battery" is the battery temperature.
# Weight 0: read and printed (thermald.py once, for calibration, #366) but not in the estimate. The sub board
# and PA3 zones come with kernel draft T7.
WEIGHTS = {"battery": 0.60, "hot-pocket-thermal": 0.30, "skin-msm-thermal": 0.05, "wide-rfc-thermal": 0.05,
           "sub-board-thermal": 0.0, "pa3-thermal": 0.0}

# Stock's gear tables (odm /etc/temperature_profile/sys_thermal_control_config.xml, default and the
# PUBG entry): gear -> (cpu level, gpu level, background restriction, brightness level). -1 = no cap.
# A gear not listed takes the entry of the next lower listed gear; above the last it keeps the last.
DEFAULT_TABLE = {
    3: (-1, -1, 0, 0), 5: (1, -1, 0, 0), 6: (1, -1, 0, 0), 7: (1, -1, 0, 2), 8: (2, -1, 0, 2),
    9: (4, -1, 1, 4), 10: (5, -1, 1, 6), 11: (6, 3, 4, 8), 12: (7, 3, 4, 11), 14: (9, 4, 5, 11),
}
# The game table's GPU column is OURS from gear 10: stock's single step to level 3 at gear 11 took the GPU
# from 900 to 439 MHz in one go (sustained Portal 60 -> 39 fps, steam-1104.md). Levels 5-7 step down one
# or two OPPs per gear instead (765, 710, 580), so the gear settles where the heat balances and fps falls
# gradually. Gear 13 keeps stock's 439 MHz: in that run 439 (about 6 W) still let the gear creep from 11 to
# 12, so nothing above it may sit at 13, or the phone climbs to gear 14's hard step (324 MHz, CPU at 30%).
GAME_TABLE = {
    3: (-1, -1, 0, 0), 5: (-1, -1, 0, 0), 7: (-1, -1, 0, 2), 9: (-1, -1, 1, 4), 10: (0, 5, 1, 6),
    11: (1, 6, 4, 8), 12: (3, 7, 4, 11), 13: (3, 3, 4, 11), 14: (9, 4, 5, 11),
}
# What a cpu level means: percent of the policy maximum for A510 (policy0), A710 (4), X2 (7). OURS.
CPU_PCT = {
    -1: (100, 100, 100), 0: (100, 92, 90), 1: (100, 85, 82), 2: (100, 78, 75), 3: (100, 72, 68),
    4: (100, 66, 62), 5: (95, 60, 56), 6: (90, 54, 50), 7: (85, 48, 44), 8: (80, 42, 38), 9: (75, 34, 30),
}
# OURS. power-profile takes the highest OPP at or below the percent of the top OPP (900 MHz on the 10T):
# 85 -> 765, 70 -> 580, 55 -> 439, 40 -> 324; game steps 5-7: 85 -> 765, 79 -> 710, 65 -> 580.
GPU_PCT = {-1: 100, 1: 85, 2: 70, 3: 55, 4: 40, 5: 85, 6: 79, 7: 65}
BRIGHT_STEP = 3        # percent of brightness per stock brightness level
GAME_CLASS = re.compile(r"^(gamescope|steam_app_\d+|hl_linux)$|\.exe$", re.I)


def log(*a):
    print(*a, flush=True)


def read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def cfg_setting(key, default):
    try:
        with open(SETTINGS) as f:
            v = json.load(f).get(key, default)
        return default if v is None else v
    except (OSError, ValueError):
        return default


def load_conf():
    """(weights, tau, hyst, offset) with thermal.json applied."""
    w, tau, hyst, off = dict(WEIGHTS), TAU, HYST, 0.0
    try:
        with open(CONF) as f:
            c = json.load(f)
    except (OSError, ValueError):
        c = {}
    if isinstance(c.get("tau"), (int, float)) and c["tau"] > 0:
        tau = float(c["tau"])
    if isinstance(c.get("hyst"), (int, float)) and c["hyst"] >= 0:
        hyst = float(c["hyst"])
    if isinstance(c.get("offset"), (int, float)):
        off = float(c["offset"])
    if isinstance(c.get("weights"), dict):
        for k, v in c["weights"].items():
            if isinstance(v, (int, float)) and v >= 0:
                w[k] = float(v)
    return w, tau, hyst, off


def zone_files(types):
    out = {}
    for tz in glob.glob("/sys/class/thermal/thermal_zone*"):
        typ = read(tz + "/type") or ""
        if typ in types:
            out[typ] = tz + "/temp"
    return out


def num_c(path, scale):
    v = read(path)
    try:
        c = int(v) / scale
    except (TypeError, ValueError):
        return None
    return c if -40.0 < c < 200.0 else None


def table_entry(table, gear):
    best = (-1, -1, 0, 0)
    for g in sorted(table):
        if g <= gear:
            best = table[g]
    return best


def gear_of(temp, base=GEAR_BASE):
    return max(0, int(math.floor(temp - base)))


def caps_for(entry):
    """(percent caps little big prime gpu, memd hot level, brightness cap percent or None)."""
    cpu, gpu, restrict, bright = entry
    l, b, p = CPU_PCT.get(cpu, CPU_PCT[9] if cpu > 9 else CPU_PCT[-1])
    g = GPU_PCT.get(gpu, GPU_PCT[4] if gpu > 7 else GPU_PCT[-1])
    hot = 0 if restrict <= 0 else 1 if restrict < 4 else 2 if restrict < 5 else 3
    cap = 100 - BRIGHT_STEP * bright if bright > 0 else None
    return (l, b, p, g), hot, cap


def run(argv, timeout=10):
    try:
        subprocess.run(argv, timeout=timeout, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        pass


def game_in_front():
    """bin/phone-steam-touch's hint (it also counts a game found by Steam's cgroup, whatever its class), else the
    focused window's class."""
    h = read(GAME_FILE)
    if h:
        return True
    return bool(GAME_CLASS.search(hypr_class()))


def hypr_class():
    """Class of the focused window, or "" (one hyprctl call, only made with the screen on)."""
    try:
        sig = sorted(glob.glob(os.path.join(RUN, "hypr", "*")), key=os.path.getmtime)[-1].rsplit("/", 1)[1]
        env = dict(os.environ, XDG_RUNTIME_DIR=RUN, HYPRLAND_INSTANCE_SIGNATURE=sig)
        out = subprocess.run(["hyprctl", "-j", "activewindow"], capture_output=True, text=True,
                             timeout=2, env=env).stdout
        return (json.loads(out or "{}") or {}).get("class") or ""
    except Exception:
        return ""


# Brightness percent is of the panel's normal maximum, DBV 3515 (#376). Levels above it are the high
# brightness range (panel 0004 exposes max_brightness 4095); a cap in percent must never land there.
BRIGHT_NORMAL_MAX = 3515


def _backlight():
    """(raw level, the level that is 100 percent) or None."""
    try:
        out = subprocess.run(["brightnessctl", "-m", "-c", "backlight"], capture_output=True,
                             text=True, timeout=3).stdout.strip().split(",")
        raw, mx = int(out[2]), int(out[4])
        return raw, min(mx, BRIGHT_NORMAL_MAX) if mx > 0 else BRIGHT_NORMAL_MAX
    except Exception:
        return None


def boottime():
    return time.clock_gettime(time.CLOCK_BOOTTIME)


def write_file(path, text):
    try:
        with open(path, "w") as f:
            f.write(text + "\n")
    except OSError:
        pass


def brightness():
    b = _backlight()
    return None if b is None else min(100, (b[0] * 100 + b[1] // 2) // b[1])


def set_brightness(pct):
    b = _backlight()
    norm = b[1] if b else BRIGHT_NORMAL_MAX
    run(["brightnessctl", "-q", "-c", "backlight", "set", str(max(1, (int(pct) * norm + 50) // 100))],
        timeout=3)


class Thermald:
    def __init__(self):
        self.gear = 0
        self.table_name = "default"
        self.below_since = None
        self.last_notify = -1e9
        self.est = None
        self.est_at = None
        self.last_tick = None          # CLOCK_BOOTTIME of the last tick
        self.applied = None            # (caps, hot) last pushed
        self.weights, self.tau, self.hyst, self.offset = load_conf()
        self.zones = zone_files(set(WEIGHTS))
        log("started; zones: " + ", ".join(sorted(self.zones)))

    # ---- readings -------------------------------------------------------------------------
    def readings(self):
        r = {}
        t = num_c(BAT + "/temp", 10.0)
        if t is not None:
            r["battery"] = t
        for typ, f in self.zones.items():
            t = num_c(f, 1000.0)
            if t is not None:
                r[typ] = t
        return r

    def skin(self, r, now):
        """Low-passed blend of the available sensors (weights renormalised over what is there)."""
        used = {k: w for k, w in self.weights.items() if k in r and w > 0}
        tot = sum(used.values())
        if not tot:
            return None
        x = sum(r[k] * w for k, w in used.items()) / tot + self.offset
        if self.est is None:
            self.est = x
        else:
            a = 1.0 - math.exp(-max(0.0, now - self.est_at) / self.tau)
            self.est += a * (x - self.est)
        self.est_at = now
        return self.est

    def reference(self, r, now):
        sk = self.skin(r, now)
        vals = [v for v in (r.get("battery"), sk) if v is not None]
        return (max(vals) if vals else None), sk

    # ---- gear -----------------------------------------------------------------------------
    def target_gear(self, temp):
        up = gear_of(temp)
        hold = gear_of(temp + self.hyst)           # still at or above the exit mark of that gear
        return max(up, min(self.gear, hold))

    def apply(self, gear, table_name, temp):
        old = self.gear
        self.gear, self.table_name = gear, table_name
        table = GAME_TABLE if table_name == "game" else DEFAULT_TABLE
        caps, hot, bcap = caps_for(table_entry(table, gear))
        if self.applied != (caps, hot):
            log("gear %d -> %d (%s) T=%.1f caps %s hot %d bright %s" % (old, gear, table_name, temp, caps, hot, bcap))
            run([POWER_PROFILE, "thermal"] + [str(c) for c in caps])
            run([sys.executable, MEMD, "ctl", "hot", str(hot)])
            self.applied = (caps, hot)
        try:
            with open(GEAR_FILE, "w") as f:
                f.write("%d\n" % gear)
        except OSError:
            pass
        self.apply_brightness(bcap)
        now = boottime()
        if gear >= 11 and gear > old and now - self.last_notify > NOTIFY_GAP and os.path.exists(NOTIFY):
            self.last_notify = now
            hotter = gear >= 14
            run([NOTIFY, "-a", "Thermal", "-t", "20000", "Phone is " + ("very hot" if hotter else "warm"),
                 "Performance is reduced and background apps are paused until it cools down."])

    def apply_brightness(self, cap):
        """cap: percent, or None to lift it. While capped the raw cap is in CAP_FILE, so auto-brightness clamps its own
        writes to it instead of ramping over it. Lifting it puts the owner's level back only if the screen still shows
        the level written here (the owner did not move it), and never with auto-brightness on: it sets its own (#142)."""
        if cap is not None:
            b = _backlight()
            norm = b[1] if b else BRIGHT_NORMAL_MAX
            write_file(CAP_FILE, str(max(1, (int(cap) * norm + 50) // 100)))
            cur = brightness()
            if cur is not None and cur > cap:
                owner = (read(BRIGHT_FILE) or "").split()[:1] or [str(cur)]
                write_file(BRIGHT_FILE, "%s %d" % (owner[0], cap))
                set_brightness(cap)
            return
        for f in (CAP_FILE,):
            try:
                os.unlink(f)
            except OSError:
                pass
        if not os.path.exists(BRIGHT_FILE):
            return
        parts = (read(BRIGHT_FILE) or "").split()
        try:
            os.unlink(BRIGHT_FILE)
        except OSError:
            pass
        if len(parts) != 2 or not all(p.isdigit() for p in parts) or cfg_setting("autoBrightness", False) is True:
            return
        cur = brightness()
        if cur is not None and abs(cur - int(parts[1])) <= 1:
            set_brightness(int(parts[0]))

    def clear(self):
        self.gear = 0
        self.applied = None
        run([POWER_PROFILE, "thermal", "0"])
        run([sys.executable, MEMD, "ctl", "hot", "0"])
        self.apply_brightness(None)
        try:
            os.unlink(GEAR_FILE)
        except OSError:
            pass
        self.applied = (None, 0)

    # ---- the loop -------------------------------------------------------------------------
    def tick(self):
        if cfg_setting("thermalPolicy", True) is not True:
            if self.applied and self.applied != (None, 0):
                self.clear()
            return 60.0
        self.weights, self.tau, self.hyst, self.offset = load_conf()
        # CLOCK_BOOTTIME: monotonic stops in suspend, so a phone locked hot and woken cool an hour later kept its old
        # estimate and stepped down one gear per 30 s hold, 4-5 min capped (#142). After a gap of several tau the old
        # state says nothing: start the estimate from the current readings and go straight to the target gear.
        now = boottime()
        stale = self.last_tick is not None and now - self.last_tick > 3 * self.tau
        self.last_tick = now
        if stale:
            self.est = None
        r = self.readings()
        temp, _sk = self.reference(r, now)
        if temp is None:
            return 60.0
        screen = (read(SCREEN) or "on") == "on"
        charging = (read(BAT + "/status") or "") == "Charging"
        tgt = self.target_gear(temp)
        # the two tables only differ from gear 5; below that nothing needs the window class (no hyprctl call)
        if screen and max(tgt, self.gear) >= 4:
            table_name = "game" if game_in_front() else "default"
        else:
            table_name = "default"
        if tgt > self.gear or (stale and tgt < self.gear):
            self.below_since = None
            self.apply(tgt, table_name, temp)
        elif tgt < self.gear:
            if self.below_since is None:
                self.below_since = now
            elif now - self.below_since >= COOL_HOLD:
                self.below_since = now             # one gear per hold period
                self.apply(self.gear - 1, table_name, temp)
            elif table_name != self.table_name:
                self.apply(self.gear, table_name, temp)
        else:
            self.below_since = None
            if table_name != self.table_name or self.applied is None:
                self.apply(self.gear, table_name, temp)
        if self.gear > 0:
            return 10.0
        return 20.0 if (screen or charging) else 120.0

    def run(self):
        # Sleep the whole interval (no 1 s wakeups); a signal ends the sleep through SystemExit
        # and the finally clause lifts the caps.
        def bye(*_):
            raise SystemExit(0)
        signal.signal(signal.SIGTERM, bye)
        signal.signal(signal.SIGINT, bye)
        try:
            while True:
                time.sleep(self.tick())
        finally:
            if self.applied and self.applied != (None, 0):
                self.clear()


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "once":
        d = Thermald()
        r = d.readings()
        temp, sk = d.reference(r, boottime())
        g = gear_of(temp) if temp is not None else 0
        screen = (read(SCREEN) or "on") == "on"
        cls = hypr_class() if screen else ""
        name = "game" if GAME_CLASS.search(cls) else "default"
        caps, hot, bcap = caps_for(table_entry(GAME_TABLE if name == "game" else DEFAULT_TABLE, g))
        print(json.dumps({"readings": r, "skin_estimate": sk, "reference": temp, "gear": g, "table": name,
                          "window_class": cls, "caps_little_big_prime_gpu": caps, "memd_hot": hot,
                          "brightness_cap": bcap}, indent=1))
    else:
        Thermald().run()
