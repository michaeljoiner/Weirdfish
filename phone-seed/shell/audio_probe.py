"""Who has a running PipeWire stream, and is any of it audible? (phone-memd and phone-idled)

A web page with an idle AudioContext keeps a playback stream "running" while it plays nothing
but zeros. Counted as audio, such a stream kept its app from ever being frozen and the phone from
ever suspending. Real playback is told apart by sampling the default sink's monitor for 0.3 s:
digital silence peaks at 0, quiet music and speech stay well above PEAK_SILENT. The probe runs
only when a playback stream would otherwise keep something awake, and callers rate-limit it.
"""
import json
import os
import select
import subprocess
import time

PEAK_SILENT = 32          # s16 peak; about -60 dBFS
PROBE_MS = 300


def streams(video=False):
    """({playback pids}, {capture pids}) of running PipeWire streams, or (None, None) if unknown.
    Capture is audio capture; with video=True camera streams count as capture too (phone-memd keeps
    an app that records video running; phone-idled holds suspend for audio capture only)."""
    try:
        out = subprocess.run(["pw-dump"], capture_output=True, text=True, timeout=3).stdout
        objs = json.loads(out)
    except (OSError, ValueError, subprocess.SubprocessError):
        return None, None
    play, cap = set(), set()
    for o in objs:
        info = o.get("info") or {}
        props = info.get("props") or {}
        cls = str(props.get("media.class", ""))
        if not cls.startswith("Stream/") or info.get("state") != "running":
            continue
        if props.get("node.name") == "phone-audio-probe":     # our own probe (memd and idled)
            continue
        if cls.startswith("Stream/Input/Video") and not video:
            continue
        dst = cap if cls.startswith("Stream/Input") else play
        for k in ("application.process.id", "pipewire.sec.pid"):
            try:
                dst.add(int(props[k]))
            except (KeyError, ValueError, TypeError):
                pass
    return play, cap


def output_peak(ms=PROBE_MS):
    """Peak sample of the default sink's monitor over `ms`, or None when it cannot be read."""
    env = dict(os.environ)
    env.setdefault("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid())
    try:
        sink = subprocess.run(["pactl", "get-default-sink"], capture_output=True, text=True,
                              timeout=2, env=env).stdout.strip()
        if not sink:
            return None
        # 50 ms skipped at the start (the monitor may begin with stale samples), then `ms` read
        want = 800 + 8000 * ms // 1000 * 2
        p = subprocess.Popen(["pw-record", "--raw", "-P", "stream.capture.sink=true",
                              "-P", "node.name=phone-audio-probe", "--target", sink,
                              "--rate", "8000", "--channels", "1", "--format", "s16", "-"],
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env)
        data = b""
        end = time.monotonic() + ms / 1000 + 1.5
        try:
            fd = p.stdout.fileno()
            while len(data) < want:
                left = end - time.monotonic()
                if left <= 0 or not select.select([fd], [], [], left)[0]:
                    break
                chunk = os.read(fd, want - len(data))
                if not chunk:
                    break
                data += chunk
        finally:
            p.terminate()
            try:
                p.wait(1)
            except subprocess.TimeoutExpired:
                p.kill()
                p.wait()
    except (OSError, subprocess.SubprocessError):
        return None
    data = data[800:want]
    if len(data) < 400:
        return None
    peak = 0
    for i in range(0, len(data) - 1, 2):
        v = int.from_bytes(data[i:i + 2], "little", signed=True)
        if v < 0:
            v = -v
        if v > peak:
            peak = v
    return peak


def audible():
    """True: something is playing sound. False: the output is digital silence. None: unknown."""
    peak = output_peak()
    if peak is None:
        return None
    return peak > PEAK_SILENT
