#!/usr/bin/python3
# phone-hapticd: owns the vibration motor (PM8350B haptics, input device
# "qcom-hv-haptics-mini") and plays named patterns for the shell, the overlay,
# notifications and agents. Effects are uploaded once and replayed by id, so a
# tap costs one write. The owner's intensity sets the drive voltage through
# the driver's vmax_mv parameter (the udev rule lets group input write it).
#
# Socket: $XDG_RUNTIME_DIR/phone-haptics.sock, one message per line:
#   <pattern>         tick tap click press thud success warning error notify, and Android's other named effects
#                     (board #181, 2026-11-15; no page uses them yet, UNTESTED by finger): double-click, pop,
#                     texture-tick
#   test <pattern>    play even when haptics are off (the Settings test button)
#   alert <pattern>   an alarm, a ringing call or a notification (#182): plays even when haptics are off. The
#                     switch is touch feedback only, as on Android and iOS; the sender has already applied the sound
#                     mode (Silent), Do Not Disturb and the app's own vibration setting.
#   reload            re-read settings.json (intensity, enabled, keyboard)
# The server's POST /api/haptic writes here; from a shell:
#   echo tap | socat - UNIX-CONNECT:$XDG_RUNTIME_DIR/phone-haptics.sock
#
# Keyboard haptics come from feedbackd (squeekboard talks to it). This service
# keeps feedbackd's strength and on/off in step with the same settings.
#
# Short primitives play as FIFO waveforms when the driver offers FF_PERIODIC +
# FF_CUSTOM (kernel/drafts/haptics, driver v2): the phone's own stock effect
# library, read at run time from the local copy of the odm partition
# (/var/lib/phone-stock/odm/etc/vibrator/809; /var/tmp/stock is the old place, kept as a fallback for one release). Those
# waveforms carry their own kick and braking, so taps are crisp. Without the
# library or the driver support, every primitive is a short rumble (DIRECT_PLAY,
# which driver v2 ends with the closed-loop brake).
import ctypes
import glob
import json
import os
import queue
import socket
import struct
import subprocess
import sys
import threading
import time
import fcntl

SETTINGS = os.path.expanduser("~/.local/share/phone/settings.json")
SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-haptics.sock")
PARAM = "/sys/module/qcom_hv_haptics_mini/parameters/vmax_mv"
NAME = "qcom-hv-haptics-mini"
DEFAULTS = {"enabled": True, "keyboard": True, "intensity": 70}
# /var/lib/phone-stock: placed by the release build from the owner's own odm (tools/firmware/manifest.tsv).
# /var/tmp/stock: the old place on the development phone, a fallback for one release.
STOCK_LIBS = ("/var/lib/phone-stock/odm/etc/vibrator", "/var/tmp/stock/odm/etc/vibrator")
STOCK_LIB = next((d for d in STOCK_LIBS if os.path.isfile(os.path.join(d, "vibrator_effect.json"))), STOCK_LIBS[0])
VIBRATOR_TYPE = "809"          # stock DT qcom,vibrator-type 0x329
# Primitive -> stock effect id (def_style). Chosen by length and peak drive:
# 7: 233 samples at 24 kHz, peak 64; 1: 250, peak 127; 2: 384, peak 127;
# 4: 395, peak 127; 10: 462, peak 125.
# The tick is effect 1 since #67: effect 7 peaks at 64 of 127 and the owner could not feel keyboard keys; doubled to
# full scale it was "still too weak" (owner, 2026-12-05). Effect 1 (10 ms, full peak) is the crisp key tick of the
# keyboard, the dial pad and small buttons. Pop and texture keep the soft effect 7.
FIFO_EFFECTS = {"tick": 1, "tap": 1, "click": 2, "press": 4, "thud": 10, "pop": 7, "texture": 7}
# Share of the intensity a FIFO primitive plays at (1 when absent): pop and texture are the tick's waveform, softer,
# as Android's POP and TEXTURE_TICK sit below its TICK.
FIFO_GAIN = {"pop": 0.7, "texture": 0.4}
# Primitives: (length ms, strength 0..1). The motor is a 170 Hz LRA, one cycle
# is about 6 ms and the kernel timer has 4 ms steps, so nothing shorter than 12.
PRIMS = {
    "tick": (12, 0.8),     # key presses, selection changes, slider detents (0.55 was not felt on keys, #67)
    "tap": (16, 0.8),      # buttons, icons
    "click": (20, 1.0),    # toggles, confirmations
    "press": (30, 1.0),    # long press recognized
    "thud": (45, 1.0),     # big transitions: switcher, closing an app
    "buzz": (70, 0.9),     # notifications
    "pop": (12, 0.4),      # a soft tick: something appears or snaps into place
    "texture": (12, 0.25), # the softest: one step of a drag over a surface (Android's TEXTURE_TICK)
}
# Patterns: primitives with pauses (ms) between them.
PATTERNS = {
    "tick": ["tick"], "tap": ["tap"], "click": ["click"], "press": ["press"], "thud": ["thud"],
    # rising tap, click, thud: unlike any one touch and unlike warning and error (#67: a stored fingerprint)
    "success": ["tap", 70, "click", 70, "thud"],
    "warning": ["click", 120, "click"],
    "error": ["click", 70, "click", 70, "click"],
    "notify": ["buzz", 120, "buzz"],
    "double-click": ["click", 100, "click"],     # Android's DOUBLE_CLICK: two clicks 100 ms apart
    "pop": ["pop"], "texture-tick": ["texture"],
    # Notification vibrations the owner picks (Settings > Notifications, board #56); "notify" is Default.
    "n-quick": ["buzz"],
    "n-pulse": ["buzz", 160, "buzz", 160, "buzz"],
    "n-heartbeat": ["click", 90, "thud"],
    "n-rapid": ["tap", 50, "tap", 50, "tap", 50, "tap"],
    "n-long": ["buzz", 20, "buzz", 20, "buzz"],
}

EV_FF, FF_RUMBLE, FF_PERIODIC, FF_CUSTOM = 0x15, 0x50, 0x51, 0x5d
EVIOCSFF = 0x40304580      # _IOW('E', 0x80, struct ff_effect), 48 bytes on arm64
EVIOCGBIT_FF = 0x80104535  # _IOC(READ, 'E', 0x20 + EV_FF, 16): the FF capability bits


def load_stock_effects():
    # {id: (rate_hz, samples)} for the FIFO primitives, or {} when the library is missing.
    out = {}
    try:
        with open(os.path.join(STOCK_LIB, "vibrator_effect.json")) as f:
            lib = json.load(f)[VIBRATOR_TYPE]["def_style"]
    except (OSError, ValueError, KeyError):
        return out
    rates = {e.get("effect_id"): e.get("play_rate_hz") for e in lib}
    for eid in set(FIFO_EFFECTS.values()):
        try:
            with open(os.path.join(STOCK_LIB, VIBRATOR_TYPE, "def", f"effect_{eid}.bin"), "rb") as f:
                data = f.read()
        except OSError:
            continue
        if rates.get(eid) in (8000, 16000, 24000, 32000, 44100, 48000) and 0 < len(data) <= 8192:
            out[eid] = (rates[eid], [b - 256 if b > 127 else b for b in data])
    return out


def log(*a):
    print("hapticd:", *a, file=sys.stderr, flush=True)


def load_settings():
    """The haptics settings, each checked: a value of the wrong type (agents edit settings.json) falls back to the
    default instead of raising in reload() and crash-looping the daemon (#142)."""
    try:
        with open(SETTINGS) as f:
            h = json.load(f).get("haptics") or {}
    except (OSError, ValueError, AttributeError):
        h = {}
    if not isinstance(h, dict):
        h = {}
    out = dict(DEFAULTS)
    for k in ("enabled", "keyboard"):
        if isinstance(h.get(k), bool):
            out[k] = h[k]
    v = h.get("intensity")
    if isinstance(v, (int, float, str)) and not isinstance(v, bool):
        try:
            out["intensity"] = max(0, min(100, int(float(v))))
        except (ValueError, OverflowError):
            pass
    return out


def vmax_for(intensity):
    """DIRECT_PLAY drive voltage (mV) for the owner's intensity 0..100: 1.4 V at 0, 2.94 V at 70, 3.6 V (the driver's
    max_vmax_mv cap) at 100. It was 1.0 + 0.026/% (2.82 V at 70): too weak to feel phone-wide (#67)."""
    return min(3600, 1400 + 22 * max(0, min(100, int(intensity))))


def level_for(intensity):
    """Share of the FIFO full scale (fifo_vmax_mv, the stock 9.1 V) the waveforms play at: 0.6 at 0, 0.88 at 70, 1 at
    100. It was 0.25 + 0.75 * i (0.775 at 70) (#67). The stock waveforms bring their own kick and brake, and the
    driver clamps the voltage to its caps, so full scale is the stock level, not an overdrive."""
    return 0.6 + 0.4 * max(0, min(100, int(intensity))) / 100


def find_device():
    for name in glob.glob("/sys/class/input/input*/name"):
        try:
            if open(name).read().strip() != NAME:
                continue
        except OSError:
            continue
        for ev in glob.glob(os.path.join(os.path.dirname(name), "event*")):
            return "/dev/input/" + os.path.basename(ev)
    return None


class Motor:
    def __init__(self):
        self.fd = None
        self.ids = {}
        self.scale = 1.0       # used only when the voltage cannot be set
        self.level = 0.7       # intensity 0..1, scales the FIFO waveforms
        self.stock = load_stock_effects()
        self.fifo = {}         # primitive -> play length in ms, for the ones uploaded as FIFO
        # Client threads upload (reload) while the player thread plays and may close fd: one at a time.
        self.mx = threading.RLock()

    def open(self):
        dev = find_device()
        if not dev:
            return False
        try:
            self.fd = os.open(dev, os.O_RDWR)
        except OSError as e:
            log(f"open {dev}: {e}")
            return False
        self.ids = {}
        self.upload()
        log(f"motor on {dev}")
        return True

    def ff_bits(self):
        buf = bytearray(16)
        try:
            fcntl.ioctl(self.fd, EVIOCGBIT_FF, buf, True)
        except OSError:
            return 0
        return int.from_bytes(buf, "little")

    def upload_fifo(self, name, rate, samples):
        # FF_PERIODIC + FF_CUSTOM, driver v2 layout: custom_data[0] = rate in 100 Hz units,
        # then one signed 8-bit sample per element; magnitude scales the FIFO full scale.
        data = (ctypes.c_int16 * (len(samples) + 1))(rate // 100, *samples)
        mag = max(1, min(0x7FFF, int(0x7FFF * self.level * FIFO_GAIN.get(name, 1.0))))
        eff = bytearray(struct.pack("HhHHHHH2xHHhhH4H2xIQ", FF_PERIODIC, self.ids.get(name, -1), 0, 0, 0,
                                    0, 0, FF_CUSTOM, 0, mag, 0, 0, 0, 0, 0, 0,
                                    len(samples) + 1, ctypes.addressof(data)))
        fcntl.ioctl(self.fd, EVIOCSFF, eff, True)
        self.ids[name] = struct.unpack_from("h", eff, 2)[0]
        self.fifo[name] = len(samples) * 1000 // rate + 1

    def upload(self):
        with self.mx:
            if self.fd is not None:
                self._upload()

    def _upload(self):
        self.fifo = {}
        bits = self.ff_bits()
        can_fifo = bits >> FF_PERIODIC & 1 and bits >> FF_CUSTOM & 1
        for name, eid in FIFO_EFFECTS.items():
            if can_fifo and eid in self.stock:
                try:
                    self.upload_fifo(name, *self.stock[eid])
                except OSError as e:
                    log(f"upload fifo {name}: {e}")
        if self.fifo:
            log(f"FIFO waveforms: {', '.join(sorted(self.fifo))} (from {STOCK_LIB})")
        for name, (ms, strength) in PRIMS.items():
            if name in self.fifo:
                continue
            mag = max(1, min(0xFFFF, int(0xFFFF * strength * self.scale)))
            eff = bytearray(struct.pack("HhHHHHH2xHH", FF_RUMBLE, self.ids.get(name, -1),
                                        0, 0, 0, ms, 0, mag, 0).ljust(48, b"\0"))
            try:
                fcntl.ioctl(self.fd, EVIOCSFF, eff, True)
                self.ids[name] = struct.unpack_from("h", eff, 2)[0]
            except OSError as e:
                log(f"upload {name}: {e}")

    def play(self, prim):
        with self.mx:
            self._play(prim)

    def _play(self, prim):
        if self.fd is None and not self.open():
            return
        try:
            os.write(self.fd, struct.pack("llHHi", 0, 0, EV_FF, self.ids[prim], 1))
        except (OSError, KeyError) as e:
            log(f"play {prim}: {e}")
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None


class Service:
    def __init__(self):
        self.motor = Motor()
        self.q = queue.Queue()
        self.cfg = DEFAULTS
        self.reload()
        threading.Thread(target=self.player, daemon=True).start()

    def reload(self):
        self.cfg = load_settings()
        level = max(0, min(100, int(self.cfg["intensity"])))
        try:
            with open(PARAM, "w") as f:
                f.write(str(vmax_for(level)))
            self.motor.scale = 1.0
        except OSError:
            self.motor.scale = level_for(level)    # no voltage control: scale the amplitude
        self.motor.level = level_for(level)
        self.motor.upload()       # only when the motor is open; takes the motor's lock
        self.keyboard()

    def keyboard(self):
        # feedbackd: the "phone" theme (see feedbackd/phone.json) vibrates on key
        # presses in the full profile; strength follows the same intensity.
        on = self.cfg["enabled"] and self.cfg["keyboard"]
        level = max(0, min(100, int(self.cfg["intensity"]))) / 100
        for key, val in (("theme", "phone"), ("profile", "full" if on else "silent"),
                         ("max-haptic-strength", f"{max(0.2, level):.2f}")):
            subprocess.run(["gsettings", "set", "org.sigxcpu.feedbackd", key, val],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    def request(self, line):
        parts = line.split()
        if not parts:
            return
        if parts[0] == "reload":
            self.reload()
            return
        force = parts[0] in ("test", "alert")
        name = parts[1] if force and len(parts) > 1 else parts[0]
        if name not in PATTERNS or not (force or self.cfg["enabled"]):
            return
        if self.q.qsize() > 2:            # a burst (fast scrolling ticks): keep it short
            return
        self.q.put(name)

    def player(self):
        while True:
            name = self.q.get()
            for step in PATTERNS[name]:
                if isinstance(step, int):
                    time.sleep(step / 1000)
                    continue
                self.motor.play(step)
                time.sleep(self.motor.fifo.get(step, PRIMS[step][0]) / 1000)

    def serve(self):
        try:
            os.unlink(SOCK)
        except FileNotFoundError:
            pass
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(SOCK)
        os.chmod(SOCK, 0o600)
        srv.listen(8)
        log(f"ready on {SOCK}")
        while True:
            conn, _ = srv.accept()
            threading.Thread(target=self.client, args=(conn,), daemon=True).start()

    def client(self, conn):
        buf = b""
        with conn:
            while True:
                try:
                    data = conn.recv(256)
                except OSError:
                    return
                if not data:
                    return
                buf += data
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    self.request(line.decode(errors="replace").strip())


if __name__ == "__main__":
    Service().serve()
