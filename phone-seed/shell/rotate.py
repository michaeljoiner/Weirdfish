#!/usr/bin/python3
# Auto-rotate: follow the accelerometer (iio-sensor-proxy on the system bus)
# and rotate the panel and the touchscreen together. The home screen
# (workspace 1) always stays portrait, apps rotate. Upside down is ignored,
# as on most phones. Turn it off with "autoRotate": false in
# ~/.local/share/phone/settings.json (Settings > Display).
# The accelerometer is claimed only while it can matter (an app workspace, auto-rotate on)
# and released on the home screen. Screen off always means the home screen (the power key
# goes home first), so the sensor is idle while the screen is off too.
# Rotation locked (Android 9 style, owner 2026-10-29): in an app the sensor still runs, and turning the
# phone a quarter turn either way shows a translucent rotate button in the corner for ROTATE_BTN_S
# seconds. A tap turns the screen that way for this app (self.override) until home, another workspace,
# or a tap on the button that shows when the phone is turned back. "rotateButton": false turns it off.
import json
import math
import os
import re
import subprocess
import traceback

import gi
gi.require_version("Gio", "2.0")
from gi.repository import Gio, GLib  # noqa: E402

PHONE = os.path.expanduser("~/phone")
SETTINGS = os.path.expanduser("~/.local/share/phone/settings.json")
# iio-sensor-proxy orientation -> Hyprland output transform (90 degree steps)
TRANSFORMS = {"normal": 0, "left-up": 1, "right-up": 3}
# Game windows, as bin/phone-steam-touch counts them (gamescope, Proton, native Steam games)
# An orientation must hold this long before the screen turns (iio-sensor-proxy reads the
# accelerometer at 5 Hz, packages/iio-sensor-proxy), about two readings.
SETTLE_MS = 400
ROTATE_BTN_S = 5                   # how long the rotate button stays up
BTN_SIZE, BTN_MARGIN = 44, 14      # logical px; the button sits above the nav bar (exclusive zones)
BTN_SIDE = 22                      # logical px from the side: clear of the 16 px back-gesture strips (phone-shell EDGE_WIDTH)
GAME_CLASS = re.compile(r"^(gamescope.*|steam_app_\d+|hl_linux|.*\.exe)$", re.I)


def is_game(cls, title):
    # Steam Big Picture (class steam, title "Steam Big Picture Mode") is played sideways with a pad too
    return bool(GAME_CLASS.match(cls or "")) or ((cls or "").lower() == "steam" and (title or "").startswith("Steam Big Picture"))


def read_settings():
    try:
        with open(SETTINGS) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def log(*a):
    print("rotate:", *a, flush=True)


def display():
    # Scale and refresh the owner picked (~/.local/share/phone/display.lua, else the default in hypr/display.lua), so a
    # rotation does not reset them.
    scale, refresh = "2.4", 120
    try:
        try:
            text = open(os.path.expanduser("~/.local/share/phone/display.lua")).read()
        except OSError:
            text = open(os.path.join(PHONE, "hypr/display.lua")).read()
        m = re.search(r'scale\s*=\s*"?([\d.]+)', text)
        scale = m.group(1) if m else scale
        m = re.search(r"refresh\s*=\s*(\d+)", text)
        refresh = int(m.group(1)) if m else refresh
    except OSError:
        pass
    # Battery saver's runtime refresh (bin/power-profile writes it), so a rotation keeps it.
    try:
        with open(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-refresh")) as f:
            refresh = int(f.read().strip()) or refresh
    except (OSError, ValueError):
        pass
    return scale, refresh


def hypr_eval(lua):
    subprocess.run(["hyprctl", "eval", lua], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


# The owner's bottom left corner, in the screen's current frame (layer-shell edges), for a phone held at
# Hyprland transform `target` while the screen is at `current`. Transform 1 is the phone turned a quarter
# clockwise (sensor "left-up"): the owner's bottom left is then the screen's bottom right. 3 (a quarter
# counter-clockwise, "right-up"): the screen's top left. Half a turn apart (1 <-> 3): the top right.
BOTTOM_LEFT = ("BOTTOM", "LEFT")
CORNERS = {0: BOTTOM_LEFT, 1: ("BOTTOM", "RIGHT"), 2: ("TOP", "RIGHT"), 3: ("TOP", "LEFT")}


def corner(target, current=0):
    return CORNERS[(target - current) % 4]


class RotateButton:
    """The rotate suggestion: a small translucent round button on a layer surface in the corner that is
    bottom left as the owner holds the phone (Android's place for it), drawn with cairo. It shows while the
    screen is still in its old orientation, so that corner depends on the turn: corner() picks the
    layer-shell edges in the screen's current frame. GTK is loaded on first use, so with rotation unlocked this process stays
    a plain GLib loop. The glyph is a circular arrow round a phone outline lying the way the screen
    will turn. It fades in, holds ROTATE_BTN_S seconds, fades out; a tap calls on_tap."""

    def __init__(self, on_tap):
        self.on_tap = on_tap
        self.win = None
        self.area = None
        self.target = 0              # Hyprland transform the tap applies
        self.alpha = 0.0
        self.want = 0.0              # 1 showing, 0 hiding
        self.tick_id = 0
        self.last_t = 0
        self.hide_id = 0
        self.broken = False

    def ensure(self):
        if self.win is not None or self.broken:
            return self.win is not None
        try:
            import gi
            gi.require_version("Gtk", "4.0")
            gi.require_version("Gtk4LayerShell", "1.0")
            from gi.repository import Gtk, Gtk4LayerShell as LayerShell
            import cairo
            if not Gtk.init_check():
                raise RuntimeError("no display")
        except Exception as e:      # no display, or no layer shell: rotation still works, without the button
            log("rotate button unavailable:", e)
            self.broken = True
            return False
        self.cairo = cairo
        win = Gtk.Window(title="phone-rotate-button")
        LayerShell.init_for_window(win)
        LayerShell.set_layer(win, LayerShell.Layer.OVERLAY)
        LayerShell.set_namespace(win, "phone-rotate-button")
        self.LayerShell = LayerShell                # show() anchors it (place) once self.win is set
        LayerShell.set_exclusive_zone(win, 0)       # 0, not -1: it keeps clear of the nav bar's and status bar's zones
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        css = Gtk.CssProvider()
        if hasattr(css, "load_from_string"):
            css.load_from_string("window { background: transparent; }")
        else:
            css.load_from_data(b"window { background: transparent; }", -1)
        Gtk.StyleContext.add_provider_for_display(win.get_display(), css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        area = Gtk.DrawingArea()
        area.set_content_width(BTN_SIZE)
        area.set_content_height(BTN_SIZE)
        area.set_draw_func(self.draw)
        tap = Gtk.GestureClick()
        tap.connect("released", self.tapped)
        area.add_controller(tap)
        win.set_child(area)
        self.win, self.area = win, area
        self.place(BOTTOM_LEFT)
        return True

    def place(self, edges):
        LS = self.LayerShell
        for name in ("TOP", "BOTTOM", "LEFT", "RIGHT"):
            e = getattr(LS.Edge, name)
            on = name in edges
            LS.set_anchor(self.win, e, on)
            LS.set_margin(self.win, e, (BTN_MARGIN if name in ("TOP", "BOTTOM") else BTN_SIDE) if on else 0)

    def show(self, target, current=0):
        if not self.ensure():
            return
        self.target = target
        self.place(corner(target, current))
        self.want = 1.0
        if not self.win.get_visible():
            self.alpha = 0.0
            self.win.present()
        self.area.queue_draw()
        self.animate()
        if self.hide_id:
            GLib.source_remove(self.hide_id)
        self.hide_id = GLib.timeout_add_seconds(ROTATE_BTN_S, self.timed_out)

    def timed_out(self):
        self.hide_id = 0
        self.hide()
        return False

    def hide(self, now=False):
        if self.hide_id:
            GLib.source_remove(self.hide_id)
            self.hide_id = 0
        if self.win is None or not self.win.get_visible():
            return
        self.want = 0.0
        if now:
            self.alpha = 0.0
            self.stop()
            self.win.set_visible(False)
        else:
            self.animate()

    def tapped(self, *_):
        if self.want <= 0:
            return
        target = self.target
        self.hide(now=True)
        self.on_tap(target)

    def animate(self):
        if not self.tick_id:
            self.last_t = 0
            self.tick_id = self.area.add_tick_callback(self.tick)

    def stop(self):
        if self.tick_id:
            self.area.remove_tick_callback(self.tick_id)
            self.tick_id = 0

    def tick(self, _w, clock):
        t = clock.get_frame_time()
        dt = min(0.05, (t - self.last_t) / 1e6) if self.last_t else 1 / 60.0
        self.last_t = t
        step = dt / 0.18                     # 180 ms fades
        self.alpha = min(self.want, self.alpha + step) if self.want > self.alpha else max(self.want, self.alpha - step)
        self.area.queue_draw()
        if self.alpha == self.want:
            self.tick_id = 0
            if self.want == 0:
                self.win.set_visible(False)
            return False
        return True

    def draw(self, _area, cr, w, h):
        cairo = self.cairo
        a = self.alpha
        if a <= 0.01:
            return
        cx, cy, r = w / 2, h / 2, min(w, h) / 2 - 1
        cr.set_source_rgba(0.08, 0.08, 0.09, 0.55 * a)       # slightly translucent dark disc
        cr.arc(cx, cy, r, 0, 2 * math.pi)
        cr.fill()
        cr.set_source_rgba(1, 1, 1, 0.14 * a)
        cr.set_line_width(1)
        cr.arc(cx, cy, r - 0.5, 0, 2 * math.pi)
        cr.stroke()
        cr.set_source_rgba(1, 1, 1, 0.92 * a)
        cr.set_line_width(1.8)
        cr.set_line_cap(cairo.LINE_CAP_ROUND)
        cr.set_line_join(cairo.LINE_JOIN_ROUND)
        s = w / 44.0                                          # glyph drawn on a 44 px grid
        # circular arrow, clockwise, open at the top left, arrowhead at its end
        ar = 13 * s
        a0, a1 = math.radians(-62), math.radians(232)
        cr.arc(cx, cy, ar, a0, a1)
        cr.stroke()
        ex, ey = cx + ar * math.cos(a1), cy + ar * math.sin(a1)
        tx, ty = -math.sin(a1), math.cos(a1)                  # clockwise tangent at the end
        for d in (42, -42):
            k = math.radians(d)
            bx, by = -tx * math.cos(k) + ty * math.sin(k), -tx * math.sin(k) - ty * math.cos(k)
            cr.move_to(ex + bx * 4.5 * s, ey + by * 4.5 * s)
            cr.line_to(ex, ey)
        cr.stroke()
        # the phone, lying the way the tap will turn the screen (portrait for transform 0)
        land = self.target in (1, 3)
        pw, ph = (14 * s, 9 * s) if land else (9 * s, 14 * s)
        x, y, rr = cx - pw / 2, cy - ph / 2, 2 * s
        cr.new_sub_path()
        cr.arc(x + pw - rr, y + rr, rr, -math.pi / 2, 0)
        cr.arc(x + pw - rr, y + ph - rr, rr, 0, math.pi / 2)
        cr.arc(x + rr, y + ph - rr, rr, math.pi / 2, math.pi)
        cr.arc(x + rr, y + rr, rr, math.pi, 3 * math.pi / 2)
        cr.close_path()
        cr.stroke()


class Rotator:
    def __init__(self):
        self.orientation = "normal"
        self.last_landscape = "left-up"    # games open sideways this way until the sensor says otherwise
        self.game = False                  # a gamescope window (Steam game) has focus
        self.workspace = 1
        self.applied = None
        self.override = None               # transform picked with the rotate button (rotation locked)
        self.button = RotateButton(self.rotate_to)
        bus = Gio.bus_get_sync(Gio.BusType.SYSTEM)
        self.proxy = Gio.DBusProxy.new_sync(
            bus, Gio.DBusProxyFlags.NONE, None, "net.hadess.SensorProxy",
            "/net/hadess/SensorProxy", "net.hadess.SensorProxy")
        self.claimed = False
        self.settle_id = 0
        self.proxy.connect("g-properties-changed", self.on_props)
        # iio-sensor-proxy forgets every claim when it restarts: claim again when it comes back
        self.proxy.connect("notify::g-name-owner", self.on_owner)
        self.read_orientation()
        self.read_focus()
        self.watch_workspaces()
        self.sync_id = 0
        try:
            self.monitor = Gio.File.new_for_path(SETTINGS).monitor_file(Gio.FileMonitorFlags.NONE, None)
            self.monitor.connect("changed", self.on_settings)
        except GLib.Error:
            self.monitor = None
        self.apply()

    def on_settings(self, *_):
        if not self.sync_id:
            self.sync_id = GLib.timeout_add(300, self.settings_later)

    def settings_later(self):
        self.sync_id = 0
        self.apply()
        return False

    def sensor(self, on):
        # Claim or release the accelerometer; iio-sensor-proxy samples only while claimed.
        if on == self.claimed:
            return
        try:
            self.proxy.call_sync("ClaimAccelerometer" if on else "ReleaseAccelerometer",
                                 None, Gio.DBusCallFlags.NONE, -1)
            self.claimed = on
        except GLib.Error:
            pass

    def read_orientation(self):
        v = self.proxy.get_cached_property("AccelerometerOrientation")
        if v is not None and v.unpack() in TRANSFORMS:
            self.orientation = v.unpack()
            if self.orientation != "normal":
                self.last_landscape = self.orientation
            return True
        return False

    def read_focus(self):
        # Started (or restarted) while an app is up: take the current workspace and window, so a
        # game is landscape at once instead of after the next focus change.
        try:
            ws = json.loads(subprocess.run(["hyprctl", "-j", "activeworkspace"], capture_output=True, text=True, timeout=3).stdout or "{}")
            self.workspace = int(ws.get("id", 1))
            win = json.loads(subprocess.run(["hyprctl", "-j", "activewindow"], capture_output=True, text=True, timeout=3).stdout or "{}")
            self.game = is_game(win.get("class"), win.get("title"))
        except (OSError, ValueError, subprocess.SubprocessError, TypeError):
            pass

    def on_owner(self, *_):
        self.claimed = False
        if self.proxy.get_name_owner():
            self.apply()

    def on_props(self, _proxy, changed, _invalidated):
        # Hysteresis: rotate only once the new orientation held for SETTLE_MS, so a phone tilted
        # past the threshold for a moment (walking, picking it up) does not flip the screen.
        # One timer per change, none while the orientation is steady.
        if "AccelerometerOrientation" in changed.unpack():
            if self.settle_id:
                GLib.source_remove(self.settle_id)
            self.settle_id = GLib.timeout_add(SETTLE_MS, self.settled)

    def settled(self):
        self.settle_id = 0
        if self.read_orientation():
            self.apply()
            self.suggest()
        return False

    def rotate_to(self, transform):
        # The rotate button was tapped: this app turns that way (portrait clears the override).
        self.override = transform or None
        log("rotate button:", transform)
        self.apply()

    def suggest(self):
        # Rotation locked, in an app: offer the orientation the phone is held in when the screen
        # is not already there; hide the offer when the phone goes back to how the screen is.
        if self.locked_in_app():
            want = TRANSFORMS.get(self.orientation)
            if want is not None and want != (self.applied or 0):
                self.button.show(want, self.applied or 0)
                return
        self.button.hide()

    def locked_in_app(self):
        st = read_settings()
        return (self.workspace != 1 and not self.game and st.get("autoRotate", True) is False
                and st.get("rotateButton", True) is not False)

    def watch_workspaces(self):
        sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
        run = os.environ.get("XDG_RUNTIME_DIR")
        if not sig or not run:
            return
        try:
            conn = Gio.SocketClient().connect(
                Gio.UnixSocketAddress.new(f"{run}/hypr/{sig}/.socket2.sock"), None)
        except GLib.Error as e:
            # Hyprland's event socket is not up yet (early in the session) or went away: try again, never crash
            log("event socket: %s; again in 3 s" % e.message)
            self.rewatch()
            return
        self.events = Gio.DataInputStream.new(conn.get_input_stream())
        self.conn = conn
        self.events.read_line_async(GLib.PRIORITY_DEFAULT, None, self.on_event)

    def rewatch(self):
        def again():
            self.watch_workspaces()
            return False
        GLib.timeout_add_seconds(3, again)

    def on_event(self, stream, result):
        try:
            line, _ = stream.read_line_finish_utf8(result)
        except GLib.Error:
            line = None
        if line is None:
            self.rewatch()          # end of stream: connect again, or workspace and focus changes stop for the session
            return
        # the next line is asked for whatever happens here (#145: one exception ended rotation for the session)
        try:
            self.handle_event(line)
        except Exception:
            log("event %r failed: %s" % (line[:80], traceback.format_exc()))
        finally:
            stream.read_line_async(GLib.PRIORITY_DEFAULT, None, self.on_event)

    def handle_event(self, line):
        if line.startswith("workspace>>"):
            name = line.split(">>", 1)[1]
            ws = int(name) if name.isdigit() else 0
            if ws != self.workspace:
                self.override = None           # the rotate button's choice holds for one app
                self.button.hide(now=True)
            self.workspace = ws
            self.apply()
        elif line.startswith("activewindow>>"):
            cls, _, title = line.split(">>", 1)[1].partition(",")
            game = is_game(cls, title)
            if game != self.game:
                self.game = game
                self.apply()

    def apply(self):
        want = 0
        st = read_settings()
        auto = st.get("autoRotate", True) is not False
        game = self.game and self.workspace != 1
        active = game or (self.workspace != 1 and auto)
        # Locked: the sensor still runs in apps for the rotate button (not on home, so not with the screen off)
        offer = self.workspace != 1 and not auto and st.get("rotateButton", True) is not False
        if auto or self.workspace == 1:
            self.override = None
        if not offer:
            self.button.hide(now=True)
        self.sensor(active or offer)
        if game:
            # Steam games are landscape only (gamescope renders 2412x1080): follow the sensor
            # between the two sideways positions, never upright, even with auto-rotate off
            want = TRANSFORMS[self.orientation if self.orientation != "normal" else self.last_landscape]
        elif active:
            want = TRANSFORMS.get(self.orientation, 0)
        elif self.override is not None and self.workspace != 1:
            want = self.override
        if want == self.applied:
            return
        scale, refresh = display()
        # the output and the touch transform in one eval (#145: two blocking calls, and between them touches mapped to
        # the old orientation)
        hypr_eval(f'hl.monitor({{ output = "DSI-1", mode = "1080x2412@{refresh}", '
                  f'position = "0x0", scale = "{scale}", transform = {want} }}); '
                  f"hl.config({{ input = {{ touchdevice = {{ transform = {want} }} }} }})")
        try:    # tell phone-idled: the modeset put the panel back at the mode's rate (refreshgov, #357)
            with open(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-modeset"), "w") as f:
                f.write(str(want))
        except OSError:
            pass
        self.applied = want


if __name__ == "__main__":
    # Keep a reference: an unreferenced instance can be freed with its file monitors and D-Bus
    # proxies (shell/autobright.py lost all of them that way, 2026-10-19).
    app = Rotator()
    GLib.MainLoop().run()
