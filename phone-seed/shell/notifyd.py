#!/usr/bin/python3
# phone-notifyd: the phone's notification server.
#   1. Owns org.freedesktop.Notifications on the session bus (spec 1.2), so
#      notify-send, GTK, Qt, Firefox and any D-Bus client work unchanged.
#   2. Keeps the state: active notifications (the shade) and a history, saved
#      to ~/.local/share/phone/notifications.json.
#   3. Listens on a unix socket ($XDG_RUNTIME_DIR/phone-notifyd.sock, one JSON
#      object per line) for the shell server (notifications.mjs) and bin/notify.
#      The server turns its events into /api/events and shows them in the
#      overlay (banners, notification center).
# Python, Gio and GLib only. No GTK, so it stays small (about 20 MB).
#
# Socket protocol. Request: {"rid": 1, "cmd": "list", ...args}. Reply:
# {"rid": 1, "ok": true, ...result}. "rid" numbers requests; "id" in args and
# results is always a notification id. After {"cmd": "subscribe"} the connection
# also receives events: {"event": "posted"|"closed"|"state", ...}.
#
# Policy (see docs/SHELL.md):
# - A notification stays in the shade until the owner dismisses it, the app
#   closes it, or it expires. expire_timeout > 0 (and not "resident") removes it
#   after that time with reason 1; -1 and 0 keep it. Transient ones are removed
#   after the banner time. The banner itself is the overlay's business.
# - Do Not Disturb hides banners; urgency "critical" always gets one.
# - Per-app settings (Android style), keyed by appId: allow (false drops new
#   notifications, they are only counted), banner (pop on screen), haptic
#   (vibrate), lockscreen (a flag on each notification for the lock screen).
#   The old "mute" is allow=false; saved mutes are migrated on load.
# - Snooze: a notification leaves the shade and is posted again when time is up.
import hashlib
import html
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import zlib

import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tzwatch  # noqa: E402

BUS_NAME = "org.freedesktop.Notifications"
BUS_PATH = "/org/freedesktop/Notifications"
BUS_IFACE = "org.freedesktop.Notifications"

RUNTIME = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
SOCK = os.path.join(RUNTIME, "phone-notifyd.sock")
STATE_FILE = os.path.expanduser("~/.local/share/phone/notifications.json")
MAX_ACTIVE = 100
MAX_HISTORY = 200
TRANSIENT_MS = 6000       # a transient notification without a timeout lives this long
MAX_TEXT = 4000
MAX_APPS = 300
HAPTIC_SOCK = os.path.join(RUNTIME, "phone-haptics.sock")
APP_FLAGS = ("allow", "banner", "haptic", "lockscreen")
# Sounds and vibrations (ui lane, board #56): per app "sound" (a tone id, "default" or "none") and "vibe" (a hapticd
# pattern, "default" or "none"); the defaults are the owner's choice in Settings > Notifications (settings.json
# notifySound, notifyVibe). Tones are theme/sounds/<id>.wav (make-tones.py), played with pw-play, never while the
# output is muted (the Silent tile), in Do not disturb (alerts()) or for an app set to Silent.
# The sound mode (board #75, Settings > Sound; settings.json soundMode): "ring" as above, "vibrate" no tones,
# "silent" no tones and no vibrations. Tones play at settings.json notifyVolume (0 to 100; #199),
# or ringVolume (default 80) while that is unset.
SOUND_DIR = os.path.expanduser("~/phone/theme/sounds")
SETTINGS_FILE = os.path.expanduser("~/.local/share/phone/settings.json")
VIBES = ("notify", "n-quick", "n-pulse", "n-heartbeat", "n-rapid", "n-long")
NAME_RE = re.compile(r"^[a-z0-9-]{1,24}$")
# Duplicates (#294, docs/NOTIFICATIONS.md). A delivery with no id and no tag to replace is the same notification
# again when an active one of that app has the same site, title and text: within DUP_BURST_MS from any sender (a
# page and its web app window both firing, two receive paths of one message), and for as long as DUP_WEB_MS from a
# site (Chromium shows a site's notifications again when the browser starts or its service worker reconnects; seen
# on the phone 2026-11-21, Instagram: three copies in 0.5 s and a copy of one posted a day before).
DUP_BURST_MS = 10_000
DUP_WEB_MS = 72 * 3600 * 1000
THREAD_MAX = 80


def play_tone(path, volume=0.8):
    """One tone on the default output, unless it is muted (the Silent tile mutes the sink). In a thread: wpctl and
    pw-play take some ms and the GLib loop must not wait."""
    try:
        v = subprocess.run(["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"], capture_output=True, text=True, timeout=2).stdout
        if "MUTED" in v:
            return
        subprocess.run(["pw-play", "--media-role", "Notification", "--volume", "%.2f" % volume, path], capture_output=True, timeout=6)
    except (OSError, subprocess.SubprocessError):
        pass                # no PipeWire tools: no tone

XML = """
<node>
 <interface name="org.freedesktop.Notifications">
  <method name="Notify">
   <arg type="s" name="app_name" direction="in"/>
   <arg type="u" name="replaces_id" direction="in"/>
   <arg type="s" name="app_icon" direction="in"/>
   <arg type="s" name="summary" direction="in"/>
   <arg type="s" name="body" direction="in"/>
   <arg type="as" name="actions" direction="in"/>
   <arg type="a{sv}" name="hints" direction="in"/>
   <arg type="i" name="expire_timeout" direction="in"/>
   <arg type="u" name="id" direction="out"/>
  </method>
  <method name="CloseNotification"><arg type="u" name="id" direction="in"/></method>
  <method name="GetCapabilities"><arg type="as" name="capabilities" direction="out"/></method>
  <method name="GetServerInformation">
   <arg type="s" name="name" direction="out"/>
   <arg type="s" name="vendor" direction="out"/>
   <arg type="s" name="version" direction="out"/>
   <arg type="s" name="spec_version" direction="out"/>
  </method>
  <signal name="NotificationClosed"><arg type="u" name="id"/><arg type="u" name="reason"/></signal>
  <signal name="ActionInvoked"><arg type="u" name="id"/><arg type="s" name="action_key"/></signal>
  <signal name="ActivationToken"><arg type="u" name="id"/><arg type="s" name="activation_token"/></signal>
  <signal name="NotificationReplied"><arg type="u" name="id"/><arg type="s" name="text"/></signal>
 </interface>
</node>
"""

CAPABILITIES = ["actions", "body", "body-markup", "icon-static", "persistence", "inline-reply",
                "x-canonical-private-synchronous", "x-kde-reply-placeholder-text"]

REASON_EXPIRED, REASON_DISMISSED, REASON_CLOSED, REASON_UNDEFINED = 1, 2, 3, 4


def log(*a):
    print("notifyd:", *a, file=sys.stderr, flush=True)


def now_ms():
    return int(time.time() * 1000)


class Deadlines:
    """Callbacks at wall-clock times (ms since the epoch) on one CLOCK_REALTIME timerfd. GLib timeouts run on the
    monotonic clock, which stops in suspend: a 15 minute snooze came back after 15 minutes of awake time, which can be
    hours (#142). This clock counts through suspend, and a deadline that passed while asleep fires at the resume.
    It does not wake a suspended phone."""

    def __init__(self):
        self.fd = os.timerfd_create(time.CLOCK_REALTIME, flags=os.TFD_NONBLOCK | os.TFD_CLOEXEC)
        self.due = {}               # key -> (ms, fn, arg)
        GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, self.fd, GLib.IOCondition.IN, self.on_fd)

    def add(self, key, ms, fn, arg):
        self.due[key] = (ms, fn, arg)
        self.arm()

    def remove(self, key):
        if self.due.pop(key, None) is not None:
            self.arm()

    def arm(self):
        if not self.due:
            os.timerfd_settime(self.fd, flags=0, initial=0)
        else:
            at = min(ms for ms, _fn, _arg in self.due.values()) / 1000.0
            os.timerfd_settime(self.fd, flags=os.TFD_TIMER_ABSTIME, initial=max(at, 0.001))

    def on_fd(self, fd, _cond):
        try:
            os.read(fd, 8)
        except OSError:
            pass
        now = now_ms()
        for key, (ms, fn, arg) in sorted(self.due.items(), key=lambda kv: kv[1][0]):
            if ms <= now + 20 and self.due.get(key, (None,))[0] == ms:
                del self.due[key]
                try:
                    fn(arg)
                except Exception as e:
                    log("deadline %r: %r" % (key, e))
        self.arm()
        return True


# ---- text and image helpers --------------------------------------------------

TAG = re.compile(r"<(/?)(b|i|u|a|br|img)((?:\s[^<>]*)?)/?>", re.I)
HREF = re.compile(r"""href\s*=\s*(?:"([^"]*)"|'([^']*)')""", re.I)


def clean_markup(src):
    """Notification body markup -> (plain text, safe HTML).
    Only b, i, u, br and a (http, https, mailto) survive; everything else is text."""
    src = (src or "")[:MAX_TEXT]
    out, plain, stack = [], [], []
    pos = 0

    def text(t):
        t = html.unescape(t)
        plain.append(t)
        out.append(html.escape(t, quote=False))

    for m in TAG.finditer(src):
        text(src[pos:m.start()])
        pos = m.end()
        closing, name, attrs = m.group(1), m.group(2).lower(), m.group(3)
        if name == "br":
            out.append("<br>")
            plain.append("\n")
        elif name == "img":
            continue
        elif closing:
            if name in stack:
                while stack:
                    t = stack.pop()
                    out.append(f"</{t}>")
                    if t == name:
                        break
        elif name == "a":
            hm = HREF.search(attrs)
            href = html.unescape(hm.group(1) or hm.group(2) or "") if hm else ""
            if re.match(r"^(https?://|mailto:)", href, re.I):
                out.append(f'<a href="{html.escape(href, quote=True)}">')
            else:
                out.append("<a>")
            stack.append("a")
        else:
            out.append(f"<{name}>")
            stack.append(name)
    text(src[pos:])
    while stack:
        out.append(f"</{stack.pop()}>")
    return "".join(plain).strip(), "".join(out).strip()


def png_from_raw(w, h, stride, has_alpha, bps, channels, data, max_dim=96):
    """image-data hint (raw pixels) -> small PNG as a data URI, or None."""
    try:
        data = bytes(data)
        if bps != 8 or channels not in (3, 4) or w <= 0 or h <= 0 or stride < w * channels:
            return None
        if len(data) < stride * (h - 1) + w * channels:
            return None
        step = max(1, -(-max(w, h) // max_dim))
        rows = []
        for y in range(0, h, step):
            row = bytearray(b"\x00")
            base = y * stride
            for x in range(0, w, step):
                i = base + x * channels
                row += data[i:i + 3] + (data[i + 3:i + 4] if channels == 4 else b"\xff")
            rows.append(bytes(row))
        ow, oh = -(-w // step), len(rows)

        def chunk(tag, body):
            return struct.pack(">I", len(body)) + tag + body + struct.pack(">I", zlib.crc32(tag + body) & 0xFFFFFFFF)

        png = (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", ow, oh, 8, 6, 0, 0, 0))
               + chunk(b"IDAT", zlib.compress(b"".join(rows), 6)) + chunk(b"IEND", b""))
        import base64
        return "data:image/png;base64," + base64.b64encode(png).decode()
    except Exception as e:  # a bad image must never lose the notification
        log("image-data:", e)
        return None


def slug(s):
    return re.sub(r"[^a-z0-9._-]+", "-", (s or "").lower()).strip("-")


APPS_DIR = os.path.expanduser("~/phone/apps")
USER_APPS_DIR = os.environ.get("PHONE_USER_APPS_DIR") or os.path.expanduser("~/.local/share/phone/apps")
_webapps = {"key": None, "list": []}


def webapps():
    """Installed shared web apps across stock (~/phone/apps) and user-added (~/.local/share/phone/apps):
    [(id, name, base host, icon)], cached by mtime. Stock wins on id collision (matching util.mjs allAppDirs)."""
    entries = []
    seen = set()
    for root in (APPS_DIR, USER_APPS_DIR):
        try:
            names = sorted(os.listdir(root))
        except OSError:
            continue
        for n in names:
            if n in seen:
                continue
            mf = os.path.join(root, n, "manifest.json")
            try:
                st = os.stat(mf)
            except OSError:
                continue
            seen.add(n)
            entries.append((n, root, st.st_mtime_ns))
    key = tuple(entries)
    if key != _webapps["key"]:
        out = []
        for n, root, _ in key:
            try:
                with open(os.path.join(root, n, "manifest.json")) as f:
                    m = json.load(f)
                host = re.sub(r"^(www|m|mobile)\.", "", (re.match(r"^https?://([^/:?#]+)", m.get("url") or "") or [0, ""])[1].lower())
            except (OSError, ValueError, AttributeError):
                continue
            if m.get("type") == "webapp" and m.get("shared") and host:
                icon = os.path.join(root, n, m.get("icon") or "icon.png")
                out.append((n, m.get("name") or n, host, icon if os.path.exists(icon) else ""))
        _webapps["key"], _webapps["list"] = key, out
    return _webapps["list"]


def webapp_for_site(site):
    """The web app whose site is `site` (a host, maybe with a scheme, path or port), the longest host match, else None."""
    host = re.sub(r"^https?://", "", (site or "").strip().lower())
    host = re.sub(r"[/?#].*$", "", host)
    host = re.sub(r":\d+$", "", host)
    best = None
    for app in webapps():
        if (host == app[2] or host.endswith("." + app[2])) and (not best or len(app[2]) > len(best[2])):
            best = app
    return best


# Incoming calls from web apps (docs/CALLS.md). Chromium sends a site's notification with the page's
# own title, body and buttons, nothing that says "call", so a call is told by its words: a button that answers,
# or a title or body that says a call is coming in. Missed calls and voicemail are ordinary notifications.
CALL_APPS = {"phone-webapp-voice"}
CALL_TEXT = re.compile(r"\b(incoming (voice |video )?call|is calling|calling you|call from)\b", re.I)
CALL_ANSWER = re.compile(r"^\s*(answer|accept|pick up)\b", re.I)
CALL_NOT = re.compile(r"\b(missed|voicemail|ended|declined)\b", re.I)


def is_call(app_id, n):
    """True when notification n of app app_id is a call coming in (the call framework rings, shell/calls.mjs)."""
    if app_id not in CALL_APPS:
        return False
    text = (n.get("summary") or "") + "\n" + (n.get("body") or "")
    if CALL_NOT.search(text):
        return False
    return any(CALL_ANSWER.match(a["label"]) for a in n["actions"]) or bool(CALL_TEXT.search(text))


def norm_text(s):
    """Text as the duplicate and thread keys compare it: case and white space do not count."""
    return re.sub(r"\s+", " ", s or "").strip().lower()


def site_host(site):
    host = re.sub(r"^https?://", "", (site or "").strip().lower())
    host = re.sub(r"[/?#].*$", "", host)
    return re.sub(r"^(www|m|mobile)\.", "", re.sub(r":\d+$", "", host))


def dup_key(app_id, site, summary, body):
    """The duplicate key of a notification: its app, the site that sent it and a short hash of its words.
    None for one with no words (nothing to compare)."""
    text = norm_text(summary) + "\n" + norm_text(body)
    if text == "\n":
        return None
    return hashlib.sha1("\0".join((app_id or "", site_host(site), text)).encode()).hexdigest()[:12]


def thread_key(explicit, summary):
    """The conversation a notification belongs to inside its app: the sender's own thread (hint x-phone-thread,
    `thread` on the API), else its title (a chat's title is the person or the group). "" when it has neither."""
    return (norm_text(explicit) or norm_text(summary))[:THREAD_MAX]


def is_web(n):
    """From a site: Chromium's own notifications and the shared web apps."""
    return bool(n.get("site")) or n.get("desktopEntry") == "phone-browser" or str(n.get("appId") or "").startswith("phone-webapp-")


def find_dup(active, app_id, key, web, t, untagged=False):
    """The active notification that a new delivery with duplicate key `key` repeats, or None. active: an iterable
    of notification dicts. Calls and progress bars are never merged. The newest match wins.
    untagged: the new delivery has no tag. Then an active untagged one with the same words is the same notification
    however old it is (#310: the Waydroid updater posted "System update available" every 17 min with a new id and no
    tag, and four piled up in the shade). Critical ones still merge only inside DUP_BURST_MS."""
    if not key:
        return None
    window = DUP_WEB_MS if web else DUP_BURST_MS
    best = None
    for n in active:
        if n.get("appId") != app_id or n.get("dup") != key or n.get("call") or n.get("progress") is not None:
            continue
        seen = n.get("seen") or n.get("updated") or 0
        if n.get("urgency", 1) >= 2:
            ok = t - seen <= DUP_BURST_MS
        else:
            ok = (untagged and not n.get("tag")) or t - seen <= window
        if ok and (not best or seen > (best.get("seen") or best.get("updated") or 0)):
            best = n
    return best


def backfill(n):
    """Thread and duplicate keys for a notification stored before #294. The duplicate key is always computed again:
    until #310 one with actions stored its last action key ("default") there."""
    if "thread" not in n:
        n["thread"] = thread_key(None, n.get("summary"))
    n["dup"] = dup_key(n.get("appId"), n.get("site"), n.get("summary"), n.get("body"))
    return n


def drop_stored_dups(items):
    """Stored active notifications without the copies an older version let through: of several with one duplicate
    key in an app, the newest stays (a site's ones however far apart, others inside the burst window).
    -> (kept, dropped ids)."""
    kept, dropped = [], []
    for n in sorted(items, key=lambda x: x.get("updated", 0), reverse=True):
        anyage = (is_web(n) or not n.get("tag")) and n.get("urgency", 1) < 2
        twin = find_dup(kept, n.get("appId"), n.get("dup"), is_web(n), 0, not n.get("tag")) if anyage else None
        if not twin and n.get("dup"):
            twin = next((k for k in kept if k.get("appId") == n.get("appId") and k.get("dup") == n["dup"] and not k.get("call")
                         and k.get("progress") is None and abs(k.get("updated", 0) - n.get("updated", 0)) <= DUP_BURST_MS), None)
        if twin:
            twin["repeats"] = twin.get("repeats", 0) + 1 + n.get("repeats", 0)
            twin["time"] = min(twin.get("time", 0), n.get("time", 0)) or twin.get("time", 0)
            dropped.append(n["id"])
        else:
            kept.append(n)
    return kept, dropped


def hint_str(hints, *names):
    for n in names:
        v = hints.get(n)
        if isinstance(v, str) and v:
            return v
    return None


# ---- the server ----------------------------------------------------------------

class Notifyd:
    def __init__(self, loop):
        self.loop = loop
        self.conn = None            # session bus connection once acquired
        self.clients = set()
        self.dl = Deadlines()       # expiry ("x", id) and snooze ("s", id) deadlines
        self.save_timer = 0
        self.next_id = 1
        self.dnd = False
        self.dnd_auto = False
        self.apps = {}              # appId -> {name, icon, count, last, allow, banner, haptic, lockscreen}
        self.snoozed = {}           # id -> {"n": notification, "until": ms}
        self.active = {}            # id -> notification dict
        self.history = []           # closed notifications, newest last
        # Do Not Disturb schedule (bedtime): {"on", "start": "HH:MM", "end": "HH:MM"}. At each edge
        # DND is switched on or off; a manual change in between holds until the next edge. One
        # CLOCK_REALTIME timerfd armed for the next edge (it also fires late after a suspend).
        self.schedule = {"on": False, "start": "22:00", "end": "07:00"}
        self.sched_fd = os.timerfd_create(time.CLOCK_REALTIME, flags=os.TFD_NONBLOCK | os.TFD_CLOEXEC)
        GLib.unix_fd_add_full(GLib.PRIORITY_DEFAULT, self.sched_fd, GLib.IOCondition.IN, self.on_sched)
        self.load()
        self.arm_schedule(startup=True)
        # #350: quiet hours are local times; on a new zone tzset (tzwatch), then switch DND and arm the next edge again.
        self.tz_mon = tzwatch.watch(lambda z: (log("time zone:", z), self.arm_schedule(startup=True)))

    # -- persistence --

    def load(self):
        try:
            with open(STATE_FILE) as f:
                s = json.load(f)
        except (OSError, ValueError):
            return
        self.next_id = max(1, int(s.get("nextId", 1)))
        self.dnd = bool(s.get("dnd", False))
        self.dnd_auto = bool(s.get("dndAuto", False))   # DND was turned on by the schedule
        if isinstance(s.get("schedule"), dict):
            self.schedule.update({k: v for k, v in s["schedule"].items() if k in ("on", "start", "end")})
        for k, v in dict(s.get("apps", {})).items():
            if isinstance(v, dict):
                self.apps[k] = self.new_app(k, v.get("name"), v.get("icon"), v)
        for k, name in dict(s.get("muted", {})).items():     # before per-app settings: muted = allow false
            a = self.apps.get(k) or self.apps.setdefault(k, self.new_app(k, name))
            if "apps" not in s:
                a["allow"] = False
        stored = [backfill(n) for n in s.get("active", []) if isinstance(n, dict) and n.get("appId") and isinstance(n.get("id"), int)]
        stored, dropped = drop_stored_dups(stored)
        if dropped:
            log("load: dropped %d stored duplicate(s): %s" % (len(dropped), dropped))
            self.next_id = max([self.next_id] + [i + 1 for i in dropped])
        for n in stored:
            if n.get("silent") or not self.app(n["appId"])["allow"]:
                continue                                     # held for a muted app by an older version
            n["silent"] = False
            n["lockscreen"] = self.app(n["appId"])["lockscreen"]
            self.active[n["id"]] = n
            self.next_id = max(self.next_id, n["id"] + 1)
            self.arm_expiry(n)
        for x in s.get("snoozed", []):
            n = x.get("n") or {}
            if isinstance(n.get("id"), int):
                self.snoozed[n["id"]] = {"n": backfill(n), "until": int(x.get("until", 0))}
                self.next_id = max(self.next_id, n["id"] + 1)
                self.arm_snooze(n["id"])
        self.history = list(s.get("history", []))[-MAX_HISTORY:]

    def save_soon(self):
        if not self.save_timer:
            self.save_timer = GLib.timeout_add(800, self.save_now)

    def save_now(self):
        self.save_timer = 0
        try:
            os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
            tmp = STATE_FILE + ".tmp"
            with open(tmp, "w") as f:
                muted = {k: a["name"] for k, a in self.apps.items() if not a["allow"]}   # kept for older readers
                json.dump({"version": 2, "nextId": self.next_id, "dnd": self.dnd, "dndAuto": getattr(self, "dnd_auto", False), "schedule": self.schedule,
                           "apps": self.apps, "muted": muted,
                           "active": list(self.active.values()), "snoozed": list(self.snoozed.values()),
                           "history": self.history[-MAX_HISTORY:]}, f)
            os.replace(tmp, STATE_FILE)
        except OSError as e:
            log("save:", e)
        return False

    # -- events to socket clients, signals to the bus --

    def push(self, ev):
        for c in list(self.clients):
            if c.sub:
                c.send(ev)

    def signal(self, name, fmt, args):
        if not self.conn:
            return
        try:
            self.conn.emit_signal(None, BUS_PATH, BUS_IFACE, name, GLib.Variant(fmt, args))
        except GLib.Error as e:
            log("signal", name, e.message)

    def state(self):
        shown = list(self.active.values())
        return {"dnd": self.dnd, "schedule": self.schedule, "count": len(shown), "unread": sum(1 for n in shown if not n.get("read")),
                "snoozed": len(self.snoozed),
                "muted": [{"appId": k, "app": a["name"]} for k, a in sorted(self.apps.items()) if not a["allow"]]}

    def push_state(self):
        self.push({"event": "state", **self.state()})
        self.save_soon()

    # -- per-app settings --

    @staticmethod
    def new_app(app_id, name=None, icon=None, src=None):
        src = src or {}
        a = {"name": name or app_id, "icon": icon or "", "count": int(src.get("count", 0) or 0), "last": int(src.get("last", 0) or 0)}
        for f in APP_FLAGS:
            a[f] = bool(src.get(f, True))
        for f in ("sound", "vibe"):
            v = src.get(f, "default")
            a[f] = v if isinstance(v, str) and NAME_RE.match(v) else "default"
        return a

    def app(self, app_id):
        """The settings of an app, created with the defaults on first sight."""
        a = self.apps.get(app_id)
        if a is None:
            a = self.apps[app_id] = self.new_app(app_id)
            if len(self.apps) > MAX_APPS:       # forget the oldest app that has only defaults
                old = sorted((v["last"], k) for k, v in self.apps.items()
                             if k != app_id and all(v[f] for f in APP_FLAGS))
                if old:
                    del self.apps[old[0][1]]
        return a

    def app_entry(self, app_id):
        a = self.apps[app_id]
        return {"appId": app_id, "name": a["name"], "icon": a["icon"], "count": a["count"],
                "allow": a["allow"], "banner": a["banner"], "haptic": a["haptic"], "lockscreen": a["lockscreen"],
                "sound": a.get("sound", "default"), "vibe": a.get("vibe", "default")}

    def app_list(self):
        return [self.app_entry(k) for k, _ in sorted(self.apps.items(), key=lambda kv: (-kv[1]["last"], kv[1]["name"].lower()))]

    def set_app(self, app_id, changes, name=None):
        a = self.app(app_id)
        if name and a["name"] == app_id:
            a["name"] = name
        for f in APP_FLAGS:
            if f in changes and changes[f] is not None:
                a[f] = bool(changes[f])
        for f in ("sound", "vibe"):
            v = changes.get(f)
            if isinstance(v, str) and NAME_RE.match(v):
                a[f] = v
        if not a["allow"]:      # blocked: whatever is in the shade from this app goes
            for nid in [n["id"] for n in self.active.values() if n["appId"] == app_id]:
                self.close(nid, REASON_UNDEFINED, signal=False)
            for nid in [i for i, x in self.snoozed.items() if x["n"]["appId"] == app_id]:
                self.drop_snooze(nid)
        for n in self.active.values():
            if n["appId"] == app_id:
                n["lockscreen"] = a["lockscreen"]
        self.push({"event": "app", "app": self.app_entry(app_id), **self.state()})
        self.save_soon()
        return self.app_entry(app_id)

    def defaults(self):
        """The owner's default tone and vibration (settings.json), read again only when the file changed."""
        try:
            m = os.stat(SETTINGS_FILE).st_mtime
        except OSError:
            m = 0
        if getattr(self, "_dflt_m", None) != m:
            self._dflt_m = m
            try:
                with open(SETTINGS_FILE) as f:
                    st = json.load(f)
            except (OSError, ValueError):
                st = {}
            snd = st.get("notifySound", "chime")
            vib = st.get("notifyVibe", "notify")
            self._dflt = (snd if isinstance(snd, str) and NAME_RE.match(snd) else "chime",
                          vib if vib in VIBES or vib == "none" else "notify")
            mode = st.get("soundMode", "ring")
            self._mode = mode if mode in ("ring", "vibrate", "silent") else "ring"
            vol = st.get("notifyVolume", st.get("ringVolume", 80))     # #199: its own level, else the ring's
            self._vol = max(0, min(100, vol)) / 100 if isinstance(vol, (int, float)) and not isinstance(vol, bool) else 0.8
            # Focus (board #76, shell/focus.mjs): while one is on, its apps get through Do Not Disturb
            f = st.get("focus") if isinstance(st.get("focus"), dict) else {}
            mode = (f.get("modes") or {}).get(f.get("active")) if f.get("active") else None
            apps = mode.get("apps") if isinstance(mode, dict) else None
            self._focus_apps = {a for a in apps if isinstance(a, str)} if isinstance(apps, list) else set()
            self._focus_on = isinstance(mode, dict) or bool(f.get("active"))
        return self._dflt

    def through_focus(self, app_id, person=False):
        """Does the active Focus let this through Do Not Disturb? Its apps, or (person) a sender the server found in its
        people (the x-phone-through hint, #184), while a Focus is on."""
        self.defaults()
        if person and getattr(self, "_focus_on", False):
            return True
        return bool(app_id) and app_id in getattr(self, "_focus_apps", set())

    def alert_out(self, a, vib, sound):
        """The vibration and the tone of one notification of an app with settings a."""
        dsnd, dvib = self.defaults()
        mode = getattr(self, "_mode", "ring")
        if mode == "silent":
            return
        if mode == "vibrate":
            sound = False
        if vib:
            v = a.get("vibe", "default")
            v = dvib if v == "default" else v
            if v in VIBES:
                self.vibrate(v)
        if sound:
            t = a.get("sound", "default")
            t = dsnd if t == "default" else t
            now = time.monotonic()
            if t != "none" and now - getattr(self, "_last_tone", 0) > 1.5:      # a burst of notifications: one tone
                self._last_tone = now
                path = os.path.join(SOUND_DIR, t + ".wav")
                if os.path.isfile(path):
                    threading.Thread(target=play_tone, args=(path, getattr(self, "_vol", 0.8)), daemon=True).start()

    def vibrate(self, pattern="notify"):
        """Ask phone-hapticd for a pattern as an alert (#182): it plays even with touch haptics off, at the owner's
        intensity. alert_out has already applied the sound mode, Do Not Disturb and the app's vibration choice."""
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(0.2)
            s.connect(HAPTIC_SOCK)
            s.sendall(("alert " + pattern + "\n").encode())
            s.close()
        except OSError:
            pass                # no hapticd: no vibration

    def alerts(self, a, urgency, quiet, app_id=None, person=False):
        """(banner, vibrate) for a notification of an app with settings a.
        Quiet ones (x-phone-silent, replaced progress, repeats) get neither. DND only lets
        critical through. Transient ones (status blips) get a banner but no vibration."""
        ok = a["allow"] and not quiet and urgency >= 1 and (not self.dnd or urgency == 2 or self.through_focus(app_id, person))
        return ok and a["banner"], ok and a["haptic"]

    def sound_ok(self, a, urgency, quiet, app_id=None, person=False):
        """A tone for this notification: as alerts() decides, and not for an app set to Silent (no banner, no haptic)."""
        return (a["allow"] and not quiet and urgency >= 1 and (not self.dnd or urgency == 2 or self.through_focus(app_id, person))
                and (a["banner"] or a["haptic"]) and a.get("sound", "default") != "none")

    # -- snooze --

    def snooze(self, nid, ms):
        n = self.active.get(nid)
        if not n:
            return "no such notification"
        ms = max(1000, min(int(ms), 24 * 3600 * 1000))
        self.dl.remove(("x", nid))
        del self.active[nid]
        n["read"] = True
        self.snoozed[nid] = {"n": n, "until": now_ms() + ms}
        self.arm_snooze(nid)
        self.push({"event": "closed", "id": nid, "reason": REASON_UNDEFINED, **self.state()})
        self.save_soon()
        return None

    def arm_snooze(self, nid):
        self.dl.remove(("s", nid))
        x = self.snoozed.get(nid)
        if x:
            self.dl.add(("s", nid), max(now_ms() + 500, x["until"]), self.wake, nid)

    def drop_snooze(self, nid):
        self.dl.remove(("s", nid))
        self.snoozed.pop(nid, None)

    def wake(self, nid):
        self.dl.remove(("s", nid))
        x = self.snoozed.pop(nid, None)
        if not x:
            return False
        n = x["n"]
        a = self.app(n["appId"])
        if not a["allow"]:
            return False
        n["updated"] = n["time"] = now_ms()
        n["read"] = False
        n["lockscreen"] = a["lockscreen"]
        self.active[nid] = n
        banner, vib = self.alerts(a, n.get("urgency", 1), False, n.get("appId"), n.get("through", False))
        snd = self.sound_ok(a, n.get("urgency", 1), False, n.get("appId"), n.get("through", False))
        if n.get("transient"):
            vib = snd = False
        self.arm_expiry(n)
        self.push({"event": "posted", "n": n, "banner": banner, "replaced": False, **self.state()})
        self.alert_out(a, vib, snd)
        self.save_soon()
        return False

    # -- the core: post, close, invoke --

    def notify(self, app_name, replaces_id, app_icon, summary, body, actions, hints, timeout, source="dbus"):
        hints = hints or {}
        app_name = (app_name or "").strip()
        entry = hint_str(hints, "desktop-entry")
        if entry:
            entry = re.sub(r"\.desktop$", "", entry)
        site = None
        if entry == "phone-browser":
            # The browser and every shared web app are one Chromium profile, so all of them send
            # desktop-entry phone-browser and app name "Chromium", with the site as the first body
            # line. Label them by web app (name, icon, per-app settings); other sites say Browser.
            first, _, rest = (body or "").partition("\n")
            site = first.strip() or None
            wa = webapp_for_site(first)
            if wa:
                entry, app_name, app_icon, body = "phone-webapp-" + wa[0], wa[1], wa[3] or app_icon, rest
            elif app_name.lower() in ("chromium", "chrome", ""):
                app_name = "Browser"
        app_id = slug(entry) or slug(app_name) or "unknown"
        tag = hint_str(hints, "x-canonical-private-synchronous", "synchronous", "private-synchronous", "x-dunst-stack-tag")

        # Which existing notification does this replace?
        nid = int(replaces_id or 0)
        if nid in self.snoozed:             # an update of a snoozed one brings it back, same id
            self.drop_snooze(nid)
        elif nid not in self.active:
            nid = 0
        if not nid and tag:
            for n in self.active.values():
                if n["appId"] == app_id and n.get("tag") == tag:
                    nid = n["id"]
                    break
        # Nothing to replace by id or tag: the same words from the same app and site again are the same notification
        # (find_dup). It keeps its id, place, time and read mark, and stays quiet.
        t = now_ms()
        plain, body_html = clean_markup(body)
        key = dup_key(app_id, site, summary, plain)
        dup = None
        if not nid and hints.get("x-phone-nodup") is not True and not isinstance(hints.get("value"), int):
            dup = find_dup(self.active.values(), app_id, key, entry == "phone-browser" or app_id.startswith("phone-webapp-") or bool(site), t, not tag)
            if dup:
                nid = dup["id"]
                log("dup: %s repeats %d (%d ms after it was last seen)" % (app_id, nid, t - (dup.get("seen") or dup["updated"])))
        prev = self.active.get(nid)

        # Android (Waydroid) sees the on-screen keyboard's virtual input device as a hardware keyboard and posts
        # "Configure physical keyboard" on every container start. There is no physical keyboard to configure, so
        # it is dropped here (owner asked what it was, 2026-11-18). Only that one notice; other Android ones post.
        if app_id.startswith("waydroid") and (summary or "").strip().lower() == "configure physical keyboard":
            if prev:
                self.close(prev["id"], REASON_UNDEFINED, signal=False)
            new_id = nid or self.next_id
            if not nid:
                self.next_id += 1
            return new_id, False

        # The app's settings. Every notification counts, also the ones a blocked app loses.
        cfg = self.app(app_id)
        cfg["name"] = app_name or entry or cfg["name"]
        if app_icon and not str(app_icon).startswith("data:"):
            cfg["icon"] = app_icon
        cfg["count"] += 1
        cfg["last"] = t
        if not cfg["allow"]:
            if prev:
                self.close(prev["id"], REASON_UNDEFINED, signal=False)
            new_id = nid or self.next_id
            if not nid:
                self.next_id += 1
            self.save_soon()
            return new_id, False

        # Actions: [key, label, ...]. "default" is the tap action and
        # "inline-reply" turns into a reply box; neither is a button.
        acts, has_default, reply = [], False, None
        pairs = list(actions or [])
        # (akey, not key: key is the duplicate key above. #310: the loop overwrote it, so a notification with
        # actions stored its last action key, "default", as its duplicate key and no later copy matched it.)
        for i in range(0, len(pairs) - 1, 2):
            akey, label = str(pairs[i]), str(pairs[i + 1])
            if akey == "default":
                has_default = True
            elif akey == "inline-reply":
                reply = {"label": label or "Reply",
                         "placeholder": hint_str(hints, "x-kde-reply-placeholder-text") or "Reply"}
            elif len(acts) < 4:
                acts.append({"key": akey, "label": label[:40] or akey})

        image = None
        for name in ("image-data", "image_data", "icon_data"):
            v = hints.get(name)
            if isinstance(v, (tuple, list)) and len(v) == 7:
                image = png_from_raw(*v)
                if image:
                    break
        if not image:
            p = hint_str(hints, "image-path", "image_path")
            if p:
                image = p

        urgency = hints.get("urgency")
        urgency = urgency if isinstance(urgency, int) and 0 <= urgency <= 2 else 1
        value = hints.get("value")
        progress = max(0, min(100, int(value))) if isinstance(value, int) and not isinstance(value, bool) else None
        nav = hint_str(hints, "x-phone-navigate")
        n = {
            "id": nid or self.next_id,
            "app": app_name or (entry or "Unknown"),
            "appId": app_id,
            "desktopEntry": entry,
            "icon": app_icon or "",
            "image": image,
            "summary": (summary or "")[:300],
            "body": plain,
            "bodyHtml": body_html,
            "actions": acts,
            "hasDefault": has_default,
            "reply": reply,
            "urgency": urgency,
            "category": hint_str(hints, "category") or "",
            "transient": hints.get("transient") is True,
            "resident": hints.get("resident") is True,
            "progress": progress,
            "tag": tag,
            "thread": thread_key(hint_str(hints, "x-phone-thread"), summary),   # its conversation inside the app (stacks, #294)
            "dup": key,                                        # duplicate key: app, site and a hash of the words
            "seen": t,                                         # the last delivery, repeats included
            "repeats": (dup.get("repeats", 0) + 1) if dup else (prev.get("repeats", 0) if prev else 0),
            "navigate": nav,
            "site": site,                                      # notifying origin/host from Chromium (phone-browser / shared web apps)
            "openFile": hint_str(hints, "x-phone-open"),      # a tap opens this file (browser downloads)
            # its sender is in the active Focus's people (#184); only from the server's API, so an app cannot set it
            "through": source == "api" and hints.get("x-phone-through") is True,
            "timeout": int(timeout),
            "time": prev["time"] if prev else t,
            "updated": dup["updated"] if dup else t,
            "read": bool(dup and dup.get("read")),
            "silent": False,
            "lockscreen": cfg["lockscreen"],
            "source": source,
        }
        if not nid:
            self.next_id += 1
        # A call coming in: the call framework (shell/calls.mjs) rings and posts its own call notification with Answer
        # and Decline, so this one stays in the shade without a banner or a buzz of its own.
        call = is_call(app_id, n)
        if call:
            n["call"] = True
        self.active[n["id"]] = n

        # Alerts: not for low urgency or silent hints; DND only lets critical through;
        # a progress update or an unchanged repeat of the same notification stays quiet.
        quiet = (call or bool(dup) or hints.get("x-phone-silent") is True
                 or bool(prev and prev.get("progress") is not None and progress is not None)
                 or bool(prev and prev["summary"] == n["summary"] and prev["body"] == n["body"]))
        person = source == "api" and hints.get("x-phone-through") is True
        banner, vib = self.alerts(cfg, urgency, quiet, app_id, person)
        snd = self.sound_ok(cfg, urgency, quiet, app_id, person)
        if n["transient"] or (n["timeout"] > 0 and n["timeout"] <= 2000):
            vib = snd = False
        self.arm_expiry(n)
        self.trim()
        self.push({"event": "posted", "n": n, "banner": banner, "replaced": bool(prev), **self.state()})
        self.alert_out(cfg, vib, snd)
        self.save_soon()
        return n["id"], banner

    def arm_expiry(self, n):
        self.dl.remove(("x", n["id"]))
        if n.get("resident"):
            return
        t = n.get("timeout", -1)
        ms = t if t > 0 else (TRANSIENT_MS if n.get("transient") else 0)
        if ms > 0:
            elapsed = max(0, now_ms() - n["updated"])
            self.dl.add(("x", n["id"]), now_ms() + max(100, ms - elapsed), self.expire, n["id"])

    def expire(self, nid):
        self.close(nid, REASON_EXPIRED)
        return False

    def trim(self):
        while len(self.active) > MAX_ACTIVE:
            oldest = min(self.active.values(), key=lambda x: x["updated"])
            self.close(oldest["id"], REASON_UNDEFINED, signal=False)

    def close(self, nid, reason, signal=True):
        if nid in self.snoozed:             # the app closed a snoozed notification
            self.drop_snooze(nid)
            if signal:
                self.signal("NotificationClosed", "(uu)", (nid, reason))
            self.push_state()
            return True
        n = self.active.pop(nid, None)
        if not n:
            return False
        self.dl.remove(("x", nid))
        n["closedAt"] = now_ms()
        n["reason"] = reason
        n["read"] = True
        self.history.append(n)
        del self.history[:-MAX_HISTORY]
        if signal:
            self.signal("NotificationClosed", "(uu)", (nid, reason))
        self.push({"event": "closed", "id": nid, "reason": reason, **self.state()})
        self.save_soon()
        return True

    def invoke(self, nid, key):
        n = self.active.get(nid)
        if not n:
            return "no such notification"
        if key != "default" and not any(a["key"] == key for a in n["actions"]):
            return "no such action"
        self.signal("ActionInvoked", "(us)", (nid, key))
        self.push({"event": "invoked", "id": nid, "key": key})     # the server's own notifications (shell/calls.mjs)
        if not n["resident"]:
            self.close(nid, REASON_DISMISSED)
        return None

    def reply(self, nid, text):
        n = self.active.get(nid)
        if not n or not n.get("reply"):
            return "this notification has no reply box"
        self.signal("NotificationReplied", "(us)", (nid, text[:2000]))
        self.signal("ActionInvoked", "(us)", (nid, "inline-reply"))
        if not n["resident"]:
            self.close(nid, REASON_DISMISSED)
        return None

    def set_dnd(self, on, auto=False):
        # auto: the schedule changed it. A manual change clears the mark, so the schedule never
        # turns off a DND the owner switched on by hand.
        self.dnd = bool(on)
        self.dnd_auto = bool(on and auto)
        self.push_state()

    # -- Do Not Disturb schedule --

    @staticmethod
    def _minutes(hhmm):
        h, m = (int(x) for x in str(hhmm).split(":"))
        return h * 60 + m

    def in_window(self, t=None):
        lt = time.localtime(t)
        cur = lt.tm_hour * 60 + lt.tm_min
        a, b = self._minutes(self.schedule["start"]), self._minutes(self.schedule["end"])
        return (a <= cur < b) if a < b else (cur >= a or cur < b)

    def arm_schedule(self, startup=False):
        """Arm the timerfd for the next start or end edge (disarm when the schedule is off)."""
        if not self.schedule.get("on"):
            os.timerfd_settime(self.sched_fd, flags=0, initial=0)
            return
        try:
            edges = [self._minutes(self.schedule["start"]), self._minutes(self.schedule["end"])]
        except (ValueError, KeyError):
            return
        if startup and self.in_window() and not self.dnd:
            self.set_dnd(True, auto=True)
        elif startup and not self.in_window() and self.dnd and getattr(self, "dnd_auto", False):
            # The phone was off or asleep when the window ended: end the scheduled DND now.
            log("schedule: Do Not Disturb off (window ended while the service was down)")
            self.set_dnd(False, auto=True)
        now = time.time()
        lt = time.localtime(now)
        cand = []
        for day in (0, 1):
            for e in edges:
                # mktime normalises the day overflow and handles DST
                t = time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday + day, e // 60, e % 60, 0, 0, 0, -1))
                if t > now + 1:
                    cand.append(t)
        if cand:
            os.timerfd_settime(self.sched_fd, flags=os.TFD_TIMER_ABSTIME, initial=min(cand))

    def on_sched(self, fd, _cond):
        try:
            os.read(fd, 8)
        except OSError:
            pass
        if self.schedule.get("on"):
            want = self.in_window(time.time() + 1)
            if want != self.dnd:
                log("schedule:", "Do Not Disturb on" if want else "Do Not Disturb off")
                self.set_dnd(want, auto=True)
        self.arm_schedule()
        return True

    def set_schedule(self, a):
        sch = dict(self.schedule)
        if isinstance(a.get("on"), bool):
            sch["on"] = a["on"]
        for k in ("start", "end"):
            v = a.get(k)
            if v is not None:
                if not isinstance(v, str) or not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", v):
                    return "start and end are HH:MM (24 h)"
                sch[k] = v
        if sch["start"] == sch["end"]:
            return "start and end must differ"
        turned_on = sch["on"] and not self.schedule.get("on")
        self.schedule = sch
        if turned_on or (sch["on"] and (a.get("start") or a.get("end"))):
            if self.in_window() != self.dnd:
                self.set_dnd(self.in_window(), auto=True)
        self.arm_schedule()
        self.push_state()
        return None

    def set_mute(self, app_id, on, name=None):
        return self.set_app(app_id, {"allow": not on}, name)

    def mark_read(self, nid=None):
        for n in self.active.values():
            if nid is None or n["id"] == nid:
                n["read"] = True
        self.push_state()

    # -- D-Bus --

    def on_bus_acquired(self, conn, _name):
        self.conn = conn
        info = Gio.DBusNodeInfo.new_for_xml(XML)
        conn.register_object(BUS_PATH, info.interfaces[0], self.on_call, None, None)

    def on_call(self, _conn, sender, _path, _iface, method, params, inv):
        try:
            if method == "Notify":
                (app, rid, icon, summary, body, actions, hints, timeout) = params.unpack()
                nid, _ = self.notify(app, rid, icon, summary, body, actions, hints, timeout)
                inv.return_value(GLib.Variant("(u)", (nid,)))
            elif method == "CloseNotification":
                (nid,) = params.unpack()
                self.close(nid, REASON_CLOSED)   # closing an unknown id is not an error
                inv.return_value(None)
            elif method == "GetCapabilities":
                inv.return_value(GLib.Variant("(as)", (CAPABILITIES,)))
            elif method == "GetServerInformation":
                inv.return_value(GLib.Variant("(ssss)", ("phone-notifyd", "phone", "1.0", "1.2")))
            else:
                inv.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)
        except Exception as e:
            log("call", method, repr(e))
            inv.return_dbus_error("org.freedesktop.DBus.Error.Failed", str(e))

    def on_name_lost(self, _conn, _name):
        log("lost the org.freedesktop.Notifications name (is mako or another server still running?)")
        self.loop.quit()
        sys.exit(1)

    # -- socket commands --

    def command(self, cmd, a):
        if cmd == "state":
            return self.state()
        if cmd == "list":
            items = sorted(self.active.values(), key=lambda n: n["updated"], reverse=True)
            out = {"items": items, **self.state()}
            if a.get("history"):
                out["history"] = list(reversed(self.history[-int(a.get("limit", MAX_HISTORY)):]))
            return out
        if cmd == "get":
            n = self.active.get(int(a.get("id", 0)))
            return {"n": n} if n else {"ok": False, "error": "no such notification"}
        if cmd == "notify":
            acts = []
            for x in a.get("actions") or []:
                acts += [str(x.get("key", "")), str(x.get("label", ""))]
            if a.get("reply"):
                acts += ["inline-reply", str(a.get("replyLabel") or "Reply")]
            if a.get("default"):
                acts += ["default", ""]
            hints = {"urgency": {"low": 0, "normal": 1, "critical": 2}.get(a.get("urgency", "normal"), a.get("urgency", 1))}
            if not isinstance(hints["urgency"], int):
                hints["urgency"] = 1
            for k_in, k_out in (("category", "category"), ("desktopEntry", "desktop-entry"), ("tag", "x-canonical-private-synchronous"),
                                ("replyPlaceholder", "x-kde-reply-placeholder-text"), ("image", "image-path")):
                if a.get(k_in):
                    hints[k_out] = str(a[k_in])
            if a.get("transient"):
                hints["transient"] = True
            if a.get("resident"):
                hints["resident"] = True
            if a.get("silent"):
                hints["x-phone-silent"] = True
            if a.get("thread"):
                hints["x-phone-thread"] = str(a["thread"])
            if a.get("nodup") is True:
                hints["x-phone-nodup"] = True       # every delivery is its own notification (a counter, a test)
            if a.get("through") is True:
                hints["x-phone-through"] = True     # the server found its sender in the active Focus's people (#184)
            if isinstance(a.get("progress"), (int, float)):
                hints["value"] = int(a["progress"])
            if a.get("navigate"):
                hints["x-phone-navigate"] = a["navigate"] if isinstance(a["navigate"], str) else json.dumps(a["navigate"])
            nid, banner = self.notify(a.get("app", "Phone"), a.get("replaces", 0), a.get("icon", ""), a.get("title", ""),
                                      a.get("body", ""), acts, hints, int(a.get("timeout", -1)), source="api")
            return {"id": nid, "banner": banner}
        if cmd == "close":
            return {"closed": self.close(int(a.get("id", 0)), int(a.get("reason", REASON_CLOSED)))}
        if cmd == "close-tag":
            ids = [n["id"] for n in self.active.values()
                   if n.get("tag") == a.get("tag") and (not a.get("app") or n["appId"] == slug(a["app"]))]
            for i in ids:
                self.close(i, REASON_CLOSED)
            return {"closed": len(ids)}
        if cmd == "dismiss":
            return {"closed": self.close(int(a.get("id", 0)), REASON_DISMISSED)}
        if cmd == "clear":
            # all of them, one app's, one conversation of an app (thread), or the listed ids (a swiped stack: only
            # what the owner saw goes, not one that arrived during the swipe)
            app, thread = a.get("appId"), a.get("thread")
            only = set(int(i) for i in a["ids"] if isinstance(i, (int, float))) if isinstance(a.get("ids"), list) else None
            ids = [n["id"] for n in self.active.values() if (not app or n["appId"] == app)
                   and (thread is None or n.get("thread", "") == thread) and (only is None or n["id"] in only)]
            for i in ids:
                self.close(i, REASON_DISMISSED)
            return {"closed": len(ids)}
        if cmd == "action":
            err = self.invoke(int(a.get("id", 0)), str(a.get("key", "default")))
            return {"ok": False, "error": err} if err else {}
        if cmd == "reply":
            err = self.reply(int(a.get("id", 0)), str(a.get("text", "")))
            return {"ok": False, "error": err} if err else {}
        if cmd == "read":
            self.mark_read(int(a["id"]) if a.get("id") else None)
            return {}
        if cmd == "dnd":
            self.set_dnd(a.get("on"))
            return {"dnd": self.dnd}
        if cmd == "schedule":
            if any(k in a for k in ("on", "start", "end")):
                err = self.set_schedule(a)
                if err:
                    return {"ok": False, "error": err}
            return {"schedule": self.schedule, "dnd": self.dnd, "active": bool(self.schedule.get("on")) and self.in_window()}
        if cmd == "mute":
            app_id = slug(a.get("appId") or a.get("app"))
            if not app_id:
                return {"ok": False, "error": "missing app"}
            self.set_mute(app_id, bool(a.get("on", True)), a.get("app"))
            return {}
        if cmd == "apps":
            return {"apps": self.app_list()}
        if cmd == "app-set":
            app_id = slug(a.get("appId"))
            if not app_id:
                return {"ok": False, "error": "missing appId"}
            ch = {f: a.get(f) for f in APP_FLAGS if isinstance(a.get(f), bool)}
            ch.update({f: a.get(f) for f in ("sound", "vibe") if isinstance(a.get(f), str)})
            return {"app": self.set_app(app_id, ch, a.get("name"))}
        if cmd == "snooze":
            err = self.snooze(int(a.get("id", 0)), int(float(a.get("minutes", 15)) * 60000))
            return {"ok": False, "error": err} if err else {}
        if cmd == "unsnooze":
            nid = int(a.get("id", 0))
            if nid not in self.snoozed:
                return {"ok": False, "error": "not snoozed"}
            self.snoozed[nid]["until"] = 0
            self.arm_snooze(nid)
            return {}
        if cmd == "clear-history":
            self.history.clear()
            self.save_soon()
            return {}
        return {"ok": False, "error": f"unknown command {cmd}"}


class Client:
    """One connection on the unix socket."""

    MAX_QUEUED = 512            # lines waiting for a slow reader before it is dropped

    def __init__(self, d, conn):
        self.d, self.conn, self.sub = d, conn, False
        self.out = conn.get_output_stream()
        self.queue = []             # encoded lines not yet handed to the stream
        self.writing = False
        self.closed = False
        self.inp = Gio.DataInputStream.new(conn.get_input_stream())
        d.clients.add(self)
        self.read()

    def read(self):
        self.inp.read_line_async(GLib.PRIORITY_DEFAULT, None, self.on_line)

    def on_line(self, stream, res):
        try:
            line, _ = stream.read_line_finish_utf8(res)
        except GLib.Error:
            line = None
        if line is None:
            self.close()
            return
        try:
            req = json.loads(line)
            cmd = req.get("cmd")
            if cmd == "subscribe":
                self.sub = True
                out = {}
            else:
                out = self.d.command(cmd, req)
            out = {"ok": True, **out} if out.get("ok") is None else out
        except Exception as e:
            log("command:", repr(e))
            out = {"ok": False, "error": str(e)}
            req = {}
        out["rid"] = req.get("rid")
        self.send(out)
        self.read()

    def send(self, obj):
        """Queue a line and write it asynchronously. A blocking write_all on the main loop let one stalled reader
        (phone-server busy or stopped) hang every app's Notify call (#142); a reader that falls MAX_QUEUED lines behind
        is dropped instead (phone-server reconnects and subscribes again)."""
        if self.closed:
            return
        if len(self.queue) >= self.MAX_QUEUED:
            log("client: %d lines unread, dropping it" % len(self.queue))
            self.close()
            return
        self.queue.append((json.dumps(obj) + "\n").encode())
        self.flush()

    def flush(self):
        if self.writing or not self.queue or self.closed:
            return
        data, self.queue = b"".join(self.queue), []
        self.writing = True
        self.out.write_all_async(data, GLib.PRIORITY_DEFAULT, None, self.on_written)

    def on_written(self, stream, res):
        self.writing = False
        try:
            stream.write_all_finish(res)
        except GLib.Error:
            self.close()
            return
        self.flush()

    def close(self):
        if self.closed:
            return
        self.closed = True
        self.queue = []
        self.d.clients.discard(self)
        try:
            self.conn.close(None)
        except GLib.Error:
            pass


def serve_socket(d):
    try:
        os.unlink(SOCK)
    except FileNotFoundError:
        pass
    svc = Gio.SocketService.new()
    svc.add_address(Gio.UnixSocketAddress.new(SOCK), Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, None)
    os.chmod(SOCK, 0o600)
    svc.connect("incoming", lambda _s, conn, _src: bool(Client(d, conn)) or True)
    svc.start()
    return svc


def main():
    loop = GLib.MainLoop()
    d = Notifyd(loop)
    svc = serve_socket(d)  # noqa: F841 (keep a reference)
    Gio.bus_own_name(Gio.BusType.SESSION, BUS_NAME,
                     Gio.BusNameOwnerFlags.REPLACE | Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT,
                     d.on_bus_acquired, lambda *_: log("ready, owning", BUS_NAME), d.on_name_lost)

    def stop(*_):
        d.save_now()
        loop.quit()
        return False
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, stop)
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, stop)
    loop.run()
    try:
        os.unlink(SOCK)
    except OSError:
        pass


if __name__ == "__main__":
    main()
