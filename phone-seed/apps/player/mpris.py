# SPDX-License-Identifier: MIT
"""MPRIS for Player: org.mpris.MediaPlayer2.phone_player on the session bus (Gio, no extra package).

The lock screen, the control center media card (playerctl) and headset buttons talk to it. The player object
passed in provides: raise_(), quit_(), play(), pause(), play_pause(), stop(), next_(), prev(), seek_rel(sec),
seek_abs(sec), open_uri(uri), status() -> "Playing"|"Paused"|"Stopped", meta() -> dict, position() -> sec,
rate(), volume(), set_volume(v), can_next(), can_prev().
"""
from gi.repository import Gio, GLib

NAME = "org.mpris.MediaPlayer2.phone_player"
PATH = "/org/mpris/MediaPlayer2"
XML = """
<node>
 <interface name="org.mpris.MediaPlayer2">
  <method name="Raise"/><method name="Quit"/>
  <property name="CanQuit" type="b" access="read"/><property name="CanRaise" type="b" access="read"/>
  <property name="HasTrackList" type="b" access="read"/><property name="Identity" type="s" access="read"/>
  <property name="DesktopEntry" type="s" access="read"/>
  <property name="SupportedUriSchemes" type="as" access="read"/><property name="SupportedMimeTypes" type="as" access="read"/>
 </interface>
 <interface name="org.mpris.MediaPlayer2.Player">
  <method name="Next"/><method name="Previous"/><method name="Pause"/><method name="PlayPause"/>
  <method name="Stop"/><method name="Play"/>
  <method name="Seek"><arg direction="in" name="Offset" type="x"/></method>
  <method name="SetPosition"><arg direction="in" name="TrackId" type="o"/><arg direction="in" name="Position" type="x"/></method>
  <method name="OpenUri"><arg direction="in" name="Uri" type="s"/></method>
  <signal name="Seeked"><arg name="Position" type="x"/></signal>
  <property name="PlaybackStatus" type="s" access="read"/>
  <property name="Rate" type="d" access="readwrite"/>
  <property name="Metadata" type="a{sv}" access="read"/>
  <property name="Volume" type="d" access="readwrite"/>
  <property name="Position" type="x" access="read"/>
  <property name="MinimumRate" type="d" access="read"/><property name="MaximumRate" type="d" access="read"/>
  <property name="CanGoNext" type="b" access="read"/><property name="CanGoPrevious" type="b" access="read"/>
  <property name="CanPlay" type="b" access="read"/><property name="CanPause" type="b" access="read"/>
  <property name="CanSeek" type="b" access="read"/><property name="CanControl" type="b" access="read"/>
 </interface>
</node>
"""
ROOT = "org.mpris.MediaPlayer2"
PLAYER = "org.mpris.MediaPlayer2.Player"
MIMES = ["video/mp4", "video/x-matroska", "video/webm", "video/quicktime", "audio/mpeg", "audio/flac", "audio/ogg", "audio/mp4"]


class Mpris:
    def __init__(self, player):
        self.p = player
        self.conn = None
        self.ids = []
        self.last = {}
        info = Gio.DBusNodeInfo.new_for_xml(XML)
        self.ifaces = info.interfaces
        self.owner = Gio.bus_own_name(Gio.BusType.SESSION, NAME, Gio.BusNameOwnerFlags.NONE,
                                      self._bus, None, None)

    def _bus(self, conn, _name):
        self.conn = conn
        for iface in self.ifaces:
            self.ids.append(conn.register_object(PATH, iface, self._call, self._get, self._set))

    def close(self):
        if self.conn:
            for i in self.ids:
                self.conn.unregister_object(i)
        Gio.bus_unown_name(self.owner)

    # ---- properties
    def _meta(self):
        m = self.p.meta()
        d = {"mpris:trackid": GLib.Variant("o", "/org/phone/player/track/%d" % (m.get("n", 0)))}
        if m.get("title"):
            d["xesam:title"] = GLib.Variant("s", m["title"])
        if m.get("artist"):
            d["xesam:artist"] = GLib.Variant("as", [m["artist"]])
        if m.get("album"):
            d["xesam:album"] = GLib.Variant("s", m["album"])
        if m.get("length"):
            d["mpris:length"] = GLib.Variant("x", int(m["length"] * 1e6))
        if m.get("art"):
            d["mpris:artUrl"] = GLib.Variant("s", m["art"])
        if m.get("url"):
            d["xesam:url"] = GLib.Variant("s", m["url"])
        return GLib.Variant("a{sv}", d)

    def _props(self, iface):
        p = self.p
        if iface == ROOT:
            return {"CanQuit": GLib.Variant("b", True), "CanRaise": GLib.Variant("b", True),
                    "HasTrackList": GLib.Variant("b", False), "Identity": GLib.Variant("s", "Player"),
                    "DesktopEntry": GLib.Variant("s", "phone-player"),
                    "SupportedUriSchemes": GLib.Variant("as", ["file", "http", "https"]),
                    "SupportedMimeTypes": GLib.Variant("as", MIMES)}
        has = p.status() != "Stopped"
        return {"PlaybackStatus": GLib.Variant("s", p.status()), "Rate": GLib.Variant("d", p.rate()),
                "Metadata": self._meta(), "Volume": GLib.Variant("d", p.volume()),
                "Position": GLib.Variant("x", int(p.position() * 1e6)),
                "MinimumRate": GLib.Variant("d", 0.5), "MaximumRate": GLib.Variant("d", 2.0),
                "CanGoNext": GLib.Variant("b", p.can_next()), "CanGoPrevious": GLib.Variant("b", has),
                "CanPlay": GLib.Variant("b", has), "CanPause": GLib.Variant("b", has),
                "CanSeek": GLib.Variant("b", has), "CanControl": GLib.Variant("b", True)}

    def _get(self, _c, _s, _path, iface, prop):
        return self._props(iface).get(prop)

    def _set(self, _c, _s, _path, iface, prop, value):
        if prop == "Volume":
            self.p.set_volume(max(0.0, min(1.0, value.unpack())))
        elif prop == "Rate":
            self.p.set_rate(max(0.5, min(2.0, value.unpack())))
        return True

    def _call(self, _c, _s, _path, iface, method, args, inv):
        p = self.p
        try:
            if method == "Raise":
                p.raise_()
            elif method == "Quit":
                p.quit_()
            elif method == "Play":
                p.play()
            elif method == "Pause":
                p.pause()
            elif method == "PlayPause":
                p.play_pause()
            elif method == "Stop":
                p.stop()
            elif method == "Next":
                p.next_()
            elif method == "Previous":
                p.prev()
            elif method == "Seek":
                p.seek_rel(args.unpack()[0] / 1e6)
            elif method == "SetPosition":
                p.seek_abs(args.unpack()[1] / 1e6)
            elif method == "OpenUri":
                p.open_uri(args.unpack()[0])
        except Exception as e:  # noqa: BLE001  a bad call must not kill the player
            print("player: mpris %s: %s" % (method, e), flush=True)
        inv.return_value(None)

    # ---- change notification (called by the player on the main loop)
    def changed(self):
        if not self.conn:
            return
        now = self._props(PLAYER)
        now.pop("Position")
        diff = {k: v for k, v in now.items() if self.last.get(k) is None or not self.last[k].equal(v)}
        self.last = now
        if diff:
            self.conn.emit_signal(None, PATH, "org.freedesktop.DBus.Properties", "PropertiesChanged",
                                  GLib.Variant("(sa{sv}as)", (PLAYER, diff, [])))

    def seeked(self, pos):
        if self.conn:
            self.conn.emit_signal(None, PATH, PLAYER, "Seeked", GLib.Variant("(x)", (int(pos * 1e6),)))
