# motion.py: the app open and close motion, drawn natively on a layer above everything (phone-shell.py).
#
# Open: the tapped icon grows into the app's window (rounded rect from the icon's radius to square), the
# icon fades out while the app's last picture (an open app) or its colour (a new one) fades in. The app is
# switched in underneath at once; the layer goes when the app has drawn (first web colour report for a
# Chromium web app, which also hides Chromium's grey first frame).
# Close: the app's picture (taken when a finger lands on the home pill) shrinks from the window into its
# icon on the home screen, and the icon's picture shows only over the last part, then the layer is gone
# and the real icon is underneath.
#
# Why not in the home page (2026-10-19, applaunch): back from a hidden workspace, the page's WebKit frames
# reach the screen late and an older one is shown again a few frames later, so a page-drawn close was never
# clean. A layer is never suspended and draws on the GTK frame clock at the panel rate.
#
# Idle cost: the layer stays mapped at 1 x 1 px, transparent, with an empty input region and no tick
# callback; it grows to the screen only for a motion (prep at touch-down) and shrinks back after. Any motion
# ends by itself (timeouts), so a failed one can never leave anything on screen or block input.

import json
import math
import os
import re
import socket
import subprocess
import sys
import threading
import time

# Motion trace (issue #897): with $XDG_RUNTIME_DIR/phone-motion-trace present when a motion starts, motiond keeps a
# list of what happened (commands, frame clock ticks, snapshots, hypr eval calls; monotonic ms) and appends it to
# phone-motion-trace.log when the motion stops. Without the file nothing is kept (one os.path.exists per motion).
MTRACE_FLAG = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-motion-trace")
_mtrace = None


def mtrace(what):
    if _mtrace is not None and len(_mtrace) < 4000:
        _mtrace.append("%.1f %s" % (time.monotonic() * 1000.0, what))


def mtrace_start(kind):
    global _mtrace
    if _mtrace is None and os.path.exists(MTRACE_FLAG):
        _mtrace = []
        print("motiond: motion trace on", flush=True)
        GLib.timeout_add(3000, lambda: mtrace_dump("timer") and False)    # whatever way the motion ends
    mtrace("start " + str(kind))


def mtrace_dump(why):
    global _mtrace
    if _mtrace is None:
        return
    mtrace("stop " + why)
    lines, _mtrace = _mtrace, None
    try:
        with open(MTRACE_FLAG + ".log", "a") as f:
            f.write("\n".join(lines) + "\n--\n")
    except OSError:
        pass
import urllib.request


def api_header_args():
    # curl arguments for phone-server's per-boot token (docs/API.md "Token"): the header file, so the token is not in
    # the command line. Nothing when the file is missing (the server answers as before in its log mode).
    f = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-header")
    return ["-H", "@" + f] if os.access(f, os.R_OK) else []


def post_api_bg(path, body=None, origin=False, timeout=3):
    # A POST to phone-server on a thread (#145: a curl forked from the UI thread inside a gesture). The token from
    # the same header file curl read (docs/API.md "Token").
    def go():
        try:
            req = urllib.request.Request("http://127.0.0.1:7777" + path, data=json.dumps({} if body is None else body).encode(), method="POST")
            req.add_header("Content-Type", "application/json")
            if origin:
                req.add_header("Origin", "http://127.0.0.1:7777")
            try:
                f = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-header")
                with open(f) as h:
                    name, _, val = h.read().strip().partition(":")
                    if val:
                        req.add_header(name.strip(), val.strip())
            except OSError:
                pass
            urllib.request.urlopen(req, timeout=timeout).read()
        except Exception as e:
            print("motion: post %s: %s" % (path, e), flush=True)
    threading.Thread(target=go, daemon=True).start()


import gi
gi.require_version("Gsk", "4.0")
from gi.repository import Gdk, GdkPixbuf, GLib, Graphene, Gsk, Gtk  # noqa: E402


def spring_table(k, c, dt=1 / 480.0, limit=1.6):
    """Positions of a unit mass spring from 0 to 1 (v0 = 0), sampled every dt, until settled."""
    x, v, t, pts, settled = 0.0, 0.0, 0.0, [], 0
    while t < limit:
        pts.append(x)
        v += (-k * (x - 1) - c * v) * dt
        x += v * dt
        t += dt
        if abs(x - 1) < 0.001 and abs(v) < 0.02:
            settled += 1
            if settled > 8:
                break
        else:
            settled = 0
    pts.append(1.0)
    return pts, dt


class Spring:
    def __init__(self, k, c):
        self.pts, self.dt = spring_table(k, c)
        self.duration = (len(self.pts) - 1) * self.dt

    def at(self, t):
        if t <= 0:
            return 0.0
        i = t / self.dt
        n = int(i)
        if n >= len(self.pts) - 1:
            return 1.0
        f = i - n
        return self.pts[n] * (1 - f) + self.pts[n + 1] * f


# iOS-like: open about 0.5 s with no overshoot (critically damped), close a little softer with a slight
# settle into the icon.
OPEN = Spring(190.0, 27.6)        # zeta 1.0
CLOSE = Spring(210.0, 24.6)       # zeta 0.85
# The quick switch's slide (MotionLayer.slide_*): a critically damped spring (period 0.3 s, settled in about 0.4) that starts at the
# finger's speed, the gap between two apps, their corner radius in motion (logical px), and how long a held slide
# with no move stays before the layer gives up (a lost lift).
SLIDE_W = 2.0 * math.pi / 0.30
SLIDE_W2 = SLIDE_W * SLIDE_W
SLIDE_GAP = 12.0
SLIDE_R = 22.0
SLIDE_HOLD_S = 8.0
# Recents armed in a tracked swipe up (a pause, phone-shell.py open_switcher): the app before this one comes in on the
# left of the held card where the page's switcher puts it (app.js swRender: older apps on the left, 1.12 card widths
# apart, a side card at 0.93), as iOS and Android show the next card at that moment. PEEK_TAU: its ease, seconds.
PEEK_PITCH = 1.12
PEEK_SCALE = 0.93
PEEK_TAU = 0.07
PEEK_SHOW = 0.04     # while held: the next card's right edge this far (of the width) under the card's left edge


# Settings > Appearance > Reduce motion (appearance.reduceMotion): the layer cross-fades in place instead of growing
# and shrinking (iOS does the same), RM_IN to show, RM_OUT for a close. Read again only when settings.json changed.
SETTINGS = os.path.expanduser("~/.local/share/phone/settings.json")
RM_IN, RM_OUT = 0.10, 0.20
# The open's fade-out starts on a calm frame clock (MotionLayer.calm), FADE_CALM_MAX seconds after the ready at most.
FADE_CALM_MAX = 0.20
_rm = {"mt": None, "on": False}


def reduce_motion():
    try:
        mt = os.stat(SETTINGS).st_mtime_ns
    except OSError:
        return False
    if mt != _rm["mt"]:
        try:
            with open(SETTINGS) as f:
                _rm["on"] = ((json.load(f).get("appearance") or {}).get("reduceMotion")) is True
        except (OSError, ValueError, AttributeError):
            _rm["on"] = False
        _rm["mt"] = mt
    return _rm["on"]


BOOST_HINT = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-boost-hint")


def boost_hint(secs):
    """phone-boostd (root) gives the shell its touch boost (uclamp on its cgroup, CPU floors) for the first frames of a
    motion, also one that started without a finger (issue #580): one small write in place per motion from rest."""
    try:
        with open(BOOST_HINT, "w") as f:
            f.write("%.2f" % secs)
    except OSError:
        pass


def clamp(x, a=0.0, b=1.0):
    return a if x < a else b if x > b else x


def lerp(a, b, p):
    return a + (b - a) * p


def ease(p):
    return p * p * (3 - 2 * p)


def rgba(hexcol, alpha=1.0):
    c = Gdk.RGBA()
    if not (hexcol and c.parse(hexcol)):
        c.parse("#000000")
    c.alpha = alpha
    return c


class MotionView(Gtk.Widget):
    __gtype_name__ = "PhoneMotionView"

    def __init__(self, owner):
        super().__init__()
        self.owner = owner

    def do_snapshot(self, snap):
        f = self.owner.frame_state()
        mtrace("snap %s" % ("-" if not f else "f"))
        if not f:
            return
        for t in self.owner.take_warm():       # uploaded now, drawn 1 px at almost no alpha (see MotionLayer.warm)
            snap.push_opacity(0.004)
            snap.append_texture(t, Graphene.Rect().init(0, 0, 1, 1))
            snap.pop()
        band = f.get("band")
        if band:                                # a quick switch: black behind the apps, across the window's rows
            snap.append_color(rgba("#000000", 1.0), Graphene.Rect().init(0, band[0], self.get_width(), band[1]))
        for item in f.get("extra") or ():     # its neighbours, beside the app (tex, rect5, colour[, alpha])
            tex, (ex, ey, ew, eh, er), col = item[:3]
            ea = item[3] if len(item) > 3 else 1.0
            if ew <= 0 or eh <= 0 or ex >= self.get_width() or ex + ew <= 0 or ea <= 0.002:
                continue
            if ea < 0.999:
                snap.push_opacity(ea)
            er_ = Gsk.RoundedRect()
            er_.init_from_rect(Graphene.Rect().init(ex, ey, ew, eh), max(0.0, er))
            snap.push_rounded_clip(er_)
            if tex is not None:
                snap.append_texture(tex, Graphene.Rect().init(ex, ey, ew, eh))
            else:                               # its picture is still being read
                snap.append_color(rgba(col, 1.0), Graphene.Rect().init(ex, ey, ew, eh))
            snap.pop()
            if ea < 0.999:
                snap.pop()
        x, y, w, h, r = f["rect"]
        if w <= 0 or h <= 0:
            return
        rect = Graphene.Rect().init(x, y, w, h)
        rr = Gsk.RoundedRect()
        rr.init_from_rect(rect, max(0.0, r))
        if f.get("dim", 0) > 0.002:            # home behind a card held by the finger, dimmed a little
            snap.append_color(rgba("#000000", f["dim"]), Graphene.Rect().init(0, 0, self.get_width(), self.get_height()))
        alpha = max(0.0, f.get("alpha", 1.0))
        tex, icon = f.get("pic"), f.get("icon")
        bg_a = f.get("bg_a", 0)
        pic_a = f.get("pic_a", 0) if tex is not None else 0.0
        icon_a = f.get("icon_a", 0) if icon is not None else 0.0
        # A fading layer whose content is one thing on top (the picture over its colour, or the colour alone) draws
        # each part at its own opacity: an opacity over the whole group is an offscreen pass of the full screen per
        # frame, and the open's fade-out ran at 30 to 40 fps with it (2026-10-22, gaps of 25 to 34 ms).
        group = alpha < 0.999
        if group and icon_a <= 0.001 and (pic_a >= 0.999 or pic_a <= 0.001 or bg_a <= 0.001):
            group = False
            if pic_a >= 0.999:
                bg_a = 0.0                   # under an opaque picture
        elif group and pic_a <= 0.001:
            group = False                    # the icon on its colour (a cold open's fade, #88): each at its own opacity
        k = 1.0 if group else alpha
        if group:
            snap.push_opacity(alpha)
        if f.get("below_a", 0) > 0.002:        # open: the app's colour also under the nav bar and the status bar
            yb = y + h
            W = self.get_width()
            fill = rgba(f.get("bg"), f["below_a"] * k)
            snap.append_color(fill, Graphene.Rect().init(0, yb, W, max(0.0, self.get_height() - yb)))
            if y > 0.5:
                snap.append_color(fill, Graphene.Rect().init(0, 0, W, y))
            # and beside the card: the edge farthest from the icon trails the spring's tail (20 px at 600 ms, 1 to 2 px
            # until 950 ms), and the wallpaper showed there as a bright strip, on the right for icons left of centre (#88)
            if x > 0.5:
                snap.append_color(fill, Graphene.Rect().init(0, y, x, h))
            if x + w < W - 0.5:
                snap.append_color(fill, Graphene.Rect().init(x + w, y, W - x - w, h))
        snap.push_rounded_clip(rr)
        if bg_a > 0.001:
            snap.append_color(rgba(f.get("bg"), bg_a * k), rect)
        if pic_a > 0.001:
            snap.push_opacity(min(1.0, pic_a * k))
            snap.append_texture(tex, rect)
            snap.pop()
        if icon_a > 0.001:
            s = f["icon_size"]
            ix, iy = icon_place(x, y, w, h, self.get_width(), self.get_height(), f.get("below_a", 0.0), s,
                                ICON_OFF.get(icon, (0.0, 0.0)))
            ir = Graphene.Rect().init(ix, iy, s, s)
            # rounded like the home grid's icon (its corner radius scaled to this size), so the morph from and back
            # into the icon has the same shape; it was drawn square (owner, 2026-11-07)
            ic_r = max(0.0, f.get("icon_r", 0.0))
            if ic_r > 0.01:
                irr = Gsk.RoundedRect()
                irr.init_from_rect(ir, min(ic_r, s / 2))
                snap.push_rounded_clip(irr)
            snap.push_opacity(min(1.0, icon_a * k))
            snap.append_texture(icon, ir)
            snap.pop()
            if ic_r > 0.01:
                snap.pop()
        snap.pop()
        if group:
            snap.pop()


# The splash icon's place (#88, owner 2026-11-07: "the icons need to be centered"). The icon was centred on the card's
# rect, which at the hold is the app window (status bar and nav bar left out) while the app's colour already filled
# the whole screen (below_a), so it sat (status - nav) / 2 low: 15 px on the panel. Now its centre follows the part
# that is visibly the card: the rect at below_a 0, the whole screen at 1, in between with the fill. ICON_OFF holds each
# icon's visible-shape offset from its bitmap's centre (fraction of its size; 0 for today's full-bleed plates).
ICON_OFF = {}


def icon_place(x, y, w, h, W, H, a, s, off=(0.0, 0.0)):
    """(left, top) of an s x s icon centred on the visible card: rect (x, y, w, h) grown towards the screen (W x H)
    by the fill fraction a, minus the icon's own visible offset."""
    a = clamp(a)
    cx = (x * (1.0 - a) + (x + w + (W - x - w) * a)) / 2
    cy = (y * (1.0 - a) + (y + h + (H - y - h) * a)) / 2
    return cx - s / 2 - off[0] * s, cy - s / 2 - off[1] * s


def visible_offset(pb, thr=128):
    """Offset of a pixbuf's opaque box (alpha above thr) from its centre, as fractions of its size. (0, 0) when it
    has no alpha or the box is centred within half a percent."""
    try:
        if not pb.get_has_alpha() or pb.get_n_channels() != 4:
            return (0.0, 0.0)
        w, h, rs = pb.get_width(), pb.get_height(), pb.get_rowstride()
        px = pb.get_pixels()
        tbl = bytes(1 if v > thr else 0 for v in range(256))
        top = bot = None
        left, right = w, -1
        for yy in range(h):
            row = px[yy * rs + 3:yy * rs + 4 * w:4].translate(tbl)
            i = row.find(1)
            if i < 0:
                continue
            j = row.rfind(1)
            top = yy if top is None else top
            bot = yy
            left, right = min(left, i), max(right, j)
        if top is None:
            return (0.0, 0.0)
        dx = ((left + right + 1) / 2 - w / 2) / w
        dy = ((top + bot + 1) / 2 - h / 2) / h
        return (dx if abs(dx) > 0.005 else 0.0, dy if abs(dy) > 0.005 else 0.0)
    except Exception:
        return (0.0, 0.0)


class MotionLayer:
    def __init__(self, shell, LayerShell, cairo, log, prep_rect=None):
        self.shell, self.LS, self.cairo, self.log = shell, LayerShell, cairo, log
        self.state = None            # current motion: dict
        self.tick_id = 0
        self.full = False
        self.idle_id = 0
        self.icons = {}              # url -> Gdk.Texture
        self.to_warm = []            # textures to upload with the next frame of a running motion
        self.win = Gtk.Window(title="phone-motion")
        self.win.add_css_class("motion")
        css = Gtk.CssProvider()
        # Not fully transparent: a window with nothing to draw never attaches a buffer, and Hyprland answers
        # each bare commit with a new configure, for ever (the zone keeper's idle loop, idledraw 2026-10-19).
        css.load_from_data(b"window.motion { background: rgba(0, 0, 0, 0.004); }")
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_USER + 10)
        LS = LayerShell
        LS.init_for_window(self.win)
        LS.set_layer(self.win, LS.Layer.OVERLAY)
        LS.set_namespace(self.win, "phone-motion")
        LS.set_exclusive_zone(self.win, -1)
        LS.set_keyboard_mode(self.win, LS.KeyboardMode.NONE)
        self.view = MotionView(self)
        self.view.set_hexpand(True)
        self.view.set_vexpand(True)
        self.win.set_child(self.view)
        self.full = True
        self.set_full(False)            # unmapped until the first motion
        GLib.idle_add(self.no_input)

    # ---- surface size: 1 x 1 at rest, the whole screen during a motion ----
    def no_input(self):
        surface = self.win.get_surface()
        if surface is None or self.cairo is None:
            if self.win.get_visible() and self.cairo is not None:
                GLib.timeout_add(50, self.no_input)
            return False
        try:
            surface.set_input_region(self.cairo.Region())
        except Exception as e:
            self.log("motion input region:", e)
        return False

    def set_full(self, on):
        """Mapped at the full screen size for a motion, unmapped at rest. (Shrinking the surface to 1 x 1 instead
        put an older frame of the layer back on screen for 1 to 2 frames about 0.3 s after a close, applaunch
        2026-10-20; an unmapped layer has no buffer to show and costs nothing.)"""
        if on == self.full and self.win.get_visible() == on:
            return
        self.full = on
        if not on:
            if getattr(self, "kick_id", 0):      # an unmapped widget gets no ticks: drop the kick, or it never ends
                self.view.remove_tick_callback(self.kick_id)
                self.kick_id = 0
            self.win.set_visible(False)
            return
        LS = self.LS
        for e in (LS.Edge.TOP, LS.Edge.LEFT, LS.Edge.RIGHT, LS.Edge.BOTTOM):
            LS.set_anchor(self.win, e, True)
        self.view.set_size_request(-1, -1)
        self.win.set_visible(True)
        GLib.idle_add(self.no_input)

    def prep(self, kick=False):
        """A finger landed on an icon or on the home pill: be full screen (still empty) before the motion. kick: a
        screencopy starts with it (the pill's capture, an app inside the page closing): keep Hyprland rendering."""
        self.set_full(True)
        self.arm_idle(1500)
        if kick:
            self.kick(0.35)

    def kick(self, secs):
        """Keep Hyprland rendering for a moment: the screencopy the shell starts at the same touch-down (the app's
        picture for a close, the icon for an open) came 95 to 140 ms later on a still screen (grim 8x8; 21 to 31 ms
        while anything drew; one frame rendered before grim had asked did not help, 2026-11-01, port/tmp/shell/grimdmg.py,
        grimkick.py). Traced later (sctrace.sh): Hyprland makes its monitor-sized mirror buffer again for every capture,
        10.4 MB of page faults on its main thread, slow on an idle A510 (issue #843; Hyprland patch 0003, package 0.56.2-7,
        keeps the buffer, and this kick can go once it runs and is measured). So until the motion starts, or secs
        at most, one pixel in the corner changes between 0.2% and 0.4% black each frame (invisible; a real change, so
        GTK commits damage). Runs only during a touch."""
        if not getattr(self, "full", False):
            return                              # unmapped: no frames to give (prep maps the layer first)
        self.kick_until = time.monotonic() + secs
        if not getattr(self, "kick_id", 0):
            self.kick_n = 0
            self.kick_id = self.view.add_tick_callback(self.on_kick)
        self.view.queue_draw()

    def on_kick(self, _w, _clock):
        f = getattr(self, "frame", None)
        if self.state is not None or time.monotonic() > self.kick_until:
            self.kick_id = 0
            if self.state is None and f is not None and f.get("kick"):
                self.frame = None
                self.view.queue_draw()
            return False
        if f is None or f.get("kick"):
            self.kick_n += 1
            self.frame = {"kick": True, "rect": (0.0, 0.0, 1.0, 1.0, 0.0), "pic": None, "pic_a": 0.0, "bg": "#000000",
                          "bg_a": 0.002 if self.kick_n % 2 else 0.004, "icon": None, "icon_a": 0.0, "icon_size": 0}
            self.view.queue_draw()
        return True

    def arm_idle(self, ms):
        if self.idle_id:
            GLib.source_remove(self.idle_id)
        self.idle_id = GLib.timeout_add(ms, self.on_idle)

    def on_idle(self):
        self.idle_id = 0
        if self.state is None:
            self.set_full(False)
        return False

    # ---- textures ----
    def icon_texture(self, url, then=None):
        """Texture for an icon URL (the home page's <img> src), loaded off the main thread once."""
        if not url:
            return None
        if url in self.icons:
            return self.icons[url]
        self.icons[url] = None

        def load():
            try:
                full = url if url.startswith("http") else "http://127.0.0.1:7777" + url
                data = urllib.request.urlopen(full, timeout=2).read()
                off = (0.0, 0.0)
                try:                        # its visible box, measured here, off the main thread
                    ld = GdkPixbuf.PixbufLoader()
                    ld.write(data)
                    ld.close()
                    off = visible_offset(ld.get_pixbuf())
                except Exception:
                    pass
                GLib.idle_add(self.icon_loaded, url, GLib.Bytes.new(data), then, off)
            except Exception as e:
                GLib.idle_add(self.log, "motion icon:", url, e)
        threading.Thread(target=load, daemon=True).start()
        return None

    def icon_loaded(self, url, data, then, off=(0.0, 0.0)):
        try:
            self.icons[url] = Gdk.Texture.new_from_bytes(data)
            if off != (0.0, 0.0):
                ICON_OFF[self.icons[url]] = off
        except Exception as e:
            self.log("motion icon decode:", e)
        if len(self.icons) > 64:
            for k in list(self.icons)[:16]:
                ICON_OFF.pop(self.icons.pop(k, None), None)
        if then:
            then()
        return False

    def picture(self, path):
        try:
            if path and os.path.exists(path):
                return Gdk.Texture.new_for_pixbuf(GdkPixbuf.Pixbuf.new_from_file(path))
        except Exception as e:
            self.log("motion picture:", e)
        return None

    # ---- the motions ----
    def open(self, spec, target):
        """spec (from the page): rect l t w h, r (icon corner radius), icon (url), color, cls.
        target: (x, y, w, h) of the app's window; pic: texture of its last picture or None."""
        icon_rect = spec["rect"]
        self.set_full(True)
        if self.idle_id:
            GLib.source_remove(self.idle_id)
            self.idle_id = 0
        if self.state is not None:
            self.report(self.state, "replaced")
        # A close that had not drawn its second frame yet still held its first-frame callback (the switch home):
        # an open that took over within those frames switched home in the middle of its grow.
        self.on_first_frame = None
        if spec.get("pic") is not None:
            self.to_warm.append(spec["pic"])   # with the first frame, not at 15% of the grow
        st = {
            "kind": "open", "t0": None, "icon_rect": icon_rect, "r0": float(spec.get("r") or 14),
            "target": target, "bg": spec.get("color") or "#101012", "pic": spec.get("pic"),
            "icon": spec.get("icon_tex"), "icon_url": None,
            "ready_at": None, "out_t0": None, "card": bool(spec.get("card")), "cls": spec.get("cls") or "", "deadline": time.monotonic() + float(spec.get("wait") or 6.5),
            "cmd_t": time.monotonic(), "rm": reduce_motion(),
        }
        self.state = st
        self.start_tick()

    def take_warm(self):
        t, self.to_warm = self.to_warm, []
        return t

    def warm(self, tex):
        """Upload a texture to the GPU before it is needed: one frame draws it 1 px wide at almost no alpha (its
        first real use stalled the first frame of a motion by 30-40 ms with a full-screen picture). During a motion
        it rides along with the motion's next frame (2026-10-22: a picture read during the open was first drawn
        at 15% of the grow, a 25 to 58 ms gap in the middle of the motion; at the first frame the layer still
        looks like the home screen, so the wait does not show)."""
        if self.state is not None:
            if tex is not None and tex not in self.to_warm:
                self.to_warm.append(tex)
            return
        self.set_full(True)
        self.frame = {"rect": (0.0, 0.0, 1.0, 1.0, 0.0), "pic": tex, "pic_a": 0.004, "bg_a": 0.0, "icon": None,
                      "icon_a": 0.0, "icon_size": 0}
        self.view.queue_draw()

        def clear():
            if self.state is None:
                self.frame = None
                self.view.queue_draw()
            return False
        GLib.timeout_add(60, clear)
        if not self.idle_id:
            self.arm_idle(400)

    def track_begin(self, pic, rect):
        """The finger holds the app: its picture at the window rect, moved by track_to."""
        self.set_full(True)
        if self.idle_id:
            GLib.source_remove(self.idle_id)
            self.idle_id = 0
        self.on_first_frame = None
        x, y, w, h = rect
        if self.state is not None:
            self.report(self.state, "replaced")
        self.state = {"kind": "track", "t0": None, "pic": pic, "cur": (x, y, w, h, 0.0), "win": rect, "dim": 0.0,
                      "deadline": time.monotonic() + 30.0, "back": None, "cmd_t": time.monotonic()}
        self.start_tick()

    def track_to(self, rect5, dim):
        st = self.state
        if st is not None and st["kind"] == "track" and st.get("back") is None and st.get("settle") is None:
            st["tgt"], st["dim_tgt"] = tuple(rect5), dim
            self.view.queue_draw()

    def track_peek(self, on):
        """Recents armed (on) or not any more: the app before this one eases in on the left of the held card, or out
        again (PEEK_*). Its picture comes with track_peek_attach; a plain card until then. Returns the state."""
        st = self.state
        if st is None or st["kind"] != "track":
            return None
        pk = st.get("peek")
        if pk is None:
            if not on:
                return st
            pk = st["peek"] = {"tex": None, "p": 0.0}
        pk["on"] = bool(on)
        self.view.queue_draw()
        return st

    def track_peek_attach(self, st, tex):
        if self.state is st and st.get("peek") is not None and tex is not None:
            st["peek"]["tex"] = tex
            self.view.queue_draw()

    def track_back(self, then):
        """Back into the app: the card grows to the window, then(): the app is switched in under it."""
        st = self.state
        if st is None or st["kind"] != "track":
            then()
            return
        st["back"] = {"t0": None, "from": st["cur"], "to": st["win"], "dim": st.get("dim", 0.0), "then": then}

    def track_home(self, icon_spec):
        """Home: the held card shrinks into the icon (the close motion from where the finger left it)."""
        st = self.state
        if st is None or st["kind"] != "track":
            return False
        x, y, w, h, r = st["cur"]
        self.close(st["pic"], (x, y, w, h), icon_spec, r0=r)
        self.state["dim0"] = st.get("dim", 0.0)
        return True

    def track_settle(self, rect5, on_settled=None):
        st = self.state
        if st is None or st["kind"] != "track":
            return False
        self.on_settled = on_settled
        st["settle"] = {"t0": None, "from": st["cur"], "to": tuple(rect5), "dim": st.get("dim", 0.0)}
        st.pop("fade_at", None)
        st["deadline"] = time.monotonic() + 2.0
        return True

    def track_fade(self, after_s=0.35):
        """The page's switcher takes the card: the layer goes after it has drawn (late frames on unhide)."""
        st = self.state
        if st is None or st["kind"] != "track":
            return
        st["fade_at"] = time.monotonic() + after_s
        st["deadline"] = st["fade_at"] + 0.16

    # ---- the pill's sideways drag (quick switch, board task #25): the app and its neighbours under the finger ----
    def slide_begin(self, pic, rect, left, right, catch=False):
        """The app's picture at its window rect moves sideways with the finger (slide_to); left / right: the app a
        swipe that way brings in, {"rect": (x, y, w, h), "tex": texture or None until read} or None (none there).
        catch: the finger landed while the last slide was still settling (or held there, slide_hold) and pic is the
        app that slide brought in: this one starts where that app is on screen (base), not at its rest place, so a
        quick run of flicks along the pill carries on as one motion (iOS) instead of jumping back each time."""
        old = self.state
        base = 0.0
        if catch and old is not None and old["kind"] == "slide" and old["end"] is not None:
            base = old["x"] - old["end"]
        self.set_full(True)
        if self.idle_id:
            GLib.source_remove(self.idle_id)
            self.idle_id = 0
        self.on_first_frame = None
        if old is not None:
            self.report(old, "replaced")
        mtrace("slide begin base %.0f left %s right %s" % (
            base, "-" if left is None else ("tex" if left.get("tex") is not None else "plain"),
            "-" if right is None else ("tex" if right.get("tex") is not None else "plain")))
        self.state = {"kind": "slide", "t0": None, "pic": pic, "win": tuple(rect), "left": left, "right": right,
                      "x": base, "tgt": base, "base": base, "v": 0.0, "end": None,
                      "deadline": time.monotonic() + SLIDE_HOLD_S, "cmd_t": time.monotonic()}
        self.start_tick()
        return self.state

    def slide_attach(self, st, side, tex):
        """A neighbour's picture is read: it replaces the plain card from the next frame."""
        if self.state is st and st.get(side) is not None and tex is not None:
            mtrace("slide attach %s" % side)
            st[side]["tex"] = tex
            self.view.queue_draw()

    def slide_hold(self, on):
        """A finger is down on the pill while a slide settles: the settle stops where it is (iOS: a touch catches the
        motion), and goes on from there when the touch turns out not to be a quick switch (off)."""
        st = self.state
        if st is None or st["kind"] != "slide" or st["end"] is None:
            return False
        st["held"] = bool(on)
        st["v"] = 0.0
        st["deadline"] = time.monotonic() + (SLIDE_HOLD_S if on else 1.5)
        self.view.queue_draw()
        return True

    def slide_to(self, x):
        st = self.state
        if st is not None and st["kind"] == "slide" and st["end"] is None:
            st["tgt"] = st.get("base", 0.0) + float(x)
            st["deadline"] = time.monotonic() + SLIDE_HOLD_S
            self.view.queue_draw()

    def slide_end(self, step, v):
        """The finger lifted. step 1: the left app comes in, -1: the right one, 0: back to where it was. v: the
        finger's speed (px/s, + to the right), which the spring starts with."""
        st = self.state
        if st is None or st["kind"] != "slide" or st["end"] is not None:
            return False
        x0, y0, w0, h0 = st["win"]
        to = 0.0
        if step > 0 and st["left"] is not None:
            lx, _ly, lw, _lh = st["left"]["rect"]
            to = (lx + lw + SLIDE_GAP) - x0
        elif step < 0 and st["right"] is not None:
            rx = st["right"]["rect"][0]
            to = rx - (x0 + w0 + SLIDE_GAP)
        st["end"] = to
        st["v"] = max(-6000.0, min(6000.0, float(v)))
        st["deadline"] = time.monotonic() + 1.5
        return True

    def slide_frame(self, st, dt, now):
        """slide's on_tick: the frame, or None when it has settled (the layer goes)."""
        if st["end"] is None:
            # eases to the finger in 25 ms, as track does: no jump when the picture came after the finger moved
            k = 1.0 - math.exp(-dt / 0.025) if dt > 0 else 1.0
            nx = st["x"] + (st["tgt"] - st["x"]) * k
            st["v"] = (nx - st["x"]) / dt if dt > 0 else 0.0
            st["x"] = nx
        elif st.get("held"):
            st["v"] = 0.0                        # a finger is down on the pill (slide_hold): stays where it is
        else:
            # critically damped spring from the finger's speed, in 1 ms steps
            to, x, v = st["end"], st["x"], st["v"]
            n = max(1, int(dt * 1000))
            h = dt / n if dt > 0 else 0.0
            for _ in range(n):
                v += (-SLIDE_W2 * (x - to) - 2.0 * SLIDE_W * v) * h
                x += v * h
            st["x"], st["v"] = x, v
            if abs(x - to) < 0.5 and abs(v) < 40.0:
                return None
        x = st["x"]
        x0, y0, w0, h0 = st["win"]
        # corners round in as the app leaves its place and square off as one lands (iOS)
        rest = abs(x) if st["end"] is None else min(abs(x), abs(x - st["end"]))
        r = SLIDE_R * clamp(rest / 60.0)
        extra = []
        if st["left"] is not None and x > 0.5:
            lx, ly, lw, lh = st["left"]["rect"]
            extra.append((st["left"]["tex"], (x0 + x - SLIDE_GAP - lw, ly, lw, lh, r), "#1c1c1e"))
        if st["right"] is not None and x < -0.5:
            rx, ry, rw, rh = st["right"]["rect"]
            extra.append((st["right"]["tex"], (x0 + w0 + x + SLIDE_GAP, ry, rw, rh, r), "#1c1c1e"))
        if any(e[0] is None for e in extra):
            mtrace("slide plain card")
        ys = [y0] + [e[1][1] for e in extra]
        ye = [y0 + h0] + [e[1][1] + e[1][3] for e in extra]
        return {"rect": (x0 + x, y0, w0, h0, r), "pic": st["pic"], "pic_a": 1.0, "bg": "#000000", "bg_a": 0.0,
                "icon": None, "icon_a": 0.0, "icon_size": 0, "band": (min(ys), max(ye) - min(ys)), "extra": extra}

    def release(self):
        """Home is in front now: the held close starts moving."""
        if self.state is not None and self.state.get("hold"):
            self.state["hold"] = None

    def cancel_open(self, hold=False):
        """A home swipe during the open (issue #564, iOS): the grow plays backwards from where it is now into the
        icon, then the layer goes and the real icon is under it. hold: home is being switched in under the layer, so
        the reverse waits for it (release(), 0.25 s at most) as a close does. A fade-out that had begun comes back."""
        st = self.state
        if st is None or st["kind"] != "open" or st.get("rev") is not None:
            return False
        st["rev"] = {"t0": None, "p0": st.get("p", 0.0), "a0": st.get("alpha", 1.0)}
        st["ready_at"] = st["out_t0"] = None
        st["hold"] = (time.monotonic() + 0.25) if hold else None
        st["deadline"] = time.monotonic() + 2.0
        return True

    def app_ready(self, delay_ms=0):
        """The app has drawn under the layer: fade the layer out (after delay_ms)."""
        st = self.state
        if st is None or st["kind"] != "open" or st["ready_at"] is not None or st.get("rev") is not None:
            return
        st["ready_at"] = time.monotonic() + delay_ms / 1000.0
        st["ready_m"] = time.monotonic()

    def close(self, pic, from_rect, icon_spec, r0=0.0, hold=False):
        """pic: texture of the app (its window as it was), from_rect: window rect, icon_spec: page's icon
        dict {rect, r, icon} on the home screen now, or None (then it shrinks to the middle and fades)."""
        self.set_full(True)
        if self.idle_id:
            GLib.source_remove(self.idle_id)
            self.idle_id = 0
        W, H = self.screen()
        if icon_spec:
            to = icon_spec["rect"]
            r1 = float(icon_spec.get("r") or 14)
            icon = None          # the real icon is under the layer: the picture fades onto it (no restyled copy)
        else:
            s = W * 0.3
            to, r1, icon = (W / 2 - s / 2, H * 0.42 - s / 2, s, s), 24.0, None
        self.on_first_frame = None
        if self.state is not None:
            self.report(self.state, "replaced")
        self.state = {"kind": "close", "t0": None, "hold": (time.monotonic() + 0.25) if hold else None, "from": from_rect, "to": to, "r0": float(r0 or 0), "r1": r1, "pic": pic,
                      "icon": icon, "fade_only": icon_spec is None, "deadline": time.monotonic() + 2.0,
                      "cmd_t": time.monotonic(), "rm": reduce_motion()}
        self.start_tick()

    def screen(self):
        w, h = self.win.get_width(), self.win.get_height()
        if w < 10 or h < 10:
            mon = Gdk.Display.get_default().get_monitors().get_item(0)
            g = mon.get_geometry() if mon else None
            w, h = (g.width, g.height) if g else (360, 804)
        return float(w), float(h)

    def start_tick(self):
        mtrace_start((self.state or {}).get("kind", "?"))
        if not self.tick_id:
            boost_hint(0.6)
            self.tick_id = self.view.add_tick_callback(self.on_tick)
        self.view.queue_draw()

    def report(self, st, why):
        """One journal line per motion (motionprobe.sh in port/tools/perf reads them): frames drawn at the full size,
        their span, the wait from the command to the first of them, the frame clock's longest and p95 gap, gaps over
        12 and 20 ms (a missed 120 Hz frame, two), and for an open when the app was ready."""
        ft = st.get("ft") or []
        if not st.get("cmd_t"):
            return
        gaps = [(b - a) * 1000.0 for a, b in zip(ft, ft[1:])]
        g = sorted(gaps)
        # where the long gaps were: ms after the first frame, and the gap
        at = " ".join("%.0f:%.0f" % ((ft[i] - ft[0]) * 1000.0, x) for i, x in enumerate(gaps) if x > 12.0)
        p95 = g[min(len(g) - 1, int(len(g) * 0.95))] if g else 0.0
        wait = (st["ft_m"] - st["cmd_t"]) * 1000.0 if st.get("ft_m") else -1.0
        ready = (st["ready_m"] - st["cmd_t"]) * 1000.0 if st.get("ready_m") else -1.0
        self.log("motion stats: %s frames %d ms %.0f wait %.0f max %.1f p95 %.1f >12ms %d >20ms %d ready %.0f end %s%s" % (
            st.get("kind"), len(ft), (ft[-1] - ft[0]) * 1000.0 if len(ft) > 1 else 0.0, wait, g[-1] if g else 0.0, p95,
            sum(1 for x in g if x > 12.0), sum(1 for x in g if x > 20.0), ready, why, (" gaps " + at[:160]) if at else ""))

    def stop(self, why="end"):
        mtrace_dump(why)
        if self.tick_id:
            self.view.remove_tick_callback(self.tick_id)
            self.tick_id = 0
        if self.state is not None:
            self.report(self.state, why)
        self.state = None
        self.frame = None
        self.to_warm = []
        self.view.queue_draw()
        self.arm_idle(40)                # unmapped right after (an empty mapped layer gave GTK a frame to get wrong)
        cb = getattr(self, "on_stop", None)
        if cb:
            cb()

    @staticmethod
    def calm(st, n=3):
        """The last n frame gaps are back to the motion's own cadence (each under 1.5 times the median gap of its
        frames so far): 8.3 ms at 120 Hz, 16.7 at 60 Hz when the panel has dropped its rate."""
        ft = st.get("ft") or ()
        if len(ft) < n + 4:
            return False
        gaps = sorted(b - a for a, b in zip(ft, ft[1:]))
        med = gaps[len(gaps) // 2]
        return all(b - a < med * 1.5 for a, b in zip(ft[-n - 1:], ft[-n:]))

    def on_tick(self, _w, clock):
        st = self.state
        if st is None:
            self.tick_id = 0
            return False
        now = clock.get_frame_time() / 1e6
        mtrace("tick ft %.1f w %d" % (now * 1000.0, self.view.get_width()))
        # Virtual time: a frame that comes late (a stall in the compositor or in this process) moves the
        # motion on by at most 25 ms, so it never jumps ahead; on hold (the close waits for home to be in
        # front) it does not move at all.
        if st["t0"] is None:
            st["t0"], st["last"], st["tv"] = now, now, 0.0
        dt = min(0.025, max(0.0, now - st["last"]))
        st["last"] = now
        # 2026-10-21: only a close has "hold"; an open or a track while the layer was still 1 px wide fell to
        # the elif and raised KeyError 'hold' in the tick (the motion froze until its deadline).
        hold = st.get("hold")
        if hold and time.monotonic() > hold:
            st["hold"] = hold = None
        if not hold and self.view.get_width() > 10:     # time starts when the layer is on screen
            st["tv"] += dt
        t = st["tv"]
        mono = time.monotonic()
        # frames drawn at the full size only (a layer that was 1 x 1 needs a configure round trip first): the
        # callers' "drawn" moment (switch home, hide the page's own copy) must not come before the layer shows
        if self.view.get_width() > 10:
            st["ticks"] = st.get("ticks", 0) + 1
            ft = st.setdefault("ft", [])
            if not ft:
                st["ft_m"] = mono
            if len(ft) < 1200:
                ft.append(now)
        if st.get("ticks", 0) == 2 and getattr(self, "on_first_frame", None):
            cb, self.on_first_frame = self.on_first_frame, None
            cb()
        W, H = self.screen()
        if st["kind"] == "slide":
            f = self.slide_frame(st, dt, now)
            if f is None or mono > st["deadline"]:
                self.stop("end" if f is None else "deadline")
                return False
            self.frame = f
            self.view.queue_draw()
            return True
        if st["kind"] == "track":
            # the card eases to the finger's target (25 ms): no jump when tracking starts late (the picture
            # loads while the finger already moved) or when a touch event comes late
            tgt = st.get("tgt") or st["cur"]
            k = 1.0 - math.exp(-dt / 0.025) if dt > 0 else 1.0
            st["cur"] = cur = tuple(a + (b - a) * k for a, b in zip(st["cur"], tgt))
            st["dim"] = st.get("dim", 0.0) + (st.get("dim_tgt", 0.0) - st.get("dim", 0.0)) * k
            f = {"rect": cur, "pic": st["pic"], "pic_a": 1.0, "bg": "#000000", "bg_a": 0.0, "icon": None,
                 "icon_a": 0.0, "icon_size": 0, "dim": st.get("dim", 0.0)}
            if st.get("settle") is not None:    # onto the page's switcher card, then the page shows its own
                sv = st["settle"]
                if sv["t0"] is None:
                    sv["t0"] = t
                p = sv["p"] = CLOSE.at(t - sv["t0"])
                fx, fy, fw, fh, fr = sv["from"]
                tx, ty, tw, th, tr = sv["to"]
                f["rect"] = (lerp(fx, tx, p), lerp(fy, ty, p), lerp(fw, tw, p), lerp(fh, th, p), lerp(fr, tr, p))
                f["dim"] = lerp(sv["dim"], 0.0, p)
                if p >= 0.995 and not sv.get("done"):
                    sv["done"] = True
                    if getattr(self, "on_settled", None):
                        self.on_settled()
                    sv["gone_at"] = now + 0.1       # the page's card is drawn by then (the layer covers it till then)
                if sv.get("gone_at") and now >= sv["gone_at"]:
                    self.stop()
                    return False
            if st.get("back") is not None:      # going back into the app: the card grows to the window
                b = st["back"]
                if b["t0"] is None:
                    b["t0"] = t
                p = OPEN.at(t - b["t0"])
                fx, fy, fw, fh, fr = b["from"]
                tx, ty, tw, th = b["to"]
                f["rect"] = (lerp(fx, tx, p), lerp(fy, ty, p), lerp(fw, tw, p), lerp(fh, th, p), lerp(fr, 0.0, p))
                f["dim"] = lerp(b["dim"], 0.0, p)
                if p >= 0.995 and not b.get("done"):
                    b["done"] = True
                    b["then"]()                     # the app comes back under the layer
                    b["gone_at"] = now + 0.06
                if b.get("gone_at") and now >= b["gone_at"]:
                    self.stop()
                    return False
            if st.get("fade_at") and mono > st["fade_at"]:
                f["alpha"] = 1.0 - clamp((mono - st["fade_at"]) / 0.15)
            pk = st.get("peek")
            if pk is not None:                  # the next card (track_peek), placed off the card as drawn this frame
                goal = 1.0 if pk["on"] and st.get("back") is None else 0.0
                pk["p"] += (goal - pk["p"]) * (1.0 - math.exp(-dt / PEEK_TAU) if dt > 0 else 0.0)
                e = pk["p"]
                if e > 0.002:
                    x, y, w, h, r = f["rect"]
                    pw, ph = w * PEEK_SCALE, h * PEEK_SCALE
                    # Its place in the switcher is nearly off screen (the page centres the current card), so while
                    # the finger holds it tucks under the card's left edge with a strip showing (iOS's stack), and
                    # moves to that place as the card settles onto the switcher's.
                    sw_cx = x + w / 2 - w * PEEK_PITCH
                    held_cx = max(sw_cx, x + W * PEEK_SHOW - pw / 2)
                    sv = st.get("settle")
                    pcx = lerp(held_cx, sw_cx, sv.get("p", 0.0)) if sv is not None else held_cx
                    pcx -= (1.0 - e) * w * 0.35         # comes in from further left
                    f["extra"] = [(pk["tex"], (pcx - pw / 2, y + (h - ph) / 2, pw, ph, r * PEEK_SCALE), "#1c1c1e",
                                   e * f.get("alpha", 1.0))]
            if mono > st["deadline"]:
                self.stop("deadline")
                return False
            self.frame = f
            self.view.queue_draw()
            return True
        if st["kind"] == "open":
            if st["icon"] is None and st.get("icon_url"):
                st["icon"] = self.icons.get(st["icon_url"])
            rv = st.get("rev")
            rm = st.get("rm") and rv is None     # Reduce motion: at the window's place at once, fading in
            if rv is None:
                p = st["p"] = 1.0 if rm else OPEN.at(t)
            else:                               # cancelled (cancel_open): back into the icon from where it was
                if rv["t0"] is None:
                    rv["t0"] = t
                p = rv["p0"] * (1.0 - CLOSE.at(t - rv["t0"]))
            lx, ly, lw, lh = st["icon_rect"]
            tx, ty, tw, th = st["target"]
            # the rect lands at p 0.985 instead of creeping through the critically damped tail (the last 1.5% took
            # about 300 ms: a few px on each side, most on the side far from the icon, #88)
            pr = min(1.0, p / 0.985)
            rect = (lerp(lx, tx, pr), lerp(ly, ty, pr), lerp(lw, tw, pr), lerp(lh, th, pr))
            r = lerp(st["r0"], 0.0, ease(clamp(pr)))
            icon_size = lw * lerp(1.0, 1.6, p)
            # pic_wait: the picture is being read (motiond starts the open without it); it fades in from 15% of the
            # grow, or from where the grow is when it comes, never popping in part way
            has_pic = st["pic"] is not None or st.get("pic_wait")
            if st["pic"] is not None and st.get("pic_p0") is None:
                st["pic_p0"] = max(0.15, p)
            f = {"rect": rect + (r,), "bg": st["bg"], "bg_a": clamp(p / 0.12),
                 "pic": st["pic"], "pic_a": (1.0 if st.get("card") else clamp((p - st["pic_p0"]) / 0.45)) if st["pic"] is not None else 0.0,
                 # no picture (a cold start): the grown icon stays on the app's colour until the app is ready and the
                 # layer fades, as Android's splash screen. It used to fade out as the grow ended, and a cold app
                 # (Player, Terminal: their windows map 650 to 670 ms after the tap) then showed a flat, empty card
                 # for 300 to 400 ms that looked like a blank app window (#88, 2026-11-07 recordings). Reduce motion: none, as before.
                 "icon": st["icon"], "icon_a": 1.0 - clamp((p - 0.05) / 0.4) if has_pic else (0.0 if rm else 1.0),
                 "icon_size": icon_size, "icon_r": st["r0"] * icon_size / max(1.0, lw),
                 "below_a": clamp((p - 0.8) / 0.2)}
            if rm and st["pic"] is not None:
                f["pic_a"] = 1.0
            done = p >= 0.995
            alpha = clamp(t / RM_IN) if rm else 1.0
            if rv is not None:
                alpha = min(1.0, rv["a0"] + (t - rv["t0"]) / 0.08)
                if t - rv["t0"] >= CLOSE.duration or mono > st["deadline"]:
                    self.stop("cancel" if t - rv["t0"] >= CLOSE.duration else "deadline")
                    return False
            elif done and st["ready_at"] is not None and mono >= st["ready_at"]:
                # The fade waits for a calm frame clock (#88): the app's workspace switch and its first frames under
                # the layer cost 2 to 3 frames of 25 to 33 ms at 560 to 700 ms into every open (2026-11-07, no
                # recording running), and the fade fell on them in steps. A late frame on the full, still card shows
                # nothing. FADE_CALM_MAX caps the wait. The fade then runs on the motion's capped time (t: a late
                # frame moves it 25 ms at most), not the frame clock, so one slow frame no longer drops a quarter.
                if st["out_t0"] is None and (self.calm(st) or mono >= st["ready_at"] + FADE_CALM_MAX):
                    st["out_t0"] = t
                if st["out_t0"] is not None:
                    alpha = min(alpha, 1.0 - clamp((t - st["out_t0"]) / 0.12))
                    if alpha <= 0.0:
                        self.stop()
                        return False
            if mono > st["deadline"] and st["ready_at"] is None:
                self.log("motion: no app came in time, layer cleared")
                self.stop("no app")
                return False
            f["alpha"] = st["alpha"] = alpha
        else:
            rm = st.get("rm")                    # Reduce motion: the picture fades where it is
            p = 0.0 if rm else CLOSE.at(t)
            fx, fy, fw, fh = st["from"]
            tx, ty, tw, th = st["to"]
            rect = (lerp(fx, tx, p), lerp(fy, ty, p), lerp(fw, tw, p), lerp(fh, th, p))
            r = lerp(st["r0"], st["r1"], ease(clamp(p)))
            q = clamp((p - 0.62) / 0.33)       # the icon takes over at the end only
            f = {"rect": rect + (r,), "bg": "#000000", "bg_a": 0.0, "pic": st["pic"], "pic_a": 1.0 - q,
                 "icon": st["icon"], "icon_a": q if st["icon"] is not None else 0.0, "icon_size": tw, "icon_r": st["r1"],
                 "dim": st.get("dim0", 0.0) * (1.0 - clamp(p))}
            if st["fade_only"]:
                f["alpha"] = 1.0 - clamp((p - 0.5) / 0.5)
            span = RM_OUT if rm else CLOSE.duration
            if rm:
                f["alpha"] = 1.0 - clamp(t / RM_OUT)
            if t >= span or mono > st["deadline"]:
                self.stop("end" if t >= span else "deadline")
                return False
        self.frame = f
        self.view.queue_draw()
        return True

    def frame_state(self):
        return getattr(self, "frame", None)


THUMBS_DIR = os.path.expanduser("~/.local/share/phone/thumbs")


class LayerProxy:
    """MotionLayer's interface in phone-shell's process; the drawing runs in motiond.py (its own GTK main thread:
    in phone-shell it shared the thread with the home page's WebKit view and ticked at 40-60 Hz). Pictures are
    file paths here; the daemon loads them."""

    def __init__(self, shell, log, run_dir, on_event):
        self.shell, self.log, self.run_dir, self.on_event = shell, log, run_dir, on_event
        self.state = None
        self.drawn_js = None
        self.proc = None
        self.sock_path = os.path.join(run_dir, "phone-motion.sock")
        ev_path = os.path.join(run_dir, "phone-motion-ev.sock")
        try:
            os.unlink(ev_path)
        except OSError:
            pass
        self.ev = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.ev.bind(ev_path)
        self.ev.setblocking(False)
        GLib.unix_fd_add_full(GLib.PRIORITY_HIGH, self.ev.fileno(), GLib.IOCondition.IN, self.on_ev)
        self.out = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.spawn()

    def spawn(self):
        here = os.path.dirname(os.path.abspath(__file__))
        # through the stock launcher (bin/phone-launch, #275) so a patch mod to motiond.py runs, with its start guard
        launch = os.path.join(os.path.dirname(here), "bin", "phone-launch")
        argv = [launch, "shell/motiond.py"] if os.path.isfile(launch) else [os.path.join(here, "motiond.py")]
        try:
            self.proc = subprocess.Popen([sys.executable, *argv])
        except OSError as e:
            self.log("motiond:", e)

    def alive(self):
        if self.proc is None or self.proc.poll() is not None:
            self.log("motiond not running, starting it")
            self.spawn()
            return False
        return True

    def send(self, m):
        if not self.alive():
            return False
        try:
            self.out.sendto(json.dumps(m).encode(), self.sock_path)
            return True
        except OSError as e:
            self.log("motiond send:", e)
            return False

    def on_ev(self, *_):
        while True:
            try:
                m = json.loads(self.ev.recv(4096))
            except (BlockingIOError, InterruptedError, OSError, ValueError):
                break
            e = m.get("ev")
            if e == "done":
                self.state = None
                try:                     # livewall.js waits for this before its 'home' moment
                    self.shell.home_view.evaluate_javascript("window.dispatchEvent(new Event('phone-motion-done'))", -1, None, None, None, None)
                except Exception:
                    pass
            elif e == "drawn" and self.drawn_js:
                js, self.drawn_js = self.drawn_js, None
                try:
                    self.shell.home_view.evaluate_javascript(js, -1, None, None, None, None)
                except Exception:
                    pass
            self.on_event(m)
        return True

    def screen(self):
        mon = Gdk.Display.get_default().get_monitors().get_item(0)
        g = mon.get_geometry() if mon else None
        return (float(g.width), float(g.height)) if g else (360.0, 804.0)

    def picture(self, path):
        return path if path and os.path.exists(path) else None

    def prep(self, kick=False):
        self.send({"op": "prep", "kick": bool(kick)})

    def load(self, path):
        self.send({"op": "load", "path": path})

    def icon(self, cls, rect, url=None):
        self.send({"op": "icon", "cls": cls, "rect": list(rect), "url": url or ""})

    def open(self, spec, target, drawn_js=None):
        sp = {k: spec.get(k) for k in ("rect", "r", "color", "wait", "cls", "pic", "card")}
        sp["rect"] = list(sp["rect"])
        self.drawn_js = drawn_js
        if self.send({"op": "open", "spec": sp, "target": list(target), "drawn": bool(drawn_js)}):
            self.state = {"kind": "open"}

    def app_ready(self, delay_ms=0):
        self.send({"op": "ready", "delay": delay_ms})

    def cancel_open(self, hold=False):
        self.send({"op": "cancel", "hold": hold})

    def stop(self):
        self.send({"op": "stop"})
        self.state = None

    def release(self):
        self.send({"op": "release"})

    def close(self, pic, from_rect, icon_spec, r0=0.0, hold=False, switch=None, drawn_js=None):
        icon = {"rect": list(icon_spec["rect"]), "r": icon_spec.get("r")} if icon_spec else None
        self.drawn_js = drawn_js
        if self.send({"op": "close", "pic": pic, "from": list(from_rect), "icon": icon, "r0": r0, "hold": hold,
                      "switch": switch, "drawn": bool(drawn_js)}):
            self.state = {"kind": "close"}

    def track_begin(self, pic, rect, switch=None):
        if self.send({"op": "track_begin", "pic": pic, "rect": list(rect), "switch": switch}):
            self.state = {"kind": "track"}

    def track_to(self, rect5, dim):
        self.send({"op": "track_to", "rect": list(rect5), "dim": dim})

    def track_back(self, switch):
        self.send({"op": "track_back", "switch": switch})

    def track_peek(self, on, pic=None):
        # on: the next card comes in (pic: its picture file, or None for a plain card), off: it goes
        self.send({"op": "track_peek", "on": bool(on), "pic": pic})

    def track_home(self, icon_spec, switch=None):
        icon = {"rect": list(icon_spec["rect"]), "r": icon_spec.get("r")} if icon_spec else None
        self.send({"op": "track_home", "icon": icon, "switch": switch})
        self.state = {"kind": "close"}
        return True

    def track_fade(self, after_s=0.4):
        self.send({"op": "track_fade", "after": after_s})

    def track_settle(self, rect5, drawn_js):
        self.drawn_js = drawn_js
        self.send({"op": "track_settle", "rect": list(rect5)})

    def slide_begin(self, pic, rect, left, right, catch=False):
        side = lambda n: {"pic": n["pic"], "rect": list(n["rect"])} if n else None   # noqa: E731
        if self.send({"op": "slide_begin", "pic": pic, "rect": list(rect), "left": side(left), "right": side(right),
                      "catch": bool(catch)}):
            self.state = {"kind": "slide"}

    def slide_hold(self, on):
        self.send({"op": "slide_hold", "on": bool(on)})

    def slide_to(self, x):
        self.send({"op": "slide_to", "x": x})

    def slide_end(self, step, v):
        self.send({"op": "slide_end", "step": step, "v": v})


class MotionController:
    """phone-shell.py side: what to animate, when the app is ready, the app pictures (paths; motiond draws)."""

    def __init__(self, shell, layer, hypr_json, hypr_lua, log, run_dir, status_h, nav_h, ws_off, ws_anim):
        self.shell, self.hj, self.hl, self.log = shell, hypr_json, hypr_lua, log
        self.run_dir, self.status_h, self.nav_h, self.ws_off, self.ws_anim = run_dir, status_h, nav_h, ws_off, ws_anim
        self.layer = layer if layer is not None else LayerProxy(shell, log, run_dir, self.on_event)
        self.ctx = None              # the open motion: {cls, warm, addr}
        self.pics = {}               # window address -> picture path
        self.cap = None              # pill touch-down: {proc, path, addr, rect, cls, t, icon, tex}
        self.track = None            # the pill's tracked drag, carried on the layer
        self.track_pending = None
        self.last_move = (0, 0)
        self.prepped = None
        self.launch_ctx = None       # the icon launch on the layer until it is gone: a home swipe can still take it back
        self.cancelled = None        # a launch taken back: {cls, until}; its app must not come to the front (on_workspace)

    def ws_still(self, ms=1500):
        """The next workspace switches cut instead of crossfading (for ms): the layer covers the screen, and the
        crossfade under it showed through as the layer faded out (home mixed into the app's first frames)."""
        self.hl("(function() %s hl.timer(function() %s end, { timeout = %d, type = \"oneshot\" }) end)()" % (self.ws_off, self.ws_anim, ms))

    def switch_lua(self, target='workspace = 1'):
        return ("(function() %s hl.dispatch(hl.dsp.focus({ %s })) "
                "hl.timer(function() %s end, { timeout = 450, type = \"oneshot\" }) end)()" % (self.ws_off, target, self.ws_anim))

    def js(self, code):
        try:
            self.shell.home_view.evaluate_javascript(code, -1, None, None, None, None)
        except Exception:
            pass

    def on_event(self, m):
        if m.get("ev") == "done":
            self.launch_ctx = None
            if getattr(self.shell, "launch_live", False):
                self.shell.launch_input(False)
        if m.get("ev") == "loaded":
            path = m.get("path")
            sl = getattr(self, "slide", None)
            for cap in (self.cap, self.track_pending, self.track, getattr(self, "closing", None), sl and sl["cap"]):
                if cap and cap.get("path") == path and not cap.get("tex"):
                    cap["tex"] = path
                    self.pics[cap["addr"]] = path
            pend = self.track_pending
            if pend and pend.get("tex"):
                self.track_pending = None
                self.begin_track(pend)
            if sl and not sl["begun"] and sl["cap"].get("tex"):
                self.slide_begin(sl)

    # ---- helpers ----
    def window_for(self, cls):
        if not cls:
            return None
        want = cls.lower()
        for c in self.hj("clients") or []:
            if (c.get("class") or "").lower() == want and c.get("mapped", True):
                return c
        return None

    def screen_rect(self):
        W, H = self.layer.screen()
        return (0.0, float(self.status_h), W, H - self.status_h - self.nav_h)

    def pic_for(self, addr):
        """The window's last picture: this session's pill capture if it is still the newest of its file, else the
        switcher's thumbnail (~/.local/share/phone/thumbs/ADDR.jpg: downscaled, one per live window, removed
        when the window closes)."""
        path = self.pics.get(addr)
        if path and os.path.exists(path) and time.time() - os.path.getmtime(path) < 900:
            return path
        thumb = os.path.join(THUMBS_DIR, "%s.jpg" % addr)
        return thumb if addr and os.path.exists(thumb) else None

    def room(self):
        """Never fill $XDG_RUNTIME_DIR (tmpfs): a capture is skipped with under 64 MB free there."""
        try:
            st = os.statvfs(self.run_dir)
            return st.f_bavail * st.f_frsize > 64 * 1024 * 1024
        except OSError:
            return False

    # ---- open ----
    def prep(self, cls, icon, rect=None):
        self.layer.prep()
        if rect and len(rect) == 4:
            self.layer.icon(cls.lower(), rect, icon)
        w = self.window_for(cls)
        pic = self.pic_for(w.get("address")) if w else None
        if pic:
            self.layer.load(pic)
        self.prepped = (cls, w.get("address") if w else None, pic)

    def launch(self, spec):
        cls = spec.get("cls") or ""
        if cls.startswith("page:"):          # an app inside the home page: its view's rect, its ready signal
            try:
                target = tuple(float(v) for v in spec["target"])
                spec = dict(spec)
                spec["rect"] = tuple(float(v) for v in spec["rect"])
            except (KeyError, TypeError, ValueError):
                return False
            spec["pic"] = None
            self.ctx = {"cls": cls, "warm": False, "page": True, "addr": None, "t": time.monotonic()}
            self.launch_ctx = dict(self.ctx)     # a home swipe takes it back too (issue #590)
            self.layer.open(spec, target)
            return True
        w = self.window_for(cls)
        if w:
            x, y = w.get("at") or (0, self.status_h)
            ww, hh = w.get("size") or (0, 0)
            target = (float(x), float(y), float(ww), float(hh))
            pic = self.prepped[2] if self.prepped and self.prepped[1] == w.get("address") else self.pic_for(w.get("address"))
            if str((w.get("workspace") or {}).get("name") or "").startswith("special:cached"):
                # a cached app (Player, #88) comes back with a fresh page, not as its last picture: the icon on its
                # colour until the window is in (as a cold open), then the layer goes at the switch (a warm open)
                pic = None
        else:
            target, pic = self.screen_rect(), None
        self.prepped = None
        try:
            spec = dict(spec)
            spec["rect"] = tuple(float(v) for v in spec["rect"])
        except (KeyError, TypeError, ValueError):
            return False
        spec["pic"] = pic
        self.ctx = {"cls": cls.lower(), "warm": w is not None, "addr": (w or {}).get("address"), "t": time.monotonic()}
        self.launch_ctx = dict(self.ctx, name=cls)
        self.uncancel()
        self.layer.open(spec, target)
        if w is not None:
            self.ws_still()            # the server switches to it under the grown icon (delay 440)
        return True

    def open_card(self, m, thumbs_dir):
        """A switcher card was tapped: it grows into its app on the layer, the app comes in under it."""
        addr = str(m.get("addr") or "")
        w = next((c for c in self.hj("clients") or [] if c.get("address") == addr), None)
        try:
            frm = tuple(float(v) for v in m.get("from"))
        except (TypeError, ValueError):
            return False
        if w is None:
            return False
        x, y = w.get("at") or (0, self.status_h)
        ww, hh = w.get("size") or (0, 0)
        pic = self.pic_for(addr)
        if pic is None:
            j = os.path.join(thumbs_dir, addr + ".jpg")
            pic = j if os.path.exists(j) else None
        cls = str(m.get("cls") or "")
        self.ctx = {"cls": cls.lower(), "warm": True, "addr": addr, "t": time.monotonic()}
        self.launch_ctx = None
        self.uncancel()
        self.ws_still()
        self.layer.open({"rect": frm, "r": float(m.get("r") or 28), "color": "#000000", "cls": cls, "pic": pic, "wait": 6.5, "card": True},
                        (float(x), float(y), float(ww), float(hh)), drawn_js="window.__motionTook && window.__motionTook()")

        def go():                    # the app comes in under the grown card (thawed by the server first)
            post_api_bg("/api/windows/focus", {"id": addr}, origin=True)
            return False
        GLib.timeout_add(440, go)
        return True

    def page_ready(self):
        if self.ctx and self.ctx.get("page"):
            self.ctx = None
            self.layer.app_ready(0)

    def page_grim(self, rect, then):
        """Copy rect of the screen to the page close's file (through a temporary file, so motiond never reads half
        of one), then then(ok) on the main loop."""
        path = os.path.join(self.run_dir, "phone-motion-page.ppm")
        self.page_n = getattr(self, "page_n", 0) + 1
        tmp = "%s.%d.tmp" % (path, self.page_n)
        x, y, w, h = rect
        self.layer.prep(kick=True)           # full size while the view is copied (and the copy served at once)

        def run():
            # one journal line per capture (region, rc, ms), so a GPU freeze can be lined up against screencopy (2026-11-08)
            t0, rc = time.monotonic(), "?"
            try:
                rc = subprocess.run(["grim", "-g", "%d,%d %dx%d" % (round(x), round(y), round(w), round(h)), "-t", "ppm", tmp],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1).returncode
                ok = rc == 0
                if ok:
                    os.replace(tmp, path)
            except subprocess.TimeoutExpired:
                ok, rc = False, "timeout"
            except Exception:
                ok = False
            GLib.idle_add(self.log, "motion: page grim %dx%d rc %s %d ms" % (round(w), round(h), rc, (time.monotonic() - t0) * 1000))
            if not ok:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
            GLib.idle_add(then, ok)
        threading.Thread(target=run, daemon=True).start()
        return path

    def page_capture(self, m):
        """A finger landed on the pill of an app inside the home page (or Settings): copy its view now, as the pill in
        a window app does (capture_start), so a flick's close finds its picture read and uploaded by the lift. Copied
        at the close instead, the close started 41 to 56 ms after the flick (issue #845, 2026-11-01)."""
        try:
            rect = tuple(float(v) for v in m.get("from"))
        except (TypeError, ValueError):
            return
        if len(rect) != 4 or rect[2] < 1 or rect[3] < 1 or not self.room():
            return
        old = getattr(self, "page_cap", None)
        if old is not None and old["state"] == "run" and time.monotonic() - old["t"] < 1:
            return                           # a copy runs already (two touches in a row): the close takes that one
        pc = self.page_cap = {"rect": rect, "t": time.monotonic(), "state": "run", "then": []}

        def done(ok):
            pc["state"] = "ok" if ok else "fail"
            if ok:
                self.layer.load(pc["path"])  # read and uploaded now, before the close asks for it
            waiting, pc["then"] = pc["then"], []
            for f in waiting:
                f(ok)
            return False
        pc["path"] = self.page_grim(rect, done)

    def page_close(self, m):
        """An app inside the home page closes: its view (copied from the screen) shrinks into its icon."""
        try:
            x, y, w, h = (float(v) for v in m.get("from"))
        except (TypeError, ValueError):
            self.js("window.__motionTook && window.__motionTook()")
            return
        icon = self.icon_spec(m.get("icon"))
        took = "window.__motionTook && window.__motionTook()"
        pc, self.page_cap = getattr(self, "page_cap", None), None
        reuse = bool(m.get("reuseCap"))
        if (pc is not None and pc["state"] != "fail" and time.monotonic() - pc["t"] < (2.5 if reuse else 1)
                and (reuse or all(abs(a - b) <= 2 for a, b in zip(pc["rect"], (x, y, w, h))))):
            # the copy from the pill's touch-down, this flick's (a flick lifts within about 0.4 s; an older copy, left
            # by a hold or a sideways swipe, is not this close's): the view has not moved since (the keyboard going
            # away resizes it, and the rect differs: copied again below)
            def go_cap(ok):
                if ok:
                    self.layer.close(pc["path"], (x, y, w, h), icon, drawn_js=took)
                else:
                    self.js(took)
                return False
            if pc["state"] == "ok":
                go_cap(True)
            else:
                pc["then"].append(go_cap)
            return
        if not self.room():
            self.js(took)
            return

        def go(ok):
            if not ok:
                self.js(took)
                return False
            self.layer.load(path)
            self.layer.close(path, (x, y, w, h), icon, drawn_js=took)
            return False
        path = self.page_grim((x, y, w, h), go)

    # ---- a home swipe during the open (issue #564) ----
    def launching(self):
        """An icon launch is on the layer (growing, waiting for its app, or fading out): a home swipe takes it back."""
        st = self.layer.state
        return self.launch_ctx is not None and st is not None and st.get("kind") == "open"

    def cancel_launch(self):
        """Back into the icon, as on iOS, at any point of the launch, and the app does not come to the front:
        - before the server's delay ran out: POST /api/open/cancel, nothing switches or starts;
        - a running app already switched in, or a new window already mapped: home comes back at once (a cut, under
          the layer, which then waits for it as a close does); the app stays on its workspace in the background;
        - a new app started but not mapped yet: its window maps in the background. A Chromium web app through a
          window rule ("empty silent", Hyprland honours it for the shared browser's windows); a native app's exec
          workspace wins over any rule, so a window.open hook takes the screen straight back to home in the same
          compositor turn (no frame shows the app; measured with foot, 2026-10-22).
        The rule and the hook go with the window that opened, the next launch, or after 8 s.
        An app inside the home page (issue #590) has no window and no server open: the page closes its view at once
        with no motion of its own (window.__pageLaunchCancel, app.js openAppMotion) and the layer shrinks over it."""
        lc = self.launch_ctx
        if not self.launching():
            return False
        self.launch_ctx = None
        self.ctx = None
        if lc.get("page"):
            self.js("window.__pageLaunchCancel && window.__pageLaunchCancel()")
            self.layer.cancel_open()
            self.log("motion: launch of %s taken back" % lc["cls"])
            return True
        post_api_bg("/api/open/cancel", origin=True, timeout=2)
        away = str(getattr(self.shell, "ws", "1")).strip() != "1"
        self.cancelled = {"cls": lc["cls"], "until": time.monotonic() + (1.5 if lc.get("warm") or lc.get("addr") else 8.0)}
        if not lc.get("warm") and not lc.get("addr"):
            self.cancel_hook(lc.get("name") or lc["cls"])
        self.js("window.__motionClose = Date.now()")    # the layer draws the way home: no arrival on the page
        if away:
            self.hl(self.switch_lua())
        self.layer.cancel_open(hold=away)
        self.log("motion: launch of %s taken back%s" % (lc["cls"] or "app", " (home switched back in)" if away else ""))
        return True

    def cancel_hook(self, cls):
        lc = cls.lower().replace("\\", "").replace('"', "")
        rule = ""
        if re.fullmatch(r"[A-Za-z0-9._-]+", cls):
            rx = "(?i)^(" + cls.replace(".", "\\\\.") + ").*$"
            rule = ('PHONE_LC_RULE = hl.window_rule({ name = "launch-cancel", match = { class = "%s" }, '
                    'workspace = "empty silent" }) ' % rx)
        self.hl("(function() %s %s"
                "PHONE_LC_SUB = hl.on(\"window.open\", function(w) "
                "if w and string.sub(string.lower(w.class or \"\"), 1, %d) == \"%s\" then "
                "local a = hl.get_active_workspace() "
                "if a and w.workspace and a.id == w.workspace.id then %s hl.dispatch(hl.dsp.focus({ workspace = 1 })) "
                "hl.timer(function() %s end, { timeout = 450, type = \"oneshot\" }) end "
                "PHONE_LC_OFF() end end) "
                "PHONE_LC_TIMER = hl.timer(function() PHONE_LC_OFF() end, { timeout = 8000, type = \"oneshot\" }) end)()"
                % (self.LC_OFF, rule, len(lc), lc, self.ws_off, self.ws_anim))

    # the cancel's rule, hook and timer, all off (defined with each cancel_hook so it exists when they run)
    LC_OFF = ("PHONE_LC_OFF = function() "
              "if PHONE_LC_RULE then PHONE_LC_RULE:set_enabled(false) PHONE_LC_RULE = nil end "
              "if PHONE_LC_SUB then PHONE_LC_SUB:remove() PHONE_LC_SUB = nil end "
              "if PHONE_LC_TIMER then PHONE_LC_TIMER:set_enabled(false) PHONE_LC_TIMER = nil end end PHONE_LC_OFF()")

    def osk_away(self):
        if str(getattr(self.shell, "ws", "1")).strip() == "1":     # SetVisible(false) with no keyboard up does nothing
            self.shell.hide_osk()
        return False

    def uncancel(self):
        """A new launch: an earlier cancel's rule and hook must not keep its window in the background."""
        if self.cancelled is not None:
            self.cancelled = None
            self.hl("(function() %s end)()" % self.LC_OFF)

    def give_up(self):
        self.ctx = None
        if self.layer.state is not None and self.layer.state.get("kind") == "open":
            self.layer.stop()

    def on_workspace(self, ws):
        if ws == "1":
            self.layer.release()
        cc = self.cancelled
        if cc is not None and ws != "1":
            if time.monotonic() > cc["until"]:
                self.cancelled = None
            else:
                # a cancelled launch's app came to the front anyway (its switch was already on its way): home again
                a = (self.hj("activewindow") or {}).get("class") or ""
                if cc["cls"] and a.lower().startswith(cc["cls"]):
                    self.log("motion: %s came in after its launch was taken back, home" % a)
                    self.hl(self.switch_lua())
        c = self.ctx
        if not c or ws == "1" or c.get("page"):
            return
        if c.get("pending_ws"):
            if ws != c["pending_ws"]:
                return
            # the switch to an app started at the tap (launchEarly): the ready it was holding goes now
            c["pending_ws"] = None
            if c.get("want") is not None:
                since = (time.monotonic() - c.get("open_t", time.monotonic())) * 1000.0
                self.layer.app_ready(max(40, int(c["want"] - since)))
                self.ctx = None
            return                                  # a web app still waiting for its colour: on_webcolor, web_timeout
        if c["warm"] or c.get("evict"):
            # an open app, or the new window moved off home (evict_from_home): the switch was a cut (ws_still)
            self.layer.app_ready(40)
            self.ctx = None
        elif not c.get("addr"):
            # A new app's workspace came in but no window of the class the page named: the layer waited for its
            # 6.5 s deadline over the app (2026-10-22). Its own window still wins if it maps within 600 ms.
            GLib.timeout_add(600, self.ws_fallback, c, False)

    def ws_fallback(self, c, evict):
        if self.ctx is c and (evict or not c.get("addr")):
            self.log("motion: %s, layer goes" % ("the window stayed on home" if evict else "no %s window on the new workspace" % (c.get("cls") or "app")))
            self.layer.app_ready(0)
            self.ctx = None
        return False

    def on_openwindow(self, addr, cls, ws=None):
        cc = self.cancelled
        if cc is not None and cc["cls"] and cls.lower().startswith(cc["cls"]):
            # A cancelled launch's window: if the window.open hook took the screen back home, the window had the
            # keyboard focus for an instant and a terminal's field brought the keyboard up on home (phone-osk shows
            # it 25 ms later and ignores a hide within 0.4 s of a field activating): sent away after that.
            for ms in (450, 900):
                GLib.timeout_add(ms, self.osk_away)
        c = self.ctx
        if not c or c["warm"] or c.get("page"):
            return
        # the app's own window only: Waydroid maps and closes a "Waydroid" surface first, and taking that for
        # the app faded the layer onto the home screen for 1 to 2 s (applaunch 2026-10-20)
        if c["cls"] and not cls.lower().startswith(c["cls"]):
            return
        c["addr"] = "0x" + addr if not addr.startswith("0x") else addr
        if ws and ws != "1" and ws != str(getattr(self.shell, "ws", "")).strip():
            # Started at the tap on its own workspace in the background (shell/webapps.mjs launchEarly, task #29): the
            # switch to it comes when the grow ends. Until then every ready below is held (ready_in), or the layer
            # faded onto home. An exec that maps and switches in one turn lands here too when openwindow comes first.
            c["pending_ws"] = ws
            c["open_t"] = time.monotonic()
        if ws == "1" and not cls.startswith("chrome-"):
            # Opened on home (an app started over D-Bus, like Files, misses the launch's workspace rule):
            # evict_from_home moves it to its own workspace 150 ms later. Fading the layer before that showed
            # the window on home, then the crossfade to its workspace (2026-10-22). Ready after the move.
            c["evict"] = True
            self.ws_still()
            GLib.timeout_add(900, self.ws_fallback, c, True)     # a window that is not moved (floating) stays
            return
        if cls.startswith("chrome-"):
            # The browser's bar (bar.py) holds a page's colour report that came before its window and sends it on this
            # same openwindow event: it can reach watch_webcolors before this event does (issue #565).
            if c["addr"].replace("0x", "") in getattr(self.shell, "win_colors", {}):
                self.ready_in(c, 80)
                return
            c["web"] = True                         # wait for its first colour report (on_webcolor), 1.2 s at most
            GLib.timeout_add(1200, self.web_timeout, c)
        else:
            self.ready_in(c, 220)                   # its first frames

    def ready_in(self, c, ms):
        """The layer goes ms from now, or, for a window still on its background workspace (pending_ws), once the
        switch to it has come (on_workspace): then ms counts from when the window opened, 40 ms at least."""
        if c.get("pending_ws"):
            c["want"] = ms if c.get("want") is None else max(c["want"], ms)
            return
        self.layer.app_ready(ms)
        if self.ctx is c:
            self.ctx = None

    def web_timeout(self, c):
        if self.ctx is c and not c.get("timed"):
            c["timed"] = True
            self.log("motion: no colour report from %s 1.2 s after its window, layer goes" % (c.get("cls") or "web app"))
            self.ready_in(c, 0)
        return False

    def on_webcolor(self, addr):
        c = self.ctx
        if c and c.get("web") and (c.get("addr") or "").replace("0x", "") == addr.replace("0x", ""):
            self.ready_in(c, 80)                    # the page has drawn its colour

    # ---- close ----
    def capture_start(self):
        """A finger landed on the home pill in an app: take the app's picture now (about 50 ms); motiond loads it."""
        w = self.hj("activewindow") or {}
        cls = w.get("class") or ""
        sid = w.get("stableId")
        if not cls or cls == "phone.shell" or not sid or (w.get("fullscreen") or 0) >= 2:
            self.cap = None
            return
        si = self.slide_settling()
        if si is not None:
            # A quick switch is still settling on the layer (a run of flicks along the pill): a screencopy now would
            # be the layer's frame, both apps half in view, and the next slide carried that picture as the app. The
            # app it brings in is already in front under the layer: its picture is the one the layer shows.
            if si["addr"] == w.get("address") and si.get("pic"):
                self.layer.slide_hold(True)
                cap = self.cap = {"proc": None, "path": si["pic"], "addr": si["addr"], "rect": tuple(si["rect"]),
                                  "cls": cls, "t": time.monotonic(), "icon": None, "tex": si["pic"], "catch": True}
                self.ask_icon(cap)
            else:
                self.cap = None
            return
        if not self.room():
            self.log("motion: runtime dir nearly full, no capture")
            self.cap = None
            return
        # two files, used in turn (one may still be loading): a file per window filled $XDG_RUNTIME_DIR (tmpfs)
        self.cap_n = getattr(self, "cap_n", 0) + 1
        path = os.path.join(self.run_dir, "phone-motion-%s.ppm" % ("ab"[self.cap_n % 2]))
        self.pics = {k: v for k, v in self.pics.items() if v != path}
        x, y = w.get("at") or (0, self.status_h)
        ww, hh = w.get("size") or (0, 0)
        if getattr(self.shell, "osk_visible", False) and not (w.get("floating")):
            # the keyboard is part of the app on screen: the picture goes down to the nav bar (iOS shrinks both)
            W, H = self.layer.screen()
            hh = max(hh, int(H - self.nav_h - y))
        try:
            # A copy of what the screen shows in the window's rect (wlr-screencopy of the output: the frame
            # already composed). grim -T rendered the window again off screen and stalled the compositor
            # 30-45 ms at every touch-down on the pill (flipprobe, 2026-10-20).
            proc = subprocess.Popen(["grim", "-g", "%d,%d %dx%d" % (x, y, ww, hh), "-t", "ppm", path + ".tmp"],
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except OSError:
            self.cap = None
            return
        cap = self.cap = {"proc": proc, "path": path, "addr": w.get("address"), "rect": (float(x), float(y), float(ww), float(hh)),
                          "cls": cls, "t": time.monotonic(), "icon": None, "tex": None}
        self.layer.prep(kick=True)
        self.ask_icon(cap)

        def wait():
            try:
                ok = proc.wait(timeout=2) == 0 and os.path.exists(path + ".tmp")
                if ok:
                    os.replace(path + ".tmp", path)
            except subprocess.TimeoutExpired:
                # a grim stuck on the compositor: ended here, or every later pill touch left one more (#145)
                ok = False
                try:
                    proc.kill()
                    proc.wait(timeout=1)
                except Exception:
                    pass
            except Exception:
                ok = False
            GLib.idle_add(self.cap_done, cap, ok)
        threading.Thread(target=wait, daemon=True).start()

    def cap_done(self, cap, ok):
        if ok:
            self.layer.load(cap["path"])
        else:
            cap["tex"] = False
        return False

    def ask_icon(self, cap):
        js = "JSON.stringify(window.__iconFor ? window.__iconFor(%s) : null)" % json.dumps(cap["cls"])

        def done(view, res, _d=None):
            try:
                v = view.evaluate_javascript_finish(res)
                s = v.to_string() if v is not None else "null"
                cap["icon"] = json.loads(s) if s and s != "null" else None
            except Exception as e:
                self.log("motion icon rect:", e)
                cap["icon"] = None
            cap["answered"] = True
        try:
            self.shell.home_view.evaluate_javascript(js, -1, None, None, None, done, None)
        except Exception as e:
            self.log("motion icon ask:", e)
            cap["answered"] = True

    @staticmethod
    def icon_spec(ic):
        if isinstance(ic, dict) and isinstance(ic.get("rect"), list) and len(ic["rect"]) == 4:
            return {"rect": tuple(float(v) for v in ic["rect"]), "r": ic.get("r")}
        return None

    def home(self, go_home):
        """Go home with the close motion if the picture is ready (waits up to 160 ms for it), else plainly."""
        cap = self.cap
        self.cap = None
        self.closing = cap               # its picture may still be loading (on_event)
        if cap is None or time.monotonic() - cap["t"] > 20:
            self.log("motion: flick home without a picture (no capture)")
            go_home()
            return
        deadline = time.monotonic() + 0.16

        def attempt():
            done = cap.get("tex") is not None and cap.get("answered")
            if not done and time.monotonic() < deadline:
                return True
            if not cap.get("tex"):
                self.log("motion: flick home without a picture (tex %r after %.0f ms)" % (cap.get("tex"), (time.monotonic() - cap["t"]) * 1000))
                go_home()
                return False
            self.js("window.__motionClose = Date.now()")
            # home switches in under the layer once it has drawn its first frame (instant, no fade)
            self.layer.close(cap["tex"], cap["rect"], self.icon_spec(cap.get("icon")), hold=True, switch=self.switch_lua())
            return False
        if attempt():
            GLib.timeout_add(10, attempt)

    def close_tracked(self, m, thumbs_dir):
        """The page's switcher card (pill drag that the layer did not carry) flies into the icon (op motion-close)."""
        try:
            frm = tuple(float(v) for v in m.get("from"))
        except (TypeError, ValueError):
            return
        cls = str(m.get("cls") or "")
        pic, cap = None, self.cap
        if cap and cap["cls"].lower() == cls.lower() and cap.get("tex"):
            pic = cap["tex"]
        self.cap = None
        if pic is None:
            pic = self.pic_for(str(m.get("addr") or ""))
        if pic is None:
            return                      # the page's own card motion stays
        self.layer.close(pic, frm, self.icon_spec(m.get("icon")), r0=float(m.get("r") or 0),
                         drawn_js="window.__motionTook && window.__motionTook()")

    # ---- the pill's slow drag (tracked): the layer carries the app's card under the finger ----
    def track_start(self):
        """True when the layer takes the card: at once if the app's picture is loaded, else as soon as it is
        (the app stays in front until then); home comes in under the layer."""
        cap = self.cap
        if not cap or cap.get("tex") is False or time.monotonic() - cap["t"] > 20:
            return False
        self.cap = None
        self.track = cap
        self.last_move = (0, 0)
        if not cap.get("tex"):
            self.track_pending = cap
            return True
        self.begin_track(cap)
        return True

    def begin_track(self, cap):
        if self.track is not cap:
            return
        self.js("window.__motionClose = Date.now()")
        self.layer.track_begin(cap["tex"], cap["rect"], switch=self.switch_lua())
        self.track_move(*self.last_move)
        # The switcher card's picture from the touch-down capture (no compositor time), written before the lift opens
        # the switcher; phone-shell.py used to ask the server for a grim -T here (issue #897).
        self.keep_thumb(cap)

    def track_move(self, dx, dy):
        cap = getattr(self, "track", None)
        self.last_move = (dx, dy)
        if not cap or not cap.get("tex"):
            return
        W, H = self.layer.screen()
        x0, y0, w0, h0 = cap["rect"]
        up = max(0.0, -dy)
        prog = clamp(up / (H * 0.5))
        sc = 1.0 - 0.48 * ease(prog)              # the card shrinks as it rises (iOS: to about half)
        w, h = w0 * sc, h0 * sc
        bottom = y0 + h0 - up * 0.92
        cx = x0 + w0 / 2 + dx * 0.85
        r = lerp(0.0, 34.0, clamp(prog * 2.5))
        self.layer.track_to((cx - w / 2, bottom - h, w, h, r), 0.22 * clamp(prog * 1.6))

    def track_peek(self, client, on=True):
        """Recents armed in the tracked swipe up (on; client: the app before this one, Hyprland's dict, or None when
        there is none) or not any more (on False): the layer eases that app's card in on the left of the held one,
        where the switcher will show it, or out again. Nothing while the held card's picture has not come."""
        cap = getattr(self, "track", None)
        if not cap or not cap.get("tex") or self.track_pending is cap:
            return
        if not on:
            self.layer.track_peek(False)
            return
        n = self.neighbour(client) if client else None
        if n is not None:
            self.layer.track_peek(True, n["pic"])

    def back_move(self, side, inward, dy):
        """Predictive back to home (phone-shell.py BackEdge): the held card shrinks toward 90% as the finger comes in
        (full at 45% of the width), drifts the finger's way staying 2% off the screen edge, follows it up or down a
        little and rounds its corners; home is behind it (the track's switch). The same numbers as the home page's
        own preview (shell/ui/app.js backPreviewMove)."""
        cap = getattr(self, "track", None)
        self.last_move = (0, 0)
        if not cap or not cap.get("tex"):
            return
        W, H = self.layer.screen()
        x0, y0, w0, h0 = cap["rect"]
        p = clamp(max(0.0, inward) / (W * 0.45))
        e = 1.0 - (1.0 - p) * (1.0 - p)
        s = 1.0 - 0.1 * e
        w, h = w0 * s, h0 * s
        cx = x0 + w0 / 2 + side * max(0.0, (w0 - w) / 2 - W * 0.02)
        cy = y0 + h0 / 2 + max(-H * 0.04, min(H * 0.04, dy * 0.12)) * e
        self.layer.track_to((cx - w / 2, cy - h / 2, w, h, 34.0 * clamp(p * 3.0)), 0.0)

    def track_end(self, how, return_id=None):
        cap = getattr(self, "track", None)
        self.track = None
        pending = self.track_pending
        self.track_pending = None
        if not cap:
            return
        if pending is cap or not cap.get("tex"):
            # the picture never came: plain moves (home, back to the app, or the switcher)
            if how == "home":
                self.hl("hl.dispatch(hl.dsp.focus({ workspace = 1 }))")
            elif how == "switcher":
                post_api_bg("/api/switcher", timeout=2)
            return
        if how == "home":
            self.layer.track_home(self.icon_spec(cap.get("icon")))
        elif how == "app":
            self.layer.track_back(self.switch_lua('window = "address:%s"' % cap.get("addr")))
        else:                                     # the switcher: the page's own; the layer moves its card onto the
            self.js("window.__motionSwitcher ? window.__motionSwitcher() : 0")    # page's first card (card_rect)
            self.settling = True
            GLib.timeout_add(900, self.settle_timeout)

    # ---- the pill's sideways drag (quick switch, board task #25): the app slides with the finger (iOS, Android) ----
    def slide_start(self, left, right):
        """left / right: the client (Hyprland's dict) that a swipe that way brings in, or None. True when the layer
        takes the drag: at once if the app's picture is loaded, else as soon as it is (the app stays in front until
        then). False: no picture is coming, and the lift switches plainly (phone-shell.py switch_app)."""
        cap = self.cap
        if not cap or cap.get("tex") is False or time.monotonic() - cap["t"] > 20:
            return False
        self.cap = None
        self.slide = {"cap": cap, "left": self.neighbour(left), "right": self.neighbour(right), "dx": 0.0,
                      "begun": False}
        if cap.get("tex"):
            self.slide_begin(self.slide)
        return True

    def neighbour(self, c):
        """The app beside this one: its last picture (this session's pill capture of it when that is still the newest,
        taken as it was left; else its switcher thumbnail) and its window rect."""
        if not c or not c.get("address"):
            return None
        x, y = c.get("at") or (0, self.status_h)
        w, h = c.get("size") or (0, 0)
        if w <= 0 or h <= 0:
            return None
        return {"addr": c["address"], "pic": self.pic_for(c["address"]),
                "rect": (float(x), float(y), float(w), float(h))}

    def slide_begin(self, sl):
        if getattr(self, "slide", None) is not sl or sl["begun"]:
            return
        sl["begun"] = True
        cap = sl["cap"]
        self.layer.slide_begin(cap["tex"], cap["rect"], sl["left"], sl["right"], catch=bool(cap.get("catch")))
        self.layer.slide_to(self.slide_x(sl, sl["dx"]))

    def slide_x(self, sl, dx):
        """The app's offset for a finger dx: 1:1 toward an app, a short rubber band toward none (an end of the stack)."""
        if sl["left" if dx > 0 else "right"] is not None:
            return dx
        lim = self.layer.screen()[0] * 0.06
        return math.copysign(lim * (1.0 - math.exp(-abs(dx) / (lim * 3.0))), dx)

    def slide_move(self, dx):
        sl = getattr(self, "slide", None)
        if not sl:
            return
        sl["dx"] = dx
        if sl["begun"]:
            self.layer.slide_to(self.slide_x(sl, dx))

    def slide_shown(self):
        """True while the layer carries the drag (its picture came); False before that, or with no drag."""
        sl = getattr(self, "slide", None)
        return bool(sl and sl["begun"])

    def slide_end(self, step, switch, v):
        """The lift. step 1: the app on the left comes in (the finger went right), -1: the one on the right, 0: back.
        switch (Lua): the app change, run now, under the layer (the workspace animation off in it). v: the finger's
        speed, px/s. The caller checked slide_shown(); a drag the layer never took is dropped here."""
        sl, self.slide = getattr(self, "slide", None), None
        if not sl or not sl["begun"]:
            return False
        cap = sl["cap"]
        if step and switch:
            self.hl(switch)
            GLib.timeout_add(700, lambda: self.keep_thumb(cap) and False)
        # what the layer shows settling into place: a touch on the pill before it is done takes this picture
        # (capture_start), not a screencopy, which would copy the layer's own frame with two apps in it
        n = sl["left" if step > 0 else "right"] if step else None
        self.settle_in = ({"addr": n["addr"], "pic": n["pic"], "rect": n["rect"], "t": time.monotonic()} if n else
                          {"addr": cap.get("addr"), "pic": cap.get("tex"), "rect": cap["rect"], "t": time.monotonic()})
        self.layer.slide_end(step, v)
        return True

    def slide_settling(self):
        """The settle_in of a slide whose settle may still be on screen (the layer has not said done), or None."""
        si = getattr(self, "settle_in", None)
        st = self.layer.state
        if si and st is not None and st.get("kind") == "slide" and time.monotonic() - si["t"] < 2.0:
            return si
        return None

    def slide_unhold(self):
        """The touch that caught a settling slide (capture_start) ended as something else: the settle goes on."""
        cap = self.cap
        if cap and cap.get("catch") and not cap.get("unheld"):
            cap["unheld"] = True
            self.layer.slide_hold(False)

    def preload(self, *clients):
        """The apps a swipe along the pill would bring in: their pictures read (and uploaded) at the touch-down, so the
        slide shows them from its first frame. Read at the slide's start they came 2 to 4 frames in, as a plain card."""
        for c in clients:
            n = self.neighbour(c)
            if n and n["pic"]:
                self.layer.load(n["pic"])

    def keep_thumb(self, cap):
        """The app just left by a quick switch: its switcher thumbnail (THUMBS_DIR/ADDR.jpg, 540 px wide as
        bin/thumb-grab makes it) from the capture taken at the touch-down, so a later walk back along the pill and
        the switcher card show it as it was left, not as it was at an older snap. No screencopy (no compositor time):
        a downscale and a JPEG of the file already here, off the main thread at low priority, after the slide."""
        path, addr = cap.get("path"), cap.get("addr")
        if not path or not addr or self.pics.get(addr) != path:
            return False                     # the file holds a newer capture of another app by now

        def run():
            try:
                os.setpriority(os.PRIO_PROCESS, threading.get_native_id(), 10)
            except (AttributeError, OSError):
                pass
            try:
                pb = GdkPixbuf.Pixbuf.new_from_file(path)
                w, h = pb.get_width(), pb.get_height()
                k = min(1.0, 540.0 / max(1, w))
                small = pb.scale_simple(max(1, int(w * k)), max(1, int(h * k)), GdkPixbuf.InterpType.BILINEAR)
                os.makedirs(THUMBS_DIR, exist_ok=True)
                out = os.path.join(THUMBS_DIR, "%s.jpg" % addr)
                small.savev(out + ".tmp", "jpeg", ["quality"], ["80"])
                os.replace(out + ".tmp", out)
            except Exception as e:
                GLib.idle_add(self.log, "motion thumb:", str(e))
        threading.Thread(target=run, daemon=True).start()
        return False

    def slide_drop(self):
        self.slide = None

    def settle_timeout(self):
        if getattr(self, "settling", False):     # the page never said where its card is: fade the layer's
            self.settling = False
            self.layer.track_fade(0.0)
            self.js("window.__motionGave && window.__motionGave()")
        return False

    def card_rect(self, m):
        if not getattr(self, "settling", False):
            return
        self.settling = False
        try:
            rect = tuple(float(v) for v in m.get("rect")) + (float(m.get("r") or 28),)
        except (TypeError, ValueError):
            return
        self.layer.track_settle(rect, "window.__motionGave && window.__motionGave()")
