#!/usr/bin/python3
"""phone-osk: the phone's on-screen keyboard.

One process: a GTK4 layer-shell window (gtk4-layer-shell, LD_PRELOADed like phone-shell) that
draws the keys with cairo, a second Wayland connection for input-method-v2, virtual-keyboard-v1
and the clipboard (wl.py), the prediction engine (engine/libkbengine via ctypes) and the
sm.puri.OSK0 D-Bus service that phone-shell.py already drives for squeekboard.

Run: LD_PRELOAD=/usr/lib/libgtk4-layer-shell.so python3 main.py   (see ../README.md)"""
import collections
import math
import os
import signal
import socket
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

import gi  # noqa: E402

gi.require_version("Gtk", "4.0")
gi.require_version("Gdk", "4.0")
gi.require_version("Gtk4LayerShell", "1.0")
from gi.repository import Gdk, Gio, GLib, Gtk  # noqa: E402
from gi.repository import Gtk4LayerShell as LayerShell  # noqa: E402

import layouts  # noqa: E402
import prefs as Prefs  # noqa: E402
import render  # noqa: E402
import theme as T  # noqa: E402
import wl  # noqa: E402
from keyboard import Keyboard  # noqa: E402
from dictation import Dictation  # noqa: E402
from shortcuts import Shortcuts  # noqa: E402
import copied  # noqa: E402

ROOT = os.path.dirname(HERE)
DATA_HOME = os.path.expanduser("~/.local/share/phone/keyboard")
USER_DICT = os.path.join(DATA_HOME, "user.tsv")
EMOJI_RECENT = os.path.join(DATA_HOME, "emoji-recent.json")
HAPTIC_SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-haptics.sock")
API = os.environ.get("PHONE_API", "http://127.0.0.1:7777")
CLIP_FRESH_S = 120
CLIP_KEEP_S = int(os.environ.get("PHONE_OSK_CLIP_KEEP_S", 3600))  # a copy leaves the history, and the clipboard, after 1 h (Android; pinned clips stay) (#187)
CLIP_CHECK_S = int(os.environ.get("PHONE_OSK_CLIP_CHECK_S", 300))  # how often that is checked while there are clips to expire
# #197: GLib timers count CLOCK_MONOTONIC, which stops in suspend, so a phone asleep most of the hour would keep
# the copy long past it; the screen state file (bin/aod writes on, aod or off) changing runs the check at once.
SCREEN_FILE = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-screen")


def boot_s():
    # boot time counts suspend, so an hour asleep counts toward the hour (monotonic does not)
    return time.clock_gettime(time.CLOCK_BOOTTIME)
# #256, #151: the hidden window keeps its GPU renderer (41 MB) so the next show is fast (20-90 ms, not 120-190),
# and gives it up when memory gets tight: a PSI trigger on /proc/pressure/memory, the same one memd uses
# (150 ms stalled per 2 s). Where no trigger can be set, or PHONE_OSK_RELEASE_S is given, a timer after each
# hide does it instead (seconds; 0 keeps the renderer for ever).
RELEASE_AFTER_S = int(os.environ.get("PHONE_OSK_RELEASE_S", "-1"))
PSI_TRIGGER = b"some 150000 2000000\0"
# #256: the engine maps its parsed base data from this cache file (rebuilt when the data files change);
# PHONE_OSK_ENGINE_IMAGE="" parses the text files every start instead.
ENGINE_IMAGE = os.environ.get("PHONE_OSK_ENGINE_IMAGE", os.path.join(
    os.environ.get("XDG_CACHE_HOME") or os.path.expanduser("~/.cache"), "phone-osk", "kb-base.img")) or None
HIDE_DELAY_MS = 120
ACTIVATE_GRACE_S = 0.4
# #264: after a dismiss (a hide while the field is still active) the keyboard reopens only when the owner
# touched the screen since. phone-shell writes time.monotonic() to this file on every finger down.
GRANT_FILE = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-osk-grant")
DISMISS_TTL_S = 15       # a dismiss older than this no longer blocks (an agent can open an app and focus a field)
# A field that takes focus by itself (an app's search box on launch, GNOME Software's type-to-search) only
# shows the keyboard when a finger touched the screen this recently, like iOS. A tap on the field, or an
# explicit SetVisible(true), still shows it. 0 turns the check off.
TOUCH_FRESH_S = float(os.environ.get("PHONE_OSK_TOUCH_FRESH_S", "1.5"))
KEYS_ECHO_S = 0.25
# PHONE_OSK_TRACE=1: log touch, commit and draw times (CLOCK_MONOTONIC ms) for latency tests
TRACE = bool(os.environ.get("PHONE_OSK_TRACE"))

DBUS_XML = """<node><interface name="sm.puri.OSK0">
<method name="SetVisible"><arg type="b" name="visible" direction="in"/></method>
<property name="Visible" type="b" access="read"/>
</interface></node>"""


def since_exec_ms():
    """ms since this process started (exec), from /proc/self/stat (Linux only)."""
    try:
        with open("/proc/self/stat") as f:
            start = int(f.read().rsplit(")", 1)[1].split()[19]) / os.sysconf("SC_CLK_TCK")
        return 1000 * (time.clock_gettime(time.CLOCK_BOOTTIME) - start)
    except (OSError, ValueError, IndexError, AttributeError):
        return -1


def log(*a):
    print("phone-osk:", *a, file=sys.stderr, flush=True)


class GSched:
    def add(self, ms, fn):
        return GLib.timeout_add(ms, fn)

    def cancel(self, h):
        try:
            GLib.source_remove(h)
        except Exception:
            pass


class Haptics:
    """Key feedback through phone-hapticd's socket (shell/hapticd.py). Called on key down, before anything is
    drawn, so it must never hold up typing: one kept connection, non-blocking sends, and a feedback that comes
    while the previous one is still playing is dropped, not queued (fast typing, several cursor steps in one
    move). A tick is the stock 10 ms waveform."""
    PLAY_MS = {"tick": 12, "tap": 12, "click": 18, "press": 18}
    RETRY_S = 2.0           # hapticd not there: try again after this long, not on every key

    def __init__(self):
        self.conn = None
        self.on = True
        self.busy_until = 0.0
        self.retry_at = 0.0
        self.sent = self.dropped = 0

    def __call__(self, pattern):
        if not self.on:
            return
        now = time.monotonic()
        if now < self.busy_until or now < self.retry_at:
            self.dropped += 1
            return
        for _ in range(2):
            try:
                if self.conn is None:
                    self.conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                    self.conn.settimeout(0.05)
                    self.conn.connect(HAPTIC_SOCK)
                    self.conn.setblocking(False)
                self.conn.send((pattern + "\n").encode())
                self.busy_until = now + self.PLAY_MS.get(pattern, 30) / 1000
                self.sent += 1
                if TRACE:
                    log(f"trace haptic {pattern} {now * 1000:.1f} sent {self.sent} dropped {self.dropped}")
                return
            except BlockingIOError:
                self.dropped += 1       # hapticd is behind: skip this one
                return
            except OSError:
                try:
                    if self.conn:
                        self.conn.close()
                except OSError:
                    pass
                self.conn = None
        self.retry_at = now + self.RETRY_S


class Sink:
    """Where the typist's edits go: the input method when a text field is active, otherwise
    key presses on the virtual keyboard.

    Deletions go out as BackSpace keys, never as delete_surrounding_text: WebKitGTK (the home
    shell) ignores that request (seen on the phone: "Hi" + pick "His" gave "HiHis"). A commit
    sent right behind BackSpace keys was dropped by GTK and WebKit (both the keys and the
    text: the app's text state moved on, so the commit was outdated), so after keys the text
    waits until the app reports its new state (the next done event) or KEYS_SETTLE_MS, and
    everything typed meanwhile queues behind it in order."""

    KEYS_SETTLE_MS = 80

    def __init__(self, app):
        self.app = app
        self.queue = collections.deque()
        self.wait = None
        self.keys_at = 0.0

    @property
    def im(self):
        return self.app.im

    def _field(self):
        im = self.im
        return im is not None and im.has_im and im.state.get("active")

    def replace(self, deleted, text):
        if self.im is None:
            return
        if TRACE:
            log(f"trace commit {time.monotonic() * 1000:.1f} -{len(deleted)} {text!r}")
        self._push(("replace", deleted, text))

    def backspace(self):
        if self.im:
            self._push(("key", "BackSpace"))

    def key(self, name):
        if self.im:
            self._push(("key", name))

    def preedit(self, text):
        """Dictation's words so far, shown in the field (cleared or replaced by the next commit).
        The clear always goes out once a preedit was shown, even if the field looks inactive at
        that moment: a preedit left in the field is committed by the app when the final text
        arrives as keys, which put a stray partial word ("I") before the dictated text (#253)."""
        if not self.im:
            return
        if text:
            if self._field():
                self._push(("preedit", text))
                self.preedit_shown = True
        elif getattr(self, "preedit_shown", False):
            self.preedit_shown = False
            if TRACE:
                log(f"trace preedit clear {time.monotonic() * 1000:.1f} field={bool(self._field())}")
            self._push(("preedit", ""))

    def _push(self, op):
        self.queue.append(op)
        if self.wait is None:
            self._run()

    def _run(self):
        im = self.im
        while self.queue and self.wait is None:
            op = self.queue.popleft()
            if op[0] == "key":
                im.key(op[1])
                self.keys_at = time.monotonic()
                continue
            if op[0] == "commit":
                im.commit_string(op[1])
                continue
            if op[0] == "preedit":
                im.set_preedit(op[1])
                continue
            _, deleted, text = op
            if not self._field():
                if deleted:
                    im.key("BackSpace", len(deleted))
                for ch in text:
                    im.key("Return" if ch == "\n" else ch)
                continue
            parts = text.split("\n")
            later = []
            for i, p in enumerate(parts):
                if i:
                    later.append(("key", "Return"))
                if p:
                    later.append(("commit", p))
            if deleted:
                im.key("BackSpace", len(deleted))
                self.keys_at = time.monotonic()
                if later:
                    self.queue.extendleft(reversed(later))
                    self.wait = GLib.timeout_add(self.KEYS_SETTLE_MS, self._settled)
                continue
            self.queue.extendleft(reversed(later))

    def echoing(self):
        """True while the app may still report states caused by our own keys (GTK reports
        each BackSpace, and a deleted line shows the line before it for a moment)."""
        return self.wait is not None or bool(self.queue) or time.monotonic() - self.keys_at < KEYS_ECHO_S

    def _settled(self):
        self.wait = None
        self._run()
        return False

    def on_done(self, st):
        """The app reported a new text state: what waited behind BackSpace keys can go. The
        echo of our own last commit (cause 0, input method) does not count."""
        if self.wait is not None and st.get("cause", 1) != 0:
            GLib.source_remove(self.wait)
            self.wait = None
            self._run()

    def drop(self):
        """Focus left the field: forget queued edits (they belong to the old field)."""
        if self.wait is not None:
            GLib.source_remove(self.wait)
            self.wait = None
        self.queue.clear()


class App(Gtk.Application):
    def __init__(self):
        super().__init__(application_id="sh.phone.osk", flags=Gio.ApplicationFlags.NON_UNIQUE)
        self.visible = False
        self.release_id = 0       # one-shot timer after a hide (release_renderer), when there is no PSI trigger
        self.release_after = RELEASE_AFTER_S if RELEASE_AFTER_S >= 0 else (0 if self.open_psi() else 300)
        self.im = None
        self.kb = None
        self.engine = None
        self.hide_timer = None
        self.clip_time = 0.0
        self.clip_seen = None
        self.clip_at = {}           # clip text -> boot_s() of its copy
        self.clip_last = None       # (offer, text) of the newest copy, for the 1 h clear
        self.clip_timer = 0
        self.clip_quiet_until = time.monotonic() + 3   # the selection handed over at start is not a new copy
        self.dbus_conn = None
        self.haptic = Haptics()
        self.log = log

    # ---------- startup ----------
    def do_activate(self):
        self.theme, self.settings = T.load()
        self.haptic.on = self.settings["haptics"]
        mon = Gdk.Display.get_default().get_monitors().get_item(0)
        g = mon.get_geometry() if mon else None
        width = g.width if g else 450
        # the keyboard works in design px (layouts.zoom): its size on the glass stays the same at any shell scale
        self.zoom = layouts.zoom(width, g.height if g else None)
        self.sink = Sink(self)
        self.shortcuts = Shortcuts(log)
        self.kb = Keyboard(width / self.zoom, self.theme, self.sink, None, GSched(), self.haptic, self.queue_draw,
                           emoji_data=os.path.join(ROOT, "data/emoji.txt"), emoji_recent=EMOJI_RECENT,
                           settings=self.settings, prefs=Prefs.load(self.settings), shortcuts=self.shortcuts)
        self.kb.view.pinned = Prefs.load_pinned()
        self.kb.on_mic = self.mic
        self.kb.on_resize = self.on_kb_height
        self.kb.on_prefs = Prefs.save
        self.kb.on_vibrate = self.toggle_vibrate
        self.kb.on_pinned = Prefs.save_pinned
        self.kb.on_translate = self.translate
        self.dictation = Dictation(self, API, lambda fn: GLib.idle_add(lambda: fn() and False))
        self.painter = render.Painter(self.theme.font)
        self.cache = render.KeyCache()
        self.build_window()
        self.connect_wayland()
        self.own_dbus()
        self.watch_settings()
        self.watch_screen()
        threading.Thread(target=self.load_engine, daemon=True).start()
        self.hold()
        log(f"ready {since_exec_ms():.0f} ms after exec")

    def load_engine(self):
        t = time.monotonic()
        try:
            from engine import Engine
            eng = Engine(user=USER_DICT if os.path.exists(USER_DICT) else None, image=ENGINE_IMAGE)
            eng.user_path = USER_DICT
        except Exception as e:  # noqa: BLE001
            log("no prediction engine:", e)
            return
        log(f"engine: {len(eng)} words in {1000 * (time.monotonic() - t):.0f} ms")
        kw = None
        try:
            from emojikw import EmojiKw
            kw = EmojiKw(os.path.join(ROOT, "data/emoji-kw.txt"))
            kw.for_word("pizza")         # load now, on this thread, not on the first key
        except Exception as e:  # noqa: BLE001
            log("no emoji keywords:", e)
        try:   # give the parse buffers of the load back to the system (about 10 MB)
            import ctypes
            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except (OSError, AttributeError):
            pass

        def install():
            self.engine = eng
            self.kb.engine = eng
            self.kb.typist.engine = eng
            if kw is not None:
                self.kb.set_emoji_kw(kw)
            self.kb.typist.configure(self.kb.typist.purpose, self.kb.typist.hint)
            self.kb.set_layer(self.kb.view.layer)
            return False
        GLib.idle_add(install)

    def build_window(self):
        win = Gtk.ApplicationWindow(application=self, title="phone-osk")
        LayerShell.init_for_window(win)
        # TOP, the layer of phone-nav (phone-shell.py) and of squeekboard: both map at the same level, the nav bar
        # first, so it keeps the very bottom and the keyboard sits above it (checked 2026-10-18: nav y 961 h 44,
        # keyboard y 675 h 286). On OVERLAY the home page kept compositing at 60 Hz for 1.4 s after every hide
        # that blurred a field (and after the search field of a sheet took focus): issue #310.
        LayerShell.set_layer(win, LayerShell.Layer.TOP)
        LayerShell.set_namespace(win, "phone-osk")
        for edge in (LayerShell.Edge.BOTTOM, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(win, edge, True)
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        LayerShell.auto_exclusive_zone_enable(win)
        css = Gtk.CssProvider()
        css.load_from_data(b"window.osk { background: transparent; }", -1)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        win.add_css_class("osk")
        area = Gtk.DrawingArea()
        area.set_content_height(self.px_height())
        area.set_draw_func(self.on_draw)
        area.connect("resize", self.on_resize)
        ctl = Gtk.EventControllerLegacy()
        ctl.connect("event", self.on_event)
        area.add_controller(ctl)
        win.set_child(area)
        win.set_default_size(-1, self.px_height())
        self.win, self.area = win, area

    def queue_draw(self):
        if self.visible and getattr(self, "area", None) is not None:
            self.area.queue_draw()

    def screen_height(self):
        try:
            surf = self.win.get_surface()
            mon = Gdk.Display.get_default().get_monitor_at_surface(surf) if surf else None
            return mon.get_geometry().height if mon else None
        except Exception:  # noqa: BLE001
            return None

    def px_height(self):
        """The window's height in logical px (the keyboard's own sizes are design px)."""
        return int(math.ceil(self.kb.height * self.zoom - 0.01))

    def on_resize(self, _area, w, _h):
        if self.kb and w > 0:
            old = self.px_height()
            sh = self.screen_height()
            self.zoom = layouts.zoom(w, sh)
            self.kb.set_width(w / self.zoom, sh / self.zoom if sh else None)
            if self.px_height() != old:
                self.on_kb_height()
            self.cache.clear()

    def on_kb_height(self):
        """The keyboard got taller or shorter (number row, height option, rotation)."""
        h = self.px_height()
        self.area.set_content_height(h)
        self.win.set_default_size(-1, h)
        self.cache.clear()

    def on_draw(self, _area, cr, _w, _h):
        cr.scale(self.zoom, self.zoom)      # design px to logical px (layouts.zoom)
        if TRACE:
            t = time.monotonic()
            render.draw(cr, self.kb.view, self.painter, self.cache)
            log(f"trace draw {t * 1000:.1f} {1000 * (time.monotonic() - t):.1f} ms")
            return
        render.draw(cr, self.kb.view, self.painter, self.cache)

    # ---------- touch ----------
    def pos(self, ev):
        """The event's place in design px."""
        _ok, x, y = ev.get_position()
        return x / self.zoom, y / self.zoom

    def on_event(self, ctl, ev):
        # PyGObject 3.58 with GTK 4.24 passes None for the GdkEvent argument of "event" (seen on
        # the phone); the controller still hands out the event it is delivering.
        if ev is None:
            ev = ctl.get_current_event()
            if ev is None:
                return False
        t = ev.get_event_type()
        ET = Gdk.EventType
        if t in (ET.TOUCH_BEGIN, ET.TOUCH_UPDATE, ET.TOUCH_END, ET.TOUCH_CANCEL):
            seq = ev.get_event_sequence()
            x, y = self.pos(ev)
            if t == ET.TOUCH_BEGIN:
                if TRACE:
                    log(f"trace down {time.monotonic() * 1000:.1f} ev {ev.get_time()}")
                self.kb.down(seq, x, y)
            elif t == ET.TOUCH_UPDATE:
                self.kb.move(seq, x, y)
            elif t == ET.TOUCH_END:
                if TRACE:
                    log(f"trace up {time.monotonic() * 1000:.1f} ev {ev.get_time()}")
                self.kb.up(seq, x, y)
            else:
                self.kb.cancel(seq)
            return True
        if t == ET.BUTTON_PRESS:
            x, y = self.pos(ev)
            self.kb.down("mouse", x, y)
            return True
        if t == ET.MOTION_NOTIFY and "mouse" in self.kb.touches:
            x, y = self.pos(ev)
            self.kb.move("mouse", x, y)
            return True
        if t == ET.BUTTON_RELEASE:
            x, y = self.pos(ev)
            self.kb.up("mouse", x, y)
            return True
        return False

    # ---------- wayland input method ----------
    def connect_wayland(self):
        try:
            self.im = wl.InputMethod()
        except Exception as e:  # noqa: BLE001
            log("input method connection failed:", e)
            self.im = None
            return
        if not self.im.has_im:
            log("compositor has no zwp_input_method_manager_v2; typing goes through the virtual keyboard")
        self.im.on_state = self.on_im_state
        self.im.on_unavailable = lambda: log("input method unavailable (another keyboard holds it)")
        self.im.on_clipboard = self.on_clipboard
        GLib.io_add_watch(self.im.conn.fileno(), GLib.PRIORITY_DEFAULT,
                          GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR, self.on_wl)

    def on_wl(self, _fd, cond):
        try:
            if not self.im.conn.dispatch():
                log("wayland connection closed")
                self.quit()
                return False
        except ConnectionError as e:
            log(e)
            self.quit()
            return False
        return True

    def on_im_state(self, st):
        kb = self.kb
        if TRACE:
            log(f"trace im {time.monotonic() * 1000:.1f} active={st['active']} purpose={st['purpose']} "
                f"hint={st['hint']:#x} cause={st.get('cause')} activated={st.get('activated')} cursor={st.get('cursor')} text={st.get('text')!r}")
        if st["active"]:
            if st.get("activated"):
                self.sink.drop()
            else:
                self.sink.on_done(st)
            if self.hide_timer:
                GLib.source_remove(self.hide_timer)
                self.hide_timer = None
            text, cursor = st.get("text"), st.get("cursor", 0)
            before = text.encode()[:cursor].decode("utf-8", "replace") if text is not None else None
            fresh = st.get("activated") or not getattr(self, "im_active", False)
            self.im_active = True
            if fresh:
                self.activated_at = time.monotonic()
            if fresh:
                kb.activate(st["purpose"], st["hint"])
                kb.typist.reset(before if before is not None else "")
                if before is None:
                    kb.typist.before = None
                kb.sync()
                if self.show_allowed() and self.touched_recently():
                    self.set_visible(True)
            else:
                kb.typist.app_state(before, st["purpose"], st["hint"],
                                   from_us=st.get("cause", 1) == 0 or self.sink.echoing())
                kb.sync()
        else:
            self.sink.drop()
            self.im_active = False
            if self.visible and not self.hide_timer:
                self.hide_timer = GLib.timeout_add(HIDE_DELAY_MS, self._hide_after_deactivate)

    def show_allowed(self):
        """False while a dismissed keyboard has had no touch since (a field that re-enables itself)."""
        at = getattr(self, "dismissed_at", 0.0)
        if not at:
            return True
        self.dismissed_at = 0.0
        if time.monotonic() - at > DISMISS_TTL_S:
            return True
        try:
            with open(GRANT_FILE) as f:
                grant = float(f.read().strip() or 0)
        except (OSError, ValueError):
            grant = 0.0
        if grant > at:
            return True
        log("stays hidden: field activated after a dismiss with no touch since")
        self.dismissed_at = at          # keep blocking until a touch or the TTL
        return False

    def touched_recently(self):
        """False when a field activated with no finger on the screen for TOUCH_FRESH_S (focus the app took
        by itself). No grant file (phone-shell's touch reader not running) allows the show."""
        if TOUCH_FRESH_S <= 0:
            return True
        try:
            with open(GRANT_FILE) as f:
                grant = float(f.read().strip() or 0)
        except (OSError, ValueError):
            return True
        if time.monotonic() - grant <= TOUCH_FRESH_S:
            return True
        log("stays hidden: field took focus with no touch (tap it to type)")
        return False

    def _hide_after_deactivate(self):
        self.hide_timer = None
        if TRACE:
            log(f"trace deactivated, hide={not getattr(self, 'im_active', False)}")
        if not getattr(self, "im_active", False):
            self.set_visible(False)
        return False

    # ---------- clipboard ----------
    def on_clipboard(self):
        self.clip_time = time.monotonic()
        # Read every new copy once (text only, no polling): the strip shows it, and the keyboard takes plain
        # text copies over so they still paste after their app closes (wl.py keep_clipboard).
        self.read_clipboard(ui=self.visible)

    def _read_fd(self, fd, done):
        """Read a clipboard pipe from the main loop; done(bytes or None when over 1 MB)."""
        buf = bytearray()

        def on_data(_fd, cond):
            try:
                chunk = os.read(fd, 65536)
            except BlockingIOError:
                return True
            except OSError:
                chunk = b""
            if chunk and len(buf) < 1 << 20:
                buf.extend(chunk)
                return True
            os.close(fd)
            done(bytes(buf) if not chunk else None)
            return False
        GLib.io_add_watch(fd, GLib.PRIORITY_DEFAULT, GLib.IOCondition.IN | GLib.IOCondition.HUP, on_data)

    def show_clip_chip(self, text):
        if text != self.clip_seen and time.monotonic() - self.clip_time < CLIP_FRESH_S:
            self.kb.view.clip_chip = text
        self.clip_seen = text
        self.queue_draw()

    def copy_notice(self, text, sensitive=False):
        # #197: with the keyboard hidden the overlay's Copied chip shows the copy (shell/ui/copied.js); shown, the
        # strip's own chip does
        if time.monotonic() >= self.clip_quiet_until:
            copied.notify(API, text, sensitive)

    def read_clipboard(self, ui=True):
        im = self.im
        if not im or not im.clip_offer or im.clip_ours:
            return
        if "x-kde-passwordManagerHint" in im.clip_mimes.get(im.clip_offer, []):
            im.keep_clipboard(None)
            if not ui:
                self.copy_notice("", sensitive=True)
            return
        offer, keep = im.clip_offer, im.keepable()
        if not keep:
            im.keep_clipboard(None)
        fd = im.clipboard_fd()
        if fd is None:
            return
        got = {}
        html_fd = im.clipboard_fd("text/html") if keep else None
        want = 2 if html_fd is not None else 1

        def finish():
            if len(got) < want:
                return
            raw = got.get("text")
            text = raw.decode("utf-8", "replace").strip("\0") if raw is not None else ""
            if keep and text.strip() and im.clip_offer == offer:
                html = got.get("html")
                im.keep_clipboard(text, html.decode("utf-8", "replace").strip("\0") if html else None)
            if text.strip():
                v = self.kb.view
                v.clips = [text] + [c for c in v.clips if c != text][:9]
                self.clip_at = {c: self.clip_at.get(c, 0.0) for c in v.clips}
                self.clip_at[text] = boot_s()
                self.clip_last = (offer, text)
                self.arm_clip_expiry()
                if ui:
                    self.show_clip_chip(text)
                elif im.clip_offer == offer:
                    self.copy_notice(text)

        def put(key):
            def done(data):
                got[key] = data
                finish()
            return done
        self._read_fd(fd, put("text"))
        if html_fd is not None:
            self._read_fd(html_fd, put("html"))

    def arm_clip_expiry(self):
        if not self.clip_timer:
            self.clip_timer = GLib.timeout_add_seconds(CLIP_CHECK_S, self._clip_tick)

    def _clip_tick(self):
        self.clip_timer = 0
        return self.expire_clips()

    def expire_clips(self):
        """Clips copied over CLIP_KEEP_S ago leave the history (pinned ones stay); if the newest of them is still
        on the clipboard, the clipboard is emptied too. Runs every CLIP_CHECK_S while any clip can expire, and
        when the screen state changes (expire_on_wake)."""
        if self.clip_timer:                       # called early (the screen came on): one timer, not two
            GLib.source_remove(self.clip_timer)
            self.clip_timer = 0
        if not self.kb:
            return False
        v, now = self.kb.view, boot_s()
        pinned = set(getattr(v, "pinned", []) or [])
        old = {c for c in v.clips if c not in pinned and now - self.clip_at.get(c, now) >= CLIP_KEEP_S}
        if old:
            v.clips = [c for c in v.clips if c not in old]
            for c in old:
                self.clip_at.pop(c, None)
            im = self.im
            still = im and self.clip_last and self.clip_last[1] in old and (
                im.clip_offer == self.clip_last[0] or (im.clip_ours and im.keep_text == self.clip_last[1]))
            if still:
                im.clear_clipboard()
                if v.clip_chip in old:
                    v.clip_chip = None
                log("clipboard cleared after 1 h")
            if self.clip_last and self.clip_last[1] in old:
                self.clip_last = None
            self.queue_draw()
        if any(c not in pinned for c in v.clips):
            self.arm_clip_expiry()
        return False

    # ---------- show / hide ----------
    def set_visible(self, on):
        on = bool(on)
        if on == self.visible:
            return
        self.visible = on
        kb = self.kb
        if self.release_id:
            GLib.source_remove(self.release_id)
            self.release_id = 0
        if on:
            t = time.monotonic()
            self.theme_check()
            kb.view.clip_chip = None
            if self.clip_time and time.monotonic() - self.clip_time < CLIP_FRESH_S:
                if self.im and self.im.clip_ours and self.im.keep_text:
                    self.show_clip_chip(self.im.keep_text)     # read already, the keyboard owns that copy now
                else:
                    self.read_clipboard()
            self.win.set_visible(True)
            self.win.present()
            self.area.queue_draw()
            GLib.idle_add(lambda: log(f"shown in {1000 * (time.monotonic() - t):.0f} ms") and False)
        else:
            kb.hidden()
            self.dictation.cancel()
            self.win.set_visible(False)
            if self.engine:
                threading.Thread(target=self.engine.save, daemon=True).start()
            if self.release_after > 0:
                self.release_id = GLib.timeout_add_seconds(self.release_after, self.release_renderer)
        self.emit_visible()

    def open_psi(self):
        """A memory pressure trigger, watched by the main loop: the kernel wakes us only when memory is tight,
        nothing runs otherwise. False when the kernel refuses it (no PSI, or an unprivileged window it rejects)."""
        try:
            fd = os.open("/proc/pressure/memory", os.O_RDWR | os.O_NONBLOCK | os.O_CLOEXEC)
        except OSError as e:
            log("no memory pressure trigger (%s): renderer released 300 s after a hide" % e)
            return False
        try:
            os.write(fd, PSI_TRIGGER)
        except OSError as e:
            os.close(fd)
            log("no memory pressure trigger (%s): renderer released 300 s after a hide" % e)
            return False
        self.psi_fd = fd
        try:
            gi.require_version("GLibUnix", "2.0")
            from gi.repository import GLibUnix
            fd_add = GLibUnix.fd_add_full
        except (ImportError, ValueError):
            fd_add = GLib.unix_fd_add_full      # older PyGObject (GLib.unix_fd_add_full is deprecated in newer ones)
        fd_add(GLib.PRIORITY_DEFAULT, fd, GLib.IOCondition.PRI | GLib.IOCondition.ERR, self.on_psi)
        return True

    def on_psi(self, _fd, cond):
        if cond & GLib.IOCondition.ERR:
            log("memory pressure trigger closed by the kernel; renderer released 300 s after a hide from now")
            self.release_after = 300
            return False
        self.release_renderer("memory pressure")
        return True

    def release_renderer(self, why=None):
        """Hidden and memory is tight (or the fallback timer ran): unrealize the window, so GTK drops its surface
        and GSK (Vulkan) renderer with their GPU buffers (41 MB, 31 MB of it swapchain images shared with the
        compositor, measured 2026-10-18, issue #256), and the kept key images. The next show realizes it
        again (one renderer start)."""
        self.release_id = 0
        win = getattr(self, "win", None)
        if win is not None and not self.visible and win.get_realized():
            self.win.unrealize()
            self.cache.clear()     # the key images are rebuilt with the new surface anyway
            log("window unrealized, GPU renderer released (%s)" % (why or "hidden %d s" % self.release_after))
        return False

    def theme_check(self):
        if getattr(self, "theme_dirty", False):
            self.theme_dirty = False
            self.theme, self.settings = T.load()
            self.haptic.on = self.settings["haptics"]
            self.kb.settings = self.settings
            self.kb.view.vibrate = self.settings["haptics"]
            self.kb.view.theme = self.theme
            p = Prefs.load(self.settings)
            if p != self.kb.prefs:
                on_prefs, self.kb.on_prefs = self.kb.on_prefs, None
                self.kb.set_prefs(p)
                self.kb.on_prefs = on_prefs
            self.painter = render.Painter(self.theme.font)
            self.cache.clear()

    def expire_on_wake(self, _mon, _f, _o, event):
        # after a suspend the CLIP_CHECK_S timer is late by the time asleep; the screen coming on catches up
        if event == Gio.FileMonitorEvent.CHANGES_DONE_HINT and self.kb and self.kb.view.clips:
            self.expire_clips()

    def watch_screen(self):
        try:
            self.screen_mon = Gio.File.new_for_path(SCREEN_FILE).monitor_file(Gio.FileMonitorFlags.NONE, None)
            self.screen_mon.connect("changed", self.expire_on_wake)
        except GLib.Error as e:
            log("screen watch:", e)

    def watch_settings(self):
        """inotify on settings.json and the applied theme.css (a wallpaper theme changes only the
        latter); nothing runs between changes."""
        self.theme_dirty = False
        self.mons = []
        for path in (T.SETTINGS, T.THEME_CSS):
            try:
                mon = Gio.File.new_for_path(path).monitor_file(Gio.FileMonitorFlags.NONE, None)
                mon.connect("changed", lambda *_: self._mark_theme())
                self.mons.append(mon)
            except GLib.Error as e:
                log("settings watch:", e)

    def _mark_theme(self):
        self.theme_dirty = True
        if getattr(self, "visible", False) and self.kb:
            # shown (the switch flipped from the control center or an agent): the keys follow it now; the
            # rest waits for the next show (theme_check)
            self.settings.update(T.haptic_flags())
            self.haptic.on = self.kb.view.vibrate = self.settings["haptics"]

    def toggle_vibrate(self):
        """The settings panel's Vibration switch: settings.json haptics.keyboard through POST /api/haptics, the
        same switch as Settings > Haptics > Keyboard vibration. With the Haptics master switch off the keys stay
        quiet whatever this says, so the panel says where to turn it on."""
        s, kb = self.settings, self.kb
        if s["haptics"]:
            new = False
        elif not s["haptics_all"]:
            kb.toast("Haptics are off in Settings > Haptics", 2500)
            if s["kb_vibrate"]:
                return
            new = True
        else:
            new = True
        s["kb_vibrate"] = new
        s["haptics"] = s["haptics_all"] and new
        self.haptic.on = kb.view.vibrate = s["haptics"]
        copied.post(API, "/api/haptics", {"keyboard": new})
        if s["haptics"]:
            self.haptic("tick")
        self.queue_draw()
        if self.visible:
            self.theme_check()
            self.queue_draw()

    def mic(self):
        self.dictation.toggle()

    def preedit(self, text):
        self.sink.preedit(text)

    def translate(self):
        """Toolbar translate: the line before the cursor goes to the on-device translator
        (shell/translate.mjs, Bergamot; POST /api/translate) and comes back in the target
        language set in the Translate app. Nothing runs until the button is tapped."""
        kb = self.kb
        seg = kb.typist.paragraph()
        if seg is None:
            return kb.toast("This app does not share its text; select it and use the Translate app")
        src = seg.rstrip()
        if not src.strip():
            return kb.toast("Type something to translate")
        kb.toast("Translating…", 20000)

        def run():
            import json
            import urllib.request

            def call(path, body=None):
                import phonetoken
                req = urllib.request.Request(API + path, data=None if body is None else json.dumps(body).encode(),
                                             headers={"Content-Type": "application/json", **phonetoken.headers()},
                                             method="GET" if body is None else "POST")
                with urllib.request.urlopen(req, timeout=25) as r:
                    return json.loads(r.read() or b"{}")
            try:
                res = call("/api/translate", {"text": src})
                if res.get("ok") and res.get("detected", res.get("from")) == res.get("to"):
                    # already in the target language (English to English): use the other
                    # installed language, the way Gboard's translate goes from yours to theirs
                    st = call("/api/translate")
                    other = next((x["code"] for x in st.get("languages", [])
                                  if x.get("installed") and x.get("code") != res.get("to")), None)
                    res = call("/api/translate", {"text": src, "to": other}) if other else \
                        {"ok": False, "needs": "a second language"}
            except Exception as e:  # noqa: BLE001
                res = {"ok": False, "error": str(e)}
            GLib.idle_add(lambda: self._translated(src, res) and False)
        threading.Thread(target=run, daemon=True).start()

    def _translated(self, src, res):
        kb = self.kb
        if res.get("ok") and res.get("text"):
            if kb.typist.replace_tail(src, res["text"].strip()):
                kb.toast(f"Translated to {res.get('to', '')}".strip(), 1500)
            else:
                kb.toast("The text changed; not replaced")
        elif res.get("needs"):
            kb.toast(f"Add {res['needs']} in the Translate app first")
        else:
            kb.toast("Translation failed")
        kb.sync()

    # ---------- D-Bus: sm.puri.OSK0, the interface squeekboard offers ----------
    def own_dbus(self):
        node = Gio.DBusNodeInfo.new_for_xml(DBUS_XML)
        self.iface = node.interfaces[0]

        def on_bus(conn, _name):
            self.dbus_conn = conn
            conn.register_object("/sm/puri/OSK0", self.iface, self.on_call, self.on_get, None)

        Gio.bus_own_name(Gio.BusType.SESSION, "sm.puri.OSK0",
                         Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT | Gio.BusNameOwnerFlags.REPLACE,
                         on_bus, lambda *_: log("owns sm.puri.OSK0"),
                         lambda *_: log("lost sm.puri.OSK0 (is squeekboard running?)"))

    def on_call(self, _conn, sender, _path, _iface, method, params, inv):
        if method == "SetVisible":
            (on,) = params.unpack()
            if TRACE:
                log(f"trace SetVisible {on} from {sender} at {time.monotonic() * 1000:.1f}")
            if not on and self.hide_timer:
                GLib.source_remove(self.hide_timer)
                self.hide_timer = None
            # phone-shell hides the keyboard when the active window changes. Opening an app
            # focuses its text field first and the window event reaches the shell a little
            # later, so a hide right after a field activated would undo the show.
            if (not on and getattr(self, "im_active", False)
                    and time.monotonic() - getattr(self, "activated_at", 0) < ACTIVATE_GRACE_S):
                if TRACE:
                    log("trace SetVisible False ignored (field just activated)")
                inv.return_value(None)
                return
            if not on and self.visible and getattr(self, "im_active", False):
                self.dismissed_at = time.monotonic()
            elif on:
                self.dismissed_at = 0.0
            self.set_visible(on)
            inv.return_value(None)
        else:
            inv.return_dbus_error("org.freedesktop.DBus.Error.UnknownMethod", method)

    def on_get(self, _conn, _sender, _path, _iface, prop):
        if prop == "Visible":
            return GLib.Variant("b", self.visible)
        return None

    def emit_visible(self):
        if not self.dbus_conn:
            return
        self.dbus_conn.emit_signal(None, "/sm/puri/OSK0", "org.freedesktop.DBus.Properties", "PropertiesChanged",
                                   GLib.Variant("(sa{sv}as)", ("sm.puri.OSK0", {"Visible": GLib.Variant("b", self.visible)}, [])))


def main():
    if Gdk.Display.get_default() is None:
        # No compositor (it crashed, or the session is ending): exit with a message, not a traceback
        # from do_activate. phone-osk.service waits for a live display (phone-wayland-wait) first.
        log("no Wayland display (WAYLAND_DISPLAY=%s), exiting" % os.environ.get("WAYLAND_DISPLAY", ""))
        sys.exit(1)
    app = App()

    def bye(*_):
        if app.engine:
            app.engine.save()
        app.quit()
        return False
    try:
        gi.require_version("GLibUnix", "2.0")
        from gi.repository import GLibUnix
        add_signal = GLibUnix.signal_add
    except (ImportError, ValueError):
        add_signal = GLib.unix_signal_add
    add_signal(GLib.PRIORITY_DEFAULT, signal.SIGTERM, bye)
    add_signal(GLib.PRIORITY_DEFAULT, signal.SIGINT, bye)
    app.run([])
    if app.engine:
        app.engine.save()


if __name__ == "__main__":
    main()
