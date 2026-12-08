#!/usr/bin/python3
# SPDX-License-Identifier: MIT
"""fprint-helper: the phone's fingerprint calls, against fprintd's D-Bus API (net.reactivated.Fprint, system bus).

  fprint-helper status          one JSON line: {available, reason, device, stages, scanType, enrolled:[finger names]}
  fprint-helper enroll FINGER   claim the reader, EnrollStart; one JSON line per EnrollStatus
                                {type:"enroll", result, done, stage, of}; ends on done or a failure. SIGTERM cancels.
  fprint-helper verify          VerifyStart "any"; one line per VerifyStatus {type:"verify", result, done}
  fprint-helper delete FINGER   delete one enrolled finger, or "all". fprintd 1.94 may lack the per-finger call
                                (then {ok:false, error:"unsupported"} and only "all" works)
Nothing here touches the sensor itself: that is fpjvd and its backend (docs/SECURITY.md, docs/FINGERPRINT-BACKEND.md).
fpjvd also has org.phone.Fpjvd (Finger: the spot is lit, capture now; MaxPrints); the server calls Finger, not this helper.
"""
import json
import os
import pwd
import signal
import sys

import gi

from gi.repository import Gio, GLib  # noqa: E402

try:
    from gi.repository import GLibUnix
    unix_signal_add = GLibUnix.signal_add
except (ImportError, AttributeError):       # older PyGObject, or a GLibUnix typelib without signal_add (Ubuntu 24.04)
    unix_signal_add = GLib.unix_signal_add

BUS = "net.reactivated.Fprint"
USER = os.environ.get("USER") or pwd.getpwuid(os.getuid()).pw_name


def out(o):
    print(json.dumps(o), flush=True)


def system():
    return Gio.bus_get_sync(Gio.BusType.SYSTEM, None)


def call(bus, path, iface, method, args=None, sig=None, timeout=5000):
    return bus.call_sync(BUS, path, iface, method, GLib.Variant(sig, args) if sig else None, None,
                         Gio.DBusCallFlags.NONE, timeout, None)


def default_device(bus):
    r = call(bus, "/net/reactivated/Fprint/Manager", "net.reactivated.Fprint.Manager", "GetDefaultDevice")
    return r.unpack()[0]


def props(bus, path):
    r = bus.call_sync(BUS, path, "org.freedesktop.DBus.Properties", "GetAll", GLib.Variant("(s)", ("net.reactivated.Fprint.Device",)),
                      None, Gio.DBusCallFlags.NONE, 5000, None)
    return r.unpack()[0]


def max_prints(bus):
    """fpjvd's own property (the backend's template limit); fprintd has none, so a missing answer means "unknown"."""
    try:
        r = bus.call_sync(BUS, "/org/phone/Fpjvd", "org.freedesktop.DBus.Properties", "Get",
                          GLib.Variant("(ss)", ("org.phone.Fpjvd", "MaxPrints")), None, Gio.DBusCallFlags.NONE, 3000, None)
        return int(r.unpack()[0])
    except GLib.Error:
        return None


def status():
    try:
        bus = system()
        dev = default_device(bus)
    except GLib.Error as e:
        msg = e.message
        if "ServiceUnknown" in msg or "not provided" in msg or "NameHasNoOwner" in msg:
            return {"available": False, "reason": "fprintd is not installed"}
        if "NoSuchDevice" in msg:
            return {"available": False, "reason": "no fingerprint reader found by fprintd (the JV0301 has no libfprint driver yet)"}
        return {"available": False, "reason": msg.split(":")[-1].strip()}
    p = props(bus, dev)
    enrolled = []
    try:
        r = call(bus, dev, "net.reactivated.Fprint.Device", "ListEnrolledFingers", (USER,), "(s)")
        enrolled = list(r.unpack()[0])
    except GLib.Error as e:
        if "NoEnrolledPrints" not in e.message:
            return {"available": False, "reason": e.message.split(":")[-1].strip()}
    st = {"available": True, "device": p.get("name"), "stages": p.get("num-enroll-stages"), "scanType": p.get("scan-type"), "enrolled": enrolled}
    mx = max_prints(bus)
    if mx:
        st["max"] = mx
    return st


def stream(kind, finger=None):
    bus = system()
    dev = default_device(bus)
    iface = "net.reactivated.Fprint.Device"
    loop = GLib.MainLoop()
    state = {"stage": 0, "of": int(props(bus, dev).get("num-enroll-stages") or 5)}
    # Status signals count only from the process that owns the name now (fpjvd, root by bus policy). Anyone on the
    # bus may send a unicast signal with the right path and member; its sender is its own unique name, so it is
    # dropped here. A daemon restart mid-operation changes the owner: those signals are dropped too (fail closed).
    owner = bus.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus", "GetNameOwner",
                          GLib.Variant("(s)", (BUS,)), None, Gio.DBusCallFlags.NONE, 3000, None).unpack()[0]
    call(bus, dev, iface, "Claim", (USER,), "(s)")

    def finish(*_):
        try:
            call(bus, dev, iface, "EnrollStop" if kind == "enroll" else "VerifyStop")
        except GLib.Error:
            pass
        try:
            call(bus, dev, iface, "Release")
        except GLib.Error:
            pass
        loop.quit()

    timer = [0]

    def rearm():
        # 60 s with no answer ends it; each answer starts the 60 s again (an enrol takes about 20 touches)
        if timer[0]:
            GLib.source_remove(timer[0])
        timer[0] = GLib.timeout_add_seconds(60, lambda: (timer.__setitem__(0, 0), finish(), False)[2])

    def on_signal(_c, sender, _p, _i, name, params):
        if sender != owner:
            print("fprint-helper: dropped a %s signal from %s (not the fprint daemon)" % (name, sender), file=sys.stderr, flush=True)
            return
        if name in ("EnrollStatus", "VerifyStatus"):
            rearm()
        if name == "EnrollStatus" and kind == "enroll":
            result, done = params.unpack()
            try:    # the stage count is known once the sensor has opened, which is after the first start
                state["of"] = int(props(bus, dev).get("num-enroll-stages") or state["of"])
            except GLib.Error:
                pass
            if result == "enroll-stage-passed":
                state["stage"] += 1
            elif result == "enroll-completed":
                state["stage"] = state["of"]
            out({"type": "enroll", "result": result, "done": bool(done), "stage": state["stage"], "of": state["of"]})
            if done:
                finish()
        elif name == "VerifyStatus" and kind == "verify":
            result, done = params.unpack()
            out({"type": "verify", "result": result, "done": bool(done)})
            if done:
                finish()

    bus.signal_subscribe(BUS, iface, None, dev, None, Gio.DBusSignalFlags.NONE, on_signal)
    for s in (signal.SIGTERM, signal.SIGINT):
        unix_signal_add(GLib.PRIORITY_HIGH, s, lambda: (finish(), False)[1])
    if kind == "enroll":
        call(bus, dev, iface, "EnrollStart", (finger,), "(s)")
    else:
        call(bus, dev, iface, "VerifyStart", ("any",), "(s)")
    rearm()
    loop.run()


def delete(finger):
    bus = system()
    iface0 = "net.reactivated.Fprint.Device"
    dev = default_device(bus)
    iface = "net.reactivated.Fprint.Device"
    call(bus, dev, iface, "Claim", (USER,), "(s)")
    try:
        try:
            if finger == "all":
                call(bus, dev, iface, "DeleteEnrolledFingers2")
            else:
                call(bus, dev, iface, "DeleteEnrolledFinger", (finger,), "(s)")
        except GLib.Error as e:
            if "UnknownMethod" in e.message:
                out({"ok": False, "error": "unsupported"})
                return
            raise
        out({"ok": True})
    finally:
        call(bus, dev, iface, "Release")


def serve():
    """Resident JSON-lines mode (--serve): keeps one system D-Bus connection open so status, verify, enroll, cancel,
    delete and FingerAt run in <2 ms with zero Python/busctl spawn overhead (#293)."""
    bus = system()
    iface = "net.reactivated.Fprint.Device"
    loop = GLib.MainLoop()
    cur = {"kind": None, "dev": None, "owner": None, "stage": 0, "of": 5, "timer": 0, "claimed": False}

    def clear_timer():
        if cur["timer"]:
            GLib.source_remove(cur["timer"])
            cur["timer"] = 0

    def finish(emit_closed=True):
        clear_timer()
        kind, dev, claimed = cur["kind"], cur["dev"], cur["claimed"]
        cur.update(kind=None, dev=None, owner=None, claimed=False)
        if dev and claimed:
            if kind:
                try:
                    call(bus, dev, iface, "EnrollStop" if kind == "enroll" else "VerifyStop")
                except GLib.Error:
                    pass
            try:
                call(bus, dev, iface, "Release")
            except GLib.Error:
                pass
        if emit_closed and kind:
            out({"ev": "closed", "kind": kind})

    def rearm():
        clear_timer()
        cur["timer"] = GLib.timeout_add_seconds(60, lambda: (cur.__setitem__("timer", 0), finish(True), False)[2])

    def on_signal(_c, sender, path, _i, name, params):
        if not cur["kind"] or path != cur["dev"]:
            return
        if sender != cur["owner"]:
            print("fprint-helper: dropped a %s signal from %s (not the fprint daemon)" % (name, sender), file=sys.stderr, flush=True)
            return
        if name in ("EnrollStatus", "VerifyStatus"):
            rearm()
        if name == "EnrollStatus" and cur["kind"] == "enroll":
            result, done = params.unpack()
            try:
                cur["of"] = int(props(bus, cur["dev"]).get("num-enroll-stages") or cur["of"])
            except GLib.Error:
                pass
            if result == "enroll-stage-passed":
                cur["stage"] += 1
            elif result == "enroll-completed":
                cur["stage"] = cur["of"]
            out({"ev": "enroll", "type": "enroll", "result": result, "done": bool(done), "stage": cur["stage"], "of": cur["of"]})
            if done:
                finish(True)
        elif name == "VerifyStatus" and cur["kind"] == "verify":
            result, done = params.unpack()
            out({"ev": "verify", "type": "verify", "result": result, "done": bool(done)})
            if done:
                finish(True)

    bus.signal_subscribe(BUS, iface, None, None, None, Gio.DBusSignalFlags.NONE, on_signal)

    def handle_line(raw):
        try:
            q = json.loads(raw)
        except Exception:
            return
        rid = q.get("id")
        op = q.get("op")
        try:
            if op == "status":
                out({"reply": rid, **status()})
            elif op == "cancel":
                finish(True)
                out({"reply": rid, "ok": True})
            elif op == "finger":
                x, y = q.get("x"), q.get("y")
                at = isinstance(x, int) and isinstance(y, int) and 0 < x < 1080 and 0 < y < 2412
                method = "FingerAt" if at else "Finger"
                var = GLib.Variant("(qq)", (x, y)) if at else None

                def done_finger(b, res, _id=rid):
                    try:
                        r = b.call_finish(res)
                        out({"reply": _id, "sent": bool(r.unpack()[0])})
                    except GLib.Error:
                        out({"reply": _id, "sent": False})

                bus.call(BUS, "/org/phone/Fpjvd", "org.phone.Fpjvd", method, var, None,
                         Gio.DBusCallFlags.NONE, 4000, None, done_finger)
            elif op in ("verify", "enroll"):
                if cur["kind"]:
                    out({"reply": rid, "ok": False, "error": "the reader is busy"})
                    return
                dev = default_device(bus)
                owner = bus.call_sync("org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
                                      "GetNameOwner", GLib.Variant("(s)", (BUS,)), None, Gio.DBusCallFlags.NONE, 3000, None).unpack()[0]
                of = int(props(bus, dev).get("num-enroll-stages") or 5)
                call(bus, dev, iface, "Claim", (USER,), "(s)")
                cur.update(kind=op, dev=dev, owner=owner, stage=0, of=of, claimed=True)
                try:
                    if op == "enroll":
                        call(bus, dev, iface, "EnrollStart", (q.get("finger", ""),), "(s)")
                    else:
                        call(bus, dev, iface, "VerifyStart", ("any",), "(s)")
                except GLib.Error:
                    finish(False)
                    raise
                rearm()
                out({"reply": rid, "ok": True})
            elif op == "delete":
                if cur["kind"]:
                    finish(True)
                dev = default_device(bus)
                finger = q.get("finger", "")
                call(bus, dev, iface, "Claim", (USER,), "(s)")
                try:
                    try:
                        if finger == "all":
                            call(bus, dev, iface, "DeleteEnrolledFingers2")
                        else:
                            call(bus, dev, iface, "DeleteEnrolledFinger", (finger,), "(s)")
                    except GLib.Error as e:
                        if "UnknownMethod" in e.message:
                            out({"reply": rid, "ok": False, "error": "unsupported"})
                            return
                        raise
                    out({"reply": rid, "ok": True})
                finally:
                    try:
                        call(bus, dev, iface, "Release")
                    except GLib.Error:
                        pass
            else:
                out({"reply": rid, "ok": False, "error": "unknown op"})
        except GLib.Error as e:
            out({"reply": rid, "ok": False, "error": e.message.split(":")[-1].strip()})

    buf = [""]
    os.set_blocking(0, False)

    def on_stdin(_fd, cond):
        if cond & (GLib.IO_IN | GLib.IO_HUP):
            try:
                chunk = os.read(0, 8192)
            except BlockingIOError:
                return True
            if not chunk:
                finish(False)
                loop.quit()
                return False
            buf[0] += chunk.decode("utf-8", "replace")
            while "\n" in buf[0]:
                line, buf[0] = buf[0].split("\n", 1)
                if line.strip():
                    handle_line(line)
        if cond & (GLib.IO_ERR | GLib.IO_NVAL):
            finish(False)
            loop.quit()
            return False
        return True

    GLib.io_add_watch(0, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)
    for s in (signal.SIGTERM, signal.SIGINT):
        unix_signal_add(GLib.PRIORITY_HIGH, s, lambda: (finish(False), loop.quit(), False)[2])
    loop.run()


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    try:
        if cmd == "--serve":
            serve()
        elif cmd == "status":
            out(status())
        elif cmd == "enroll" and len(sys.argv) > 2:
            stream("enroll", sys.argv[2])
        elif cmd == "verify":
            stream("verify")
        elif cmd == "delete" and len(sys.argv) > 2:
            delete(sys.argv[2])
        else:
            sys.exit(__doc__)
    except GLib.Error as e:
        out({"type": cmd, "ok": False, "error": e.message.split(":")[-1].strip()})
        sys.exit(1)
