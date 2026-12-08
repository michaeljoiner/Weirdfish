#!/usr/bin/python3 -I
# SPDX-License-Identifier: MIT
"""locker-fallback: a plain session lock for when phone-locker cannot start (issue #935, docs/SECURITY.md).

phone-locker (~/phone/shell/phone-locker.py) is the lock screen: WebKit, the passcode keys, notifications. It lives in
~/phone, which the owner's agents edit, so one bad edit (a syntax error, a missing import) or a broken WebKit update
used to leave a "locked" phone with no session lock at all: only the home page's overlay, which native layers get
past. This file is root-owned, outside ~/phone, and needs only GTK 4 and gtk4-session-lock: a black screen with the
time, a passcode field and its own keys (digits, or letters for an alphanumeric passcode). It takes the session lock,
sends the passcode to phone-server (POST /api/seen, checked by phone-pin as always), and lets go only when the server
says unlocked. It steps aside (exits, keeping the session locked) when the real locker is back and holds the lock.

Started by phone-server and bin/session-start when a lock has no locker holding it after a few seconds
(phone-locker-fallback.service, a user unit in /etc/systemd/user). Needs LD_PRELOAD=/usr/lib/libgtk4-layer-shell.so.
"""
import json
import os
import socket
import sys
import time
import urllib.request

import gi

gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
gi.require_version("Gtk4SessionLock", "1.0")
from gi.repository import Gdk, Gio, GLib, Gtk  # noqa: E402
from gi.repository import Gtk4SessionLock as SessionLock  # noqa: E402

RUN = os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid())
API = "http://127.0.0.1:7777"
READY = os.path.join(RUN, "phone-locker-ready")
TOKEN = os.path.join(RUN, "phone-api-token")
ROWS = ["1234567890", "qwertyuiop", "asdfghjkl", "zxcvbnm"]
CSS = b"""
window, .fb { background: #000; color: #fff; }
.fb-time { font-size: 44px; font-weight: 600; }
.fb-title { font-size: 20px; font-weight: 600; }
.fb-sub { font-size: 14px; color: rgba(255,255,255,0.7); }
.fb-dots { font-size: 26px; letter-spacing: 6px; min-height: 36px; }
.fb button { background: rgba(255,255,255,0.14); color: #fff; border-radius: 40px; border: none; box-shadow: none;
  font-size: 26px; min-width: 72px; min-height: 72px; }
.fb button:active { background: rgba(255,255,255,0.45); }
.fb .k { font-size: 18px; min-width: 30px; min-height: 52px; border-radius: 10px; padding: 0; }
.fb .wide { font-size: 15px; border-radius: 26px; min-height: 52px; }
"""


def log(*a):
    print("locker-fallback:", *a, flush=True)


def token():
    try:
        with open(TOKEN) as f:
            return f.read().strip()
    except OSError:
        return ""


def api(path, body=None, timeout=10):
    """(http status, json) or (0, {}) when the server does not answer."""
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(API + path, data=data, method="POST" if body is not None else "GET")
    req.add_header("X-Phone-Token", token())
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, json.loads(r.read().decode("utf-8", "replace") or "{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read().decode("utf-8", "replace") or "{}")
        except ValueError:
            return e.code, {}
    except Exception:  # noqa: BLE001
        return 0, {}


def hypr_restore(on):
    """misc.allow_session_lock_restore for our own lock() only (as phone-locker.py does after a crashed locker)."""
    sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    try:
        if not sig:
            d = os.path.join(RUN, "hypr")
            sig = max(os.listdir(d), key=lambda s: os.path.getmtime(os.path.join(d, s)))
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(1.0)
            s.connect(os.path.join(RUN, "hypr", sig, ".socket.sock"))
            s.sendall(("eval hl.config({ misc = { allow_session_lock_restore = %s } })" % ("true" if on else "false")).encode())
            s.recv(64)
    except (OSError, ValueError):
        pass


class Fallback(Gtk.Application):
    def __init__(self):
        super().__init__(application_id="org.phone.LockerFallback", flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.lock = None
        self.wins = {}
        self.code = ""
        self.busy = False
        self.done = False
        self.tries = 0
        self.kind = "digits"
        self.plen = 6

    def do_activate(self):
        self.hold()
        st, s = api("/api/status", timeout=3)
        if st == 200 and s.get("locked") is False:
            log("the server says unlocked: nothing to lock")
            self.quit()
            return
        pin = (s or {}).get("pin") or {}
        self.kind = "text" if pin.get("kind") == "text" else "digits"
        self.plen = pin.get("len") or 6
        prov = Gtk.CssProvider()
        prov.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), prov, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        self.lock = SessionLock.Instance.new()
        self.lock.connect("locked", self.on_locked)
        self.lock.connect("failed", self.on_failed)
        self.lock.connect("unlocked", lambda *_: self.finish())
        self.lock.connect("monitor", lambda _l, m: self.window(m))
        self.lock.lock()
        GLib.timeout_add_seconds(2, self.poll)
        import signal
        for sg in (signal.SIGTERM, signal.SIGINT):
            GLib.unix_signal_add(GLib.PRIORITY_HIGH, sg, self.on_signal)
        log("lock requested (%s passcode)" % self.kind)

    def on_signal(self):
        # A stop lets the lock go only when the server says unlocked (as phone-locker): a stray kill is not an unlock.
        self.release()
        if not self.done:
            log("signal while locked: staying")
        return True

    def on_failed(self, _lock):
        # Someone holds the lock already (the real locker came back, or a dead one left it): take it over once, as
        # phone-locker does, with the restore option on only for this request.
        if self.tries == 0:
            self.tries = 1
            log("the compositor refused the lock: taking it over")
            hypr_restore(True)
            self.lock = SessionLock.Instance.new()
            self.lock.connect("locked", self.on_locked)
            self.lock.connect("failed", self.on_failed)
            self.lock.connect("unlocked", lambda *_: self.finish())
            self.lock.connect("monitor", lambda _l, m: self.window(m))
            self.lock.lock()
            return
        hypr_restore(False)
        try:
            with open(READY) as f:
                held = f.read().strip() not in ("", "fallback")
        except OSError:
            held = False
        log("could not take the session lock" + (" (phone-locker holds it)" if held else ""))
        self.quit()
        sys.exit(0 if held else 1)          # held by the real locker: done; else the unit tries again

    def on_locked(self, _lock):
        hypr_restore(False)
        log("session locked (fallback)")
        try:
            with open(READY, "w") as f:
                f.write("fallback")
        except OSError:
            pass
        mons = Gdk.Display.get_default().get_monitors()
        for i in range(mons.get_n_items()):
            self.window(mons.get_item(i))

    def window(self, mon):
        key = mon.get_connector() or str(id(mon))
        if key in self.wins:
            return
        self.wins[key] = None
        win = Gtk.Window()
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=14)
        box.add_css_class("fb")
        box.set_valign(Gtk.Align.CENTER)
        box.set_halign(Gtk.Align.CENTER)
        self.time = Gtk.Label(css_classes=["fb-time"])
        title = Gtk.Label(label="Enter Passcode", css_classes=["fb-title"])
        self.sub = Gtk.Label(label="The lock screen could not start; this plain one stands in", css_classes=["fb-sub"])
        self.sub.set_wrap(True)
        self.dots = Gtk.Label(label="", css_classes=["fb-dots"])
        box.append(self.time)
        box.append(title)
        box.append(self.sub)
        box.append(self.dots)
        box.append(self.keys())
        win.set_child(box)
        self.lock.assign_window_to_monitor(win, mon)
        win.present()
        self.wins[key] = win
        self.tick()
        GLib.timeout_add_seconds(10, self.tick)

    def keys(self):
        grid = Gtk.Grid(row_spacing=10, column_spacing=6 if self.kind == "text" else 22)
        grid.set_halign(Gtk.Align.CENTER)

        def key(label, fn, r, c, w=1, cls=None):
            b = Gtk.Button(label=label)
            if cls:
                b.add_css_class(cls)
            b.connect("clicked", lambda *_: fn())
            grid.attach(b, c, r, w, 1)

        if self.kind == "digits":
            for i, d in enumerate("123456789"):
                key(d, lambda d=d: self.add(d), i // 3, i % 3)
            key("0", lambda: self.add("0"), 3, 1)
            key("Del", self.delete, 3, 2, cls="wide")
            return grid
        for r, row in enumerate(ROWS):
            for c, ch in enumerate(row):
                key(ch, lambda ch=ch: self.add(ch), r, c, cls="k")
        self.shift = False
        key("Shift", self.toggle_shift, 4, 0, 2, "wide")
        key("Space", lambda: self.add(" "), 4, 2, 4, "wide")
        key("Del", self.delete, 4, 6, 2, "wide")
        key("Unlock", self.submit, 4, 8, 2, "wide")
        return grid

    def toggle_shift(self):
        self.shift = not self.shift

    def tick(self):
        if getattr(self, "time", None) is not None:
            self.time.set_label(time.strftime("%-I:%M"))
        return not self.done

    def add(self, ch):
        if self.busy or len(self.code) >= 64:
            return
        if getattr(self, "shift", False) and ch.isalpha():
            ch = ch.upper()
            self.shift = False
        self.code += ch
        self.dots.set_label("●" * len(self.code))
        if self.kind == "digits" and len(self.code) >= self.plen:
            GLib.timeout_add(80, self.submit)

    def delete(self):
        self.code = self.code[:-1]
        self.dots.set_label("●" * len(self.code))

    def submit(self):
        if self.busy or not self.code:
            return False
        self.busy = True
        code, self.code = self.code, ""
        self.dots.set_label("")
        st, r = api("/api/seen", {"pin": code})
        self.busy = False
        if st == 200:
            self.release()
        elif st == 429 or (r or {}).get("retryMs"):
            self.sub.set_label("Too many tries. Try again in %d s" % max(1, round((r.get("retryMs") or 0) / 1000)))
        elif st == 0:
            self.sub.set_label("The phone's server does not answer; try again in a moment")
        elif st == 503:
            self.sub.set_label("The passcode check is not available")
        else:
            self.sub.set_label("Wrong passcode")
        return False

    def poll(self):
        if self.done:
            return False
        st, s = api("/api/status", timeout=3)
        if st == 200 and s.get("locked") is False:
            log("the server says unlocked")
            self.release()
            return False
        try:
            with open(READY) as f:
                mine = f.read().strip() == "fallback"
        except OSError:
            mine = True
        if not mine:
            # The real locker took the lock over (it writes its own ready file): step aside, the session stays locked.
            log("phone-locker holds the lock again: leaving")
            self.done = True
            self.quit()
            return False
        return True

    def release(self):
        if self.done:
            return
        st, s = api("/api/status", timeout=3)
        if not (st == 200 and s.get("locked") is False):
            return                           # only the server's word lets the lock go
        log("unlocked by the server: releasing")
        self.lock.unlock()
        Gdk.Display.get_default().sync()
        GLib.timeout_add(1200, self.finish)

    def finish(self):
        if self.done:
            return False
        self.done = True
        try:
            with open(READY) as f:
                if f.read().strip() == "fallback":
                    os.unlink(READY)
        except OSError:
            pass
        self.quit()
        return False


if __name__ == "__main__":
    if Gdk.Display.get_default() is None:
        log("no Wayland display")
        sys.exit(1)
    sys.exit(Fallback().run(None))
