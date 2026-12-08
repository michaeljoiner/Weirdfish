#!/usr/bin/env python3
# motiond.py: the app open and close motion, drawn in its own process (started by phone-shell.py).
#
# The drawing (motion.MotionLayer, a GTK layer above everything) lived in phone-shell's process at first; there it
# shared the GTK main thread with the home page's WebKit view and ticked at 40-60 Hz on a 120 Hz panel (a live
# wallpaper on the home page keeps that thread busy). On its own main thread it ticks at the panel rate.
#
# Commands come as JSON datagrams on $XDG_RUNTIME_DIR/phone-motion.sock (motion.LayerProxy sends them); events go
# back to $XDG_RUNTIME_DIR/phone-motion-ev.sock: {"ev": "loaded", "path"}, {"ev": "drawn"}, {"ev": "done"}.
import json
import os
import socket
import subprocess
import sys
import itertools
import threading
import time
import urllib.request

# Full redraws: with damage tracking GTK repainted only what changed since a buffer was last used, and a
# recycled buffer brought back parts of an older motion frame for one frame (applaunch 2026-10-20). The layer
# only draws during a motion, so the cost is nothing at rest.
os.environ.setdefault("GSK_DEBUG", "full-redraw")
import gi
gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
gi.require_version("Gtk4LayerShell", "1.0")
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import Gdk, GdkPixbuf, Gio, GLib, Gtk, Gtk4LayerShell as LS  # noqa: E402

try:
    import cairo
except ImportError:
    cairo = None

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import motion  # noqa: E402

RUN = os.environ.get("XDG_RUNTIME_DIR", "/tmp")
SOCK = os.path.join(RUN, "phone-motion.sock")
EV = os.path.join(RUN, "phone-motion-ev.sock")


def log(*a):
    print("motiond:", *a, flush=True)


def hypr_lua(code):
    motion.mtrace("hypr eval send %s" % code[:60].replace("\n", " "))
    try:
        _hypr_lua(code)
    finally:
        motion.mtrace("hypr eval back")


def _hypr_lua(code):
    sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    if not sig:
        try:
            sig = sorted(os.listdir(os.path.join(RUN, "hypr")), key=lambda d: os.path.getmtime(os.path.join(RUN, "hypr", d)))[-1]
        except (OSError, IndexError):
            return
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(0.5)
            s.connect(os.path.join(RUN, "hypr", sig, ".socket.sock"))
            s.sendall(("eval " + code).encode())
            r = s.recv(512)
        if r.startswith(b"error"):
            log("hypr eval:", r[:200].decode(errors="replace"))
    except OSError as e:
        log("hypr socket:", e)


def read_ppm(path):
    """(w, h, GLib.Bytes) of a binary PPM (grim -t ppm), read off the main thread."""
    with open(path, "rb") as f:
        data = f.read()
    # 2026-10-21: an empty or cut-off header (grim killed, a full $XDG_RUNTIME_DIR) spun the loop below forever
    # (b"".isspace() is False), a loader thread at 100% CPU: the header is only read within the first 64 bytes.
    parts, pos = [], 0
    while len(parts) < 4:
        while data[pos:pos + 1].isspace():
            pos += 1
        end = pos
        while end < len(data) and not data[end:end + 1].isspace():
            end += 1
        if end == pos or end >= min(len(data), 64):
            raise ValueError("incomplete capture %s: no PPM header (%d bytes)" % (path, len(data)))
        parts.append(data[pos:end])
        pos = end
    pos += 1
    w, h = int(parts[1]), int(parts[2])
    # a capture that grim did not finish (or a full disk) is never made into a texture: the motion falls back to
    # the icon and colour instead of drawing a partial picture
    if parts[0] != b"P6" or int(parts[3]) != 255 or w <= 0 or h <= 0 or len(data) - pos < w * h * 3:
        raise ValueError("incomplete capture %s: %d of %d bytes" % (path, len(data) - pos, w * h * 3))
    return w, h, GLib.Bytes.new(data[pos:pos + w * h * 3])


def opaque_rgba(w, h, b, stride):
    """An opaque RGB picture as RGBA, made off the main thread (GdkPixbuf's C loop). The renderer (Vulkan) samples
    no 3-byte format: an RGB texture was converted on the main thread at its first draw, inside the motion, for
    every picture (2026-10-22). With alpha 255 everywhere the straight and premultiplied forms are the same."""
    pb = GdkPixbuf.Pixbuf.new_from_bytes(b, GdkPixbuf.Colorspace.RGB, False, 8, w, h, stride).add_alpha(False, 0, 0, 0)
    return (w, h, pb.read_pixel_bytes(), pb.get_rowstride(), "opaque")


TOKEN_FILE = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-token")


def api_token():
    try:
        with open(TOKEN_FILE) as f:
            return f.read().strip()
    except OSError:
        return ""


def image_rgba(url):
    """The icon from the page's own <img> url (the phone server; full-bleed square images, docs/ICONS.md) as an
    opaque RGBA picture, read off the main thread. None when it has any transparency: a glass glyph lies on a plate
    the page draws, and only a copy of the screen shows that as drawn. GTK's own PNG decoder (thread safe), not
    GdkPixbuf's: that one runs glycin, a bwrap sandbox per image, 22 ms for a 256 px icon on an A510 (174 ms for the
    first), against 3 ms."""
    req = urllib.request.Request(url if url.startswith("http") else "http://127.0.0.1:7777" + url)
    tok = api_token()
    if tok:
        req.add_header("X-Phone-Token", tok)     # /api/appicon needs it once phone-server enforces (docs/API.md "Token")
    with urllib.request.urlopen(req, timeout=2) as r:
        data = r.read()
    dl = Gdk.TextureDownloader.new(Gdk.Texture.new_from_bytes(GLib.Bytes.new(data)))
    dl.set_format(Gdk.MemoryFormat.R8G8B8A8_PREMULTIPLIED)
    b, stride = dl.download_bytes()
    w, h = dl.get_texture().get_width(), dl.get_texture().get_height()
    if min(b.get_data()[3::4]) < 255:
        return None
    return (w, h, b, stride, "opaque")


def texture(raw):
    w, h, b = raw[:3]
    stride = raw[3] if len(raw) > 3 else w * 3
    kind = raw[4] if len(raw) > 4 else False
    fmt = (Gdk.MemoryFormat.R8G8B8A8_PREMULTIPLIED if kind == "opaque" else Gdk.MemoryFormat.R8G8B8A8 if kind
           else Gdk.MemoryFormat.R8G8B8)
    return Gdk.MemoryTexture.new(w, h, fmt, b, stride)


class Daemon:
    def __init__(self, app):
        self.app = app
        self.layer = motion.MotionLayer(None, LS, cairo, log)
        self.layer.on_stop = self.on_stop
        self.pics = {}          # path -> texture (the last few)
        self.pic_mt = {}        # path -> mtime of the file the texture was read from
        self.pic_at = {}        # path -> when its texture was made (its warm frame may not have drawn yet)
        self.loading = {}       # path -> callbacks waiting for a read that runs now
        self.stale = set()      # paths written again while their read ran: read once more
        self.icons = {}         # class -> texture of its icon as the home screen showed it
        self.icon_at = {}       # class -> (w, h, picture url) of its last copy
        self._icon_seq = itertools.count()
        self.pending_switch = None   # the switch that waits for the motion's first frames (first_frame)
        self.track_switch = None     # the switch home of the last track_begin
        self.track_last = None       # the last track_to while a track waits for its picture's warm frame
        self.slide_gen, self.slide_wait = 0, {}   # quick switch: a slide_to / slide_end before its picture was read
        self.track_gen = 0           # a track_begin whose picture comes after the drag ended is dropped
        self.ev = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        try:
            os.unlink(SOCK)
        except OSError:
            pass
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.sock.bind(SOCK)
        self.sock.setblocking(False)
        GLib.unix_fd_add_full(GLib.PRIORITY_HIGH, self.sock.fileno(), GLib.IOCondition.IN, self.on_msg)
        log("ready")

    def send(self, m):
        try:
            self.ev.sendto(json.dumps(m).encode(), EV)
        except OSError:
            pass

    def on_stop(self):
        self.send({"ev": "done"})

    # ---- textures ----
    def load(self, path, then=None, fresh=False):
        """then(texture or None) once the picture file is read (off the main thread). A read of the same path that
        runs already gets then() too: the open's picture was decoded twice, once from the touch-down's "load" and
        once for the open, which waited for its own (2026-10-22: 20 to 66 ms before an open's first frame).
        fresh: a new capture under a path used before is read again, unless its file is the one already read."""
        self.pics_used = time.monotonic()
        if path in self.pics and not (fresh and self.mtime(path) != self.pic_mt.get(path)):
            if then:
                then(self.pics[path])
            return
        if path in self.loading:
            if fresh:
                self.stale.add(path)
            if then:
                self.loading[path].append(then)
            return
        self.loading[path] = [then] if then else []
        self.stale.discard(path)

        def run():
            mt = self.mtime(path)
            try:
                if path.endswith(".ppm"):
                    w, h, b = read_ppm(path)
                    raw = opaque_rgba(w, h, b, w * 3)
                else:                    # a switcher picture (JPEG)
                    pb = GdkPixbuf.Pixbuf.new_from_file(path)
                    if pb.get_has_alpha():
                        raw = (pb.get_width(), pb.get_height(), pb.read_pixel_bytes(), pb.get_rowstride(), True)
                    else:
                        raw = opaque_rgba(pb.get_width(), pb.get_height(), pb.read_pixel_bytes(), pb.get_rowstride())
                GLib.idle_add(self.loaded, path, raw, mt)
            except Exception as e:
                GLib.idle_add(log, "load", path, e)
                GLib.idle_add(self.loaded, path, None, mt)
        threading.Thread(target=run, daemon=True).start()

    @staticmethod
    def mtime(path):
        try:
            return os.stat(path).st_mtime_ns
        except OSError:
            return None

    def loaded(self, path, raw, mt):
        waiting = self.loading.pop(path, [])
        if path in self.stale:                # written again while it was read: read the new one for the waiters
            self.stale.discard(path)
            self.pics.pop(path, None)
            self.load(path, None, fresh=True)
            self.loading[path].extend(waiting)
            return False
        tex = None
        if raw is not None:
            try:
                tex = texture(raw)
            except Exception as e:
                log("texture:", e)
        if tex is not None:
            self.pics[path] = tex
            self.pic_mt[path] = mt
            self.pic_at[path] = time.monotonic()
            self.layer.warm(tex)
            while len(self.pics) > 6:
                self.pic_mt.pop(next(iter(self.pics)), None)
                self.pic_at.pop(next(iter(self.pics)), None)
                self.pics.pop(next(iter(self.pics)))
            if not getattr(self, "pics_sweep", 0):
                self.pics_sweep = GLib.timeout_add_seconds(10, self.sweep_pics)
            self.send({"ev": "loaded", "path": path})
        for then in waiting:              # without the picture: the colour (open) or a plain switch (close)
            if then:
                then(tex)
        return False

    def sweep_pics(self):
        # The pictures (about 10 MB each, and a GPU copy) go 30 s after the last motion asked for one (#145: the last
        # six were kept for the whole session). The next motion reads its picture again, as after a restart.
        if time.monotonic() - getattr(self, "pics_used", 0) < 30:
            return True
        n = len(self.pics)
        self.pics.clear()
        self.pic_mt.clear()
        self.pic_at.clear()
        self.pics_sweep = 0
        if n:
            log("dropped %d pictures after 30 s unused" % n)
        return False

    def icon(self, cls, rect, url=None):
        try:
            x, y, w, h = (int(round(float(v))) for v in rect)
        except (TypeError, ValueError):
            return
        if w <= 0 or h <= 0:
            return
        # A tap during a motion (an icon tapped while an app shrinks into it) would copy the motion's own frame:
        # keep the icon copied before. Otherwise one copy per class until its size or its picture (the <img> url the
        # page shows, "" while it loads) changes: each grim is a screencopy, and the compositor stalled 24 to 58 ms
        # while it ran (2026-10-22, motionprobe.sh openclose), 40 to 80 ms with Hyprland reading the frame back
        # on an A510 (compositor lane, issue #589, comptrace.py and tsample.py). It used to expire after 10
        # minutes, so the first open of an app after that paid it at touch-down, in the press and the open.
        # An icon that is a plain image from the phone server (every app icon, docs/ICONS.md) is read from its url
        # instead, with no screencopy at all (issue #592: the first open of each app still copied, 40 to 70 ms
        # of Hyprland's main thread); the copy stays for the rest (a letter tile, glass glyphs on their plate).
        key = (w, h, url)
        own = bool(url) and (url.startswith("/") or url.startswith("http://127.0.0.1:7777/"))
        if cls in self.icons and ((self.layer.state is not None and not own) or self.icon_at.get(cls) == key):
            return
        self.icon_at[cls] = key
        while len(self.icons) > 64:
            self.icons.pop(next(iter(self.icons)))
        # one file per capture: two captures at once (quick taps on two apps) wrote and read the same file
        path = os.path.join(RUN, "phone-motion-icon-%d.ppm" % next(self._icon_seq))

        def run():
            if own:
                try:
                    t0 = time.monotonic()
                    raw = image_rgba(url)
                    if raw is not None:
                        GLib.idle_add(self.icon_done, cls, raw)
                        GLib.idle_add(log, "icon %s from its image, %d ms" % (cls, (time.monotonic() - t0) * 1000))
                        return
                except Exception as e:
                    GLib.idle_add(log, "icon image:", url, e)
                if cls in self.icons and self.layer.state is not None:
                    return              # no copy of the motion's own frame
            GLib.idle_add(self.layer.kick, 0.35)     # the screencopy is served only with a frame (MotionLayer.kick)
            try:
                if subprocess.run(["grim", "-g", "%d,%d %dx%d" % (x, y, w, h), "-t", "ppm", path],
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=1).returncode == 0:
                    iw, ih, ib = read_ppm(path)
                    GLib.idle_add(self.icon_done, cls, opaque_rgba(iw, ih, ib, iw * 3))
            except Exception as e:
                GLib.idle_add(log, "icon capture:", e)
            finally:
                try:
                    os.unlink(path)
                except OSError:
                    pass
        threading.Thread(target=run, daemon=True).start()

    def icon_done(self, cls, raw):
        try:
            self.icons[cls] = texture(raw)
            self.layer.warm(self.icons[cls])
            st = self.layer.state
            if st is not None and st.get("kind") == "open" and st.get("icon") is None and st.get("cls") == cls:
                st["icon"] = self.icons[cls]
        except Exception as e:
            log("icon texture:", e)
        return False

    # ---- commands ----
    def on_msg(self, *_):
        while True:
            try:
                m = json.loads(self.sock.recv(65536))
            except (BlockingIOError, InterruptedError):
                break
            except (OSError, ValueError):
                break
            try:
                m["_t"] = time.monotonic()      # for the stats line: the wait counts from here (a picture may load first)
                self.do(m)
            except Exception as e:
                log("command", m.get("op"), "failed:", e)
                self.layer.stop("error")
        return True

    def first_frame(self, switch, drawn):
        self.pending_switch = switch

        def cb():
            self.pending_switch = None
            if switch:
                hypr_lua(switch)
            if drawn:
                self.send({"ev": "drawn"})
        self.layer.on_first_frame = cb

    def with_pic(self, path, go):
        """go(texture or None): at once when the picture is loaded, else when it is."""
        if not path:
            go(None)
        elif path in self.pics:
            go(self.pics[path])
        else:
            self.load(path, go)

    def after_warm(self, go, tex):
        """go(tex) on the frame after tex's warm frame (MotionLayer.warm uploads it), at once without a picture or
        with the layer unmapped. The track's version of the close's go_after_warm (do, op "close")."""
        L = self.layer
        if tex is None or not L.full:
            go(tex)
            return
        n = [0]

        def tick(_w, _c):
            n[0] += 1
            if n[0] < 2 and L.state is None:
                return True
            if L.state is None:
                go(tex)
            return False
        L.view.add_tick_callback(tick)
        L.view.queue_draw()

    def do(self, m):
        op = m.get("op")
        if op != "track_to" or motion._mtrace is not None:
            motion.mtrace("op " + str(op))
        L = self.layer
        if op == "prep":
            L.prep(bool(m.get("kick")))
        elif op == "load":                  # a new capture under a path used before: read it again if it changed
            self.load(m["path"], fresh=True)
        elif op == "icon":
            self.icon(str(m.get("cls") or "").lower(), m.get("rect"), m.get("url"))
        elif op == "open":
            spec = dict(m["spec"])
            spec["rect"] = tuple(float(v) for v in spec["rect"])
            cls = str(spec.get("cls") or "").lower()
            spec["icon_tex"] = None if spec.get("card") else self.icons.get(cls)    # a switcher card: its picture only

            path = spec.get("pic")

            def go(tex):
                spec["pic"] = tex
                L.open(spec, tuple(float(v) for v in m["target"]))
                L.state["cls"] = cls
                L.state["cmd_t"] = m["_t"]
                if m.get("drawn"):
                    self.first_frame(None, True)
            if spec.get("card") or not path or path in self.pics:
                self.with_pic(path, go)         # a switcher card is its picture: it waits for it (decoded by then)
            else:
                # The icon grows at once and the picture (it fades in from 15% of the grow) comes in when read;
                # waiting for it held the first frame 20 to 66 ms after the tap (2026-10-22).
                go(None)
                st = L.state
                st["pic_wait"] = True

                def attach(tex):
                    if L.state is st and tex is not None:     # none read: the colour stays (pic_wait keeps its curves)
                        st["pic"], st["pic_wait"] = tex, False
                self.load(path, attach)
        elif op == "ready":
            L.app_ready(float(m.get("delay") or 0))
        elif op == "cancel":                # a home swipe during the open (issue #564): back into the icon
            L.cancel_open(bool(m.get("hold")))
        elif op == "stop":
            L.stop("cmd")
        elif op == "release":
            L.release()
        elif op == "close":
            icon = m.get("icon")
            if icon:
                icon = {"rect": tuple(float(v) for v in icon["rect"]), "r": icon.get("r")}

            def go(tex):
                if tex is None:
                    if m.get("switch"):
                        hypr_lua(m["switch"])
                    return
                L.close(tex, tuple(float(v) for v in m["from"]), icon, r0=float(m.get("r0") or 0), hold=bool(m.get("hold")))
                L.state["cmd_t"] = m["_t"]
                self.first_frame(m.get("switch"), m.get("drawn"))

            def go_after_warm(tex):
                # A picture read just now (an app inside the page closing: its copy is taken at the close) is uploaded by
                # its warm frame (MotionLayer.warm), and the close starts on the frame after it. Started at once, the
                # upload of the full-size picture fell inside the close's first frames: one 25 ms frame in 6 of 6
                # closes (issue #596, 2026-11-01). The pill's capture is read before the flick and goes straight.
                if tex is None or not L.full:
                    go(tex)
                    return
                n = [0]

                def tick(_w, _c):
                    n[0] += 1
                    if n[0] < 2 and L.state is None:
                        return True
                    if L.state is None:
                        go(tex)
                    return False
                L.view.add_tick_callback(tick)
                L.view.queue_draw()
            path = m.get("pic")
            if path and path in self.loading:
                # a new copy is being read under a path used before (the page close's file): wait for it, not the old one
                self.loading[path].append(go_after_warm)
            elif path and path in self.pics and time.monotonic() - self.pic_at.get(path, 0) < 0.05:
                # read a moment ago (the pill's copy, read just before the lift): its warm frame may not have drawn
                self.with_pic(path, go_after_warm)
            elif not path or path in self.pics:
                self.with_pic(path, go)
            else:
                self.with_pic(path, go_after_warm)
        elif op == "track_begin":
            self.track_gen += 1
            gen = self.track_gen
            self.track_switch = m.get("switch")

            self.track_last = None

            def go(tex):
                if tex is None or gen != self.track_gen:     # no picture, or the drag ended before it was read
                    return
                L.track_begin(tex, tuple(float(v) for v in m["rect"]))
                L.state["cmd_t"] = m["_t"]
                if self.track_last:                          # where the finger went while the picture was uploaded
                    L.track_to(*self.track_last)
                self.track_last = None
                self.first_frame(m.get("switch"), False)
            # The pill's capture usually comes in after a slow drag has passed TRACK_PX (the screencopy takes 50 to 140
            # ms), so the track began on the "loaded" event, in the same frame as the picture's warm frame: the full-
            # screen upload fell in the card's first frame, its second frame came 28 to 36 ms later in 6 of 6 tracks
            # (issue #897, motion trace 2026-11-03). Now a picture still loading, or read in the last 50 ms, is
            # uploaded by its warm frame first (the app is still on screen then, nothing moves) and the card starts
            # on the frame after, as the close does.
            path = m.get("pic")
            if path and (path not in self.pics or time.monotonic() - self.pic_at.get(path, 0) < 0.05):
                self.with_pic(path, lambda tex: self.after_warm(go, tex))
            else:
                self.with_pic(path, go)
        elif op == "track_to":
            rect, dim = tuple(float(v) for v in m["rect"]), float(m.get("dim") or 0)
            if L.state is None:
                self.track_last = (rect, dim)        # a track waiting for its warm frame (track_begin above)
            L.track_to(rect, dim)
        elif op == "track_back":
            self.track_gen += 1
            sw = m.get("switch")
            L.track_back(lambda: hypr_lua(sw) if sw else None)
        elif op == "track_home":
            self.track_gen += 1
            icon = m.get("icon")
            if icon:
                icon = {"rect": tuple(float(v) for v in icon["rect"]), "r": icon.get("r")}
            # The track switches home with its second frame. A lift before that (the drag was short, or its picture
            # came late) left the app in front under the close (2026-10-22: 3 of 4 synthetic flicks that became a
            # track ended with the app back): the close switches then. No track at all: switch plainly.
            sw = m.get("switch") or (self.pending_switch if L.on_first_frame is not None else None)
            if L.track_home(icon):
                if sw:
                    self.first_frame(sw, False)
            elif sw or self.track_switch:
                hypr_lua(sw or self.track_switch)
        elif op == "track_peek":
            # recents armed in the tracked swipe up: the app before this one eases in beside the held card (or out)
            st = L.track_peek(bool(m.get("on")))
            pic = m.get("pic")
            if st is not None and m.get("on") and pic:
                self.load(pic, lambda t, st=st: L.track_peek_attach(st, t), fresh=True)
        elif op == "track_fade":
            self.track_gen += 1
            L.track_fade(float(m.get("after") or 0.0))
        elif op == "slide_begin":
            # the quick switch (board task #25): the app's picture (read already: phone-shell waits for "loaded"),
            # its neighbours' read now and shown as a plain card until then
            self.slide_gen += 1
            gen = self.slide_gen
            self.slide_wait = {}

            def side(s):
                d = m.get(s)
                return {"rect": tuple(float(v) for v in d["rect"]), "tex": None, "pic": d.get("pic")} if d else None

            def go(tex):
                if tex is None or gen != self.slide_gen:
                    return
                st = L.slide_begin(tex, tuple(float(v) for v in m["rect"]), side("left"), side("right"),
                                   catch=bool(m.get("catch")))
                st["cmd_t"] = m["_t"]
                for s in ("left", "right"):
                    if st[s] is not None and st[s]["pic"]:
                        # fresh: a thumbnail written again since it was read (motion.py keep_thumb) is read again
                        self.load(st[s]["pic"], lambda t, s=s, st=st: L.slide_attach(st, s, t), fresh=True)
                w = self.slide_wait
                if "x" in w:
                    L.slide_to(w["x"])
                if "end" in w:
                    L.slide_end(*w["end"])
            self.with_pic(m.get("pic"), go)
        elif op == "slide_hold":
            L.slide_hold(bool(m.get("on")))      # a finger on the pill during a slide's settle (motion.py)
        elif op == "slide_to":
            if L.state is not None and L.state.get("kind") == "slide":
                L.slide_to(float(m.get("x") or 0))
            else:
                self.slide_wait["x"] = float(m.get("x") or 0)
        elif op == "slide_end":
            if L.state is not None and L.state.get("kind") == "slide":
                L.slide_end(int(m.get("step") or 0), float(m.get("v") or 0))
            else:
                self.slide_wait["end"] = (int(m.get("step") or 0), float(m.get("v") or 0))
        elif op == "track_settle":
            if not L.track_settle(tuple(float(v) for v in m["rect"]), lambda: self.send({"ev": "drawn"})):
                self.send({"ev": "drawn"})


def main():
    app = Gtk.Application(application_id="phone.motiond", flags=Gio.ApplicationFlags.NON_UNIQUE)

    def activate(a):
        a.hold()
        a.daemon = Daemon(a)
    app.connect("activate", activate)
    return app.run(None)


if __name__ == "__main__":
    sys.exit(main())
