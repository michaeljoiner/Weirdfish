# SPDX-License-Identifier: MIT
# cameraview.py: the Camera app's zero-copy viewfinder inside phone-shell (board #107, issue #1059; design in the
# port tree, camera-view/DESIGN.md). camera-pipe.py sends each preview frame's dmabuf over
# $XDG_RUNTIME_DIR/phone-camera-view.sock; this widget imports it as a GdkDmabufTexture (the GPU reads the camera's
# buffer, the CPU never touches a pixel) and draws it inside the rectangle the Camera page asked for, turned and
# mirrored by the snapshot transform. It sits under the home WebView (Gtk.Overlay); the page leaves that rectangle
# transparent.
#
#   view = CameraView(on_state)       on_state(dict): {"on", "connected", "showing", "failed"} for the page (fallback);
#                                     called only when one of these changes, never per frame
#   view.start(rect, rotate, mirror)  rect = (x, y, w, h) in widget pixels; rotate 0/90/180/270 clockwise
#   view.update(rect=..., rotate=..., mirror=..., zoom=..., shading=...)   zoom: the page's digital zoom (CSS --zoom);
#                                     shading: the sensor's tuning file (libcamera simple IPA YAML) when the frames come
#                                     from the IFE, which has no lens shading yet; None = frames already corrected
#
# Lens shading on the GPU: the tuning file's LensShading grid (17 x 13 gains per channel, sensor orientation) becomes a
# small RGB texture of dodge values t = 1 - g^(-1/2.2) (g relative to the channel's centre, 1/2.2 because the IFE's
# output is gamma encoded) drawn over the frame with COLOR_DODGE: base / (1 - t) = base * g^(1/2.2). Read on the
# phone at run time; nothing of the stock tuning is kept here.
#   view.stop()
import json
import os
import socket
import time

import gi
gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
gi.require_version("Graphene", "1.0")
gi.require_version("Gsk", "4.0")
from gi.repository import Gdk, GLib, Graphene, Gsk, Gtk  # noqa: E402

FOURCC = {"NV12": 0x3231564E, "XR24": 0x34325258, "AR24": 0x34325241, "XB24": 0x34324258, "AB24": 0x34324241}
SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-camera-view.sock")
# dodge: one blend node (viewer 26% of a core at 30 fps on 2026-11-08); mask: three exact per-channel masked copies
# (40%). Both draw the NV12 dmabuf inside effect nodes, which is what costs; the real fix is the IFE's own lens
# shading (kernel 0181), after which IFE frames need none here.
SHADING_MODE = os.environ.get("PHONE_CAMERA_VIEW_SHADING", "dodge")


def _shading_texture(path):
    """The LensShading grid of a libcamera simple IPA tuning file as a dodge texture, or None."""
    try:
        import yaml
        with open(path) as f:
            d = yaml.safe_load(f)
        ls = next(a["LensShading"] for a in d["algorithms"] if "LensShading" in a)
        gw, gh = ls["grid"]
        chans = [ls["r"], ls["g"], ls["b"]]
        if any(len(c) != gw * gh for c in chans):
            return None
        data = bytearray()
        centre = [min(c) for c in chans]       # the grid's minimum sits at the optical centre
        for i in range(gw * gh):
            for c, c0 in zip(chans, centre):
                g = max(c[i] / c0, 1.0)
                t = 1.0 - g ** (-1 / 2.2)
                data.append(max(0, min(250, round(t * 255))))
        tex = Gdk.MemoryTexture.new(gw, gh, Gdk.MemoryFormat.R8G8B8, GLib.Bytes.new(bytes(data)), gw * 3)
        masks, gmax = _shading_masks(chans, centre, gw, gh)
        return {"dodge": tex, "masks": masks, "gmax": gmax, "gw": gw, "gh": gh}
    except Exception:
        return None


def _shading_masks(chans, centre, gw, gh):
    """Per-channel alpha masks for the masked-copy shading: the frame drawn again with one channel times gmax,
    over itself through a mask of a = (g - 1) / (gmax - 1), gives that channel base * g exactly (OVER blending:
    base * (1 - a) + base * gmax * a). g is the display-domain gain, (linear gain)^(1/2.2)."""
    gains = [[max(c[i] / c0, 1.0) ** (1 / 2.2) for i in range(gw * gh)] for c, c0 in zip(chans, centre)]
    gmax = max(max(g) for g in gains)
    masks = []
    for g in gains:
        data = bytearray()
        for v in g:
            a = 0 if gmax <= 1.0 else (v - 1.0) / (gmax - 1.0)
            data += bytes((255, 255, 255, max(0, min(255, round(a * 255)))))
        masks.append(Gdk.MemoryTexture.new(gw, gh, Gdk.MemoryFormat.R8G8B8A8, GLib.Bytes.new(bytes(data)), gw * 4))
    return masks, gmax


def _srgb_ycc():
    """sYCC (BT.601 matrix, full range, sRGB transfer): what libcamera 0031 says the IFE writes."""
    try:
        p = Gdk.CicpParams()
        p.set_color_primaries(1)
        p.set_transfer_function(13)
        p.set_matrix_coefficients(6)
        p.set_range(Gdk.CicpRange.FULL)
        return p.build_color_state()
    except Exception:
        return None


class CameraView(Gtk.Widget):
    def __init__(self, on_state=None):
        super().__init__()
        self.set_hexpand(True)
        self.set_vexpand(True)
        self.set_can_target(False)          # touches go to the page above
        self.on_state = on_state or (lambda _s: None)
        self.rect, self.rotate, self.mirror, self.zoom, self.clip = (0, 0, 0, 0), 270, False, 1.0, None
        self.shading_path, self.shading = None, None
        self.tex, self.sock, self.watch, self.retry = None, None, 0, 0
        self.on, self.frames, self.failed, self.t0 = False, 0, 0, time.monotonic()
        self.color = _srgb_ycc()
        self.timer = 0
        self.last_state = None
        self.fps = 0.0

    # --- page API -----------------------------------------------------------------------------------------------
    def start(self, rect, rotate=270, mirror=False, zoom=1.0, shading=None, clip=None):
        self.update(rect, rotate, mirror, zoom, shading, clip)
        if self.on:
            return
        self.on, self.failed, self.frames, self.t0 = True, 0, 0, time.monotonic()
        self.set_visible(True)
        self._connect()
        self.timer = GLib.timeout_add(2000, self._report)

    def update(self, rect=None, rotate=None, mirror=None, zoom=None, shading=False, clip=None):
        if rect is not None:
            self.rect = tuple(float(v) for v in rect)
            # clip: the visible hole in widget px; none (an older page) = the rect grown by the zoom
            self.clip = tuple(float(v) for v in clip) if clip else None
        if rotate is not None:
            self.rotate = int(rotate) % 360
        if mirror is not None:
            self.mirror = bool(mirror)
        if zoom is not None:
            self.zoom = max(1.0, float(zoom))
        if shading is not False and shading != self.shading_path:   # False: leave as it is
            self.shading_path = shading
            self.shading = _shading_texture(shading) if shading else None
        self.queue_draw()

    def stop(self):
        self.on = False
        for src in (self.watch, self.retry, self.timer):
            if src:
                GLib.source_remove(src)
        self.watch = self.retry = self.timer = 0
        if self.sock is not None:
            self.sock.close()
            self.sock = None
        self.tex = None                     # GTK frees it; its destroy callback releases the frame
        self.set_visible(False)
        self._state()

    # --- frames -------------------------------------------------------------------------------------------------
    def _connect(self):
        self.retry = 0
        if not self.on:
            return False
        s = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        try:
            s.connect(SOCK)
        except OSError:
            s.close()
            self.retry = GLib.timeout_add(300, self._connect)   # the preview pipeline is still starting
            return False
        s.setblocking(False)
        self.sock = s
        self.watch = GLib.io_add_watch(s.fileno(), GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_frame)
        return False

    def _release(self, fid, fds, sock):
        for fd in fds:
            try:
                os.close(fd)
            except OSError:
                pass
        if sock is not None and sock is self.sock:
            try:
                sock.send(f"rel {fid}\n".encode())
            except OSError:
                pass

    def _on_frame(self, _fd, cond):
        sock = self.sock
        if sock is None:
            return False
        try:
            msg, fds, _flags, _addr = socket.recv_fds(sock, 4096, 2)
        except (BlockingIOError, InterruptedError):
            return True
        except OSError:
            msg, fds = b"", []
        if not msg:                          # camera-pipe went away (camera switch, stop): wait for the next one
            self.watch = 0
            sock.close()
            self.sock = None
            self.tex = None
            self.queue_draw()
            if self.on:
                self.retry = GLib.timeout_add(300, self._connect)
            return False
        if not fds:
            return True
        f = {}
        try:
            f = json.loads(msg)
            b = Gdk.DmabufTextureBuilder()
            b.set_display(self.get_display())
            b.set_width(f["w"])
            b.set_height(f["h"])
            fc = f.get("fourcc", "NV12")
            b.set_fourcc(FOURCC[fc])
            b.set_modifier(0)
            n = 2 if fc == "NV12" else 1
            b.set_n_planes(n)
            pf = f.get("plane_fd", [0] * n)
            for i in range(n):
                b.set_fd(i, fds[min(pf[i], len(fds) - 1)])
                b.set_offset(i, f["offset"][i])
                b.set_stride(i, f["stride"][i])
            if fc == "NV12" and self.color is not None:   # RGB from the GPU ISP is plain sRGB, GTK's default
                b.set_color_state(self.color)
            fid = f["id"]
            done = lambda *_: self._release(fid, fds, sock)  # noqa: E731
            # GTK asserts on a destroy callback without user data (build returns NULL and never calls it), so
            # pass the frame id as the data (2026-11-08 on the phone: only the first two frames ever showed)
            try:
                tex = b.build(done, fid)
            except TypeError:
                tex = b.build(done)
            if tex is None:
                raise RuntimeError("dmabuf import refused")
            self.tex = tex
            self.frames += 1
            self.queue_draw()
        except Exception:
            self.failed += 1
            self._release(f.get("id", 0), fds, sock)
            if self.failed == 3:             # the page goes back to the MJPEG picture
                self._state()
        return True

    def _state(self):
        st = {"on": self.on, "connected": self.sock is not None, "showing": self.on and self.fps > 0,
              "failed": min(self.failed, 3)}
        if st != self.last_state:
            self.last_state = st
            self.on_state(dict(st, fps=round(self.fps, 1)))

    def _report(self):
        t = time.monotonic()
        self.fps = self.frames / max(t - self.t0, 1e-3)
        self.frames, self.t0 = 0, t
        self._state()
        return self.on

    def do_snapshot(self, snap):
        x, y, w, h = self.rect
        if self.tex is None or w <= 0 or h <= 0:
            return
        tw, th = self.tex.get_width(), self.tex.get_height()
        if self.rotate in (90, 270):
            tw, th = th, tw
        k = max(w / tw, h / th) * self.zoom  # fill the rectangle (the page crops like object-fit: cover), then zoom
        dw, dh = tw * k, th * k
        # the page's hole is #live under its CSS scale(zoom): the rect grown by the zoom about its centre (the page's
        # own opaque finder colour covers anything past it). Clipped to the unzoomed rect, a zoomed preview sat
        # smaller than its box in a dark frame.
        if self.clip:
            snap.push_clip(Graphene.Rect().init(*self.clip))
        else:
            cw, ch = w * self.zoom, h * self.zoom
            snap.push_clip(Graphene.Rect().init(x + (w - cw) / 2, y + (h - ch) / 2, cw, ch))
        snap.save()
        snap.translate(Graphene.Point().init(x + w / 2, y + h / 2))
        # The mirror is on the screen's axis, after the turn, as the page mirrors the turned MJPEG preview (#live.mirror).
        # A snapshot transform applies to what is drawn in reverse call order: scale before rotate = flip after the
        # turn. The other way round (flip in sensor space, then turn 90) showed the front camera upside down (#56).
        if self.mirror:
            snap.scale(-1, 1)
        if self.rotate:
            snap.rotate(self.rotate)
        if self.rotate in (90, 270):
            dw, dh = dh, dw
        frame = Graphene.Rect().init(-dw / 2, -dh / 2, dw, dh)
        if self.shading is None:
            snap.append_texture(self.tex, frame)
        else:
            sh = self.shading
            gw, gh = sh["gw"], sh["gh"]
            # grid nodes sit on the frame's edges: stretch the textures half a cell past them
            cw, ch = dw / (gw - 1), dh / (gh - 1)
            grid = Graphene.Rect().init(-dw / 2 - cw / 2, -dh / 2 - ch / 2, dw + cw, dh + ch)
            if SHADING_MODE == "dodge":
                snap.push_blend(Gsk.BlendMode.COLOR_DODGE)
                snap.append_texture(self.tex, frame)
                snap.pop()
                snap.append_texture(sh["dodge"], grid)
                snap.pop()
            else:
                # masked copies (2026-11-08): the blend mode cost the viewer 26% of a core (GSK renders both
                # children offscreen); three masked, colour-scaled copies of the frame stay on the GPU's direct path
                snap.append_texture(self.tex, frame)
                gm = sh["gmax"]
                for c in range(3):
                    m = [1.0 if i == j else 0.0 for i in range(4) for j in range(4)]
                    m[c * 4 + c] = gm
                    # GTK records the mask first (up to the first pop), then the source (up to the second)
                    snap.push_mask(Gsk.MaskMode.ALPHA)
                    snap.append_texture(sh["masks"][c], grid)
                    snap.pop()
                    snap.push_color_matrix(Graphene.Matrix().init_from_float(m), Graphene.Vec4().init(0, 0, 0, 0))
                    snap.append_texture(self.tex, frame)
                    snap.pop()
                    snap.pop()
        snap.restore()
        snap.pop()
