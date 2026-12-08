#!/usr/bin/python3
"""phone-idled: screen timeout, doze and automatic battery saver (user service).

Event driven. One GLib timer is armed at a time and no timer runs while nothing can happen
(screen off with sleep disabled, or screen timeout set to never).

  Screen timeout   While the screen is on, the touchscreen, power key and volume keys are read
                   (raw evdev, no grab), and so are keyboards, mice and phone-touch's test device,
                   also when they appear later (inotify on /dev/input). After `screenTimeout` seconds without input (default 60,
                   0 = never) the screen dims for the last 8 s, then `bin/power-key sleep` turns it
                   off exactly like a power-key press (lock, home, dpms off). An "idle" inhibitor
                   from an app (a video player) postpones it; the shell's own agent-turn inhibitor
                   (who=phone-shell) does not, a turn runs fine with the screen off.
  Doze             On by default ("autoSleep": false turns it off). `dozeGrace` seconds (default 5)
                   after the screen went off the phone suspends. It is the one place that
                   suspends: bin/power-key and bin/aod only turn the screen off. A "sleep"
                   inhibitor (agent turn, download) postpones it and it is retried every 30 s.
                   An open ssh session holds it ("holdWhileSsh", default true) so a development
                   session is not cut, and so does a connected charger ("holdWhileCharging",
                   default true: charger power is free, charging and the USB port temperature
                   watch keep running, and the Mac's USB link stays up). Audible playback and
                   any running capture (a recording) hold it; a stream that only plays silence
                   (a web page's idle AudioContext) does not once two probes 20 s apart heard
                   nothing (audio_probe.py). With no hold left it still waits (up to 30 s) until
                   the LPASS SoundWire masters have runtime-suspended: suspending while one is
                   active (the 3 s after an audio stream closes) leaves its MCLK on and the SoC
                   reaches no deep sleep for the whole suspend (2026-10-17). After every wake
                   that leaves the screen off it suspends again `dozeAwake` seconds later
                   (default 20), or 3 s later when phone-resume says the RTC alarm woke it
                   (/run/phone-wake, #142: alarmd and wake timers hold inhibitors).
  Sleep stats      $XDG_RUNTIME_DIR/phone-doze.json: since boot, the seconds the screen was off,
                   the seconds asleep (CLOCK_BOOTTIME minus CLOCK_MONOTONIC) and the seconds each
                   hold kept the phone awake, and the battery level lost while the screen was
                   off on battery (`battOff`: percent and seconds, from the level at each screen
                   off and on). Settings > Battery shows it (batterydetails.mjs).
                   Written on screen changes and doze ticks only.
  Battery saver    At or below 20 percent on battery, Battery saver turns itself on through
                   POST /api/power; it turns off again when a charger is connected. Opt out with
                   "autoSaver": false. Checked when the screen turns on. That it was turned on here is
                   kept in AUTO_SAVER_FILE: in memory only (before 2026-11-18) a reboot or a restart of
                   this service forgot it, and the saver, with its 40 percent brightness, stayed on for good.
  Refresh rate     While the screen is on, the touchscreen raises the panel to its mode's rate and
                   `refreshHold` seconds (default 2) after the last touch it drops to 60 Hz, seamlessly
                   (kernel panel attribute `refresh`, no modeset). Games (class steam_app_*) are capped at
                   60. Policy in refreshgov.py; "adaptiveRefresh": false keeps the mode's rate.

Settings come from ~/.local/share/phone/settings.json (read again at every decision).
Screen state comes from $XDG_RUNTIME_DIR/phone-screen (on, aod, off), written by bin/power-key
and bin/aod. A missing file counts as on.
"""
import glob
import ipaddress
import json
import os
import struct
import subprocess
import time

import audio_probe as AP
import refreshgov as RG

import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

HOME = os.path.expanduser("~")
SETTINGS = os.path.join(HOME, ".local/share/phone/settings.json")
RUN = os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid()
SCREEN = os.path.join(RUN, "phone-screen")
MODESET = os.path.join(RUN, "phone-modeset")   # touched by rotate.py and power-profile after a modeset (#357)
BUSY = os.path.join(RUN, "phone-refresh-busy")  # seconds a running motion still needs the full rate (phone-shell)
SOON = os.path.join(RUN, "phone-refresh-soon")  # a motion without a finger is about to start (phone-server, #581)
PHONE = os.path.join(HOME, "phone")
POWER_KEY = os.path.join(PHONE, "bin/power-key")
BAT = "/sys/class/power_supply/qcom-battmgr-bat"
PSY = "/sys/class/power_supply"
SILENT_CONFIRM = 20
API = "http://127.0.0.1:7777"


def api_header_args():
    # curl arguments for phone-server's per-boot token (docs/API.md "Token"): the header file, so the token is not in
    # the command line. Nothing when the file is missing (the server answers as before in its log mode).
    f = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-header")
    return ["-H", "@" + f] if os.access(f, os.R_OK) else []
DIM_FILE = os.path.join(RUN, "phone-idle-dim")
# Written by anything the owner uses without touching the screen (the voice assistant at the start and end
# of a session): the screen timeout starts over, as input does. Android's ON_AFTER_RELEASE, as a file.
ACTIVITY = os.path.join(RUN, "phone-activity")
DOZE_FILE = os.path.join(RUN, "phone-doze.json")
# Screen-off drain on battery survives reboots (a crash during a suspend lost the first night's numbers)
BATT_OFF_FILE = os.path.join(HOME, ".local/share/phone/battery-off.json")
AUTO_SAVER_FILE = os.path.join(HOME, ".local/share/phone/auto-saver")   # exists while Battery saver is ours
WAKE_FILE = "/run/phone-wake"   # written by the phone-resume sleep hook
# Always-on view through suspend (aod2, 2026-11-18, issue #894): the panel keeps its last frame in lp1 while the SoC
# sleeps (kernel 0163/0164: doze_suspend, msm.dsi_suspend_ulps). Before each such suspend idled arms the RTC for the
# next minute (udev 84-phone-power.rules makes wakealarm group input), and after the wake `bin/aod tick` draws the
# new minute; then it sleeps again.
RTC_WAKE = "/sys/class/rtc/rtc0/wakealarm"
AOD = os.path.join(PHONE, "bin/aod")
DIM_LEAD = 8          # seconds of dimmed screen before it turns off
SAVER_ON, SAVER_OFF = 20, 25
INPUT_NAMES = ("Touchscreen", "pmic_pwrkey", "pmic_resin", "gpio-keys", "volume", "phone-touch")
TOUCH_NAMES = ("Touchscreen", "phone-touch")    # phone-touch: the uinput device of the test tool
EV = struct.Struct("llHHi")


def mono():
    return time.monotonic()


def boot():
    """Seconds since boot including time asleep."""
    return time.clock_gettime(time.CLOCK_BOOTTIME)


def asleep_total():
    """Seconds the phone has spent suspended since boot."""
    return max(0.0, time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic())


_cfg = {"stamp": None, "data": {}}


def cfg(key, default):
    # settings.json is about 25 KB (the Home Screen layout lives in it) and the refresh policy asks on every touch
    # event: parsed again only when the file changed, not 2 to 3 times per event (2.5 ms of an A510 every 8 ms of a
    # drag, frame-wake lane 2026-10-22)
    try:
        st = os.stat(SETTINGS)
        stamp = (st.st_ino, st.st_mtime_ns, st.st_size)
        if stamp != _cfg["stamp"]:
            with open(SETTINGS) as f:
                _cfg["data"] = json.load(f)
            _cfg["stamp"] = stamp
        v = _cfg["data"].get(key, default) if isinstance(_cfg["data"], dict) else default
        return default if v is None else v
    except (OSError, ValueError):
        return default


def num_cfg(key, default):
    """A numeric setting; a value that is not a number (agents edit settings.json) gives the default instead of an
    exception that crash-looped idled every 5 s with no screen timeout and no suspend (#142)."""
    v = cfg(key, default)
    if isinstance(v, bool):
        return default
    try:
        return int(float(v))
    except (TypeError, ValueError, OverflowError):
        return default


def screen_state():
    try:
        with open(SCREEN) as f:
            return f.read().strip() or "on"
    except OSError:
        return "on"


def aod_dozes():
    """The always-on view may sleep with the SoC: the panel is in lp1 (sysfs aod 1 or 2) and the kernel keeps it
    powered through s2idle (doze_suspend 1). bin/aod sets both only when the kernel has them."""
    for d in glob.glob("/sys/bus/mipi-dsi/devices/*"):
        if read(d + "/doze_suspend") == "1" and read(d + "/aod") in ("1", "2"):
            return True
    return False


def arm_minute_wake():
    """RTC alarm at the next minute boundary (plus 1 s: the PMIC RTC has 1 s steps). False when it can't.
    The PMIC RTC does not run on wall time (it reads 1970 here; the kernel keeps the offset), so the alarm is written
    relative ("+N" seconds from the RTC's own now) and read back against since_epoch. An absolute wall-clock epoch
    armed an alarm 56 years out: the 15:12 test on 2026-11-18 slept 22 min with the AOD clock frozen."""
    rtc = os.path.dirname(RTC_WAKE)
    at = time.time() // 60 * 60 + 61
    if at - time.time() < 8:
        at += 60
    secs = max(2, int(round(at - time.time())))
    try:
        with open(RTC_WAKE, "w") as f:
            f.write("0")
        with open(RTC_WAKE, "w") as f:
            f.write("+%d" % secs)
        got = int(read(RTC_WAKE) or 0) - int(read(os.path.join(rtc, "since_epoch")) or 0)
    except (OSError, ValueError) as e:
        print("idled: aod: can't arm the RTC (%s)" % getattr(e, "strerror", e), flush=True)
        return False
    if not 1 <= got <= secs + 2:
        print("idled: aod: RTC alarm reads %d s out, wanted %d: not sleeping with the AOD" % (got, secs), flush=True)
        return False
    return True


def screen_state_at_start():
    """screen_state(), corrected from the panel once at start. A new Hyprland (a session restart, a crash restart by
    phone-hyprland) comes up with the panel lit, but $RUN/phone-screen still holds the "off" of the last power-key
    press, and `power-key wake` writes nothing while the panel is already on. idled then took the lit screen for off:
    no 60 Hz drop (the panel stayed at 120 Hz) and no screen timeout until a power-key press (issue #883a10ab,
    2026-11-02). The DRM connector's dpms is the truth (power-key's panel_off_wait reads the same file); the
    always-on view keeps the panel on too, so phone-aod wins."""
    s = screen_state()
    if s == "on" or os.path.exists(os.path.join(RUN, "phone-aod")):
        return s
    lit = any((read(p) or "").strip() == "On" for p in glob.glob("/sys/class/drm/card*-DSI-*/dpms"))
    if lit:
        try:
            with open(SCREEN, "w") as f:
                f.write("on\n")
        except OSError:
            pass
        print("idled: phone-screen said %s but the panel is on: on" % s, flush=True)
        return "on"
    return s


# The charger caps its input at 35 and 37 C battery only while the screen is on, as stock
# (qcom_battmgr patch 0041; the udev rule 70-ovaltine-charging.rules makes the file ours).
CHG_SCREEN = "/sys/module/qcom_battmgr/parameters/oplus_screen_on"


def keyboard_or_mouse(node):
    """udev's test: a keyboard has the first 32 key codes (Esc, digits, Q to D), a mouse REL_X and
    REL_Y. Read from sysfs, which is complete when the node appears (udev's database may not be)."""
    def low(kind):           # lowest word of a capability bitmap (sysfs prints the words high to low)
        words = (read("/sys/class/input/%s/device/capabilities/%s" % (node, kind)) or "0").split()
        try:
            return int(words[-1], 16)
        except (ValueError, IndexError):
            return 0
    return low("key") & 0xFFFFFFFE == 0xFFFFFFFE or low("rel") & 0x3 == 0x3


def tell_charger(state):
    try:
        with open(CHG_SCREEN, "w") as f:
            f.write("N" if state == "off" else "Y")
    except OSError:
        pass


def read(path):
    try:
        with open(path) as f:
            return f.read().strip()
    except OSError:
        return None


def inhibitors():
    """[(what, who, why, mode)] from logind, or None when logind did not answer."""
    try:
        bus = Gio.bus_get_sync(Gio.BusType.SYSTEM)
        r = bus.call_sync("org.freedesktop.login1", "/org/freedesktop/login1",
                          "org.freedesktop.login1.Manager", "ListInhibitors", None,
                          GLib.VariantType("(a(ssssuu))"), Gio.DBusCallFlags.NONE, 2000, None)
        return [(w, who, why, mode) for (w, who, why, mode, _u, _p) in r.unpack()[0]]
    except Exception as e:
        print("idled: ListInhibitors failed: %s" % e, flush=True)
        return None


_unknown = [0]      # inhibitor queries in a row that logind did not answer


def blocked(kind, ignore_who=()):
    """True while a block inhibitor of this kind is held. A query logind does not answer (a 2 s
    D-Bus timeout under load) counts as held: the screen must not go off under a video call or the
    assistant because logind was slow. The caller asks again later; after 3 unanswered queries in a
    row it counts as free, so a broken logind cannot keep the screen on for ever."""
    found = inhibitors()
    if found is None:
        _unknown[0] += 1
        return _unknown[0] <= 3
    _unknown[0] = 0
    return any(kind in what.split(":") and mode == "block" and who not in ignore_who
               for what, who, _why, mode in found)


NOHOLD_DIR = "/run/phone-ssh-nohold"


def _tcp_peer(field):
    """(ip, port) of a /proc/net/tcp{,6} address field (hex, each 32-bit word little-endian)."""
    h, port = field.split(":")
    raw = b"".join(bytes.fromhex(h[i:i + 8])[::-1] for i in range(0, len(h), 8))
    ip = ipaddress.ip_address(raw)
    if ip.version == 6 and ip.ipv4_mapped:
        ip = ip.ipv4_mapped
    return str(ip), int(port, 16)


def nohold_peers(d=NOHOLD_DIR):
    """Background ssh sessions that must not hold suspend (#1053): files named by the PID of the
    script that wrote them, each holding that session's "$SSH_CONNECTION" client address and port
    (the kernel flight recorder). A file whose PID is gone no longer counts."""
    out = set()
    try:
        names = os.listdir(d)
    except OSError:
        return out
    for n in names:
        if not n.isdigit():
            continue
        try:
            os.kill(int(n), 0)          # root's process: PermissionError, still alive
        except ProcessLookupError:
            continue
        except PermissionError:
            pass
        try:
            ip, port = read(os.path.join(d, n)).split()[:2]
            ip = ipaddress.ip_address(ip.split("%")[0])
            if ip.version == 6 and ip.ipv4_mapped:
                ip = ip.ipv4_mapped
            out.add((str(ip), int(port)))
        except (ValueError, TypeError, AttributeError):
            continue
    return out


def ssh_holding(lines, skip):
    """True if one of these /proc/net/tcp{,6} lines (header removed) is an established connection to
    port 22 (state 01) whose peer is not in skip."""
    for line in lines:
        p = line.split()
        if len(p) > 3 and p[1].endswith(":0016") and p[3] == "01":
            try:
                if _tcp_peer(p[2]) in skip:
                    continue
            except ValueError:
                pass
            return True
    return False


def ssh_active():
    """True while an ssh connection to this phone is established (port 22, state 01), leaving out
    the background sessions listed in NOHOLD_DIR."""
    skip = nohold_peers()
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(path) as f:
                next(f)
                if ssh_holding(f, skip):
                    return True
        except (OSError, StopIteration):
            pass
    return False


def audio_hw_busy():
    """True while an LPASS SoundWire master is runtime-active (an audio stream is open or closed
    less than about 3 s ago). Its MCLK stays on through a system suspend if it is."""
    for p in glob.glob("/sys/bus/platform/devices/*.soundwire/power/runtime_status"):
        if read(p) == "active":
            return True
    return False


def charger_online():
    """True while any external supply (USB, wireless, AC) is connected."""
    try:
        names = os.listdir(PSY)
    except OSError:
        return False
    for n in names:
        if read(os.path.join(PSY, n, "type")) in ("USB", "Mains", "Wireless") and read(os.path.join(PSY, n, "online")) == "1":
            return True
    return False


def audio_playing():
    """True while any PipeWire/Pulse playback stream is running (not corked). Music and calls hold
    the doze; pactl comes with pipewire-pulse. No pactl or no answer counts as silent."""
    try:
        out = subprocess.run(["pactl", "list", "sink-inputs"], capture_output=True, text=True,
                             timeout=3).stdout
    except (OSError, subprocess.SubprocessError):
        return False
    return "Corked: no" in out


def post(path, body):
    try:
        subprocess.Popen(["curl", *api_header_args(), "-s", "-m", "3", "-X", "POST", API + path, "-H",
                          "content-type: application/json", "-d", json.dumps(body)],
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        pass


class Idled:
    def __init__(self):
        self.last = mono()
        self.t_idle = 0          # source id of the screen timeout timer
        self.t_doze = 0          # source id of the doze timer
        self.t_check = 0         # source id of the check that the timeout's power-key sleep turned the screen off
        self.sleep_at = None     # self.last when the timeout asked power-key to sleep
        self.dim_saved = None    # raw backlight level before dimming (-1: unknown)
        self.auto_saver = os.path.exists(AUTO_SAVER_FILE)  # Battery saver was turned on by this service
        self.suspending = False
        self.silent_since = None # first silent output probe while playback streams ran
        self.hw_wait = None      # since when the doze waits for the audio hardware to go idle
        self.stats = self.load_stats()
        self.off_at = None       # boot clock when the screen went off (None while on)
        self.hold_at = None      # boot clock of the last doze tick that found a hold
        self.state = screen_state_at_start()
        if self.state != "on":
            # restarted while the screen is off: the stretch so far is in the saved running total
            # (the held seconds already count it)
            self.stats["screenOffS"] = max(self.stats["screenOffS"], self.stats.get("screenOffNowS", 0))
            self.off_at = boot()
        tell_charger(self.state)
        # content-driven panel refresh (refreshgov.py): 60 Hz when nobody touches, the mode's rate on touch
        self.rg = RG.Governor(RG.Panel(), cfg, GLib.timeout_add, GLib.source_remove, mono,
                              log=lambda m: cfg("refreshLog", False) is True and print("idled: " + m, flush=True))
        self.focus = RG.Focus(self.rg, lambda fd, cb: GLib.io_add_watch(
            fd, GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR,
            lambda *_: cb()))
        self.touch_fds = set()
        self.watch_inputs()
        self.mon = Gio.File.new_for_path(SCREEN).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.mon.connect("changed", lambda *_: self.screen_changed())
        # settings changes (timeout, autoSleep) re-arm without a restart
        self.smon = Gio.File.new_for_path(SETTINGS).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.smon.connect("changed", lambda *_: self.rearm())
        self.smon.connect("changed", lambda *_: self.rg.settings_changed())
        # a modeset (rotation, Battery saver's refresh) puts the panel back at the mode's rate: start the drop timer
        self.mmon = Gio.File.new_for_path(MODESET).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.mmon.connect("changed", lambda *_: self.rg.settings_changed())
        # a motion that outlasts the touch hold (phone-shell's busy hint, refreshgov.Governor.busy)
        self.bmon = Gio.File.new_for_path(BUSY).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.bmon.connect("changed", self.busy_changed)
        self.somon = Gio.File.new_for_path(SOON).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.somon.connect("changed", self.soon_changed)
        self.amon = Gio.File.new_for_path(ACTIVITY).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.amon.connect("changed", self.activity)
        GLib.timeout_add_seconds(5, self.apply_saved)
        self.rg.screen(self.state)
        if self.state == "on":
            self.focus.connect(force=True)
        self.rearm()
        if self.state == "on" and os.path.exists(DIM_FILE):
            self.undim()             # restarted while dimmed: the screen is on, put the level back

    def activity(self, _mon, _f, _other, ev):
        if ev not in (Gio.FileMonitorEvent.CHANGES_DONE_HINT, Gio.FileMonitorEvent.CREATED) or self.state != "on":
            return
        self.last = mono()
        if self.dim_saved is not None:
            self.undim()             # undim re-arms
        else:
            self.rearm()

    def busy_changed(self, _mon, _f, _other, ev):
        if ev not in (Gio.FileMonitorEvent.CHANGES_DONE_HINT, Gio.FileMonitorEvent.CREATED):
            return
        try:
            self.rg.busy(float(read(BUSY) or 0))
        except ValueError:
            pass

    def soon_changed(self, _mon, _f, _other, ev):
        if ev not in (Gio.FileMonitorEvent.CHANGES_DONE_HINT, Gio.FileMonitorEvent.CREATED):
            return
        try:
            self.rg.soon(float(read(SOON) or 0))
        except ValueError:
            pass

    # ---- input ----------------------------------------------------------
    def watch_inputs(self):
        self.inputs = {}         # event node -> (fd, GLib source id)
        for n in sorted(glob.glob("/sys/class/input/event*")):
            self.open_input(os.path.basename(n))
        # Devices added later (issue #398: a USB keyboard, each phone-touch call's uinput device).
        # inotify, no polling; reads of open nodes raise no event (IN_ACCESS is not in Gio's mask).
        # udev sets a new node's group after it appears: that chmod is ATTRIBUTE_CHANGED, the retry.
        self.imon = Gio.File.new_for_path("/dev/input").monitor_directory(Gio.FileMonitorFlags.NONE, None)
        self.imon.connect("changed", self.input_changed)

    def input_changed(self, _mon, f, _other, ev):
        node = f.get_basename() or ""
        if not node.startswith("event"):
            return
        if ev == Gio.FileMonitorEvent.DELETED:
            self.close_input(node)
        elif ev in (Gio.FileMonitorEvent.CREATED, Gio.FileMonitorEvent.ATTRIBUTE_CHANGED):
            self.open_input(node)

    def open_input(self, node):
        if node in self.inputs:
            return
        name = read("/sys/class/input/%s/device/name" % node) or ""
        touch = any(k in name for k in TOUCH_NAMES)
        if not (touch or any(k in name for k in INPUT_NAMES) or keyboard_or_mouse(node)):
            return
        try:
            fd = os.open("/dev/input/" + node, os.O_RDONLY | os.O_NONBLOCK)
        except OSError:
            return               # not readable yet (udev): ATTRIBUTE_CHANGED comes next
        if touch:
            self.touch_fds.add(fd)
        # HUP/ERR too: a removed device must end its watch, or poll() returns at once forever
        self.inputs[node] = (fd, GLib.io_add_watch(
            fd, GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR,
            self.on_input))

    def close_input(self, node, remove_watch=True):
        fd, src = self.inputs.pop(node, (None, 0))
        if fd is None:
            return
        if remove_watch and src:          # 0 while a touch drag is polled (touch_poll ends itself)
            GLib.source_remove(src)
        self.touch_fds.discard(fd)
        os.close(fd)

    # A drag sends a touch report per scan (120 a second or more), and each woke this loop: the drain, the refresh
    # governor and its settings stats (#143 item 5). Like phone-boostd: the first event of a touchscreen is handled at
    # once (the refresh raise and the undim cannot wait), then its fd watch is dropped and the device is drained every
    # TOUCH_POLL_MS while events keep coming; the first quiet tick puts the watch back. Keys and mice stay per event.
    TOUCH_POLL_MS = 200

    def drain(self, fd):
        """Read what is queued: True if there was anything, None if the device is gone (closed here)."""
        got = False
        try:
            while True:
                data = os.read(fd, EV.size * 64)
                if not data:
                    break
                got = True
        except BlockingIOError:
            pass
        except OSError:          # device gone (ENODEV)
            for node, (f, _src) in list(self.inputs.items()):
                if f == fd:
                    self.close_input(node, remove_watch=False)
            return None
        return got

    def input_seen(self, fd):
        self.last = mono()
        if fd in self.touch_fds:
            self.rg.touch()
            if not self.focus.connected():
                self.focus.connect()
        if self.dim_saved is not None:
            self.undim()

    def on_input(self, fd, _cond):
        if self.drain(fd) is None:
            return False         # returning False ends this watch
        self.input_seen(fd)
        if fd in self.touch_fds:
            for node, (f, _src) in self.inputs.items():
                if f == fd:
                    self.inputs[node] = (fd, 0)
                    GLib.timeout_add(self.TOUCH_POLL_MS, self.touch_poll, node, fd)
                    return False     # the watch ends here; touch_poll puts it back when the drag is over
        return True

    def touch_poll(self, node, fd):
        if self.inputs.get(node, (None,))[0] != fd:
            return False             # closed meanwhile
        got = self.drain(fd)
        if got is None:
            return False
        if got:
            self.input_seen(fd)
            return True              # still moving: look again in TOUCH_POLL_MS
        self.inputs[node] = (fd, GLib.io_add_watch(
            fd, GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR,
            self.on_input))
        return False

    # ---- screen state -----------------------------------------------------
    # ---- sleep stats ---------------------------------------------------------
    def load_stats(self):
        try:
            with open(DOZE_FILE) as f:
                st = json.load(f)
            if isinstance(st, dict) and abs(st.get("bootId", 0) - (time.time() - boot())) < 120:
                return st
        except (OSError, ValueError):
            pass
        return {"bootId": round(time.time() - boot()), "screenOffS": 0.0, "held": {}}

    def save_stats(self):
        st = dict(self.stats)
        off = st["screenOffS"] + (boot() - self.off_at if self.off_at is not None else 0)
        try:
            with open(BATT_OFF_FILE) as f:
                st["battOffTotal"] = json.load(f)
        except (OSError, ValueError):
            pass
        st.update({"asleepS": round(asleep_total()), "screenOffNowS": round(off), "at": round(time.time()),
                   "hold": getattr(self, "last_hold", None) if self.state != "on" else None})
        try:
            with open(DOZE_FILE + ".tmp", "w") as f:
                json.dump(st, f)
            os.replace(DOZE_FILE + ".tmp", DOZE_FILE)
        except OSError:
            pass

    def note_hold(self, why):
        """Count the time since the previous tick (or the screen going off) toward this hold."""
        now = boot()
        start = self.hold_at if self.hold_at is not None else (self.off_at or now)
        if why:
            h = self.stats.setdefault("held", {})
            h[why] = round(h.get(why, 0) + max(0.0, now - start), 1)
        self.hold_at = now if why else None
        self.save_stats()

    def note_drain(self, new):
        """Battery level at screen off and on while no charger is in: the real screen-off drain.
        Two reads per screen change (each an ADSP round trip), nothing in between."""
        if new != "on" and self.state == "on":
            lvl = read(BAT + "/capacity")
            self.off_level = (int(lvl), boot()) if lvl and lvl.isdigit() and not charger_online() else None
        elif new == "on" and getattr(self, "off_level", None):
            lvl0, t0 = self.off_level
            self.off_level = None
            lvl = read(BAT + "/capacity")
            dt = boot() - t0
            if lvl and lvl.isdigit() and not charger_online() and int(lvl) <= lvl0 and dt >= 60:
                d = self.stats.setdefault("battOff", {"pct": 0, "s": 0})
                d["pct"] += lvl0 - int(lvl)
                d["s"] = round(d["s"] + dt)
                try:
                    with open(BATT_OFF_FILE) as f:
                        tot = json.load(f)
                except (OSError, ValueError):
                    tot = {"pct": 0, "s": 0, "since": round(time.time())}
                tot["pct"] = tot.get("pct", 0) + lvl0 - int(lvl)
                tot["s"] = round(tot.get("s", 0) + dt)
                try:
                    with open(BATT_OFF_FILE + ".tmp", "w") as f:
                        json.dump(tot, f)
                    os.replace(BATT_OFF_FILE + ".tmp", BATT_OFF_FILE)
                except OSError:
                    pass

    def screen_changed(self):
        new = screen_state()
        if new == self.state:
            return
        self.hw_wait = None
        self.note_drain(new)
        if new == "on" and self.off_at is not None:
            if self.hold_at is not None and getattr(self, "last_hold", None):
                self.note_hold(self.last_hold)
            self.stats["screenOffS"] = round(self.stats["screenOffS"] + boot() - self.off_at, 1)
            self.off_at = self.hold_at = None
            self.last_hold = None
            self.save_stats()
        elif new != "on" and self.off_at is None:
            self.off_at = boot()
        self.state = new
        tell_charger(new)
        if self.dim_saved is not None or os.path.exists(DIM_FILE):
            # The screen changed while dimmed. Going off or to the always-on view, bin/power-key hands
            # the saved level on (DIM_FILE) itself, in the right order: after the panel is off, or
            # to bin/aod before the always-on view, so nothing is written here. Coming on with the file
            # still there (something else turned the panel off meanwhile) the level is put back now.
            if new == "on":
                self.undim()
            self.dim_saved = None
        self.last = mono()
        if new == "on":
            self.check_saver()
        self.rg.screen(new)
        if new == "on":
            self.focus.connect(force=True)
        self.rearm()

    def rearm(self):
        for attr in ("t_idle", "t_doze"):
            if getattr(self, attr):
                GLib.source_remove(getattr(self, attr))
                setattr(self, attr, 0)
        if self.state == "on":
            t = self.effective_timeout()
            if t > 0:
                self.t_idle = GLib.timeout_add_seconds(self.idle_wait(t), self.idle_tick)
        elif self.state in ("off", "aod") and cfg("autoSleep", True) is True:
            self.t_doze = GLib.timeout_add_seconds(num_cfg("dozeGrace", 5), self.doze_tick)

    # ---- screen timeout -----------------------------------------------------
    def effective_timeout(self):
        t = num_cfg("screenTimeout", 60)
        if cfg("batterySaver", False) is True and t > 30:
            t = 30
        return t

    def lead(self, t):
        return DIM_LEAD if t > 20 else 0

    def idle_wait(self, t):
        target = t if self.dim_saved is not None or not self.lead(t) else t - self.lead(t)
        return max(1, int(target - (mono() - self.last) + 0.999))

    def idle_tick(self):
        self.t_idle = 0
        t = self.effective_timeout()
        if self.state != "on" or t <= 0:
            return False
        idle = mono() - self.last
        if self.dim_saved is None and self.lead(t):
            if idle < t - self.lead(t) - 0.5:
                self.t_idle = GLib.timeout_add_seconds(self.idle_wait(t), self.idle_tick)
            elif blocked("idle", ignore_who=("phone-shell",)):
                self.last = mono()      # an idle inhibitor (game, video): no dim, ask again after a full lead (#283)
                self.t_idle = GLib.timeout_add_seconds(self.idle_wait(t), self.idle_tick)
            else:
                self.dim()
                self.t_idle = GLib.timeout_add_seconds(self.idle_wait(t), self.idle_tick)
            return False
        if idle < t - 0.5:
            self.t_idle = GLib.timeout_add_seconds(self.idle_wait(t), self.idle_tick)
            return False
        if blocked("idle", ignore_who=("phone-shell",)):
            self.undim()
            self.last = mono()
            return False          # undim() re-armed the timer
        # bin/power-key sleep restores the brightness from DIM_FILE right after the panel is off
        subprocess.Popen([POWER_KEY, "sleep"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.arm_sleep_check(1)
        return False

    def arm_sleep_check(self, attempt):
        """power-key sleep can exit with the panel still lit (hyprctl failed, a stale phone-aod flag), and nothing
        else turns it off until the next touch (#142). Look again in 10 s: retry once, then turn the panel off here."""
        if self.t_check:
            GLib.source_remove(self.t_check)
        self.sleep_at = self.last
        self.t_check = GLib.timeout_add_seconds(10, self.sleep_check, attempt)

    def sleep_check(self, attempt):
        self.t_check = 0
        if self.last != self.sleep_at or screen_state() != "on":
            return False              # touched since, or the screen went off or to the always-on view
        if attempt == 1:
            print("idled: screen still on 10 s after the timeout, retrying power-key sleep", flush=True)
            try:
                os.unlink(os.path.join(RUN, "phone-aod"))   # stale: the always-on view writes "aod" to phone-screen
            except OSError:
                pass
            subprocess.Popen([POWER_KEY, "sleep"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            self.arm_sleep_check(2)
            return False
        print("idled: screen still on after a retry, locking and turning the panel off", flush=True)
        post("/api/lock", {})
        try:
            subprocess.run([os.path.join(PHONE, "bin/hypr"), "dpms", "off"], stdout=subprocess.DEVNULL,
                           stderr=subprocess.DEVNULL, timeout=5)
            with open(SCREEN, "w") as f:
                f.write("off\n")
        except (OSError, subprocess.SubprocessError):
            pass
        return False

    def bright(self):
        """(raw level, raw maximum) of the panel backlight, or None. Raw values, not percent: a
        percent round trip moves the level (3515 steps into 100)."""
        for d in glob.glob("/sys/class/backlight/*"):
            try:
                return int(read(d + "/brightness")), int(read(d + "/max_brightness"))
            except (TypeError, ValueError):
                pass
        return None

    def set_bright(self, raw):
        # never raise: dim() and undim() run inside the idle timer's callback, and an exception there left the screen
        # timeout unarmed until the next touch (bugaudit High 12)
        try:
            subprocess.run(["brightnessctl", "-q", "-c", "backlight", "set", str(raw)], timeout=3)
        except (OSError, subprocess.SubprocessError) as e:
            print("idled: brightnessctl: %s" % e, flush=True)

    def dim(self):
        b = self.bright()
        if b is None:
            self.dim_saved = -1
            return
        cur, top = b
        self.dim_saved = cur
        if cur * 20 <= top:          # 5% or less: dimming further would only blank it
            return
        try:
            with open(DIM_FILE, "w") as f:
                f.write(str(cur))
        except OSError as e:
            print("idled: dim: %s" % e, flush=True)
            return                   # no saved level, no dim: undim and power-key could not restore it
        self.set_bright(max(top // 50, cur // 4))

    def undim(self):
        """Input arrived (or the screen came on while dimmed): restore the level and start the timer
        over. The level comes from DIM_FILE; bin/power-key consumes the file when it turns the panel
        off, so a missing file means there is nothing left to restore."""
        self.dim_saved = None
        saved = read(DIM_FILE)
        try:
            os.unlink(DIM_FILE)
        except OSError:
            pass
        if saved and saved.isdigit():
            self.set_bright(int(saved))
        self.rearm()

    # ---- doze ---------------------------------------------------------------
    def audio_holds(self):
        """A running capture (a recording, the wake word in "always" mode) keeps the phone awake,
        as Android's audio server holds a wakelock for an active recording: suspending would cut
        it, and an open capture ends a suspend after about 3 s anyway (kernel #96, 2026-10-17).
        Audible playback keeps it awake; digital silence on two probes SILENT_CONFIRM apart does
        not (the retry comes 30 s later, so the second probe confirms)."""
        play, cap = AP.streams()
        if play is None:
            return audio_playing()
        if cap:
            return True
        if not play:
            self.silent_since = None
            return False
        heard = AP.audible()
        if heard is None or heard:
            self.silent_since = None
            return True
        if self.silent_since is None:
            self.silent_since = mono()
            return True
        return mono() - self.silent_since < SILENT_CONFIRM

    def hold_reason(self):
        if cfg("holdWhileCharging", True) is True and charger_online():
            return "charger"
        if blocked("sleep"):
            return "inhibitor"
        try:
            rec = subprocess.run(["systemctl", "--user", "-q", "is-active", "phone-screenrec"], timeout=5).returncode == 0
        except (OSError, subprocess.SubprocessError):
            rec = False
        if rec:
            return "screen recording"
        if cfg("holdWhileSsh", True) is True and ssh_active():
            return "ssh"
        if self.audio_holds():
            return "audio"
        return None

    def doze_tick(self):
        self.t_doze = 0
        if self.state not in ("off", "aod") or cfg("autoSleep", True) is not True or self.suspending:
            return False
        if self.state == "aod" and not aod_dozes():
            # the always-on view in the panel's normal mode (a charger, an old kernel): the SoC stays awake and
            # bin/aod's timer moves it to lp1 after aodMinutes on the battery (or ends it); look again every 10 s
            self.t_doze = GLib.timeout_add_seconds(10, self.doze_tick)
            return False
        why = self.hold_reason()
        if why:
            if why != getattr(self, "last_hold", None):
                print("idled: doze held (%s)" % why, flush=True)
            if self.hold_at is not None and getattr(self, "last_hold", None):
                self.note_hold(self.last_hold)     # the interval up to now belongs to the old hold
            elif self.hold_at is None:
                self.note_hold(None)
                self.hold_at = boot()
            self.last_hold = why
            self.t_doze = GLib.timeout_add_seconds(30, self.doze_tick)
            return False
        if self.hold_at is not None and getattr(self, "last_hold", None):
            self.note_hold(self.last_hold)
        self.hold_at = None
        self.last_hold = None
        if audio_hw_busy():
            if self.hw_wait is None:
                self.hw_wait = mono()
            if mono() - self.hw_wait < 30:
                self.t_doze = GLib.timeout_add_seconds(3, self.doze_tick)
                return False
            print("idled: audio hardware still active after 30 s, suspending anyway", flush=True)
        self.hw_wait = None
        if self.state == "aod" and not arm_minute_wake():
            self.t_doze = GLib.timeout_add_seconds(60, self.doze_tick)    # no minute wake: the clock would freeze
            return False
        print("idled: suspending" + (" (always-on view kept)" if self.state == "aod" else ""), flush=True)
        self.suspending = True
        self.t_suspend = boot()      # CLOCK_BOOTTIME: monotonic stops while asleep (#142)
        p = Gio.Subprocess.new(["systemctl", "suspend"], Gio.SubprocessFlags.STDERR_SILENCE)
        p.wait_async(None, self.suspend_done)
        return False

    def suspend_done(self, proc, _res):
        # runs after resume (systemctl suspend returns when the system is back)
        self.suspending = False
        self.save_stats()
        # under 5 s including the time asleep: the suspend failed or was cut short, back off
        quick = boot() - self.t_suspend < 5
        self.last = mono()
        # (a key or a tap that ended the suspend changes phone-screen; screen_changed handles that, so read it here only)
        if self.state == "aod" and screen_state() == "aod" and cfg("autoSleep", True) is True:
            # Minute wake in the always-on view: bin/aod tick draws the new minute (and waits until the frame went out),
            # then sleep again after aodAwake (1 s) for an RTC wake, dozeAwake for anything else.
            rtc = self.rtc_wake() and not quick
            try:
                p = Gio.Subprocess.new([AOD, "tick"], Gio.SubprocessFlags.NONE)
            except GLib.Error:
                p = None

            def ticked(*_):
                if self.state == "aod" and not self.t_doze and not self.suspending:
                    wait = 30 if quick else (num_cfg("aodAwake", 1) if rtc else num_cfg("dozeAwake", 20))
                    self.t_doze = GLib.timeout_add_seconds(max(1, int(wait)), self.doze_tick)
            if p:
                p.wait_async(None, ticked)
            else:
                ticked()
        elif self.state == "off" and cfg("autoSleep", True) is True:
            wait = 30 if quick else (3 if self.rtc_wake() else num_cfg("dozeAwake", 20))
            self.t_doze = GLib.timeout_add_seconds(wait, self.doze_tick)
        else:
            self.rearm()

    def rtc_wake(self):
        """True when this resume was the RTC alarm (phone-resume's verdict in /run/phone-wake, #142): a timed wake with
        the panel left off. alarmd and the wake timers' jobs hold a sleep inhibitor (or finish in a second), so the
        phone can sleep again after 3 s instead of dozeAwake. Any other wake (unknown IRQ, Wi-Fi, modem, charger) keeps
        dozeAwake."""
        try:
            with open(WAKE_FILE) as f:
                at, kind, name = (f.read().split() + ["", "", ""])[:3]
            return float(at) >= self.t_suspend and kind == "other" and "rtc" in name
        except (OSError, ValueError):
            return False

    # ---- battery saver --------------------------------------------------------
    def check_saver(self):
        if cfg("autoSaver", True) is not True:
            return
        try:
            cap = int(read(BAT + "/capacity"))
        except (TypeError, ValueError):
            return
        status = read(BAT + "/status") or ""
        saver = cfg("batterySaver", False) is True
        if not saver and self.auto_saver:
            self.set_auto_saver(False)      # the owner turned it off
        if not saver and cap <= SAVER_ON and status != "Charging":
            self.set_auto_saver(True)
            post("/api/power", {"saver": True})
        elif saver and self.auto_saver and (status == "Charging" or cap >= SAVER_OFF):
            self.set_auto_saver(False)
            post("/api/power", {"saver": False})

    def set_auto_saver(self, on):
        self.auto_saver = on
        try:
            if on:
                open(AUTO_SAVER_FILE, "w").close()
            else:
                os.unlink(AUTO_SAVER_FILE)
        except OSError:
            pass

    def apply_saved(self):
        post("/api/power", {"apply": True})
        self.check_saver()
        return False


if __name__ == "__main__":
    # Keep a reference: an unreferenced instance can be freed with its file monitors and D-Bus
    # proxies (shell/autobright.py lost all of them that way, 2026-10-19).
    app = Idled()
    GLib.MainLoop().run()
