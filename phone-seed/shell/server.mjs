// Phone shell server: serves the home screen and runs the coding agents.
// Listens on 127.0.0.1:7777 only. No dependencies, Node built-ins only.
// Agents edit the files in ~/phone; the UI reloads when they change.

import http from "node:http";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import * as lockpin from "./lockpin.mjs";
import { lockKeysIn } from "./lockstyle.mjs";
import * as setup from "./setup.mjs";
import * as agentsroot from "./agentsroot.mjs";
import * as sshctl from "./ssh.mjs";            // SSH switch and keys of a release image (#44)
import * as pair from "./pair.mjs";             // send text to the phone: QR code, one-time code, owner confirms (#69)
import * as timezone from "./timezone.mjs";
import * as fprint from "./fprint.mjs";
import * as confirmsheet from "./confirmsheet.mjs";
import * as agentTrust from "./agenttrust.mjs";     // board #86: the owner's "don't ask while an agent works" setting
import { fromBrowser, fromShell as fromShellPeer, fromLocker, fromOverlay } from "./peer.mjs";
import * as appport from "./appport.mjs";
// The shell's own pages (#135): phone-shell's WebKit, and not an app page. An app page's request, passed on by
// appport.mjs, carries X-Phone-App (and comes from this server's own process, so the peer check fails anyway); one
// sent straight here from an app's origin carries that origin (and the server's foreign() check refuses it).
const fromShell = (req) => appport.shellCaller(req, fromShellPeer);   // tested in shell/test/shellonly.test.mjs
// the overlay's page: same check of the request, its own WebKit by socket owner (fromOverlay)
const sameShellOriginOrNone = (req) => appport.sameShellOrigin(req) && !appport.crossSiteNav(req);
// Conversations are the Messages app's: on its own origin (appport.mjs passes its requests on, keyed) it keeps them.
// Journaled once per server start, so a walk can see the app's own-origin path was taken.
let messagesAppSeen = false;
const fromMessagesApp = (req) => {
  if (fromShell(req)) return true;
  if (appport.appCaller(req) !== "messages") return false;
  if (!messagesAppSeen) { messagesAppSeen = true; console.log("messages: the Messages app on its own origin (keyed by appport)"); }
  return true;
};
import { ROOT, PHONE_DIR, STATE_DIR, USER_APPS_DIR, resolveAppDir, ENV, readJSON, readText as readSys, settings, saveSettings,
  setBroadcast, broadcast, run, which, stripAnsi, ensureApiToken } from "./util.mjs";
import * as agents from "./agents.mjs";
import * as threads from "./threads.mjs";
import * as system from "./system.mjs";
import * as appearance from "./appearance.mjs";
import { cleanList as cleanWidgets } from "./ui/widgetsize.js";   // the home widget standard (#79, docs/WIDGETS.md)
import * as snap from "./snap.mjs";
import * as settingsJournal from "./settingsjournal.mjs";
import * as appsJournal from "./appsjournal.mjs";
import * as notifications from "./notifications.mjs";
import * as controls from "./controls.mjs";
import { battery as batteryState } from "./batterystate.mjs";
import { watchTree } from "./watchtree.mjs";
import * as haptics from "./haptics.mjs";
import * as icons from "./icons.mjs";
import * as webapps from "./webapps.mjs";
import * as weatherApp from "./weather.mjs";
import * as memory from "./memory.mjs";
import * as background from "./background.mjs";
import * as alarms from "./alarms.mjs";
import * as usage from "./usage.mjs";
import * as batteryDetails from "./batterydetails.mjs";
import * as nightlight from "./nightlight.mjs";
import * as displayfilter from "./displayfilter.mjs";
import * as screenrec from "./screenrec.mjs";
import * as powermenu from "./powermenu.mjs";      // power key held: Power off, Restart, Emergency (ui lane, #53)
import * as ai from "./ai.mjs";                  // AI switches and the data ledger (passcode lane, #42, #43)
import * as agentNameMod from "./name.mjs";      // the agent's name, "Agent" unless renamed (#122): GET/POST /api/name
import * as diagnostics from "./diagnostics.mjs";  // Settings > Privacy > Diagnostics: crash list, bug report (passcode, #120)
import * as privacy from "./privacy.mjs";          // camera and microphone in use: status bar dots, access log (ui lane, #54)
import * as darkmode from "./darkmode.mjs";        // scheduled dark mode: sunset to sunrise or custom (ui lane, #55)
import * as wifiplus from "./wifiplus.mjs";        // Wi-Fi: captive portal sign-in, QR share and join, hidden networks (ui lane, #60)
import * as activities from "./activities.mjs";    // live activities: call, timers, transfers, media (ui lane, #61)
import * as a11y from "./a11y.mjs";                // screen reader speech (#200)
import * as sounds from "./sounds.mjs";            // notification tones and vibrations (ui lane, #56)
import * as calendar from "./calendar.mjs";        // the Calendar app: events, subscriptions, reminders (ui lane, #65)
import * as reminders from "./reminders.mjs";      // the Reminders app (ui lane, #57)
import * as recorder from "./recorder.mjs";        // the Voice Recorder app (ui lane, #57)
import * as medical from "./medical.mjs";
import * as passwords from "./passwords.mjs";      // the system password manager (passcode lane, #996, docs/SECURITY.md "Passwords")
import * as automations from "./automations.mjs";  // owner-approved automations (passcode lane, #1003, docs/SECURITY.md "Automations")
import * as lockcam from "./lockcam.mjs";          // the camera from the lock screen (passcode lane, #1007, docs/SECURITY.md "Locked camera")
import * as cellular from "./cellular.mjs";        // the mobile network: status, Settings > Mobile network, calls (modem2, docs/MODEM.md)
import * as mmsd from "./mms.mjs";                 // MMS through mmsd-tng (#225)
import { startTurnWatch, stopTurnWatch } from "./turnwatch.mjs"; // how a turn's reader wakes up (#80)
import * as messages from "./messages.mjs";        // SMS over ModemManager (passcode lane, #1010)          // Medical ID and Emergency SOS (passcode lane, #66, docs/SECURITY.md "Emergency")
import * as updates from "./updates.mjs";
import * as shellUpdate from "./shell-update.mjs";
import * as storage from "./storage.mjs";
import * as defaults from "./defaults.mjs";
import * as camera from "./camera.mjs";
import * as dictation from "./dictation.mjs";
import * as assistant from "./assistant.mjs";
import * as ask from "./ask.mjs";               // ask from search: intents, answers, tasks in the search sheet (docs/ASK.md)
import * as share from "./share.mjs";
import * as location from "./location.mjs";
import * as appAccess from "./app-access.mjs";
import * as webNotify from "./webnotify.mjs";
import * as pushwake from "./pushwake.mjs";
import * as badges from "./badges.mjs";
pushwake.kick();      // web push while the browser is frozen: runs only while a site may send notifications
import * as shots from "./shots.mjs";
import * as photos from "./photos.mjs";
import * as files from "./files.mjs";
import * as notesApp from "./notes.mjs";
import * as agentUse from "./agentuse.mjs";   // phone use for agents: screen reading, the finger, the cursor (docs/AGENT-USE.md)
import * as runs from "./runs.mjs";           // the run registry: one run per agent request, the session pill (docs/AGENT-USE.md)
import * as authConfirm from "./authconfirm.mjs";   // "Confirm it's you" (fingerprint lane): risky agent steps need it
import * as mapsApp from "./maps.mjs";
import * as translate from "./translate.mjs";
import * as screentime from "./screentime.mjs";
import * as searchFiles from "./searchfiles.mjs";
import * as device from "./device.mjs";
import * as news from "./news.mjs";
import * as rss from "./rss.mjs";
import * as calls from "./calls.mjs";
import * as contacts from "./contacts.mjs";
import * as mods from "./mods.mjs";              // the owner's mods (look tweaks), kept apart from stock (docs/MODS.md)
import { turnTouchesPatch } from "./modscheck.mjs";   // the mods check after a turn that reached a patched file (#278)
import * as welcome from "./welcome.mjs";        // the first-run welcome (ui/welcome.js): GET/POST /api/welcome
import { bodyMax as routeBodyMax } from "./bodylimit.mjs";

const PORT = 7777;
// Hyprland actions (classic verbs -> Lua dispatchers), see bin/hypr.
const HYPR = path.join(PHONE_DIR, "bin/hypr");
const HISTORY = path.join(STATE_DIR, "history.json");
const MODULES = [agents, a11y, system, appearance, snap, notifications, controls, haptics, memory, alarms, usage, batteryDetails, nightlight, displayfilter, screenrec, powermenu, privacy, diagnostics, darkmode, wifiplus, activities, sounds, calendar, reminders, recorder, medical, updates, shellUpdate, storage, defaults, dictation, assistant, ask, share, location, translate, screentime, device, news, rss, calls, contacts, ai, agentNameMod, mods, welcome, runs, cellular];
// The call framework opens Google Voice with a number to dial when its page is not running (shell/calls.mjs).
calls.setOpener((url) => webapps.openBrowser((cls) => focusClass(cls), url));
wifiplus.setOpener((url) => webapps.openBrowser((cls) => focusClass(cls), url));   // the captive portal's sign-in page
// GET /api/medical and /api/emergency are reads, allowed while locked (the module hides the card then unless showWhenLocked);
// POST /api/medical refuses while locked; POST /api/emergency/sos works while locked: that is its point.
medical.init({ isLocked: () => locked, broadcast, log: (l) => console.log(l), why: () => cellular.emergencyWhy() });   // why: no SIM, or no call sound
// Passwords (#996): the key opens with the first passcode the owner types after this server starts (POST /api/seen,
// a confirm answered with the passcode); unlockedAt ends the app's session at every lock.
passwords.init({ auth: authConfirm, kekFor: (pc, salt) => lockpin.vaultKek(pc, salt), isLocked: () => locked,
  unlockedAt: () => unlockedAt || Infinity, log: (l) => console.log(l) });
lockcam.init({ log: (l) => console.log(l), onEnd: () => camera.stopAll().catch(() => {}) });     // a session's end stops the camera
// Messages (#1010): ModemManager unless PHONE_MESSAGES_PROVIDER=mock (development).
messages.init({ isLocked: () => locked, broadcast, auth: authConfirm, log: (l) => console.log(l),
  provider: process.env.PHONE_MESSAGES_PROVIDER === "mock" ? messages.mockProvider() : messages.modemProvider({ run: cellular.fakeable(messages.runCmd) }),   // the fake modem first, when on (docs/MODEM.md)
  mmsHold: () => cellular.fakeActive(),
  mms: process.env.PHONE_MESSAGES_PROVIDER === "mock" ? mmsd.mockClient() : mmsd.client(),
  mmsManual: () => (cellular.readMms ? cellular.readMms() : null),
  notify: (n) => notifications.handle("/api/notifications/send", "POST", { app: n.app, appId: n.appId, title: n.title, body: n.body, tag: n.tag, navigate: n.navigate, from: n.from }) });
// Automations (#1003): actions are the routes the control center uses, in process, with the same lock rules.
const autoCall = async (mod, p, b) => { try { return (await mod.handle(p, "POST", b)) || { ok: false, error: "no route" }; } catch (e) { return { ok: false, error: String(e.message || e) }; } finally { controls.invalidate(); } };
// What an automation (and a script mod's toggle, #271) may do, in process.
const automationsAct = async (name, v) => {
  // While locked, nothing an automation does may get past the lock guard (review #68): Wi-Fi and Bluetooth power are in
  // LOCK_GUARD, and an app only opens on an unlocked phone.
  if (locked && ["wifi", "bluetooth", "open"].includes(name)) return { ok: false, error: "locked" };
  switch (name) {
    case "dnd": return autoCall(notifications, "/api/notifications/dnd", { on: v });
    case "wifi": return autoCall(system, "/api/wifi/power", { on: v });
    case "bluetooth": return autoCall(system, "/api/bluetooth/power", { on: v });
    case "brightness": return autoCall(system, "/api/brightness", { value: v });
    case "volume": return autoCall(controls, "/api/controls/volume", { value: v });
    case "mute": return autoCall(controls, "/api/controls/mute", { on: v });
    case "flashlight": return autoCall(controls, "/api/controls/flashlight", { on: v });
    case "nightlight": return autoCall(nightlight, "/api/nightlight", { on: v });
    case "saver": return autoCall(system, "/api/power", { saver: v });
    case "autoRotate": return autoCall(system, "/api/display", { autoRotate: v });
    case "dark": { const c = (await controls.handle("/api/controls", "GET", {})) || {}; const a = c.appearance || {};
      return a.darkId && a.lightId ? autoCall(appearance, "/api/appearance", { theme: v ? a.darkId : a.lightId }) : { ok: false, error: "no theme pair" }; }
    case "notify": return autoCall(notifications, "/api/notifications/send", { title: v.title, body: v.body || "", app: "Automations", appId: "automations" });
    case "open": if (locked) return { ok: false, error: "locked" }; broadcast({ type: "navigate", view: "app", app: v }); return { ok: true };
    case "media": { let a = v;
      if (a === "play" || a === "pause") { const c = (await controls.handle("/api/controls", "GET", {})) || {}; if (!c.media || !!c.media.playing === (a === "play")) return { ok: true }; a = "play-pause"; }
      return autoCall(controls, "/api/controls/media", { action: a }); }
    default: return { ok: false, error: "unknown action" };
  }
};
automations.init({
  auth: authConfirm, isLocked: () => locked, log: (l) => console.log(l),
  // A file made or removed in Settings goes into ~/phone's history like an agent's (git add then commit, that path only).
  commit: (file, msg) => run("git", ["-C", PHONE_DIR, "add", "--", file], { timeout: 10000 })
    .then(() => run("git", ["-C", PHONE_DIR, "commit", "-q", "-m", msg, "--", file], { timeout: 10000 })),
  read: async () => {
    const c = (await controls.handle("/api/controls", "GET", {})) || {};
    const bt = await Promise.resolve(system.handle("/api/bluetooth", "GET", {})).catch(() => null);
    const pw = await Promise.resolve(system.handle("/api/power", "GET", {})).catch(() => null);
    const nl = await Promise.resolve(nightlight.handle("/api/nightlight", "GET", {})).catch(() => null);
    return { dnd: !!c.dnd, wifi: c.wifi || null, bluetooth: { on: !!(c.bluetooth && c.bluetooth.on), connected: ((bt && bt.devices) || []).filter((d) => d.connected).map((d) => d.name) },
      brightness: c.brightness, volume: c.volume ? c.volume.value : undefined, mute: c.volume ? !!c.volume.muted : undefined,
      flashlight: c.flashlight ? !!c.flashlight.on : undefined, nightlight: nl ? !!nl.on : undefined, saver: pw ? !!pw.saver : undefined,
      dark: c.appearance ? !!c.appearance.dark : undefined, autoRotate: c.autoRotate, media: c.media || null,
      battery: c.battery ? { capacity: c.battery.capacity, charging: c.battery.status === "Charging" || c.battery.status === "Full" } : null, locked };
  },
  act: (name, v) => automationsAct(name, v),
});

// ---- small helpers ---------------------------------------------------------

settings.agent = agents.canonical(settings.agent || "claude");
threads.load(readJSON(HISTORY, []));   // first start only: imports the old history.json

const sh = async (cmd, args) => { const r = await run(cmd, args, { timeout: 5000 }); return r.ok ? r.out : ""; };

// Parsed once per request (the lock guard reads some bodies before the route does). Each route's largest body is in
// bodylimit.mjs: JSON stops at 1 MB, an inline vCard import at 10 MB, and the routes that take files (an edited photo
// or scan, a screenshot, a note's picture) at their module's own limit (#132: they all got 413 over 1 MB before).
// A bigger body is not buffered: the request is answered 413 (bodyTooBig) and its socket closed.
// req._path is the decoded path the handler set; the raw URL (with its query) only if it did not.
const bodyMax = (req) => routeBodyMax(req._path ?? req.url.split("?")[0]);
const bodyTooBig = (req) => +req.headers["content-length"] > bodyMax(req);
// Chunks are joined as bytes before decoding (bug audit 2026-11-18: s += chunk decoded each chunk on its own, so a
// character split across two chunks came out as U+FFFD). A chunked body that runs over the limit (no Content-Length,
// so bodyTooBig could not see it) is answered 413 here and its promise never settles: the route does not run on {}.
function body(req) {
  return req._body || (req._body = new Promise((res) => {
    const parts = []; let n = 0;
    const max = bodyMax(req);
    req.on("data", (c) => {
      if (req._tooBig) return;
      if ((n += c.length) > max) {
        req._tooBig = true; parts.length = 0;
        const r = req._res;
        if (r && !r.headersSent) { r.on("finish", () => req.destroy()); r.setHeader("Connection", "close"); json(r, { ok: false, error: "request body too large" }, 413); }
        else req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on("end", () => { if (req._tooBig) return; const s = Buffer.concat(parts).toString("utf8"); try { res(s ? JSON.parse(s) : {}); } catch { res({}); } });
    req.on("error", () => { if (!req._tooBig) res({}); });
  }));
}

function json(res, v, code = 200) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(v));
}

// Open a native window detached from the server (it lives in the session).
// It runs in its own scope under app.slice (bin/app-run); `id` names the scope.
function launch(cmd, id) {
  background.noteLaunch();
  const p = spawn(HYPR, ["exec", ...(id ? ["--id", id] : []), cmd],
    { env: ENV, detached: true, stdio: "ignore" });
  p.unref();
}
memory.setLauncher(launch);

// Native windows (not the home screen), most recently used first. Each gets
// the thumbnail phone-shell.py saved when the app was left, if there is one.
const THUMBS = path.join(STATE_DIR, "thumbs");
const STOCK_NAMES = { foot: "Terminal", "org.gnome.Nautilus": "Files" };
// Every client hyprctl knows, cached ones too (windows() and focusClass share one call).
async function allClients() {
  return JSON.parse((await sh("hyprctl", ["-j", "clients"])) || "[]");
}
async function windows(withClosed = false, all = null) {
  all = all || await allClients();
  const clients = all
    .filter((c) => c.class !== "phone.shell" && c.mapped !== false && !webapps.isCached(c));   // cached apps: no card (#88)
  clients.sort((a, b) => (a.focusHistoryID ?? 99) - (b.focusHistoryID ?? 99));
  // The phone browser's tabs are windows of one class (shell/webapps.mjs): one card, the tab in front.
  const firstTab = clients.findIndex((c) => c.class === webapps.BROWSER_TAB_CLASS);
  for (let i = clients.length - 1; i > firstTab && firstTab >= 0; i--) if (clients[i].class === webapps.BROWSER_TAB_CLASS) clients.splice(i, 1);
  const live = new Set(clients.map((c) => c.address + ".jpg"));
  let files = [];
  try { files = fs.readdirSync(THUMBS); } catch { /* none yet */ }
  // Closed windows lose their snapshot; "k-*" ones belong to apps phone-memd closed for memory
  // (they stay as cards until tapped or dismissed).
  for (const f of files) if (!live.has(f) && !f.startsWith("k-")) fs.rm(path.join(THUMBS, f), { force: true }, () => {});
  const open = clients.map((c) => {
    let thumb = null;
    try { thumb = `/thumbs/${c.address}.jpg?v=${Math.round(fs.statSync(path.join(THUMBS, c.address + ".jpg")).mtimeMs)}`; } catch { /* no thumb */ }
    // Display name: the stock tile it belongs to, else the app's .desktop Name, else null.
    const name = STOCK_NAMES[c.class] || icons.desktopForClass(c.class)?.name || null;
    return { id: c.address, title: c.title, class: c.class, name, workspace: c.workspace?.id, thumb };
  });
  // Apps still running with no window (Steam after its window closed) come last as cards too.
  // One card per window, apps closed for memory, apps running without a window (shell/background.mjs).
  return withClosed ? background.switcherCards(open, clients, await memory.ask({ cmd: "status" }, 1200), all.filter((c) => webapps.isCached(c))) : open;
}

// Mapped app windows (not the shell), and closing one (a frozen app cannot answer the close).
async function listClients() {
  return JSON.parse((await sh("hyprctl", ["-j", "clients"])) || "[]").filter((c) => c.mapped !== false && c.class !== "phone.shell" && !webapps.isCached(c));
}
// Cached windows (#88): not cards, but their apps are not windowless either (background.mjs).
async function cachedClients() {
  return (await allClients()).filter((c) => webapps.isCached(c));
}
async function closeClient(address) {
  memory.thawWindow(address);
  await sh(HYPR, ["closewindow", address]);
}

// Launch cancel (issue #564): a home swipe during the shell's open motion takes the launch back into its icon.
// POST /api/open/cancel (phone-shell.py, motion.py cancel_launch) marks every open still waiting for its `at` as
// cancelled: when the wait ends it neither switches nor starts anything (OpenCancelled, caught in /api/open).
// An open already past its wait is the shell's to undo (back home, the app's window kept in the background).
let openGen = 0, openCancelled = 0;
const EARLY_LAUNCH = process.env.PHONE_EARLY_LAUNCH !== "0";
class OpenCancelled extends Error {}
const checkOpen = (gen) => { if (gen && gen <= openCancelled) throw new OpenCancelled(); };

// Bring an existing window of this class to the front. True if there was one.
// at: wall clock time (ms) before which the switch should not happen (the home page's launch: the
// bars' new exclusive zones resize the thawed window first, so it comes in at its final size).
// gen: the /api/open it belongs to (a cancelled one throws OpenCancelled after the wait).
// now: no window returns false at once (the caller starts the app at the tap, webapps.launchEarly).
async function focusClass(cls, at = 0, gen = 0, now = false) {
  const all = await allClients();
  const w = (await windows(false, all)).find((x) => x.class === cls);
  // a cached window of this class (Player closed into special:cached, #88), from the same client list
  const cw = w ? null : all.find((c) => c.class === cls && webapps.isCached(c)) || null;
  if (cw) {
    // a cached app (#88): thawed now (phone-memd froze it), moved back to a new workspace when the grow ends
    memory.thawWindow(cw.address);
    const l = at - Date.now();
    if (l > 0) await new Promise((r) => setTimeout(r, l));
    checkOpen(gen);
    await webapps.uncacheWindow(cw.address);
    return true;
  }
  if (!w && now) return false;
  // no window: the caller starts the app, not before `at` (the launch motion's grow)
  if (!w) { const l = at - Date.now(); if (l > 0) await new Promise((r) => setTimeout(r, l)); checkOpen(gen); return false; }
  memory.thawWindow(w.id);       // thawed at once: it has the whole grow to wake (a frozen app unthawed at the switch stalled it)
  const left = at - Date.now();
  if (left > 0) await new Promise((r) => setTimeout(r, left));
  checkOpen(gen);
  await sh(HYPR, ["focuswindow", w.id]);
  return true;
}

// ---- live reload -----------------------------------------------------------

const listeners = new Set();
// A client that stops reading (a frozen or hung page) keeps its socket open, and every event would
// pile up in that socket's send buffer without limit. Past 1 MB unsent it is dropped; EventSource
// reconnects by itself once the page runs again (same guard as the camera stream, camera.mjs).
const SSE_MAX_UNSENT = 1 << 20;
const sseWrite = (res, s) => {
  if (res.writableLength > SSE_MAX_UNSENT) { listeners.delete(res); res.destroy(); return; }
  res.write(s);
};
setBroadcast((ev) => {
  // Automations (#1003) wake on these; never awaited here (a slow action cannot hold the event stream).
  if (ev && ["charger", "lock", "unlock", "alarm", "controls", "notification-state"].includes(ev.type)) Promise.resolve().then(() => automations.onEvent(ev)).catch(() => {});
  notifications.observe(ev);   // the phone's own notifications (agent turns done, lock state)
  calls.observe(ev);           // web app calls: ring, lock screen card, sound route (shell/calls.mjs)
  activities.observe(ev);      // live activities: timers, transfers, media, calls (shell/activities.mjs)
  runs.observe(ev);            // agent runs from every entry point: the session pill and GET /api/runs (shell/runs.mjs)
  location.observe?.(ev);      // an unlock may refresh an old position in the background (shell/location.mjs)
  assistant.observe(ev);       // a call, alarm or timer pauses Speak Screen and it resumes after (shell/assistant.mjs, #196)
  if (ev.type === "alarm") alarmRinging = !!ev.ringing?.items?.length;   // for the unlock (lock screen section)
  const s = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of listeners) sseWrite(res, s);
});
// One keep-alive timer for all event streams, running only while someone listens.
let pingTimer = null;
const startPing = () => { if (!pingTimer) pingTimer = setInterval(() => { for (const r of listeners) sseWrite(r, ": ping\n\n"); }, 30000); };
const stopPing = () => { clearInterval(pingTimer); pingTimer = null; };
let pending = new Map();
// Live reload: a watch per folder to depth 4, never node_modules or a dot folder (#133 item 9, watchtree.mjs; a
// recursive watch followed an app's node_modules down to every folder).
for (const dir of ["shell/ui", "theme", "apps"]) {
  watchTree(path.join(ROOT, dir), { depth: 4, skip: (n) => n === "node_modules", onEvent: (where, file) => {
    if (file && file.endsWith(".tmp")) return;   // writeFileAtomic's temporary file (theme.css): the rename follows
    const rel = path.relative(ROOT, path.join(where, file || ""));
    clearTimeout(pending.get(rel));
    pending.set(rel, setTimeout(() => { pending.delete(rel); broadcast({ type: "reload", path: rel }); }, 300));
  } });
}
try {
  fs.mkdirSync(USER_APPS_DIR, { recursive: true });
  watchTree(USER_APPS_DIR, { depth: 4, skip: (n) => n === "node_modules", onEvent: (where, file) => {
    if (file && file.endsWith(".tmp")) return;
    const rel = "apps/" + path.relative(USER_APPS_DIR, path.join(where, file || ""));
    clearTimeout(pending.get(rel));
    pending.set(rel, setTimeout(() => { pending.delete(rel); broadcast({ type: "reload", path: rel }); }, 300));
  } });
} catch { /* user apps watch optional */ }

// ---- agent turns -----------------------------------------------------------
//
// Chats are threads (threads.mjs). One turn runs at a time on the whole phone;
// messages sent while it works are queued and start in send order.

let current = null;   // the latest turn (running or finished), see snapshot()
const queue = [];     // [{thread, text}] to send when the running turn ends
let seq = 0, unseen = 0, locked = false, alarmRinging = false;   // locked: see "lock screen" below
const nowIso = () => new Date().toISOString();

// Timestamp-based turn id, unique across server restarts: t20261015-110512-3.
function newTurnId() {
  const d = new Date(), z = (n) => String(n).padStart(2, "0");
  return `t${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}-${++seq}`;
}

// A mod made during an agent turn remembers that turn and its prompt (the Mods app shows it).
// the owner's OK for mods that run code (#269): the confirm sheet, and the lock state for "waits until unlocked"
mods.init({ confirm: (q) => authConfirm.confirm(q), isLocked: () => locked || fs.existsSync(LOCK_FLAG) });
// A sandboxed script mod's reads and actions (#271, POST /api/mods/bridge): mods.mjs checks the mod, its OK, the
// permission and the rate; these do the work in process, with automations' lock rules.
mods.initBridge({
  read: async (what) => {
    const c = (await controls.handle("/api/controls", "GET", {})) || {};
    switch (what) {
      case "battery": {
        if (!c.battery) return null;
        // time left or to full in minutes (batterydetails.mjs: from the level history, null until it has a rate)
        const d = await Promise.resolve(batteryDetails.handle("/api/battery/details", "GET")).catch(() => null);
        const mins = (s) => (typeof s === "number" && s > 0 ? Math.round(s / 60) : null);
        return { level: c.battery.capacity, charging: c.battery.status === "Charging" || c.battery.status === "Full",
          minutesLeft: d && d.status === "Discharging" ? mins(d.toEmptySec) : null, minutesToFull: d && d.status === "Charging" ? mins(d.toFullSec) : null };
      }
      case "network": return { wifi: c.wifi ? { on: c.wifi.on !== false, connected: !!(c.wifi.ssid || c.wifi.connected) } : null, cellular: null };
      case "media": return c.media ? { title: c.media.title || "", artist: c.media.artist || "", playing: !!c.media.playing } : null;
      case "weather": return weather || null;
      case "appearance": return { dark: !!(c.appearance && c.appearance.dark) };
      case "device": return { model: "OnePlus 10T" };
      case "notifications": {
        const n = await Promise.resolve(notifications.handle("/api/notifications", "GET", {})).catch(() => null);
        const apps = {};
        for (const it of (n && n.items) || []) { const a = String(it.app || it.appId || "app").slice(0, 40); apps[a] = (apps[a] || 0) + 1; }
        return { count: (n && n.count) || 0, apps };
      }
      default: return { unavailable: true };
    }
  },
  act: async (what, a, m) => {
    if (locked && ["open-app", "navigate", "ask", "toggle"].includes(what) && !(what === "toggle" && a.control === "flashlight")) return { ok: false, code: "locked", error: "the phone is locked" };
    switch (what) {
      case "haptic": return autoCall(haptics, "/api/haptic", { pattern: a.pattern });
      case "toggle": return automationsAct(a.control, a.on);
      case "open-app": broadcast({ type: "navigate", view: "app", app: a.app }); return { ok: true };
      case "navigate": broadcast({ type: "navigate", view: a.view, section: a.section }); return { ok: true };
      case "notify": return autoCall(notifications, "/api/notifications/send", { title: a.title, body: a.body || "", app: m.name, appId: "mods" });
      case "ask": broadcast({ type: "navigate", view: "ask", text: a.text }); return { ok: true };
      default: return { unavailable: true };
    }
  },
});
// The mods check after an agent turn that changed a file a patch mod changes (#278, docs/MODS-V2.md "What happens at
// update time"), and after an undone turn (its files are unknown here, so any patch mod counts). shell/modscheck.mjs.
function modsAfterTurn(post, id) {
  try {
    if (!post || !turnTouchesPatch(post, mods.list().mods, PHONE_DIR)) return;
    mods.afterUpdate({ kind: "turn", from: id }).then((c) => console.log(`mods: check after turn ${id}: ${c?.line || "done"}`))
      .catch((e) => console.error(`mods: check after turn ${id}: ${e.message}`));
  } catch (e) { console.error(`mods: check after turn ${id}: ${e.message}`); }
}
snap.onUndo((id) => modsAfterTurn({ changes: { undone: 1 }, paths: [] }, id));
mods.setTurnSource(() => (current && current.running ? { turn: current.id, prompt: current.prompt, agent: current.agent } : null));
// The settings an agent turn changes through the API are journaled, so its Undo puts them back (board #61).
settingsJournal.setTurnSource(() => (current && current.running ? current.id : null));
// Undo of a turn that built an app takes it away the way Remove does (its .desktop, the launcher index; board #75).
// Only when the id resolves to the user's copy: removeApp takes the stock app of the same id first, and undo must never
// delete a stock app (the journal then removes just the user folder itself).
appsJournal.setRemover((id) => (resolveAppDir(id)?.userOwned ? webapps.removeApp(id) : { ok: false, error: "shadowed by a stock app" }));
// An agent's write: a change while a turn runs that is not the owner's own page (the shell's, the overlay's or the lock
// screen's WebKit) or an app page passed on by appport.mjs. The agent's curl and the phone-tools MCP server send only the
// token; nothing else on the phone writes settings through the API while a turn runs.
const agentWrite = (req) => req.method !== "GET" && req.method !== "HEAD" && !!(current && current.running) &&
  !req.headers["x-phone-app"] && !fromShell(req) && !fromOverlay(req) && !fromLocker(req);
const publishThread = (t) => broadcast({ type: "thread", thread: threads.publicThread(t) });
const countQueued = (id) => queue.reduce((n, q) => n + (q.thread === id ? 1 : 0), 0);

// opts.announced: the caller tells the owner the result itself (the voice assistant's tasks), so the
// phone's own "Finished" notification is left out (notifications.mjs turnDone).
function enqueue(thread, text, opts = {}) {
  queue.push({ thread: thread.id, text, announced: !!opts.announced });
  thread.queued = countQueued(thread.id);
  publishThread(thread);
  broadcast({ type: "queued", thread: thread.id, text });
}

function dropQueue(threadId) {
  for (let i = queue.length - 1; i >= 0; i--) if (queue[i].thread === threadId) queue.splice(i, 1);
  const t = threads.get(threadId);
  if (t && t.queued) { t.queued = 0; publishThread(t); }
}

// What GET /api/session returns (no process handle).
function snapshot() {
  if (!current) return null;
  const { proc, rt, ...t } = current;
  return { ...t, queue: queue.map((q) => q.text) };
}

// GET /api/history: the latest messages across the recent threads, oldest first.
function historyView() {
  const items = [];
  for (const t of threads.list().slice(0, 12)) {
    for (const m of threads.messages(t.id).slice(-100)) {
      items.push({ role: m.role, agent: t.agent, text: m.text, ts: m.ts, turn: m.turn, thread: t.id,
        tools: m.steps.filter((s) => s.kind === "tool").map((s) => ({ name: s.name, detail: s.detail })),
        ...(m.error ? { error: m.error } : {}) });
    }
  }
  return items.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0)).slice(-100);
}

// ---- agent turns: each one runs in its own systemd scope ---------------------
//
// The agent is started with `systemd-run --user --scope` so it lives outside
// this service's cgroup, and its output goes to turns/<id>.out. The server
// follows that file. If an agent restarts phone-server (or the server
// crashes), the turn keeps running and the new server picks it up again from
// turns/current.json.

const TURN_DIR = path.join(STATE_DIR, "turns");
fs.mkdirSync(TURN_DIR, { recursive: true });
const CURRENT_FILE = path.join(TURN_DIR, "current.json");
const unitOf = (id, attempt = 1) => (attempt > 1 ? `phone-turn-${id}-r${attempt}.scope` : `phone-turn-${id}.scope`);
const tail = (s, n = 600) => { s = String(s || "").trim(); return s.length > n ? "…" + s.slice(-n) : s; };
const SESSION_AGENTS = new Set(["claude", "opencode", "openrouter", "codex", "antigravity"]);   // ids come from the event stream

function writeCurrent(turn, extra = {}) {
  try {
    threads.atomicWrite(CURRENT_FILE, { id: turn.id, thread: turn.thread, agent: turn.agent, prompt: turn.prompt, startedAt: turn.startedAt,
      snapped: turn.snapped, attempt: turn.rt?.attempt || 1, argv: turn.rt?.argv, ...extra });
  } catch (e) { console.error(`current.json: ${e.message}`); }
}

// Follow one turn's output file; returns the follow state.
function makeTurnRuntime(turn, reply, { replay = false } = {}) {
  const agent = turn.agent;
  const a = agents.AGENTS[agent];
  const rt = { offset: 0, buf: "", anyOutput: false, errTail: "", stdoutTail: "", mapper: agents.makeMapper(agent),
    done: false, finishing: false, attempt: turn.attempt || 1, argv: null, waiting: null };
  const out = path.join(TURN_DIR, `${turn.id}.out`);
  const err = path.join(TURN_DIR, `${turn.id}.err`);
  let quiet = replay;   // while rebuilding after a restart, do not re-broadcast
  const save = () => threads.saveMessages(turn.thread);
  const send = (ev) => { if (!quiet) broadcast({ ...ev, id: turn.id, thread: turn.thread }); };

  const adopt = (session) => {
    const t = threads.get(turn.thread);
    if (!t || !SESSION_AGENTS.has(agent) || typeof session !== "string" || !session) return;
    if (t.native.session === session && t.native.started) return;
    t.native.session = session; t.native.started = true;
    threads.save();   // as soon as it is seen
  };

  const emit = (ev) => {
    if (ev.type === "session") { adopt(ev.session); return; }
    if (ev.type !== "status") rt.anyOutput = true;
    if (turn.tm) { turn.tm.first ||= Date.now(); if (ev.type === "text") turn.tm.text ||= Date.now(); }
    const at = nowIso();
    if (ev.type === "text") {
      const text = String(ev.text);
      reply.text = ev.delta ? reply.text + text : reply.text + (reply.text ? "\n\n" : "") + text;
      turn.text = reply.text;
      send({ type: "text", text, ...(ev.delta ? { delta: true } : {}) });
    } else if (ev.type === "tool") {
      reply.steps.push({ kind: "tool", name: ev.name, detail: ev.detail, at });
      turn.steps.push({ name: ev.name, detail: ev.detail });
      send({ type: "tool", name: ev.name, detail: ev.detail });
    } else if (ev.type === "thinking") {
      const text = String(ev.text).slice(0, 4000);
      reply.steps.push({ kind: "thinking", name: "thinking", detail: text, at });
      send({ type: "thinking", text });
    } else if (ev.type === "status") {
      const last = reply.steps[reply.steps.length - 1];
      if (!(last && last.kind === "status" && last.detail === ev.text)) reply.steps.push({ kind: "status", name: "status", detail: ev.text, at });
      send({ type: "status", text: ev.text });
    } else if (ev.type === "error") {
      const text = String(ev.text || "agent error");
      const code = ev.code || agents.classifyError(agent, text);
      if (!reply.error) reply.error = { text, code };
      send({ type: "error", text, code });
    }
    save();
  };
  const handleLine = (line) => {
    line = line.trim();
    if (!line) return;
    let o; try { o = JSON.parse(line); } catch {
      emit({ type: "text", text: line });
      return;
    }
    if (o && typeof o === "object") for (const ev of rt.mapper.map(o)) emit(ev);
  };
  rt.read = () => {
    let fd;
    try { fd = fs.openSync(out, "r"); } catch { return; }
    try {
      const chunk = Buffer.alloc(65536);
      let n;
      while ((n = fs.readSync(fd, chunk, 0, chunk.length, rt.offset)) > 0) {
        rt.offset += n;
        rt.buf += chunk.subarray(0, n).toString("utf8");
        let i;
        while ((i = rt.buf.indexOf("\n")) >= 0) { handleLine(rt.buf.slice(0, i)); rt.buf = rt.buf.slice(i + 1); }
      }
    } finally { fs.closeSync(fd); }
  };
  rt.catchUp = () => { rt.read(); quiet = false; };
  rt.emit = emit;
  rt.fail = (code, text) => { emit({ type: "error", text, code }); return rt.finish(1); };
  // New output wakes the reader through inotify on the turn directory (fs.watch), reads batched 40 ms; a 5 s check
  // covers a missed event. The file, not a pipe, is what lets a turn outlive a server restart. Until 2026-10-31 a
  // 250 ms poll opened and read the file 4 times a second for the whole turn.
  rt.kick = () => { if (!rt.kickT) rt.kickT = setTimeout(() => { rt.kickT = null; if (!rt.done) rt.read(); }, 40); };
  // OpenCode retries a failed provider call by itself and `opencode run` prints nothing meanwhile: every 5 s look at the
  // session, show the retry as a status line, and end the turn when a retry cannot help (spent free tier, signed out,
  // offline) or the next try is more than a minute away. Stopping it also drops the sleep inhibitor the turn held.
  const ocWatch = async () => {
    if (rt.done || rt.finishing || rt.ocBusy || turn.stopRequested) return;
    const sid = threads.get(turn.thread)?.native?.session;
    if (!sid) return;
    rt.ocBusy = true;
    try {
      const r = await agents.ocRetry(sid);
      if (!r || rt.done || rt.finishing) return;
      if (r.message !== rt.ocMsg) { rt.ocMsg = r.message; emit({ type: "status", text: ("Retrying: " + r.message).slice(0, 200) }); }
      if (!r.fatal && !(r.waitMs > 60000)) return;
      console.log(`turn ${turn.id}: OpenCode retry ended the turn (${r.code}, next try in ${Math.round((r.waitMs || 0) / 1000)} s)`);
      emit({ type: "error", code: r.code === "exit" ? "retry" : r.code,
        text: r.code === "quota" ? agents.QUOTA_TEXT : r.fatal ? r.message : `${r.message} (the next try is ${Math.round(r.waitMs / 60000)} min away)` });
      await agents.abortOpencode(sid).catch(() => {});
      run("systemctl", ["--user", "stop", unitOf(turn.id, rt.attempt)], { timeout: 10000 });
    } finally { rt.ocBusy = false; }
  };
  rt.stop = () => stopTurnWatch(rt);
  rt.start = () => startTurnWatch(rt, { dir: TURN_DIR, base: path.basename(out), read: () => rt.read(), kick: () => rt.kick(),
    oc: agents.runnerOf(agent) === "opencode" ? ocWatch : null });

  rt.finish = async (code) => {
    if (rt.done || rt.finishing) return;
    rt.finishing = true;
    rt.stop();
    clearTimeout(rt.waiting); rt.waiting = null;
    rt.read();
    if (rt.buf.trim()) { handleLine(rt.buf); rt.buf = ""; }
    try { rt.errTail = fs.readFileSync(err, "utf8").slice(-1500); } catch { /* none */ }
    rt.done = true;
    for (const ev of rt.mapper.flush()) emit(ev);
    if (code == null) code = rt.anyOutput ? 0 : 1;
    if (turn.stopRequested) {
      reply.error = { text: "Stopped", code: "stopped" };
      send({ type: "error", text: "Stopped", code: "stopped" });
    } else if (code !== 0 && !reply.error) {
      const text = stripAnsi(tail(rt.errTail) || tail(rt.stdoutTail)) || `${a?.name || agent} exited with code ${code}`;
      emit({ type: "error", text });
    }
    delete turn.proc;
    if (turn.tm) {
      const m = turn.tm, d = (x, y) => (x && y ? ((x - y) / 1000).toFixed(2) : "-");
      // the snapshot runs alongside the build (startTurn), so both count from t0; "build" was built - snap and went negative
      console.log(`turn timing ${turn.id} ${agent}: snapshot ${d(m.snap, m.t0)} s, build ${d(m.built, m.t0)} s, spawned at ${d(m.spawn, m.t0)} s, spawn to first event ${d(m.first, m.spawn)} s, to first text ${d(m.text, m.spawn)} s, total ${d(Date.now(), m.t0)} s`);
    }
    if (turn.snapP) await turn.snapP;
    const post = turn.snapped ? await snap.post(turn.id) : null;
    if (post) turn.snapshot = post;
    // settings it changed through the API (board #61): undone with the files, so the Undo button shows for them too
    const sets = settingsJournal.names(turn.id);
    if (post && sets.length) post.settings = sets;
    modsAfterTurn(post, turn.id);
    const ok = code === 0 && !reply.error;
    Object.assign(turn, { running: false, ok, endedAt: nowIso() });
    Object.assign(reply, { ok, endedAt: turn.endedAt, snapshot: turn.snapshot || null });
    if (locked) unseen++;
    const t = threads.get(turn.thread);
    if (t) {
      if (ok && rt.anyOutput && !t.native.started) { t.native.started = true; threads.save(); }
      t.running = false; t.queued = countQueued(t.id);
      threads.touch(t); threads.refreshLast(t.id); threads.save();
      threads.saveMessages(t.id, true);
    }
    agentUse.turnEnded(turn.id);   // the turn's own phone-use run (cursor, pill) ends with it, not someone else's
    broadcast({ type: "done", id: turn.id, thread: turn.thread, ok, endedAt: turn.endedAt, snapshot: turn.snapshot, ...(turn.stopRequested ? { stopped: true } : {}),
      ...(turn.announced ? { announced: true } : {}) });
    if (t) publishThread(t);
    fs.rm(CURRENT_FILE, { force: true }, () => {});
    startNext();
  };
  rt.start();
  return rt;
}

// Messages typed while a turn worked start one by one, in send order.
function startNext() {
  while (queue.length) {
    const q = queue.shift();
    const t = threads.get(q.thread);
    if (!t) continue;
    t.queued = countQueued(t.id);
    startTurn(t, q.text, { announced: q.announced }).catch((e) => console.error(`queued turn: ${e.message}`));
    return;
  }
}

// Spawn the agent in its own scope; `attempt` > 1 is a retry.
function spawnAgent(turn, rt, argv) {
  const a = agents.AGENTS[turn.agent];
  const id = turn.id, attempt = rt.attempt;
  const out = fs.openSync(path.join(TURN_DIR, `${id}.out`), "w");
  const err = fs.openSync(path.join(TURN_DIR, `${id}.err`), "w");
  rt.start();
  // Own scope (survives server restarts) and a sleep inhibitor while it works.
  const proc = spawn("systemd-run", ["--user", "--scope", "--quiet", `--unit=${unitOf(id, attempt)}`, "--",
    "systemd-inhibit", "--what=sleep:idle", "--who=phone-shell", `--why=${a.name} is working`, "--mode=block",
    a.bin, ...argv], { cwd: PHONE_DIR, env: agentEnv(), detached: true, stdio: ["ignore", out, err] });
  fs.closeSync(out); fs.closeSync(err);
  turn.proc = proc;
  if (turn.tm) turn.tm.spawn ||= Date.now();
  proc.on("error", (e) => { fs.appendFileSync(path.join(TURN_DIR, `${id}.err`), e.message); rt.finish(1); });
  proc.on("close", (code) => { if (turn.proc === proc) rt.finish(code); });
}

// The agents' own usage and error reporting off where the program allows it (About > Privacy and AI, #42): Claude Code
// reads these two. The others have no such switch the phone can set. Built at each spawn, never once at load: ENV gets
// OPENCODE_SERVER_PASSWORD (agents.mjs, when the OpenCode server starts) and PHONE_API_TOKEN (below) at run time, and a
// copy made at load had neither, so every OpenCode turn failed "Session not found" (2026-11-08 11:06 to the fix).
const agentEnv = () => ({ ...ENV, DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1" });

// Start one agent turn on a thread; its events go to every /api/events listener.
async function startTurn(thread, prompt, opts = {}) {
  const agent = thread.agent;
  const a = agents.AGENTS[agent];
  if (!a) return { ok: false, error: `unknown agent ${agent}`, code: "exit" };
  if (!ai.on("agents")) return { ok: false, error: ai.offText("agents"), code: "ai-off" };
  if (!agentsroot.allowed()) return { ok: false, error: agentsroot.OFF_TEXT, code: "agents-off" };   // #242
  if (current?.running) return { ok: false, error: "An agent is already working. Stop it or steer it.", code: "busy" };

  const id = newTurnId();
  const startedAt = nowIso();
  const turn = { id, thread: thread.id, agent, model: thread.model || null, prompt, startedAt, endedAt: null, running: true,
    ok: null, steps: [], text: "", snapshot: null, attempt: 1, announced: !!opts.announced };
  current = turn;   // set before any await: a second /api/chat now queues
  thread.running = true;
  delete thread.archived;   // a new message brings an archived chat back to Recent
  threads.addMessage(thread.id, { role: "user", text: prompt, ts: startedAt, turn: id });
  const reply = threads.addMessage(thread.id, { role: "assistant", turn: id, ts: startedAt, model: thread.model || null });
  if (thread.autoTitle) { thread.title = threads.titleFrom(prompt); thread.autoTitle = false; }
  threads.touch(thread); threads.refreshLast(thread.id); threads.save();
  threads.saveMessages(thread.id, true);
  publishThread(thread);
  broadcast({ type: "turn", turn: { id, thread: thread.id, agent, model: turn.model, prompt, startedAt, ...(turn.announced ? { announced: true } : {}) } });

  fs.writeFileSync(path.join(TURN_DIR, `${id}.out`), "");
  fs.writeFileSync(path.join(TURN_DIR, `${id}.err`), "");
  const rt = makeTurnRuntime(turn, reply);
  turn.rt = rt;
  const fail = async (code, text) => { await rt.fail(code, text); return { ok: false, turn: id, error: text, code }; };

  if (!which(a.bin)) return fail("not-installed", `${a.name} is not installed`);

  // Snapshot before the agent touches anything (best effort).
  turn.tm = { t0: Date.now() };   // stage times, logged when the turn ends (issue #247)
  // The snapshot (0.5 s of sudo and btrfs) runs while the agent starts: an agent needs over a second before its first
  // tool call, and rt.finish waits for it before taking the "after" snapshot.
  turn.snapP = snap.pre(id, prompt).then((ok) => { turn.snapped = ok; turn.tm.snap = Date.now(); if (!turn.rt?.done && turn.proc) writeCurrent(turn); return ok; });
  if (turn.stopRequested) { await rt.finish(130); return { ok: true, turn: id }; }

  let built;
  try { built = await agents.buildRun(thread, prompt); } catch (e) { return fail("exit", e.message); }
  turn.tm.built = Date.now();
  if (built.session) { thread.native.session = built.session; threads.save(); }
  rt.argv = built.argv;
  writeCurrent(turn);
  ai.record({ feature: "agents", service: a.name + (turn.model ? ", " + turn.model : ""),
    what: `Your message: "${ai.preview(prompt)}". The agent can also read files in ~/phone and use the phone tools.`,
    why: turn.announced ? "A task you asked the voice assistant for" : "You sent it in Chat" });
  spawnAgent(turn, rt, built.argv);
  return { ok: true, turn: id };
}

// Pick up a turn that was running when the server stopped.
async function resumeTurn() {
  const saved = readJSON(CURRENT_FILE, null);
  if (!saved?.id) return;
  const { id, agent } = saved;
  const attempt = saved.attempt || 1;
  let rtRef = null;
  const active = async () => (await run("systemctl", ["--user", "is-active", unitOf(id, rtRef?.attempt || attempt)], { timeout: 3000 })).out.trim() === "active";
  const thread = threads.get(saved.thread);
  if (!thread || !agents.AGENTS[agent]) {
    // The thread is gone (or an old file without one): do not keep an orphan running.
    if (await active()) await run("systemctl", ["--user", "stop", unitOf(id, attempt)], { timeout: 10000 });
    fs.rmSync(CURRENT_FILE, { force: true });
    return;
  }
  const turn = { id, thread: thread.id, agent, model: thread.model || null, prompt: saved.prompt, startedAt: saved.startedAt,
    endedAt: null, running: true, ok: null, steps: [], text: "", snapshot: null, snapped: saved.snapped, attempt };
  let reply = threads.messages(thread.id).find((m) => m.turn === id && m.role === "assistant");
  if (!reply) reply = threads.addMessage(thread.id, { role: "assistant", turn: id, ts: turn.startedAt });
  Object.assign(reply, { text: "", steps: [], error: null, ok: null, endedAt: null });
  current = turn;
  thread.running = true;
  const rt = makeTurnRuntime(turn, reply, { replay: true });
  rt.argv = saved.argv || null;
  turn.rt = rt; rtRef = rt;
  rt.catchUp();
  publishThread(thread);
  if (!(await active())) { await rt.finish(null); return; }
  console.log(`resumed turn ${id} (${agent})`);
  const poll = setInterval(async () => {
    if (rt.done) return clearInterval(poll);
    if (rt.waiting) return;
    if (!(await active())) { clearInterval(poll); await rt.finish(null); }
  }, 1000);
}

// Stop the running turn (of `threadId`, when given) and clear that thread's queue.
function stopTurn(threadId) {
  const t = current;
  if (!t?.running || (threadId && t.thread !== threadId)) { if (threadId) dropQueue(threadId); return; }
  dropQueue(t.thread);
  t.stopRequested = true;
  const rt = t.rt;
  if (rt?.waiting) { clearTimeout(rt.waiting); rt.waiting = null; rt.finish(130); return; }
  run("systemctl", ["--user", "stop", unitOf(t.id, rt?.attempt || 1)], { timeout: 10000 });
  // the warm server would keep generating: abort this turn's own session, not every busy one (board #140 item 4)
  if (agents.runnerOf(t.agent) === "opencode") agents.abortOpencode(threads.get(t.thread)?.native?.session || null).catch(() => {});
}

// activate = false keeps the composer on its current chat (voice assistant turns).
function newThread(agent, model, effort, activate = true) {
  const t = threads.create({ agent, model, effort }, (id) => id === settings.thread);
  if (activate) { settings.thread = t.id; saveSettings(); }
  publishThread(t);
  if (activate) broadcast({ type: "active", id: t.id });
  return t;
}

// Validate {model, effort} from a request for this agent: {model?, effort?, error?}.
// Only keys present in the request are returned, so absent ones keep their value.
function modelFields(agent, b) {
  const cap = agents.CAPS[agent] || {};
  const r = {};
  if ("model" in b) {
    if (!cap.models) return { error: "this agent has no model choice" };
    const m = agents.cleanModel(b.model);
    if (m === undefined) return { error: "bad model id" };
    r.model = m;
  }
  if ("effort" in b) {
    if (b.effort == null || b.effort === "") r.effort = null;
    else if (!cap.efforts || !threads.validName(b.effort)) return { error: "bad effort" };
    else r.effort = b.effort;
  }
  return r;
}

// ---- status ---------------------------------------------------------------

// Weather at My Location (weather.mjs: the phone's position, never the GPS by itself), wttr.in by IP as the
// fallback; refreshed every 30 minutes; null offline.
let weather = null;
async function refreshWeather() {
  let failed = false;
  try { const w = await weatherApp.nowTemp(); if (w) { weather = w; return; } } catch { failed = true; /* fall back to wttr.in */ }
  // Location off: no guess from the IP address (wttr.in places the phone by it), and no My Location left showing (#132)
  if (!location.enabled()) { if (!failed) weather = null; return; }
  try {
    const r = await fetch("https://wttr.in/?format=j1", { signal: AbortSignal.timeout(10000) });
    const c = (await r.json()).current_condition?.[0];
    if (c) weather = { temp: Number(c.temp_F), unit: "F", text: c.weatherDesc?.[0]?.value || "" };
  } catch { /* offline: keep the last value */ }
}
refreshWeather();
setInterval(refreshWeather, 30 * 60 * 1000);
// Time zone Auto (timezone.mjs): the zone follows where the phone is, with Location on; a look a minute after the
// start and hourly (it uses the last fix or Wi-Fi position it already has, never starts the GPS or asks the network).
setTimeout(() => timezone.checkAuto(true).catch(() => {}), 60000).unref?.();
setInterval(() => timezone.checkAuto().catch(() => {}), 3600000).unref?.();

const wifiCache = { at: 0, line: undefined };
async function status() {
  // shared and async: each battery read is an ADSP round trip (5 to 40 ms) (batterystate.mjs, #133)
  const { capacity: capN, status: batStatus } = await batteryState();
  const capS = capN == null ? null : String(capN), capacity = Number(capS);
  // nmcli costs a process spawn: reuse the answer for 30 s (2 min while the phone is locked).
  if (!wifiCache.at || Date.now() - wifiCache.at > (locked ? 120000 : 30000)) {
    wifiCache.line = (await sh("nmcli", ["-t", "-f", "ACTIVE,SSID,SIGNAL", "dev", "wifi", "list", "--rescan", "no"]))
      .split("\n").find((l) => l.startsWith("yes:"));
    wifiCache.at = Date.now();
  }
  const [, ssid, signal] = wifiCache.line ? wifiCache.line.split(":") : [];
  return {
    time: new Date().toISOString(),
    battery: capS != null && Number.isFinite(capacity) ? { capacity, status: batStatus } : null,
    wifi: ssid ? { ssid, signal: Number(signal) } : null,
    agent: settings.agent,
    busy: !!current?.running,
    weather,
    modem: null,
    location: location.state(),   // {enabled, engine, clients, active}: show a status icon while active
    privacy: privacy.state(),     // {mic:[{app,since}], cam:[...]}: the status bar dots (shell/privacy.mjs)
    unseen,
    locked,
    started: SERVER_STARTED,   // this server's start (ms); a new value means it restarted (lock screen section)
    unlockedAt,                // the last POST /api/seen this server answered (ms), or null
    pin: { set: lockpin.pinSet(), len: pinLen, kind: pinKind },   // the passcode (kind digits|text; len: digits, the keypad's dots)
    hideContent: !!(settings.ui && settings.ui.hideContent),   // lock screen shows "Notification" only
    aod: locked && lockAod,    // the lock screen is the always-on view (the locker page starts from it)
    dark: locked && lockDark,  // the lock turned the screen off: the locker page starts dark and quiet
  };
}

// The Apps grid: manifests in apps/ plus launchable .desktop entries (shell/webapps.mjs).
// With app origins on (#135): each in-page app gets its own origin, which the home page loads it from
const apps = async () => {
  const list = await webapps.apps();
  if (!appport.enabled()) return list;
  return list.map((a) => (a.kind === "web" && appport.pageApp(a.id) ? { ...a, origin: appport.originOf(a.id), storage: appport.storageOf(a.id) } : a));
};

// Pending /api/ui-text requests, answered by the home page.
const uiDumps = new Map();
function uiDump() {
  const id = Math.random().toString(36).slice(2);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { uiDumps.delete(id); resolve({ ok: false, error: "the home screen did not answer (is phone-shell running?)" }); }, 2500);
    uiDumps.set(id, (v) => { clearTimeout(timer); uiDumps.delete(id); resolve(v); });
    broadcast({ type: "ui-dump", id });
  });
}

// ---- static files ----------------------------------------------------------

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
  ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2", ".txt": "text/plain", ".md": "text/plain" };

// no-cache with an ETag (#133 item 5), as icons.mjs: WebKit asks again on each load and gets a 304 for a file that has
// not changed, so a lock no longer downloads lock.js and its CSS again, nor an app open the app kit and its fonts. A
// saved file has a new mtime, so live reload still gets the new copy.
// A patch mod's built copy of a page file (#272, mods.patched) goes out in place of stock: same type and no-cache, an
// ETag from its content and the build.
// #135, a second layer under appport.crossSiteNav: the shell's pages may be framed by the shell's own pages only. A frame
// an app on its own origin navigates onto this port has that app among its ancestors, so it is refused here too.
const pageHeaders = (file) => (path.extname(file) === ".html" && appport.enabled() ? { "Content-Security-Policy": "frame-ancestors 'self'" } : {});
async function serveFile(req, res, base, rel) {
  const file = path.resolve(base, "." + path.posix.normalize("/" + rel));
  if (file !== base && !file.startsWith(base + path.sep)) { res.writeHead(403); return res.end(); }
  const pf = file.startsWith(ROOT + path.sep) ? await mods.patched(path.relative(ROOT, file).split(path.sep).join("/")).catch(() => null) : null;
  if (pf) {
    const headers = { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache", ETag: pf.etag, ...pageHeaders(file) };
    if (req.headers["if-none-match"] === pf.etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, { ...headers, "Content-Length": pf.body.length });
    return res.end(pf.body);
  }
  fs.stat(file, (serr, st) => {
    if (serr || !st.isFile()) { res.writeHead(404); return res.end("not found"); }
    const etag = '"' + crypto.createHash("md5").update(file + st.mtimeMs + st.size).digest("hex").slice(0, 16) + '"';
    const headers = { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-cache", ETag: etag, ...pageHeaders(file) };
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, headers); return res.end(); }
    fs.readFile(file, (err, data) => {
      if (err) { res.writeHead(404); return res.end("not found"); }
      res.writeHead(200, { ...headers, "Content-Length": data.length });
      res.end(data);
    });
  });
}

// ---- lock screen -----------------------------------------------------------
//
// While the phone is locked nothing may put an app or a view on screen behind the lock screen
// (issue #188: POST /api/navigate opened the Camera under it). The routes below answer 423
// {ok:false, code:"locked"} and do nothing; callers try again after the "unlock" event. Not
// guarded, so they keep working on the lock screen: POST /api/lock, navigate {view:"lock"} (power
// key, bin/aod), /api/alarms/* (the lock screen's Snooze and Stop), media, volume, brightness,
// the HUD, haptics, screenshots, tray close, closing windows, /api/calls/* (Answer and Decline
// on the lock screen's call card, shell/calls.mjs). An alarm that is still ringing at
// unlock opens the Clock app then (alarmd's own navigate is refused while locked).
// The state survives a server restart (flag file in the runtime dir; a reboot clears it). With a
// lock screen PIN set, POST /api/seen unlocks only with {pin} (the page sends it after its check).
const LOCK_FLAG = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-locked");
// App lock (Settings > Security > App lock): an app on settings.ui.appLock ("app:<id>" or "desktop:<id>") opens through
// /api/open only after "Confirm it's you"; once confirmed it opens freely until the next lock (Android's grace).
const appLockOpen = new Set();
const appLockKey = (app, desktop) => typeof app === "string" && app ? "app:" + app : typeof desktop === "string" && desktop ? "desktop:" + desktop : null;
const appLocked = (key) => !!key && Array.isArray(settings.ui && settings.ui.appLock) && settings.ui.appLock.includes(key);
const LOCK_GUARD = new Set(["/api/auth/confirm", "/api/security/applock", "/api/security/mark", "/api/wifi/power", "/api/bluetooth/power", "/api/navigate", "/api/open", "/api/search/open", "/api/windows/focus", "/api/switcher", "/api/tray",
  "/api/notifications/open", "/api/notifications/action", "/api/notifications/settings", "/api/memory/reopen",
  "/api/share/sheet", "/api/camera/open", "/api/photos/open", "/api/camera/capture", "/api/camera/record", "/api/camera/grab", "/api/login", "/api/agents/login",
  // New agent work (issue #631): the agents have root through phone-sudo, so a turn must not start on a locked
  // phone. A turn that was running when the phone locked goes on, and so do messages queued before the lock.
  "/api/chat", "/api/steer", "/api/assistant/task", "/api/assistant/open",
  // Calls (shell/calls.mjs): answering, ending and the sound work on the lock screen; placing a call and the call
  // history, favourites and contacts do not.
  "/api/calls/dial", "/api/calls/show", "/api/calls/history/delete", "/api/calls/favorites",
  // Mobile network settings (shell/cellular.mjs): SIM PIN, data, roaming, APN, network type, radio: unlocked only.
  "/api/cellular/radio", "/api/cellular/data", "/api/cellular/roaming", "/api/cellular/apn", "/api/cellular/mode", "/api/cellular/pin",
  "/api/cellular/metered", "/api/cellular/iptype", "/api/cellular/calls",     // not /api/cellular/fake: the lock screen's call card is tested with it
  "/api/contacts/save", "/api/contacts/delete", "/api/contacts/favorite", "/api/contacts/photo", "/api/contacts/import",
  // The first-boot password of a release image (setup.mjs): only on an unlocked phone. The time zone and the
  // factory reset (#24) too.
  "/api/setup/password", "/api/time", "/api/system/reset", "/api/agents/root",
  // SSH on a release image (#44, ssh.mjs): the switch and the keys, unlocked only.
  "/api/ssh", "/api/ssh/keys", "/api/ssh/keys/remove",
  // Send text to the phone (#69, pair.mjs): opening a pairing link and taking its text wait for the unlock.
  "/api/pair/open", "/api/pair/accept",
  // Security settings (passcode threat model T13, 2026-11-04): they need the passcode anyway, but on a locked phone
  // nothing should reach them at all, the lock page included. Unlock first.
  "/api/security/pin", "/api/security/settings", "/api/security/verify",
  "/api/fingerprints/enroll", "/api/fingerprints/rename", "/api/fingerprints/delete", "/api/fingerprints/test",
  // Bug audit 2026-11-18: a retry starts an agent turn like /api/chat; the Files routes that open apps or change and
  // delete files, removing an app, adding a web app, changing the browser and installing updates wait for the unlock.
  "/api/retry", "/api/files/open", "/api/files/openwith", "/api/files/show", "/api/files/trash", "/api/files/purge",
  "/api/files/rename", "/api/files/move", "/api/apps/remove", "/api/webapps/add", "/api/browser", "/api/updates/install"]);
const LOCKED = { ok: false, code: "locked", error: "The phone is locked: apps and views open only after the owner " +
  "unlocks it. Wait for the unlock event on /api/events (or GET /api/status until locked is false), then try again." };
// The lock is a real Wayland session lock (ext-session-lock-v1) held by phone-locker (shell/phone-locker.py,
// user unit phone-locker, page ui/lock.html): while it runs, Hyprland shows nothing else and gives no input to any
// other surface. The flag file below is the lock's state: the server sets it, starts the locker, and the locker
// releases the session lock when the flag is gone (a crashed locker leaves the session locked, the unit restarts it).
// With a PIN set the phone comes up locked after every boot (the first unlock of a boot leaves UNLOCKED_BOOT) and
// every server restart; without one the flag file decides (a restart keeps the state, a boot starts unlocked).
const UNLOCKED_BOOT = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-unlocked-boot");
const LOCKER_READY = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-locker-ready");   // a locker holds the session lock
let pinLen = 0, pinKind = "", lockAod = false;
// lockGen counts lock state changes: setLocked's watchdogs belong to one lock and do nothing after an unlock (bug audit
// 2026-11-18: a lock, unlock and lock within 7 s let the first lock's timers start the fallback early). A lock call
// while already locked keeps the same lock, so its timers and the earlier ones all stay armed, as before.
// (Declared up here: setLocked runs at start-up, above its definition.)
let lockGen = 0;
// lockDark: the last lock turned the screen off (POST /api/lock without aod: bin/power-key's press and timeout). A locker
// started by that lock loads after its event went out; /api/status "dark" lets its page start dark and quiet (no sensor,
// no polling) instead of drawing for seconds as the panel goes off (2026-11-08). Cleared by the lock view's wake and unlock.
let lockDark = false;
const systemctlUser = (...a) => run("systemctl", ["--user", ...a], { timeout: 8000 }).catch(() => {});
const lockerActive = async () => (await run("systemctl", ["--user", "is-active", "phone-locker.service"], { timeout: 3000 })).out.trim() === "active";
// The standby locker (#172): while unlocked, phone-locker waits with Python, GTK and the network session ready (about
// 28 MB private) and takes the session lock the moment the flag appears, so a lock skips 300 to 500 ms of start-up.
// Each lock still ends with that process leaving; this puts the next one up a few seconds after an unlock, a confirm
// sheet or a server start. A locker still holding the session lock by then (a hung page) is restarted: on SIGTERM
// it lets the lock go once the server says unlocked, and the restart comes up as the standby.
let standbyT = null;
function lockerStandby(ms = 4000) {
  clearTimeout(standbyT);
  standbyT = setTimeout(() => {
    if (locked || fs.existsSync(LOCK_FLAG)) return;
    systemctlUser(fs.existsSync(LOCKER_READY) ? "restart" : "start", "--no-block", "phone-locker.service");
  }, ms);
  standbyT.unref?.();
}
lockpin.status().then((r) => {
  if (!r.ok) return;
  pinLen = r.len || 0; pinKind = r.kind || "";
  // The pin-set flag can be missing (a rolled back root before phone-pin's sync ran): phone-pin's word decides
  // (docs/SECURITY.md R5). A passcode set and no unlock in this boot yet: locked.
  if (r.pinSet && !locked && !fs.existsSync(UNLOCKED_BOOT)) {
    console.log("lock: start locked (phone-pin says a passcode is set, the flag was missing)");
    setLocked(true); notifications.observe({ type: "lock" });
  }
}).catch(() => {});
locked = fs.existsSync(LOCK_FLAG) || (lockpin.pinSet() && !fs.existsSync(UNLOCKED_BOOT));
if (locked) {
  setLocked(true); notifications.observe({ type: "lock" });
  // setLocked(true) skips the stale-file cleanup here (locked was already true). After a server restart the locker
  // normally still holds the lock and its ready file is good; with no locker running the file is stale (a crashed
  // locker), and left there it would keep the 6, 7 and 15 s watchdogs from ever starting one (bug audit 2026-11-18).
  lockerActive().then((up) => { if (!up && locked) { try { fs.rmSync(LOCKER_READY, { force: true }); } catch { /* none */ } } }).catch(() => {});
}
console.log(`lock: start ${locked ? "locked" : "unlocked"} (flag ${fs.existsSync(LOCK_FLAG) ? "present" : "absent"}, pin ${lockpin.pinSet() ? "set" : "none"})`);
// Wire fprint's lock deps at startup so its phone-screen wake pre-warm works even after a server restart while locked.
fprint.setDeps({ broadcast, isLocked: () => locked, doUnlock });
pair.init({ broadcast });   // #69: "pair" events carry a masked preview, never the text or the code
// "Confirm it's you" (shell/confirmsheet.mjs, shell/authconfirm.mjs, docs/SECURITY.md C1 to C9): the sheet runs on the
// locker's session lock surface; never while locked (the flag or our state).
confirmsheet.init({
  isLocked: () => locked || fs.existsSync(LOCK_FLAG), lockpin, fprint, broadcast, haptic: (pt) => haptics.haptic(pt),
  startLocker: () => systemctlUser("start", "--no-block", "phone-locker.service"), lockerActive, lockerStandby,
  identify: (req) => confirmsheet.identifyFromProc(req),
  fromLocker: (req) => fromLocker(req),      // only the locker's sheet may tap Allow on a tap request (a mod's OK, #269)
  onPasscode: (pin) => passwords.onPasscode(pin).catch(() => {}),     // #996: a passcode confirm opens a closed vault
  trust: agentTrust,
});
// Agent trust (shell/agenttrust.mjs, board #86, docs/SECURITY.md decision 8): an agent's step may skip the sheet only
// while a run the owner started is going: a chat turn, an Ask task or a voice session (the same runs agentuse serves).
agentTrust.init({
  settings: () => settings,
  agentWorking: () => !!current?.running || assistant.sessionSince() > 0 || ask.since() > 0,
});
// Phone use for agents (shell/agentuse.mjs): what it needs from here. The pill's Stop also stops the agent's turn and
// the voice assistant, so the owner's Stop ends the whole thing, not just the finger.
agentUse.init({
  uiDump, isLocked: () => locked, barCommand: webapps.barCommand,
  navigate: async ({ view }) => { await sh(HYPR, ["home"]); broadcast({ type: "navigate", view }); },
  onStop: () => { stopTurn(); assistant.handle("/api/assistant/stop", "POST", {}).catch(() => {}); ask.stopAll(); },
  // Runs only inside a session the owner started: a running chat turn or an assistant session.
  ownerSince: () => Math.max(current?.running ? Date.parse(current.startedAt) || 0 : 0, assistant.sessionSince(), ask.since()),
  // whose run an action is: the voice session's, or the running chat turn's (board #140 item 2)
  ownerOf: (kind) => kind === "voice" ? (assistant.sessionKey() || ask.ownerKey() || null) : (current?.running ? `turn:${current.id}` : null),
  authConfirm: (q) => authConfirm.confirm(q), authActive: () => authConfirm.active(),
  // the agent's own unanswered sheet ends with its run (only one it opened: by "agent")
  authCancel: () => { const c = authConfirm.current(); if (c && c.by === "agent") authConfirm.finish(c.id, { confirmed: false, reason: "cancel" }); },
});
// The run registry (shell/runs.mjs): who is alive, for its watchdog; the pill's live words and buttons come from agentuse.
runs.init({
  turnAlive: (id) => !!(current?.running && current.id === id), stopTurn: (thread) => stopTurn(thread || undefined),
  askAlive: (key) => ask.turnAlive(key), askWatching: () => ask.sheetOpen(),
  voiceAlive: (key) => assistant.sessionKey() === key, lastRead: () => agentUse.lastRead(),
});
assistant.setTaskNoticeSuppressor((taskId) => ask.watchingTask(taskId));
agentUse.onStatus((text) => runs.status(text));
agentUse.onPillAction((ev) => runs.pillAction(ev));
agentUse.onRunEnd((e) => runs.useEnded(e));
// The home page keeps its own copy of the lock across a server restart (issue #508, 2026-10-21): a page that
// shows the lock screen and finds a restarted server (a new `started` in GET /api/status) unlocked with no
// POST /api/seen since it started (`unlockedAt` null) locks it again with POST /api/lock {"restore":true}, so a
// lost flag file or a crash cannot leave the phone open behind a lock screen. Every lock and unlock is logged
// with its caller (the 2026-10-19 report turned out to be another tool's POST /api/seen 18 s before the restart).
const SERVER_STARTED = Date.now();
let unlockedAt = null;
const caller = (req) => String(req.headers["user-agent"] || "no user agent").slice(0, 60);
function setLocked(on) {
  if (on && !locked) { try { fs.rmSync(LOCKER_READY, { force: true }); } catch { /* none */ } }   // stale from a crash
  if (on !== locked) lockGen++;
  locked = on;
  const gen = lockGen, still = () => locked && gen === lockGen;
  if (on) { confirmsheet.onLock(); appLockOpen.clear(); agentTrust.onLock(); pair.close("locked"); }   // #86: a lock ends the agent trust window   // #69: no pairing link on a locked phone
  lockcam.end(on ? "lock" : "unlock");          // #1007: the locked camera ends at every lock and unlock   // a lock ends a running confirm (a no) and app lock's grace
  try { if (on) fs.writeFileSync(LOCK_FLAG, ""); else fs.rmSync(LOCK_FLAG, { force: true }); }
  catch (e) { console.error(`lock flag: ${e.message}`); }
  if (on) {
    systemctlUser("start", "--no-block", "phone-locker.service");
    // A lock right after an unlock found the old locker still exiting (the start was a no-op, then it left): look
    // again and start a new one (docs/SECURITY.md R3).
    for (const ms of [2500, 6000]) setTimeout(async () => { if (still() && !(await lockerActive()) && still()) { console.log("lock: no locker running while locked: starting it"); systemctlUser("start", "--no-block", "phone-locker.service"); } }, ms).unref?.();
    // A standby that is up but did not take the lock (#172: it missed the flag, or hangs): a fresh start does.
    setTimeout(() => { if (still() && !fs.existsSync(LOCKER_READY) && !fs.existsSync(path.join(path.dirname(LOCKER_READY), "phone-locker-retry"))) { console.log("lock: no session lock 6 s after locking: restarting the locker"); systemctlUser("restart", "--no-block", "phone-locker.service"); } }, 6000).unref?.();
    // Still no session lock after 7 and 15 s (phone-locker crashes at start: a bad edit in ~/phone, a broken WebKit):
    // the root-owned plain fallback takes it (/usr/local/lib/phone-lock/locker-fallback.py, issue #935).
    for (const ms of [7000, 15000]) setTimeout(() => {
      if (still() && !fs.existsSync(LOCKER_READY)) { console.log("lock: no session lock 7 s after locking: starting the fallback locker"); systemctlUser("start", "--no-block", "phone-locker-fallback.service"); }
    }, ms).unref?.();
  }
  else {
    lockAod = false;
    lockDark = false;
    try { fs.writeFileSync(UNLOCKED_BOOT, ""); } catch { /* no runtime dir */ }
    // The locker sees the flag go and lets the session lock go by itself. If it still holds it 4 s later (a hung
    // page), a restart does the same (it releases the lock on SIGTERM) and comes up as the next standby (#172).
    lockerStandby(4000);
  }
}
function doUnlock(who) {
  const was = locked;
  if (was) console.log(`lock: unlocked by ${who}`);
  unlockedAt = Date.now();
  unseen = 0; setLocked(false); broadcast({ type: "unlock" });
  // Unlocked while an alarm rings: show the Clock app's Stop and Snooze (alarmd asked while locked).
  if (was && alarmRinging) broadcast({ type: "navigate", view: "app", app: "clock" });
}
async function lockRefuses(req, p) {
  if (!locked) return false;
  // The camera on the lock screen (#1007): only with the lock page's session, only its own shots (shell/lockcam.mjs).
  // The session id is in the query string (never the body: camera.mjs reads the body itself, review #68).
  if (p.startsWith("/api/camera/")) {
    const u = new URL(req.url, "http://localhost");
    const d = lockcam.decide({ p, locked, lsid: u.searchParams.get("lsid"), name: u.searchParams.get("name"), pending: camera.pendingNames() });
    if (d) return !d.allow;
  }
  if (req.method !== "POST" || !LOCK_GUARD.has(p)) return false;
  if (p === "/api/navigate" && (await body(req)).view === "lock") return false;
  if (p === "/api/tray") return (await body(req)).which !== "close";
  // During a phone-use run (the agent's open_app, a navigate) the step waits up to 50 s for the unlock and then goes
  // on, as the run's other steps do (agentuse.mjs held(), owner 2026-11-18: a lock mid-run pauses it, never ends it)
  if ((p === "/api/open" || p === "/api/navigate" || p === "/api/search/open") && await agentUse.holdForUnlock()) return false;
  return true;
}
// PIN check for POST /api/seen and the Security routes: PAM through phone-pin (shell/lockpin.mjs), which also
// does the growing delays. Returns null when the PIN is fine (or none is set), else [http status, answer].
// The pin-set flag is not trusted on its own (passcode threat model, 2026-11-04): with no flag phone-pin is still
// asked, and only its "no passcode" (or a phone-pin that is down while the flag is absent) lets a request through.
async function pinRefused(given) {
  const flag = lockpin.pinSet();
  const typed = typeof given === "string" && given.length > 0;
  // No passcode in the request: ask for the state only, so an empty try (a swipe) never counts as a wrong one.
  const r = typed ? await lockpin.verify(given) : await lockpin.status();
  if (!flag && r.code === "down") return null;            // no flag, no helper: no passcode (the pre-passcode case)
  if (r.ok && r.pinSet === false) return null;            // status: none set (a stale flag too)
  if (r.ok && typed) { pinLen = r.len || 0; pinKind = r.kind || pinKind; return null; }
  if (r.code === "nopin") return null;     // the flag file is stale: no passcode is set
  if (r.ok) return [403, { ok: false, code: "pin", retryMs: r.retryMs || 0, fails: r.fails || 0, error: "passcode required" }];
  return [lockpin.httpFor(r), { ok: false, code: r.code, retryMs: r.retryMs || 0, fails: r.fails || 0,
    error: r.code === "wait" ? "too many wrong passcodes, try again later" : r.code === "down" ? r.error : "wrong passcode" }];
}

// ---- routes ----------------------------------------------------------------

// Pages from other origins (any site open in a browser on the phone) may send simple POSTs to
// 127.0.0.1:7777 without a preflight. Our own pages are same-origin and CLI clients (curl, the
// agents) send no Origin header, so refuse any state-changing request from a foreign origin.
const OWN_ORIGINS = new Set(["http://127.0.0.1:7777", "http://localhost:7777"]);
// One exception: the phone browser's own extension (config/chromium-webapp, fixed id from its key) reports Google
// Voice's call state to POST /api/calls/provider/voice (docs/CALLS.md). A web page cannot send that Origin.
const EXT_ORIGIN = "chrome-extension://oagpnekhgaaicffknadfoiebfffcegak";
// Since 2026-11-03 also the browser's geolocation for sites (POST /api/location/web, docs/GPS.md "Permissions"): the
// worker names the site, and the owner is asked before any site gets a position.
// Since 2026-11-04 also the page snapshot the phone-use agent asked for (POST /api/agent-use/browser, shell/agentuse.mjs):
// it is taken only by the id of a pending request.
const EXT_PATHS = new Set(["/api/calls/provider/voice", "/api/location/web", "/api/agent-use/browser", "/api/web-notify/ask", "/api/badges",
  // Passwords (#996): the browser's fill, save offers and passkeys; the origin is the sender's, set by the extension's worker
  "/api/passwords/suggest", "/api/passwords/fill", "/api/passwords/offer", "/api/passwords/passkey/create", "/api/passwords/passkey/get"]);
// The Origin header alone proves nothing: any local program can send it (a Flatpak with network shares this network
// namespace; sandbox audit 2026-11-04, tmp/security/sandbox-audit/report.html). The extension's routes also need the
// connection to come from the phone's own Chromium (shell/peer.mjs: the client socket's process runs the host's
// browser binary, by inode, outside any Flatpak scope). Anything else needs the token like every other route.
const fromExtension = (req, p) => req.headers.origin === EXT_ORIGIN && EXT_PATHS.has(p) && fromBrowser(req);
const foreign = (req) => req.method !== "GET" && req.method !== "HEAD" && req.headers.origin && !OWN_ORIGINS.has(req.headers.origin)
  && !fromExtension(req, req.url.split("?")[0]);
// DNS rebinding: a site whose name resolves to 127.0.0.1 is same-origin with itself and could read
// GET routes (the share link with its token, settings). Serve our own host names only, any port
// (SSH tunnels from the Mac use other ports). No Host header (old CLI clients) is let through.
const OWN_HOST = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const foreignHost = (req) => req.headers.host !== undefined && !OWN_HOST.test(req.headers.host);
// Per-boot token (util.mjs ensureApiToken, docs/API.md "Token"): any local process can reach 127.0.0.1:7777, including
// sandboxed apps (Flatpak shares the host network) that cannot read $XDG_RUNTIME_DIR. Callers send X-Phone-Token, the
// shell's own WebViews the phone_token cookie. PHONE_API_AUTH: "enforce" (the default since 2026-11-03, task #4: 401 for
// /api/* and /thumbs/* without it; pages, theme and app files stay open, they hold no data), "log" (2026-10-31 to
// 2026-11-03: everything works, each caller without the token is journaled once an hour as "auth: no token"; the only
// ones left were test scripts run over ssh) or "off".
const API_TOKEN = ensureApiToken();
ENV.PHONE_API_TOKEN = API_TOKEN;
const AUTH_MODE = ["log", "enforce", "off"].includes(process.env.PHONE_API_AUTH) ? process.env.PHONE_API_AUTH : "enforce";
const TOKEN_BUF = Buffer.from(API_TOKEN);
// Compared as bytes: a header of 64 characters with a byte over 0x7f (Node reads headers as latin1) is longer than 64
// bytes in UTF-8, and timingSafeEqual threw on the length outside the handler's try, so the request was never answered
// (#132). The token is hex, so anything else is simply wrong.
const sameToken = (t) => {
  if (typeof t !== "string" || t.length !== API_TOKEN.length) return false;
  const b = Buffer.from(t, "utf8");
  return b.length === TOKEN_BUF.length && crypto.timingSafeEqual(b, TOKEN_BUF);
};
function hasToken(req) {
  if (sameToken(req.headers["x-phone-token"])) return true;
  const m = /(?:^|;\s*)phone_token=([0-9a-f]{64})(?:;|$)/.exec(req.headers.cookie || "");
  return !!m && sameToken(m[1]);
}
const noTokenSeen = new Map();
function noteNoToken(req, p) {
  const key = `${req.method} ${p.split("/").slice(0, 4).join("/")} ${caller(req)}`;
  const now = Date.now();
  if (now - (noTokenSeen.get(key) || 0) < 3600e3) return;
  if (noTokenSeen.size > 500) noTokenSeen.clear();
  noTokenSeen.set(key, now);
  console.log(`auth: no token: ${key}${req.headers.origin ? ` origin ${req.headers.origin}` : ""}`);
}
// The browser extension's call report (EXT_ORIGIN above) has no way to read the token file. /thumbs/ are pictures of
// the open apps' screens (the switcher's cards): data, so they need the token too (the home page has the cookie).
const tokenFree = (req, p) => (!p.startsWith("/api/") && !p.startsWith("/thumbs/")) || fromExtension(req, p);

const server = http.createServer(async (req, res) => {
  req._res = res;     // body() answers 413 itself for a chunked body over the limit
  // A path that is not valid percent-encoding (GET /%E0) made decodeURIComponent throw here, outside the try
  // below, and the rejection took the whole server down.
  let url, p;
  try {
    url = new URL(req.url, "http://localhost");
    p = decodeURIComponent(url.pathname);
  } catch {
    return json(res, { ok: false, error: "bad URL" }, 400);
  }
  req._path = p;
  if (bodyTooBig(req)) { res.setHeader("Connection", "close"); return json(res, { ok: false, error: "request body too large" }, 413); }
  if (foreignHost(req)) return json(res, { ok: false, error: "unknown host" }, 421);
  if (foreign(req)) return json(res, { ok: false, error: "cross-origin request refused" }, 403);
  // #135: an app frame navigating itself (or a popup) onto this port would run in the shell's origin (appport.crossSiteNav)
  if (appport.enabled() && appport.crossSiteNav(req)) return json(res, { ok: false, error: "the shell's pages do not open from another site" }, 403);
  if (AUTH_MODE !== "off" && !tokenFree(req, p) && !hasToken(req)) {
    noteNoToken(req, p);
    if (AUTH_MODE === "enforce") return json(res, { ok: false, code: "token", error: "API token required (X-Phone-Token)" }, 401);
  }
  try {
    if (await lockRefuses(req, p)) return json(res, LOCKED, 423);
    // AI features (shell/ai.mjs): phone use switched off refuses the agent's screen and finger; phone data an agent's
    // tools read goes in the data ledger.
    if (ai.refusesPhoneUse(req, p)) return json(res, { ok: false, code: "ai-off", error: ai.offText("phoneUse") }, 403);
    ai.noteRequest(req, p, url);
    if (p === "/api/status") return json(res, await status());
    // the lock state alone, from memory (#145): phone-locker asks it on every unlock from its GTK thread, and
    // /api/status reads the battery through the ADSP and often runs nmcli first
    if (p === "/api/lock/state" && req.method === "GET") return json(res, { ok: true, locked });
    if (p.startsWith("/api/auth/")) {
      const r = await confirmsheet.route(p, req.method, req.method === "POST" ? await body(req) : {}, req);
      if (r) return json(res, r[1], r[0]);
    }
    if (p === "/api/apps") return json(res, await apps());
    // Check a web app (#59): bin/app-check --render --json on its folder: the static checks plus one headless look
    // (shell/apprender.mjs) with the screenshot's path, page errors and visible text. Works while locked (it never
    // touches the screen). {id, image:true} also returns the PNG as base64 (the app_check phone tool shows it).
    if (p === "/api/apps/check" && req.method === "POST") {
      const b = await body(req);
      const loc = resolveAppDir(b.id, path.join(ROOT, "apps"));
      if (!loc) return json(res, { ok: false, error: `no web app with the id "${b.id}" (a folder with a manifest.json under ~/phone/apps or ~/.local/share/phone/apps)` }, 404);
      const r = await run(process.execPath, [path.join(ROOT, "bin/app-check"), loc.dir, "--render", "--json"], { timeout: 60000 });
      let out;
      try { out = JSON.parse(r.out); } catch { return json(res, { ok: false, error: "app-check failed: " + (r.err || r.out).slice(-400) }, 500); }
      const shot = out.renders?.[0];
      if (b.image === true && shot?.screenshot) { try { out.image = fs.readFileSync(shot.screenshot).toString("base64"); } catch { /* gone */ } }
      return json(res, { id: loc.id, ...out });
    }
    // Remove an app (Apps grid long press > Remove): a folder under apps/ (web apps also lose their
    // browser profile and .desktop file) or a user-installed .desktop entry ("desktop:<id>").
    // ~/phone is a git repo, so `git checkout -- apps/<id>` brings a folder back.
    if (p === "/api/apps/remove" && req.method === "POST") {
      const id = (await body(req)).id;
      // A Flatpak: uninstall it (user installation; the exported launcher would come back otherwise).
      const fp = typeof id === "string" && id.startsWith("desktop:") && (await webapps.apps()).find((a) => a.id === id && a.source === "flatpak");
      if (fp) {
        const ref = id.slice(8).replace(/\.desktop$/, "");
        const out = await run("flatpak", ["uninstall", "--user", "-y", "--noninteractive", ref], { timeout: 120000 });
        if (!out.ok) return json(res, { ok: false, error: "Flatpak could not uninstall " + ref }, 500);
        broadcast({ type: "reload", path: "apps/" + id });
        return json(res, { ok: true });
      }
      const r = await webapps.removeApp(id);
      return json(res, r, r.ok ? 200 : r.code || 400);
    }
    // Owner's Home Screen layout (settings.appsOrder, appsPages, appsFolders, appsHidden). appKey is
    // "builtin:<target>", the manifest id, or "desktop:<id>". The page merges it with the live list.
    // pages: one array of cells per page (key or null, 4 columns; homeedit.js). A POST without pages
    // (an old page) drops the saved cells, so order alone decides again and no app is lost.
    // Every POST keeps the layout before it (appsLayoutUndo, last 10); POST {undo:true} puts the last one back.
    // dock (2026-10-21): up to 4 app keys in the row under every Apps page (settings.appsDock; kept when absent,
    // and never set until the page saves one, so the page can tell an old layout and give it a dock).
    // widgets (#79, docs/WIDGETS.md): the widgets placed on the grid, [{id, type, size, p, row, col, app?, widget?}]
    // (settings.appsWidgets, one list for 4 and 5 columns; checked against shell/ui/widgetsize.js). Until the page saves
    // one, GET sends "band": the old widget band above Apps 1 (appearance.widgets, the weather card when never set), which
    // the page turns into widgets once (homeedit.js load).
    if (p === "/api/apps/layout") {
      if (req.method === "POST") {
        const b = await body(req);
        const snap = () => ({ order: settings.appsOrder, pages: settings.appsPages, pages5: settings.appsPages5, folders: settings.appsFolders, hidden: settings.appsHidden, dock: settings.appsDock, widgets: settings.appsWidgets });
        if (b.undo === true) {
          const prev = (settings.appsLayoutUndo || []).pop();
          if (!prev) return json(res, { ok: false, error: "nothing to undo" }, 409);
          settings.appsOrder = prev.order; settings.appsPages = prev.pages; settings.appsFolders = prev.folders; settings.appsHidden = prev.hidden;
          if (Array.isArray(prev.pages5)) settings.appsPages5 = prev.pages5; else delete settings.appsPages5;
          if (Array.isArray(prev.dock)) settings.appsDock = prev.dock; else delete settings.appsDock;
          if (Array.isArray(prev.widgets)) settings.appsWidgets = prev.widgets; else delete settings.appsWidgets;
          saveSettings();
          broadcast({ type: "reload", path: "apps/layout" });
          return json(res, { ok: true });
        }
        if (!Array.isArray(b.order) || b.order.length > 2000 || !b.order.every((k) => typeof k === "string" && k.length < 200))
          return json(res, { ok: false, error: "order must be an array of strings" }, 400);
        const okCell = (k) => k === null || (typeof k === "string" && k.length < 200);
        if (b.pages !== undefined && (!Array.isArray(b.pages) || b.pages.length > 100 || !b.pages.every((pg) => Array.isArray(pg) && pg.length <= 200 && pg.every(okCell))))
          return json(res, { ok: false, error: "pages must be arrays of keys or null" }, 400);
        if (b.dock !== undefined && (!Array.isArray(b.dock) || b.dock.length > 4 || !b.dock.every((k) => typeof k === "string" && k.length < 200)))
          return json(res, { ok: false, error: "dock must be up to 4 app keys" }, 400);
        const widgets = b.widgets === undefined ? undefined : cleanWidgets(b.widgets);
        if (b.widgets !== undefined && !widgets)
          return json(res, { ok: false, error: "widgets must be up to 24 of {id, type: weather|clock|battery|app, size: small|medium|large, p, row, col} (app: app and widget ids), docs/WIDGETS.md" }, 400);
        // missing (issue #530, 2026-10-21): {appKey: ms} for saved apps that GET /api/apps did not list at the
        // page's last save, with the time they were first missed; the page keeps their place for a week (homeedit.js).
        const m = b.missing;
        if (m !== undefined && (!m || typeof m !== "object" || Array.isArray(m) || Object.keys(m).length > 500 ||
          !Object.entries(m).every(([k, v]) => k.length < 200 && Number.isFinite(v))))
          return json(res, { ok: false, error: "missing must map app keys to times" }, 400);
        if (m !== undefined) settings.appsMissing = m;
        const before = snap();
        settings.appsOrder = [...new Set(b.order)];
        // 5 columns (appearance.gridCols, opt-in, 2026-11-01): their cells are kept apart in appsPages5, so the
        // 4-column layout is never reflowed by trying 5 and comes back as it was.
        const pk = b.cols === 5 ? "appsPages5" : "appsPages";
        if (Array.isArray(b.pages)) settings[pk] = b.pages; else delete settings[pk];
        if (Array.isArray(b.dock)) settings.appsDock = [...new Set(b.dock)];
        if (widgets) settings.appsWidgets = widgets;
        // Folders (optional, keep the old ones when absent): {id:{name, apps:[appKey]}}; order holds "folder:<id>".
        if (b.folders !== undefined) {
          const f = b.folders;
          const okFolder = (v) => v && typeof v.name === "string" && v.name.length <= 60 && Array.isArray(v.apps) && v.apps.length <= 500 && v.apps.every((k) => typeof k === "string" && k.length < 200);
          if (!f || typeof f !== "object" || Array.isArray(f) || Object.keys(f).length > 200 || !Object.entries(f).every(([id, v]) => /^[A-Za-z0-9_-]{1,40}$/.test(id) && okFolder(v)))
            return json(res, { ok: false, error: "folders must map an id to {name, apps}" }, 400);
          settings.appsFolders = Object.fromEntries(Object.entries(f).map(([id, v]) => [id, { name: v.name, apps: v.apps }]));
        }
        // Apps removed from the Home Screen but still installed (search and "Hidden apps" in edit mode find them).
        if (b.hidden !== undefined) {
          if (!Array.isArray(b.hidden) || b.hidden.length > 2000 || !b.hidden.every((k) => typeof k === "string" && k.length < 200))
            return json(res, { ok: false, error: "hidden must be an array of strings" }, 400);
          settings.appsHidden = [...new Set(b.hidden)];
        }
        const changed = JSON.stringify(before) !== JSON.stringify(snap());
        if (changed) settings.appsLayoutUndo = [...(settings.appsLayoutUndo || []), before].slice(-10);
        saveSettings();
        // A change from anyone but the home page itself (an agent, a script): the page reads the layout again.
        if (changed && b.from !== "home") broadcast({ type: "reload", path: "apps/layout" });
        return json(res, { ok: true });
      }
      // GET ?cols=5: the 5-column cells (none yet: the page flows order into 5 columns once, then saves them).
      const c5 = url.searchParams.get("cols") === "5", pg = c5 ? settings.appsPages5 : settings.appsPages;
      return json(res, { order: Array.isArray(settings.appsOrder) ? settings.appsOrder : [], ...(Array.isArray(pg) ? { pages: pg, cols: c5 ? 5 : 4 } : {}), folders: settings.appsFolders && typeof settings.appsFolders === "object" ? settings.appsFolders : {},
        hidden: Array.isArray(settings.appsHidden) ? settings.appsHidden : [], ...(Array.isArray(settings.appsDock) ? { dock: settings.appsDock } : {}),
        ...(settings.appsMissing && typeof settings.appsMissing === "object" ? { missing: settings.appsMissing } : {}),
        ...(Array.isArray(settings.appsWidgets) ? { widgets: settings.appsWidgets }
          : { band: settings.appearance && Array.isArray(settings.appearance.widgets) ? settings.appearance.widgets : [{ type: "weather", size: "wide" }] }) });
    }
    if (p === "/api/appicon") { url._ifNoneMatch = req.headers["if-none-match"]; return icons.icon(res, url); }
    if (p === "/api/browser" || p.startsWith("/api/webapps/")) {
      const r = await webapps.handle(p, req.method, req.method === "POST" ? await body(req) : {});
      if (r !== undefined) return json(res, r);
    }
    // The old home page preference route: the PIN moved to PAM (phone-pin). Reads say "none"; a PIN cannot be set here.
    if (p === "/api/ui-settings") {
      if (req.method === "POST") return json(res, { ok: false, error: "the PIN moved: use POST /api/security/pin (docs/API.md, Security)" }, 410);
      return json(res, { pin: null });
    }
    // Fingerprints (shell/fprint.mjs, docs/SECURITY.md "Fingerprint threat model"). Add and delete need the passcode: it
    // opens a grant in phone-pin that fpjvd checks as root (used up by the enrol), so a caller that skips this route
    // still cannot enrol. Rename needs it too (checked here; names are only labels). Unlock works on the lock screen and
    // still goes through phone-pin: a match unlocks only with fpjvd's single-use ticket and only while the policy allows
    // a biometric (after a boot, 72 h, 4 h or 5 misses only the passcode unlocks). Enrol, rename, delete and test answer
    // 423 while locked (LOCK_GUARD).
    // ?fresh=1 (#73): ask fpjvd again, for an Add tap after the page saw the reader as not ready (a cold start)
    if (p === "/api/fingerprints" && req.method === "GET") return json(res, await fprint.list({ fresh: url.searchParams.get("fresh") === "1" }));
    if (p.startsWith("/api/fingerprints/") && req.method === "POST") {
      const b = await body(req);
      if (p === "/api/fingerprints/unlock") {
        if (!locked) return json(res, { ok: true });
        const st = await lockpin.status();
        if (st.strong) return json(res, { ok: false, code: "strong", reason: st.strong, error: "the PIN is required" }, 403);
        const r = fprint.startUnlock({ broadcast, isLocked: () => locked, doUnlock });
        return json(res, r, r.ok ? 200 : 409);
      }
      if (p === "/api/fingerprints/spot") {
        // `finger:true` = the spot frame is on glass: after the HBM write fpjvd is told to capture (x, y: the touch in
        // panel pixels, for the TA). A touch on the lock screen after a miss or a helper timeout finds no verify
        // running: start one first (the retry in spot() covers its start-up). HBM never outlasts 1.5 s.
        if (b.on && b.finger) fprint.touchRestart();
        // #162: a lock page still armed from before a server restart (a push) asked this server for no verify, so
        // touchRestart has nothing to restart and every touch went nowhere (owner 2026-11-14 22:03, from AOD). Start one
        // here as /unlock would, behind the same policy check.
        if (b.on && b.finger && locked && !fprint.busy()) {
          const st = await lockpin.status();
          if (st.strong) broadcast({ type: "fingerprint-verify", result: "pin-required", reason: st.strong });
          else fprint.startUnlock({ broadcast, isLocked: () => locked, doUnlock });
        } else if (b.on && b.finger && !locked && !fprint.busy()) {
          confirmsheet.touchRestart();
        }
        const xy = (v) => Number.isInteger(v) ? v : undefined;
        return json(res, await fprint.spot(!!b.on, !!b.finger, xy(b.x), xy(b.y)));
      }
      if (p === "/api/fingerprints/cancel") { fprint.testStop(); return json(res, { ok: true, was: fprint.cancel() }); }
      if (p === "/api/fingerprints/test/stop") return json(res, fprint.testStop());
      if (p === "/api/fingerprints/test") {
        if (locked) return json(res, { ok: false, error: "locked" }, 423);
        const l = await fprint.list();
        if (!l.available || !l.fingers.length) return json(res, { ok: false, error: l.reason || "no fingerprints" }, 409);
        const r = fprint.test();
        return json(res, r, r.ok ? 200 : 409);
      }
      if (!lockpin.pinSet()) return json(res, { ok: false, code: "pin", error: "set a passcode first" }, 403);
      if (p === "/api/fingerprints/rename") {
        const no = await pinRefused(b.pin);
        if (no) return json(res, no[1], no[0]);
        const r = fprint.rename(String(b.finger), String(b.name || ""));
        return json(res, r, r.ok ? 200 : 400);
      }
      if (p === "/api/fingerprints/enroll") {
        if (typeof b.finger !== "string" || !/^[a-z-]+$/.test(b.finger)) return json(res, { ok: false, error: "finger" }, 400);
        if (fprint.busy()) return json(res, { ok: false, error: "the reader is busy" }, 409);
        const l = await fprint.list();
        if (!l.available) return json(res, { ok: false, error: l.reason || "no reader" }, 409);
        if (l.fingers.length >= l.max && !l.fingers.some((f) => f.finger === b.finger)) return json(res, { ok: false, error: `up to ${l.max} fingerprints` }, 409);
        const no = await fprint.grant(b.pin);
        if (no) return json(res, no[1], no[0]);
        console.log(`fingerprint: enrol ${b.finger} started by ${caller(req)}`);
        const r = fprint.enroll(b.finger);
        return json(res, r, r.ok ? 200 : 409);
      }
      if (p === "/api/fingerprints/delete") {
        // fprintd's finger names, or "all" (bug audit 2026-11-18: anything went through as String(b.finger))
        if (b.finger !== "all" && !(typeof b.finger === "string" && /^(left|right)-(thumb|(index|middle|ring|little)-finger)$/.test(b.finger)))
          return json(res, { ok: false, error: "finger: a finger name or all" }, 400);
        const no = await fprint.grant(b.pin);
        if (no) return json(res, no[1], no[0]);
        const r = await fprint.remove(String(b.finger));
        console.log(`fingerprint: delete ${String(b.finger).slice(0, 24)} by ${caller(req)}: ${r.ok ? "ok" : "refused"}`);
        return json(res, r.ok ? r : { ok: false, error: r.error === "unsupported" ? "this fprintd can only delete all fingerprints" : r.error || "could not delete" }, r.ok ? 200 : 409);
      }
    }
    // The confirm mark (passcode lane, docs/SECURITY.md C1): a word the owner picks, shown on every real "Confirm it's
    // you" sheet and the lock keypad, so an app's fake sheet gives itself away. Kept root side by phone-pin (op "mark",
    // counted like a passcode check; op "mark-get"); never in status. Read here only while locked (the keypad);
    // the sheet gets it in GET /api/auth/current while a confirm runs.
    if (p === "/api/lock/mark" && req.method === "GET") {
      if (!locked) return json(res, { ok: false, error: "only while locked" }, 423);
      const r = await lockpin.ask({ op: "mark-get" });
      return json(res, { ok: true, mark: r.ok && typeof r.mark === "string" ? r.mark : null });
    }
    if (p === "/api/security/mark" && req.method === "POST") {
      const b = await body(req);
      const r = await lockpin.ask({ op: "mark", pin: typeof b.pin === "string" ? b.pin : "", word: typeof b.word === "string" ? b.word : "" });
      return json(res, r.ok ? { ok: true } : { ok: false, code: r.code, retryMs: r.retryMs || 0, error: r.error }, r.ok ? 200 : lockpin.httpFor(r));
    }
    // App lock list. Reading it is free; a change needs a "Confirm it's you" token of the same caller for the reason
    // "Change app lock" (POST /api/auth/confirm first, from the same connection's app: Settings).
    if (p === "/api/security/applock" && req.method === "GET") return json(res, { ok: true, apps: (settings.ui && settings.ui.appLock) || [] });
    if (p === "/api/security/applock" && req.method === "POST") {
      const b = await body(req);
      const who = await confirmsheet.identifyFromProc(req);
      if (!who || !authConfirm.consume({ token: b.token, app: who.id, reason: "Change app lock" })) return json(res, { ok: false, code: "confirm", error: "confirm first" }, 403);
      const key = appLockKey(b.app, b.desktop);
      if (!key) return json(res, { ok: false, error: "app or desktop" }, 400);
      settings.ui = settings.ui || {};
      const list = new Set(Array.isArray(settings.ui.appLock) ? settings.ui.appLock : []);
      if (b.on) list.add(key); else { list.delete(key); appLockOpen.delete(key); }
      settings.ui.appLock = [...list].slice(0, 200);
      saveSettings();
      console.log(`applock: ${b.on ? "locked" : "unlocked"} ${key.slice(0, 60)} by ${who.id}`);
      return json(res, { ok: true, apps: settings.ui.appLock });
    }
    // Security: PIN, lock options, fingerprints (docs/SECURITY.md). Changing any of it needs the current PIN.
    if (p === "/api/security" && req.method === "GET") {
      const st = await lockpin.status();
      if (st.ok) { pinLen = st.len || 0; pinKind = st.kind || ""; }
      return json(res, { ok: st.ok, pin: { set: !!st.pinSet, markSet: !!st.markSet, kind: st.kind || "", len: st.len || 0, retryMs: st.retryMs || 0, fails: st.fails || 0 },
        strong: st.strong || null, policy: { pinEveryHours: 72, idleHours: 4, biometricFails: 5 },
        hideContent: !!(settings.ui && settings.ui.hideContent), locker: { active: await lockerActive() },
        error: st.ok ? undefined : st.error });
    }
    // First boot of a release image (board task #18, setup.mjs, ui/welcome.js): the owner's password is still to be chosen.
    if (p === "/api/setup" && req.method === "GET") return json(res, { ok: true, pending: setup.pending() });
    // The debug route (board task #243): draw the first-boot flow over the running phone, with no writes at all, to walk
    // it on a dev phone. Body {step: N} starts at the Nth page the flow shows (0 is the password). ui/welcome.js, "preview".
    if (p === "/api/setup/preview" && req.method === "POST") {
      const b = await body(req);
      broadcast({ type: "setup-preview", step: Number.isInteger(b.step) ? b.step : 0 });
      return json(res, { ok: true });
    }
    if (p === "/api/setup/password" && req.method === "POST") {
      if (!setup.pending()) return json(res, { ok: false, code: "done", error: "the first-boot password is already set" }, 409);
      const r = await setup.setPassword((await body(req)).password);
      if (!r.ok) return json(res, { ok: false, code: r.code, error: r.error }, setup.httpFor(r));
      console.log(`setup: first-boot password set by ${caller(req)}`);   // never the password itself
      broadcast({ type: "setup", pending: false });
      return json(res, { ok: true, pending: false });
    }
    // The agents' passwordless root (board task #242, agentsroot.mjs): off on a release image until the owner turns
    // Agents on, in the first-boot setup or in Settings > Agents. The helper checks the PIN or password.
    if (p === "/api/agents/root" && req.method === "GET") return json(res, await agentsroot.state(true));
    if (p === "/api/agents/root" && req.method === "POST") {
      const b = await body(req);
      const r = await agentsroot.set(b.enabled, { pin: b.pin, password: b.password });
      console.log(`agents: passwordless root ${b.enabled === true ? "on" : "off"} asked by ${caller(req)}: ${r.ok ? "done" : "refused (" + r.code + ")"}`);   // never the PIN or password
      if (!r.ok) return json(res, r, agentsroot.httpFor(r));
      broadcast({ type: "agents-root", enabled: r.enabled });
      return json(res, r);
    }
    // SSH on a release image (board task #44, ssh.mjs): the keys are the owner's file, written here; the switch is the
    // root helper's, which checks the PIN or password. Never logs a key, PIN or password.
    // Send text to the phone (board task #69, pair.mjs): a QR code and short URL on the Wi-Fi or USB link while the
    // sheet is open; the owner accepts on the phone. Only the shell drives it; the text is never logged.
    if (p.startsWith("/api/pair")) {
      if (req.method === "POST" && !fromShell(req)) { console.log(`pair: ${p} refused for ${caller(req)} (not the shell)`); return json(res, { ok: false, code: "shell-only", error: "Only the phone's own screens can do this." }, 403); }
      const r = await pair.route(p, req.method, req.method === "POST" ? await body(req) : {});
      if (r) return json(res, r[1], r[0]);
    }
    if (p === "/api/ssh" && req.method === "GET") return json(res, await sshctl.state());
    if ((p === "/api/ssh" || p.startsWith("/api/ssh/")) && req.method === "POST") {
      const no = sshctl.shellOnly(fromShell(req) ? "shell" : "other");
      if (no) { console.log(`ssh: ${p} refused for ${caller(req)} (not the shell)`); return json(res, no, 403); }
    }
    if (p === "/api/ssh" && req.method === "POST") {
      const b = await body(req);
      const r = await sshctl.set(b.enabled, { pin: b.pin, password: b.password });
      console.log(`ssh: ${b.enabled === true ? "on" : "off"} asked by ${caller(req)}: ${r.ok ? "done" : "refused (" + r.code + ")"}`);
      if (!r.ok) return json(res, r, sshctl.httpFor(r));
      broadcast({ type: "ssh", enabled: r.enabled });
      return json(res, r);
    }
    if (p === "/api/ssh/keys" && req.method === "POST") {
      const b = await body(req);
      let r;
      try { r = sshctl.addKey(b.key); } catch (e) { r = { ok: false, code: "system", error: "Could not save the key: " + e.message }; }
      console.log(`ssh: key ${r.ok ? (r.added ? "added " + r.fp : "already there") : "refused (" + r.code + ")"} by ${caller(req)}`);
      return json(res, r, r.ok ? 200 : r.code === "format" ? 400 : 500);
    }
    if (p === "/api/ssh/keys/remove" && req.method === "POST") {
      const b = await body(req);
      let r;
      try { r = sshctl.removeKey(b.fp); } catch (e) { r = { ok: false, code: "system", error: "Could not change the keys: " + e.message }; }
      console.log(`ssh: key ${r.ok && r.removed ? "removed " + b.fp : "not removed"} by ${caller(req)}`);
      return json(res, r, r.ok ? 200 : r.code === "format" ? 400 : 500);
    }
    // Time zone (board task #24, timezone.mjs; set by the root helper phone-setup, never sudo here).
    if (p === "/api/time" && req.method === "GET") {
      const g = url.searchParams.get("guess") === "1" ? await timezone.guess(true, url.searchParams.get("wait")) : undefined;
      return json(res, { ...timezone.current(), guess: g });
    }
    if (p === "/api/time/zones" && req.method === "GET") return json(res, { ok: true, zones: timezone.list(url.searchParams.get("q")) });
    if (p === "/api/time" && req.method === "POST") {
      const b = await body(req);
      if (typeof b.auto === "boolean") {
        const g = await timezone.setAuto(b.auto);
        return json(res, { ...timezone.current(), guess: g || undefined });
      }
      if (settings.timeZoneAuto === true) { settings.timeZoneAuto = false; saveSettings(); }   // a picked zone ends Auto
      const r = await timezone.setZone(b.zone, caller(req));
      if (!r.ok) return json(res, { ok: false, code: r.code, error: r.error }, setup.httpFor(r));
      return json(res, timezone.current());
    }
    // Factory reset (#24, ui/settings-system.js > System > Reset): GET is the dry run (what it would do, nothing changes);
    // POST arms it and restarts, with the lock screen PIN or the owner's password (checked by phone-setup).
    if (p === "/api/system/reset" && req.method === "GET") {
      const r = await setup.resetPlan();
      if (!r.ok) return json(res, { ok: false, code: r.code, error: r.error }, setup.httpFor(r));
      return json(res, r);
    }
    if (p === "/api/system/reset" && req.method === "POST") {
      const b = await body(req);
      if (b.dry === true) return json(res, await setup.resetPlan());
      console.log(`reset: factory reset asked by ${caller(req)}`);      // never the PIN or password
      const r = await setup.reset({ pin: b.pin, password: b.password });
      if (!r.ok) { console.log(`reset: refused (${r.code})`); return json(res, { ok: false, code: r.code, error: r.error, retryMs: r.retryMs }, setup.httpFor(r)); }
      broadcast({ type: "reset", armed: true });
      return json(res, { ok: true, armed: true });
    }
    // Input census for the home touch freeze (issue #805, #918; phone-shell.py InputCensus): phone-shell counts
    // what reaches the home window in GTK and in the page for 8 s, then writes the counts; this waits for them. Tap
    // and swipe the home screen meanwhile. Started by a file phone-shell watches (never a signal, docs/SHELL.md).
    if (p === "/api/debug/census" && req.method === "POST") {
      const run = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
      const result = path.join(run, "phone-shell-census.json");
      try { fs.rmSync(result, { force: true }); fs.writeFileSync(path.join(run, "phone-shell-census"), String(Date.now())); }
      catch (e) { return json(res, { ok: false, error: e.message }, 500); }
      console.log(`census: started by ${caller(req)}`);
      for (let i = 0; i < 26; i++) {
        await new Promise((r) => setTimeout(r, 500));
        try { return json(res, { ok: true, ...JSON.parse(fs.readFileSync(result, "utf8")) }); } catch { /* not yet */ }
      }
      return json(res, { ok: false, error: "phone-shell did not answer in 13 s (is it running?)" }, 504);
    }
    if (p === "/api/security/verify" && req.method === "POST") {   // check a PIN with no other effect (the page's keypad)
      const no = await pinRefused((await body(req)).pin);
      return no ? json(res, no[1], no[0]) : json(res, { ok: true });
    }
    if (p === "/api/security/pin" && req.method === "POST") {
      // {action:"set", pin, kind?} when none is set; {action:"change", old, pin, kind?}; {action:"remove", old}.
      // kind: "digits" (4 to 6) or "text" (4 to 64 printable ASCII). Refused while locked (LOCK_GUARD).
      const b = await body(req);
      if (b.action === "change" && typeof b.old === "string" && b.old && passwords.state().exists && !passwords.state().unlocked) await passwords.onPasscode(b.old).catch(() => {});   // #996, review #68
      const r = b.action === "remove" ? await lockpin.removePin(b.old)
        : b.action === "change" || b.action === "set" ? await lockpin.setPin(b.pin, b.old, b.kind) : { ok: false, code: "op", error: "action: set, change or remove" };
      if (!r.ok) return json(res, { ok: false, code: r.code, retryMs: r.retryMs || 0, error: r.error }, lockpin.httpFor(r));
      pinLen = r.len || 0; pinKind = r.kind || "";
      console.log(`security: passcode ${b.action} (${r.kind || "none"}) by ${caller(req)}`);   // never the passcode
      // No passcode, no fingerprints (as Android): the prints go with it (fingerprint lane, fprint.wipeAll).
      if (r.fingerprintsWipe && typeof fprint.wipeAll === "function") fprint.wipeAll().catch?.(() => {});
      broadcast({ type: "security", pin: { set: r.pinSet, len: r.len, kind: r.kind } });
      if (b.action !== "remove" && typeof b.pin === "string" && b.pin) passwords.onPasscodeChanged(b.pin).catch(() => {});   // #996
      return json(res, { ok: true, pin: { set: r.pinSet, len: r.len, kind: r.kind } });
    }
    if (p === "/api/security/settings" && req.method === "POST") {
      const b = await body(req);
      // Security settings need the passcode when one is set: in the request, or as a passcode-only "Confirm it's you"
      // token of the same caller for "Change security settings" (the sheet with require "passcode").
      let viaSheet = false;
      if (typeof b.token === "string" && lockpin.pinSet()) {
        const who = await confirmsheet.identifyFromProc(req);
        viaSheet = !!who && authConfirm.consumeMethod({ token: b.token, app: who.id, reason: "Change security settings" }) === "passcode";
        if (!viaSheet) return json(res, { ok: false, code: "confirm", error: "confirm with the passcode first" }, 403);
      }
      const no = viaSheet ? null : await pinRefused(b.pin);
      if (no) return json(res, no[1], no[0]);
      settings.ui = { ...(settings.ui || {}) };
      if ("hideContent" in b) settings.ui.hideContent = !!b.hideContent;
      saveSettings();
      broadcast({ type: "security", hideContent: !!settings.ui.hideContent });
      return json(res, { ok: true, hideContent: !!settings.ui.hideContent });
    }
    // Agent trust (board #86, shell/agenttrust.mjs, docs/SECURITY.md decision 8): Settings > Privacy > "While an agent
    // works". Reading is open to any token holder. A change that trusts more than before needs the owner when a
    // passcode is set: a "Confirm it's you" token of this caller for agentTrust.REASON answered with the fingerprint or
    // the passcode (never "trust" or "tap"), or the passcode itself. A stricter change needs nothing. Never journaled for
    // a turn's undo: only the owner makes it looser, and undoing a stricter one would loosen it.
    if (p === "/api/privacy/agent-trust" && req.method === "GET") return json(res, { ok: true, ...agentTrust.state() });
    if (p === "/api/privacy/agent-trust" && req.method === "POST") {
      const b = await body(req);
      const cur = agentTrust.policy(), next = agentTrust.normalize(b, cur);
      const pinSet = lockpin.pinSet();
      let proof = null;
      if (agentTrust.looser(cur, next) && pinSet) {
        if (typeof b.token === "string") {
          const who = await confirmsheet.identifyFromProc(req);
          proof = who ? authConfirm.consumeMethod({ token: b.token, app: who.id, reason: agentTrust.REASON }) : null;
        } else if (typeof b.pin === "string" && b.pin) {
          const no = await pinRefused(b.pin);
          if (no) return json(res, no[1], no[0]);
          proof = "pin";
        }
      }
      if (!agentTrust.changeAllowed({ cur, next, pinSet, proof })) return json(res, { ok: false, code: "confirm", error: "confirm it's you first" }, 403);
      settings.agentTrust = next;
      saveSettings();
      if (agentTrust.looser(next, cur) || next.mode !== "grace") agentTrust.endGrace();   // stricter: no open window
      console.log(`agent trust: mode=${next.mode} apps=${next.cats.apps} messages=${next.cats.messages} assistant=${next.cats.assistant} by ${caller(req)}`);
      broadcast({ type: "agent-trust", ...agentTrust.state() });
      return json(res, { ok: true, ...agentTrust.state() });
    }
    // What is on the home screen, as text: for agents whose model cannot read images.
    // The page (app.js, "ui-dump" event) answers with its visible elements, including
    // an open web app, with positions in panel pixels for phone-touch.
    if (p === "/api/ui-text") return json(res, await uiDump());
    if (p === "/api/ui-text/result" && req.method === "POST") {
      const b = await body(req);
      const done = uiDumps.get(b.id);
      if (done) done({ ok: true, ...b.dump });
      return json(res, { ok: true });
    }
    // Take a screenshot (control center tile, agents): runs bin/screenshot.
    // No screen captures while "Confirm it's you" is up (docs/SECURITY.md C2): the keys glow under each press.
    if (p === "/api/screenshot" && req.method === "POST" && authConfirm.active()) return json(res, { ok: false, code: "confirm", error: "not while a confirm sheet is up" }, 423);
    if (p === "/api/screenshot" && req.method === "POST") {
      const child = spawn(path.join(ROOT, "bin/screenshot"), [], { env: ENV, detached: true, stdio: "ignore" });
      child.unref();
      return json(res, { ok: true });
    }
    if (p === "/api/history") return json(res, historyView());
    if (p === "/api/agent" && req.method === "POST") {
      const id = agents.canonical((await body(req)).id);
      if (agents.AGENTS[id]) { settings.agent = id; saveSettings(); }
      return json(res, { ok: !!agents.AGENTS[id] });
    }
    if (p === "/api/session") return json(res, { current: snapshot() });

    // ---- chat threads ----
    if (p === "/api/threads" && req.method === "GET") {
      return json(res, { threads: threads.list(), active: threads.get(settings.thread) ? settings.thread : null });
    }
    if (p === "/api/threads" && req.method === "POST") {
      const b = await body(req);
      const agent = agents.canonical(b.agent || settings.agent);
      if (!agents.AGENTS[agent]) return json(res, { ok: false, error: "unknown agent" }, 400);
      const f = modelFields(agent, b);
      if (f.error) return json(res, { ok: false, error: f.error }, 400);
      const d = agents.savedDefault(agent);
      const cap = agents.CAPS[agent] || {};
      // background: true (the voice assistant's Voice chat) leaves the composer on its chat
      const t = newThread(agent, cap.models ? ("model" in f ? f.model : d.model) : null, cap.efforts ? ("effort" in f ? f.effort : d.effort) : null, !b.background);
      return json(res, { ok: true, thread: threads.publicThread(t) });
    }
    // Deleted chats sit in threads/trash for 30 days (threads.mjs): list them, or put one back.
    if (p === "/api/threads/trash" && req.method === "GET") return json(res, { threads: threads.trashList() });
    const rm = p.match(/^\/api\/threads\/([\w-]+)\/restore$/);
    if (rm && req.method === "POST") {
      const t = threads.restore(rm[1]);
      if (!t) return json(res, { ok: false, error: "not in the trash" }, 404);
      publishThread(t);
      return json(res, { ok: true, thread: threads.publicThread(t) });
    }
    const tm = p.match(/^\/api\/threads\/([\w-]+)(\/active)?$/);
    if (tm) {
      const t = threads.get(tm[1]);
      if (!t) return json(res, { ok: false, error: "no such thread" }, 404);
      if (tm[2] && req.method === "POST") {
        settings.thread = t.id; saveSettings();
        broadcast({ type: "active", id: t.id });      // the Agents page and the Agents app follow each other
        return json(res, { ok: true });
      }
      if (!tm[2] && req.method === "GET") {
        return json(res, { thread: threads.publicThread(t), messages: threads.messages(t.id).slice(-200) });
      }
      if (!tm[2] && req.method === "PATCH") {
        const b = await body(req);
        const f = modelFields(t.agent, b);
        if (f.error) return json(res, { ok: false, error: f.error }, 400);
        threads.patch(t.id, { ...(typeof b.title === "string" ? { title: b.title } : {}), ...(typeof b.archived === "boolean" ? { archived: b.archived } : {}), ...f });
        publishThread(t);
        return json(res, { ok: true, thread: threads.publicThread(t) });
      }
      if (!tm[2] && req.method === "DELETE") {
        // A running chat is only deleted with ?stop=1 (the page asks the owner first).
        if (current?.running && current.thread === t.id) {
          if (url.searchParams.get("stop") !== "1") return json(res, { ok: false, code: "running", error: "this chat is running, stop it first" }, 409);
          stopTurn(t.id);
        }
        dropQueue(t.id);
        if (!threads.remove(t.id)) return json(res, { ok: false, error: "could not move the chat to the trash" }, 500);
        if (settings.thread === t.id) { settings.thread = threads.list()[0]?.id || null; saveSettings(); }
        broadcast({ type: "thread-deleted", id: t.id });
        return json(res, { ok: true });
      }
    }
    if (p === "/api/chat" && req.method === "POST") {
      const b = await body(req);
      if (!ai.on("agents")) return json(res, { ok: false, code: "ai-off", error: ai.offText("agents") }, 403);
      const prompt = typeof b.prompt === "string" ? b.prompt : "";
      if (!prompt.trim()) return json(res, { ok: false, error: "empty prompt" }, 400);
      let t;
      if (b.thread != null && b.thread !== "") {
        t = threads.get(String(b.thread));
        if (!t) return json(res, { ok: false, error: "no such thread" }, 404);
        const f = modelFields(t.agent, b);
        if (f.error) return json(res, { ok: false, error: f.error }, 400);
        if (Object.keys(f).length) { threads.patch(t.id, f); }
      } else {
        const agent = agents.canonical(b.agent || settings.agent);
        if (!agents.AGENTS[agent]) return json(res, { ok: false, error: "unknown agent" }, 400);
        const f = modelFields(agent, b);
        if (f.error) return json(res, { ok: false, error: f.error }, 400);
        // background (the voice assistant) never reuses or replaces the composer's chat.
        const active = b.background ? null : threads.get(settings.thread);
        // fresh reuses an active thread that is still empty instead of piling up blank ones.
        if (active && active.agent === agent && (!b.fresh || threads.messages(active.id).length === 0)) {
          t = active;
          if (Object.keys(f).length) threads.patch(t.id, f);
        } else {
          const d = agents.savedDefault(agent);
          const cap = agents.CAPS[agent] || {};
          t = newThread(agent, cap.models ? ("model" in f ? f.model : d.model) : null, cap.efforts ? ("effort" in f ? f.effort : d.effort) : null, !b.background);
        }
      }
      if (!b.background && settings.thread !== t.id) { settings.thread = t.id; saveSettings(); }
      // The provider the owner uses is the provider: a message the owner sends (not the voice assistant's background task)
      // makes its chat's agent the default, which voice tasks follow (assistant.mjs: cfg.agent || settings.agent). Picking
      // a provider only set it when it differed from the open chat, and continuing a chat from History never did: the
      // default stayed on Antigravity while the page showed OpenCode Go, and voice tasks went to Antigravity (2026-11-08).
      if (!b.background && !b.announced && settings.agent !== t.agent && agents.AGENTS[t.agent]) {
        console.log(`default agent ${settings.agent} -> ${t.agent} (the owner's message went to it)`);
        settings.agent = t.agent; saveSettings();
      }
      const opts = { announced: b.announced === true };
      if (current?.running) { enqueue(t, prompt, opts); return json(res, { ok: true, thread: threads.publicThread(t), queued: true }); }
      const r = await startTurn(t, prompt, opts);
      return json(res, { ...r, thread: threads.publicThread(t) });
    }
    if (p === "/api/steer" && req.method === "POST") {
      const b = await body(req);
      const text = typeof b.text === "string" ? b.text : "";
      if (!text.trim()) return json(res, { ok: false }, 400);
      let t = threads.get(String(b.thread || "")) || (current?.running ? threads.get(current.thread) : null)
        || threads.get(current?.thread) || threads.get(settings.thread);
      if (!t) t = newThread(agents.canonical(settings.agent), agents.savedDefault(settings.agent).model, null);
      if (current?.running) { enqueue(t, text); return json(res, { ok: true, thread: t.id, queued: true }); }
      return json(res, { ...(await startTurn(t, text)), thread: t.id });
    }
    if (p === "/api/retry" && req.method === "POST") {
      const b = await body(req);
      const t = threads.get(String(b.thread || ""));
      if (!t) return json(res, { ok: false, error: "no such thread" }, 404);
      const last = [...threads.messages(t.id)].reverse().find((m) => m.role === "user");
      if (!last) return json(res, { ok: false, error: "nothing to retry" }, 400);
      if (current?.running) { enqueue(t, last.text); return json(res, { ok: true, thread: threads.publicThread(t), queued: true }); }
      return json(res, { ...(await startTurn(t, last.text)), thread: threads.publicThread(t) });
    }
    if (p === "/api/stop" && req.method === "POST") {
      const b = await body(req);
      stopTurn(typeof b.thread === "string" && b.thread ? b.thread : undefined);
      return json(res, { ok: true });
    }
    if (p === "/api/windows") {
      memory.thawRecent();   // the switcher is opening: wake the last few frozen apps
      return json(res, await windows(true));   // plus cards of apps closed for memory (killed: true)
    }
    if (p === "/api/windows/focus" && req.method === "POST") {
      const { id } = await body(req);
      if (typeof id === "string" && id.startsWith("k-")) return json(res, await memory.reopen(id));   // closed app: relaunch
      if (typeof id === "string" && id.startsWith("b-")) return json(res, background.reopen(id, launch));   // windowless app: show it
      if (typeof id !== "string" || !/^0x[0-9a-f]+$/i.test(id)) return json(res, { ok: false, error: "bad window id" }, 400);   // as close (bug audit 2026-11-18)
      memory.thawWindow(id);   // phone-memd wakes it (the focus event does too)
      await sh(HYPR, ["focuswindow", id]);
      return json(res, { ok: true });
    }
    if (p === "/api/windows/close" && req.method === "POST") {
      const { id } = await body(req);
      if (typeof id === "string" && id.startsWith("k-")) return json(res, await memory.handle("/api/memory/forget", "POST", { id }));
      if (typeof id === "string" && id.startsWith("b-")) return json(res, await background.quit(id));   // windowless app: stop it
      if (typeof id !== "string" || !/^0x[0-9a-f]+$/i.test(id)) return json(res, { ok: false, error: "bad window id" }, 400);
      // Swiping an app away stops it (Android): close the window, and 1 s later stop the app if no window of it is left.
      return json(res, await background.closeWindow(id, listClients, closeClient));
    }
    // Switcher "Close all": stops every app that is not exempt (music playing, allow list, terminals stay).
    if (p === "/api/windows/clear" && req.method === "POST") return json(res, await background.clearAll(listClients, closeClient, cachedClients));
    // Switcher pictures: capture these windows (or the app used last) with grim -T, also on hidden workspaces.
    if (p === "/api/windows/snap" && req.method === "POST") {
      const { ids } = await body(req);
      return json(res, await background.snapWindows(Array.isArray(ids) ? ids.filter((x) => typeof x === "string").slice(0, 4) : [], listClients));
    }
    if (p === "/api/switcher" && req.method === "POST") {
      memory.thawRecent();
      broadcast({ type: "switcher" });
      return json(res, { ok: true });
    }
    if (p === "/api/navigate" && req.method === "POST") {
      // Show the owner a view: home, apps, settings (+section), transcript,
      // switcher or lock. Brings the home screen to the front first.
      const { view, section, app, thread, link, text } = await body(req);
      const views = ["home", "apps", "agents", "app", "settings", "transcript", "switcher", "lock", "ask"];
      if (!views.includes(view)) return json(res, { ok: false, error: `view must be one of ${views.join(", ")}` }, 400);
      await sh(HYPR, ["home"]);
      // The lock view locks: the overlay and these guards learn it from the lock event.
      if (view === "lock") { lockAod = false; lockDark = false; }   // the wake (from the always-on view or a dark screen)
      if (view === "lock" && !locked) { console.log(`lock: locked (navigate) by ${caller(req)}`); setLocked(true); broadcast({ type: "lock", aod: false }); }
      broadcast({ type: "navigate", view, section: typeof section === "string" ? section : undefined,
        app: typeof app === "string" ? app : undefined,   // app: Settings > Notifications > that app
        thread: typeof thread === "string" && /^[\w-]+$/.test(thread) ? thread : undefined,   // with app "agents": open that chat
        // with view "app": a link into it (issue #1045), its hash without the "#": "place=here" opens Weather there
        link: view === "app" && typeof link === "string" && /^[\w.~:=&%+,\/-]{1,200}$/.test(link) ? link : undefined,
        // with view "ask": the ask sheet opens with this text in its field, not sent (the Mods app's "Ask the assistant")
        text: view === "ask" && typeof text === "string" ? text.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 300) : undefined });
      return json(res, { ok: true });
    }
    if (p === "/api/lock" && req.method === "POST") {
      // {"aod": true}: the always-on view (bin/aod) instead of the plain lock screen
      // {"restore": true}: the home page puts back a lock the server lost in a restart; it shows the lock screen
      // already, so only the state is set and no lock event goes out (that would pause the page's polling).
      const { aod, restore } = await body(req);
      if (restore === true) {
        if (!locked) { setLocked(true); notifications.observe({ type: "lock" }); console.log(`lock: restored by ${caller(req)}`); }
        return json(res, { ok: true, locked: true });
      }
      if (!locked) console.log(`lock: locked by ${caller(req)}`);
      lockAod = aod === true;
      lockDark = aod !== true;
      setLocked(true); broadcast({ type: "lock", aod: aod === true });
      return json(res, { ok: true });
    }
    // bin/aod tick (aod2, 2026-11-18): the minute wake of an always-on view that sleeps with the SoC. The lock page
    // redraws the clock (its timers stop in suspend) and blanks the view while {hide: true} (pocket, face down).
    if (p === "/api/aod/tick" && req.method === "POST") {
      const { hide } = await body(req);
      if (!locked || !lockAod) return json(res, { ok: false, aod: false });
      broadcast({ type: "aod-tick", hide: hide === true });
      return json(res, { ok: true });
    }
    if (p === "/api/seen" && req.method === "POST") {
      const given = (await body(req)).pin;
      const no = locked ? await pinRefused(given) : null;
      if (no) return json(res, no[1], no[0]);
      doUnlock(caller(req));
      if (typeof given === "string" && given) passwords.onPasscode(given).catch(() => {});   // #996, never logged
      return json(res, { ok: true });
    }
    if (p === "/api/login" && req.method === "POST") {
      const { id } = await body(req);
      const a = agents.AGENTS[agents.canonical(id)];
      if (!a) return json(res, { ok: false }, 400);
      launch(`foot -T "Connect ${a.name}" sh -c '${a.login}; echo; read -p "Done. Press Enter to close." x'`);
      return json(res, { ok: true });
    }
    if (p === "/api/open" && req.method === "POST") {
      const { target, url: u, app, desktop, settle, delay } = await body(req);
      // App lock first, before anything (the early launch below) could start the app behind the sheet.
      const lockKey = appLockKey(app, desktop);
      if (appLocked(lockKey) && !appLockOpen.has(lockKey)) {
        const name = String(app || desktop).replace(/\.desktop$/, "").split(/[./]/).pop().slice(0, 40);
        const c = await authConfirm.confirm({ reason: `Open ${name}`, app: "applock", by: "applock" });
        if (!c.confirmed) return json(res, { ok: false, code: "applock", reason: c.reason }, 403);
        if (!locked) appLockOpen.add(lockKey);
      }
      // delay: ms before anything opens or switches (the shell's launch motion grows the icon to the full
      // screen first, then the app comes in under it; at most 800)
      // (the wait happens in focusClass, after a running app was thawed; targets that never focus wait here)
      const delayMs = Math.min(800, Math.max(0, Number(delay) || 0));
      // settle: ms the home page's launch asks a switch to an open app to wait (at most 300)
      const at = Date.now() + Math.max(delayMs, Math.min(300, Math.max(0, Number(settle) || 0)));
      const gen = delayMs ? ++openGen : 0;        // only the motion's delayed opens can be cancelled
      const focus = (cls) => focusClass(cls, at, gen);
      const waitAt = async () => { const l = at - Date.now(); if (l > 0) await new Promise((r) => setTimeout(r, l)); checkOpen(gen); };
      // Start at the tap (task #29, 2026-11-03): with the launch motion's delay, a cold app with a known window class
      // starts now on its own workspace in the background and comes in when the grow ends, instead of only starting
      // then (~440 ms of every cold open). webapps.launchEarly; PHONE_EARLY_LAUNCH=0 in the server's env turns it off.
      const early = delayMs && EARLY_LAUNCH ? {
        focusNow: (cls) => focusClass(cls, at, gen, true),
        start: (cmd, id, cls) => webapps.launchEarly(cmd, id, cls, at, () => checkOpen(gen)),
      } : null;
      // The browser is one app (default: GNOME Web, docs/BROWSER.md): a running window is reused
      // (a second process would open its window on the current workspace, the home screen).
      let r = { ok: true };
      try {
        if (u && /^https?:\/\//.test(u)) r = await webapps.openBrowser(focus, u);
        // Terminal starts at the tap too (#88, 2026-11-07): it waited out the grow and then started, mapping 650 to 670 ms
        // after the tap (foot itself maps ~190 ms after its exec). Every tap is a new foot window, so nothing to focus.
        else if (target === "terminal") { if (early) await early.start("foot", "foot", "foot"); else { await waitAt(); launch("foot"); } }
        else if (target === "browser") r = await webapps.openBrowser(focus, "", early);
        else if (target === "settings") { await waitAt(); launch(`foot -T Settings nmtui`); }
        // Files: Nautilus (touch-friendly, adaptive) when installed, focused if already open;
        // otherwise yazi in a terminal. The grid hides Nautilus's own entry.
        else if (target === "files") {
          // The Files page app (apps/files) when it is installed; Nautilus / yazi only as the fallback.
          if (fs.existsSync(path.join(ROOT, "apps/files/manifest.json"))) { await waitAt(); broadcast({ type: "navigate", view: "app", app: "files" }); }
          else if (which("nautilus")) { if (!(await focus("org.gnome.Nautilus"))) launch("nautilus --new-window", "org.gnome.Nautilus"); }
          else { await waitAt(); launch(which("yazi") ? "foot -T Files yazi" : "foot -T Files"); }
        }
        else if (typeof desktop === "string") r = await webapps.openDesktop(focus, desktop, early);
        else if (app) r = await webapps.openManifestApp(focus, app, early);   // "exec", or "type": "webapp"
      } catch (e) {
        if (!(e instanceof OpenCancelled)) throw e;
        r = { ok: true, cancelled: true };
      }
      return json(res, r, r.ok === false ? r.code || 400 : 200);
    }
    if (p === "/api/open/cancel" && req.method === "POST") {
      // the shell's launch cancel (#564): opens still waiting for their delay do nothing
      openCancelled = openGen;
      webapps.cancelEarly();   // an app started at the tap whose window has not come in yet: closed when it maps
      return json(res, { ok: true });
    }
    if (p.startsWith("/api/search/") && await searchFiles.serve(req, res, url, { json, body, launch })) return;   // home search: files in Pictures and Downloads (shell/searchfiles.mjs)
    if ((p === "/api/shots" || p.startsWith("/api/shots/")) && await shots.serve(req, res, url)) return;   // Screenshots app: list, Live Text, markup (shell/shots.mjs)
    if (p.startsWith("/api/maps/") && await mapsApp.serve(req, res, url)) return;   // Maps app: tiles, search, routes, saved places (shell/maps.mjs)
    if (p.startsWith("/api/notes/") && await notesApp.serve(req, res, url)) return;   // Notes app: Markdown files in ~/Documents/Notes (shell/notes.mjs)
    if (p.startsWith("/api/agent-use/") && await agentUse.serve(req, res, url, { json, body })) return;   // phone use for agents (shell/agentuse.mjs)
    if (p.startsWith("/api/files/") && await files.serve(req, res, url)) return;   // Files app: browse, previews, operations, Trash (shell/files.mjs)
    if (p.startsWith("/api/photos/") && await photos.serve(req, res, url)) return;   // Photos app: library, albums, Recently Deleted (shell/photos.mjs)
    if (p === "/api/messages/part" && req.method === "GET") return messages.servePart(req, res, url, { from: fromMessagesApp(req) ? "shell" : "other" });   // Messages: MMS pictures
    if (p === "/api/contacts/photo" && contacts.serve(req, res, url)) return;   // Phone app: contact pictures (shell/contacts.mjs)
    // Passcode lane modules that need the caller kind (#996, #1003, #1007, #1010): from peer.mjs, never from the request.
    if (p === "/api/camera/locked/start" && req.method === "POST") return json(res, lockcam.start({ locked, fromLocker: fromLocker(req) }));
    if (p === "/api/camera/locked/end" && req.method === "POST") return json(res, lockcam.end("closed", url.searchParams.get("lsid") || ""));
    if (p === "/api/camera/locked/ping" && req.method === "POST") return json(res, lockcam.ping(url.searchParams.get("lsid") || ""));
    if (p === "/api/camera/locked/photos") return json(res, lockcam.photos(url.searchParams.get("lsid"), camera.pendingNames()));
    if (p.startsWith("/api/passwords")) {
      const b = req.method === "POST" ? await body(req) : {};
      return json(res, await passwords.handle(p, req.method, b, url, { from: fromExtension(req, p) ? "browser" : fromShell(req) ? "shell" : "other" }));
    }
    if (p === "/api/automations" || p.startsWith("/api/automations/")) {
      const b = req.method === "POST" ? await body(req) : {};
      return json(res, await automations.handle(p, req.method, b, url, { from: fromShell(req) ? "shell" : "other" }));
    }
    if (p.startsWith("/api/messages")) {
      const b = req.method === "POST" ? await body(req) : {};
      return json(res, await messages.handle(p, req.method, b, url, { from: fromMessagesApp(req) ? "shell" : "other" }));
    }
    if (p.startsWith("/api/system/power")) {        // review #68 (#1015): only the phone's own pages get the menu's nonce (ui lane #69)
      const b = req.method === "POST" ? await body(req) : {};
      const from = fromOverlay(req) ? "overlay" : fromShell(req) ? "shell" : "other";
      return json(res, await powermenu.handle(p, req.method, b, url, { from }));
    }
    if (p === "/api/medical" || p === "/api/emergency" || p === "/api/emergency/sos") {          // review #68: callers for the Medical ID
      const b = req.method === "POST" ? await body(req) : {};
      const from = fromShell(req) ? "shell" : fromLocker(req) ? "locker" : fromOverlay(req) ? "overlay" : "other";
      return json(res, await medical.handle(p, req.method, b, url, { from }));
    }
    if (p.startsWith("/api/camera/") && await camera.serve(req, res, url)) return;   // Camera app: MJPEG preview, stills (shell/camera.mjs)
    // #309: the owner's OK for owner-made apps (shell/app-access.mjs). Only the overlay's sheet and Settings (phone-shell's
    // own page) answer or change it: never an app, an agent or a script with the token.
    // Counts on Home icons for web apps (shell/badges.mjs, owner 2026-11-25): what the app set with the Badging API
    // (through the browser's extension, EXT_PATHS, which names the page's address), else the number of its
    // notifications still in the notification center.
    if (p === "/api/badges") {
      const now = async () => {
        let items = [];
        try { items = (await notifications.handle("/api/notifications", "GET", {})).items || []; } catch { /* phone-notifyd is away */ }
        return badges.counts(items, notifications.webappIdOf);
      };
      if (req.method === "POST") {
        const b = await body(req);
        let app = String(b.app || "");
        if (!app && b.origin) { try { const hit = webapps.webappForUrl(webNotify.originOf(b.origin) + String(b.path || "/")); if (hit) app = hit.id; } catch { /* no web app there */ } }
        if (!app) return json(res, { ok: false, error: "no web app for that address" });
        const r = badges.set(app, b.count === null ? null : b.count);
        if (!r.ok) return json(res, r, 400);
        const c = await now();
        badges.publish(c);
        return json(res, { ok: true, badges: c });
      }
      return json(res, { ok: true, badges: await now() });
    }
    // Notification permission for sites and web apps on the phone's own sheet (shell/webnotify.mjs, owner 2026-11-25).
    // /ask comes from the browser's extension (EXT_PATHS: its origin, from the phone's own Chromium), which names the
    // site; the answer and Settings' changes come only from the overlay's sheet and Settings, as for app access.
    if (p.startsWith("/api/web-notify/")) {
      // the web app a site belongs to, for answers kept before webnotify.mjs stored it (board #5)
      const webNotifyApp = (origin) => { const hit = webapps.webappForUrl(origin + "/"); return hit ? hit.id : ""; };
      if (req.headers["x-phone-app"]) return json(res, { ok: false, error: "apps do not see this" }, 403);
      if (p === "/api/web-notify/ask" && req.method === "POST") {
        const b = await body(req), origin = webNotify.originOf(b.origin);
        if (!origin) return json(res, { ok: false, state: "denied", error: "origin needed" }, 400);
        let name = "";
        let app = "";
        try { const hit = webapps.webappForUrl(origin + String(b.path || "/")); if (hit) { name = hit.m.name || ""; app = hit.id; } } catch { /* no web app for it */ }
        return json(res, await webNotify.check(origin, { name, app }));
      }
      const owner = fromShell(req) || (sameShellOriginOrNone(req) && fromOverlay(req));
      if (p === "/api/web-notify/asks" && req.method === "GET") return json(res, { ok: true, asks: webNotify.pendingAsks() });
      if (p === "/api/web-notify/sites" && req.method === "GET") return json(res, { ...webNotify.list({ appFor: webNotifyApp }), rules: webNotify.rules() });
      if (req.method !== "POST") return json(res, { ok: false, error: "not found" }, 404);
      if (!owner) return json(res, { ok: false, error: "only the phone's own sheet and Settings answer this" }, 403);
      const b = await body(req);
      let r = { ok: false, error: "not found" };
      if (p === "/api/web-notify/answer") r = webNotify.answer(String(b.id || ""), b.choice);
      else if (p === "/api/web-notify/sites") r = webNotify.set(b.origin, b.access, b.name);
      if (r.ok) { webapps.barCommand({ notify: webNotify.rules() }).catch(() => {}); pushwake.kick(); }     // the running browser follows at once
      return json(res, r.ok ? { ...r, ...webNotify.list({ appFor: webNotifyApp }) } : r, r.ok ? 200 : 400);
    }
    if (p.startsWith("/api/app-access/")) {
      // an app that lists "app-access" in its manifest gets nothing here, not even the list
      if (req.headers["x-phone-app"]) return json(res, { ok: false, error: "apps do not see app access" }, 403);
      const owner = fromShell(req) || (sameShellOriginOrNone(req) && fromOverlay(req));
      if (p === "/api/app-access/asks" && req.method === "GET") return json(res, { ok: true, asks: appAccess.pendingAsks() });
      if (p === "/api/app-access/apps" && req.method === "GET") return json(res, appAccess.list());
      if (req.method !== "POST") return json(res, { ok: false, error: "not found" }, 404);
      if (!owner) return json(res, { ok: false, error: "only the phone's own sheet and Settings answer this" }, 403);
      const b = await body(req);
      if (p === "/api/app-access/answer") return json(res, appAccess.answer(String(b.id || ""), b.choice));
      if (p === "/api/app-access/apps") {
        const r = appAccess.set(String(b.app || ""), { fam: b.fam === undefined ? undefined : String(b.fam), access: b.access });
        return json(res, r.ok ? appAccess.list() : r, r.ok ? 200 : 400);
      }
      return json(res, { ok: false, error: "not found" }, 404);
    }
    // Location with the caller's app (per-app permission, shell/location.mjs serve): before the module loop.
    if ((p === "/api/location" || p.startsWith("/api/location/")) && location.serve && await location.serve(req, res, url, { json, body })) return;
    if (p.startsWith("/api/weather")) {   // Weather app: forecast, search, saved places (shell/weather.mjs)
      const out = await weatherApp.handle(url, req.method, req.method === "POST" ? await body(req) : {}, req);
      if (out !== undefined) return json(res, out);
    }
    if (p === "/api/wallpaper") return appearance.serveWallpaper(req, res, url);   // binary (shell/appearance.mjs)
    if (p === "/api/recorder/file") return recorder.serveFile(req, res, url);     // audio with Range (shell/recorder.mjs)
    if (p === "/api/notifications/icon") return notifications.icon(res, url);   // binary, not JSON
    if (p === "/api/controls/media-art") return controls.mediaArt(res, url);    // a player's cover (board #50), binary
    // Mods with who asks (#269): a mod's OK (POST /api/mods/<id>/ok) is started only by the phone's own pages
    if (/^\/api\/mods\/[a-z0-9-]+\/ok$/.test(p)) {
      const b = req.method === "POST" ? await body(req) : {};
      return json(res, await mods.handle(p, req.method, b, url, { from: fromShell(req) ? "shell" : "other" }));
    }
    // A service mod's own routes (#280): /api/mod/<id>/... goes to that mod's background program on its socket
    if (p.startsWith("/api/mod/")) {
      if (req.method !== "GET" && req.method !== "HEAD") console.log(`mods: ${req.method} ${p}${req.headers["x-phone-mod"] ? ` from mod ${String(req.headers["x-phone-mod"]).slice(0, 48)}` : ""}`);
      return mods.serviceProxy(req, res, p, url);
    }
    // The lock screen's own look (lockClock, lockCorners, the board #43 editor's keys; lockstyle.mjs LOCK_KEYS) changes
    // only with the passcode while the phone is locked: {..., pin} in the same body, checked as POST /api/seen does (PAM,
    // growing waits) without unlocking. No passcode set, or an unlocked phone: no pin needed. The pin is never stored.
    if (p === "/api/appearance" && req.method === "POST" && locked) {
      const b = await body(req);
      if (lockKeysIn(b)) { const no = await pinRefused(b.pin); if (no) return json(res, no[1], no[0]); }
    }
    // Module routes (agents, system, appearance, undo). Each returns undefined if not its own.
    if (p.startsWith("/api/")) {
      const b = req.method === "POST" ? await body(req) : {};
      if (req.method !== "GET") controls.invalidate();   // a change anywhere: the control center reads afresh (#133)
      const cap = agentWrite(req) ? settingsJournal.capture() : null;   // board #61
      for (const m of MODULES) {
        const out = await m.handle(p, req.method, b, url);   // url: for modules that read the query (device)
        if (out !== undefined) {
          if (cap) settingsJournal.record(cap);
          if (req.method !== "GET") controls.invalidate();
          return json(res, out);
        }
      }
    }
    if (p === "/api/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" });
      res.write(": hello\n\n");
      listeners.add(res);
      startPing();
      req.on("close", () => { listeners.delete(res); if (!listeners.size) stopPing(); });
      return;
    }
    if (p.startsWith("/thumbs/")) return serveFile(req, res, THUMBS, p.slice(8));
    if (p.startsWith("/mods/") && mods.serveCss(req, res, p)) return;   // the enabled mods per page, one sheet (shell/mods.mjs)
    if (p.startsWith("/theme/")) return serveFile(req, res, path.join(ROOT, "theme"), p.slice(7));
    if (p.startsWith("/sites/")) return serveFile(req, res, path.join(ROOT, "sites"), p.slice(7));   // the welcome's popular-site icons
    if (p.startsWith("/site-icons/")) return serveFile(req, res, path.join(STATE_DIR, "site-icons"), p.slice(12));   // icons fetched from those sites (webapps.mjs siteIcons)
    if (p.startsWith("/apps/")) {
      const rest = p.slice(6);
      const slash = rest.indexOf("/");
      const loc = slash > 0 ? resolveAppDir(rest.slice(0, slash), path.join(ROOT, "apps")) : null;
      return loc ? serveFile(req, res, loc.dir, rest.slice(slash + 1)) : serveFile(req, res, path.join(ROOT, "apps"), rest);
    }
    return serveFile(req, res, path.join(ROOT, "shell/ui"), p === "/" ? "index.html" : p.slice(1));
  } catch (e) {
    console.error(e);
    if (!res.headersSent) json(res, { error: e.message }, 500);
  }
});

// A promise nobody awaits must not end the server (Node's default for an unhandled rejection is to exit).
// One module's bug must not take the phone's server down (issue #1013): log it and keep serving.
process.on("uncaughtException", (e, origin) => console.error(`uncaught exception (${origin}): ${e?.stack || e}`));
process.on("unhandledRejection", (e) => console.error(`unhandled rejection: ${e?.stack || e}`));

// Turn output files (turns/<id>.out, .err) are only read while their turn runs or resumes: drop the ones older
// than 14 days at start (current.json and the running turn's files are newer than that by definition).
function pruneTurnFiles() {
  const cut = Date.now() - 14 * 86400e3;
  let cur = null, n = 0;
  try { cur = JSON.parse(fs.readFileSync(CURRENT_FILE, "utf8")).id; } catch { /* no running turn */ }
  for (const f of fs.readdirSync(TURN_DIR)) {
    if (!/\.(out|err)$/.test(f) || (cur && f.startsWith(`${cur}.`))) continue;
    try { const fp = path.join(TURN_DIR, f); if (fs.statSync(fp).mtimeMs < cut) { fs.unlinkSync(fp); n++; } } catch { /* gone */ }
  }
  if (n) console.log(`turns: removed ${n} output files older than 14 days`);
}
try { pruneTurnFiles(); } catch (e) { console.error(`turn cleanup: ${e.message}`); }

// The port comes from systemd (phone-server.socket, fd 3) so it stays bound while this server restarts: nothing else can
// take 127.0.0.1:7777 in the gap and play the server to the locker (docs/SECURITY.md R1, 2026-11-04). Started by hand
// (no LISTEN_FDS), it binds the port itself as before.
const sdListen = Number(process.env.LISTEN_FDS || 0) >= 1 && Number(process.env.LISTEN_PID) === process.pid;
const sdAppFd = sdListen && Number(process.env.LISTEN_FDS) >= 2 ? 4 : null;   // 127.0.0.1:7778, the app origins (#135)
for (const k of ["LISTEN_FDS", "LISTEN_PID", "LISTEN_FDNAMES"]) { delete process.env[k]; delete ENV[k]; }
// Automations' minute tick and the Messages watcher start after everything above exists (#1003, #1010).
automations.start();
messages.watch();
cellular.init({ calls, onChange: (c) => { controls.invalidate(); broadcast({ type: "controls", cellular: c.on ? "on" : "off" }); },
  notify: (n) => notifications.handle("/api/notifications/send", "POST", n),                       // "SIM card locked"
  dismiss: (tag) => notifications.rpc("close-tag", { tag }),                                         // the tag is unique: no app needed
  receiveSms: () => messages.receive() }); cellular.start();   // ModemManager watcher (no polling; silent with no SIM)
controls.watchState();        // #170: Wi-Fi, Bluetooth, volume, media and night light from watchers, not a spawn per read
// unlocked at start: the standby locker, once this answers (it asks GET /api/lock/state before it waits, #172)
if (sdListen) server.listen({ fd: 3 }, () => { console.log(`phone shell on http://127.0.0.1:${PORT}/ (socket from systemd, root ${ROOT})`); lockerStandby(2000); });
else server.listen(PORT, "127.0.0.1", () => { console.log(`phone shell on http://127.0.0.1:${PORT}/ (root ${ROOT})`); lockerStandby(2000); });
appport.start({ fd: sdAppFd, patched: mods.patched });   // in-page apps on their own origins (#135; PHONE_APP_ORIGINS=0 turns them off)
resumeTurn().catch((e) => console.error(`resume: ${e.message}`));
