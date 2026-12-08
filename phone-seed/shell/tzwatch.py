# SPDX-License-Identifier: MIT
"""tzwatch: make a long-running Python process follow time zone changes (#350).

glibc reads /etc/localtime once and keeps that zone until tzset() is called explicitly, so time.strftime,
time.localtime and datetime.fromtimestamp in a process that started before setup or Settings changed the zone stay
on the old zone (the status bar showed UTC over apps after setup picked Los Angeles). watch() puts a file monitor on
/etc/localtime (the server's set-timezone replaces that symlink); when the zone it names changes, it calls
time.tzset() and then on_change(zone). Needs a running GLib main loop.
"""
import os
import time

from gi.repository import Gio, GLib

LOCALTIME = "/etc/localtime"


def zone():
    """The zone /etc/localtime names ("America/Los_Angeles"), or "" when it can't be read."""
    try:
        return os.readlink(LOCALTIME).split("zoneinfo/", 1)[-1]
    except OSError:
        return ""


def refresh(last=None):
    """tzset() when the zone differs from last; returns the current zone (cheap: one readlink)."""
    z = zone()
    if z != last:
        time.tzset()
    return z


def watch(on_change=None):
    """Follow /etc/localtime; returns the monitor (keep a reference to it)."""
    state = {"zone": zone(), "pending": 0}

    def settle():
        state["pending"] = 0
        z = refresh(state["zone"])
        if z != state["zone"]:
            state["zone"] = z
            if on_change:
                try:
                    on_change(z)
                except Exception as e:  # noqa: BLE001  a bad callback must not stop the watch
                    print("tzwatch:", e, flush=True)
        return False

    def changed(_mon, _f, _other, _ev):
        # The replace is unlink plus create (or a rename): wait for it to settle, then read once.
        if not state["pending"]:
            state["pending"] = GLib.timeout_add(300, settle)

    mon = Gio.File.new_for_path(LOCALTIME).monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, None)
    mon.connect("changed", changed)
    return mon
