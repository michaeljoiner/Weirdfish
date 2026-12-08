// Notes app back end (apps/notes): notes are plain Markdown files, so the owner, other apps and the phone's agents can
// read and write them without this module.
//
//   ~/Documents/Notes/<title>.md              a note in "All Notes" (no folder)
//   ~/Documents/Notes/<Folder>/<title>.md     a note in a folder (one level of folders, real directories)
//   ~/Documents/Notes/.attachments/<12 hex>.jpg|png|webp|gif   pictures; a note refers to one on a line of its own:
//                                              ![photo](.attachments/<name>)
//   ~/.local/share/phone/notes.json           what a file cannot hold: id, created time, pinned, the Recently Deleted
//                                              list (atomic writes). Lose it and every note still opens (new ids).
//   ~/.local/share/phone/notes-trash/<id>.md  deleted notes (Recently Deleted), purged after 30 days
//
// The title of a note is its first non-empty line (markdown marks stripped); the file is named after it. While typing the
// file keeps its name; the rename to the new title happens when the app settles (leaves the note). Tags are #words in the
// text. A checklist is "- [ ] item" / "- [x] item". Files added or edited outside the app show up on the next list.
//
//   GET  /api/notes/list?folder=&tag=&sort=edited|created   -> {ok, rev, folders:[{name, n}], tags:[{tag, n}], total, notes:[{id, title,
//                                            preview, folder, tags, pin, c, m, words, img}]}  folder "" = every note, "-" = no folder
//   GET  /api/notes/search?q=TEXT           -> {ok, notes:[{... , snippet}]}   title, text, tags and folder names
//   GET  /api/notes/note?id=ID              -> {ok, id, text, folder, pin, c, m, words}
//   GET  /api/notes/trash                   -> {ok, notes:[{id, title, preview, folder, at, left, ...}]}
//   GET  /api/notes/file?p=.attachments/X   -> the picture
//   POST /api/notes/save {id?, text, folder?, base?, settle?}  -> {ok, id, m, title}  no id creates; base = the m the page loaded
//                                            (a newer file on disk is kept as "<title> (earlier version)"); empty text on a new note: no-op
//   POST /api/notes/create {text, title?, folder?}   -> {ok, id}      for agents: text with an optional title line
//   POST /api/notes/append {id | title, text}        -> {ok, id}      add text to the end of a note (title: closest match; none: creates)
//   POST /api/notes/pin {id, on}   /move {id, folder}   /delete {id}   /restore {id}   /purge {id | all:true}
//   POST /api/notes/folder {action: create|rename|delete, name, to?}   delete moves its notes to Recently Deleted
//   POST /api/notes/attach?ext=jpg  body = image bytes -> {ok, p}    POST /api/notes/share {id | text} -> the system share sheet
//   POST /api/notes/migrate {text}          the page hands over the old localStorage note once -> {ok, id?}
//   event {type:"notes", rev}               the notes changed (the page reloads its list)
// Docs: docs/APPS.md (Notes), docs/API.md.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { HOME, STATE_DIR, readJSON, broadcast, apiHeaders, sendFile } from "./util.mjs";

const ROOT = process.env.PHONE_NOTES_DIR || path.join(HOME, "Documents", "Notes");
const ATT = path.join(ROOT, ".attachments");
const TRASH = path.join(STATE_DIR, "notes-trash");
const DB = path.join(STATE_DIR, "notes.json");
const KEEP_DAYS = 30;
const MAX_TEXT = 2_000_000;
const ATT_RE = /^[0-9a-f]{12}\.(jpg|png|webp|gif)$/;
const IMG_LINE = /^!\[[^\]]*\]\(\.attachments\/([0-9a-f]{12}\.(?:jpg|png|webp|gif))\)\s*$/;
const MIME = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };

for (const d of [ROOT, ATT, TRASH]) { try { fs.mkdirSync(d, { recursive: true }); } catch (e) { console.error(`notes: ${e.message}`); } }

// --- atomic files ---------------------------------------------------------------------------------------------
function writeAtomic(file, data) {
  const tmp = path.join(path.dirname(file), "." + path.basename(file) + "." + process.pid + ".tmp");
  const fd = fs.openSync(tmp, "w");
  try { fs.writeSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; }
}
function moveFile(from, to) {
  try { fs.renameSync(from, to); }
  catch (e) {
    if (e.code !== "EXDEV") throw e;
    fs.copyFileSync(from, to); fs.unlinkSync(from);
  }
}

// --- state ----------------------------------------------------------------------------------------------------
// notes: id -> {p: path under ROOT, c: created ms, pin}; trash: id -> {p: where it came from, c, pin, at}
const db = { v: 1, notes: {}, trash: {}, migrated: false, ...readJSON(DB, {}) };
let dbTimer = null;
function saveDb() {
  clearTimeout(dbTimer);
  try { writeAtomic(DB, JSON.stringify(db)); } catch (e) { console.error(`notes: ${e.message}`); }
}
let rev = 1;
const changed = () => { rev++; broadcast({ type: "notes", rev }); };
const newId = () => crypto.randomBytes(5).toString("hex");

// --- names ----------------------------------------------------------------------------------------------------
// A folder or file base name: no slashes or control characters, no leading dot, at most 60 characters.
export function cleanName(s, dflt = "Untitled") {
  let n = String(s || "").replace(/[\\/:*?"<>|\x00-\x1f]/g, "-").replace(/\s+/g, " ").trim().replace(/^\.+/, "").replace(/[ .]+$/, "");
  if (n.length > 60) n = n.slice(0, 60).trim();
  return n || dflt;
}
const folderOk = (f) => typeof f === "string" && f.length > 0 && f.length <= 60 && cleanName(f, "") === f && f !== ".attachments";
const inside = (f, root) => f === root || f.startsWith(root + path.sep);

// "# Title", "- [ ] item", "**bold**" -> the words
export function plain(line) {
  return line.replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/, "").replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_~`]+/g, "").replace(/\s+/g, " ").trim();
}
export function titleOf(text) {
  for (const l of text.split("\n", 60)) { if (IMG_LINE.test(l.trim())) continue; const t = plain(l); if (t) return t.slice(0, 120); }
  return "";
}
function previewOf(text) {
  const lines = []; let seen = false;
  for (const l of text.split("\n", 80)) {
    if (IMG_LINE.test(l.trim())) continue;
    const t = plain(l);
    if (!t) continue;
    if (!seen) { seen = true; continue; }   // the first line is the title
    lines.push(t);
    if (lines.join(" ").length > 160) break;
  }
  return lines.join(" ").slice(0, 200);
}
export function tagsOf(text) {
  const out = new Set(); let fence = false;
  for (const l of text.split("\n")) {
    if (/^\s*```/.test(l)) { fence = !fence; continue; }
    if (fence) continue;
    const s = l.replace(/`[^`]*`/g, " ").replace(/\]\([^)]*\)/g, " ").replace(/https?:\/\/\S+/g, " ");
    for (const m of s.matchAll(/(^|\s)#([A-Za-z][\w-]{0,30})(?=$|[\s.,;:!?)])/g)) out.add(m[2].toLowerCase());
  }
  return [...out];
}
export const wordCount = (text) => (text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ").match(/[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu) || []).length;

// --- the scan -------------------------------------------------------------------------------------------------
// path -> {mt, size, text}: read again only when the file changed
const filesCache = new Map();
function listFiles() {
  const found = [];
  const scan = (dir, folder) => {
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".")) continue;
      const rel = folder ? folder + "/" + e.name : e.name;
      if (e.isDirectory() && !folder) scan(path.join(dir, e.name), e.name);
      else if (e.isFile() && /\.md$/i.test(e.name)) found.push(rel);
    }
  };
  scan(ROOT, "");
  return found;
}
function folderDirs() {
  try { return fs.readdirSync(ROOT, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith(".")).map((e) => e.name); } catch { return []; }
}
function readEntry(rel) {
  const f = path.join(ROOT, rel);
  let st; try { st = fs.statSync(f); } catch { return null; }
  const c = filesCache.get(rel);
  if (c && c.mt === st.mtimeMs && c.size === st.size) return c;
  let text; try { text = fs.readFileSync(f, "utf8"); } catch { return null; }
  const e = { mt: st.mtimeMs, size: st.size, bt: st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs, text, low: text.toLowerCase() };
  filesCache.set(rel, e);
  return e;
}

// Match the files on disk to the ids: same path keeps its id; a new path gets one (and the id of a file that vanished
// the same moment, when the content is the same: a rename made outside the app).
let reconcileAt = 0;
function reconcile() {
  const now = Date.now();
  if (now - reconcileAt < 400) return;
  reconcileAt = now;
  const rels = listFiles();
  const live = new Set(rels);
  const byPath = new Map(Object.entries(db.notes).map(([id, n]) => [n.p, id]));
  let dirty = false;
  const orphans = Object.entries(db.notes).filter(([, n]) => !live.has(n.p));
  for (const rel of rels) {
    if (byPath.has(rel)) continue;
    const e = readEntry(rel); if (!e) continue;
    const gone = orphans.findIndex(([, n]) => { const o = filesCache.get(n.p); return o && o.text === e.text; });
    if (gone >= 0) { const [id] = orphans.splice(gone, 1)[0]; db.notes[id].p = rel; dirty = true; continue; }
    const id = newId();
    db.notes[id] = { p: rel, c: Math.round(e.bt), pin: false };
    byPath.set(rel, id); dirty = true;
  }
  for (const [id, n] of Object.entries(db.notes)) if (!live.has(n.p)) { delete db.notes[id]; filesCache.delete(n.p); dirty = true; }
  for (const k of [...filesCache.keys()]) if (!live.has(k)) filesCache.delete(k);
  if (dirty) saveDb();
}

const folderOf = (rel) => (rel.includes("/") ? rel.split("/")[0] : "");
function view(id, n, e) {
  const text = e.text, imgs = text.split("\n").filter((l) => IMG_LINE.test(l.trim())).length;
  return { id, title: titleOf(text) || (imgs ? "Photo" : "New Note"), preview: previewOf(text), folder: folderOf(n.p), tags: tagsOf(text), pin: !!n.pin,
    c: n.c, m: Math.round(e.mt), words: wordCount(text), img: imgs };
}
function allNotes() {
  reconcile();
  const out = [];
  for (const [id, n] of Object.entries(db.notes)) { const e = readEntry(n.p); if (e) out.push({ v: view(id, n, e), low: e.low }); }
  return out;
}

function listNotes(q) {
  const all = allNotes();
  const counts = {}, tags = {};
  for (const { v } of all) { counts[v.folder] = (counts[v.folder] || 0) + 1; for (const t of v.tags) tags[t] = (tags[t] || 0) + 1; }
  const folders = [...new Set([...folderDirs(), ...Object.keys(counts).filter(Boolean)])].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }))
    .map((name) => ({ name, n: counts[name] || 0 }));
  const folder = q.get("folder") || "", tag = (q.get("tag") || "").toLowerCase();
  let notes = all.map((x) => x.v);
  if (folder === "-") notes = notes.filter((n) => !n.folder);
  else if (folder) notes = notes.filter((n) => n.folder === folder);
  if (tag) notes = notes.filter((n) => n.tags.includes(tag));
  const key = q.get("sort") === "created" ? "c" : "m";
  notes.sort((a, b) => (b.pin - a.pin) || (b[key] - a[key]));
  return { ok: true, rev, folders, tags: Object.entries(tags).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([tag, n]) => ({ tag, n })),
    total: all.length, none: counts[""] || 0, trash: Object.keys(db.trash).length, notes };
}

function searchNotes(qs) {
  const q = qs.trim().toLowerCase();
  if (!q) return { ok: true, notes: [] };
  const words = q.split(/\s+/).filter(Boolean);
  const out = [];
  for (const { v, low } of allNotes()) {
    const hay = low + " " + v.folder.toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    let snippet = "";
    const i = low.indexOf(words[0]);
    if (i >= 0 && !v.title.toLowerCase().includes(words[0])) {
      const s = Math.max(0, i - 30), raw = low === "" ? "" : (readEntry(db.notes[v.id].p) || { text: "" }).text.slice(s, i + 90);
      snippet = (s > 0 ? "..." : "") + plain(raw.replace(/\n+/g, " ")).slice(0, 120);
    }
    out.push({ ...v, snippet, score: (v.title.toLowerCase().includes(q) ? 2 : 0) + (v.pin ? 1 : 0) });
  }
  out.sort((a, b) => b.score - a.score || b.m - a.m);
  return { ok: true, notes: out.slice(0, 200) };
}

// --- reading and writing one note -----------------------------------------------------------------------------
function noteFile(id) {
  const n = typeof id === "string" ? db.notes[id] : null;
  if (!n) { reconcile(); }
  const m = typeof id === "string" ? db.notes[id] : null;
  if (!m) return null;
  const f = path.join(ROOT, m.p);
  if (!inside(f, ROOT) || !fs.existsSync(f)) return null;
  return { n: m, f };
}
function getNote(id) {
  const x = noteFile(id);
  if (!x) return { ok: false, error: "no such note" };
  const e = readEntry(x.n.p);
  if (!e) return { ok: false, error: "no such note" };
  return { ok: true, id, text: e.text, folder: folderOf(x.n.p), pin: !!x.n.pin, c: x.n.c, m: Math.round(e.mt), words: wordCount(e.text) };
}

// A free path for a note named after `title` in `folder`; `self` is the note's own current path (kept when it fits).
function freePath(folder, title, self) {
  const base = cleanName(title);
  const dir = folder ? path.join(ROOT, folder) : ROOT;
  for (let i = 1; i < 1000; i++) {
    const rel = (folder ? folder + "/" : "") + base + (i > 1 ? " " + i : "") + ".md";
    if (rel === self || !fs.existsSync(path.join(dir, path.basename(rel)))) return rel;
  }
  return (folder ? folder + "/" : "") + base + " " + newId() + ".md";
}
const stem = (rel) => path.basename(rel, ".md").replace(/ \d+$/, "");

function create(text, folder, opts = {}) {
  if (folder && !folderOk(folder)) return { ok: false, error: "bad folder name" };
  if (folder) fs.mkdirSync(path.join(ROOT, folder), { recursive: true });
  const rel = freePath(folder || "", titleOf(text) || (opts.title || "New Note"), "");
  writeAtomic(path.join(ROOT, rel), text);
  const id = newId();
  db.notes[id] = { p: rel, c: Date.now(), pin: !!opts.pin };
  saveDb(); filesCache.delete(rel);
  return { ok: true, id, rel };
}

function save(b) {
  const text = typeof b.text === "string" ? b.text.replace(/\r\n?/g, "\n") : null;
  if (text == null || text.length > MAX_TEXT) return { ok: false, error: "text missing or too long" };
  if (!b.id) {
    if (!text.trim()) return { ok: true, id: null };
    const r = create(text, b.folder || "");
    if (!r.ok) return r;
    changed();
    const e = readEntry(r.rel);
    return { ok: true, id: r.id, m: Math.round(e.mt), title: titleOf(text) };
  }
  const x = noteFile(b.id);
  if (!x) return { ok: false, error: "no such note", gone: true };
  const cur = readEntry(x.n.p);
  let kept = null;
  // The file changed outside the app since the page loaded it: keep that version as its own note, then write this one.
  if (cur && b.base && Math.abs(cur.mt - b.base) > 2 && cur.text !== text && cur.text.trim()) {
    const r = create(cur.text, folderOf(x.n.p), { title: (titleOf(cur.text) || "Note") + " (earlier version)" });
    if (r.ok) kept = r.id;
  }
  let rel = x.n.p;
  const want = titleOf(text) || stem(rel);
  if (b.settle && cleanName(want) !== stem(rel)) {
    const to = freePath(folderOf(rel), want, rel);
    if (to !== rel) {
      try { moveFile(path.join(ROOT, rel), path.join(ROOT, to)); filesCache.delete(rel); rel = to; x.n.p = to; } catch (e) { console.error(`notes: rename ${e.message}`); }
    }
  }
  writeAtomic(path.join(ROOT, rel), text);
  filesCache.delete(rel);
  saveDb(); changed();
  const e = readEntry(rel);
  return { ok: true, id: b.id, m: Math.round(e.mt), title: titleOf(text), kept };
}

function move(id, folder) {
  const x = noteFile(id);
  if (!x) return { ok: false, error: "no such note" };
  folder = folder || "";
  if (folder && !folderOk(folder)) return { ok: false, error: "bad folder name" };
  if (folderOf(x.n.p) === folder) return { ok: true };
  if (folder) fs.mkdirSync(path.join(ROOT, folder), { recursive: true });
  const to = freePath(folder, stem(x.n.p), "");
  moveFile(x.f, path.join(ROOT, to));
  filesCache.delete(x.n.p); x.n.p = to; saveDb(); changed();
  return { ok: true };
}

function trashNote(id) {
  const x = noteFile(id);
  if (!x) return false;
  try { moveFile(x.f, path.join(TRASH, id + ".md")); } catch (e) { console.error(`notes: trash ${e.message}`); return false; }
  db.trash[id] = { p: x.n.p, c: x.n.c, pin: !!x.n.pin, at: Date.now() };
  filesCache.delete(x.n.p); delete db.notes[id];
  return true;
}
function restore(id) {
  const t = db.trash[id];
  const f = path.join(TRASH, id + ".md");
  if (!t || !fs.existsSync(f)) return false;
  let folder = folderOf(t.p);
  if (folder && !folderOk(folder)) folder = "";
  if (folder) fs.mkdirSync(path.join(ROOT, folder), { recursive: true });
  const to = freePath(folder, stem(t.p), "");
  moveFile(f, path.join(ROOT, to));
  db.notes[id] = { p: to, c: t.c, pin: !!t.pin }; delete db.trash[id];
  return true;
}
function purge(id) {
  try { fs.unlinkSync(path.join(TRASH, id + ".md")); } catch {}
  return delete db.trash[id];
}
function purgeOld() {
  const cut = Date.now() - KEEP_DAYS * 86400000;
  let n = 0;
  for (const [id, t] of Object.entries(db.trash)) if (t.at < cut) { purge(id); n++; }
  if (n) saveDb();
}
purgeOld();
setInterval(purgeOld, 6 * 3600 * 1000).unref();

function trashList() {
  purgeOld();
  const notes = [];
  for (const [id, t] of Object.entries(db.trash)) {
    let text = ""; try { text = fs.readFileSync(path.join(TRASH, id + ".md"), "utf8"); } catch { continue; }
    notes.push({ id, title: titleOf(text) || "New Note", preview: previewOf(text), folder: folderOf(t.p), tags: [], pin: false, c: t.c, m: t.at, at: t.at,
      left: Math.max(0, Math.ceil((t.at + KEEP_DAYS * 86400000 - Date.now()) / 86400000)), words: wordCount(text), img: 0 });
  }
  notes.sort((a, b) => b.at - a.at);
  return { ok: true, notes };
}

function folderOp(b) {
  const name = typeof b.name === "string" ? b.name.trim() : "";
  if (!folderOk(name)) return { ok: false, error: "that folder name is not allowed" };
  const dir = path.join(ROOT, name);
  if (b.action === "create") {
    if (fs.existsSync(dir)) return { ok: false, error: "a folder with that name exists" };
    fs.mkdirSync(dir);
  } else if (b.action === "rename") {
    const to = typeof b.to === "string" ? b.to.trim() : "";
    if (!folderOk(to)) return { ok: false, error: "that folder name is not allowed" };
    if (!fs.existsSync(dir)) return { ok: false, error: "no such folder" };
    if (fs.existsSync(path.join(ROOT, to))) return { ok: false, error: "a folder with that name exists" };
    fs.renameSync(dir, path.join(ROOT, to));
    for (const n of Object.values(db.notes)) if (folderOf(n.p) === name) n.p = to + n.p.slice(name.length);
    for (const t of Object.values(db.trash)) if (folderOf(t.p) === name) t.p = to + t.p.slice(name.length);
    filesCache.clear(); saveDb();
  } else if (b.action === "delete") {
    reconcile();
    for (const [id, n] of Object.entries(db.notes)) if (folderOf(n.p) === name) trashNote(id);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { return { ok: false, error: e.message }; }
    saveDb();
  } else return { ok: false, error: "action must be create, rename or delete" };
  changed();
  return { ok: true };
}

// An agent adds text: to a note found by id or by (the closest) title, or a new note.
function append(b) {
  const add = typeof b.text === "string" ? b.text.replace(/\r\n?/g, "\n").trim() : "";
  if (!add) return { ok: false, error: "text is empty" };
  let id = typeof b.id === "string" ? b.id : null;
  if (!id && typeof b.title === "string" && b.title.trim()) {
    const t = b.title.trim().toLowerCase();
    const all = allNotes().map((x) => x.v);
    const hit = all.find((n) => n.title.toLowerCase() === t) || all.filter((n) => n.title.toLowerCase().includes(t)).sort((a, b2) => b2.m - a.m)[0];
    if (hit) id = hit.id;
    else return create(`${b.title.trim()}\n\n${add}\n`, typeof b.folder === "string" ? b.folder : "");
  }
  const cur = id ? getNote(id) : null;
  if (!cur || !cur.ok) return { ok: false, error: "no such note" };
  const r = save({ id, text: cur.text.replace(/\s+$/, "") + "\n" + add + "\n" });
  return r.ok ? { ok: true, id } : r;
}

// --- attachments and the old localStorage note ----------------------------------------------------------------
function attach(ext, buf) {
  ext = String(ext || "").toLowerCase().replace("jpeg", "jpg");
  if (!MIME[ext]) return { ok: false, error: "ext must be jpg, png, webp or gif" };
  if (!buf || buf.length < 16) return { ok: false, error: "no picture received" };
  const name = crypto.randomBytes(6).toString("hex") + "." + ext;
  if (!ATT_RE.test(name)) return { ok: false, error: "name" };
  writeAtomic(path.join(ATT, name), buf);
  return { ok: true, p: ".attachments/" + name };
}
function migrate(b) {
  if (db.migrated) return { ok: true, already: true };
  const text = typeof b.text === "string" ? b.text.replace(/\r\n?/g, "\n") : "";
  let id = null;
  if (text.trim()) {
    const dupe = allNotes().find((x) => (db.notes[x.v.id] && readEntry(db.notes[x.v.id].p) || {}).text === text);
    if (dupe) id = dupe.v.id;
    else { const r = create(text, ""); if (r.ok) id = r.id; }
  }
  db.migrated = true; saveDb(); changed();
  return { ok: true, id };
}

// --- HTTP -----------------------------------------------------------------------------------------------------
function json(res, v, code = 200) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(v));
}
function readBody(req, limit) {
  return new Promise((resolve) => {
    const parts = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n <= limit) parts.push(c); });
    req.on("end", () => resolve(n > limit ? null : Buffer.concat(parts)));
    req.on("error", () => resolve(null));
  });
}
const post = (p, body) => fetch(`http://127.0.0.1:${process.env.PORT || 7777}${p}`, { method: "POST", headers: apiHeaders({ "Content-Type": "application/json" }),
  body: JSON.stringify(body) }).then((r) => r.json()).catch(() => ({ ok: false, error: "the phone shell did not answer" }));

async function share(b) {
  let text = typeof b.text === "string" ? b.text : "", id = b.id;
  if (id) { const n = getNote(id); if (!n.ok) return n; text = n.text; }
  const files = [...text.matchAll(/^!\[[^\]]*\]\(\.attachments\/([0-9a-f]{12}\.\w+)\)\s*$/gm)].map((m) => path.join(ATT, m[1])).filter((f) => ATT_RE.test(path.basename(f)) && fs.existsSync(f));
  const body = text.split("\n").filter((l) => !IMG_LINE.test(l.trim())).join("\n").trim();
  if (!body && !files.length) return { ok: false, error: "nothing to share" };
  return post("/api/share/sheet", { text: body, files, title: titleOf(text) || "Note", from: "notes" });
}

const idOf = (b) => (typeof b.id === "string" ? b.id : "");

export async function serve(req, res, url) {
  const p = url.pathname, q = url.searchParams;
  try {
    if (req.method === "GET") {
      if (p === "/api/notes/list") { json(res, listNotes(q)); return true; }
      if (p === "/api/notes/search") { json(res, searchNotes(q.get("q") || "")); return true; }
      if (p === "/api/notes/note") { const r = getNote(q.get("id")); json(res, r, r.ok ? 200 : 404); return true; }
      if (p === "/api/notes/trash") { json(res, trashList()); return true; }
      if (p === "/api/notes/file") {
        const name = path.basename(q.get("p") || "");
        const f = path.join(ATT, name);
        if (!ATT_RE.test(name) || !(q.get("p") || "").startsWith(".attachments/") || !fs.existsSync(f)) { json(res, { ok: false, error: "no such picture" }, 404); return true; }
        res.writeHead(200, { "Content-Type": MIME[name.split(".").pop()], "Cache-Control": "max-age=86400, immutable" });
        sendFile(res, f);
        return true;
      }
      return false;
    }
    if (req.method !== "POST") return false;
    if (p === "/api/notes/attach") {
      const buf = await readBody(req, 16 << 20);
      json(res, buf ? attach(q.get("ext"), buf) : { ok: false, error: "too big (16 MB) or cut off" });
      return true;
    }
    const raw = await readBody(req, 4 << 20);
    let b = {}; try { b = raw && raw.length ? JSON.parse(raw.toString("utf8")) : {}; } catch {}
    if (!b || typeof b !== "object") b = {};
    let r;
    switch (p) {
      case "/api/notes/save": r = save(b); break;
      case "/api/notes/create": {
        const text = typeof b.text === "string" ? b.text.replace(/\r\n?/g, "\n") : "";
        if (!text.trim()) { r = { ok: false, error: "text is empty" }; break; }
        const body = typeof b.title === "string" && b.title.trim() ? `${b.title.trim()}\n\n${text.trim()}\n` : text;
        r = create(body, typeof b.folder === "string" ? b.folder : "");
        if (r.ok) { changed(); delete r.rel; }
        break;
      }
      case "/api/notes/append": r = append(b); break;
      case "/api/notes/pin": {
        const x = noteFile(idOf(b));
        if (!x) { r = { ok: false, error: "no such note" }; break; }
        x.n.pin = b.on !== false; saveDb(); changed(); r = { ok: true };
        break;
      }
      case "/api/notes/move": r = move(idOf(b), b.folder); break;
      case "/api/notes/delete": {
        const ids = Array.isArray(b.ids) ? b.ids : [idOf(b)];
        const n = ids.filter((i) => typeof i === "string" && trashNote(i)).length;
        if (n) { saveDb(); changed(); }
        r = { ok: n > 0, moved: n, ...(n ? {} : { error: "no such note" }) };
        break;
      }
      case "/api/notes/restore": { const ok = restore(idOf(b)); if (ok) { saveDb(); changed(); } r = { ok }; break; }
      case "/api/notes/purge": {
        const ids = b.all === true ? Object.keys(db.trash) : [idOf(b)];
        for (const i of ids) purge(i);
        saveDb(); changed(); r = { ok: true, removed: ids.length };
        break;
      }
      case "/api/notes/folder": r = folderOp(b); break;
      case "/api/notes/share": r = await share(b); break;
      case "/api/notes/migrate": r = migrate(b); break;
      default: return false;
    }
    json(res, r);
    return true;
  } catch (e) {
    console.error(`notes: ${e.stack || e.message}`);
    if (!res.headersSent) json(res, { ok: false, error: e.message }, 500);
    return true;
  }
}
