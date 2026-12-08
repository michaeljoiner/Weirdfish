#!/usr/bin/python3
# phone-alarmd: rings alarms and timers, also when the screen is off or the phone is suspended.
#
# It arms one timerfd on CLOCK_REALTIME_ALARM for the next alarm, timer or snooze. That clock
# programs the RTC when the phone suspends, so the phone wakes for it. Nothing runs between
# alarms: no polling, the loop sleeps on the timerfd and the control socket.
#
# Runs as the phone user from the system unit phone-alarmd.service, which grants CAP_WAKE_ALARM (a user
# unit cannot). Without the capability it falls back to CLOCK_REALTIME (rings only while awake).
#
# Data: ~/.local/share/phone/alarms.json, written by the server (shell/alarms.mjs):
#   {"alarms": [{"id", "time": "HH:MM", "days": [0..6, 0 = Sunday], "label", "on", "at": ms}],
#    "timers": [{"id", "label", "end": ms | null, "remaining": ms, "duration": ms}],
#    "settings": {"snooze": min, "volume": 10..80, "sound": file name, "vibrate": bool, "ring": min}}
#   An alarm with no days rings once, at "at" (the server fills it in).
# Own state (snoozes, what already rang): ~/.local/share/phone/alarmd-state.json.
# Wake-ups: ~/.local/share/phone/wakeups.json, {"wakeups": [{"id", "at": ms, "label"}]}, written by shell/calendar.mjs
#   (event reminders, board #65). They wake a suspended phone like an alarm but do not ring: at the time this posts
#   POST /api/calendar/due {ids} and the server sends the reminder notification.
#
# Socket /run/phone-alarmd/sock, one command per line, one JSON line back:
#   reload | status | stop | snooze
# While ringing: sound (pw-play, rising volume), vibration (phone-hapticd), a critical
# notification with Snooze and Stop (D-Bus, handled here), a sleep inhibitor, the screen on.
# The power and volume keys snooze an alarm (stop a timer). It stops by itself after "ring"
# minutes and leaves a "Missed alarm" notification.
import json
import os
import signal
import struct
import subprocess
import sys
import time
import urllib.request
from datetime import datetime, timedelta

from gi.repository import Gio, GLib

HOME = os.path.expanduser("~")
STATE_DIR = os.path.join(HOME, ".local/share/phone")
DATA = os.path.join(STATE_DIR, "alarms.json")
WAKE = os.path.join(STATE_DIR, "wakeups.json")
OWN = os.path.join(STATE_DIR, "alarmd-state.json")
SOCK_DIR = os.environ.get("RUNTIME_DIRECTORY", "/run/phone-alarmd")
SOCK = os.path.join(SOCK_DIR, "sock")
RUN = os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")
HAPTIC_SOCK = os.path.join(RUN, "phone-haptics.sock")
SOUNDS = "/usr/share/sounds/gnome/default/alarms"
SOUND_DIRS = (SOUNDS, "/usr/share/sounds/freedesktop/stereo")
FALLBACK_SOUND = "/usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga"
API = "http://127.0.0.1:7777"


class _PhoneToken(urllib.request.BaseHandler):
    # phone-server's per-boot token (docs/API.md "Token") on every request to the local API, read at each request
    # (a server restart keeps the file, a reboot makes a new one).
    def http_request(self, req):
        if req.host in ("127.0.0.1:7777", "localhost:7777"):
            try:
                with open(os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-token")) as f:
                    req.add_unredirected_header("X-Phone-Token", f.read().strip())
            except OSError:
                pass
        return req


urllib.request.install_opener(urllib.request.build_opener(_PhoneToken()))
POWER_KEY = os.path.join(HOME, "phone/bin/power-key")

CLOCK_REALTIME_ALARM = 8
INHIBIT_UNIT = "phone-alarm-inhibit"
GRACE_MS = 120_000           # an alarm missed by more than this (phone off) does not ring late
KEY_NAMES = ("pmic_pwrkey", "pmic_resin", "gpio-keys")
KEY_CODES = {114, 115, 116}  # volume down, volume up, power
DEFAULTS = {"snooze": 9, "volume": 60, "sound": "", "vibrate": True, "ring": 10}


def log(*a):
    print("phone-alarmd:", *a, file=sys.stderr, flush=True)


def now_ms():
    return int(time.time() * 1000)


def read_json(path, dflt):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return dflt


def next_repeat(alarm, after_ms):
    """Next local time (ms) after after_ms on one of the alarm's days."""
    try:
        hh, mm = (int(x) for x in str(alarm.get("time", "")).split(":"))
    except ValueError:
        return None
    days = {int(d) % 7 for d in alarm.get("days") or []}
    base = datetime.fromtimestamp(after_ms / 1000)
    for i in range(8):
        d = base + timedelta(days=i)
        t = d.replace(hour=hh, minute=mm, second=0, microsecond=0)
        # Python weekday(): Monday 0; ours: Sunday 0
        if (t.weekday() + 1) % 7 in days and t.timestamp() * 1000 > after_ms:
            return int(t.timestamp() * 1000)
    return None


def quiet(args):
    try:
        subprocess.run(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    except (OSError, subprocess.SubprocessError):
        pass


def post(path, body, timeout=1.5):
    try:
        req = urllib.request.Request(API + path, data=json.dumps(body).encode(), method="POST",
                                     headers={"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except Exception:
        return None


def get(path, timeout=1.5):
    try:
        with urllib.request.urlopen(API + path, timeout=timeout) as r:
            return json.loads(r.read() or b"{}")
    except Exception:
        return None


class Alarmd:
    def __init__(self, loop):
        self.loop = loop
        self.data = {}
        self.wake = []
        own = read_json(OWN, {})
        self.snoozes = {k: int(v) for k, v in dict(own.get("snoozes", {})).items()}   # alarm id -> ms
        self.fired = {k: int(v) for k, v in dict(own.get("fired", {})).items()}       # event key -> ms
        prev_seen = int(own.get("seen") or 0)   # last time this daemon looked at the schedule (#142)
        self.seen = prev_seen
        self.ringing = None          # {"items": [...], "started": ms}
        self.ring_src = []           # GLib sources while ringing
        self.player = None
        self.key_fds = []
        self.notif_id = 0
        self.bus = None
        self.saved_volume = None
        self.next = None             # (ms, key, item) armed now
        self.level = 0               # volume step of the current ring
        try:
            self.tfd = os.timerfd_create(CLOCK_REALTIME_ALARM, flags=os.TFD_NONBLOCK | os.TFD_CLOEXEC)
            self.wakes = True
        except OSError as e:
            log("no CLOCK_REALTIME_ALARM (", e.strerror, "): alarms ring only while the phone is awake")
            self.tfd = os.timerfd_create(time.CLOCK_REALTIME, flags=os.TFD_NONBLOCK | os.TFD_CLOEXEC)
            self.wakes = False
        GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, self.tfd, GLib.IOCondition.IN, self.on_timer)
        self.missed = self.find_missed(prev_seen, now_ms())
        self.reload()
        if self.missed:
            GLib.timeout_add_seconds(20, self.report_missed, 3)

    def find_missed(self, since, now):
        """Alarms and timers that came due while this daemon was not running (phone off, a long reset) and are past
        the GRACE_MS window, so they will never ring. Before #142 they were dropped silently. Looks back at most a
        day, and only after the last time the schedule was seen (self.seen is written on every reload and fire, so an
        alarm created later is never counted)."""
        if not since:
            return []
        data = read_json(DATA, {})
        start, end = max(since, now - 86400_000), now - GRACE_MS
        out = []
        for a in data.get("alarms") or []:
            if not a.get("on") or not a.get("id"):
                continue
            if a.get("days"):
                t, ts = next_repeat(a, start), []
                while t and t <= end:
                    ts.append(t)
                    t = next_repeat(a, t)
            else:
                ts = [int(a.get("at") or 0)]
            for t in ts:
                key = f"a:{a['id']}:{t}"
                if start < t <= end and key not in self.fired:
                    out.append((t, key, (a.get("time") or "") + (" " + a["label"] if a.get("label") else "")))
        for tm in data.get("timers") or []:
            t = int(tm.get("end") or 0)
            key = f"t:{tm.get('id')}:{t}"
            if tm.get("id") and start < t <= end and key not in self.fired:
                out.append((t, key, "Timer" + (" " + tm["label"] if tm.get("label") else "")))
        for t, key, _what in out:
            self.fired[key] = now
        return sorted(out)

    def report_missed(self, tries):
        """One notification for everything missed; the notification service may still be starting at boot."""
        what = ", ".join(w for _t, _k, w in self.missed)
        alarm = any(k.startswith("a:") for _t, k, _w in self.missed)
        if self.notify_plain("Missed alarm" if alarm else "Missed timer", what) is None and tries > 1:
            GLib.timeout_add_seconds(20, self.report_missed, tries - 1)
            return False
        log("missed while not running:", what)
        self.missed = []
        return False

    # -- schedule --

    def save_own(self):
        cut = now_ms() - 3 * 86400_000
        self.fired = {k: v for k, v in self.fired.items() if v > cut}
        try:
            tmp = OWN + ".tmp"
            with open(tmp, "w") as f:
                json.dump({"snoozes": self.snoozes, "fired": self.fired, "seen": self.seen}, f)
            os.replace(tmp, OWN)
        except OSError as e:
            log("save:", e)

    def settings(self):
        s = dict(DEFAULTS)
        s.update({k: v for k, v in dict(self.data.get("settings") or {}).items() if k in DEFAULTS})
        return s

    def events(self, now):
        """Every upcoming (ms, key, item), item = {kind, id, label, time}."""
        out = []
        for a in self.data.get("alarms") or []:
            if not a.get("on") or not a.get("id"):
                continue
            item = {"kind": "alarm", "id": a["id"], "label": a.get("label") or "", "time": a.get("time", ""),
                    "sound": a.get("sound") or ""}
            if a.get("days"):
                t = next_repeat(a, max(now - GRACE_MS, int(a.get("skipUntil") or 0)))
                while t and f"a:{a['id']}:{t}" in self.fired:      # rang already: the one after
                    t = next_repeat(a, t)
            else:
                t = int(a.get("at") or 0) or None
            if t:
                out.append((t, f"a:{a['id']}:{t}", item))
        for aid, t in self.snoozes.items():
            a = next((x for x in self.data.get("alarms") or [] if x.get("id") == aid), None)
            if a:
                out.append((t, f"s:{aid}:{t}", {"kind": "alarm", "id": aid, "label": a.get("label") or "",
                                                 "time": a.get("time", ""), "sound": a.get("sound") or "", "snoozed": True}))
        for w in self.wake:
            if isinstance(w, dict) and w.get("id") and w.get("at"):
                t = int(w["at"])
                out.append((t, f"w:{w['id']}:{t}", {"kind": "wake", "id": w["id"], "label": w.get("label") or ""}))
        for tm in self.data.get("timers") or []:
            if tm.get("end") and tm.get("id"):
                t = int(tm["end"])
                out.append((t, f"t:{tm['id']}:{t}", {"kind": "timer", "id": tm["id"], "label": tm.get("label") or "",
                                                     "duration": tm.get("duration")}))
        return [e for e in out if e[1] not in self.fired and e[0] >= now - GRACE_MS]

    def reload(self):
        self.seen = now_ms()
        self.data = read_json(DATA, {})
        self.wake = (read_json(WAKE, {}) or {}).get("wakeups") or []
        ids = {a.get("id") for a in self.data.get("alarms") or [] if a.get("on")}
        self.snoozes = {k: v for k, v in self.snoozes.items() if k in ids}
        self.save_own()             # "seen", and the keys find_missed marked
        self.arm()

    def arm(self):
        now = now_ms()
        evs = sorted(self.events(now), key=lambda e: e[0])
        if evs and evs[0][0] <= now + 500:
            GLib.idle_add(self.fire_due)
        self.next = evs[0] if evs else None
        if self.next:
            os.timerfd_settime(self.tfd, flags=os.TFD_TIMER_ABSTIME, initial=max(self.next[0], now + 50) / 1000)
        else:
            os.timerfd_settime(self.tfd, flags=0, initial=0)       # disarm

    def on_timer(self, fd, _cond):
        try:
            os.read(fd, 8)
        except OSError:
            pass
        self.fire_due()
        return True

    def fire_due(self):
        now = now_ms()
        self.seen = now
        due = [e for e in self.events(now) if e[0] <= now + 1000]
        for t, key, item in due:
            self.fired[key] = now
            if key.startswith("s:"):
                self.snoozes.pop(item["id"], None)
        if due:
            self.save_own()
            wakes = [e[2]["id"] for e in due if e[2].get("kind") == "wake"]
            if wakes:                                  # reminders: the server notifies, nothing rings
                log("wake-up for " + ", ".join(wakes))
                post("/api/calendar/due", {"ids": wakes}, timeout=4)
            items = [e[2] for e in due if e[2].get("kind") != "wake"]
            if items:
                self.ring(items)
        self.arm()
        return False

    # -- ringing --

    def ring(self, items):
        if self.ringing:                               # already ringing: add to it
            self.ringing["items"] += items
            self.show_notification()
            self.push()
            return
        log("ringing:", ", ".join(f"{i['kind']} {i.get('time') or i.get('label')}" for i in items))
        self.ringing = {"items": items, "started": now_ms()}
        # Outside a login session polkit refuses an inhibitor, so the user manager holds it.
        quiet(["systemd-run", "--user", "--collect", "-q", "--unit=" + INHIBIT_UNIT, "systemd-inhibit",
               "--what=sleep:idle", "--who=phone-alarmd", "--why=Alarm ringing", "--mode=block", "sleep", "3600"])
        st = get("/api/status") or {}
        dark = self.screen_dark()
        subprocess.Popen([POWER_KEY, "wake"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if dark or st.get("locked"):
            # Locked or dark: the Clock app shows a full-screen Stop and Snooze (under the lock
            # screen until it is unlocked). In use: the banner is enough, like Android's heads-up.
            GLib.timeout_add(600, lambda: post("/api/navigate", {"view": "app", "app": "clock"}) and False)
        self.raise_volume()
        self.level = 0
        self.play()
        if self.settings()["vibrate"]:
            self.ring_src.append(GLib.timeout_add(2000, self.buzz))
            self.buzz()
        self.ring_src.append(GLib.timeout_add_seconds(int(self.settings()["ring"]) * 60, self.timeout))
        self.open_keys()
        self.show_notification()
        self.push()

    def screen_dark(self):
        try:
            with open(os.path.join(RUN, "phone-screen")) as f:
                return f.read().strip() != "on"
        except OSError:
            return False

    def sound_file(self):
        own = next((i.get("sound") for i in (self.ringing or {}).get("items", []) if i.get("sound")), "")
        name = os.path.basename(str(own or self.settings()["sound"] or ""))
        cands = [os.path.join(d, name) for d in SOUND_DIRS if name] + [os.path.join(SOUNDS, "glass-bell.oga"), FALLBACK_SOUND]
        for p in cands:
            if p and os.path.isfile(p):
                return p
        return None

    def raise_volume(self):
        """Ring at the alarm volume, whatever the media volume is; put it back afterwards."""
        target = max(10, min(80, int(self.settings()["volume"]))) / 100
        try:
            out = subprocess.run(["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"], capture_output=True, text=True, timeout=3).stdout
            parts = out.split()
            vol, muted = float(parts[1]), "[MUTED]" in out
            self.saved_volume = (vol, muted)
            subprocess.run(["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "0"], timeout=3)
            subprocess.run(["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", f"{target:.2f}"], timeout=3)
        except (OSError, ValueError, IndexError, subprocess.SubprocessError):
            self.saved_volume = None

    def restore_volume(self):
        if not self.saved_volume:
            return
        vol, muted = self.saved_volume
        self.saved_volume = None
        try:
            subprocess.run(["wpctl", "set-volume", "@DEFAULT_AUDIO_SINK@", f"{vol:.2f}"], timeout=3)
            if muted:
                subprocess.run(["wpctl", "set-mute", "@DEFAULT_AUDIO_SINK@", "1"], timeout=3)
        except (OSError, subprocess.SubprocessError):
            pass

    def play(self):
        if not self.ringing:
            return False
        f = self.sound_file()
        if not f:
            return False
        # gentle start: 30 percent of the alarm volume, full after about 30 s
        vol = min(1.0, 0.3 + 0.1 * self.level)
        self.level += 1
        try:
            self.player = subprocess.Popen(["pw-play", "--media-role=Alarm", f"--volume={vol:.2f}", f],
                                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError as e:
            log("pw-play:", e)
            return False
        GLib.child_watch_add(GLib.PRIORITY_DEFAULT, self.player.pid, self.played, self.player)
        return False

    def played(self, _pid, _status, proc):
        proc.wait()
        if self.ringing and proc is self.player:
            self.ring_src.append(GLib.timeout_add(400, self.play))

    def buzz(self):
        if not self.ringing:
            return False
        try:
            import socket
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(0.2)
            s.connect(HAPTIC_SOCK)
            s.sendall(b"alert warning\n")     # #182: vibrates even with touch haptics off
            s.close()
        except OSError:
            pass
        return True

    def timeout(self):
        if self.ringing:
            items = self.ringing["items"]
            self.silence()
            self.notify_plain("Missed alarm" if any(i["kind"] == "alarm" for i in items) else "Timer",
                              ", ".join(self.title(i) for i in items))
        return False

    def silence(self):
        """Stop sound, vibration, keys, inhibitor and the ringing notification."""
        self.ringing = None
        ctx = GLib.MainContext.default()
        for src in self.ring_src:
            if ctx.find_source_by_id(src):
                GLib.source_remove(src)
        self.ring_src = []
        if self.player and self.player.poll() is None:
            self.player.terminate()
        self.player = None
        quiet(["systemctl", "--user", "stop", INHIBIT_UNIT])
        self.close_keys()
        self.restore_volume()
        if self.notif_id:
            self.dbus("CloseNotification", GLib.Variant("(u)", (self.notif_id,)))
            self.notif_id = 0
        self.push()

    def stop(self):
        if not self.ringing:
            return False
        self.silence()
        return True

    def snooze(self):
        if not self.ringing:
            return False
        mins = max(1, min(60, int(self.settings()["snooze"])))
        until = now_ms() + mins * 60_000
        for i in self.ringing["items"]:
            if i["kind"] == "alarm":
                self.snoozes[i["id"]] = until
        self.save_own()
        self.silence()
        self.arm()
        return True

    # -- keys: power or volume snoozes (an alarm) or stops (a timer) --

    def open_keys(self):
        try:
            with open("/proc/bus/input/devices") as f:
                blocks = f.read().split("\n\n")
        except OSError:
            return
        for b in blocks:
            if not any(f'Name="{n}"' in b for n in KEY_NAMES):
                continue
            ev = next((w for line in b.splitlines() if line.startswith("H:") for w in line.split() if w.startswith("event")), None)
            if not ev:
                continue
            try:
                fd = os.open(f"/dev/input/{ev}", os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
            except OSError as e:
                log("keys:", e)
                continue
            src = GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, fd, GLib.IOCondition.IN, self.on_key)
            self.key_fds.append((fd, src))

    def close_keys(self):
        for fd, src in self.key_fds:
            GLib.source_remove(src)
            os.close(fd)
        self.key_fds = []

    def on_key(self, fd, _cond):
        size = struct.calcsize("llHHi")
        try:
            data = os.read(fd, size * 16)
        except OSError:
            return True
        for off in range(0, len(data) - size + 1, size):
            _s, _u, typ, code, val = struct.unpack_from("llHHi", data, off)
            if typ == 1 and code in KEY_CODES and val == 1 and self.ringing:
                # ignore the press that may still be in flight when ringing starts
                if now_ms() - self.ringing["started"] < 800:
                    continue
                GLib.idle_add(self.key_action)
                return True
        return True

    def key_action(self):
        if self.ringing:
            if any(i["kind"] == "alarm" for i in self.ringing["items"]):
                self.snooze()
            else:
                self.stop()
        return False

    # -- notifications on the session bus --

    def dbus(self, method, params):
        try:
            if not self.bus:
                self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
                self.bus.signal_subscribe("org.freedesktop.Notifications", "org.freedesktop.Notifications",
                                          "ActionInvoked", "/org/freedesktop/Notifications", None,
                                          Gio.DBusSignalFlags.NONE, self.on_action)
                self.bus.signal_subscribe("org.freedesktop.Notifications", "org.freedesktop.Notifications",
                                          "NotificationClosed", "/org/freedesktop/Notifications", None,
                                          Gio.DBusSignalFlags.NONE, self.on_closed)
            return self.bus.call_sync("org.freedesktop.Notifications", "/org/freedesktop/Notifications",
                                      "org.freedesktop.Notifications", method, params, None,
                                      Gio.DBusCallFlags.NONE, 3000, None)
        except GLib.Error as e:
            log("dbus", method, e.message)
            # A failed call (no notification daemon for a moment) leaves the connection up: Gio hands back the same
            # shared bus, and subscribing again made every action arrive twice. Drop it only once it is closed.
            if self.bus is not None and self.bus.is_closed():
                self.bus = None
            return None

    @staticmethod
    def title(i):
        if i["kind"] == "timer":
            return i["label"] or "Timer"
        t = i.get("time") or ""
        return f"{t} {i['label']}".strip() if i["label"] else t

    def show_notification(self):
        items = self.ringing["items"]
        alarm = any(i["kind"] == "alarm" for i in items)
        summary = ("Alarm" if alarm else "Timer") + (" (" + str(len(items)) + ")" if len(items) > 1 else "")
        body = ", ".join(self.title(i) for i in items)
        if not alarm:
            body = (body + ": " if body != "Timer" else "") + "time is up"
        actions = (["snooze", "Snooze"] if alarm else []) + ["stop", "Stop"]
        hints = {"urgency": GLib.Variant("y", 2), "resident": GLib.Variant("b", True),
                 "category": GLib.Variant("s", "x-phone.alarm"), "desktop-entry": GLib.Variant("s", "clock"),
                 "x-phone-navigate": GLib.Variant("s", json.dumps({"view": "app", "app": "clock"}))}
        r = self.dbus("Notify", GLib.Variant("(susssasa{sv}i)", ("Clock", self.notif_id, "alarm-symbolic", summary, body,
                                                                  actions, hints, 0)))
        if r:
            self.notif_id = r.unpack()[0]

    def notify_plain(self, summary, body):
        hints = {"urgency": GLib.Variant("y", 1), "desktop-entry": GLib.Variant("s", "clock"),
                 "x-phone-navigate": GLib.Variant("s", json.dumps({"view": "app", "app": "clock"}))}
        return self.dbus("Notify", GLib.Variant("(susssasa{sv}i)", ("Clock", 0, "alarm-symbolic", summary, body, [], hints, -1)))

    def on_action(self, _conn, _sender, _path, _iface, _signal, params):
        nid, key = params.unpack()
        if nid != self.notif_id or not self.ringing:
            return
        if key == "snooze":
            GLib.idle_add(lambda: self.snooze() and False)
        elif key == "stop":
            GLib.idle_add(lambda: self.stop() and False)

    def on_closed(self, _conn, _sender, _path, _iface, _signal, params):
        nid, reason = params.unpack()
        # swiped away by the owner (reason 2): that is a stop
        if nid == self.notif_id and reason == 2 and self.ringing:
            self.notif_id = 0
            GLib.idle_add(lambda: self.stop() and False)

    # -- tell the server (the Clock app listens for "alarm" events) --

    def status(self):
        # "next" is the next alarm or timer for the UI: calendar wake-ups are not alarms
        n = self.next
        if n and n[2].get("kind") == "wake":
            n = next((e for e in sorted(self.events(now_ms()), key=lambda e: e[0]) if e[2].get("kind") != "wake"), None)
        return {"ringing": self.ringing, "next": {"at": n[0], **n[2]} if n else None,
                "snoozes": self.snoozes, "wakes": self.wakes}

    def push(self):
        GLib.idle_add(lambda: post("/api/alarms/event", self.status(), timeout=1) and False)

    # -- control socket --

    def command(self, line):
        cmd = line.strip()
        if cmd == "reload":
            self.reload()
            return self.status()
        if cmd == "status":
            return self.status()
        if cmd == "stop":
            return {"ok": self.stop(), **self.status()}
        if cmd == "snooze":
            return {"ok": self.snooze(), **self.status()}
        return {"ok": False, "error": "unknown command"}


def serve(d):
    os.makedirs(SOCK_DIR, exist_ok=True)
    try:
        os.unlink(SOCK)
    except OSError:
        pass
    svc = Gio.SocketService()
    addr = Gio.UnixSocketAddress.new(SOCK)
    svc.add_address(addr, Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, None)
    os.chmod(SOCK, 0o600)

    def on_incoming(_svc, conn, _src):
        inp = Gio.DataInputStream.new(conn.get_input_stream())
        out = conn.get_output_stream()

        def on_line(stream, res):
            try:
                line, _ = stream.read_line_finish_utf8(res)
            except GLib.Error:
                line = None
            if line is None:
                conn.close(None)
                return
            try:
                reply = d.command(line)
            except Exception as e:                      # keep the daemon alive
                log("command", line, repr(e))
                reply = {"ok": False, "error": str(e)}
            try:
                out.write_all((json.dumps(reply) + "\n").encode(), None)
            except GLib.Error:                          # the client left before the reply
                try:
                    conn.close(None)
                except GLib.Error:
                    pass
                return
            stream.read_line_async(GLib.PRIORITY_DEFAULT, None, on_line)

        inp.read_line_async(GLib.PRIORITY_DEFAULT, None, on_line)
        conn._keep = (inp, out)                          # noqa: keep the streams alive
        return True

    svc.connect("incoming", on_incoming)
    svc.start()
    return svc


def main():
    loop = GLib.MainLoop()
    d = Alarmd(loop)
    svc = serve(d)   # noqa: F841 (kept alive)
    log("ready,", "wakes the phone" if d.wakes else "no wake", "next:", d.next and datetime.fromtimestamp(d.next[0] / 1000))

    def stop(*_):
        d.silence()
        loop.quit()
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, stop)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, stop)
    loop.run()


if __name__ == "__main__":
    main()
