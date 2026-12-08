#!/usr/bin/env python3
"""Drives Memd.sync/freeze/thaw/kill against a fake cgroup tree and fake Hyprland answers.
Run: python3 phone-seed/shell/test/memd_daemon_test.py (no phone needed)."""
import os, sys, tempfile, json
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
sys.dont_write_bytecode = True
tmp = tempfile.mkdtemp()
os.environ["XDG_RUNTIME_DIR"] = tmp
os.environ["HOME"] = tmp
import memd as M  # noqa: E402

M.CG = os.path.join(tmp, "cg")
M.STATE = os.path.join(tmp, "state"); M.THUMBS = os.path.join(M.STATE, "thumbs"); M.CONF = os.path.join(M.STATE, "memd.json")
M.APPS_DIR = os.path.join(tmp, "apps"); M.KILLED_FILE = os.path.join(tmp, "killed.json")
os.makedirs(M.THUMBS); os.makedirs(M.APPS_DIR)
BASE = "user.slice/user-1000.slice/user@1000.service/app.slice"
def mk(unit, pid):
    d = os.path.join(M.CG, BASE, unit); os.makedirs(d)
    for f, v in (("cgroup.freeze", "0\n"), ("memory.current", "%d\n" % (100 << 20)), ("memory.swap.current", "0\n"), ("cgroup.procs", "")):
        open(os.path.join(d, f), "w").write(v)
    return BASE + "/" + unit
cgs = {"web": mk("app-epiphany-11.scope", 11), "foot": mk("app-foot-12.scope", 12), "files": mk("app-nautilus-13.scope", 13)}
open(os.path.join(M.APPS_DIR, "app-epiphany-11.cmd"), "w").write("org.gnome.Epiphany\nepiphany --application-mode https://x\n")
open(os.path.join(M.THUMBS, "0xa.jpg"), "wb").write(b"jpg")
pids = {11: cgs["web"], 12: cgs["foot"], 13: cgs["files"]}
M.cgroup_of_pid = lambda pid: pids.get(pid)
state = {"ws": 2}
def client(addr, cls, pid, ws): return {"address": addr, "class": cls, "pid": pid, "title": cls, "mapped": True, "hidden": False, "workspace": {"id": ws}, "focusHistoryID": 0}
def req(d, cmd):
    if cmd == "j/clients": return [client("0xa", "org.gnome.Epiphany", 11, 2), client("0xb", "foot", 12, 3), client("0xc", "org.gnome.Nautilus", 13, 4)]
    if cmd == "j/monitors": return [{"activeWorkspace": {"id": state["ws"]}}]
    if cmd == "j/activewindow": return {"address": {2: "0xa", 3: "0xb", 4: "0xc"}.get(state["ws"])}
M.hypr_request = req
M.pw_audio_pids = lambda: set(); M.inhibitor_pids = lambda: set()
m = M.Memd(); m.hdir = "x"
ok = fail = 0
def check(name, cond):
    global ok, fail
    if cond: ok += 1; print("ok   " + name)
    else: fail += 1; print("FAIL " + name)
fz = lambda k: open(os.path.join(M.CG, cgs[k], "cgroup.freeze")).read().strip()
m.sync(0.0)
check("three apps found", len(m.apps) == 3)
check("epiphany is foreground", m.apps[cgs["web"]].visible and not m.apps[cgs["files"]].visible)
m.reclaim_enabled = lambda: False
m.freeze_due(10.0); check("nothing frozen before 15 s", fz("files") == "0")
m.freeze_due(16.0)
check("file picker (Nautilus) never frozen, NO_FREEZE_CLASSES", fz("files") == "0")
check("terminal never frozen", fz("foot") == "0")
check("foreground never frozen", fz("web") == "0")
state["ws"] = 4; m.sync(20.0)
check("focus thaws the app", fz("files") == "0")
check("epiphany now background", not m.apps[cgs["web"]].visible and m.apps[cgs["web"]].bg_since == 20.0)
m.freeze_due(36.0); check("epiphany frozen 15 s after leaving", fz("web") == "1")
m.cfg["allow"] = ["org.gnome.epiphany"]; m.thaw(cgs["web"], "t", 40.0); m.freeze_due(100.0)
check("allow list keeps it running", fz("web") == "0")
m.cfg["allow"] = []; m.apps[cgs["web"]].bg_since = 0.0; m.apps[cgs["web"]].last_used = 1.0
os.makedirs(os.path.join(M.CG, cgs["web"], "x"), exist_ok=True)
m.kill(cgs["web"], "test", 101.0)
check("kill wrote cgroup.kill", open(os.path.join(M.CG, cgs["web"], "cgroup.kill")).read() == "1")
rec = m.killed[0]
check("killed record has launch command and snapshot", rec["cmd"].startswith("epiphany") and rec["appId"] == "org.gnome.Epiphany" and os.path.exists(os.path.join(M.THUMBS, rec["thumb"])))
m.sync(102.0); check("dead app is not re-adopted while winding down", cgs["web"] not in m.apps and len(m.killed) == 1)
st = m.command({"cmd": "status"}, 103.0)
check("status lists apps with states", {a["key"]: a["state"] for a in st["apps"]}["foot"] == "background")
m.command({"cmd": "free"}, 104.0)
check("free kills background non-exempt, spares terminal", cgs["files"] in m.apps and cgs["foot"] in m.apps)
m.command({"cmd": "forget", "id": rec["id"]}, 105.0)
check("forget removes the card and its thumbnail", not any(k["id"] == rec["id"] for k in m.killed) and not os.path.exists(os.path.join(M.THUMBS, rec["thumb"])))
m.command({"cmd": "set", "freeze": False, "allow": ["A"], "kill_some_avg10": 7}, 106.0)
check("settings persist", json.load(open(M.CONF))["allow"] == ["a"] and m.cfg["kill_some_avg10"] == 7)
# Chromium web app: the browser's scope has the window, its children sit in a companion scope.
cgs["chr"] = mk("app-org.chromium.Chromium-21.scope", 21); cgs["chrkids"] = mk("app-chrome-m.youtube.com__-Default-21.scope", 22)
mk("app-other-210.scope", 210)
pids[21] = cgs["chr"]
old_req = M.hypr_request
M.hypr_request = lambda d, cmd: (old_req(d, cmd) + [client("0xd", "chrome-m.youtube.com__-Default", 21, 5)]) if cmd == "j/clients" else old_req(d, cmd)
m.sync(200.0)
check("companion scope found by PID suffix", m.apps[cgs["chr"]].extra == [cgs["chrkids"]])
check("memory counts the companion", (m.update_mem() or m.apps[cgs["chr"]].mem) == 200 << 20)
m.cfg["freeze"] = True; m.freeze_due(230.0)
check("freeze takes the companion too", fz("chr") == "1" and fz("chrkids") == "1")
m.thaw(cgs["chr"], "t", 231.0)
check("thaw releases both", fz("chr") == "0" and fz("chrkids") == "0")
m.kill(cgs["chr"], "test", 232.0)
check("kill takes the companion too", open(os.path.join(M.CG, cgs["chrkids"], "cgroup.kill")).read() == "1")
# A cached app (Player closed into special:cached, #88): frozen like any background window, killed under pressure with
# no "closed for memory" card (the owner had closed it).
cgs["pl"] = mk("app-org.phone.Player-31.scope", 31); pids[31] = cgs["pl"]
old_req2 = M.hypr_request
def cached_client(addr, cls, pid):
    c = client(addr, cls, pid, -98); c["workspace"]["name"] = "special:cached"; return c
M.hypr_request = lambda d, cmd: (old_req2(d, cmd) + [cached_client("0xe", "org.phone.Player", 31)]) if cmd == "j/clients" else old_req2(d, cmd)
m.sync(300.0)
check("cached window is noted", m.apps[cgs["pl"]].windows[0]["cached"] is True)
check("cached app is background, not visible", not m.apps[cgs["pl"]].visible)
cards = len(m.killed)
m.kill(cgs["pl"], "test", 301.0)
check("cached kill writes cgroup.kill", open(os.path.join(M.CG, cgs["pl"], "cgroup.kill")).read() == "1")
check("cached kill leaves no card", len(m.killed) == cards and cgs["pl"] not in m.apps)
# The heartbeat's audio rescan runs its slow half on a worker (#143 item 4): the flags come back through the pipe, and a
# forced scan started meanwhile wins over the slower heartbeat scan.
import time as _t, select as _sel
music = {"pids": {11}}
M.AP.streams = lambda video=False: (set(music["pids"]), set())
M.AP.audible = lambda: True
slow = {"s": 0.0}
real_gather = M.gather_exempt
def slow_gather():
    snap = set(music["pids"])                 # what the streams were when this scan started
    _t.sleep(slow["s"])
    return {"playing": bool(snap), "heard": True if snap else None, "play": {cgs["web"]} if snap else set(),
            "cap": set(), "inh": set()}
M.gather_exempt = slow_gather
def wait_done(timeout=2.0):
    if _sel.select([m.scan_r], [], [], timeout)[0]:
        m.scan_done(500.0); return True
    return False
m.scan_at = -99.0; m.scan_exempt_async(400.0)
check("async scan: busy while the worker runs", m.scan_busy)
check("async scan: result arrives through the pipe", wait_done())
check("async scan: audio flag applied on the main loop", m.apps[cgs["web"]].audio and not m.scan_busy)
music["pids"] = set(); slow["s"] = 0.3; m.scan_at = -99.0
m.scan_exempt_async(410.0)
music["pids"] = {11}; slow["s"] = 0.0
m.scan_exempt(410.1, force=True)            # a forced scan (before a freeze) while the slow one runs: music on
check("forced scan sets the flag at once", m.apps[cgs["web"]].audio)
check("the older async result arrives", wait_done())
check("and does not overwrite the newer forced scan", m.apps[cgs["web"]].audio)
m.scan_exempt_async(411.0); check("rate limit: no new scan within 3 s of the last", not m.scan_busy)
# Reclaim policy (#143 item 2): the worker asks memd_policy.reclaim_verdict when a job is due.
calls = []
M.reclaim = lambda path, want: calls.append(path.split("/")[-2]) or True
mem = {"avail": 30}
M.meminfo = lambda: {"MemTotal": 100, "MemAvailable": mem["avail"], "SwapTotal": 100, "SwapFree": 90}
m.reclaim_enabled = lambda: True
for k in ("web", "foot", "files"):
    a_ = m.apps.get(cgs[k])
    if a_: a_.frozen, a_.visible, a_.focused = True, False, False
m.apps[cgs["web"]].last_used, m.apps[cgs["foot"]].last_used, m.apps[cgs["files"]].last_used = 1.0, 500.0, 400.0
m.cfg["screen_off"] = True; m.on_since = None
m.cfg["reclaim_keep_recent"] = 2
for k in ("web", "foot", "files"):
    m.queue_reclaim(cgs[k], _t.monotonic())
_t.sleep(0.4)
check("reclaim: the oldest app is reclaimed when RAM is short", "app-epiphany-11.scope" in calls)
check("reclaim: the two most recent keep their memory", "app-foot-12.scope" not in calls and "app-nautilus-13.scope" not in calls)
# Default warm tier keeps 3 recent apps at 25-35% MemAvailable (#292), drops to 0 below 25%, and prepare-game queues forced reclaim
calls.clear()
m.cfg["reclaim_keep_recent"] = 3
m.apps[cgs["web"]].last_used = 300.0   # top 3: foot (500), files (400), web (300); chromium is older
m.queue_reclaim(cgs["web"], _t.monotonic())
_t.sleep(0.25)
check("reclaim: 3-app warm tier keeps all 3 recent apps resident at 30% avail (#292)", "app-epiphany-11.scope" not in calls)
unloaded = []
m.unload_opencode = lambda: unloaded.append(1) or True
prep = m.command({"cmd": "prepare-game"}, 600.0)
_t.sleep(0.25)
check("prepare-game: queues forced reclaim asynchronously and unloads opencode (#292)", prep.get("ok") and prep.get("reclaimed", 0) >= 1 and bool(unloaded))
calls.clear()
calls.clear(); mem["avail"] = 50
m.queue_reclaim(cgs["web"], _t.monotonic()); _t.sleep(0.3)
check("reclaim: nothing while RAM is plentiful", calls == [])
calls.clear(); mem["avail"] = 20
m.cfg["screen_off"] = False; m.on_since = _t.monotonic() - 100
m.apps[cgs["web"]].frozen = False
m.freeze(cgs["web"], _t.monotonic()); _t.sleep(0.3)
job = [j for j in m.reclaim_q if j[0] == cgs["web"]]
check("reclaim: a freeze with the screen on waits RECLAIM_ON_DELAY", calls == [] and job and job[0][1] - _t.monotonic() > 19)
# the saved allow list survives a restart (bugaudit High 9: typed_ok skips lists, load_conf dropped it)
m.cfg["allow"] = ["Org.Gnome.Epiphany"]; m.save_conf()
m2 = M.Memd(); m2.load_conf()
check("allow list loaded from memd.json", m2.cfg["allow"] == ["org.gnome.epiphany"])
m.cfg["allow"] = []; m.save_conf()
# #80: a bad request over the socket answers an error instead of ending memd (apps it froze would stay frozen)
import socket as _s  # noqa: E402
def ask_sock(line):
    a, b = _s.socketpair()
    class Srv:
        def accept(self): return b, None
    a.sendall(line)
    try:
        m.serve(Srv(), 700.0)
        return json.loads(a.recv(65536).split(b"\n")[0]), None
    except Exception as e:  # noqa: BLE001
        return None, e
    finally:
        a.close()
out, err = ask_sock(b'{"cmd":"thaw-recent","n":"x"}\n')
check("serve: a bad thaw-recent answers ok:false and does not raise", err is None and out and out.get("ok") is False and "ValueError" in out.get("error", ""))
out, err = ask_sock(b'{"cmd":"status"}\n')
check("serve: memd still answers after it", err is None and isinstance(out, dict))
out, err = ask_sock(b'not json\n')
check("serve: garbage still answers", err is None and isinstance(out, dict))
print("%d passed, %d failed" % (ok, fail)); sys.exit(1 if fail else 0)
