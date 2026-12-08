#!/usr/bin/python3
# The phone's native surfaces, all in one process (one WebKit web process):
#   1. "phone-shell": a full-screen WebKit view of the home screen
#      (http://127.0.0.1:7777/, served by server.mjs) on workspace 1.
#   2. "phone-nav": an iPhone-style home indicator (layer shell) at the
#      bottom of every app: a quick flick up = home, a slow drag up that
#      pauses (250 ms, past 15% of the screen height) = app switcher,
#      swipe left/right = previous/next app. No buttons.
#      Hidden on the home screen (workspace 1), which draws its own
#      indicator.
#   3. "phone-status": a slim native status bar (time, battery) at the top of
#      every app. Its exclusive zone keeps app windows below the status bar and
#      the selfie camera cutout. Pulling it down opens the trays like the strip.
#   4. "phone-edge-left" and "-right": thin transparent layer-shell strips on both
#      edges of every app (Android: back from either edge). Swiping inward past a threshold =
#      back (Alt+Left in browsers, Escape in other apps, see bin/hypr
#      sendshortcut), with an arrow that follows the finger (phone-backhint-*).
#      Hidden on workspace 1.
#   4. "phone-strip" and "phone-overlay": the surfaces above every app (the
#      former phone-overlay.py, now hosted here, see class OverlayHost below).
#      The strip is a thin top-edge layer-shell window: a swipe down pulls the
#      notification center (left and middle) or the control center (right
#      third). The overlay is one transparent WebKit surface (overlay layer)
#      showing /overlay.html: banners, both trays and the volume, brightness
#      and charging pills. It is mapped only while something is visible. Its
#      WebView is created with related_view=<home view>, so both pages share
#      one web process and one network process (about 300 MB less than two apps).
# Needs LD_PRELOAD=/usr/lib/libgtk4-layer-shell.so for the bar (see the
# Hyprland config); without it the bar is skipped and the home screen
# still works.
import atexit
import json
import math
import os
import re
import socket
import subprocess
import sys
import threading
import time
import traceback

import gi
gi.require_version("Gdk", "4.0")
gi.require_version("Gtk", "4.0")
gi.require_version("WebKit", "6.0")
gi.require_version("Graphene", "1.0")
gi.require_version("Pango", "1.0")
from gi.repository import Gdk, Gio, GLib, Graphene, Gtk, WebKit  # noqa: E402
from gi.repository import Pango  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tzwatch  # noqa: E402

try:
    gi.require_version("Gtk4LayerShell", "1.0")
    from gi.repository import Gtk4LayerShell as LayerShell
except (ValueError, ImportError):
    LayerShell = None

try:
    import cairo
except ImportError:
    cairo = None

try:
    import motion as motion_mod          # shell/motion.py: the app open and close motion (applaunch)
except Exception as _e:                  # the shell runs without it, with the page's own motion
    motion_mod = None
    print("shell: motion.py not loaded:", _e, flush=True)

# The Camera app's zero-copy viewfinder (shell/cameraview.py, board #107; port camera-view/SHELL-PLAN.md): opt-in
# with PHONE_CAMERA_VIEW=1 in phone-shell's environment. Without it, or if the module fails, home is as before.
cameraview = None
if os.environ.get("PHONE_CAMERA_VIEW") == "1":
    try:
        import cameraview
    except Exception as _e:
        cameraview = None
        print("shell: cameraview.py not loaded:", _e, flush=True)

try:
    import gpuwatch                       # shell/gpuwatch.py: the render check after a GPU hang recover (H2)
except Exception as _e:                  # the shell runs without it
    gpuwatch = None
    print("shell: gpuwatch.py not loaded:", _e, flush=True)

URL = "http://127.0.0.1:7777/"
OVERLAY_URL = "http://127.0.0.1:7777/overlay.html"


def home_url():
    """The home page's URL with what a new web process must know before its first paint (it has no sessionStorage,
    which carries both across a reload): boot=lock while the server's lock flag is up (the page showed the home screen
    and the composer's draft until its first status read, then slid the lock in) and boot=dark while the panel is off
    or in the always-on view (it polled as if lit). index.html and app.js read them, issue #573."""
    run = os.environ.get("XDG_RUNTIME_DIR", "/tmp")
    flags = []
    if os.path.exists(os.path.join(run, "phone-locked")):     # shell/server.mjs LOCK_FLAG
        flags.append("lock")
    try:
        with open(os.path.join(run, "phone-screen")) as f:   # bin/power-key, bin/aod, bin/hypr dpms
            if f.read().strip() in ("off", "aod"):
                flags.append("dark")
    except OSError:
        pass
    return URL + ("?boot=" + ",".join(flags) if flags else "")
STRIP_HEIGHT = 14          # logical px
PULL_START = 6             # logical px of downward travel before a pull starts
PULL_START_FS = 28         # ... over a fullscreen window
NAV_HEIGHT = 28
NAV_KB_HEIGHT = 44         # the bar grows to a 44 px touch target while the keyboard is up
STATUS_HEIGHT = 40         # logical px: below the selfie camera cutout, apps start under it
EDGE_WIDTH = 16
HINT_WIDTH = 76            # the back arrow's surface (no input)
BACK_DIST = 64             # the arrow's full stretch, logical px (visual; arming is BACK_ARM)
# Arming follows Android 14 (#187, from the #180 audit; ui/backhint.js BACK and backTracker match): BACK_ARM px in
# (16 dp) once the swipe is BACK_ARM_MS_SLOW..FAST old (a fast finger arms sooner); a pull back of BACK_RETREAT
# (32 dp) from the deepest point disarms it, and coming back in by BACK_REARM arms it again.
BACK_ARM = 18
BACK_ARM_MS_SLOW, BACK_ARM_MS_FAST = 100, 10
BACK_RETREAT = 35
BACK_REARM = 16
FLICK_BACK_PX = 26         # a quick inward flick this long commits Back without arming
FLICK_BACK_V = 0.55        # ... at this finger speed, px per ms
# Corner swipe to the assistant (#179, off by default: Settings > Computer, cornerSwipe in the assistant's config.json)
# The zone is CORNER_FRAC of the screen width at each bottom corner (CORNER_W_MIN..CORNER_W_MAX logical px), NAV_HEIGHT
# tall, over the pill bar; the middle half stays the pill's (home, switcher). It was a fixed 56 px (2026-11-17, corners
# lane): a thumb lands 60 to 200 px in from the corner, on the pill, and its slow diagonal became the switcher card.
CORNER_FRAC = 0.24
CORNER_W_MIN, CORNER_W_MAX = 64, 160
CORNER_DECIDE = 12         # travel before the swipe is read as diagonal, up or sideways
CORNER_MIN_DEG, CORNER_MAX_DEG = 15, 80   # diagonal: up and inward at this angle from the bottom edge (thumbs curve)
CORNER_UP_DEG = 115        # past CORNER_MAX_DEG up to this (a little outward too): "up", which can still turn diagonal
CORNER_ARM = 80            # diagonal travel that arms it (tick); the lift then opens the assistant
CORNER_FLICK = 40          # ... or a diagonal flick this long at CORNER_FLICK_V px/ms
CORNER_FLICK_V = 0.45
CORNER_HINT = 220          # the cue's surface, a square at the corner (no input)
# A thumb aiming for the corner often lands just above the bar, on the foot of the back edge (#1413, 2026-11-17): a
# start in the bottom CORNER_EDGE_BAND px of a back edge, with the corner zone live, that goes up and in at
# CORNER_EDGE_DEG..CORNER_UP_DEG is handed to that corner zone; flatter stays Back, as anywhere on the edge.
CORNER_EDGE_BAND = 32
CORNER_EDGE_DEG = 35
ASSISTANT_CONFIG = os.path.expanduser("~/.local/share/phone/assistant/config.json")
PAUSE_MS = 170             # slow drag up: pause this long to open the switcher (iOS: a short dwell)
PAUSE_FRAC = 0.12          # ... but only past this fraction of the screen height
# Slow-down detector (#187, Launcher3 MotionPauseDetector): past PAUSE_FRAC, a finger that drops under PAUSE_SLOW px/ms
# and under PAUSE_DROP of its speed over the last ~90 ms counts as the pause at once (PAUSE_MS stays as the fallback);
# after recents armed, a move over PAUSE_FAST px/ms disarms it. 0.285 and 1.4 dp/ms at about 1.1 px per dp.
PAUSE_SLOW = 0.31
PAUSE_FAST = 1.55
PAUSE_DROP = 0.6
PAUSE_SHORT_MS = 24        # the "now" speed: over the last this many ms of moves
HOME_V = 0.35              # px/ms upward at the lift: a tracked drag released this fast goes home
HOME_FRAC = 0.25           # ... and so does one released slowly past this fraction of the height
QS_KEEP_S = 8              # side swipes within this many seconds walk one app stack (iOS)
QS_TRACK_PX = 14           # sideways travel (over 1.5x the vertical) that hands a pill drag to the quick switch slide
QS_COMMIT_FRAC = 0.4       # the slide switches when let go past this fraction of the width ...
QS_FLING_V = 0.5           # ... or flung this fast that way (px/ms), else it springs back
FLICK_PX = 40              # up travel that counts as a swipe at all
TRACK_PX = 24              # a slow drag up past this hands the finger to the home page's switcher (phonePill)
CANCEL_PX = 24             # up travel that takes back an icon launch still on the motion layer (issue #564)
TRACK_SPEED = 0.8          # px/ms: faster than this it stays a plain flick home
# Keyboard up when home comes back (Shell.kb_away, 2026-10-21): the home window grows to full height under the
# keyboard, which goes KB_AWAY_MS later (WebKit draws a new window size in about 75 to 160 ms); if it is
# still up KB_AWAY_END_MS later (a field on home kept it), home shrinks above it as usual.
KB_AWAY_MS = 120
KB_AWAY_END_MS = 1500
# A text field on home lets go with the keyboard up (kb_away hide=False, 2026-10-21, issue #542): the window
# grows at the blur and phone-osk hides itself 120 ms after the field let go; if it is still up this long after,
# a field kept it and home shrinks above it again.
KB_BLUR_END_MS = 600
# Full screen apps and games (iOS "edge protection"): no pill, no nav bar, no status bar. The first
# swipe from an edge only shows them (pill, status bar) for REVEAL_S; a second swipe in that time
# does the usual thing (home, switcher, shade, Back). See Shell.reveal.
REVEAL_S = 4
REVEAL_PX = 14             # travel of that first swipe, logical px
IMM_EDGE = 24              # height of the hidden bar's touch strip at the bottom, logical px
# The way out of a full screen app or game in one swipe from the bottom, bars hidden or not: carried on
# past ESC_HOME_FRAC of the screen height it goes home at the lift; held still (PAUSE_MS) past PAUSE_FRAC
# it opens the switcher. bin/phone-steam-touch does the same from the raw panel when this did not act.
ESC_HOME_FRAC = 0.4
STEAM_SHOWN = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-steam.shown")   # bin/phone-steam
STEAM_SHOWN_S = 180
# Game windows (same list as shell/rotate.py and bin/phone-steam-touch), plus Steam Big Picture.
GAME_CLASS = re.compile(r"^(gamescope.*|steam_app_\d+|hl_linux|.*\.exe)$", re.I)
BIG_PICTURE = re.compile(r"^Steam Big Picture", re.I)


def is_game(cls, title):
    return bool(GAME_CLASS.match(cls or "")) or ((cls or "").lower() == "steam" and bool(BIG_PICTURE.match(title or "")))


HYPR =os.path.expanduser("~/phone/bin/hypr")
SETTINGS = os.path.expanduser("~/.local/share/phone/settings.json")
THEMES = os.path.expanduser("~/phone/theme/themes")
APPS_DIR = os.path.expanduser("~/phone/apps")
# Web page colours for the status bar (docs/BROWSER.md "Status bar colour"): the browser's bar.py sends
# {"addr", "cls", "color"} datagrams here when a page's colour changes; the last colour of each web app
# class is kept in WEBCOLOR_CACHE, so its next launch (ghost and bar) starts in it.
WEBCOLOR_SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-shell-color.sock")
WEBCOLOR_CACHE = os.path.expanduser("~/.local/share/phone/webcolors.json")
BROWSER_TAB_CLASS = "chrome-oagpnekhgaaicffknadfoiebfffcegak-Default"     # browser tabs (config/chromium-webapp)
BROWSERS = ("chromium", "chrome-", "firefox", "org.gnome.epiphany", "epiphany", "org.kde.angelfish", "angelfish",
            "google-chrome", "brave", "librewolf")
THUMBS = os.path.expanduser("~/.local/share/phone/thumbs")
NOTIF_STATE = os.path.expanduser("~/.local/share/phone/notifications.json")   # phone-notifyd: "dnd"


# OLED burn-in: static things (status bar contents, the nav pill) sit 1 logical px (3 panel px)
# off their place in a slow 9-step loop, one step every BURN_STEP_S. Applied from the status
# bar's existing 15 s tick, so it costs no timer of its own and nothing while the screen is off.
BURN_STEPS = ((0, 0), (1, 0), (1, 1), (0, 1), (-1, 1), (-1, 0), (-1, -1), (0, -1), (1, -1))
BURN_STEP_S = 120


def burn_offset():
    return BURN_STEPS[int(time.time() // BURN_STEP_S) % len(BURN_STEPS)]


HAPTIC_SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-haptics.sock")
LOCK_SHOWN = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-lock-shown")   # bin/aod (#500)
LOCK_DRAWN = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-lock-drawn")   # bin/aod, bin/power-key
REFRESH_BUSY = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-refresh-busy")   # shell/idled.py
_haptic_conn = None


# The back gesture's haptic at arming (or at a flick's commit): "tap", firmer than the selection "tick", which the
# owner did not feel on a back swipe (2026-11-14). The same pattern in ui/app.js, ui/overlay.js and ui/settings.js.
BACK_HAPTIC = "tap"


def haptic(pattern):
    # Fire and forget: one pattern name and a newline to phone-hapticd.
    global _haptic_conn
    for _ in range(2):
        try:
            if _haptic_conn is None:
                _haptic_conn = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                _haptic_conn.settimeout(0.05)
                _haptic_conn.connect(HAPTIC_SOCK)
            _haptic_conn.sendall((pattern + "\n").encode())
            return
        except OSError:
            try:
                if _haptic_conn:
                    _haptic_conn.close()
            except OSError:
                pass
            _haptic_conn = None


_busy_ends = {}     # refresh-busy hint per page ("home", "overlay"): monotonic end time


def refresh_busy(src, secs):
    """A motion on a page outlasts the touch hold: phone-idled keeps the panel at its full rate for secs
    (refreshgov.Governor.busy). Each hint replaces the governor's end, so the file gets the latest end of
    every page's hint: an overlay banner must not cut a live wallpaper moment short. Written in place, so
    idled's file monitor sees CHANGES_DONE (2026-10-21)."""
    try:
        secs = max(0.0, min(8.0, float(secs or 0)))
    except (TypeError, ValueError):
        return
    now = time.monotonic()
    _busy_ends[src] = now + secs
    try:
        with open(REFRESH_BUSY, "w") as f:
            f.write("%.2f" % max(0.0, max(_busy_ends.values()) - now))
    except OSError:
        pass


def log(*a):
    print("shell:", *a, file=sys.stderr, flush=True)


def hypr(*args):
    # ~/phone/bin/hypr maps classic verbs to Hyprland's Lua dispatchers.
    subprocess.Popen([os.path.expanduser("~/phone/bin/hypr"), *args],
                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def hypr_lua(code):
    """Run Lua in Hyprland through its request socket: about 0.5 ms, against 6 to 20 ms for
    spawning hyprctl or bin/hypr, so a gesture's switch starts on the next frame. Hyprland
    wraps the text as `return <code>`: several statements go in (function() ... end)()."""
    sig, run = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"), os.environ.get("XDG_RUNTIME_DIR")
    if sig and run:
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
                s.settimeout(0.5)
                s.connect(f"{run}/hypr/{sig}/.socket.sock")
                s.sendall(("eval " + code).encode())
                r = s.recv(512)
            if r.startswith(b"error"):
                log("hypr eval:", r[:200].decode(errors="replace"))
            return True
        except OSError as e:
            log("hypr socket:", e)
    subprocess.Popen(["hyprctl", "eval", code], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return False


def hypr_sock_json(what):
    # hyprctl -j WHAT through the request socket (about 1 ms; spawning hyprctl blocks this UI thread 6 to
    # 20 ms, and the home page's frames with it). None on any failure.
    sig, run = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE"), os.environ.get("XDG_RUNTIME_DIR")
    if not (sig and run):
        return None
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
            s.settimeout(0.5)
            s.connect(f"{run}/hypr/{sig}/.socket.sock")
            s.sendall(("j/" + what).encode())
            buf = b""
            while True:
                chunk = s.recv(65536)
                if not chunk:
                    break
                buf += chunk
        return json.loads(buf.decode(errors="replace"))
    except (OSError, ValueError):
        return None


# The workspace animation of hypr/hyprland.lua ("Motion"); keep the two in sync. The pill's quick
# switch borrows "slide" for one switch and puts this back after it.
WS_ANIM = 'hl.animation({ leaf = "workspaces", enabled = true, speed = 2.2, bezier = "phone", style = "fade" })'
WS_SLIDE = 'hl.animation({ leaf = "workspaces", enabled = true, speed = 3.4, bezier = "phone", style = "slide" })'
WS_OFF = 'hl.animation({ leaf = "workspaces", enabled = false })'
# The tiled resize animation of hypr/hyprland.lua ("Motion"), off for 1 s at an app launch (prelaunch).
MOVE_ANIM = 'hl.animation({ leaf = "windowsMove", enabled = true, speed = 2.4, bezier = "phone" })'
MOVE_OFF = 'hl.animation({ leaf = "windowsMove", enabled = false })'


def go_home_now():
    hypr_lua("hl.dispatch(hl.dsp.focus({ workspace = 1 }))")


def hypr_json(what):
    # The request socket first: spawning hyprctl blocked this UI thread, and the home page's frames with it, for
    # 45 to 60 ms (strace, 2026-10-21: check_osk_stacking's "layers" put one 41 to 53 ms frame into every
    # search open). hyprctl stays as the fallback for a socket that is not there yet.
    r = hypr_sock_json(what)
    if r is not None:
        return r
    try:
        import json
        out = subprocess.run(["hyprctl", "-j", what], capture_output=True, text=True, timeout=2).stdout
        return json.loads(out)
    except Exception:
        return None


def configure_webkit_memory():
    # WebKit's own memory pressure handler: above `limit` MB the web process drops caches and
    # runs the garbage collector earlier (conservative, then strict, as fractions of the limit)
    # instead of growing until the kernel steps in. Must run before the first web process starts.
    # Every call is optional, so a WebKitGTK build without the API only logs.
    try:
        limit = int(os.environ.get("PHONE_WEBKIT_MEMORY_MB", "350"))
        st = WebKit.MemoryPressureSettings.new()
    except Exception as e:
        log("WebKit memory pressure settings not available:", e)
        return
    # Order matters: WebKit asserts conservative < strict on every set, and the stock strict
    # threshold (0.5) is not above 0.5, so the strict one goes first.
    for name, val in (("set_memory_limit", limit), ("set_strict_threshold", 0.8),
                      ("set_conservative_threshold", 0.5), ("set_poll_interval", 10.0)):
        try:
            getattr(st, name)(val)
        except Exception as e:
            log("memory pressure %s: %s" % (name, e))
    # WebKitGTK 6.0 keeps the static setter on the network session; older builds on the data
    # manager or the context.
    for owner in ("NetworkSession", "WebsiteDataManager", "WebContext"):
        fn = getattr(getattr(WebKit, owner, None), "set_memory_pressure_settings", None)
        if fn is None:
            continue
        try:
            fn(st)
            log("WebKit memory pressure: limit %d MB via %s" % (limit, owner))
            return
        except Exception as e:
            log("%s.set_memory_pressure_settings: %s" % (owner, e))
    log("WebKit memory pressure: no setter found, using WebKit defaults")


API_TOKEN_FILE = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-api-token")


def api_header_args():
    # curl arguments for phone-server's per-boot token (docs/API.md "Token"): the header file, so the token is not in
    # the command line. Nothing when the file is missing (the server answers as before in its log mode).
    f = os.path.join(os.environ.get("XDG_RUNTIME_DIR") or "/run/user/%d" % os.getuid(), "phone-api-header")
    return ["-H", "@" + f] if os.access(f, os.R_OK) else []


def add_api_token_cookie(tries=30):
    # phone-server's per-boot token (docs/API.md "Token") as an HttpOnly, SameSite=Strict cookie for 127.0.0.1 and
    # localhost in WebKit's default network session, which the home page, the overlay and the in-page apps use: their
    # fetch and EventSource requests then carry it with no change to the pages. The server writes the file at its
    # start; a shell that starts first tries again every 2 s for a minute, then every 10 s until the file is there
    # (one-shot timers; with PHONE_API_AUTH=enforce the pages get nothing without it).
    try:
        with open(API_TOKEN_FILE) as f:
            tok = f.read().strip()
    except OSError:
        tok = ""
    if not tok:
        if tries == 0:
            log("API token: phone-server wrote none in a minute; still trying every 10 s")
        GLib.timeout_add_seconds(2 if tries > 0 else 10, lambda: add_api_token_cookie(max(tries - 1, -1)) and False)
        return False
    try:
        gi.require_version("Soup", "3.0")
        from gi.repository import Soup
        mgr = WebKit.NetworkSession.get_default().get_cookie_manager()
        for host in ("127.0.0.1", "localhost"):
            c = Soup.Cookie.new("phone_token", tok, host, "/", -1)
            c.set_http_only(True)
            c.set_same_site_policy(Soup.SameSitePolicy.STRICT)
            mgr.add_cookie(c, None, None, None)
        log("API token cookie set for the shell's pages")
    except Exception as e:
        log("API token cookie:", e)
    return False


def web_context_with_memory_limit():
    # The setter above only reaches network processes. A web process takes its memory pressure
    # settings from its WebContext, construct-only, so the home view (and the overlay, which shares
    # its process through related_view) gets its own context with a limit (perf lane, 2026-10-16:
    # the home page's web process grew to 376 MB in 14 min and 400 MB in 72 min with no limit).
    # 600 MB by default: at 350 the strict policy would run all the time at today's usage.
    try:
        limit = int(os.environ.get("PHONE_WEBKIT_WEB_MEMORY_MB", "600"))
        st = WebKit.MemoryPressureSettings.new()
        # Kill threshold 1.33 (800 MB): WebKit first frees what it can (critical release), and only a
        # process still above it is ended; reload_when_crashed loads the page again. WebKit measures
        # RSS (/proc/self/statm), about 170 MB of it mapped libraries and fonts. This replaced
        # phone-memd's 800 MB screen-off kill (userspace lane, 2026-10-18).
        # Conservative 0.7 (420 MB), not 0.5: the home page sits at about 300 MB RSS, and at 0.5 every 10 s poll
        # over it purged Skia's unused GPU textures, which RSS does not even count. The next drag after a still
        # screen or a wake then built them again: about 100 buffers freed and 170 made in its first frames, worst
        # frame of an unlock 39 to 45 ms against 13 to 19 without the purge (frame-wake lane, issue #579). Cost:
        # about 105 MB more GPU memory kept (327 against 220 MB); WebKit's own monitor still frees it when the
        # phone is 90 percent full. PHONE_WEBKIT_WEB_CONSERVATIVE overrides it for tests.
        cons = float(os.environ.get("PHONE_WEBKIT_WEB_CONSERVATIVE", "0.7"))
        for name, val in (("set_memory_limit", limit), ("set_strict_threshold", 0.8),
                          ("set_conservative_threshold", cons), ("set_kill_threshold", 1.33),
                          ("set_poll_interval", 10.0)):
            getattr(st, name)(val)
        ctx = WebKit.WebContext(memory_pressure_settings=st)
        log("WebKit web process memory limit %d MB (own WebContext)" % limit)
        return ctx
    except Exception as e:
        log("web process memory limit not available (%s); default context" % e)
        return None


# User level, so a page's own scrollbar-width still wins; with classic scrollbars (gtk-overlay-scrolling off, build())
# anything the pages leave on auto would otherwise take a classic scrollbar's width (board #169).
SCROLLBAR_CSS = "* { scrollbar-width: none; }"


def scrollbar_style():
    return WebKit.UserStyleSheet.new(SCROLLBAR_CSS, WebKit.UserContentInjectedFrames.ALL_FRAMES,
                                     WebKit.UserStyleLevel.USER, None, None)


# WebKit runtime features the shell's views change from WebKit's defaults.
# PreferPageRenderingUpdatesNear60FPS: WebKit renders pages at about 60 fps on faster displays
# while it is on (Safari keeps it for battery). The panel runs at 120 Hz and the shell only
# animates while the owner touches it, so its pages get the full rate. Measured 2026-10-16: rAF
# at 16.7 ms with it on, while drmWaitVBlank on the panel ticks every 8.1 ms.
# UseDamagingInformationForCompositing ("testable" in 2.54): WebKit composes only the regions it
# thinks changed into a reused buffer. It was turned off first as the suspect for icons flashing
# on swipes; the real cause was the end of the pager's CSS transition (app.js, pager comment).
# Kept off: with the pager fixed, turning it on again still gave one stale strip in 24 recorded
# swipes and no measurable CPU saving (2026-10-16).
WEBKIT_FEATURES = {
    "PreferPageRenderingUpdatesNear60FPS": False,
    "UseDamagingInformationForCompositing": False,
}


def full_frame_rate(settings):
    # Applies WEBKIT_FEATURES. PHONE_WEBKIT_FEATURES="Name=0,Name=1" in the unit's environment
    # overrides single features for experiments (systemctl --user set-environment, then restart).
    want = dict(WEBKIT_FEATURES)
    for item in os.environ.get("PHONE_WEBKIT_FEATURES", "").split(","):
        name, _, val = item.strip().partition("=")
        if name:
            want[name] = val.strip() not in ("0", "false", "off", "")
    done = False
    try:
        feats = WebKit.Settings.get_all_features()
        for i in range(feats.get_length()):
            f = feats.get(i)
            if f.get_identifier() in want:
                settings.set_feature_enabled(f, want[f.get_identifier()])
                done = True
    except Exception as e:
        log("full_frame_rate:", e)
    return done


def block_pinch(view):
    """No pinch zoom on the native views. A capture-phase GtkGestureZoom sees the two-finger
    sequence before WebKit does and claims it as soon as two fingers are down (its "begin"),
    which denies the sequence to WebKit's own handling. The zoom level is also pinned to 1.0
    in case something still changes it. The pages add touch-action and a viewport meta too."""
    # WebKit's own pinch (page scale, not zoom-level) runs through a GtkGestureZoom it adds to the
    # view; claiming the sequence from ours was not enough on the device (a two-finger touch while
    # dragging an icon still zoomed the page and left it zoomed). Switch WebKit's zoom gestures off.
    try:
        found = []
        model = view.observe_controllers()
        for i in range(model.get_n_items()):
            c = model.get_item(i)
            found.append(type(c).__name__)
            if isinstance(c, Gtk.GestureZoom):
                c.set_propagation_phase(Gtk.PropagationPhase.NONE)
        log("view controllers:", ", ".join(found))
    except Exception as e:
        log("disable WebKit zoom gesture:", e)
    try:
        zoom = Gtk.GestureZoom()
        zoom.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        zoom.connect("begin", lambda g, _seq: g.set_state(Gtk.EventSequenceState.CLAIMED))
        view.add_controller(zoom)
    except Exception as e:
        log("pinch gesture block:", e)
    try:
        def fix(v, *_):
            if abs(v.get_zoom_level() - 1.0) > 0.001:
                v.set_zoom_level(1.0)
        view.connect("notify::zoom-level", fix)
    except Exception as e:
        log("zoom-level pin:", e)


DRM_IOCTL_WAIT_VBLANK = 0xC018643A     # _IOWR('d', 0x3a, union drm_wait_vblank), 24 bytes on arm64


def vblank_ready():
    """True when drmWaitVBlank works on a DRM card, which needs the panel lit (DPMS on; with it
    off msm answers EINVAL). WebKit makes this same probe once per web context, for the first
    view, and if it fails it drives every page from a 60 Hz timer for the life of the process:
    DisplayVBlankMonitor::create falls back to DisplayVBlankMonitorTimer (FullSpeedFramesPerSecond,
    60) and the context's DisplayLinkCollection never drops it (WebKitGTK 2.54.1,
    Source/WebKit/UIProcess/glib/DisplayVBlankMonitorDRM.cpp and DisplayLink.cpp). issue #180.
    A card that cannot be opened does not hold the shell back."""
    import fcntl
    import glob
    import struct
    opened = False
    for path in sorted(glob.glob("/dev/dri/card*")):
        try:
            fd = os.open(path, os.O_RDWR | os.O_CLOEXEC)
        except OSError:
            continue
        opened = True
        try:
            # request: type _DRM_VBLANK_RELATIVE, sequence 0 (returns at once with the count)
            fcntl.ioctl(fd, DRM_IOCTL_WAIT_VBLANK, bytearray(struct.pack("IIQ8x", 1, 0, 0)))
            return True
        except OSError:
            pass
        finally:
            os.close(fd)
    return not opened


def reload_when_crashed(view):
    # A web process the kernel or WebKit ended (memory) leaves a blank view: load the page again.
    def gone(v, reason=None, *_):
        # the reason ("crashed", "exceeded-memory-limit", "terminated-by-api") goes in the line for phone-crashd (#120)
        log("web process ended (%s), reloading" % getattr(reason, "value_nick", "unknown"))
        GLib.timeout_add(500, lambda: v.reload() and False)
    try:
        view.connect("web-process-terminated", gone)
    except Exception as e:
        log("web-process-terminated:", e)


def web_processes():
    """Each WebKit web process as {pid, state, wchan, busy}: run state, kernel wait channel of the main thread
    and the threads that used CPU over 0.5 s, busiest first, as (ticks, tid, name). WebKit names its threads:
    the main thread is WebKitWebProces, so a busy main thread means script or layout."""
    pids = subprocess.run(["pgrep", "-u", str(os.getuid()), "-f", "^/usr/lib/[^ ]*/WebKitWebProcess"],   # not its bwrap
                          capture_output=True, text=True).stdout.split()

    def ticks(path):
        try:
            with open(path + "/stat") as f:
                st = f.read().rsplit(")", 1)[1].split()
            return st[0], int(st[11]) + int(st[12])
        except (OSError, IndexError, ValueError):
            return "?", 0

    def tasks(p):
        try:
            return os.listdir("/proc/%s/task" % p)
        except OSError:
            return []
    before = {(p, t): ticks("/proc/%s/task/%s" % (p, t))[1] for p in pids for t in tasks(p)}
    time.sleep(0.5)
    out = []
    for p in pids:
        st, _ = ticks("/proc/" + p)
        try:
            with open("/proc/%s/wchan" % p) as f:
                wchan = f.read().strip() or "-"
        except OSError:
            wchan = "?"
        busy = []
        for t in tasks(p):
            d = ticks("/proc/%s/task/%s" % (p, t))[1] - before.get((p, t), 0)
            if d > 0:
                try:
                    with open("/proc/%s/task/%s/comm" % (p, t)) as f:
                        name = f.read().strip()
                except OSError:
                    name = t
                busy.append((d, t, "%s%s" % (name, "*" if t == p else "")))
        busy.sort(reverse=True)
        out.append({"pid": p, "state": st, "wchan": wchan, "busy": busy})
    return out


def web_process_state(procs=None):
    """One line per web process for the journal (web_processes)."""
    return "; ".join("pid %s %s wchan %s cpu %d ticks/0.5 s, threads %s" % (
        w["pid"], w["state"], w["wchan"], sum(d for d, _, _ in w["busy"]),
        ", ".join("%s %d" % (n, d) for d, _, n in w["busy"][:4]) or "idle")
        for w in (web_processes() if procs is None else procs)) or "no web process"


HANG_DIR = os.path.expanduser("~/.local/share/phone/hangs")


def hang_report(procs, summary):
    """Native stacks of a hung web process, as a browser's hang report keeps them (issue #552): every
    thread of each web process through eu-stack (as root: ptrace of a sibling process is refused under
    Yama scope 1), saved to HANG_DIR (the last 10 kept), and the busiest thread's top frames to the journal.
    The libraries carry few symbols, but the module of each frame already tells script (JIT frames have
    none), layout and style (libwebkitgtk), the GPU driver (libgallium) or GLib apart. Runs in a thread;
    returns the journal line."""
    stamp = time.strftime("%Y%m%d-%H%M%S")
    parts = ["%s\n%s\n" % (stamp, summary)]
    line = ""
    for w in procs:
        try:
            r = subprocess.run(["/usr/bin/sudo", "-n", "/usr/local/sbin/phone-core", "stack", str(w["pid"])],
                               capture_output=True, text=True, timeout=8)
            text = r.stdout + r.stderr
        except (OSError, subprocess.TimeoutExpired) as e:
            text = "eu-stack: %s\n" % e

        def named(m):
            try:
                with open("/proc/%s/task/%s/comm" % (w["pid"], m.group(1))) as f:
                    return "TID %s (%s):" % (m.group(1), f.read().strip())
            except OSError:
                return m.group(0)
        parts.append(re.sub(r"^TID (\d+):", named, text, flags=re.M))
        if not line:      # the busiest thread, or the main thread of a blocked process
            tid, name = (w["busy"][0][1], w["busy"][0][2]) if w["busy"] else (w["pid"], "main (blocked)")
            m = re.search(r"^TID %s:\n((?:#.*\n?)+)" % tid, text, re.M)
            frames = []
            for f in (m.group(1).splitlines() if m else [])[:10]:
                fm = re.match(r"#\d+\s+0x[0-9a-f]+\s*(.*?)\s*-\s*(\S+)$", f.strip())
                if fm:
                    frames.append(fm.group(1) or os.path.basename(fm.group(2)))
                elif f.strip():
                    frames.append("jit?")     # a frame in no module: JIT code, so a script loop
            line = "thread %s: %s" % (name, " < ".join(frames) or "no stack")
    try:
        os.makedirs(HANG_DIR, exist_ok=True)
        with open(os.path.join(HANG_DIR, stamp + ".txt"), "w") as f:
            f.write("\n".join(parts))
        for old in sorted(os.listdir(HANG_DIR))[:-10]:
            os.unlink(os.path.join(HANG_DIR, old))
    except OSError as e:
        line += " (report not saved: %s)" % e
    return line or "no web process"


class HangMonitor:
    """A hung web process (issue #552) froze every page it served: the home page missed each lock, the
    overlay never came back, and only a phone-shell restart cured it, minutes later. As a browser's hang
    monitor does, this asks the web process for a trivial script result every 5 s while the screen is on
    (one tiny IPC, nothing while dark) and when a page stops reporting (probe). No answer within HANG_S
    means hung: its state goes to the journal, the process is ended and phone-shell exits; systemd starts
    it again 2 s later with every view back in one shared web process (reloading the views in place gave
    each its own process, 190 MB more). A hang costs about 15 s instead of a dead screen."""
    PERIOD_S = 5
    HANG_S = 6.0

    def __init__(self, view):
        self.view = view
        self.sent = None          # monotonic time of the unanswered ping, or None
        self.ending = False       # hung: the report is being taken, then the shell exits
        self.ended = False
        self.timer = GLib.timeout_add_seconds(self.PERIOD_S, self.tick)
        # No 5 s timer while the screen is dark (it woke the CPU for nothing): tick() stops it and a change of the
        # screen state file starts it again.
        self.mon = Gio.File.new_for_path(SCREEN_STATE).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.mon.connect("changed", lambda *_: self.screen_changed())

    @staticmethod
    def lit():
        try:
            with open(SCREEN_STATE) as f:
                return f.read().strip() in ("", "on")
        except OSError:
            return True

    def screen_changed(self):
        if not self.ending and self.timer is None and self.lit():
            self.timer = GLib.timeout_add_seconds(self.PERIOD_S, self.tick)

    def tick(self):
        if self.ending:
            self.timer = None
            return False
        lit = self.lit()
        if self.sent is not None:
            if time.monotonic() - self.sent > self.HANG_S:
                if lit:
                    self.hung()
                else:
                    self.sent = None     # no verdict on a dark screen; ask again once it is lit
        elif lit:
            self.ping()
        if not lit and self.sent is None:
            self.timer = None
            return False
        return True

    def ping(self):
        if self.sent is not None:
            return
        self.sent = sent = time.monotonic()

        def done(v, res, *_):
            if self.sent == sent:
                self.sent = None
            try:
                v.evaluate_javascript_finish(res)
            except GLib.Error:
                pass                 # a script error, a page between loads: still an answer
        try:
            self.view.evaluate_javascript("1", -1, None, None, None, done, None)
        except TypeError:
            self.sent = None

    def probe(self, name):
        """A page stopped reporting: ping now and decide after HANG_S (the 5 s tick does)."""
        log("watchdog: %s page stopped reporting, checking the web process" % name)
        self.ping()

    def hung(self):
        procs = web_processes()
        summary = web_process_state(procs)
        log("watchdog: web process did not answer in %.0f s (%s), ending it" % (time.monotonic() - self.sent, summary))
        self.sent = None
        self.ending = True

        def report():
            try:
                log("watchdog: hang report in %s: %s" % (HANG_DIR, hang_report(procs, summary)))
            except Exception as e:      # the report never stands in the way of the recovery
                log("watchdog: hang report failed:", e)
            GLib.idle_add(self.end)
        threading.Thread(target=report, daemon=True).start()
        GLib.timeout_add_seconds(10, self.end)     # eu-stack stuck: recover anyway

    def end(self):
        if self.ended:
            return False
        self.ended = True
        try:
            self.view.terminate_web_process()
        except Exception as e:
            log("terminate_web_process:", e)
        GLib.timeout_add(300, lambda: os._exit(75))     # Restart=always brings the shell back
        return False


class InputCensus:
    """issue #805 / #918: now and then the home page stops taking touches (icons do nothing, the pager does not move,
    the live wallpaper still reacts) until phone-shell restarts or a lock and unlock. While it happens, start this with
    `POST /api/debug/census` (or write $XDG_RUNTIME_DIR/phone-shell-census), then tap and swipe the home screen. For
    WINDOW_S seconds it counts, at once, what reaches the home window in GTK (a capture-phase legacy controller: touch
    begin/update/end/cancel, button presses, sequences left open) and what reaches the page (window capture listeners:
    pointer and touch events, isPrimary, touches.length, the first target), then logs one "input census" line and
    writes it to $XDG_RUNTIME_DIR/phone-shell-census.json (the route waits for it), and takes everything away again.
    Costs nothing until triggered. Triggered by a file, never a signal: the first version (99b7d0b) used SIGUSR1,
    which JavaScriptCore's garbage collector also uses to stop threads, and phone-shell deadlocked (docs/SHELL.md)."""
    WINDOW_S = 8
    RUN = os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid())
    TRIGGER = os.path.join(RUN, "phone-shell-census")
    RESULT = os.path.join(RUN, "phone-shell-census.json")
    PAGE_JS = (
        "(() => { if (window.__phoneCensus) return 'busy';"
        " const c = window.__phoneCensus = { n: {}, nonPrimary: 0, maxTouches: 0, target: null, rafs: 0, off: [] };"
        " const tn = (t) => t && t.nodeType === 1 ? t.tagName.toLowerCase() + (t.id ? '#' + t.id : '')"
        " + (typeof t.className === 'string' && t.className ? '.' + t.className.trim().split(/\\s+/).slice(0, 2).join('.') : '') : String(t);"
        " const on = c.on = (e) => { c.n[e.type] = (c.n[e.type] || 0) + 1;"
        " if (e.type === 'pointerdown') { if (!e.isPrimary) c.nonPrimary++; if (!c.target) c.target = tn(e.target) + ' ' + e.pointerType; }"
        " if (e.touches) c.maxTouches = Math.max(c.maxTouches, e.touches.length); };"
        " for (const t of ['pointerdown', 'pointerup', 'pointercancel', 'touchstart', 'touchend', 'touchcancel', 'click']) {"
        " window.addEventListener(t, on, { capture: true, passive: true }); c.off.push(t); }"
        " const raf = () => { if (window.__phoneCensus !== c) return; c.rafs++; requestAnimationFrame(raf); }; requestAnimationFrame(raf);"
        " c.vis = document.visibilityState; c.focus = document.hasFocus(); return 'on'; })()")
    PAGE_END_JS = (
        "(() => { const c = window.__phoneCensus; if (!c) return 'none'; window.__phoneCensus = null;"
        " for (const t of c.off) window.removeEventListener(t, c.on, { capture: true });"
        " delete c.off; delete c.on; return JSON.stringify(c); })()")

    def __init__(self, app):
        self.app = app
        self.ctl = None
        try:
            self.mon = Gio.File.new_for_path(self.TRIGGER).monitor_file(Gio.FileMonitorFlags.NONE, None)
            self.mon.connect("changed", self.on_trigger)
        except GLib.Error as e:
            log("input census:", e.message)

    def on_trigger(self, _mon, _f, _other, event):
        if event in (Gio.FileMonitorEvent.CREATED, Gio.FileMonitorEvent.CHANGES_DONE_HINT):
            try:
                os.unlink(self.TRIGGER)
            except OSError:
                pass
            self.start()

    def start(self):
        win = getattr(self.app, "home_win", None)
        view = getattr(self.app, "home_view", None)
        if self.ctl is not None or win is None or view is None:
            return
        try:
            os.unlink(self.RESULT)
        except OSError:
            pass
        self.n = {}
        self.open = 0
        self.max_open = 0
        # On the window and on the web view (capture phase): the first test on the phone saw nothing on the window.
        self.ctl = []
        self.nv = {}
        for w, store in ((win, self.n), (view, self.nv)):
            ctl = Gtk.EventControllerLegacy()
            ctl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
            ctl.connect("event", self.on_event, store)
            w.add_controller(ctl)
            self.ctl.append((w, ctl))
        self.state = {"active": win.is_active(), "view_focus": view.has_focus(), "sensitive": view.get_sensitive(),
                      "can_target": view.get_can_target(), "mapped": view.get_mapped(),
                      "focus": type(win.get_focus()).__name__ if win.get_focus() is not None else None}
        log("input census: on for %d s, tap and swipe the home screen now; %s" % (self.WINDOW_S, json.dumps(self.state)))
        try:
            view.evaluate_javascript(self.PAGE_JS, -1, None, None, None, None, None)
        except TypeError:
            pass
        GLib.timeout_add_seconds(self.WINDOW_S, self.stop)

    def on_event(self, ctl, ev, store):
        # PyGObject hands this signal's GdkEvent over as None on this stack: ask the controller for it.
        ev = ev or ctl.get_current_event()
        if ev is None:
            store["unknown"] = store.get("unknown", 0) + 1
            return False
        t = ev.get_event_type()
        name = t.value_nick if hasattr(t, "value_nick") else str(t)
        store[name] = store.get(name, 0) + 1
        if store is not self.n:
            return False
        if t == Gdk.EventType.TOUCH_BEGIN:
            self.open += 1
            self.max_open = max(self.max_open, self.open)
        elif t in (Gdk.EventType.TOUCH_END, Gdk.EventType.TOUCH_CANCEL):
            self.open -= 1
        return False    # look only: every event goes on to WebKit as before

    def stop(self):
        for w, ctl in self.ctl or []:
            w.remove_controller(ctl)
        self.ctl = None
        gtk = {"events": self.n, "view_events": self.nv, "open_at_end": self.open, "max_open": self.max_open, "state": self.state}

        def finish(page):
            log("input census: gtk %s page %s" % (json.dumps(gtk), page))
            try:
                with open(self.RESULT + ".tmp", "w") as f:
                    json.dump({"gtk": gtk, "page": page, "seconds": self.WINDOW_S}, f)
                os.replace(self.RESULT + ".tmp", self.RESULT)
            except OSError:
                pass

        def done(v, res, *_):
            page = None
            try:
                r = v.evaluate_javascript_finish(res)
                s = r.to_string() if r is not None else None
                try:
                    page = json.loads(s) if s and s.startswith("{") else s
                except ValueError:
                    page = s
            except GLib.Error as e:
                page = "error: %s" % e.message
            finish(page)
        try:
            self.app.home_view.evaluate_javascript(self.PAGE_END_JS, -1, None, None, None, done, None)
        except TypeError:
            finish("n/a")
        # The page may never answer (that is what is being looked for): the GTK half is written after 2 s anyway.
        GLib.timeout_add_seconds(2, lambda: (os.path.exists(self.RESULT) or finish("no answer")) and False)
        return False


class GpuRecoverWatch:
    """The GLib side of shell/gpuwatch.py (issue #540, hw plan H2 step 5): watches /dev/kmsg for drm/msm's
    "hangcheck recover", then checks that Hyprland renders again within 2 s of the recover or of the next wake (a
    1x1 grim screencopy needs a rendered frame); if not, the views restart through HangMonitor.end(). Costs
    nothing while the kernel is quiet: one fd in the main loop, woken only by kernel log lines."""

    def __init__(self, hang):
        self.hang = hang
        self.run = os.environ.get("XDG_RUNTIME_DIR", "/tmp")
        self.kmsg = gpuwatch.KmsgTail()
        GLib.io_add_watch(self.kmsg.fileno(), GLib.PRIORITY_DEFAULT, GLib.IO_IN, self.on_kmsg)
        self.mon = Gio.File.new_for_path(SCREEN_STATE).monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.mon.connect("changed", lambda *_: self.policy.on_screen())
        self.policy = gpuwatch.RecoverCheck(self)

    def on_kmsg(self, _fd, _cond):
        for _seq, _ts, text in self.kmsg.read():
            self.policy.on_kernel(text)
        return True

    # env for gpuwatch.RecoverCheck
    now = staticmethod(time.monotonic)

    @staticmethod
    def lit():
        # no file yet (a fresh boot before the first power-key press) means on, as in HangMonitor.lit and idled
        try:
            with open(SCREEN_STATE) as f:
                return f.read().strip() in ("", "on")
        except OSError:
            return True

    def probe(self, done):
        def work():
            t = time.monotonic()
            try:
                rc = subprocess.run(["timeout", "-k", "1", "%g" % gpuwatch.CHECK_S, "grim", "-g", "0,0 1x1", "-t", "ppm",
                                     "-"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                    stderr=subprocess.DEVNULL, timeout=gpuwatch.CHECK_S + 3).returncode
            except subprocess.TimeoutExpired:
                rc = 124
            except OSError:
                rc = 127
            GLib.idle_add(lambda: done(rc, int((time.monotonic() - t) * 1000)) and False)
        threading.Thread(target=work, daemon=True).start()

    def restart(self, why):
        log(why)
        self.hang.ending = True       # no hang verdict on top of this one
        self.hang.end()

    @staticmethod
    def log(text):
        log(text)                     # the module's log (class scope does not shadow it inside a function)

    def mark_read(self):
        return gpuwatch.mark_read(self.run)

    def mark_write(self, m):
        gpuwatch.mark_write(self.run, m)

    def mark_clear(self):
        gpuwatch.mark_clear(self.run)


# Switcher thumbnails: no grab at touch-down on the pill any more. A grim screencopy makes Hyprland
# read the whole frame back into memory on its own thread, which cost the first frame (55 ms) of
# a flick home, and rounds of them overlapped two panel TE stalls (issue #197). Cards keep the
# last thumbnail; bin/thumb-grab (run by `hypr home`) refreshes it when scripts send the phone home.


_qs = {"order": [], "i": 0, "t": -1e9}
_web = {"open": False}       # an app is open inside the home page (app.js openApp / closeApp, op "web-app")


def stack_clients():
    # The switcher's cards, in its order (server.mjs windows(), app.js openSwitcher): Hyprland's focus history, one
    # card for all the browser's tabs (the tab used last), and the home page while an app is open inside it (its
    # card is that app). The pill's quick switch walks this same list (owner 2026-11-27: "follows the order the apps
    # are in" the switcher), so a swipe right always brings in the card left of the current one there.
    out, tab, home = [], False, False
    for c in sorted(hypr_json("clients") or [], key=lambda c: c.get("focusHistoryID", 99)):
        cls = c.get("class")
        if cls in (None, "") or not c.get("mapped", True) or cached_client(c):
            continue
        if cls == "phone.shell":
            if home or not _web["open"]:
                continue
            home = True
        elif cls == BROWSER_TAB_CLASS:
            if tab:
                continue
            tab = True
        out.append(c)
    return out


def qs_plan():
    # iOS app stack: a swipe right along the bar goes to the previous app, another one further
    # back; a swipe left walks forward again, back toward the app the walk started from. The order
    # is taken from Hyprland's focus history when a walk starts and kept while the swipes come
    # within QS_KEEP_S of each other (focusing an app reorders the history, so it cannot be re-read
    # each time). At either end of the stack nothing happens. None: fewer than two apps.
    clients = stack_clients()
    if len(clients) < 2:
        return None
    by = {c["address"]: c for c in clients}
    cur = clients[0]["address"]
    order = [a for a in _qs["order"] if a in by]
    if time.monotonic() - _qs["t"] > QS_KEEP_S or cur not in order:
        order = [c["address"] for c in clients]
    return {"order": order, "i": order.index(cur), "by": by, "cur": clients[0]}


def prev_app():
    # The app before the one in front (Hyprland's focus history): the switcher's second card, which a pill hold shows
    # coming in as recents arms (Shell.open_switcher, motion.py track_peek). None when there is no other app.
    # Not the home page's app: the pill's swipe up goes home first (app.js phonePill, goHome), which closes it.
    clients = [c for c in stack_clients() if c.get("class") != "phone.shell"]
    return clients[1] if len(clients) > 1 else None


def cached_client(c):
    # an app closed into the hidden cached workspace (Player, #88): not in the app stack or the switcher
    return str((c.get("workspace") or {}).get("name") or "").startswith("special:cached")


def qs_target(plan, step):
    # the client a swipe that way brings in (step 1: right, the previous app), or None at that end of the stack
    if not plan:
        return None
    j = plan["i"] + (1 if step > 0 else -1)
    return plan["by"][plan["order"][j]] if 0 <= j < len(plan["order"]) else None


def qs_commit(plan, step):
    # the walk moves one app that way: the stack order is kept for the next swipe (QS_KEEP_S)
    _qs.update(order=plan["order"], i=plan["i"] + (1 if step > 0 else -1), t=time.monotonic())


def switch_app(step):
    # The plain quick switch at the lift (no motion layer, or the app's picture came too late): Hyprland's
    # workspace animation. A finger-tracked one is Shell.on_drag_update / on_drag_end with motion.py's slide.
    plan = qs_plan()
    target = qs_target(plan, step)
    if target is None:
        return False
    qs_commit(plan, step)
    # Hyprland slides by workspace id: a higher id comes in from the right. Slide when that
    # matches the finger (a swipe right brings the previous app in from the left), else crossfade,
    # so an app never moves against the finger.
    cid = (plan["cur"].get("workspace") or {}).get("id", 0)
    tid = (target.get("workspace") or {}).get("id", 0)
    slide = tid != cid and (tid < cid) == (step > 0)
    addr = target["address"]
    hypr_lua(qs_switch_lua(addr, WS_SLIDE if slide else WS_ANIM))
    return True


def qs_switch_lua(addr, anim):
    # focus that window with this workspace animation for the one switch, then the usual one back
    return ("(function() %s hl.dispatch(hl.dsp.focus({ window = \"address:%s\" })) "
            "hl.timer(function() %s end, { timeout = 450, type = \"oneshot\" }) end)()" % (anim, addr, WS_ANIM))


# One virtual keyboard (uinput, group input via 83-phone-uinput.rules), opened at startup so
# the compositor has registered it before the first Back. Hyprland treats it like hardware;
# modifiers sent through the Wayland virtual-keyboard protocol (wtype) did not reach GTK apps.
try:
    from evdev import UInput, ecodes as EV
except Exception:
    UInput = EV = None
_vkbd = None


def vkbd():
    global _vkbd
    if _vkbd is None:
        _vkbd = False
        if UInput is not None:
            try:
                # KEY_F24: the key frame_activate sends to an app frame (board #329); xkb maps it to F24, nothing binds it.
                _vkbd = UInput({EV.EV_KEY: [EV.KEY_LEFTALT, EV.KEY_LEFT, EV.KEY_ESC, EV.KEY_BACK, EV.KEY_F24]},
                               name="phone-keys")
            except Exception:
                _vkbd = False
    return _vkbd or None


_keys_lock = threading.Lock()


def send_keys(*keys):
    kb = vkbd()
    if not kb:
        return False
    # 25 ms between events: sent back to back, apps saw Left before Alt and ignored it.
    # Runs on a worker thread (go_back_async): the 100 ms of sleeps must not stall the main loop.
    with _keys_lock:
        for k in keys:
            kb.write(EV.EV_KEY, k, 1)
            kb.syn()
            time.sleep(0.025)
        for k in reversed(keys):
            kb.write(EV.EV_KEY, k, 0)
            kb.syn()
            time.sleep(0.025)
    return True


# Picture in picture (#35): the steps that float a web video run in order on one worker thread, so the key press that
# Chromium takes as the user gesture is in before the browser extension asks the page (bg.js pipCmd, pip.js).
BROWSER_SOCK = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-browser.sock")   # config/chromium-webapp/bar.py
_pip_jobs = []
_pip_cv = threading.Condition()


def pip_run(*steps):
    """steps: ("keys", key), ("hypr", lua) or ("browser", cmd), run in this order off the main loop."""
    with _pip_cv:
        if not getattr(pip_run, "started", False):
            pip_run.started = True
            threading.Thread(target=_pip_worker, daemon=True).start()
        _pip_jobs.append(steps)
        _pip_cv.notify()


def _pip_worker():
    while True:
        with _pip_cv:
            while not _pip_jobs:
                _pip_cv.wait()
            steps = _pip_jobs.pop(0)
        for kind, arg in steps:
            if kind == "keys":
                send_keys(arg)
            elif kind == "hypr":
                hypr_lua(arg)
            else:
                _browser_write(arg)


def _browser_write(cmd):
    # one JSON line per connection, answered "ok" (bar.py shell_socket); the bar not running is not an error here
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(1.0)
        s.connect(BROWSER_SOCK)
        s.sendall((json.dumps(cmd) + "\n").encode())
        try:
            s.recv(16)
        except OSError:
            pass
        s.close()
    except OSError as e:
        GLib.idle_add(log, "pip: browser not reached:", str(e))


def pip_browser(p):
    pip_run(("browser", {"pip": p}))


def go_back_async(cls=None):
    # Back from a gesture: off the GTK thread, so the arrow's release animation keeps its frames.
    threading.Thread(target=go_back, args=(cls,), daemon=True).start()


# Native apps whose Back (Escape) does nothing at their top level: if the window title has not changed 350 ms after the
# key, nothing was left to go back to, so Back closes the app to home, like Android. (Apps that close themselves, like
# Player, and the browsers, which answer through the extension, are not listed.)
BACK_CLOSES_AT_ROOT = ("org.gnome.software",)


def go_back(cls=None):
    # No back key on a phone: send what the focused app understands. Browsers get
    # Alt+Left, other apps Escape; the terminal gets nothing (Escape would reach the shell).
    # cls: the focused window's class from the activewindowv2 event (saves a hyprctl call).
    if cls is None:
        cls = (hypr_json("activewindow") or {}).get("class") or ""
    cls = cls.lower()
    if cls in ("", "phone.shell", "foot"):
        log("back: nothing to send to", cls or "(no window)")
        return
    browser = any(cls.startswith(b) for b in BROWSERS)
    log("back:", "Alt+Left" if browser else "Escape", "to", cls)
    root = cls in BACK_CLOSES_AT_ROOT
    title = (hypr_json("activewindow") or {}).get("title") if root else None
    if EV is None or not send_keys(*((EV.KEY_LEFTALT, EV.KEY_LEFT) if browser else (EV.KEY_ESC,))):
        hypr("sendshortcut", *(("alt", "Left") if browser else ("", "Escape")))
    if root:
        time.sleep(0.35)
        aw = hypr_json("activewindow") or {}
        if (aw.get("class") or "").lower() == cls and aw.get("title") == title:
            log("back: %s did not move, home" % cls)
            go_home_now()


def theme_colors():
    # bg and text of the active phone theme (same source as bin/keyboard-theme).
    import re
    try:
        with open(SETTINGS) as f:
            tid = ((json.load(f).get("appearance") or {}).get("theme")) or "graphite"
        css = open(os.path.join(THEMES, f"{tid}.css")).read()
    except (OSError, ValueError, AttributeError):
        css = ""
    v = dict(re.findall(r"--([\w-]+)\s*:\s*([^;]+);", css))
    return v.get("bar-bg") if (v.get("bar-bg") or "").startswith("#") else v.get("bg", "#0A0A0B").strip(), v.get("text", "#EDEDEA").strip()


def _chrome_app_class(url):
    # Wayland app id of a Chromium --app=URL window (same rule as chromeAppId in shell/webapps.mjs):
    # "chrome-" + host + "_" + path with "/" turned into "_", then "-Default".
    from urllib.parse import urlparse
    u = urlparse(url)
    return "chrome-%s_%s-Default" % (u.hostname or "", (u.path or "/").replace("/", "_"))


def webapp_colors():
    # window class -> theme colour (#rrggbb) of every Chromium web app in apps/*/manifest.json.
    import re
    out = {}
    try:
        names = os.listdir(APPS_DIR)
    except OSError:
        return out
    for name in names:
        try:
            with open(os.path.join(APPS_DIR, name, "manifest.json")) as f:
                m = json.load(f)
            col = str(m.get("themeColor") or "").strip()
            if m.get("type") == "webapp" and m.get("browser") == "chromium" and re.fullmatch(r"#[0-9a-fA-F]{3}|#[0-9a-fA-F]{6}", col):
                if len(col) == 4:
                    col = "#" + "".join(c * 2 for c in col[1:])
                out[_chrome_app_class(m.get("url") or "")] = col.upper()
        except (OSError, ValueError, AttributeError):
            continue
    return out


def _hexcol(v):
    # "#rgb" or "#rrggbb" -> "#RRGGBB", else None.
    v = str(v or "").strip()
    if re.fullmatch(r"#[0-9a-fA-F]{3}", v):
        v = "#" + "".join(c * 2 for c in v[1:])
    return v.upper() if re.fullmatch(r"#[0-9a-fA-F]{6}", v) else None


def webapp_color(cols, cls):
    # Chromium app windows are chrome-<host>__<path>-<profile>: a deep link (a YouTube watch page
    # opened from a link, webapps.mjs webappForUrl) has a path, the app's start URL usually none.
    # Exact class first, then any web app on the same host.
    if cls in cols:
        return cols[cls]
    host = cls.split("__", 1)[0]
    for k, v in cols.items():
        if k.split("__", 1)[0] == host:
            return v
    return None


def battery():
    # (percent, charging) from sysfs, or None
    try:
        for name in sorted(os.listdir("/sys/class/power_supply")):
            base = "/sys/class/power_supply/" + name
            with open(base + "/type") as f:
                if f.read().strip() != "Battery":
                    continue
            with open(base + "/capacity") as f:
                pct = int(f.read().strip())
            with open(base + "/status") as f:
                chg = f.read().strip() == "Charging"
            return pct, chg
    except (OSError, ValueError):
        pass
    return None


def wifi_state():
    # (connected, bars 0..3) from /proc/net/wireless (signal level in dBm, column 4) and the
    # interface's operstate. Two tiny file reads, no subprocess.
    try:
        with open("/proc/net/wireless") as f:
            lines = f.read().splitlines()[2:]
    except OSError:
        return False, 0
    for ln in lines:
        name, _, rest = ln.partition(":")
        cols = rest.split()
        try:
            with open("/sys/class/net/%s/operstate" % name.strip()) as f:
                if f.read().strip() != "up":
                    continue
            dbm = float(cols[2].rstrip("."))
        except (OSError, ValueError, IndexError):
            continue
        if dbm > 0:                      # some drivers report 0..70 quality instead of dBm
            dbm = dbm * 100.0 / 70.0 - 100.0
        return True, (3 if dbm >= -60 else 2 if dbm >= -70 else 1 if dbm >= -82 else 0)
    return False, 0


_dnd_cache = [None, False]


def dnd_on():
    # phone-notifyd keeps Do Not Disturb in notifications.json; parse only when the file changed.
    try:
        m = os.stat(NOTIF_STATE).st_mtime
    except OSError:
        return False
    if _dnd_cache[0] != m:
        try:
            with open(NOTIF_STATE) as f:
                _dnd_cache[1] = bool(json.load(f).get("dnd"))
        except (OSError, ValueError, AttributeError):
            _dnd_cache[1] = False
        _dnd_cache[0] = m
    return _dnd_cache[1]


CSS = b"""
window.nav { background: #0A0A0B; }
window.nav.ghost { background-color: rgba(0, 0, 0, 0.004); }
button.nav-hide { background: none; border: none; box-shadow: none; padding: 0; min-width: 44px; min-height: 44px; }
window.sbar { background: #0A0A0B; }
.sbar-time { font-family: "Geist", sans-serif; font-size: 15px; font-weight: 500; color: #EDEDEA; }
.sbar-pct { font-family: "Geist", sans-serif; font-size: 15px; font-weight: 500; color: #EDEDEA; }  /* the clock's size (board #87) */
/* The live activity label (StatusBar.sync_act, board #61): a timer's countdown or a transfer's percent. */
label.sbar-act { border-radius: 999px; min-height: 20px; padding: 0 8px; margin: 9px 0 9px 8px; font-family: "Geist", sans-serif;
  font-size: 13px; font-weight: 600; font-feature-settings: "tnum"; }
label.sbar-act.timer { background: rgba(255, 159, 10, 0.24); color: #FF9F0A; }
label.sbar-act.transfer { background: rgba(10, 132, 255, 0.24); color: #64B5FF; }
/* Agent run dot right of the clock over native apps (StatusBar.sync_run, #39 P1). */
box.sbar-run { min-width: 6px; min-height: 6px; border-radius: 999px; margin: 0 0 0 6px; background: #8b6cff; }
box.sbar-run.needs { background: #f5a33b; }
/* The call pill (StatusBar.sync_call): green with the call's timer, like iOS; a tap returns to the call. */
button.sbar-call { background: #30d158; color: #fff; border: none; box-shadow: none; border-radius: 999px; min-height: 22px; padding: 0 9px;
  margin: 9px 0 9px 36px; font-family: "Geist", sans-serif; font-size: 14px; font-weight: 600; font-feature-settings: "tnum"; }
/* Not fully transparent: GTK4 layer-shell windows with a transparent background fall back to 200 px wide. */
window.edge { background-color: rgba(0, 0, 0, 0.004); }
/* The floating video's close X (PipGrip, #35): drawn over the video's top left corner; its touch target is 44 px. */
label.pip-close { background: rgba(0, 0, 0, 0.55); color: #fff; border-radius: 999px; min-width: 28px; min-height: 28px;
  font-size: 14px; font-weight: 700; }
window.hint { background-color: rgba(0, 0, 0, 0.004); }
/* Same for the top strip. The overlay is anchored on all four edges, so it stays transparent. */
window.strip { background-color: rgba(0, 0, 0, 0.004); }
window.ov { background: transparent; }
window.refresh { background: #000; }
.pill { background: #EDEDEA; opacity: 0.8; border-radius: 3px; min-width: 134px; min-height: 5px; }
window.nav.fs .pill { opacity: 0.9; box-shadow: 0 0 3px rgba(0, 0, 0, 0.55); }
"""


class OverlayHost:
    """The surfaces above every app: top strip plus the overlay WebView.

    The page and this host talk through a script message handler ("host", page to
    host) and evaluate_javascript (host to page, window.__tray). The server can also
    open or close a tray (POST /api/tray), which reaches the page over /api/events.
    Page to host ops: show, hide, region, kb, locked, busy, refresh-busy (see overlay.js, "host link").
    """

    def __init__(self, app, home_view):
        self.app = app
        self.home_view = home_view
        self.mode = None          # None (hidden), "banner" or "tray"
        self.rects = None         # input rectangles (x, y, w, h) in logical px; None = not set yet
        self.locked = False
        self.page_ready = False
        self.queue = []           # JavaScript waiting for the page
        self.flush_id = 0
        self.pull = None          # strip gesture: {zone, active, dead, dy, t, samples}
        self.pulling = False      # a finger is on the strip: the overlay takes no input
        self.premapped = False    # the overlay was mapped at touch-down, before a pull began
        self.fullscreen = False   # a fullscreen window has focus (Shell.set_over_fullscreen)
        self.page_busy = False    # last report of the page: something is up or moving
        self.last_report = 0.0    # when the page last reported (monotonic seconds)
        self.idle_since = 0.0     # since when the overlay is mapped with nothing to show
        self.wd_id = 0            # watchdog timer, runs only while the overlay is mapped
        self.page_ok = False      # overlay.js reached its end ("ready")
        self.verify_id = 0        # one-shot check after a load
        self.verify_tries = 0
        self.make_overlay()
        self.make_strip()

    # -- setup --

    def make_view(self, manager):
        # related_view makes the new page share the home page's web process and network
        # process. If this WebKitGTK build refuses the property, fall back to an
        # independent view (works the same, costs a second web process).
        try:
            view = WebKit.WebView(related_view=self.home_view, user_content_manager=manager)
            log("overlay view shares the home view's web process (related_view)")
            reload_when_crashed(view)
            return view
        except Exception as e:
            log("related_view not available (%s); overlay uses its own web process" % e)
            return WebKit.WebView(user_content_manager=manager)

    def make_overlay(self):
        manager = WebKit.UserContentManager()
        manager.add_style_sheet(scrollbar_style())
        manager.register_script_message_handler("host", None)
        manager.connect("script-message-received::host", self.on_message)
        view = self.make_view(manager)
        # A long press is a phone gesture here, never WebKit's Back/Reload/Inspect menu.
        view.connect("context-menu", lambda *_: True)
        clear = Gdk.RGBA()      # PyGObject's default RGBA is opaque white, not zero
        clear.red = clear.green = clear.blue = clear.alpha = 0.0
        view.set_background_color(clear)
        block_pinch(view)
        s = view.get_settings()
        s.set_enable_developer_extras(True)
        s.set_enable_write_console_messages_to_stdout(True)   # page errors in the journal
        s.set_enable_smooth_scrolling(True)
        s.set_javascript_can_access_clipboard(True)       # Paste in reply fields (textsel.js, #511)
        s.set_enable_back_forward_navigation_gestures(False)
        full_frame_rate(s)

        def retry(*_):
            GLib.timeout_add(1000, lambda: view.load_uri(OVERLAY_URL) and False)
            return True

        view.connect("load-failed", retry)
        view.connect("load-changed", self.on_load)
        view.load_uri(OVERLAY_URL)
        self.view = view

        win = Gtk.Window(application=self.app, title="phone-overlay")
        win.add_css_class("ov")
        LayerShell.init_for_window(win)
        LayerShell.set_layer(win, LayerShell.Layer.OVERLAY)
        LayerShell.set_namespace(win, "phone-overlay")
        for edge in (LayerShell.Edge.TOP, LayerShell.Edge.BOTTOM, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(win, edge, True)
        LayerShell.set_exclusive_zone(win, -1)      # cover the nav pill's bar too
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        win.set_child(view)
        win.connect("map", self.on_map)
        win.connect("unmap", self.on_unmap)
        self.win = win

    def make_strip(self):
        strip = Gtk.Window(application=self.app, title="phone-strip")
        strip.add_css_class("strip")
        LayerShell.init_for_window(strip)
        LayerShell.set_layer(strip, LayerShell.Layer.OVERLAY)
        LayerShell.set_namespace(strip, "phone-strip")
        for edge in (LayerShell.Edge.TOP, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(strip, edge, True)
        # -1: sit on the screen's top edge even where the status bar's zone keeper reserves the top
        # 40 px (on home too since the floating home, 2026-10-19); with 0 the strip was pushed below
        # that zone and a pull from the top edge never reached it.
        LayerShell.set_exclusive_zone(strip, -1)
        LayerShell.set_keyboard_mode(strip, LayerShell.KeyboardMode.NONE)
        strip.set_default_size(-1, STRIP_HEIGHT)
        area = Gtk.Box()
        area.set_hexpand(True)
        area.set_vexpand(True)
        strip.set_child(area)
        drag = Gtk.GestureDrag()
        drag.connect("drag-begin", lambda g, x, y: None if self.mt_on else self.on_begin(g, x, y))
        drag.connect("drag-update", lambda g, dx, dy: None if self.mt_on else self.on_update(g, dx, dy))
        drag.connect("drag-end", lambda g, dx, dy: None if self.mt_on else self.on_end(g, dx, dy))
        drag.connect("cancel", lambda *_: None if self.mt_on else self.on_end(None, 0, 0, cancelled=True))
        area.add_controller(drag)
        # Two fingers on the strip (issue #916, as Android): the pull goes straight to the full control center.
        # GTK's GestureDrag gives up as soon as a second touch is down (more points than it wants), so from the second
        # touch on this controller drives the same pull itself, from the first finger's travel.
        self.mt = {}            # sequence -> [x0, y0, x, y], in touch order
        self.mt_on = False
        count = Gtk.EventControllerLegacy()
        count.connect("event", self.on_strip_touch)
        area.add_controller(count)
        self.strip = strip
        strip.present()

    # -- page to host --

    def on_message(self, _manager, value):
        try:
            m = json.loads(value.to_string())
        except (ValueError, AttributeError):
            return
        op = m.get("op")
        if op == "show":
            self.premapped = False
            self.show(m.get("mode", "tray"), bool(m.get("kb")))
        elif op == "hide":
            self.hide()
        elif op == "region":
            # {x, y, w, h} or {rects: [[x, y, w, h], ...]}; empty means no input at all
            raw = m.get("rects") if isinstance(m.get("rects"), list) else [[m.get(k, 0) for k in ("x", "y", "w", "h")]]
            try:
                rects = [tuple(int(max(0, v)) for v in r) for r in raw if len(r) == 4]
            except (TypeError, ValueError):
                return
            self.rects = [r for r in rects if r[2] > 0 and r[3] > 0]
            self.apply_region()
        elif op == "kb":
            self.set_kb(bool(m.get("on")))
        elif op == "locked":
            v = bool(m.get("v"))
            if v != self.locked:
                self.locked = v
                self.app.on_locked(v)
        elif op == "ready":
            self.page_ok = True
        elif op == "refresh-busy":
            # a banner, HUD, tray spring or the assistant's fade without a finger on the screen (overlay.js fastHz)
            refresh_busy("overlay", m.get("secs"))
        elif op == "busy":
            self.page_busy = bool(m.get("v"))
            self.last_report = time.monotonic()
            if self.page_busy:
                self.idle_since = 0.0
            elif not self.idle_since:
                self.idle_since = self.last_report

    def on_load(self, _view, event):
        if event == WebKit.LoadEvent.FINISHED:
            self.page_ready = True
            self.js(f"window.__tray && __tray.host({json.dumps({'banner': cairo is not None})})")
            for code in self.queue:
                self.js(code)
            self.queue.clear()
            # A page can finish loading with its scripts or styles missing (the server was restarting):
            # no tray or banner would ever open. overlay.js says "ready" at its end; no word in 3 s
            # means reload (a one-shot timer per load, 12 tries).
            if not self.verify_id:
                self.verify_id = GLib.timeout_add(3000, self.verify_page)
        elif event == WebKit.LoadEvent.STARTED:
            self.page_ready = False
            self.page_ok = False

    def verify_page(self):
        self.verify_id = 0
        if self.page_ok:
            self.verify_tries = 0
        elif self.verify_tries < 12:
            self.verify_tries += 1
            log("overlay: page scripts did not start, reload (try %d)" % self.verify_tries)
            self.view.reload_bypass_cache()
            self.verify_id = GLib.timeout_add(4000, self.verify_page)
        return False

    # -- host to page --

    def js(self, code):
        if not self.page_ready:
            self.queue.append(code)
            return
        try:
            self.view.evaluate_javascript(code, -1, None, None, None, None)
        except TypeError:
            self.view.evaluate_javascript(code, -1, None, None, None)

    # -- showing and hiding the overlay surface --

    def show(self, mode, kb=False):
        if mode == "banner" and cairo is None:
            return
        self.mode = mode
        if mode == "tray":
            self.rects = None      # a tray takes the whole surface until the page says otherwise
        self.page_busy = True
        self.idle_since = 0.0
        self.last_report = time.monotonic()
        self.set_kb(kb if mode == "tray" else False)
        if self.win.get_mapped():
            self.apply_region()
            GLib.idle_add(lambda: self.js("__tray.mapped()") or False)
        else:
            self.win.present()       # on_map applies the region and tells the page

    def start_watchdog(self):
        if not self.wd_id:
            self.wd_id = GLib.timeout_add(500, self.watchdog)

    def stop_watchdog(self):
        if self.wd_id:
            GLib.source_remove(self.wd_id)
            self.wd_id = 0

    def watchdog(self):
        """The overlay must never sit mapped over the screen with nothing to show: it would
        swallow every touch. If it is mapped, no finger is pulling, and the page says it is idle
        (or has said nothing for 3 s) for more than a second, unmap it and bring the strip back.
        Runs only while the overlay is mapped (started in on_map, stopped in on_unmap)."""
        try:
            now = time.monotonic()
            if not self.win.get_mapped():
                self.idle_since = 0.0
                self.wd_id = 0
                return False
            if self.pull or self.pulling:
                return True
            silent = now - self.last_report > 3.0
            if self.page_busy and not silent:
                self.idle_since = 0.0
                return True
            if not self.idle_since:
                self.idle_since = now
            if now - self.idle_since > 1.0:
                hung = silent and self.page_busy      # it said busy, then nothing: the page may be stuck
                log("watchdog: overlay mapped with nothing to show for %.1f s%s, unmapping"
                    % (now - self.idle_since, " (no report while busy)" if hung else ""))
                self.hide()
                self.page_busy = False
                self.js("window.__tray && __tray.hidden()")
                if hung and getattr(self.app, "hang", None):
                    self.app.hang.probe("overlay")
                self.wd_id = 0
                return False
        except Exception as e:  # the watchdog itself must never die
            log("watchdog:", e)
        return True

    def hide(self):
        self.mode = None
        self.rects = None
        self.pulling = False
        self.premapped = False
        if self.win.get_mapped():
            self.win.set_visible(False)
        self.strip.set_visible(True)

    def set_kb(self, on):
        LayerShell.set_keyboard_mode(
            self.win, LayerShell.KeyboardMode.ON_DEMAND if on else LayerShell.KeyboardMode.NONE)

    def on_map(self, _win):
        self.idle_since = 0.0
        self.last_report = time.monotonic()
        self.apply_region()
        self.start_watchdog()
        GLib.idle_add(lambda: self.js("__tray.mapped()") or False)

    def on_unmap(self, _win):
        self.stop_watchdog()
        self.idle_since = 0.0
        if not self.pull and not self.strip.get_visible():
            self.strip.set_visible(True)

    def apply_region(self):
        surface = self.win.get_surface()
        if surface is None or cairo is None:
            return
        if self.pulling:
            # the strip owns the finger for the whole pull; take no input until it lifts
            region = cairo.Region()
        elif self.rects is not None:
            # a banner, pill or narrowed tray: only those rectangles take touches (none while a tray closes)
            region = cairo.Region()
            for r in self.rects:
                region.union(cairo.RectangleInt(*r))
        elif self.mode == "banner":
            region = cairo.Region()       # no rectangle yet: take no input until the page reports one
        else:
            region = cairo.Region(cairo.RectangleInt(0, 0, 8192, 8192))
        try:
            surface.set_input_region(region)
            # #310: GDK sends the region to the compositor only with the surface's next commit. A page that draws
            # nothing more (a banner standing still) never committed it, so its touches went to the app below.
            # A queued draw makes that commit (overlay.js also draws one frame after each region, commitFrame).
            self.win.queue_draw()
        except Exception as e:  # never lose the overlay over a region error
            log("input region:", e)

    # -- the top-edge strip --

    def stamp(self, gesture):
        # touch time in ms (the compositor's event clock), for real-time velocity
        try:
            ev = gesture.get_last_event(gesture.get_current_sequence())
            if ev is not None:
                return float(ev.get_time())
        except Exception:
            pass
        return time.monotonic() * 1000

    def on_strip_touch(self, ctl, ev):
        ev = ev or ctl.get_current_event()     # PyGObject passes this signal's event as None
        if ev is None:
            return False
        t = ev.get_event_type()
        if t not in (Gdk.EventType.TOUCH_BEGIN, Gdk.EventType.TOUCH_UPDATE, Gdk.EventType.TOUCH_END, Gdk.EventType.TOUCH_CANCEL):
            return False
        seq = ev.get_event_sequence()
        pos = ev.get_position()
        x, y = (pos[1], pos[2]) if len(pos) == 3 else pos
        if t == Gdk.EventType.TOUCH_BEGIN:
            self.mt[seq] = [x, y, x, y]
            if len(self.mt) >= 2 and not self.mt_on:
                self.mt_on = True
                if self.pull is None:
                    first = next(iter(self.mt.values()))
                    self.on_begin(None, first[0], first[1])
                if self.pull is not None and not self.pull.get("reveal"):
                    self.pull["two"] = True
                    if self.pull["active"]:
                        self.js("window.__tray && __tray.pull(null, 'two')")
            return False
        if seq in self.mt:
            self.mt[seq][2:] = [x, y]
        if not self.mt_on:
            if t != Gdk.EventType.TOUCH_UPDATE:
                self.mt.pop(seq, None)
            return False
        first = next(iter(self.mt.values()), None)
        if t == Gdk.EventType.TOUCH_UPDATE:
            if first is not None:
                self.on_update(None, first[2] - first[0], first[3] - first[1], float(ev.get_time()))
            return False
        last = self.mt.pop(seq, None)
        if not self.mt:                        # the last finger lifted: the pull ends there
            self.mt_on = False
            ref = last or [0, 0, 0, 0]
            self.on_end(None, ref[2] - ref[0], ref[3] - ref[1], cancelled=(t == Gdk.EventType.TOUCH_CANCEL))
        return False

    def on_begin(self, gesture, x, y):
        # One pull-down across the whole top edge (owner, 2026-10-19): no separate control center zone.
        self.pull = {"zone": "notifications",
                     "active": False, "dead": False, "dy": 0.0, "t": 0.0,
                     "samples": []}
        if getattr(self.app, "concealed", lambda: False)():
            # Full screen app or game with the bars hidden: this pull only shows the status bar.
            self.pull["reveal"] = True
            return
        # Map the overlay now (empty input region) so it is on screen by the time
        # the finger has moved far enough to start a pull.
        if not self.locked and self.mode is None and not self.win.get_mapped():
            self.premapped = True
            self.pulling = True
            self.mode = "tray"
            self.win.present()

    def abort_premap(self):
        if not self.premapped:
            return
        self.premapped = False
        self.pulling = False
        self.hide()
        self.js("window.__tray && __tray.hidden()")

    def on_update(self, g, dx, dy, ts=None):
        p = self.pull
        if not p or p["dead"] or self.locked:
            return
        if p.get("reveal"):
            if dy > REVEAL_PX and dy > abs(dx):
                p["dead"] = True
                self.app.reveal()
            elif abs(dx) > 24 or dy < -REVEAL_PX:
                p["dead"] = True
            return
        t = ts if ts is not None else self.stamp(g)
        if not p["active"]:
            # Over a fullscreen app (video, game) the pull needs a longer, deliberate start
            # (Android shows the bars first there); the page subtracts the slop, so no jump.
            if dy < (PULL_START_FS if self.fullscreen else PULL_START) and abs(dx) < 24:
                return
            if abs(dx) > dy or dy < 0:        # sideways or upward: not a pull
                p["dead"] = True
                self.abort_premap()
                return
            p["active"] = True
            self.premapped = False
            self.pulling = True
            self.js(f"__tray.pull({json.dumps(p['zone'])}, 'start', {dy:.1f}, {t:.0f})")
            if p.get("two"):                   # the second finger landed before the pull started
                self.js("__tray.pull(null, 'two')")
            self.show("tray", kb=False)
        p["dy"] = dy
        p["t"] = t
        p["samples"].append((round(t), round(dy, 1)))
        if not self.flush_id:                 # at most one page update per input batch
            self.flush_id = GLib.idle_add(self.flush_pull)

    def flush_pull(self):
        self.flush_id = 0
        p = self.pull
        if p and p["samples"]:
            self.js(f"__tray.pull(null, 'move', {p['dy']:.1f}, {p['t']:.0f}, {json.dumps(p['samples'])})")
            p["samples"] = []
        return False

    def on_end(self, g, dx, dy, cancelled=False):
        p, self.pull = self.pull, None
        if not p:
            return
        if not p["active"]:
            self.abort_premap()
            return
        if self.flush_id:                     # send the samples still waiting
            GLib.source_remove(self.flush_id)
            self.flush_id = 0
            self.pull = p
            self.flush_pull()
            self.pull = None
        t = self.stamp(g) if g is not None else p["t"]
        end_dy = p["dy"] if cancelled or g is None else dy
        self.js(f"__tray.pull(null, 'end', {end_dy:.1f}, {t:.0f}, {'true' if cancelled else 'false'})")
        # The finger is up: the overlay takes input again, the strip steps aside
        # while a tray is up (the page hides the overlay and brings it back).
        self.pulling = False
        self.apply_region()
        GLib.timeout_add(120, self.park_strip)

    def park_strip(self):
        if self.mode == "tray" and self.win.get_mapped():
            self.strip.set_visible(False)
        return False


def event_ms(gesture):
    # the touch event's time in ms (the compositor's input clock), for finger velocity
    try:
        ev = gesture.get_last_event(gesture.get_current_sequence())
        if ev is not None:
            return float(ev.get_time())
    except Exception:
        pass
    return time.monotonic() * 1000


class Velocity:
    """Finger velocity over the last ~80 ms of samples, in px per ms."""

    def __init__(self):
        self.s = []

    def add(self, t, v):
        self.s.append((t, v))
        while len(self.s) > 2 and t - self.s[0][0] > 80:
            self.s.pop(0)

    def get(self):
        if len(self.s) < 2:
            return 0.0
        (t0, v0), (t1, v1) = self.s[0], self.s[-1]
        return (v1 - v0) / max(8.0, t1 - t0)


class HintArea(Gtk.Widget):
    """The back arrow's widget: snapshots only a small cairo node around the circle, not the
    whole full-height surface, so each 120 Hz frame rasterizes about 60 x 60 px."""

    def __init__(self, hint):
        super().__init__()
        self.hint = hint
        self.set_hexpand(True)
        self.set_vexpand(True)
        # a widget with no natural size gives the layer surface a width of 0, and it never shows
        self.set_size_request(HINT_WIDTH, 1)

    def do_snapshot(self, snap):
        self.hint.snapshot(self, snap)


class BackHint:
    """The back arrow (Android 13+ predictive back style): a no-input layer surface at one screen
    edge. Mapped at touch-down so it is on screen by the first move; then the circle tracks the
    finger 1:1 (0.62 of the travel), rubber-bands past BACK_DIST, and the chevron forms as the
    swipe nears the threshold. Arming turns it light with a small pop (and the edge's haptic).
    Release: cancel springs it back out with the finger's velocity, commit pushes it on and fades.
    All motion runs on the frame clock (tick callback), only while something moves."""

    R = 20
    K_BACK, C_BACK = 520.0, 46.0      # cancel spring (about critical: c = 2 sqrt(k))
    K_POP, C_POP = 900.0, 26.0        # arm pop, underdamped

    def __init__(self, app, side):
        self.side = side
        self.offset = 0.0         # how far the circle's outer edge has come in, logical px
        self.y = 0.0
        self.armed = False
        self.p = 0.0              # progress toward the threshold, 0..1 (chevron shape)
        self.pop = 0.0            # extra scale of the arm pop
        self.pop_v = 0.0
        self.alpha = 1.0
        self.mode = None          # None, "track", "cancel" or "commit"
        self.vel = 0.0            # px per s while springing back
        self.tick_id = 0
        self.last_t = 0
        win = Gtk.Window(application=app, title="phone-backhint-" + side)
        win.add_css_class("hint")
        LayerShell.init_for_window(win)
        LayerShell.set_layer(win, LayerShell.Layer.OVERLAY)
        LayerShell.set_namespace(win, "phone-backhint")
        edge = LayerShell.Edge.LEFT if side == "left" else LayerShell.Edge.RIGHT
        for e in (edge, LayerShell.Edge.TOP, LayerShell.Edge.BOTTOM):
            LayerShell.set_anchor(win, e, True)
        LayerShell.set_exclusive_zone(win, 0)        # same area as the edge strips, so y matches
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        win.set_default_size(HINT_WIDTH, -1)
        area = HintArea(self)
        win.set_child(area)
        win.connect("map", self.on_map)
        self.win, self.area = win, area

    def on_map(self, win):
        # Never take a touch: an empty input region.
        surface = win.get_surface()
        if surface is not None and cairo is not None:
            try:
                surface.set_input_region(cairo.Region())
            except Exception as e:
                log("hint input region:", e)

    @staticmethod
    def stretch(inward):
        # 1:1 share of the finger up to the threshold, then a rubber band that tops out 24 px later
        a = BACK_DIST * 0.62
        if inward <= BACK_DIST:
            return max(0.0, inward * 0.62)
        return a + 24.0 * (1.0 - math.exp(-(inward - BACK_DIST) / 70.0))

    def snapshot(self, widget, snap):
        if self.offset <= 0.5 or self.alpha <= 0.01 or cairo is None:
            return
        # The pill (the same shape and numbers as ui/backhint.js): comes in from the edge, grows wider and taller
        # with progress, stretches past the threshold. offset is its outer edge's distance from the screen edge.
        w, h = widget.get_width(), widget.get_height()
        ext = max(0.0, self.offset - BACK_DIST * 0.62)
        pw = (22.0 + 18.0 * self.p + ext * 0.5) * (1.0 + self.pop)
        ph = (44.0 + 14.0 * self.p) * (1.0 + self.pop)
        left = self.side == "left"
        cy = min(max(self.y, ph / 2 + 4), h - ph / 2 - 4)
        x1 = self.offset if left else w - self.offset      # the pill's inner side
        x0 = x1 - pw if left else x1 + pw                  # its outer side, towards the edge
        cx = (x0 + x1) / 2
        rect = Graphene.Rect().init(min(x0, x1) - 3, cy - ph / 2 - 3, pw + 6, ph + 6)
        if self.alpha < 0.99:
            snap.push_opacity(self.alpha)
        cr = snap.append_cairo(rect)
        sign = 1 if left else -1                      # the arrow points to the edge it came from
        if self.armed:
            cr.set_source_rgba(0.93, 0.93, 0.92, 0.97)
        else:
            cr.set_source_rgba(0.11, 0.11, 0.12, 0.92)
        r = pw / 2
        top, bot = cy - ph / 2, cy + ph / 2
        cr.new_sub_path()                              # a capsule: two arcs and the straight sides
        cr.arc(cx, top + r, r, math.pi, 0)
        cr.arc(cx, bot - r, r, 0, math.pi)
        cr.close_path()
        cr.fill()
        cr.set_line_width(2.2)
        cr.set_line_cap(cairo.LINE_CAP_ROUND)
        cr.set_line_join(cairo.LINE_JOIN_ROUND)
        if self.armed:
            cr.set_source_rgba(0.1, 0.1, 0.11, 1)
        else:
            cr.set_source_rgba(0.93, 0.93, 0.92, 0.55 + 0.45 * self.p)
        # the chevron forms from a short line: its arms open with progress
        half = 4.0 + 2.5 * self.p
        arm = 1.5 + 4.0 * self.p
        tip = cx - sign * half
        cr.move_to(cx + sign * half, cy)
        cr.line_to(tip, cy)
        cr.move_to(tip + sign * arm, cy - arm)
        cr.line_to(tip, cy)
        cr.line_to(tip + sign * arm, cy + arm)
        cr.stroke()
        if self.alpha < 0.99:
            snap.pop()

    # -- driven by BackEdge --

    def prepare(self, y):
        # touch-down on the edge: map now (empty), so the first move already draws
        if cairo is None:
            return
        self.stop()
        self.mode = "track"
        self.offset, self.y, self.armed, self.p, self.alpha = 0.0, y, False, 0.0, 1.0
        self.pop = self.pop_v = 0.0
        if not self.win.get_visible():
            self.win.present()
        self.area.queue_draw()

    def track(self, inward, y, armed):
        if cairo is None:
            return
        if self.mode != "track":
            self.prepare(y)
        self.offset = self.stretch(inward)
        self.y = y
        self.p = min(1.0, max(0.0, inward / BACK_DIST))
        if armed and not self.armed:
            self.pop_v = 9.0                  # a small kick: the circle swells ~8% and settles
            self.start()
        self.armed = armed
        self.area.queue_draw()

    def release(self, commit, inward_v=0.0):
        # inward_v: finger velocity at the lift, px per ms (positive = inward)
        if not self.win.get_visible():
            return
        if self.offset <= 0.5 or REDUCE_MOTION:      # reduce motion: no spring back, no fade
            self.hide()
            return
        self.mode = "commit" if commit else "cancel"
        self.vel = min(0.0, inward_v * 0.62 * 1000.0) if not commit else 0.0
        self.start()

    def hide(self):
        self.stop()
        self.mode = None
        self.offset = 0.0
        self.win.set_visible(False)

    # -- frame clock --

    def start(self):
        if not self.tick_id:
            self.last_t = 0
            self.tick_id = self.area.add_tick_callback(self.tick)

    def stop(self):
        if self.tick_id:
            self.area.remove_tick_callback(self.tick_id)
            self.tick_id = 0

    def tick(self, _widget, clock):
        t = clock.get_frame_time()
        dt = min(0.034, (t - self.last_t) / 1e6) if self.last_t else 1 / 120.0
        self.last_t = t
        busy = False
        # arm pop
        if abs(self.pop) > 0.002 or abs(self.pop_v) > 0.02:
            a = -self.K_POP * self.pop - self.C_POP * self.pop_v
            self.pop_v += a * dt
            self.pop += self.pop_v * dt
            busy = True
        else:
            self.pop = self.pop_v = 0.0
        if self.mode == "cancel":
            a = -self.K_BACK * self.offset - self.C_BACK * self.vel
            self.vel += a * dt
            self.offset += self.vel * dt
            self.p = max(0.0, self.p - dt * 6)
            if self.offset < 0.8:
                self.hide()
                return GLib.SOURCE_REMOVE
            busy = True
        elif self.mode == "commit":
            self.offset += (self.stretch(BACK_DIST * 1.6) + 10 - self.offset) * min(1.0, dt * 14)
            self.alpha -= dt / 0.16
            if self.alpha <= 0.01:
                self.hide()
                return GLib.SOURCE_REMOVE
            busy = True
        self.area.queue_draw()
        if not busy:
            self.tick_id = 0
            return GLib.SOURCE_REMOVE
        return GLib.SOURCE_CONTINUE


class BackEdge:
    """A thin transparent strip on one screen edge. Swipe inward: the arrow follows from the first
    pixel, past BACK_DIST it arms (tick), lifting the finger then sends Back. A quick inward flick
    commits too (over FLICK_BACK_PX at FLICK_BACK_V or more), like Android."""

    def __init__(self, app, side):
        self.side = side
        win = Gtk.ApplicationWindow(application=app, title="phone-edge-" + side)
        win.add_css_class("edge")
        LayerShell.init_for_window(win)
        # TOP, under the on-screen keyboard; while a fullscreen window has focus the shell moves
        # the edges and the pill to OVERLAY (set_over_fullscreen), since Hyprland draws
        # fullscreen windows (games, video) over the TOP layer.
        LayerShell.set_layer(win, LayerShell.Layer.TOP)
        LayerShell.set_namespace(win, "phone-edge")
        edge = LayerShell.Edge.LEFT if side == "left" else LayerShell.Edge.RIGHT
        # Exclusive zone 0 keeps the strip inside the status bar's and the pill bar's zones, so it
        # overlaps neither the top strip nor the bottom gesture bar.
        for e in (edge, LayerShell.Edge.TOP, LayerShell.Edge.BOTTOM):
            LayerShell.set_anchor(win, e, True)
        LayerShell.set_exclusive_zone(win, 0)
        win.set_default_size(EDGE_WIDTH, -1)
        area = Gtk.Box()
        win.set_child(area)
        drag = Gtk.GestureDrag()
        drag.connect("drag-begin", self.on_begin)
        drag.connect("drag-update", self.on_update)
        drag.connect("drag-end", self.on_end)
        drag.connect("cancel", self.on_cancel)
        area.add_controller(drag)
        self.win = win
        self.hint = BackHint(app, side) if cairo is not None else None
        self.y0 = 0.0
        self.armed = False
        self.reveal_only = False
        self.inward = 0.0
        self.dy = 0.0
        self.vel = Velocity()
        self.pv, self.pv_on = None, False     # predictive back to home on the motion layer (on_begin)
        win.present()

    def inward_of(self, dx):
        return dx if self.side == "left" else -dx

    def on_cancel(self, *_):
        # the compositor took the touch away: no Back. GTK sends no drag-end after a cancel (#145), so the end runs
        # here as "back into the app": the predictive back's card grows back and is dropped (it kept pv, so set_native
        # left this edge mapped on home, taking touches). A drag-end that does follow finds nothing left to do.
        self.cancelled = True
        if getattr(self, "to_corner", False):
            self.to_corner = False
            self.corner_c.on_cancel()
        if self.hint:
            self.hint.release(False)
        if getattr(self, "pv_on", False):
            self.pv_on, ctl, self.pv = False, self.pv, None
            ctl.track_end("app")
            self.unmap_if_home()
        elif self.pv is not None:
            self.pv = None
            self.unmap_if_home()

    def arm_state(self, t, inward, dy, v):
        """Armed now? Tracks the deepest point for retreat-to-cancel (backTracker in ui/backhint.js)."""
        if self.t0 is None:
            self.t0 = t
        if self.out:
            self.trough = min(self.trough, inward)
            if inward - self.trough > BACK_REARM:
                self.out, self.peak = False, inward
        else:
            self.peak = max(self.peak, inward)
            if self.peak > BACK_ARM and self.peak - inward > BACK_RETREAT:
                self.out, self.trough = True, inward
        f = min(1.0, max(0.0, v))
        wait = BACK_ARM_MS_SLOW - (BACK_ARM_MS_SLOW - BACK_ARM_MS_FAST) * f
        return (not self.out and inward > BACK_ARM and t - self.t0 >= wait and abs(dy) < inward * 1.5)

    def unmap_if_home(self):
        # set_native leaves an edge mapped while its predictive back runs (home comes in under the finger, and an
        # unmapped surface loses the touch); at the lift, home in front means no edges
        shell = Gtk.Application.get_default()
        if shell is not None and not getattr(shell, "native", False):
            self.win.set_visible(False)
            if self.hint:
                self.hint.hide()

    def corner_below(self, shell, y):
        # The corner zone under this edge's foot (#1413): the touch landed in the bottom CORNER_EDGE_BAND px of the
        # strip and that zone is mapped and allowed (corner swipe on, no keyboard, no hidden-bars full screen app).
        if shell is None or y < self.win.get_height() - CORNER_EDGE_BAND:
            return None
        for c in getattr(shell, "corners", []):
            if c.side == self.side and c.win.get_visible() and shell.corners_allowed():
                return c
        return None

    def hand_to_corner(self, g, dx, dy):
        # Up and in from the edge's foot: the rest of this swipe is the corner zone's (on_begin as if it started
        # there, so its angle and travel count from this touch-down). No Back: the arrow fades, no predictive back.
        log("back edge (%s): up and in above the corner, corner swipe" % self.side)
        self.to_corner, self.armed = True, False
        if self.hint:
            self.hint.release(False)
        if self.pv is not None:
            self.pv = None
            self.unmap_if_home()
        c = self.corner_c
        c.on_begin(g, 0, 0)
        c.from_edge = True
        c.on_update(g, dx, dy)

    def on_begin(self, g, _x, y):
        self.y0, self.armed, self.inward, self.dy = y, False, 0.0, 0.0
        self.cancelled = False
        self.t0, self.peak, self.trough, self.out = None, 0.0, 0.0, False
        shell = Gtk.Application.get_default()
        # Full screen app or game with the bars hidden: this swipe only shows them (no Back).
        self.reveal_only = bool(shell is not None and getattr(shell, "concealed", lambda: False)())
        if self.reveal_only:
            return
        self.vel = Velocity()
        self.vel.add(event_ms(g), 0.0)
        # The foot of the edge, just above a live corner zone (#1413): undecided until CORNER_DECIDE px (on_update)
        self.corner_c, self.to_corner = self.corner_below(shell, y), False
        if self.hint:
            self.hint.prepare(y)
        # Predictive back to home (Android 14+) for a web app whose page has nothing behind it (bar.py's backRoot):
        # its picture is taken now (as the pill does) and the motion layer shrinks it with the finger, home behind.
        # Anything else (native apps, a web app with pages behind, no report): the arrow alone, then Alt+Left/Escape.
        self.pv, self.pv_on = None, False
        ctl = getattr(shell, "motion_ctl", None)
        addr = str(getattr(shell, "active_addr", "") or "").replace("0x", "")
        if (ctl is not None and addr and getattr(shell, "web_root", {}).get(addr) is True
                and not getattr(shell, "osk_visible", False) and getattr(shell, "native", False)):
            ctl.capture_start()
            self.pv = ctl

    def on_update(self, g, dx, dy):
        inward = self.inward_of(dx)
        if self.reveal_only:
            if inward > REVEAL_PX and abs(dy) < inward * 1.5:
                self.reveal_only = None          # done: the rest of this swipe does nothing
                Gtk.Application.get_default().reveal()
            return
        if self.reveal_only is None:
            return
        if getattr(self, "to_corner", False):
            self.corner_c.on_update(g, dx, dy)
            return
        if getattr(self, "corner_c", None) is not None:
            if math.hypot(inward, -dy) > CORNER_DECIDE:
                if CORNER_EDGE_DEG <= CornerZone.angle(inward, -dy) <= CORNER_UP_DEG:
                    self.hand_to_corner(g, dx, dy)
                    return
                self.corner_c = None         # flat enough: Back, as anywhere on the edge
        self.inward, self.dy = inward, dy
        t = event_ms(g)
        self.vel.add(t, inward)
        armed = self.arm_state(t, inward, dy, self.vel.get())
        if armed and not self.armed:
            haptic(BACK_HAPTIC)              # the moment it arms, like Android
        self.armed = armed
        if self.hint:
            self.hint.track(max(0.0, inward), self.y0 + dy, armed)
        if self.pv is not None and getattr(self, "corner_c", None) is None:
            if not self.pv_on and inward > 2:
                self.pv_on = self.pv.track_start()       # the layer takes the card (now, or when its picture is read)
                if not self.pv_on:
                    self.pv = None
                    self.unmap_if_home()
            if self.pv_on:
                self.pv.back_move(1 if self.side == "left" else -1, inward, dy)

    def on_end(self, g, dx, dy):
        if getattr(self, "reveal_only", False) is not False:
            self.reveal_only = False
            return
        if getattr(self, "to_corner", False):
            self.to_corner = False
            self.corner_c.on_end(g, dx, dy)
            return
        inward = self.inward_of(dx)
        v = self.vel.get()
        straight = abs(dy) < max(inward, 1.0) * 1.5
        fire = straight and not getattr(self, "cancelled", False) and not getattr(self, "out", False) and \
            (getattr(self, "armed", False) or (inward > FLICK_BACK_PX and v > FLICK_BACK_V))
        if fire and not getattr(self, "armed", False):
            haptic(BACK_HAPTIC)              # a flick never armed: give the commit its haptic now
        if self.hint:
            self.hint.release(fire, v)
        if getattr(self, "pv_on", False):
            # the card on the layer: armed, it shrinks into its icon with home in front (what Back does at a web
            # app's first page, cs.js); else it grows back into the app
            self.pv_on, ctl, self.pv = False, self.pv, None
            ctl.track_end("home" if fire else "app")
            self.unmap_if_home()
            return
        if self.pv is not None:
            self.pv = None
            self.unmap_if_home()
        if fire:
            shell = Gtk.Application.get_default()
            if shell is not None and getattr(shell, "osk_visible", False):
                shell.hide_osk()         # Android: Back closes the keyboard before it reaches the app
            else:
                go_back_async(getattr(shell, "active_class", None))


class CornerHint:
    """The corner swipe's cue (#179): a soft glow that grows out of the bottom corner after the finger, with a ring at
    the finger that fills in as the swipe nears CORNER_ARM. A no-input OVERLAY surface, mapped only during a swipe."""

    def __init__(self, app, side):
        self.side = side
        self.d = 0.0            # diagonal travel, logical px
        self.fx = self.fy = 0.0 # the finger, from the corner (inward, up)
        self.armed = False
        self.alpha = 0.0
        self.fade_id = 0
        win = Gtk.Window(application=app, title="phone-cornerhint-" + side)
        win.add_css_class("hint")
        LayerShell.init_for_window(win)
        LayerShell.set_layer(win, LayerShell.Layer.OVERLAY)
        LayerShell.set_namespace(win, "phone-cornerhint")
        for e in (LayerShell.Edge.BOTTOM, LayerShell.Edge.LEFT if side == "left" else LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(win, e, True)
        LayerShell.set_exclusive_zone(win, -1)       # from the screen's own corner, not above the pill bar's zone
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        win.set_default_size(CORNER_HINT, CORNER_HINT)
        area = Gtk.DrawingArea()
        area.set_content_width(CORNER_HINT)
        area.set_content_height(CORNER_HINT)
        area.set_draw_func(self.draw)
        win.set_child(area)
        win.connect("map", self.on_map)
        self.win, self.area = win, area

    @staticmethod
    def on_map(win):
        surface = win.get_surface()      # never take a touch: an empty input region
        if surface is not None:
            try:
                surface.set_input_region(cairo.Region())
            except Exception as e:
                log("corner hint input region:", e)

    def track(self, inward, up, armed):
        if self.fade_id:
            GLib.source_remove(self.fade_id)
            self.fade_id = 0
        self.fx, self.fy = max(0.0, inward), max(0.0, up)
        self.d = math.hypot(self.fx, self.fy)
        self.armed = armed
        self.alpha = min(1.0, self.d / 40.0)
        if not self.win.get_visible():
            self.win.set_visible(True)
        self.area.queue_draw()

    def release(self, fired):
        # commit: a quick bloom then gone; cancel: it fades back into the corner (about 150 ms, on a 16 ms timer)
        if fired:
            self.armed = True
            self.d = max(self.d, CORNER_ARM * 1.3)
        step = 0.2 if fired else 0.12

        def fade():
            self.alpha -= step
            if not fired:
                self.d *= 0.8
            if self.alpha <= 0.02:
                self.fade_id = 0
                self.hide()
                return False
            self.area.queue_draw()
            return True
        if self.fade_id:
            GLib.source_remove(self.fade_id)
        self.fade_id = GLib.timeout_add(16, fade)

    def hide(self):
        self.alpha, self.d = 0.0, 0.0
        if self.win.get_visible():
            self.win.set_visible(False)

    def draw(self, _area, cr, w, h):
        if self.alpha <= 0.01 or cr is None:
            return
        left = self.side == "left"
        cx, cy = (0.0 if left else float(w)), float(h)          # the screen's corner
        p = min(1.0, self.d / CORNER_ARM)
        r = 30.0 + self.d * 0.9
        g = cairo.RadialGradient(cx, cy, 0, cx, cy, r)
        a = self.alpha * (0.55 if self.armed else 0.25 + 0.2 * p)
        g.add_color_stop_rgba(0, 0.62, 0.72, 1.0, a)
        g.add_color_stop_rgba(0.6, 0.55, 0.45, 1.0, a * 0.45)
        g.add_color_stop_rgba(1, 0.55, 0.45, 1.0, 0)
        cr.set_source(g)
        cr.arc(cx, cy, r, 0, 2 * math.pi)
        cr.fill()
        # the ring under the finger: an arc that closes as the swipe nears the threshold, filled once armed
        fx = cx + self.fx if left else cx - self.fx
        fy = cy - self.fy
        fx, fy = min(max(fx, 16.0), w - 16.0), min(max(fy, 16.0), h - 16.0)
        cr.set_line_width(2.4)
        cr.set_source_rgba(0.93, 0.93, 0.95, self.alpha * 0.9)
        if self.armed:
            cr.arc(fx, fy, 11, 0, 2 * math.pi)
            cr.fill()
        else:
            cr.arc(fx, fy, 11, -math.pi / 2, -math.pi / 2 + 2 * math.pi * p)
            cr.stroke()


class CornerZone:
    """Swipe up and in from a bottom corner to open the assistant (#179, like Android's corner swipe). An input surface
    over each end of the pill bar, CORNER_FRAC of the width (zone_w), mapped only while the setting is on and an app or
    home is in front (never over the lock screen, AOD, the keyboard or a full screen game: Shell.corners_sync). Read
    after CORNER_DECIDE px: diagonal (CORNER_MIN_DEG to CORNER_MAX_DEG) tracks the cue and opens the assistant at the
    lift once armed; up (to CORNER_UP_DEG) waits, turns diagonal if the thumb curves in, and is a plain flick home at
    the lift otherwise; flat sideways switches apps at the lift like the pill. A corner start never opens the switcher."""

    def __init__(self, app, side):
        self.app, self.side = app, side
        win = Gtk.ApplicationWindow(application=app, title="phone-corner-" + side)
        win.add_css_class("edge")
        LayerShell.init_for_window(win)
        LayerShell.set_layer(win, LayerShell.Layer.TOP)
        LayerShell.set_namespace(win, "phone-corner")
        for e in (LayerShell.Edge.BOTTOM, LayerShell.Edge.LEFT if side == "left" else LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(win, e, True)
        LayerShell.set_exclusive_zone(win, -1)        # over the pill bar's own zone, not stacked above it
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        self.w = self.zone_w()
        win.set_default_size(self.w, NAV_HEIGHT)
        area = Gtk.Box()
        area.set_size_request(self.w, NAV_HEIGHT)
        win.set_child(area)
        drag = Gtk.GestureDrag()
        drag.connect("drag-begin", self.on_begin)
        drag.connect("drag-update", self.on_update)
        drag.connect("drag-end", self.on_end)
        drag.connect("cancel", self.on_cancel)
        area.add_controller(drag)
        self.win, self.area = win, area
        self.hint = CornerHint(app, side) if cairo is not None else None
        self.mode = None        # None (undecided), "corner", "up", "side" or "none"
        self.armed = False
        self.vel = Velocity()

    @staticmethod
    def zone_w():
        # CORNER_FRAC of the screen width now (logical px; the display size and a turned screen change it)
        try:
            mon = Gdk.Display.get_default().get_monitors().get_item(0)
            sw = mon.get_geometry().width if mon else 0
        except Exception:
            sw = 0
        if sw <= 0:
            return CORNER_W_MIN
        return int(max(CORNER_W_MIN, min(CORNER_W_MAX, sw * CORNER_FRAC)))

    def fit(self):
        # Called before the zone maps (Shell.corners_sync): follow a new display size.
        w = self.zone_w()
        if w != self.w:
            self.w = w
            self.win.set_default_size(w, NAV_HEIGHT)
            self.area.set_size_request(w, NAV_HEIGHT)

    def inward_of(self, dx):
        return dx if self.side == "left" else -dx

    @staticmethod
    def angle(inward, up):
        # degrees from the bottom edge: 0 flat inward, 90 straight up, 180 flat outward; -1 going down
        return math.degrees(math.atan2(up, inward)) if up > 0 else -1

    def on_begin(self, g, _x, _y):
        self.mode, self.armed = None, False
        self.from_edge = False  # handed over by a back edge's foot (BackEdge.hand_to_corner): no flick home
        self.vel = Velocity()
        self.vel.add(event_ms(g), 0.0)
        # the state moved under a mapped zone (a lock event in flight), or the screen is off or in AOD
        if not self.app.corners_allowed() or self.app.screen_dark():
            self.mode = "none"
        else:
            self.app.corner_qs_begin(event_ms(g))      # a swipe along the bar from here slides the apps (Shell)

    def on_update(self, g, dx, dy):
        inward, up = self.inward_of(dx), -dy
        d = math.hypot(inward, up)
        if self.mode is None and d > CORNER_DECIDE:
            ang = self.angle(inward, up)
            self.mode = ("corner" if CORNER_MIN_DEG <= ang <= CORNER_MAX_DEG
                         else "up" if CORNER_MAX_DEG < ang <= CORNER_UP_DEG
                         else "side" if abs(dx) > abs(dy) else "none")
            log("corner zone (%s): %s at %.0f deg" % (self.side, self.mode, ang))
        if self.mode == "side":
            self.app.corner_qs_move(dx, event_ms(g))
            return
        if self.mode == "up" and d > CORNER_DECIDE * 2 and self.diagonal(inward, up) and \
                self.angle(inward, up) <= CORNER_MAX_DEG:
            self.mode = "corner"        # a thumb that went up first and then curved in
            log("corner zone (%s): up turned diagonal" % self.side)
        if self.mode != "corner":
            return
        self.vel.add(event_ms(g), d)
        armed = d > CORNER_ARM and self.diagonal(inward, up)
        if armed and not self.armed:
            haptic("tick")
        self.armed = armed
        if self.hint:
            self.hint.track(inward, up, armed)

    @staticmethod
    def diagonal(inward, up):
        # a little looser than the decision, so a swipe that curves on the way does not drop out
        if inward <= 0 or up <= 0:
            return False
        ang = math.degrees(math.atan2(up, inward))
        return CORNER_MIN_DEG - 8 <= ang <= CORNER_MAX_DEG + 8

    def on_cancel(self, *_):
        self.mode = "none"
        self.app.corner_qs_cancel()
        if self.hint:
            self.hint.release(False)

    def on_end(self, g, dx, dy):
        mode, self.mode = self.mode, None
        inward, up = self.inward_of(dx), -dy
        d = math.hypot(inward, up)
        if self.app.corner_qs_end(dx, event_ms(g)):
            return                      # the slide had the swipe and settled it (Shell.qs_end)
        if mode == "corner":
            fire = self.diagonal(inward, up) and (d > CORNER_ARM or (d > CORNER_FLICK and self.vel.get() > CORNER_FLICK_V))
            if self.hint:
                self.hint.release(fire)
            if fire:
                if not self.armed:
                    haptic("tick")
                log("corner swipe (%s): assistant" % self.side)
                post_api_bg("/api/assistant/start", {"trigger": "corner"}, timeout=3)
            else:
                log("corner swipe (%s): let go short (%.0f px, %.0f deg)" % (self.side, d, self.angle(inward, up)))
            return
        if getattr(self, "from_edge", False):
            # a steep swipe from above the bar on the edge did nothing before #1413; it still goes nowhere
            log("corner swipe (%s): from the edge, not diagonal (%s), nothing" % (self.side, mode))
            return
        if mode == "up" and up > FLICK_PX and up > abs(dx):
            log("corner swipe (%s): straight up, home" % self.side)
            self.app.corner_home()
        elif mode == "side" and abs(dx) > 40 and abs(dx) > abs(dy):
            # along the bar from a corner with no slide (no motion layer, home in front): the plain switch
            if switch_app(1 if dx > 0 else -1):
                haptic("tick")
                if getattr(self.app, "pip", None) is not None:
                    self.app.pip_leave()


def _post_api(path, body=None, origin=False, timeout=5):
    # A POST to phone-server from a worker thread (the status bar's call pill, post_api_bg). origin: the shell's own
    # origin header, as the curl calls sent for the window routes.
    import urllib.request
    try:
        req = urllib.request.Request("http://127.0.0.1:7777" + path, data=json.dumps({} if body is None else body).encode(), method="POST")
        req.add_header("Content-Type", "application/json")
        if origin:
            req.add_header("Origin", "http://127.0.0.1:7777")
        try:
            with open(API_TOKEN_FILE) as f:
                req.add_header("X-Phone-Token", f.read().strip())     # docs/API.md "Token"
        except OSError:
            pass
        urllib.request.urlopen(req, timeout=timeout).read()
    except Exception as e:
        log("post %s: %s" % (path, e))


def post_api_bg(path, body=None, origin=False, timeout=3):
    # From a gesture (#145): a thread, not a curl forked from the UI thread in the middle of a swipe
    threading.Thread(target=_post_api, args=(path, body, origin, timeout), daemon=True).start()


PIP_TITLES = ("Picture in picture", "Picture-in-Picture")
PIP_MARGIN = 12
PIP_DRAG_PX = 10
PIP_CLOSE_PX = 44          # the close X's touch target, in the floating window's top left corner (#35)
PIP_ARM_S = 10             # a pill touch-down in a web app arms an auto-enter for this long (Chromium's own gesture
                           # window is about 5 s; this only bounds a stale arm)
PIP_SNAP_MS = 300          # the corner snap is Hyprland's windowsMove animation (MOVE_ANIM: speed 2.4, about 240 ms)
PIP_OWNER_S = 2.0          # a PiP that goes within this long of the owner's tap, X, throw or return went for the owner
PIP_REENTER_S = 15         # a video its page dropped from PiP (#63) is floated again until this long after the loss
PIP_REENTER_AT = (0.4, 1.5, 3.5, 7, 12)   # tries, s after the loss or the unlock: the next video needs a moment to play
PIP_LOST = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-pip-lost")   # bar.py holds minimizing on it
PIP_RESTORE_WAIT_MS = 1500  # a tap restores through the page (exitPictureInPicture); still floating after this: the grip
                            # comes back (a browser's window is never closed for the owner: that pauses the video)


def pip_snap_target(nx, ny, w, h, vx, vy, corners):
    """The corner a released PiP window goes to: the one its centre is heading for, 80 ms of the finger's speed (px/ms)
    ahead. corners: (sw, sh, left_x, right_x, top_y, bot_y) from PipGrip.corners_for. (x, y)."""
    sw, sh, left_x, right_x, top_y, bot_y = corners
    cx = nx + w * 0.5 + vx * 80.0
    cy = ny + h * 0.5 + vy * 80.0
    return (left_x if cx < sw * 0.5 else right_x), (top_y if cy < sh * 0.5 else bot_y)


def pip_off_edge(nx, w, sw, dx, vx):
    """True when a released PiP window was thrown off the left or right edge (closes it): over a third of it past the
    edge, or flung sideways (over 0.65 px/ms, 40 px of travel) toward the nearer edge."""
    return (nx < -w * 0.35 or nx + w > sw + w * 0.35 or
            (abs(vx) > 0.65 and abs(dx) > 40 and ((vx < 0 and nx < sw * 0.35) or (vx > 0 and nx + w > sw * 0.65))))


def pip_in_close(x, y):
    """A tap at (x, y) in the floating window's own px: on its close X (the top left corner)."""
    return 0 <= x < PIP_CLOSE_PX and 0 <= y < PIP_CLOSE_PX


def pip_owner_class(pip, clients):
    """The class of the app a PiP window belongs to. Chromium's "Picture in picture" window has no app id (class ""),
    so it is the class of another window of the same process (the web app or browser it came from)."""
    cls = pip.get("class") or ""
    if cls:
        return cls
    pid, addr = pip.get("pid"), pip.get("address")
    return next((c.get("class") for c in clients
                 if c.get("pid") == pid and c.get("address") != addr and c.get("class")), "")


def pip_back_to_source(prev, now, src):
    """Coming back to the app whose video floats (Android): the focus moved to src from somewhere else. A focus already
    on src (a PiP started from the page's own button, the app still in front) is not a return. Addresses without 0x."""
    return bool(src) and now == src and prev != src


def pip_lost_by_page(src, cls, owner_t, now):
    """A floating web video went away and the owner did not send it away (no tap, X, throw or return in the last
    PIP_OWNER_S): the page dropped it. YouTube's autoplay loading the next video closes Chromium's PiP while the sound
    goes on (#63). Only a browser's PiP with a known source counts."""
    return bool(src) and (cls.startswith("chrome") or cls.startswith("chromium")) and now - owner_t > PIP_OWNER_S


def pip_may_reenter(lost, now, active, floating, locked):
    """Float a video the page dropped again (#63): only with the phone unlocked, nothing floating, its app not in front
    (there the video is where it belongs), and at most PIP_REENTER_S after it was lost (or after the unlock that ended
    the lock it was lost in). lost: (src, t), addresses without 0x."""
    return bool(lost) and not locked and not floating and active != lost[0] and now - lost[1] <= PIP_REENTER_S


class PipGrip:
    """Transparent layer-shell grip over a floating Picture-in-Picture window (#247, #35).
    Mapped only while a PiP toplevel exists and the phone is unlocked (0 idle cost).
    Gestures:
      - Drag: the PiP window follows the finger (windowsMove animation off while it does).
      - Release: Hyprland's own windowsMove animation carries it to the corner it is heading for (one dispatch: the
        compositor animates at the panel rate; before #35 it was 6 hyprctl moves 16 ms apart).
      - Swipe off left/right edge, or a tap on the close X (top left): closes the PiP window.
      - Tap anywhere else: the video goes back into its page still playing (exitPictureInPicture through the browser
        extension; a compositor close makes Chromium pause it, and a hardware H.264 pause could wedge the display,
        KNOWN-ISSUES.md), and its app comes to the front. Closed by the compositor only if it still floats after
        PIP_RESTORE_WAIT_MS (another browser, or the extension not reached).
      - Coming back to the source app another way (the switcher, the quick switch) also restores it (Android)."""

    def __init__(self, app):
        self.app = app
        win = Gtk.ApplicationWindow(application=app, title="phone-pip-grip")
        win.add_css_class("edge")
        LayerShell.init_for_window(win)
        LayerShell.set_layer(win, LayerShell.Layer.TOP)
        LayerShell.set_namespace(win, "phone-pip-grip")
        LayerShell.set_anchor(win, LayerShell.Edge.TOP, True)
        LayerShell.set_anchor(win, LayerShell.Edge.LEFT, True)
        LayerShell.set_exclusive_zone(win, -1)
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        ov = Gtk.Overlay()
        area = Gtk.Box()
        ov.set_child(area)
        # the close X: drawn only, the tap is decided in on_end (pip_in_close); shown at rest, hidden while moving
        x = Gtk.Label(label="✕")
        x.add_css_class("pip-close")
        x.set_halign(Gtk.Align.START)
        x.set_valign(Gtk.Align.START)
        x.set_margin_start(8)
        x.set_margin_top(8)
        x.set_can_target(False)
        ov.add_overlay(x)
        win.set_child(ov)
        drag = Gtk.GestureDrag()
        drag.connect("drag-begin", self.on_begin)
        drag.connect("drag-update", self.on_update)
        drag.connect("drag-end", self.on_end)
        drag.connect("cancel", self.on_cancel)
        area.add_controller(drag)
        self.win, self.area, self.close_x = win, area, x
        self.addr = None
        self.pid = None
        self.cls = ""
        self.src = None              # the window whose video floats (no 0x), for the tap and the return (#35)
        self.src_hint = None         # (addr, t): the window the shell asked to float (Shell.pip_leave)
        self.active = None           # the focused window as last seen (no 0x), for pip_back_to_source
        self.owner_t = 0.0           # the owner's last tap, X, throw or return (monotonic), for pip_lost_by_page
        self.lost = None             # (src, t): a video its page dropped from PiP, to float again (#63)
        self.reenter_gen = 0         # bumped to drop the tries already scheduled
        self.reenter_unlock = False  # the next sync after an unlock starts the tries for a video lost behind the lock
        self.x = self.y = 0
        self.w = self.h = 0
        self.x0 = self.y0 = 0
        self.tx = self.ty = 0        # where the touch began, in the window's px (the close X)
        self.moved = False
        self.dragging = False
        self.last_move = 0.0
        self.vel_x = Velocity()
        self.vel_y = Velocity()
        self.sync_id = 0
        self.anim_id = 0
        self.restore_id = 0

    @staticmethod
    def screen_size():
        try:
            mon = Gdk.Display.get_default().get_monitors().get_item(0)
            if mon is not None:
                g = mon.get_geometry()
                if g.width > 0 and g.height > 0:
                    return g.width, g.height
        except Exception:
            pass
        return 400, 893

    @staticmethod
    def find_pip():
        for c in hypr_sock_json("clients") or []:
            if c.get("title") in PIP_TITLES and c.get("floating"):
                return c
        return None

    def corners_for(self, w, h):
        sw, sh = self.screen_size()
        top_y = STATUS_HEIGHT + PIP_MARGIN
        bot_y = max(top_y, sh - NAV_HEIGHT - h - 16)
        left_x = PIP_MARGIN
        right_x = max(PIP_MARGIN, sw - w - PIP_MARGIN)
        return sw, sh, left_x, right_x, top_y, bot_y

    def move_win(self, addr, x, y, anim=None):
        mv = 'hl.dispatch(hl.dsp.window.move({ window = "address:%s", x = %d, y = %d, exact = true }))' % (addr, int(x), int(y))
        hypr_lua(mv if anim is None else "(function() %s %s end)()" % (anim, mv))

    def place_grip(self, x, y, w, h):
        LayerShell.set_margin(self.win, LayerShell.Edge.LEFT, max(0, int(x)))
        LayerShell.set_margin(self.win, LayerShell.Edge.TOP, max(0, int(y)))
        self.win.set_default_size(int(w), int(h))
        self.area.set_size_request(int(w), int(h))
        if not self.win.get_visible():
            self.win.present()

    def hide(self):
        if self.anim_id:
            GLib.source_remove(self.anim_id)
            self.anim_id = 0
        if self.win.get_visible():
            self.win.set_visible(False)

    def on_locked(self, on):
        if on:
            self.hide()
        else:
            if self.lost:
                self.lost = (self.lost[0], time.monotonic())    # the tries run from the unlock (#63)
                self.reenter_unlock = True
            self.sync_soon(120)

    def locked(self):
        return bool(self.app.lock_on_home() or os.path.exists(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-locked")))

    def gone(self):
        """The floating window went away (seen by sync, locked or not)."""
        log("pip: gone %s" % self.addr)
        now = time.monotonic()
        if pip_lost_by_page(self.src, self.cls, self.owner_t, now):
            log("pip: %s dropped by its page (a track change?), floats again when its app is off screen" % self.src)
            self.set_lost((self.src, now))
        self.addr = None
        self.pid = None
        self.src = None

    def set_lost(self, lost):
        """While a lost video waits, bar.py does not minimize its window (dark, #124): minimized behind the lock, the
        YouTube window never drew again after its PiP closed (#60), so it could not float again."""
        self.lost = lost
        self.reenter_gen += 1
        try:
            if lost:
                with open(PIP_LOST, "w") as f:
                    f.write(lost[0] + "\n")
            elif os.path.exists(PIP_LOST):
                os.unlink(PIP_LOST)
        except OSError:
            pass
        if lost and not self.locked():
            self.reenter_tries()

    def reenter_tries(self):
        self.reenter_gen += 1
        for n, s in enumerate(PIP_REENTER_AT):
            GLib.timeout_add(int(s * 1000), self.reenter_try, self.reenter_gen, n == len(PIP_REENTER_AT) - 1)

    def reenter_try(self, gen, last):
        lost = self.lost
        if lost and gen == self.reenter_gen:
            locked = self.locked()
            if pip_may_reenter(lost, time.monotonic(), self.active or "", bool(self.addr or self.find_pip()), locked):
                self.app.pip_reenter(lost[0])
            elif locked:
                return False                    # the unlock starts the tries again (on_locked -> sync)
            elif self.addr or self.active == lost[0]:
                self.set_lost(None)             # floating again, or its app is in front: nothing left to do
                return False
            if last:
                log("pip: %s did not float again (paused, ended, or another app took the sound)" % lost[0])
                self.set_lost(None)
        return False

    def sync_soon(self, ms=80):
        if self.sync_id:
            GLib.source_remove(self.sync_id)
        self.sync_id = GLib.timeout_add(ms, self.sync)

    def sync(self):
        self.sync_id = 0
        if self.anim_id or self.dragging:
            return False
        if self.locked():
            self.hide()
            if self.addr and not self.find_pip():
                self.gone()             # closed behind the lock (#63): noted now, floated again at the unlock
            return False
        c = self.find_pip()
        if not c:
            if self.addr:
                self.gone()
            elif self.lost and self.reenter_unlock:
                self.reenter_unlock = False
                self.reenter_tries()    # the first sync after an unlock: a video lost behind the lock
            self.hide()
            return False
        addr = c.get("address")
        at = c.get("at") or [0, 0]
        sz = c.get("size") or [0, 0]
        x, y, w, h = int(at[0]), int(at[1]), int(sz[0]), int(sz[1])
        if not addr or w < 40 or h < 40:
            self.hide()
            return False
        is_new = addr != self.addr
        self.addr = addr
        self.pid = c.get("pid")
        if is_new or not self.cls:
            # Chromium's PiP window has class "": without its browser's class the tap would not reach the page and
            # the fallback compositor close pauses the video (seen on the phone, #60)
            clients = [] if c.get("class") else (hypr_sock_json("clients") or [])
            self.cls = pip_owner_class(c, clients)
        self.w, self.h = w, h
        if is_new:
            _, _, left_x, right_x, top_y, bot_y = self.corners_for(w, h)
            # Snap newly opened PiP cleanly into the lower-right corner above the nav bar
            if abs(x - right_x) > 4 or abs(y - bot_y) > 4:
                x, y = right_x, bot_y
                self.move_win(addr, x, y)
            # whose video it is: the window the shell asked (auto-enter from the pill), else the one in front when it
            # opened (a page's own button, the browser menu)
            hint = self.src_hint
            self.src_hint = None
            here = str(getattr(self.app, "active_addr", "") or "").replace("0x", "")
            if hint and time.monotonic() - hint[1] < PIP_ARM_S:
                self.src = hint[0]
            elif here and here != addr.replace("0x", ""):
                self.src = here
            log("pip: attached %s %dx%d at (%d,%d) from %s" % (addr, w, h, x, y, self.src or "?"))
            if self.lost:
                self.set_lost(None)
        self.x, self.y = x, y
        self.place_grip(x, y, w, h)
        self.close_x.set_visible(True)
        return False

    def on_active(self, addr):
        """The focused window changed (Shell's activewindowv2): back on the window whose video floats, the video goes
        back into its page (Android). Cheap when nothing floats: one comparison."""
        addr = (addr or "").replace("0x", "")
        prev, self.active = self.active, addr
        if self.lost and addr == self.lost[0]:
            log("pip: back on %s, its dropped video is in its page" % addr)
            self.set_lost(None)
        if self.addr and pip_back_to_source(prev, addr, self.src):
            log("pip: back on %s, the video goes back into its page" % addr)
            self.restore(focus=False)

    def on_begin(self, _g, x, y):
        if self.anim_id:
            GLib.source_remove(self.anim_id)
            self.anim_id = 0
        self.x0, self.y0 = self.x, self.y
        self.tx, self.ty = x, y
        self.moved = False
        self.dragging = True
        self.last_move = 0.0
        self.vel_x, self.vel_y = Velocity(), Velocity()

    def on_update(self, _g, dx, dy):
        if not self.addr:
            return
        if not self.moved and math.hypot(dx, dy) >= PIP_DRAG_PX:
            self.moved = True
            self.close_x.set_visible(False)
            hypr_lua(MOVE_OFF)          # the window on the finger, not easing after it
        if not self.moved:
            return
        t = time.monotonic()
        self.vel_x.add(t * 1000.0, dx)
        self.vel_y.add(t * 1000.0, dy)
        if t - self.last_move >= 0.007:     # about once per frame at 120 Hz: one socket request each
            self.last_move = t
            self.move_win(self.addr, round(self.x0 + dx), round(self.y0 + dy))

    def on_cancel(self, _g, _seq):
        self.dragging = False
        if self.addr and self.moved:
            self.snap_to(self.x0, self.y0)
        self.moved = False

    def snap_to(self, nx, ny, vx=0.0, vy=0.0):
        tx, ty = pip_snap_target(nx, ny, self.w, self.h, vx, vy, self.corners_for(self.w, self.h))
        addr = self.addr
        self.move_win(addr, tx, ty, anim=MOVE_ANIM)     # Hyprland animates it (and the animation is back on)

        def done():
            self.anim_id = 0
            self.x, self.y = tx, ty
            if self.addr == addr:
                self.place_grip(tx, ty, self.w, self.h)
                self.close_x.set_visible(True)
            return False

        self.anim_id = GLib.timeout_add(PIP_SNAP_MS, done)
        haptic("tick")

    def close(self, why):
        log("pip: %s -> closing %s" % (why, self.addr))
        self.owner_t = time.monotonic()
        if self.cls.startswith("chrome") or self.cls.startswith("chromium"):
            # through the page (pip.js close): a compositor close left Chromium's page stuck "Playing in
            # picture-in-picture" with no window (#60); the window goes when the page leaves PiP, sync sees it
            pip_browser({"close": True})
            GLib.timeout_add(PIP_RESTORE_WAIT_MS, lambda: self.sync_soon(0) and False)   # page away: grip back
        else:
            hypr_lua('hl.dispatch(hl.dsp.window.close({ window = "address:%s" }))' % self.addr)
            self.addr = None
            self.src = None
        haptic("click")
        self.hide()

    def source_window(self):
        clients = hypr_sock_json("clients") or []
        if self.src:
            c = next((c for c in clients if (c.get("address") or "").replace("0x", "") == self.src), None)
            if c is not None:
                return c
        addr, pid = self.addr, self.pid
        parent = next((c for c in clients if c.get("pid") == pid and c.get("address") != addr and c.get("title") not in PIP_TITLES), None)
        if parent is None:
            parent = next((c for c in clients if c.get("address") != addr and any(b in (c.get("class") or "").lower() for b in BROWSERS)), None)
        return parent

    def restore(self, focus=True):
        """The video back into its page, still playing; focus: its window to the front too (a tap)."""
        addr = self.addr
        if not addr:
            return
        self.owner_t = time.monotonic()
        parent = self.source_window() if focus else None
        if parent is not None:
            ws_id = (parent.get("workspace") or {}).get("id")
            paddr = parent.get("address")
            parts = []
            if ws_id and int(ws_id) > 0:
                parts.append("hl.dispatch(hl.dsp.focus({ workspace = %d }))" % int(ws_id))
            if paddr:
                parts.append('hl.dispatch(hl.dsp.focus({ window = "address:%s" }))' % paddr)
            hypr_lua("(function() " + " ".join(parts) + " end)()")
            log("pip: tap -> back to %s (ws %s)" % (paddr, ws_id))
        if self.cls.startswith("chrome") or self.cls.startswith("chromium"):
            pip_browser({"on": False})
        if self.restore_id:
            GLib.source_remove(self.restore_id)

        browser = self.cls.startswith("chrome") or self.cls.startswith("chromium")

        def check():
            # still floating: the page did not take it back (a slow or asleep extension worker, a frozen tab)
            self.restore_id = 0
            c = self.find_pip()
            if c is None or c.get("address") != addr:
                return False
            if browser:
                # never closed for the owner: Chromium pauses the video on a compositor close, and pausing a hardware
                # H.264 decode has wedged the display (KNOWN-ISSUES, #175). The grip comes back; tap again or the X.
                log("pip: still floating after a restore, grip back (no automatic close)")
                self.sync_soon(0)
            else:
                log("pip: did not go back into its page, closing")
                hypr_lua('hl.dispatch(hl.dsp.window.close({ window = "address:%s" }))' % addr)
            return False
        self.restore_id = GLib.timeout_add(PIP_RESTORE_WAIT_MS, check)
        if focus:
            haptic("tap")
        self.hide()

    def on_end(self, _g, dx, dy):
        self.dragging = False
        if not self.addr:
            return
        if not self.moved:
            if pip_in_close(self.tx, self.ty):
                self.close("close X")
            else:
                self.restore()
            return
        nx = int(round(self.x0 + dx))
        ny = int(round(self.y0 + dy))
        vx, vy = self.vel_x.get(), self.vel_y.get()
        sw = self.corners_for(self.w, self.h)[0]
        if pip_off_edge(nx, self.w, sw, dx, vx):
            hypr_lua(MOVE_ANIM)
            self.close("swipe off edge")
            return
        self.snap_to(nx, ny, vx, vy)


class StatusBar:
    """Native status bar for apps (time left, battery right). Its exclusive zone reserves the
    top STATUS_HEIGHT px, so tiled app windows start below the clock and the camera cutout.
    Hidden on the home screen, which draws its own. A pull down on it opens the trays."""

    def __init__(self, app, overlay):
        self.overlay = overlay
        self.app = app
        self.burn = None
        win = Gtk.ApplicationWindow(application=app, title="phone-status")
        win.add_css_class("sbar")
        LayerShell.init_for_window(win)
        LayerShell.set_layer(win, LayerShell.Layer.TOP)
        LayerShell.set_namespace(win, "phone-status")
        for e in (LayerShell.Edge.TOP, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(win, e, True)
        LayerShell.set_exclusive_zone(win, -1)    # draws over the zone its keeper holds (zone_keeper)
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        win.set_default_size(-1, STATUS_HEIGHT)
        # margin_bottom lifts the row 3 px above the bar's centre, closer to the top edge (owner, 2026-10-19);
        # the bar's height and the apps' exclusive zone stay STATUS_HEIGHT.
        box = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, margin_bottom=6)
        self.time = Gtk.Label(label="--:--", halign=Gtk.Align.START, hexpand=True, margin_start=44)
        self.time.add_css_class("sbar-time")
        self.pct = Gtk.Label(label="")
        self.pct.add_css_class("sbar-pct")
        self.pct.set_margin_end(6)
        # A call (shell/calls.mjs writes $XDG_RUNTIME_DIR/phone-call while one runs): a green pill with its timer
        # instead of the clock; a tap brings the Phone app's call screen (POST /api/calls/show).
        self.call = None
        self.call_tick = 0
        self.call_btn = Gtk.Button(label="", halign=Gtk.Align.START, valign=Gtk.Align.CENTER)
        self.call_btn.add_css_class("sbar-call")
        self.call_btn.set_visible(False)
        self.call_btn.connect("clicked", lambda *_: threading.Thread(target=_post_api, args=("/api/calls/show",), daemon=True).start())
        box.append(self.call_btn)
        self.call_file = Gio.File.new_for_path(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-call"))
        self.call_mon = self.call_file.monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.call_mon.connect("changed", lambda *_: self.sync_call())
        box.append(self.time)
        # Agent run status dot right of the clock over native apps ($XDG_RUNTIME_DIR/phone-live-run, #39 P1).
        self.run_dot = Gtk.Box(halign=Gtk.Align.START, valign=Gtk.Align.CENTER)
        self.run_dot.add_css_class("sbar-run")
        self.run_dot.set_visible(False)
        box.append(self.run_dot)
        self.run_file = Gio.File.new_for_path(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-live-run"))
        self.run_mon = self.run_file.monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.run_mon.connect("changed", lambda *_: self.sync_run())
        # Live activity (shell/activities.mjs, board #61): a running timer's countdown (orange) or a Quick Share
        # transfer's percent (blue) beside the clock, from $XDG_RUNTIME_DIR/phone-live-activity (not phone-activity, the
        # owner's last-activity time idled.py reads). A call has its own pill;
        # music shows on the home page only. The label ticks once a second only while a running timer shows.
        self.act = Gtk.Label(label="", halign=Gtk.Align.START, valign=Gtk.Align.CENTER)
        self.act.add_css_class("sbar-act")
        # short, so the right side never reaches the camera hole at the top centre (owner 2026-11-08)
        self.act.set_max_width_chars(10)
        self.act.set_ellipsize(Pango.EllipsizeMode.END)
        self.act.set_visible(False)
        box.append(self.act)
        self.act_item = None
        self.act_tick = 0
        self.act_file = Gio.File.new_for_path(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-live-activity"))
        self.act_mon = self.act_file.monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.act_mon.connect("changed", lambda *_: self.sync_act())
        # Wi-Fi, Bluetooth and Do Not Disturb (iOS order: moon, bluetooth, wifi, then battery),
        # one cairo area; its width follows the icons that are showing.
        self.icons = None
        self.wifi, self.bt, self.dnd = (False, 0), False, False
        self.bt_proxy = None
        # Screen recording (bin/screenrec): a red dot while $XDG_RUNTIME_DIR/phone-screenrec exists.
        self.rec = False
        self.rec_file = Gio.File.new_for_path(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-screenrec"))
        self.rec_mon = self.rec_file.monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.rec_mon.connect("changed", lambda *_: self.sync_icons())
        # Location in use (shell/location.mjs): an arrow while $XDG_RUNTIME_DIR/phone-location exists.
        self.loc = False
        self.loc_file = Gio.File.new_for_path(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-location"))
        self.loc_mon = self.loc_file.monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.loc_mon.connect("changed", lambda *_: self.sync_icons())
        # No camera or microphone dots in the bar (owner, 2026-11-08; they were board #54's): cam and mic stay False.
        self.cam = self.mic = False
        # Mobile network (shell/cellular.mjs writes $XDG_RUNTIME_DIR/phone-cellular when its short form changes:
        # {on, sim, bars, tech, roaming}): signal bars, and the network type when not on Wi-Fi, like the home page's bar.
        # Nothing shows with no SIM. Read only when the file changes (a file monitor, no polling).
        self.cell = None
        self.cell_file = Gio.File.new_for_path(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-cellular"))
        self.cell_mon = self.cell_file.monitor_file(Gio.FileMonitorFlags.NONE, None)
        self.cell_mon.connect("changed", lambda *_: self.sync_cell())
        self.sync_cell(draw=False)
        # The right side in one box (css name sbar-icons, the status-icons part of a mod, #268); the glyph areas are
        # sbar-glyphs and sbar-batt.
        self.right = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL)
        self.right.add_css_class("sbar-icons")
        if cairo is not None:
            self.icons = Gtk.DrawingArea()
            self.icons.add_css_class("sbar-glyphs")
            self.icons.set_content_width(self.ICON_W["wifi"])
            self.icons.set_content_height(14)
            self.icons.set_valign(Gtk.Align.CENTER)
            self.icons.set_margin_end(7)
            self.icons.set_draw_func(self.draw_icons)
            self.right.append(self.icons)
            self.watch_bluetooth()
        self.right.append(self.pct)
        self.batt = None
        self.level, self.charging = 0, False
        if cairo is not None:
            self.batt = Gtk.DrawingArea()
            self.batt.add_css_class("sbar-batt")
            self.batt.set_content_width(26)
            self.batt.set_content_height(13)
            self.batt.set_valign(Gtk.Align.CENTER)
            self.batt.set_margin_end(24)
            self.batt.set_draw_func(self.draw_batt)
            self.right.append(self.batt)
        else:
            self.pct.set_margin_end(24)
        box.append(self.right)
        win.set_child(box)
        self.box = box
        if overlay is not None:
            drag = Gtk.GestureDrag()
            drag.connect("drag-begin", lambda g, x, y: overlay.on_begin(g, x, y))
            drag.connect("drag-update", lambda g, dx, dy: overlay.on_update(g, dx, dy))
            drag.connect("drag-end", lambda g, dx, dy: overlay.on_end(g, dx, dy))
            drag.connect("cancel", lambda *_: overlay.on_end(None, 0, 0, cancelled=True))
            box.add_controller(drag)
        self.win = win
        self.text = "#EDEDEA"
        self.bg = "#0A0A0B"
        self.base = (self.text, self.bg)      # the theme's colours; self.app_bg overrides them for a web app
        self.app_bg = None
        self.app_provider = Gtk.CssProvider()
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), self.app_provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 2)
        self.tick_id = 0
        # #350: follow a time zone change (setup, Settings, automatic zone) at once; glibc keeps the old zone otherwise.
        self.tz_mon = tzwatch.watch(lambda _z: self.refresh())
        self.refresh()
        self.sync_call()
        self.sync_act()
        self.sync_run()
        self.watch_mods()

    # ---- the owner's mods on this bar (#268, docs/MODS.md "The status bar over apps") ----
    # shell/mods.mjs translates the css mods with the target "status" into one GTK sheet in
    # $XDG_RUNTIME_DIR/phone-mods-status.css (first line "/* v: <version> */"). It is loaded at user priority, above the
    # theme and the web app colours, and again on every change. The cairo glyphs (icons, battery) take the colour a mod
    # gives them from their widget. A GTK parse error, or a bar that grows taller than its zone, is reported to
    # /api/mods/health {page: "status"}, which switches those mods off and writes the sheet again.
    MODS_FILE = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/run/user/%d" % os.getuid()), "phone-mods-status.css")

    def watch_mods(self):
        self.mods_provider = Gtk.CssProvider()
        self.mods_errors = []
        self.mods_v = ""
        self.mods_inked = set()     # the glyph areas a mod colours
        self.mods_soon = 0
        try:
            self.mods_provider.connect("parsing-error", self.on_mods_error)
        except TypeError:
            pass
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), self.mods_provider, Gtk.STYLE_PROVIDER_PRIORITY_USER)
        self.mods_mon = Gio.File.new_for_path(self.MODS_FILE).monitor_file(Gio.FileMonitorFlags.WATCH_MOVES, None)
        self.mods_mon.connect("changed", lambda *_: self.mods_later())
        self.load_mods()

    def mods_later(self):
        if not self.mods_soon:
            self.mods_soon = GLib.timeout_add(150, self.load_mods)

    def on_mods_error(self, _provider, _section, error):
        self.mods_errors.append(str(getattr(error, "message", error))[:120])

    def load_mods(self):
        self.mods_soon = 0
        try:
            with open(self.MODS_FILE) as f:
                css = f.read(256 * 1024)
        except OSError:
            css = ""
        m = re.match(r"/\* v: ([^*\s]*) \*/", css)
        self.mods_v = m.group(1) if m else ""
        self.mods_errors = []
        try:
            self.mods_provider.load_from_data(css.encode())
        except Exception as e:
            self.mods_errors.append(str(e)[:120])
        # which glyph areas a rule colours (the "color" property, not background-color)
        inked = set()
        for sel, body in re.findall(r"([^{}]+)\{([^}]*)\}", css):
            if re.search(r"(^|[\s;])color\s*:", body):
                if "sbar-glyphs" in sel and self.icons:
                    inked.add(self.icons)
                if "sbar-batt" in sel and self.batt:
                    inked.add(self.batt)
        self.mods_inked = inked
        for a in (self.icons, self.batt):
            if a:
                a.queue_draw()
        GLib.timeout_add(400, self.check_mods)
        return False

    def ink(self, area):
        # the glyph colour: a mod's colour on that area, else the bar's text colour
        if area in self.mods_inked:
            try:
                c = area.get_color()           # GTK 4.10+
                return c.red, c.green, c.blue
            except Exception:
                pass
        return _hex(self.text)

    def check_mods(self):
        problems = list(self.mods_errors[:3])
        try:
            _min, nat, _b1, _b2 = self.win.measure(Gtk.Orientation.VERTICAL, -1)
            if nat > STATUS_HEIGHT:
                problems.append("bar %d px tall (at most %d)" % (nat, STATUS_HEIGHT))
        except Exception:
            pass
        if problems and self.mods_v:
            log("status mods:", "; ".join(problems))
            body = {"page": "status", "v": self.mods_v, "ok": False, "problems": problems}
            threading.Thread(target=_post_api, args=("/api/mods/health", body), daemon=True).start()
        return False

    def watch_bluetooth(self):
        # BlueZ's adapter "Powered" property, followed live (no polling, no subprocess).
        def on_proxy(_src, res):
            try:
                proxy = Gio.DBusProxy.new_for_bus_finish(res)
            except GLib.Error:
                return
            if proxy.get_name_owner() is None and proxy.get_cached_property("Powered") is None:
                return                      # no bluetoothd or no adapter: leave the icon off
            self.bt_proxy = proxy
            proxy.connect("g-properties-changed", lambda *_: self.sync_icons())
            self.sync_icons()

        Gio.DBusProxy.new_for_bus(Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, None, "org.bluez",
                                  "/org/bluez/hci0", "org.bluez.Adapter1", None, on_proxy)

    def sync_cell(self, draw=True):
        try:
            with open(self.cell_file.get_path()) as f:
                c = json.load(f)
        except (OSError, ValueError):
            c = None
        if not isinstance(c, dict) or not c.get("on") or c.get("sim") not in ("ready", "pin", "puk"):
            c = None
        else:
            tech = c.get("tech") if isinstance(c.get("tech"), str) and len(c.get("tech")) <= 4 else None
            c = (max(0, min(4, int(c.get("bars") or 0))), tech, c.get("sim") != "ready")
        if c != self.cell:
            self.cell = c
            if draw and self.icons is not None:
                self.icons.set_content_width(self.icons_width())
                self.icons.queue_draw()

    def sync_icons(self):
        wifi = wifi_state()
        bt = False
        if self.bt_proxy is not None:
            v = self.bt_proxy.get_cached_property("Powered")
            bt = bool(v.unpack()) if v is not None else False
        dnd = dnd_on()
        rec = self.rec_file.query_exists(None)
        loc = self.loc_file.query_exists(None)
        cam = mic = False
        if (wifi, bt, dnd, rec, loc, cam, mic) != (self.wifi, self.bt, self.dnd, self.rec, self.loc, self.cam, self.mic) or \
                (self.icons is not None and self.icons.get_content_width() != self.icons_width()):
            self.wifi, self.bt, self.dnd, self.rec, self.loc, self.cam, self.mic = wifi, bt, dnd, rec, loc, cam, mic
            if self.icons is not None:
                self.icons.set_content_width(self.icons_width())
                self.icons.queue_draw()

    def sync_call(self):
        try:
            with open(self.call_file.get_path()) as f:
                self.call = json.load(f)
        except (OSError, ValueError):
            self.call = None
        on = self.call is not None
        self.call_btn.set_visible(on)
        self.time.set_visible(not on)
        if on and not self.call_tick:
            self.call_tick = GLib.timeout_add_seconds(1, self.paint_call)
        elif not on and self.call_tick:
            GLib.source_remove(self.call_tick)
            self.call_tick = 0
        self.paint_call()

    def sync_act(self):
        try:
            with open(self.act_file.get_path()) as f:
                items = json.load(f)
        except (OSError, ValueError):
            items = []
        if not isinstance(items, list):
            items = []                      # anything else in the file is not ours
        pick = None
        for kind in ("timer", "transfer"):
            pick = next((x for x in items if isinstance(x, dict) and x.get("kind") == kind), None)
            if pick:
                break
        self.act_item = pick
        on = pick is not None
        self.act.set_visible(on)
        self._sync_left_expand()
        for k in ("timer", "transfer"):
            if pick and pick.get("kind") == k:
                self.act.add_css_class(k)
            else:
                self.act.remove_css_class(k)
        ticking = bool(pick and pick.get("kind") == "timer" and pick.get("end"))
        if ticking and not self.act_tick:
            self.act_tick = GLib.timeout_add_seconds(1, self.paint_act)
        elif not ticking and self.act_tick:
            GLib.source_remove(self.act_tick)
            self.act_tick = 0
        self.paint_act()

    def _sync_left_expand(self):
        act_on = self.act.get_visible()
        run_on = self.run_dot.get_visible()
        self.act.set_hexpand(act_on)
        self.run_dot.set_hexpand(run_on and not act_on)
        self.time.set_hexpand(not act_on and not run_on)

    def sync_run(self):
        try:
            with open(self.run_file.get_path()) as f:
                data = json.load(f)
        except (OSError, ValueError):
            data = None
        on = isinstance(data, dict) and int(data.get("live") or 0) > 0
        self.run_dot.set_visible(on)
        if on and data.get("needs"):
            self.run_dot.add_css_class("needs")
        else:
            self.run_dot.remove_css_class("needs")
        self._sync_left_expand()

    def paint_act(self):
        a = self.act_item
        if not a:
            self.act_tick = 0
            return False
        if a.get("kind") == "timer":
            ms = a.get("remaining") or 0 if not a.get("end") else a["end"] - time.time() * 1000
            s = max(0, int((ms + 999) // 1000))
            txt = ("%d:%02d:%02d" % (s // 3600, s % 3600 // 60, s % 60)) if s >= 3600 else ("%d:%02d" % (s // 60, s % 60))
        else:
            txt = ("\u2191 " if a.get("dir") == "out" else "\u2193 ") + "%d%%" % round((a.get("progress") or 0) * 100)
        if self.act.get_label() != txt:
            self.act.set_label(txt)
        return bool(self.act_tick)

    def paint_call(self):
        c = self.call
        if not c:
            self.call_tick = 0
            return False
        if c.get("state") == "active":
            s = max(0, int(time.time() - c.get("since", time.time() * 1000) / 1000))
            txt = "%d:%02d" % (s // 60, s % 60)
        else:
            txt = "On hold" if c.get("state") == "held" else "Call"
        if self.call_btn.get_label() != txt:
            self.call_btn.set_label(txt)
        return True

    ICON_GAP = 7
    ICON_W = {"cam": 9, "mic": 9, "rec": 10, "loc": 11, "dnd": 12, "bt": 10, "wifi": 16, "cell": 17, "tech": 0}

    def tech_text(self):
        # the network type beside the bars only off Wi-Fi (the home page does the same)
        if self.cell and self.cell[1] and not self.wifi[0]:
            return self.cell[1]
        return None

    def icon_list(self):
        names = []
        if self.cam:
            names.append("cam")
        if self.mic:
            names.append("mic")
        if self.rec:
            names.append("rec")
        if self.loc:
            names.append("loc")
        if self.dnd:
            names.append("dnd")
        # no Bluetooth: iPhones and Pixels leave it out of the bar (owner, board #87); the control center shows it
        if self.cell:
            if self.tech_text():
                names.append("tech")
            names.append("cell")
        names.append("wifi")        # always: dim "off" arcs when not connected, like the home page
        return names

    def icon_w(self, n):
        if n == "tech":
            return 6.6 * len(self.tech_text() or "") + 1
        return self.ICON_W[n]

    def icons_width(self):
        names = self.icon_list()
        return int(sum(self.icon_w(n) for n in names) + self.ICON_GAP * (len(names) - 1) + 0.5)

    def draw_icons(self, _area, cr, w, h):
        r, g, b = self.ink(_area)
        x = 0.0
        for name in self.icon_list():
            cr.save()
            cr.translate(x, (h - 14) / 2.0)       # icons are drawn in a 14 px tall box
            cr.set_source_rgba(r, g, b, 1)
            getattr(self, "draw_" + name)(cr, r, g, b)
            cr.restore()
            x += self.icon_w(name) + (self.ICON_GAP if name != "tech" else 3)

    def draw_cam(self, cr, r, g, b):
        cr.set_source_rgba(0.20, 0.80, 0.36, 1)    # green dot: a camera is in use (iOS, Android)
        cr.arc(4.5, 7, 4.2, 0, 6.2832)
        cr.fill()

    def draw_mic(self, cr, r, g, b):
        cr.set_source_rgba(1.0, 0.62, 0.04, 1)     # orange dot: the microphone is in use
        cr.arc(4.5, 7, 4.2, 0, 6.2832)
        cr.fill()

    def draw_rec(self, cr, r, g, b):
        cr.set_source_rgba(0.9, 0.28, 0.3, 1)      # red dot: screen recording
        cr.arc(5, 7, 4.6, 0, 6.2832)
        cr.fill()

    def draw_loc(self, cr, r, g, b):
        # the location arrow (iOS): a filled arrowhead pointing up and to the right
        cr.move_to(10.6, 1.4)
        cr.line_to(0.6, 6.0)
        cr.line_to(5.2, 7.0)
        cr.line_to(6.2, 11.6)
        cr.close_path()
        cr.fill()

    def draw_dnd(self, cr, r, g, b):
        # crescent moon: a disc with a smaller, offset disc cut out of it (even-odd fill)
        cr.translate(0, 1)
        cr.arc(6, 6, 5.6, 0, 6.2832)
        cr.clip()
        cr.rectangle(-2, -2, 16, 16)
        cr.new_sub_path()
        cr.arc(9, 3.6, 4.9, 0, 6.2832)
        cr.set_fill_rule(cairo.FILL_RULE_EVEN_ODD)
        cr.fill()

    def draw_bt(self, cr, r, g, b):
        cr.set_line_width(1.6)
        cr.set_line_cap(cairo.LINE_CAP_ROUND)
        cr.set_line_join(cairo.LINE_JOIN_ROUND)
        pts = ((0.8, 4.0), (8.4, 10.0), (4.6, 13.2), (4.6, 0.8), (8.4, 4.0), (0.8, 10.0))
        cr.move_to(*pts[0])
        for p in pts[1:]:
            cr.line_to(*p)
        cr.stroke()

    def draw_cell(self, cr, r, g, b):
        # four bars in a 17 x 12 box (the home page's svg): the lit ones full, the rest at 0.3; a locked SIM dims them all
        bars, _tech, locked = self.cell
        dim = 0.35 if locked else 1.0
        for i, (x, y, hgt) in enumerate(((0, 8, 4), (4.6, 5.5, 6.5), (9.2, 3, 9), (13.8, 0, 12))):
            cr.set_source_rgba(r, g, b, dim * (1.0 if i < bars else 0.3))
            _round_rect(cr, x, y + 1, 3, hgt, 1)
            cr.fill()

    def draw_tech(self, cr, r, g, b):
        t = self.tech_text() or ""
        cr.select_font_face("sans-serif", cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_BOLD)
        cr.set_font_size(11)
        cr.move_to(0, 11.5)
        cr.show_text(t)

    def draw_wifi(self, cr, r, g, b):
        connected, bars = self.wifi
        if not connected:
            cr.set_source_rgba(r, g, b, 0.4)
            bars = 3
        cx, cy = 8.0, 12.4
        cr.set_line_width(1.7)
        cr.set_line_cap(cairo.LINE_CAP_ROUND)
        for i, rad in enumerate((4.0, 7.4, 10.8), start=1):
            if connected:
                cr.set_source_rgba(r, g, b, 1.0 if i <= bars else 0.28)
            cr.new_sub_path()
            cr.arc(cx, cy, rad, -2.3562 + 0.15, -0.7854 - 0.15)
            cr.stroke()
        if connected:
            cr.set_source_rgba(r, g, b, 1)
        cr.arc(cx, cy - 0.6, 1.3, 0, 6.2832)
        cr.fill()

    def draw_batt(self, _area, cr, w, h):
        r, g, b = self.ink(_area)
        cr.set_source_rgba(r, g, b, 0.55)
        cr.set_line_width(1.2)
        _round_rect(cr, 0.6, 0.6, w - 3.2, h - 1.2, 3.5)
        cr.stroke()
        cr.rectangle(w - 2, h / 2 - 2.2, 1.6, 4.4)
        cr.fill()
        frac = max(0.06, min(1.0, self.level / 100.0))
        if self.charging:
            cr.set_source_rgba(0.35, 0.82, 0.5, 1)
        elif self.level <= 15:
            cr.set_source_rgba(0.95, 0.35, 0.3, 1)
        else:
            cr.set_source_rgba(r, g, b, 1)
        _round_rect(cr, 2.2, 2.2, (w - 6.4) * frac, h - 4.4, 2)
        cr.fill()
        if self.charging:
            # bolt with a dark outline so it reads on both the fill and the empty part
            cx, cy = (w - 2.5) / 2.0, h / 2.0
            cr.new_path()
            for i, (px, py) in enumerate(((1.4, -5.2), (-3.0, 0.6), (-0.4, 0.6), (-1.4, 5.2), (3.0, -0.6), (0.4, -0.6))):
                (cr.move_to if i == 0 else cr.line_to)(cx + px, cy + py)
            cr.close_path()
            bgr, bgg, bgb = _hex(self.bg)
            cr.set_line_width(1.2)
            cr.set_line_join(cairo.LINE_JOIN_ROUND)
            cr.set_source_rgba(bgr, bgg, bgb, 1)
            cr.stroke_preserve()
            cr.set_source_rgba(r, g, b, 1)
            cr.fill()

    def refresh(self):
        now = time.strftime("%H:%M" if CLOCK24 else "%-I:%M")   # 12-hour without AM/PM like the home page, or 24-hour (#150)
        if self.time.get_text() != now:
            self.time.set_text(now)
        b = battery()
        if b:
            self.level, self.charging = b
            txt = str(self.level)
            if self.pct.get_text() != txt:
                self.pct.set_text(txt)
                if self.batt:
                    self.batt.queue_draw()
            if self.batt:
                self.batt.queue_draw()      # cheap; keeps the bolt in step with the charger
        self.sync_icons()
        self.burn_shift()
        return True

    def burn_shift(self):
        # Pixel shift (see BURN_STEPS): the whole row moves with the margins, no redraw of its own.
        off = burn_offset()
        if off == self.burn:
            return
        self.burn = off
        dx, dy = off
        self.time.set_margin_start(44 + dx)
        if self.batt:
            self.batt.set_margin_end(24 - dx)
        else:
            self.pct.set_margin_end(24 - dx)
        self.box.set_margin_top(1 + dy)
        self.box.set_margin_bottom(1 - dy)
        shift = getattr(self.app, "pill_shift", None)
        if shift:
            shift(dx, dy)

    def set_colors(self, text, bg="#0A0A0B"):
        self.base = (text, bg)
        self.apply_colors()

    def set_app_color(self, bg):
        # A focused web app's theme colour (or None for the theme's bar): background plus light or
        # dark text by luminance.
        if bg != self.app_bg:
            self.app_bg = bg
            self.apply_colors()

    def apply_colors(self):
        if self.app_bg:
            r, g, b = _hex(self.app_bg)
            lin = lambda c: c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
            lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
            text, bg = ("#EDEDEA" if lum < 0.179 else "#111111"), self.app_bg
            css = "window.sbar { background-color: %s; } .sbar-time, .sbar-pct { color: %s; }" % (bg, text)
        else:
            (text, bg), css = self.base, ""
        try:
            self.app_provider.load_from_data(css.encode())
        except Exception as e:
            log("status css:", e)
        if (text, bg) != (self.text, self.bg):
            self.text, self.bg = text, bg
            if self.batt:
                self.batt.queue_draw()
            if self.icons:
                self.icons.queue_draw()

    def set_visible(self, on, floating=False):
        # floating: shown for a moment over a full screen app or game (Shell.reveal), above it on
        # OVERLAY with no exclusive zone, so the app is not resized.
        keeper = self.zone_keeper()
        if floating != getattr(self, "floating", False):
            self.floating = floating
            LayerShell.set_layer(self.win, LayerShell.Layer.OVERLAY if floating else LayerShell.Layer.TOP)
            LayerShell.set_exclusive_zone(keeper, 0 if floating else STATUS_HEIGHT)
        if on == getattr(self, "shown", None):
            return
        self.shown = on
        self.set_ticking(on and getattr(self, "screen_on", True))
        self.win.set_visible(on)

    def zone_keeper(self):
        # applaunch 2026-10-19: the status bar's 40 px exclusive zone is held by an empty, see-through
        # layer with no input that stays mapped all session, so app windows keep one size whether home
        # (bar unmapped) or an app is in front, and nothing is resized at a switch (the home window floats
        # over the zones, hypr/hyprland.lua "home-float"). The bar itself (zone -1) draws over it.
        # (Keeping the bar mapped and see-through on home did not work: GTK stopped redrawing it.)
        k = getattr(self, "keeper", None)
        if k is not None:
            return k
        k = self.keeper = Gtk.ApplicationWindow(application=self.app, title="phone-zone")
        k.add_css_class("zonekeeper")
        css = Gtk.CssProvider()
        # Not fully transparent (idledraw 2026-10-19): a window with nothing to draw never attaches a buffer,
        # so the layer stays unmapped and Hyprland answers every bare commit with a new configure (54
        # commits/s, Hyprland at 40-46% CPU on a still home, 20:36-21:5x). Alpha 1/255 makes GTK draw it once.
        css.load_from_data(b"window.zonekeeper { background: rgba(0, 0, 0, 0.004); }")
        Gtk.StyleContext.add_provider_for_display(Gdk.Display.get_default(), css, Gtk.STYLE_PROVIDER_PRIORITY_USER + 10)
        LayerShell.init_for_window(k)
        LayerShell.set_layer(k, LayerShell.Layer.TOP)
        LayerShell.set_namespace(k, "phone-zone")
        for e in (LayerShell.Edge.TOP, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(k, e, True)
        LayerShell.set_exclusive_zone(k, STATUS_HEIGHT)
        LayerShell.set_keyboard_mode(k, LayerShell.KeyboardMode.NONE)
        # A child with a fixed size: a childless window asked 1 px, got 200, and re-committed at the frame
        # rate for ever (55 commits/s and Hyprland at 45% CPU on a still home, 20:36-21:4x).
        spacer = Gtk.Box()
        spacer.set_size_request(1, STATUS_HEIGHT)
        k.set_child(spacer)
        k.set_default_size(-1, STATUS_HEIGHT)
        # A pull from the band the keeper covers is the shade, like the status bar's own (toppull lane, 2026-11-18).
        # Normally no touch reaches the keeper (empty input region below), but GTK puts the whole window back as the
        # input region whenever it lays the window out again (gtkwindow.c update_realized_window_properties, on any
        # configure: a display size change, a monitor or scale event). Until 2026-11-18 the region was emptied once,
        # at creation, so after such a layout the keeper sat over the top 40 px of home and of every app in the page
        # and ate every touch there: a pull that started just under the 14 px strip did nothing (home y 60 panel px:
        # 0 of 6 pulls). Now the region is emptied again after every layout and map, and a touch that still lands
        # here drives the pull instead of vanishing (journal "zone keeper: took a touch").
        if overlay_ref := getattr(self, "overlay", None):
            drag = Gtk.GestureDrag()

            def kbegin(g, x, y):
                log("zone keeper: took a touch at y %.0f (input region was reset), pull" % y)
                overlay_ref.on_begin(g, x, y)
                GLib.idle_add(no_input)
            drag.connect("drag-begin", kbegin)
            drag.connect("drag-update", lambda g, dx, dy: overlay_ref.on_update(g, dx, dy))
            drag.connect("drag-end", lambda g, dx, dy: overlay_ref.on_end(g, dx, dy))
            drag.connect("cancel", lambda *_: overlay_ref.on_end(None, 0, 0, cancelled=True))
            spacer.add_controller(drag)

        def no_input(*_):
            surface = k.get_surface()
            if surface is not None and cairo is not None:
                try:
                    surface.set_input_region(cairo.Region())
                except Exception as e:
                    log("zone keeper input region:", e)
            return False

        def hook(*_):
            surface = k.get_surface()
            if surface is not None and not getattr(k, "_layout_hooked", False):
                k._layout_hooked = True
                # after GTK's own layout handler, which sets the full region
                surface.connect_after("layout", lambda *_: GLib.idle_add(no_input))
            no_input()
        k.connect("map", hook)
        k.set_visible(True)
        GLib.idle_add(hook)
        return k

    def set_ticking(self, on):
        # The clock and battery tick runs only while the bar shows and the screen is on. It ticks on the minute, as
        # the home page's clock does (#145: every 15 s from whenever it started, so in an app the clock could read a
        # minute behind home for up to 15 s); each tick aims at the next minute, so it never drifts.
        if on:
            self.refresh()
            if not self.tick_id:
                self.tick_id = GLib.timeout_add(self._to_minute(), self._minute_tick)
        elif self.tick_id:
            GLib.source_remove(self.tick_id)
            self.tick_id = 0

    @staticmethod
    def _to_minute():
        return int((60.0 - time.time() % 60.0) * 1000) + 40        # a little past the boundary, never before it

    def _minute_tick(self):
        self.refresh()
        self.tick_id = GLib.timeout_add(self._to_minute(), self._minute_tick)
        return False

    def set_screen(self, on):
        self.screen_on = on
        self.set_ticking(on and getattr(self, "shown", False))


def _hex(c):
    c = c.strip().lstrip("#")
    if len(c) == 3:
        c = "".join(ch * 2 for ch in c)
    try:
        return tuple(int(c[i:i + 2], 16) / 255.0 for i in (0, 2, 4))
    except ValueError:
        return (0.93, 0.93, 0.92)


def _round_rect(cr, x, y, w, h, r):
    r = min(r, w / 2, h / 2)
    cr.new_sub_path()
    cr.arc(x + w - r, y + r, r, -1.5708, 0)
    cr.arc(x + w - r, y + h - r, r, 0, 1.5708)
    cr.arc(x + r, y + h - r, r, 1.5708, 3.1416)
    cr.arc(x + r, y + r, r, 3.1416, 4.7124)
    cr.close_path()


# ---- tap to wake -----------------------------------------------------------------------
# While the screen is off or in the always-on view, read the touchscreen (python-evdev, no
# grab, so Hyprland still sees it) and wake the phone through
# `bin/power-key wake`, the same path as the power key: a single tap on the always-on view,
# a double tap on the dark screen (a single tap there wakes too easily from a bag or a hand
# brushing a phone on the desk). bin/power-key and bin/aod write the
# screen state (on, aod or off) to $XDG_RUNTIME_DIR/phone-screen; a Gio file monitor (inotify)
# opens the device only for off and aod, and closes it again when the screen is on, so
# a lit screen costs nothing. The Synaptics driver has no panel-follower or blank hook, it
# only changes mode in system suspend (then, with `wakeup-source` in the DT, it reports
# KEY_WAKEUP for its own double tap, which also wakes here). The proximity sensor
# (iio-sensor-proxy, claimed only around a tap) vetoes taps from a pocket.
SCREEN_STATE = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-screen")
TOUCH_NAME = "Synaptics TouchComm Touchscreen"
POWER_KEY = os.path.expanduser("~/phone/bin/power-key")
TAP_GAP = 0.450      # s from the first tap down to the second tap down
TAP_MAX = 0.300      # s each tap of a double tap may last
TAP_LONG = 0.700     # s a single tap may last (AOD, one-tap mode): a slow press on the always-on view still wakes
TAP_DIST = 150       # panel px between the two taps (a thumb lands a few mm apart)
TAP_SLOP = 75        # panel px a finger may move during one tap (allows natural thumb roll without mistaking swipes)
PANEL_W, PANEL_H = 1080, 2412
EDGE_MARGIN = 55     # panel px from left/right bezel: a holding palm/finger there doesn't poison taps as multi-touch
STALE_FINGER_S = 3.0 # s: drop orphaned slots (missed lift across suspend or open mid-touch) so multi never sticks
# Fingerprint from the always-on view (owner 2026-11-14): a finger that lands on the under-display sensor and stays there
# SENSOR_HOLD_S wakes the screen at once, without waiting for a lift (a press on the sensor lasts longer than TAP_LONG, so
# it was never a tap); the lock page then starts the capture for that finger (ui/lock-fp.js pendingPress). Panel px: the
# fingerprint keep-out of ui/fp-ui.js (x 420..660, y 2062..2302) with some room for a thumb that lands off centre.
SENSOR_BOX = (390, 2020, 690, 2340)
SENSOR_HOLD_S = 0.08


def on_sensor(x, y, box=SENSOR_BOX):
    """A finger at panel px (x, y) is on the fingerprint sensor."""
    return x is not None and y is not None and box[0] <= x <= box[2] and box[1] <= y <= box[3]


class DoubleTap:
    """Tap detector on raw multitouch events (type B). feed() returns "down" when a finger
    lands, "double" when the second tap of a double tap lifts, "tap" when any other single
    tap lifts, else None (self.why then says why: multi, long, moved). Pure logic, no I/O.
    Event codes are passed in so it can be tested without evdev.

    The kernel drops an ABS_MT_POSITION event whose value equals the slot's last one, so a
    finger that lands at the same x (or y) as the slot's previous touch reports no x (or y).
    The last position of every slot is kept for that (#93: such a tap used to be dropped
    silently). Right after the device is opened the slots' positions are unknown (EVIOCGABS
    reads 0 for them on this driver): a tap there still counts as a single tap, it just cannot
    be half of a double. `slot` is the device's current slot when it was opened."""

    def __init__(self, xmax, ymax, codes, slot=0):
        self.kx = max(xmax, 1) / float(PANEL_W)     # device units per panel px
        self.ky = max(ymax, 1) / float(PANEL_H)
        self.c = codes
        self.slot = slot
        self.pos = {}          # slot -> [x, y], the last values the device reported
        self.fingers = {}      # slot -> [t_down, x0, y0, x, y]
        self.multi = False
        self.prev = None       # (t_down, x, y) of the previous short tap
        self.why = ""

    def _is_edge(self, f):
        x = f[3] if f[3] is not None else f[1]
        if x is None:
            return False
        px = x / self.kx
        return px < EDGE_MARGIN or px > PANEL_W - EDGE_MARGIN

    def _prune_stale(self, t):
        stale = [s for s, f in self.fingers.items() if t - f[5] > STALE_FINGER_S]
        for s in stale:
            self.fingers.pop(s, None)
        if not self.fingers:
            self.multi = False

    def feed(self, code, value, t):
        c = self.c
        if code == c["slot"]:
            self.slot = value
        elif code == c["x"] or code == c["y"]:
            j = 0 if code == c["x"] else 1
            self.pos.setdefault(self.slot, [None, None])[j] = value
            f = self.fingers.get(self.slot)
            if f is not None:
                f[3 + j] = value
                if f[1 + j] is None:
                    f[1 + j] = value
                f[5] = t
        elif code == c["id"]:
            if value >= 0:
                self._prune_stale(t)
                self.fingers[self.slot] = [t, None, None] + list(self.pos.get(self.slot, [None, None])) + [t]
                non_edge = [s for s, fl in self.fingers.items() if s == self.slot or not self._is_edge(fl)]
                if len(non_edge) > 1:
                    self.multi = True
                    self.prev = None
                return "down"
            self.why = ""
            f = self.fingers.pop(self.slot, None)
            multi = self.multi
            if len([fl for fl in self.fingers.values() if not self._is_edge(fl)]) == 0:
                self.multi = False
            if f is None:
                return None
            # no x (or y) since the finger landed: it landed where the slot's last touch was
            x0 = f[1] if f[1] is not None else f[3]
            y0 = f[2] if f[2] is not None else f[4]
            dur = t - f[0]
            self.why = "multi" if multi else "long" if dur > TAP_LONG else ""
            if not self.why and ((x0 is not None and abs(f[3] - x0) / self.kx > TAP_SLOP)
                                 or (y0 is not None and abs(f[4] - y0) / self.ky > TAP_SLOP)):
                self.why = "moved"
            if self.why:
                self.prev = None
                return None
            p = self.prev
            if dur > TAP_MAX or x0 is None or y0 is None:
                self.prev = None       # a slow tap wakes the always-on view, but is no half of a double tap
                return "tap"
            if p and f[0] - p[0] <= TAP_GAP and \
                    (((x0 - p[1]) / self.kx) ** 2 + ((y0 - p[2]) / self.ky) ** 2) ** 0.5 <= TAP_DIST:
                self.prev = None
                return "double"
            self.prev = (f[0], x0, y0)
            return "tap"
        return None


OSK_GRANT = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-osk-grant")


class TouchGrant:
    """issue #264: phone-osk only reopens after a dismiss when the owner touched the screen since.
    A finger landing on the touchscreen writes time.monotonic() to $XDG_RUNTIME_DIR/phone-osk-grant
    (docs/KEYBOARD.md). The device is read with an event mask (EVIOCSMASK) that passes only
    ABS_MT_TRACKING_ID, and the kernel drops empty frames, so this wakes only when a finger lands or
    lifts and costs nothing while idle or while a finger moves. No grab: Hyprland still sees the touches."""

    def __init__(self):
        self.dev = None
        self.watch = 0
        if UInput is None:
            return
        try:
            self.start()
        except Exception as e:
            log("touch grant:", e)

    def start(self):
        import ctypes
        import evdev
        import fcntl
        import struct
        for path in evdev.list_devices():
            try:
                d = evdev.InputDevice(path)
            except OSError:
                continue
            if d.name != TOUCH_NAME:
                d.close()
                continue
            codes = ctypes.create_string_buffer(8)
            ioc = (1 << 30) | (16 << 16) | (ord("E") << 8) | 0x93          # EVIOCSMASK

            def mask(t, bit=None):
                codes[:] = b"\0" * 8
                if bit is not None:
                    codes[bit // 8] = bytes([1 << (bit % 8)])
                fcntl.ioctl(d.fd, ioc, struct.pack("IIQ", t, 8, ctypes.addressof(codes)))
            try:
                for t in (EV.EV_KEY, EV.EV_MSC, EV.EV_REL, EV.EV_SW):
                    mask(t)
                mask(EV.EV_ABS, EV.ABS_MT_TRACKING_ID)
                os.set_blocking(d.fd, False)
            except OSError as e:
                log("touch grant: no event mask:", e)
                d.close()
                return
            self.dev = d
            self.watch = GLib.io_add_watch(d.fd, GLib.PRIORITY_DEFAULT,
                                           GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR,
                                           self.on_input)
            return
        log("touch grant: no", TOUCH_NAME)

    def on_input(self, _fd, cond):
        ok = not (cond & (GLib.IOCondition.HUP | GLib.IOCondition.ERR))
        down = False
        if ok:
            try:
                for ev in self.dev.read():
                    if ev.type == EV.EV_ABS and ev.code == EV.ABS_MT_TRACKING_ID and ev.value >= 0:
                        down = True
            except BlockingIOError:
                pass
            except OSError:
                ok = False
        if down:
            try:
                with open(OSK_GRANT, "w") as f:
                    f.write("%.3f" % time.monotonic())
            except OSError:
                pass
        if not ok:
            self.watch = 0
            try:
                self.dev.close()
            except OSError:
                pass
            self.dev = None
            return False
        return True


class CornerSetting:
    """Settings > Computer > Swipe from a corner (#179): cornerSwipe in the assistant's config.json (assistant.mjs
    writes it). Read at start and 0.3 s after the file changes (a directory monitor, as MotionSetting)."""

    def __init__(self, shell):
        self.shell, self.timer, self.mon = shell, 0, None
        try:
            os.makedirs(os.path.dirname(ASSISTANT_CONFIG), exist_ok=True)
            self.mon = Gio.File.new_for_path(os.path.dirname(ASSISTANT_CONFIG)).monitor_directory(Gio.FileMonitorFlags.NONE, None)
            self.mon.connect("changed", self.on_change)
        except (GLib.Error, OSError) as e:
            log("corner swipe: no file monitor:", e)
        self.sync()

    def on_change(self, _mon, f, _other, _event):
        if f is not None and f.get_basename() == os.path.basename(ASSISTANT_CONFIG) and not self.timer:
            self.timer = GLib.timeout_add(300, self.sync)

    def sync(self):
        self.timer = 0
        try:
            with open(ASSISTANT_CONFIG) as fh:
                on = json.load(fh).get("cornerSwipe") is True
        except (OSError, ValueError):
            on = False
        if on != getattr(self.shell, "corner_on", False):
            log("corner swipe:", "on" if on else "off")
        self.shell.corner_on = on
        self.shell.corners_sync()
        return False


REDUCE_MOTION = False      # Settings > Appearance > Reduce motion (appearance.reduceMotion in settings.json)
CLOCK24 = False            # Settings > Date & time > 24-hour time (appearance.clock24), read by MotionSetting.sync (#150)


class MotionSetting:
    """Reduce motion for the native parts (issue #201): the back arrow skips its springs and fades, and
    Hyprland's animations go off (hl.config animations.enabled), so windows and workspaces appear at once.
    Reads settings.json at start and again 0.3 s after it changes (a file monitor: nothing runs between)."""

    def __init__(self):
        self.timer = 0
        self.applied = None
        self.mon = None
        try:
            self.mon = Gio.File.new_for_path(os.path.dirname(SETTINGS)).monitor_directory(Gio.FileMonitorFlags.NONE, None)
            self.mon.connect("changed", self.on_change)
        except GLib.Error as e:
            log("reduce motion: no file monitor:", e)
        self.sync()

    def on_change(self, _mon, f, _other, _event):
        if f is not None and f.get_basename() == os.path.basename(SETTINGS) and not self.timer:
            self.timer = GLib.timeout_add(300, self.sync)

    def sync(self):
        global REDUCE_MOTION, CLOCK24
        self.timer = 0
        try:
            with open(SETTINGS) as fh:
                ap = json.load(fh).get("appearance") or {}
            on = ap.get("reduceMotion") is True
            CLOCK24 = ap.get("clock24") is True
        except (OSError, ValueError, AttributeError):
            on = False
        REDUCE_MOTION = on
        if on != self.applied:
            self.applied = on
            hypr_lua("hl.config({ animations = { enabled = %s } })" % ("false" if on else "true"))
            log("reduce motion:", "on" if on else "off")
        return False


# Pocket guard for tap to wake (2026-11-07, #93: 13 of 13 taps that day were refused as "proximity near"). The 10T's
# proximity sensor sits under the display near the top, so the hand reaching to tap reads "near" at the very moment of
# the tap; only a pocket (or a face-down phone) stays near. So a near reading waits: the wake goes ahead as soon as the
# sensor reads far, and the tap is refused only when it is still near POCKET_HOLD_S after the tap.
POCKET_HOLD_S = 0.7


def pocket_step(near, near_since, now, hold=POCKET_HOLD_S):
    """One check of a tap against the proximity sensor. Returns (verdict, near_since): "wake", "wait" (check again in
    0.1 s) or "ignore" (a pocket)."""
    if not near:
        return "wake", 0.0
    since = near_since or now
    return ("wait" if now - since < hold else "ignore"), since


class TapWake:
    """Diagnostics (#93): every wake and every pocket refusal is one journal line, and when the screen comes back on
    one line sums up the dark spell (touches, taps, double taps, why other touches were no tap, wakes, pockets), so an
    owner's "it did not wake" can be matched to what the touchscreen and the proximity sensor saw."""

    def __init__(self):
        self.dev = None
        self.watch = 0
        self.gesture = None
        self.stats = None
        self.kind = ""             # what the pending wake came from: tap, double, firmware double tap
        self.prox_t = 0.0          # monotonic time of the last ProximityNear change seen
        self.last_wake = 0.0
        self.near_since = 0.0      # a tap waiting for the proximity sensor to clear (pocket_step)
        self.prox = None           # Gio.DBusProxy, created on first use
        self.prox_has = None
        self.claim_t = 0.0         # monotonic time of the current claim, 0 = not claimed
        self.release_id = 0
        self.mon = None
        if UInput is None:
            log("tap to wake: python-evdev missing")
            return
        try:
            self.mon = Gio.File.new_for_path(SCREEN_STATE).monitor_file(Gio.FileMonitorFlags.NONE, None)
            self.mon.connect("changed", lambda *_: self.sync())
        except GLib.Error as e:
            log("tap to wake: no file monitor:", e)
        self.sync()

    @staticmethod
    def enabled():
        try:
            with open(SETTINGS) as f:
                return json.load(f).get("tapToWake") is not False     # on unless turned off
        except (OSError, ValueError):
            return True

    @staticmethod
    def single():
        # One tap wakes the dark screen (default since 2026-10-29, iOS; owner: a tap did nothing), or a double tap
        # ("tapToWakeTaps": 2). Read at the tap, so a change in Settings needs no restart.
        try:
            with open(SETTINGS) as f:
                return json.load(f).get("tapToWakeTaps", 1) != 2
        except (OSError, ValueError):
            return True

    @staticmethod
    def screen_state():
        try:
            with open(SCREEN_STATE) as f:
                return f.read().strip()
        except OSError:
            return "on"

    def sync(self):
        want = self.screen_state() in ("off", "aod") and self.enabled()
        if want and self.dev is None:
            self.start()
        elif not want and self.dev is not None:
            self.stop()

    def start(self):
        import evdev
        for path in evdev.list_devices():
            try:
                d = evdev.InputDevice(path)
            except OSError:
                continue
            if d.name != TOUCH_NAME:
                d.close()
                continue
            try:
                xi = d.absinfo(EV.ABS_MT_POSITION_X)
                yi = d.absinfo(EV.ABS_MT_POSITION_Y)
                os.set_blocking(d.fd, False)
            except Exception as e:
                log("tap to wake: touch device:", e)
                d.close()
                return
            try:
                slot = d.absinfo(EV.ABS_MT_SLOT).value
            except Exception:
                slot = 0
            self.dev = d
            self.gesture = DoubleTap(xi.max, yi.max, {
                "slot": EV.ABS_MT_SLOT, "id": EV.ABS_MT_TRACKING_ID,
                "x": EV.ABS_MT_POSITION_X, "y": EV.ABS_MT_POSITION_Y}, slot)
            self.stats = {"t": time.monotonic(), "touches": 0, "taps": 0, "doubles": 0, "key": 0,
                          "wakes": 0, "pocket": 0, "no": {}}
            self.watch = GLib.io_add_watch(d.fd, GLib.PRIORITY_DEFAULT,
                                           GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR,
                                           self.on_input)
            return
        log("tap to wake: no", TOUCH_NAME)

    def summary(self):
        st, self.stats = self.stats, None
        if not st or not (st["touches"] or st["key"]):
            return
        no = ", ".join("%d %s" % (n, w) for w, n in sorted(st["no"].items()))
        log("tap to wake: dark %d s: %d touches, %d taps, %d double, %d firmware double tap, not a tap: %s; "
            "%d wakes, %d pocket" % (time.monotonic() - st["t"], st["touches"], st["taps"], st["doubles"],
                                     st["key"], no or "none", st["wakes"], st["pocket"]))

    def count(self, key, why=None):
        if self.stats is not None:
            if why:
                self.stats["no"][why] = self.stats["no"].get(why, 0) + 1
            else:
                self.stats[key] += 1

    def stop(self):
        self.summary()
        if self.watch:
            GLib.source_remove(self.watch)
            self.watch = 0
        if self.dev is not None:
            try:
                self.dev.close()
            except OSError:
                pass
            self.dev = None
        self.gesture = None
        self.near_since = 0.0      # a tap still waiting for the sensor belongs to this dark spell only
        self.prox_release()

    def on_input(self, _fd, cond):
        if cond & (GLib.IOCondition.HUP | GLib.IOCondition.ERR):
            self.watch = 0
            self.stop()
            return False
        try:
            for ev in self.dev.read():
                self.handle(ev)
        except BlockingIOError:
            pass
        except OSError:
            self.watch = 0
            self.stop()
            return False
        return self.dev is not None

    def handle(self, ev):
        if ev.type == EV.EV_KEY and ev.code == EV.KEY_WAKEUP and ev.value == 1:
            self.count("key")
            self.prox_claim()          # the firmware saw a double tap during suspend
            self.try_wake("firmware double tap")
        elif ev.type == EV.EV_ABS and self.gesture is not None:
            r = self.gesture.feed(ev.code, ev.value, ev.timestamp())
            if r == "down":
                self.count("touches")
                self.prox_claim()
                f = self.gesture.fingers.get(self.gesture.slot)
                if f is not None:
                    GLib.timeout_add(int(SENSOR_HOLD_S * 1000), self.sensor_hold, self.gesture.slot, f[0])
            elif r is None and ev.code == EV.ABS_MT_TRACKING_ID and self.gesture.why:
                self.count("no", self.gesture.why)
            elif r == "double":
                self.count("doubles")
                self.try_wake("double tap")
            elif r == "tap":
                self.count("taps")
                st = self.screen_state()
                if st == "aod" or self.single():
                    self.try_wake("tap on " + ("the always-on view" if st == "aod" else "the dark screen"))

    def sensor_hold(self, slot, t_down):
        """SENSOR_HOLD_S after a finger landed: still down on the fingerprint sensor -> wake now (SENSOR_BOX)."""
        g = self.gesture
        if self.dev is None or g is None:
            return False
        f = g.fingers.get(slot)
        if f is None or f[0] != t_down:
            return False                       # lifted (a tap: the tap path wakes) or another touch on the slot
        # A holding hand/palm on the bezel (edge) must not block a thumb pressing the fingerprint sensor.
        other_non_edge = any(s != slot and not g._is_edge(fl) for s, fl in g.fingers.items())
        if other_non_edge:
            return False
        if on_sensor(f[3] / g.kx if f[3] is not None else None, f[4] / g.ky if f[4] is not None else None):
            self.try_wake("finger on the fingerprint sensor")
        return False

    # Proximity: claimed from the first finger down, released 2 s after the last one. Taps from
    # a pocket (sensor near) are ignored. No sensor or no answer counts as clear.
    def prox_proxy(self):
        if self.prox is None:
            self.prox = False
            try:
                self.prox = Gio.DBusProxy.new_for_bus_sync(
                    Gio.BusType.SYSTEM, Gio.DBusProxyFlags.NONE, None, "net.hadess.SensorProxy",
                    "/net/hadess/SensorProxy", "net.hadess.SensorProxy", None)
                self.prox.connect("g-properties-changed", self.on_prox)
            except GLib.Error as e:
                log("tap to wake: no sensor proxy:", e.message)
        return self.prox or None

    def on_prox(self, _proxy, changed, _invalid):
        if "ProximityNear" in changed.unpack():
            self.prox_t = time.monotonic()

    def prox_note(self):
        """For the wake line: the reading used and how fresh it is (a reading older than the claim is the cached
        value from the last claim)."""
        if not self.prox or not self.claim_t:
            return "proximity not claimed"
        near = "near" if self.prox_near() else "far"
        if self.prox_t >= self.claim_t:
            return "proximity %s, read %.2f s after the claim" % (near, self.prox_t - self.claim_t)
        return "proximity %s (unchanged since the claim)" % near

    def prox_claim(self):
        p = self.prox_proxy()
        if p is not None:
            if not self.claim_t:
                # Async, not on the main loop at every touch-down while dark (it was a 200 ms sync call), and counted as
                # claimed from the moment it is asked: a claim that answered late was never released, which left the
                # proximity sensor on (#145). A release for a claim that failed is harmless.
                self.claim_t = time.monotonic()
                p.call("ClaimProximity", None, Gio.DBusCallFlags.NONE, 1000, None, self._prox_done, "claim")
            if self.release_id:
                GLib.source_remove(self.release_id)
            self.release_id = GLib.timeout_add(2000, self.prox_timeout)

    def prox_timeout(self):
        self.release_id = 0       # the source ends by returning False
        return self.prox_release()

    def prox_release(self):
        if self.release_id:
            GLib.source_remove(self.release_id)
            self.release_id = 0
        if self.claim_t and self.prox:
            self.claim_t = 0.0
            self.prox.call("ReleaseProximity", None, Gio.DBusCallFlags.NONE, 1000, None, self._prox_done, "release")
        return False

    def _prox_done(self, proxy, res, what):
        try:
            proxy.call_finish(res)
        except GLib.Error as e:
            log("proximity %s: %s" % (what, e.message))

    def prox_near(self):
        p = self.prox
        if not p or not self.claim_t:
            return False
        has = p.get_cached_property("HasProximity")
        near = p.get_cached_property("ProximityNear")
        return bool(has and has.unpack() and near and near.unpack())

    def try_wake(self, kind="tap"):
        self.kind = kind
        now = time.monotonic()
        if now - self.last_wake < 1.5:
            log("tap to wake: %s dropped, %.1f s after the last wake" % (kind, now - self.last_wake))
            return
        # A claim younger than 0.25 s may not have had its first reading yet: wait for it.
        # For a deliberate press on the fingerprint sensor when proximity isn't reading near, wake immediately
        # (saves ~250 ms on every AOD/dark fingerprint unlock; a pocket still reads near and gets checked).
        if kind != "finger on the fingerprint sensor" or self.prox_near():
            if self.claim_t and now - self.claim_t < 0.25:
                GLib.timeout_add(int((0.25 - (now - self.claim_t)) * 1000) + 10, self.later_wake)
                return
        self.later_wake()

    def later_wake(self, recheck=False):
        now = time.monotonic()
        if self.dev is None or now - self.last_wake < 1.5:
            # The screen came on (or another wake went out) while this tap waited: the wait is over. Before 2026-11-14
            # near_since stayed set here, and every later tap was dropped as "already waiting" without a word until
            # phone-shell restarted (the owner's "tap to wake is unreliable": dark spells with taps and 0 wakes).
            self.near_since = 0.0
            return False
        if self.near_since and not recheck:
            if now - self.near_since < POCKET_HOLD_S + 0.5:
                return False      # a tap is already waiting for the sensor
            log("tap to wake: a stale proximity wait (%.1f s) cleared" % (now - self.near_since))
            self.near_since = 0.0
        verdict, self.near_since = pocket_step(self.prox_near(), self.near_since, now)
        if verdict == "wait":
            self.prox_claim()     # keep the sensor claimed while it is watched
            GLib.timeout_add(100, self.later_wake, True)
            return False
        if verdict == "ignore":
            log("tap to wake: %s ignored, proximity near for %.1f s (pocket; %s)" % (
                self.kind, POCKET_HOLD_S, self.prox_note()))
            self.count("pocket")
            self.near_since = 0.0
            return False
        log("tap to wake: %s, waking (%s%s)" % (self.kind, self.prox_note(), ", cleared after a wait" if recheck else ""))
        self.count("wakes")
        self.last_wake = now
        subprocess.Popen([POWER_KEY, "wake"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return False


class PanelRefresh:
    """Opt-in OLED "panel refresh" (Settings > Display). The BOE panel's RM692E5 driver has no
    compensation or refresh command (stock DT and driver checked 2026-10-16), so this can only
    even out the look of burn-in: it lights the parts of the panel that have aged less, so they
    age toward the worn parts. That uses up some panel life and cannot repair worn pixels.

    A full-screen OVERLAY surface with a cairo pattern, any touch stops it:
      check   flat 50% grey for up to 5 minutes, to see the burn-in and pick a mode
      middle  bars darker (worn): the middle lit, the status bar and pill bands black
      bars    bars lighter: the two bands lit, the middle black
    Automatic run (state file "on"): when the screen goes off while plugged in, at most once per
    20 h, for 30 minutes at half brightness; it stops on touch, the power key or unplugging.
    Nothing runs or is armed otherwise: the trigger is the screen-state file monitor that
    already exists. While it runs it holds an idle and sleep inhibitor (who=phone-panel-refresh)."""

    STATE = os.path.expanduser("~/.local/share/phone/panel-refresh.json")
    TOP, BOTTOM, RAMP = 44, 48, 8      # logical px: status bar band, pill band, soft edge
    RUN_S, CHECK_S, EVERY_S = 30 * 60, 5 * 60, 20 * 3600

    def __init__(self, app):
        self.app = app
        self.win = None
        self.mode = None
        self.inhibit = None
        self.saved = None
        self.timers = []
        self.auto = False

    def state(self):
        try:
            with open(self.STATE) as f:
                d = json.load(f)
            return d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            return {}

    def save(self, **kw):
        d = self.state()
        d.update(kw)
        try:
            os.makedirs(os.path.dirname(self.STATE), exist_ok=True)
            with open(self.STATE + ".tmp", "w") as f:
                json.dump(d, f)
            os.replace(self.STATE + ".tmp", self.STATE)
        except OSError as e:
            log("panel refresh state:", e)
        return d

    @staticmethod
    def plugged():
        try:
            for name in os.listdir("/sys/class/power_supply"):
                base = "/sys/class/power_supply/" + name
                with open(base + "/type") as f:
                    if f.read().strip() != "Battery":
                        continue
                with open(base + "/status") as f:
                    return f.read().strip() in ("Charging", "Full")
        except OSError:
            pass
        return False

    # -- triggers --

    def screen_off(self):
        """The screen just went off (power key or timeout). Start an automatic run if it is due."""
        if self.win is not None:
            self.stop("screen off")
            return
        if self.timers:
            return         # the file monitor reports one write more than once
        d = self.state()
        if d.get("on") is not True or not self.plugged() or time.time() - float(d.get("last", 0)) < self.EVERY_S:
            return
        self.hold()        # before bin/power-key's suspend, 2 s after the panel went off
        self.timers.append(GLib.timeout_add_seconds(4, self.auto_start))

    def auto_start(self):
        self.timers = []
        if TapWake.screen_state() != "off" or not self.plugged():
            self.release()
            return False
        self.start(self.state().get("mode", "middle"), auto=True)
        return False

    def request(self, m):
        # From Settings (home page host message): {op: "panel-refresh", on?, mode?, run?}
        kw = {k: m[k] for k in ("on", "mode") if k in m}
        if kw.get("mode") not in (None, "middle", "bars"):
            kw.pop("mode")
        if "on" in kw:
            kw["on"] = kw["on"] is True
        if kw:
            self.save(**kw)
        if m.get("run") in ("check", "middle", "bars"):
            self.start(m["run"])

    # -- running --

    def hold(self):
        if self.inhibit is None:
            try:
                self.inhibit = subprocess.Popen(
                    ["systemd-inhibit", "--what=idle:sleep", "--who=phone-panel-refresh",
                     "--why=Panel refresh", "--mode=block", "sleep", str(self.RUN_S + 120)],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except OSError as e:
                log("panel refresh inhibit:", e)

    def release(self):
        if self.inhibit is not None:
            try:
                self.inhibit.terminate()
                self.inhibit.wait(timeout=2)
            except Exception:
                pass
            self.inhibit = None

    def start(self, mode, auto=False):
        if self.win is not None or LayerShell is None:
            return
        if mode != "check" and not self.plugged():
            log("panel refresh: not plugged in, not starting")
            self.release()
            return
        self.mode, self.auto = mode, auto
        self.hold()
        if mode != "check":
            try:
                out = subprocess.run(["brightnessctl", "-c", "backlight", "get"], capture_output=True,
                                     text=True, timeout=3).stdout.strip()
                self.saved = out or None
                # half of the normal maximum (DBV 3515), not 50% of max_brightness (#376)
                subprocess.run(["brightnessctl", "-q", "-c", "backlight", "set", "1758"], timeout=3)
            except Exception as e:
                log("panel refresh brightness:", e)
        win = Gtk.Window(application=self.app, title="phone-panel-refresh")
        win.add_css_class("refresh")
        LayerShell.init_for_window(win)
        LayerShell.set_layer(win, LayerShell.Layer.OVERLAY)
        LayerShell.set_namespace(win, "phone-panel-refresh")
        for e in (LayerShell.Edge.TOP, LayerShell.Edge.BOTTOM, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(win, e, True)
        LayerShell.set_exclusive_zone(win, -1)
        LayerShell.set_keyboard_mode(win, LayerShell.KeyboardMode.NONE)
        area = Gtk.DrawingArea()
        area.set_hexpand(True)
        area.set_vexpand(True)
        area.set_draw_func(self.draw)
        tap = Gtk.GestureClick()
        tap.connect("pressed", lambda *_: self.stop("touch"))
        area.add_controller(tap)
        win.set_child(area)
        self.win = win
        if auto:
            hypr("dpms", "on")
        win.present()
        self.timers.append(GLib.timeout_add_seconds(self.CHECK_S if mode == "check" else self.RUN_S,
                                                    lambda: self.stop("time") or False))
        if mode != "check":
            self.timers.append(GLib.timeout_add_seconds(60, self.watch_plug))
            self.save(last=time.time())
        log("panel refresh: start", mode, "auto" if auto else "manual")

    def watch_plug(self):
        if self.win is None:
            return False
        if not self.plugged():
            self.stop("unplugged")
            return False
        return True

    def stop(self, why):
        if self.win is None:
            return
        for t in self.timers:
            try:
                GLib.source_remove(t)
            except Exception:
                pass
        self.timers = []
        win, self.win = self.win, None
        if self.auto and why != "screen off":
            hypr("dpms", "off")        # back to how it was: the screen is off and locked
        win.destroy()
        if self.saved:
            subprocess.Popen(["brightnessctl", "-q", "-c", "backlight", "set", self.saved],
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.saved = None
        self.release()
        log("panel refresh: stop,", why)

    def draw(self, _area, cr, w, h):
        if self.mode == "check":
            cr.set_source_rgb(0.5, 0.5, 0.5)
            cr.paint()
            return
        cr.set_source_rgb(0, 0, 0)
        cr.paint()
        lit_bars = self.mode == "bars"
        # vertical luminance profile: 1 = lit; soft ramps so no new hard edge is aged in
        grad = cairo.LinearGradient(0, 0, 0, h)
        top, bot, r = self.TOP / h, (h - self.BOTTOM) / h, self.RAMP / h
        a, b = (1, 0) if lit_bars else (0, 1)
        for off, v in ((0, a), (top - r / 2, a), (top + r / 2, b), (bot - r / 2, b), (bot + r / 2, a), (1, a)):
            grad.add_color_stop_rgb(max(0, min(1, off)), v, v, v)
        cr.set_source(grad)
        cr.paint()


class Shell(Gtk.Application):
    def __init__(self):
        super().__init__(application_id="phone.shell")

    def do_activate(self):
        if self.get_windows() or getattr(self, "dark_wait", None):
            return
        if not vblank_ready():
            # Started with the panel off (a restart or crash at night): build nothing until it is
            # lit, or every WebKit view would render at 60 Hz for the life of this process (see
            # vblank_ready). Tap to wake still works; the power key or any `hypr dpms on` ends it.
            log("panel is off: the views wait for the screen (else WebKit runs them at 60 Hz)")
            self.hold()      # no windows yet, keep the application alive
            self.tapwake = TapWake()
            self.dark_mon = None
            try:
                self.dark_mon = Gio.File.new_for_path(SCREEN_STATE).monitor_file(Gio.FileMonitorFlags.NONE, None)
                self.dark_mon.connect("changed", lambda *_: self.dark_check())
            except GLib.Error as e:
                log("screen watch:", e)
            self.dark_wait = GLib.timeout_add_seconds(2, self.dark_check, True)   # `hypr dpms on` writes no state
            return
        self.build()

    def dark_check(self, from_timer=False):
        if not getattr(self, "dark_wait", None):
            return False
        if not vblank_ready():
            return True
        if not from_timer:
            GLib.source_remove(self.dark_wait)
        self.dark_wait = None
        if self.dark_mon:
            self.dark_mon.cancel()
        log("screen is lit, building the views")
        self.build()
        self.release()
        return False

    def build(self):
        # The pages size their own text (--text-scale, theme.css). Without this pin WebKitGTK also turned GTK's
        # text-scaling-factor (Settings > Text size) into a device scale: at 130% on Largest the home page was 246 CSS px
        # wide in a 320 px window (dpr 5.2, not 4) and the icons overlapped (issue #1442, scale lane 2026-11-18).
        Gtk.Settings.get_default().set_property("gtk-xft-dpi", 96 * 1024)
        # Classic, not overlay, scrollbars (board #169, 2026-11-21). WebKitGTK animates overlay scrollbars on a fixed 60 Hz
        # WebCore timer: a fade-in on every scroll and a fade-out that starts 2 s later and runs 3 s (ScrollbarsControllerGeneric,
        # 2.54), also when a scroller first overflows. scrollbar-width: none only makes them zero-thick, so the timer still ran
        # and the compositor drew 60 frames a second with nothing moving (3 s after each Settings page load, 16 ms gaps in back
        # swipes and flicks at 120 Hz). Classic scrollbars have no timer; the pages hide them (scrollbar-width: none) and
        # SCROLLBAR_CSS hides them in frames that do not.
        Gtk.Settings.get_default().set_property("gtk-overlay-scrolling", False)
        configure_webkit_memory()
        add_api_token_cookie()
        provider = Gtk.CssProvider()
        provider.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION)
        # The theme's colors for the native bars, loaded after the defaults above.
        self.theme_provider = Gtk.CssProvider()
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(), self.theme_provider, Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION + 1)
        self.theme_key = None
        self.home_window()
        if getattr(self, "tapwake", None) is None:
            self.tapwake = TapWake()    # idle until bin/power-key or bin/aod says the screen is off
        if getattr(self, "panel_refresh", None) is None:
            self.panel_refresh = PanelRefresh(self)     # opt-in, Settings > Display
        if getattr(self, "motion_setting", None) is None:
            self.motion_setting = MotionSetting()
        if getattr(self, "touch_grant", None) is None:
            self.touch_grant = TouchGrant()
        if LayerShell is not None and LayerShell.is_supported():
            self.nav_bar()
            # Back from either edge, as on Android (left only 2026-10-19 to 2026-10-29, as on iOS).
            self.edges = [BackEdge(self, "left"), BackEdge(self, "right")]
            # Corner swipe to the assistant (#179): made after the bar so they stack on it; mapped by corners_sync
            self.corners = [CornerZone(self, "left"), CornerZone(self, "right")]
            self.corner_setting = CornerSetting(self)
            self.pip = PipGrip(self)
            vkbd()   # create the Back keyboard now, not on the first swipe
            self.overlay = OverlayHost(self, self.home_view)
            self.hang = HangMonitor(self.home_view)      # the overlay shares the home view's web process
            if getattr(self, "input_census", None) is None:
                self.input_census = InputCensus(self)     # #805 probe (issue #918), off until its trigger file
            self.gpu_watch = None
            if gpuwatch is not None:
                try:
                    self.gpu_watch = GpuRecoverWatch(self.hang)
                except Exception as e:
                    log("gpu recover watch:", e)
            self.status = StatusBar(self, self.overlay)
            self.motion_ctl = None
            if motion_mod is not None:
                try:
                    layer = None     # motion.LayerProxy: the drawing runs in shell/motiond.py (its own main thread)
                    self.motion_ctl = motion_mod.MotionController(
                        self, layer, hypr_sock_json, hypr_lua, log, os.environ.get("XDG_RUNTIME_DIR", "/tmp"),
                        STATUS_HEIGHT, NAV_HEIGHT, WS_OFF, WS_ANIM)
                except Exception as e:
                    log("motion layer:", e)
            self.apply_theme()
            self.watch_theme()
            # The shell starts on the home workspace; watch_workspaces corrects this as soon as it
            # can ask Hyprland. (It was True: a boot where the first query failed kept the app pill bar
            # over the lock screen, issue #363.)
            self.set_native(getattr(self, "native", False))
            mark_hosted()
        else:
            log("layer shell is not available; needs LD_PRELOAD=/usr/lib/libgtk4-layer-shell.so. "
                "No nav pill, edge strip or overlay (trays, banners, HUDs).")

    def watch_theme(self):
        # The bar colours follow the theme when settings.json or a theme file changes (#145: apply_theme ran every 30 s
        # for ever, screen off included, reading settings.json and the theme CSS each time). settings.json is replaced
        # by a rename: a file monitor watches the name, so it sees that too.
        self.theme_mons, self.theme_soon = [], 0
        for path, folder in ((SETTINGS, False), (THEMES, True)):
            try:
                g = Gio.File.new_for_path(path)
                m = (g.monitor_directory if folder else g.monitor_file)(Gio.FileMonitorFlags.NONE, None)
                m.connect("changed", self.theme_changed)
                self.theme_mons.append(m)
            except GLib.Error as e:
                log("theme watch %s: %s" % (path, e.message))

    def theme_changed(self, *_):
        if not self.theme_soon:
            self.theme_soon = GLib.timeout_add(300, self.theme_now)

    def theme_now(self):
        self.theme_soon = 0
        self.apply_theme()
        return False

    def apply_theme(self):
        bg, text = theme_colors()
        if (bg, text) != self.theme_key:
            self.theme_key = (bg, text)
            self.theme_text = text
            css = ("window.nav, window.sbar { background-color: %s; } window.nav.ghost, window.nav.fs { background-color: rgba(0, 0, 0, 0.004); } "
                   ".sbar-time, .sbar-pct { color: %s; }" % (bg, text)).encode()
            try:
                self.theme_provider.load_from_data(css)
            except Exception as e:
                log("theme css:", e)
            if getattr(self, "status", None):
                self.status.set_colors(text, bg)
            if getattr(self, "hide_icon", None):
                self.hide_icon.queue_draw()
        return True

    def on_home_message(self, _manager, value):
        try:
            m = json.loads(value.to_string())
        except (ValueError, AttributeError):
            return
        if m.get("op") == "panel-refresh":
            self.panel_refresh.request(m)
            return
        if m.get("op") == "lock":
            # The home page shows or hides its lock screen (app.js tellHostLock).
            v = bool(m.get("v"))
            if v != getattr(self, "home_locked", None):
                self.home_locked = v
                log("lock screen:", "shown" if v else "hidden")
                self.on_locked(v)
            # bin/aod waits for this after a power key lock: no "1" in time means the page is stuck,
            # then the panel goes off anyway and the shell restarts (issue #500)
            try:
                with open(LOCK_SHOWN, "w") as f:
                    f.write("1" if v else "0")
            except OSError:
                pass
            ov = getattr(self, "overlay", None)
            if ov is not None and ov.locked != v:
                ov.locked = v
                ov.js("window.__tray && __tray.locked && __tray.locked(%s)" % ("true" if v else "false"))
            return
        if m.get("op") == "camera-view":
            self.camera_view_op(m)
            return
        if m.get("op") == "frame-activate":
            self.frame_activate()
            return
        if m.get("op") == "lock-drawn":
            # The page's frame with the always-on view ("aod") or the lock screen ("lock") went out (app.js
            # tellHostDrawn): bin/aod and bin/power-key change the brightness only then (lock3 lane, 2026-10-22)
            try:
                with open(LOCK_DRAWN, "w") as f:
                    f.write(str(m.get("v") or ""))
            except OSError:
                pass
            return
        if m.get("op") == "osk":
            # The page focused a text field by itself (an agent chip, a new thread): a script
            # focus does not raise squeekboard the way a tap does, so the page asks for it.
            self.show_osk() if m.get("show") else self.hide_osk()
            return
        if m.get("op") == "osk-over":
            # Search (search.js) is open or being pulled: the keyboard covers the home window instead of
            # shrinking it, see fit_home (2026-10-21).
            self.set_home_kb_over(bool(m.get("on")))
            return
        if m.get("op") == "kb-away":
            # app.js: an app inside the page or Settings closes with the keyboard up (2026-10-21, issue #488).
            # With blur set (2026-10-21, issue #542) a text field on home just let go: the window only grows,
            # phone-osk hides itself.
            self.kb_away(hide=not m.get("blur"))
            return
        if m.get("op") == "kb-stay":
            # app.js: a text field took focus again right after a blur's kb-away (issue #542): the keyboard
            # stays, so home shrinks above it again at once instead of after KB_BLUR_END_MS.
            if getattr(self, "kb_away_blur", False):
                self.kb_away_clear()
                if getattr(self, "osk_visible", False):
                    self.fit_soon(30)
            return
        if m.get("op") == "refresh-busy":
            # A motion on the page outlasts the touch hold (livewall.js moments): see refresh_busy.
            refresh_busy("home", m.get("secs"))
            return
        ctl = getattr(self, "motion_ctl", None)
        if m.get("op") == "motion-prep" and ctl is not None:
            ctl.prep(str(m.get("cls") or ""), m.get("icon"), m.get("rect"))
            return
        if m.get("op") == "motion-close" and ctl is not None:
            ctl.close_tracked(m, THUMBS)
            return
        if m.get("op") == "motion-ready" and ctl is not None:
            ctl.page_ready()
            return
        if m.get("op") == "launch-cancel" and ctl is not None:
            ctl.cancel_launch()         # the home pill on the page during an icon launch (issue #564)
            return
        if m.get("op") == "motion-pageclose" and ctl is not None:
            ctl.page_close(m)
            return
        if m.get("op") == "motion-pagecap" and ctl is not None:
            ctl.page_capture(m)         # the pill of an app inside the page: copy it now (issue #845)
            return
        if m.get("op") == "web-app":
            _web["open"] = bool(m.get("open"))    # its card joins the quick switch's stack (stack_clients)
            return
        if m.get("op") == "quick-switch":
            # A sideways swipe on the pill of an app inside the page: the same stack and walk as a window app's pill
            # (step 1: the finger went right, the app before it). Its picture from the touch-down copy (page_capture)
            # becomes the home page's, so a swipe back to it slides that in rather than a plain card.
            plan = qs_plan()
            if plan and ctl is not None and plan["cur"].get("class") == "phone.shell":
                pc = getattr(ctl, "page_cap", None)
                if pc and pc.get("state") == "ok" and pc.get("path"):
                    ctl.pics[plan["cur"]["address"]] = pc["path"]
            switch_app(1 if (m.get("step") or 0) > 0 else -1)
            return
        if m.get("op") == "motion-cardrect" and ctl is not None:
            ctl.card_rect(m)
            return
        if m.get("op") == "motion-card" and ctl is not None:
            if not ctl.open_card(m, THUMBS):         # no window: the page's own card zoom is gone, so plain focus
                post_api_bg("/api/windows/focus", {"id": m.get("addr")}, origin=True)
            return
        if m.get("op") == "launch":
            # App launch (app.js launchFx), sent once the launch ghost covers the screen; bg: its colour;
            # bar: a web app's last page colour, for the status bar until its window has focus.
            # motion: the shell draws the open (shell/motion.py) from the icon spec the page sends.
            if isinstance(m.get("motion"), dict) and ctl is not None and m.get("on", True):
                if ctl.launch(m["motion"]) and ctl.launch_ctx is not None:
                    self.launch_input(True)
            elif not m.get("on", True) and ctl is not None:
                ctl.give_up()
            self.prelaunch(bool(m.get("on", True)), m.get("bg"), m.get("wait"), m.get("bar"))
            return
        ov = getattr(self, "overlay", None)
        if ov is None or m.get("op") != "pull":
            return
        phase = m.get("phase")
        dx, dy = float(m.get("dx", 0)), float(m.get("dy", 0))
        if phase == "begin":
            # Same path as a finger on the top strip, always the notification shade.
            ov.on_begin(None, 0, 0)
            ov.on_update(None, dx, dy)
        elif phase == "move":
            ov.on_update(None, dx, dy)
        elif phase == "end":
            ov.on_end(None, dx, dy, cancelled=bool(m.get("cancelled")))

    def on_home_close_request(self, _win):
        log("home: close request refused (the home screen stays)")
        return True

    def home_window(self):
        win = Gtk.ApplicationWindow(application=self, title="Phone")
        # The home page talks to this host too: a pull down anywhere on the home screen
        # drives the notification shade like the top-edge strip does (on_home_message).
        manager = WebKit.UserContentManager()
        manager.register_script_message_handler("host", None)
        manager.connect("script-message-received::host", self.on_home_message)
        manager.add_style_sheet(scrollbar_style())     # in-page apps too: no classic scrollbar in a frame that keeps its own
        if motion_mod is not None:      # app.js: the shell draws the app open and close motion (shell/motion.py)
            manager.add_script(WebKit.UserScript.new("window.__phoneMotion = true;", WebKit.UserContentInjectedFrames.TOP_FRAME,
                                                     WebKit.UserScriptInjectionTime.START, None, None))
        ctx = web_context_with_memory_limit()
        if ctx is not None:
            view = WebKit.WebView(web_context=ctx, network_session=WebKit.NetworkSession.get_default(),
                                  user_content_manager=manager)
        else:
            view = WebKit.WebView(user_content_manager=manager)
        self.home_view = view
        self.home_win = win
        # The home screen never closes. A close request (hyprctl closewindow on its address: a test that closed "the
        # active window" while home was in front) destroyed it on 2026-11-07, about 19:17 to 19:21, and left a black
        # home with its page still running and phone-shell up. phone-shell never closes it itself (it quits with
        # the service), so every close request is refused and logged.
        win.connect("close-request", self.on_home_close_request)
        reload_when_crashed(view)
        # A long press is a phone gesture here, never WebKit's Back/Reload/Inspect menu.
        view.connect("context-menu", lambda *_: True)
        block_pinch(view)
        s = view.get_settings()
        s.set_enable_developer_extras(True)
        s.set_enable_smooth_scrolling(os.environ.get("PHONE_SMOOTH_SCROLL", "1") != "0")   # diagnostic switch (frame tail after taps)
        s.set_javascript_can_access_clipboard(True)
        s.set_enable_back_forward_navigation_gestures(False)
        full_frame_rate(s)

        def retry(*_):
            GLib.timeout_add(1000, lambda: view.load_uri(home_url()) and False)
            return True

        view.connect("load-failed", retry)
        view.load_uri(home_url())
        # The camera viewfinder sits under the page (Gtk.Overlay) and is hidden until the Camera app asks for it;
        # the page alone sizes the window (set_measure_overlay), so nothing changes while it is off.
        self.camera_view = None
        if cameraview is not None:
            try:
                self.camera_view = cameraview.CameraView(self.on_camera_view_state)
            except Exception as e:
                log("camera view: not created:", e)
        if self.camera_view is not None:
            self.camera_view.set_visible(False)
            ov = Gtk.Overlay()
            ov.set_child(self.camera_view)
            ov.add_overlay(view)
            ov.set_measure_overlay(view, True)
            win.set_child(ov)
            # a page (re)load drops any view the old page asked for
            view.connect("load-changed", lambda _v, ev: ev == WebKit.LoadEvent.STARTED and self.camera_view_stop("page load"))
        else:
            win.set_child(view)
        # Tiled, not fullscreen: Hyprland draws fullscreen windows over the
        # nav bar. With no gaps a lone tiled window fills the screen anyway.
        win.maximize()
        win.present()

    def nav_bar(self):
        bar = Gtk.ApplicationWindow(application=self, title="phone-nav")
        bar.add_css_class("nav")
        LayerShell.init_for_window(bar)
        # TOP, so the keyboard (also TOP, mapped later) covers it; OVERLAY only over a fullscreen
        # window (set_over_fullscreen, see BackEdge)
        LayerShell.set_layer(bar, LayerShell.Layer.TOP)
        LayerShell.set_namespace(bar, "phone-nav")
        for edge in (LayerShell.Edge.BOTTOM, LayerShell.Edge.LEFT, LayerShell.Edge.RIGHT):
            LayerShell.set_anchor(bar, edge, True)
        LayerShell.auto_exclusive_zone_enable(bar)  # the "ghost" state: see set_nav_mode
        bar.set_default_size(-1, NAV_HEIGHT)

        pill = Gtk.Box(halign=Gtk.Align.CENTER, valign=Gtk.Align.CENTER)
        pill.add_css_class("pill")
        area = Gtk.Box()
        area.set_hexpand(True)
        area.set_vexpand(True)
        # With the keyboard up: a spacer on the left keeps the pill centered, and a chevron button
        # on the right hides the keyboard (44 px target).
        self.nav_spacer = Gtk.Box()
        self.nav_spacer.set_size_request(44, 1)
        self.nav_spacer.set_visible(False)
        area.append(self.nav_spacer)
        area.append(pill)
        pill.set_hexpand(True)
        self.nav_pill = pill
        self.hide_btn = Gtk.Button()
        self.hide_btn.add_css_class("nav-hide")
        self.hide_btn.set_size_request(44, 44)
        self.hide_btn.set_visible(False)
        self.hide_btn.set_can_focus(False)
        self.hide_btn.set_focus_on_click(False)
        if cairo is not None:
            icon = Gtk.DrawingArea()
            icon.set_content_width(44)
            icon.set_content_height(44)
            icon.set_draw_func(self.draw_hide_icon)
            self.hide_btn.set_child(icon)
            self.hide_icon = icon
        # On home the window grows under the keyboard before it goes (kb_away, 2026-10-21, issue #542): the
        # chevron hid it first and Hyprland's grey showed below the shrunk window until WebKit drew the new size.
        self.hide_btn.connect("clicked", lambda *_: (haptic("tick"),
                                                     self.kb_away() if getattr(self, "ws", "1") == "1" else self.hide_osk()))
        area.append(self.hide_btn)
        bar.set_child(area)

        drag = Gtk.GestureDrag()
        drag.connect("drag-begin", self.on_drag_begin)
        drag.connect("drag-update", self.on_drag_update)
        drag.connect("drag-end", self.on_drag_end)
        drag.connect("cancel", self.on_drag_cancel)
        area.add_controller(drag)

        self.bar = bar
        mon = Gdk.Display.get_default().get_monitors().get_item(0)
        self.screen_h = mon.get_geometry().height if mon else 1005
        self.timer = None
        self.fired = False
        self.reveal_drag = self.nav_down = False
        self.immersive = self.revealed = False     # see set_native and reveal
        self.focus_fs = self.focus_game = False
        self.reveal_id = 0
        self.nav_mode = None
        self.theme_text = "#EDEDEA"
        self.set_nav_mode("ghost")
        bar.present()
        self.watch_workspaces()
        self.watch_webcolors()
        self.watch_osk()
        self.watch_screen()

    def draw_hide_icon(self, _area, cr, w, h):
        # chevron pointing down, 14 x 8 px, centered in the 44 px target
        r, g, b = _hex(self.theme_text)
        cr.set_source_rgba(r, g, b, 0.9)
        cr.set_line_width(2.2)
        cr.set_line_cap(cairo.LINE_CAP_ROUND)
        cr.set_line_join(cairo.LINE_JOIN_ROUND)
        cx, cy = w / 2.0, h / 2.0
        cr.move_to(cx - 7, cy - 3.5)
        cr.line_to(cx, cy + 3.5)
        cr.line_to(cx + 7, cy - 3.5)
        cr.stroke()

    def set_nav_mode(self, mode):
        """phone-nav is mapped for the whole session, in one of three looks:
          full   in an app: the 28 px pill bar, exclusive zone = its height
          kb     keyboard up (any workspace, home included): 44 px bar with the hide-keyboard button
          ghost  home screen, no keyboard: still mapped but invisible, no input, zone = its height
        Staying mapped is deliberate: the compositor stacks exclusive zones in the order the
        surfaces were mapped, so a bar that is mapped before squeekboard's surface keeps the
        very bottom and the keyboard sits above it (see watch_osk, check_osk_stacking).
        Over a full screen app or game (Shell.immersive) two more:
          imm    no pill, zone 0, only the bottom IMM_EDGE px take touch (a swipe there reveals)
          peek   the pill shown for REVEAL_S after that swipe, zone 0, the usual gestures"""
        if mode == self.nav_mode:
            return
        self.nav_mode = mode
        bar = self.bar
        kb, ghost = mode == "kb", mode == "ghost"
        for w, show in ((self.nav_spacer, kb), (self.hide_btn, kb), (self.nav_pill, mode not in ("ghost", "imm"))):
            w.set_visible(show)
        if ghost:
            bar.add_css_class("ghost")
        else:
            bar.remove_css_class("ghost")
        # ghost keeps its zone too (applaunch 2026-10-19): app windows keep one size across switches;
        # the floating home window is not affected by it
        if mode in ("imm", "peek"):
            LayerShell.set_exclusive_zone(bar, 0)
        else:
            LayerShell.auto_exclusive_zone_enable(bar)
        bar.set_default_size(-1, NAV_KB_HEIGHT if kb else NAV_HEIGHT)
        self.nav_input("thin" if mode == "imm" else not ghost or getattr(self, "launch_live", False))

    def launch_input(self, on):
        # An icon launch on the motion layer (issue #564): the invisible bar on home takes touch too until the
        # layer is gone (MotionController.on_event), so a home swipe reaches the native pill (on_drag_begin,
        # cancel_drag) whichever workspace is in front when it starts. A swipe that began as the app's workspace came
        # in went to the app window under the bar, before set_native gave the bar its input (2026-10-22).
        self.launch_live = on
        if on:
            if getattr(self, "launch_input_id", 0):
                GLib.source_remove(self.launch_input_id)
            self.launch_input_id = GLib.timeout_add(8000, self.launch_input, False)
        elif getattr(self, "launch_input_id", 0):
            GLib.source_remove(self.launch_input_id)
            self.launch_input_id = 0
        if self.nav_mode == "ghost":
            self.nav_input(on)
        return False

    def nav_input(self, on):
        # ghost: an empty input region, so touches reach the home page under the invisible bar
        # "thin" (imm mode): only the bottom IMM_EDGE px, so the rest of the bar's area goes to the game
        if not on and getattr(self, "tracking", False):
            return      # the pill drag went home and still owns the finger; on_drag_end applies it
        def apply():
            surface = self.bar.get_surface()
            if surface is not None and cairo is not None:
                try:
                    if on == "thin":
                        region = cairo.Region(cairo.RectangleInt(0, max(0, NAV_HEIGHT - IMM_EDGE), 8192, 8192))
                    else:
                        region = cairo.Region(cairo.RectangleInt(0, 0, 8192, 8192)) if on else cairo.Region()
                    surface.set_input_region(region)
                except Exception as e:
                    log("nav input region:", e)
            return False
        apply()
        if not self.bar.get_mapped():
            self.bar.connect("map", lambda *_: apply() and False)

    def ev_ms(self, g):
        # The touch event's own time (ms, the compositor's clock) for the finger speed. The time this thread got to
        # the event was wrong after a stall: a first update that came late made a flick look slow (2026-10-22).
        t = g.get_current_event_time() if g is not None and getattr(self, "ev_clock", False) else 0
        return float(t) if t else GLib.get_monotonic_time() / 1000.0

    def on_drag_begin(self, g, _x, _y):
        self.fired = False
        self.pause_early = False
        self.anchor = None
        # The touch-down is the first speed sample, in event time (2026-10-22, motion lane): with an empty list the
        # first update's speed read 0, and when this thread was late (the capture below) the first update of a
        # flick already came past TRACK_PX: the flick became a tracked drag whose card never switched home in 3
        # of 4 synthetic flicks (port/tools/perf/motionprobe.sh). One clock per gesture: event time if it has one.
        self.ev_clock = bool(g.get_current_event_time())
        self.samples = [(self.ev_ms(g), 0.0)]
        self.xsamples = [(self.samples[0][0], 0.0)]    # sideways, for the quick switch slide's fling
        self.qs_slide, self.qs_tried = None, False
        self.nav_down = True
        # Full screen app or game with the pill hidden: this swipe shows the pill first (on_drag_update).
        self.reveal_drag = self.nav_mode == "imm"
        self.reveal_done = False
        self.tracking = False
        # An icon launch still on the motion layer (issue #564): a swipe up takes it back into the icon (iOS), it is
        # not a close of the app (whose picture would be the layer's own frame).
        ctl = getattr(self, "motion_ctl", None)
        self.cancel_drag = bool(ctl is not None and not self.reveal_drag and ctl.launching())
        if self.cancel_drag:
            return
        # The height now: a game turns the screen sideways (450 px instead of 1005), and the switcher and
        # escape thresholds are fractions of it.
        mon = Gdk.Display.get_default().get_monitors().get_item(0)
        h = mon.get_geometry().height if mon else 0
        if h > 0:
            self.screen_h = h
        # No screencopy here: a grab at touch-down stalled the first frame of a flick home by 55 ms
        # (motion-native, 2026-10-16). The picture is taken when a slow drag starts tracking.
        # Since applaunch 2026-10-19 the close motion needs the app's picture at the lift, so it is taken
        # here after all (shell/motion.py; the flick's first frame is the layer's own, drawn from it).
        self.qs_plan0 = None
        if getattr(self, "native", False) and not self.reveal_drag and getattr(self, "motion_ctl", None) is not None:
            self.motion_ctl.capture_start()
            # the apps a swipe along the bar brings in, read now so the slide has their pictures from its first frame
            # (2026-11-27: read at the slide's start, the incoming app was a plain grey card for its first frames)
            self.qs_plan0 = qs_plan()
            if self.qs_plan0:
                self.motion_ctl.preload(qs_target(self.qs_plan0, 1), qs_target(self.qs_plan0, -1))
        if getattr(self, "native", False) and not self.reveal_drag and getattr(self, "pip", None) is not None:
            self.pip_arm()              # a web app's playing video may float when this gesture leaves it (#35)

    def page_has_pill(self):
        # The tracked pill needs window.phonePill in shell/ui/app.js; until that page is deployed the
        # pill keeps the plain rules. Read once a slow drag starts (not at touch-down), then cached.
        now = time.monotonic()
        if not getattr(self, "pill_ok", False) and now - getattr(self, "pill_checked", -60.0) > 30:
            self.pill_checked = now      # a missing hook is looked for again at most every 30 s
            try:
                with open(os.path.expanduser("~/phone/shell/ui/app.js")) as f:
                    self.pill_ok = "window.phonePill" in f.read()
            except OSError:
                self.pill_ok = False
        return getattr(self, "pill_ok", False)

    def pill_js(self, js):
        try:
            self.home_view.evaluate_javascript(js, -1, None, None, None, None)
        except Exception:
            pass

    def open_switcher(self):
        # Home screen first, then ask its page to open the app switcher.
        self.fired = True
        self.timer = None
        if getattr(self, "tracking", False):
            # The page or the layer shows it already; the lift commits it (phonePill end "switcher"). Armed now:
            # a tick (Android) and, on the motion layer, the app before this one comes in beside the card (iOS).
            haptic("tick")
            if getattr(self, "motion_track", False):
                self.motion_ctl.track_peek(prev_app())
            return False
        haptic("thud")
        self.hide_osk()
        go_home_now()
        post_api_bg("/api/switcher", timeout=2)
        return False

    def cancel_timer(self):
        if self.timer:
            GLib.source_remove(self.timer)
            self.timer = None

    def on_drag_update(self, _g, dx, dy):
        # iPhone feel: a quick flick up goes home (on release). A slow drag up that pauses
        # (PAUSE_MS with the finger moving under 6 px) once it is past PAUSE_FRAC of the
        # screen height opens the switcher; so does a slow drag past 45% of the height. A
        # fast drag never opens it, however far it goes.
        xs = getattr(self, "xsamples", None)
        if xs is not None:
            xs.append((self.ev_ms(_g), dx))
            while len(xs) > 2 and xs[-1][0] - xs[0][0] > 90:
                xs.pop(0)
        if getattr(self, "qs_slide", None) is not None:
            self.motion_ctl.slide_move(dx)            # the quick switch slide has this drag (qs_end at the lift)
            return
        if getattr(self, "tracking", False):
            if getattr(self, "motion_track", False):
                self.motion_ctl.track_move(dx, dy)        # the card is on the motion layer (shell/motion.py)
            else:
                self.pill_js("phonePill('move',%d,%d)" % (dx, dy))
        now = self.ev_ms(_g)
        self.samples.append((now, dy))
        while len(self.samples) > 2 and now - self.samples[0][0] > 90:
            self.samples.pop(0)
        v_long, v_now = self.pause_speeds(now)
        if (self.fired and getattr(self, "tracking", False) and getattr(self, "pause_early", False)
                and v_now > PAUSE_FAST):
            # Launcher3: a fast move after a slow-down pause unpauses (the lift then goes home or back, not recents)
            self.fired = False
            self.pause_early = False
            self.anchor = None
            self.cancel_timer()
            if getattr(self, "motion_track", False):
                self.motion_ctl.track_peek(None, on=False)
        if self.fired and getattr(self, "tracking", False) and -dy < self.screen_h * PAUSE_FRAC * 0.6:
            # Back down near the bar after recents armed: the lift goes into the app, not the switcher (iOS,
            # Android); the next card goes out again, and a new pause higher up arms again.
            self.fired = False
            self.anchor = None
            if getattr(self, "motion_track", False):
                self.motion_ctl.track_peek(None, on=False)
        if self.fired:
            return
        if getattr(self, "cancel_drag", False):
            if -dy > CANCEL_PX and -dy > abs(dx):
                self.fired = True
                self.motion_ctl.cancel_launch()
            return
        if self.reveal_drag:
            up = -dy
            if not self.reveal_done:
                if up > REVEAL_PX and up > abs(dx):
                    self.reveal_done = True
                    self.reveal()
                return
            # The same swipe carried on: a hold past PAUSE_FRAC opens the switcher; a long one goes home
            # at the lift (on_drag_end). A short one only showed the bars, as before.
            if up < self.screen_h * PAUSE_FRAC or up < abs(dx):
                self.anchor = None
                self.cancel_timer()
            elif self.anchor is None or ((dx - self.anchor[0]) ** 2 + (dy - self.anchor[1]) ** 2) ** 0.5 > 6:
                self.anchor = (dx, dy)
                self.cancel_timer()
                self.timer = GLib.timeout_add(PAUSE_MS, self.open_switcher)
            return
        # Sideways along the pill in an app (iOS, Android): the app slides with the finger and the one beside it
        # comes in (motion.py's slide; board task #25). Before this nothing moved until the lift. Decided once per
        # drag: a drag that went up first stays a home / switcher drag.
        if (not self.qs_tried and not self.tracking and self.native and abs(dx) > QS_TRACK_PX
                and abs(dx) > 1.5 * abs(dy) and getattr(self, "motion_ctl", None) is not None
                and not getattr(self, "osk_visible", False)):
            self.qs_tried = True
            plan = getattr(self, "qs_plan0", None) or qs_plan()
            if plan and self.motion_ctl.slide_start(qs_target(plan, 1), qs_target(plan, -1)):
                self.qs_slide = plan
                self.anchor = None
                self.cancel_timer()
                self.motion_ctl.slide_move(dx)
                return
        elif abs(dy) > QS_TRACK_PX:
            self.qs_tried = True
        t0, y0 = self.samples[0]
        speed = abs(dy - y0) / max(1.0, now - t0)       # px per ms over the last ~90 ms
        up = -dy
        # iOS: a slow drag up shrinks the app into its switcher card under the finger. Show home and let
        # the page draw the card (app.js window.phonePill); the rules below still decide at the lift.
        # With the keyboard up the keyboard goes first, as on iOS and Android (it used to block tracking).
        if (self.native and not self.tracking
                and up > TRACK_PX and up > abs(dx) and speed < TRACK_SPEED and self.page_has_pill()):
            self.tracking = True
            # With the motion layer the keyboard stays until home is in front (the workspace event hides it):
            # hidden here, the app resized in view under the finger before the layer covered it (applaunch).
            if getattr(self, "osk_visible", False) and getattr(self, "motion_ctl", None) is None:
                self.hide_osk()
            # applaunch 2026-10-20: the motion layer carries the card from here (the page's switcher entry
            # showed 3 frames of plain grid and 3 dark ones after the switch: late WebKit frames on unhide);
            # home comes in under the layer. Without the app's picture yet, the page's card as before.
            self.motion_track = bool(getattr(self, "motion_ctl", None) is not None and self.motion_ctl.track_start())
            if self.motion_track:
                self.motion_ctl.track_move(dx, dy)     # the card's switcher picture: motion.py begin_track (keep_thumb)
            else:
                # A fresh switcher picture of this app (grim -T of the window, in the server). Only here: in a tracked drag
                # grim -T renders the window again inside Hyprland (13-16 ms of its main thread) and grim encodes a JPEG,
                # a 21-34 ms frame 50 to 160 ms into the drag (issue #897, flipwho 2026-11-03).
                post_api_bg("/api/windows/snap", timeout=2)
                # The page gets the switcher ready first, then home comes in with no workspace fade: the
                # 220 ms fade showed the app and the Agents page mixed before the card covered them (#244).
                self.pill_js("phonePill('start')")
                self.pill_js("phonePill('move',%d,%d)" % (dx, dy))
                hypr_lua("(function() %s hl.dispatch(hl.dsp.focus({ workspace = 1 })) "
                         "hl.timer(function() %s end, { timeout = 450, type = \"oneshot\" }) end)()"
                         % (WS_OFF, WS_ANIM))
        if up < FLICK_PX or up < abs(dx):
            self.anchor = None
            self.cancel_timer()
            return
        if up < self.screen_h * PAUSE_FRAC:
            self.anchor = None
            self.cancel_timer()
            return
        if up > self.screen_h * 0.45 and speed < 0.5 and not self.tracking:
            # untracked only: a tracked drag decides at the lift (pause = switcher, else home or back)
            self.cancel_timer()
            self.open_switcher()
            return
        if v_now < PAUSE_SLOW and v_now < v_long * PAUSE_DROP:
            # the finger slowed hard: the pause, now (Launcher3), not PAUSE_MS later
            self.cancel_timer()
            self.pause_early = True
            self.open_switcher()
            return
        if self.anchor is None or ((dx - self.anchor[0]) ** 2 + (dy - self.anchor[1]) ** 2) ** 0.5 > 6:
            self.anchor = (dx, dy)
            self.cancel_timer()
            self.timer = GLib.timeout_add(PAUSE_MS, self.open_switcher)

    def pause_speeds(self, now):
        # (speed over the ~90 ms window, speed over the last PAUSE_SHORT_MS), px per ms, either direction
        s = self.samples
        if len(s) < 2:
            return 0.0, 0.0
        t0, y0 = s[0]
        v_long = abs(s[-1][1] - y0) / max(1.0, now - t0)
        k = len(s) - 2
        while k > 0 and now - s[k][0] < PAUSE_SHORT_MS:
            k -= 1
        v_now = abs(s[-1][1] - s[k][1]) / max(1.0, now - s[k][0])
        return v_long, v_now

    def lift_speed(self, now=None):
        # Upward finger speed at the lift, px/ms (positive up), from the last ~90 ms of moves; 0 when
        # the finger had stopped (no move in the last 80 ms). now: the lift's event time (ev_ms).
        s = getattr(self, "samples", None)
        if now is None:
            now = GLib.get_monotonic_time() / 1000.0
        if not s or len(s) < 2 or now - s[-1][0] > 80:
            return 0.0
        (t0, y0), (t1, y1) = s[0], s[-1]
        return (y0 - y1) / max(1.0, t1 - t0)

    def lift_speed_x(self, now):
        # Sideways finger speed at the lift, px/ms (positive right), as lift_speed; 0 when it had stopped.
        s = getattr(self, "xsamples", None)
        if not s or len(s) < 2 or now - s[-1][0] > 80:
            return 0.0
        (t0, x0), (t1, x1) = s[0], s[-1]
        return (x1 - x0) / max(1.0, t1 - t0)

    # A swipe along the bar that began in a corner zone (the assistant's corner swipe, #179, covers about a quarter of
    # the bar at each end): the pill's finger-tracked slide too (owner 2026-11-27: swipe anywhere along the bar, as on
    # iOS). Before, it switched at the lift with a workspace animation and nothing followed the finger (qsprobe).
    def corner_qs_begin(self, t):
        self.qs_slide, self.qs_plan0, self.corner_qs = None, None, False
        self.xsamples = [(t, 0.0)]
        if getattr(self, "native", False) and getattr(self, "pip", None) is not None:
            self.pip_arm()              # as the pill's touch-down: a corner swipe home or along the bar leaves too (#35)
        ctl = getattr(self, "motion_ctl", None)
        if getattr(self, "native", False) and ctl is not None:
            self.corner_qs = True
            ctl.capture_start()
            self.qs_plan0 = qs_plan()
            if self.qs_plan0:
                ctl.preload(qs_target(self.qs_plan0, 1), qs_target(self.qs_plan0, -1))

    def corner_qs_move(self, dx, t):
        if not getattr(self, "corner_qs", False):
            return
        xs = self.xsamples
        xs.append((t, dx))
        while len(xs) > 2 and xs[-1][0] - xs[0][0] > 90:
            xs.pop(0)
        if self.qs_slide is not None:
            self.motion_ctl.slide_move(dx)
        elif self.qs_plan0 and abs(dx) > QS_TRACK_PX and not getattr(self, "osk_visible", False):
            plan, self.qs_plan0 = self.qs_plan0, None        # one try per swipe, as the pill's qs_tried
            if self.motion_ctl.slide_start(qs_target(plan, 1), qs_target(plan, -1)):
                self.qs_slide = plan
                self.motion_ctl.slide_move(dx)

    def corner_qs_end(self, dx, t):
        # True: the slide had this swipe and qs_end settled it. False: the corner zone decides as before.
        if not getattr(self, "corner_qs", False):
            return False
        self.corner_qs = False
        self.motion_ctl.slide_unhold()     # a touch that caught a settling slide and became something else
        plan, self.qs_slide = self.qs_slide, None
        if plan is None:
            return False
        self.qs_end(plan, dx, t)
        return True

    def corner_qs_cancel(self):
        if not getattr(self, "corner_qs", False):
            return
        self.corner_qs = False
        ctl = self.motion_ctl
        ctl.slide_unhold()
        if self.qs_slide is not None:
            self.qs_slide = None
            if ctl.slide_shown():
                ctl.slide_end(0, None, 0.0)
            else:
                ctl.slide_drop()

    def qs_end(self, plan, dx, t_end):
        # The quick switch slide's lift: let go past QS_COMMIT_FRAC of the width (not moving back) or flung that way
        # switches, with the finger's speed carried into the spring; anything else springs back into the app.
        ctl = self.motion_ctl
        W = ctl.layer.screen()[0]
        vx = self.lift_speed_x(t_end)
        step = 1 if dx > 0 else -1
        target = qs_target(plan, step)
        commit = target is not None and ((abs(dx) > W * QS_COMMIT_FRAC and vx * step > -0.1) or vx * step > QS_FLING_V)
        if commit and getattr(self, "pip", None) is not None:
            self.pip_leave()
        if ctl.slide_shown():
            if commit:
                qs_commit(plan, step)
                haptic("tick")
            # the app changes now, under the layer, with no workspace animation: the slide is the animation
            ctl.slide_end(step if commit else 0, qs_switch_lua(target["address"], WS_OFF) if commit else None,
                          vx * 1000.0)
            return
        ctl.slide_drop()
        # the app's picture had not come by the lift (a very quick flick): the plain switch, as before the slide
        if commit and switch_app(step):
            haptic("tick")

    def on_drag_cancel(self, _g, *_):
        # The compositor took the touch away. GTK sends no drag-end after a cancel (#145): tracking, nav_down, the
        # quick switch slide and the 170 ms switcher timer stayed set, nav_input(False) then returned early, and the
        # invisible bar kept taking touches on the bottom of home until the next app opened. The end runs here as
        # "back into the app"; a drag-end that still follows does nothing (cancel_drag, reset at the next begin).
        self.cancel_timer()
        self.nav_down = False
        self.cancel_drag = True
        self.reveal_drag = False
        if getattr(self, "motion_ctl", None) is not None:
            self.motion_ctl.slide_unhold()     # a touch that caught a settling quick switch: the settle goes on
        if getattr(self, "qs_slide", None) is not None:
            self.qs_slide = None
            ctl = self.motion_ctl
            if ctl.slide_shown():
                ctl.slide_end(0, None, 0.0)
            else:
                ctl.slide_drop()
        if getattr(self, "tracking", False):
            self.tracking = False
            self.nav_input("thin" if self.nav_mode == "imm" else self.nav_mode != "ghost")
            if getattr(self, "motion_track", False):
                self.motion_track = False
                self.motion_ctl.track_end("app")
            else:
                self.pill_js("phonePill('end',0,0,'app')")
        log("pill: touch cancelled, back into the app")

    def on_drag_end(self, _g, dx, dy):
        self.cancel_timer()
        self.nav_down = False
        t_end = self.ev_ms(_g)
        if getattr(self, "motion_ctl", None) is not None:
            self.motion_ctl.slide_unhold()     # a touch that caught a settling quick switch: the settle goes on
        if getattr(self, "cancel_drag", False):
            self.cancel_drag = False
            return
        if getattr(self, "qs_slide", None) is not None:
            plan, self.qs_slide = self.qs_slide, None
            self.qs_end(plan, dx, t_end)
            return
        if getattr(self, "tracking", False):
            self.tracking = False
            # set_native(False) made the bar a ghost mid-drag; its empty input region waited for the lift
            self.nav_input("thin" if self.nav_mode == "imm" else self.nav_mode != "ghost")
            # iOS: a pause opened the switcher (fired) unless the finger then flicked on up hard; a
            # release moving up fast, or a slow one past HOME_FRAC, goes home; anything else (short,
            # stopped low, or moving down) drops back into the app.
            v, up = self.lift_speed(t_end), -dy
            if self.fired and v < -HOME_V:
                how = "app"                 # flung back down after recents armed: into the app (Android, iOS)
            elif self.fired and v < HOME_V * 3:
                how = "switcher"
            elif up > FLICK_PX and (v > HOME_V or (up > self.screen_h * HOME_FRAC and v > -0.1)):
                how = "home"
            else:
                how = "switcher" if self.fired else "app"
            if getattr(self, "motion_track", False):
                self.motion_track = False
                self.motion_ctl.track_end(how)
            else:
                self.pill_js("phonePill('end',%d,%d,'%s')" % (dx, dy, how))
            if how == "home":
                haptic("tap")
                self.pip_leave()
            return
        if self.fired:
            return
        if self.reveal_drag:
            if self.reveal_done and -dy > self.screen_h * ESC_HOME_FRAC and -dy > abs(dx):
                log("way out: long swipe from the hidden bar, home")
                haptic("tap")
                go_home_now()
            return
        if dy < -FLICK_PX and abs(dy) > abs(dx) and self.lift_speed(t_end) > -0.1:
            haptic("tap")
            kb = self.osk_visible
            if kb and not self.native:
                # On home (the Agents box, an app inside the page, Settings): the window grows to full height
                # under the keyboard first, then the keyboard goes (kb_away, 2026-10-21, issue #488).
                self.kb_away()
            elif kb and getattr(self, "motion_ctl", None) is None:
                self.hide_osk()            # with the motion layer the switch home hides it, under the layer
            if kb and not self.native:
                # On the home screen with the keyboard up: hide it, and if that keyboard belonged to
                # search, close search too (Spotlight closes on the home gesture; leaving it open
                # stranded the frosted search pane on screen, 2026-10-20).
                try:
                    self.home_view.evaluate_javascript("window.dispatchEvent(new Event('phone-home-gesture'))", -1, None, None, None, None)
                except Exception:
                    pass
            else:
                if getattr(self, "motion_ctl", None) is not None and self.native:
                    self.motion_ctl.home(go_home_now)     # the app shrinks into its icon (shell/motion.py)
                else:
                    go_home_now()
                if self.native:
                    self.pip_leave()
                if not self.native:
                    # Already on home: the page clears what sits above it (a thread, a sheet, a folder) and goes
                    # to Apps 1. Before 2026-10-21 nothing told it, so a flick over an open thread did nothing.
                    try:
                        self.home_view.evaluate_javascript("window.dispatchEvent(new Event('phone-home-gesture'))", -1, None, None, None, None)
                    except Exception:
                        pass
        elif abs(dx) > 40 and abs(dx) > abs(dy):
            # Swipe along the pill: previous app (right), back forward (left), see switch_app.
            if switch_app(1 if dx > 0 else -1):
                haptic("tick")
                self.pip_leave()

    def watch_workspaces(self, tries=0):
        # Hyprland's event socket: hide the pill on the home workspace. Early in a boot the socket or
        # hyprctl may not answer yet: assume home and try again each second (up to 60 s), else the
        # shell would never learn the workspace and keep whatever it guessed (issue #363).
        sig = os.environ.get("HYPRLAND_INSTANCE_SIGNATURE")
        run = os.environ.get("XDG_RUNTIME_DIR")
        if not sig or not run:
            log("workspace watch: no HYPRLAND_INSTANCE_SIGNATURE or XDG_RUNTIME_DIR; the bars assume home")
            return False
        path = f"{run}/hypr/{sig}/.socket2.sock"
        ws = None
        try:
            conn = Gio.SocketClient().connect(Gio.UnixSocketAddress.new(path), None)
            ws = hypr_json("activeworkspace")
            if not isinstance(ws, dict) or "id" not in ws:
                conn.close(None)
                raise GLib.Error("activeworkspace: no answer")
        except GLib.Error as e:
            if tries < 60:
                if tries == 0:
                    log("workspace watch: Hyprland not ready (%s), retrying" % e)
                GLib.timeout_add_seconds(1, self.watch_workspaces, tries + 1)
            else:
                log("workspace watch: gave up after 60 s; the bars assume home")
            return False
        if tries:
            log("workspace watch: connected after %d s" % tries)
        self.events = Gio.DataInputStream.new(conn.get_input_stream())
        self.events_conn = conn
        self.ws = str(ws.get("id", 1))
        self.native = ws.get("id") != 1
        win = (hypr_json("activewindow") or {}) if self.native else {}
        self.focus_fs = (win.get("fullscreen") or 0) >= 2      # a restart over a game stays immersive
        self.focus_game = is_game(win.get("class"), win.get("title"))
        self.set_native(self.native)
        self.events.read_line_async(GLib.PRIORITY_DEFAULT, None, self.on_event)
        self.fit_soon(500)
        if getattr(self, "pip", None) is not None:
            self.pip.sync_soon(250)
        return False

    def trim_check(self):
        # WebKit has no "release memory now" call. After a minute with an app in front, tell the
        # home page to drop what it only needs on screen (switcher snapshots); WebKit's own
        # pressure handler (configure_webkit_memory) does the rest. One shot per stay in an app
        # (set_native arms it, a return home cancels it); until 2026-10-31 a 30 s timer ran for ever.
        self.trim_id = 0
        if getattr(self, "away_since", None) is not None and not getattr(self, "trimmed", False):
            self.trimmed = True
            try:
                self.home_view.evaluate_javascript("window.dispatchEvent(new Event('phone-trim'))", -1, None, None, None, None)
            except Exception:
                pass
        return False

    def set_native(self, on):
        if not on and getattr(self, "native", False):
            # Back on the home workspace from an app: the page plays its arrival animation.
            try:
                self.home_view.evaluate_javascript("window.dispatchEvent(new Event('phone-home'))", -1, None, None, None, None)
            except Exception:
                pass
        if on and not getattr(self, "native", False):
            self.away_since = GLib.get_monotonic_time() / 1e6
            # An app is in front (also via the switcher, which skips the launch ghost): anything animated
            # on the home page (livewall.js) stops; the window may still get frame callbacks.
            try:
                self.home_view.evaluate_javascript("window.dispatchEvent(new Event('phone-away'))", -1, None, None, None, None)
            except Exception:
                pass
        if not on:
            self.away_since, self.trimmed = None, False
            if getattr(self, "trim_id", 0):
                GLib.source_remove(self.trim_id)
                self.trim_id = 0
        elif not getattr(self, "trim_id", 0) and not getattr(self, "trimmed", False):
            self.trim_id = GLib.timeout_add_seconds(61, self.trim_check)
        self.native = on
        # Locked on the home workspace: the lock screen owns the whole screen, so the bars act as on
        # the home screen (ghost pill bar with no input, no back edges, no status bar, no keyboard bar).
        # issue #363: after a boot the pill bar sat over the lock screen and took the unlock swipe.
        lock_home = self.lock_on_home()
        if lock_home:
            on = False
        # Full screen app or game in front (immersive): no status bar, no pill, no nav bar zone;
        # the first edge swipe only reveals them (reveal), like iOS games.
        imm = on and (getattr(self, "focus_fs", False) or getattr(self, "focus_game", False))
        if imm != getattr(self, "immersive", False):
            self.immersive = imm
            self.conceal(apply=False)
            self.set_over_fullscreen(imm)
        peek = imm and getattr(self, "revealed", False)
        # The nav bar is always mapped (see set_nav_mode). The back edges follow the app state
        # only: they stay while the keyboard is up (set_edge_margin keeps them off the keys).
        self.set_nav_mode("kb" if getattr(self, "osk_visible", False) and not lock_home else ("peek" if peek else "imm") if imm
                          else "full" if on else "ghost")
        for e in getattr(self, "edges", []):
            if not on and getattr(e, "pv", None) is not None:
                continue      # its predictive back put home in front mid-swipe: unmapping it would cancel the touch
            e.win.set_visible(on)
            if not on and e.hint:
                e.hint.hide()
        if getattr(self, "status", None):
            self.status.set_visible(on and (not imm or peek), floating=imm)
        self.corners_sync()

    def prelaunch(self, on, bg=None, wait=None, bar=None):
        # App launch from the home grid (app.js launchFx sends op "launch" once its ghost covers the
        # screen, then asks the server for the app): the launch's bar colour and give-up timer.
        # History (2026-10-19 recordings): the bars switched at the app's crossfade and the app jumped
        # 40 px mid-fade; switching them under the ghost resized the home window in view, and WebKit
        # then shows old frames of home for 1 to 8 frames; an empty in-between workspace (the morning
        # fix) cost a flat-colour wait. Now the zones never change at a switch (fit_home).
        # on=False: the page gave up (no app came).
        ws = getattr(self, "ws", "1")
        if not on:
            if ws != "1" and (hypr_json("activeworkspace") or {}).get("windows", 1) == 0:
                go_home_now()
            return
        if ws != "1" or self.lock_on_home():
            return
        self.launch_bar = _hexcol(bar)
        # Nothing else to do before the switch any more: the bars keep their zones on home too (the home
        # window floats over them, fit_home), so app windows already have their final size and the
        # server switches to the app straight from the home page's full ghost (one crossfade).
        if getattr(self, "launch_id", 0):
            GLib.source_remove(self.launch_id)
        # Slow apps (Waydroid, Steam: the page passes wait, seconds) get longer than the usual 6.5 s.
        try:
            secs = min(60.0, max(6.5, float(wait))) if wait else 6.5
        except (TypeError, ValueError):
            secs = 6.5
        self.launch_id = GLib.timeout_add(int(secs * 1000), self.launch_giveup)

    def fit_home(self, tries=0):
        # The home window floats at the full screen size (hypr/hyprland.lua "home-float") so the status
        # and nav bars' exclusive zones, which stay all session, never resize it: no resize of home at a
        # switch to or from an app (a resize in view shows old WebKit frames, applaunch 2026-10-19).
        # With the keyboard up on home it ends above the keyboard and its bar, as a tiled window did.
        # Resize before move: Hyprland grows a floating window upward from its bottom edge.
        self.fit_id = 0
        mon = next(iter(hypr_sock_json("monitors") or []), None)
        if not mon:
            return False
        sc = float(mon.get("scale") or 1)
        w, h = mon.get("width", 0) / sc, mon.get("height", 0) / sc
        # Home never rotates (shell/rotate.py keeps workspace 1 portrait), so it is always the portrait size. It used
        # to swap w and h while the monitor's transform was odd: a fit that ran in the moment a rotated app was still
        # turning back (the power key goes home, then the lock screen; 2026-12-05 22:03, "home fit: [0, 0] [400, 893]
        # -> (893, 400)") left home landscape, drawn clipped at the top, until phone-shell restarted.
        w, h = int(round(min(w, h))), int(round(max(w, h)))
        kb = getattr(self, "osk_visible", False) and getattr(self, "ws", "1") == "1"
        res = mon.get("reserved") or [0, 0, 0, 0]
        kb_h = int(res[3]) if kb and len(res) > 3 else 0
        # While search is open (home_kb_over) the window keeps the full height and the keyboard covers its
        # bottom, as on iOS: the keyboard then slides away over a grid that is already drawn. Shrinking it
        # meant a dark band where the keyboard had been, then the grid popping in once the window grew back
        # and WebKit drew the new size, about 0.1 s after the keyboard left (2026-10-21). The page gets the
        # covered height instead (kb_inset), so the results stay above the keys.
        # The same while the keyboard is on its way out after a return home (kb_away, 2026-10-21): the window
        # keeps or regains its full height before the keyboard leaves, so no relayout and no dark strip.
        over = kb and getattr(self, "home_kb_over", False)
        away = kb and getattr(self, "home_kb_away", False)
        want = (w, h - kb_h if kb and not (over or away) else h)
        if away and not over:
            tries = 6               # nothing to wait for: the full size does not depend on the keyboard zone
        # With the keyboard coming up its zone lands in steps (bar 44 px, then the keys): resize once the
        # wanted size reads the same twice in a row (or after 6 tries), so the page lays out once.
        if kb and tries < 6 and (want, kb_h) != getattr(self, "fit_last", None):
            self.fit_last = (want, kb_h)
            self.fit_id = GLib.timeout_add(40, self.fit_home, tries + 1)
            return False
        self.fit_last = None
        self.kb_inset(kb_h if over else 0, w)
        home = next((c for c in hypr_sock_json("clients") or [] if c.get("class") == "phone.shell"), None)
        size = (home or {}).get("size") or [0, 0]
        self.fit_grew = bool(home) and len(size) > 1 and size[1] < want[1]     # for kb_away
        if home and (tuple(home.get("at") or ()) != (0, 0) or tuple(home.get("size") or ()) != want):
            a = home.get("address")
            log("home fit:", home.get("at"), home.get("size"), "->", want)
            hypr_lua("(function() hl.dispatch(hl.dsp.window.resize({ window = \"address:%s\", x = %d, y = %d, exact = true })) "
                     "hl.dispatch(hl.dsp.window.move({ window = \"address:%s\", x = 0, y = 0, exact = true })) end)()"
                     % (a, want[0], want[1], a))
        return False

    def fit_soon(self, ms=40):
        if not getattr(self, "fit_id", 0):
            self.fit_id = GLib.timeout_add(ms, self.fit_home)

    def launch_giveup(self):
        # Still on the launch's empty workspace with no app after 6.5 s: back home (the page plays its
        # arrival into the icon).
        self.launch_id = 0
        if getattr(self, "ws", "1") != "1" and (hypr_json("activeworkspace") or {}).get("windows", 1) == 0:
            log("launch: no app came, back home")
            go_home_now()
        return False

    def corners_allowed(self):
        # The corner swipe (#179): on, an app or home in front with the screen on, not locked (the lock screen and
        # AOD own the screen), no keyboard (the right zone would cover its hide button), no hidden-bars full screen app.
        if not getattr(self, "corner_on", False) or self.lock_on_home() or getattr(self, "osk_visible", False):
            return False
        if getattr(self, "immersive", False):
            return False
        return not os.path.exists(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-locked"))

    @staticmethod
    def screen_dark():
        # Read at each touch-down, not at sync: nothing re-syncs the zones when the screen comes back on.
        try:
            with open(os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-screen")) as f:
                return f.read().strip() in ("off", "aod")
        except OSError:
            return False

    def corners_sync(self):
        ok = self.corners_allowed()
        for c in getattr(self, "corners", []):
            if ok:
                c.fit()
            if c.win.get_visible() != ok:
                if ok:
                    c.win.present()
                else:
                    c.win.set_visible(False)
                    if c.hint:
                        c.hint.hide()

    def corner_home(self):
        # A straight swipe up that started in a corner zone: what the pill bar does with a plain flick
        haptic("tap")
        if getattr(self, "native", False):
            if getattr(self, "motion_ctl", None) is not None:
                self.motion_ctl.home(go_home_now)
            else:
                go_home_now()
            if getattr(self, "pip", None) is not None:
                self.pip_leave()
        else:
            try:
                self.home_view.evaluate_javascript("window.dispatchEvent(new Event('phone-home-gesture'))", -1, None, None, None, None)
            except Exception:
                pass

    def lock_on_home(self):
        # The home page's own report wins (it draws the lock screen); the overlay page's state is the
        # fallback until the home page has said anything.
        locked = getattr(self, "home_locked", None)
        if locked is None:
            ov = getattr(self, "overlay", None)
            locked = bool(ov is not None and ov.locked)
        return locked and getattr(self, "ws", "1") == "1"

    # --- Camera viewfinder (cameraview.py) ------------------------------------------------------------------------
    def frame_activate(self):
        """app.js frameActivate: an app frame on its own origin (http://<id>.localhost:7778) just loaded and has the
        focus. WebKit runs requestAnimationFrame at half the panel rate in a cross-origin frame until its document
        has handled a user gesture (Document::requestAnimationFrame adds ThrottlingReason::NonInteractedCrossOriginFrame;
        there is no setting for it). Only a mouse press or a key in that frame's own document counts: touches are
        handled by the top page, so swipes never lift it, and a tap does through its emulated mouse events. One F24
        press through the shell's virtual keyboard is a real key for the focused frame and lifts it (board #329:
        29.8 fps -> 59.8 at 60 Hz). Only when the home window has the focus with the screen on and unlocked, so the
        key never reaches another window or the lock screen."""
        win = getattr(self, "home_win", None)
        if EV is None or win is None or not win.is_active() or getattr(self, "home_locked", False):
            return
        try:
            with open(SCREEN_STATE) as f:
                if f.read().strip() != "on":
                    return
        except OSError:
            pass
        threading.Thread(target=send_keys, args=(EV.KEY_F24,), daemon=True).start()

    # ---- picture in picture for web video (#35; PipGrip, config/chromium-webapp/pip.js, docs/BROWSER.md) ----
    def pip_key_ok(self):
        """A key may go to the focused window: the screen on and the phone unlocked (as frame_activate)."""
        if EV is None or getattr(self, "home_locked", False) or getattr(self, "pip", None) is None:
            return False
        try:
            with open(SCREEN_STATE) as f:
                if f.read().strip() != "on":
                    return False
        except OSError:
            pass
        return not self.lock_on_home()

    def pip_arm(self):
        """The pill was touched in a web app or browser tab: one F24 press now is a real key for its page (Chromium only
        floats a video from a user gesture, board #329 did the same for WebKit frames), and the extension remembers the
        tab. Whether anything floats is decided at the lift (pip_leave) and in the page (pip.js: a video playing with
        sound, big on screen). Nothing when a video floats already."""
        self.pip_armed = None
        cls = getattr(self, "active_class", "") or ""
        if not cls.startswith("chrome-") or self.pip.addr or not self.pip_key_ok():
            return
        self.pip_armed = (str(getattr(self, "active_addr", "") or "").replace("0x", ""), time.monotonic())
        pip_run(("keys", EV.KEY_F24), ("browser", {"pip": {"arm": True}}))

    def pip_leave(self):
        """The pill's gesture leaves the app (home, a quick switch): its playing video floats (Android's auto-enter)."""
        armed, self.pip_armed = getattr(self, "pip_armed", None), None
        if not armed or time.monotonic() - armed[1] > PIP_ARM_S:
            return
        self.pip.src_hint = armed
        pip_browser({"on": True})

    def pip_reenter(self, src):
        """A video its page dropped from PiP plays on behind another app (#63: YouTube's autoplay loads the next video
        and that closes Chromium's PiP; the sound goes on): float it again. The F24 for Chromium's user gesture goes to
        the source window itself (Hyprland's send_shortcut, the focus stays where it is), then the extension floats the
        video of the tab that plays sound; pip.js picks only a video that plays with sound, so a paused or ended one
        floats nothing. Nothing is paused or seeked."""
        if not self.pip_key_ok() or self.pip.addr:
            return
        if not any((c.get("address") or "").replace("0x", "") == src for c in hypr_sock_json("clients") or []):
            log("pip: %s is closed, nothing to float again" % src)
            self.pip.set_lost(None)
            return
        log("pip: floating %s again" % src)
        self.pip.src_hint = (src, time.monotonic())
        key = 'hl.dispatch(hl.dsp.send_shortcut({ mods = "", key = "F24", window = "address:0x%s" }))' % src
        pip_run(("hypr", key), ("browser", {"pip": {"on": True, "audible": True}}))

    def pip_manual(self):
        """The browser menu's "Picture in picture" (bar.py pip_now): the key press for the gesture, then the page's
        biggest video, playing or not."""
        cls = getattr(self, "active_class", "") or ""
        if not cls.startswith("chrome-") or not self.pip_key_ok():
            log("pip: menu, but %s is not a page in front" % (cls or "nothing"))
            return
        self.pip.src_hint = (str(getattr(self, "active_addr", "") or "").replace("0x", ""), time.monotonic())
        pip_run(("keys", EV.KEY_F24), ("browser", {"pip": {"on": True, "manual": True}}))

    def camera_view_op(self, m):
        # {"op": "camera-view", "on", "rect": [x, y, w, h] (CSS px of the home page = widget px, zoom 1.0), "rotate",
        # "mirror", "zoom", "shading"} from home app.js, relayed from the Camera app's frame.
        cv = getattr(self, "camera_view", None)
        if cv is None:
            # not enabled here: tell the page at once, it keeps its MJPEG picture
            self.on_camera_view_state({"on": False, "connected": False, "showing": False, "failed": 3})
            return
        if not m.get("on"):
            self.camera_view_stop("page")
            return
        rect = m.get("rect")
        if (not isinstance(rect, list) or len(rect) != 4 or getattr(self, "home_locked", False)
                or TapWake.screen_state() != "on"):
            self.camera_view_stop("refused")
            return
        try:
            rect = [float(v) for v in rect]
        except (TypeError, ValueError):
            return
        shading = m.get("shading") if isinstance(m.get("shading"), str) else None
        clip = m.get("clip")   # the visible hole (#live as zoomed, cut to the finder); older pages send none
        try:
            clip = [float(v) for v in clip] if isinstance(clip, list) and len(clip) == 4 else None
        except (TypeError, ValueError):
            clip = None
        if not cv.on:
            # clear only while the view is on (a always-transparent home WebView makes GTK blend every home frame)
            v = self.home_view
            if getattr(self, "camera_view_bg", None) is None:
                self.camera_view_bg = v.get_background_color()
            v.set_background_color(Gdk.RGBA(red=0, green=0, blue=0, alpha=0))
            log("camera view: on")
            cv.start(rect, int(m.get("rotate") or 0), bool(m.get("mirror")), float(m.get("zoom") or 1), shading, clip)
        else:
            cv.update(rect, int(m.get("rotate") or 0), bool(m.get("mirror")), float(m.get("zoom") or 1), shading, clip)

    def camera_view_stop(self, why):
        cv = getattr(self, "camera_view", None)
        if cv is None or not cv.on:
            return False
        cv.stop()
        bg = getattr(self, "camera_view_bg", None)
        if bg is not None:
            self.home_view.set_background_color(bg)
        log("camera view: off (%s)" % why)
        return False

    def on_camera_view_state(self, st):
        # cameraview.py calls this only when on, connected, showing or failed change (never per frame)
        v = getattr(self, "home_view", None)
        if v is not None:
            v.evaluate_javascript("window.__cameraView && __cameraView(%s)" % json.dumps(st), -1, None, None, None, None)

    def on_locked(self, on):
        # From the overlay page (lock and unlock events, and its first status read).
        if on:
            self.camera_view_stop("lock screen")   # before the lock surface: no GPU client left drawing the camera
        if on and getattr(self, "ws", "1") == "1" and getattr(self, "osk_visible", False):
            self.hide_osk()
        if hasattr(self, "bar"):
            self.set_native(getattr(self, "native", False))
        if getattr(self, "pip", None) is not None:
            self.pip.on_locked(on)

    def concealed(self):
        # The bars are hidden over a full screen app or game: an edge swipe only reveals them.
        return getattr(self, "immersive", False) and not getattr(self, "revealed", False)

    def reveal(self):
        # First swipe from an edge over a full screen app or game: show the pill and the status bar
        # for REVEAL_S (one one-shot timer, nothing while idle). A second swipe in that time acts.
        if not getattr(self, "immersive", False):
            return
        if not self.revealed:
            log("reveal: bars shown over", getattr(self, "active_class", ""))
            haptic("tick")
        self.revealed = True
        if self.reveal_id:
            GLib.source_remove(self.reveal_id)
        self.reveal_id = GLib.timeout_add(REVEAL_S * 1000, self.reveal_end)
        self.set_native(self.native)

    def reveal_end(self):
        self.reveal_id = 0
        ov = getattr(self, "overlay", None)
        if self.nav_down or (ov is not None and (ov.pull or ov.mode == "tray")):
            # a finger is on the pill or the strip, or the shade is open: hide a second after
            self.reveal_id = GLib.timeout_add(1000, self.reveal_end)
            return False
        self.conceal()
        return False

    def conceal(self, apply=True):
        if getattr(self, "reveal_id", 0):
            GLib.source_remove(self.reveal_id)
            self.reveal_id = 0
        if not getattr(self, "revealed", False):
            return
        self.revealed = False
        if apply:
            self.set_native(self.native)

    def watch_osk(self):
        # squeekboard publishes sm.puri.OSK0.Visible on the session bus. The proxy follows the
        # name, so a squeekboard restart (bin/keyboard-theme does that) is picked up too.
        self.osk_visible = False

        def on_props(_proxy, changed, _invalidated):
            v = changed.unpack().get("Visible")
            if v is not None:
                self.set_osk(bool(v))

        def on_proxy(_src, res):
            try:
                proxy = Gio.DBusProxy.new_for_bus_finish(res)
            except GLib.Error:
                return
            self.osk_proxy = proxy
            proxy.connect("g-properties-changed", on_props)
            v = proxy.get_cached_property("Visible")
            self.set_osk(bool(v.unpack()) if v is not None else False)
            if self.osk_visible:
                self.hide_osk()       # a shell restart must not leave a keyboard mapped before the bar

        Gio.DBusProxy.new_for_bus(Gio.BusType.SESSION, Gio.DBusProxyFlags.NONE, None,
                                  "sm.puri.OSK0", "/sm/puri/OSK0", "sm.puri.OSK0", None, on_proxy)

    def hide_osk(self):
        # SetVisible(false) also clears squeekboard's "forced visible" state, the usual reason
        # the keyboard looks stuck on.
        p = getattr(self, "osk_proxy", None)
        if p is None:
            return
        try:
            p.call("SetVisible", GLib.Variant("(b)", (False,)), Gio.DBusCallFlags.NONE, 500, None, None)
        except Exception as e:
            log("hide keyboard:", e)

    def set_home_kb_over(self, on):
        # From search.js: on at a pull or open, off once the close has settled (and once at page load, so a
        # reload mid-search cannot leave it on). No refit when it turns on: a keyboard already up keeps its
        # window as it is, fit_home applies the flag at the next keyboard change. A keyboard still up when it
        # turns off (another field took focus) gets the usual shrunk window.
        if on == getattr(self, "home_kb_over", False):
            return
        self.home_kb_over = on
        if not on and getattr(self, "osk_visible", False):
            self.fit_soon(30)

    def kb_away(self, fit=True, hide=True):
        # Home comes back to front with the keyboard up (2026-10-21, issue #488): the workspace switch from
        # an app, the home gesture on the keyboard bar, an app inside the page or Settings closing (app.js
        # op "kb-away"). The home window was shrunk above the keys (fit_home): when the keyboard left first, the
        # grid laid out with fewer rows and Hyprland's grey background showed below the window for about 330 ms,
        # until the window grew back and WebKit drew the new size. Now the window gets its full height first,
        # under the keyboard, and the keyboard goes once WebKit has had time to draw that size (KB_AWAY_MS).
        # home_kb_away keeps fit_home from shrinking it again until the keyboard has gone (set_osk), or for
        # KB_AWAY_END_MS when the keyboard stays (a field on home took it: the usual shrunk window then).
        # hide=False (2026-10-21, issue #542): a text field on home let go (app.js kbFieldOut: folder rename done,
        # the composer or a Settings field blurred, Back in an app inside the page). phone-osk hides itself 120 ms
        # after the field lets go, and the window used to grow only once it had gone (set_osk), so the grey strip
        # showed again. Now the window grows at the blur and the keyboard is left to go by itself; if it is still
        # up KB_BLUR_END_MS later (another field kept it) home shrinks above it again.
        if not getattr(self, "osk_visible", False):
            return
        if getattr(self, "home_kb_away", False):
            if hide and getattr(self, "kb_away_blur", False):
                # A blur grew the window already and now the keyboard must go as well (Settings or an app
                # inside the page closed right after its field let go).
                self.kb_away_blur = False
                if getattr(self, "kb_away_end_id", 0):
                    GLib.source_remove(self.kb_away_end_id)
                self.kb_away_id = GLib.timeout_add(KB_AWAY_MS, self.kb_away_hide)
                self.kb_away_end_id = GLib.timeout_add(KB_AWAY_END_MS, self.kb_away_end)
            return
        if not hide and getattr(self, "ws", "1") != "1":
            return
        self.home_kb_away = True
        self.kb_away_blur = not hide
        self.fit_grew = False
        if fit and getattr(self, "ws", "1") == "1":
            if getattr(self, "fit_id", 0):
                GLib.source_remove(self.fit_id)
            self.fit_home()
        if not hide:
            if not self.fit_grew:
                self.kb_away_clear()      # the window was full height already (search): nothing to do
                return
            self.kb_away_end_id = GLib.timeout_add(KB_BLUR_END_MS, self.kb_away_end)
            return
        if self.fit_grew:
            self.kb_away_id = GLib.timeout_add(KB_AWAY_MS, self.kb_away_hide)
        else:
            self.hide_osk()
        self.kb_away_end_id = GLib.timeout_add(KB_AWAY_END_MS, self.kb_away_end)

    def kb_away_hide(self):
        self.kb_away_id = 0
        if getattr(self, "osk_visible", False):
            self.hide_osk()
        return False

    def kb_away_end(self):
        self.kb_away_end_id = 0
        self.kb_away_blur = False
        if getattr(self, "home_kb_away", False):
            self.home_kb_away = False
            if getattr(self, "osk_visible", False):
                self.fit_soon(30)
        return False

    def kb_away_clear(self):
        self.home_kb_away = False
        self.kb_away_blur = False
        for k in ("kb_away_id", "kb_away_end_id"):
            if getattr(self, k, 0):
                GLib.source_remove(getattr(self, k))
                setattr(self, k, 0)

    def kb_inset(self, px, w):
        # How much of the full height home window the keyboard covers (logical px, with the screen width so the
        # page can scale it to css px), for search.js (event phone-kb-inset); 0 when the keyboard is down or
        # the window is shrunk above it.
        if px == getattr(self, "kb_inset_px", 0):
            return
        self.kb_inset_px = px
        try:
            self.home_view.evaluate_javascript("window.dispatchEvent(new CustomEvent('phone-kb-inset', { detail: { px: %d, w: %d } }))"
                                               % (px, w), -1, None, None, None, None)
        except Exception:
            pass

    def set_osk(self, on):
        if on == getattr(self, "osk_visible", False):
            return
        self.osk_visible = on
        if not on:
            self.kb_away_clear()      # the keyboard has gone: the next one shrinks home as usual (kb_away)
        self.set_native(getattr(self, "native", False))
        self.fit_soon(30)     # floating home: above the keyboard on home, full when it goes
        if on and self.lock_on_home():
            self.hide_osk()           # no keyboard over the lock screen (its PIN pad has its own keys)
        if on:
            self.osk_checks = 0
            GLib.timeout_add(250, self.check_osk_stacking)
        else:
            self.set_edge_margin(0)

    def layer_rects(self):
        # {namespace: (y, h)} for this output's layer surfaces, from hyprctl (logical px).
        out = {}
        data = hypr_json("layers") or {}
        for mon in data.values():
            for lvl in (mon.get("levels") or {}).values():
                for ly in lvl:
                    out.setdefault(ly.get("namespace", ""), []).append((ly.get("y", 0), ly.get("h", 0)))
        return out

    def check_osk_stacking(self):
        """Intended stack, bottom up: phone-nav (mapped first, outermost exclusive zone), then
        squeekboard above it. If the compositor ordered them the other way round (keyboard
        overlapping the bar), cycle the keyboard once so its surface maps after the bar. Then
        shorten the back edges so they end above the keyboard's top."""
        if not self.osk_visible:
            return False
        rects = self.layer_rects()
        kb = next((v for k, v in rects.items() if "squeek" in k.lower() or k == "phone-osk"), None)
        nav = rects.get("phone-nav")
        if not kb or not nav:
            if self.osk_checks < 4:
                self.osk_checks += 1
                return True
            log("keyboard stacking: layers seen:", sorted(rects))
            return False
        kb_y, kb_h = kb[0]
        nav_y = nav[0][0]
        if kb_y + kb_h > nav_y + 1 and self.osk_checks < 20:
            self.osk_checks = 20            # one recovery cycle only
            log("keyboard stacking: keyboard below the bar, remapping the keyboard")
            self.hide_osk()
            GLib.timeout_add(300, self.show_osk)
            return False
        self.set_edge_margin_from(rects, kb_y)
        return False

    def show_osk(self):
        p = getattr(self, "osk_proxy", None)
        if p is not None:
            p.call("SetVisible", GLib.Variant("(b)", (True,)), Gio.DBusCallFlags.NONE, 500, None, None)
        return False

    def set_edge_margin_from(self, rects, kb_top):
        edge = rects.get("phone-edge")
        if not edge:
            return
        need = max(e[0] + e[1] for e in edge) - kb_top
        cur = getattr(self, "edge_margin", 0)
        self.set_edge_margin(max(0, cur + need) if need > 0 else cur)

    def set_edge_margin(self, px):
        px = int(px)
        if px == getattr(self, "edge_margin", 0):
            return
        self.edge_margin = px
        for e in getattr(self, "edges", []):
            LayerShell.set_margin(e.win, LayerShell.Edge.BOTTOM, px)

    def watch_screen(self):
        # The keyboard must not stay up across a screen-off.
        try:
            self.screen_mon = Gio.File.new_for_path(SCREEN_STATE).monitor_file(Gio.FileMonitorFlags.NONE, None)
            self.screen_mon.connect("changed", lambda *_: self.on_screen_state())
        except GLib.Error as e:
            log("screen watch:", e)

    def on_screen_state(self):
        on = TapWake.screen_state() == "on"
        if not on:
            self.camera_view_stop("screen " + TapWake.screen_state())   # off or always-on view: nothing draws the camera
            self.hide_osk()      # the keyboard must not stay up across a screen-off
            if getattr(self, "panel_refresh", None) and cairo is not None:
                self.panel_refresh.screen_off()
        if getattr(self, "status", None):
            self.status.set_screen(on)

    def pill_shift(self, dx, dy):
        # Burn-in pixel shift of the nav pill (StatusBar.burn_shift calls this): 2 px of margin per px.
        p = getattr(self, "nav_pill", None)
        if p is None:
            return
        p.set_margin_start(max(0, 2 * dx))
        p.set_margin_end(max(0, -2 * dx))
        p.set_margin_top(max(0, 2 * dy))
        p.set_margin_bottom(max(0, -2 * dy))

    def on_event(self, stream, result):
        try:
            line, _ = stream.read_line_finish_utf8(result)
        except GLib.Error:
            return
        if line is None:
            return
        # The next line is asked for whatever happens here (#145: it was the handler's last line, so one exception in
        # any branch ended the event tracking for the life of the process).
        try:
            self.handle_event(line)
        except Exception:
            log("event %r failed: %s" % (line[:80], traceback.format_exc()))
        finally:
            stream.read_line_async(GLib.PRIORITY_DEFAULT, None, self.on_event)

    def handle_event(self, line):
        if line.startswith("workspace>>"):
            self.ws = line.split(">>", 1)[1]
            if self.ws.strip() != "1":
                self.camera_view_stop("left home")
            if getattr(self, "motion_ctl", None) is not None:
                self.motion_ctl.on_workspace(self.ws.strip())
            if self.osk_visible:
                # Back on home with the keyboard up (2026-10-21, issue #488): the home window is full height
                # already (it only shrinks on workspace 1); kb_away keeps fit_home from shrinking it while the
                # keyboard leaves, so the grid never lays out above the keys.
                self.kb_away(fit=False) if self.ws == "1" else self.hide_osk()
            self.set_native(self.ws != "1")
            if self.ws == "1":
                self.fit_soon(400)     # e.g. back from a rotated app: the screen size changed
        elif line.startswith(("configreloaded>>", "monitoradded>>", "monitorlayoutchanged>>")):
            self.fit_soon(100)
            # A Display size change reloads the config (system.mjs applyMonitor): the new scale and the window rules
            # land after the 100 ms fit, and floating-fit's 94% x 70% cap then left home small (seen 2026-11-25:
            # 376x625 at 12,134 on a 400x893 screen until something else moved it). Fit again once it has settled;
            # fit_home does nothing when home is already right.
            for ms in (700, 1600):
                GLib.timeout_add(ms, lambda: self.fit_soon(0) and False)
        elif line.startswith("activewindowv2>>"):
            addr = line.split(">>", 1)[1]
            if addr != getattr(self, "active_addr", None):
                self.active_addr = addr
                if getattr(self, "pip", None) is not None:
                    self.pip.on_active(addr)      # back on the app whose video floats: it goes back in (#35)
                if self.osk_visible:
                    self.hide_osk()
                win = (hypr_json("activewindow") or {}) if addr else {}
                cls = win.get("class") or ""
                self.active_class = cls
                self.status_for_class(cls)
                self.focus_fs = (win.get("fullscreen") or 0) >= 2
                self.focus_game = is_game(cls, win.get("title"))
                if getattr(self, "ws", "1") == "1":
                    # An app window that opened on workspace 1 (not through hypr exec) still gets
                    # the status bar, nav bar and back edges while it has focus.
                    self.set_native(cls not in ("", "phone.shell"))
                else:
                    self.set_native(self.native)
        elif line.startswith("fullscreen>>"):
            # 1 when the focused window enters fullscreen, 0 when it leaves (maximize is not sent)
            self.focus_fs = line.split(">>", 1)[1].strip() == "1"
            self.set_native(self.native)
        elif line.startswith("windowtitlev2>>"):
            # Big Picture is a "steam" window whose title says so (it can change after it maps)
            addr, _, title = line.split(">>", 1)[1].partition(",")
            if addr == getattr(self, "active_addr", None) and is_game(getattr(self, "active_class", ""), title) != self.focus_game:
                self.focus_game = not self.focus_game
                self.set_native(self.native)
            if getattr(self, "pip", None) is not None and title in PIP_TITLES:
                self.pip.sync_soon(80)
        elif line.startswith("closewindow>>"):
            gone = line.split(">>", 1)[1].strip().replace("0x", "")
            getattr(self, "win_colors", {}).pop(gone, None)
            getattr(self, "web_root", {}).pop(gone, None)       # an address used again must not inherit it
            GLib.timeout_add(40, self.home_if_empty, 1)
            self.fit_soon(100)
            if getattr(self, "pip", None) is not None:
                self.pip.sync_soon(60)
        elif line.startswith("openwindow>>"):
            # openwindow>>ADDRESS,WORKSPACE,CLASS,TITLE (address without 0x)
            addr, ws, cls = (line.split(">>", 1)[1].split(",", 3) + ["", "", ""])[:3]
            if getattr(self, "motion_ctl", None) is not None:
                self.motion_ctl.on_openwindow(addr, cls, ws)
            if ws == "1" and cls not in ("", "phone.shell") and not cls.startswith("xdg-desktop-portal"):
                GLib.timeout_add(150, self.evict_from_home, "0x" + addr)
            self.fit_soon(100)
            if getattr(self, "pip", None) is not None:
                self.pip.sync_soon(120)
        elif line.startswith(("changefloatingmode>>", "pin>>", "movewindow>>", "movewindowv2>>")):
            if getattr(self, "pip", None) is not None:
                self.pip.sync_soon(100)

    def set_over_fullscreen(self, on):
        # The pill and back edges live on the TOP layer, under the on-screen keyboard (2026-10-16:
        # on OVERLAY the pill covered squeekboard's bottom row). Hyprland draws a fullscreen window
        # over TOP, so while one has focus they move to OVERLAY to stay usable.
        if LayerShell is None or on == getattr(self, "over_fs", False):
            return
        self.over_fs = on
        if getattr(self, "overlay", None) is not None:
            self.overlay.fullscreen = on
        # Called with Shell.immersive (a full screen window or a game has focus). The bar is
        # see-through there and its pill shows only after a first swipe (set_native, reveal).
        bar = getattr(self, "bar", None)
        if bar is not None:
            (bar.add_css_class if on else bar.remove_css_class)("fs")
        layer = LayerShell.Layer.OVERLAY if on else LayerShell.Layer.TOP
        for w in [getattr(self, "bar", None)] + [e.win for e in getattr(self, "edges", [])]:
            if w is not None:
                LayerShell.set_layer(w, layer)

    def status_for_class(self, cls):
        # Chromium web apps (no URL bar at top) colour the native status bar from the page's own colour
        # (watch_webcolors) first, then the app's colour from its last run, then its manifest themeColor.
        # Default browser tabs (BROWSER_TAB_CLASS) have the themed URL bar directly beneath the status bar
        # (config/chromium-webapp/bar.py `.bar { background: %(bg)s }`), so they stay on the shell theme's
        # own bg instead of tinting white above a black URL bar.
        # An empty workspace during an app launch takes the launching web app's colour.
        st = getattr(self, "status", None)
        if not st:
            return
        col = None
        if not cls and getattr(self, "launch_id", 0):
            col = getattr(self, "launch_bar", None)
        if cls.startswith("chrome-") and cls != BROWSER_TAB_CLASS:
            col = getattr(self, "win_colors", {}).get(str(getattr(self, "active_addr", "")).replace("0x", ""))
            col = col or getattr(self, "class_colors", {}).get(cls)
        if cls.startswith("chrome-") and cls != BROWSER_TAB_CLASS and not col:
            col = webapp_color(self.webapp_cols, cls) if hasattr(self, "webapp_cols") else None
            if col is None:     # unknown class: apps/ may have changed; rescan at most every 30 s
                now = time.monotonic()
                if now - getattr(self, "webapp_scan_at", 0) > 30:
                    self.webapp_scan_at = now
                    self.webapp_cols = webapp_colors()
                    col = webapp_color(self.webapp_cols, cls)
        st.set_app_color(col)

    def watch_webcolors(self):
        # Page colours from the browser (bar.py, one datagram when a page's colour changes; no polling).
        self.win_colors = {}            # Hyprland address (no 0x) -> "#RRGGBB", while the window lives
        self.web_root = {}              # Hyprland address (no 0x) -> a Back there leaves the web app, while it lives
        try:
            with open(WEBCOLOR_CACHE) as f:
                self.class_colors = {k: v for k, v in json.load(f).items() if _hexcol(v)}
        except (OSError, ValueError, AttributeError):
            self.class_colors = {}
        try:
            try:
                os.unlink(WEBCOLOR_SOCK)
            except OSError:
                pass
            s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM | socket.SOCK_NONBLOCK | socket.SOCK_CLOEXEC)
            s.bind(WEBCOLOR_SOCK)
            os.chmod(WEBCOLOR_SOCK, 0o600)
        except OSError as e:
            log("web colours: no socket:", e)
            return
        self.webcolor_sock = s
        try:
            gi.require_version("GLibUnix", "2.0")
            from gi.repository import GLibUnix
            fd_add = GLibUnix.fd_add_full
        except (ValueError, ImportError):
            fd_add = GLib.unix_fd_add_full
        fd_add(GLib.PRIORITY_DEFAULT, s.fileno(), GLib.IOCondition.IN, self.on_webcolor)

    def on_webcolor(self, _fd, _cond):
        while True:
            try:
                m = json.loads(self.webcolor_sock.recv(2048))
            except (BlockingIOError, InterruptedError):
                break
            except (OSError, ValueError):
                break
            if not isinstance(m, dict):
                continue
            if "pipKey" in m:
                self.pip_manual()                 # bar.py's menu: "Picture in picture" (#35)
                continue
            addr, cls, col = str(m.get("addr") or "").replace("0x", ""), str(m.get("cls") or ""), _hexcol(m.get("color"))
            if "backRoot" in m:
                # bar.py: a web app's page has (True) or has not (False) a page behind it; a Back there leaves the app
                # (config/chromium-webapp cs.js, bg.js). BackEdge shows Android's predictive back to home for it.
                if addr:
                    self.web_root[addr] = bool(m["backRoot"])
                continue
            if not addr or not col:
                continue
            self.win_colors[addr] = col
            if cls.startswith("chrome-") and cls != BROWSER_TAB_CLASS and self.class_colors.get(cls) != col:
                self.class_colors[cls] = col
                if not getattr(self, "webcolor_save_id", 0):
                    self.webcolor_save_id = GLib.timeout_add_seconds(5, self.save_webcolors)
            if getattr(self, "motion_ctl", None) is not None:
                self.motion_ctl.on_webcolor(addr)
            if addr == str(getattr(self, "active_addr", "")).replace("0x", ""):
                self.status_for_class(getattr(self, "active_class", "") or cls)
        return True

    def save_webcolors(self):
        # One write a few seconds after a web app's colour changed (not per page), for its next launch.
        self.webcolor_save_id = 0
        try:
            tmp = WEBCOLOR_CACHE + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.class_colors, f)
            os.replace(tmp, WEBCOLOR_CACHE)
        except OSError as e:
            log("web colours: save:", e)
        return False

    def home_if_empty(self, again=0):
        # Closing an app's last window leaves Hyprland on an empty workspace (a blank screen with
        # no nav target). Like a phone, go home instead: over the request socket, 40 ms after the close (#145: a
        # 250 ms timer, then bin/hypr home forked sh, thumb-grab and hyprctl, about 300 ms of empty workspace), and
        # once more 200 ms on in case Hyprland had not counted the window gone yet.
        ws = hypr_json("activeworkspace") or {}
        if ws.get("id", 1) != 1 and ws.get("windows", 1) == 0:
            go_home_now()
        elif again and ws.get("id", 1) != 1:
            GLib.timeout_add(200, self.home_if_empty, 0)
        return False

    def evict_from_home(self, addr):
        # Home (workspace 1) holds only the shell and never rotates (shell/rotate.py). A window
        # that lands there anyway, like Steam's Big Picture (opened by a child process, so the
        # hypr exec workspace rule misses it), gets its own workspace like any app, and the
        # screen follows it. Floating dialogs stay with whatever opened them.
        # Steam's own windows take the screen only while the owner's tap on the tile is fresh (bin/phone-steam
        # stamps it, bin/phone-steam-run clears it when a game starts): Big Picture mapping again after a
        # game was swiped away from the switcher stays in the background instead of pulling the owner in.
        win = next((c for c in hypr_json("clients") or [] if c.get("address") == addr), None)
        if win and (win.get("workspace") or {}).get("id") == 1 and not win.get("floating"):
            follow = True
            if (win.get("class") or "").lower() == "steam":
                try:
                    follow = time.time() - os.path.getmtime(STEAM_SHOWN) < STEAM_SHOWN_S
                except OSError:
                    follow = False
            log("moving", win.get("class"), "off the home workspace" + ("" if follow else ", in the background"))
            hypr_lua(f'hl.dispatch(hl.dsp.window.move({{ workspace = "empty", window = "address:{addr}", follow = {"true" if follow else "false"} }}))')   # the socket, #145
        return False

# phone-overlay.py checks this file: while it names a live process, the overlay is hosted here.
HOSTED_FLAG = os.path.join(os.environ.get("XDG_RUNTIME_DIR", "/tmp"), "phone-overlay.hosted")


def mark_hosted():
    try:
        with open(HOSTED_FLAG, "w") as f:
            f.write(str(os.getpid()))
        atexit.register(lambda: os.path.exists(HOSTED_FLAG) and os.unlink(HOSTED_FLAG))
    except OSError as e:
        log("hosted flag:", e)


if __name__ == "__main__":
    os.environ.setdefault("WEBKIT_DISABLE_DMABUF_RENDERER", "0")
    if Gdk.Display.get_default() is None:
        # No compositor (it crashed, or the session is ending): exit with a message, not a traceback
        # from build(). The unit waits for a live display (phone-wayland-wait) before the next start.
        log("no Wayland display (WAYLAND_DISPLAY=%s), exiting" % os.environ.get("WAYLAND_DISPLAY", ""))
        sys.exit(1)
    # A minute up counts as healthy: the unit's restart counter goes back to 0 (#145). With Restart=always systemd keeps
    # counting every unplanned exit of the uptime (the hang monitor's exit 75, a GPU recovery, a crash), so
    # RestartSteps' backoff grew to 30 s of dead home screen from the sixth one, days apart. A crash loop never
    # lives a minute, so it still backs off. (reset-failed clears NRestarts on a running unit: checked on the phone.)
    GLib.timeout_add_seconds(60, lambda: subprocess.Popen(["systemctl", "--user", "reset-failed", "phone-shell.service"],
                                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) and False)
    Shell().run(None)
