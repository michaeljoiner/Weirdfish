// App lifecycle for the switcher: swiping a card away stops the app for real (like Android
// removing a task), "Close all" stops every app that is not exempt, apps that run without a
// window (Steam after its window closes) show as dimmed cards, and each app shows once.
//
// Every app runs in its own scope under the user manager's app.slice, app-<NAME>-<PID>.scope
// (bin/app-run). Some apps make more scopes of their own with the same PID (Chromium moves its
// browser process to app-org.chromium.Chromium-<PID>.scope), so one app = every app-*-<PID>.scope
// with the same PID ("key"). Nothing here runs between requests except the 1 s check after a close.
//
//   switcherCards(open, clients, st) -> the /api/windows list: windows, closed apps, background apps
//   closeWindow(id, listClients, closeFn) -> {ok}  close it; 1 s later stop the app if no window of it is left
//   clearAll(listClients, closeFn)  -> {ok, closed, kept}   "Close all": stop everything not exempt
//   quit(id)                        -> {ok}   stop a windowless app ("b-<PID>" card)
//   reopen(id, launcher)            -> {ok}   start the app's .desktop entry again (shows its window)
//
// Stopping asks phone-memd first ({"cmd":"stop"}: kills the app cgroup and its companion scopes,
// leaves no "closed" card); without it, SIGTERM to every process, cgroup.kill 3 s later.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { desktopForClass, cleanExec } from "./icons.mjs";
import { ask, killedCards } from "./memory.mjs";
import { broadcast } from "./util.mjs";

const UID = process.getuid();
const RUN = process.env.XDG_RUNTIME_DIR || `/run/user/${UID}`;
const APP_SLICE = `/sys/fs/cgroup/user.slice/user-${UID}.slice/user@${UID}.service/app.slice`;
const MIN_AGE_S = 15;           // an app still starting has no window yet
const KILL_AFTER_MS = 3000;
const CLOSE_CHECK_MS = 1000;    // after a swipe: is the app still running without its window?
const HIDE_MS = 15000;          // a card swiped away stays gone while its app stops
// Kept by "Close all" (a single swipe stops them anyway): music playing, the owner's allow list,
// terminals. "protected" apps (portals, the phone's own units) only lose their window.
const KEEP = new Set(["audio", "allowed", "terminal"]);
// A game's sound is not music: Steam and its games always go with "Close all" (their scope holds the game's stream).
const STEAM_CLASS = /^(steam|gamescope.*|steam_app_\d+)$/i;
const keeps = (why, cls) => KEEP.has(why) && !(why === "audio" && STEAM_CLASS.test(cls || ""));

const read = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return ""; } };
const procsOf = (dir) => read(path.join(dir, "cgroup.procs")).split("\n").filter(Boolean).map(Number);
const comm = (pid) => read(`/proc/${pid}/comm`).trim();
const usec = (dir) => Number(read(path.join(dir, "cpu.stat")).match(/^usage_usec (\d+)/m)?.[1]) || 0;
const memBytes = (dir) => Number(read(path.join(dir, "memory.current")).trim()) || 0;
const log = (s) => console.log("apps: " + s);

// Seconds since a process started (field 22 of /proc/PID/stat, in clock ticks of 10 ms).
function ageS(pid) {
  const st = read(`/proc/${pid}/stat`);
  const start = Number(st.slice(st.lastIndexOf(")") + 2).split(" ")[19]);
  const up = Number(read("/proc/uptime").split(" ")[0]);
  return start && up ? up - start / 100 : 0;
}

// {pid: {key, dirs: [cgroup dirs], units: [scope unit names], names: [scope NAMEs]}} for every app-*-PID.scope
function apps() {
  const out = new Map();
  let names = [];
  try { names = fs.readdirSync(APP_SLICE); } catch { return out; }
  for (const d of names) {
    const m = d.match(/^app-(.+)-(\d+)\.scope$/);
    if (!m) continue;
    const key = m[2];
    const a = out.get(key) || { key, dirs: [], units: [], names: [] };
    a.dirs.push(path.join(APP_SLICE, d));
    a.units.push(d.replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))));
    a.names.push(m[1].replace(/\\x([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))));
    out.set(key, a);
  }
  return out;
}

// The app (PID key) a process belongs to, from its cgroup.
function appKeyOfPid(pid) {
  const m = read(`/proc/${pid}/cgroup`).match(/\/app\.slice\/app-.+-(\d+)\.scope/);
  return m ? m[1] : null;
}

// Name and class: from the main process (the scope's own PID, else the oldest process), so Steam
// started from the Half-Life tile still reads "Steam".
function identify(a) {
  const pids = a.dirs.flatMap(procsOf);
  const main = pids.includes(Number(a.key)) ? Number(a.key) : pids.sort((x, y) => x - y)[0];
  const cls = (comm(main) || a.names[0] || "").toLowerCase();
  const d = desktopForClass(cls) || a.names.map((n) => desktopForClass(n)).find(Boolean) || null;
  return { cls: d?.wmClass || d?.id || cls, name: d?.name || a.names[0] || cls, desktop: d, pids, main };
}

// CPU share between two looks at the switcher (one core = 100); the lifetime average the first time.
const lastCpu = new Map();
function cpuPct(a, main) {
  const now = Date.now(), u = a.dirs.reduce((s, d) => s + usec(d), 0);
  const prev = lastCpu.get(a.key);
  if (prev && now - prev.t <= 1000) return prev.pct;      // the switcher's second look, 600 ms later
  let pct;
  if (prev && now - prev.t < 600000) pct = Math.round((u - prev.u) / ((now - prev.t) * 10));
  else { const age = ageS(main); pct = age > 0 ? Math.round(u / (age * 1e4)) : 0; }
  lastCpu.set(a.key, { u, t: now, pct });
  return pct;
}

// Cards that were swiped away: hidden until their app is gone (or HIDE_MS), so a card never comes
// back while its app is still shutting down. stopping: app keys, gone: window addresses.
const stopping = new Map(), gone = new Map();
const fresh = (m, k) => { const t = m.get(k); if (t && t > Date.now()) return true; m.delete(k); return false; };
// App keys that showed a window since the server started: only those (or apps with a .desktop
// entry) may show as windowless background cards, so helpers never appear in the switcher.
const hadWindow = new Set();

// cached: windows of closed apps kept cached (Player on special:cached, #88). They are not cards, but their app has a
// window, so it is not a windowless background app either (no "b-" card, Close all leaves it).
function backgroundCards(clients, cached = []) {
  const withWindow = new Set();
  for (const c of [...clients, ...cached]) { const k = appKeyOfPid(c.pid); if (k) { withWindow.add(k); hadWindow.add(k); } }
  const cards = [];
  for (const a of apps().values()) {
    if (withWindow.has(a.key) || fresh(stopping, a.key)) continue;
    const id = identify(a);
    if (!id.pids.length || ageS(id.main) < MIN_AGE_S) continue;
    if (!hadWindow.has(a.key) && !id.desktop) continue;
    cards.push({
      id: "b-" + a.key, name: id.name, title: "", class: id.cls, background: true, units: a.units,
      cpuPct: cpuPct(a, id.main), memMB: Math.round(a.dirs.reduce((s, d) => s + memBytes(d), 0) / 1048576),
    });
  }
  for (const k of lastCpu.keys()) if (!cards.some((c) => c.id === "b-" + k)) lastCpu.delete(k);
  return cards;
}

// Why phone-memd keeps an app (st.apps[].exempt) for a window address or a scope unit.
function exemptOf(st, { address, units }) {
  for (const a of st?.apps || []) {
    const unit = path.basename(a.cg || a.id || "");
    if ((address && (a.windows || []).some((w) => w.address === address)) || (units && units.includes(unit))) return a.exempt || null;
  }
  return null;
}

// The switcher list: open windows (most recent first), then apps phone-memd closed for memory,
// then apps running without a window. One card per window; a closed-app card is dropped when the
// same app runs again; cards swiped away stay gone. keep: why "Close all" leaves it (null = closes it).
export function switcherCards(open, clients, st, cached = []) {
  for (const k of gone.keys()) fresh(gone, k);
  const wins = open.filter((w) => !gone.has(w.id)).map((w) => { const r = exemptOf(st, { address: w.id }); return { ...w, keep: keeps(r, w.class) ? r : null }; });
  const bg = backgroundCards(clients, cached).map((c) => { const r = exemptOf(st, { units: c.units }); delete c.units; return { ...c, keep: keeps(r, c.class) ? r : null }; });
  const live = new Set([...wins, ...bg].map((w) => String(w.class || "").toLowerCase()));
  const killed = killedCards(st).filter((k) => !gone.has(k.id) && !live.has(String(k.class || "").toLowerCase()));
  return wins.concat(killed, bg);
}

function signalApp(a) {
  for (const d of a.dirs) {
    try { fs.writeFileSync(path.join(d, "cgroup.freeze"), "0"); } catch { /* not frozen or gone */ }
    for (const pid of procsOf(d)) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
  }
  setTimeout(() => {
    for (const d of a.dirs) if (procsOf(d).length) { try { fs.writeFileSync(path.join(d, "cgroup.kill"), "1"); } catch { /* gone */ } }
  }, KILL_AFTER_MS).unref();
}

// Stop an app (all its scopes). phone-memd's stop when it has one, else signals from here.
// The page hears {type: "app-stopped", name, why} and confirms it in the switcher.
async function stopApp(a, why) {
  stopping.set(a.key, Date.now() + HIDE_MS);
  const main = a.units.find((u) => procsOf(path.join(APP_SLICE, u)).includes(Number(a.key))) || a.units[0];
  let name = "";
  try { name = identify(a).name; } catch { /* gone already */ }
  const r = await ask({ cmd: "stop", target: main }, 1500);
  if (r && r.ok) log(`stop ${main} (${why}) by phone-memd`);
  else { log(`stop ${main} (${why}) by signal${r?.error ? ": memd said " + r.error : ""}`); signalApp(a); }
  try { broadcast({ type: "app-stopped", name, why }); } catch { /* no listeners */ }
}

export async function quit(id) {
  const a = apps().get(String(id).replace(/^b-/, ""));
  if (!a) return { ok: false, error: "that app is not running", code: 404 };
  await stopApp(a, "swiped away");
  return { ok: true };
}

// The shell's launchers call noteLaunch(): an app opened again inside the check (Chromium hands
// the new window to its old process, which may not have mapped it yet) must not be stopped.
let lastLaunch = 0;
export function noteLaunch() { lastLaunch = Date.now(); }

// Swipe away: close the window; a second later, if no other window of the app is left (or the
// app ignored the close), stop the whole app. listClients() -> mapped Hyprland clients (not the shell).
export async function closeWindow(id, listClients, closeFn) {
  const win = (await listClients()).find((c) => c.address === id);
  if (!win) { gone.set(id, Date.now() + HIDE_MS); return { ok: true }; }
  gone.set(id, Date.now() + HIDE_MS);
  // Steam's own window (Big Picture, the library): closing it only makes Steam open another one, so the
  // swipe stops Steam right away, with its game, pressure-vessel and FEX processes (one app scope).
  if (String(win.class || "").toLowerCase() === "steam") {
    const k = appKeyOfPid(win.pid), a = k && apps().get(k);
    if (a) { await stopApp(a, "swiped away"); return { ok: true, stop: true }; }
  }
  await closeFn(id);
  const key = appKeyOfPid(win.pid);
  if (!key) return { ok: true, stop: false };          // not an app scope (Waydroid, a portal): the close is all
  let since = Date.now(), tries = 0;
  const check = async () => {
    const cl = await listClients();
    if (cl.some((c) => c.address !== id && appKeyOfPid(c.pid) === key)) return;      // it has another window: keep it
    if (lastLaunch > since && tries++ < 2) { since = Date.now(); setTimeout(check, CLOSE_CHECK_MS).unref(); return; }
    const a = apps().get(key);
    if (a) await stopApp(a, cl.some((c) => c.address === id) ? "window ignored close" : "last window closed");
    else broadcast({ type: "app-stopped", name: desktopForClass(win.class)?.name || win.class || "", why: "quit" });
  };
  setTimeout(check, CLOSE_CHECK_MS).unref();
  return { ok: true, stop: true };
}

// "Close all": every card except the kept ones (KEEP). Windows close (and their apps stop),
// closed-app cards are forgotten, windowless apps stop. protected apps only lose their window.
export async function clearAll(listClients, closeFn, listCached = async () => []) {
  const clients = await listClients();
  const cached = await listCached();
  let st = await ask({ cmd: "scan" }, 2500);
  if (!st || !st.apps) st = await ask({ cmd: "status" }, 1500);   // scan: a song that just started counts (#482)
  const closed = [], kept = [];
  const keys = new Set();
  for (const c of clients) {
    const why = exemptOf(st, { address: c.address });
    if (keeps(why, c.class)) { kept.push({ id: c.address, class: c.class, reason: why }); continue; }
    gone.set(c.address, Date.now() + HIDE_MS);
    closed.push(c.address);
    await closeFn(c.address);
    const k = why === "protected" ? null : appKeyOfPid(c.pid);
    if (k) keys.add(k);
  }
  for (const k of killedCards(st)) { gone.set(k.id, Date.now() + HIDE_MS); closed.push(k.id); ask({ cmd: "forget", id: k.id }, 800); }
  for (const c of backgroundCards(clients, cached)) {
    const why = exemptOf(st, { units: c.units });
    if (keeps(why, c.class)) { kept.push({ id: c.id, class: c.class, reason: why }); continue; }
    closed.push(c.id);
    keys.add(c.id.slice(2));
  }
  // The apps whose windows just closed get a moment to quit on their own; whatever is left of them
  // then (a window that ignored the close, Steam's helpers) is stopped.
  setTimeout(async () => {
    const all = apps();
    for (const k of keys) { const a = all.get(k); if (a) await stopApp(a, "close all"); }
  }, CLOSE_CHECK_MS).unref();
  for (const k of keys) stopping.set(k, Date.now() + HIDE_MS);
  log(`close all: ${closed.length} closed, ${kept.length} kept${kept.length ? " (" + kept.map((k) => k.class + ": " + k.reason).join(", ") + ")" : ""}`);
  return { ok: true, closed, kept };
}

export function reopen(id, launcher) {
  const a = apps().get(String(id).replace(/^b-/, ""));
  if (!a) return { ok: false, error: "that app is not running", code: 404 };
  const { desktop } = identify(a);
  if (!desktop || !launcher) return { ok: false, error: "no window to show for that app", code: 400 };
  launcher(cleanExec(desktop.exec), desktop.id);
  return { ok: true };
}

// Switcher pictures. `grim -T <stableId>` captures one window through ext-image-copy-capture:
// Hyprland renders that window alone into the buffer, also when it sits on a hidden workspace
// (tested 2026-10-17), so a picture can be taken after the app was left, when it costs no frame of
// the gesture. The page asks for it twice: once after it arrived home from an app (the app just left),
// and once after the switcher has opened (the visible cards, so background apps look current).
// Nothing runs between requests. One grim at a time; a picture younger than SNAP_FRESH_MS is kept.
const THUMBS = path.join(process.env.HOME || os.homedir(), ".local/share/phone/thumbs");
const SNAP_FRESH_MS = 4000;
const SNAP_SCALE = "0.5";       // of the window buffer (1080 px wide): 540 x 1206, as bin/thumb-grab
// Hyprland answers a window capture with "failed" when the window cannot be copied at that moment
// (it just unmapped or mapped again, or its buffer size changed under the capture, e.g. the keyboard
// resized it as the app was left). grim 1.5.0 then crashes (SIGSEGV, a NULL output in its failed
// handler for -T captures; fixed upstream on 2026-09-10, not released yet) instead of exiting 1, so a
// crash here means "failed" (8 core dumps 2026-10-17 to 10-21: Steam's Big Picture after a game, foot
// right after it was left with the keyboard up). Such a failure is tried once more after
// SNAP_AGAIN_MS; when that fails too, the window is not tried again for SNAP_RETRY_MS and the card
// keeps its last picture. A grim that hangs (killed at 1.5 s) is not tried again at once.
const SNAP_RETRY_MS = 20000;
const SNAP_AGAIN_MS = 300;
const snapFailed = new Map();
let snapChain = Promise.resolve();

// -> "ok" | "failed" (grim exited non-zero or crashed) | "hung" (killed by the timeout, or no grim)
// Every capture is one journal line ("snap: grim -T <id> ok|failed|crashed|hung <ms> ms"), so a GPU freeze can be lined up
// against screencopy traffic (Agent 30, 2026-11-08: captures used to show only when they failed).
function grimWindow(stableId, out) {
  return new Promise((resolve) => {
    const tmp = out + ".tmp", t0 = Date.now();
    const p = spawn("grim", ["-T", stableId, "-s", SNAP_SCALE, "-t", "jpeg", "-q", "80", tmp], { stdio: "ignore" });
    let killed = false;
    const kill = setTimeout(() => { killed = true; p.kill("SIGKILL"); }, 1500);
    p.on("error", () => { clearTimeout(kill); resolve("hung"); });
    p.on("exit", (code, signal) => {
      clearTimeout(kill);
      const ms = Date.now() - t0;
      if (code === 0) { try { fs.renameSync(tmp, out); log(`snap: grim -T ${stableId} ok ${ms} ms`); resolve("ok"); return; } catch { /* fall through */ } }
      fs.rm(tmp, { force: true }, () => {});
      log(`snap: grim -T ${stableId} ${killed ? "hung (killed)" : signal ? "crashed (" + signal + ")" : "exited " + code} ${ms} ms`);
      resolve(killed ? "hung" : "failed");
    });
  });
}

async function grimWindowAgain(stableId, out) {
  const first = await grimWindow(stableId, out);
  if (first !== "failed") return first === "ok";
  await new Promise((r) => setTimeout(r, SNAP_AGAIN_MS));
  return (await grimWindow(stableId, out)) === "ok";
}

// ids: window addresses, or none for the app used last. -> {thumbs: {address: url}}
export function snapWindows(ids, listClients) {
  const job = snapChain.then(async () => {
    const clients = await listClients();
    let pick = clients.filter((c) => c.stableId && !fresh(gone, c.address) && (ids?.length ? ids.includes(c.address) : true));
    if (!ids?.length) pick = pick.sort((a, b) => (a.focusHistoryID ?? 99) - (b.focusHistoryID ?? 99)).slice(0, 1);
    const thumbs = {};
    try { fs.mkdirSync(THUMBS, { recursive: true }); } catch { /* exists */ }
    for (const c of pick.slice(0, 4)) {
      const out = path.join(THUMBS, c.address + ".jpg");
      let age = Infinity;
      try { age = Date.now() - fs.statSync(out).mtimeMs; } catch { /* none yet */ }
      if (age > SNAP_FRESH_MS) {
        if (fresh(snapFailed, c.stableId)) continue;
        if (!(await grimWindowAgain(c.stableId, out))) { snapFailed.set(c.stableId, Date.now() + SNAP_RETRY_MS); continue; }
      }
      try { thumbs[c.address] = `/thumbs/${c.address}.jpg?v=${Math.round(fs.statSync(out).mtimeMs)}`; } catch { /* gone */ }
    }
    return { ok: true, thumbs };
  });
  snapChain = job.catch(() => {});
  return job;
}
