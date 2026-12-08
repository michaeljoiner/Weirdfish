#!/usr/bin/python3
# SPDX-License-Identifier: MIT
"""phone-locker: the lock screen as a real Wayland session lock (ext-session-lock-v1).

Started by phone-server (setLocked, and as the standby a few seconds after each unlock and at server start) or by
Hyprland at session start when a PIN is set. The standby (#172) holds nothing: it has Python, GTK and the network
session ready and takes the lock when the server writes the flag (inotify), skipping 300 to 500 ms of start-up. It takes the session lock,
shows http://127.0.0.1:7777/lock.html on every output (WebKit, same stack as phone-shell) and keeps the lock until
phone-server says it is unlocked (GET /api/status, locked false; it unlocks after a good PIN or a plain swipe with no
PIN). The server removing the lock flag file $XDG_RUNTIME_DIR/phone-locked, the page's {op:"unlock"} and SIGTERM or
SIGINT (systemctl --user stop phone-locker) are only the moments it asks: any of them releases the lock only when
the server confirms. A process that deletes the flag or sends a signal by itself, a server that does not answer, and
a crash all leave the session locked (2026-10-31; before, any of those unlocked). While the lock is held Hyprland
draws and sends input to nothing else. If this process dies the compositor keeps the session locked (it shows its
own lock-lost screen) and systemd restarts the unit, which takes the lock over again.

Taking over (2026-11-03, task #4): misc.allow_session_lock_restore stays false (hypr/hyprland.lua). With it true,
Hyprland handed the lock to ANY new ext-session-lock client even while this one held it, so any Wayland client,
a sandboxed app too, could lock and unlock at once (tmp/media/sec/restore-ab.out). With it false a second client
gets a protocol error and is disconnected, and so does this locker when a crashed one left the session locked.
So: every start locks with restore off; a start that dies before "locked" leaves RETRY behind, and the next start
(systemd, 1 s later) turns restore on just for its own lock() and off again at "locked" or "failed".
A missing flag file is not an unlock either: with no flag this still locks unless the server says unlocked.
The manual way out is the API: POST /api/seen (with {pin}).

Confirm mode ("Confirm it's you", docs/SECURITY.md C1 to C9): while the phone is unlocked the server writes
$XDG_RUNTIME_DIR/phone-confirm.json {"id"} and starts this unit; when the server says that request is running, this
takes the session lock and shows confirm.html?id=ID instead of the lock page (the one surface nothing can draw over
or send input to). It gives the lock back only when the server says the request has ended and the phone is unlocked;
it never treats that as an unlock and never asks for one. A lock request while it runs wins: the flag appears, the
page becomes the lock page and the server ends the confirm as a no. A server that stops answering: after the
request's longest life (130 s) it gives the lock back if no lock flag exists (the state before the confirm). A death
while holding it leaves CONFIRM_HELD behind: the next start takes the lock over and gives it back (or locks, if the
server says locked).
Needs LD_PRELOAD=/usr/lib/libgtk4-layer-shell.so (phone-locker.service). Docs: docs/SECURITY.md.
"""
import json
import os
import signal
import sys
import time

import gi

gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
gi.require_version("Gtk4SessionLock", "1.0")
gi.require_version("Soup", "3.0")
from gi.repository import Gdk, Gio, GLib, Gtk, WebKit  # noqa: E402
from gi.repository import Gtk4SessionLock as SessionLock  # noqa: E402
from gi.repository import Soup  # noqa: E402

RUN = os.environ.get("XDG_RUNTIME_DIR", "/tmp")
FLAG = os.path.join(RUN, "phone-locked")
READY = os.path.join(RUN, "phone-locker-ready")
LOCK_SHOWN = os.path.join(RUN, "phone-lock-shown")
LOCK_DRAWN = os.path.join(RUN, "phone-lock-drawn")
# The locker's own "frame drawn" (#169): phone-lock-drawn has two writers, the home page (phone-shell.py) and this
# page, and the home page answers first, so bin/aod lit the panel on the home page's AOD and the locker's AOD
# replaced it about 0.8 s later (owner 2026-11-14: "shows one AOD lock screen, then a different one"). bin/aod on
# clears this file and keeps the backlight at 0 until it is back.
LOCKER_DRAWN = os.path.join(RUN, "phone-locker-drawn")
LOCK_SOON = os.path.join(RUN, "phone-lock-soon")      # bin/power-key: the key went down on a lit screen (#172)
WARM_S = 4
# The server removes the lock flag the moment it accepts the passcode (or a finger, or the API). Letting go right then
# (8 to 110 ms after the yes, journal 2026-11-19) cut the page's fly-off short and showed Hyprland the home page's last
# frame before it had redrawn: its always-on view, black (#233, "flashes black between the passcode and the app grid").
# So the flag only starts this grace: the page flies off (lock.js finishUnlock, 260 to 380 ms, Reduce motion 180) and
# sends {op:"unlock"}, which lets go; the home page draws its grid under the lock meanwhile. The timer is the backstop
# for a page that never says so (hung, or dark with the screen off).
FLAG_GRACE_MS = 450
URL = os.environ.get("PHONE_LOCK_URL", "http://127.0.0.1:7777/lock.html")
API = os.environ.get("PHONE_API", "http://127.0.0.1:7777").rstrip("/")
TOKEN_FILE = os.path.join(RUN, "phone-api-token")
RETRY = os.path.join(RUN, "phone-locker-retry")      # a start that died before "locked": the next one takes over
CONFIRM = os.path.join(RUN, "phone-confirm.json")     # the server's confirm request: {"id"} (confirm mode)
CONFIRM_HELD = os.path.join(RUN, "phone-confirm-held")  # this process holds the session lock for a confirm
CONFIRM_URL = URL.split("?")[0].rsplit("/", 1)[0] + "/confirm.html"
CONFIRM_MAX_S = 130                                   # authconfirm.mjs: 120 s at most, plus a margin
REFRESH_BUSY = os.path.join(RUN, "phone-refresh-busy")  # phone-idled's hint: keep the panel at full rate (shell/idled.py)
# As phone-shell.py (docs/SHELL.md "Frame rate"): WebKit held the lock page to 60 fps (rAF every 16.7 ms, measured on
# the passcode pane 2026-11-04: p50 17.0 ms) although the panel runs at 120 Hz.
WEBKIT_FEATURES = {"PreferPageRenderingUpdatesNear60FPS": False, "UseDamagingInformationForCompositing": False}


def full_frame_rate(settings):
    try:
        feats = WebKit.Settings.get_all_features()
        for i in range(feats.get_length()):
            f = feats.get(i)
            if f.get_identifier() in WEBKIT_FEATURES:
                settings.set_feature_enabled(f, WEBKIT_FEATURES[f.get_identifier()])
    except Exception as e:  # noqa: BLE001
        log("full_frame_rate:", e)


def block_pinch(view):
    """No pinch zoom on the lock screen (owner 2026-11-14: it zoomed). Same as phone-shell.py's block_pinch: WebKit's
    own GtkGestureZoom is switched off, a capture-phase one claims any two-finger sequence first, and the zoom level is
    pinned to 1.0. lock.html's viewport meta alone does not stop WebKitGTK's pinch."""
    try:
        model = view.observe_controllers()
        for i in range(model.get_n_items()):
            c = model.get_item(i)
            if isinstance(c, Gtk.GestureZoom):
                c.set_propagation_phase(Gtk.PropagationPhase.NONE)
    except Exception as e:
        log("disable WebKit zoom gesture:", e)
    try:
        zoom = Gtk.GestureZoom()
        zoom.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        zoom.connect("begin", lambda g, _seq: g.set_state(Gtk.EventSequenceState.CLAIMED))
        view.add_controller(zoom)
    except Exception as e:
        log("pinch gesture block:", e)
    try:
        def fix(v, *_):
            if abs(v.get_zoom_level() - 1.0) > 0.001:
                v.set_zoom_level(1.0)
        view.connect("notify::zoom-level", fix)
    except Exception as e:
        log("zoom-level pin:", e)


def refresh_busy(secs):
    """The page animates without a finger (the pane opening, the shake): keep the panel at its full rate for secs.
    The file may hold phone-shell's own hint: keep the later end of the two (its mtime plus its value)."""
    import time
    try:
        secs = max(0.0, min(3.0, float(secs or 0)))
        now = time.time()
        end = now + secs
        try:
            with open(REFRESH_BUSY) as f:
                end = max(end, os.path.getmtime(REFRESH_BUSY) + float(f.read().strip() or 0))
        except (OSError, ValueError):
            pass
        with open(REFRESH_BUSY, "w") as f:
            f.write("%.2f" % max(0.0, end - now))
    except (OSError, TypeError, ValueError):
        pass


def hypr_eval(code):
    """Lua through Hyprland's request socket ("eval", as phone-shell.py hypr_lua). True when Hyprland said ok."""
    import socket
    sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    if not sig:
        try:
            d = os.path.join(RUN, "hypr")
            sig = max(os.listdir(d), key=lambda s: os.path.getmtime(os.path.join(d, s)))
        except (OSError, ValueError):
            return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(1.0)
            s.connect(os.path.join(RUN, "hypr", sig, ".socket.sock"))
            s.sendall(("eval " + code).encode())
            return s.recv(256).startswith(b"ok")
    except OSError as e:
        log("hypr eval:", e)
        return False


def lock_restore(on):
    ok = hypr_eval("hl.config({ misc = { allow_session_lock_restore = %s } })" % ("true" if on else "false"))
    log("lock takeover %s%s" % ("allowed" if on else "off", "" if ok else " (Hyprland did not answer)"))


def since_start():
    """Milliseconds since this process was exec'd (the unit start), for the startup timeline in the journal (#169)."""
    try:
        with open("/proc/self/stat") as f:
            start = int(f.read().rsplit(")", 1)[1].split()[19]) / os.sysconf("SC_CLK_TCK")
        return "+%d ms" % ((time.clock_gettime(time.CLOCK_BOOTTIME) - start) * 1000)
    except (OSError, ValueError, IndexError):
        return "+? ms"


def since_flag(app):
    """For a standby's lock: ms since the flag appeared (the process start means nothing then)."""
    t = getattr(app, "t_flag", None)
    return "" if t is None else "(%d ms after the flag)" % ((time.monotonic() - t) * 1000)


def log(*a):
    print("locker:", *a, flush=True)


def server_unlocked():
    """True only when phone-server answers that the phone is unlocked. Anything else (locked, no answer, a bad
    answer) keeps the lock: this is the one check every way out goes through."""
    # /api/lock/state answers from the server's memory (#145: /api/status read the battery through the ADSP and
    # often ran nmcli while this, on the GTK thread, held the unlock); /api/status only from a server without it.
    import urllib.error, urllib.request   # here, not at the top: 26-37 ms of every lock start for a call most locks never make (#169)
    for path in ("/api/lock/state", "/api/status"):
        req = urllib.request.Request(API + path)
        if api_token():
            req.add_header("X-Phone-Token", api_token())
        try:
            with urllib.request.urlopen(req, timeout=1.5) as r:
                return json.loads(r.read().decode("utf-8", "replace")).get("locked") is False
        except urllib.error.HTTPError as e:
            if e.code == 404 and path != "/api/status":
                continue
            log("server did not confirm an unlock (HTTP %d): keeping the lock" % e.code)
            return False
        except Exception as e:  # noqa: BLE001 (any failure means "keep the lock")
            log("server did not confirm an unlock (%s): keeping the lock" % e.__class__.__name__)
            return False
    return False


def server_confirm(cid):
    """'active' while the server runs confirm request cid, 'ended' when it answers that it does not, None when it does
    not answer."""
    import urllib.request
    req = urllib.request.Request(API + "/api/auth/current")
    if api_token():
        req.add_header("X-Phone-Token", api_token())
    try:
        with urllib.request.urlopen(req, timeout=1.5) as r:
            cur = json.loads(r.read().decode("utf-8", "replace"))
        return "active" if cur.get("active") is True and cur.get("id") == cid else "ended"
    except Exception as e:  # noqa: BLE001
        log("server did not answer about the confirm (%s)" % e.__class__.__name__)
        return None


def read_confirm():
    try:
        with open(CONFIRM) as f:
            cid = json.load(f).get("id")
        return cid if isinstance(cid, str) and 8 <= len(cid) <= 64 and cid.replace("-", "").replace("_", "").isalnum() else None
    except (OSError, ValueError, AttributeError):
        return None


def api_token():
    try:
        with open(TOKEN_FILE) as f:
            return f.read().strip()
    except OSError:
        return ""


def add_token_cookie():
    # The lock page's fetch and event stream carry phone-server's token as a cookie (same as phone-shell.py).
    tok = api_token()
    if not tok:
        return ""
    try:
        mgr = WebKit.NetworkSession.get_default().get_cookie_manager()
        for host in ("127.0.0.1", "localhost"):
            c = Soup.Cookie.new("phone_token", tok, host, "/", -1)
            c.set_http_only(True)
            c.set_same_site_policy(Soup.SameSitePolicy.STRICT)
            mgr.add_cookie(c, None, None, None)
    except Exception as e:  # noqa: BLE001
        log("API token cookie:", e)
        return ""
    return tok


def write(path, text):
    try:
        with open(path, "w") as f:
            f.write(text)
    except OSError:
        pass


class Locker(Gtk.Application):
    def __init__(self):
        super().__init__(application_id="org.phone.Locker", flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.lock = None
        self.views = {}
        self.wins = {}
        self.done = False
        self.mode = "lock"          # "lock", "confirm" (the confirm sheet) or "drop" (give back a dead confirm's lock)
        self.confirm_id = None
        self.standby = False        # up and ready, holding nothing: waiting for the flag or a confirm request (#172)
        self.lock = None

    def url(self):
        return CONFIRM_URL + "?id=" + self.confirm_id if self.mode == "confirm" else URL

    def do_activate(self):
        self.hold()
        # The token is phone-server's, made at its start (per boot). bin/session-start starts this locker before the
        # server, so after a boot the file is not there yet: without the cookie every unlock got 401 and the passcode
        # never reached phone-pin (2026-11-04 19:12 to 19:54, the owner locked out). Watch the file and, when it appears
        # or changes, set the cookie and reload the lock page.
        self.cookie_tok = add_token_cookie()
        if not self.cookie_tok:
            log("no API token yet: waiting for phone-server's")
        self.tok_mon = Gio.File.new_for_path(TOKEN_FILE).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.tok_mon.connect("changed", lambda *_: self.check_token())
        GLib.timeout_add(1000, self.check_token)
        for s in (signal.SIGTERM, signal.SIGINT):
            GLib.unix_signal_add(GLib.PRIORITY_HIGH, s, self.on_signal)
        # The server removes the flag to unlock; the page's own message is the fast path, this the backstop. A file
        # monitor (inotify), not a timer: the 300 ms poll before 2026-10-31 woke this process 3 times a second all
        # the time the phone was locked, screen off included. In standby the flag appearing is the lock (#172).
        self.flag_mon = Gio.File.new_for_path(FLAG).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.flag_mon.connect("changed", self.on_flag)
        self.confirm_mon = Gio.File.new_for_path(CONFIRM).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.confirm_mon.connect("changed", self.on_confirm_file)
        self.soon_mon = Gio.File.new_for_path(LOCK_SOON).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.soon_mon.connect("changed", self.on_lock_soon)
        self.decide(True)

    def decide(self, first):
        """Take the session lock now, or wait in standby. At the first start the rules are the cold start's (a missing
        flag is not an unlock: only the server's "unlocked" means nothing to lock). Standby (#172, 2026-11-14): instead
        of quitting there, the process stays up with Python, GTK and the network session ready (about 28 MB private)
        and takes the lock the moment the server writes the flag or a confirm request; it holds no session lock and no
        surface meanwhile. Each lock is still a fresh page and web process; after the unlock this process leaves and
        phone-server starts the next standby."""
        held = os.path.exists(CONFIRM_HELD)
        cid = None if os.path.exists(FLAG) else read_confirm()
        if cid and server_confirm(cid) == "active":
            self.mode, self.confirm_id = "confirm", cid
            self.confirm_deadline = time.monotonic() + CONFIRM_MAX_S
            log("confirm request: taking the session lock for the confirm sheet")
        elif first and held and not os.path.exists(FLAG):
            # A confirm locker died holding the lock: take it over, then give it back if the server says unlocked.
            self.mode = "drop"
            write(RETRY, "1")
            log("a confirm sheet was left holding the session lock: taking it over to give it back")
        elif not os.path.exists(FLAG):
            if not first:
                return                          # standby: a confirm file that is not (or no longer) running
            # The flag alone is not the state: removed by hand and the locker killed, the restart used to leave here
            # and the session stayed locked with nothing on it (2026-11-03). Only the server's "unlocked" ends it.
            if server_unlocked():
                self.standby = True
                log("standby: no lock flag and the server says unlocked", since_start())
                return
            log("no lock flag but the server does not say unlocked: locking")
            write(FLAG, "")
        if not first:
            self.t_flag = time.monotonic()
            log("standby: taking the lock" + (" (web process warm)" if getattr(self, "warm", None) is not None else ""))
        self.standby = False
        self.begin()

    def begin(self):
        if self.mode == "confirm":
            write(CONFIRM_HELD, self.confirm_id)
            GLib.timeout_add(1000, self.confirm_tick)
        if not SessionLock.is_supported():
            log("the compositor has no ext-session-lock-v1")
            sys.exit(1)
        self.takeover = os.path.exists(RETRY)
        write(RETRY, "1")                       # removed at "locked": a death before that makes the next start take over
        if self.takeover:
            lock_restore(True)                  # only for this lock(): a crashed locker left the session locked
        self.lock = SessionLock.Instance.new()
        self.lock.connect("locked", self.on_locked)
        self.lock.connect("failed", self.on_failed)
        self.lock.connect("unlocked", self.on_unlocked)
        self.lock.connect("monitor", self.on_monitor)
        self.lock.lock()
        log("lock requested", since_start(), since_flag(self))

    def on_confirm_file(self, *_):
        if self.standby and not self.done and os.path.exists(CONFIRM):
            self.decide(False)

    def check_token(self):
        if self.done:
            return False
        tok = api_token()
        if tok and tok != self.cookie_tok:
            self.cookie_tok = add_token_cookie()
            log("API token %s: cookie set, reloading the lock page" % ("changed" if self.cookie_tok else "found"))
            for v in self.views.values():
                v.load_uri(self.url())
        return not self.cookie_tok      # the 1 s timer stops once a cookie is set; the file monitor sees later changes

    def make_window(self, monitor):
        key = monitor.get_connector() or str(id(monitor))
        if key in self.wins:
            return
        # Claimed before anything is built: present() below can emit the lock's "monitor" signal again for the same
        # output (re-entrant), and until 2026-10-31 that made a second window and WebView, so a second web process
        # (about 140 MB of GPU buffers) in this unit's 900 MB cgroup (seen twice on one lock in the journal).
        self.wins[key] = None
        view = self.take_warm() or self.build_view()
        view.connect("decide-policy", self.on_policy)    # from here on: lock.html (or the confirm sheet) and nothing else
        view.connect("load-failed", self.retry)
        view.load_uri(self.url())
        win = Gtk.Window()
        win.set_child(view)
        self.lock.assign_window_to_monitor(win, monitor)
        win.present()
        self.wins[key] = win
        self.views[key] = view
        log("lock surface for", key, since_start(), since_flag(self))

    def build_view(self):
        # As phone-shell.py build(): lock.html sizes its own text (--text-scale); GTK's text-scaling-factor must not
        # also become a WebKit device scale (issue #1442).
        Gtk.Settings.get_default().set_property("gtk-xft-dpi", 96 * 1024)
        Gtk.Settings.get_default().set_property("gtk-overlay-scrolling", False)   # no 60 Hz overlay-scrollbar fades (phone-shell.py build, #169)
        manager = WebKit.UserContentManager()
        manager.register_script_message_handler("host", None)
        manager.connect("script-message-received::host", self.on_message)
        view = WebKit.WebView(user_content_manager=manager)
        view.set_background_color(Gdk.RGBA(0, 0, 0, 1))
        view.connect("context-menu", lambda *_: True)
        s = view.get_settings()
        s.set_enable_developer_extras(False)
        s.set_enable_back_forward_navigation_gestures(False)
        full_frame_rate(s)
        block_pinch(view)
        view.connect("create", lambda *_: None)          # no new windows (window.open, target=_blank)
        view.connect("web-process-terminated", self.web_gone)
        return view

    # Key-down warm-up (#172): bin/power-key touches LOCK_SOON as the key goes down on a lit screen, and the lock (if
    # it is a short press) follows at key-up. The standby spends the press starting the web process on a blank page
    # (150 to 200 ms of the cold path) with no window and no session lock; the lock page then loads in that process.
    # A press that does not lock (long press: the assistant or the power menu; the screenshot chord) leaves a web
    # process this standby would carry for nothing: after WARM_S it exits (status 4), and the unit starts a fresh one.
    def on_lock_soon(self, *_):
        if not self.standby or self.done or getattr(self, "warm", None) is not None or not os.path.exists(LOCK_SOON):
            return
        self.warm = self.build_view()
        self.warm.load_uri("about:blank")
        self.warm_timer = GLib.timeout_add(WARM_S * 1000, self.warm_expire)
        log("standby: warming the web process (key down)")

    def take_warm(self):
        v, self.warm = getattr(self, "warm", None), None
        if v is not None:
            GLib.source_remove(self.warm_timer)
        return v

    def warm_expire(self):
        if self.standby and not self.done:
            log("standby: warmed but no lock followed: leaving for a fresh standby")
            self.done = True
            self.exit_code = 4
            self.quit()
        return False

    def on_policy(self, _view, decision, kind):
        # The lock surface shows lock.html and nothing else (passcode threat model T15, 2026-11-04): a link, a form,
        # a script's location change or a new window would put some other page on the one surface that gets input
        # while locked. Its own reloads (same page, any query) pass; everything else is refused.
        T = WebKit.PolicyDecisionType
        if kind == T.NEW_WINDOW_ACTION:
            log("refused a new window from the lock page")
            decision.ignore()
            return True
        if kind == T.NAVIGATION_ACTION:
            uri = decision.get_navigation_action().get_request().get_uri() or ""
            if uri.split("?")[0].split("#")[0] != self.url().split("?")[0]:
                log("refused a navigation away from the lock page:", uri[:80])
                decision.ignore()
                return True
        return False

    def web_gone(self, view, reason=None, *_):
        # as before, reload at once; the line (with WebKit's reason) is for phone-crashd's Diagnostics list (#120)
        log("web process ended (%s), reloading" % getattr(reason, "value_nick", "unknown"))
        view.reload()

    def retry(self, view, *_):
        GLib.timeout_add(1000, lambda: view.load_uri(self.url()) and False)
        return True

    def on_monitor(self, _lock, monitor):
        self.make_window(monitor)

    def on_locked(self, _lock):
        log("session locked" + (" (taken over)" if self.takeover else ""), since_start(), since_flag(self))
        if self.takeover:
            lock_restore(False)
        try:
            os.unlink(RETRY)
        except OSError:
            pass
        display = Gdk.Display.get_default()
        mons = display.get_monitors()
        for i in range(mons.get_n_items()):
            self.make_window(mons.get_item(i))
        write(READY, "1")
        if self.mode == "drop":
            if not self.release_if_unlocked("a dead confirm sheet"):
                self.to_lock("the server does not say unlocked")

    def to_lock(self, why):
        """Confirm (or drop) becomes the ordinary lock: the lock page on the same surfaces, the lock's rules from now."""
        if self.mode == "lock":
            return
        log("confirm ends, locking (%s)" % why)
        self.mode, self.confirm_id = "lock", None
        write(FLAG, "") if not os.path.exists(FLAG) else None
        try:
            os.unlink(CONFIRM_HELD)
        except OSError:
            pass
        for v in self.views.values():
            v.load_uri(URL)

    def confirm_tick(self):
        """Confirm mode, once a second: give the lock back when the server says the request ended and the phone is
        unlocked; after the request's longest life with no answer, give it back if no lock flag exists."""
        import time
        if self.done or self.mode != "confirm":
            return False
        if os.path.exists(FLAG):
            self.to_lock("a lock request")
            return False
        st = server_confirm(self.confirm_id)
        if st == "ended" and server_unlocked():
            log("confirm ended (server): giving the session lock back")
            self.release()
            return False
        if st is None and time.monotonic() > self.confirm_deadline:
            log("WARNING: the server has not answered for the confirm's whole life (%d s): giving the session lock back because no lock flag exists; the confirm counts as a no" % CONFIRM_MAX_S)
            self.release()
            return False
        return True

    def on_failed(self, _lock):
        log("the compositor refused the lock (another locker holds it?)")
        if getattr(self, "takeover", False):
            lock_restore(False)
        self.quit()
        sys.exit(1)

    def on_unlocked(self, _lock):
        log("unlocked")
        self.finish()

    def on_message(self, _m, value):
        try:
            m = json.loads(value.to_string())
        except (ValueError, AttributeError):
            return
        op = m.get("op")
        if op == "unlock" and self.mode == "confirm":
            log("ignored an unlock message from the confirm sheet")
        elif op == "confirm-ended" and self.mode == "confirm":
            self.confirm_tick()
        elif op == "unlock":
            self.release_if_unlocked("the page")
        elif op == "lock":
            write(LOCK_SHOWN, "1" if m.get("v") else "0")
        elif op == "refresh-busy":
            refresh_busy(m.get("secs"))
        elif op == "perf":
            log("perf", str(m.get("v", ""))[:200])
        elif op == "lock-drawn":
            v = str(m.get("v", "lock"))
            write(LOCK_DRAWN, v)
            write(LOCKER_DRAWN, v)
            log("drawn", v, since_start(), since_flag(self))

    def on_flag(self, _mon, _file, _other, event):
        if self.standby:
            if not self.done and os.path.exists(FLAG):
                self.decide(False)
            return
        if not self.done and self.mode == "confirm" and os.path.exists(FLAG):
            self.to_lock("a lock request")
            return
        if self.done or event != Gio.FileMonitorEvent.DELETED or os.path.exists(FLAG):
            return
        if getattr(self, "flag_grace", 0):
            return
        if not server_unlocked():
            # Gone while the server still says locked: not an unlock. Put it back, so the state stays one.
            log("lock flag removed while the server says locked: kept the lock")
            write(FLAG, "")
            return
        # Unlocked: the page flies off and asks (fast path); the flag lets go after FLAG_GRACE_MS (#233).
        self.page_eval("window.__serverUnlocked && window.__serverUnlocked()")
        self.flag_grace = GLib.timeout_add(FLAG_GRACE_MS, self.flag_grace_end)

    def page_eval(self, js):
        for v in list(getattr(self, "views", {}).values()):
            try:
                v.evaluate_javascript(js, -1, None, None, None, None, None)
            except Exception as e:
                log("page eval:", e)

    def flag_grace_end(self):
        self.flag_grace = 0
        if not self.release_if_unlocked("the flag, %d ms on" % FLAG_GRACE_MS):
            log("lock flag gone but the server says locked again: kept the lock")
            if not os.path.exists(FLAG):
                write(FLAG, "")
        return False

    def on_signal(self):
        if self.standby:                         # holding nothing: just go (systemctl stop or restart)
            log("standby: stopped")
            self.done = True
            self.quit()
            return True
        # systemctl stop (the server does it 4 s after an unlock if this is still up) or a stray kill. Leave without
        # releasing unless the server says unlocked: the compositor keeps the session locked and the unit's restart
        # (exit status 3 counts as a failure) takes the lock over again.
        if not self.release_if_unlocked("a signal"):
            log("signal while locked: leaving the session locked")
            self.done = True
            self.exit_code = 3
            self.quit()
        return True

    def release_if_unlocked(self, who):
        if self.done:
            return True
        if not server_unlocked():
            return False
        log("unlock confirmed by the server (asked by %s)" % who)
        self.release()
        return True

    def release(self, *_):
        if getattr(self, "flag_grace", 0):
            GLib.source_remove(self.flag_grace)
            self.flag_grace = 0
        if self.lock is not None and not self.done:
            log("releasing the session lock")
            self.lock.unlock()
            Gdk.Display.get_default().sync()
            GLib.timeout_add(1500, self.finish)     # unlocked signal is the normal way out
        else:
            self.finish()
        return False

    def finish(self):
        if self.done:
            return False
        self.done = True
        # Locked again while this one was letting go (power key right after an unlock): the server's start of the
        # unit was a no-op because this process was still up. Leave as a failure, so the unit starts a new locker
        # (Restart=on-failure), which takes the lock again (docs/SECURITY.md R3).
        if os.path.exists(FLAG) or (self.mode == "lock" and not server_unlocked()):
            log("locked again while unlocking: exiting so the unit locks again")
            self.exit_code = 3
        for f in (CONFIRM_HELD, CONFIRM) if self.mode != "lock" else ():
            try:
                os.unlink(f)
            except OSError:
                pass
        try:
            os.unlink(READY)
        except OSError:
            pass
        self.quit()
        return False


if __name__ == "__main__":
    if Gdk.Display.get_default() is None:
        log("no Wayland display")
        sys.exit(1)
    app = Locker()
    rc = app.run(None)
    sys.exit(getattr(app, "exit_code", 0) or rc)
