# SPDX-License-Identifier: MIT
# guard.py: the checks every tool that injects input on the phone runs first (phone-touch, phone-key, test scripts).
# Written after two slips on 2026-11-04 (passcode lane): synthetic swipes that landed in the middle of the owner's
# fingerprint session, then on the unlocked home screen. A tool that injects input refuses unless
#   1. the caller holds phone-lock: tools/phone-lock on the Mac writes /run/phone-lock/lease (holder, minutes) when it
#      takes the lock and removes it on release; --holder NAME (or PHONE_LOCK_HOLDER) must match it, unexpired;
#   2. the owner is idle: no interrupt from the real touch controller or the power key for IDLE seconds (default 3)
#      right before the first event, and none between events (a real touch aborts at once, with the finger lifted);
#   3. --expect locked|unlocked|any matches the live /api/status "locked", right before the first event and every
#      100 ms while the gesture runs (a change aborts it).
# Every attempt, refused or sent, is one line in /var/log/phone-input.log (time, holder, expect, live state, what).
# Paths and the API come from the environment so tests run against stubs (guard_test.py): PHONE_INPUT_LEASE,
# PHONE_INPUT_IRQ, PHONE_INPUT_LOG, PHONE_INPUT_API, PHONE_INPUT_HEADER.
import json
import os
import re
import threading
import time
import urllib.request

LEASE = os.environ.get("PHONE_INPUT_LEASE", "/run/phone-lock/lease")
IRQ = os.environ.get("PHONE_INPUT_IRQ", "/proc/interrupts")
LOG = os.environ.get("PHONE_INPUT_LOG", "/var/log/phone-input.log")
API = os.environ.get("PHONE_INPUT_API", "http://127.0.0.1:7777")
HEADER = os.environ.get("PHONE_INPUT_HEADER", "/run/user/1000/phone-api-header")
REAL = re.compile(r"synaptics-tcm|pwrkey|kpdpwr")
EXIT_REFUSED = 77


class Refused(Exception):
    pass


def real_input_count():
    """Interrupts so far from the real panel's touch controller and the power key (synthetic input raises none)."""
    n = 0
    try:
        with open(IRQ) as f:
            for line in f:
                if REAL.search(line):
                    n += sum(int(t) for t in line.split()[1:] if t.isdigit())
    except OSError as e:
        raise Refused(f"cannot read {IRQ}: {e}")
    return n


def lease():
    """(holder, seconds left) from the lease phone-lock wrote, or None. The phone's own clock is used (the file's
    mtime plus its minutes), so a Mac whose clock differs cannot make a lease look live."""
    try:
        st = os.stat(LEASE)
        with open(LEASE) as f:
            d = json.load(f)
        left = st.st_mtime + float(d.get("max", 0)) * 60 - time.time()
        return str(d.get("holder", "")), left
    except (OSError, ValueError, TypeError):
        return None


def live_locked():
    """True or False from /api/status, or None when the server does not answer (then only --expect any passes)."""
    req = urllib.request.Request(API + "/api/status")
    try:
        with open(HEADER) as f:
            for line in f:
                k, _, v = line.strip().partition(":")
                if k and v:
                    req.add_header(k.strip(), v.strip())
    except OSError:
        pass
    try:
        with urllib.request.urlopen(req, timeout=2) as r:
            v = json.load(r).get("locked")
            return v if isinstance(v, bool) else None
    except Exception:
        return None


def state_name(v):
    return "locked" if v is True else "unlocked" if v is False else "unknown"


class Guard:
    def __init__(self, tool, holder, expect, what, idle=None):
        self.tool, self.holder, self.expect, self.what = tool, holder or "", expect or "", what
        self.idle = float(os.environ.get("PHONE_INPUT_IDLE", "3")) if idle is None else idle
        self.live = None
        self.base = None
        self.abort = None          # the reason, once something changed while the gesture runs
        self._stop = threading.Event()
        self._t = None

    def log(self, outcome):
        line = "%s %s holder=%s expect=%s live=%s %s: %s\n" % (time.strftime("%Y-%m-%dT%H:%M:%S%z"), self.tool, self.holder or "-",
                                                             self.expect or "-", state_name(self.live), self.what, outcome)
        try:
            with open(LOG, "a") as f:
                f.write(line)
        except OSError:
            pass

    def refuse(self, why):
        self.log("REFUSED " + why)
        raise Refused(why)

    def check(self):
        """All three checks, right before the first event. Raises Refused (logged) when one fails."""
        if self.expect not in ("locked", "unlocked", "any"):
            self.refuse("--expect locked|unlocked|any is required")
        if not self.holder:
            self.refuse("--holder NAME (the phone-lock name you hold) is required")
        ls = lease()
        if ls is None:
            self.refuse("no phone-lock lease on the phone (take the lock with tools/phone-lock first)")
        if ls[0] != self.holder:
            self.refuse(f"phone-lock is held by {ls[0] or 'nobody'}, not {self.holder}")
        if ls[1] <= 0:
            self.refuse(f"the lease of {ls[0]} has expired")
        a = real_input_count()
        time.sleep(self.idle)
        b = real_input_count()
        if b != a:
            self.refuse(f"the owner is using the phone ({b - a} touch or key interrupts in {self.idle:g} s)")
        self.base = b
        self.live = live_locked()
        if self.expect != "any" and state_name(self.live) != self.expect:
            self.refuse(f"expected {self.expect}, the phone is {state_name(self.live)}")
        self.log("ok")

    def start_watch(self):
        """Watch the lock state every 100 ms while the gesture runs; still_ok() reads the result."""
        if self.expect == "any":
            return
        def run():
            while not self._stop.wait(0.1):
                v = live_locked()
                if state_name(v) != self.expect:
                    self.abort = f"the phone became {state_name(v)} during the gesture"
                    return
        self._t = threading.Thread(target=run, daemon=True)
        self._t.start()

    def still_ok(self):
        """Between events: False (and logged once) if a real touch came or the lock state changed."""
        if self.abort is None and self.base is not None:
            try:
                n = real_input_count()
            except Refused as e:
                n, self.abort = self.base, str(e)
            if n != self.base:
                self.abort = f"a real touch or key ({n - self.base} interrupts) during the gesture"
        if self.abort is not None:
            if not getattr(self, "_logged_abort", False):
                self._logged_abort = True
                self.log("ABORTED " + self.abort)
            return False
        return True

    def done(self):
        self._stop.set()
        if self.abort is None:
            self.log("sent")


def take_flags(argv):
    """Strips --holder NAME and --expect X from argv; returns (holder, expect, rest). The env gives defaults."""
    holder, expect, rest = os.environ.get("PHONE_LOCK_HOLDER", ""), os.environ.get("PHONE_INPUT_EXPECT", ""), []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a in ("--holder", "--expect") and i + 1 < len(argv):
            if a == "--holder":
                holder = argv[i + 1]
            else:
                expect = argv[i + 1]
            i += 2
            continue
        if a.startswith("--holder="):
            holder = a.split("=", 1)[1]
        elif a.startswith("--expect="):
            expect = a.split("=", 1)[1]
        else:
            rest.append(a)
        i += 1
    return holder, expect, rest
