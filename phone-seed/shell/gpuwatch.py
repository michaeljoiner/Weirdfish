"""GPU hang recovery check for phone-shell (issue #540 #454, hw plan H2 step 5).

The GMU sometimes never answers the GX power-up request (Timeout waiting for GMU OOB set GPU_SET); drm/msm's
hangcheck then resets the GPU ("hangcheck recover!" in the kernel log). Hyprland survives that since 0.56.2-6,
but on 2026-10-22 21:37 the screen stayed dead after a recover until the owner held the power key.

phone-shell reads the kernel log (/dev/kmsg; kernel.dmesg_restrict is 0, so the owner's user can) for recover lines.
After one, the next time the screen is on (at once if it is on) it asks Hyprland for a 1x1 screencopy, which needs a
rendered frame. An answer within CHECK_S (2 s) is logged and that is all. No answer: the shell restarts its views
(the same exit as HangMonitor; systemd starts phone-shell again 2 s later and the pages load fresh) instead of
leaving a dead screen. The restart leaves a mark in $XDG_RUNTIME_DIR; the new phone-shell finds it and checks once
more, logging the result without restarting again, so a GPU that stays dead costs one restart, not a loop.
The probe failing for another reason (grim missing, screencopy refused) is logged and never restarts anything.
The lock (phone-locker) is a separate process and is never touched: stopping it would unlock the phone.

No GLib in here: phone-shell passes the clock, the screen state, the probe and the restart (shell/test/gpuwatch_test.py).
Journal lines start with "gpu:".
"""
import json
import os
import re

# drm/msm's recover_worker line, and a marker for checking the whole path on the phone without a GPU fault:
#   echo "phone: gpuwatch self-test (not a GPU fault)" > /dev/kmsg   (root; no "hangcheck" in it, so GPU log greps
#   elsewhere do not count it)
RECOVER = re.compile(r"hangcheck recover|gpuwatch self-test")
CHECK_S = 2.0          # Hyprland must render within this after a recover (or after the screen is lit)
FOLLOW_S = 120.0       # a restart mark younger than this makes the new shell check once more
RESTART_GAP_S = 300.0  # at most one restart per this, whatever the kernel says
MARK = "phone-gpu-recover"


def parse(record):
    """One /dev/kmsg record ("prio,seq,usec,flags;text\\n continuation...") as (seq, seconds, text), or None."""
    head, sep, rest = record.partition(";")
    if not sep:
        return None
    f = head.split(",")
    try:
        seq, usec = int(f[1]), int(f[2])
    except (IndexError, ValueError):
        return None
    return seq, usec / 1e6, rest.split("\n", 1)[0]


class KmsgTail:
    """The kernel log from now on, without blocking: fileno() for a GLib watch, read() for the new lines."""

    def __init__(self, path="/dev/kmsg"):
        self.fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
        os.lseek(self.fd, 0, os.SEEK_END)

    def fileno(self):
        return self.fd

    def read(self):
        out = []
        while True:
            try:
                rec = os.read(self.fd, 8192)
            except BlockingIOError:
                return out
            except BrokenPipeError:     # records overwritten before we got to them: carry on with the next
                continue
            if not rec:
                return out
            p = parse(rec.decode("utf-8", "replace"))
            if p:
                out.append(p)

    def close(self):
        try:
            os.close(self.fd)
        except OSError:
            pass


def probe_result(rc, ms):
    """grim's exit (through `timeout`) as 'ok', 'dead' (no frame within the time) or 'error' (no verdict)."""
    if rc == 0:
        return "ok"
    if rc in (124, 137, -9, -15):
        return "dead"
    return "error"


class RecoverCheck:
    """The policy. env: now() (monotonic s), lit() (screen on), probe(done) (starts the screencopy, calls
    done(rc, ms) later), restart(why), log(text), mark_read() -> dict or None, mark_write(dict), mark_clear()."""

    def __init__(self, env):
        self.env = env
        self.pending = None       # monotonic time of a recover not checked yet
        self.checking = False
        self.follow = False       # this shell was started by our own restart: check once, never restart
        self.last_restart = None
        m = env.mark_read()
        if m and isinstance(m.get("t"), (int, float)) and 0 <= env.now() - m["t"] < FOLLOW_S:
            self.follow = True
            self.last_restart = m["t"]
            self.pending = m.get("recover", m["t"])
            env.log("gpu: started after a restart for a dead screen %.0f s ago; checking that Hyprland renders"
                    % (env.now() - m["t"]))
        elif m:
            env.mark_clear()
        self.maybe_check()

    def on_kernel(self, text):
        if not RECOVER.search(text):
            return
        self.env.log("gpu: kernel GPU recover (%s)%s" % (text.strip()[-80:], "" if self.env.lit() else
                                                          "; checking at the next wake"))
        if self.pending is None:
            self.pending = self.env.now()
        self.maybe_check()

    def on_screen(self):
        self.maybe_check()

    def maybe_check(self):
        if self.pending is None or self.checking or not self.env.lit():
            return
        self.checking = True
        self.env.probe(self.done)

    def done(self, rc, ms):
        self.checking = False
        verdict = probe_result(rc, ms)
        since = self.env.now() - self.pending if self.pending is not None else 0
        self.pending = None
        if verdict == "ok":
            self.env.log("gpu: Hyprland renders (screencopy in %d ms, %.1f s after the recover%s)" % (
                ms, since, ", after the restart" if self.follow else ""))
            if self.follow:
                self.env.mark_clear()
                self.follow = False
            return
        if verdict == "error":
            self.env.log("gpu: render check failed to run (exit %s in %d ms); no verdict, nothing restarted" % (rc, ms))
            if self.follow:
                # the follow-up is over either way: a later recover is a new event and may restart again
                self.env.mark_clear()
                self.follow = False
            return
        if self.follow:
            self.env.log("gpu: still no frame from Hyprland %.1f s after the recover, after a shell restart; "
                         "not restarting again (the GPU likely needs a reboot)" % since)
            self.env.mark_clear()
            self.follow = False
            return
        now = self.env.now()
        if self.last_restart is not None and now - self.last_restart < RESTART_GAP_S:
            self.env.log("gpu: no frame from Hyprland within %.0f s, but the views restarted %.0f s ago; not again"
                         % (CHECK_S, now - self.last_restart))
            return
        self.last_restart = now
        self.env.mark_write({"t": now, "recover": now - since})
        self.env.restart("gpu: no frame from Hyprland within %.0f s after a GPU recover (%.1f s ago): "
                         "restarting the shell views" % (CHECK_S, since))


def mark_path(run_dir):
    return os.path.join(run_dir, MARK)


def mark_read(run_dir):
    try:
        with open(mark_path(run_dir)) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def mark_write(run_dir, m):
    try:
        with open(mark_path(run_dir), "w") as f:
            json.dump(m, f)
    except OSError:
        pass


def mark_clear(run_dir):
    try:
        os.unlink(mark_path(run_dir))
    except OSError:
        pass
