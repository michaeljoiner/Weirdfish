#!/usr/bin/python3
# fake-mmsd.py: a stand-in for mmsd-tng on the session bus (board #225), for testing MMS on a phone with no SIM.
# Real mmsd-tng publishes its Service object only when the modem has a working SIM, and refuses PushNotify before
# that, so without a SIM nothing can be pushed through it. This owns org.ofono.mms and answers the same calls the
# Messages server uses (bin/phone-mms): GetMessages, SendMessage, Delete, PushNotify, ViewSettings, ChangeAllSettings.
#
#   fake-mmsd.py [--dir DIR] [--fail-send]
#     DIR (default ~/.mms/fake-test) holds the stored "PDU" files. It must be under ~/.mms: the server reads parts
#     only from there.
#     PushNotify with any bytes makes one inbound message a second later: a text, a picture (a small PNG made
#     here) and a SMIL part, from +15550102020; when the pushed bytes start with "G" it is a group message that also
#     went to +15550103030.
#     SendMessage answers with a draft and reports it sent 2 s later (sending_failed with --fail-send).
#   Stop it with Ctrl-C or SIGTERM; it removes DIR.
# Do not run it next to the real daemon: both want the same bus name (stop mmsd-tng.service first).
import os
import shutil
import signal
import struct
import sys
import time
import zlib

import gi

gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

NAME = "org.ofono.mms"
ROOT = "/org/ofono/mms"
SERVICE = ROOT + "/modemmanager"
XML = """
<node>
  <interface name="org.ofono.mms.ModemManager">
    <method name="PushNotify"><arg type="ay" direction="in"/></method>
    <method name="ViewSettings"><arg type="a{sv}" direction="out"/></method>
    <method name="ChangeSettings"><arg type="(sv)" direction="in"/></method>
    <method name="ChangeAllSettings"><arg type="a{sv}" direction="in"/></method>
    <method name="ProcessMessageQueue"/>
    <signal name="SettingsChanged"><arg type="s"/><arg type="s"/><arg type="s"/></signal>
  </interface>
  <interface name="org.ofono.mms.Service">
    <method name="GetMessages"><arg type="a(oa{sv})" direction="out"/></method>
    <method name="GetProperties"><arg type="a{sv}" direction="out"/></method>
    <method name="SendMessage"><arg type="as" direction="in"/><arg type="v" direction="in"/><arg type="a(sss)" direction="in"/><arg type="o" direction="out"/></method>
    <signal name="MessageAdded"><arg type="o"/><arg type="a{sv}"/></signal>
    <signal name="MessageRemoved"><arg type="o"/></signal>
    <signal name="MessageSendError"><arg type="a{sv}"/></signal>
  </interface>
  <interface name="org.ofono.mms.Message">
    <method name="MarkRead"/>
    <method name="Delete"/>
    <signal name="PropertyChanged"><arg type="s"/><arg type="v"/></signal>
  </interface>
</node>
"""


def png(w=96, h=64):
    """A small picture with a gradient, as PNG bytes (no imaging library on the phone is needed)."""
    rows = b""
    for y in range(h):
        rows += b"\x00" + b"".join(bytes((40 + x * 2, 90 + y * 2, 200 - x)) for x in range(w))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")


class Fake:
    def __init__(self, d, fail_send):
        self.dir, self.fail_send = d, fail_send
        self.msgs, self.regs, self.n = {}, {}, 0
        self.settings = {"CarrierMMSC": "http://mms.invalid", "MMS_APN": "apn.invalid", "CarrierMMSProxy": "NULL", "AutoProcessSMSWAP": True}
        self.info = Gio.DBusNodeInfo.new_for_xml(XML)
        self.bus = None

    def iface(self, name):
        return self.info.lookup_interface(name)

    def on_bus(self, bus, _name):
        self.bus = bus
        bus.register_object(ROOT, self.iface("org.ofono.mms.ModemManager"), self.call)
        bus.register_object(SERVICE, self.iface("org.ofono.mms.Service"), self.call)

    def props(self, m):
        return {"Status": GLib.Variant("s", m["status"]), "Date": GLib.Variant("s", m["date"]), "Sender": GLib.Variant("s", m["sender"]),
                "Recipients": GLib.Variant("as", m["recipients"]), "Modem Number": GLib.Variant("s", "+15550109999"), "Subject": GLib.Variant("s", m["subject"]),
                "Attachments": GLib.Variant("a(ssstt)", m["attachments"])}

    def add(self, m):
        self.n += 1
        path = "%s/fake%d" % (SERVICE, self.n)
        self.msgs[path] = m
        self.regs[path] = self.bus.register_object(path, self.iface("org.ofono.mms.Message"), self.call)
        self.bus.emit_signal(None, SERVICE, "org.ofono.mms.Service", "MessageAdded", GLib.Variant("(oa{sv})", (path, self.props(m))))
        return path

    def inbound(self, group):
        """Write a stored message file (junk header, then the parts back to back) and announce it."""
        self.n += 1
        f = os.path.join(self.dir, "in%d" % self.n)
        parts = [("<smil>", "application/smil", b"<smil><body><par><img src=\"pic.png\"/><text src=\"t.txt\"/></par></body></smil>"),
                 ("<t.txt>", "text/plain;charset=utf-8", "Test picture from the fake MMS service".encode()),
                 ("<pic.png>", "image/png", png())]
        head, atts, off = b"FAKE-MMS-PDU\x00", [], 13
        for cid, ctype, data in parts:
            atts.append((cid, ctype, f, off, len(data)))
            off += len(data)
        with open(f, "wb") as fh:
            fh.write(head + b"".join(p[2] for p in parts))
        self.add({"status": "received", "date": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "sender": "+15550102020",
                  "recipients": ["+15550109999"] + (["+15550103030"] if group else []), "subject": "", "attachments": atts})
        return False

    def set_status(self, path, status):
        if path in self.msgs:
            self.msgs[path]["status"] = status
            self.bus.emit_signal(None, path, "org.ofono.mms.Message", "PropertyChanged", GLib.Variant("(sv)", ("status", GLib.Variant("s", status))))
        return False

    def call(self, _c, _sender, path, iface, method, params, inv):
        a = params.unpack()
        if method == "PushNotify":
            group = bytes(a[0][:1]) == b"G"
            GLib.timeout_add(1000, self.inbound, group)
            print("push: %d bytes%s" % (len(a[0]), ", group" if group else ""), flush=True)
            return inv.return_value(None)
        if method == "ViewSettings":
            v = {k: GLib.Variant("b", x) if isinstance(x, bool) else GLib.Variant("s", x) for k, x in self.settings.items()}
            return inv.return_value(GLib.Variant("(a{sv})", (v,)))
        if method in ("ChangeAllSettings", "ChangeSettings"):
            items = a[0].items() if method == "ChangeAllSettings" else [a[0]]
            for k, x in items:
                self.settings[k] = x
            print("settings: " + ", ".join(sorted(k for k, _ in items)), flush=True)
            return inv.return_value(None)
        if method == "ProcessMessageQueue":
            return inv.return_value(None)
        if method == "GetProperties":
            return inv.return_value(GLib.Variant("(a{sv})", ({},)))
        if method == "GetMessages":
            return inv.return_value(GLib.Variant("(a(oa{sv}))", ([(p, self.props(m)) for p, m in self.msgs.items()],)))
        if method == "SendMessage":
            to, _opts, parts = a
            for _cid, _ctype, f in parts:
                if not os.path.isfile(f):
                    return inv.return_dbus_error("org.ofono.mms.InvalidArguments", "no such attachment file")
            total = sum(os.path.getsize(f) for _c2, _t, f in parts)
            p = self.add({"status": "draft", "date": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "sender": "", "recipients": list(to), "subject": "",
                          "attachments": [(c2, t, f, 0, os.path.getsize(f)) for c2, t, f in parts]})
            print("send: %d recipient(s), %d part(s) [%s], %d bytes" % (len(to), len(parts), ", ".join(t for _c2, t, _f in parts), total), flush=True)
            GLib.timeout_add(2000, self.set_status, p, "sending_failed" if self.fail_send else "sent")
            return inv.return_value(GLib.Variant("(o)", (p,)))
        if method == "Delete":
            if path in self.msgs:
                del self.msgs[path]
                self.bus.unregister_object(self.regs.pop(path))
                self.bus.emit_signal(None, SERVICE, "org.ofono.mms.Service", "MessageRemoved", GLib.Variant("(o)", (path,)))
                print("deleted: " + path.rsplit("/", 1)[-1], flush=True)
            return inv.return_value(None)
        if method == "MarkRead":
            self.set_status(path, "read")
            return inv.return_value(None)
        return inv.return_dbus_error("org.ofono.mms.NotImplemented", method)


def main(argv):
    d = os.path.expanduser("~/.mms/fake-test")
    if "--dir" in argv:
        d = argv[argv.index("--dir") + 1]
    os.makedirs(d, mode=0o700, exist_ok=True)
    fake = Fake(d, "--fail-send" in argv)
    loop = GLib.MainLoop()
    lost = lambda *_: (print("could not own %s (is mmsd-tng running?)" % NAME, flush=True), loop.quit())
    Gio.bus_own_name(Gio.BusType.SESSION, NAME, Gio.BusNameOwnerFlags.DO_NOT_QUEUE, fake.on_bus,
                     lambda *_: print("fake mmsd ready", flush=True), lost)
    for s in (signal.SIGINT, signal.SIGTERM):
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, s, lambda *_: (loop.quit(), False)[1])
    loop.run()
    shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    main(sys.argv)
