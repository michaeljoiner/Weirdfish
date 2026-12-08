#!/usr/bin/python3
"""accel_evdev: a fast accelerometer as an evdev device for games and SDL (issue #396).

Creates a uinput device "Ovaltine Accelerometer" (INPUT_PROP_ACCELEROMETER, ABS_X/Y/Z in
1/1000 m/s2, resolution 9807 units per g: linux/input.h says accelerometer axes are in units
per g, and readers such as SDL compute g as value/resolution; until 2026-11-14 the resolution
said 1000, which read 9.8 times too much). The SSC stream
(`ssccli --rate RATE`, libssc per-client rate) runs only while something has the event node
open (inotify IN_OPEN / IN_CLOSE on /dev/input/eventN); with no reader nothing runs and the
daemon sleeps in one blocking read. Rate: ACCEL_EVDEV_RATE (default 100 Hz, the SLPI gives
about 98).  Axes are the SSC's Android axes, which is what SDL wants (flat, face up: Z = +9.8);
the proxy's udev mount matrix is not applied.
Gyroscope: ABS_RX/RY/RZ on the same device, the layout the kernel's own motion devices use
(hid-playstation, hid-nintendo), resolution 1000 units per deg/s, range 2000 deg/s, Android axes.
The samples come from phone-gyrod ($XDG_RUNTIME_DIR/phone-gyro.sock, socket activated), connected
only while the node is open; rate GYRO_EVDEV_RATE (default 100 Hz, 0 = no gyro; 200 Hz costs about 23% of a core in all, measured 2026-11-14). If phone-gyrod
is missing the device still carries the accelerometer and the gyro axes stay at 0.
"""
import ctypes, math, os, re, select, signal, socket, struct, subprocess, sys, time
from evdev import ecodes as e

RATE = int(os.environ.get("ACCEL_EVDEV_RATE", "100"))
GYRO_RATE = int(os.environ.get("GYRO_EVDEV_RATE", "100"))
GYRO_SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}", "phone-gyro.sock")
SCALE = 1000                          # value units per m/s2
RES_PER_G = round(SCALE * 9.80665)    # resolution the kernel wants: units per g
GYRO_SCALE = 1000 * 180 / math.pi     # rad/s from phone-gyrod to 1/1000 deg/s
GYRO_REC = struct.Struct("<dfff")     # phone-gyrod fmt=bin: CLOCK_MONOTONIC s, x y z rad/s
LINE = re.compile(r"X=(-?[\d.]+) Y=(-?[\d.]+) Z=(-?[\d.]+)")
IN_OPEN, IN_CLOSE_WRITE, IN_CLOSE_NOWRITE = 0x20, 0x08, 0x10
libc = ctypes.CDLL("libc.so.6", use_errno=True)


class Dev:
    """uinput device made with raw ioctls (the packaged python-evdev UInput has no input properties)."""
    def __init__(self):
        import fcntl
        self.fd = os.open("/dev/uinput", os.O_RDWR | os.O_NONBLOCK)
        f = lambda req, arg=0: fcntl.ioctl(self.fd, req, arg)
        f(0x40045564, e.EV_ABS)                      # UI_SET_EVBIT
        f(0x4004556e, e.INPUT_PROP_ACCELEROMETER)    # UI_SET_PROPBIT
        for code in (e.ABS_X, e.ABS_Y, e.ABS_Z):
            f(0x40045567, code)                      # UI_SET_ABSBIT
            f(0x401c5504, struct.pack("I6i", code, 0, -40 * SCALE, 40 * SCALE, 0, 0, RES_PER_G))  # UI_ABS_SETUP
        for code in (e.ABS_RX, e.ABS_RY, e.ABS_RZ):
            f(0x40045567, code)
            f(0x401c5504, struct.pack("I6i", code, 0, -2000 * SCALE, 2000 * SCALE, 0, 0, SCALE))
        f(0x405c5503, struct.pack("HHHH80sI", 0x06, 0x1d6b, 0x0a10, 1, b"Ovaltine Accelerometer", 0))  # UI_DEV_SETUP
        f(0x5501)                                    # UI_DEV_CREATE
        name = bytearray(64)
        f(0x8040552c, name)                          # UI_GET_SYSNAME
        sysname = bytes(name).split(b"\0")[0].decode()
        self.path = None
        for _ in range(50):
            ev = [d for d in os.listdir(f"/sys/devices/virtual/input/{sysname}") if d.startswith("event")]
            if ev:
                self.path = "/dev/input/" + ev[0]
                break
            time.sleep(0.1)

    def write(self, typ, code, val):
        os.write(self.fd, struct.pack("llHHi", 0, 0, typ, code, val))

    def syn(self):
        self.write(e.EV_SYN, e.SYN_REPORT, 0)

    def close(self):
        import fcntl
        fcntl.ioctl(self.fd, 0x5502)
        os.close(self.fd)


def make_device():
    return Dev()


def main():
    ui = make_device()
    path = ui.path
    ifd = libc.inotify_init1(os.O_CLOEXEC)
    # the node is root-only until udev has applied its rules: retry for a few seconds
    for _ in range(100):
        if libc.inotify_add_watch(ifd, path.encode(), IN_OPEN | IN_CLOSE_WRITE | IN_CLOSE_NOWRITE) >= 0:
            break
        time.sleep(0.1)
    else:
        sys.exit(f"accel_evdev: inotify_add_watch {path} failed, errno {ctypes.get_errno()}")
    readers, proc, gyro, gbuf, gyro_retry = 0, None, None, b"", 0.0
    print(f"accel_evdev: {path}, accel {RATE} Hz, gyro {GYRO_RATE} Hz while opened", flush=True)

    def gyro_stop():
        nonlocal gyro, gbuf
        if gyro:
            gyro.close()
        gyro, gbuf = None, b""

    def gyro_start():
        nonlocal gyro, gyro_retry
        if not GYRO_RATE or gyro or time.monotonic() < gyro_retry:
            return
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.settimeout(2)
            s.connect(GYRO_SOCK)
            s.sendall(f"rate={GYRO_RATE} batch=0 fmt=bin\n".encode())
            s.setblocking(False)
            gyro = s
        except OSError as err:
            s.close()
            gyro_retry = time.monotonic() + 10
            print(f"accel_evdev: no gyro ({GYRO_SOCK}: {err})", flush=True)

    def stop():
        nonlocal proc
        gyro_stop()
        if proc:
            proc.terminate()
            try:
                proc.wait(2)
            except subprocess.TimeoutExpired:
                proc.kill()
            proc = None

    def start():
        nonlocal proc
        proc = subprocess.Popen(["stdbuf", "-oL", "ssccli", "--sensor", "accelerometer", "--rate", str(RATE),
                                 "--timeout", "86400"], stdout=subprocess.PIPE,
                                stderr=None, text=True, bufsize=1)
        gyro_start()

    signal.signal(signal.SIGTERM, lambda *a: sys.exit(0))
    try:
        while True:
            fds = [ifd] + ([proc.stdout] if proc else []) + ([gyro] if gyro else [])
            r, _, _ = select.select(fds, [], [])
            if gyro and gyro in r:
                try:
                    d = gyro.recv(4096)
                except BlockingIOError:
                    d = None
                except OSError:
                    d = b""
                if d == b"":            # phone-gyrod went away: the accelerometer carries on, retry in 10 s
                    gyro_stop()
                    gyro_retry = time.monotonic() + 10
                elif d:
                    gbuf += d
                    n = len(gbuf) // GYRO_REC.size
                    for i in range(n):
                        _, x, y, z = GYRO_REC.unpack_from(gbuf, i * GYRO_REC.size)
                        ui.write(e.EV_ABS, e.ABS_RX, int(x * GYRO_SCALE))
                        ui.write(e.EV_ABS, e.ABS_RY, int(y * GYRO_SCALE))
                        ui.write(e.EV_ABS, e.ABS_RZ, int(z * GYRO_SCALE))
                        ui.syn()
                    gbuf = gbuf[n * GYRO_REC.size:]
            if ifd in r:
                buf = os.read(ifd, 4096)
                off = 0
                while off + 16 <= len(buf):
                    _, mask, _, ln = struct.unpack_from("iIII", buf, off)
                    off += 16 + ln
                    if mask & IN_OPEN:
                        readers += 1
                    elif mask & (IN_CLOSE_WRITE | IN_CLOSE_NOWRITE):
                        readers = max(0, readers - 1)
                if readers and not proc:
                    start()
                elif not readers and proc:
                    stop()
            if proc and proc.stdout in r:
                line = proc.stdout.readline()
                if not line:
                    stop()
                    if readers:
                        time.sleep(1)
                        start()
                    continue
                m = LINE.search(line)
                if m:
                    if readers and not gyro:
                        gyro_start()
                    x, y, z = (float(v) for v in m.groups())
                    # SDL expects Android axes (x right, y up, z out of the screen), as the SSC reports
                    ui.write(e.EV_ABS, e.ABS_X, int(x * SCALE))
                    ui.write(e.EV_ABS, e.ABS_Y, int(y * SCALE))
                    ui.write(e.EV_ABS, e.ABS_Z, int(z * SCALE))
                    ui.syn()
    finally:
        stop()
        ui.close()


if __name__ == "__main__":
    main()
