// Apps an agent turn made or changed, so "Undo this turn" takes them away or puts them back (board #75).
//
// Made apps live in USER_APPS_DIR (~/.local/share/phone/apps), which the snapshots leave out on purpose (they survive OS
// updates, adopt and other turns' undos: util.mjs, docs/SYSTEM.md "Snapshots and undo"), so a file undo never removed
// the Focus Timer an agent had just built. snap.mjs calls pre() before the agent starts: each user app's files are hashed
// and copied aside. post() after the turn keeps only what changed: apps the turn created (removed on undo) and apps it
// edited or deleted (their copy from before the turn goes back on undo). An app changed again since the turn (by the
// owner, or a later turn) is left as it is and reported as kept, like settingsjournal.mjs does for settings.
//
// One folder per turn in STATE_DIR/turn-apps/<turn>: pre.json (hashes at the start, kept across a server restart
// mid-turn), before/<id>/ (copies), and turn.json once the turn ended. node_modules is skipped everywhere; an app over
// the size cap is hashed but not copied, so an edit to it cannot be put back (it is reported as kept).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { STATE_DIR, USER_APPS_DIR, broadcast } from "./util.mjs";

const DIR = path.join(STATE_DIR, "turn-apps");
const KEEP = 200;                       // phone-snap keeps the newest 200 turns
const MAX_FILES = 2000;                 // per app
const MAX_COPY = 64 * 1024 * 1024;      // bytes copied aside per turn, all apps together
const SKIP = new Set(["node_modules", ".git"]);

const okId = (id) => typeof id === "string" && /^[\w.-]+$/.test(id) && !id.startsWith(".");
const appsDir = () => process.env.PHONE_USER_APPS_DIR || USER_APPS_DIR;
const turnDir = (t) => path.join(DIR, t);
const readJ = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
function writeJ(f, j) {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f + ".tmp", JSON.stringify(j));
  fs.renameSync(f + ".tmp", f);
}
const same = (a, b) => JSON.stringify(a || null) === JSON.stringify(b || null);

// {relpath: sha1} of one app folder, and its size; null when there is no app there.
function scanApp(dir) {
  if (!fs.existsSync(path.join(dir, "manifest.json"))) return null;
  const files = {};
  let bytes = 0, n = 0;
  const walk = (d, rel) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (SKIP.has(e.name) || e.name.endsWith(".tmp")) continue;
      const p = path.join(d, e.name), r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile() && n++ < MAX_FILES) {
        try {
          const buf = fs.readFileSync(p);
          bytes += buf.length;
          files[r] = crypto.createHash("sha1").update(buf).digest("hex");
        } catch { /* gone meanwhile */ }
      }
    }
  };
  walk(dir, "");
  return { files, bytes };
}
// Every user app now: {id: {relpath: sha1}}.
function scanAll() {
  const out = {}, sizes = {};
  let ids = [];
  try { ids = fs.readdirSync(appsDir()); } catch { return { apps: out, sizes }; }
  for (const id of ids.sort()) {
    if (!okId(id)) continue;
    const s = scanApp(path.join(appsDir(), id));
    if (s) { out[id] = s.files; sizes[id] = s.bytes; }
  }
  return { apps: out, sizes };
}
function copyFiles(from, to, files) {
  for (const r of Object.keys(files)) {
    const dst = path.join(to, r);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(path.join(from, r), dst);
  }
}
function prune() {
  try {
    const all = fs.readdirSync(DIR).filter(okId).sort();   // turn ids start with the date: oldest first
    for (const t of all.slice(0, Math.max(0, all.length - KEEP))) fs.rmSync(turnDir(t), { recursive: true, force: true });
  } catch { /* none yet */ }
}

// Before the agent starts (synchronous, so it is done before the agent's first write). Returns the number of apps seen.
export function pre(turn) {
  if (!okId(turn)) return 0;
  try {
    const td = turnDir(turn);
    fs.rmSync(td, { recursive: true, force: true });
    const { apps, sizes } = scanAll();
    const copied = [];
    let total = 0;
    for (const [id, files] of Object.entries(apps)) {
      if (total + sizes[id] > MAX_COPY) continue;
      try { copyFiles(path.join(appsDir(), id), path.join(td, "before", id), files); copied.push(id); total += sizes[id]; }
      catch (e) { fs.rmSync(path.join(td, "before", id), { recursive: true, force: true }); console.error(`apps journal: copy ${id}: ${e.message}`); }
    }
    writeJ(path.join(td, "pre.json"), { turn, apps, copied });
    prune();
    return Object.keys(apps).length;
  } catch (e) { console.error(`apps journal: pre ${turn}: ${e.message}`); return 0; }
}

// After the turn: what it created, edited or deleted. Returns the app ids (sorted), [] when none or no pre().
export function post(turn) {
  if (!okId(turn)) return [];
  const td = turnDir(turn);
  const p = readJ(path.join(td, "pre.json"));
  if (!p || typeof p.apps !== "object") return [];
  try {
    const { apps: now } = scanAll();
    const changes = {};
    for (const id of new Set([...Object.keys(p.apps), ...Object.keys(now)])) {
      const b = p.apps[id], a = now[id];
      if (same(b, a)) continue;
      changes[id] = { kind: !b ? "created" : !a ? "deleted" : "edited", before: b || null, after: a || null,
        copy: !!b && (p.copied || []).includes(id) };
    }
    // copies of apps the turn did not touch are not needed
    for (const id of (p.copied || [])) if (!changes[id]) fs.rmSync(path.join(td, "before", id), { recursive: true, force: true });
    fs.rmSync(path.join(td, "pre.json"), { force: true });
    if (!Object.keys(changes).length) { fs.rmSync(td, { recursive: true, force: true }); return []; }
    writeJ(path.join(td, "turn.json"), { turn, apps: changes });
    return Object.keys(changes).sort();
  } catch (e) { console.error(`apps journal: post ${turn}: ${e.message}`); return []; }
}

export function read(turn) {
  if (!okId(turn)) return null;
  const j = readJ(path.join(turnDir(turn), "turn.json"));
  return j && typeof j.apps === "object" ? j : null;
}
// The apps the turn made or changed, none once undone.
export function names(turn) {
  const j = read(turn);
  return j && !j.undone ? Object.keys(j.apps).sort() : [];
}

// How a made app is taken away: server.mjs passes webapps.removeApp (it also drops a web app's .desktop and refreshes
// the launcher index). The default removes the folder and tells the pages.
let remover = async (id) => {
  fs.rmSync(path.join(appsDir(), id), { recursive: true, force: true });
  broadcast({ type: "reload", path: `apps/${id}` });
  return { ok: true };
};
export const setRemover = (fn) => { remover = fn; };

// Put the turn's apps back. {removed: [ids it created, now gone], restored: [ids put back as before the turn],
// kept: [ids changed since the turn, or too big to have been copied, left as they are]}.
export async function undo(turn) {
  const none = { removed: [], restored: [], kept: [] };
  const j = read(turn);
  if (!j || j.undone) return none;
  const out = { removed: [], restored: [], kept: [] };
  for (const [id, c] of Object.entries(j.apps)) {
    if (!okId(id)) continue;
    const dir = path.join(appsDir(), id);
    const cur = scanApp(dir)?.files || null;
    if (!same(cur, c.after)) { out.kept.push(id); continue; }
    if (c.kind === "created") {
      try { const r = await remover(id); if (r && r.ok === false) throw new Error(r.error || "remove failed"); }
      catch (e) { console.error(`apps undo ${id}: ${e.message}`); }
      // the turn made it and nothing touched it since: it goes even when the remover refused (an id it does not take)
      if (fs.existsSync(dir)) { fs.rmSync(dir, { recursive: true, force: true }); broadcast({ type: "reload", path: `apps/${id}` }); }
      out.removed.push(id);
      continue;
    }
    if (!c.copy) { out.kept.push(id); continue; }
    try {
      // files the turn added go; the copied ones come back byte for byte (node_modules is left alone)
      for (const r of Object.keys(c.after || {})) if (!(r in c.before)) fs.rmSync(path.join(dir, r), { force: true });
      copyFiles(path.join(turnDir(turn), "before", id), dir, c.before);
      broadcast({ type: "reload", path: `apps/${id}` });
      out.restored.push(id);
    } catch (e) { console.error(`apps undo ${id}: ${e.message}`); out.kept.push(id); }
  }
  j.undone = true;
  j.result = out;
  try { writeJ(path.join(turnDir(turn), "turn.json"), j); fs.rmSync(path.join(turnDir(turn), "before"), { recursive: true, force: true }); }
  catch (e) { console.error(`apps journal: ${e.message}`); }
  return out;
}
