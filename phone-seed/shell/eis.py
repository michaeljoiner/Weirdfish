# SPDX-License-Identifier: MIT
# eis.py: gyro-driven electronic image stabilisation for camera recordings, on the GPU.
# camstab lane, 2026-10-30. Design notes: port/eis/README.md.
#
# A recording pipeline that wants EIS carries a GL warp stage named "eis":
#     ... ! glupload ! glcolorconvert ! glshader name=eis ! gldownload ! videoconvert ! ...
# and the program running the pipeline calls eis.attach(pipeline) before PLAYING. attach() installs the shader,
# opens a gyro stream (phone-gyrod, 200 Hz in 33 ms batches: about 4% of a core), and before each frame sets two
# homographies (first and last row of the frame, for the rolling shutter) as shader uniforms. When the pipeline
# stops, detach() (or process exit) closes the gyro stream; phone-gyrod then turns the gyro off.
#
# Model: the camera only rotates (translation is ignored, fine beyond a metre or two). R_actual(t) comes from
# integrating the gyro; the virtual camera follows it through a low-pass (time constant TAU) that is pulled
# toward the actual one whenever the correction would leave the crop margin (ZOOM). For an output pixel p,
#     p_src = K_in * R_actual(t_row)^T * R_virtual * K_out^-1 * p
# with K_out = K_in zoomed by ZOOM. Tunables come from the environment (PHONE_EIS_*), defaults below.
import math, os, socket, struct, threading, time
from collections import deque

ENV = lambda k, d: float(os.environ.get('PHONE_EIS_' + k, d))
TAU = ENV('TAU', 0.6)            # s, smoothing time constant of the virtual camera
TAUV = ENV('TAUV', 0.5)          # s, smoothing of the pan velocity the virtual camera follows (a steady pan has no lag)
ZOOM = ENV('ZOOM', 1.12)         # crop: 12% zoom leaves about 5% margin per side
HFOV = ENV('HFOV', 68.0)         # deg, horizontal FOV of the 1920 crop of the 2048 binned mode (24 mm equiv.)
READOUT = ENV('READOUT', 0.020)  # s, rolling-shutter time from the first to the last row of the frame
TOFF = ENV('TOFF', 0.0)          # s, added to the frame time (exposure centre vs the buffer timestamp)
RS_DIR = ENV('RS_DIR', 1.0)      # 1: texture row 0 is read out first, -1: last
# Gyro (Android device axes) to camera axes (x right in the image, y down, z along the lens), row-major.
# Default for the rear camera with the sensor's long side along the device's y axis; port/eis/eis-cal.py fits it.
AXES = [float(v) for v in os.environ.get('PHONE_EIS_AXES', '0 -1 0  -1 0 0  0 0 -1').split()]

FRAG = """
#ifdef GL_ES
precision highp float;
#endif
varying vec2 v_texcoord;
uniform sampler2D tex;
uniform float a0, a1, a2, a3, a4, a5, a6, a7, a8;
uniform float b0, b1, b2, b3, b4, b5, b6, b7, b8;
uniform float w, h, rs;
vec2 warp(mat3 m, vec2 p) { vec3 q = m * vec3(p, 1.0); return q.xy / q.z; }
void main() {
  vec2 p = v_texcoord * vec2(w, h);
  mat3 ma = mat3(a0, a3, a6, a1, a4, a7, a2, a5, a8);
  mat3 mb = mat3(b0, b3, b6, b1, b4, b7, b2, b5, b8);
  float k = rs > 0.0 ? v_texcoord.y : 1.0 - v_texcoord.y;
  vec2 s = mix(warp(ma, p), warp(mb, p), k) / vec2(w, h);
  gl_FragColor = (s.x < 0.0 || s.y < 0.0 || s.x > 1.0 || s.y > 1.0) ? vec4(0.0, 0.0, 0.0, 1.0) : texture2D(tex, s);
}
"""

# ---- small quaternion and matrix helpers (w, x, y, z) -------------------------------------------------
def qmul(a, b):
    aw, ax, ay, az = a; bw, bx, by, bz = b
    return (aw*bw - ax*bx - ay*by - az*bz, aw*bx + ax*bw + ay*bz - az*by,
            aw*by - ax*bz + ay*bw + az*bx, aw*bz + ax*by - ay*bx + az*bw)

def qnorm(q):
    n = math.sqrt(sum(c * c for c in q)) or 1.0
    return tuple(c / n for c in q)

def qconj(q): return (q[0], -q[1], -q[2], -q[3])

def qexp(wx, wy, wz, dt):
    a = math.sqrt(wx*wx + wy*wy + wz*wz) * dt
    if a < 1e-12: return (1.0, 0.0, 0.0, 0.0)
    s = math.sin(a / 2) / (a / dt)
    return (math.cos(a / 2), wx * s, wy * s, wz * s)

def qnlerp(a, b, t):
    if sum(x * y for x, y in zip(a, b)) < 0: b = tuple(-c for c in b)
    return qnorm(tuple(x + (y - x) * t for x, y in zip(a, b)))

def qangle(q): return 2 * math.acos(min(1.0, abs(q[0])))

def qmat(q):
    w, x, y, z = q
    return [1 - 2*(y*y + z*z), 2*(x*y - w*z), 2*(x*z + w*y),
            2*(x*y + w*z), 1 - 2*(x*x + z*z), 2*(y*z - w*x),
            2*(x*z - w*y), 2*(y*z + w*x), 1 - 2*(x*x + y*y)]

def mmul(a, b):
    return [sum(a[r*3 + k] * b[k*3 + c] for k in range(3)) for r in range(3) for c in range(3)]

def mT(a): return [a[c*3 + r] for r in range(3) for c in range(3)]


class GyroFeed:
    """Reads phone-gyrod in a thread and keeps (t, q) of the device orientation for the last few seconds."""
    def __init__(self, rate=200, batch=33, keep=4.0):
        path = os.path.join(os.environ.get('XDG_RUNTIME_DIR', '/run/user/%d' % os.getuid()), 'phone-gyro.sock')
        self.s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); self.s.connect(path)
        self.s.sendall(b'rate=%d batch=%d fmt=bin\n' % (rate, batch))
        self.hist = deque(); self.keep = keep; self.lock = threading.Lock(); self.q = (1.0, 0.0, 0.0, 0.0)
        self.last = None; self.alive = True; self.n = 0
        self.th = threading.Thread(target=self._run, daemon=True); self.th.start()

    def _run(self):
        buf = b''
        while self.alive:
            try: d = self.s.recv(65536)
            except OSError: break
            if not d: break
            buf += d
            k = len(buf) // 20 * 20
            for i in range(0, k, 20):
                t, wx, wy, wz = struct.unpack_from('<dfff', buf, i)
                if self.last is not None and 0 < t - self.last < 0.1:
                    self.q = qnorm(qmul(self.q, qexp(wx, wy, wz, t - self.last)))
                self.last = t; self.n += 1
                with self.lock:
                    self.hist.append((t, self.q))
                    while self.hist and self.hist[0][0] < t - self.keep: self.hist.popleft()
            buf = buf[k:]

    def at(self, t):
        """Orientation at time t (CLOCK_MONOTONIC s), interpolated; None if out of range."""
        with self.lock:
            h = list(self.hist)
        if len(h) < 2 or t < h[0][0]: return None
        if t >= h[-1][0]: return h[-1][1]   # a little ahead of the newest sample: hold (batched delivery)
        lo, hi = 0, len(h) - 1
        while hi - lo > 1:
            m = (lo + hi) // 2
            if h[m][0] <= t: lo = m
            else: hi = m
        (t0, q0), (t1, q1) = h[lo], h[hi]
        return qnlerp(q0, q1, (t - t0) / (t1 - t0))

    def close(self):
        self.alive = False
        try: self.s.shutdown(socket.SHUT_RDWR)
        except OSError: pass
        self.s.close()


class Stabiliser:
    """Turns frame times into the two shader homographies."""
    def __init__(self, feed, w, h):
        self.feed, self.w, self.h = feed, w, h
        f = (w / 2) / math.tan(math.radians(HFOV) / 2)
        self.K = [f, 0, w / 2, 0, f, h / 2, 0, 0, 1]
        fo = f * ZOOM
        self.Koi = [1 / fo, 0, -w / 2 / fo, 0, 1 / fo, -h / 2 / fo, 0, 0, 1]
        self.A = AXES; self.At = mT(AXES)
        self.virt = None; self.tlast = None; self.qprev = None; self.vel = (0.0, 0.0, 0.0); self.limit = math.atan((ZOOM - 1) / ZOOM * w / 2 / f) * 0.9

    def cam_rot(self, q):   # device orientation -> rotation in camera axes
        return mmul(mmul(self.A, qmat(q)), self.At)

    def update(self, t):
        qa = self.feed.at(t)
        if qa is None: return None
        if self.virt is None: self.virt, self.tlast = qa, t
        dt = max(0.0, min(0.1, t - self.tlast)); self.tlast = t
        if self.qprev is not None and dt > 0:     # world-frame angular velocity of the device, low-passed
            d = qmul(qa, qconj(self.qprev))
            if d[0] < 0: d = tuple(-c for c in d)
            a = qangle(d); n = math.sqrt(d[1]**2 + d[2]**2 + d[3]**2)
            w = tuple(c / n * a / dt for c in d[1:]) if n > 1e-12 else (0.0, 0.0, 0.0)
            k = 1 - math.exp(-dt / TAUV); self.vel = tuple(x + (y - x) * k for x, y in zip(self.vel, w))
        self.qprev = qa
        v = qnorm(qmul(qexp(*self.vel, dt), self.virt)) if dt > 0 else self.virt   # coast along the pan
        v = qnlerp(v, qa, 1 - math.exp(-dt / TAU))
        # keep the correction inside the crop margin
        err = qangle(qmul(qconj(v), qa))
        if err > self.limit: v = qnlerp(v, qa, 1 - self.limit / err)
        self.virt = v
        out = []
        for tr in (t - READOUT / 2, t + READOUT / 2):
            q = self.feed.at(tr) or qa
            R = mmul(mT(self.cam_rot(q)), self.cam_rot(v))    # virtual ray -> actual camera ray
            out.append(mmul(mmul(self.K, R), self.Koi))
        return out


_state = {}

def attach(pipe, name='eis'):
    """Install the warp on the glshader named NAME in PIPE. Returns False (and does nothing) without one."""
    import gi
    gi.require_version('Gst', '1.0')
    from gi.repository import Gst
    el = pipe.get_by_name(name)
    if el is None: return False
    el.set_property('fragment', FRAG)
    try: feed = GyroFeed()
    except OSError as e:
        print('eis: no gyro (%s), recording without stabilisation' % e, flush=True); feed = None
    st = {'feed': feed, 'stab': None, 'frames': 0, 'held': 0, 'pipe': pipe, 'Gst': Gst}
    _state[id(pipe)] = st
    ident = [1.0, 0, 0, 0, 1.0, 0, 0, 0, 1.0]

    def uniforms(a, b, w, h):
        # explicit (float): a Python float set with set_value() becomes a double, which glshader ignores
        v = ['a%d=(float)%.9g' % (i, a[i]) for i in range(9)] + ['b%d=(float)%.9g' % (i, b[i]) for i in range(9)]
        v += ['w=(float)%d' % w, 'h=(float)%d' % h, 'rs=(float)%g' % RS_DIR]
        return Gst.Structure.from_string('uniforms, ' + ', '.join(v))[0]

    def probe(pad, info):
        buf = info.get_buffer()
        if buf is None: return Gst.PadProbeReturn.OK
        if st['stab'] is None:
            caps = pad.get_current_caps()
            if caps is None: return Gst.PadProbeReturn.OK
            s0 = caps.get_structure(0); w, h = s0.get_value('width'), s0.get_value('height')
            st['wh'] = (w, h)
            if feed: st['stab'] = Stabiliser(feed, w, h)
            el.set_property('uniforms', uniforms(ident, ident, w, h))
            if not feed: return Gst.PadProbeReturn.OK
        w, h = st['wh']
        clk = pipe.get_clock()
        if clk is None or buf.pts == Gst.CLOCK_TIME_NONE: return Gst.PadProbeReturn.OK
        # buffer PTS -> pipeline clock -> CLOCK_MONOTONIC (the gyro's clock)
        t = (buf.pts + pipe.get_base_time() - clk.get_time()) / 1e9 + time.monotonic() + TOFF
        hs = st['stab'].update(t)
        st['frames'] += 1
        if hs is None: st['held'] += 1; return Gst.PadProbeReturn.OK
        el.set_property('uniforms', uniforms(hs[0], hs[1], w, h))
        return Gst.PadProbeReturn.OK

    el.get_static_pad('sink').add_probe(Gst.PadProbeType.BUFFER, probe)
    return True

def detach(pipe):
    st = _state.pop(id(pipe), None)
    if st and st['feed']:
        st['feed'].close()
        print('eis: %d frames, %d without gyro data, %d gyro samples' % (st['frames'], st['held'], st['feed'].n), flush=True)
