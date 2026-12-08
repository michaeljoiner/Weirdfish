"""Pure decision logic for phone-memd (no I/O, no clocks: callers pass `now`).

Who gets frozen, who is exempt, who is killed next, when memory is "low".
Tested by shell/test/memd_policy_test.py (plain python3, no phone needed).
"""
from dataclasses import dataclass, field

# Window classes (lowercase) that run long jobs or are the user's terminal: never frozen or killed.
TERMINAL_CLASSES = frozenset({
    "foot", "footclient", "kgx", "org.gnome.console", "org.gnome.ptyxis", "alacritty", "kitty",
    "xterm", "org.wezfurlong.wezterm", "com.mitchellh.ghostty", "konsole", "gnome-terminal",
})
# Classes that are never ours to touch, even if one ends up inside app.slice.
NEVER_CLASSES = frozenset({"phone.shell", "phone-overlay", "squeekboard", ""})
# Waydroid's LXC payload (system cgroup, outside app.slice): every waydroid.* window belongs to it, so
# Android is one app here. memd freezes and thaws it through Waydroid's container service (D-Bus) and
# never kills it (the kernel OOM killer and phone-waydroid's idle stop own that).
ANDROID_CG = "lxc.payload.waydroid"


def is_android(cg):
    return cg == ANDROID_CG
# cgroup leaf names (unit names) that are never managed. Match is a substring test.
NEVER_UNITS = ("phone-turn", "phone-server", "phone-shell", "phone-locker", "phone-memd", "phone-hapticd", "phone-notifyd",
               "phone-rotate", "phone-autobright", "phone-overlay", "hyprland", "xdg-desktop-portal", "pipewire", "wireplumber", "squeekboard",
               "dbus-broker", "networkmanager", "gnome-keyring", "at-spi", "gvfs", "dconf", "tracker")
# Window classes (lowercase) that answer other apps over D-Bus and so are never frozen (a frozen one
# cannot answer); memory pressure still closes them like any app. Nautilus is the file picker of every
# app (phone-files.portal): left open in the background and frozen, it held a file picker request
# until it was shown again (2026-10-21).
NO_FREEZE_CLASSES = frozenset({"org.gnome.nautilus"})
# Web app windows that must keep running off screen to hear an incoming call (DEFAULTS "no_freeze"; docs/CALLS.md):
# the app that owns one of them is never frozen while that window is open, but is still trimmed and closed when memory
# runs low. Matched against every window of the app, not only the last one used: a shared web app lives in the
# browser's process tree, whose key is whichever tab or web app had focus last.
# Apps whose sleep/idle inhibitor does not keep them running off screen: Steam holds one all the time,
# so Big Picture and its web helpers kept 20 to 25% of a core busy in the background (2026-10-17). Off
# screen they are frozen like any app (a game pauses, as on a phone); the allow list still overrides.
INHIBIT_IGNORED_UNITS = ("app-steam",)

DEFAULTS = {
    "freeze": True,              # freeze background apps (Settings > Memory toggle)
    "freeze_delay_s": 15.0,      # no window on a visible workspace for this long
    "allow": [],                 # window classes (lowercase) kept running: never frozen, never killed
    "no_freeze": ["chrome-voice.google.com__-default"],   # window classes whose app is never frozen while the window is
                                 # open (Google Voice rings in the background); memory pressure still closes it
    "kill_some_avg10": 20.0,     # PSI memory "some" avg10 (percent of time stalled) at or above: kill
    "kill_full_avg10": 5.0,      # PSI memory "full" avg10 at or above: kill
    "kill_avail_frac": 0.10,     # MemAvailable below this share of RAM: kill
    "kill_swap_free_frac": 0.10, # swap nearly full (free share below this) and MemAvailable < 20%: kill
    "kill_cooldown_s": 4.0,      # wait this long after a kill before the next one
    "min_kill_bytes": 40 << 20,  # a candidate smaller than this is skipped unless nothing else is left
    "recent_thaw_n": 3,          # thaw-recent: the n most recently used frozen apps
    "hot": 0,                    # thermal level 0..3, runtime only (set by phone-thermald, never saved)
    "hot_freeze_delay_s": 5.0,   # freeze delay while hot >= 2
    "screen_off_freeze_s": 3.0,  # freeze delay while the screen is off (iOS suspends apps at lock)
    "headless_grace_s": 20.0,    # an app scope that lost its last window is stopped after this long
    "headless_new_s": 180.0,     # an app scope that never showed a window is stopped after this long
    "bg_cpu_weight": 25,         # cpu.weight of a background app that keeps running (audio, allow list)
    "bg_uclamp_max": 40,         # its cpu.uclamp.max in percent (kernels with uclamp), keeps it on cheap OPPs
    "bg_cpus": "0-3",            # its CPUs (the A510 cluster) when the cpuset controller is delegated
    "browser_trim_s": 120.0,     # low memory: ask the shared browser to discard hidden pages, kill it only
                                 # if memory is still low after that, and at most one ask per this long
    "browser_trim_avail_frac": 0.20,  # moderate pressure: discard hidden browser tabs before hitting the 10% kill cliff (#292)
    "reclaim_keep_recent": 3,    # keep the 3 most recently used background apps warm in RAM (#292, matches recent_thaw_n)
    "leak_guard": True,          # restart phone-server if its own memory runs away while the screen is off
    "leak_server_mb": 512,       # node's private memory (RssAnon + VmSwap; normally 40 to 60 MB). Not the
                                 # cgroup's memory.current: that counts page cache of model files the voice
                                 # and translate helpers read, which is not a leak (docs/MEMORY.md)
    "leak_screen_off_s": 600.0,  # only after the screen has been off this long
    "leak_every_s": 3600.0,      # at most one action per service per this long
}


@dataclass
class App:
    cg: str                      # cgroup path relative to /sys/fs/cgroup
    key: str                     # window class, lowercase (the allow list key)
    name: str = ""
    unit: str = ""               # cgroup leaf, e.g. app-org.gnome.Epiphany-123.scope
    visible: bool = False        # a window of it is on a workspace shown on a monitor
    focused: bool = False        # its window is the active one
    frozen: bool = False
    last_used: float = 0.0       # monotonic seconds: last time it was visible
    bg_since: float | None = None   # since when it has had no visible window (None while visible)
    mem: int = 0                 # memory.current + memory.swap.current, bytes
    audio: bool = False          # a PipeWire stream (playing or capturing) belongs to it
    capture: bool = False        # an audio or video capture stream belongs to it (a call, a recording)
    inhibit: bool = False        # holds a logind sleep/idle inhibitor
    windows: list = field(default_factory=list)
    extra: list = field(default_factory=list)    # companion cgroups frozen, killed and counted with it (memd.companions)
    limited: bool = False        # background CPU limits applied (bg_cpu_weight, bg_uclamp_max, bg_cpus)


# Reclaim of a frozen app's memory into zram (memd's memory.reclaim, #143 item 2). Pushing 300 MB costs about 0.87 s
# of CPU, and touching it again about 125 ms more than resident memory (5000 major faults; measured on the phone
# 2026-11-09, 400 MB test process, a big core). Before 2026-11-09 memd reclaimed 75% of every app 3 s after its freeze
# whatever RAM was free: an app left 18 s ago was already 75% in zram, and at lock the work landed after the suspend.
RECLAIM_AVAIL = 0.35        # only while MemAvailable is under this share of RAM: with more free, nothing is gained
RECLAIM_WARM_AVAIL = 0.25   # below this share of RAM, drop the recent-app warm tier to 0 so low memory is never starved (#292)
RECLAIM_OFF_DELAY = 0.5     # screen off at the freeze: at once, finished well before the suspend 5 s later
RECLAIM_ON_DELAY = 20.0     # screen on: wait, the owner may come back to it (and again after a screen on)
RECLAIM_KEEP_RECENT = 3     # the 3 most recently used background apps keep their memory while avail >= RECLAIM_WARM_AVAIL (#292)


def reclaim_verdict(a, apps, now, screen_off, on_since, avail, keep_recent=RECLAIM_KEEP_RECENT):
    """What memd's reclaim worker does with a frozen app whose job is due: "go", "skip" (dropped), or a later
    monotonic time to look again (the screen came on: RECLAIM_ON_DELAY from then). avail: MemAvailable / MemTotal."""
    if a is None or not a.frozen:
        return "skip"
    if not screen_off and on_since is not None and now - on_since < RECLAIM_ON_DELAY:
        return on_since + RECLAIM_ON_DELAY
    if avail >= RECLAIM_AVAIL:
        return "skip"
    keep = max(0, int(keep_recent)) if avail >= RECLAIM_WARM_AVAIL else 0
    if keep > 0:
        recent = sorted((b for b in apps if not (b.visible or b.focused)), key=lambda b: b.last_used, reverse=True)
        if a in recent[:keep]:
            return "skip"
    return "go"


def exempt_reason(app, cfg):
    """Why this app must stay running in the background, or None when it may be frozen or killed."""
    key = app.key.lower()
    unit = app.unit.lower()
    if key in NEVER_CLASSES or any(s in unit for s in NEVER_UNITS):
        return "protected"
    if app.audio:
        return "audio"
    if key in TERMINAL_CLASSES:
        return "terminal"
    hot = cfg.get("hot", 0)
    # Thermal level 1 and up: the allow list stops protecting an app that is off screen (Steam web
    # helpers). Level 2 and up: a sleep or idle inhibitor stops protecting it too. Audio, terminals
    # and the phone's own units stay exempt at every level.
    if hot < 1 and key in {a.lower() for a in cfg.get("allow", [])}:
        return "allowed"
    if hot < 2 and app.inhibit and not any(s in unit for s in INHIBIT_IGNORED_UNITS):
        return "inhibit"
    return None


def no_freeze(app, cfg):
    """True when the app must not be frozen although nothing exempts it: the file picker (NO_FREEZE_CLASSES), or a
    window of a class in cfg "no_freeze" (a calling web app; not from thermal level 2 on, when every app off screen
    is frozen). Unlike the exemptions it does not protect the app from the low memory killer."""
    keys = {app.key.lower()} | {str(w.get("class") or "").lower() for w in app.windows or []}
    if keys & NO_FREEZE_CLASSES:
        return True
    if cfg.get("hot", 0) >= 2:
        return False
    return bool(keys & {str(c).lower() for c in cfg.get("no_freeze", [])})


def freeze_delay(cfg):
    d = cfg.get("freeze_delay_s", 15.0)
    if cfg.get("hot", 0) >= 2:
        d = min(d, cfg.get("hot_freeze_delay_s", 5.0))
    if cfg.get("screen_off"):
        d = min(d, cfg.get("screen_off_freeze_s", 3.0))
    return d


def leak_actions(server_private, off_for, last, now, cfg):
    """["server"] when phone-server's node process holds more private memory (anon + swap) than
    leak_server_mb, the screen has been off for leak_screen_off_s, and the last restart is at least
    leak_every_s ago (last: name -> time); else []. The shell's web process is not handled here:
    WebKit's own memory pressure handler limits it (phone-shell.py web_context_with_memory_limit)."""
    if not cfg.get("leak_guard", True) or off_for is None or off_for < cfg.get("leak_screen_off_s", 600.0):
        return []
    lim = cfg.get("leak_server_mb", 512) * (1 << 20)
    if server_private and server_private > lim and now - last.get("server", -1e9) >= cfg.get("leak_every_s", 3600.0):
        return ["server"]
    return []


def wants_limits(app, cfg):
    """A background app that keeps running (exempt, or waiting for its freeze) gets the
    background CPU limits; a visible or focused one never does, nor the phone's own units.
    Frozen apps keep whatever they had (they do not run). An app that captures (a call, a recording) runs real time
    work and gets no limits either, like Android's foreground service for a VoIP call (issue #651)."""
    return (not (app.visible or app.focused) and not app.capture and exempt_reason(app, cfg) != "protected"
            and not is_android(app.cg))


@dataclass
class Scope:
    """An app scope under app.slice as seen on disk, windows or not (memd.scan_scopes)."""
    cg: str
    unit: str
    first_seen: float
    had_window: bool = False
    lost_at: float | None = None   # when its last window went away (None while it has one)
    audio: bool = False
    members: list = field(default_factory=list)   # every cgroup of the app (browser scope + companions)


def _headless_exempt(s, cfg):
    units = [s.unit.lower()] + [m.rsplit("/", 1)[-1].lower() for m in s.members]
    if not units[0].startswith("app-") or not units[0].endswith(".scope"):
        return True
    if any("phone-turn" in u or any(n in u for n in NEVER_UNITS) for u in units):
        return True
    if s.audio:
        return True
    allow = {a.lower() for a in cfg.get("allow", [])}
    for u in units:
        words = set(u[4:-6].replace(".", "-").split("-"))
        if any(a and (a in words or u.startswith("app-%s-" % a)) for a in allow):
            return True
    return False


def _headless_left(s, now, cfg):
    """Seconds until this windowless scope is due (<= 0: due now), or None while it has a window."""
    if s.had_window:
        if s.lost_at is None:
            return None
        return cfg.get("headless_grace_s", 20.0) - (now - s.lost_at)
    return cfg.get("headless_new_s", 180.0) - (now - s.first_seen)


def headless_due(scopes, now, cfg):
    """Windowless app scopes to stop now: one that had a window and lost it for headless_grace_s,
    or one that never showed a window for headless_new_s. memd passes one Scope per app (a
    browser scope and its companion scopes together). Audio and the allow list keep a scope;
    inhibitors do not (Steam holds one all the time, and a closed app holding the phone awake is
    exactly the drain this stops)."""
    out = []
    for s in scopes:
        left = _headless_left(s, now, cfg)
        if left is not None and left <= 0 and not _headless_exempt(s, cfg):
            out.append(s.cg)
    return out


def headless_deadline(scopes, now, cfg):
    """Seconds until the next windowless scope is due (for poll() timeouts), or None."""
    best = None
    for s in scopes:
        left = _headless_left(s, now, cfg)
        if left is None or _headless_exempt(s, cfg):
            continue
        left = max(0.0, left)
        best = left if best is None else min(best, left)
    return best


def state_of(app):
    if app.frozen:
        return "frozen"
    return "foreground" if app.visible else "background"


def freeze_candidates(apps, now, cfg):
    """cgroups to freeze now: not frozen, off every visible workspace for freeze_delay_s, not exempt."""
    if not cfg.get("freeze", True):
        return []
    out = []
    for a in apps:
        if a.frozen or a.visible or a.focused or a.bg_since is None:
            continue
        if now - a.bg_since < freeze_delay(cfg):
            continue
        if exempt_reason(a, cfg) or no_freeze(a, cfg):
            continue
        out.append(a.cg)
    return out


def next_freeze_deadline(apps, now, cfg):
    """Seconds until the earliest pending freeze (for poll() timeouts), or None."""
    if not cfg.get("freeze", True):
        return None
    best = None
    for a in apps:
        if (a.frozen or a.visible or a.focused or a.bg_since is None or exempt_reason(a, cfg)
                or no_freeze(a, cfg)):
            continue
        left = max(0.0, freeze_delay(cfg) - (now - a.bg_since))
        best = left if best is None else min(best, left)
    return best


def thaw_candidates(apps):
    """Frozen apps that have a window on screen again (visible or focused)."""
    return [a.cg for a in apps if a.frozen and (a.visible or a.focused)]


def recent_frozen(apps, n):
    """The n most recently used frozen apps (most recent first), for thaw-recent."""
    fr = sorted((a for a in apps if a.frozen), key=lambda a: a.last_used, reverse=True)
    return [a.cg for a in fr[:max(0, n)]]


def memory_low(psi_some10, psi_full10, avail_frac, swap_free_frac, cfg):
    """True when the system should give memory back by killing a background app."""
    if avail_frac is not None and avail_frac < cfg.get("kill_avail_frac", 0.10):
        return "avail"
    if psi_full10 is not None and psi_full10 >= cfg.get("kill_full_avg10", 5.0):
        return "psi-full"
    if psi_some10 is not None and psi_some10 >= cfg.get("kill_some_avg10", 20.0):
        return "psi-some"
    if (swap_free_frac is not None and swap_free_frac < cfg.get("kill_swap_free_frac", 0.10)
            and avail_frac is not None and avail_frac < 0.20):
        return "swap"
    return None


def is_cached(app):
    """A closed app kept cached (Player in special:cached, #88): every window of it is a cached one."""
    return bool(app.windows) and all(w.get("cached") for w in app.windows)


def kill_order(apps, cfg):
    """Background apps in the order they should die: cached ones first (the owner closed them already,
    as Android kills its cached processes before the ones still in recents), then frozen, then least
    recently used. Never the foreground app, never an exempt one. Tiny apps (min_kill_bytes) go last
    because killing them frees nothing worth the lost state."""
    cand = [a for a in apps if not a.visible and not a.focused and not exempt_reason(a, cfg) and not is_android(a.cg)]
    floor = cfg.get("min_kill_bytes", 0)
    cand.sort(key=lambda a: (a.mem < floor, not is_cached(a), not a.frozen, a.last_used))
    return [a.cg for a in cand]


def trim_first(is_browser, last_trim, now, cfg):
    """True when the chosen victim is the shared browser and it has not been asked to discard its
    hidden pages within browser_trim_s: ask it (per tab, through Chromium) instead of killing every
    tab and web app at once (issue #261). A second low-memory round after that kills it."""
    return bool(is_browser) and (last_trim is None or now - last_trim >= cfg.get("browser_trim_s", 120.0))


def browser_trim_needed(avail_frac, is_browser, visible, last_trim, now, cfg):
    """Proactively discard hidden Chromium tabs under moderate pressure (MemAvailable < browser_trim_avail_frac,
    default 20%) while the browser is in the background, before hitting the 10% kill cliff (#292)."""
    if visible or avail_frac is None:
        return False
    if avail_frac >= cfg.get("browser_trim_avail_frac", 0.20):
        return False
    return trim_first(is_browser, last_trim, now, cfg)


def pick_victim(apps, cfg, now, last_kill):
    """The next cgroup to kill, or None (cooldown running, or nobody eligible)."""
    if last_kill is not None and now - last_kill < cfg.get("kill_cooldown_s", 4.0):
        return None
    order = kill_order(apps, cfg)
    return order[0] if order else None


def free_up_list(apps, cfg):
    """Apps the "Free up memory" button closes: every background app except the exempt ones
    (audio, terminals, the allow list, inhibitors). Returns (to_kill, skipped) as
    (cg list, [(cg, reason)])."""
    kill, skip = [], []
    for a in apps:
        if a.visible or a.focused:
            skip.append((a.cg, "foreground"))
            continue
        r = exempt_reason(a, cfg) or ("android" if is_android(a.cg) else None)
        if r:
            skip.append((a.cg, r))
        else:
            kill.append(a.cg)
    return kill, skip


def managed_cgroup(path):
    """Only scopes and services under the user manager's app.slice are manageable."""
    if "/app.slice/" not in path + "/" and not path.endswith("/app.slice"):
        return False
    leaf = path.rstrip("/").rsplit("/", 1)[-1]
    if leaf == "app.slice":
        return False
    if "phone-turn-" in path:
        return False
    return leaf.endswith((".scope", ".service"))


def app_cgroup(path):
    """Reduce a process cgroup path to the app's unit cgroup directly under app.slice
    (a WebKit child may sit in a deeper sub-cgroup of the scope), or ANDROID_CG for any process of
    Waydroid's payload. None if not managed."""
    parts = path.strip("/").split("/")
    if parts[0] == ANDROID_CG:
        return ANDROID_CG
    if "app.slice" not in parts:
        return None
    i = parts.index("app.slice")
    if i + 1 >= len(parts):
        return None
    cg = "/".join(parts[:i + 2])
    return cg if managed_cgroup(cg) else None
