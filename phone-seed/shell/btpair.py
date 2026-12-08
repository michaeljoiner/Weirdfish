#!/usr/bin/env python3
"""Pair one Bluetooth device, with a pairing agent that talks to Settings (issue #1090, board #304).

    python3 shell/btpair.py MAC [TIMEOUT_S]
    python3 shell/btpair.py --listen        stay registered for requests a device starts (see listen())

shell/bluetooth.mjs runs this for the length of one Pair() call. It registers a KeyboardDisplay agent as the default,
answers only for the device the owner tapped Pair on, refuses every other request, and unregisters when it ends.

Events, one JSON object per line on stdout:
    {"ev":"start"}                          Pair() was sent
    {"ev":"confirm","passkey":"123456"}     both sides show this number: answer yes or no
    {"ev":"show","passkey":"123456","entered":2}   type this on the device (a keyboard), entered = digits so far
    {"ev":"ask","kind":"pin"|"passkey"}     the device wants a code typed here: answer "code <text>"
    {"ev":"paired"}                         done (also when it was paired already)
    {"ev":"error","code":"AuthenticationFailed","text":"..."}
Answers, one per line on stdin: "yes", "no", "code 0000", "cancel".
Exit 0 when paired. (bluetoothctl --agent registers no agent in its non-interactive mode, checked on 5.87.)
"""
import json
import re
import sys

from gi.repository import Gio, GLib

AGENT_PATH = "/phone/btpair/agent"
XML = """<node><interface name="org.bluez.Agent1">
<method name="Release"/>
<method name="RequestPinCode"><arg type="o" direction="in"/><arg type="s" direction="out"/></method>
<method name="DisplayPinCode"><arg type="o" direction="in"/><arg type="s" direction="in"/></method>
<method name="RequestPasskey"><arg type="o" direction="in"/><arg type="u" direction="out"/></method>
<method name="DisplayPasskey"><arg type="o" direction="in"/><arg type="u" direction="in"/><arg type="q" direction="in"/></method>
<method name="RequestConfirmation"><arg type="o" direction="in"/><arg type="u" direction="in"/></method>
<method name="RequestAuthorization"><arg type="o" direction="in"/></method>
<method name="AuthorizeService"><arg type="o" direction="in"/><arg type="s" direction="in"/></method>
<method name="Cancel"/>
</interface></node>"""


def say(**ev):
    sys.stdout.write(json.dumps(ev) + "\n")
    sys.stdout.flush()


def error_code(e):
    """org.bluez.Error.AuthenticationFailed -> AuthenticationFailed; '' when it is not a BlueZ error."""
    name = Gio.DBusError.get_remote_error(e) or ""
    return name.rsplit(".", 1)[-1] if name.startswith("org.bluez.Error.") else name


def listen():
    """--listen: stay registered as the default agent and pass on requests that a device starts. Events carry "mac";
    RequestAuthorization (no number to compare) is a confirm with an empty passkey. Answers as above; "cancel" and
    "no" both refuse. A paired device may use its services; an unpaired one may not. Ends when bluetoothd goes."""
    bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
    loop = GLib.MainLoop()
    path = "/phone/btpair/listener"
    st = {"waiting": None, "kind": None}

    def reject(inv, why="Rejected"):
        inv.return_dbus_error("org.bluez.Error." + why, "refused")

    def mac_of(dev):
        tail = dev.rsplit("/dev_", 1)[-1]
        return tail.replace("_", ":") if len(tail) == 17 else ""

    def paired(dev):
        try:
            v = bus.call_sync("org.bluez", dev, "org.freedesktop.DBus.Properties", "Get",
                              GLib.Variant("(ss)", ("org.bluez.Device1", "Paired")), None, 0, 2000, None)
            return bool(v.unpack()[0])
        except GLib.Error:
            return False

    def hold(inv, kind):
        old, st["waiting"], st["kind"] = st["waiting"], inv, kind
        if old:
            reject(old, "Canceled")

    def on_call(conn, sender, opath, iface, method, params, inv):
        args = params.unpack()
        if method == "Release":
            inv.return_value(None)
            loop.quit()
            return
        if method == "Cancel":
            st["waiting"] = None
            inv.return_value(None)
            say(ev="cancel")
            return
        mac = mac_of(args[0])
        if not mac:
            reject(inv)
        elif method == "DisplayPinCode":
            say(ev="show", mac=mac, passkey=str(args[1]), entered=0)
            inv.return_value(None)
        elif method == "DisplayPasskey":
            say(ev="show", mac=mac, passkey="%06d" % args[1], entered=int(args[2]))
            inv.return_value(None)
        elif method == "AuthorizeService":
            if paired(args[0]):
                inv.return_value(None)
            else:
                reject(inv)
        elif method == "RequestConfirmation":
            hold(inv, "confirm")
            say(ev="confirm", mac=mac, passkey="%06d" % args[1])
        elif method == "RequestAuthorization":
            hold(inv, "confirm")
            say(ev="confirm", mac=mac, passkey="")
        elif method == "RequestPinCode":
            hold(inv, "pin")
            say(ev="ask", mac=mac, kind="pin")
        elif method == "RequestPasskey":
            hold(inv, "passkey")
            say(ev="ask", mac=mac, kind="passkey")
        else:
            reject(inv)

    def on_stdin(chan, cond):
        line = chan.readline() if cond & GLib.IO_IN else ""
        if not line:
            loop.quit()
            return False
        word, _, rest = line.strip().partition(" ")
        inv, kind = st["waiting"], st["kind"]
        if not inv:
            return True
        if word in ("no", "cancel"):
            st["waiting"] = None
            reject(inv)
        elif word == "yes" and kind == "confirm":
            st["waiting"] = None
            inv.return_value(None)
        elif word == "code" and kind == "pin" and 1 <= len(rest) <= 16:
            st["waiting"] = None
            inv.return_value(GLib.Variant("(s)", (rest,)))
        elif word == "code" and kind == "passkey" and rest.isdigit() and int(rest) <= 999999:
            st["waiting"] = None
            inv.return_value(GLib.Variant("(u)", (int(rest),)))
        return True

    node = Gio.DBusNodeInfo.new_for_xml(XML)
    reg = bus.register_object(path, node.interfaces[0], on_call, None, None)
    try:
        mgr = Gio.DBusProxy.new_sync(bus, 0, None, "org.bluez", "/org/bluez", "org.bluez.AgentManager1", None)
        mgr.call_sync("RegisterAgent", GLib.Variant("(os)", (path, "KeyboardDisplay")), 0, 3000, None)
        mgr.call_sync("RequestDefaultAgent", GLib.Variant("(o)", (path,)), 0, 3000, None)
    except GLib.Error as e:
        say(ev="error", code=error_code(e) or "Failed", text=(e.message or str(e))[:180])
        return 1
    Gio.bus_watch_name_on_connection(bus, "org.bluez", Gio.BusNameWatcherFlags.NONE, None, lambda *a: loop.quit())
    GLib.io_add_watch(GLib.IOChannel.unix_new(sys.stdin.fileno()), GLib.PRIORITY_DEFAULT,
                      GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)
    say(ev="listening")
    loop.run()
    try:
        mgr.call_sync("UnregisterAgent", GLib.Variant("(o)", (path,)), 0, 2000, None)
    except GLib.Error:
        pass
    bus.unregister_object(reg)
    return 0


def main():
    if len(sys.argv) == 2 and sys.argv[1] == "--listen":
        return listen()
    if len(sys.argv) < 2 or len(sys.argv[1]) != 17:
        say(ev="error", code="Usage", text="usage btpair.py MAC [TIMEOUT_S]")
        return 2
    mac = sys.argv[1].upper()
    timeout = int(sys.argv[2]) if len(sys.argv) > 2 else 60
    bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
    dev = "/org/bluez/hci0/dev_" + mac.replace(":", "_")
    loop = GLib.MainLoop()
    st = {"ok": False, "said": False, "waiting": None, "kind": None}

    def finish(ok, code="", text=""):
        if st["said"]:
            return
        st["said"] = True
        st["ok"] = ok
        if ok:
            say(ev="paired")
        else:
            say(ev="error", code=code, text=text)
        loop.quit()

    def reject(inv, why="Rejected"):
        inv.return_dbus_error("org.bluez.Error." + why, "refused")

    def on_call(conn, sender, path, iface, method, params, inv):
        args = params.unpack()
        target = args[0] if method not in ("Release", "Cancel") else None
        if method in ("Release", "Cancel"):
            if st["waiting"]:
                st["waiting"] = None          # BlueZ gave up on the question (the device answered or timed out)
            inv.return_value(None)
        elif target != dev:
            reject(inv)
        elif method == "DisplayPinCode":
            say(ev="show", passkey=str(args[1]), entered=0)
            inv.return_value(None)
        elif method == "DisplayPasskey":
            say(ev="show", passkey="%06d" % args[1], entered=int(args[2]))
            inv.return_value(None)
        elif method in ("RequestAuthorization", "AuthorizeService"):
            inv.return_value(None)            # Just Works for the device the owner picked
        elif method == "RequestConfirmation":
            st["waiting"], st["kind"] = inv, "confirm"
            say(ev="confirm", passkey="%06d" % args[1])
        elif method == "RequestPinCode":
            st["waiting"], st["kind"] = inv, "pin"
            say(ev="ask", kind="pin")
        elif method == "RequestPasskey":
            st["waiting"], st["kind"] = inv, "passkey"
            say(ev="ask", kind="passkey")
        else:
            reject(inv)

    devp = Gio.DBusProxy.new_sync(bus, 0, None, "org.bluez", dev, "org.bluez.Device1", None)

    def cancel():
        inv, st["waiting"] = st["waiting"], None
        if inv:
            reject(inv, "Canceled")
        try:
            devp.call_sync("CancelPairing", None, 0, 2000, None)
        except GLib.Error:
            pass
        finish(False, "AuthenticationCanceled", "cancelled")

    def on_stdin(chan, cond):
        line = chan.readline() if cond & GLib.IO_IN else ""
        if not line:                          # the server went away: stop the pairing with it
            cancel()
            return False
        word, _, rest = line.strip().partition(" ")
        inv, kind = st["waiting"], st["kind"]
        if word == "cancel":
            cancel()
        elif inv and word == "no":
            st["waiting"] = None
            reject(inv)
        elif inv and word == "yes" and kind == "confirm":
            st["waiting"] = None
            inv.return_value(None)
        elif inv and word == "code" and kind == "pin" and 1 <= len(rest) <= 16:
            st["waiting"] = None
            inv.return_value(GLib.Variant("(s)", (rest,)))
        elif inv and word == "code" and kind == "passkey" and rest.isdigit() and int(rest) <= 999999:
            st["waiting"] = None
            inv.return_value(GLib.Variant("(u)", (int(rest),)))
        return True

    node = Gio.DBusNodeInfo.new_for_xml(XML)
    reg = bus.register_object(AGENT_PATH, node.interfaces[0], on_call, None, None)
    mgr = Gio.DBusProxy.new_sync(bus, 0, None, "org.bluez", "/org/bluez", "org.bluez.AgentManager1", None)
    try:
        mgr.call_sync("RegisterAgent", GLib.Variant("(os)", (AGENT_PATH, "KeyboardDisplay")), 0, 3000, None)
        # not the default agent: BlueZ asks the agent of the process that called Pair(), and the listener
        # (--listen) stays the default for requests other devices start

        def done(proxy, res):
            try:
                proxy.call_finish(res)
                finish(True)
            except GLib.Error as e:
                code = error_code(e)
                txt = re.sub(r"^GDBus\.Error:[\w.]+:\s*", "", e.message or "")
                if code == "AlreadyExists":
                    finish(True)
                elif code in ("UnknownObject", "UnknownMethod") or "doesn't exist" in txt:
                    finish(False, "DoesNotExist", txt)     # not seen by a scan (BlueZ has no object for it)
                else:
                    finish(False, code or "Failed", txt[:180])

        GLib.io_add_watch(GLib.IOChannel.unix_new(sys.stdin.fileno()), GLib.PRIORITY_DEFAULT,
                          GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin)
        devp.call("Pair", None, 0, timeout * 1000, None, done)
        say(ev="start")
        GLib.timeout_add_seconds(timeout + 2, lambda: finish(False, "AuthenticationTimeout", "timed out") or False)
        loop.run()
    except GLib.Error as e:
        finish(False, error_code(e) or "Failed", (e.message or str(e))[:180])
    finally:
        try:
            mgr.call_sync("UnregisterAgent", GLib.Variant("(o)", (AGENT_PATH,)), 0, 2000, None)
        except GLib.Error:
            pass
        bus.unregister_object(reg)
    return 0 if st["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
