// Files app back end (apps/files): browse, search, recents, previews, file operations, Trash, clean-up suggestions.
//
// Scope: the home directory and removable media (/run/media/<user>/*). Every path from the page is made absolute, resolved
// through realpath (a link that leads outside is refused) and checked against those roots before anything touches it. The
// home folder itself, the standard folders (Downloads, Documents, ...) and anything under ~/phone can be read but never
// changed; hidden top-level folders and files (~/.config, ~/.ssh, ~/.local, ...) are not served at all (isPrivate). Delete means the freedesktop Trash
// (`gio trash`, ~/.local/share/Trash) so Nautilus and every other app agree; Photos keeps its own Recently Deleted.
// Favourites and view choices live in ~/.local/share/phone/files.json (atomic writes). Thumbnails are cached in
// ~/.cache/phone-files. The file index (Recents, search, clean-up) is built on demand and dropped after a minute.
//
//   GET  /api/files/roots                   -> {ok, home, places:[{id,name,path,exists}], media:[{name,path}], trash:{count,bytes}}
//   GET  /api/files/list?path=&hidden=1     -> {ok, path, name, root, parent, writable, entries:[{n,d,s,m,k,l?,c?}], truncated}
//                                              (n name, d folder, s bytes, m mtime ms, k kind, l link, c item count of a folder)
//   GET  /api/files/recents                 -> {ok, files:[{p,n,s,m,k}]} newest first (at most 120)
//   GET  /api/files/search?q=&path=         -> {ok, results:[{p,n,d,s,m,k}]} (path: only inside that folder; at most 120)
//   GET  /api/files/file?path=[&dl=1]       -> the bytes (Range); html and svg are sandboxed
//   GET  /api/files/thumb?path=&size=N      -> JPEG (images, video, PDF page 1, audio cover); 64..512 square, 1024+ fitted
//   GET  /api/files/pdf?path=&page=N&w=PX   -> JPEG of one PDF page
//   GET  /api/files/text?path=              -> {ok, text, truncated, size} (first 256 KB) or {ok:false, binary:true}
//   GET  /api/files/archive?path=           -> {ok, items:[name], more}
//   GET  /api/files/info?path=              -> {ok, name, path, kind, mime, size, mtime, ctime, mode, items?, w?, h?, duration?, pages?}
//   GET  /api/files/docs                    -> {ok, files:[{p,n,s,m,k}]} every PDF, newest first (Documents app, #352)
//   GET  /api/files/docsearch?path=&q=      -> {ok, results:[{page,before,match,after}], total, pages, hasText} (pdftotext)
//   GET  /api/files/docpending              -> {ok, path, at} the PDF handed to Documents for 20 s (POST /api/files/opendoc {path})
//   GET  /api/files/state                   -> {ok, favorites:[{path,name,exists}], prefs:{sort,dir,view,hidden}}
//   GET  /api/files/trash                   -> {ok, items:[{id,name,orig,at,s,d,k}], bytes}
//   GET  /api/files/openwith?path=          -> {ok, apps:[{id,name}]}
//   GET  /api/files/clean?kind=large|old|dupes|summary
//   GET  /api/files/pending                 -> {ok, path, select, at} handed to the app for 20 s
//   POST /api/files/{mkdir,rename,copy,move,duplicate,trash,restore,purge,compress,extract,favorite,prefs,open,openwith,share,show}
//   event {type:"files-open", path, select, at}   the app is asked to show that folder (or the folder of that file)
// Docs: docs/APPS.md (Files), docs/API.md.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { HOME, PHONE_DIR, STATE_DIR, ENV, readJSON, run, broadcast, apiHeaders, sendFile } from "./util.mjs";
import { appsFor, desktopFile } from "./share.mjs";
import { cacheHit, prunePeriodically } from "./cacheprune.mjs";

const USER = os.userInfo().username;
const MEDIA_BASE = `/run/media/${USER}`;
const DB = path.join(STATE_DIR, "files.json");
const CACHE = path.join(HOME, ".cache/phone-files");
prunePeriodically([[path.join(CACHE, "thumbs"), { maxBytes: 200 << 20, maxAgeMs: 60 * 86400000 }],   // #133 item 7
  [path.join(CACHE, "pdf"), { maxBytes: 200 << 20, maxAgeMs: 30 * 86400000 }]]);
const TRASH = path.join(HOME, ".local/share/Trash");
const PLACES = [["downloads", "Downloads", "Downloads"], ["documents", "Documents", "Documents"], ["pictures", "Pictures", "Pictures"],
  ["videos", "Videos", "Videos"], ["music", "Music", "Music"], ["desktop", "Desktop", "Desktop"]];
const PROTECTED_NAMES = new Set(["Downloads", "Documents", "Pictures", "Videos", "Music", "Desktop", "Public", "Templates", "phone"]);

// ---- kinds and types ------------------------------------------------------------------------------------------
const EXT = {
  image: "jpg jpeg png webp gif heic heif avif bmp tif tiff svg ico jxl",
  video: "mp4 mov webm mkv m4v 3gp avi mpg mpeg ogv",
  audio: "mp3 m4a flac ogg opus wav aac oga wma amr",
  pdf: "pdf",
  archive: "zip tar gz tgz bz2 xz zst 7z rar cbz iso",
  text: "txt md markdown log json phonemod yaml yml toml ini conf cfg csv tsv xml html htm css js mjs ts py sh c h cpp rs go java kt swift sql srt vtt desktop service tex rtf",
  doc: "doc docx odt ppt pptx odp xls xlsx ods epub mobi",
  apk: "apk xapk apks",
};
const KIND = new Map();
for (const [k, v] of Object.entries(EXT)) for (const e of v.split(" ")) KIND.set(e, k);
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic", heif: "image/heif",
  avif: "image/avif", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", svg: "image/svg+xml", ico: "image/x-icon", jxl: "image/jxl",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", mkv: "video/x-matroska", m4v: "video/mp4", "3gp": "video/3gpp", avi: "video/x-msvideo",
  mpg: "video/mpeg", mpeg: "video/mpeg", ogv: "video/ogg", mp3: "audio/mpeg", m4a: "audio/mp4", flac: "audio/flac", ogg: "audio/ogg",
  oga: "audio/ogg", opus: "audio/ogg", wav: "audio/x-wav", aac: "audio/aac", wma: "audio/x-ms-wma", amr: "audio/amr", pdf: "application/pdf",
  zip: "application/zip", tar: "application/x-tar", gz: "application/gzip", tgz: "application/gzip", bz2: "application/x-bzip2", xz: "application/x-xz",
  zst: "application/zstd", "7z": "application/x-7z-compressed", rar: "application/vnd.rar", iso: "application/x-iso9660-image",
  json: "application/json", phonemod: "application/x-phone-mod", html: "text/html", htm: "text/html", css: "text/css", js: "text/javascript", mjs: "text/javascript", md: "text/markdown",
  csv: "text/csv", xml: "text/xml", apk: "application/vnd.android.package-archive", epub: "application/epub+zip",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", odt: "application/vnd.oasis.opendocument.text" };
const extOf = (n) => path.extname(n).slice(1).toLowerCase();
const kindOf = (n, dir) => (dir ? "folder" : KIND.get(extOf(n)) || "file");
const mimeOf = (n) => { const e = extOf(n); return MIME[e] || (KIND.get(e) === "text" ? "text/plain" : "application/octet-stream"); };

// ---- state ----------------------------------------------------------------------------------------------------
const db = { favorites: [], prefs: { sort: "name", dir: "asc", view: "list", hidden: false }, ...readJSON(DB, {}) };
function saveDb() {
  const tmp = DB + ".tmp";
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const fd = fs.openSync(tmp, "w");
    try { fs.writeSync(fd, JSON.stringify(db)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, DB);
  } catch (e) { console.error(`files: ${e.message}`); }
}

// ---- paths ----------------------------------------------------------------------------------------------------
class Err extends Error { constructor(m, code = 400) { super(m); this.code = code; } }
const under = (p, root) => p === root || p.startsWith(root + "/");
let homeReal = null;
async function roots() {
  if (!homeReal) homeReal = await fsp.realpath(HOME);
  const out = [homeReal];
  try {
    for (const e of await fsp.readdir(MEDIA_BASE, { withFileTypes: true })) {
      if (e.isDirectory()) { try { out.push(await fsp.realpath(path.join(MEDIA_BASE, e.name))); } catch { /* gone */ } }
    }
  } catch { /* no removable media */ }
  return out;
}
// Resolve a path from the page. leaf: do not follow a link in the last component (rename, trash, copy of a link).
async function locate(p, leaf = false) {
  if (typeof p !== "string" || !p || p.length > 4000 || p.includes("\0") || !path.isAbsolute(p)) throw new Err("bad path");
  const abs = path.resolve(p);
  let real;
  try {
    real = leaf && abs !== "/" ? path.join(await fsp.realpath(path.dirname(abs)), path.basename(abs)) : await fsp.realpath(abs);
  } catch { throw new Err("no such file", 404); }
  const rts = await roots();
  const root = rts.find((r) => under(real, r));
  if (!root) throw new Err("outside the phone's files", 403);
  if (root === homeReal && isPrivate(real)) throw new Err("a private folder: hidden folders and files of the home folder are not served", 403);
  return { path: real, root, home: root === homeReal };
}
// Hidden top-level folders and files of the home folder (~/.ssh, ~/.config, ~/.local, ~/.bash_history, agent logins)
// hold keys and tokens: not listed into, read, copied, shared or opened through the API (2026-10-31; before, read-only
// but readable by any local caller). Their names still show in a listing with hidden=1. The Trash is the exception.
function isPrivate(real) {
  const rel = path.relative(homeReal, real);
  if (!rel || !rel.split("/")[0].startsWith(".")) return false;
  return !under(real, path.join(homeReal, ".local/share/Trash"));
}
function isProtected(real, root) {
  if (real === root) return true;
  if (root !== homeReal) return false;
  const rel = path.relative(homeReal, real);
  const first = rel.split("/")[0];
  if (first.startsWith(".")) return true;
  return !rel.includes("/") && PROTECTED_NAMES.has(first) || first === "phone";
}
function writableDir(real, root) {
  if (root !== homeReal) return true;
  if (real === root) return true;
  const first = path.relative(homeReal, real).split("/")[0];
  return !first.startsWith(".") && first !== "phone";
}
// A new name in the home folder (mkdir, rename, copy, move, compress) may not make a hidden top-level entry or one in
// ~/phone: writableDir's rule applied to the target itself (bug audit 2026-11-18: renaming ~/notes.sh to ".profile" or
// moving ~/Documents/.bashrc to ~ wrote into the private names that locate() refuses to serve).
function newTarget(to, root) {
  if (!writableDir(to, root)) throw new Err("that name is kept for the phone's own files", 403);
  return to;
}
const goodName = (n) => typeof n === "string" && (n = n.trim()) && Buffer.byteLength(n) <= 255 && !n.includes("/") && !n.includes("\0") && n !== "." && n !== "..";
const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const exists = async (p) => { try { await fsp.lstat(p); return true; } catch { return false; } };
function splitExt(n) {
  const m = /(\.tar\.[a-z0-9]{1,4}|\.[^./ ]{1,12})$/i.exec(n);
  return m && m.index > 0 ? [n.slice(0, m.index), m[0]] : [n, ""];
}
// A name that is free in dir: "a.txt" -> "a (1).txt" ("a copy.txt", "a copy 2.txt" for duplicates).
async function freeName(dir, name, copy) {
  if (!(await exists(path.join(dir, name)))) return name;
  const [b, e] = splitExt(name);
  for (let i = copy ? 1 : 1; i < 10000; i++) {
    const n = copy ? `${b} copy${i > 1 ? " " + i : ""}${e}` : `${b} (${i})${e}`;
    if (!(await exists(path.join(dir, n)))) return n;
  }
  throw new Err("no free name");
}

// ---- processes --------------------------------------------------------------------------------------------------
const queue = [];
let busy = 0;
function limited(fn) {   // at most 2 thumbnail or page jobs at once (the phone has little memory to spare)
  return new Promise((resolve, reject) => {
    const go = () => { busy++; fn().then(resolve, reject).finally(() => { busy--; const n = queue.shift(); if (n) n(); }); };
    if (busy < 2) go(); else queue.push(go);
  });
}
const nice = (cmd, args, timeout) => run("nice", ["-n", "10", cmd, ...args], { timeout });
function launch(cmd, id) {
  spawn(path.join(PHONE_DIR, "bin/hypr"), ["exec", ...(id ? ["--id", id] : []), cmd], { env: ENV, detached: true, stdio: "ignore" }).unref();
}
const post = (p, body) => fetch(`http://127.0.0.1:${process.env.PORT || 7777}${p}`, { method: "POST", headers: apiHeaders({ "Content-Type": "application/json" }),
  body: JSON.stringify(body) }).then((r) => r.json()).catch(() => ({ ok: false, error: "the phone shell did not answer" }));

// ---- listing ----------------------------------------------------------------------------------------------------
async function entryOf(dir, e) {
  const p = path.join(dir, e.name);
  let ls, st;
  try { ls = await fsp.lstat(p); } catch { return null; }
  const link = ls.isSymbolicLink();
  st = ls;
  if (link) { try { st = await fsp.stat(p); } catch { /* broken link: shown as a file */ } }
  const d = st.isDirectory();
  const o = { n: e.name, d, s: d ? 0 : st.size, m: Math.round(st.mtimeMs), k: kindOf(e.name, d) };
  if (link) o.l = 1;
  return o;
}
async function list(q) {
  const loc = await locate(q.get("path"));
  const st = await fsp.stat(loc.path);
  if (!st.isDirectory()) throw new Err("not a folder");
  const hidden = q.get("hidden") === "1";
  let ents = [];
  try { ents = await fsp.readdir(loc.path, { withFileTypes: true }); } catch (e) { throw new Err(e.code === "EACCES" ? "no permission" : "cannot read this folder", 403); }
  if (!hidden) ents = ents.filter((e) => !e.name.startsWith("."));
  const truncated = ents.length > 6000;
  ents = ents.slice(0, 6000);
  const entries = [];
  for (let i = 0; i < ents.length; i += 64) {
    const part = await Promise.all(ents.slice(i, i + 64).map((e) => entryOf(loc.path, e)));
    for (const x of part) if (x) entries.push(x);
  }
  // item counts for the first folders (cheap readdir; the list shows "12 items")
  const dirs = entries.filter((e) => e.d).slice(0, 150);
  for (let i = 0; i < dirs.length; i += 32) {
    await Promise.all(dirs.slice(i, i + 32).map(async (e) => {
      try { e.c = (await fsp.readdir(path.join(loc.path, e.n))).filter((x) => hidden || !x.startsWith(".")).length; } catch { /* unreadable */ }
    }));
  }
  const isRoot = loc.path === loc.root;
  return { ok: true, path: loc.path, name: isRoot ? (loc.home ? "On This Phone" : path.basename(loc.root)) : path.basename(loc.path), root: loc.root,
    parent: isRoot ? null : path.dirname(loc.path), writable: writableDir(loc.path, loc.root), entries, truncated };
}

// ---- the file index (Recents, search, clean-up) -----------------------------------------------------------------
const SKIP = new Set(["node_modules", "phone", "build", "Android", "snap", "__pycache__", "lost+found"]);
let idx = null, idxAt = 0, idxJob = null, idxDrop = null;
async function buildIndex() {
  const files = [], dirs = [];
  const t0 = Date.now();
  const rts = await roots();
  for (const root of rts) {
    const stack = [[root, 0]];
    while (stack.length && files.length < 90000 && Date.now() - t0 < 25000) {
      const [dir, depth] = stack.pop();
      let ents;
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
      const kept = ents.filter((e) => !e.name.startsWith(".") && !(dir === root && SKIP.has(e.name)) && !(SKIP.has(e.name) && e.name !== "build" && e.name !== "Android"));
      for (const e of kept) if (e.isDirectory() && depth < 8) stack.push([path.join(dir, e.name), depth + 1]);
      const fl = kept.filter((e) => e.isFile());
      for (let i = 0; i < fl.length; i += 64) {
        const part = await Promise.all(fl.slice(i, i + 64).map(async (e) => {
          const p = path.join(dir, e.name);
          try { const s = await fsp.stat(p); return { p, n: e.name, ln: e.name.toLowerCase(), s: s.size, m: Math.round(s.mtimeMs), k: kindOf(e.name, false) }; } catch { return null; }
        }));
        for (const x of part) if (x) files.push(x);
      }
      if (depth > 0) {
        for (const e of kept) if (e.isDirectory()) dirs.push({ p: path.join(dir, e.name), n: e.name, ln: e.name.toLowerCase(), m: 0, k: "folder" });
      }
    }
  }
  return { files, dirs, root: homeReal };
}
async function index() {
  if (idx && Date.now() - idxAt < 45000) { clearTimeout(idxDrop); idxDrop = setTimeout(() => { idx = null; }, 90000); idxDrop.unref?.(); return idx; }
  if (!idxJob) {
    idxJob = buildIndex().then((v) => { idx = v; idxAt = Date.now(); clearTimeout(idxDrop); idxDrop = setTimeout(() => { idx = null; }, 90000); idxDrop.unref?.(); return v; })
      .finally(() => { idxJob = null; });
  }
  return idxJob;
}
const pub = (f) => ({ p: f.p, n: f.n, s: f.s, m: f.m, k: f.k });
async function recents() {
  const ix = await index();
  const top = [...ix.files].sort((a, b) => b.m - a.m).slice(0, 120);
  return { ok: true, files: top.map(pub) };
}
async function search(q, scope) {
  const ix = await index();
  const text = String(q || "").trim().toLowerCase();
  if (text.length < 1) return { ok: true, results: [] };
  let base = null;
  if (scope) base = (await locate(scope)).path;
  const parts = text.split(/\s+/);
  const out = [];
  const test = (f, d) => {
    if (base && !(f.p.startsWith(base + "/"))) return;
    if (!parts.every((x) => f.ln.includes(x))) return;
    const s = f.ln.startsWith(text) ? 3 : f.ln.split(/[\s\-_.]+/).some((w) => w.startsWith(parts[0])) ? 2 : 1;
    out.push({ r: d ? s + 0.5 : s, f, d });
  };
  for (const f of ix.files) test(f, false);
  for (const f of ix.dirs) test(f, true);
  out.sort((a, b) => b.r - a.r || b.f.m - a.f.m);
  const top = out.slice(0, 120);
  await Promise.all(top.filter((x) => x.d && !x.f.m).map(async (x) => { try { x.f.m = Math.round((await fsp.stat(x.f.p)).mtimeMs); } catch { /* gone */ } }));
  return { ok: true, results: top.map((x) => ({ ...pub(x.f), d: x.d, s: x.d ? 0 : x.f.s })) };
}

// ---- file bytes, thumbnails, pages -------------------------------------------------------------------------------
async function regular(p) {
  const loc = await locate(p);
  const st = await fsp.stat(loc.path);
  if (!st.isFile()) throw new Err("not a file");
  return { path: loc.path, st };
}
function sendBytes(req, res, f, st, dl) {
  const name = path.basename(f);
  let type = mimeOf(name);
  // The page shares its origin with the home screen: nothing from a user's file may run as a page. HTML shows as text,
  // everything else is sandboxed (no script even when opened directly).
  if (/^text\/(html|xml)|javascript/.test(type)) type = "text/plain";
  if (type.startsWith("text/")) type += "; charset=utf-8";
  const head = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=60", "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'" };
  if (dl) head["Content-Disposition"] = "attachment; filename*=UTF-8''" + encodeURIComponent(name);
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
  if (m && (m[1] || m[2])) {
    const start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
    const end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...head, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
    return sendFile(res, f, { start, end });
  }
  res.writeHead(200, { ...head, "Content-Length": st.size });
  sendFile(res, f);
}
const jobs = new Map();
const cacheKey = (f, st, extra) => crypto.createHash("sha1").update(`${f}|${Math.round(st.mtimeMs)}|${st.size}|${extra}`).digest("hex").slice(0, 24);
// A file that gave no picture (a song with no cover, a broken video) is remembered for a day in OUT.none: Player asked
// for its 10 coverless songs at every start and the server ran a failing ffmpeg for each, in the app's first second
// (#88, 2026-11-07 trace). The key holds the file's mtime and size, so a changed file is tried again at once.
const NONE_MS = 24 * 3600 * 1000;
async function cached(out, make) {
  if (fs.existsSync(out)) { cacheHit(out); return out; }
  try { if (Date.now() - fs.statSync(out + ".none").mtimeMs < NONE_MS) return null; } catch { /* none noted */ }
  if (jobs.has(out)) return jobs.get(out);
  const job = limited(async () => {
    await fsp.mkdir(path.dirname(out), { recursive: true });
    const tmp = out + ".tmp." + process.pid + ".jpg", t0 = Date.now();
    try { await make(tmp); } catch { /* no tool, bad file */ }
    if (!fs.existsSync(tmp)) {
      // a quick failure is the file (no cover); one that ran into its 20 s timeout on a busy phone is tried again
      if (Date.now() - t0 < 15000) { try { fs.writeFileSync(out + ".none", ""); } catch { /* best effort */ } }
      return null;
    }
    fs.renameSync(tmp, out);
    return out;
  }).finally(() => jobs.delete(out));
  jobs.set(out, job);
  return job;
}
function sendJpeg(res, f) {
  if (!f) { res.writeHead(404); return res.end(); }
  const st = fs.statSync(f);
  res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": st.size, "Cache-Control": "private, max-age=604800" });
  sendFile(res, f);
}
async function thumb(res, p, size) {
  const { path: f, st } = await regular(p);
  size = size >= 1024 ? Math.min(4096, size) : Math.min(512, Math.max(64, size || 192));
  const k = kindOf(f, false), crop = size <= 512;
  if (!["image", "video", "pdf", "audio"].includes(k)) { res.writeHead(404); return res.end(); }
  if (k === "image" && st.size > 200 * 1024 * 1024) { res.writeHead(404); return res.end(); }
  const out = path.join(CACHE, "thumbs", cacheKey(f, st, size) + ".jpg");
  const t = await cached(out, async (tmp) => {
    if (k === "video" || k === "audio") {
      const vf = crop ? `scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size}` : `scale='min(${size},iw)':-2`;
      const a = k === "video" ? ["-ss", "0.5"] : [];
      let r = await nice("ffmpeg", ["-v", "error", "-y", ...a, "-i", f, "-an", "-frames:v", "1", "-vf", vf, "-q:v", "4", tmp], 20000);
      if (k === "video" && (!r.ok || !fs.existsSync(tmp))) await nice("ffmpeg", ["-v", "error", "-y", "-i", f, "-an", "-frames:v", "1", "-vf", vf, "-q:v", "4", tmp], 20000);
    } else if (k === "pdf") {
      const base = tmp.replace(/\.jpg$/, "");
      await nice("pdftoppm", ["-f", "1", "-l", "1", "-jpeg", "-singlefile", "-scale-to", String(size), f, base], 20000);
      if (fs.existsSync(base + ".jpg")) fs.renameSync(base + ".jpg", tmp);
    } else {
      await nice("vipsthumbnail", [f, "--size", `${size}x${size}`, ...(crop ? ["--smartcrop", "centre"] : []), "-o", `${tmp}[Q=82,strip]`], 25000);
      if (!fs.existsSync(tmp)) {
        const g = crop ? ["-thumbnail", `${size}x${size}^`, "-gravity", "center", "-extent", `${size}x${size}`] : ["-thumbnail", `${size}x${size}>`];
        await nice("magick", [f + "[0]", "-auto-orient", ...g, "-strip", "-quality", "82", tmp], 30000);
      }
    }
  });
  sendJpeg(res, t);
}
async function pdfPage(res, p, page, w) {
  const { path: f, st } = await regular(p);
  if (kindOf(f, false) !== "pdf") throw new Err("not a PDF");
  page = Math.max(1, Math.min(5000, Math.floor(page) || 1));
  w = Math.max(200, Math.min(2400, Math.floor(w) || 900));
  const out = path.join(CACHE, "pdf", cacheKey(f, st, `${page}|${w}`) + ".jpg");
  const t = await cached(out, async (tmp) => {
    const base = tmp.replace(/\.jpg$/, "");
    await nice("pdftoppm", ["-f", String(page), "-l", String(page), "-jpeg", "-jpegopt", "quality=85", "-singlefile", "-scale-to-x", String(w), "-scale-to-y", "-1", f, base], 40000);
    if (fs.existsSync(base + ".jpg")) fs.renameSync(base + ".jpg", tmp);
  });
  sendJpeg(res, t);
}
async function textOf(p) {
  const { path: f, st } = await regular(p);
  const fd = await fsp.open(f, "r");
  try {
    const buf = Buffer.alloc(Math.min(st.size, 256 * 1024));
    const { bytesRead } = await fd.read(buf, 0, buf.length, 0);
    const b = buf.subarray(0, bytesRead);
    if (b.subarray(0, 8192).includes(0)) return { ok: false, binary: true };
    return { ok: true, text: b.toString("utf8"), truncated: st.size > bytesRead, size: st.size };
  } finally { await fd.close(); }
}
async function archiveOf(p) {
  const { path: f } = await regular(p);
  const r = await run("bsdtar", ["-tf", f], { timeout: 15000 });
  if (!r.ok && !r.out) throw new Err("cannot read this archive");
  const all = r.out.split("\n").filter(Boolean);
  return { ok: true, items: all.slice(0, 300), more: Math.max(0, all.length - 300) };
}

// ---- info -------------------------------------------------------------------------------------------------------
const modeStr = (m) => "rwxrwxrwx".split("").map((c, i) => (m & (1 << (8 - i)) ? c : "-")).join("");
async function info(p) {
  const loc = await locate(p, true);
  const ls = await fsp.lstat(loc.path);
  let st = ls;
  if (ls.isSymbolicLink()) { try { st = await fsp.stat(loc.path); } catch { /* broken */ } }
  const d = st.isDirectory(), name = path.basename(loc.path);
  const o = { ok: true, name, path: loc.path, where: path.dirname(loc.path), kind: kindOf(name, d), mime: d ? "inode/directory" : mimeOf(name), size: st.size, mtime: st.mtimeMs,
    ctime: st.birthtimeMs > 0 ? st.birthtimeMs : st.ctimeMs, mode: modeStr(st.mode & 0o777), link: ls.isSymbolicLink() ? await fsp.readlink(loc.path).catch(() => "") : undefined,
    writable: !isProtected(loc.path, loc.root) && writableDir(path.dirname(loc.path), loc.root), favorite: db.favorites.includes(loc.path) };
  if (d) {
    try { o.items = (await fsp.readdir(loc.path)).length; } catch { /* unreadable */ }
    const r = await run("nice", ["-n", "15", "du", "-sbx", loc.path], { timeout: 8000 });
    const n = Number((r.out.split("\t")[0] || "").trim());
    if (r.ok || n) { o.size = Number.isFinite(n) ? n : o.size; if (!r.ok) o.approx = true; } else o.approx = true;
  } else if (o.kind === "file" && st.size > 0 && st.size < 1 << 30) {
    const r = await run("file", ["-b", "--mime-type", "--", loc.path], { timeout: 3000 });
    if (r.ok && /^[\w.+-]+\/[\w.+-]+$/.test(r.out)) o.mime = r.out;
  }
  if (o.kind === "image") {
    const [w, h] = await Promise.all([run("vipsheader", ["-f", "width", loc.path], { timeout: 4000 }), run("vipsheader", ["-f", "height", loc.path], { timeout: 4000 })]);
    if (w.ok && h.ok) { o.w = +w.out || undefined; o.h = +h.out || undefined; }
  } else if (o.kind === "video" || o.kind === "audio") {
    const r = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration,bit_rate:stream=width,height,codec_name", "-of", "json", loc.path], { timeout: 8000 });
    try {
      const j = JSON.parse(r.out);
      o.duration = +j.format?.duration || undefined;
      o.w = j.streams?.find((s) => s.width)?.width; o.h = j.streams?.find((s) => s.height)?.height;
      o.codec = j.streams?.[0]?.codec_name;
    } catch { /* no probe */ }
  } else if (o.kind === "pdf") {
    const r = await run("pdfinfo", [loc.path], { timeout: 8000 });
    const pg = /^Pages:\s+(\d+)/m.exec(r.out), t = /^Title:\s+(.+)$/m.exec(r.out);
    if (pg) o.pages = +pg[1];
    if (t) o.title = t[1].trim();
  }
  return o;
}

// ---- operations -------------------------------------------------------------------------------------------------
const pathList = (b) => (Array.isArray(b.paths) ? b.paths : b.path ? [b.path] : []).filter((x) => typeof x === "string").slice(0, 2000);
// Items the page may change: resolved without following the last link, not protected.
async function changeable(list) {
  const out = [];
  const seen = new Set();
  for (const p of list) {
    const loc = await locate(p, true);
    if (isProtected(loc.path, loc.root)) throw new Err(`"${path.basename(loc.path)}" is protected and cannot be changed`, 403);
    if (!seen.has(loc.path)) { seen.add(loc.path); out.push(loc); }
  }
  return out;
}
async function destDir(p) {
  const loc = await locate(p);
  if (!(await fsp.stat(loc.path)).isDirectory()) throw new Err("not a folder");
  if (!writableDir(loc.path, loc.root)) throw new Err("this folder cannot be changed", 403);
  return loc;
}
const msg = (e) => (e && e.message ? String(e.message).split("\n")[0].slice(0, 160) : "failed");
async function each(items, fn) {
  const paths = [], failed = [];
  for (const it of items) {
    try { const r = await fn(it); if (r) paths.push(r); } catch (e) { failed.push({ name: path.basename(it.path || ""), error: msg(e) }); }
  }
  return { ok: failed.length < items.length || !items.length, done: paths.length, paths, failed };
}
async function copyOne(src, dir, name) {
  const to = path.join(dir, name);
  await fsp.cp(src, to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
  return to;
}
async function mkdir(b) {
  if (!goodName(b.name)) throw new Err("that name will not do");
  const dir = await destDir(b.dir);
  const to = newTarget(path.join(dir.path, b.name.trim()), dir.root);
  if (await exists(to)) throw new Err("something with that name is already here");
  await fsp.mkdir(to);
  return { ok: true, path: to };
}
async function rename(b) {
  if (!goodName(b.name)) throw new Err("that name will not do");
  const [it] = await changeable([b.path]);
  const to = newTarget(path.join(path.dirname(it.path), b.name.trim()), it.root);
  if (to === it.path) return { ok: true, path: to };
  if (await exists(to)) throw new Err("something with that name is already here");
  await fsp.rename(it.path, to);
  const i = db.favorites.indexOf(it.path);
  if (i >= 0) { db.favorites[i] = to; saveDb(); }
  return { ok: true, path: to };
}
async function copyMove(b, move) {
  const items = await changeable(pathList(b));
  const dir = await destDir(b.to);
  return each(items, async (it) => {
    if (it.path === dir.path || under(dir.path, it.path)) throw new Err("a folder cannot go into itself");
    if (move && path.dirname(it.path) === dir.path) return it.path;
    const name = await freeName(dir.path, path.basename(it.path), false);
    const to = newTarget(path.join(dir.path, name), dir.root);
    if (move) {
      try { await fsp.rename(it.path, to); } catch (e) {
        if (e.code !== "EXDEV") throw e;
        await copyOne(it.path, dir.path, name);
        await fsp.rm(it.path, { recursive: true, force: true });
      }
      const i = db.favorites.indexOf(it.path);
      if (i >= 0) { db.favorites[i] = to; saveDb(); }
      return to;
    }
    return copyOne(it.path, dir.path, name);
  });
}
async function duplicate(b) {
  const items = await changeable(pathList(b));
  return each(items, async (it) => {
    const dir = path.dirname(it.path);
    if (!writableDir(dir, it.root)) throw new Err("this folder cannot be changed", 403);
    return copyOne(it.path, dir, await freeName(dir, path.basename(it.path), true));
  });
}
// One gio per 100 items (#133 item 8), not one per item: 500 files were 500 spawns. Which ones went is read back from
// the files (gone = done); for the rest, gio's own line about it (or its first line) is the error.
async function gioBatch(args, items, target, gone, errText) {
  const paths = [], failed = [];
  for (let i = 0; i < items.length; i += 100) {
    const part = items.slice(i, i + 100);
    const g = await run("gio", [...args, ...part.map(target)], { timeout: 60000 + part.length * 2000 });
    for (const it of part) {
      if (g.ok || await gone(it)) { paths.push(it.path); continue; }
      const lines = g.err.split("\n").filter(Boolean);
      const line = lines.find((l) => l.includes(path.basename(it.path)) || l.includes(encodeURI(path.basename(it.path)))) || lines[0] || "";
      failed.push({ name: path.basename(it.path || ""), error: errText(line.replace(/^gio: (\S+: )?/, "")) });
    }
  }
  return { paths, failed };
}
const missing = (p) => fsp.lstat(p).then(() => false, () => true);
async function trash(b) {
  const items = await changeable(pathList(b));
  const ok = [], failed = [];
  for (const it of items) {
    if (writableDir(path.dirname(it.path), it.root)) ok.push(it);
    else failed.push({ name: path.basename(it.path || ""), error: "this folder cannot be changed" });
  }
  const g = await gioBatch(["trash", "--"], ok, (it) => it.path, (it) => missing(it.path), (e) => e || "could not move to the Trash");
  failed.push(...g.failed);
  for (const p of g.paths) db.favorites = db.favorites.filter((f) => f !== p && !f.startsWith(p + "/"));
  saveDb(); idx = null;
  return { ok: failed.length < items.length || !items.length, done: g.paths.length, paths: g.paths, failed };
}
// Trash listing: the home Trash (~/.local/share/Trash) read from its .trashinfo files.
async function trashList() {
  const infoDir = path.join(TRASH, "info"), filesDir = path.join(TRASH, "files");
  let names = [];
  try { names = (await fsp.readdir(infoDir)).filter((n) => n.endsWith(".trashinfo")); } catch { /* no trash yet */ }
  const items = [];
  for (const n of names) {
    const id = n.slice(0, -10);
    try {
      const t = await fsp.readFile(path.join(infoDir, n), "utf8");
      const op = /^Path=(.*)$/m.exec(t), dd = /^DeletionDate=(.*)$/m.exec(t);
      const orig = op ? decodeURIComponent(op[1].trim()) : "";
      const st = await fsp.lstat(path.join(filesDir, id));
      const d = st.isDirectory();
      items.push({ id, name: path.basename(orig) || id, orig, at: dd ? Date.parse(dd[1].trim()) || st.mtimeMs : st.mtimeMs, s: d ? 0 : st.size, d, k: kindOf(id, d) });
    } catch { /* an entry without its file */ }
  }
  items.sort((a, b) => b.at - a.at);
  return items;
}
async function trashBytes() {
  const r = await run("nice", ["-n", "15", "du", "-sbx", path.join(TRASH, "files")], { timeout: 8000 });
  return Number((r.out.split("\t")[0] || "").trim()) || 0;
}
const trashId = (s) => typeof s === "string" && s.length > 0 && s.length < 256 && !s.includes("/") && s !== "." && s !== "..";
async function restore(b) {
  const have = new Set((await trashList()).map((i) => i.id));
  const ids = (Array.isArray(b.ids) ? b.ids : []).filter((i) => trashId(i) && have.has(i)).slice(0, 2000);
  const items = ids.map((i) => ({ path: i }));
  const g = await gioBatch(["trash", "--restore"], items, (it) => "trash:///" + encodeURIComponent(it.path), (it) => missing(path.join(TRASH, "files", it.path)),
    (e) => (/exist/i.test(e) ? "a file with that name is already in its old place" : e || "could not restore"));
  idx = null;
  return { ok: g.failed.length < items.length || !items.length, done: g.paths.length, paths: g.paths, failed: g.failed };
}
async function purge(b) {
  if (b.all === true) {
    const g = await run("gio", ["trash", "--empty"], { timeout: 120000 });
    return { ok: g.ok, error: g.ok ? undefined : g.err };
  }
  const have = new Set((await trashList()).map((i) => i.id));
  const ids = (Array.isArray(b.ids) ? b.ids : []).filter((i) => trashId(i) && have.has(i)).slice(0, 2000);
  const items = ids.map((i) => ({ path: i }));
  const g = await gioBatch(["remove"], items, (it) => "trash:///" + encodeURIComponent(it.path), (it) => missing(path.join(TRASH, "files", it.path)), (e) => e || "could not delete");
  return { ok: g.failed.length < items.length || !items.length, done: g.paths.length, paths: g.paths, failed: g.failed };
}
async function compress(b) {
  const items = await changeable(pathList(b));
  if (!items.length) throw new Err("nothing to compress");
  const dir = path.dirname(items[0].path);
  if (!items.every((i) => path.dirname(i.path) === dir)) throw new Err("choose items from one folder");
  if (!writableDir(dir, items[0].root)) throw new Err("this folder cannot be changed", 403);
  let want = typeof b.name === "string" && goodName(b.name) ? b.name.trim() : items.length === 1 ? splitExt(path.basename(items[0].path))[0] + ".zip" : "Archive.zip";
  if (!/\.zip$/i.test(want)) want += ".zip";
  const name = await freeName(dir, want, false);
  newTarget(path.join(dir, name), items[0].root);
  const tmp = path.join(dir, `.${name}.${process.pid}.part`);
  const r = await run("nice", ["-n", "10", "bsdtar", "--format", "zip", "-cf", tmp, "-C", dir, "--", ...items.map((i) => path.basename(i.path))], { timeout: 600000 });
  if (!r.ok) { await fsp.rm(tmp, { force: true }); throw new Err(r.err || "could not compress"); }
  await fsp.rename(tmp, path.join(dir, name));
  return { ok: true, path: path.join(dir, name) };
}
async function extract(b) {
  const { path: f } = await regular(b.path);
  if (kindOf(f, false) !== "archive") throw new Err("this is not an archive");
  const dir = path.dirname(f);
  const loc = await destDir(dir);
  const base = splitExt(path.basename(f))[0] || "Extracted";
  const name = await freeName(loc.path, base, false);
  const to = path.join(loc.path, name);
  await fsp.mkdir(to);
  const r = await run("nice", ["-n", "10", "bsdtar", "-xf", f, "-C", to, "--no-same-owner", "--no-same-permissions"], { timeout: 900000 });
  if (!r.ok) { await fsp.rm(to, { recursive: true, force: true }); throw new Err(r.err || "could not extract"); }
  // one top-level folder with the archive's name inside: lift it up one level
  return { ok: true, path: to };
}

// ---- open, open with, share, show ----------------------------------------------------------------------------------
async function openFile(b) {
  const { path: f } = await regular(b.path);
  const name = path.basename(f), mime = mimeOf(name), k = kindOf(name, false);
  // Every picture and video goes to our Photos app when it knows the file (its library folders); Photos answers
  // "no such photo" for the rest, which then open in whatever app the phone has for that type (GNOME's Image Viewer is
  // gone, #238, so the browser takes those).
  if (k === "image" || k === "video") {
    const r = await post("/api/photos/open", { path: f });
    if (r.ok) return { ok: true, via: "photos" };
  }
  const apps = (await appsFor(mime)).filter((a) => a.kind === "app");
  if (!apps.length) return { ok: false, error: "No app on this phone opens this kind of file" };
  const df = desktopFile(apps[0].id.slice(4));
  if (!df) return { ok: false, error: "No app on this phone opens this kind of file" };
  launch("gio launch " + sq(df) + " " + sq(f), apps[0].id.slice(4).replace(/\.desktop$/, ""));
  return { ok: true, via: apps[0].label };
}
async function openWith(b) {
  const { path: f } = await regular(b.path);
  const id = String(b.app || "");
  if (!/^[\w.-]+\.desktop$/.test(id)) throw new Err("no such app");
  const df = desktopFile(id);
  if (!df) throw new Err("no such app");
  launch("gio launch " + sq(df) + " " + sq(f), id.replace(/\.desktop$/, ""));
  return { ok: true };
}
async function share(b) {
  const items = [];
  for (const p of pathList(b).slice(0, 50)) items.push(await locate(p));
  const files = [];
  for (const it of items) {
    const st = await fsp.stat(it.path);
    if (st.isFile()) files.push(it.path);
    else if (st.isDirectory()) {   // a folder travels as a zip kept in the cache for a while
      const dir = path.join(CACHE, "share");
      await fsp.mkdir(dir, { recursive: true });
      try { for (const n of await fsp.readdir(dir)) { const f = path.join(dir, n); if (Date.now() - (await fsp.stat(f)).mtimeMs > 3600000) await fsp.rm(f, { force: true }); } } catch { /* ignore */ }
      const out = path.join(dir, path.basename(it.path) + ".zip");
      const r = await run("nice", ["-n", "10", "bsdtar", "--format", "zip", "-cf", out, "-C", path.dirname(it.path), "--", path.basename(it.path)], { timeout: 300000 });
      if (!r.ok) throw new Err("could not zip " + path.basename(it.path));
      files.push(out);
    }
  }
  if (!files.length) throw new Err("nothing to share");
  return post("/api/share/sheet", { files, from: "files" });
}
let pending = { path: null, at: 0 };
async function show(b) {
  let loc = null;
  if (b.path) { try { loc = await locate(b.path); } catch (e) { loc = null; } }
  let dir = null, select = null;
  if (loc) {
    const st = await fsp.stat(loc.path);
    if (st.isDirectory()) dir = loc.path; else { dir = path.dirname(loc.path); select = loc.path; }
  }
  pending = { path: dir, select, at: Date.now() };
  broadcast({ type: "navigate", view: "app", app: "files" });
  broadcast({ type: "files-open", path: dir, select, at: pending.at });
  return { ok: true, path: dir };
}

// ---- Documents app (apps/documents, board #352) ----------------------------------------------------------------
// The PDFs on the phone (newest first, from the same index as Recents), the text of one PDF page by page for search,
// and the hand-off from bin/phone-documents (the application/pdf handler): open that file in the app.
async function docs() {
  const ix = await index();
  return { ok: true, files: ix.files.filter((f) => f.k === "pdf").sort((a, b) => b.m - a.m).slice(0, 400).map(pub) };
}
let docText = { key: null, pages: null };   // the last PDF's text: search keeps asking about the same file
async function pdfText(p) {
  const { path: f, st } = await regular(p);
  if (kindOf(f, false) !== "pdf") throw new Err("not a PDF");
  const key = f + "|" + st.mtimeMs + "|" + st.size;
  if (docText.key !== key) {
    // to a file, not stdout: run() keeps at most 4 MB of output and a long book is more
    const dir = path.join(CACHE, "pdftext");
    await fsp.mkdir(dir, { recursive: true });
    const out = path.join(dir, "last.txt");
    const r = await run("nice", ["-n", "10", "pdftotext", "-enc", "UTF-8", "-l", "2000", f, out], { timeout: 90000 });
    if (!r.ok) throw new Err("could not read the text of this PDF");
    let txt = "";
    try { txt = await fsp.readFile(out, "utf8"); } finally { fsp.rm(out, { force: true }).catch(() => {}); }
    const pages = txt.split("\f");
    if (pages.length > 1 && !pages[pages.length - 1].trim()) pages.pop();
    docText = { key, pages };
  }
  return docText.pages;
}
async function docSearch(p, q) {
  const text = String(q || "").trim().toLowerCase();
  if (!text) return { ok: true, results: [], total: 0 };
  const pages = await pdfText(p);
  const results = [];
  let total = 0;
  pages.forEach((pg, i) => {
    const flat = pg.replace(/\s+/g, " "), low = flat.toLowerCase();
    let at = low.indexOf(text);
    while (at >= 0) {
      total++;
      if (results.length < 300) {
        const a = Math.max(0, at - 40), b = Math.min(flat.length, at + text.length + 60);
        results.push({ page: i + 1, before: (a > 0 ? "..." : "") + flat.slice(a, at), match: flat.slice(at, at + text.length), after: flat.slice(at + text.length, b) + (b < flat.length ? "..." : "") });
      }
      at = low.indexOf(text, at + text.length);
    }
  });
  return { ok: true, results, total, pages: pages.length, hasText: pages.some((t) => t.trim()) };
}
let docPending = { path: null, at: 0 };
async function openDoc(b) {
  const { path: f } = await regular(b.path);
  if (kindOf(f, false) !== "pdf") throw new Err("not a PDF");
  docPending = { path: f, at: Date.now() };
  broadcast({ type: "navigate", view: "app", app: "documents" });
  broadcast({ type: "documents-open", path: f, at: docPending.at });
  return { ok: true, path: f };
}

// ---- clean-up suggestions ------------------------------------------------------------------------------------------
const DAY = 86400000;
async function hashFile(f, size) {
  const h = crypto.createHash("sha1");
  h.update(String(size));
  const fd = await fsp.open(f, "r");
  try {
    const full = size <= 256 * 1024 * 1024, chunk = 64 * 1024, buf = Buffer.alloc(chunk);
    const spots = full ? null : [0, Math.floor(size / 2), Math.max(0, size - chunk)];
    if (full) {
      for (let pos = 0; pos < size; pos += chunk) { const { bytesRead } = await fd.read(buf, 0, chunk, pos); h.update(buf.subarray(0, bytesRead)); }
    } else for (const pos of spots) { const { bytesRead } = await fd.read(buf, 0, chunk, pos); h.update(buf.subarray(0, bytesRead)); }
  } finally { await fd.close(); }
  return h.digest("hex");
}
async function duplicates(ix) {
  const bySize = new Map();
  for (const f of ix.files) { if (f.s < 20 * 1024) continue; const a = bySize.get(f.s); if (a) a.push(f); else bySize.set(f.s, [f]); }
  const groups = [];
  let budget = 4 * 1024 * 1024 * 1024;   // bytes read in one scan
  for (const [size, list] of [...bySize].filter(([, l]) => l.length > 1).sort((a, b) => b[0] * b[1].length - a[0] * a[1].length)) {
    if (list.length > 20 || budget <= 0) continue;
    const by = new Map();
    for (const f of list) {
      try { const h = await hashFile(f.p, size); budget -= Math.min(size, 256 * 1024 * 1024); const a = by.get(h); if (a) a.push(f); else by.set(h, [f]); } catch { /* gone */ }
    }
    for (const g of by.values()) if (g.length > 1) groups.push(g.sort((a, b) => a.m - b.m).map(pub));
    if (groups.length >= 60) break;
  }
  groups.sort((a, b) => b[0].s * (b.length - 1) - a[0].s * (a.length - 1));
  return groups;
}
let dupCache = null;
async function clean(kind) {
  const ix = await index();
  const now = Date.now();
  const rel = (f) => path.relative(ix.root, f.p);
  const large = () => ix.files.filter((f) => f.s >= 50 * 1024 * 1024).sort((a, b) => b.s - a.s).slice(0, 60).map(pub);
  const old = () => ix.files.filter((f) => rel(f).startsWith("Downloads/") && now - f.m > 60 * DAY).sort((a, b) => b.s - a.s).slice(0, 200).map(pub);
  if (kind === "large") return { ok: true, files: large() };
  if (kind === "old") return { ok: true, files: old() };
  if (kind === "dupes") {
    if (!dupCache || now - dupCache.at > 120000) dupCache = { at: now, groups: await duplicates(ix) };
    return { ok: true, groups: dupCache.groups };
  }
  const L = large(), O = old(), tb = await trashBytes();
  const sum = (a) => a.reduce((n, f) => n + f.s, 0);
  return { ok: true, large: { count: ix.files.filter((f) => f.s >= 50 * 1024 * 1024).length, bytes: sum(ix.files.filter((f) => f.s >= 50 * 1024 * 1024)) },
    old: { count: ix.files.filter((f) => rel(f).startsWith("Downloads/") && now - f.m > 60 * DAY).length, bytes: sum(ix.files.filter((f) => rel(f).startsWith("Downloads/") && now - f.m > 60 * DAY)) },
    trash: { count: (await trashList()).length, bytes: tb }, top: L.slice(0, 3) };
}

// ---- roots ----------------------------------------------------------------------------------------------------
async function rootsInfo() {
  await roots();
  const places = [];
  for (const [id, label, dir] of PLACES) {
    const p = path.join(homeReal, dir);
    if (id === "documents") { try { await fsp.mkdir(p, { recursive: true }); } catch { /* ignore */ } }
    places.push({ id, name: label, path: p, exists: await exists(p) });
  }
  const media = [];
  for (const r of (await roots()).slice(1)) media.push({ name: path.basename(r), path: r });
  let tc = 0;
  try { tc = (await fsp.readdir(path.join(TRASH, "info"))).length; } catch { /* none */ }
  return { ok: true, home: homeReal, places, media, trash: { count: tc } };
}

// ---- HTTP ----------------------------------------------------------------------------------------------------
function json(res, v, code = 200) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(v));
}
function readBody(req) {
  return new Promise((resolve) => {
    const parts = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n <= 1 << 20) parts.push(c); });
    req.on("end", () => { try { resolve(n > 1 << 20 ? {} : JSON.parse(Buffer.concat(parts).toString("utf8") || "{}")); } catch { resolve({}); } });
    req.on("error", () => resolve({}));
  });
}
const changed = (dirs) => broadcast({ type: "files", dirs });

export async function serve(req, res, url) {
  const p = url.pathname, q = url.searchParams;
  try {
    if (req.method === "GET") {
      switch (p) {
        case "/api/files/roots": json(res, await rootsInfo()); return true;
        case "/api/files/list": json(res, await list(q)); return true;
        case "/api/files/recents": json(res, await recents()); return true;
        case "/api/files/search": json(res, await search(q.get("q"), q.get("path"))); return true;
        case "/api/files/file": { const { path: f, st } = await regular(q.get("path")); sendBytes(req, res, f, st, q.get("dl") === "1"); return true; }
        case "/api/files/thumb": await thumb(res, q.get("path"), +q.get("size") || 192); return true;
        case "/api/files/pdf": await pdfPage(res, q.get("path"), +q.get("page"), +q.get("w")); return true;
        case "/api/files/text": json(res, await textOf(q.get("path"))); return true;
        case "/api/files/archive": json(res, await archiveOf(q.get("path"))); return true;
        case "/api/files/info": json(res, await info(q.get("path"))); return true;
        case "/api/files/docs": json(res, await docs()); return true;
        case "/api/files/docsearch": json(res, await docSearch(q.get("path"), q.get("q"))); return true;
        case "/api/files/docpending": json(res, { ok: true, ...(Date.now() - docPending.at < 20000 ? docPending : { path: null }), at: docPending.at }); return true;
        case "/api/files/state": {
          const favorites = [];
          for (const f of db.favorites) favorites.push({ path: f, name: path.basename(f), exists: await exists(f) });
          json(res, { ok: true, favorites, prefs: db.prefs });
          return true;
        }
        case "/api/files/trash": json(res, { ok: true, items: await trashList(), bytes: await trashBytes() }); return true;
        case "/api/files/openwith": {
          const { path: f } = await regular(q.get("path"));
          json(res, { ok: true, apps: (await appsFor(mimeOf(f))).filter((a) => a.kind === "app").map((a) => ({ id: a.id.slice(4), name: a.label })) });
          return true;
        }
        case "/api/files/clean": json(res, await clean(q.get("kind") || "summary")); return true;
        case "/api/files/pending": json(res, { ok: true, ...(Date.now() - pending.at < 20000 ? pending : { path: null, select: null }), at: pending.at }); return true;
        default: return false;
      }
    }
    if (req.method !== "POST") return false;
    const b = await readBody(req);
    let r;
    switch (p) {
      case "/api/files/mkdir": r = await mkdir(b); changed([path.dirname(r.path)]); break;
      case "/api/files/rename": r = await rename(b); changed([path.dirname(r.path)]); break;
      case "/api/files/copy": r = await copyMove(b, false); idx = null; changed([]); break;
      case "/api/files/move": r = await copyMove(b, true); idx = null; changed([]); break;
      case "/api/files/duplicate": r = await duplicate(b); idx = null; changed([]); break;
      case "/api/files/trash": r = await trash(b); changed([]); break;
      case "/api/files/restore": r = await restore(b); changed([]); break;
      case "/api/files/purge": r = await purge(b); break;
      case "/api/files/compress": r = await compress(b); idx = null; changed([]); break;
      case "/api/files/extract": r = await extract(b); idx = null; changed([]); break;
      case "/api/files/favorite": {
        const loc = await locate(b.path);
        if (!(await fsp.stat(loc.path)).isDirectory()) throw new Err("only folders can be pinned");
        db.favorites = db.favorites.filter((f) => f !== loc.path);
        if (b.on !== false) db.favorites.push(loc.path);
        saveDb();
        r = { ok: true };
        break;
      }
      case "/api/files/prefs": {
        const pr = db.prefs;
        if (["name", "date", "size", "kind"].includes(b.sort)) pr.sort = b.sort;
        if (b.dir === "asc" || b.dir === "desc") pr.dir = b.dir;
        if (b.view === "list" || b.view === "grid") pr.view = b.view;
        if (typeof b.hidden === "boolean") pr.hidden = b.hidden;
        saveDb();
        r = { ok: true, prefs: pr };
        break;
      }
      case "/api/files/open": r = await openFile(b); break;
      case "/api/files/openwith": r = await openWith(b); break;
      case "/api/files/share": r = await share(b); break;
      case "/api/files/show": r = await show(b); break;
      case "/api/files/opendoc": r = await openDoc(b); break;
      default: return false;
    }
    json(res, r);
    return true;
  } catch (e) {
    if (!(e instanceof Err)) console.error(`files: ${e.stack || e.message}`);
    if (!res.headersSent) json(res, { ok: false, error: msg(e) }, e instanceof Err ? e.code : 500);
    else res.destroy();
    return true;
  }
}
