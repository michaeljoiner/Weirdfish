#!/usr/bin/python3
"""ble-adv.py: send the Quick Share wake-up BLE advertisement until stopped.

Android phones publish their Quick Share mDNS service only after they see this broadcast
(service UUID 0xFE2C with a fixed service data blob; the bytes are the ones rquickshare sends,
core_lib/src/hdl/blea.rs). Started by share/daemon.mjs while it looks for receivers, stopped
with SIGTERM. Registers through BlueZ's LEAdvertisingManager1 on the session's system bus.
If Bluetooth was off it is powered on for the scan and off again on exit.
"""
import signal
import sys

import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib

SERVICE_DATA = bytes([252, 18, 142, 1, 66, 0, 0, 0, 0, 0, 0, 0, 0, 0, 191, 45, 91, 160, 225, 216, 117, 36, 202, 0])
UUID = "0000fe2c-0000-1000-8000-00805f9b34fb"
PATH = "/phone/share/adv0"
XML = """<node><interface name="org.bluez.LEAdvertisement1">
<method name="Release"/>
<property name="Type" type="s" access="read"/>
<property name="ServiceData" type="a{sv}" access="read"/>
</interface></node>"""


def main():
    bus = Gio.bus_get_sync(Gio.BusType.SYSTEM, None)
    adapter = "/org/bluez/hci0"
    props = Gio.DBusProxy.new_sync(bus, 0, None, "org.bluez", adapter, "org.freedesktop.DBus.Properties", None)
    was_on = props.call_sync("Get", GLib.Variant("(ss)", ("org.bluez.Adapter1", "Powered")), 0, -1, None).unpack()[0]

    def power(on):
        props.call_sync("Set", GLib.Variant("(ssv)", ("org.bluez.Adapter1", "Powered", GLib.Variant("b", on))), 0, -1, None)

    if not was_on:
        power(True)
    loop = GLib.MainLoop()

    def get_prop(conn, sender, path, iface, name):
        if name == "Type":
            return GLib.Variant("s", "broadcast")
        if name == "ServiceData":
            return GLib.Variant("a{sv}", {UUID: GLib.Variant("ay", SERVICE_DATA)})
        return None

    def call(conn, sender, path, iface, method, params, inv):
        inv.return_value(None)
        if method == "Release":
            loop.quit()

    info = Gio.DBusNodeInfo.new_for_xml(XML)
    reg = bus.register_object(PATH, info.interfaces[0], call, get_prop, None)
    mgr = Gio.DBusProxy.new_sync(bus, 0, None, "org.bluez", adapter, "org.bluez.LEAdvertisingManager1", None)
    # Asynchronous: bluetoothd reads our properties before it answers, so the main loop has to
    # be running (a blocking call here deadlocks until the timeout).
    result = {"ok": False}

    def registered(proxy, res):
        try:
            proxy.call_finish(res)
            result["ok"] = True
            print("ble-adv: advertising", flush=True)
        except GLib.Error as e:
            print("ble-adv: " + e.message, file=sys.stderr)
            loop.quit()

    mgr.call("RegisterAdvertisement", GLib.Variant("(oa{sv})", (PATH, {})), 0, 10000, None, registered)
    try:
        gi.require_version("GLibUnix", "2.0")
        from gi.repository import GLibUnix
        add_signal = GLibUnix.signal_add
    except (ImportError, ValueError):
        add_signal = GLib.unix_signal_add
    for s in (signal.SIGTERM, signal.SIGINT):
        add_signal(GLib.PRIORITY_DEFAULT, s, lambda *a: (loop.quit(), False)[1])
    loop.run()
    try:
        if result["ok"]:
            mgr.call_sync("UnregisterAdvertisement", GLib.Variant("(o)", (PATH,)), 0, 5000, None)
    except GLib.Error:
        pass
    bus.unregister_object(reg)
    if not was_on:
        power(False)
    return 0 if result["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
