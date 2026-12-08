// The phone's call framework (docs/CALLS.md): what Android's Telecom and iOS's CallKit do. One place owns every call:
// providers report calls and their state, the framework rings, keeps the history, routes the sound, holds the phone
// awake, pauses media, turns the screen off at the ear, and gives the lock screen, the Phone app (apps/phone), the
// status bars and the assistant one set of routes and one event.
//
// Providers
//   voice      Google Voice, the voice.google.com web app. Three sources, best first:
//              page          the extension's bridge on the page (config/chromium-webapp/voice-call.js) reports the
//                            call and presses Voice's own buttons (POST /api/calls/provider/voice, actions back through
//                            the browser bar's socket);
//              notification  Voice's notification that phone-notifyd marks `call` (shell/notifyd.py is_call): used
//                            when the bridge is silent (signed out, markup changed); Answer and Decline run its buttons;
//              capture       a Chromium capture stream while the Voice window is open: a call the page did not report.
//   <other>    any local program: POST /api/calls/provider/register {provider, label, canDial} and
//              /api/calls/provider/report {provider, callId, state, direction?, number?, name?, muted?, held?, caps?};
//              it gets actions as `call-action {provider, callId, action, arg}` events on /api/events. Slot for SIP
//              (baresip) and cellular (ModemManager); neither runs today (docs/CALLS.md).
//
// Call states: ringing (incoming), dialing (outgoing, not answered yet), active, held, ended. Actions: answer,
// decline, hangup, mute, hold, dtmf, route (earpiece | speaker), dial.
//
// Routes: GET /api/calls, POST /api/calls/{answer,decline,hangup,mute,hold,dtmf,route,dial,show}, GET /api/calls/history,
// POST /api/calls/history/delete, GET|POST /api/calls/favorites, GET /api/calls/contacts. Event: `call` (the same
// shape as GET /api/calls). The lock screen may answer, decline, hang up, mute, hold, use the keypad and switch the
// sound; dial, show, history changes and favourites are refused while locked (server.mjs LOCK_GUARD).

import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { PHONE_DIR, ROOT, ENV, RUN_DIR, STATE_DIR, run, readJSON, settings, saveSettings, broadcast, apiHeaders } from "./util.mjs";
import { alert as hapticAlert } from "./haptics.mjs";   // #182: a ringing call vibrates even with touch haptics off
import { rpc, notify, state as notifState } from "./notifications.mjs";
import { ask as memdAsk } from "./memory.mjs";
import * as book from "./contacts.mjs";
import { ringMode, ringtoneFile, ringGain } from "./sounds.mjs";     // Settings > Sound (board #75): mode, ringtone, volume
import * as focus from "./focus.mjs";                                  // Focus (board #76): who may ring through
import { isEmergency, emergencyWhy } from "./cellular.mjs";           // no emergency calls from this phone (docs/MODEM.md)
import { volumeFor as voiceVolume } from "./callaudio.mjs";           // a mobile call's voice volume follows earpiece/speaker
focus.init({ lookup: (n) => book.lookup(n) });
// Quiet: Do Not Disturb is on and the active Focus (if any) does not let this caller through.
const callQuiet = (c) => notifState().dnd && focus.callAllowed(c.number, c.id) !== true;

const VOICE_CLASS = "chrome-voice.google.com__-default";
// The ringtone is the owner's choice in Settings > Sound (sounds.mjs ringtoneFile(): theme/sounds/ring-<id>.wav, or the
// freedesktop phone-incoming-call sound as "Classic"); vibrate mode buzzes without it, silent mode does neither.
const RING_MAX_MS = 60000;
const STORE = path.join(STATE_DIR, "calls.json");
const CALL_FILE = path.join(RUN_DIR, "phone-call");             // phone-shell.py's status bar pill
const BAR_SOCK = path.join(RUN_DIR, "phone-browser.sock");
const HYPR = path.join(PHONE_DIR, "bin/hypr");
const PHONE_ICON = "/theme/icons/phone.png";             // served by phone-server; the lock page and overlay load it
const MAX_HISTORY = 500;
const LIVE = new Set(["dialing", "active", "held"]);
// Amplifiers (docs/HARDWARE.md "Audio"): Speaker Right (0x35, the top amp) in its receiver mode is the earpiece
// (measured 2026-10-30, audio lane); Speaker Left (0x34) is the bottom speaker. Same switch as the UCM Earpiece device.
const EARPIECE = [["Speaker Left Amp Switch", "off"], ["Speaker Right Profile", "receiver"], ["Speaker Right Amp Switch", "on"]];
const SPEAKER = [["Speaker Right Profile", "speaker"], ["Speaker Left Amp Switch", "on"], ["Speaker Right Amp Switch", "on"]];
const ANSWER = /^\s*(answer|accept|pick up)\b/i;
const DECLINE = /^\s*(decline|reject|ignore|dismiss)\b/i;

const log = (...a) => console.log("calls:", ...a);
const locked = () => fs.existsSync(path.join(RUN_DIR, "phone-locked"));
const dark = () => { try { return fs.readFileSync(path.join(RUN_DIR, "phone-screen"), "utf8").trim() !== "on"; } catch { return false; } };
const digits = (s) => String(s || "").replace(/[^\d+*#]/g, "");
const defaultRoute = () => (settings.callRoute === "speaker" ? "speaker" : "earpiece");

// ---- store: history and favourites ------------------------------------------------------------------------------

const store = readJSON(STORE, { history: [], favorites: [] });
store.history = Array.isArray(store.history) ? store.history : [];
store.favorites = Array.isArray(store.favorites) ? store.favorites : [];
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(STORE + ".tmp", JSON.stringify(store)); fs.renameSync(STORE + ".tmp", STORE); }
    catch (e) { log("save", e.message); }
  }, 300);
}

// ---- providers ----------------------------------------------------------------------------------------------------

const providers = new Map();       // id -> {id, label, canDial(), act(call, action, arg) -> {ok, error?}, dial(number)}
let voiceBridge = { at: 0, signedIn: false, error: "" };
const bridgeAlive = () => Date.now() - voiceBridge.at < 40000;

function barSend(cmd) {
  return new Promise((resolve) => {
    let done = false;
    const end = (v) => { if (!done) { done = true; resolve(v); try { c.destroy(); } catch { /* closed */ } } };
    const c = net.createConnection(BAR_SOCK, () => c.write(JSON.stringify(cmd) + "\n"));
    c.on("data", (d) => end(String(d).startsWith("ok")));
    c.on("error", () => end(false));
    c.setTimeout(1500, () => end(false));
  });
}
let opener = null;                 // server.mjs: open a URL in its web app (webapps.openBrowser)
export const setOpener = (fn) => { opener = fn; };
// Built-in providers from other modules (shell/cellular.mjs: ModemManager calls, modem2 lane 2026-11-18). They report
// through the same path as HTTP providers; their act() and dial() are called directly instead of through events.
export function addProvider(p) { providers.set(p.id, p); tell(); }
export function removeProvider(id) {
  for (const c of calls.values()) if (c.provider === id && c.state !== "ended") update(c, { state: "ended" });
  providers.delete(id); tell();
}
export const report = (b) => providerReport(b);

providers.set("voice", {
  id: "voice", label: "Google Voice",
  canDial: () => true,
  async act(c, action, arg) {
    if (c.source === "page" || (bridgeAlive() && voiceBridge.signedIn)) {
      const ok = await barSend({ call: { action, arg } });
      if (ok) return { ok: true };
      if (c.source === "page") return { ok: false, error: "The Voice page did not answer. Open Voice." };
    }
    if (c.notif && (action === "answer" || action === "decline")) {
      const g = await rpc("get", { id: c.notif });
      const n = g.n;
      if (n) {
        const btn = (n.actions || []).find((a) => (action === "answer" ? ANSWER : DECLINE).test(a.label || ""));
        if (btn) { await rpc("action", { id: n.id, key: btn.key }); return { ok: true }; }
        if (action === "answer" && n.hasDefault) { await rpc("action", { id: n.id, key: "default" }); return { ok: true, partial: true }; }
        if (action === "decline") { await rpc("dismiss", { id: n.id }); return { ok: true, partial: true }; }
      }
    }
    return { ok: false, error: "Voice cannot do that from here. Open Voice." };
  },
  async dial(number) {
    if (bridgeAlive() && voiceBridge.signedIn && await barSend({ call: { action: "dial", arg: number } })) return { ok: true, via: "page" };
    if (!opener) return { ok: false, error: "cannot open Voice" };
    await opener(`https://voice.google.com/u/0/calls?a=nc,${encodeURIComponent(number)}&phone_dial=${Date.now()}`);
    return { ok: true, via: "link" };
  },
});

// Programs that register over HTTP (SIP, a modem daemon, tests). Actions go out as events.
function external(id, label, canDial) {
  return {
    id, label, external: true,
    canDial: () => !!canDial,
    async act(c, action, arg) { broadcast({ type: "call-action", provider: id, callId: c.key, action, arg }); return { ok: true }; },
    async dial(number) { broadcast({ type: "call-action", provider: id, callId: null, action: "dial", arg: number }); return { ok: true }; },
  };
}

// ---- calls --------------------------------------------------------------------------------------------------------

const calls = new Map();
let seq = 0;
const providerLabel = (p) => providers.get(p)?.label || p;
// The address book wins over the name the calling app gives (a Voice name is often the bare number).
const nameOf = (c) => book.nameFor(c.number) || c.name;
const display = (c) => nameOf(c) || c.number || "Unknown caller";

function pub(c) {
  return { id: c.id, provider: c.provider, providerLabel: providerLabel(c.provider), source: c.source, direction: c.direction,
    state: c.state, number: c.number, name: nameOf(c), display: display(c), created: c.created, connectedAt: c.connectedAt,
    muted: c.muted, held: c.held, caps: c.caps };
}
export function state() {
  const list = [...calls.values()].filter((c) => c.state !== "ended").map(pub);
  return {
    ok: true, calls: list,
    ringing: list.find((c) => c.state === "ringing") || null,
    active: list.find((c) => LIVE.has(c.state)) || null,
    route: session ? session.route : defaultRoute(),
    defaultRoute: defaultRoute(),
    providers: [...providers.values()].map((p) => ({ id: p.id, label: p.label, canDial: p.canDial() })),
    voice: { bridge: bridgeAlive(), signedIn: voiceBridge.signedIn },
  };
}
const tell = () => broadcast({ type: "call", ...state() });

function create(provider, f) {
  const c = { id: `c${Date.now().toString(36)}${(++seq).toString(36)}`, provider, key: f.key ?? null, source: f.source || "api",
    direction: f.direction || "in", state: "new", number: f.number || "", name: f.name || "", created: Date.now(),
    connectedAt: null, endedAt: null, muted: false, held: false, declined: false, answered: false, notif: f.notif || 0,
    ownNotif: 0, caps: f.caps || { answer: true, decline: true, hangup: false, mute: true, hold: false, dtmf: false } };
  calls.set(c.id, c);
  log(`new ${provider} call ${c.id} (${c.source}, ${c.direction})`);
  return c;
}

// Move a call to a new state and do what that means. Every change ends in tell().
function update(c, patch) {
  const was = c.state;
  for (const k of ["number", "name", "muted", "held", "caps", "direction", "source", "key"]) {
    if (patch[k] !== undefined && patch[k] !== null && patch[k] !== "") c[k] = patch[k];
  }
  const to = patch.state || c.state;
  if (to !== was) {
    c.state = to;
    log(`${c.id} ${was} -> ${to}`);
    if ((to === "active" || to === "held") && !c.connectedAt) c.connectedAt = Date.now();
    if (to === "ended") finish(c);
  }
  if (c.state === "ringing") ringFor(c); else unring(c);
  syncSession();
  tell();
}

function finish(c) {
  c.endedAt = Date.now();
  unring(c);
  const result = c.direction === "out" ? "outgoing" : c.connectedAt || c.answered ? "incoming" : c.declined ? "declined" : "missed";
  store.history.unshift({ id: c.id, provider: c.provider, direction: c.direction || "in", result, number: c.number, name: c.name,
    at: c.created, connectedAt: c.connectedAt, endedAt: c.endedAt, duration: c.connectedAt ? Math.round((c.endedAt - c.connectedAt) / 1000) : 0 });
  store.history.length = Math.min(store.history.length, MAX_HISTORY);
  save();
  log(`${c.id} ended: ${result}${c.connectedAt ? `, ${Math.round((c.endedAt - c.connectedAt) / 1000)} s` : ""}`);
  if (result === "missed") missedNotice(c);
  setTimeout(() => calls.delete(c.id), 5000);
}

async function missedNotice(c) {
  // Voice posts its own "Missed call": do not say it twice.
  await new Promise((r) => setTimeout(r, 3000));
  const list = (await rpc("list")).items || [];
  if (list.some((n) => n.appId === `phone-webapp-${c.provider}` && /missed/i.test(`${n.summary} ${n.body}`) && Date.now() - n.time < 20000)) return;
  const r = await notify({ app: "Phone", desktopEntry: "phone-calls", icon: PHONE_ICON, title: "Missed call", body: `${display(c)} · ${providerLabel(c.provider)}`,
    actions: c.number ? [{ key: "callback", label: "Call back" }] : [], tag: `missed-${c.id}`, navigate: { view: "app", app: "phone" } });
  if (r && r.id) missedNotes.set(r.id, { number: c.number, provider: c.provider });
}
const missedNotes = new Map();

// ---- ringing ------------------------------------------------------------------------------------------------------

let ring = null;      // {id, timers, tone, toneWanted}
function ringFor(c) {
  if (c.answered || c.declined) return;                 // acted on: the app has not caught up yet
  const sig = `${c.name}|${c.number}`;
  if (ring && ring.id === c.id) { if (sig !== c.noteSig) { c.noteSig = sig; postRingNote(c); } return; }
  c.noteSig = sig;
  if (ring) return;                                     // one ring at a time; a second call waits in the list
  const quiet = callQuiet(c);
  focus.noteCall(c.number, c.id);                       // after the check: this call is the first; a second within minutes rings (#184)
  ring = { id: c.id, timers: [], tone: null, toneWanted: false };
  postRingNote(c);
  if (quiet) { log(`${c.id} rings silently: Do Not Disturb`); return; }
  const mode = ringMode();
  if (mode === "silent") { log(`${c.id} rings silently: the sound mode is silent`); return; }
  if (session) { hapticAlert("notify"); return; }           // call waiting: one buzz
  inhibit("sleep:idle", "Incoming call");
  if (dark()) spawn(path.join(PHONE_DIR, "bin/power-key"), ["wake"], { env: ENV, stdio: "ignore", detached: true }).unref();
  hapticAlert("notify");
  ring.timers.push(setInterval(() => hapticAlert("notify"), 2000));
  ring.timers.push(setTimeout(() => { if (ring && ring.id === c.id) { log("ring timed out"); stopRing(); } }, RING_MAX_MS));
  ring.timers.push(setTimeout(async () => {
    if (!ring || ring.id !== c.id || settings.callRingtone === false || mode === "vibrate") return;
    if (await audible()) { log("the app rings itself: no ringtone"); return; }
    if (!ring || ring.id !== c.id) return;
    ring.toneWanted = true;
    playTone();
  }, 1500));
}
function playTone() {
  const file = ringtoneFile();
  if (!ring || !ring.toneWanted || ring.tone || !fs.existsSync(file)) return;
  const r = ring;
  r.tone = spawn("pw-play", ["--volume", ringGain(), file], { env: ENV, stdio: "ignore" });
  r.tone.on("error", () => { r.tone = null; });
  r.tone.on("exit", () => { r.tone = null; if (ring === r && r.toneWanted) r.timers.push(setTimeout(playTone, 400)); });
}
function stopRing() {
  if (!ring) return;
  for (const t of ring.timers) { clearTimeout(t); clearInterval(t); }
  ring.toneWanted = false;
  if (ring.tone) { try { ring.tone.kill("SIGTERM"); } catch { /* gone */ } }
  ring = null;
  if (!session) uninhibit();
}
function unring(c) {
  if (c.ownNotif && c.state !== "ringing") { rpc("close", { id: c.ownNotif }); c.ownNotif = 0; }
  if (ring && ring.id === c.id) {
    stopRing();
    const next = [...calls.values()].find((x) => x.state === "ringing");
    if (next) ringFor(next);
  }
}
async function postRingNote(c) {
  const quiet = callQuiet(c);
  const r = await notify({ app: "Phone", desktopEntry: "phone-calls", icon: PHONE_ICON, title: display(c),
    body: `${providerLabel(c.provider)} · Incoming call`, urgency: quiet ? "low" : "critical", silent: quiet, resident: true,
    actions: [{ key: "decline", label: "Decline" }, { key: "answer", label: "Answer" }], tag: `call-${c.id}`,
    replaces: c.ownNotif || undefined, navigate: { view: "app", app: "phone" } });
  if (r && r.id) c.ownNotif = r.id;
  if (c.state !== "ringing" && c.ownNotif) { rpc("close", { id: c.ownNotif }); c.ownNotif = 0; }
}
// Is something already ringing out loud (the app's own ringtone)? audio_probe.py samples the output for 0.3 s.
async function audible() {
  const r = await run("python3", ["-I", "-c", "import sys; sys.path.insert(0, sys.argv[1]); import audio_probe as A; " +
    "p = A.output_peak(); print(-1 if p is None else p)", path.join(ROOT, "shell")], { timeout: 4000 });
  const p = Number(r.out);
  return Number.isFinite(p) && p > 32;
}

// ---- the call session: sound route, inhibitor, media, proximity, status bar -----------------------------------------

let session = null;   // {since, route, paused: [players], prox, proxOff, ongoing}
function inhibit(what, why) {
  return run("systemctl", ["--user", "stop", "phone-call-inhibit.service"], { timeout: 3000 }).then(() =>
    run("systemd-run", ["--user", "--collect", "-q", "--unit=phone-call-inhibit", "systemd-inhibit", `--what=${what}`,
      "--who=phone-calls", `--why=${why}`, "--mode=block", "sleep", "14400"], { timeout: 5000 }));
}
const uninhibit = () => run("systemctl", ["--user", "stop", "phone-call-inhibit.service"], { timeout: 3000 });

async function setRoute(route) {
  let ok = true;
  for (const [name, v] of route === "earpiece" ? EARPIECE : SPEAKER) {
    const r = await run("amixer", ["-q", "-c", "0", "cset", `name=${name}`, v], { timeout: 3000 });
    if (!r.ok) { ok = false; log(`amixer ${name} ${v}: ${r.err || r.code}`); }
  }
  voiceVolume(route).catch(() => {});      // only does something while a mobile call's voice path is on
  return ok;
}
async function currentRoute() {
  const p = await run("amixer", ["-c", "0", "cget", "name=Speaker Right Profile"], { timeout: 3000 });
  const r = await run("amixer", ["-c", "0", "cget", "name=Speaker Left Amp Switch"], { timeout: 3000 });
  return /: values=1/.test(p.out) || /: values=off/.test(r.out) ? "earpiece" : "speaker";
}

async function pauseMedia() {
  const l = await run("playerctl", ["-l"], { timeout: 2000 });
  const out = [];
  for (const p of l.out.split("\n").map((s) => s.trim()).filter(Boolean)) {
    const s = await run("playerctl", ["-p", p, "status"], { timeout: 2000 });
    if (s.out.trim() === "Playing") { await run("playerctl", ["-p", p, "pause"], { timeout: 2000 }); out.push(p); }
  }
  if (out.length) log(`paused ${out.join(", ")}`);
  return out;
}
let voiceWindowCached = false;

function writeCallFile() {
  const live = [...calls.values()].find((c) => LIVE.has(c.state));
  try {
    if (live) fs.writeFileSync(CALL_FILE, JSON.stringify({ since: live.connectedAt || live.created, name: display(live), state: live.state }));
    else fs.rmSync(CALL_FILE, { force: true });
  } catch { /* runtime dir */ }
}

async function syncSession() {
  const live = [...calls.values()].filter((c) => LIVE.has(c.state));
  writeCallFile();
  if (live.length && !session) {
    session = { since: Date.now(), route: defaultRoute(), paused: [], prox: null, proxOff: false, ongoing: 0 };
    const s = session;
    stopRing();
    log(`call session: sound to the ${s.route}`);
    await setRoute(s.route);
    // A call that ended during an await here has had its end below already (bug audit 2026-11-18: the inhibitor and
    // the pause came after it, so a 4 h sleep block stayed and the music stayed paused). Each step checks first.
    if (session !== s) return;
    s.inhibited = inhibit("sleep", "Call in progress");
    setTimeout(() => memdAsk({ cmd: "scan" }, 2000).catch(() => {}), 1500);   // the capture lifts the background limits
    s.paused = await pauseMedia();
    if (session !== s) { for (const p of s.paused) run("playerctl", ["-p", p, "play"], { timeout: 2000 }); return; }
    proximity();
    ongoingNotice();
  } else if (!live.length && session) {
    const s = session;
    session = null;
    log("call session over: speakers back");
    proximityStop(s);
    await setRoute("speaker");
    // after the start's inhibitor is in place (its stop and start may still be running), or it would outlive the call
    if (!ring) Promise.resolve(s.inhibited).catch(() => {}).then(() => { if (!session && !ring) uninhibit(); });
    if (s.ongoing) rpc("close", { id: s.ongoing });
    for (const p of s.paused) run("playerctl", ["-p", p, "play"], { timeout: 2000 });
    if (s.proxOff) spawn(path.join(PHONE_DIR, "bin/power-key"), ["wake"], { env: ENV, stdio: "ignore", detached: true }).unref();
  } else if (session) ongoingNotice();
}

async function ongoingNotice() {
  const s = session;
  const c = [...calls.values()].find((x) => LIVE.has(x.state));
  if (!s || !c) return;
  const acts = [];
  if (c.caps.hangup) acts.push({ key: "hangup", label: "End" });
  acts.push(s.route === "earpiece" ? { key: "speaker", label: "Speaker" } : { key: "earpiece", label: "Earpiece" });
  acts.push(c.muted ? { key: "unmute", label: "Unmute" } : { key: "mute", label: "Mute" });
  const r = await notify({ app: "Phone", desktopEntry: "phone-calls", icon: PHONE_ICON, title: display(c),
    body: `${providerLabel(c.provider)} · ${c.state === "dialing" ? "Calling" : c.state === "held" ? "On hold" : "On a call"}`,
    urgency: "low", silent: true, resident: true, actions: acts, tag: "call-ongoing", replaces: s.ongoing || undefined,
    navigate: { view: "app", app: "phone" } });
  if (r && r.id && session === s) s.ongoing = r.id;
}

async function setSessionRoute(to) {
  if (!session) return { ok: false, error: "no call" };
  if (!(await setRoute(to))) return { ok: false, error: "could not switch the sound" };
  session.route = to;
  log(`sound to the ${to}`);
  if (to === "earpiece") proximity(); else proximityStop(session);
  ongoingNotice();
  tell();
  return { ok: true, route: to };
}

// Proximity (iio-sensor-proxy, claimed only during an earpiece call): at the ear the phone locks and the panel goes
// off, as Android's proximity wake lock does; away from the ear it comes back on the lock screen's call card, which has
// every call control. Locking keeps a cheek from pressing anything; the lock screen needs no PIN for the call.
function proximity() {
  const s = session;
  if (!s || s.prox || s.route !== "earpiece" || settings.callProximity === false) return;
  let p;
  try { p = spawn("monitor-sensor", ["--proximity"], { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); } catch { return; }
  s.prox = p;
  let timer = null;
  p.stdout.on("data", (d) => {
    const m = String(d).match(/(?:near: |changed: )(\d)/g);
    if (!m) return;
    const near = m[m.length - 1].endsWith("1");
    clearTimeout(timer);
    timer = setTimeout(() => onProximity(s, near), near ? 300 : 150);
  });
  p.on("error", () => { if (s.prox === p) s.prox = null; });
  p.on("exit", () => { if (s.prox === p) s.prox = null; });
}
async function onProximity(s, near) {
  if (session !== s) return;
  if (near && !dark() && s.route === "earpiece") {
    s.proxOff = true;
    log("proximity near: lock, panel off");
    await fetch("http://127.0.0.1:7777/api/lock", { method: "POST", headers: apiHeaders(), body: "{}" }).catch(() => {});
    await run(HYPR, ["dpms", "off"], { timeout: 4000 });
  } else if (!near && s.proxOff) {
    s.proxOff = false;
    log("proximity far: panel on");
    spawn(path.join(PHONE_DIR, "bin/power-key"), ["wake"], { env: ENV, stdio: "ignore", detached: true }).unref();
  }
}
function proximityStop(s) {
  if (s && s.prox) { try { s.prox.kill("SIGTERM"); } catch { /* gone */ } s.prox = null; }
}

// ---- actions ------------------------------------------------------------------------------------------------------

function pick(id, want) {
  if (id) return calls.get(String(id)) || null;
  const list = [...calls.values()].filter((c) => c.state !== "ended");
  return want === "ringing" ? list.find((c) => c.state === "ringing") || null
    : list.find((c) => LIVE.has(c.state)) || list.find((c) => c.state === "ringing") || null;
}

async function pipewireMute(on) {
  const r = await run("pactl", ["-f", "json", "list", "source-outputs"], { timeout: 4000 });
  let list = [];
  try { list = JSON.parse(r.out); } catch { return false; }
  const ours = list.filter((o) => /chrom/i.test(String(o.properties?.["application.process.binary"] || o.properties?.["application.name"] || "")));
  for (const o of ours) await run("pactl", ["set-source-output-mute", String(o.index), on ? "1" : "0"], { timeout: 3000 });
  return ours.length > 0;
}

async function act(action, b) {
  const c = pick(b.id, action === "answer" || action === "decline" ? "ringing" : "live");
  if (!c) return { ok: false, error: "no call" };
  const p = providers.get(c.provider);
  if (!p) return { ok: false, error: "the call's app is gone" };
  if (action === "answer" || action === "decline") {
    if (c.state !== "ringing") return { ok: false, error: "the call is not ringing" };
    if (action === "decline") c.declined = true; else c.answered = true;
    unring(c);
    const r = await p.act(c, action);
    if (!r.ok) { c.answered = c.declined = false; c.noteSig = ""; ringFor(c); }      // it did not reach the app: ring on
    if (action === "decline" && r.ok && c.source !== "page" && !p.external) update(c, { state: "ended" });
    if (action === "answer" && !locked()) showCallScreen();
    log(`${action} ${c.id}: ${r.ok ? "ok" : r.error}`);
    tell();
    return { ...r, id: c.id };
  }
  if (action === "hangup") {
    const r = c.caps.hangup || p.external ? await p.act(c, "hangup") : { ok: false, error: `End the call in ${providerLabel(c.provider)}.` };
    if (r.ok && p.external === undefined && c.source !== "page") update(c, { state: "ended" });
    return { ...r, id: c.id };
  }
  if (action === "mute") {
    const on = b.on !== undefined ? !!b.on : !c.muted;
    let r = c.caps.mute && (c.source === "page" || p.external) ? await p.act(c, "mute", on) : { ok: false };
    if (!r.ok && c.provider === "voice") r = { ok: await pipewireMute(on) };
    if (r.ok) { c.muted = on; ongoingNotice(); tell(); }
    return { ...r, id: c.id, muted: c.muted };
  }
  if (action === "hold") {
    if (!c.caps.hold) return { ok: false, error: "hold is not available for this call" };
    const on = b.on !== undefined ? !!b.on : !c.held;
    return { ...(await p.act(c, "hold", on)), id: c.id };
  }
  if (action === "dtmf") {
    const d = String(b.digits || "");
    if (!/^[0-9*#]{1,32}$/.test(d)) return { ok: false, error: "digits are 0-9, * and #" };
    if (!c.caps.dtmf) return { ok: false, error: "the keypad is not available for this call" };
    return { ...(await p.act(c, "dtmf", d)), id: c.id };
  }
  return { ok: false, error: "unknown action" };
}

async function dial(b) {
  const number = digits(b.number);
  if (!/^\+?[\d*#]{2,20}$/.test(number)) return { ok: false, error: "not a phone number" };
  // No provider can carry an emergency call on this phone (docs/MODEM.md "Call audio", Google Voice does not connect
  // them): say so at once, instead of a call that seems to go through with no voice (cellular.mjs isEmergency).
  if (isEmergency(number)) { log("emergency number refused"); return { ok: false, code: "emergency", error: emergencyWhy() + " Use another phone, or ask someone nearby to call." }; }
  // The Phone app is the SIM's dialer (owner 2026-11-27): a call with no provider named goes over the mobile network,
  // never quietly through Google Voice. Other calling apps place their own calls (Voice from its page, where the bridge
  // reports them, so they still ring here and land in Recents), and a provider named here (Recents calling back a Voice
  // call, a missed-call notification) is used as asked.
  const pid = b.provider || "cellular";
  const p = providers.get(pid);
  if (!p || !p.canDial()) {
    if (pid !== "cellular") return { ok: false, code: "provider", error: `${p ? p.label : "That app"} can't place calls right now` };
    return { ok: false, code: "no-mobile", error: p ? "No mobile network right now" : "No SIM card. Calls from the Phone app go over your SIM" };
  }
  const r = await p.dial(number);
  if (!r.ok) return r;
  const c = create(pid, { key: r.key ?? null, direction: "out", source: "dial", number,
    name: b.name || nameFor(number), caps: { answer: false, decline: false, hangup: r.via === "page" || r.via === "modem" || !!p.external, mute: r.via !== "modem", hold: false, dtmf: false } });
  update(c, { state: "dialing" });
  // A call that never comes up (no Voice page, a page that did not press Call) is dropped after 45 s.
  setTimeout(() => { if (c.state === "dialing" && Date.now() - c.created >= 44000) { log(`${c.id} never connected`); update(c, { state: "ended" }); } }, 45000);
  if (!locked()) showCallScreen();
  return { ok: true, id: c.id, via: r.via };
}

async function showCallScreen() {
  await run(HYPR, ["home"], { timeout: 4000 });
  broadcast({ type: "navigate", view: "app", app: "phone" });
}

// ---- Google Voice sources -----------------------------------------------------------------------------------------

const voiceCalls = () => [...calls.values()].filter((c) => c.provider === "voice" && c.state !== "ended");

// The page's report (voice-call.js through bg.js): {state: none|ringing|dialing|active, direction, name, number,
// muted, held, caps, signedIn, tab, gone?, error?}.
function voiceReport(b) {
  voiceBridge = { at: b.gone ? 0 : Date.now(), signedIn: !!b.signedIn, error: String(b.error || "").slice(0, 80) };
  if (b.error) log(`voice page: ${voiceBridge.error}`);
  const st = String(b.state || "none");
  const caps = b.caps && typeof b.caps === "object" ? { answer: !!b.caps.answer, decline: !!b.caps.decline, hangup: !!b.caps.hangup,
    mute: !!b.caps.mute, hold: !!b.caps.hold, dtmf: !!b.caps.dtmf } : undefined;
  const f = { name: String(b.name || "").slice(0, 60), number: String(b.number || "").slice(0, 30), muted: !!b.muted, held: !!b.held, caps };
  const vc = voiceCalls();
  let c = vc.find((x) => x.source === "page");
  if (st === "none") {
    if (c) update(c, { state: "ended" });
    return { ok: true };
  }
  if (!c) {
    // adopt what the fallbacks made: the notification's ringing call, the capture's call, or an outgoing dial
    c = (st === "ringing" ? vc.find((x) => x.state === "ringing") : vc.find((x) => LIVE.has(x.state)) || vc.find((x) => x.state === "ringing")) || null;
    if (c) c.source = "page";
    else c = create("voice", { source: "page", direction: st === "ringing" ? "in" : b.direction === "out" ? "out" : "in" });
  }
  const to = st === "ringing" ? "ringing" : st === "dialing" ? "dialing" : b.held ? "held" : "active";
  update(c, { ...f, state: to, direction: st === "ringing" ? "in" : undefined });
  return { ok: true, id: c.id };
}

// Voice's notification that notifyd marked as a call: wait for the page a moment, else ring from the notification.
function voiceNotification(n) {
  const go = () => {
    const vc = voiceCalls();
    const ringing = vc.find((x) => x.state === "ringing");
    if (ringing) { ringing.notif = ringing.notif || n.id; return; }
    if (vc.some((x) => LIVE.has(x.state))) return;
    if (!vc.length || !vc.some((x) => x.notif === n.id)) {
      const c = create("voice", { source: "notification", direction: "in", notif: n.id,
        caps: { answer: true, decline: true, hangup: false, mute: true, hold: false, dtmf: false } });
      const generic = /^incoming (voice |video )?call$/i.test(String(n.summary || "").trim());
      update(c, { state: "ringing", name: generic ? "" : String(n.summary || "").slice(0, 60), number: generic ? String(n.body || "").split("\n")[0].slice(0, 30) : "" });
    }
  };
  if (bridgeAlive() && voiceBridge.signedIn) setTimeout(go, 2500); else go();
}

// Capture fallback: Chromium records while the Voice window is open and no Voice call is live.
async function voiceWindow() {
  const r = await run("hyprctl", ["-j", "clients"], { timeout: 3000 });
  try { voiceWindowCached = JSON.parse(r.out).some((c) => (c.class || "").toLowerCase() === VOICE_CLASS && c.mapped !== false); }
  catch { voiceWindowCached = false; }
  return voiceWindowCached;
}
async function captureFromBrowser() {
  const r = await run("pactl", ["-f", "json", "list", "source-outputs"], { timeout: 4000 });
  let list = [];
  try { list = JSON.parse(r.out); } catch { return false; }
  return list.some((o) => /chrom/i.test(String(o.properties?.["application.process.binary"] || "")) || /chrom/i.test(String(o.properties?.["application.name"] || "")));
}
let checking = false, again = false;
async function checkCapture() {
  if (checking) { again = true; return; }
  checking = true;
  try {
    do {
      again = false;
      const cap = (await captureFromBrowser()) && (await voiceWindow());
      const vc = voiceCalls();
      if (cap && !vc.some((x) => LIVE.has(x.state))) {
        const r = vc.find((x) => x.state === "ringing" && x.source !== "page");
        const c = r || create("voice", { source: "capture", direction: "", caps: { answer: false, decline: false, hangup: false, mute: true, hold: false, dtmf: false } });
        if (r) r.source = "capture";
        update(c, { state: "active" });
      } else if (!cap) {
        for (const c of vc.filter((x) => x.source === "capture")) update(c, { state: "ended" });
      }
    } while (again);
  } finally { checking = false; }
}
let debounce = null;
const checkSoon = () => { clearTimeout(debounce); debounce = setTimeout(() => checkCapture().catch((e) => log("capture", e.message)), 300); };
function watchPipewire() {
  let p;
  try { p = spawn("pactl", ["subscribe"], { env: ENV, stdio: ["ignore", "pipe", "ignore"] }); }
  catch { setTimeout(watchPipewire, 30000); return; }
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (/'(new|remove)' on source-output/.test(line)) checkSoon();
    }
  });
  p.on("error", () => {});
  p.on("close", () => setTimeout(watchPipewire, 10000));
}
// A server restart mid-call loses the state: look once, and put the speakers back if no call runs.
setTimeout(async () => {
  await checkCapture().catch(() => {});
  if (!session && (await currentRoute()) === "earpiece") { log("no call: speakers back on"); await setRoute("speaker"); }
  if (!session) try { fs.rmSync(CALL_FILE, { force: true }); } catch { /* none */ }
}, 4000);
watchPipewire();

// ---- external providers -------------------------------------------------------------------------------------------

function providerReport(b) {
  const pid = String(b.provider || "");
  if (!/^[a-z][a-z0-9-]{1,23}$/.test(pid) || pid === "voice") return { ok: false, error: "bad provider id" };
  if (!providers.has(pid)) providers.set(pid, external(pid, String(b.label || pid).slice(0, 40), !!b.canDial));
  const key = String(b.callId || "");
  if (!key) return { ok: false, error: "callId is required" };
  const st = String(b.state || "");
  if (!["ringing", "dialing", "active", "held", "ended"].includes(st)) return { ok: false, error: "state is ringing, dialing, active, held or ended" };
  let c = [...calls.values()].find((x) => x.provider === pid && x.key === key && x.state !== "ended");
  if (!c) {
    if (st === "ended") return { ok: true };
    c = create(pid, { key, source: "provider", direction: b.direction === "out" ? "out" : "in" });
  }
  const caps = { answer: true, decline: true, hangup: true, mute: true, hold: true, dtmf: true, ...(b.caps || {}) };
  update(c, { state: st, number: String(b.number || "").slice(0, 30), name: String(b.name || "").slice(0, 60), muted: b.muted, held: b.held, caps });
  return { ok: true, id: c.id };
}

// ---- contacts and favourites --------------------------------------------------------------------------------------

// The address book is shell/contacts.mjs (kept on the phone; evolution-data-server was only imported from once).
// Favourites are contacts with a favourite flag; the {name, number} list the framework used to keep moves there once.
const contacts = async () => book.all().filter((c) => c.phones.length).map((c) => ({ id: c.id, name: c.name, photo: c.photo, phones: c.phones }));
const nameFor = (number) => book.nameFor(number);
if (store.favorites.length) { book.migrateFavorites(store.favorites); store.favorites = []; save(); }

// ---- events and routes --------------------------------------------------------------------------------------------

export function observe(ev) {
  if (!ev || typeof ev.type !== "string") return;
  if (ev.type === "notification" && ev.n && ev.n.call && ev.n.appId === "phone-webapp-voice") voiceNotification(ev.n);
  else if (ev.type === "notification-closed") {
    for (const c of calls.values()) {
      if (c.notif === ev.id && c.source === "notification" && c.state === "ringing") {
        // Answered from its button: the notification goes, the call comes up as a capture within a few seconds.
        if (c.answered) setTimeout(() => { if (c.state === "ringing") update(c, { state: "ended" }); }, 10000);
        else update(c, { state: "ended" });
      }
      if (c.ownNotif === ev.id) c.ownNotif = 0;
    }
    if (session && session.ongoing === ev.id) session.ongoing = 0;
    missedNotes.delete(ev.id);
  } else if (ev.type === "notification-invoked") {
    const own = [...calls.values()].find((c) => c.ownNotif === ev.id);
    if (own && (ev.key === "answer" || ev.key === "decline")) act(ev.key, { id: own.id });
    else if (session && ev.id === session.ongoing) {
      if (ev.key === "speaker" || ev.key === "earpiece") setSessionRoute(ev.key);
      else if (ev.key === "hangup") act("hangup", {});
      else if (ev.key === "mute" || ev.key === "unmute") act("mute", { on: ev.key === "mute" });
    } else if (missedNotes.has(ev.id) && ev.key === "callback" && !locked()) {
      const m = missedNotes.get(ev.id);
      dial({ number: m.number, provider: m.provider });
    }
  }
}

export async function handle(p, method, b) {
  if (!p.startsWith("/api/calls")) return undefined;
  const post = method === "POST";
  switch (p) {
    case "/api/calls": return state();
    case "/api/calls/answer": case "/api/calls/decline": case "/api/calls/hangup": case "/api/calls/mute":
    case "/api/calls/hold": case "/api/calls/dtmf":
      return post ? act(p.slice(11), b) : undefined;
    case "/api/calls/route": {
      if (!post) return undefined;
      const to = b.route === "speaker" ? "speaker" : b.route === "earpiece" ? "earpiece" : null;
      if (!to) return { ok: false, error: "route is earpiece or speaker" };
      if (b.default === true) { settings.callRoute = to; saveSettings(); }
      if (!session) { tell(); return { ok: b.default === true, route: to, error: b.default === true ? undefined : "no call" }; }
      return setSessionRoute(to);
    }
    case "/api/calls/dial": return post ? dial(b) : undefined;
    case "/api/calls/show": return post ? (showCallScreen(), { ok: true }) : undefined;
    case "/api/calls/history": return { ok: true, seenAt: store.seenAt || 0, items: store.history.map((h) => { const c = book.lookup(h.number); return { ...h, name: (c && c.name) || h.name || "", contactId: c ? c.id : "", providerLabel: providerLabel(h.provider) }; }) };
    case "/api/calls/history/seen": {
      if (!post) return undefined;
      store.seenAt = Date.now();
      save();
      return { ok: true, seenAt: store.seenAt };
    }
    case "/api/calls/history/delete": {
      if (!post) return undefined;
      if (b.all === true) store.history = [];
      else store.history = store.history.filter((h) => h.id !== b.id);
      save();
      return { ok: true };
    }
    case "/api/calls/favorites": {
      if (post) {
        if (b.add && digits(b.add.number)) book.setFavorite(digits(b.add.number), true, String(b.add.name || "").slice(0, 60));
        if (b.remove) { const c = book.lookup(b.remove); if (c) book.setFavorite(c.phones[0].number, false); }
      }
      return { ok: true, items: book.favorites() };
    }
    case "/api/calls/contacts": return { ok: true, items: await contacts() };
    case "/api/calls/provider/voice": return post ? voiceReport(b) : undefined;
    case "/api/calls/provider/register": {
      if (!post) return undefined;
      const pid = String(b.provider || "");
      if (!/^[a-z][a-z0-9-]{1,23}$/.test(pid) || pid === "voice") return { ok: false, error: "bad provider id" };
      providers.set(pid, external(pid, String(b.label || pid).slice(0, 40), !!b.canDial));
      tell();
      return { ok: true };
    }
    case "/api/calls/provider/unregister": {
      if (!post || b.provider === "voice") return undefined;
      for (const c of calls.values()) if (c.provider === b.provider && c.state !== "ended") update(c, { state: "ended" });
      providers.delete(String(b.provider || ""));
      tell();
      return { ok: true };
    }
    case "/api/calls/provider/report": return post ? providerReport(b) : undefined;
  }
  return undefined;
}
