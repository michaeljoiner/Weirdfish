// Notifications: the bridge between phone-notifyd (shell/notifyd.py, owner of
// org.freedesktop.Notifications) and the UI. It keeps one connection to notifyd's
// unix socket, turns its events into /api/events, and offers the HTTP routes.
// It also raises the phone's own notifications (agent turns, battery).

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { PHONE_DIR, HOME, ENV, readText, readJSON, resolveAppDir, run, which, broadcast, settings, sendFile } from "./util.mjs";
import { execArgv } from "./execargv.mjs";
import { haptic } from "./haptics.mjs";
import { unplugged } from "./usage.mjs";
import { record as recordBattery, readPort } from "./batterydetails.mjs";
import { battery, changed as batteryChanged } from "./batterystate.mjs";
import * as focus from "./focus.mjs";
import { thawBrowser, thawWebapp, openManifestApp, openBrowser, barCommand, classMatchesWebapp, BROWSER_TAB_CLASS } from "./webapps.mjs";

const SOCK = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-notifyd.sock");
const HYPR = path.join(PHONE_DIR, "bin/hypr");

// ---- the socket to notifyd ---------------------------------------------------

let sock = null;
let seq = 0;
const waiting = new Map();                 // request id -> {resolve, timer}
let cache = { dnd: false, count: 0, unread: 0, snoozed: 0, muted: [] };

function connect() {
  const s = net.createConnection(SOCK);
  let buf = "";      // per connection: a line cut off when notifyd went away must not prefix the next one's first line
  s.setEncoding("utf8");
  s.on("connect", () => {
    sock = s;
    s.write(JSON.stringify({ cmd: "subscribe" }) + "\n");
    rpc("state").then((r) => { if (r.ok) { cache = pick(r); broadcast({ type: "notification-state", ...cache }); } });
  });
  s.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try { onMessage(JSON.parse(line)); } catch { /* ignore a bad line */ }
    }
  });
  const gone = () => {
    if (sock === s) sock = null;
    for (const [id, w] of waiting) { clearTimeout(w.timer); w.resolve({ ok: false, error: "notifyd is not running" }); waiting.delete(id); }
    setTimeout(connect, 2000).unref();
  };
  s.on("error", () => {});
  s.on("close", gone);
}

const pick = (r) => ({ dnd: !!r.dnd, count: r.count || 0, unread: r.unread || 0, snoozed: r.snoozed || 0, muted: r.muted || [] });

// The server's own notifications with buttons (alarms.mjs: Skip on the upcoming alarm): notification id -> fn(key).
const actionFns = new Map();
export function onAction(id, fn) {
  if (!id || typeof fn !== "function") return;
  actionFns.set(id, fn);
  if (actionFns.size > 50) actionFns.delete(actionFns.keys().next().value);
}

function onMessage(m) {
  if (m.event) {
    // An action on a notification (the phone's own ones listen: shell/calls.mjs). No state change of its own.
    if (m.event === "invoked") {
      const fn = actionFns.get(m.id);
      if (fn) { actionFns.delete(m.id); try { fn(m.key); } catch (e) { console.log("notifications: action failed: " + e.message); } }
      broadcast({ type: "notification-invoked", id: m.id, key: m.key });
      return;
    }
    if (m.event !== "posted" && m.event !== "closed" && m.event !== "state" && m.event !== "app") return;
    const wasDnd = cache.dnd;
    cache = pick(m);
    if (wasDnd && !cache.dnd) focus.onDnd(false);          // Do Not Disturb went off: so does a Focus (focus.mjs)
    if (m.event === "app") { broadcast({ type: "notification-app", app: m.app, ...cache }); return; }
    if (m.event === "posted") broadcast({ type: "notification", n: m.n, banner: !!m.banner, replaced: !!m.replaced, ...cache });
    else if (m.event === "closed") broadcast({ type: "notification-closed", id: m.id, reason: m.reason, ...cache });
    else broadcast({ type: "notification-state", ...cache });
    return;
  }
  const w = waiting.get(m.rid);
  if (w) { clearTimeout(w.timer); waiting.delete(m.rid); w.resolve(m); }
}

// One request, resolves to the reply object (never rejects).
export function rpc(cmd, args = {}, timeout = 3000) {
  return new Promise((resolve) => {
    if (!sock) return resolve({ ok: false, error: "notifyd is not running" });
    const id = ++seq;
    const timer = setTimeout(() => { waiting.delete(id); resolve({ ok: false, error: "notifyd did not answer" }); }, timeout);
    waiting.set(id, { resolve, timer });
    // "rid" numbers the request; "id" in args stays the notification id.
    sock.write(JSON.stringify({ ...args, cmd, rid: id }) + "\n");
  });
}
connect();
focus.init({ rpc, dnd: () => cache.dnd });

export const state = () => cache;

// Send a notification from server code. Fields: app, title, body, icon, urgency
// (low|normal|critical), actions [{key,label}], timeout (ms), transient, resident,
// tag, replaces, progress, navigate {view, section}, reply, default, silent.
export function notify(n) {
  return rpc("notify", { ...n, navigate: n.navigate ? JSON.stringify(n.navigate) : undefined });
}

// ---- opening and acting on a notification ------------------------------------

const hypr = (...a) => run(HYPR, a, { timeout: 5000 });
const APPS_DIR = path.join(PHONE_DIR, "apps");

// Test hooks (shell/test/webapp-notif.test.mjs): default to the live helpers above.
const deps = {
  rpc: (...a) => rpc(...a),
  run: (...a) => run(...a),
  hypr: (...a) => hypr(...a),
  thawBrowser: () => thawBrowser(),
  thawWebapp: (id) => thawWebapp(id),
  openManifestApp: (focusFn, id) => openManifestApp(focusFn, id),
  openBrowser: (focusFn, url) => openBrowser(focusFn, url),
  barCommand: (cmd) => barCommand(cmd),
  waitMs: (ms) => new Promise((r) => setTimeout(r, ms)),
  pollIntervalMs: 100,
  pollSteps: 5,
};
export function _setTestDeps(overrides) { Object.assign(deps, overrides); }

export function webappIdOf(n) {
  const src = String((n && (n.desktopEntry || n.appId)) || "").replace(/\.desktop$/, "");
  const m = /^phone-webapp-([A-Za-z0-9._+-]+)$/.exec(src);
  return m ? m[1] : null;
}

export function isBrowserNotif(n) {
  if (!n) return false;
  if (webappIdOf(n)) return true;
  const entry = String(n.desktopEntry || "").replace(/\.desktop$/, "");
  const appId = String(n.appId || "").replace(/\.desktop$/, "");
  return entry === "phone-browser" || appId === "phone-browser";
}

function webappManifest(id) {
  if (!id) return null;
  const loc = resolveAppDir(id, APPS_DIR);
  return loc ? readJSON(path.join(loc.dir, "manifest.json"), null) : null;
}

async function thawForNotif(n) {
  const wid = webappIdOf(n);
  if (wid) { await deps.thawWebapp(wid); return; }
  if (isBrowserNotif(n)) await deps.thawBrowser();
}

async function hyprClients() {
  const r = await deps.run("hyprctl", ["-j", "clients"], { timeout: 3000 });
  try { return JSON.parse(r.out); } catch { return []; }
}

async function activeWindow() {
  const r = await deps.run("hyprctl", ["-j", "activewindow"], { timeout: 2000 });
  try {
    const w = JSON.parse(r.out);
    return w && w.address ? w : null;
  } catch { return null; }
}

function windowMatchesNotif(win, n) {
  if (!win || !win.class || !n) return false;
  const wid = webappIdOf(n);
  if (wid) {
    const m = webappManifest(wid);
    return m ? classMatchesWebapp(win.class, m) : false;
  }
  if (isBrowserNotif(n)) return win.class === BROWSER_TAB_CLASS;
  return false;
}

async function focusByClass(cls) {
  if (!cls) return false;
  const clients = await hyprClients();
  const hit = clients.find((c) => c.class === cls && c.mapped !== false);
  if (!hit) return false;
  await deps.hypr("focuswindow", hit.address);
  return true;
}

async function showView(nav) {
  await deps.hypr("home");
  broadcast({ type: "navigate", view: nav.view, section: typeof nav.section === "string" ? nav.section : undefined,
    app: typeof nav.app === "string" ? nav.app : undefined,
    thread: typeof nav.thread === "string" && /^[\w-]+$/.test(nav.thread) ? nav.thread : undefined });
}

// Find the app's window by class (desktop entry, app id or app name) and focus it.
// For web apps (phone-webapp-<id>) and Browser (phone-browser), thaw Chromium first and match
// the actual chrome-<host>_...-Default window class (or open the app through webapps.mjs).
async function focusApp(n) {
  const wid = webappIdOf(n);
  if (wid) {
    await deps.thawWebapp(wid);
    const m = webappManifest(wid);
    if (m) {
      const clients = await hyprClients();
      const hit = clients.find((c) => c.class !== "phone.shell" && c.mapped !== false && classMatchesWebapp(c.class, m));
      if (hit) { await deps.hypr("focuswindow", hit.address); return true; }
      const r = await deps.openManifestApp(focusByClass, wid);
      return !!(r && r.ok !== false);
    }
  }
  if (isBrowserNotif(n)) {
    await deps.thawBrowser();
    if (typeof n.site === "string" && n.site) await deps.barCommand({ focusSite: n.site });
    await deps.openBrowser(focusByClass, "");
    return true;
  }
  const clients = await hyprClients();
  const keys = [n.desktopEntry, n.appId, n.app].filter(Boolean).map((s) => s.toLowerCase().replace(/\.desktop$/, ""));
  const hit = clients.find((c) => c.class !== "phone.shell" && c.mapped !== false && keys.some((k) => {
    const cl = (c.class || "").toLowerCase(), ic = (c.initialClass || "").toLowerCase();
    return cl === k || ic === k || (k.length > 2 && (cl.includes(k) || k.endsWith("." + cl))) && cl.length > 2;
  }));
  if (hit) { await deps.hypr("focuswindow", hit.address); return true; }
  let entry = n.desktopEntry && n.desktopEntry.replace(/\.desktop$/, "");
  // The hint comes from any notifying app (a Flatpak, a script). Only a plain desktop file id passes (no slash, so no
  // ../ out of the applications folders); and it is started as an argument, never inside a shell line (execargv.mjs).
  if (entry && !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/.test(entry)) entry = null;
  const desktop = entry && [`/usr/share/applications/${entry}.desktop`, path.join(HOME, `.local/share/applications/${entry}.desktop`)]
    .some((f) => fs.existsSync(f));
  if (desktop && which("gtk-launch")) { await execArgv(["gtk-launch", entry], { hypr: deps.hypr, phoneDir: PHONE_DIR }); return true; }
  return false;
}

// A file the notification may open: really inside ~/Downloads (symlinks resolved, so a link planted there by a
// sandboxed app that can write the folder does not point the tap at another file).
function inDownloads(f) {
  try {
    const dl = fs.realpathSync(path.join(HOME, "Downloads"));
    return fs.realpathSync(f).startsWith(dl + path.sep);
  } catch { return false; }
}

// Tap on a notification: its default action, else its navigate target, else the app's window.
// For web apps and browser notifications: thaw Chromium first so ActionInvoked("default") wakes the
// site's notificationclick / onclick handler (which can navigate to the relevant thread/post/email or
// call clients.openWindow); if Chromium does not bring a window to the front shortly after (e.g. the
// page navigated in the background without focusing, or Chromium restarted), focus or open the app.
export async function open(id) {
  const g = await deps.rpc("get", { id });
  const n = g.n;
  if (!n) return { ok: false, error: "no such notification" };
  let how = "none";
  if (n.hasDefault) {
    if (isBrowserNotif(n)) {
      const before = await activeWindow();
      await thawForNotif(n);
      await deps.rpc("action", { id, key: "default" });
      how = "action";
      if (!windowMatchesNotif(before, n)) {
        let focused = false;
        for (let i = 0; i < deps.pollSteps; i++) {
          await deps.waitMs(deps.pollIntervalMs);
          const cur = await activeWindow();
          if (cur && (windowMatchesNotif(cur, n) || (cur.address !== before?.address && (cur.class || "").startsWith("chrome-")))) {
            focused = true;
            break;
          }
        }
        if (!focused && await focusApp(n)) how = "action+window";
      }
    } else {
      await deps.rpc("action", { id, key: "default" });
      how = "action";
    }
  } else if (typeof n.openFile === "string" && inDownloads(n.openFile)) {
    await execArgv(["xdg-open", fs.realpathSync(n.openFile)], { hypr: deps.hypr, phoneDir: PHONE_DIR }); how = "file";     // a finished download (config/chromium-webapp/open-host)
  } else {
    let nav = null;
    if (n.navigate) { try { nav = typeof n.navigate === "string" ? JSON.parse(n.navigate) : n.navigate; } catch { nav = { view: String(n.navigate).split(":")[0], section: String(n.navigate).split(":")[1] }; } }
    if (nav && nav.view) { await showView(nav); how = "view"; }
    else if (await focusApp(n)) how = "window";
  }
  await deps.rpc("dismiss", { id });      // no-op when the default action already closed it
  return { ok: true, how };
}

// ---- the phone's own notifications -------------------------------------------

const turns = new Map();       // turn id -> {agent, prompt}
let locked = false;
let activeWorkspace = async () => {
  const r = await run("hyprctl", ["-j", "activeworkspace"], { timeout: 2000 });
  try { return JSON.parse(r.out).id; } catch { return 1; }
};

// Called by server.mjs for every event it broadcasts.
export function observe(ev) {
  if (!ev || typeof ev.type !== "string") return;
  if (ev.type === "lock") locked = true;
  else if (ev.type === "unlock") locked = false;
  else if (ev.type === "turn" && ev.turn) { turns.set(ev.turn.id, { agent: ev.turn.agent, prompt: ev.turn.prompt }); }
  else if (ev.type === "error" && turns.has(ev.id) && !turns.get(ev.id).error) turns.get(ev.id).error = { text: ev.text, code: ev.code };
  else if (ev.type === "done" && !ev.announced) turnDone(ev).catch(() => {});   // announced: its caller says the result
  else if (ev.type === "done") turns.delete(ev.id);
}

const AGENT_NAMES = { claude: "Claude Code", opencode: "OpenCode", openrouter: "OpenRouter", antigravity: "Gemini", codex: "Codex" };
// An agent the server cannot name (no logo of its own): the generic icon, a raster app icon (issue #1008; there is
// no agent.svg, and older notifications stored that address, so the apps list maps it too).
const GENERIC_AGENT_ICON = "/theme/agents/agent.png";
const agentIcon = (agent) => (AGENT_NAMES[agent] ? `/theme/agents/${agent}.svg` : GENERIC_AGENT_ICON);

// The finished turn's notice (#88): "Done: <what was asked>" with the change count, or "Stopped: <why>" with the ask
// below it. null for the owner's own Stop.
export function turnNotice({ prompt = "", ok = true, error = null, files = 0, stopped = false } = {}) {
  if (stopped || error?.code === "stopped") return null;
  const ask = String(prompt || "").replace(/\s+/g, " ").trim();
  const short = (s, n) => (s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : s);
  if (ok) return { title: ask ? `Done: ${short(ask, 60)}` : "Done", body: [ask.length > 60 ? short(ask, 140) : "", files ? `${files} file change${files === 1 ? "" : "s"}. Tap to see or undo.` : ""].filter(Boolean).join("\n") || "Tap to see the answer." };
  const why = String(error?.text || "").replace(/\s+/g, " ").trim().replace(/^(error|stopped)\s*[:\-]\s*/i, "").replace(/[.!]+$/, "");
  return { title: `Stopped: ${why ? short(why, 70) : "it did not finish"}`, body: short(ask, 140) };
}

async function turnDone(ev) {
  const t = turns.get(ev.id) || {};
  turns.delete(ev.id);
  // The turn map is empty if the server restarted mid-turn: fall back to the event, then
  // the default agent.
  const agent = t.agent || ev.agent || settings.agent || "agent";
  const ok = ev.ok !== false;
  const changes = ev.snapshot?.changes;
  const files = changes ? Object.values(changes).reduce((a, b) => a + (Number(b) || 0), 0) : 0;
  const n = turnNotice({ prompt: t.prompt, ok, error: t.error, files, stopped: !!ev.stopped });
  if (!n) return;      // the owner pressed Stop: no news (issue #1415)
  // Owner is looking at the home screen (the session pill shows it) or the Agents app, which runs in the home page's
  // app frame on workspace 1 (its wrap-up row shows it): a quiet entry in the notification center, no banner.
  // In any other app, or locked: a banner (#88). Not runs.mjs's Agents watch mark: it lasts 20 s after the app left
  // the screen, and a turn that ended in that window lost its banner (seen on the phone, 2026-12-07).
  const away = locked || (await activeWorkspace()) !== 1;
  await notify({
    app: AGENT_NAMES[agent] || (agent === "agent" ? "Agent" : agent), desktopEntry: `agent-${agent}`, icon: agentIcon(agent),
    title: n.title, body: n.body,
    urgency: away ? "normal" : "low", category: "im.received", tag: `turn-${agent}`,
    navigate: ev.thread ? { view: "app", app: "agents", thread: ev.thread } : { view: "transcript" },
  });
}

let lastStatus = null;
async function pollBattery() {
  const { capacity: cap, status } = await battery();      // shared, async (batterystate.mjs, #133)
  if (cap == null || !status) return;
  const base = { app: "Battery", desktopEntry: "phone-battery", icon: "battery", category: "device", tag: "battery" };
  // close-tag matches notifyd's appId, which is the desktop entry here ("phone-battery"), not the slug of "Battery":
  // with app "Battery" no close ever matched (low battery and charge cards stayed too; #21, 2026-11-01).
  const charging = status === "Charging";
  recordBattery(cap, status);          // level history for Battery details
  if (lastStatus !== null) {
    if (charging && lastStatus !== "Charging") {
      rpc("close-tag", { tag: "battery-low", app: base.desktopEntry });
      // The overlay shows a charging toast (type "charger") instead of a banner.
      broadcast({ type: "charger", plugged: true, capacity: cap, status });
      haptic("tap");
    } else if (!charging && lastStatus === "Charging" && status !== "Full") {
      rpc("close-tag", { tag: "battery-charge", app: base.desktopEntry });
      broadcast({ type: "charger", plugged: false, capacity: cap, status });
    }
    // battery use per app counts from the moment the charger goes (shell/usage.mjs)
    if (!charging && status !== "Full" && (lastStatus === "Charging" || lastStatus === "Full")) unplugged();
    if (status === "Full" && lastStatus !== "Full") {
      notify({ ...base, title: "Battery full", body: "You can unplug the charger.", transient: true, timeout: 6000, tag: "battery-charge" });
    }
  }
  // Low battery: once per threshold while discharging, re-armed when it rises again.
  if (!charging) {
    const level = cap <= 5 ? 5 : cap <= 10 ? 10 : cap <= 20 ? 20 : 100;
    if (level < (pollBattery.level ?? 100)) {
      notify({ ...base, title: level <= 5 ? "Battery critically low" : "Battery low", body: `${cap}% left. Plug in the charger.`,
        urgency: level <= 5 ? "critical" : "normal", tag: "battery-low", navigate: { view: "settings", section: "battery" } });
    }
    pollBattery.level = level;
  } else pollBattery.level = 100;
  lastStatus = status;
  // USB connector overheat (kernel protection): it cuts charging and the port, so say why.
  // The "too hot" card goes when the protection clears, and at the first read after a start or reboot when it reads 0:
  // notifyd keeps cards across restarts, and one from a trip before a reboot stayed on the lock screen for 15 h with
  // the port cool and charging on (#21, 2026-11-01). Until notifyd has answered, the next poll tries again.
  const oh = readPort()?.overheat ?? 0;
  const was = pollBattery.overheat;
  if (oh) {
    if (oh !== was) notify({ ...base, title: "USB port too hot", tag: "battery-port", urgency: "critical", navigate: { view: "settings", section: "battery" },
      body: oh === 2 ? "Charging is off until the phone restarts. Unplug the cable and check it for damage or moisture."
        : "Charging stopped to protect the port. Unplug the cable; charging resumes once the port cools." });
    pollBattery.overheat = oh;
  } else if (was === undefined || was) {
    pollBattery.overheat = 0;
    rpc("close-tag", { tag: "battery-port", app: base.desktopEntry }).then((r) => {
      if (r && r.ok === false) { if (pollBattery.overheat === 0) { pollBattery.overheat = undefined; setTimeout(pollBattery, 10000); } return; }
      if (was) notify({ ...base, title: "USB port cooled down", body: "Charging is back on.", transient: true, timeout: 6000, tag: "battery-port" });
    });
  }
}
// Event driven: `udevadm monitor` reports power_supply changes (charger in or out, level steps), a
// debounced read follows. A slow timer stays as a safety net: 5 minutes while the monitor runs,
// 30 s when it cannot (no udevadm).
let pollTimer = null;
const setPoll = (ms) => { clearInterval(pollTimer); pollTimer = setInterval(pollBattery, ms); pollTimer.unref(); };
let debounce = null;
function batteryEvent() {
  if (debounce) return;
  debounce = setTimeout(() => { debounce = null; pollBattery(); }, 1000);
}
function watchPower() {
  let p;
  try { p = spawn("udevadm", ["monitor", "--udev", "--subsystem-match=power_supply"], { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { setPoll(30000); return; }
  p.on("spawn", () => setPoll(300000));
  p.stdout.on("data", (d) => { if (/power_supply/.test(String(d))) { batteryChanged(); batteryEvent(); } });
  p.on("error", () => setPoll(30000));
  p.on("close", () => { setPoll(30000); setTimeout(watchPower, 10000).unref(); });
}
setTimeout(pollBattery, 5000).unref();
setPoll(30000);
watchPower();

// ---- icons -------------------------------------------------------------------

// Icon files for GET /api/notifications/icon?name=firefox or ?path=/usr/share/...
const ICON_ROOTS = ["/usr/share/icons", "/usr/share/pixmaps", "/usr/share/applications", path.join(HOME, ".local/share"),
  path.join(HOME, ".cache"), path.join(PHONE_DIR), "/tmp", "/var/lib/flatpak/exports/share"];
const IMG_TYPES = { ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };
const SIZES = ["scalable", "128x128", "96x96", "64x64", "48x48", "256x256", "512x512", "32x32"];
const CATS = ["apps", "status", "devices", "actions", "categories", "mimetypes", "places", "emblems"];
const iconCache = new Map();
const STOCK_ICONS = { alarm: "clock", "alarm-clock": "clock", "appointment-soon": "clock", "media-record": "screenrec", "camera-photo": "camera",
  "camera-web": "camera", battery: "battery", "battery-good": "battery", "battery-low": "battery", "battery-caution": "battery",
  "audio-input-microphone": "dictation", "web-browser": "browser" };

function findIcon(name) {
  if (iconCache.has(name)) return iconCache.get(name);
  let found = null;
  const bases = ["/usr/share/icons", path.join(HOME, ".local/share/icons")];
  const themes = ["hicolor", "Adwaita", "breeze", "Papirus"];
  outer: for (const b of bases) for (const t of themes) for (const s of SIZES) for (const c of CATS) for (const ext of [".svg", ".png"]) {
    const f = path.join(b, t, s, c, name + ext);
    if (fs.existsSync(f)) { found = f; break outer; }
  }
  if (!found) for (const ext of [".svg", ".png"]) {
    const f = path.join("/usr/share/pixmaps", name + ext);
    if (fs.existsSync(f)) { found = f; break; }
  }
  // The phone's own sources (alarmd, the battery and recording notices) name icons these themes do
  // not have, or have only as black symbolic glyphs: use the stock app icon (theme/icons/<id>.png).
  if (!found) {
    const stock = STOCK_ICONS[name.replace(/-symbolic$/, "")];
    const f = stock && path.join(PHONE_DIR, "theme/icons", stock + ".png");
    if (f && fs.existsSync(f)) found = f;
  }
  iconCache.set(name, found);
  return found;
}

export function icon(res, url) {
  const name = url.searchParams.get("name");
  let file = url.searchParams.get("path");
  if (file && file.startsWith("file://")) file = decodeURIComponent(file.slice(7));
  if (!file && name && /^[\w.+-]+$/.test(name)) file = findIcon(name);
  try {
    if (!file) throw new Error("none");
    const real = fs.realpathSync(file);
    const type = IMG_TYPES[path.extname(real).toLowerCase()];
    if (!type || !ICON_ROOTS.some((r) => real.startsWith(r + "/")) || fs.statSync(real).size > 4 << 20) throw new Error("refused");
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "max-age=300" });
    sendFile(res, real);
  } catch {
    res.writeHead(404);
    res.end("no icon");
  }
}

// ---- routes ------------------------------------------------------------------

const int = (v) => Math.trunc(Number(v));

// Returns a JSON-able value, or undefined when the route is not ours.
export async function handle(p, method, b) {
  if (p === "/api/focus" || p === "/api/focus/mode" || p === "/api/focus/repeat") return focus.handle(p, method, b || {});     // Focus (focus.mjs, board #76)
  if (!p.startsWith("/api/notifications")) return undefined;
  const post = method === "POST";
  switch (p) {
    case "/api/notifications": {
      const r = await rpc("list", { history: false });
      return r.ok ? { dnd: r.dnd, count: r.count, unread: r.unread, snoozed: r.snoozed, muted: r.muted, items: r.items } : r;
    }
    case "/api/notifications/history": {
      if (post) return rpc("clear-history");
      const r = await rpc("list", { history: true });
      return r.ok ? { history: r.history } : r;
    }
    case "/api/notifications/state": return { ok: true, ...cache };
    case "/api/notifications/send": {
      if (!post) return undefined;
      if (!b || (typeof b.title !== "string" && typeof b.body !== "string")) return { ok: false, error: "title or body required" };
      // from: who sent it (a number or address): a contact in the active Focus's people gets through it (#184)
      const through = typeof b.from === "string" && focus.messageAllowed(b.from);
      const { from: _from, through: _t, ...rest } = b;
      const r = await rpc("notify", { ...rest, through: through || undefined, title: b.title ?? "", navigate: b.navigate ? (typeof b.navigate === "string" ? b.navigate : JSON.stringify(b.navigate)) : undefined });
      return r;
    }
    case "/api/notifications/dismiss": return post ? rpc("dismiss", { id: int(b.id) }) : undefined;
    case "/api/notifications/close": return post ? rpc("close", { id: int(b.id) }) : undefined;
    // Clear: everything, one app (appId), one conversation of it (thread), or exactly the listed ids (a swiped stack, #294).
    case "/api/notifications/clear":
      return post ? rpc("clear", { appId: typeof b.appId === "string" ? b.appId : undefined, thread: typeof b.thread === "string" ? b.thread : undefined,
        ids: Array.isArray(b.ids) ? b.ids.map(int).filter((i) => i > 0).slice(0, 500) : undefined }) : undefined;
    case "/api/notifications/action": {
      if (!post) return undefined;
      const id = int(b.id);
      const g = await deps.rpc("get", { id });
      if (g && g.n && isBrowserNotif(g.n)) await thawForNotif(g.n);
      return deps.rpc("action", { id, key: String(b.key ?? "default") });
    }
    case "/api/notifications/reply": {
      if (!post) return undefined;
      const id = int(b.id);
      const g = await deps.rpc("get", { id });
      if (g && g.n && isBrowserNotif(g.n)) await thawForNotif(g.n);
      return deps.rpc("reply", { id, text: String(b.text ?? "") });
    }
    case "/api/notifications/read": return post ? rpc("read", { id: b.id ? int(b.id) : undefined }) : undefined;
    case "/api/notifications/open": return post ? open(int(b.id)) : undefined;
    case "/api/notifications/dnd": return post ? rpc("dnd", { on: !!b.on }) : { ok: true, dnd: cache.dnd };
    // Do Not Disturb schedule: {on?, start?: "HH:MM", end?: "HH:MM"} -> {schedule, dnd, active}
    case "/api/notifications/schedule":
      return rpc("schedule", post ? { on: typeof b.on === "boolean" ? b.on : undefined, start: b.start, end: b.end } : {});
    case "/api/notifications/mute": return post ? rpc("mute", { appId: b.appId, app: b.app, on: b.on !== false }) : undefined;
    // Per-app settings (the Android 17 style panel): GET the list, POST one change.
    case "/api/notifications/apps": {
      const r = await rpc("apps");
      if (r.ok && Array.isArray(r.apps)) for (const a of r.apps) if (a && a.icon === "/theme/agents/agent.svg") { a.icon = GENERIC_AGENT_ICON; if (a.name === "agent") a.name = "Agent"; }
      return r.ok ? r.apps : r;
    }
    case "/api/notifications/app": {
      if (!post) return undefined;
      if (typeof b.appId !== "string" || !b.appId.trim()) return { ok: false, error: "appId required" };
      const flags = {};
      for (const k of ["allow", "banner", "haptic", "lockscreen"]) {
        if (b[k] === undefined) continue;
        if (typeof b[k] !== "boolean") return { ok: false, error: `${k} must be true or false` };
        flags[k] = b[k];
      }
      // The app's tone and vibration (board #56): a tone or pattern id, "default" or "none" (phone-notifyd checks them).
      for (const k of ["sound", "vibe"]) {
        if (b[k] === undefined) continue;
        if (typeof b[k] !== "string" || !/^[a-z0-9-]{1,24}$/.test(b[k])) return { ok: false, error: `${k} is an id, "default" or "none"` };
        flags[k] = b[k];
      }
      const r = await rpc("app-set", { appId: b.appId, name: typeof b.name === "string" ? b.name : undefined, ...flags });
      return r.ok ? r.app : r;
    }
    // Snooze a shade notification: {id, minutes?} (default 15); {id, cancel:true} brings it back now.
    case "/api/notifications/snooze": {
      if (!post) return undefined;
      if (b.cancel) return rpc("unsnooze", { id: int(b.id) });
      const minutes = Number(b.minutes ?? 15);
      if (!(minutes > 0)) return { ok: false, error: "minutes must be a positive number" };
      return rpc("snooze", { id: int(b.id), minutes });
    }
    // "More settings" on a card: show Settings > Notifications for one app. {appId}
    case "/api/notifications/settings": {
      if (!post) return undefined;
      await showView({ view: "settings", section: "notifications", app: typeof b.appId === "string" ? b.appId : undefined });
      return { ok: true };
    }
  }
  return undefined;
}
