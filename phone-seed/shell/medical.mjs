// Medical ID and emergency settings (passcode lane, board #66, parity row A14, 2026-11-07). Threat model and the
// honest limits: docs/SECURITY.md "Emergency". This phone has no SIM: it cannot call 911 or any emergency number, and
// nothing here pretends it can (canCall is always false until a SIM and the IMS call path exist, issue #664, #667).
//
// What it keeps (~/.local/share/phone/medical.json, 0600): the owner's Medical ID (name, birth date, conditions,
// allergies, medications, blood type, organ donor, height, weight, notes, language), up to 5 emergency contacts (name,
// relation, phone number) and two switches: showWhenLocked (default off, as Android; iOS asks at setup) and sos (the
// power key pressed 5 times opens the Emergency screen; default on).
//
//   GET  /api/medical            -> {ok, set, showWhenLocked, sos, card?}   card only while unlocked, or locked with
//                                   showWhenLocked on (the lock screen's Emergency screen reads it)
//   POST /api/medical {card?, showWhenLocked?, sos?}   (refused while locked)    -> same as GET
//   GET  /api/emergency          -> {ok, canCall: false, why, sos, card?}       one read for the Emergency screen
//   POST /api/emergency/sos      -> {ok}   the power key pressed 5 times (bin/power-key): broadcasts {type:"sos"}
// Nothing here logs the card's contents.
// Callers (review #68): with the passcode lane's wiring the server passes ctx.from ("shell", "locker", "overlay" or
// "other", from peer.mjs). Then only the shell page may change anything, and only the shell, the lock page and the
// overlay get the card. Without it (the generic module list) the old behaviour stays until the wiring lands.

import os from "node:os";
import fs from "node:fs";
import path from "node:path";

const HOME = process.env.HOME || os.homedir();
let deps = { file: path.join(HOME, ".local/share/phone/medical.json"), isLocked: () => true, broadcast: () => {}, log: (l) => console.log(l), now: () => Date.now() };
export function init(d) { deps = { ...deps, ...d }; }
const say = (l) => { try { deps.log("medical: " + l); } catch { /* none */ } };

export const NO_CALLS = "This phone has no SIM card, so it cannot call 911 or any emergency number.";
const TEXT = { name: 80, conditions: 600, allergies: 600, medications: 600, notes: 1000, language: 60, height: 20, weight: 20 };
const BLOOD = ["", "A+", "A-", "B+", "B-", "AB+", "AB-", "O+", "O-"];
const DONOR = ["", "yes", "no"];

function load() {
  try { const j = JSON.parse(fs.readFileSync(deps.file, "utf8")); return { card: j.card || null, showWhenLocked: j.showWhenLocked === true, sos: j.sos !== false }; }
  catch { return { card: null, showWhenLocked: false, sos: true }; }
}
function save(d) {
  fs.mkdirSync(path.dirname(deps.file), { recursive: true });
  const tmp = deps.file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(d), { mode: 0o600 });
  fs.renameSync(tmp, deps.file);
}
// A card from the Settings form: known fields only, trimmed and capped; contacts with a dialable number only.
export function cleanCard(c) {
  if (!c || typeof c !== "object") throw new Error("not a card");
  const out = {};
  for (const [k, max] of Object.entries(TEXT)) {
    if (c[k] === undefined || c[k] === null) continue;
    const v = String(c[k]).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim();
    if (v.length > max) throw new Error(k + ": at most " + max + " characters");
    if (v) out[k] = v;
  }
  if (c.birth !== undefined && c.birth !== "") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(c.birth)) || isNaN(Date.parse(c.birth + "T12:00:00Z"))) throw new Error("birth: YYYY-MM-DD");
    out.birth = String(c.birth);
  }
  if (c.blood !== undefined) { if (!BLOOD.includes(c.blood)) throw new Error("blood: one of " + BLOOD.filter(Boolean).join(" ")); if (c.blood) out.blood = c.blood; }
  if (c.donor !== undefined) { if (!DONOR.includes(c.donor)) throw new Error("donor: yes or no"); if (c.donor) out.donor = c.donor; }
  const contacts = Array.isArray(c.contacts) ? c.contacts : [];
  if (contacts.length > 5) throw new Error("at most 5 emergency contacts");
  out.contacts = contacts.map((x, i) => {
    const name = String((x && x.name) || "").trim().slice(0, 60), relation = String((x && x.relation) || "").trim().slice(0, 30);
    const phone = String((x && x.phone) || "").trim();
    if (!name) throw new Error("contact " + (i + 1) + ": a name");
    if (!/^\+?[0-9 ()./-]{3,24}$/.test(phone) || (phone.match(/\d/g) || []).length < 3) throw new Error("contact " + (i + 1) + ": a phone number");
    return relation ? { name, relation, phone } : { name, phone };
  });
  return out;
}
// Age in whole years on this day (the lock screen shows it beside the birth date, as iOS does).
export function age(birth, now = Date.now()) {
  if (!birth) return null;
  const b = new Date(birth + "T12:00:00"), n = new Date(now);
  let a = n.getFullYear() - b.getFullYear();
  if (n.getMonth() < b.getMonth() || (n.getMonth() === b.getMonth() && n.getDate() < b.getDate())) a--;
  return a >= 0 && a < 150 ? a : null;
}
const isSet = (card) => !!card && Object.keys(card).some((k) => k !== "contacts") || !!(card && card.contacts && card.contacts.length);
function view(from) {
  const d = load();
  const out = { ok: true, set: isSet(d.card), showWhenLocked: d.showWhenLocked, sos: d.sos };
  const mayRead = from === undefined || ["shell", "locker", "overlay"].includes(from);
  if (d.card && mayRead && (!deps.isLocked() || d.showWhenLocked)) out.card = { ...d.card, age: age(d.card.birth, deps.now()) };
  return out;
}

export async function handle(p, method, b = {}, url = null, ctx = {}) {
  const from = ctx ? ctx.from : undefined;
  if (p === "/api/medical") {
    if (method !== "POST") return view(from);
    if (deps.isLocked()) return { ok: false, code: "locked", error: "unlock the phone to change the Medical ID" };
    if (from !== undefined && from !== "shell") return { ok: false, code: "caller", error: "only Settings > Emergency can change the Medical ID" };
    const d = load();
    try {
      if (b.card !== undefined) d.card = b.card === null ? null : cleanCard(b.card);
      if (typeof b.showWhenLocked === "boolean") d.showWhenLocked = b.showWhenLocked;
      if (typeof b.sos === "boolean") d.sos = b.sos;
    } catch (e) { return { ok: false, code: "invalid", error: String(e.message || e) }; }
    save(d);
    say("saved (" + (isSet(d.card) ? "set" : "empty") + ", locked view " + (d.showWhenLocked ? "on" : "off") + ")");
    return view(from);
  }
  if (p === "/api/emergency") { const v = view(from); return { ...v, canCall: false, why: (deps.why && deps.why()) || NO_CALLS }; }   // why: true for the SIM state (cellular.emergencyWhy)
  if (p === "/api/emergency/sos" && method === "POST") {
    const d = load();
    if (!d.sos) return { ok: false, code: "off", error: "Emergency SOS is off (Settings, Emergency)" };
    deps.broadcast({ type: "sos", at: deps.now() });
    say("SOS opened (power key)");
    return { ok: true };
  }
  return undefined;
}
