// Location permissions per app, the way iOS and Android do it (docs/GPS.md "Permissions").
//
// The first time an app wants the location, the phone asks once: Allow while using the app, Allow once, or
// Don't allow, with a Precise switch (off = approximate, about 3 km). The answer is kept per app and can be
// changed in Settings > Location. The built-in apps (Weather, Camera geotags) share one
// answer, given in Setup or at the first ask; each can still be changed alone later. System services (time zone,
// the status bar and lock screen temperature, the assistant and agents' get_location) follow the Location switch only, like iOS "System Services".
//
// Apps:  built-in ids (weather, camera); "web:<origin>" (sites in Chromium, through the
//        browser extension's geolocation shim); "gc:<desktop id>" (GeoClue clients, through phone-location-agent).
// Store: ~/.local/share/phone/location-apps.json {builtins: "allow"|"deny"|null, builtinsPrecise, apps:{id:{name, kind,
//        access: "while"|"deny", precise, at, lastUsed}}}. "Allow once" lives in memory only: it lasts while the app
//        keeps using the location and ends 10 minutes after its last use (or an hour after the answer).
// Asks:  ask() broadcasts {type:"location-ask", ask:{id, app, name, kind, builtin, precise}} (shell/ui/location-ask.js
//        draws the sheet on the overlay) and waits for POST /api/location/answer {id, choice, precise} or the timeout.
//        A timeout is "not now": nothing is remembered and the app is asked again next time.
// Idle cost: none. Nothing runs between requests; asks have one timer each while they wait.

import path from "node:path";
import fs from "node:fs";
import { STATE_DIR, readJSON, broadcast } from "./util.mjs";

const FILE = path.join(STATE_DIR, "location-apps.json");
// Maps is Google Maps (apps/google-maps), a web app: it asks as "web:https://www.google.com" like any site.
export const BUILTIN = { weather: "Weather", camera: "Camera" };
const ONCE_IDLE_MS = 10 * 60 * 1000, ONCE_MAX_MS = 60 * 60 * 1000;
const ASK_MS = 45 * 1000;

let store = load();
function load() {
  const s = readJSON(FILE, {});
  return { builtins: s.builtins === "allow" || s.builtins === "deny" ? s.builtins : null, builtinsPrecise: s.builtinsPrecise !== false,
    apps: s.apps && typeof s.apps === "object" ? s.apps : {} };
}
function save() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error(`location: ${e.message}`); }
}

const once = new Map();          // app id -> {precise, at, last}
const asks = new Map();          // ask id -> {id, app, name, kind, builtin, precise, at, waiters: [resolve], timer}
let askSeq = 0;

export const isBuiltin = (id) => Object.hasOwn(BUILTIN, id);
const kindOf = (id) => isBuiltin(id) ? "builtin" : id.startsWith("web:") ? "web" : id.startsWith("gc:") ? "geoclue" : "app";
// A readable name for an app id: built-in names, a site's host, a GeoClue app's .desktop Name.
export function nameOf(id, given) {
  if (isBuiltin(id)) return BUILTIN[id];
  if (store.apps[id]?.name) return store.apps[id].name;
  if (given) return String(given).slice(0, 60);
  if (id.startsWith("web:")) { try { return new URL(id.slice(4)).host; } catch { return id.slice(4); } }
  if (id.startsWith("gc:")) return desktopName(id.slice(3)) || id.slice(3);
  return id;
}
function desktopName(did) {
  for (const d of ["/usr/share/applications", "/usr/local/share/applications", path.join(process.env.HOME || "", ".local/share/applications")]) {
    try {
      const m = /^Name=(.+)$/m.exec(fs.readFileSync(path.join(d, did.replace(/[^\w.-]/g, "") + ".desktop"), "utf8"));
      if (m) return m[1].trim();
    } catch { /* next */ }
  }
  return "";
}

// What the app may do now: {state: "allow"|"deny"|"ask", precise, how: "while"|"once"|"deny"|"builtins"|null}.
export function decide(id) {
  const a = store.apps[id];
  if (a && (a.access === "while" || a.access === "deny")) return { state: a.access === "while" ? "allow" : "deny", precise: a.precise !== false, how: a.access };
  const o = once.get(id);
  if (o) {
    const now = Date.now();
    if (now - o.last < ONCE_IDLE_MS && now - o.at < ONCE_MAX_MS) return { state: "allow", precise: o.precise, how: "once" };
    once.delete(id);
  }
  if (isBuiltin(id) && store.builtins) return { state: store.builtins, precise: store.builtinsPrecise, how: "builtins" };
  return { state: "ask", precise: true, how: null };
}

// Note a use (Settings shows "Used 5 min ago"; an "Allow once" stays alive while used).
const usedAt = new Map();
export function used(id) {
  const now = Date.now();
  usedAt.set(id, now);
  const o = once.get(id); if (o) o.last = now;
  const a = store.apps[id];
  if (a && now - (a.lastUsed || 0) > 60000) { a.lastUsed = now; save(); }
}

// May app `id` have the location? Asks when it has not decided yet (unless ask is false: then "ask" counts as no).
// -> {allowed, precise, how}
export async function check(id, { name, ask: mayAsk = true, timeoutMs = ASK_MS } = {}) {
  let d = decide(id);
  if (d.state === "ask" && mayAsk) d = await ask(id, name, timeoutMs);
  const allowed = d.state === "allow";
  if (allowed) used(id);
  return { allowed, precise: !!d.precise, how: d.how };
}

// Ask the owner (one sheet per app at a time; callers that ask for the same app share it).
export function ask(id, name, timeoutMs = ASK_MS) {
  for (const a of asks.values()) if (a.app === id || (isBuiltin(id) && a.builtin)) return new Promise((r) => a.waiters.push(r));
  const a = { id: `la${Date.now().toString(36)}${++askSeq}`, app: id, name: nameOf(id, name), kind: kindOf(id), builtin: isBuiltin(id),
    precise: true, at: Date.now(), waiters: [] };
  if (a.builtin) a.apps = Object.values(BUILTIN);
  asks.set(a.id, a);
  const p = new Promise((r) => a.waiters.push(r));
  a.timer = setTimeout(() => finish(a, null), timeoutMs);
  console.log(`location: asking about ${a.builtin ? "the built-in apps" : id}`);
  broadcast({ type: "location-ask", ask: publicAsk(a) });
  return p;
}
const publicAsk = (a) => ({ id: a.id, app: a.app, name: a.name, kind: a.kind, builtin: a.builtin, apps: a.apps, precise: a.precise, at: a.at });
export const pendingAsks = () => [...asks.values()].map(publicAsk);

function finish(a, choice, precise = true) {
  if (!asks.delete(a.id)) return;
  clearTimeout(a.timer);
  let d;
  if (!choice) d = { state: "ask", precise: true, how: null };            // not answered: ask again next time
  else {
    remember(a.app, choice, precise, a.name);
    d = choice === "deny" ? { state: "deny", precise: false, how: "deny" } : { state: "allow", precise: !!precise, how: choice };
  }
  console.log(`location: ${a.builtin ? "built-in apps" : a.app}: ${choice || "no answer"}${choice && choice !== "deny" ? (precise ? ", precise" : ", approximate") : ""}`);
  broadcast({ type: "location-ask", done: a.id, choice });
  for (const w of a.waiters) w(d);
}

// POST /api/location/answer {id, choice: "while"|"once"|"deny", precise}
export function answer(askId, choice, precise) {
  const a = asks.get(askId);
  if (!a) return { ok: false, error: "that question is no longer open" };
  if (!["while", "once", "deny"].includes(choice)) return { ok: false, error: "choice must be while, once or deny" };
  finish(a, choice, precise !== false);
  return { ok: true };
}

function remember(id, choice, precise, name) {
  if (isBuiltin(id) && choice !== "once") {
    // The one answer for all built-in apps (Setup, or the first ask from one of them).
    store.builtins = choice === "deny" ? "deny" : "allow";
    store.builtinsPrecise = precise !== false;
    save();
    return;
  }
  if (choice === "once") { once.set(id, { precise: precise !== false, at: Date.now(), last: Date.now() }); return; }
  store.apps[id] = { ...(store.apps[id] || {}), name: nameOf(id, name), kind: kindOf(id), access: choice, precise: precise !== false, at: Date.now() };
  save();
}

// Settings and Setup.
// set(id, {access: "while"|"deny"|"ask", precise}); id "builtins" sets the shared built-in answer.
export function set(id, { access, precise } = {}) {
  if (id === "builtins") {
    if (access === "while" || access === "allow") store.builtins = "allow";
    else if (access === "deny") store.builtins = "deny";
    else if (access === "ask") store.builtins = null;
    if (typeof precise === "boolean") store.builtinsPrecise = precise;
    save();
    return { ok: true };
  }
  if (typeof id !== "string" || !id || id.length > 300) return { ok: false, error: "app id needed" };
  if (access === "ask") { delete store.apps[id]; once.delete(id); save(); return { ok: true }; }
  const cur = store.apps[id] || {};
  if (access && access !== "while" && access !== "deny") return { ok: false, error: "access must be while, deny or ask" };
  const d = decide(id);
  store.apps[id] = { ...cur, name: nameOf(id), kind: kindOf(id), access: access || cur.access || (d.state === "deny" ? "deny" : "while"),
    precise: typeof precise === "boolean" ? precise : cur.precise ?? d.precise, at: Date.now() };
  once.delete(id);
  save();
  return { ok: true };
}

// Every app Settings should list: the built-in ones, then the others that asked, newest use first.
export function list() {
  const row = (id) => {
    const d = decide(id), a = store.apps[id] || {};
    return { id, name: nameOf(id), kind: kindOf(id), access: d.how === "once" ? "once" : d.state === "ask" ? "ask" : d.state === "allow" ? "while" : "deny",
      precise: d.precise, own: !!(store.apps[id] && store.apps[id].access), lastUsed: usedAt.get(id) || a.lastUsed || null };
  };
  const built = Object.keys(BUILTIN).map(row);
  const others = Object.keys(store.apps).filter((id) => !isBuiltin(id)).map(row);
  for (const id of once.keys()) if (!isBuiltin(id) && !store.apps[id]) others.push(row(id));
  others.sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0));
  return { builtins: store.builtins, builtinsPrecise: store.builtinsPrecise, apps: [...built, ...others] };
}

// Approximate location (Precise off): the centre of a cell about 3 km across, so the answer does not move with
// small steps and cannot be averaged back to the real spot. Accuracy says so.
export function approx(pos) {
  if (!pos || !Number.isFinite(pos.lat) || !Number.isFinite(pos.lon)) return pos;
  const step = 0.03;                                         // about 3.3 km of latitude
  const lat = (Math.floor(pos.lat / step) + 0.5) * step;
  const lonStep = step / Math.max(0.2, Math.cos(lat * Math.PI / 180));
  const lon = (Math.floor(pos.lon / lonStep) + 0.5) * lonStep;
  return { ...pos, lat: Math.round(lat * 1e4) / 1e4, lon: Math.round(lon * 1e4) / 1e4, accuracy_m: Math.max(3000, pos.accuracy_m || 0), approx: true, precise: false };
}

// The app behind a request from one of our own pages: /apps/<id>/ in the Referer, or the X-Phone-App header
// (scripts, agents). Unknown callers are "system" (the shell itself, phone-tools: Location switch only).
export function appFromReq(req) {
  const h = req?.headers || {};
  const x = typeof h["x-phone-app"] === "string" ? h["x-phone-app"].trim() : "";
  if (/^[a-z][\w.-]{0,40}$/i.test(x)) return x.toLowerCase();
  const m = /^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/apps\/([a-z][\w-]*)\//i.exec(h.referer || "");
  return m ? m[1].toLowerCase() : "system";
}
