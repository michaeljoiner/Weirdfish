// Notification permission for web sites and web apps, asked on the phone's own sheet (owner 2026-11-25: "sites can ask
// for notification permission through the phone's own permission sheet"). Built like app-access.mjs and
// location-perm.mjs.
//
// A page in the phone browser or a web app calls Notification.requestPermission() (or subscribes to push). The
// extension's shim (config/chromium-webapp/notify.js, through bg.js) asks POST /api/web-notify/ask {origin, path}
// instead of letting Chromium show its own Block / Allow bar. The owner's answer is kept per site (the origin) in
// STATE_DIR/web-notify.json; the first ask shows the sheet (shell/ui/web-notify-ask.js on the overlay page: Allow or
// Don't allow), later ones are answered from the file. The extension then sets Chromium's own content setting for
// that origin to match (chrome.contentSettings), so the page's Notification.permission, service worker notifications
// and push all follow it. Settings > Privacy > Website notifications changes or forgets an answer (set()); the server tells
// the running browser (bar socket {notify}), and the bar reads the whole list at each start (GET /api/web-notify/sites).
//
//   check(origin, {name})   -> {state: "granted"|"denied"|"default"}  ("default": no answer in 45 s, asked again next time)
//   answer(id, choice)      the sheet: "allow" | "deny"
//   set(origin, access)     Settings: "allow" | "deny" | "ask" (forget)
//   list()                  -> {ok, sites: [{origin, host, name, access, at}]}
// Events: {type: "web-notify-ask", ask: {id, origin, host, name}} and {type: "web-notify-ask", done: id, choice}.
// Idle cost: none; one timer exists only while a sheet is up.
import path from "node:path";
import fs from "node:fs";
import { STATE_DIR, readJSON, broadcast } from "./util.mjs";

const FILE = path.join(STATE_DIR, "web-notify.json");
const ASK_MS = 45 * 1000;

let store = load();
function load() {
  const s = readJSON(FILE, {});
  return { sites: s && s.sites && typeof s.sites === "object" ? s.sites : {} };
}
function save() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error(`web-notify: ${e.message}`); }
}

// An http(s) origin as Chromium names it ("https://example.com", with a port only when it is not the default), or "".
export function originOf(text) {
  try { const u = new URL(String(text || "")); return /^https?:$/.test(u.protocol) && u.hostname ? u.origin : ""; } catch { return ""; }
}
const hostOf = (origin) => { try { return new URL(origin).host.replace(/^www\./, ""); } catch { return origin; } };
const stateOf = (access) => (access === "allow" ? "granted" : access === "deny" ? "denied" : "default");

const asks = new Map();          // ask id -> {id, origin, name, at, waiters, timer}
let askSeq = 0;
const publicAsk = (a) => ({ id: a.id, origin: a.origin, host: hostOf(a.origin), name: a.name, app: a.app, at: a.at });
export const pendingAsks = () => [...asks.values()].map(publicAsk);
export const decide = (origin) => (store.sites[origin] && store.sites[origin].access) || "ask";

// May this site show notifications? Asks the owner the first time. name: the web app's name when the site is one.
export async function check(origin, { name, app, timeoutMs = ASK_MS } = {}) {
  const o = originOf(origin);
  if (!o) return { ok: false, state: "denied", error: "origin needed" };
  let d = decide(o);
  if (d === "ask") d = (await ask(o, name, app, timeoutMs)) || "ask";
  return { ok: true, state: stateOf(d) };
}

// One sheet per site at a time; callers for the same site share it. Resolves with the choice, or null on the timeout.
function ask(origin, name, app, timeoutMs) {
  for (const a of asks.values()) if (a.origin === origin) return new Promise((r) => a.waiters.push(r));
  const a = { id: `wn${Date.now().toString(36)}${++askSeq}`, origin, name: String(name || "").slice(0, 60) || hostOf(origin), app: app || "", at: Date.now(), waiters: [] };
  asks.set(a.id, a);
  const p = new Promise((r) => a.waiters.push(r));
  a.timer = setTimeout(() => finish(a, null), timeoutMs);
  console.log(`web-notify: asking about ${origin}`);
  broadcast({ type: "web-notify-ask", ask: publicAsk(a) });
  return p;
}

function finish(a, choice) {
  if (!asks.delete(a.id)) return;
  clearTimeout(a.timer);
  if (choice) {
    store.sites[a.origin] = { access: choice, name: a.name, at: Date.now(), ...(appIdOk(a.app) ? { app: a.app } : {}) };
    save();
  }
  console.log(`web-notify: ${a.origin}: ${choice || "no answer"}`);
  broadcast({ type: "web-notify-ask", done: a.id, choice });
  for (const w of a.waiters) w(choice);
}

// POST /api/web-notify/answer {id, choice}
export function answer(askId, choice) {
  const a = asks.get(askId);
  if (!a) return { ok: false, error: "that question is no longer open" };
  if (choice !== "allow" && choice !== "deny") return { ok: false, error: "choice must be allow or deny" };
  finish(a, choice);
  return { ok: true };
}

// Settings: "allow" | "deny" keep the answer, "ask" forgets it (the site asks again).
export function set(origin, access, name) {
  const o = originOf(origin);
  if (!o) return { ok: false, error: "origin needed" };
  if (access === "ask") delete store.sites[o];
  else if (access === "allow" || access === "deny") {
    const was = store.sites[o] || {};
    store.sites[o] = { access, name: was.name || String(name || "").slice(0, 60) || hostOf(o), at: Date.now(), ...(appIdOk(was.app) ? { app: was.app } : {}) };
  } else return { ok: false, error: "access must be allow, deny or ask" };
  save();
  return { ok: true };
}

// The web app a site belongs to (its id in apps/), kept with the answer since board #5; answers from before that are
// matched now through appFor(origin) (server.mjs passes webapps.webappForUrl). appId is the name its notifications
// carry in notifyd ("phone-webapp-<id>", notifications.mjs webappIdOf), for the per-site page's notification switches.
const appIdOk = (id) => typeof id === "string" && /^[a-z0-9][a-z0-9-]{0,62}$/.test(id);
export function list({ appFor } = {}) {
  const appOf = (origin, s) => {
    if (appIdOk(s.app)) return s.app;
    try { const id = appFor ? appFor(origin) : ""; return appIdOk(id) ? id : ""; } catch { return ""; }
  };
  return { ok: true, sites: Object.entries(store.sites).map(([origin, s]) => {
    const app = appOf(origin, s);
    return { origin, host: hostOf(origin), name: s.name || hostOf(origin), access: s.access, at: s.at || 0, app, appId: app ? `phone-webapp-${app}` : "" };
  }).sort((a, b) => a.name.localeCompare(b.name)) };
}
// What the extension applies to Chromium: {origin: "allow"|"deny"}.
export const rules = () => Object.fromEntries(Object.entries(store.sites).map(([o, s]) => [o, s.access]));

// For tests.
export function _reset(sites = {}) { store = { sites }; for (const a of asks.values()) clearTimeout(a.timer); asks.clear(); }
