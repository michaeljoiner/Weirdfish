// The owner's OK for owner-made apps that use the phone's private data (#309).
//
// An app on its own origin (appport.mjs) may use the /api families its manifest lists in "api". The built-in apps are
// the phone's own and are never asked. An app in ~/.local/share/phone/apps (made by the owner or an agent) is asked
// once, the first time it uses one of the families below: one sheet names every sensitive family its manifest lists,
// Allow or Don't allow. A family added to the manifest later asks again, for that family only. Location has its own
// question (location-perm.mjs) and is not asked here.
//
// Store: ~/.local/share/phone/app-access.json {apps:{id:{name, fams:{fam:"allow"|"deny"}, at}}}
// Asks:  ask() broadcasts {type:"app-access-ask", ask:{id, app, name, fams, labels, at}} (shell/ui/app-access-ask.js
//        draws the sheet on the overlay) and waits for POST /api/app-access/answer {id, choice: "allow"|"deny"} or the
//        timeout. A timeout remembers nothing: the app is refused this time and asked again next time.
//        Apps never see these events (appport's EVENTS_OF has no family for them).
// Idle cost: none. Nothing runs between requests; asks have one timer each while they wait.

import path from "node:path";
import fs from "node:fs";
import { STATE_DIR, readJSON, broadcast } from "./util.mjs";

const FILE = path.join(STATE_DIR, "app-access.json");
const ASK_MS = 45 * 1000;
// PHONE_APP_ACCESS=0 in phone-server's environment turns the asking off (the rollback; apps then use what they declare)
export const on = () => process.env.PHONE_APP_ACCESS !== "0";
export const SENSITIVE = {
  photos: "Photos", shots: "Screenshots", contacts: "Contacts", calls: "Calls", messages: "Messages", files: "Files",
  storage: "Storage", notes: "Notes", calendar: "Calendar", reminders: "Reminders", recorder: "Recordings", camera: "Camera",
  cellular: "Mobile network",      // the operator, the SIM's home network and the signal (read-only, appport READ_ONLY)
};
export const isSensitive = (fam) => Object.hasOwn(SENSITIVE, fam);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

let store = load();
function load() {
  const s = readJSON(FILE, {});
  return { apps: s && s.apps && typeof s.apps === "object" ? s.apps : {} };
}
function save() {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const tmp = FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
    fs.renameSync(tmp, FILE);
  } catch (e) { console.error(`app-access: ${e.message}`); }
}

const asks = new Map();          // ask id -> {id, app, name, fams, at, waiters, timer}
let askSeq = 0;

// "allow" | "deny" | "ask" for one family of one app
export function decide(id, fam) {
  const v = store.apps[id]?.fams?.[fam];
  return v === "allow" || v === "deny" ? v : "ask";
}
// Synchronous, for filtering the event stream: only an answered Allow counts.
export const allowedNow = (id, fam) => !isSensitive(fam) || decide(id, fam) === "allow";

// May app `id` use family `fam` now? Asks (once, for every sensitive family in `declared` not answered yet) when the
// owner hasn't decided. -> {allowed, how: "allow"|"deny"|"timeout"}
export async function check(id, fam, { name, declared = [fam], timeoutMs = ASK_MS } = {}) {
  if (!isSensitive(fam)) return { allowed: true, how: "allow" };
  for (let i = 0; i < 3; i++) {
    const d = decide(id, fam);
    if (d !== "ask") return { allowed: d === "allow", how: d };
    const open = [...new Set([fam, ...declared])].filter((f) => isSensitive(f) && decide(id, f) === "ask");
    // an ask already open for this app is shared; if it did not cover fam, fam is still "ask" and the loop asks again
    if ((await ask(id, name, open, timeoutMs)) === null) return { allowed: false, how: "timeout" };
  }
  return { allowed: false, how: "timeout" };
}

// One sheet per app at a time; callers for the same app share it. Resolves with the choice, or null on the timeout.
export function ask(id, name, fams, timeoutMs = ASK_MS) {
  for (const a of asks.values()) if (a.app === id) return new Promise((r) => a.waiters.push(r));
  const a = { id: `aa${Date.now().toString(36)}${++askSeq}`, app: id, name: nameOf(id, name), fams, at: Date.now(), waiters: [] };
  asks.set(a.id, a);
  const p = new Promise((r) => a.waiters.push(r));
  a.timer = setTimeout(() => finish(a, null), timeoutMs);
  console.log(`app-access: asking about ${id} (${fams.join(", ")})`);
  broadcast({ type: "app-access-ask", ask: publicAsk(a) });
  return p;
}
const nameOf = (id, given) => store.apps[id]?.name || (given ? String(given).slice(0, 60) : id);
const publicAsk = (a) => ({ id: a.id, app: a.app, name: a.name, fams: a.fams, labels: a.fams.map((f) => SENSITIVE[f]), at: a.at });
export const pendingAsks = () => [...asks.values()].map(publicAsk);

function finish(a, choice) {
  if (!asks.delete(a.id)) return;
  clearTimeout(a.timer);
  if (choice) {
    const cur = store.apps[a.app] || { fams: {} };
    const fams = { ...(cur.fams || {}) };
    for (const f of a.fams) fams[f] = choice;
    store.apps[a.app] = { name: a.name, fams, at: Date.now() };
    save();
  }
  console.log(`app-access: ${a.app}: ${choice || "no answer"} (${a.fams.join(", ")})`);
  broadcast({ type: "app-access-ask", done: a.id, choice });
  for (const w of a.waiters) w(choice);
}

// POST /api/app-access/answer {id, choice}
export function answer(askId, choice) {
  const a = asks.get(askId);
  if (!a) return { ok: false, error: "that question is no longer open" };
  if (choice !== "allow" && choice !== "deny") return { ok: false, error: "choice must be allow or deny" };
  finish(a, choice);
  return { ok: true };
}

// Settings: set(id, {fam, access: "allow"|"deny"|"ask"}); without fam, every family the app has an answer for;
// access "ask" forgets (the app is asked again on its next use).
export function set(id, { fam, access } = {}) {
  if (typeof id !== "string" || !ID_RE.test(id)) return { ok: false, error: "app id needed" };
  if (!["allow", "deny", "ask"].includes(access)) return { ok: false, error: "access must be allow, deny or ask" };
  if (fam !== undefined && !isSensitive(fam)) return { ok: false, error: "unknown family" };
  const cur = store.apps[id];
  if (!cur) { if (access === "ask") return { ok: true }; if (!fam) return { ok: false, error: "no answers for that app" }; }
  const fams = { ...(cur?.fams || {}) };
  for (const f of fam ? [fam] : Object.keys(fams)) { if (access === "ask") delete fams[f]; else fams[f] = access; }
  if (!Object.keys(fams).length) delete store.apps[id];
  else store.apps[id] = { name: cur?.name || id, fams, at: Date.now() };
  save();
  return { ok: true };
}

// Every app with an answer, newest first.
export function list() {
  const apps = Object.entries(store.apps).map(([id, a]) => ({ id, name: a.name || id, at: a.at || 0,
    fams: Object.entries(a.fams || {}).filter(([f]) => isSensitive(f)).map(([f, v]) => ({ fam: f, label: SENSITIVE[f], access: v })) }));
  apps.sort((x, y) => y.at - x.at);
  return { ok: true, apps };
}
