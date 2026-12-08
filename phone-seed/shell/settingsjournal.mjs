// Settings an agent turn changed, so "Undo this turn" puts them back too (board #61).
//
// settings.json lives in ~/.local/share/phone, which the snapshots leave out (docs/SYSTEM.md "Snapshots and undo"),
// so a file undo never touched what an agent set through the phone API: the accent it made purple stayed purple.
// server.mjs wraps each agent API call (a write while a turn runs that is not from the shell's, the overlay's or the
// lock screen's own page) in capture() and record(): each setting the call changed is kept here with the value before
// the turn and the value the agent left. undo() puts each one back when it still holds the agent's value; one the
// owner (or anything else) changed since is left alone and reported.
//
// One file per turn in STATE_DIR/turn-settings, so a turn resumed after a server restart keeps its journal.

import fs from "node:fs";
import path from "node:path";
import { settings, saveSettings, STATE_DIR } from "./util.mjs";

const DIR = path.join(STATE_DIR, "turn-settings");
const KEEP = 200;   // phone-snap keeps the newest 200 turns; older journals can never be undone
// Keys and fields the server owns (chat threads, the chosen agent, layout undo, migration marks): an agent turn may move
// them as a side effect, and undoing a turn must not throw away the chat or the agent choice.
export const SKIP = new Set(["thread", "agent", "threads", "appsLayoutUndo", "timeZoneAuto", "dynSource", "displayV", "lastEdge", "lastDark"]);

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const okId = (id) => typeof id === "string" && /^[\w.-]+$/.test(id);
const file = (id) => path.join(DIR, `${id}.json`);

let turnSource = () => null;
// server.mjs: () => the running turn's id, or null.
export const setTurnSource = (fn) => { turnSource = fn; };
export const activeTurn = () => { try { return turnSource() || null; } catch { return null; } };

export function read(id) {
  if (!okId(id)) return null;
  try { const j = JSON.parse(fs.readFileSync(file(id), "utf8")); return isObj(j) ? j : null; } catch { return null; }
}
function write(id, j) {
  fs.mkdirSync(DIR, { recursive: true });
  const tmp = file(id) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(j));
  fs.renameSync(tmp, file(id));
}
function prune() {
  try {
    const all = fs.readdirSync(DIR).filter((f) => f.endsWith(".json")).sort();   // ids start with the date: oldest first
    for (const f of all.slice(0, Math.max(0, all.length - KEEP))) fs.rmSync(path.join(DIR, f), { force: true });
  } catch { /* none yet */ }
}

// Where settings differ: a top-level key ("soundMode"), or one field of an object-valued key ("appearance.accent"), so
// the owner changing the wallpaper does not stop the agent's accent from being undone.
export function diffPaths(b = {}, a = {}) {
  const out = [];
  for (const k of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (SKIP.has(k) || same(b[k], a[k])) continue;
    if (isObj(b[k]) && isObj(a[k])) {
      for (const s of new Set([...Object.keys(b[k]), ...Object.keys(a[k])])) if (!SKIP.has(s) && !same(b[k][s], a[k][s])) out.push(`${k}.${s}`);
    } else out.push(k);
  }
  return out;
}
const split = (p) => { const i = p.indexOf("."); return i < 0 ? [p, null] : [p.slice(0, i), p.slice(i + 1)]; };
function getPath(obj, p) { const [k, s] = split(p); return s == null ? obj?.[k] : obj?.[k]?.[s]; }
function setPath(p, v) {
  const [k, s] = split(p);
  if (s == null) { if (v === undefined) delete settings[k]; else settings[k] = clone(v); return; }
  if (!isObj(settings[k])) settings[k] = {};
  if (v === undefined) delete settings[k][s]; else settings[k][s] = clone(v);
}

// Before an agent's API call: the settings as they are now (null when no turn runs: nothing to journal).
export function capture(turn = activeTurn()) {
  return turn ? { turn, before: clone(settings) } : null;
}

// After the call: keep each path it changed. The first value seen is "before", the latest "after". A path the agent put
// back as it was drops out.
export function record(cap) {
  if (!cap?.turn || !okId(cap.turn)) return 0;
  const changed = diffPaths(cap.before, settings);
  if (!changed.length) return 0;
  const old = read(cap.turn);
  const j = old || { turn: cap.turn, keys: {} };
  for (const p of changed) {
    const was = p in j.keys ? j.keys[p].before : clone(getPath(cap.before, p));
    const now = getPath(settings, p);
    if (same(was, now)) { delete j.keys[p]; continue; }
    j.keys[p] = { before: was, after: clone(now) };
  }
  // a new turn's first journal: drop the oldest
  try { write(cap.turn, j); if (!old) prune(); } catch (e) { console.error(`settings journal: ${e.message}`); }
  return changed.length;
}

// The settings the turn changed (paths), none once undone.
export function names(id) {
  const j = read(id);
  return j && !j.undone ? Object.keys(j.keys || {}) : [];
}
export const count = (id) => names(id).length;

// Keys whose change takes a module's own code to show (theme.css, the compositor's shader, a timer): restorer(changes)
// gets [{path, field, before, after}] for that top-level key (field null for the whole key) and puts the values back
// through that code. Anything still not as it was afterwards is written back to settings.json directly.
const restorers = new Map();
export const onRestore = (key, fn) => { restorers.set(key, fn); };

// Put the turn's settings back. {restored: [paths], kept: [paths changed again since the turn, left as they are]}.
export async function undo(id) {
  const j = read(id);
  if (!j || j.undone) return { restored: [], kept: [] };
  const restored = [], kept = [], byKey = new Map();
  for (const [p, { before, after }] of Object.entries(j.keys || {})) {
    if (!same(getPath(settings, p), after)) { kept.push(p); continue; }
    const [k, field] = split(p);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push({ path: p, field, before: clone(before), after: clone(after) });
  }
  for (const [k, changes] of byKey) {
    const fn = restorers.get(k);
    if (fn) { try { await fn(changes); } catch (e) { console.error(`settings undo ${k}: ${e.message}`); } }
    for (const c of changes) { if (!same(getPath(settings, c.path), c.before)) setPath(c.path, c.before); restored.push(c.path); }
  }
  if (restored.length) saveSettings();
  j.undone = true;
  j.result = { restored, kept };
  try { write(id, j); } catch (e) { console.error(`settings journal: ${e.message}`); }
  return { restored, kept };
}
