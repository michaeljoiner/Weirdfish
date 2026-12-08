#!/usr/bin/env python3
# Camera pipeline host for shell/camera.mjs (docs/CAMERA.md).
#
# Runs one GStreamer pipeline (gst-launch syntax, argv[1]) like gst-launch-1.0 does, and takes
# commands on stdin, one JSON object per line, so the server can change the camera while it
# runs instead of restarting it:
#   {"set": {"exposure-value": 1.0}}   set properties of the element named "src" (libcamerasrc);
#                                       libcamerasrc sends them with the next request
#   {"el": "af", "set": {...}}          the same on another named element (the autofocus branch)
#   {"eos": true}                      finish (a recording gets its index written), then exit
#   {"focus": {"dev": D, "pos": N}}    lens position N (V4L2 focus_absolute) on the lens subdev D, one ioctl
#                                       (an autofocus step without starting v4l2-ctl: about 30 ms less each)
#   {"zsl": {"arm": 1.5}}              zero shutter lag: start keeping raw frames in memory (a ring of
#                                       up to "keep" frames) for 1.5 s; the page arms on touch down
#   {"zsl": {"dir": D, "n": 9}}        write the ring plus the next frames until n are written to
#                                       D/f-NNN.bin, then print "camera-pipe: zsl-done D N" on stderr
# Zero shutter lag needs an appsink named "raw" fed by the raw stream (libcamerasrc src_0 with
# stream-role=raw, caps video/x-bayer, libcamera 0.7.2-4.9). Nothing is mapped or copied while the
# ring is not armed and no capture is pending: the raw frames just go back to the camera.
# Zero-copy viewfinder (#1059, prototype): an appsink named "view" fed with NV12 (the IFE's output) or 32-bit RGB (the
# GPU ISP's), libcamera dmabufs,
# makes this listen on $XDG_RUNTIME_DIR/phone-camera-view.sock (SOCK_SEQPACKET, one viewer at a time, mode 600) and send
# each frame as a JSON header {"id", "w", "h", "fourcc": "NV12", "offset": [y, uv], "stride": [y, uv], "plane_fd": [i, j],
# "pts"} with the frame's dmabuf fds attached (SCM_RIGHTS; plane p uses fds[plane_fd[p]]). The viewer imports it on the GPU (GdkDmabufTexture) and answers "rel ID"
# when it no longer uses the frame; at most VIEW_HELD frames are out, newer frames are dropped meanwhile, so libcamera
# always has buffers to fill. The CPU never reads the pixels.
# The pipeline writes frames to stdout itself (fdsink fd=1). Errors go to stderr as
# "ERROR: ..." lines. Exit code 0 after EOS, 1 after an error. stdin closing or SIGTERM ends it with EOS (8 s at most).
#
# camera-pipe.py --warm (2026-11-01, camera start latency, issue #450): start everything that does not depend on
# the pipeline now (GStreamer, the plugins the preview uses, libcamera's camera manager, held through the libcamera
# device provider, which enumerates the cameras but acquires none and powers no sensor), print "camera-pipe: warm"
# on stderr, then wait for the first stdin line {"pipeline": "..."} and run it as above. camera.mjs keeps one warm
# process ready, so a camera start skips the process start, the imports and the camera enumeration (about 0.3 s).
import array
import collections
import fcntl
import json
import os
import socket
import struct
import sys
import threading
import time

import gi
gi.require_version("Gst", "1.0")
gi.require_version("GstAllocators", "1.0")
gi.require_version("GstVideo", "1.0")
from gi.repository import GLib, Gst, GstAllocators, GstVideo  # noqa: E402


VIDIOC_S_CTRL = 0xC008561C             # _IOWR('V', 28, struct v4l2_control)
V4L2_CID_FOCUS_ABSOLUTE = 0x009A090A
lens_fds = {}
VIEW_HELD = 2
# frames dropped at the start of a recording (see "vskip" in main): 4 = 133 ms at 30 fps
VIDEO_SKIP = int(os.environ.get("PHONE_CAMERA_VIDEO_SKIP", "4"))
# GStreamer raw formats the viewer can import -> DRM fourcc (byte order in memory: GStreamer names bytes, DRM names a
# little-endian word, so GStreamer BGRx is DRM XRGB8888)
VIEW_FOURCC = {"NV12": "NV12", "BGRx": "XR24", "BGRA": "AR24", "RGBx": "XB24", "RGBA": "AB24"}


class ViewServer:
    """Sends the "view" appsink's dmabuf frames to one viewer (see the header)."""

    def __init__(self, sink, path):
        self.path, self.conn, self.held, self.lock, self.next_id, self.warned = path, None, {}, threading.Lock(), 0, False
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        self.srv = socket.socket(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        self.srv.bind(path)
        os.chmod(path, 0o600)
        self.srv.listen(1)
        self.srv.setblocking(False)
        GLib.io_add_watch(self.srv.fileno(), GLib.IO_IN, self.on_accept)
        sink.set_property("emit-signals", True)
        sink.connect("new-sample", self.on_sample)

    def on_accept(self, *_):
        try:
            c, _ = self.srv.accept()
        except BlockingIOError:
            return True
        with self.lock:
            if self.conn is not None:
                self.conn.close()
            self.held.clear()
            self.conn = c
        c.setblocking(False)
        GLib.io_add_watch(c.fileno(), GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self.on_client, c)
        return True

    def on_client(self, _fd, cond, c):
        try:
            data = c.recv(4096) if cond & GLib.IO_IN else b""
        except (BlockingIOError, InterruptedError):
            return True
        except OSError:
            data = b""
        with self.lock:
            if not data:
                if self.conn is c:
                    self.conn = None
                    self.held.clear()
                c.close()
                return False
            for word in data.decode(errors="ignore").split("\n"):
                if word.startswith("rel "):
                    self.held.pop(int(word[4:] or -1), None)
        return True

    def on_sample(self, sink):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.OK
        with self.lock:
            if self.conn is None or len(self.held) >= VIEW_HELD:
                return Gst.FlowReturn.OK          # nobody looks, or the viewer is behind: the frame goes back
            buf = sample.get_buffer()
            # libcamerasrc wraps each plane of a libcamera FrameBuffer as fd memory (V4L2-exported dmabufs): NV12 comes
            # as one memory or two (Y, UV), each with its own fd and offset
            mems = [buf.peek_memory(i) for i in range(buf.n_memory())]
            if len(mems) not in (1, 2) or not all(GstAllocators.is_fd_memory(m) for m in mems):
                if not self.warned:
                    sys.stderr.write(f"camera-pipe: view frames are not fd memory ({len(mems)} memories), no viewer\n")
                    self.warned = True
                return Gst.FlowReturn.OK
            caps = sample.get_caps().get_structure(0)
            w, h, gfmt = caps.get_value("width"), caps.get_value("height"), caps.get_value("format")
            fourcc = VIEW_FOURCC.get(gfmt)
            if fourcc is None:
                if not self.warned:
                    sys.stderr.write(f"camera-pipe: view format {gfmt} not supported, no viewer\n")
                    self.warned = True
                return Gst.FlowReturn.OK
            fds = [GstAllocators.fd_memory_get_fd(m) for m in mems]
            sizes = [m.get_sizes() for m in mems]  # (size, offset, maxsize)
            offs = [z[1] for z in sizes]
            # line pitch from the memory size when there is no video meta (padded lines stay right)
            if fourcc != "NV12":                   # one plane, 4 bytes a pixel (the GPU ISP's output)
                p0 = sizes[0][0] // h if sizes[0][0] % h == 0 and sizes[0][0] // h >= w * 4 else w * 4
                offset, planes, stride = [offs[0]], [0], [p0]
            elif len(mems) == 2:
                p0 = sizes[0][0] // h if sizes[0][0] % h == 0 and sizes[0][0] // h >= w else w
                offset, planes, stride = offs, [0, 1], [p0, p0]
            else:                                  # one memory, Y then UV (the IFE writes 768-wide lines here)
                tot = sizes[0][0]
                p0 = tot * 2 // (3 * h) if (tot * 2) % (3 * h) == 0 and tot * 2 // (3 * h) >= w else w
                offset, planes, stride = [offs[0], offs[0] + p0 * h], [0, 0], [p0, p0]
            try:
                meta = GstVideo.buffer_get_video_meta(buf)
                if meta is not None and meta.n_planes == len(stride):
                    stride = [int(meta.stride[i]) for i in range(meta.n_planes)]
                    if len(mems) == 1:
                        offset = [offs[0] + int(meta.offset[i]) for i in range(meta.n_planes)]
            except (TypeError, AttributeError, IndexError):
                pass                               # fixed arrays not exposed by this PyGObject: packed layout
            self.next_id += 1
            hdr = json.dumps({"id": self.next_id, "w": w, "h": h, "fourcc": fourcc, "offset": offset, "stride": stride,
                              "plane_fd": planes, "pts": buf.pts}).encode()
            try:
                self.conn.sendmsg([hdr], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))])
                self.held[self.next_id] = sample
            except (BlockingIOError, InterruptedError):
                pass
            except OSError:
                self.conn.close()
                self.conn = None
                self.held.clear()
        return Gst.FlowReturn.OK


def set_focus(dev, pos):
    """focus_absolute on a lens subdev; the fd stays open for the next step"""
    try:
        fd = lens_fds.get(dev)
        if fd is None:
            fd = lens_fds[dev] = os.open(dev, os.O_RDWR | os.O_CLOEXEC)
        fcntl.ioctl(fd, VIDIOC_S_CTRL, struct.pack("Ii", V4L2_CID_FOCUS_ABSOLUTE, int(pos)))
    except OSError as e:
        sys.stderr.write(f"camera-pipe: focus {pos} on {dev}: {e}\n")


WARM_ELEMENTS = ("libcamerasrc", "videorate", "videoscale", "videoconvert", "videoflip", "jpegenc", "fdsink",
                 "tee", "queue", "valve", "videocrop", "appsink", "identity")


def warm():
    """Initialise and wait for the pipeline; returns (description, device provider) or (None, None) on EOF."""
    Gst.init(None)
    for name in WARM_ELEMENTS:          # loads each plugin once
        Gst.ElementFactory.make(name, None)
    prov = None
    f = Gst.DeviceProviderFactory.find("libcameraprovider")
    if f is not None:
        prov = f.get()
        if prov is not None and not prov.start():
            prov = None
    sys.stderr.write("camera-pipe: warm\n")
    sys.stderr.flush()
    line = sys.stdin.readline()
    if not line:
        return None, prov
    try:
        return json.loads(line).get("pipeline"), prov
    except ValueError:
        return None, prov


def main():
    prov = None
    if len(sys.argv) == 2 and sys.argv[1] == "--warm":
        desc, prov = warm()
        if not desc:
            return 0
    elif len(sys.argv) == 2:
        desc = sys.argv[1]
        Gst.init(None)
    else:
        sys.stderr.write("usage: camera-pipe.py 'PIPELINE' | --warm\n")
        return 2
    try:
        pipe = Gst.parse_launch(desc)
    except GLib.Error as e:
        sys.stderr.write(f"ERROR: {e.message}\n")
        return 1
    loop = GLib.MainLoop()
    code = [0]

    def on_message(_bus, msg):
        if msg.type == Gst.MessageType.EOS:
            loop.quit()
        elif msg.type == Gst.MessageType.ERROR:
            err, dbg = msg.parse_error()
            sys.stderr.write(f"ERROR: {err.message} ({(dbg or '').splitlines()[0] if dbg else ''})\n")
            code[0] = 1
            loop.quit()
        return True

    zsl = {"ring": collections.deque(), "keep": 9, "until": 0.0, "dir": None, "n": 0, "done": 0}
    zlock = threading.Lock()

    def write_frame(d, i, data):
        with open(os.path.join(d, "f-%03d.bin" % i), "wb") as f:
            f.write(data)

    def on_raw(sink):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.OK
        with zlock:
            want = zsl["dir"] is not None
            armed = time.monotonic() < zsl["until"]
        if not want and not armed:
            return Gst.FlowReturn.OK
        buf = sample.get_buffer()
        ok, info = buf.map(Gst.MapFlags.READ)
        if not ok:
            return Gst.FlowReturn.OK
        try:
            with zlock:
                if zsl["dir"] is not None:
                    # the ring first (frames from before the tap), then this one
                    while zsl["ring"] and zsl["done"] < zsl["n"]:
                        write_frame(zsl["dir"], zsl["done"], zsl["ring"].popleft())
                        zsl["done"] += 1
                    if zsl["done"] < zsl["n"]:
                        write_frame(zsl["dir"], zsl["done"], info.data)
                        zsl["done"] += 1
                    if zsl["done"] >= zsl["n"]:
                        sys.stderr.write(f"camera-pipe: zsl-done {zsl['dir']} {zsl['done']}\n")
                        sys.stderr.flush()
                        zsl["dir"] = None
                        zsl["ring"].clear()
                        zsl["until"] = 0.0
                else:
                    zsl["ring"].append(bytes(info.data))
                    while len(zsl["ring"]) > zsl["keep"]:
                        zsl["ring"].popleft()
        finally:
            buf.unmap(info)
        return Gst.FlowReturn.OK

    view_sink = pipe.get_by_name("view")
    viewer = None
    if view_sink is not None:
        viewer = ViewServer(view_sink, os.environ.get("PHONE_CAMERA_VIEW_SOCK") or
                            os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-camera-view.sock"))

    # Recordings (camera.mjs recordDesc): an identity named "vskip" in the encoder branch. The first frames of a new
    # libcamera session come out before the software ISP's first white balance and exposure estimate (frame 1 dark
    # and green, frame 2 grey; 2026-11-18, owner: "green-looking glitch for first few frames"), and the player shows
    # the first frame for the whole gap before the video's first timestamp. They are dropped here, before the
    # encoder; the preview branch keeps them.
    vskip = pipe.get_by_name("vskip")
    if vskip is not None:
        left = [VIDEO_SKIP]

        def on_vbuf(_pad, _info):
            if left[0] > 0:
                left[0] -= 1
                return Gst.PadProbeReturn.DROP
            return Gst.PadProbeReturn.REMOVE

        vskip.get_static_pad("sink").add_probe(Gst.PadProbeType.BUFFER, on_vbuf)

    raw = pipe.get_by_name("raw")
    if raw is not None:
        raw.set_property("emit-signals", True)
        raw.connect("new-sample", on_raw)

    def zsl_cmd(z):
        with zlock:
            if "keep" in z:
                zsl["keep"] = max(1, int(z["keep"]))
            if "arm" in z:
                zsl["until"] = time.monotonic() + float(z["arm"])
                if not z["arm"]:
                    zsl["ring"].clear()
            if z.get("dir"):
                zsl["dir"], zsl["n"], zsl["done"] = z["dir"], int(z.get("n", 9)), 0
                # frames in the ring older than the burst needs are dropped
                while len(zsl["ring"]) > zsl["n"]:
                    zsl["ring"].popleft()

    bus = pipe.get_bus()
    bus.add_signal_watch()
    bus.connect("message", on_message)

    def apply(cmd):
        if cmd.get("focus"):
            set_focus(cmd["focus"]["dev"], cmd["focus"]["pos"])
            return False
        if cmd.get("zsl"):
            zsl_cmd(cmd["zsl"])
            return False
        src = pipe.get_by_name(cmd.get("el") or "src")
        for k, v in (cmd.get("set") or {}).items():
            if src is None:
                break
            try:
                if isinstance(v, list):   # array properties (colour-gains): GStreamer's own text form
                    Gst.util_set_object_arg(src, k, "<" + ",".join(str(x) for x in v) + ">")
                else:
                    src.set_property(k, v)
            except (TypeError, ValueError) as e:
                sys.stderr.write(f"camera-pipe: cannot set {k}: {e}\n")
        if cmd.get("eos"):
            pipe.send_event(Gst.Event.new_eos())
        return False

    def reader():
        for line in sys.stdin:
            try:
                cmd = json.loads(line)
            except ValueError:
                continue
            GLib.idle_add(apply, cmd)
        # the server went away (restart, crash): end with EOS, so a recording's mp4mux writes its index, then
        # stop (on_message quits at EOS; the timer if EOS never comes). It used to quit at once and lose the clip (#137 item 1).
        GLib.idle_add(finish)

    def finish():
        pipe.send_event(Gst.Event.new_eos())
        GLib.timeout_add(8000, lambda: (loop.quit(), False)[1])
        return False

    threading.Thread(target=reader, daemon=True).start()
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, 2, lambda: (pipe.send_event(Gst.Event.new_eos()), True)[1])
    # SIGTERM: systemd stopping phone-server signals every process of the unit at once
    GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, 15, finish)

    if pipe.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
        sys.stderr.write("ERROR: could not start the pipeline\n")
        code[0] = 1
    else:
        if prov is not None:            # libcamerasrc holds the camera manager now
            prov.stop()
            prov = None
        loop.run()
    pipe.set_state(Gst.State.NULL)
    if viewer is not None:
        try:
            os.unlink(viewer.path)
        except OSError:
            pass
    sys.stdout.flush()
    return code[0]


if __name__ == "__main__":
    try:
        rc = main()
    except KeyboardInterrupt:
        rc = 0
    sys.stderr.flush()
    os._exit(rc)
