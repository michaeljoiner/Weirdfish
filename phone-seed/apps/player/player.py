#!/usr/bin/python3
# SPDX-License-Identifier: MIT
"""Player: the phone's video and music player. GTK4 + libadwaita UI, libmpv (FFmpeg) underneath.

Video is drawn by mpv's render API into a GtkGLArea (black, full screen, immersive). Touch: tap shows or hides the
controls, double tap on the left or right third skips 10 s, a sideways swipe seeks, an up or down swipe on the left
half sets brightness and on the right half volume, a pinch switches fit and fill. Audio files get a cover screen
and keep playing in the background. MPRIS (mpris.py) feeds the lock screen and the control center.
One instance (org.phone.Player); bin/phone-player opens files and URLs in it. Docs: docs/APPS.md "Player app".
State: ~/.local/share/phone/player.json (resume positions, recent, tab). Software decode by default (docs/VIDEO.md).
"""
import ctypes
import hashlib
import json
import locale
import os
import subprocess
import sys
import threading
import time
import urllib.request

import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Adw", "1")
gi.require_version("Gdk", "4.0")
from gi.repository import Adw, Gdk, Gio, GLib, Gtk, Pango  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import library  # noqa: E402
from library import AUDIO_EXT, VIDEO_EXT, ext, fmt_time, nice_name  # noqa: E402
from mpris import Mpris  # noqa: E402

APP_ID = "org.phone.Player"
API = os.environ.get("PHONE_API", "http://127.0.0.1:7777")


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
STORE = os.path.expanduser("~/.local/share/phone/player.json")
ART_DIR = os.path.expanduser("~/.cache/phone-player/art")
# hwdec: "no" (default). mpv's v4l2m2m-copy on iris lands seeks at the wrong place (docs/VIDEO.md); PLAYER_HWDEC overrides.
HWDEC = os.environ.get("PLAYER_HWDEC", "no")
# Engine: "gst" (default since 2026-11-07, board #99: gstengine.py, GStreamer playbin3, iris hardware decode for H.264,
# HEVC and VP9 and GStreamer's software decoders for the rest, picture into a Gtk.Picture) or "mpv" (libmpv, software
# decode; also the fallback when the GStreamer engine cannot start). PLAYER_ENGINE, else "engine" in player.json.
ENGINE_ENV = os.environ.get("PLAYER_ENGINE")
HIDE_S = int(os.environ.get("PLAYER_HIDE_S", "3"))   # tests set it longer
# subtitles in the phone's language (and English) come on by themselves
_lang = (os.environ.get("LANG") or "en").split("_")[0].split(".")[0]
SLANG = ",".join(dict.fromkeys([_lang, "en", "eng"]))
DEBUG = os.environ.get("PLAYER_DEBUG") == "1"
# Closing Player keeps it cached (#88, Android's cached processes): playback stops, the media card goes, and the window
# moves to the hidden workspace special:cached (absent from the switcher, recents and quick switch: server.mjs,
# phone-shell.py). phone-memd freezes it 15 s later like any background window and kills it under memory pressure;
# the next open moves the window back (a warm open) instead of a cold start. PLAYER_CACHE=0 closes for real.
CACHE = os.environ.get("PLAYER_CACHE", "1") != "0"
CACHED_WS = "special:cached"
SPEEDS = [0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0]
SLEEPS = [(0, "Off"), (15, "15 minutes"), (30, "30 minutes"), (45, "45 minutes"), (60, "1 hour"), (-1, "End of this track")]

CSS = """
.video-bg { background: black; }
.osd-top { background: linear-gradient(to bottom, alpha(black, 0.65), alpha(black, 0)); padding: 12px 14px 28px 14px; }
.osd-bottom { background: linear-gradient(to top, alpha(black, 0.75), alpha(black, 0)); padding: 28px 18px 16px 18px; }
.osd-top label, .osd-bottom label { color: white; }
.osd-top button, .osd-bottom button { color: white; }
.osd-title { font-size: 17px; font-weight: 600; }
.time { font-size: 13px; font-feature-settings: "tnum"; min-width: 44px; }
.bubble { background: alpha(black, 0.6); color: white; border-radius: 999px; padding: 10px 20px; font-size: 20px; font-weight: 700; }
.ctl { min-width: 48px; min-height: 48px; border-radius: 999px; }
.ctl-big { min-width: 72px; min-height: 72px; border-radius: 999px; }
.ctl-big image { -gtk-icon-size: 32px; }
.ctl image { -gtk-icon-size: 22px; }
scale.seek { min-height: 44px; padding: 0 6px; }
scale.seek trough { min-height: 6px; border-radius: 3px; }
scale.seek slider { min-width: 20px; min-height: 20px; }
.large-title { font-size: 32px; font-weight: 700; margin: 8px 0 4px 0; }
.section-h { font-size: 15px; font-weight: 600; opacity: 0.7; margin-top: 12px; }
.lib-page { padding: 8px 16px 24px 16px; }
.thumb { border-radius: 8px; background: var(--card-bg-color); }
.cw-card { padding: 0; border-radius: 10px; }
.cw-title { font-size: 15px; font-weight: 600; }
progressbar.cw-progress trough { min-height: 4px; border-radius: 0; background: alpha(black, 0.4); }
progressbar.cw-progress progress { min-height: 4px; border-radius: 0; background: var(--accent-bg-color); }
.np-bar { padding: 8px 16px; background: var(--card-bg-color); }
.np-cover { border-radius: 6px; background: var(--window-bg-color); }
.np-title { font-size: 15px; font-weight: 600; }
.audio-page { padding: 8px 16px 24px 16px; }
.cover { border-radius: 16px; background: var(--card-bg-color); }
.audio-title { font-size: 22px; font-weight: 700; }
.audio-artist { font-size: 16px; opacity: 0.7; }
.sheet-list { margin: 6px 16px 18px 16px; }
"""

# ---- GL entry points through libEGL (GTK on Wayland uses EGL)
_egl = ctypes.CDLL("libEGL.so.1")
_egl.eglGetProcAddress.restype = ctypes.c_void_p
_egl.eglGetProcAddress.argtypes = [ctypes.c_char_p]
_GLGETINT = ctypes.CFUNCTYPE(None, ctypes.c_uint, ctypes.POINTER(ctypes.c_int))
glGetIntegerv = _GLGETINT(_egl.eglGetProcAddress(b"glGetIntegerv"))
GL_DRAW_FRAMEBUFFER_BINDING = 0x8CA6
GL_VIEWPORT = 0x0BA2


def log(*a):
    print("player:", *a, flush=True)


def dbg(*a):
    if DEBUG:
        log(*a)


def api_post(path, body):
    def go():
        try:
            req = urllib.request.Request(API + path, data=json.dumps(body).encode(), method="POST",
                                         headers={"Content-Type": "application/json"})
            urllib.request.urlopen(req, timeout=3).read()
        except Exception as e:  # noqa: BLE001
            log("post", path, e)
    threading.Thread(target=go, daemon=True).start()


def api_get(path):
    try:
        with urllib.request.urlopen(API + path, timeout=1.5) as r:
            return json.loads(r.read())
    except Exception:  # noqa: BLE001
        return {}


def is_url(p):
    return p.startswith(("http://", "https://", "rtsp://", "rtmp://"))


def folder_queue(path, kind):
    """The files of the same kind in the file's folder, in natural name order."""
    exts = AUDIO_EXT if kind == "audio" else VIDEO_EXT
    d = os.path.dirname(path)
    try:
        names = [n for n in os.listdir(d) if not n.startswith(".") and ext(n) in exts]
    except OSError:
        return [path], 0
    import re
    key = lambda n: [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", n)]  # noqa: E731
    q = [os.path.join(d, n) for n in sorted(names, key=key)]
    if path not in q:
        q.insert(0, path)
    return q, q.index(path)


class _NoMpris:
    """Stands in for Mpris while Player is closed or cached: late property events reach nothing on the bus."""

    def changed(self, *_a, **_k):
        pass

    def seeked(self, *_a, **_k):
        pass

    def close(self):
        pass


class Inhibit:
    """logind idle inhibitor while a video plays (phone-idled honours it: no dim, no screen off)."""

    def __init__(self):
        self.fd = None

    def set(self, on):
        if on and self.fd is None:
            try:
                bus = Gio.bus_get_sync(Gio.BusType.SYSTEM)
                res, fds = bus.call_with_unix_fd_list_sync(
                    "org.freedesktop.login1", "/org/freedesktop/login1", "org.freedesktop.login1.Manager", "Inhibit",
                    GLib.Variant("(ssss)", ("idle", "Player", "Playing a video", "block")), GLib.VariantType("(h)"),
                    Gio.DBusCallFlags.NONE, 3000, None, None)
                self.fd = fds.steal_fds()[res.unpack()[0]]
            except Exception as e:  # noqa: BLE001
                log("inhibit failed:", e)
        elif not on and self.fd is not None:
            os.close(self.fd)
            self.fd = None


class PlayerWindow(Adw.ApplicationWindow):
    def __init__(self, app):
        super().__init__(application=app, title="Player")
        self.set_default_size(450, 900)
        self.app = app
        self.store = self._load_store()
        self.mode = None           # "video" | "audio" | None
        self.cur = None            # path or URL playing
        self.queue, self.qi = [], 0
        self.from_lib = False
        self.meta_cache = {}
        self.art_path = None
        self.art_tex = None
        self.track_n = 0
        self.sleep_src = None
        self.sleep_eot = False
        self.hide_src = None
        self.tick_src = None
        self.save_src = None   # the resume-point save while playing (#149)
        self.tap_src = None
        self.bubble_src = None
        self.drag = None
        self.scrubbing = False
        self.resume_at = None
        self.last_save = 0
        self.fill = False
        self.inhibit = Inhibit()
        self.ctx = None
        self.pending = None
        self.hidden = False
        self.last_render = 0.0
        self.first_queue = 0.0
        self._render_queued = False

        # mpv's PipeWire stream carries no process id; phone-memd finds apps with a playing stream by
        # application.process.id, so without it Player froze 15 s after the screen went off (docs/MEMORY.md).
        self._mpv = None
        self._mpvmod = None
        self.gst = (ENGINE_ENV or self.store.get("engine") or "gst") == "gst"
        self._ticks = 0
        self.add_tick_callback(self._first_frames)
        self.stack = Gtk.Stack(transition_type=Gtk.StackTransitionType.CROSSFADE, transition_duration=180)
        self.lib = library.Library(self)
        self.stack.add_named(self.lib, "library")
        self.stack.add_named(self._video_page(), "video")
        self.stack.add_named(self._audio_page(), "audio")
        self.set_content(self.stack)

        keys = Gtk.EventControllerKey()
        keys.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        keys.connect("key-pressed", self._key)
        self.add_controller(keys)
        self.connect("close-request", self._closing)
        self.connect("realize", lambda *_: self.get_surface().connect("notify::state", self._surface_state))
        self.mpris = Mpris(self)
        self.cached = False
        # back from the cached workspace: focus comes with the move (the surface's SUSPENDED state may not change)
        self.connect("notify::is-active", lambda *_: self.cached and self.is_active() and self._cache_back())
        if DEBUG:
            GLib.timeout_add_seconds(5, self._stats)
        self.show_page("library")
        self.lib.refresh()

    # libmpv (import 165 ms on this phone) is made after the window's first frame, not before it (2026-11-01, kernel
    # lane: Player's cold start). Anything that needs it earlier gets it at once through the property.
    def _make_mpv(self):
        os.environ["PIPEWIRE_PROPS"] = "{ application.process.id = %d application.name = Player }" % os.getpid()
        if self.gst:
            try:
                import gstengine
                self._mpv = gstengine.Engine(picture=self.area, log=lambda *a: log("gst", *a))
                if os.environ.get("PLAYER_LOOP") == "1":
                    self._mpv["loop-file"] = "inf"
                for name in ("pause", "eof-reached", "duration", "speed", "metadata"):
                    self._mpv.observe_property(name, self._prop)
                self._mpv.event_callback("file-loaded")(lambda _e: GLib.idle_add(self._loaded))
                self._mpv.event_callback("seek")(lambda _e: GLib.idle_add(self._seeked))
                log("engine: gstreamer")
                return
            except Exception as e:  # noqa: BLE001  (missing plugin, old GStreamer): mpv as before
                log("gstreamer engine failed, using mpv:", e)
                self.gst = False
                self._swap_to_gl()
        locale.setlocale(locale.LC_NUMERIC, "C")
        import mpv  # after the locale fix
        self._mpvmod = mpv
        self._mpv = mpv.MPV(log_handler=lambda lvl, comp, msg: log("mpv", lvl, comp, msg.strip()), loglevel="warn",
                           vo="libmpv", config=False, input_default_bindings=False, input_vo_keyboard=False,
                           osc=False, keep_open="yes", idle="yes", hwdec=HWDEC, audio_client_name="Player",
                           audio_display="no", sub_auto="fuzzy", slang=SLANG, terminal=False, ytdl=True)
        if os.environ.get("PLAYER_LOOP") == "1":   # tests: CPU measurements on short clips
            self._mpv["loop-file"] = "inf"
        self._mpv.observe_property("pause", self._prop)
        self._mpv.observe_property("eof-reached", self._prop)
        self._mpv.observe_property("duration", self._prop)
        self._mpv.observe_property("speed", self._prop)
        self._mpv.observe_property("metadata", self._prop)
        self._mpv.event_callback("file-loaded")(lambda _e: GLib.idle_add(self._loaded))
        self._mpv.event_callback("seek")(lambda _e: GLib.idle_add(self._seeked))

    @property
    def mpv(self):
        if self._mpv is None:
            self._make_mpv()
        return self._mpv

    @property
    def mpvmod(self):
        if self._mpvmod is None:
            self._make_mpv()
        return self._mpvmod

    def _first_frames(self, _w, _clock):
        # tick 1 comes before the first frame is drawn, tick 2 after it: make libmpv then, while the window shows
        self._ticks += 1
        if self._ticks < 2:
            return GLib.SOURCE_CONTINUE
        GLib.idle_add(lambda: (self.mpv, False)[1])
        return GLib.SOURCE_REMOVE

    def _back_on_screen(self, _w, _clock):
        # a tick only arrives once the compositor paints us again
        if self.hidden and not (self.get_surface().get_state() & Gdk.ToplevelState.SUSPENDED):
            self.set_hidden(False)
        return False

    def _surface_state(self, surf, _p):
        self.set_hidden(bool(surf.get_state() & Gdk.ToplevelState.SUSPENDED))

    # ---------------------------------------------------------------- cached (#88)
    def _cache_out(self):
        """Stop and hide instead of closing: True when the window went to the cached workspace. Playback stops (no
        audio stream stays open: phone-idled holds suspend while one exists); mpv and the GL context stay, so the
        reopen is warm. The library is put in front now, so the window's next frame is the fresh library."""
        if self._mpv is not None:
            try:
                self._mpv.command("stop")
            except Exception as e:  # noqa: BLE001
                log("cache: stop failed:", e)
        for src in ("sleep_src", "hide_src", "tick_src", "tap_src", "bubble_src"):
            sid = getattr(self, src, None)
            if sid:
                GLib.source_remove(sid)
                setattr(self, src, None)
        self.cur, self.mode, self.queue, self.qi, self.from_lib = None, None, [], 0, False
        self.show_page("library")
        addr = self._hypr_address()[0]
        if addr:
            subprocess.run([os.path.expanduser("~/phone/bin/hypr"),
                            'hl.dsp.window.move({ workspace = "%s", window = "address:%s", follow = false })' % (CACHED_WS, addr)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3)
        if not addr or self._hypr_address()[1] != CACHED_WS:      # hyprctl dispatch can answer ok to a failed move
            log("cache: could not move the window to %s, closing" % CACHED_WS)
            return False
        self.cached = True
        log("cache: closed into %s" % CACHED_WS)
        return True

    def _hypr_address(self):
        """(address, workspace name) of this process's window in Hyprland, or (None, None)."""
        try:
            out = subprocess.run(["hyprctl", "-j", "clients"], capture_output=True, timeout=2).stdout
            pid = os.getpid()
            for c in json.loads(out or b"[]"):
                if c.get("class") == APP_ID and c.get("pid") == pid:
                    return c.get("address"), (c.get("workspace") or {}).get("name")
        except Exception as e:  # noqa: BLE001
            log("cache: no window address:", e)
        return None, None

    def _cache_back(self):
        """The shell moved the window back (an open): the media card can come again, the library is read again."""
        self.cached = False
        self.mpris = Mpris(self)
        self.lib.refresh()
        log("cache: back")

    def set_hidden(self, hidden):
        if not hidden and self.cached:
            self._cache_back()
        if hidden == self.hidden:
            return
        self.hidden = hidden
        dbg("hidden" if hidden else "shown")
        # Off screen (home, another app, the lock): a video keeps its sound but stops decoding pictures,
        # which nobody would see (36% of a core at 720p). Back on screen the picture comes back.
        if self.mode == "video" and self.cur:
            self.mpv["vid"] = "no" if hidden else "auto"
        self._sync()

    def _stats(self):
        try:
            m = self.mpv
            dbg("stats pos=%.1f drop=%s vo-delayed=%s fps=%s hwdec=%s" % (
                self.position(), m.frame_drop_count, m.vo_delayed_frame_count, m.estimated_display_fps,
                m.hwdec_current))
        except Exception as e:  # noqa: BLE001
            dbg("stats", e)
        if not getattr(self, "_measured", False):
            self._measured = True
            for name in ("library", "video", "audio"):
                c = self.stack.get_child_by_name(name)
                dbg("min width", name, c.measure(Gtk.Orientation.HORIZONTAL, -1)[0], "window", self.get_width())
            dbg("bottom", self.v_bot.measure(Gtk.Orientation.HORIZONTAL, -1)[0], "top", self.v_top.measure(Gtk.Orientation.HORIZONTAL, -1)[0])
        return True

    # ---------------------------------------------------------------- store
    def _load_store(self):
        try:
            with open(STORE) as f:
                return json.load(f)
        except (OSError, ValueError):
            return {"resume": {}, "recent": []}

    def save_store(self):
        try:
            os.makedirs(os.path.dirname(STORE), exist_ok=True)
            tmp = STORE + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.store, f)
            os.replace(tmp, STORE)
        except OSError as e:
            log("save:", e)

    def remember(self, final=False):
        """Save the resume point of what plays now (kept between 10 s in and 15 s before the end)."""
        if not self.cur or self.mode is None:
            return
        pos, dur = self.position(), self.mpv.duration or 0
        res = self.store.setdefault("resume", {})
        if dur and 10 < pos < dur - 15 and (self.mode == "video" or dur > 600):   # songs start over, long audio resumes
            res[self.cur] = {"pos": round(pos, 1), "dur": round(dur, 1), "at": int(time.time())}
        elif self.cur in res and (pos >= dur - 15 or final and pos < 10):
            res.pop(self.cur, None)
        if len(res) > 200:
            for k, _ in sorted(res.items(), key=lambda kv: kv[1].get("at", 0))[:len(res) - 200]:
                res.pop(k)
        self.last_save = time.monotonic()
        self.save_store()

    # ---------------------------------------------------------------- pages
    def _btn(self, icon, cb, big=False, tip=None):
        b = Gtk.Button(icon_name=icon, valign=Gtk.Align.CENTER)
        b.add_css_class("ctl-big" if big else "ctl")
        b.add_css_class("flat")
        if tip:
            b.set_tooltip_text(tip)
        b.connect("clicked", lambda *_: (cb(), self.poke()))
        return b

    def _video_page(self):
        ov = Gtk.Overlay()
        ov.add_css_class("video-bg")
        self.v_overlay = ov
        if self.gst:
            # GStreamer engine: gtk4paintablesink's paintable in a Picture (set by gstengine.Engine)
            self.area = Gtk.Picture(hexpand=True, vexpand=True, can_shrink=True)
            self.area.set_content_fit(Gtk.ContentFit.CONTAIN)
        else:
            self.area = self._gl_area()
        ov.set_child(self.area)
        # gestures on the video surface
        click = Gtk.GestureClick()
        click.connect("pressed", self._g_pressed)
        click.connect("released", self._g_released)
        self.area.add_controller(click)
        drag = Gtk.GestureDrag()
        drag.connect("drag-begin", self._d_begin)
        drag.connect("drag-update", self._d_update)
        drag.connect("drag-end", self._d_end)
        self.area.add_controller(drag)
        zoom = Gtk.GestureZoom()
        zoom.connect("begin", self._z_begin)
        zoom.connect("end", self._z_end)
        zoom.connect("scale-changed", self._z_scale)
        self.area.add_controller(zoom)
        self.zoom_scale = 1.0
        self.zooming = False

        # top bar
        top = Gtk.Box(spacing=4, valign=Gtk.Align.START)
        top.add_css_class("osd-top")
        top.append(self._btn("go-previous-symbolic", self.back, tip="Back"))
        self.v_title = Gtk.Label(xalign=0, hexpand=True, ellipsize=Pango.EllipsizeMode.END)
        self.v_title.add_css_class("osd-title")
        top.append(self.v_title)
        top.append(self._btn("media-view-subtitles-symbolic", self.sheet_subs, tip="Subtitles"))
        top.append(self._btn("view-more-symbolic", self.sheet_more, tip="More"))
        self.v_top = Gtk.Revealer(child=top, valign=Gtk.Align.START, transition_type=Gtk.RevealerTransitionType.CROSSFADE,
                                  transition_duration=180)
        ov.add_overlay(self.v_top)

        # bottom bar
        bot = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        bot.add_css_class("osd-bottom")
        row = Gtk.Box(spacing=6)
        self.v_el = Gtk.Label(label="0:00")
        self.v_el.add_css_class("time")
        self.v_scale = Gtk.Scale(hexpand=True, draw_value=False)
        self.v_scale.add_css_class("seek")
        self.v_scale.set_range(0, 1)
        self.v_scale.connect("change-value", self._scale_change)
        self.v_rem = Gtk.Label(label="-0:00")
        self.v_rem.add_css_class("time")
        row.append(self.v_el)
        row.append(self.v_scale)
        row.append(self.v_rem)
        bot.append(row)
        ctl = Gtk.CenterBox()
        self.v_speed_btn = Gtk.Button(label="1x", valign=Gtk.Align.CENTER, tooltip_text="Speed")
        self.v_speed_btn.add_css_class("ctl")
        self.v_speed_btn.add_css_class("flat")
        self.v_speed_btn.connect("clicked", lambda *_: self.sheet_speed())
        ctl.set_start_widget(self.v_speed_btn)
        mid = Gtk.Box(spacing=16)
        self.v_prev = self._btn("media-skip-backward-symbolic", self.prev, tip="Previous")
        self.v_play = self._btn("media-playback-pause-symbolic", self.play_pause, big=True, tip="Play or pause")
        self.v_next = self._btn("media-skip-forward-symbolic", self.next_, tip="Next")
        for w in (self.v_prev, self.v_play, self.v_next):
            mid.append(w)
        ctl.set_center_widget(mid)
        self.v_aspect = self._btn("zoom-fit-best-symbolic", self.sheet_aspect, tip="Aspect")
        ctl.set_end_widget(self.v_aspect)
        bot.append(ctl)
        self.v_bot = Gtk.Revealer(child=bot, valign=Gtk.Align.END, transition_type=Gtk.RevealerTransitionType.CROSSFADE,
                                  transition_duration=180)
        ov.add_overlay(self.v_bot)

        # bubbles: centre (seek preview, brightness, volume), left and right (double tap skips)
        self.bub_c = Gtk.Label(halign=Gtk.Align.CENTER, valign=Gtk.Align.CENTER, can_target=False, visible=False)
        self.bub_l = Gtk.Label(halign=Gtk.Align.START, valign=Gtk.Align.CENTER, can_target=False, visible=False, margin_start=40)
        self.bub_r = Gtk.Label(halign=Gtk.Align.END, valign=Gtk.Align.CENTER, can_target=False, visible=False, margin_end=40)
        for b in (self.bub_c, self.bub_l, self.bub_r):
            b.add_css_class("bubble")
            ov.add_overlay(b)
        return ov

    def _audio_page(self):
        outer = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER)
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
        box.add_css_class("audio-page")
        head = Gtk.Box()
        b = self._btn("go-down-symbolic", self.back, tip="Back")
        head.append(b)
        head.append(Gtk.Box(hexpand=True))
        head.append(self._btn("view-list-symbolic", self.sheet_queue, tip="Queue"))
        head.append(self._btn("view-more-symbolic", self.sheet_more, tip="More"))
        box.append(head)
        self.a_cover = Gtk.Overlay()
        self.a_cover.add_css_class("cover")
        self.a_cover.set_overflow(Gtk.Overflow.HIDDEN)
        self.a_cover.set_child(Gtk.Image(icon_name="audio-x-generic-symbolic", pixel_size=96))
        self.a_pic = Gtk.Picture(content_fit=Gtk.ContentFit.COVER)
        self.a_cover.add_overlay(self.a_pic)
        af = Gtk.AspectFrame(ratio=1.0, obey_child=False, child=self.a_cover)
        box.append(Adw.Clamp(maximum_size=380, child=af, margin_top=8, margin_bottom=12))
        self.a_title = Gtk.Label(xalign=0, wrap=True, wrap_mode=Pango.WrapMode.WORD_CHAR, lines=2,
                                 ellipsize=Pango.EllipsizeMode.END)
        self.a_title.add_css_class("audio-title")
        self.a_artist = Gtk.Label(xalign=0, ellipsize=Pango.EllipsizeMode.END)
        self.a_artist.add_css_class("audio-artist")
        box.append(self.a_title)
        box.append(self.a_artist)
        self.a_scale = Gtk.Scale(hexpand=True, draw_value=False)
        self.a_scale.add_css_class("seek")
        self.a_scale.set_range(0, 1)
        self.a_scale.connect("change-value", self._scale_change)
        box.append(self.a_scale)
        t = Gtk.Box()
        self.a_el = Gtk.Label(label="0:00", xalign=0, hexpand=True)
        self.a_rem = Gtk.Label(label="-0:00", xalign=1)
        for w in (self.a_el, self.a_rem):
            w.add_css_class("time")
            w.add_css_class("dim-label")
            t.append(w)
        box.append(t)
        ctl = Gtk.Box(spacing=10, halign=Gtk.Align.CENTER, margin_top=8)
        ctl.append(self._btn("media-skip-backward-symbolic", self.prev, tip="Previous"))
        ctl.append(self._btn("media-seek-backward-symbolic", lambda: self.seek_rel(-10), tip="Back 10 seconds"))
        self.a_play = self._btn("media-playback-pause-symbolic", self.play_pause, big=True, tip="Play or pause")
        self.a_play.remove_css_class("flat")
        self.a_play.add_css_class("suggested-action")
        ctl.append(self.a_play)
        ctl.append(self._btn("media-seek-forward-symbolic", lambda: self.seek_rel(10), tip="Forward 10 seconds"))
        ctl.append(self._btn("media-skip-forward-symbolic", self.next_, tip="Next"))
        box.append(ctl)
        outer.set_child(box)
        return outer

    def show_page(self, name):
        self.stack.set_visible_child_name(name)
        if name == "video":
            self.fullscreen()
            self.show_controls(True)
        else:
            self.unfullscreen()
        if name == "library":
            self.lib.update_np(self.meta().get("title"), self.status() == "Playing", self.art_tex)
        self._tick_on()

    # ---------------------------------------------------------------- GL
    def _gl_area(self):
        a = Gtk.GLArea(hexpand=True, vexpand=True)
        a.set_auto_render(True)
        a.connect("realize", self._gl_realize)
        a.connect("unrealize", self._gl_unrealize)
        a.connect("render", self._gl_render)
        return a

    def _swap_to_gl(self):
        """The GStreamer engine could not start: put mpv's GL area where the Picture was, gestures included."""
        old, new = self.area, self._gl_area()
        for c in list(old.observe_controllers()):
            old.remove_controller(c)
            new.add_controller(c)
        self.area = new
        self.v_overlay.set_child(new)

    def _gl_realize(self, area):
        area.make_current()
        if area.get_error():
            log("GL error:", area.get_error())
            return
        mpv = self.mpvmod
        self._gpa = mpv.MpvGlGetProcAddressFn(lambda _ctx, name: _egl.eglGetProcAddress(name) or 0)
        self.ctx = mpv.MpvRenderContext(self.mpv, "opengl", opengl_init_params={"get_proc_address": self._gpa})
        self.ctx.update_cb = self._gl_update
        if self.pending:
            p, self.pending = self.pending, None
            self.mpv.loadfile(p)

    def _gl_update(self):
        if not self._render_queued:
            self._render_queued = True
            GLib.idle_add(self._queue_render)

    def _queue_render(self):
        self._render_queued = False
        if self.ctx and self.stack.get_visible_child_name() == "video":
            now = time.monotonic()
            if self.last_render >= self.first_queue:
                self.first_queue = now          # the oldest frame still waiting for a draw
            elif not self.hidden and now - self.first_queue > 2.0:
                # frames keep coming but the compositor never asks us to draw them: the window is off
                # screen without GDK's SUSPENDED state (seen when it opened behind home)
                self.set_hidden(True)
                self.add_tick_callback(self._back_on_screen)
                return False
            self.area.queue_render()
        elif self.ctx:
            self.ctx.update()   # keep mpv's frame queue moving while the video page is not shown
        return False

    def _gl_render(self, area, _glctx):
        if not self.ctx:
            return False
        self.last_render = time.monotonic()
        fbo = ctypes.c_int(0)
        glGetIntegerv(GL_DRAW_FRAMEBUFFER_BINDING, ctypes.byref(fbo))
        vp = (ctypes.c_int * 4)()
        glGetIntegerv(GL_VIEWPORT, vp)
        w, h = vp[2], vp[3]
        if w <= 0 or h <= 0:
            sc = area.get_native().get_surface().get_scale() if area.get_native() else 1
            w, h = int(area.get_width() * sc), int(area.get_height() * sc)
        if (w, h) != getattr(self, "_fb", None):
            self._fb = (w, h)
            # subtitles scale with the window height in mpv: keep them readable but small in portrait
            self.mpv["sub-scale"] = round(max(0.4, min(1.0, (w / h) / (16 / 9) * 1.6)), 2)
        self.ctx.update()
        self.ctx.render(flip_y=True, opengl_fbo={"w": w, "h": h, "fbo": fbo.value})
        return True

    def _gl_unrealize(self, area):
        if self.ctx:
            area.make_current()
            self.ctx.free()
            self.ctx = None

    # ---------------------------------------------------------------- opening
    def open_paths(self, paths, from_lib=False):
        if not paths:
            return
        p = paths[0]
        self.from_lib = from_lib
        if len(paths) > 1:
            self.queue, self.qi = list(paths), 0
        elif is_url(p):
            self.queue, self.qi = [p], 0
        else:
            self.queue, self.qi = folder_queue(p, "audio" if ext(p) in AUDIO_EXT else "video")
        self._load(self.queue[self.qi])

    def open_uri(self, uri):
        f = Gio.File.new_for_uri(uri)
        self.open_paths([f.get_path() or uri])
        self.present()

    def _load(self, p):
        if self.cur:
            self.remember()
        self.cur = p
        self.track_n += 1
        self.mode = "audio" if ext(p) in AUDIO_EXT else "video"
        self.sleep_eot = self.sleep_eot and self.mode == "audio"
        r = self.store.get("resume", {}).get(p)
        self.resume_at = r["pos"] if r and r.get("pos") else None
        rec = [x for x in self.store.get("recent", []) if x != p]
        self.store["recent"] = [p] + rec[:49]
        self.art_path, self.art_tex = None, None
        self.a_pic.set_paintable(None)
        title = nice_name(p) if not is_url(p) else p
        self.v_title.set_label(title)
        self.a_title.set_label(title)
        self.a_artist.set_label("")
        self.fill = False
        self.mpv["panscan"] = 0.0
        self.show_page(self.mode)
        if self.mode == "video" and not self.ctx and not self.gst:
            self.pending = p     # loaded once the GL area exists (_gl_realize): vo=libmpv needs the render context
        else:
            self.mpv.loadfile(p)
        self.mpv.pause = False
        self._sync()
        if self.mode == "audio":
            self._find_art(p)

    def _loaded(self):
        # decide audio or video from the tracks: a file whose only picture is cover art is audio
        tracks = self.mpv.track_list or []
        vids = [t for t in tracks if t.get("type") == "video" and not t.get("albumart")]
        mode = "video" if vids else "audio"
        if mode != self.mode:
            self.mode = mode
            self.show_page(mode)
            if mode == "audio" and self.cur and not is_url(self.cur):
                self._find_art(self.cur)
        if self.resume_at:
            pos = self.resume_at
            self.resume_at = None
            self.mpv.seek(pos, "absolute+exact")
            self.bubble(self.bub_c, "Resumed at %s" % fmt_time(pos), 1500)
        self._sync()
        return False

    def _find_art(self, p):
        n = self.track_n

        def work():
            os.makedirs(ART_DIR, exist_ok=True)
            out = os.path.join(ART_DIR, hashlib.sha1(p.encode()).hexdigest() + ".jpg")
            if not os.path.exists(out):
                r = subprocess.run(["nice", "-n", "10", "ffmpeg", "-nostdin", "-v", "error", "-y", "-i", p, "-an",
                                    "-frames:v", "1", "-vf", "scale=600:600:force_original_aspect_ratio=decrease", out],
                                   capture_output=True, timeout=20)
                if r.returncode != 0 or not os.path.exists(out) or os.path.getsize(out) == 0:
                    try:
                        os.unlink(out)
                    except OSError:
                        pass
                    out = None
                    d = os.path.dirname(p)
                    for c in ("cover.jpg", "folder.jpg", "front.jpg", "cover.png", "Cover.jpg", "Folder.jpg"):
                        if os.path.exists(os.path.join(d, c)):
                            out = os.path.join(d, c)
                            break
            GLib.idle_add(self._art_done, n, out)
        threading.Thread(target=work, daemon=True).start()

    def _art_done(self, n, out):
        if n != self.track_n:
            return False
        self.art_path = out
        self.art_tex = None
        if out:
            try:
                self.art_tex = Gdk.Texture.new_from_filename(out)
            except GLib.Error:
                self.art_tex = None
        self.a_pic.set_paintable(self.art_tex)
        self._sync()
        return False

    # ---------------------------------------------------------------- transport (also used by MPRIS)
    def status(self):
        if not self.cur:
            return "Stopped"
        return "Paused" if self.mpv.pause or self.mpv.eof_reached else "Playing"

    def position(self):
        try:
            return self.mpv.time_pos or 0.0
        except Exception:  # noqa: BLE001
            return 0.0

    def meta(self):
        if not self.cur:
            return {}
        md = {}
        try:
            md = {k.lower(): v for k, v in (self.mpv.metadata or {}).items()}
        except Exception:  # noqa: BLE001
            md = {}
        title = md.get("title") or (nice_name(self.cur) if not is_url(self.cur) else (self.mpv.media_title or self.cur))
        url = self.cur if is_url(self.cur) else "file://" + self.cur
        return {"n": self.track_n, "title": title, "artist": md.get("artist") or md.get("album_artist"),
                "album": md.get("album"), "length": self.mpv.duration or 0,
                "art": ("file://" + self.art_path) if self.art_path else None, "url": url}

    def rate(self):
        return float(self.mpv.speed or 1.0)

    def set_rate(self, r):
        self.mpv.speed = r

    def volume(self):
        return float(self.mpv.volume or 100) / 100.0

    def set_volume(self, v):
        self.mpv.volume = v * 100

    def can_next(self):
        return self.qi + 1 < len(self.queue)

    def can_prev(self):
        return bool(self.cur)

    def raise_(self):
        self.present()
        subprocess.Popen(["sh", "-c", "a=$(hyprctl -j clients | jq -r '.[] | select(.class==\"%s\") | .address' | head -1);"
                          " [ -n \"$a\" ] && ~/phone/bin/hypr focuswindow $a" % APP_ID])

    def quit_(self):
        self.close()

    def play(self):
        if self.mpv.eof_reached:
            self.mpv.seek(0, "absolute")
        self.mpv.pause = False

    def pause(self):
        self.mpv.pause = True

    def play_pause(self):
        if not self.cur:
            return
        if self.mpv.pause or self.mpv.eof_reached:
            self.play()
        else:
            self.pause()

    def stop(self):
        self.pause()

    def next_(self):
        if self.can_next():
            self.qi += 1
            self._load(self.queue[self.qi])

    def prev(self):
        if self.position() > 4 or self.qi == 0:
            self.mpv.seek(0, "absolute")
            self.play()
        else:
            self.qi -= 1
            self._load(self.queue[self.qi])

    def seek_rel(self, s):
        if self.cur:
            self.mpv.seek(s, "relative+exact")

    def seek_abs(self, s):
        if self.cur:
            self.mpv.seek(max(0, s), "absolute+exact")

    # ---------------------------------------------------------------- state sync
    def _prop(self, name, value):
        GLib.idle_add(self._on_prop, name, value)

    def _on_prop(self, name, value):
        if name == "eof-reached" and value:
            if self.mode == "audio" and self.can_next() and not self.sleep_eot:
                self.next_()
                return False
            if self.sleep_eot:
                self.sleep_eot = False
            self.remember(final=True)
            self.show_controls(True)
        if name == "pause" and value:
            self.remember()
        self._sync()
        return False

    def _seeked(self):
        self.mpris.seeked(self.position())
        return False

    def _sync(self):
        playing = self.status() == "Playing"
        icon = "media-playback-pause-symbolic" if playing else "media-playback-start-symbolic"
        self.v_play.set_icon_name(icon)
        self.a_play.set_icon_name(icon)
        self.v_next.set_sensitive(self.can_next())
        sp = self.rate()
        self.v_speed_btn.set_label("%gx" % sp)
        m = self.meta()
        if m and self.mode == "audio":
            self.a_title.set_label(m.get("title") or "")
            self.a_artist.set_label(m.get("artist") or (m.get("album") or ""))
        if m and self.mode == "video" and m.get("title"):
            self.v_title.set_label(m["title"])
        self.inhibit.set(playing and self.mode == "video" and not self.hidden)
        self._update_time()
        self._tick_on()
        self._save_on(playing)
        if self.stack.get_visible_child_name() == "library":
            self.lib.update_np(m.get("title") if m else None, playing, self.art_tex)
        self.mpris.changed()
        if playing and self.mode == "video":
            self._arm_hide()

    def _update_time(self):
        if self.scrubbing:
            return
        pos, dur = self.position(), self.mpv.duration or 0
        for sc, el, rem in ((self.v_scale, self.v_el, self.v_rem), (self.a_scale, self.a_el, self.a_rem)):
            sc.set_range(0, max(dur, 0.1))
            sc.set_value(pos)
            el.set_label(fmt_time(pos))
            rem.set_label("-" + fmt_time(max(0, dur - pos)))
        if self.status() == "Playing" and time.monotonic() - self.last_save > 15:
            self.remember()

    def _tick_on(self):
        """The time labels tick twice a second, only while they are on screen and something plays."""
        page = self.stack.get_visible_child_name()
        want = self.status() == "Playing" and not self.hidden and (page == "audio" or (page == "video" and self.v_bot.get_reveal_child()))
        if want and not self.tick_src:
            self.tick_src = GLib.timeout_add(500, self._tick)
        elif not want and self.tick_src:
            GLib.source_remove(self.tick_src)
            self.tick_src = None

    def _save_on(self, playing):
        """The resume point is saved every 20 s while something plays (#149). It used to ride on the time labels' tick,
        which stops when the controls hide or the audio page is off screen, so a kill, crash or freeze two hours
        into a film went back to the start. One write per 20 s; no timer while paused."""
        if playing and not self.save_src:
            self.save_src = GLib.timeout_add_seconds(20, self._save_tick)
        elif not playing and self.save_src:
            GLib.source_remove(self.save_src)
            self.save_src = None

    def _save_tick(self):
        if self.status() != "Playing":
            self.save_src = None
            return False
        if time.monotonic() - self.last_save >= 15:
            self.remember()
        return True

    def _tick(self):
        surf = self.get_surface()
        if surf and surf.get_state() & Gdk.ToplevelState.SUSPENDED:
            self.tick_src = None
            return False
        self._update_time()
        return True

    def _scale_change(self, scale, _scroll, value):
        dur = self.mpv.duration or 0
        value = max(0, min(dur, value))
        self.mpv.seek(value, "absolute+keyframes")
        for el, rem in ((self.v_el, self.v_rem), (self.a_el, self.a_rem)):
            el.set_label(fmt_time(value))
            rem.set_label("-" + fmt_time(max(0, dur - value)))
        scale.set_value(value)
        self.poke()
        return True

    # ---------------------------------------------------------------- controls visibility
    def show_controls(self, on):
        self.mpv["sub-pos"] = 88 if on else 100     # subtitles move up above the controls
        self.v_top.set_reveal_child(on)
        self.v_bot.set_reveal_child(on)
        self.v_top.set_can_target(on)
        self.v_bot.set_can_target(on)
        if on:
            self._update_time()
            self._arm_hide()
        self._tick_on()

    def _arm_hide(self):
        if self.hide_src:
            GLib.source_remove(self.hide_src)
            self.hide_src = None
        if self.status() == "Playing" and self.v_bot.get_reveal_child():
            self.hide_src = GLib.timeout_add_seconds(HIDE_S, self._auto_hide)

    def _auto_hide(self):
        self.hide_src = None
        if self.status() == "Playing" and self.stack.get_visible_child_name() == "video":
            self.show_controls(False)
        return False

    def poke(self):
        """Any interaction keeps the controls up for another 3 s."""
        if self.stack.get_visible_child_name() == "video":
            self._arm_hide()

    def bubble(self, lbl, text, ms=700):
        lbl.set_label(text)
        lbl.set_visible(True)
        src = getattr(lbl, "_src", None)
        if src:
            GLib.source_remove(src)

        def off():
            lbl.set_visible(False)
            lbl._src = None
            return False
        lbl._src = GLib.timeout_add(ms, off) if ms else None

    # ---------------------------------------------------------------- gestures
    def _g_pressed(self, g, n, x, y):
        dbg("pressed", n, int(x), int(y))
        if n >= 2 and self.tap_src:
            GLib.source_remove(self.tap_src)
            self.tap_src = None
        if n >= 2:
            w = self.area.get_width()
            if x < w / 3:
                self.seek_rel(-10)
                self.bubble(self.bub_l, "« 10 s")
            elif x > 2 * w / 3:
                self.seek_rel(10)
                self.bubble(self.bub_r, "10 s »")
            else:
                self.play_pause()
            self._double = True
        else:
            self._double = False

    def _g_released(self, g, n, x, y):
        dbg("released", n, int(x), int(y), self.drag, self.zooming)
        if n == 1 and not self.drag and not self.zooming:
            if self.tap_src:
                GLib.source_remove(self.tap_src)
            self.tap_src = GLib.timeout_add(260, self._single_tap)

    def _single_tap(self):
        dbg("single tap")
        self.tap_src = None
        self.show_controls(not self.v_bot.get_reveal_child())
        return False

    def _d_begin(self, g, x, y):
        self.drag = None
        self._dstart = (x, y)

    def _d_update(self, g, dx, dy):
        if self.zooming or not self.cur:
            return
        w, h = self.area.get_width(), self.area.get_height()
        if self.drag is None:
            if (dx * dx + dy * dy) ** 0.5 < 24:
                return
            if self.tap_src:
                GLib.source_remove(self.tap_src)
                self.tap_src = None
            if abs(dx) > abs(dy):
                self.drag = {"kind": "seek", "from": self.position(), "dur": self.mpv.duration or 0}
            elif self._dstart[0] < w / 2:
                b = api_get("/api/brightness").get("value", 50)
                self.drag = {"kind": "bright", "from": b, "sent": b, "at": 0}
            else:
                self.drag = {"kind": "vol", "from": self._sys_volume(), "sent": None, "at": 0}
        d = self.drag
        if d["kind"] == "seek":
            span = min(90.0, d["dur"]) if d["dur"] else 90.0
            to = max(0.0, min(d["dur"] or 1e9, d["from"] + dx / max(1, w) * span))
            d["to"] = to
            diff = to - d["from"]
            self.bubble(self.bub_c, "%s%s  (%s)" % ("+" if diff >= 0 else "-", fmt_time(abs(diff)), fmt_time(to)), 0)
        else:
            v = max(1 if d["kind"] == "bright" else 0, min(100, int(d["from"] - dy / max(1, h * 0.6) * 100)))
            d["v"] = v
            self.bubble(self.bub_c, ("Brightness %d%%" if d["kind"] == "bright" else "Volume %d%%") % v, 0)
            now = time.monotonic()
            if v != d["sent"] and now - d["at"] > 0.12:
                d["sent"], d["at"] = v, now
                self._apply_level(d["kind"], v)

    def _d_end(self, g, dx, dy):
        d = self.drag
        if d:
            if d["kind"] == "seek" and "to" in d:
                self.seek_abs(d["to"])
            elif "v" in d and d["v"] != d["sent"]:
                self._apply_level(d["kind"], d["v"])
            self.bubble(self.bub_c, self.bub_c.get_label(), 500)
            GLib.timeout_add(50, self._drag_clear)
            self.poke()

    def _drag_clear(self):
        self.drag = None
        return False

    def _sys_volume(self):
        try:
            out = subprocess.run(["wpctl", "get-volume", "@DEFAULT_AUDIO_SINK@"], capture_output=True, text=True,
                                 timeout=1).stdout
            return int(round(float(out.split()[1]) * 100))
        except Exception:  # noqa: BLE001
            return 50

    def _apply_level(self, kind, v):
        if kind == "bright":
            api_post("/api/brightness", {"value": v})
        else:
            api_post("/api/controls/volume", {"value": v})

    def _z_begin(self, g, _seq):
        dbg("zoom begin")
        self.zooming = True
        self.zoom_scale = 1.0
        self.drag = None

    def _z_scale(self, g, scale):
        self.zoom_scale = scale

    def _z_end(self, g, _seq):
        dbg("zoom end", self.zoom_scale, self.fill)
        if self.zoom_scale > 1.15 and not self.fill:
            self.set_aspect("fill")
        elif self.zoom_scale < 0.87 and self.fill:
            self.set_aspect("fit")
        GLib.timeout_add(150, self._zoom_clear)

    def _zoom_clear(self):
        self.zooming = False
        return False

    def set_aspect(self, how):
        m = self.mpv
        m["keepaspect"] = how != "stretch"
        m["panscan"] = 1.0 if how == "fill" else 0.0
        m["video-aspect-override"] = {"16:9": "16:9", "4:3": "4:3", "21:9": "2.33"}.get(how, "no")
        self.fill = how == "fill"
        self.aspect = how
        self.bubble(self.bub_c, {"fit": "Fit", "fill": "Fill", "stretch": "Stretch"}.get(how, how), 900)

    # ---------------------------------------------------------------- keys and back
    def _key(self, _c, keyval, _code, state):
        name = Gdk.keyval_name(keyval) or ""
        if name == "Escape" or (name == "Left" and state & Gdk.ModifierType.ALT_MASK) or name == "Back":
            if self.get_visible_dialog():
                return False
            self.back()
            return True
        if name in ("space", "XF86AudioPlay", "XF86AudioPause"):
            self.play_pause()
            return True
        if name == "XF86AudioNext":
            self.next_()
            return True
        if name == "XF86AudioPrev":
            self.prev()
            return True
        if name == "Left":
            self.seek_rel(-10)
            return True
        if name == "Right":
            self.seek_rel(10)
            return True
        return False

    def back(self):
        page = self.stack.get_visible_child_name()
        if page == "video":
            self.remember(final=True)
            self.mpv.command("stop")
            self.cur, self.mode = None, None
            self.inhibit.set(False)
            self._sync()
            if self.from_lib:
                self.show_page("library")
                self.lib.refresh()
            else:
                self.close()
        elif page == "audio":
            self.show_page("library")
            self.lib.refresh()
        else:
            if self.status() == "Playing":
                subprocess.Popen([os.path.expanduser("~/phone/bin/hypr"), "home"])
            else:
                self.close()

    def _closing(self, *_):
        self.remember(final=True)
        self.inhibit.set(False)
        self.mpris.close()
        self.mpris = _NoMpris()               # nothing on the bus while closed or cached (no media card)
        if CACHE and not self.cached and self._cache_out():
            return True                       # the window stays, hidden; GTK does not close it
        if self.ctx:
            self.area.make_current()
            self.ctx.free()
            self.ctx = None
        if self._mpv is not None:
            self._mpv.terminate()
        return False

    # ---------------------------------------------------------------- sheets
    def sheet(self, title, rows, extra=None):
        """A bottom sheet (Adw.Dialog is one on a narrow window): rows = [(label, selected, fn)]."""
        dlg = Adw.Dialog(title=title)
        tv = Adw.ToolbarView()
        hb = Adw.HeaderBar()
        tv.add_top_bar(hb)
        lb = Gtk.ListBox(selection_mode=Gtk.SelectionMode.NONE)
        lb.add_css_class("boxed-list")
        lb.add_css_class("sheet-list")
        for label, sel, fn in rows:
            r = Adw.ActionRow(title=GLib.markup_escape_text(label), activatable=True)
            if sel:
                r.add_suffix(Gtk.Image(icon_name="object-select-symbolic"))
            r._fn = fn
            lb.append(r)
        lb.connect("row-activated", lambda _l, r: (dlg.close(), r._fn()))
        sw = Gtk.ScrolledWindow(hscrollbar_policy=Gtk.PolicyType.NEVER, propagate_natural_height=True,
                                max_content_height=560)
        sw.set_child(lb)
        tv.set_content(sw)
        dlg.set_child(tv)
        dlg.connect("closed", lambda *_: self.poke())
        dlg.present(self)
        if self.hide_src:
            GLib.source_remove(self.hide_src)
            self.hide_src = None
        return dlg

    def _tracks(self, kind):
        return [t for t in (self.mpv.track_list or []) if t.get("type") == kind]

    def _track_name(self, t, n):
        parts = [t.get("title") or "", t.get("lang") or ""]
        name = " · ".join(p for p in parts if p) or "Track %d" % n
        if t.get("external"):
            name += " (file)"
        return name

    def sheet_subs(self):
        subs = self._tracks("sub")
        on = any(t.get("selected") for t in subs)
        rows = [("Off", not on, lambda: self.mpv.__setattr__("sid", "no"))]
        for i, t in enumerate(subs, 1):
            rows.append((self._track_name(t, i), bool(t.get("selected")), lambda t=t: self.mpv.__setattr__("sid", t["id"])))
        rows.append(("Load a subtitle file…", False, self._load_sub))
        self.sheet("Subtitles", rows)

    def _load_sub(self):
        dlg = Gtk.FileDialog(title="Subtitle file")
        flt = Gtk.FileFilter(name="Subtitles")
        for p in ("*.srt", "*.ass", "*.ssa", "*.vtt", "*.sub"):
            flt.add_pattern(p)
        store = Gio.ListStore.new(Gtk.FileFilter)
        store.append(flt)
        dlg.set_filters(store)
        if self.cur and not is_url(self.cur):
            dlg.set_initial_folder(Gio.File.new_for_path(os.path.dirname(self.cur)))

        def done(d, res):
            try:
                f = d.open_finish(res)
            except GLib.Error:
                return
            if f and f.get_path():
                self.mpv.command("sub-add", f.get_path(), "select")
                self.bubble(self.bub_c, "Subtitles on", 900)
        dlg.open(self, None, done)

    def sheet_audio(self):
        auds = self._tracks("audio")
        rows = [(self._track_name(t, i), bool(t.get("selected")), lambda t=t: self.mpv.__setattr__("aid", t["id"]))
                for i, t in enumerate(auds, 1)]
        if not rows:
            rows = [("No audio track", True, lambda: None)]
        self.sheet("Audio track", rows)

    def sheet_speed(self):
        cur = self.rate()
        self.sheet("Speed", [("%gx" % s + ("  (normal)" if s == 1 else ""), abs(cur - s) < 0.01,
                              lambda s=s: (self.set_rate(s), self._sync())) for s in SPEEDS])

    def sheet_aspect(self):
        cur = getattr(self, "aspect", "fit")
        opts = [("fit", "Fit to screen"), ("fill", "Fill (crop)"), ("stretch", "Stretch"), ("16:9", "16:9"),
                ("4:3", "4:3"), ("21:9", "21:9")]
        self.sheet("Aspect and zoom", [(label, cur == k, lambda k=k: self.set_aspect(k)) for k, label in opts])

    def sheet_sleep(self):
        cur = getattr(self, "sleep_choice", 0)
        rows = []
        for mins, label in SLEEPS:
            rows.append((label, cur == mins, lambda mins=mins: self.set_sleep(mins)))
        self.sheet("Sleep timer", rows)

    def set_sleep(self, mins):
        if self.sleep_src:
            GLib.source_remove(self.sleep_src)
            self.sleep_src = None
        self.sleep_eot = mins == -1
        self.sleep_choice = mins
        if mins > 0:
            self.sleep_src = GLib.timeout_add_seconds(mins * 60, self._sleep_fire)
            self.bubble(self.bub_c, "Stops in %d min" % mins, 1200)

    def _sleep_fire(self):
        self.sleep_src = None
        self.sleep_choice = 0
        self.pause()
        return False

    def sheet_queue(self):
        rows = [(nice_name(p), i == self.qi, lambda i=i: self._jump(i)) for i, p in enumerate(self.queue)]
        self.sheet("Up next", rows)

    def _jump(self, i):
        self.qi = i
        self._load(self.queue[i])

    def sheet_more(self):
        rows = []
        if self.mode == "video":
            rows += [("Subtitles", False, self.sheet_subs), ("Audio track", False, self.sheet_audio),
                     ("Aspect and zoom", False, self.sheet_aspect)]
        rows += [("Speed (%gx)" % self.rate(), False, self.sheet_speed)]
        sc = getattr(self, "sleep_choice", 0)
        rows += [("Sleep timer" + ("" if not sc else " (on)"), False, self.sheet_sleep)]
        if self.mode == "audio":
            rows += [("Up next", False, self.sheet_queue)]
        self.sheet("More", [(l, s, (lambda f=f: GLib.timeout_add(250, lambda: (f(), False)[1]))) for l, s, f in rows])


class App(Adw.Application):
    def __init__(self):
        super().__init__(application_id=APP_ID, flags=Gio.ApplicationFlags.HANDLES_OPEN)
        self.win = None

    def do_startup(self):
        Adw.Application.do_startup(self)
        css = Gtk.CssProvider()
        css.load_from_string(CSS)
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css,
                                                  Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)

    def _window(self):
        if not self.win:
            self.win = PlayerWindow(self)
            self.win.connect("destroy", lambda *_: setattr(self, "win", None))
        return self.win

    def do_activate(self):
        self._window().present()

    def do_open(self, files, _n, _hint):
        w = self._window()
        paths = [f.get_path() or f.get_uri() for f in files]
        w.present()
        w.open_paths(paths)


if __name__ == "__main__":
    sys.exit(App().run(sys.argv))
