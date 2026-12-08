#!/usr/bin/env python3
"""Checks for the pure decision logic of phone-memd. Run: python3 phone-seed/shell/test/memd_policy_test.py"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import memd_policy as P  # noqa: E402

CFG = dict(P.DEFAULTS)
MB = 1 << 20
passed = failed = 0


def test(name):
    def deco(fn):
        global passed, failed
        try:
            fn()
            passed += 1
            print("ok   " + name)
        except AssertionError as e:
            failed += 1
            print("FAIL %s %s" % (name, e))
        return fn
    return deco


def app(key, **kw):
    kw.setdefault("cg", "user.slice/user-1000.slice/user@1000.service/app.slice/app-%s-1.scope" % key)
    kw.setdefault("unit", "app-%s-1.scope" % key)
    kw.setdefault("mem", 200 * MB)
    return P.App(key=key, **kw)


@test("fresh background app waits the full delay")
def _():
    a = app("org.gnome.epiphany", bg_since=100.0, last_used=100.0)
    assert P.freeze_candidates([a], 114.9, CFG) == []
    assert P.freeze_candidates([a], 115.0, CFG) == [a.cg]


@test("visible or focused apps are never frozen")
def _():
    v = app("a", visible=True, bg_since=None)
    f = app("b", focused=True, bg_since=0.0)
    assert P.freeze_candidates([v, f], 999.0, CFG) == []


@test("freeze toggle off freezes nothing")
def _():
    a = app("a", bg_since=0.0)
    assert P.freeze_candidates([a], 999.0, dict(CFG, freeze=False)) == []
    assert P.next_freeze_deadline([a], 999.0, dict(CFG, freeze=False)) is None


@test("exemptions: audio, terminal, allow list, inhibitor, protected")
def _():
    cases = {
        "audio": app("org.gnome.epiphany", bg_since=0.0, audio=True),
        "terminal": app("foot", bg_since=0.0),
        "allowed": app("org.gnome.nautilus", bg_since=0.0),
        "inhibit": app("vlc", bg_since=0.0, inhibit=True),
        "protected": app("phone.shell", bg_since=0.0),
    }
    cfg = dict(CFG, allow=["Org.Gnome.Nautilus"])
    for want, a in cases.items():
        assert P.exempt_reason(a, cfg) == want, (want, P.exempt_reason(a, cfg))
        assert P.freeze_candidates([a], 999.0, cfg) == [], want
    assert P.exempt_reason(app("chromium", bg_since=0.0), cfg) is None
    guard = app("x", unit="phone-turn-1.scope")
    assert P.exempt_reason(guard, cfg) == "protected"


@test("the file picker (Nautilus) is never frozen, but still closed when memory runs low")
def _():
    n = app("org.gnome.nautilus", bg_since=0.0, last_used=0.0)
    assert P.freeze_candidates([n], 999.0, CFG) == []
    assert P.next_freeze_deadline([n], 999.0, CFG) is None
    assert P.exempt_reason(n, CFG) is None
    assert P.kill_order([n], CFG) == [n.cg]


@test("a calling web app (no_freeze) keeps its whole browser running, by any of its windows, but can be killed")
def _():
    voice = {"class": "chrome-voice.google.com__-Default"}
    tab = {"class": "chrome-oagpnekhgaaicffknadfoiebfffcegak-Default"}
    b = app("chrome-oagpnekhgaaicffknadfoiebfffcegak-default", bg_since=0.0, last_used=0.0, windows=[tab, voice])
    assert P.no_freeze(b, CFG)
    assert P.freeze_candidates([b], 999.0, CFG) == []
    assert P.next_freeze_deadline([b], 999.0, CFG) is None
    assert P.exempt_reason(b, CFG) is None
    assert P.kill_order([b], CFG) == [b.cg]
    plain = app("chrome-oagpnekhgaaicffknadfoiebfffcegak-default", bg_since=0.0, windows=[tab])
    assert P.freeze_candidates([plain], 999.0, CFG) == [plain.cg]
    assert P.freeze_candidates([b], 999.0, dict(CFG, hot=2)) == [b.cg]       # thermal level 2: frozen like the rest
    assert P.freeze_candidates([b], 999.0, dict(CFG, no_freeze=[])) == [b.cg]


@test("an app that captures (a call) gets no background CPU limits")
def _():
    a = app("chrome-voice.google.com__-default", bg_since=0.0, audio=True)
    assert P.wants_limits(a, CFG)
    a.capture = True
    assert not P.wants_limits(a, CFG)


@test("next freeze deadline is the earliest pending one")
def _():
    a = app("a", bg_since=100.0)
    b = app("b", bg_since=105.0)
    t = app("foot", bg_since=0.0)       # exempt: ignored
    assert abs(P.next_freeze_deadline([a, b, t], 110.0, CFG) - 5.0) < 1e-9
    assert P.next_freeze_deadline([app("c", visible=True)], 1.0, CFG) is None


@test("thaw: frozen app that is visible or focused")
def _():
    a = app("a", frozen=True, visible=True)
    b = app("b", frozen=True)
    c = app("c", frozen=True, focused=True)
    d = app("d", visible=True)
    assert P.thaw_candidates([a, b, c, d]) == [a.cg, c.cg]


@test("thaw-recent picks the n most recently used frozen apps")
def _():
    xs = [app("a", frozen=True, last_used=1), app("b", frozen=True, last_used=9),
          app("c", frozen=True, last_used=5), app("d", last_used=99)]
    assert P.recent_frozen(xs, 2) == [xs[1].cg, xs[2].cg]


@test("memory_low thresholds")
def _():
    assert P.memory_low(0, 0, 0.5, 0.9, CFG) is None
    assert P.memory_low(0, 0, 0.09, 0.9, CFG) == "avail"
    assert P.memory_low(25, 0, 0.5, 0.9, CFG) == "psi-some"
    assert P.memory_low(1, 6, 0.5, 0.9, CFG) == "psi-full"
    assert P.memory_low(10, 1, 0.15, 0.05, CFG) == "swap"
    assert P.memory_low(10, 1, 0.5, 0.05, CFG) is None      # swap full but plenty of RAM
    assert P.memory_low(None, None, None, None, CFG) is None


@test("kill order: frozen first, then least recently used")
def _():
    old = app("old", last_used=10)
    mid = app("mid", last_used=50)
    fz = app("frozen", last_used=90, frozen=True)
    assert P.kill_order([mid, fz, old], CFG) == [fz.cg, old.cg, mid.cg]


@test("kill order never includes foreground, audio, terminals, allowed")
def _():
    xs = [app("fg", visible=True), app("fo", focused=True), app("au", audio=True), app("foot"),
          app("keep"), app("victim", last_used=1)]
    cfg = dict(CFG, allow=["keep"])
    assert P.kill_order(xs, cfg) == [xs[-1].cg]


@test("tiny apps are killed last")
def _():
    tiny = app("tiny", mem=5 * MB, last_used=1, frozen=True)
    big = app("big", mem=300 * MB, last_used=50)
    assert P.kill_order([tiny, big], CFG) == [big.cg, tiny.cg]


@test("cooldown blocks the next kill, then it is allowed")
def _():
    a = app("a")
    assert P.pick_victim([a], CFG, 10.0, 8.0) is None
    assert P.pick_victim([a], CFG, 12.5, 8.0) == a.cg
    assert P.pick_victim([a], CFG, 1.0, None) == a.cg
    assert P.pick_victim([app("foot")], CFG, 99.0, None) is None


@test("free up: kills background apps, reports why others stay")
def _():
    xs = [app("fg", visible=True), app("foot"), app("au", audio=True), app("keep"), app("a"), app("b", frozen=True)]
    kill, skip = P.free_up_list(xs, dict(CFG, allow=["keep"]))
    assert kill == [xs[4].cg, xs[5].cg]
    assert dict(skip)[xs[0].cg] == "foreground"
    assert dict(skip)[xs[1].cg] == "terminal"
    assert dict(skip)[xs[2].cg] == "audio"
    assert dict(skip)[xs[3].cg] == "allowed"


@test("only cgroups under app.slice are managed")
def _():
    base = "user.slice/user-1000.slice/user@1000.service"
    assert P.managed_cgroup(base + "/app.slice/app-foo-1.scope")
    assert P.managed_cgroup(base + "/app.slice/dbus-:1.5-org.gnome.Nautilus@0.service")
    for bad in ("user.slice/user-1000.slice/session-1.scope", base + "/session.slice/phone-server.service",
                base + "/app.slice", base + "/phone-turn-1.scope", base + "/app.slice/phone-turn-3.scope"):
        assert not P.managed_cgroup(bad), bad


@test("a child sub-cgroup maps to its app scope")
def _():
    base = "user.slice/user-1000.slice/user@1000.service/app.slice"
    assert P.app_cgroup(base + "/app-x-1.scope/sub/leaf") == base + "/app-x-1.scope"
    assert P.app_cgroup("user.slice/user-1000.slice/session-1.scope") is None


@test("hot level 1 drops the allow list protection, level 2 the inhibitor one, audio stays")
def _():
    steam = app("steam", bg_since=0.0)
    inh = app("player", bg_since=0.0, inhibit=True)
    au = app("tune", bg_since=0.0, audio=True)
    cool = dict(CFG, allow=["steam"])
    assert P.exempt_reason(steam, cool) == "allowed"
    h1 = dict(cool, hot=1)
    assert P.exempt_reason(steam, h1) is None
    assert P.exempt_reason(inh, h1) == "inhibit"
    h2 = dict(cool, hot=2)
    assert P.exempt_reason(inh, h2) is None
    assert P.exempt_reason(au, dict(cool, hot=3)) == "audio"
    assert P.exempt_reason(app("foot"), dict(cool, hot=3)) == "terminal"


@test("hot level 2 shortens the freeze delay")
def _():
    a = app("x", bg_since=100.0)
    assert P.freeze_candidates([a], 106.0, CFG) == []
    assert P.freeze_candidates([a], 106.0, dict(CFG, hot=2)) == [a.cg]
    assert P.freeze_candidates([a], 106.0, dict(CFG, hot=1)) == []


@test("screen off shortens the freeze delay to 3 s")
def _():
    a = app("x", bg_since=100.0)
    assert P.freeze_candidates([a], 103.0, CFG) == []
    assert P.freeze_candidates([a], 103.0, dict(CFG, screen_off=True)) == [a.cg]
    assert P.next_freeze_deadline([a], 101.0, dict(CFG, screen_off=True)) == 2.0


def scope(unit, **kw):
    base = "user.slice/user-1000.slice/user@1000.service/app.slice/"
    kw.setdefault("first_seen", 0.0)
    sc = P.Scope(cg=base + unit, unit=unit, **kw)
    sc.members = kw.get("members") or [base + unit]
    return sc


@test("a scope that lost its window is stopped after the grace, not before")
def _():
    sc = scope("app-steam-42.scope", had_window=True, lost_at=100.0)
    assert P.headless_due([sc], 119.0, CFG) == []
    assert P.headless_due([sc], 120.0, CFG) == [sc.cg]
    assert P.headless_deadline([sc], 110.0, CFG) == 10.0


@test("a scope with a window, or never shown for under 3 min, is left alone")
def _():
    shown = scope("app-foot-1.scope", had_window=True, lost_at=None)
    young = scope("app-slow-2.scope", first_seen=100.0)
    assert P.headless_due([shown, young], 279.0, CFG) == []
    assert P.headless_due([young], 280.0, CFG) == [young.cg]
    assert P.headless_deadline([shown], 500.0, CFG) is None


@test("audio, the allow list, services and turn scopes keep a windowless scope")
def _():
    au = scope("app-music-1.scope", had_window=True, lost_at=0.0, audio=True)
    al = scope("app-steam-2.scope", had_window=True, lost_at=0.0)
    svc = scope("dbus-x.service", had_window=True, lost_at=0.0)
    turn = scope("app-phone-turn-3.scope", had_window=True, lost_at=0.0)
    cfg = dict(CFG, allow=["steam"])
    assert P.headless_due([au, al, svc, turn], 999.0, cfg) == []
    assert P.headless_deadline([au, al, svc, turn], 999.0, cfg) is None
    # a short allow key does not match inside another word
    x = scope("app-org.mozilla.firefox-4.scope", had_window=True, lost_at=0.0)
    assert P.headless_due([x], 999.0, dict(CFG, allow=["x"])) == [x.cg]


@test("leak guard acts only with the screen off long enough, above the limit, once an hour")
def _():
    big, small = 600 * MB, 60 * MB
    assert P.leak_actions(big, None, {}, 1000.0, CFG) == []          # screen on
    assert P.leak_actions(big, 599.0, {}, 1000.0, CFG) == []         # not off long enough
    assert P.leak_actions(big, 600.0, {}, 1000.0, CFG) == ["server"]
    assert P.leak_actions(small, 9999.0, {}, 1000.0, CFG) == []
    assert P.leak_actions(0, 9999.0, {}, 1000.0, CFG) == []          # not measured
    assert P.leak_actions(big, 9999.0, {"server": 0.0}, 3599.0, CFG) == []
    assert P.leak_actions(big, 9999.0, {"server": 0.0}, 3600.0, CFG) == ["server"]
    assert P.leak_actions(big, 9999.0, {}, 1000.0, dict(CFG, leak_guard=False)) == []


@test("low memory: the shared browser is asked to discard hidden pages first, killed on the next round")
def _():
    assert P.trim_first(True, None, 1000.0, CFG)
    assert not P.trim_first(True, 990.0, 1000.0, CFG)            # asked 10 s ago: memory still low, kill
    assert P.trim_first(True, 1000.0 - 120.0, 1000.0, CFG)       # long ago: ask again
    assert not P.trim_first(False, None, 1000.0, CFG)             # any other app: kill as before


@test("background limits apply only off screen")
def _():
    assert P.wants_limits(app("a", visible=False, focused=False), CFG)
    assert not P.wants_limits(app("a", visible=True), CFG)
    assert not P.wants_limits(app("a", focused=True), CFG)
    portal = app("org.gnome.software", unit="xdg-desktop-portal-gtk.service")
    assert not P.wants_limits(portal, CFG)



@test("Android (Waydroid payload) is one app: frozen in the background, kept for audio, never killed or limited")
def _():
    assert P.app_cgroup("lxc.payload.waydroid/lxc.payload.waydroid/system") == P.ANDROID_CG
    assert P.app_cgroup("/lxc.payload.waydroid") == P.ANDROID_CG
    a = app("waydroid.org.fossify.filemanager", cg=P.ANDROID_CG, unit="lxc.payload.waydroid", bg_since=0.0)
    assert P.freeze_candidates([a], 1000.0, CFG) == [P.ANDROID_CG]
    a.audio = True
    assert P.freeze_candidates([a], 1000.0, CFG) == []                # music from an Android app keeps it
    a.audio = False
    assert P.kill_order([a], CFG) == []
    assert P.free_up_list([a], CFG) == ([], [(P.ANDROID_CG, "android")])
    assert not P.wants_limits(a, CFG)

@test("a cached app (closed into special:cached, #88) dies before frozen and older ones; tiny ones still go last")
def _():
    fz = app("frozen", frozen=True, last_used=1.0, mem=500 << 20)
    old = app("old", last_used=0.0, mem=500 << 20)
    cached = app("org.phone.player", last_used=50.0, mem=80 << 20, windows=[{"address": "0x1", "cached": True}])
    half = app("half", last_used=60.0, mem=80 << 20, windows=[{"address": "0x2", "cached": True}, {"address": "0x3", "cached": False}])
    assert P.is_cached(cached) and not P.is_cached(half) and not P.is_cached(old)
    assert P.kill_order([fz, old, half, cached], CFG) == [cached.cg, fz.cg, old.cg, half.cg]
    cfg = dict(CFG, min_kill_bytes=100 << 20)
    assert P.kill_order([cached, old], cfg) == [old.cg, cached.cg]



@test("reclaim: skipped while RAM is plentiful, done when it is short")
def _():
    olds = [app("o%d" % i, frozen=True, last_used=float(i)) for i in range(4)]
    a = olds[0]
    assert P.reclaim_verdict(a, olds, 100.0, True, None, 0.47) == "skip"
    assert P.reclaim_verdict(a, olds, 100.0, True, None, 0.30) == "go"


@test("reclaim: top 3 recent apps stay warm at 25-35% MemAvailable, warm tier drops to 0 below 25% (#292)")
def _():
    apps = [app("a", frozen=True, last_used=10.0), app("b", frozen=True, last_used=50.0),
            app("c", frozen=True, last_used=40.0), app("d", frozen=True, last_used=30.0),
            app("fg", visible=True, focused=True, last_used=99.0)]
    v_warm = {x.key: P.reclaim_verdict(x, apps, 100.0, True, None, 0.30) for x in apps if x.frozen}
    assert v_warm == {"a": "go", "b": "skip", "c": "skip", "d": "skip"}, v_warm
    v_low = {x.key: P.reclaim_verdict(x, apps, 100.0, True, None, 0.20) for x in apps if x.frozen}
    assert v_low == {"a": "go", "b": "go", "c": "go", "d": "go"}, v_low


@test("browser_trim_needed: proactively discards hidden browser tabs below 20% MemAvailable (#292)")
def _():
    assert P.browser_trim_needed(0.18, True, False, None, 1000.0, CFG)
    assert not P.browser_trim_needed(0.25, True, False, None, 1000.0, CFG)   # plentiful RAM
    assert not P.browser_trim_needed(0.18, True, True, None, 1000.0, CFG)    # browser visible
    assert not P.browser_trim_needed(0.18, False, False, None, 1000.0, CFG)  # not browser
    assert not P.browser_trim_needed(0.18, True, False, 990.0, 1000.0, CFG)  # within cooldown


@test("reclaim: a screen on pushes the job RECLAIM_ON_DELAY past it; thawed apps are dropped")
def _():
    apps = [app("a", frozen=True, last_used=1.0)] + [app("r%d" % i, frozen=True, last_used=50.0 + i) for i in range(3)]
    a = apps[0]
    assert P.reclaim_verdict(a, apps, 100.0, False, 95.0, 0.2) == 95.0 + P.RECLAIM_ON_DELAY
    assert P.reclaim_verdict(a, apps, 120.0, False, 95.0, 0.2) == "go"
    a.frozen = False
    assert P.reclaim_verdict(a, apps, 120.0, False, 95.0, 0.2) == "skip"
    assert P.reclaim_verdict(None, apps, 120.0, True, None, 0.2) == "skip"

print("%d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
