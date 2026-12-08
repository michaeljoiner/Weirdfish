#!/usr/bin/env python3
"""Checks for the pure decision logic of phone-thermald. Run: python3 -I phone-seed/shell/test/thermald_test.py"""
import importlib.util
import os
import sys

here = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("td", os.path.join(here, "..", "thermald.py"))
td = importlib.util.module_from_spec(spec)
spec.loader.exec_module(td)
passed = failed = 0


def check(name, cond):
    global passed, failed
    if cond:
        passed += 1
        print("ok   " + name)
    else:
        failed += 1
        print("FAIL " + name)


def make():
    d = td.Thermald.__new__(td.Thermald)
    d.gear, d.est, d.est_at = 0, None, None
    d.weights, d.tau, d.hyst, d.offset = dict(td.WEIGHTS), td.TAU, td.HYST, 0.0
    return d


# the four stock numbers the ladder is inferred from
check("gear of preheat 40 C is 5", td.gear_of(40.0) == 5)
check("gear of heat 44 C is 9", td.gear_of(44.0) == 9)
check("gear of first step 46 C is 11", td.gear_of(46.0) == 11)
check("gear of threshold 49 C is 14", td.gear_of(49.0) == 14)
check("below 35 C is gear 0", td.gear_of(30.0) == 0)

# stock rows
check("default gear 9 is cpu 4, restrict 1, brightness 4", td.table_entry(td.DEFAULT_TABLE, 9) == (4, -1, 1, 4))
check("default gear 13 takes gear 12", td.table_entry(td.DEFAULT_TABLE, 13) == td.DEFAULT_TABLE[12])
check("default above 14 keeps 14", td.table_entry(td.DEFAULT_TABLE, 20) == td.DEFAULT_TABLE[14])
check("game gear 9 has no cpu cap", td.table_entry(td.GAME_TABLE, 9)[0] == -1)
check("game gear 14 is cpu 9 gpu 4", td.table_entry(td.GAME_TABLE, 14)[:2] == (9, 4))
caps, hot, bcap = td.caps_for(td.table_entry(td.DEFAULT_TABLE, 0))
check("gear 0 changes nothing", caps == (100, 100, 100, 100) and hot == 0 and bcap is None)
caps, hot, bcap = td.caps_for(td.table_entry(td.DEFAULT_TABLE, 14))
check("gear 14 is the full set", caps == (75, 34, 30, 40) and hot == 3 and bcap == 67)
check("restrict 1 -> hot 1, 4 -> 2, 5 -> 3",
      [td.caps_for((-1, -1, r, 0))[1] for r in (0, 1, 4, 5)] == [0, 1, 2, 3])
check("caps never rise as the gear climbs", all(
    all(a >= b for a, b in zip(td.caps_for(td.table_entry(t, g))[0], td.caps_for(td.table_entry(t, g + 1))[0]))
    for t in (td.DEFAULT_TABLE, td.GAME_TABLE) for g in range(0, 16)))
# Except the game GPU at gear 10: the game table steps the GPU down from gear 10 (765 MHz) on purpose, so it does not
# fall from 900 to 439 MHz at gear 11 like the default table (thermald.py GAME_TABLE note, logs/day/steam-1104.md 12:06).
# It is never capped harder than the ordinary app one gear up.
GAME_GPU_EARLY = {10}
check("a game is never capped harder than an ordinary app at the same gear (GPU steps early from gear 10)", all(
    all(a >= b or (i == 3 and g in GAME_GPU_EARLY)
        for i, (a, b) in enumerate(zip(td.caps_for(td.table_entry(td.GAME_TABLE, g))[0], td.caps_for(td.table_entry(td.DEFAULT_TABLE, g))[0])))
    for g in range(0, 16)))
check("the early game GPU step is no harder than the ordinary app one gear up", all(
    td.caps_for(td.table_entry(td.GAME_TABLE, g))[0][3] >= td.caps_for(td.table_entry(td.DEFAULT_TABLE, g + 1))[0][3]
    for g in GAME_GPU_EARLY))

# game windows
for cls in ("gamescope", "steam_app_70", "hl_linux", "Foo.exe"):
    check("game class " + cls, bool(td.GAME_CLASS.search(cls)))
for cls in ("steam", "chromium", "org.phone.shell", ""):
    check("not a game: %r" % cls, not td.GAME_CLASS.search(cls))

# hysteresis: up at once, hold until 2 C below the gear's mark
d = make()
check("climbs at once", d.target_gear(45.0) == 10)
d.gear = 10
check("holds at 44.5 C (mark 45, exit 43)", d.target_gear(44.5) == 10)
check("holds at 43.1 C", d.target_gear(43.1) == 10)
check("leaves at 42.9 C", d.target_gear(42.9) < 10)

# skin estimate: sums to 1, equals the sensors at rest, lags a step
d = make()
r = {k: 38.0 for k in td.WEIGHTS}
sk0 = d.skin(r, 0.0)
check("at rest the estimate equals the sensors", abs(sk0 - 38.0) < 1e-9)
r2 = dict(r, **{"skin-msm-thermal": 60.0, "wide-rfc-thermal": 60.0, "hot-pocket-thermal": 50.0, "battery": 38.0})
sk1 = d.skin(r2, 5.0)
check("one 5 s step moves the estimate by under 0.3 C", 38.0 < sk1 < 38.3)
sk2 = d.skin(r2, 600.0)
check("after 10 minutes it has nearly arrived", sk2 > 0.95 * (0.6 * 38 + 0.3 * 50 + 0.1 * 60) + 0.05 * 38)
d = make()
check("a missing sensor renormalises", abs(d.skin({"battery": 40.0}, 0.0) - 40.0) < 1e-9)

# weights sum to 1
check("weights sum to 1", abs(sum(td.WEIGHTS.values()) - 1.0) < 1e-9)

# #142: brightness cap restore and the clock across suspend, with the side effects stubbed
import tempfile
tmp = tempfile.mkdtemp()
td.BRIGHT_FILE, td.CAP_FILE = os.path.join(tmp, "bright"), os.path.join(tmp, "cap")
level = {"pct": 80}
sets = []
settings = {"autoBrightness": False}
td._backlight = lambda: (level["pct"] * 35, 3500)
td.brightness = lambda: level["pct"]
td.set_brightness = lambda pct: (sets.append(pct), level.__setitem__("pct", int(pct)))
td.cfg_setting = lambda k, d: settings.get(k, d)
d = make()
d.apply_brightness(40)
check("cap 40: brightness set to 40", level["pct"] == 40 and td.read(td.BRIGHT_FILE) == "80 40")
check("cap file holds the raw cap", td.read(td.CAP_FILE) == "1400")
d.apply_brightness(None)
check("lift, untouched: owner's 80 back, files gone", level["pct"] == 80 and not os.path.exists(td.BRIGHT_FILE)
      and not os.path.exists(td.CAP_FILE))
d.apply_brightness(40); level["pct"] = 30; d.apply_brightness(None)
check("lift after the owner lowered it to 30: stays 30", level["pct"] == 30)
level["pct"] = 80; d.apply_brightness(40); d.apply_brightness(60); d.apply_brightness(None)
check("cap 40 then a looser 60, lift: owner's 80 back", level["pct"] == 80)
level["pct"] = 80; settings["autoBrightness"] = True; d.apply_brightness(40); sets.clear(); d.apply_brightness(None)
check("lift with auto-brightness on: no restore (autobright sets its own)", sets == [] and level["pct"] == 40)
settings["autoBrightness"] = False

clock = {"t": 1000.0}
td.boottime = lambda: clock["t"]
td.read = lambda f: "on" if f == td.SCREEN else ("Discharging" if "status" in f else None)
td.game_in_front = lambda: False
applied = []
d = make(); d.last_tick = None; d.below_since = None; d.table_name = "default"; d.applied = None; d.last_notify = -1e9
d.apply = lambda g, t, temp: (applied.append(g), setattr(d, "gear", g), setattr(d, "table_name", t))
temps = {"v": 47.0}
d.readings = lambda: {"battery": temps["v"]}
d.tick()
hot = d.gear
check("hot (47 C battery): gear 11 or more", hot >= 11)
temps["v"] = 30.0; clock["t"] += 3600
d.tick()
check("woken cool after an hour asleep: straight to gear 0", d.gear == 0)
temps["v"] = 47.0; clock["t"] += 10; d.tick(); temps["v"] = 30.0; clock["t"] += 10; d.tick()
check("cool after 10 s awake: steps down by the hold, not at once", d.gear == hot)

print("%d passed, %d failed" % (passed, failed))
sys.exit(1 if failed else 0)
