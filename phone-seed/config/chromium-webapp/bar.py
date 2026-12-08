#!/usr/bin/env python3
"""The phone browser's own UI (docs/BROWSER.md): native messaging host "phone.browser" of the
extension in this folder (bg.js).

Chromium starts it with the shared browser profile (bg.js connects at start) and it ends with
Chromium. Browser tabs are popup windows the extension opens (no Chromium UI, real 360 px width),
all on Hyprland's "browser" workspace, whose 60 px top gap holds this bar. It draws, as two
gtk4-layer-shell surfaces:

  bar     back, the address (tap to edit, swipe sideways for the next tab), the tab count and the
          menu; shown only while a tab is the window in front (Hyprland's event socket, no polling)
  full    on demand: the address editor with suggestions, the tab grid, the menu sheet and
          "Add to Home screen"; unmapped when closed

It also listens on $XDG_RUNTIME_DIR/phone-browser.sock for the shell (shell/webapps.mjs: open a
URL as a tab, bring the browser to the front), and asks the extension to minimize Chromium windows
(tabs and web apps) that have been off screen for 10 s and play no sound, so Chromium treats their
pages as hidden. Nothing animates or wakes up while idle.
"""
import json
import os
import socket
import struct
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

# The native messaging protocol owns stdout. Keep a private copy of it and send everything any
# library prints to stderr (Chromium logs a host's stderr), or one stray print breaks the port.
PROTO_OUT = os.fdopen(os.dup(1), "wb", buffering=0)
os.dup2(2, 1)
_out_lock = threading.Lock()


def screen_dark():
    try:
        with open(SCREEN_FILE) as f:
            return f.read().strip() in ("aod", "off")
    except OSError:
        return False


def send(msg):
    data = json.dumps(msg).encode()
    with _out_lock:
        try:
            PROTO_OUT.write(struct.pack("=I", len(data)) + data)
        except OSError:
            pass


send({"t": "hello"})        # first, before GTK loads: the extension learns it runs in the browser profile

import gi  # noqa: E402

gi.require_version("Gtk", "4.0")
gi.require_version("Gdk", "4.0")
gi.require_version("Gtk4LayerShell", "1.0")
gi.require_version("Gsk", "4.0")
gi.require_version("Graphene", "1.0")
from gi.repository import Gdk, Gio, GLib, Graphene, Gsk, Gtk, Pango  # noqa: E402
from gi.repository import Gtk4LayerShell as LayerShell  # noqa: E402

HOME = os.path.expanduser("~")
API = os.environ.get("PHONE_API", "http://127.0.0.1:7777")


class _PhoneToken(urllib.request.BaseHandler):
    # phone-server's per-boot token (docs/API.md "Token") on every request to the local API, read at each request
    # (a server restart keeps the file, a reboot makes a new one).
    def http_request(self, req):
        if req.host in ("127.0.0.1:7777", "localhost:7777"):
            try:
                with open(os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-token")) as f:
                    req.add_unredirected_header("X-Phone-Token", f.read().strip())
            except OSError:
                pass
        return req


urllib.request.install_opener(urllib.request.build_opener(_PhoneToken()))
EXT_ID = "oagpnekhgaaicffknadfoiebfffcegak"
UBOL_ID = "ddkjiahejlhfcafbddmgiahcphecmpfh"   # uBlock Origin Lite, installed by Chromium policy (docs/BROWSER.md "Ad blocking")
CLASS = "chrome-%s-Default" % EXT_ID     # the tab windows' Wayland app id (popups of this extension)
WORKSPACE = "name:browser"               # where they live (window rule), with the top gap
THEME_CSS = os.path.join(HOME, "phone/theme/theme.css")


def ui_scale():
    """The shell's --ui-scale (theme.css phone:scale block, docs/THEMES.md), 1 when unset, 0.8 to 1.5. Sizes in this
    file are logical px at 1 and are multiplied by it, as the shell's px are by --u. Text needs no factor here: GTK
    already draws fonts at Settings > Text size (it sets text-scaling-factor, which GTK reads as gtk-xft-dpi: 110.4 at
    1.15), the same factor the shell's --t gives its text."""
    try:
        import re
        m = re.search(r"--ui-scale\s*:\s*([\d.]+)", open(THEME_CSS).read())
        return min(1.5, max(0.8, float(m.group(1)))) if m else 1.0
    except (OSError, ValueError):
        return 1.0


U = ui_scale()
# The bar sits at the top, under the status bar (owner 2026-11-18: "url bar at top", like Chrome on Android). Height in
# logical px: 60 (the design system's tab bar, docs/DESIGN-SYSTEM.md 2.1) with a 48 px address pill and 17 px address
# text (Chrome on Android: 56 dp bar, 40 to 48 dp pill, 16 sp text; Safari about 44 to 50 pt, 17 pt). It was 56 px at
# the bottom with a 42 px pill and 15 px text, which the owner found too small (2026-11-18).
BAR_H = round(60 * U)
HIDE_AFTER_S = 10                        # off screen this long: minimized (Chromium-hidden)
SOCK = os.environ.get("PHONE_BROWSER_SOCK") or os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-browser.sock")   # PHONE_BROWSER_SOCK: tests next to a running browser
SCREEN_FILE = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-screen")   # on, aod or off (bin/aod, phone-shell.py)
PIP_TITLES = ("Picture in picture", "Picture-in-Picture")   # Chromium's floating video window (phone-shell.py PipGrip)
PIP_LOST = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-pip-lost")   # phone-shell.py, #63
SHELL_COLOR_SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-shell-color.sock")   # phone-shell.py: status bar colour
HYPR_DIR = None


LOG = os.environ.get("PHONE_BROWSER_LOG") or os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-browser-bar.log")   # PHONE_BROWSER_LOG: tests
try:
    if os.path.getsize(LOG) > 256 << 10:
        os.unlink(LOG)
except OSError:
    pass


def log(*a):
    try:
        with open(LOG, "a") as f:
            print(time.strftime("%H:%M:%S"), *a, file=f)
    except OSError:
        pass


# ---- talking to the extension ---------------------------------------------------------------

def read_exact(inp, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = inp.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def reader(on_msg):
    inp = sys.stdin.buffer
    while True:
        raw = read_exact(inp, 4)
        if raw is None:
            break
        n = struct.unpack("=I", raw)[0]
        body = read_exact(inp, n)
        if body is None:
            break
        try:
            GLib.idle_add(on_msg, json.loads(body))
        except ValueError:
            continue
    GLib.idle_add(lambda: os._exit(0))       # the browser window closed (or Chromium quit)


# ---- Hyprland -----------------------------------------------------------------------------------

def hypr_dir():
    run = os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid())
    sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
    if not sig:
        try:
            sig = max(os.listdir(run + "/hypr"), key=lambda d: os.path.getmtime(run + "/hypr/" + d))
        except (OSError, ValueError):
            return None
    return run + "/hypr/" + sig


def hreq(cmd):
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(2)
        s.connect(HYPR_DIR + "/.socket.sock")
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


def hsend(cmd):
    """Send a raw command directly over Hyprland's Unix socket (avoids spawning hyprctl)."""
    if not HYPR_DIR:
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(2)
            s.connect(HYPR_DIR + "/.socket.sock")
            s.sendall(cmd.encode())
            s.recv(4096)
        return True
    except OSError:
        return False


def hdispatch(lua):
    if not hsend("dispatch " + lua):
        subprocess.Popen(["hyprctl", "dispatch", lua], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def hyprctl_eval(lua):
    if not hsend("eval " + lua):
        subprocess.run(["hyprctl", "eval", lua], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)


def events(on_event):
    while True:
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            s.connect(HYPR_DIR + "/.socket2.sock")
            buf = b""
            while True:
                b = s.recv(4096)
                if not b:
                    break
                buf += b
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    ev, _, data = line.decode(errors="replace").partition(">>")
                    if ev in ("workspace", "workspacev2", "focusedmon", "activewindowv2", "openwindow", "closewindow",
                              "movewindowv2", "fullscreen", "activespecial", "monitoradded", "configreloaded", "windowtitlev2"):
                        GLib.idle_add(on_event, ev, data)
        except OSError:
            pass
        time.sleep(2)


def ensure_rules():
    # Tab windows: the "browser" workspace (with the bar's gap), and focused when Chromium asks
    # (switching tabs). The same rules belong in hypr/hyprland.lua; set here too so the browser
    # works before the config has them. Guarded, so they are added once per Hyprland start.
    hyprctl_eval(
        'if not PHONE_BROWSER_RULES then PHONE_BROWSER_RULES = true; '
        'hl.window_rule({ name = "phone-browser-tabs", match = { class = "^%s$" }, workspace = "%s", focus_on_activate = true }) '
        'end' % (CLASS, WORKSPACE))
    hyprctl_eval(
        'if not PHONE_WEBAPP_ACTIVATE_RULE then PHONE_WEBAPP_ACTIVATE_RULE = true; '
        'hl.window_rule({ name = "phone-webapp-activate", match = { class = "^(chrome-.+_.+-Default)$" }, focus_on_activate = true }) '
        'end')
    # the bar's gap: set at every start (outside the guard), so a new BAR_H applies without a Hyprland restart
    bar_gap()


# Where the bar sits. At the top by default (owner 2026-11-18: "url bar at top", as Chrome on Android starts out); the
# menu's "Address bar at the bottom" moves it under the thumb, as Chrome on Android's own setting does (2026-11-25).
# Kept in BAR_PREFS, read at start.
BAR_PREFS = os.path.join(HOME, ".local/share/phone/browser/bar.json")


def bar_at_bottom():
    try:
        with open(BAR_PREFS) as f:
            return bool(json.load(f).get("bottom"))
    except (OSError, ValueError, AttributeError):
        return False


BOTTOM = bar_at_bottom()


def bar_gap():
    # the browser workspace leaves the bar's height free on the bar's side
    hyprctl_eval('hl.workspace_rule({ workspace = "%s", gaps_out = { top = %d, bottom = %d } })'
                 % (WORKSPACE, 0 if BOTTOM else BAR_H, BAR_H if BOTTOM else 0))


def shell_socket(on_cmd):
    """$XDG_RUNTIME_DIR/phone-browser.sock: one JSON line per connection from the shell server
    ({"open": url} or {"front": true}), answered with "ok"."""
    try:
        os.unlink(SOCK)
    except OSError:
        pass
    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(SOCK)
    os.chmod(SOCK, 0o600)
    srv.listen(4)
    while True:
        try:
            c, _ = srv.accept()
        except OSError:
            continue
        try:
            c.settimeout(2)
            line = c.makefile("rb").readline(16384)
            GLib.idle_add(on_cmd, json.loads(line or b"{}"))
            c.sendall(b"ok\n")
        except (OSError, ValueError):
            pass
        finally:
            c.close()


def api(path, body=None, timeout=10):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(API + path, data=data, method="POST" if data is not None else "GET",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read() or b"{}")


def in_thread(fn, done):
    """Run fn() off the GTK thread, then done(result) on it."""
    def run():
        try:
            r = fn()
        except Exception as e:  # noqa: BLE001
            r = {"ok": False, "error": str(e)}
        GLib.idle_add(done, r)
    threading.Thread(target=run, daemon=True).start()


# ---- theme -----------------------------------------------------------------------------------

DEFAULT = {"bg": "#0A0A0B", "surface": "#131315", "surface-2": "#1E1E21", "text": "#EDEDEA",
           "text-dim": "#8E8E94", "accent": "#EDEDEA", "accent-text": "#0A0A0B", "border": "#222225",
           "danger": "#FF6B6B"}


def theme_vars():
    v = dict(DEFAULT)
    try:
        import re
        css = open(THEME_CSS).read()
        for k, val in re.findall(r"--([\w-]+)\s*:\s*([^;}]+)[;}]", css):
            val = val.strip()
            if k in v and (val.startswith("#") or val.startswith("rgb")):
                v[k] = val
    except OSError:
        pass
    return v


def theme_css(v):
    # fs-N: a font size (GTK scales it by Text size itself); h-N: a height or width, times --ui-scale
    v = dict(v, **{"fs-%d" % n: "%dpx" % n for n in (11, 12, 13, 14, 15, 16, 17, 18, 22, 30)},
             **{"h-%d" % n: "%dpx" % round(n * U) for n in (22, 36, 44, 46, 48, 52, 58, 60, 64)})
    return """
window.pbar, window.pfull { background: transparent; font-family: "Geist", "Inter", sans-serif; }
.bar { background: %(bg)s; border-bottom: 1px solid %(border)s; padding: 6px 6px; }
window.pbar.atbottom .bar { border-bottom: none; border-top: 1px solid %(border)s; }
.pill { background: %(surface-2)s; border-radius: 999px; min-height: %(h-48)s; padding: 0 4px 0 14px; }
.pill label.host { color: %(text)s; font-size: %(fs-17)s; font-weight: 500; }
.pill label.toast { color: %(text)s; font-size: %(fs-15)s; }
.pill image.lock { color: %(text-dim)s; }
.pill.loading { box-shadow: inset 0 -2px 0 %(accent)s; }
button.ic { min-width: %(h-44)s; min-height: %(h-44)s; padding: 0; border-radius: 999px; background: none; border: none;
            box-shadow: none; color: %(text)s; }
button.ic:active, button.row:active, .card:active { background: alpha(%(text)s, 0.12); }
button.ic:disabled { color: alpha(%(text)s, 0.35); }
.count { border: 2px solid %(text)s; border-radius: 7px; min-width: %(h-22)s; min-height: %(h-22)s; font-size: %(fs-13)s;
         font-weight: 700; color: %(text)s; padding: 0 2px; }
.full { background: %(bg)s; }
.dim { background: rgba(0, 0, 0, 0.45); }
.sheet { background: %(surface)s; border-radius: 22px 22px 0 0; padding: 8px 16px 12px 16px; }
.grab { background: alpha(%(text)s, 0.25); border-radius: 3px; min-height: 5px; min-width: 40px; margin: 2px 0 8px 0; }
button.row { background: none; border: none; box-shadow: none; border-radius: 14px; min-height: %(h-52)s; padding: 0 12px; color: %(text)s; }
button.row label { font-size: %(fs-16)s; color: %(text)s; }
.iconrow button.ic { background: %(surface-2)s; border-radius: 16px; min-width: %(h-58)s; min-height: %(h-52)s; }
.head label { font-size: %(fs-17)s; font-weight: 600; color: %(text)s; }
button.text { background: none; border: none; box-shadow: none; color: %(accent)s; font-size: %(fs-16)s; font-weight: 600;
              min-height: %(h-44)s; padding: 0 14px; }
button.primary { background: %(accent)s; color: %(accent-text)s; border-radius: 999px; min-height: %(h-46)s; font-weight: 600; font-size: %(fs-16)s;
                 border: none; box-shadow: none; padding: 0 22px; }
button.primary label { color: %(accent-text)s; }
entry.url { background: %(surface-2)s; color: %(text)s; border-radius: 999px; min-height: %(h-48)s; padding: 0 16px;
            font-size: %(fs-17)s; border: none; box-shadow: none; outline: none; caret-color: %(accent)s; }
entry.url.error { box-shadow: inset 0 0 0 2px %(danger)s; }
entry.url selection { background: alpha(%(accent)s, 0.35); }
list.sugg, list.sugg row { background: none; }
list.sugg row { min-height: %(h-60)s; padding: 4px 16px; border-radius: 14px; }
list.sugg row:active { background: alpha(%(text)s, 0.10); }
list.sugg label.t { color: %(text)s; font-size: %(fs-16)s; }
list.sugg label.u { color: %(text-dim)s; font-size: %(fs-13)s; }
list.sugg image { color: %(text-dim)s; }
flowbox, flowboxchild { background: none; padding: 0; outline: none; }
.card { background: %(surface-2)s; border-radius: 16px; border: 2px solid transparent; }
.card.active { border-color: %(accent)s; }
.card label.t { color: %(text)s; font-size: %(fs-13)s; font-weight: 500; }
.card image.fav { color: %(text-dim)s; }
.card .thumb { background: %(surface)s; }
button.x { min-width: %(h-44)s; min-height: %(h-44)s; border-radius: 999px; background: none; color: %(text-dim)s;
           border: none; box-shadow: none; padding: 0; margin: 0; }
button.x:active { background: alpha(%(text)s, 0.12); }
button.fab { min-width: %(h-52)s; min-height: %(h-52)s; border-radius: 999px; background: %(accent)s; color: %(accent-text)s;
             border: none; box-shadow: none; padding: 0; }
button.fab:active { background: alpha(%(accent)s, 0.75); }
label.findn { color: %(text-dim)s; font-size: %(fs-13)s; padding: 0 4px; }
label.dimtext { color: %(text-dim)s; font-size: %(fs-13)s; }
switch { background: alpha(%(text)s, 0.18); border: none; }
switch:checked { background: %(accent)s; }
switch slider { background: %(text)s; }
switch:checked slider { background: %(accent-text)s; }
.appicon { border-radius: 16px; background: %(surface-2)s; min-width: %(h-64)s; min-height: %(h-64)s; }
label.title { color: %(text)s; font-size: %(fs-22)s; font-weight: 700; }
button.mic { min-width: %(h-44)s; min-height: %(h-44)s; border-radius: 999px; background: none; border: none; box-shadow: none; color: %(text)s; }
button.mic.on { background: %(accent)s; color: %(accent-text)s; }
""" % v


# ---- small widgets ------------------------------------------------------------------------------

GLYPH = {"go-previous-symbolic": "‹", "go-next-symbolic": "›", "view-refresh-symbolic": "↻",
         "process-stop-symbolic": "✕", "view-more-symbolic": "⋯", "list-add-symbolic": "+",
         "window-close-symbolic": "✕", "starred-symbolic": "★", "non-starred-symbolic": "☆",
         "edit-find-symbolic": "⌕", "send-to-symbolic": "↗", "channel-secure-symbolic": "",
         "channel-insecure-symbolic": "!", "web-browser-symbolic": "○", "document-open-recent-symbolic": "◷",
         "system-search-symbolic": "⌕", "go-up-symbolic": "⌃", "go-down-symbolic": "⌄"}


def icon(name, size=20):
    theme = Gtk.IconTheme.get_for_display(Gdk.Display.get_default())
    if theme.has_icon(name):
        im = Gtk.Image.new_from_icon_name(name)
        im.set_pixel_size(size)
        return im
    lb = Gtk.Label(label=GLYPH.get(name, "•"))
    return lb


def ic_button(name, cb, size=20):
    b = Gtk.Button()
    b.add_css_class("ic")
    b.set_child(icon(name, size))
    b.connect("clicked", lambda *_: cb())
    return b


def row_button(name, text, cb):
    b = Gtk.Button()
    b.add_css_class("row")
    box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=14)
    box.append(icon(name, 20))
    lb = Gtk.Label(label=text, xalign=0)
    lb.set_hexpand(True)
    box.append(lb)
    b.set_child(box)
    b.connect("clicked", lambda *_: cb())
    b._label = lb
    return b


def row_switch(name, text, cb):
    # A menu row with a switch on the right; a tap anywhere on the row flips it (cb(new_state)).
    b = Gtk.Button()
    b.add_css_class("row")
    box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=14)
    box.append(icon(name, 20))
    lb = Gtk.Label(label=text, xalign=0)
    lb.set_hexpand(True)
    box.append(lb)
    sw = Gtk.Switch()
    sw.set_can_target(False)
    sw.set_valign(Gtk.Align.CENTER)
    box.append(sw)
    b.set_child(box)
    b.connect("clicked", lambda *_: cb(not sw.get_active()))
    b._switch = sw
    return b


def clear(container):
    child = container.get_first_child()
    while child is not None:
        nxt = child.get_next_sibling()
        container.remove(child)
        child = nxt


def point_in(src, dest, x, y):
    """(x, y) of src's point in dest's coordinates, or None. PyGObject 3.58 (the phone since 8.1) returns (x, y) or
    None from translate_coordinates, older ones (ok, x, y). The tab grid unpacked three values, so with 3.58 every tap
    on a tab card raised ValueError and the tab was never switched to (found 2026-11-25)."""
    r = src.translate_coordinates(dest, x, y)
    if r is None:
        return None
    r = tuple(r)
    if len(r) == 3:
        return (r[1], r[2]) if r[0] else None
    return r if len(r) == 2 else None


def texture_of(b64):
    """A base64 JPEG or PNG from the extension as a texture, None when it cannot be read."""
    if not b64:
        return None
    try:
        import base64
        return Gdk.Texture.new_from_bytes(GLib.Bytes.new(base64.b64decode(b64)))
    except (GLib.Error, ValueError):
        return None


class Slide(Gtk.Widget):
    """A tab card in the grid that can be drawn shifted sideways (a finger swiping it away). A shift allocates only
    this widget again with a transform on its child; the grid is not laid out again, so the card follows the finger
    at the panel's rate."""

    def __init__(self, child):
        super().__init__()
        self.dx = 0.0
        self.card = child
        child.set_parent(self)

    def do_get_request_mode(self):
        return self.card.get_request_mode() if self.card else Gtk.SizeRequestMode.CONSTANT_SIZE

    def do_measure(self, orientation, for_size):
        if not self.card:
            return (0, 0, -1, -1)
        m = self.card.measure(orientation, for_size)
        return (m[0], m[1], -1, -1)

    def do_size_allocate(self, width, height, baseline):
        if not self.card:
            return
        t = None
        if self.dx:
            p = Graphene.Point()
            p.init(self.dx, 0)
            t = Gsk.Transform.new().translate(p)
        self.card.allocate(width, height, baseline, t)

    def shift(self, dx):
        self.dx = float(dx)
        self.queue_allocate()

    def drop(self):
        # before the grid lets go of it: GTK complains about a widget finalized with a child
        if self.card:
            self.card.unparent()
            self.card = None


class Thumb(Gtk.Widget):
    """The picture on a tab card: the page as last seen (a small JPEG from the extension, kept as one texture and
    drawn scaled, its top edge kept), else the site's icon in the middle. A little taller than wide, whatever the
    picture's own shape, so every card is the same size."""
    ASPECT = 1.06
    GLOBE = None        # the icon theme's globe, looked up once

    def __init__(self):
        super().__init__()
        self.tex = None
        self.icon = None
        self.add_css_class("thumb")

    def do_get_request_mode(self):
        return Gtk.SizeRequestMode.HEIGHT_FOR_WIDTH

    def do_measure(self, orientation, for_size):
        if orientation == Gtk.Orientation.VERTICAL:
            h = round((for_size if for_size > 0 else 170) * self.ASPECT)
            return (h, h, -1, -1)
        return (40, 170, -1, -1)

    def set_picture(self, tex, icon=None):
        self.tex, self.icon = tex, icon
        self.queue_draw()

    def do_snapshot(self, snapshot):
        w, h = self.get_width(), self.get_height()
        if not w or not h:
            return
        r = Graphene.Rect()
        if self.tex:
            tw, th = self.tex.get_width(), self.tex.get_height()
            s = max(w / tw, h / th)
            clip = Graphene.Rect()
            clip.init(0, 0, w, h)
            snapshot.push_clip(clip)
            r.init((w - tw * s) / 2, 0, tw * s, th * s)
            snapshot.append_texture(self.tex, r)
            snapshot.pop()
        elif self.icon:
            side = min(48 * U, w / 2)
            r.init((w - side) / 2, (h - side) / 2, side, side)
            snapshot.append_texture(self.icon, r)
        else:
            # neither (the new tab page, a page with no icon): the globe, dimmed, never an empty card
            side = min(40 * U, w / 2)
            if Thumb.GLOBE is None:
                theme = Gtk.IconTheme.get_for_display(self.get_display())
                Thumb.GLOBE = theme.lookup_icon("web-browser-symbolic", None, 48, 2, Gtk.TextDirection.NONE, 0)
            col = self.get_color()
            col.alpha = 0.4
            p = Graphene.Point()
            p.init((w - side) / 2, (h - side) / 2)
            snapshot.save()
            snapshot.translate(p)
            Thumb.GLOBE.snapshot_symbolic(snapshot, side, side, [col])
            snapshot.restore()


def host_of(url):
    try:
        u = urllib.parse.urlparse(url)
    except ValueError:
        return url
    if u.scheme in ("http", "https"):
        h = u.hostname or ""
        return h[4:] if h.startswith("www.") else h
    if url.startswith("chrome://newtab") or url in ("", "about:blank") or url.startswith("chrome-extension://%s/newtab" % EXT_ID):
        return ""
    if url.startswith("chrome-extension://%s/downloads" % EXT_ID) or url.startswith("chrome://downloads"):
        return "Downloads"
    if url.startswith("chrome-extension://%s/history" % EXT_ID) or url.startswith("chrome://history"):
        return "History"
    if url.startswith("chrome-extension://%s/bookmarks" % EXT_ID) or url.startswith("chrome://bookmarks"):
        return "Bookmarks"
    if url.startswith("chrome://password-manager"):
        return "Passwords"
    if url.startswith("chrome://settings"):
        return "Settings"
    if url.startswith("chrome-extension://%s/" % UBOL_ID):
        return "Ad blocker"
    return url.split("?")[0][:60]


# ---- the UI -------------------------------------------------------------------------------------

class Bar:
    def __init__(self):
        self.state = {"tab": {"url": "", "title": "", "loading": False}, "count": 1, "bookmarked": False, "desktop": False}
        self.front = False          # the browser window is on the visible workspace
        self.addr = None            # Hyprland address of the tab window in front
        self.hide_timers = {}       # address -> GLib source: minimize when it fires
        self.asked = set()          # addresses already minimized (until they are on screen again)
        self.onscreen = set()       # addresses of the windows on screen (top of a shown workspace)
        self.dark = screen_dark()   # AOD or screen off: audible windows are minimized too (#124)
        self.clients = {}           # address -> Hyprland client, as of the last sync
        self.colors = {}            # address -> page colour last sent to the shell (status bar)
        self.color_wait = {}        # page title -> colour report whose window Hyprland did not show yet
        self.mode = None            # None (just the bar), "edit", "tabs", "menu", "install"
        self.finding = False
        self.sync_pending = False
        self.toast_id = 0
        self.install_info = None
        self.theme_mtime = None
        self.cards = []             # the tab grid's cards in order: {id, slide, card, thumb, title, fav, x, closed}
        self.thumbs = {}            # tab window id -> (version, texture): the pages as last seen, while the grid is in use
        self.icons = {}             # host -> texture: site icons for the cards
        self.home = None            # the new tab page (GET /api/browser "home": kind, url, custom, engine, choices)
        self.hold = None            # address of the tab kept in front while placeholders open behind it ("" = not mapped yet)
        self.entry_quiet = False    # the address field is being filled by open_edit, not typed in
        self.tabs_at = 0            # when the grid was opened (log: how long its cards took)
        self.tabs_drop = 0          # GLib source: the pictures are let go a while after the grid closed

        self.css = Gtk.CssProvider()
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), self.css, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        self.load_theme()

        # bar surface
        self.barwin = Gtk.Window(title="phone-browser-bar")
        self.barwin.add_css_class("pbar")
        self.barwin.set_decorated(False)
        LayerShell.init_for_window(self.barwin)
        LayerShell.set_layer(self.barwin, LayerShell.Layer.TOP)
        LayerShell.set_namespace(self.barwin, "phone-browser-bar")
        # Top, below the status bar (or bottom, above the gesture bar: place_bar): exclusive zone 0 keeps it out of
        # the status bar's zone (and the camera hole)
        for e in (LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(self.barwin, e, True)
        self.place_bar()
        LayerShell.set_exclusive_zone(self.barwin, 0)
        LayerShell.set_keyboard_mode(self.barwin, LayerShell.KeyboardMode.NONE)
        self.barstack = Gtk.Stack()
        self.barstack.set_size_request(-1, BAR_H)
        self.barstack.add_named(self.build_bar(), "bar")
        self.barstack.add_named(self.build_find(), "find")
        self.barwin.set_child(self.barstack)
        self.barwin.set_default_size(360, BAR_H)
        kb = Gtk.EventControllerKey()
        kb.connect("key-pressed", self.on_key)
        self.barwin.add_controller(kb)

        # full surface (editor, tabs, menu, install)
        self.fullwin = Gtk.Window(title="phone-browser-full")
        self.fullwin.add_css_class("pfull")
        self.fullwin.set_decorated(False)
        LayerShell.init_for_window(self.fullwin)
        LayerShell.set_layer(self.fullwin, LayerShell.Layer.TOP)
        LayerShell.set_namespace(self.fullwin, "phone-browser-full")
        for e in (LayerShell.Edge.TOP, LayerShell.Edge.BOTTOM, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(self.fullwin, e, True)
        LayerShell.set_exclusive_zone(self.fullwin, 0)
        # ON_DEMAND, not EXCLUSIVE: Hyprland sends every touch to an exclusive layer, so the on-screen
        # keyboard showed but its keys never got a touch and nothing could be typed (issue #502)
        LayerShell.set_keyboard_mode(self.fullwin, LayerShell.KeyboardMode.ON_DEMAND)
        self.fullstack = Gtk.Stack()
        self.fullstack.add_named(self.build_edit(), "edit")
        self.fullstack.add_named(self.build_tabs(), "tabs")
        self.fullstack.add_named(self.build_menu(), "menu")
        self.fullstack.add_named(self.build_install(), "install")
        self.fullstack.add_named(self.build_home(), "home")
        self.fullwin.set_child(self.fullstack)
        kb = Gtk.EventControllerKey()
        kb.connect("key-pressed", self.on_key)
        self.fullwin.add_controller(kb)

    # -- theme --

    def load_theme(self):
        try:
            mt = os.path.getmtime(THEME_CSS)
        except OSError:
            mt = 0
        if mt == self.theme_mtime:
            return
        self.theme_mtime = mt
        css = theme_css(theme_vars())
        try:
            self.css.load_from_string(css)
        except AttributeError:
            self.css.load_from_data(css, -1)

    # -- building --

    def build_bar(self):
        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=2)
        box.add_css_class("bar")
        self.back_btn = ic_button("go-previous-symbolic", lambda: send({"t": "back"}), 24)
        box.append(self.back_btn)

        pill = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        pill.add_css_class("pill")
        pill.set_hexpand(True)
        self.lock = icon("channel-secure-symbolic", 16)
        self.lock.add_css_class("lock")
        pill.append(self.lock)
        self.host_lbl = Gtk.Label(label="", xalign=0.5)
        self.host_lbl.add_css_class("host")
        self.host_lbl.set_hexpand(True)
        self.host_lbl.set_ellipsize(Pango.EllipsizeMode.END)
        pill.append(self.host_lbl)
        self.reload_btn = ic_button("view-refresh-symbolic", self.reload_or_stop, 20)
        self.reload_btn.set_size_request(44, 44)
        pill.append(self.reload_btn)
        drag = Gtk.GestureDrag()
        drag.connect("drag-end", self.on_pill_drag)
        pill.add_controller(drag)
        self.pill = pill
        box.append(pill)

        self.count_lbl = Gtk.Label(label="1")
        self.count_lbl.add_css_class("count")
        # centred: a button stretches its child, and the outlined square filled the whole 44 px target (2026-11-25)
        self.count_lbl.set_halign(Gtk.Align.CENTER)
        self.count_lbl.set_valign(Gtk.Align.CENTER)
        tb = Gtk.Button()
        tb.add_css_class("ic")
        tb.set_child(self.count_lbl)
        tb.connect("clicked", lambda *_: self.open_tabs())
        box.append(tb)
        box.append(ic_button("view-more-symbolic", self.open_menu, 24))
        return box

    def build_find(self):
        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=4)
        box.add_css_class("bar")
        self.find_entry = Gtk.Entry()
        self.find_entry.add_css_class("url")
        self.find_entry.set_hexpand(True)
        self.find_entry.set_placeholder_text("Find in page")
        self.find_entry.set_input_hints(Gtk.InputHints.NO_SPELLCHECK)
        # Typing searches from what is on screen (200 ms after the last key); Enter and the arrows step through the
        # matches. The count ("3/12") comes back from the page (bg.js pageFind), as in Chrome on Android (2026-11-25).
        self.find_entry.connect("changed", lambda *_: self.debounce("find", 200, lambda: send({"t": "find", "q": self.find_entry.get_text(), "fresh": True})))
        self.find_entry.connect("activate", lambda *_: send({"t": "find", "q": self.find_entry.get_text()}))
        box.append(self.find_entry)
        self.find_count = Gtk.Label(label="")
        self.find_count.add_css_class("findn")
        box.append(self.find_count)
        box.append(ic_button("go-up-symbolic", lambda: send({"t": "find", "q": self.find_entry.get_text(), "back": True})))
        box.append(ic_button("go-down-symbolic", lambda: send({"t": "find", "q": self.find_entry.get_text()})))
        done = Gtk.Button(label="Done")
        done.add_css_class("text")
        done.connect("clicked", lambda *_: self.end_find())
        box.append(done)
        return box

    def build_edit(self):
        # The address field where the bar is (top), suggestions under it, best first; the keyboard below them.
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        box.add_css_class("full")
        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=4)
        row.add_css_class("bar")
        row.set_size_request(-1, BAR_H)
        self.entry = Gtk.Entry()
        self.entry.add_css_class("url")
        self.entry.set_hexpand(True)
        self.entry.set_placeholder_text("Search or type a web address")
        self.entry.set_input_purpose(Gtk.InputPurpose.URL)
        self.entry.set_input_hints(Gtk.InputHints.NO_SPELLCHECK | Gtk.InputHints.LOWERCASE)
        def on_entry_changed(*_):
            txt = self.entry.get_text()
            self.entry.set_icon_from_icon_name(Gtk.EntryIconPosition.SECONDARY, "edit-clear-symbolic" if txt else None)
            if self.entry_quiet:        # open_edit put the page's address in: its own list (this page, the top sites) stays
                return
            self.debounce("sugg", 60, lambda: send({"t": "suggest", "q": self.entry.get_text()}))
        self.entry.connect("changed", on_entry_changed)
        self.entry.connect("icon-release", lambda e, pos: (e.set_text(""), e.grab_focus()) if pos == Gtk.EntryIconPosition.SECONDARY else None)
        self.entry.connect("activate", lambda *_: self.go(self.entry.get_text()))
        row.append(self.entry)
        self.mic_btn = Gtk.Button()
        self.mic_btn.add_css_class("mic")
        self.mic_btn.set_child(icon("audio-input-microphone-symbolic", 22))
        self.mic_btn.connect("clicked", lambda *_: self.dictate())
        row.append(self.mic_btn)
        cancel = Gtk.Button(label="Cancel")
        cancel.add_css_class("text")
        cancel.connect("clicked", lambda *_: self.close_full())
        row.append(cancel)
        box.append(row)
        sw = Gtk.ScrolledWindow()
        sw.set_vexpand(True)
        sw.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        self.sugg = Gtk.ListBox()
        self.sugg.add_css_class("sugg")
        self.sugg.set_selection_mode(Gtk.SelectionMode.NONE)
        self.sugg.set_valign(Gtk.Align.START)
        self.sugg.connect("row-activated", self.on_sugg)
        sw.set_child(self.sugg)
        box.append(sw)
        return box

    def build_tabs(self):
        box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=0)
        box.add_css_class("full")
        head = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        head.add_css_class("head")
        head.set_margin_start(16)
        head.set_margin_top(6)
        self.tabs_title = Gtk.Label(label="Tabs", xalign=0)
        self.tabs_title.set_hexpand(True)
        head.append(self.tabs_title)
        done = Gtk.Button(label="Done")
        done.add_css_class("text")
        done.connect("clicked", lambda *_: self.close_full())
        head.append(done)
        box.append(head)
        sw = Gtk.ScrolledWindow()
        sw.set_vexpand(True)
        sw.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        # Two cards across, as Chrome on Android and iOS show their tabs (three made each page's picture 118 px wide,
        # too small to tell pages apart, 2026-11-25); open_tabs allows more on a wide (turned) screen.
        self.grid = Gtk.FlowBox()
        self.grid.set_selection_mode(Gtk.SelectionMode.NONE)
        self.grid.set_min_children_per_line(2)
        self.grid.set_max_children_per_line(2)
        self.grid.set_homogeneous(True)
        self.grid.set_row_spacing(12)
        self.grid.set_column_spacing(12)
        self.grid.set_margin_start(12)
        self.grid.set_margin_end(12)
        self.grid.set_margin_top(8)
        self.grid.set_margin_bottom(12)
        self.grid.set_valign(Gtk.Align.START)
        sw.set_child(self.grid)
        self.grid_sw = sw
        box.append(sw)
        foot = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        foot.add_css_class("bar")
        ca = Gtk.Button(label="Close all")
        ca.add_css_class("text")
        ca.connect("clicked", lambda *_: (send({"t": "closeall"}), self.close_full()))
        foot.append(ca)
        sp = Gtk.Box()
        sp.set_hexpand(True)
        foot.append(sp)
        # New tab: a filled round button at the bottom right, under the thumb
        plus = Gtk.Button()
        plus.add_css_class("fab")
        plus.set_child(icon("list-add-symbolic", 24))
        plus.connect("clicked", lambda *_: self.new_tab())
        plus.set_margin_end(10)
        plus.set_margin_top(2)
        plus.set_margin_bottom(4)
        foot.append(plus)
        box.append(foot)
        return box

    def build_menu(self):
        ov = Gtk.Overlay()
        dim = Gtk.Box()
        dim.add_css_class("dim")
        dim.set_vexpand(True)
        click = Gtk.GestureClick()
        click.connect("released", lambda *_: self.close_full())
        dim.add_controller(click)
        ov.set_child(dim)
        sheet = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        sheet.add_css_class("sheet")
        sheet.set_valign(Gtk.Align.END)
        grab = Gtk.Box()
        grab.add_css_class("grab")
        grab.set_halign(Gtk.Align.CENTER)
        sheet.append(grab)
        icons_row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8, homogeneous=True)
        icons_row.add_css_class("iconrow")
        icons_row.set_margin_bottom(8)
        self.fwd_btn = ic_button("go-next-symbolic", lambda: self.menu_do({"t": "fwd"}), 22)
        icons_row.append(self.fwd_btn)
        icons_row.append(ic_button("view-refresh-symbolic", lambda: self.menu_do({"t": "reload"}), 22))
        self.star_btn = ic_button("non-starred-symbolic", lambda: self.menu_do({"t": "bookmark"}), 22)
        icons_row.append(self.star_btn)
        icons_row.append(ic_button("send-to-symbolic", lambda: self.menu_do({"t": "share"}), 22))
        icons_row.append(ic_button("edit-find-symbolic", self.start_find, 22))
        sheet.append(icons_row)
        sw = Gtk.ScrolledWindow()
        sw.set_policy(Gtk.PolicyType.NEVER, Gtk.PolicyType.AUTOMATIC)
        sw.set_propagate_natural_height(True)
        sw.set_max_content_height(round(520 * U))        # open_menu sets it from the screen's height
        self.menu_sw = sw
        rows = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        rows.append(row_button("list-add-symbolic", "New tab", self.new_tab))
        self.reopen_row = row_button("edit-undo-symbolic", "Reopen closed tab", lambda: self.menu_do({"t": "reopen"}))
        self.reopen_row.set_visible(False)
        rows.append(self.reopen_row)
        self.install_row = row_button("go-home-symbolic", "Add to Home screen", self.install_or_open)
        rows.append(self.install_row)
        # The welcome flow's "Popular sites" picker (shell/welcome.mjs, docs/ONBOARDING.md): many web apps at once
        rows.append(row_button("view-app-grid-symbolic", "Add web apps", self.open_sites))
        self.desktop_row = row_button("computer-symbolic", "Desktop site", lambda: self.menu_do({"t": "desktop"}))
        rows.append(self.desktop_row)
        # the page's biggest video into a floating window (#35); the shell sends the key press Chromium wants as the
        # user gesture (a tap here is on the bar, not in the page), then asks the extension
        rows.append(row_button("view-restore-symbolic", "Picture in picture", self.pip_now))
        self.site_settings_row = row_button("preferences-system-privacy-symbolic", "Site settings & permissions", self.open_site_settings)
        self.site_settings_row.set_visible(False)
        rows.append(self.site_settings_row)
        self.bottom_row = row_switch("go-bottom-symbolic", "Address bar at the bottom", self.set_bottom)
        rows.append(self.bottom_row)
        rows.append(row_button("tab-new-symbolic", "New tab page", self.open_home))
        self.autoplay_row = row_switch("media-playback-pause-symbolic", "Pause muted videos", self.set_autoplay)
        rows.append(self.autoplay_row)
        self.adblock_row = row_switch("security-high-symbolic", "Block ads", self.set_adblock)
        rows.append(self.adblock_row)
        self.adsites_row = row_button("preferences-other-symbolic", "Ad blocker settings",
                                      lambda: self.menu_do({"t": "newtab", "url": "chrome-extension://%s/dashboard.html" % UBOL_ID}))
        rows.append(self.adsites_row)
        rows.append(row_button("folder-download-symbolic", "Downloads", lambda: self.menu_do({"t": "newtab", "url": "chrome-extension://%s/downloads.html" % EXT_ID})))
        rows.append(row_button("document-open-recent-symbolic", "History", lambda: self.menu_do({"t": "newtab", "url": "chrome-extension://%s/history.html" % EXT_ID})))
        rows.append(row_button("user-bookmarks-symbolic", "Bookmarks", lambda: self.menu_do({"t": "newtab", "url": "chrome-extension://%s/bookmarks.html" % EXT_ID})))
        rows.append(row_button("dialog-password-symbolic", "Passwords", lambda: self.menu_do({"t": "newtab", "url": "chrome://password-manager/passwords"})))
        rows.append(row_button("emblem-system-symbolic", "Settings", lambda: self.menu_do({"t": "newtab", "url": "chrome://settings"})))
        sw.set_child(rows)
        sheet.append(sw)
        ov.add_overlay(sheet)
        return ov

    def build_home(self):
        # "New tab page" (menu): what a new tab shows. The choice lives in the shell's settings (GET and POST
        # /api/browser "home", shell/webapps.mjs); the extension gets it from here ({t: "home"}) and uses it for the
        # next new tab. Owner 2026-11-25: google.com itself by default, the built-in page, a few others, or any address.
        ov = Gtk.Overlay()
        dim = Gtk.Box()
        dim.add_css_class("dim")
        dim.set_vexpand(True)
        click = Gtk.GestureClick()
        click.connect("released", lambda *_: self.close_full())
        dim.add_controller(click)
        ov.set_child(dim)
        sheet = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6)
        sheet.add_css_class("sheet")
        sheet.set_valign(Gtk.Align.END)
        t = Gtk.Label(label="New tab page", xalign=0)
        t.add_css_class("title")
        sheet.append(t)
        sub = Gtk.Label(label="What a new tab shows. With no connection the built-in page shows instead.", xalign=0, wrap=True)
        sub.add_css_class("dimtext")
        sheet.append(sub)
        self.home_rows = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        sheet.append(self.home_rows)
        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        self.home_entry = Gtk.Entry()
        self.home_entry.add_css_class("url")
        self.home_entry.set_hexpand(True)
        self.home_entry.set_placeholder_text("example.com")
        self.home_entry.set_input_purpose(Gtk.InputPurpose.URL)
        self.home_entry.set_input_hints(Gtk.InputHints.NO_SPELLCHECK | Gtk.InputHints.LOWERCASE)
        self.home_entry.connect("activate", lambda *_: self.pick_home("custom", self.home_entry.get_text()))
        self.home_entry.connect("changed", lambda *_: (self.home_entry.remove_css_class("error"), self.home_note.set_label("")))
        row.append(self.home_entry)
        use = Gtk.Button(label="Use")
        use.add_css_class("primary")
        use.connect("clicked", lambda *_: self.pick_home("custom", self.home_entry.get_text()))
        row.append(use)
        sheet.append(row)
        self.home_note = Gtk.Label(label="", xalign=0, wrap=True)
        self.home_note.add_css_class("dimtext")
        sheet.append(self.home_note)
        ov.add_overlay(sheet)
        return ov

    def fill_home(self):
        h = self.home or {}
        clear(self.home_rows)
        first = None
        for ch in h.get("choices") or []:
            cid = ch.get("id")
            if cid == "custom" and not ch.get("url"):
                continue                    # no address yet: the field below is the way to set one
            b = Gtk.Button()
            b.add_css_class("row")
            box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=14)
            mark = icon("object-select-symbolic", 20)
            mark.set_opacity(1.0 if cid == h.get("kind") else 0.0)       # the check on the page in use
            box.append(mark)
            lb = Gtk.Label(label=ch.get("name") or cid, xalign=0)
            box.append(lb)
            detail = ch.get("note") or (host_of(ch["url"]) if (ch.get("url") or "").startswith("http") else "")
            d = Gtk.Label(label=detail, xalign=1)
            d.add_css_class("dimtext")
            d.set_hexpand(True)
            d.set_ellipsize(Pango.EllipsizeMode.MIDDLE)
            box.append(d)
            b.set_child(box)
            b.connect("clicked", lambda _b, k=cid: self.pick_home(k))
            self.home_rows.append(b)
            first = first or b
        self.home_entry.set_text(h.get("custom") or "")
        self.home_entry.remove_css_class("error")
        self.home_note.set_label("" if h.get("choices") else "The phone's settings are not answering. Try again in a moment.")
        return first

    def open_sites(self):
        self.close_full()
        in_thread(lambda: api("/api/welcome", {"open": True, "page": "sites"}, timeout=5),
                  lambda r: None if (r or {}).get("ok") is not False else self.toast("Could not open the list"))

    def open_home(self):
        first = self.fill_home()
        self.show_full("home")
        if first is not None:               # a row, not the field: the keyboard comes up only when the field is tapped
            GLib.idle_add(lambda: (first.grab_focus(), False)[1])
        self.load_home(lambda: self.mode == "home" and self.fill_home())

    def load_home(self, then=None):
        def done(r):
            h = (r or {}).get("home")
            if isinstance(h, dict):
                self.set_home(h)
                if then:
                    then()
        in_thread(lambda: api("/api/browser", timeout=5), done)

    def load_notify(self):
        # The owner's notification answers per site (shell/webnotify.mjs), on to the extension, which sets Chromium's
        # own setting for each: at every bar start, so answers changed in Settings while the browser was closed apply.
        def done(r):
            if isinstance((r or {}).get("rules"), dict):
                send({"t": "notify", "rules": r["rules"]})
        in_thread(lambda: api("/api/web-notify/sites", timeout=5), done)

    def set_home(self, h):
        self.home = h
        send({"t": "home", "home": {"kind": h.get("kind") or "google", "url": h.get("url") or "", "engine": h.get("engine") or "Google"}})

    def pick_home(self, kind, url=None):
        body = {"home": {"kind": kind}}
        if url is not None:
            if not url.strip():
                self.home_entry.add_css_class("error")
                self.home_note.set_label("Type a web address, like example.com")
                return
            body["home"]["url"] = url.strip()

        def done(r):
            h = (r or {}).get("home")
            if r and r.get("ok") and isinstance(h, dict):
                self.set_home(h)
                self.close_full()
                name = next((c.get("name") for c in h.get("choices") or [] if c.get("id") == h.get("kind")), "") or "it"
                self.toast("New tabs: %s" % (host_of(h.get("url") or "") if h.get("kind") == "custom" else name))
                log("new tab page:", h.get("kind"), h.get("url") or "")
            elif self.mode == "home":
                if url is not None:
                    self.home_entry.add_css_class("error")
                self.home_note.set_label((r or {}).get("error") or "Could not save it")
        in_thread(lambda: api("/api/browser", body, timeout=5), done)

    def build_install(self):
        ov = Gtk.Overlay()
        dim = Gtk.Box()
        dim.add_css_class("dim")
        dim.set_vexpand(True)
        ov.set_child(dim)
        sheet = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=10)
        sheet.add_css_class("sheet")
        sheet.set_valign(Gtk.Align.END)
        t = Gtk.Label(label="Add to Home screen", xalign=0)
        t.add_css_class("title")
        sheet.append(t)
        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=12)
        # The icon at home screen size, rounded: a Gtk.Image keeps its pixel size (a Gtk.Picture took the texture's own
        # size, so a 1024 px manifest icon filled half the sheet, 2026-11-18).
        frame = Gtk.Box()
        frame.add_css_class("appicon")
        frame.set_overflow(Gtk.Overflow.HIDDEN)
        frame.set_valign(Gtk.Align.CENTER)
        self.inst_icon = Gtk.Image()
        self.inst_icon.set_pixel_size(64)
        frame.append(self.inst_icon)
        row.append(frame)
        col = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=4)
        col.set_hexpand(True)
        self.inst_name = Gtk.Entry()
        self.inst_name.add_css_class("url")
        col.append(self.inst_name)
        self.inst_url = Gtk.Label(label="", xalign=0)
        self.inst_url.add_css_class("dimtext")
        self.inst_url.set_ellipsize(Pango.EllipsizeMode.END)
        col.append(self.inst_url)
        row.append(col)
        sheet.append(row)
        self.inst_note = Gtk.Label(label="", xalign=0, wrap=True)
        self.inst_note.add_css_class("dimtext")
        sheet.append(self.inst_note)
        btns = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        btns.set_halign(Gtk.Align.END)
        c = Gtk.Button(label="Cancel")
        c.add_css_class("text")
        c.connect("clicked", lambda *_: self.close_full())
        btns.append(c)
        self.inst_cancel = c
        self.inst_add = Gtk.Button(label="Add")
        self.inst_add.add_css_class("primary")
        self.inst_add.connect("clicked", lambda *_: self.do_install())
        btns.append(self.inst_add)
        sheet.append(btns)
        ov.add_overlay(sheet)
        return ov

    # -- helpers --

    _timers = {}

    def debounce(self, key, ms, fn):
        old = self._timers.pop(key, None)
        if old:
            GLib.source_remove(old)

        def fire():
            self._timers.pop(key, None)
            fn()
            return False
        self._timers[key] = GLib.timeout_add(ms, fire)

    def toast(self, text, ms=2200):
        self.toast_id += 1
        tid = self.toast_id
        self.host_lbl.set_label(text)
        self.host_lbl.add_css_class("toast")

        def back():
            if tid == self.toast_id:
                self.host_lbl.remove_css_class("toast")
                self.render()
            return False
        GLib.timeout_add(ms, back)

    def go(self, text):
        text = text.strip()
        if text:
            send({"t": "nav", "text": text})
        self.close_full()

    def reload_or_stop(self):
        send({"t": "stop" if self.state["tab"].get("loading") else "reload"})

    def on_pill_drag(self, g, dx, dy):
        if abs(dx) > 50 and abs(dx) > 1.5 * abs(dy):
            send({"t": "step", "dir": -1 if dx > 0 else 1})
        elif (-dy if BOTTOM else dy) > 40 and abs(dy) > 1.5 * abs(dx):
            self.open_tabs()            # a swipe from the bar into the page: down from the top, up from the bottom
        elif abs(dx) < 12 and abs(dy) < 12:
            self.open_edit(None)

    def on_key(self, _ctl, keyval, _code, state):
        alt = bool(state & Gdk.ModifierType.ALT_MASK)
        if keyval == Gdk.KEY_Escape or (alt and keyval == Gdk.KEY_Left):
            if self.mode:
                self.close_full()
                return True
            if self.finding:
                self.end_find()
                return True
        return False

    # -- modes --

    def show_full(self, mode):
        if self.tabs_drop:
            GLib.source_remove(self.tabs_drop)
            self.tabs_drop = 0
        self.mode = mode
        self.fullstack.set_visible_child_name(mode)
        self.fullwin.set_visible(True)

    def dictate(self):
        # The mic in the address editor (and on the new tab page): the phone's own dictation (docs/VOICE.md), no
        # network. A tap starts it; it ends on a pause (or a second tap), and the words are searched or opened.
        if getattr(self, "listening", False):
            in_thread(lambda: api("/api/dictation/stop", {}, timeout=20), lambda r: None)
            return
        self.listening = True
        self.mic_btn.add_css_class("on")
        self.entry.set_text("")
        self.entry.set_placeholder_text("Listening…")

        def run():
            r = api("/api/dictation/start", {"client": "browser", "silenceMs": 1400, "maxSeconds": 20, "stream": True}, timeout=10)
            if r.get("ok") is False:
                return r
            seen = False
            for _ in range(150):                     # 30 s at most
                time.sleep(0.2)
                st = api("/api/dictation", timeout=5)
                if st.get("state") in ("loading", "listening", "transcribing"):
                    seen = True
                elif seen or st.get("state") == "idle":
                    return {"ok": True, "text": (st.get("text") or "").strip()}
            return {"ok": False}

        def done(r):
            self.listening = False
            self.mic_btn.remove_css_class("on")
            self.entry.set_placeholder_text("Search or type a web address")
            text = (r or {}).get("text") or ""
            if self.mode == "edit" and text:
                self.entry.set_text(text)
                self.go(text)
        in_thread(run, done)

    def close_full(self):
        if getattr(self, "listening", False):
            in_thread(lambda: api("/api/dictation/stop", {"cancel": True}, timeout=10), lambda r: None)
        self.hide_full()
        self.focus_page()

    def hide_full(self):
        was, self.mode = self.mode, None
        self.fullwin.set_visible(False)
        if was and not self.tabs_drop:
            self.tabs_drop = GLib.timeout_add_seconds(30, self.drop_tabs)       # one shot; show_full takes it back

    def focus_page(self):
        # the tab in front (as the extension sees it: same title), else the tab window used last
        title = (self.state.get("tab") or {}).get("title")
        addr = next((a for a, c in self.clients.items() if c.get("class") == CLASS and title and c.get("title") == title), None) or self.addr
        if addr:
            hdispatch('hl.dsp.focus({ window = "address:%s" })' % addr)

    def on_shell(self, cmd):
        # from shell/webapps.mjs: {"open": url} a link to open as a tab, {"front": true} the Browser tile
        if isinstance(cmd.get("open"), str):
            send({"t": "open", "url": cmd["open"]})
        elif isinstance(cmd.get("openApp"), dict):
            send({"t": "openApp", **cmd["openApp"]})
        elif isinstance(cmd.get("focusSite"), str):
            send({"t": "focusSite", "site": cmd["focusSite"]})
        elif cmd.get("front"):
            if self.addr:
                self.focus_page()
            else:
                send({"t": "front"})
        elif cmd.get("states"):           # debugging: the extension logs its windows here
            send({"t": "states"})
        elif cmd.get("probe"):            # debugging: what each page sees (width, zoom, client hints), logged here
            send({"t": "probe"})
        elif isinstance(cmd.get("notify"), dict):   # shell/webnotify.mjs: the notification answers per site changed (Settings, the sheet)
            send({"t": "notify", "rules": cmd["notify"]})
        elif isinstance(cmd.get("home"), dict):   # shell/webapps.mjs: the new tab page was changed (Settings, or our own sheet)
            if "pick" in cmd["home"]:             # testing: {"home": {"pick": kind, "url": ...}} picks as the sheet does
                self.pick_home(cmd["home"]["pick"], cmd["home"].get("url"))
            else:
                self.set_home(cmd["home"])
        elif cmd.get("ui") in ("edit", "tabs", "menu", "find", "home", "close"):   # testing and screenshots: show a view of the bar
            if cmd["ui"] == "close":
                if self.finding:
                    self.end_find()
                self.close_full()
            elif self.front:
                {"edit": lambda: self.open_edit(None), "tabs": self.open_tabs, "menu": self.open_menu, "find": self.start_find,
                 "home": self.open_home}[cmd["ui"]]()
        elif isinstance(cmd.get("type"), str) and self.front:      # testing: text into the field in use (find, else the address)
            (self.find_entry if self.finding else self.entry).set_text(cmd["type"])
        elif cmd.get("step") in (1, -1) and self.finding:         # testing: the find bar's arrows
            send({"t": "find", "q": self.find_entry.get_text(), "back": cmd["step"] < 0})
        elif isinstance(cmd.get("card"), dict) and self.mode == "tabs":   # testing: {"card": {"i": 0, "do": "tap"|"close"|"swipe"|"nudge"}}
            i, do = cmd["card"].get("i", 0), cmd["card"].get("do")
            c = self.cards[i] if isinstance(i, int) and -len(self.cards) <= i < len(self.cards) else None
            if c and do == "close":
                self.close_card(c)
            elif c and do in ("tap", "swipe", "nudge"):
                # through the gesture's own handlers: a tap, a swipe past the close point, or a short one that springs back
                self.card_press(c, 20, 80)
                far = {"tap": 0, "swipe": 0.7, "nudge": 0.25}[do] * c["slide"].get_width()
                if far:
                    self.animate(c["slide"], 250, lambda p: self.card_move(c, None, far * p, 0), lambda: self.card_lift(c, far, 0))
                else:
                    self.card_lift(c, 0, 0)
        elif cmd.get("bench") == "tabs" and self.mode == "tabs":   # testing: frame intervals of the grid (bench_tabs)
            self.bench_tabs()
        elif cmd.get("do") in ("desktop", "install", "add", "mic", "bottom", "top", "newtab") and self.front:   # testing: menu actions without a touch
            {"desktop": lambda: self.menu_do({"t": "desktop"}), "install": self.install_or_open, "add": self.do_install,
             "bottom": lambda: self.set_bottom(True), "top": lambda: self.set_bottom(False), "newtab": self.new_tab,
             "mic": lambda: (self.open_edit(""), self.dictate())}[cmd["do"]]()
        elif isinstance(cmd.get("width"), (int, float)):   # testing: the CSS width pages are zoomed to (bg.js PHONE_WIDTH), 0 = default
            send({"t": "width", "width": cmd["width"]})
        elif isinstance(cmd.get("call"), dict):   # shell/calls.mjs: answer, hang up ... on the Voice page (docs/CALLS.md)
            send({"t": "call", "call": cmd["call"]})
        elif isinstance(cmd.get("agent"), dict):   # shell/agentuse.mjs: the phone-use agent reads the page in front (docs/AGENT-USE.md)
            send({"t": "agent", "agent": cmd["agent"]})
        elif isinstance(cmd.get("pip"), dict):   # phone-shell.py: picture in picture (bg.js pipCmd, pip.js)
            send({"t": "pip", "pip": cmd["pip"]})
        elif cmd.get("discard"):          # phone-memd, low memory: hidden tabs and web apps give their pages back
            any_chrome = any(str((self.clients.get(a) or {}).get("class", "")).startswith("chrome-") for a in self.onscreen)
            log("discard hidden pages (phone-memd, all=%s)" % (not any_chrome))
            send({"t": "discard", "all": not any_chrome})
        return False

    def open_edit(self, text):
        url = (self.state.get("tab") or {}).get("url", "")
        if text is None:
            text = url if host_of(url) else ""
        # The field's "changed" also asks for suggestions 60 ms later: with the page's own address in it that list
        # (history that matches the whole address) replaced the top sites asked for here, every time (2026-11-25).
        self.entry_quiet = True
        self.entry.set_text(text)
        self.entry_quiet = False
        old = self._timers.pop("sugg", None)
        if old:
            GLib.source_remove(old)
        clear(self.sugg)
        self.show_full("edit")
        send({"t": "suggest", "q": "" if text == url else text})

        def focus():
            self.entry.grab_focus()
            self.entry.select_region(0, -1)
            return False
        GLib.timeout_add(60, focus)

    def screen_size(self):
        mon = Gdk.Display.get_default().get_monitors().get_item(0)
        g = mon.get_geometry() if mon else None
        return (g.width, g.height) if g else (400, 880)

    def open_tabs(self):
        # Shown at once with the cards of the last look (kept 30 s, drop_tabs); the list comes right after (bg.js
        # answers without waiting for a capture) and the picture of the tab in front follows ({t: "thumb"}).
        if self.tabs_drop:
            GLib.source_remove(self.tabs_drop)
            self.tabs_drop = 0
        if not self.cards:
            self.tabs_title.set_label("Tabs")
        self.grid.set_max_children_per_line(max(2, min(5, self.screen_size()[0] // 190)))
        self.tabs_at = time.monotonic()
        self.show_full("tabs")
        self.ask_tabs()

    def open_site_settings(self):
        url = (self.state.get("tab") or {}).get("url") or ""
        try:
            u = urllib.parse.urlparse(url)
            origin = "%s://%s" % (u.scheme, u.netloc) if u.scheme in ("http", "https") and u.netloc else ""
        except ValueError:
            origin = ""
        target = ("chrome://settings/content/siteDetails?site=" + urllib.parse.quote(origin, safe="")) if origin else "chrome://settings/content"
        self.menu_do({"t": "newtab", "url": target})

    def open_menu(self):
        tab = self.state.get("tab") or {}
        self.fwd_btn.set_sensitive(bool(tab.get("canGoForward")))
        self.star_btn.set_child(icon("starred-symbolic" if self.state.get("bookmarked") else "non-starred-symbolic", 22))
        self.reopen_row.set_visible(bool(self.state.get("canReopen")))
        self.desktop_row._label.set_label("Mobile site" if self.state.get("desktop") else "Desktop site")
        self.autoplay_row._switch.set_active(self.state.get("autoplayPaused", True) is not False)
        self.bottom_row._switch.set_active(BOTTOM)
        ads = self.state.get("adblock")                 # None: the ad blocker is not installed (yet)
        self.adblock_row.set_visible(ads is not None)
        self.adsites_row.set_visible(ads is True)
        self.adblock_row._switch.set_active(ads is True)
        self.install_row._label.set_label("Add to Home screen")
        self.install_row._app = None
        url = tab.get("url", "")
        self.site_settings_row.set_visible(url.startswith(("http://", "https://")))
        if url.startswith("http"):
            def look():
                return api("/api/webapps/route", {"url": url}, timeout=3)

            def done(r):
                if r and r.get("app"):
                    self.install_row._app = r
                    self.install_row._label.set_label("Open in %s" % (r.get("name") or "app"))
            in_thread(look, done)
        # Every row shows when the screen has the room (the list stopped at 520 px and was cut in the middle of
        # "Passwords", 2026-11-25): the screen less the status and gesture bars, the sheet's icon row and a strip of
        # the page above it.
        self.menu_sw.set_max_content_height(max(160, self.screen_size()[1] - round(230 * U)))
        self.show_full("menu")

    def new_tab(self):
        # the editor opens when the tab exists ({t: "edit"}): a layer holding the keyboard would
        # keep Hyprland from focusing the new window
        self.hide_full()
        send({"t": "newtab"})        # the new tab page, as on Chrome for Android: its search pill opens the editor

    def set_autoplay(self, on):
        # on: muted videos (feeds, previews, background loops) wait for a tap (autoplay.js); the
        # extension reloads the page so it applies at once
        self.state["autoplayPaused"] = on
        self.close_full()
        send({"t": "autoplay", "on": on})
        self.toast("Muted videos wait for a tap" if on else "Muted videos play by themselves")

    def place_bar(self):
        LayerShell.set_anchor(self.barwin, LayerShell.Edge.TOP, not BOTTOM)
        LayerShell.set_anchor(self.barwin, LayerShell.Edge.BOTTOM, BOTTOM)
        (self.barwin.add_css_class if BOTTOM else self.barwin.remove_css_class)("atbottom")

    def set_bottom(self, on):
        # the menu's switch: the bar under the thumb, or back at the top; the pages move with it (the workspace's gap)
        global BOTTOM
        BOTTOM = bool(on)
        try:
            os.makedirs(os.path.dirname(BAR_PREFS), exist_ok=True)
            with open(BAR_PREFS, "w") as f:
                json.dump({"bottom": BOTTOM}, f)
        except OSError as e:
            log("bar.json:", e)
        self.close_full()
        self.place_bar()
        threading.Thread(target=bar_gap, daemon=True).start()
        log("bar at the", "bottom" if BOTTOM else "top")

    def set_adblock(self, on):
        # uBlock Origin Lite on or off for every tab and web app (the extension enables or disables it and
        # reloads the page in front); sites it breaks go on its own list in "Ad blocker settings"
        self.state["adblock"] = on
        self.close_full()
        send({"t": "adblock", "on": on})
        self.toast("Ads blocked" if on else "Ads allowed")

    def pip_now(self):
        self.close_full()
        try:
            s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
            s.sendto(json.dumps({"pipKey": {"manual": True}}).encode(), SHELL_COLOR_SOCK)
            s.close()
            log("pip: asked the shell")
        except OSError as e:
            log("pip: shell not reached:", e)

    def menu_do(self, msg):
        self.close_full()
        send(msg)

    def start_find(self):
        self.close_full()
        self.finding = True
        self.barstack.set_visible_child_name("find")
        LayerShell.set_keyboard_mode(self.barwin, LayerShell.KeyboardMode.ON_DEMAND)   # not EXCLUSIVE (#502)
        self.find_entry.set_text("")
        self.find_entry.remove_css_class("error")
        self.find_count.set_label("")
        GLib.timeout_add(60, lambda: (self.find_entry.grab_focus(), False)[1])

    def end_find(self):
        self.finding = False
        send({"t": "find", "q": ""})
        self.barstack.set_visible_child_name("bar")
        LayerShell.set_keyboard_mode(self.barwin, LayerShell.KeyboardMode.NONE)
        self.focus_page()

    def install_or_open(self):
        app = getattr(self.install_row, "_app", None)
        if app:
            self.close_full()
            url = self.state["tab"].get("url", "")
            in_thread(lambda: api("/api/open", {"url": url}), lambda r: None)
            return
        self.install_info = None
        self.inst_name.set_text("")
        self.inst_url.set_label("")
        self.inst_note.set_label("Reading the page…")
        self.inst_icon.set_from_paintable(None)
        self.inst_add.set_sensitive(False)
        self.show_full("install")
        # focus a button, not the name: the keyboard comes up only when the owner taps the name
        GLib.idle_add(lambda: (self.inst_cancel.grab_focus(), False)[1])
        send({"t": "install"})

    def got_install(self, info):
        if self.mode != "install":
            return
        if info.get("error"):
            self.inst_note.set_label(info["error"])
            return
        self.install_info = info
        self.inst_name.set_text(info.get("name") or "")
        start = info.get("startUrl") or info.get("url") or ""
        self.inst_url.set_label(host_of(start) + urllib.parse.urlparse(start).path)
        standalone = info.get("display") in ("standalone", "fullscreen", "minimal-ui")
        self.inst_note.set_label("Opens in its own window, signed in like the browser." +
                                 ("" if standalone else " This site has no app manifest; it opens this page."))

        def look():
            return api("/api/webapps/inspect", {"url": info.get("url"), "icons": (info.get("icons") or [])[:24],
                                                "themeColor": info.get("themeColor"), "background": info.get("background")}, timeout=20)

        def done(r):
            if self.mode != "install" or self.install_info is not info:
                return
            if r and r.get("ok"):
                info["iconToken"] = r.get("iconToken")
                if r.get("iconGenerated"):
                    self.inst_note.set_label(self.inst_note.get_label() + " The site has no icon, so it gets its first letter.")
                info["themeColor"] = info.get("themeColor") or r.get("themeColor")
                data = r.get("icon") or ""
                if data.startswith("data:") and ";base64," in data:
                    import base64
                    try:
                        tex = Gdk.Texture.new_from_bytes(GLib.Bytes.new(base64.b64decode(data.split(",", 1)[1])))
                        self.inst_icon.set_from_paintable(tex)
                    except GLib.Error:
                        pass
            self.inst_add.set_sensitive(True)
        in_thread(look, done)

    def do_install(self):
        info = self.install_info
        if not info:
            return
        body = {"url": info.get("startUrl") or info.get("url"), "name": self.inst_name.get_text().strip() or info.get("name"),
                "themeColor": info.get("themeColor"), "iconToken": info.get("iconToken"), "scope": info.get("scope"),
                "background": info.get("background"), "shared": True}
        self.inst_add.set_sensitive(False)

        def done(r):
            self.close_full()
            self.toast("Added to Home screen" if r and r.get("ok") else "Could not add: %s" % ((r or {}).get("error") or "error"))
        in_thread(lambda: api("/api/webapps/add", body, timeout=20), done)

    # -- messages from the extension --

    def on_msg(self, m):
        t = m.get("t")
        if t == "state":
            self.state = m
            self.render()
        elif t == "tabs":
            self.fill_tabs(m.get("list") or [])
        elif t == "thumb":
            self.got_thumb(m)
        elif t == "hold":
            # bg.js restoreBackground: placeholder windows are about to open behind the tab in front (on_event keeps
            # that tab in front), or have all opened
            if m.get("on"):
                tabs = [c for c in (hreq("j/clients") or []) if c.get("class") == CLASS and c.get("mapped", True)]
                self.hold = min(tabs, key=lambda c: c.get("focusHistoryID", 99))["address"] if tabs else ""
                log("tabs come back behind", self.hold or "the next tab window")
            else:
                if self.hold:
                    hdispatch('hl.dsp.focus({ window = "address:%s" })' % self.hold)
                self.hold = None
        elif t == "suggest":
            # for the text in the field now; the list for "" also when the field holds the page's own address (open_edit)
            q, txt = m.get("q") or "", self.entry.get_text()
            if self.mode == "edit" and (q == txt or (q == "" and txt == ((self.state.get("tab") or {}).get("url") or ""))):
                self.fill_sugg(m.get("items") or [])
        elif t == "install":
            self.got_install(m)
        elif t == "share":
            # The system share sheet (docs/SHARE.md); copying the link/text is the fallback.
            url, title, text = m.get("url") or "", m.get("title") or "", m.get("text") or ""
            clip = url or text or title

            def shared(r):
                if r and r.get("ok"):
                    return
                if not clip:
                    return
                try:
                    subprocess.run(["wl-copy", "--", clip], timeout=3, stdin=subprocess.DEVNULL)
                    self.toast("Link copied" if url else "Copied")
                except (OSError, subprocess.SubprocessError):
                    self.toast(clip[:60])
            payload = {"from": "browser"}
            if url.startswith(("http://", "https://")):
                payload["url"] = url
            if title:
                payload["title"] = title
            if text:
                payload["text"] = text
            if "url" in payload or "text" in payload:
                in_thread(lambda: api("/api/share/sheet", payload), shared)
            else:
                shared(None)
        elif t == "found":
            if (m.get("q") or "") != self.find_entry.get_text():
                return False            # an answer for text that has changed since
            if m.get("q") and not m.get("ok"):
                self.find_entry.add_css_class("error")
            else:
                self.find_entry.remove_css_class("error")
            # "3/12"; a page searched the old way (window.find, no count) leaves it empty
            n = m.get("n")
            self.find_count.set_label("%d/%d" % (m.get("i") or 0, n) if m.get("q") and isinstance(n, int) else "")
            if m.get("q") and isinstance(n, int):
                log("find: %d of %d" % (m.get("i") or 0, n))
        elif t == "fs":
            self.schedule_sync()
        elif t == "states":
            log("windows:", json.dumps(m.get("list")))
        elif t == "probe":
            for p in m.get("list") or []:
                log("probe:", json.dumps(p))
        elif t == "color":
            self.page_color(m)
        elif t == "backroot":
            self.page_root(m)
        elif t == "edit":
            if self.front:
                self.open_edit("")
                if m.get("mic"):
                    self.dictate()
        elif t == "toast":
            if m.get("text"):
                self.toast(str(m["text"])[:80])
        elif t == "download":
            st = m.get("state")
            self.toast({"started": "Downloading %s", "complete": "Downloaded %s", "interrupted": "Download failed: %s"}
                       .get(st, "%s") % (m.get("name") or "file"), 3000)
        return False

    def page_color(self, m):
        # The page's colour (color.js, sent when it changes): find its Hyprland window (tabs by our popup class,
        # web apps by any other chrome- class; then the title, else the focused window) and tell phone-shell.py,
        # which colours the status bar for that window. A datagram per change; nothing when the shell is not there.
        col, title, tab = m.get("color") or "", m.get("title") or "", bool(m.get("tab"))
        hits = self.page_windows(m)
        host = m.get("host") or ""
        for c in hits:
            if self.colors.get(c["address"]) == col:
                continue
            self.colors[c["address"]] = col
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
                    s.sendto(json.dumps({"addr": c["address"], "cls": c.get("class"), "color": col}).encode(), SHELL_COLOR_SOCK)
            except OSError:
                pass
        if not hits and (title or host):
            self.color_wait[title or "host:" + host] = m
            while len(self.color_wait) > 8:
                self.color_wait.pop(next(iter(self.color_wait)))
        log("color", col, "tab" if tab else "app", repr(title[:40]), "->", [c["address"] for c in hits] or "no window yet")

    def page_windows(self, m, focused_ok=True):
        # The Hyprland windows a page report is about: tabs by our popup class, web apps by any other chrome- class;
        # then the title, else the focused window (focused_ok: a colour, where a wrong window is only cosmetic), else
        # (a web app still loading) its host in the class.
        title, tab = m.get("title") or "", bool(m.get("tab"))
        mine = [c for c in (hreq("j/clients") or []) if (c.get("class") or "").startswith("chrome-") and (c.get("class") == CLASS) == tab]
        hits = [c for c in mine if c.get("title") == title]
        if not hits and focused_ok and m.get("focused"):
            act = (hreq("j/activewindow") or {}).get("address")
            hits = [c for c in mine if c.get("address") == act]
        host = m.get("host") or ""
        if not hits and not tab and host:
            # A web app still loading: Hyprland has its URL as the title, the page its <title> (issue #565). Its
            # window class names its host; taken when exactly one app window has it.
            same = [c for c in mine if (c.get("class") or "").startswith("chrome-%s_" % host)]
            if len(same) == 1:
                hits = same
        return hits

    def page_root(self, m):
        # bg.js (from cs.js): a web app's page has nothing behind it (root true) or has; sent when it flips. phone-shell
        # shows Android's predictive back to home on that window while root. A report whose window is not mapped yet
        # waits like a colour (color_wait, keyed "root:"), is taken by openwindow/windowtitlev2 or dropped; no timer.
        # No focused-window guess: phone-shell goes home on a true without asking the page (media's review).
        hits = self.page_windows(m, focused_ok=False)
        for c in hits:
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
                    s.sendto(json.dumps({"addr": c["address"], "cls": c.get("class"), "backRoot": bool(m.get("root"))}).encode(), SHELL_COLOR_SOCK)
            except OSError:
                pass
        if not hits and (m.get("title") or m.get("host")):
            self.color_wait["root:" + (m.get("title") or "host:" + (m.get("host") or ""))] = m
            while len(self.color_wait) > 8:
                self.color_wait.pop(next(iter(self.color_wait)))
        log("backroot", bool(m.get("root")), repr((m.get("title") or "")[:40]), "->", [c["address"] for c in hits] or "no window yet")

    def page_report(self, m):
        # a waiting report, colour or root (color_wait)
        (self.page_root if m.get("t") == "backroot" else self.page_color)(m)

    def render(self):
        tab = self.state.get("tab") or {}
        url = tab.get("url") or ""
        h = host_of(url)
        if not self.host_lbl.has_css_class("toast"):
            self.host_lbl.set_label(h or (tab.get("title") if not url.startswith("chrome://newtab") else "") or "Search or type a web address")
        self.lock.set_visible(url.startswith("https://"))
        self.back_btn.set_sensitive(tab.get("canGoBack", True) is not False)
        loading = bool(tab.get("loading"))
        (self.pill.add_css_class if loading else self.pill.remove_css_class)("loading")
        self.reload_btn.set_child(icon("process-stop-symbolic" if loading else "view-refresh-symbolic", 20))
        self.count_lbl.set_label(str(min(99, int(self.state.get("count") or 1))))

    def copy_link(self, url):
        try:
            subprocess.run(["wl-copy", "--", url], timeout=3, stdin=subprocess.DEVNULL)
            self.close_full()
            self.toast("Link copied")
        except (OSError, subprocess.SubprocessError):
            pass

    def fill_sugg(self, items):
        clear(self.sugg)
        tab = self.state.get("tab") or {}
        url = tab.get("url") or ""
        if url.startswith(("http://", "https://")) and self.entry.get_text() == url:
            # The editor just opened on a page: that page first, with Copy and Share next to it, as Chrome on Android
            # has it (a touch field has no quick way to copy the whole address). A tap on the row edits the address.
            items = [{"kind": "page", "title": tab.get("title") or host_of(url), "url": url}] + [it for it in items if it.get("url") != url]
        for it in items:                # under the address field, best first
            row = Gtk.ListBoxRow()
            box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=14)
            kind = it.get("kind")
            box.append(icon({"search": "system-search-symbolic", "go": "web-browser-symbolic", "tab": "view-paged-symbolic",
                             "bookmark": "starred-symbolic", "history": "document-open-recent-symbolic",
                             "top": "web-browser-symbolic", "page": "web-browser-symbolic"}.get(kind, "web-browser-symbolic"), 20))
            col = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
            col.set_hexpand(True)
            col.set_valign(Gtk.Align.CENTER)        # a row with one line (a search) sat at the top of its 60 px
            title = it.get("title") or it.get("url") or ""
            t = Gtk.Label(label=("Search for “%s”" % title) if kind == "search" else
                          ("Switch to tab: " + title) if kind == "tab" else title, xalign=0)
            t.add_css_class("t")
            t.set_ellipsize(Pango.EllipsizeMode.END)
            col.append(t)
            if it.get("url") and kind != "go":
                u = Gtk.Label(label=it["url"], xalign=0)
                u.add_css_class("u")
                u.set_ellipsize(Pango.EllipsizeMode.END)
                col.append(u)
            box.append(col)
            if kind == "page":
                box.append(ic_button("edit-copy-symbolic", lambda u=it["url"]: self.copy_link(u)))
                box.append(ic_button("send-to-symbolic", lambda: self.menu_do({"t": "share"})))
            elif kind in ("search", "history", "bookmark", "top"):
                # the arrow puts the suggestion in the field to type on from there (Chrome's "refine")
                fill = it.get("title") if kind == "search" else it.get("url")
                box.append(ic_button("document-edit-symbolic", lambda s=fill or "": (self.entry.set_text(s), self.entry.grab_focus(), self.entry.set_position(-1)), 18))
            row.set_child(box)
            row._item = it
            self.sugg.append(row)

    def on_sugg(self, _lb, row):
        it = getattr(row, "_item", {})
        if it.get("kind") == "page":
            self.entry.grab_focus()
            self.entry.select_region(-1, -1)        # the caret at the end, nothing selected: edit the address
        elif it.get("kind") == "tab":
            send({"t": "activate", "id": it.get("id")})
            self.close_full()
        elif it.get("kind") == "search":
            self.go(it.get("title") or "")
        else:
            self.go(it.get("url") or "")

    # -- the tab grid --
    # Cards two across, as Chrome on Android and iOS: the site's icon, the title and a close button over a picture of
    # the page as last seen. A tap switches to the tab, the x or a sideways swipe closes it. The pictures are small
    # JPEGs the extension made when the tab was left (bg.js snap); each is decoded once into a texture and drawn
    # scaled, nothing is captured or decoded while the grid scrolls. Owner, 2026-11-25: "live preview thumbnails of
    # each tab, like Chrome on iOS and Android".

    def ask_tabs(self):
        # what is already here is not sent again: "have" is window id -> picture version, "icons" the hosts
        send({"t": "tabs", "have": {str(i): v for i, (v, _t) in self.thumbs.items()}, "icons": list(self.icons)})

    def clear_cards(self):
        for c in self.cards:
            c["slide"].drop()
        self.cards = []
        clear(self.grid)

    def drop_tabs(self):
        # 30 s after the full surface closed (grid, menu, editor): the grid's cards and pictures go (12 pictures are
        # about 7 MB as textures) and the surface is unrealized, which frees its swapchain: once shown, the hidden
        # full-screen surface kept 40 MB of GPU buffers for as long as the browser ran (measured 2026-11-25: 8 MB
        # with only the bar, 46 to 51 MB after the menu or the grid had been open). The next open realizes it again.
        self.tabs_drop = 0
        if self.mode is None:
            self.clear_cards()
            self.thumbs.clear()
            self.fullwin.unrealize()
        return False

    def fill_tabs(self, tabs):
        new = 0
        for tb in tabs:
            tex = texture_of(tb.get("thumb"))
            if tex:
                self.thumbs[tb["id"]] = (tb.get("tv") or 0, tex)
                new += 1
            ic = texture_of(tb.get("icon")) if tb.get("host") else None
            if ic:
                if len(self.icons) > 100:
                    self.icons.clear()
                self.icons[tb["host"]] = ic
        live = {tb["id"] for tb in tabs}
        for i in [i for i in self.thumbs if i not in live]:
            del self.thumbs[i]
        if self.mode != "tabs":
            return
        self.tabs_title.set_label("%d tab%s" % (len(tabs), "" if len(tabs) == 1 else "s"))
        if [c["id"] for c in self.cards] != [tb["id"] for tb in tabs]:
            self.clear_cards()
            for tb in tabs:
                self.add_card(tb)
        for c, tb in zip(self.cards, tabs):
            self.update_card(c, tb)
        if self.tabs_at:
            log("tabs: %d cards, %d new pictures, %d ms after the tap" % (len(tabs), new, (time.monotonic() - self.tabs_at) * 1000))
            self.tabs_at = 0
            GLib.timeout_add(40, self.show_active_card)       # after the cards' first layout

    def add_card(self, tb):
        card = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        card.add_css_class("card")
        card.set_overflow(Gtk.Overflow.HIDDEN)                # the picture takes the card's round corners
        head = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=8)
        fav = Gtk.Image()
        fav.set_pixel_size(18)
        fav.add_css_class("fav")
        fav.set_margin_start(12)
        head.append(fav)
        title = Gtk.Label(xalign=0)
        title.add_css_class("t")
        title.set_ellipsize(Pango.EllipsizeMode.END)
        title.set_hexpand(True)
        head.append(title)
        x = Gtk.Button()
        x.add_css_class("x")
        x.set_child(icon("window-close-symbolic", 16))
        head.append(x)
        card.append(head)
        thumb = Thumb()
        card.append(thumb)
        slide = Slide(card)
        c = {"id": tb["id"], "slide": slide, "card": card, "thumb": thumb, "title": title, "fav": fav, "x": x,
             "closed": False, "mode": None, "press": (0, 0), "trace": []}
        x.connect("clicked", lambda *_: self.close_card(c))
        # One drag gesture for the tap and the swipe. The grid's own scrolling (a capture-phase pan on the
        # ScrolledWindow) takes an up or down drag and cancels this one; a sideways drag is refused there and comes here.
        drag = Gtk.GestureDrag()
        drag.connect("drag-begin", lambda _g, px, py: self.card_press(c, px, py))
        drag.connect("drag-update", lambda g, dx, dy: self.card_move(c, g, dx, dy))
        drag.connect("drag-end", lambda _g, dx, dy: self.card_lift(c, dx, dy))
        drag.connect("cancel", lambda *_: self.card_back(c))
        slide.add_controller(drag)
        self.cards.append(c)
        self.grid.append(slide)

    def update_card(self, c, tb):
        c["title"].set_label(tb.get("title") or tb.get("url") or "")
        (c["card"].add_css_class if tb.get("active") else c["card"].remove_css_class)("active")
        ic = self.icons.get(tb.get("host") or "")
        if tb.get("audible"):
            c["fav"].set_from_icon_name("audio-volume-high-symbolic")
        elif ic:
            c["fav"].set_from_paintable(ic)
        else:
            c["fav"].set_from_icon_name("web-browser-symbolic")
        th = self.thumbs.get(tb["id"])
        c["thumb"].set_picture(th[1] if th else None, ic)     # no picture yet (never shown in this run): the site's icon

    def got_thumb(self, m):
        # {t: "thumb"}: a fresh picture of one tab (the tab in front, taken when the grid opened)
        if self.mode != "tabs":
            return
        tex = texture_of(m.get("thumb"))
        if not tex:
            return
        self.thumbs[m.get("id")] = (m.get("tv") or 0, tex)
        for c in self.cards:
            if c["id"] == m.get("id"):
                c["thumb"].set_picture(tex, c["thumb"].icon)

    def show_active_card(self):
        c = next((c for c in self.cards if c["card"].has_css_class("active")), None)
        adj = self.grid_sw.get_vadjustment()
        if c and adj and self.mode == "tabs":
            at = point_in(c["slide"], self.grid, 0, 0)
            top, page, h = adj.get_value(), adj.get_page_size(), c["slide"].get_height()
            if at and (at[1] < top or at[1] + h > top + page):
                adj.set_value(max(0, min(at[1] - 12, adj.get_upper() - page)))
        return False

    def animate(self, widget, ms, step, done=None):
        """step(p) with p from 0 to 1 (ease out) over ms on the widget's frame clock, then done(). No timer: it runs
        with the frames and ends."""
        t0 = [None]

        def tick(_w, clock):
            now = clock.get_frame_time()
            if t0[0] is None:
                t0[0] = now
            p = min(1.0, (now - t0[0]) / (ms * 1000.0))
            step(1 - (1 - p) ** 3)
            if p >= 1:
                if done:
                    done()
                return False
            return True
        widget.add_tick_callback(tick)

    def card_press(self, c, px, py):
        c["mode"], c["trace"], c["press"] = None, [], (px, py)

    def card_move(self, c, g, dx, dy):
        if c["closed"]:
            return
        if c["mode"] is None:
            if abs(dx) > 10 and abs(dx) > 1.3 * abs(dy):
                c["mode"] = "swipe"
                if g is not None:
                    g.set_state(Gtk.EventSequenceState.CLAIMED)      # ours now: the grid does not scroll with it
            elif abs(dy) > 10:
                c["mode"] = "scroll"
            else:
                return
        if c["mode"] == "swipe":
            now = time.monotonic()
            c["trace"] = [p for p in c["trace"] if now - p[0] < 0.1] + [(now, dx)]
            self.card_shift(c, dx)

    def card_shift(self, c, dx):
        # the card follows the finger and fades as it leaves
        w = max(1, c["slide"].get_width())
        c["slide"].shift(dx)
        c["slide"].set_opacity(max(0.0, 1 - 0.8 * min(1.0, abs(dx) / w)))

    def card_lift(self, c, dx, dy):
        if c["closed"]:
            return
        mode, c["mode"] = c["mode"], None
        if mode == "swipe":
            w = max(1, c["slide"].get_width())
            tr = c["trace"]
            v = (tr[-1][1] - tr[0][1]) / max(0.001, tr[-1][0] - tr[0][0]) if len(tr) > 1 else 0      # px per second
            if abs(dx) > 0.4 * w or (abs(v) > 500 and v * dx > 0 and abs(dx) > 24):
                # far enough, or a quick flick: it slides out and the tab closes
                c["closed"] = True
                start, end = c["slide"].dx, (w + 24) * (1 if dx > 0 else -1)
                self.animate(c["slide"], 140, lambda p: self.card_shift(c, start + (end - start) * p), lambda: self.close_card(c))
            else:
                self.card_back(c)
        elif mode is None and abs(dx) < 10 and abs(dy) < 10:
            b = c["x"]                                             # a tap, unless it was on the close button
            at = point_in(c["slide"], b, c["press"][0], c["press"][1])
            if at and 0 <= at[0] <= b.get_width() and 0 <= at[1] <= b.get_height():
                return
            send({"t": "activate", "id": c["id"]})
            self.close_full()

    def card_back(self, c):
        # let go too early, or the grid took the drag: back into its place
        c["mode"] = None
        start = c["slide"].dx
        if start and not c["closed"]:
            self.animate(c["slide"], 160, lambda p: self.card_shift(c, start * (1 - p)))

    def close_card(self, c):
        if c not in self.cards:
            return
        c["closed"] = True
        send({"t": "close", "id": c["id"]})
        self.thumbs.pop(c["id"], None)
        self.cards.remove(c)
        fb = c["slide"].get_parent()
        c["slide"].drop()
        if fb is not None:
            self.grid.remove(fb)
        n = len(self.cards)
        self.tabs_title.set_label("%d tab%s" % (n, "" if n == 1 else "s"))
        if n == 0:
            self.close_full()           # the last one: the extension opens a new tab, shown at once
        else:
            self.debounce("tabs", 250, self.ask_tabs)      # which card is in front now

    def bench_tabs(self):
        # {"bench": "tabs"} on the socket, with the grid open: scrolls it down and back up for 2 s, slides the first
        # card for 1 s, then only redraws for 0.7 s, and logs how the frames came in each part (docs/BROWSER.md
        # "Tab grid"). Writes the refresh governor's hint first, so the panel runs at its full rate as under a finger.
        import math
        try:
            with open(os.path.join(os.path.dirname(SCREEN_FILE), "phone-refresh-soon"), "w") as f:
                f.write("6")
        except OSError:
            pass
        adj = self.grid_sw.get_vadjustment()
        span = max(0.0, adj.get_upper() - adj.get_page_size())
        st = {"t0": None, "scroll": [], "slide": [], "redraw": []}

        def tick(_w, clock):
            now = clock.get_frame_time() / 1000.0
            if st["t0"] is None:
                st["t0"] = now + 300                            # 300 ms for the panel to reach its rate
            el = now - st["t0"]
            if el < 0:
                self.grid_sw.queue_draw()
                return True
            if el < 2000:
                st["scroll"].append(now)
                adj.set_value(span * (0.5 - 0.5 * math.cos(el / 2000.0 * 2 * math.pi)))
                return True
            if el < 3000 and self.cards:
                st["slide"].append(now)
                self.card_shift(self.cards[0], self.cards[0]["slide"].get_width() * 0.8 * math.sin((el - 2000) / 1000.0 * math.pi))
                return True
            if el < 3700:
                st["redraw"].append(now)
                self.grid_sw.queue_draw()
                return True
            if self.cards:
                self.card_shift(self.cards[0], 0)
            for name in ("scroll", "slide", "redraw"):
                d = sorted(b - a for a, b in zip(st[name], st[name][1:]))
                if d:
                    log("bench tabs %s: %d frames, %.1f fps, interval median %.2f p95 %.2f max %.2f ms, over 12.5 ms: %d of %d; %d cards, %d px, %s"
                        % (name, len(d) + 1, 1000.0 * len(d) / sum(d), d[len(d) // 2], d[int(len(d) * 0.95)], d[-1], sum(1 for x in d if x > 12.5),
                           len(d), len(self.cards), span, type(self.fullwin.get_renderer()).__name__))
            return False
        self.grid_sw.add_tick_callback(tick)

    # -- Hyprland: show the bar only while the browser window is in front --

    def schedule_sync(self, *_a):
        if not self.sync_pending:
            self.sync_pending = True
            GLib.timeout_add(30, self.sync)
        return False

    def on_event(self, ev, data=""):
        if ev == "configreloaded":
            threading.Thread(target=ensure_rules, daemon=True).start()
        elif ev == "openwindow" and data:
            self.place_webapp(data)
            _a, _w, cls, title = (data.split(",", 3) + ["", "", ""])[:4]
            if self.hold is not None and cls == CLASS:
                # The extension is bringing back last time's tabs as placeholder windows ({t: "hold"}). Hyprland gives
                # every new window the focus, so the last placeholder ended up in front of the tab the owner had open:
                # a dark page with just a title, under a bar that named the right site (seen 2026-11-25). The front
                # tab gets the focus back the moment a placeholder maps.
                a = _a if _a.startswith("0x") else "0x" + _a
                if not self.hold:
                    self.hold = a
                elif a != self.hold:
                    hdispatch('hl.dsp.focus({ window = "address:%s" })' % self.hold)
            if "root:" + title in self.color_wait:
                self.page_root(self.color_wait.pop("root:" + title))
            if title in self.color_wait:
                self.page_color(self.color_wait.pop(title))
            else:                         # a web app's report found by its host (page_color, page_root)
                taken = set()                 # one colour and one root report per new window, as before
                for k, wm in list(self.color_wait.items()):
                    kind = wm.get("t") or "color"
                    if kind not in taken and wm.get("host") and not wm.get("tab") and cls.startswith("chrome-%s_" % wm["host"]):
                        taken.add(kind)
                        self.page_report(self.color_wait.pop(k))
        elif ev == "closewindow" and data:
            self.colors.pop(data if data.startswith("0x") else "0x" + data, None)
        elif ev == "windowtitlev2":
            # A page colour that came before its window had this title in Hyprland (a new tab or app window).
            t = data.partition(",")[2]
            if "root:" + t in self.color_wait:
                self.page_root(self.color_wait.pop("root:" + t))
            if t in self.color_wait:
                self.page_color(self.color_wait.pop(t))
            return False
        self.schedule_sync()
        return False

    def place_webapp(self, data):
        # A web app window of this browser (chrome-<host>_<path>-Default) that the running process
        # opened lands on the workspace in front (the launch rule of bin/hypr exec only covers the
        # process it starts). Like any app, it gets a workspace of its own.
        addr, _, rest = data.partition(",")
        _ws, _, rest = rest.partition(",")
        cls = rest.partition(",")[0]
        if not (cls.startswith("chrome-") and cls.endswith("-Default") and "_" in cls[7:-8] and cls != CLASS):
            return
        addr = addr if addr.startswith("0x") else "0x" + addr
        clients = hreq("j/clients") or []
        me = next((c for c in clients if c.get("address") == addr), None)
        if not me or me.get("floating"):
            return
        wid = (me.get("workspace") or {}).get("id")
        if wid == 1 or not any(c.get("address") != addr and (c.get("workspace") or {}).get("id") == wid and not c.get("floating") for c in clients):
            return          # the home screen evicts by itself (phone-shell.py); alone already
        log("web app window", cls, "from workspace", wid, "to its own")
        hdispatch('hl.dsp.window.move({ workspace = "empty", window = "address:%s", follow = true })' % addr)

    def on_screen_file(self, *_a):
        dark = screen_dark()
        if dark != self.dark:
            self.dark = dark
            if dark:                # ask again for the windows the extension kept because they were audible
                self.asked = set()
            self.schedule_sync()

    def sync(self):
        self.sync_pending = False
        clients = [c for c in (hreq("j/clients") or []) if c.get("mapped", True)]
        mons = hreq("j/monitors") or []
        shown = set()
        lit = True
        for m in mons:
            shown.add((m.get("activeWorkspace") or {}).get("id"))
            sp = (m.get("specialWorkspace") or {}).get("id")
            if sp:
                shown.add(sp)
            if m.get("dpmsStatus") is False:
                lit = False
        # On screen: per shown workspace the window used last (monocle shows that one), and any
        # floating window there. Nothing while the panel is off.
        top = {}
        onscreen = set()
        for c in clients:
            wid = (c.get("workspace") or {}).get("id")
            if wid not in shown or c.get("hidden") or not lit:
                continue
            if c.get("floating"):
                onscreen.add(c["address"])
            elif wid not in top or (c.get("focusHistoryID", 99) < top[wid].get("focusHistoryID", 99)):
                top[wid] = c
        onscreen.update(c["address"] for c in top.values())
        self.onscreen = onscreen
        tabs = [c for c in clients if c.get("class") == CLASS]
        front = next((c for c in top.values() if c.get("class") == CLASS), None)
        self.addr = front["address"] if front else (min(tabs, key=lambda c: c.get("focusHistoryID", 99))["address"] if tabs else None)
        for c in tabs:
            ws = c.get("workspace") or {}
            if WORKSPACE.startswith("name:") and ws.get("name") != WORKSPACE[5:] and ws.get("id", 0) > 0:
                # opened before the window rule existed: onto the workspace with the bar's gap
                hdispatch('hl.dsp.window.move({ workspace = "%s", window = "address:%s", follow = %s })'
                          % (WORKSPACE, c["address"], "true" if ws.get("id") in shown else "false"))
        # Chromium windows (tabs, web apps) off screen for HIDE_AFTER_S: minimized, found by their
        # title (the extension skips audible and focused ones, and titles that are also on screen)
        self.clients = {c["address"]: c for c in clients}
        mine = {a for a, c in self.clients.items() if str(c.get("class", "")).startswith("chrome-")}
        self.asked &= mine - onscreen
        for a in list(self.hide_timers):
            if a in onscreen or a not in mine:
                GLib.source_remove(self.hide_timers.pop(a))
        for a in mine - onscreen - self.asked:
            if a not in self.hide_timers:
                self.hide_timers[a] = GLib.timeout_add(HIDE_AFTER_S * 1000, self.hide, a)
        want = bool(front) and lit and (front.get("fullscreen") or 0) < 2
        if want != self.front:
            self.front = want
            if want:
                self.load_theme()
                self.barwin.set_visible(True)
            else:
                if self.mode:
                    self.hide_full()
                if self.finding:
                    self.end_find()
                self.barwin.set_visible(False)
        return False

    def hide(self, addr):
        self.hide_timers.pop(addr, None)
        # titles change without an event we follow (a page sets document.title): read them now
        self.clients = {x["address"]: x for x in (hreq("j/clients") or []) if x.get("mapped", True)}
        c = self.clients.get(addr)
        if c and (any(x.get("title") in PIP_TITLES for x in self.clients.values()) or os.path.exists(PIP_LOST)):
            # a video floats (picture in picture, #35): its page may be this one; asked again at the next change.
            # Dark too (#60): minimized behind the lock while its video floated, the YouTube window never drew again
            # after the PiP closed (focus did not bring it back; only a browser restart did). Also while a video its
            # page dropped from PiP waits to float again (#63, phone-shell.py PipGrip.set_lost)
            return False
        if c and addr not in self.onscreen and c.get("title"):
            self.asked.add(addr)
            keep = [self.clients[a].get("title") for a in self.onscreen if a in self.clients]
            log("off screen %ds: minimize" % HIDE_AFTER_S, addr, c.get("class"))
            # dark (#124): an audible page goes too, so Chromium drops the hidden video track (audio keeps
            # playing) and the video core can power down behind the lock screen
            send({"t": "minimize", "title": c["title"], "keep": keep, "dark": screen_dark()})
        return False


def main():
    global HYPR_DIR
    try:
        fd = os.open(LOG, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        os.dup2(fd, 2)
        os.dup2(fd, 1)
    except OSError:
        pass
    HYPR_DIR = hypr_dir()
    if not HYPR_DIR:
        log("no Hyprland session")
        return 1
    threading.Thread(target=ensure_rules, daemon=True).start()
    bar = Bar()
    screen_mon = Gio.File.new_for_path(SCREEN_FILE).monitor_file(Gio.FileMonitorFlags.NONE, None)
    screen_mon.connect("changed", bar.on_screen_file)
    threading.Thread(target=reader, args=(bar.on_msg,), daemon=True).start()
    threading.Thread(target=events, args=(bar.on_event,), daemon=True).start()
    threading.Thread(target=shell_socket, args=(bar.on_shell,), daemon=True).start()
    GLib.idle_add(bar.sync)
    bar.load_home()             # the new tab page as the shell has it, on to the extension
    bar.load_notify()
    GLib.MainLoop().run()
    return 0


if __name__ == "__main__":
    sys.exit(main())
