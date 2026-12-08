#!/usr/bin/python3
"""phone-memd: the phone's app memory manager (user service). Policy lives in memd_policy.py.

  * Maps Hyprland windows to PIDs to app cgroups (user manager, app.slice; see bin/app-run).
    Waydroid's windows map to its LXC payload, one app frozen and thawed through Waydroid's container
    service, never killed (issue #515).
  * Freezes apps that have had no window on a visible workspace for 15 s (cgroup.freeze),
    thaws them the moment a window is focused or someone asks (control socket).
  * Low memory killer: on PSI memory pressure or low MemAvailable it kills the least recently
    used background app cgroup (frozen ones first), one at a time, and remembers it so the
    app switcher can show its last snapshot as "closed, tap to reopen".
  * Screen off (bin/power-key writes $XDG_RUNTIME_DIR/phone-screen, watched with inotify): no app
    counts as visible and background apps freeze after 3 s instead of 15 s, as iOS does at lock.
  * Background apps that keep running (audio, allow list) get background CPU limits: a low
    cpu.weight, cpu.uclamp.max where the kernel has uclamp, and the A510 cores when the cpuset
    controller is delegated. A silent audio stream (an idle Web Audio context) is not audio
    (audio_probe.py samples the output).
  * Windowless apps: an app scope whose last window closed is stopped after 20 s (Steam kept
    running after its window was swiped away); one that never showed a window after 3 min.
  * Leak guard: with the screen off for 10 min, phone-server is restarted if its node process holds
    more than 512 MB of private memory (anon + swap; normally 40 to 60 MB), at most once an hour. The
    shell's web process is limited by WebKit's own memory pressure handler (phone-shell.py).
  * Event driven: poll() on the Hyprland event socket, two PSI triggers on /proc/pressure/memory,
    the screen state file and the control socket. The only timer is the next freeze or stop
    deadline or a 5 s heartbeat (30 s when no app runs or the screen is off).

Control socket $XDG_RUNTIME_DIR/phone-memd.sock: one JSON object per line in, one line out.
  {"cmd":"status"}  {"cmd":"scan"} (fresh audio flags, then status)  {"cmd":"thaw","target":"<cgroup|class|window address>"}  {"cmd":"thaw-recent","n":3}
  {"cmd":"free"}  {"cmd":"set","freeze":true,"allow":["class"],"<threshold>":1}  {"cmd":"forget","id":"k-..."}
  {"cmd":"kill-next"} {"cmd":"check"} (testing)  {"cmd":"reload"}  {"cmd":"hot","level":0-3} (phone-thermald)
  {"cmd":"stop","target":"<window address|class|unit|cgroup>"}: force stop, like swiping an app away
  on Android: kills the app's cgroup and its companion scopes, leaves no "closed" card.
Status is also written to $XDG_RUNTIME_DIR/phone-memd.json after every change (at most once a second).
CLI: memd.py ctl status|thaw X|thaw-recent [N]|free|kill-next|check|stop X|hot N|set key=value ...
"""
import ctypes
import errno
import json
import os
import select
import shlex
import shutil
import socket
import subprocess
import sys
import threading
import time
from collections import deque

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import memd_policy as P  # noqa: E402
import audio_probe as AP  # noqa: E402

RUN = os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid()
CG = "/sys/fs/cgroup"
SOCK = os.path.join(RUN, "phone-memd.sock")
STATUS = os.path.join(RUN, "phone-memd.json")
KILLED_FILE = os.path.join(RUN, "phone-memd-killed.json")
APPS_DIR = os.path.join(RUN, "phone-apps")          # written by bin/app-run: <unit>.cmd = id, command
STATE = os.path.expanduser("~/.local/share/phone")
CONF = os.path.join(STATE, "memd.json")
THUMBS = os.path.join(STATE, "thumbs")
SCREEN = os.path.join(RUN, "phone-screen")
HEARTBEAT = 5.0
IDLE_HEARTBEAT = 30.0
MAX_KILLED = 8
OOM_APP = 300
AUDIO_RESCAN = 30.0       # how often an app kept running by audio is checked again
SILENT_CONFIRM = 20.0     # silent output for this long (two probes) before audio stops counting


def log(*a):
    print("memd:", *a, file=sys.stderr, flush=True)


def read(path, default=""):
    try:
        with open(path) as f:
            return f.read()
    except OSError:
        return default


def write(path, text):
    try:
        with open(path, "w") as f:
            f.write(text)
        return True
    except OSError as e:
        log("write %s: %s" % (path, e))
        return False


def reclaim(path, want):
    """memory.reclaim: EAGAIN means the kernel reclaimed less than asked (a partial success, not
    an error); only a kernel that rejects the swappiness argument (EINVAL) gets the plain form."""
    for arg in ("%d swappiness=200" % want, str(want)):
        try:
            with open(path, "w") as f:
                f.write(arg)
            return True
        except OSError as e:
            if e.errno == errno.EAGAIN:
                return True
            if e.errno != errno.EINVAL:
                log("write %s: %s" % (path, e))
                return False
    return False


def read_int(path):
    try:
        return int(read(path).strip() or 0)
    except ValueError:
        return 0


def typed_ok(k, v):
    """A settings value that has the same type as its default (an int is fine for a float)."""
    d = P.DEFAULTS.get(k)
    if d is None or k == "allow":
        return False
    if isinstance(d, bool):
        return isinstance(v, bool)
    if isinstance(d, (int, float)):
        return isinstance(v, (int, float)) and not isinstance(v, bool)
    return isinstance(v, type(d))


# ---- system numbers ---------------------------------------------------------------------

def meminfo():
    d = {}
    for line in read("/proc/meminfo").splitlines():
        k, _, v = line.partition(":")
        try:
            d[k] = int(v.split()[0]) * 1024
        except (ValueError, IndexError):
            pass
    return d


def psi_memory():
    """{'some': (avg10, total_us), 'full': (...)} from /proc/pressure/memory."""
    out = {}
    for line in read("/proc/pressure/memory").splitlines():
        parts = line.split()
        if not parts:
            continue
        kv = dict(p.split("=", 1) for p in parts[1:] if "=" in p)
        try:
            out[parts[0]] = (float(kv.get("avg10", 0)), int(kv.get("total", 0)))
        except ValueError:
            pass
    return out


def zram_stats():
    base = "/sys/block/zram0"
    mm = read(base + "/mm_stat").split()
    if len(mm) < 3:
        return None
    orig, compr, used = int(mm[0]), int(mm[1]), int(mm[2])
    return {"disksize": read_int(base + "/disksize"), "orig": orig, "compr": compr, "used": used,
            "ratio": round(orig / compr, 2) if compr else None}


# ---- Hyprland -------------------------------------------------------------------------

def hypr_dir():
    sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    base = os.path.join(RUN, "hypr")
    if sig and os.path.isdir(os.path.join(base, sig)):
        return os.path.join(base, sig)
    try:
        subs = [os.path.join(base, d) for d in os.listdir(base)]
        subs = [d for d in subs if os.path.exists(os.path.join(d, ".socket2.sock"))]
        return max(subs, key=os.path.getmtime) if subs else None
    except OSError:
        return None


def hypr_request(d, cmd):
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(1.5)
        s.connect(os.path.join(d, ".socket.sock"))
        s.sendall(cmd.encode())
        chunks = []
        while True:
            b = s.recv(65536)
            if not b:
                break
            chunks.append(b)
        s.close()
        return json.loads(b"".join(chunks) or b"null")
    except (OSError, ValueError):
        return None


def companions(cg):
    """Sibling scopes that belong to the same app. Chromium moves its children (zygotes, GPU,
    network and renderer processes) out of the browser's app-org.chromium.Chromium-<PID>.scope into
    its own app-chrome-<app id>-<PID>.scope, with the browser's PID: freezing only the window's
    cgroup froze the idle browser process and left the renderers running (a YouTube web app in
    the background, screen off: 27 ms CPU a second). Same "-<PID>.scope" suffix = same app."""
    parent, _, leaf = cg.rpartition("/")
    head, dash, tail = leaf.rpartition("-")
    if not dash or not tail.endswith(".scope") or not tail[:-6].isdigit():
        return []
    try:
        names = os.listdir(os.path.join(CG, parent))
    except OSError:
        return []
    return [parent + "/" + n for n in names if n != leaf and n.endswith(dash + tail) and P.managed_cgroup(parent + "/" + n)]


def android_freeze(on):
    """Freeze or thaw Waydroid's container through its own service (root owns the payload cgroup;
    the D-Bus policy lets any user call Freeze/Unfreeze). True when the cgroup now says so."""
    try:
        subprocess.run(["busctl", "--system", "call", "id.waydro.Container", "/ContainerManager",
                        "id.waydro.ContainerManager", "Freeze" if on else "Unfreeze"],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    except (OSError, subprocess.SubprocessError):
        pass
    return read(os.path.join(CG, P.ANDROID_CG, "cgroup.freeze")).strip() == ("1" if on else "0")


def cgroup_of_pid(pid):
    for line in read("/proc/%d/cgroup" % pid).splitlines():
        if line.startswith("0::"):
            return line[3:].strip("/")
    return None


# ---- exemption scans (run only when a freeze or kill is being considered) ------------------

def pw_audio_pids():
    """PIDs with a running PipeWire stream (playback, capture, camera)."""
    pids, ok = set(), False
    try:
        out = subprocess.run(["pw-dump"], capture_output=True, text=True, timeout=3).stdout
        for o in json.loads(out):
            info = o.get("info") or {}
            props = info.get("props") or {}
            if not str(props.get("media.class", "")).startswith("Stream/"):
                continue
            ok = True
            if info.get("state") != "running":
                continue
            for k in ("application.process.id", "pipewire.sec.pid"):
                try:
                    pids.add(int(props[k]))
                except (KeyError, ValueError, TypeError):
                    pass
        return pids
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    try:   # PulseAudio-compatible fallback
        for kind in ("sink-inputs", "source-outputs"):
            out = subprocess.run(["pactl", "-f", "json", "list", kind], capture_output=True, text=True, timeout=3).stdout
            for o in json.loads(out or "[]"):
                if o.get("corked"):
                    continue
                try:
                    pids.add(int(o.get("properties", {}).get("application.process.id")))
                except (TypeError, ValueError):
                    pass
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    return pids


def gather_exempt():
    """The slow half of a scan (pw-dump, the output probe, busctl, /proc): touches no daemon state, so the
    heartbeat's rescan can run it on a worker thread. App cgroups of playback, capture and inhibitor holders."""
    play, cap = AP.streams(video=True)
    if play is None:
        play, cap = pw_audio_pids(), set()

    def cgs(pids):
        out = {P.app_cgroup(c) for c in (cgroup_of_pid(p) for p in pids) if c}
        out.discard(None)
        return out
    return {"playing": bool(play), "heard": AP.audible() if play else None,
            "play": cgs(play), "cap": cgs(cap), "inh": cgs(inhibitor_pids())}


def inhibitor_pids():
    """PIDs holding a logind inhibitor that blocks sleep or idle."""
    pids = set()
    try:
        out = subprocess.run(["busctl", "--system", "--json=short", "call", "org.freedesktop.login1",
                              "/org/freedesktop/login1", "org.freedesktop.login1.Manager", "ListInhibitors"],
                             capture_output=True, text=True, timeout=3).stdout
        for what, _who, _why, _mode, _uid, pid in json.loads(out)["data"][0]:
            if "sleep" in what or "idle" in what:
                pids.add(int(pid))
    except (OSError, ValueError, KeyError, IndexError, TypeError, subprocess.SubprocessError):
        pass
    return pids


class ScreenWatch:
    """inotify on $XDG_RUNTIME_DIR/phone-screen (on, aod, off; a missing file is on). Watches the
    directory so a file created later is seen; only events for that name count."""
    IN_CLOSE_WRITE, IN_MOVED_TO, IN_CREATE = 0x8, 0x80, 0x100

    def __init__(self):
        self.fd = None
        try:
            libc = ctypes.CDLL(None, use_errno=True)
            fd = libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
            if fd < 0:
                raise OSError(ctypes.get_errno(), "inotify_init1")
            wd = libc.inotify_add_watch(fd, RUN.encode(), self.IN_CLOSE_WRITE | self.IN_MOVED_TO | self.IN_CREATE)
            if wd < 0:
                os.close(fd)
                raise OSError(ctypes.get_errno(), "inotify_add_watch")
            self.fd = fd
        except (OSError, AttributeError) as e:
            log("screen watch not available (%s); screen state read on the heartbeat" % e)

    def changed(self):
        """Drain events; True when phone-screen was written."""
        hit = False
        try:
            while True:
                buf = os.read(self.fd, 4096)
                i = 0
                while i + 16 <= len(buf):
                    ln = int.from_bytes(buf[i + 12:i + 16], "little")
                    name = buf[i + 16:i + 16 + ln].split(b"\0", 1)[0]
                    if name == b"phone-screen":
                        hit = True
                    i += 16 + ln
        except BlockingIOError:
            pass
        except OSError:
            pass
        return hit


def screen_off():
    return read(SCREEN).strip() == "off"


# ---- the daemon -------------------------------------------------------------------------

class Memd:
    def __init__(self):
        self.cfg = dict(P.DEFAULTS)
        self.load_conf()
        self.apps = {}              # cgroup -> P.App
        self.wins = {}              # cgroup -> [window dicts]
        self.killed = []            # newest first: {id, key, name, cmd, title, thumb, at, ...}
        self.load_killed()
        self.hdir = None
        self.hconn = None
        self.hbuf = b""
        self.psi_fds = {}           # fd -> "some"|"full"
        self.psi_samples = deque()  # (t, some_us, full_us)
        self.last_kill = None
        self.recheck = None         # monotonic time for a follow-up pressure check
        self.last_status = 0.0
        self.status_dirty = True
        self.scan_at = -99.0
        self.counters = {"freeze": 0, "thaw": 0, "kill": 0, "stop": 0}
        self.reclaim_q = []         # (cgroup, due monotonic time): memory.reclaim jobs (P.reclaim_verdict when due)
        self.reclaim_lock = threading.Lock()
        self.reclaim_cv = threading.Condition(self.reclaim_lock)
        self.reclaim_thread = None
        self.low_reason = None
        self.nums = {}
        self.dead = {}              # cgroup -> monotonic time we killed it (ignored while it winds down)
        self.cfg["screen_off"] = screen_off()
        self.audio_cgs = set()      # app cgroups with an audible (or capturing) stream at the last scan
        self.audio_at = -99.0
        self.silent_since = None    # first silent output probe while streams ran
        # The heartbeat's audio rescan runs its slow half on a worker (#143 item 4); the result comes back through
        # this pipe. scan_gen: a scan started later (a forced one before a freeze) wins over a slower older one.
        self.scan_r, self.scan_w = os.pipe()
        os.set_blocking(self.scan_r, False)
        os.set_blocking(self.scan_w, False)
        self.scan_busy = False
        self.scan_gen = 0
        self.scan_result = None
        self.scopes = {}            # group key -> P.Scope (every app scope on disk, windows or not)
        self.slice = None           # cgroup path of app.slice (from our own cgroup)
        self.cpuset = None          # the cpuset controller is delegated to the user manager
        self.uclamp = None          # cpu.uclamp.max exists (kernel with uclamp)
        self.unmanaged = {}         # window class -> {pid, cgroup}: windows outside app.slice (not frozen)
        self.off_since = time.monotonic() if self.cfg["screen_off"] else None
        self.on_since = None if self.cfg["screen_off"] else time.monotonic()
        self.leak_last = {}         # "server" -> monotonic time of the last restart
        self.leak_nums = {}
        self.browser_trim = {}      # cgroup -> monotonic time memd last asked the browser to discard hidden pages

    # -- settings and persistence --

    def load_conf(self):
        try:
            with open(CONF) as f:
                c = json.load(f)
        except (OSError, ValueError):
            c = {}
        for k, v in c.items():
            if k != "hot" and typed_ok(k, v):
                self.cfg[k] = v
        # typed_ok leaves the allow list out (a list of class names): take the saved one here, or a restart loses it
        allow = c.get("allow") if isinstance(c, dict) else None
        if isinstance(allow, list):
            self.cfg["allow"] = allow
        self.cfg["allow"] = sorted({str(x).lower() for x in self.cfg.get("allow", []) if isinstance(x, str)})

    def save_conf(self):
        os.makedirs(STATE, exist_ok=True)
        tmp = CONF + ".tmp"
        keep = {k: self.cfg[k] for k in self.cfg
                if k in P.DEFAULTS and k != "hot" and self.cfg[k] != P.DEFAULTS[k]}
        if write(tmp, json.dumps(keep, indent=1)):
            os.replace(tmp, CONF)

    def load_killed(self):
        try:
            with open(KILLED_FILE) as f:
                self.killed = [k for k in json.load(f) if isinstance(k, dict) and k.get("id")]
        except (OSError, ValueError):
            self.killed = []
        keep = {k["thumb"] for k in self.killed if k.get("thumb")}
        try:
            for f in os.listdir(THUMBS):
                if f.startswith("k-") and f not in keep:
                    os.remove(os.path.join(THUMBS, f))
        except OSError:
            pass

    def save_killed(self):
        write(KILLED_FILE, json.dumps(self.killed))

    # -- Hyprland sync --

    def connect_hypr(self):
        d = hypr_dir()
        if not d:
            return False
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.connect(os.path.join(d, ".socket2.sock"))
            s.setblocking(False)
        except OSError:
            return False
        self.hdir, self.hconn, self.hbuf = d, s, b""
        log("connected to Hyprland", os.path.basename(d))
        return True

    def sync(self, now):
        """Re-read windows, workspaces and the active window; update app state and thaw at once."""
        d = self.hdir
        clients = hypr_request(d, "j/clients") if d else None
        if clients is None:
            return
        mons = hypr_request(d, "j/monitors") or []
        act = hypr_request(d, "j/activewindow") or {}
        shown = set()
        for m in mons:
            shown.add((m.get("activeWorkspace") or {}).get("id"))
            sp = (m.get("specialWorkspace") or {}).get("id")
            if sp:
                shown.add(sp)
        active_addr = act.get("address")
        live = {(c.get("class") or "") for c in clients}
        for k in [k for k in self.unmanaged if k not in live]:
            del self.unmanaged[k]
        groups = {}
        for c in clients:
            cls = (c.get("class") or "")
            if cls in P.NEVER_CLASSES or c.get("mapped") is False:
                continue
            pid = c.get("pid") or 0
            path = cgroup_of_pid(pid) if pid else None
            cg = P.app_cgroup(path) if path else None
            if not cg and path and pid:
                # launched outside bin/app-run (straight through Hyprland's exec): memd cannot
                # freeze or stop it, so it would run in the background for ever. Say so once.
                if cls not in self.unmanaged:
                    log("unmanaged window %s pid %d in %s (not started through bin/app-run)" % (cls, pid, path))
                self.unmanaged[cls] = {"pid": pid, "cgroup": path}
            if not cg or now - self.dead.get(cg, -99.0) < 15.0:
                continue
            groups.setdefault(cg, []).append(c)
        seen = set()
        for cg, cs in groups.items():
            seen.add(cg)
            cs.sort(key=lambda c: c.get("focusHistoryID", 99))
            key = (cs[0].get("class") or cs[0].get("initialClass") or "").lower()
            a = self.apps.get(cg)
            if a is None:
                leaf = cg.rsplit("/", 1)[-1]
                a = self.apps[cg] = P.App(cg=cg, key=key, unit=leaf, last_used=now,
                                          frozen=read(os.path.join(CG, cg, "cgroup.freeze")).strip() == "1")
                self.discovered(a)
            a.key = key
            a.name = key
            a.extra = companions(cg)
            if a.frozen:            # a companion that appeared after the freeze goes with it
                for x in a.extra:
                    if read(os.path.join(CG, x, "cgroup.freeze")).strip() != "1":
                        write(os.path.join(CG, x, "cgroup.freeze"), "1")
            a.windows = [{"address": c.get("address"), "title": c.get("title", ""), "class": c.get("class", ""),
                          "workspace": (c.get("workspace") or {}).get("id"),
                          "cached": str((c.get("workspace") or {}).get("name") or "").startswith("special:cached")} for c in cs]
            vis = any((c.get("workspace") or {}).get("id") in shown and not c.get("hidden") for c in cs)
            foc = any(c.get("address") == active_addr for c in cs)
            if self.cfg["screen_off"]:      # a dark screen shows nothing: everything is background
                vis = foc = False
            if vis or foc:
                a.visible, a.focused, a.bg_since, a.last_used = vis, foc, None, now
            else:
                if a.visible or a.focused or a.bg_since is None:
                    a.bg_since, a.last_used = now, now
                a.visible = a.focused = False
        for cg in list(self.apps):
            if cg not in seen:
                del self.apps[cg]
        for cg in P.thaw_candidates(self.apps.values()):
            self.thaw(cg, "focus", now)
        self.update_limits()
        self.scan_scopes(now)
        self.status_dirty = True

    def discovered(self, a):
        """First sight of an app cgroup: make its processes the kernel OOM killer's first choice,
        and forget a closed-app card for the same app (it is running again)."""
        for line in ([] if P.is_android(a.cg) else
                      read(os.path.join(CG, a.cg, "cgroup.procs")).split()):   # Android: its container sets it
            path = "/proc/%s/oom_score_adj" % line
            try:
                if int(read(path).strip() or 0) < OOM_APP:
                    write(path, str(OOM_APP))
            except ValueError:
                pass
        for k in [k for k in self.killed if k.get("key") == a.key]:
            self.forget(k["id"])

    # -- freeze, thaw, kill --

    def cgpath(self, cg, name):
        return os.path.join(CG, cg, name)

    def label(self, a):
        return "%s (%s)" % (a.unit, a.key)

    def freeze(self, cg, now, queue_reclaim=True):
        a = self.apps.get(cg)
        if not a:
            return
        if P.is_android(cg):
            if not android_freeze(True):
                return
            a.frozen = True
            self.counters["freeze"] += 1
            log("freeze %s mem=%dMB" % (self.label(a), a.mem >> 20))
            self.status_dirty = True
            return
        a.extra = companions(cg)
        for x in a.extra:          # the workers first, so the browser never waits on a frozen one
            write(self.cgpath(x, "cgroup.freeze"), "1")
        if not write(self.cgpath(cg, "cgroup.freeze"), "1"):
            return
        a.frozen = True
        self.counters["freeze"] += 1
        log("freeze %s mem=%dMB" % (self.label(a), a.mem >> 20))
        self.status_dirty = True
        if queue_reclaim and self.reclaim_enabled():
            self.queue_reclaim(cg, now + (P.RECLAIM_OFF_DELAY if self.cfg["screen_off"] else P.RECLAIM_ON_DELAY))

    def thaw(self, cg, why, now):
        a = self.apps.get(cg)
        if a is None or not a.frozen:
            return
        if P.is_android(cg):
            android_freeze(False)
        else:
            write(self.cgpath(cg, "cgroup.freeze"), "0")
        for x in a.extra:
            write(self.cgpath(x, "cgroup.freeze"), "0")
        a.frozen = False
        if not (a.visible or a.focused):
            a.bg_since = now
        self.counters["thaw"] += 1
        log("thaw %s (%s)" % (self.label(a), why))
        self.status_dirty = True

    def reclaim_enabled(self):
        m = meminfo()
        st = m.get("SwapTotal", 0)
        return st > 0 and m.get("SwapFree", 0) / st > 0.25

    def queue_reclaim(self, cg, due, force=False):
        with self.reclaim_cv:
            self.reclaim_q = [j for j in self.reclaim_q if j[0] != cg] + [(cg, due, force)]
            if self.reclaim_thread is None:
                self.reclaim_thread = threading.Thread(target=self.reclaim_worker, daemon=True)
                self.reclaim_thread.start()
            self.reclaim_cv.notify()

    def reclaim_worker(self):
        """Push frozen apps' memory into zram (memory.reclaim), like Android's cached app compaction, when
        memd_policy.reclaim_verdict says so (or immediately when force=True from prepare-game). One thread at
        SCHED_IDLE (the kernel does the compression in it), idle on a condition when no job waits."""
        try:
            os.sched_setscheduler(0, os.SCHED_IDLE, os.sched_param(0))     # this thread only (Linux)
        except (OSError, AttributeError):
            pass
        while True:
            with self.reclaim_cv:
                while not self.reclaim_q:
                    self.reclaim_cv.wait()
                job = min(self.reclaim_q, key=lambda j: j[1])
                cg, due = job[0], job[1]
                force = job[2] if len(job) > 2 else False
                left = due - time.monotonic()
                if left > 0:
                    self.reclaim_cv.wait(left)
                    continue
                self.reclaim_q.remove(job)
            now = time.monotonic()
            a = self.apps.get(cg)
            if a is None or not a.frozen:
                continue
            if not force:
                m = meminfo()
                avail = m.get("MemAvailable", 0) / max(1, m.get("MemTotal", 1))
                try:
                    v = P.reclaim_verdict(a, list(self.apps.values()), now, self.cfg["screen_off"],
                                          self.on_since, avail, self.cfg.get("reclaim_keep_recent", P.RECLAIM_KEEP_RECENT))
                except RuntimeError:        # the main loop changed the app table meanwhile: look again shortly
                    v = now + 1.0
                if v == "skip":
                    continue
                if v != "go":
                    self.queue_reclaim(cg, v)
                    continue
            for c in [cg] + list(a.extra):
                cur = read_int(self.cgpath(c, "memory.current"))
                want = int(cur * 0.75)
                if want < (8 << 20):
                    continue
                reclaim(self.cgpath(c, "memory.reclaim"), want)
                log("reclaim %s asked %dMB, memory.current %dMB -> %dMB" % (
                    c.rsplit("/", 1)[-1], want >> 20, cur >> 20, read_int(self.cgpath(c, "memory.current")) >> 20))

    def launch_info(self, a):
        base = a.unit.rsplit(".", 1)[0]
        txt = read(os.path.join(APPS_DIR, base + ".cmd"))
        if txt:
            first, _, rest = txt.partition("\n")
            return first.strip(), rest.strip() or None
        return None, None

    def kill(self, cg, reason, now):
        a = self.apps.get(cg)
        if not a or P.is_android(cg):
            return
        # a closed app kept cached (Player, #88): the owner closed it already, so no "closed for memory" card
        cached = P.is_cached(a)
        rec = None
        if not cached:
            app_id, cmd = self.launch_info(a)
            win = a.windows[0] if a.windows else {}
            rec = {"id": "k-%d" % int(time.time() * 1000), "key": a.key, "class": win.get("class") or a.key,
                   "appId": app_id, "cmd": cmd, "title": win.get("title", ""), "at": time.time(),
                   "thumb": None, "mem": a.mem, "reason": reason}
            src = os.path.join(THUMBS, "%s.jpg" % win.get("address", "")) if win.get("address") else None
            if src and os.path.exists(src):
                dst = os.path.join(THUMBS, rec["id"] + ".jpg")
                try:
                    shutil.copyfile(src, dst)
                    rec["thumb"] = rec["id"] + ".jpg"
                except OSError:
                    pass
            self.killed.insert(0, rec)
            for old in self.killed[MAX_KILLED:]:
                self.forget(old["id"], save=False)
            del self.killed[MAX_KILLED:]
            self.save_killed()
        log("kill %s reason=%s mem=%dMB frozen=%s%s" % (self.label(a), reason, a.mem >> 20, a.frozen, " cached" if cached else ""))
        if not write(self.cgpath(cg, "cgroup.kill"), "1"):
            if rec:
                self.forget(rec["id"])
            return
        for x in a.extra:
            write(self.cgpath(x, "cgroup.kill"), "1")
        self.counters["kill"] += 1
        self.last_kill = now
        self.dead[cg] = now
        for k in [k for k, t in self.dead.items() if now - t > 60.0]:
            del self.dead[k]
        del self.apps[cg]
        self.status_dirty = True

    def forget(self, kid, save=True):
        for k in list(self.killed):
            if k["id"] == kid:
                self.killed.remove(k)
                if k.get("thumb"):
                    try:
                        os.remove(os.path.join(THUMBS, k["thumb"]))
                    except OSError:
                        pass
        if save:
            self.save_killed()
            self.status_dirty = True

    # -- periodic work --

    def scan_exempt(self, now, force=False):
        """Refresh the audio and inhibitor flags (spawns pw-dump and busctl, so rate limited).
        Playback only counts while the output is not digital silence (audio_probe.py). Synchronous: the forced scans
        before a freeze or a kill need the answer now."""
        if not force and now - self.scan_at < 3.0:
            return
        self.scan_at = self.audio_at = now
        self.scan_gen += 1
        self.apply_exempt(now, gather_exempt())

    def scan_exempt_async(self, now):
        """The heartbeat's rescan while audio keeps an app running (every AUDIO_RESCAN s with music playing): the
        slow half (pw-dump, pactl, a 0.3 s output probe, busctl; timeouts up to 3 s) on a worker thread, so thaw
        requests and events are not kept waiting behind it (#143 item 4). scan_done applies the result."""
        if self.scan_busy or now - self.scan_at < 3.0:
            return
        self.scan_busy = True
        self.scan_at = self.audio_at = now
        self.scan_gen += 1
        gen = self.scan_gen

        def work():
            try:
                r = gather_exempt()
            except Exception as e:      # never leave scan_busy set
                log("audio scan failed: %r" % e)
                r = None
            self.scan_result = (gen, r)
            try:
                os.write(self.scan_w, b"x")
            except OSError:
                pass
        threading.Thread(target=work, daemon=True).start()

    def scan_done(self, now):
        try:
            os.read(self.scan_r, 64)
        except OSError:
            pass
        res, self.scan_result = self.scan_result, None
        self.scan_busy = False
        if res is None:
            return
        gen, r = res
        if r is not None and gen == self.scan_gen:     # else a later (forced) scan already set the flags
            self.apply_exempt(now, r)
            self.status_dirty = True

    def apply_exempt(self, now, g):
        """The quick half of a scan, on the main loop: daemon state from gather_exempt()'s result."""
        play = g["play"]
        if g["playing"] and self.output_silent(now, g["heard"]):
            play = set()
        capcg = g["cap"]
        audio = play | capcg
        inh = g["inh"]
        self.audio_cgs = audio
        for cg, a in self.apps.items():
            own = {cg, *a.extra}
            a.audio = bool(own & audio)
            a.capture = bool(own & capcg)
            a.inhibit = bool(own & inh)
        for sc in self.scopes.values():
            sc.audio = any(c in audio for c in sc.members)
        self.update_limits()          # a capture (a call) lifts the background limits at once (issue #651)

    def output_silent(self, now, heard):
        """True once the output was digital silence on two probes at least SILENT_CONFIRM apart
        (a gap between songs is not silence for long). heard: AP.audible() from the scan."""
        if heard is None or heard:
            self.silent_since = None
            return False
        if self.silent_since is None:
            self.silent_since = now
            log("output silent while streams run; confirming")
        return now - self.silent_since >= SILENT_CONFIRM

    def audio_rescan_due(self, now):
        """An app or windowless scope is kept running only by audio and was last checked long ago."""
        if now - self.audio_at < AUDIO_RESCAN:
            return False
        return (any(a.audio and not a.frozen and not (a.visible or a.focused) for a in self.apps.values())
                or any(sc.audio for sc in self.scopes.values()))

    # -- background CPU limits --

    def limits_probe(self):
        if self.slice is None:
            mine = cgroup_of_pid(os.getpid()) or ""
            self.slice = mine.rpartition("/")[0] if "/app.slice/" in "/" + mine + "/" else ""
        if self.cpuset is None and self.slice:
            mgr = os.path.dirname(self.slice)
            self.cpuset = "cpuset" in read(os.path.join(CG, mgr, "cgroup.controllers")).split()
            self.uclamp = os.path.exists(os.path.join(CG, self.slice, "cpu.uclamp.max"))
            log("background limits: cpu.weight yes, uclamp %s, cpuset %s" % (
                "yes" if self.uclamp else "no (kernel)", "yes" if self.cpuset else "no (not delegated)"))

    def update_limits(self):
        for a in self.apps.values():
            want = P.wants_limits(a, self.cfg)
            if want != a.limited:
                self.set_limits(a, want)

    def set_limits(self, a, on):
        """Background apps that keep running get a small CPU share, a capped frequency request and
        the little cores; the app in front gets everything back. systemd owns cpu.weight and the
        cpuset, so those go through set-property (in a thread: it is a D-Bus round trip)."""
        self.limits_probe()
        a.limited = on
        cgs = [a.cg] + list(a.extra)
        if self.uclamp:
            for c in cgs:
                write(self.cgpath(c, "cpu.uclamp.max"), "%d.00" % self.cfg["bg_uclamp_max"] if on else "max")
        props = ["CPUWeight=%d" % self.cfg["bg_cpu_weight"] if on else "CPUWeight="]
        if self.cpuset:
            props.append("AllowedCPUs=%s" % self.cfg["bg_cpus"] if on else "AllowedCPUs=")
        units = [c.rsplit("/", 1)[-1] for c in cgs]

        def run():
            for u in units:
                try:
                    subprocess.run(["systemctl", "--user", "set-property", "--runtime", u] + props,
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
                except (OSError, subprocess.SubprocessError):
                    pass
        threading.Thread(target=run, daemon=True).start()
        log("limits %s %s" % ("on" if on else "off", self.label(a)))

    # -- the shared browser: discard hidden pages before a kill (issue #261) --

    def is_browser(self, cg):
        """The shared phone browser: its native messaging host (config/chromium-webapp/bar.py) runs in
        its process tree. Web apps with a profile of their own have no bar and are killed as before."""
        for c in [cg] + companions(cg):
            for pid in read(self.cgpath(c, "cgroup.procs")).split():
                if "chromium-webapp/bar" in read("/proc/%s/cmdline" % pid).replace("\0", " "):
                    return True
        return False

    def trim_browser(self, cg, now):
        """Thaw the browser and ask it (bar socket) to discard its hidden tabs and web apps. True if asked."""
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.settimeout(2.0)
            s.connect(os.path.join(RUN, "phone-browser.sock"))
        except OSError as e:
            log("browser trim: no bar socket (%s)" % e)
            return False
        self.browser_trim[cg] = now
        self.thaw(cg, "low memory: discard hidden pages", now)
        try:
            s.sendall(b'{"discard": true}\n')
            s.recv(16)
        except OSError as e:
            log("browser trim: %s" % e)
        finally:
            s.close()
        a = self.apps.get(cg)
        log("low memory: asked %s to discard its hidden tabs and web apps (%d MB)" % (self.label(a) if a else cg, (a.mem if a else 0) >> 20))
        self.status_dirty = True
        return True

    # -- leak guard --

    def leak_check(self, now):
        """Restart a phone service that grew past its limit while nobody looks (memd_policy.leak_actions)."""
        self.limits_probe()
        if not self.slice:
            return
        off_for = now - self.off_since if self.off_since is not None else None
        # Private memory (RssAnon + VmSwap) of the process itself: the cgroup's memory.current also
        # counts page cache of the model files its helpers read (hundreds of MB, reclaimable) and
        # the helpers themselves, which tripped the old guard with no leak (docs/MEMORY.md).
        def private(cg, comms):
            best = 0
            for pid in read(self.cgpath(self.slice + cg, "cgroup.procs")).split():
                if read("/proc/%s/comm" % pid).strip() not in comms:
                    continue
                kb = 0
                for line in read("/proc/%s/status" % pid).splitlines():
                    if line.startswith(("RssAnon:", "VmSwap:")):
                        kb += int(line.split()[1])
                best = max(best, kb * 1024)
            return best
        server = private("/phone-server.service", ("node", "node-MainThread"))
        webkit = private("/phone-shell.service", ("WebKitWebProces",))   # reported only
        self.leak_nums = {"serverBytes": server, "webkitBytes": webkit}
        for name in P.leak_actions(server, off_for, self.leak_last, now, self.cfg):
            self.leak_last[name] = now
            log("leak guard: phone-server holds %d MB private memory, restarting it" % (server >> 20))
            subprocess.Popen(["systemctl", "--user", "restart", "phone-server.service"],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # -- windowless app scopes --

    def scan_scopes(self, now):
        """Every app scope under app.slice, one P.Scope per app (a browser scope and its companion
        scopes share the -<PID>.scope suffix). Scopes with no window are stopped by stop_headless."""
        self.limits_probe()
        if not self.slice:
            return
        base = os.path.join(CG, self.slice)
        try:
            names = os.listdir(base)
        except OSError:
            return
        windowed = set()
        for a in self.apps.values():
            windowed.add(a.cg)
            windowed.update(a.extra)
        groups = {}
        for n in names:
            if not (n.startswith("app-") and n.endswith(".scope")):
                continue
            cg = self.slice + "/" + n
            if now - self.dead.get(cg, -99.0) < 15.0:
                continue
            if "populated 1" not in read(os.path.join(base, n, "cgroup.events")):
                continue
            _head, dash, tail = n.rpartition("-")
            key = tail if dash and tail[:-6].isdigit() else n
            groups.setdefault(key, []).append(cg)
        for key, cgs in groups.items():
            sc = self.scopes.get(key)
            if sc is None:
                main = min(cgs, key=lambda c: ("/app-chrome-" in c, c))   # the browser's own scope first
                sc = self.scopes[key] = P.Scope(cg=main, unit=main.rsplit("/", 1)[-1], first_seen=now)
            sc.members = cgs
            sc.audio = any(c in self.audio_cgs for c in cgs)
            if any(c in windowed for c in cgs):
                sc.had_window, sc.lost_at = True, None
            elif sc.had_window and sc.lost_at is None:
                sc.lost_at = now
        for key in [k for k in self.scopes if k not in groups]:
            del self.scopes[key]

    def stop_headless(self, now):
        if not P.headless_due(self.scopes.values(), now, self.cfg):
            return
        self.scan_exempt(now, force=True)          # fresh audio flags before stopping anything
        for cg in P.headless_due(self.scopes.values(), now, self.cfg):
            sc = next((x for x in self.scopes.values() if x.cg == cg), None)
            if sc:
                why = "no window for %ds" % (now - (sc.lost_at if sc.lost_at is not None else sc.first_seen))
                self.stop_cgs(sc.members, sc.unit, why, now)

    def stop_cgs(self, cgs, label, why, now):
        """Force stop: kill every cgroup of the app (workers first) and forget it."""
        cgs = sorted(set(cgs), key=lambda c: "/app-chrome-" not in c)
        for c in cgs:
            write(self.cgpath(c, "cgroup.kill"), "1")
            self.dead[c] = now
        keys = set()
        for c in cgs:
            a = self.apps.pop(c, None)
            if a:
                keys.add(a.key)
        for k, sc in list(self.scopes.items()):
            if set(sc.members) & set(cgs):
                del self.scopes[k]
        for k in [k for k in self.killed if k.get("key") in keys]:
            self.forget(k["id"])
        self.counters["stop"] = self.counters.get("stop", 0) + 1
        log("stop %s (%s) cgroups=%d" % (label, why, len(cgs)))
        self.status_dirty = True

    def find_scope(self, target):
        """A windowless app scope by unit name, unit prefix (app-steam) or cgroup path."""
        t = str(target)
        for sc in self.scopes.values():
            for m in sc.members:
                unit = m.rsplit("/", 1)[-1]
                if t in (m, unit) or (t.startswith("app-") and unit.startswith(t + "-")):
                    return sc
        return None

    def update_mem(self):
        for cg, a in self.apps.items():
            a.mem = sum(read_int(self.cgpath(c, "memory.current")) + read_int(self.cgpath(c, "memory.swap.current"))
                        for c in [cg] + list(a.extra))

    def freeze_due(self, now):
        apps = list(self.apps.values())
        if not P.freeze_candidates(apps, now, self.cfg):
            return
        self.scan_exempt(now)
        self.update_mem()
        for cg in P.freeze_candidates(apps, now, self.cfg):
            self.freeze(cg, now)

    def pressure(self, now):
        """(reason or None, numbers). Short-window stall rates keep an old avg10 from causing a second kill."""
        psi = psi_memory()
        some10, some_t = psi.get("some", (0.0, 0))
        full10, full_t = psi.get("full", (0.0, 0))
        self.psi_samples.append((now, some_t, full_t))
        while len(self.psi_samples) > 2 and now - self.psi_samples[1][0] > 6.0:
            self.psi_samples.popleft()
        t0, s0, f0 = self.psi_samples[0]
        if now - t0 >= 1.5:
            span = (now - t0) * 1e6
            some = min(some10, 100.0 * (some_t - s0) / span)
            full = min(full10, 100.0 * (full_t - f0) / span)
        else:
            some, full = some10, full10
        m = meminfo()
        total = m.get("MemTotal", 1)
        st = m.get("SwapTotal", 0)
        avail = m.get("MemAvailable", total) / total
        swapfree = (m.get("SwapFree", 0) / st) if st else None
        self.nums = {"some10": some10, "full10": full10, "some": round(some, 1), "full": round(full, 1),
                     "availFrac": round(avail, 3)}
        return P.memory_low(some, full, avail, swapfree, self.cfg)

    def check_memory(self, now):
        apps = list(self.apps.values())
        reason = self.pressure(now)
        self.low_reason = reason
        if not apps:
            return
        if not reason:
            # Moderate pressure (#292): discard hidden browser tabs before hitting the 10% kill cliff.
            avail = self.nums.get("availFrac")
            if avail is not None and avail < self.cfg.get("browser_trim_avail_frac", 0.20):
                for cg, a in list(self.apps.items()):
                    if P.browser_trim_needed(avail, self.is_browser(cg), a.visible or a.focused,
                                             self.browser_trim.get(cg), now, self.cfg):
                        self.trim_browser(cg, now)
                        break
            return
        self.scan_exempt(now)
        self.update_mem()
        cg = P.pick_victim(apps, self.cfg, now, self.last_kill)
        if cg and P.trim_first(self.is_browser(cg), self.browser_trim.get(cg), now, self.cfg) and self.trim_browser(cg, now):
            self.recheck = now + 5.0             # the discards take about a second; look again after that
        elif cg:
            self.kill(cg, reason, now)
            self.recheck = now + self.cfg["kill_cooldown_s"] + 0.2
        elif self.last_kill is not None and now - self.last_kill < self.cfg["kill_cooldown_s"]:
            self.recheck = self.last_kill + self.cfg["kill_cooldown_s"] + 0.2

    def unload_opencode(self):
        """Ask phone-server to unload OpenCode's ~/phone project when idle (ocBusyCount() == 0; #292)."""
        import urllib.request
        url = os.environ.get("PHONE_API", "http://127.0.0.1:7777") + "/api/agents/unload"
        headers = {"Content-Type": "application/json"}
        try:
            with open(os.path.join(RUN, "phone-api-token")) as f:
                headers["X-Phone-Token"] = f.read().strip()
        except OSError:
            pass
        try:
            req = urllib.request.Request(url, data=b"{}", method="POST", headers=headers)
            with urllib.request.urlopen(req, timeout=2.5) as r:
                return bool(json.loads(r.read() or b"{}").get("unloaded"))
        except Exception:
            return False

    def prepare_game(self, now):
        """Proactively free RAM alongside a Steam game launch (#292): freeze non-Steam background apps right away,
        queue immediate zram reclaim on the background worker (bypassing the recent-app warm tier), and kick off
        browser hidden-tab discard + idle OpenCode ~/phone unload asynchronously so game launch is not blocked."""
        before = meminfo().get("MemAvailable", 0)
        self.scan_exempt(now, force=True)
        self.update_mem()
        trimmed = False
        frozen = 0
        reclaimed = 0
        can_reclaim = self.reclaim_enabled()
        for cg, a in list(self.apps.items()):
            if a.visible or a.focused:
                continue
            if "steam" in a.key.lower() or "app-steam" in a.unit.lower():
                continue
            if self.is_browser(cg) and not trimmed:
                trimmed = self.trim_browser(cg, now)
            if P.exempt_reason(a, self.cfg) or P.no_freeze(a, self.cfg):
                continue
            if not a.frozen:
                self.freeze(cg, now, queue_reclaim=False)
                if a.frozen:
                    frozen += 1
            if a.frozen and can_reclaim and not P.is_android(cg):
                self.queue_reclaim(cg, now, force=True)
                reclaimed += 1
        threading.Thread(target=self.unload_opencode, daemon=True).start()
        log("prepare-game: frozen=%d queued_reclaim=%d trimmedBrowser=%s avail=%dMB" % (
            frozen, reclaimed, trimmed, before >> 20))
        self.status_dirty = True
        return {"ok": True, "frozen": frozen, "reclaimed": reclaimed, "trimmedBrowser": trimmed,
                "availBeforeMB": before >> 20}

    # -- commands --

    def find(self, target):
        if target in self.apps:
            return target
        t = str(target).lower()
        for cg, a in self.apps.items():
            if a.key == t or a.unit == target or any(w["address"] == target for w in a.windows):
                return cg
        return None

    def command(self, req, now):
        cmd = req.get("cmd")
        if cmd == "status":
            return self.status(now)
        if cmd == "scan":                    # fresh audio and inhibitor flags, then status (Close all, #482)
            self.scan_exempt(now, force=True)
            return self.status(now)
        if cmd == "thaw":
            cg = self.find(req.get("target", ""))
            if cg:
                self.thaw(cg, "request", now)
            return {"ok": bool(cg)}
        if cmd in ("thaw-recent", "thaw-all-recent"):
            n = int(req.get("n", self.cfg["recent_thaw_n"]))
            cgs = P.recent_frozen(self.apps.values(), n)
            for cg in cgs:
                self.thaw(cg, "recent", now)
            return {"ok": True, "thawed": len(cgs)}
        if cmd == "free":
            self.scan_exempt(now, force=True)
            kill, skip = P.free_up_list(self.apps.values(), self.cfg)
            freed = 0
            for cg in kill:
                freed += self.apps[cg].mem if cg in self.apps else 0
                self.kill(cg, "free", now)
            return {"ok": True, "killed": len(kill), "skipped": [{"cg": c, "reason": r} for c, r in skip]}
        if cmd == "stop":
            target = req.get("target", "")
            cg = self.find(target)
            if cg and P.is_android(cg):
                return {"ok": False, "error": "Android: close its window (phone-waydroid stop ends the session)"}
            if cg:
                a = self.apps[cg]
                self.stop_cgs([cg] + companions(cg), self.label(a), "request", now)
                return {"ok": True, "stopped": a.unit}
            sc = self.find_scope(target)
            if sc:
                self.stop_cgs(sc.members, sc.unit, "request", now)
                return {"ok": True, "stopped": sc.unit}
            return {"ok": False, "error": "no such app"}
        if cmd == "kill-next":
            self.scan_exempt(now, force=True)
            self.update_mem()
            cg = P.pick_victim(self.apps.values(), self.cfg, now, None)
            if cg:
                self.kill(cg, "manual", now)
            return {"ok": bool(cg)}
        if cmd == "check":                   # testing: one low-memory round now, as a PSI trigger would start
            self.recheck = None
            self.check_memory(now)
            return {"ok": True, "low": self.low_reason}
        if cmd == "prepare-game":            # proactive RAM prep before a Steam game starts (#292)
            return self.prepare_game(now)
        if cmd == "set":
            for k, v in req.items():
                if k == "cmd":
                    continue
                if k == "allow" and isinstance(v, list):
                    self.cfg["allow"] = sorted({str(x).lower() for x in v})
                elif typed_ok(k, v):
                    self.cfg[k] = v
            self.save_conf()
            self.status_dirty = True
            if not self.cfg["freeze"]:       # switching it off thaws everything now
                for cg, a in list(self.apps.items()):
                    self.thaw(cg, "freeze off", now)
            return {"ok": True, "settings": self.settings()}
        if cmd == "hot":
            # phone-thermald: thermal level 0..3. Runtime only (a restart or reboot means cool).
            try:
                lvl = max(0, min(3, int(req.get("level", 0))))
            except (TypeError, ValueError):
                return {"ok": False, "error": "bad level"}
            old, self.cfg["hot"] = self.cfg["hot"], lvl
            if lvl != old:
                log("thermal level %d -> %d" % (old, lvl))
            self.scan_exempt(now, force=True)
            if lvl < old:
                # cooler: bring back what the allow list or an inhibitor would have kept running
                for cg, a in list(self.apps.items()):
                    if a.frozen and P.exempt_reason(a, self.cfg) in ("allowed", "inhibit"):
                        self.thaw(cg, "thermal level %d" % lvl, now)
            self.status_dirty = True
            return {"ok": True, "hot": lvl}
        if cmd == "forget":
            self.forget(str(req.get("id", "")))
            return {"ok": True}
        if cmd == "reload":
            self.load_conf()
            return {"ok": True}
        return {"ok": False, "error": "unknown cmd"}

    def settings(self):
        return {k: self.cfg[k] for k in ("freeze", "allow", "freeze_delay_s", "hot", "screen_off")}

    def status(self, now):
        self.update_mem()
        apps = []
        for cg, a in self.apps.items():
            apps.append({
                "id": a.unit, "cg": cg, "key": a.key, "class": a.key, "windows": a.windows,
                "state": P.state_of(a), "mem": read_int(self.cgpath(cg, "memory.current")),
                "swap": read_int(self.cgpath(cg, "memory.swap.current")),
                "lastUsedAgo": 0 if (a.visible or a.focused) else round(now - a.last_used),
                "exempt": P.exempt_reason(a, self.cfg), "allowed": a.key in self.cfg["allow"], "noFreeze": P.no_freeze(a, self.cfg), "capture": a.capture,
                "audio": a.audio, "inhibit": a.inhibit, "extra": [x.rsplit("/", 1)[-1] for x in a.extra],
                "limited": a.limited,
            })
        headless = [{"unit": sc.unit, "members": [m.rsplit("/", 1)[-1] for m in sc.members],
                     "hadWindow": sc.had_window, "audio": sc.audio, "ageS": round(now - sc.first_seen),
                     "windowlessS": (round(now - sc.lost_at) if sc.lost_at is not None
                                     else (None if sc.had_window else round(now - sc.first_seen)))}
                    for sc in self.scopes.values() if not any(m in self.apps for m in sc.members)]
        m = meminfo()
        return {
            "ok": True, "ts": time.time(), "settings": self.settings(),
            "thresholds": {k: self.cfg[k] for k in self.cfg if k.startswith("kill_") or k == "min_kill_bytes"},
            "mem": {"total": m.get("MemTotal", 0), "available": m.get("MemAvailable", 0),
                    "swapTotal": m.get("SwapTotal", 0), "swapFree": m.get("SwapFree", 0)},
            "zram": zram_stats(), "psi": self.nums, "low": self.low_reason,
            "apps": apps, "killed": self.killed, "counters": self.counters, "headless": headless,
            "limits": {"uclamp": self.uclamp, "cpuset": self.cpuset}, "unmanaged": self.unmanaged,
            "leak": dict(self.leak_nums, last={k: round(now - v) for k, v in self.leak_last.items()}),
        }

    def publish_status(self, now):
        if now - self.last_status < 1.0:
            return
        self.last_status = now
        self.status_dirty = False
        tmp = STATUS + ".tmp"
        if write(tmp, json.dumps(self.status(now))):
            os.replace(tmp, STATUS)

    # -- sockets --

    def open_control(self):
        try:
            os.unlink(SOCK)
        except OSError:
            pass
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.bind(SOCK)
        os.chmod(SOCK, 0o600)
        s.listen(8)
        s.setblocking(False)
        return s

    def open_psi(self):
        for kind, trig in (("some", "some 150000 2000000"), ("full", "full 60000 2000000")):
            fd = None           # per try: a failed second open must not close the first trigger's fd (still polled)
            try:
                fd = os.open("/proc/pressure/memory", os.O_RDWR | os.O_NONBLOCK)
                os.write(fd, trig.encode() + b"\0")
                self.psi_fds[fd] = kind
            except OSError as e:
                log("PSI trigger '%s' not available (%s); using the heartbeat only" % (trig, e))
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass

    def serve(self, srv, now):
        try:
            conn, _ = srv.accept()
        except OSError:
            return
        try:
            conn.settimeout(0.5)
            buf = b""
            while b"\n" not in buf and len(buf) < 65536:
                chunk = conn.recv(4096)
                if not chunk:
                    break
                buf += chunk
            try:
                req = json.loads(buf.split(b"\n")[0] or b"{}")
            except ValueError:
                req = {}
            # A bad request (e.g. {"cmd":"thaw-recent","n":"x"}) or a bug in one command must not end memd: the apps it
            # froze would stay frozen until systemd restarted it (#80). It answers an error and keeps running.
            try:
                out = self.command(req if isinstance(req, dict) else {}, now)
            except Exception as e:  # noqa: BLE001
                log("command %r failed: %s: %s" % (str(req.get("cmd") if isinstance(req, dict) else req)[:40], type(e).__name__, e))
                out = {"ok": False, "error": "%s: %s" % (type(e).__name__, e)}
            conn.sendall(json.dumps(out).encode() + b"\n")
        except OSError:
            pass
        finally:
            conn.close()

    def drain_events(self, now):
        """True when Hyprland events that matter (focus, workspace, windows) arrived."""
        try:
            data = self.hconn.recv(65536)
        except BlockingIOError:
            return False
        except OSError:
            data = b""
        if not data:
            self.hconn.close()
            self.hconn = None
            return False
        self.hbuf += data
        lines = self.hbuf.split(b"\n")
        self.hbuf = lines.pop()
        names = (b"activewindow", b"workspace", b"openwindow", b"closewindow", b"movewindow", b"focusedmon",
                 b"monitor", b"activespecial")
        return any(l.startswith(names) for l in lines)

    def cleanup_cmd_files(self):
        live = {a.unit.rsplit(".", 1)[0] for a in self.apps.values()}
        try:
            for f in os.listdir(APPS_DIR):
                p = os.path.join(APPS_DIR, f)
                if f.endswith(".cmd") and f[:-4] not in live and time.time() - os.path.getmtime(p) > 600:
                    os.remove(p)
        except OSError:
            pass

    def run(self):
        os.makedirs(APPS_DIR, exist_ok=True)
        srv = self.open_control()
        self.open_psi()
        poller = select.poll()
        poller.register(srv.fileno(), select.POLLIN)
        poller.register(self.scan_r, select.POLLIN)
        for fd in self.psi_fds:
            poller.register(fd, select.POLLPRI | select.POLLERR)
        hfd = None
        self.screen = ScreenWatch()
        if self.screen.fd is not None:
            poller.register(self.screen.fd, select.POLLIN)
        next_beat = time.monotonic()
        next_clean = time.monotonic() + 300
        log("started (freeze=%s, allow=%s, psi triggers=%d)" % (self.cfg["freeze"], self.cfg["allow"], len(self.psi_fds)))
        while True:
            now = time.monotonic()
            if self.hconn is None:
                if hfd is not None:
                    try:
                        poller.unregister(hfd)
                    except (KeyError, ValueError):
                        pass
                    hfd = None
                if self.connect_hypr():
                    hfd = self.hconn.fileno()
                    poller.register(hfd, select.POLLIN)
                    self.sync(now)
            deadlines = [next_beat]
            fd_ = P.next_freeze_deadline(self.apps.values(), now, self.cfg)
            if fd_ is not None:
                deadlines.append(now + fd_)
            hd = P.headless_deadline(self.scopes.values(), now, self.cfg)
            if hd is not None:
                deadlines.append(now + hd + 0.05)
            if self.recheck:
                deadlines.append(self.recheck)
            if self.hconn is None:
                deadlines.append(now + 2.0)
            timeout = max(0.0, min(deadlines) - now)
            try:
                events = poller.poll(min(timeout, 60.0) * 1000)
            except InterruptedError:
                continue
            now = time.monotonic()
            resync = False
            check = False
            for fd, ev in events:
                if self.screen.fd is not None and fd == self.screen.fd:
                    if self.screen.changed() and screen_off() != self.cfg["screen_off"]:
                        self.cfg["screen_off"] = screen_off()
                        self.off_since = now if self.cfg["screen_off"] else None
                        self.on_since = None if self.cfg["screen_off"] else now
                        log("screen %s" % ("off" if self.cfg["screen_off"] else "on"))
                        resync = True
                elif fd == srv.fileno():
                    self.serve(srv, now)
                elif fd == self.scan_r:
                    self.scan_done(now)
                elif fd in self.psi_fds:
                    check = True
                elif fd == hfd:
                    resync = self.drain_events(now) or resync
            if resync:
                self.sync(now)
            if check or (self.recheck and now >= self.recheck):
                self.recheck = None
                self.check_memory(now)
            if now >= next_beat:
                if self.screen.fd is None and screen_off() != self.cfg["screen_off"]:
                    self.cfg["screen_off"] = screen_off()
                beat = HEARTBEAT if self.apps and not self.cfg["screen_off"] else IDLE_HEARTBEAT
                next_beat = now + beat
                if self.hconn is not None and self.apps:
                    self.sync(now)           # catches anything an event missed
                else:
                    self.scan_scopes(now)
                if self.audio_rescan_due(now):
                    self.scan_exempt_async(now)
                if self.cfg["screen_off"]:
                    self.leak_check(now)
                if self.apps or self.psi_fds == {}:
                    self.check_memory(now)
                if now >= next_clean:
                    next_clean = now + 300
                    self.cleanup_cmd_files()
                self.status_dirty = True
            self.freeze_due(now)
            self.stop_headless(now)
            if self.status_dirty:
                self.publish_status(now)


def ctl(argv):
    if not argv:
        argv = ["status"]
    req = {"cmd": argv[0]}
    if argv[0] in ("thaw", "stop") and len(argv) > 1:
        req["target"] = argv[1]
    elif argv[0] == "thaw-recent" and len(argv) > 1:
        req["n"] = int(argv[1])
    elif argv[0] == "forget" and len(argv) > 1:
        req["id"] = argv[1]
    elif argv[0] == "hot" and len(argv) > 1:
        req["level"] = int(argv[1])
    elif argv[0] == "set":
        for kv in argv[1:]:
            k, _, v = kv.partition("=")
            try:
                req[k] = json.loads(v)
            except ValueError:
                req[k] = v
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(5)
    s.connect(SOCK)
    s.sendall(json.dumps(req).encode() + b"\n")
    out = b""
    while not out.endswith(b"\n"):
        c = s.recv(65536)
        if not c:
            break
        out += c
    print(json.dumps(json.loads(out), indent=1))


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "ctl":
        ctl(sys.argv[2:])
    else:
        Memd().run()
