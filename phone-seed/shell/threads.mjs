// Chat threads and their messages, kept on disk.
//
// threads/index.json holds the thread list, threads/<id>.json the messages of one
// thread. Files are written atomically (tmp + rename). At most 200 threads and 500
// messages per thread are kept. `running` and `queued` are runtime fields: they live
// on the in-memory thread only and are never saved.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { STATE_DIR, readJSON, settings } from "./util.mjs";

export const DIR = path.join(STATE_DIR, "threads");
const INDEX = path.join(DIR, "index.json");
export const MAX_THREADS = 200;
// Voice threads (via "voice", one per voice request) have their own cap and go first past MAX_THREADS (board #141
// item 10: heavy voice use pushed the owner's older chats out of the list).
export const MAX_VOICE_THREADS = 30;
export const MAX_MESSAGES = 500;
export const DEFAULT_TITLE = "New chat";

// ---- pure helpers ----------------------------------------------------------

const z2 = (n) => String(n).padStart(2, "0");

// th_<yyyymmddhhmmss>_<4 base36 chars>
export function newThreadId(now = new Date(), rnd = Math.random) {
  const stamp = `${now.getFullYear()}${z2(now.getMonth() + 1)}${z2(now.getDate())}${z2(now.getHours())}${z2(now.getMinutes())}${z2(now.getSeconds())}`;
  let r = "";
  while (r.length < 4) r += Math.floor(rnd() * 36).toString(36);
  return `th_${stamp}_${r}`;
}

let msgSeq = 0;
export const newMessageId = () => `m_${Date.now().toString(36)}${(++msgSeq).toString(36)}${crypto.randomBytes(2).toString("hex")}`;

// One line, at most 60 characters. A voice assistant prompt ('[Voice assistant] The owner asked out
// loud: "..." Your answer is read aloud ...') is titled with the words the owner said.
const VOICE_RE = /^\[Voice assistant(?: task)?\][^"]*"([^"]*)"?/;   // " task": a voice task's turn (#1437)
export function titleFrom(prompt) {
  const v = VOICE_RE.exec(String(prompt || ""));
  const s = String(v && v[1].trim() ? v[1] : prompt || "").replace(/\s+/g, " ").trim();
  if (!s) return DEFAULT_TITLE;
  return s.length > 60 ? s.slice(0, 59).trimEnd() + "…" : s;
}

export const lastOf = (messages) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.text && m.text.trim()) return { role: m.role, text: m.text.replace(/\s+/g, " ").trim().slice(0, 140) };
  }
  return null;
};

// Model and effort strings go into argv: keep them plain, and never start with a dash.
const NAME_RE = /^[\w./:@-]{1,100}$/;
export const validName = (s) => typeof s === "string" && NAME_RE.test(s) && !s.startsWith("-");

export function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, typeof data === "string" ? data : JSON.stringify(data));
  fs.renameSync(tmp, file);
}

// ---- store -----------------------------------------------------------------

const RUNTIME = ["running", "queued"];
let threads = null;            // Map id -> thread
const msgCache = new Map();    // id -> messages[]
const msgTimers = new Map();

function persistable(t) {
  const o = { ...t };
  for (const k of RUNTIME) delete o[k];
  return o;
}

export function save() {
  if (!threads) return;
  try { atomicWrite(INDEX, { threads: [...threads.values()].map(persistable) }); }
  catch (e) { console.error(`threads: ${e.message}`); }
}

const msgFile = (id) => path.join(DIR, `${id}.json`);

export function load(history = []) {
  if (threads) return;
  threads = new Map();
  fs.mkdirSync(DIR, { recursive: true });
  const idx = readJSON(INDEX, null);
  if (idx && Array.isArray(idx.threads)) {
    for (const t of idx.threads) {
      if (!t?.id) continue;
      t.native = { session: t.native?.session ?? null, ...(t.native?.started ? { started: true } : {}) };
      t.running = false; t.queued = 0;
      threads.set(t.id, t);
    }
  } else {
    importHistory(history);
    save();
  }
  // Older voice chats were titled with the wrapper, which left about 14 characters of what was said:
  // title them again from their first message (a handful of small reads, once per start).
  let fixed = false;
  for (const t of threads.values()) {
    if (!VOICE_RE.test(t.title || "")) continue;
    const msgs = readJSON(msgFile(t.id), []);
    const first = Array.isArray(msgs) ? msgs.find((m) => m && m.role === "user" && m.text) : null;
    const nt = first ? titleFrom(first.text) : null;
    if (nt && nt !== t.title) { t.title = nt; fixed = true; }
  }
  if (fixed) save();
  pruneTrash();
}

// One "Earlier" thread per agent from the old history.json, only when no index exists yet.
export function importHistory(history) {
  const byAgent = new Map();
  for (const h of Array.isArray(history) ? history : []) {
    if (!h || (h.role !== "user" && h.role !== "assistant") || !h.agent) continue;
    if (!byAgent.has(h.agent)) byAgent.set(h.agent, []);
    byAgent.get(h.agent).push(h);
  }
  for (const [agent, items] of byAgent) {
    const t = makeThread({ agent, title: "Earlier" });
    t.imported = true;
    const msgs = items.map((h) => ({
      id: newMessageId(), thread: t.id, turn: h.turn || null, role: h.role, ts: h.ts || new Date().toISOString(),
      text: String(h.text || ""),
      steps: (h.tools || []).map((x) => ({ kind: "tool", name: x.name, detail: x.detail || "", at: h.ts || null })),
      error: null, ok: h.role === "assistant" ? true : null, endedAt: h.ts || null, snapshot: null, model: null,
    })).slice(-MAX_MESSAGES);
    t.createdAt = msgs[0]?.ts || t.createdAt;
    t.updatedAt = msgs[msgs.length - 1]?.ts || t.updatedAt;
    t.last = lastOf(msgs);
    threads.set(t.id, t);
    msgCache.set(t.id, msgs);
    try { atomicWrite(msgFile(t.id), msgs); } catch { /* best effort */ }
  }
}

function makeThread({ agent, model = null, effort = null, title = DEFAULT_TITLE }) {
  const now = new Date().toISOString();
  let id;
  do { id = newThreadId(); } while (threads?.has(id));
  return { id, agent, model, effort, title, autoTitle: title === DEFAULT_TITLE, createdAt: now, updatedAt: now,
    native: { session: null }, running: false, queued: 0, last: null };
}

const pub = ({ autoTitle, ...t }) => ({ ...t, native: { session: t.native?.session ?? null } });
export const publicThread = pub;

export function list() {
  load();
  return [...threads.values()].sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)).map(pub);
}

export const get = (id) => { load(); return threads.get(id) || null; };

export function create(fields, protect = () => false) {
  load();
  const t = makeThread(fields);
  threads.set(t.id, t);
  prune(t.id, protect);
  save();
  return t;
}

// Past the caps, the oldest idle threads go to the trash: voice threads past MAX_VOICE_THREADS, then past MAX_THREADS
// voice threads before chats.
function prune(keep, protect = () => false) {
  const idle = [...threads.values()].filter((x) => x.id !== keep && !x.running && !protect(x.id) && x.id !== settings.thread)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? -1 : 1));
  const voice = idle.filter((x) => x.via === "voice");
  let nVoice = [...threads.values()].filter((x) => x.via === "voice").length;
  while (nVoice > MAX_VOICE_THREADS && voice.length) { remove(voice.shift().id); nVoice--; }
  if (threads.size <= MAX_THREADS) return;
  const order = [...voice, ...idle.filter((x) => x.via !== "voice" && threads.has(x.id))];
  while (threads.size > MAX_THREADS && order.length) remove(order.shift().id);
}

export function touch(t, fields = {}) {
  Object.assign(t, fields);
  t.updatedAt = new Date().toISOString();
}

export function patch(id, fields) {
  const t = get(id);
  if (!t) return null;
  if (typeof fields.title === "string") {
    const title = fields.title.replace(/\s+/g, " ").trim().slice(0, 60);
    if (title) { t.title = title; t.autoTitle = false; }
  }
  for (const k of ["model", "effort"]) if (k in fields) t[k] = fields[k] ?? null;
  // via (board #122): "voice" for a thread a voice session started (the Agents list marks it with a mic); none = chat
  if (fields.via === "voice") { t.via = "voice"; prune(id); } else if (fields.via === "chat") delete t.via;
  // Archived threads leave the Recent list; a new message brings them back (server startTurn).
  if ("archived" in fields) { if (fields.archived) t.archived = true; else delete t.archived; }
  save();
  return t;
}

// Deleting never drops a chat at once: the thread and its messages move to threads/trash/<id>.json
// (one file), kept TRASH_DAYS days, then pruned on the next start or delete (no timer). A thread
// without messages is dropped outright. If the trash write fails the thread stays where it was.
export const TRASH = path.join(DIR, "trash");
export const TRASH_DAYS = 30;
const trashFile = (id) => path.join(TRASH, `${id}.json`);

export function remove(id) {
  load();
  const t = threads.get(id);
  if (!t) return false;
  const msgs = messages(id);
  if (msgs.length) {
    try {
      fs.mkdirSync(TRASH, { recursive: true });
      atomicWrite(trashFile(id), { thread: persistable(t), messages: msgs, deletedAt: new Date().toISOString() });
    } catch (e) { console.error(`threads: trash ${id}: ${e.message}`); return false; }
  }
  threads.delete(id);
  msgCache.delete(id);
  clearTimeout(msgTimers.get(id)); msgTimers.delete(id);
  try { fs.rmSync(msgFile(id), { force: true }); } catch { /* gone */ }
  save();
  pruneTrash();
  return true;
}

// Put a trashed thread back (undo, or "Recently deleted"). Returns the thread or null.
export function restore(id) {
  load();
  if (threads.has(id)) return threads.get(id);
  if (!/^[\w-]+$/.test(id)) return null;
  const d = readJSON(trashFile(id), null);
  if (!d || !d.thread || d.thread.id !== id) return null;
  const t = { ...d.thread, running: false, queued: 0 };
  t.native = { session: t.native?.session ?? null, ...(t.native?.started ? { started: true } : {}) };
  const msgs = Array.isArray(d.messages) ? d.messages : [];
  try { atomicWrite(msgFile(id), msgs); } catch (e) { console.error(`threads: restore ${id}: ${e.message}`); return null; }
  threads.set(id, t);
  save();
  try { fs.rmSync(trashFile(id), { force: true }); } catch { /* restored anyway */ }
  return t;
}

// Trashed threads, newest first: [{thread, deletedAt}] (public fields, no messages).
export function trashList() {
  let names = [];
  try { names = fs.readdirSync(TRASH).filter((f) => f.endsWith(".json")); } catch { return []; }
  const out = [];
  for (const f of names) {
    const d = readJSON(path.join(TRASH, f), null);
    if (d?.thread?.id) out.push({ thread: pub({ ...d.thread, running: false, queued: 0 }), deletedAt: d.deletedAt || null });
  }
  return out.sort((a, b) => (String(a.deletedAt) < String(b.deletedAt) ? 1 : -1));
}

function pruneTrash() {
  const cut = Date.now() - TRASH_DAYS * 86400000;
  let names = [];
  try { names = fs.readdirSync(TRASH); } catch { return; }
  for (const f of names) {
    const p = path.join(TRASH, f);
    try { if (fs.statSync(p).mtimeMs < cut) fs.rmSync(p, { force: true }); } catch { /* next time */ }
  }
}

export function messages(id) {
  load();
  if (!threads.has(id)) return [];
  let m = msgCache.get(id);
  if (!m) {
    m = readJSON(msgFile(id), []);
    if (!Array.isArray(m)) m = [];
    msgCache.set(id, m);
    // Keep the cache small: idle threads are re-read from disk when needed.
    if (msgCache.size > 12) {
      for (const k of msgCache.keys()) {
        if (msgCache.size <= 12) break;
        if (k !== id && !threads.get(k)?.running && !msgTimers.has(k)) msgCache.delete(k);
      }
    }
  }
  return m;
}

export function addMessage(id, msg) {
  const list = messages(id);
  const m = { id: newMessageId(), thread: id, turn: null, ts: new Date().toISOString(), text: "", steps: [],
    error: null, ok: null, endedAt: null, snapshot: null, model: null, ...msg };
  list.push(m);
  if (list.length > MAX_MESSAGES) list.splice(0, list.length - MAX_MESSAGES);
  return m;
}

// Streaming updates call this often: write at most once a second per thread.
export function saveMessages(id, now = false) {
  if (!threads?.has(id)) return;
  const write = () => {
    msgTimers.delete(id);
    const list = msgCache.get(id);
    if (!list || !threads.has(id)) return;
    try { atomicWrite(msgFile(id), list); } catch (e) { console.error(`threads: ${e.message}`); }
  };
  if (now) { clearTimeout(msgTimers.get(id)); write(); return; }
  if (!msgTimers.has(id)) msgTimers.set(id, setTimeout(write, 1000));
}

export function refreshLast(id) {
  const t = threads?.get(id);
  if (t) t.last = lastOf(messages(id));
}
