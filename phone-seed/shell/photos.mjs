// Photos app back end (apps/photos): the library (everything in ~/Pictures, ~/Videos and, as an album, the
// pictures in ~/Downloads), favourites, albums, Recently Deleted, EXIF info, edit saves, sharing.
//
// An item id is its path under HOME: "Pictures/IMG_20261016_041639.jpg", "Pictures/Screenshots/Screenshot_....png",
// "Videos/VID_....mp4", "Downloads/x.png". Ids in Recently Deleted are "trash/<tid>.<ext>". Every id is checked
// (no "..", no hidden names, one of the three roots, a media extension, a real file inside the root) before a path
// is made from it. Favourites, albums and the trash list live in ~/.local/share/phone/photos.json (written
// atomically, so a cleared web app store loses nothing). Deleted files move to ~/.local/share/phone/photos-trash and
// are purged after 30 days. Thumbnails are cached in ~/.cache/phone-photos/thumbs (key: id, ctime, size, edge).
//
//   GET  /api/photos/library              -> {ok, rev, items:[{id, t, k, o, s, d?, p?}]} newest first (t: taken ms from the
//                                            file name or mtime; k: "i" image | "v" video; o: "c" camera | "s" screenshot |
//                                            "d" Downloads | "o" other; s: bytes; d: video seconds; p: still being merged)
//   GET  /api/photos/state                -> {ok, favorites:[id], albums:[{id, name, items:[id]}], trash:[{id, orig, t, k, o, s,
//                                            d, at, left}]} (left: days until the purge)
//   GET  /api/photos/thumb?id=X[&size=N]  -> JPEG, square crop of 320 px (size up to 512), or the whole picture fitted to
//                                            N px (size 1024 to 4096: what the viewer shows for HEIC and the like)
//   GET  /api/photos/file?id=X            -> the file (Range for videos)
//   GET  /api/photos/info?id=X            -> {ok, name, path, size, mtime, taken, w, h, kind, duration, exif, gps, place, edited}
//   GET  /api/photos/search?q=TEXT        -> {ok, ids}: screenshots whose Live Text (shell/shots.mjs cache) holds TEXT
//   POST /api/photos/delete {ids}         -> {ok, moved}: to Recently Deleted
//   POST /api/photos/restore {ids}        -> {ok, restored}      POST /api/photos/purge {ids | all:true} -> {ok, removed}
//   POST /api/photos/favorite {ids, on}   -> {ok}
//   POST /api/photos/album {action: create|rename|delete|add|remove, id?, name?, ids?} -> {ok, album?}
//   POST /api/photos/save?id=X&mode=copy|replace  body = JPEG or PNG bytes -> {ok, id}: edited picture; mode=tmp -> {ok, path} a copy under ~/.cache/phone-photos/share for the share sheet; replace keeps the
//                                            original aside for POST /api/photos/revert {id}
//   POST /api/photos/hide {ids, on}       -> {ok}: into or out of the Hidden album (state.hidden lists them; the app keeps them out of the
//                                            Library, Recents, search and the other albums)
//   POST /api/photos/ocr {id}             -> {ok, w, h, text, lines:[{text,x,y,w,h,words}], codes:[{type,data}]}: Live Text and QR codes of
//                                            any picture (shots.mjs ocrFile; cached; one job at a time)
//   POST /api/photos/trim {id, start, end, mode:copy|replace} -> {ok, id}: a video cut with ffmpeg stream copy (replace keeps the original)
//   POST /api/photos/done                 -> {ok}: the editor opened with mode "edit" is finished: closes the app, focuses the window that
//                                            was in front when it opened
//   POST /api/photos/share {ids}          -> the share sheet with those files (POST /api/share/sheet)
//   POST /api/photos/copy {id}            -> {ok}: the picture to the Wayland clipboard
//   POST /api/photos/open {id | name | path, mode?: text|markup|edit} -> {ok}: opens the app on that item (name: the Camera app's name for it;
//                                            path: an absolute file, bin/phone-photos); GET /api/photos/pending (20 s)
//   event {type:"photos", rev}            the library or its state changed (a new photo, a delete, an album)
//   event {type:"photos-open", id, at}    the app is asked to show that item
// Docs: docs/APPS.md (Photos), docs/API.md.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { HOME, STATE_DIR, ENV, PHONE_DIR, readJSON, broadcast, apiHeaders, sendFile } from "./util.mjs";
import * as camera from "./camera.mjs";
import { placeName } from "./placename.mjs";
import { ocrFile } from "./shots.mjs";
import { run as runCmd } from "./util.mjs";
import { watchTree } from "./watchtree.mjs";
import { cacheHit, prunePeriodically } from "./cacheprune.mjs";

const PICS = path.join(process.env.XDG_PICTURES_DIR || path.join(HOME, "Pictures"));
const VIDS = path.join(HOME, "Videos");
const DOWNLOADS = path.join(HOME, "Downloads");
const ROOTS = { Pictures: PICS, Videos: VIDS, Downloads: DOWNLOADS };
const TRASH = path.join(STATE_DIR, "photos-trash");
const ORIGINALS = path.join(STATE_DIR, "photos-originals");
const DB = path.join(STATE_DIR, "photos.json");
const CACHE = path.join(HOME, ".cache/phone-photos");
const THUMBS = path.join(CACHE, "thumbs");
const META = path.join(CACHE, "meta.json");
const OCR_CACHE = path.join(HOME, ".cache/phone/shots");
prunePeriodically([[THUMBS, { maxBytes: 400 << 20, maxAgeMs: 90 * 86400000 }]]);   // #133 item 7
const KEEP_DAYS = 30;
const IMG_RE = /\.(jpe?g|png|webp|gif|heic|heif|avif|bmp|tiff?)$/i;
const VID_RE = /\.(mp4|mov|webm|mkv|m4v|3gp)$/i;
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic", heif: "image/heif",
  avif: "image/avif", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
  mkv: "video/x-matroska", m4v: "video/mp4", "3gp": "video/3gpp" };
const mimeOf = (f) => MIME[path.extname(f).slice(1).toLowerCase()] || "application/octet-stream";
const stampOf = (n) => /(\d{4})(\d{2})(\d{2})[_-](\d{2})(\d{2})(\d{2})/.exec(n);

// --- state: favourites, albums, trash list, originals kept by "replace" -------------------------------------
const db = { favorites: [], albums: [], trash: {}, originals: {}, hidden: [], ...readJSON(DB, {}) };
let favs = new Set(db.favorites);
let hid = new Set(db.hidden);
function saveDb() {
  db.favorites = [...favs];
  db.hidden = [...hid];
  const tmp = DB + ".tmp";
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    const fd = fs.openSync(tmp, "w");
    try { fs.writeSync(fd, JSON.stringify(db)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, DB);
  } catch (e) { console.error(`photos: ${e.message}`); }
}

// --- ids and paths ------------------------------------------------------------------------------------------
const inside = (f, root) => f === root || f.startsWith(root + path.sep);
const tidOk = (s) => /^[0-9a-f]{12}\.[a-z0-9]{2,5}$/.test(s);
const isTrashId = (id) => typeof id === "string" && id.startsWith("trash/");
// -> absolute path of a media file this module may touch, or null
function resolveId(id) {
  if (typeof id !== "string" || id.length > 400 || id.includes("\0")) return null;
  const parts = id.split("/");
  if (parts.length < 2 || parts.some((p) => !p || p === "." || p === ".." || p.startsWith("."))) return null;
  let f, root;
  if (parts[0] === "trash") {
    if (parts.length !== 2 || !tidOk(parts[1]) || !db.trash[parts[1]]) return null;
    root = TRASH; f = path.join(TRASH, parts[1]);
  } else {
    root = ROOTS[parts[0]];
    if (!root) return null;
    f = path.join(root, ...parts.slice(1));
    if (!inside(f, root) || !(IMG_RE.test(f) || (VID_RE.test(f) && parts[0] !== "Downloads"))) return null;
  }
  try {
    if (!fs.statSync(f).isFile()) return null;
    if (!inside(fs.realpathSync(f), fs.realpathSync(root))) return null;   // a symlink out of the root
  } catch { return null; }
  return f;
}
const idOf = (f) => path.relative(HOME, f).split(path.sep).join("/");
// the Camera app's names: IMG_x.jpg, VID_x.mp4, Screenshots/x.png
export const cameraId = (name) => (/^VID_/.test(name) ? "Videos/" : "Pictures/") + name;
function resolveAny(b) {
  if (b.id && resolveId(b.id)) return b.id;
  if (typeof b.name === "string" && b.name && !b.name.includes("..") && (resolveId(cameraId(b.name)) || camera.pendingNames().includes(b.name))) return cameraId(b.name);
  if (typeof b.path === "string" && path.isAbsolute(b.path)) {
    let f = b.path;
    try { f = fs.realpathSync(f); } catch { return null; }
    for (const [n, r] of Object.entries(ROOTS)) {
      let rr = r; try { rr = fs.realpathSync(r); } catch {}
      if (inside(f, rr)) { const id = n + "/" + path.relative(rr, f).split(path.sep).join("/"); if (resolveId(id)) return id; }
    }
  }
  return null;
}

// --- the library --------------------------------------------------------------------------------------------
let rev = 1;
let cache = null;                     // {at, items}
let meta = readJSON(META, {});        // id -> {c: ctimeMs, d: seconds, w, h}
let metaTimer = null;
const touchMeta = () => { clearTimeout(metaTimer); metaTimer = setTimeout(() => {
  try { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(META + ".tmp", JSON.stringify(meta)); fs.renameSync(META + ".tmp", META); } catch {}
}, 2000); };

// The folders the library reads and how deep (#133 items 3 and 9: the walk and the watches use the same depths).
const LIB_ROOTS = [{ dir: PICS, rel: "Pictures/", depth: 5, imagesOnly: false }, { dir: VIDS, rel: "Videos/", depth: 3, imagesOnly: false },
  { dir: DOWNLOADS, rel: "Downloads/", depth: 1, imagesOnly: true }];

// Async (#133 item 3): a big library walked with readdirSync and statSync held every request while it ran.
async function walk(root, rel, depth, out, imagesOnly) {
  let ents;
  try { ents = await fsp.readdir(root, { withFileTypes: true }); } catch { return; }
  const subs = [];
  for (const e of ents) {
    if (e.name.startsWith(".")) continue;
    const f = path.join(root, e.name);
    if (e.isDirectory()) { if (depth > 0) subs.push(walk(f, rel + e.name + "/", depth - 1, out, imagesOnly)); continue; }
    if (!e.isFile()) continue;
    const img = IMG_RE.test(e.name), vid = !imagesOnly && VID_RE.test(e.name);
    if (!img && !vid) continue;
    out.push({ f, rel: rel + e.name, vid });
  }
  await Promise.all(subs);
}

async function listFiles() {
  const out = [];
  await Promise.all(LIB_ROOTS.map((r) => walk(r.dir, r.rel, r.depth, out, r.imagesOnly)));
  const items = [];
  for (let i = 0; i < out.length; i += 64) {          // 64 stats at a time
    const sts = await Promise.all(out.slice(i, i + 64).map(({ f }) => fsp.stat(f).catch(() => null)));
    sts.forEach((st, j) => { if (st) items.push(itemOf(out[i + j].rel, st, out[i + j].vid)); });
  }
  return items;
}
function itemOf(id, st, vid) {
  const base = path.basename(id), m = stampOf(base);
  let t = st.mtimeMs;
  if (m) t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
  const o = id.startsWith("Downloads/") ? "d" : id.startsWith("Pictures/Screenshots/") ? "s" : /^(IMG|VID)_\d{8}_\d{6}/.test(base) ? "c" : "o";
  const it = { id, t: Math.round(t), k: vid ? "v" : "i", o, s: st.size, c: st.ctimeMs };
  return it;
}

// video lengths: ffprobe once per file, kept in meta.json (a few videos, 2 at a time)
async function probeDurations(items) {
  const need = items.filter((it) => it.k === "v" && !(meta[it.id] && meta[it.id].c === it.c && meta[it.id].d != null));
  let i = 0;
  await Promise.all([0, 1].map(async () => {
    while (i < need.length) {
      const it = need[i++];
      const r = await camera.runProc("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=width,height", "-of", "json", path.join(HOME, it.id)], 8000);
      let d = 0, w = 0, h = 0;
      try { const j = JSON.parse(r.out); d = +j.format?.duration || 0; w = j.streams?.find((s) => s.width)?.width || 0; h = j.streams?.find((s) => s.height)?.height || 0; } catch {}
      meta[it.id] = { c: it.c, d: Math.round(d * 10) / 10, w, h };
      touchMeta();
    }
  }));
}

// Kept until a watch sees a change (dirty), 60 s at most in case one was missed, 4 s while a burst is being merged
// (its stand-in goes when the merged file lands). Callers at the same moment share one walk.
let libWalk = null;
function library() {
  if (cache && Date.now() - cache.at < (cache.pending ? 4000 : 60000)) return Promise.resolve(cache.items);
  if (libWalk && libWalk.rev === rev) return libWalk.p;
  const at = rev;
  const p = readLibrary(at).finally(() => { if (libWalk && libWalk.p === p) libWalk = null; });
  libWalk = { rev: at, p };
  return p;
}
async function readLibrary(at) {
  const items = await listFiles();
  let pending = false;
  const seen = new Set(items.map((i) => i.id));
  for (const n of camera.pendingNames()) {   // a burst still being merged: its preview frame stands in
    const id = cameraId(n);
    if (!seen.has(id)) pending = true;
    if (!seen.has(id)) items.push({ id, t: Date.now(), k: "i", o: "c", s: 0, c: 0, p: 1, ...(stampOf(n) ? { t: new Date(+stampOf(n)[1], +stampOf(n)[2] - 1, +stampOf(n)[3], +stampOf(n)[4], +stampOf(n)[5], +stampOf(n)[6]).getTime() } : {}) });
  }
  await probeDurations(items);
  for (const it of items) { if (it.k === "v" && meta[it.id]) it.d = meta[it.id].d; delete it.c; }
  items.sort((a, b) => b.t - a.t || (a.id < b.id ? 1 : -1));
  if (at === rev) cache = { at: Date.now(), items, pending };     // a change during the walk: not kept
  return items;
}
const dirty = () => { cache = null; rev++; };

// A new file in Pictures or Videos: the next library read sees it and open pages are told (debounced: a burst
// writes several files, an edit writes a temp file and renames it).
let changeTimer = null;
function changed() { clearTimeout(changeTimer); changeTimer = setTimeout(() => { dirty(); broadcast({ type: "photos", rev }); }, 500); }
// One watch per folder the library reads, to the same depth (#133 item 9, watchtree.mjs): a recursive watch put one on
// every folder below Downloads, however deep. A folder moved in counts as a change (an album brings its photos).
const trees = LIB_ROOTS.map((r) => {
  try { fs.mkdirSync(r.dir, { recursive: true }); } catch (e) { console.error(`photos: no folder ${r.dir}: ${e.message}`); }
  return watchTree(r.dir, { depth: r.depth, onEvent: (_dir, n) => {
    if (n == null || !path.extname(n)) return changed();
    if (/\.(part|tmp|gt)$/.test(n)) return;
    if (IMG_RE.test(n) || VID_RE.test(n)) changed();
  } });
});
export const _watchedDirs = () => trees.flatMap((t) => t.dirs());   // tests

// --- thumbnails ---------------------------------------------------------------------------------------------
let active = 0;
const waiters = [], jobs = new Map();
async function limited(fn) {
  while (active >= 2) await new Promise((r) => waiters.push(r));
  active++;
  try { return await fn(); } finally { active--; waiters.shift()?.(); }
}
function thumbPath(id, st, size) {
  return path.join(THUMBS, crypto.createHash("sha1").update(`${id}|${Math.round(st.ctimeMs)}|${st.size}|${size}`).digest("hex").slice(0, 24) + ".jpg");
}
// size <= 512: square crop; larger: the whole picture fitted inside size x size (HEIC and other formats the page cannot show)
async function makeThumb(id, f, size) {
  const st = fs.statSync(f), out = thumbPath(id, st, size);
  if (fs.existsSync(out)) { cacheHit(out); return out; }
  if (jobs.has(out)) return jobs.get(out);
  const job = limited(async () => {
    await fsp.mkdir(THUMBS, { recursive: true });
    const tmp = out + ".tmp.jpg";
    const crop = size <= 512;
    if (VID_RE.test(f)) {
      const vf = crop ? `scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size}` : `scale='min(${size},iw)':-2`;
      let r = await camera.runProc("nice", ["-n", "10", "ffmpeg", "-v", "error", "-y", "-ss", "0.3", "-i", f, "-frames:v", "1", "-vf", vf, "-q:v", "4", tmp], 20000);
      if (r.code || !fs.existsSync(tmp)) await camera.runProc("nice", ["-n", "10", "ffmpeg", "-v", "error", "-y", "-i", f, "-frames:v", "1", "-vf", vf, "-q:v", "4", tmp], 20000);
    } else {
      await camera.runProc("nice", ["-n", "10", "vipsthumbnail", f, "--size", `${size}x${size}`, ...(crop ? ["--smartcrop", "centre"] : []), "-o", `${tmp}[Q=80,strip]`], 20000);
      if (!fs.existsSync(tmp)) {   // no libvips, or a format it lacks: ImageMagick
        const g = crop ? ["-thumbnail", `${size}x${size}^`, "-gravity", "center", "-extent", `${size}x${size}`] : ["-thumbnail", `${size}x${size}>`];
        await camera.runProc("nice", ["-n", "10", "magick", f + "[0]", "-auto-orient", ...g, "-strip", "-quality", "80", tmp], 30000);
      }
    }
    if (!fs.existsSync(tmp)) return null;
    fs.renameSync(tmp, out);
    return out;
  }).finally(() => jobs.delete(out));
  jobs.set(out, job);
  return job;
}
async function serveThumb(res, id, size) {
  const f = resolveId(id);
  if (!f) {
    const n = typeof id === "string" ? id.replace(/^(Pictures|Videos)\//, "") : "";
    if (n && camera.pendingNames().includes(n)) return camera.serveThumb(res, n);
    res.writeHead(404); return res.end();
  }
  size = size >= 1024 ? Math.min(4096, size) : Math.min(512, Math.max(64, size || 320));
  let t = null;
  try { t = await makeThumb(id, f, size); } catch {}
  if (!t) { res.writeHead(404); return res.end(); }
  const st = fs.statSync(t);
  res.writeHead(200, { "Content-Type": "image/jpeg", "Content-Length": st.size, "Cache-Control": "private, max-age=604800" });
  sendFile(res, t);
}

// --- files --------------------------------------------------------------------------------------------------
function serveFile(req, res, id) {
  const f = resolveId(id);
  if (!f) {
    const n = typeof id === "string" ? id.replace(/^(Pictures|Videos)\//, "") : "";
    if (n && camera.pendingNames().includes(n)) return camera.serveMedia(req, res, n);
    res.writeHead(404); return res.end();
  }
  const st = fs.statSync(f), type = mimeOf(f);
  const base = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=86400" };
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || "");
  if (m && (m[1] || m[2])) {
    const start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
    const end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
    if (start >= st.size || start > end) { res.writeHead(416, { "Content-Range": `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...base, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 });
    return sendFile(res, f, { start, end });
  }
  res.writeHead(200, { ...base, "Content-Length": st.size });
  sendFile(res, f);
}

// --- EXIF (JPEG): enough for the info panel, no dependency ----------------------------------------------------
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 };
function parseJpeg(buf) {
  const r = { w: 0, h: 0, exif: null };
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return r;
  for (let i = 2; i + 4 < buf.length && buf[i] === 0xff;) {
    const mk = buf[i + 1];
    if (mk === 0xd9 || mk === 0xda) break;
    const len = buf.readUInt16BE(i + 2);
    if (mk === 0xe1 && !r.exif && buf.toString("latin1", i + 4, i + 10) === "Exif\0\0") r.exif = { seg: i, end: i + 2 + len, tiff: i + 10 };
    if (mk >= 0xc0 && mk <= 0xcf && mk !== 0xc4 && mk !== 0xc8 && mk !== 0xcc) { r.h = buf.readUInt16BE(i + 5); r.w = buf.readUInt16BE(i + 7); }
    i += 2 + len;
  }
  return r;
}
function tiffReader(buf, tiff, end) {
  const le = buf.toString("latin1", tiff, tiff + 2) === "II";
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o)), u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  const i32 = (o) => (le ? buf.readInt32LE(o) : buf.readInt32BE(o));
  function ifd(off) {
    const tags = new Map();
    if (tiff + off + 2 > end) return tags;
    const n = Math.min(u16(tiff + off), 200);
    for (let k = 0; k < n; k++) {
      const e = tiff + off + 2 + k * 12;
      if (e + 12 > end) break;
      const type = u16(e + 2), count = u32(e + 4), size = (TYPE_SIZE[type] || 1) * count;
      const at = size <= 4 ? e + 8 : tiff + u32(e + 8);
      if (at + size > end || size > 4096) { tags.set(u16(e), { e, v: null }); continue; }
      let v;
      if (type === 2) v = buf.toString("latin1", at, at + count).replace(/\0.*$/s, "").trim();
      else if (type === 3) v = Array.from({ length: count }, (_, j) => u16(at + j * 2));
      else if (type === 4) v = Array.from({ length: count }, (_, j) => u32(at + j * 4));
      else if (type === 5) v = Array.from({ length: count }, (_, j) => { const d = u32(at + j * 8 + 4); return d ? u32(at + j * 8) / d : 0; });
      else if (type === 10) v = Array.from({ length: count }, (_, j) => { const d = i32(at + j * 8 + 4); return d ? i32(at + j * 8) / d : 0; });
      else if (type === 1 || type === 7) v = Array.from(buf.subarray(at, at + Math.min(count, 8)));
      tags.set(u16(e), { e, v });
    }
    return tags;
  }
  return { ifd, u16 };
}
const one = (t) => (t && Array.isArray(t.v) ? t.v[0] : t ? t.v : undefined);
function readExif(buf, ex) {
  const out = { exif: {}, gps: null, taken: null };
  try {
    const { ifd } = tiffReader(buf, ex.tiff, ex.end);
    const i0 = ifd(buf.toString("latin1", ex.tiff, ex.tiff + 2) === "II" ? buf.readUInt32LE(ex.tiff + 4) : buf.readUInt32BE(ex.tiff + 4));
    const x = i0.has(0x8769) ? ifd(one(i0.get(0x8769))) : new Map();
    const e = out.exif;
    if (one(i0.get(0x10f))) e.make = one(i0.get(0x10f));
    if (one(i0.get(0x110))) e.model = one(i0.get(0x110));
    if (one(x.get(0xa434))) e.lens = one(x.get(0xa434));
    const fn = one(x.get(0x829d)); if (fn) e.fNumber = Math.round(fn * 10) / 10;
    const ex_ = one(x.get(0x829a)); if (ex_) e.exposure = ex_ >= 1 ? `${Math.round(ex_ * 10) / 10} s` : `1/${Math.round(1 / ex_)} s`;
    const iso = one(x.get(0x8827)); if (iso) e.iso = iso;
    const fl = one(x.get(0x920a)); if (fl) e.focal = Math.round(fl * 10) / 10;
    const f35 = one(x.get(0xa405)); if (f35) e.focal35 = f35;
    const ev = one(x.get(0x9204)); if (ev != null && ev !== 0) e.ev = Math.round(ev * 10) / 10;
    const dt = one(x.get(0x9003)) || one(i0.get(0x132));
    const m = typeof dt === "string" && /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(dt);
    if (m) out.taken = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    if (i0.has(0x8825)) {
      const g = ifd(one(i0.get(0x8825)));
      const c = (t) => (Array.isArray(t?.v) && t.v.length >= 3 ? t.v[0] + t.v[1] / 60 + t.v[2] / 3600 : null);
      let lat = c(g.get(2)), lon = c(g.get(4));
      if (lat != null && lon != null && (lat || lon)) {
        if (one(g.get(1)) === "S") lat = -lat;
        if (one(g.get(3)) === "W") lon = -lon;
        out.gps = { lat: Math.round(lat * 1e6) / 1e6, lon: Math.round(lon * 1e6) / 1e6 };
        const alt = one(g.get(6)); if (alt != null) out.gps.alt = Math.round(alt) * (one(g.get(5)) === 1 ? -1 : 1);
      }
    }
  } catch {}
  return out;
}
// The original's EXIF block for an edited JPEG, orientation reset to 1 (the canvas already turned the pixels).
function exifSegment(buf) {
  try {
    const j = parseJpeg(buf);
    if (!j.exif) return null;
    const seg = Buffer.from(buf.subarray(j.exif.seg, j.exif.end));
    const { ifd, u16 } = tiffReader(seg, 10, seg.length);
    const le = seg.toString("latin1", 10, 12) === "II";
    const i0 = ifd(le ? seg.readUInt32LE(14) : seg.readUInt32BE(14));
    const o = i0.get(0x112);
    if (o && o.e) { if (le) seg.writeUInt16LE(1, o.e + 8); else seg.writeUInt16BE(1, o.e + 8); }
    return seg;
  } catch { return null; }
}
function withExif(jpeg, seg) {
  if (!seg || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return jpeg;
  let at = 2;
  if (jpeg[2] === 0xff && jpeg[3] === 0xe0) at = 4 + jpeg.readUInt16BE(4);    // keep a JFIF APP0 first
  return Buffer.concat([jpeg.subarray(0, at), seg, jpeg.subarray(at)]);
}

async function info(id) {
  const f = resolveId(id);
  if (!f) return { ok: false, error: "no such photo" };
  const st = fs.statSync(f), vid = VID_RE.test(f);
  const r = { ok: true, id, name: path.basename(f), path: f, size: st.size, mtime: Math.round(st.mtimeMs), kind: vid ? "video" : "image",
    mime: mimeOf(f), edited: !!db.originals[id], taken: itemOf(id, st, vid).t, w: 0, h: 0, exif: {}, gps: null, place: null };
  if (isTrashId(id)) { const t = db.trash[id.slice(6)]; r.name = path.basename(t.orig); r.path = null; r.deletedAt = t.at; }
  if (vid) {
    const m = meta[id];
    if (m && m.d != null) { r.duration = m.d; r.w = m.w; r.h = m.h; }
  } else {
    const fd = await fsp.open(f, "r");
    try {
      const buf = Buffer.alloc(Math.min(st.size, 262144));
      await fd.read(buf, 0, buf.length, 0);
      if (buf[0] === 0xff && buf[1] === 0xd8) {
        const j = parseJpeg(buf);
        r.w = j.w; r.h = j.h;
        if (j.exif) { const x = readExif(buf, j.exif); r.exif = x.exif; r.gps = x.gps; if (x.taken && !stampOf(r.name)) r.taken = x.taken; }
      } else if (buf.readUInt32BE(0) === 0x89504e47) { r.w = buf.readUInt32BE(16); r.h = buf.readUInt32BE(20); }
    } finally { await fd.close(); }
    if (!r.w) {
      const q = await camera.runProc("magick", ["identify", "-format", "%w %h", f + "[0]"], 6000);
      const m = /^(\d+) (\d+)/.exec(q.out); if (m) { r.w = +m[1]; r.h = +m[2]; }
    }
  }
  if (r.gps) { try { r.place = placeName(r.gps.lat, r.gps.lon); } catch {} }
  return r;
}

// --- delete, restore, purge ----------------------------------------------------------------------------------
async function move(from, to) {
  try { await fsp.rename(from, to); }
  catch (e) {
    if (e.code !== "EXDEV") throw e;
    await fsp.copyFile(from, to);      // another filesystem: copy, keep the time, remove
    try { const st = fs.statSync(from); await fsp.utimes(to, st.atime, st.mtime); } catch {}
    await fsp.unlink(from);
  }
}
const dropThumbs = (id, f) => { try { const st = fs.statSync(f); for (const s of [320, 1024, 1600, 2048]) fs.rmSync(thumbPath(id, st, s), { force: true }); } catch {} };
const freeName = (dir, name) => {
  const ext = path.extname(name), base = path.basename(name, ext);
  let out = name;
  for (let i = 1; fs.existsSync(path.join(dir, out)); i++) out = `${base} (${i})${ext}`;
  return out;
};

export async function trashIds(ids) {
  let moved = 0;
  await fsp.mkdir(TRASH, { recursive: true });
  for (const id of ids) {
    if (isTrashId(id)) continue;
    const f = resolveId(id);
    if (!f) continue;
    const st = fs.statSync(f), tid = crypto.randomBytes(6).toString("hex") + path.extname(f).toLowerCase();
    try {
      dropThumbs(id, f);
      await move(f, path.join(TRASH, tid));
    } catch (e) { console.error(`photos: trash ${id}: ${e.message}`); continue; }
    const it = itemOf(id, st, VID_RE.test(f));
    db.trash[tid] = { orig: id, at: Date.now(), t: it.t, k: it.k, o: it.o, s: it.s, d: meta[id]?.d };
    moved++;
  }
  if (moved) { saveDb(); dirty(); broadcast({ type: "photos", rev }); }
  return moved;
}
async function restoreIds(ids) {
  let n = 0;
  for (const id of ids) {
    if (!isTrashId(id)) continue;
    const tid = id.slice(6), t = db.trash[tid], f = resolveId(id);
    if (!t || !f) continue;
    let dest = path.join(HOME, t.orig);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    let nid = t.orig;
    if (fs.existsSync(dest)) {    // the name was used meanwhile: keep both
      dest = path.join(path.dirname(dest), freeName(path.dirname(dest), path.basename(dest)));
      nid = idOf(dest);
      if (favs.delete(t.orig)) favs.add(nid);
      for (const a of db.albums) { const i = a.items.indexOf(t.orig); if (i >= 0) a.items[i] = nid; }
    }
    try { await move(f, dest); } catch (e) { console.error(`photos: restore ${id}: ${e.message}`); continue; }
    delete db.trash[tid];
    n++;
  }
  if (n) { saveDb(); dirty(); broadcast({ type: "photos", rev }); }
  return n;
}
function forget(id) {
  favs.delete(id);
  hid.delete(id);
  for (const a of db.albums) { const i = a.items.indexOf(id); if (i >= 0) a.items.splice(i, 1); }
  delete db.originals[id];
}
async function purgeIds(ids) {
  let n = 0;
  for (const id of ids) {
    if (!isTrashId(id)) continue;
    const tid = id.slice(6), t = db.trash[tid];
    if (!t) continue;
    const f = path.join(TRASH, tid);
    dropThumbs(id, f);
    try { await fsp.rm(f, { force: true }); } catch { continue; }
    const bak = db.originals[t.orig];
    if (bak) { try { fs.rmSync(path.join(ORIGINALS, bak), { force: true }); } catch {} }
    forget(t.orig);
    delete db.trash[tid];
    n++;
  }
  if (n) { saveDb(); broadcast({ type: "photos", rev }); }
  return n;
}
async function purgeOld() {
  const cut = Date.now() - KEEP_DAYS * 86400000;
  const old = Object.entries(db.trash).filter(([, t]) => t.at < cut).map(([tid]) => "trash/" + tid);
  // a trash entry whose file is gone is dropped too
  for (const tid of Object.keys(db.trash)) if (!fs.existsSync(path.join(TRASH, tid))) old.push("trash/" + tid);
  for (const id of old) { const tid = id.slice(6); if (!fs.existsSync(path.join(TRASH, tid))) { forget(db.trash[tid].orig); delete db.trash[tid]; saveDb(); } }
  if (old.length) await purgeIds(old.filter((id) => db.trash[id.slice(6)]));
}
setTimeout(() => purgeOld().catch(() => {}), 8000).unref();
setInterval(() => purgeOld().catch(() => {}), 6 * 3600 * 1000).unref();

// --- edits ---------------------------------------------------------------------------------------------------
async function saveEdit(req, id, mode) {
  const f = resolveId(id);
  if (!f || isTrashId(id) || VID_RE.test(f)) return { ok: false, error: "no such photo" };
  const buf = await readBody(req, 80 << 20);
  const png = buf && buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47, jpg = buf && buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8;
  if (!png && !jpg) return { ok: false, error: "not a JPEG or PNG" };
  const ext = png ? ".png" : ".jpg";
  const st = fs.statSync(f);
  let out = jpg ? withExif(buf, exifSegment(await fsp.readFile(f).catch(() => Buffer.alloc(0)))) : buf;
  if (mode === "tmp") {    // what the editor shows, for the share sheet; the picture itself is not touched
    const dir = path.join(CACHE, "share");
    await fsp.mkdir(dir, { recursive: true });
    const tf = path.join(dir, path.basename(f, path.extname(f)) + "-edit" + ext);
    await fsp.writeFile(tf, out);
    return { ok: true, path: tf };
  }
  let target, nid = id;
  if (mode === "replace") {
    if (path.extname(f).toLowerCase().replace("jpeg", "jpg") !== ext && !(ext === ".jpg" && /\.jpe?g$/i.test(f))) return { ok: false, error: "format differs from the original; save a copy" };
    if (!db.originals[id]) {    // the first replace keeps the original; later ones keep that one
      await fsp.mkdir(ORIGINALS, { recursive: true });
      const bak = crypto.createHash("sha1").update(id).digest("hex").slice(0, 16) + path.extname(f).toLowerCase();
      await fsp.copyFile(f, path.join(ORIGINALS, bak));
      db.originals[id] = bak;
    }
    target = f;
  } else {
    const dir = path.dirname(f), base = path.basename(f, path.extname(f)).replace(/-edited(-\d+)?$/, "");
    let n = 0, name;
    do { name = base + "-edited" + (n ? "-" + n : "") + ext; n++; } while (fs.existsSync(path.join(dir, name)));
    target = path.join(dir, name);
    nid = idOf(target);
  }
  await fsp.writeFile(target + ".part", out);
  await fsp.rename(target + ".part", target);
  try { await fsp.utimes(target, st.atime, st.mtime); } catch {}   // it stays where it was in the timeline
  if (mode === "replace") dropThumbs(id, target);
  saveDb(); dirty(); broadcast({ type: "photos", rev });
  return { ok: true, id: nid };
}
async function revert(id) {
  const f = resolveId(id), bak = db.originals[id];
  if (!f || !bak) return { ok: false, error: "no original kept" };
  const from = path.join(ORIGINALS, bak);
  if (!fs.existsSync(from)) { delete db.originals[id]; saveDb(); return { ok: false, error: "the original is gone" }; }
  const st = fs.statSync(f);
  await fsp.copyFile(from, f + ".part");
  await fsp.rename(f + ".part", f);
  try { await fsp.utimes(f, st.atime, st.mtime); } catch {}
  fs.rmSync(from, { force: true });
  delete db.originals[id];
  saveDb(); dirty(); broadcast({ type: "photos", rev });
  return { ok: true, id };
}

// --- albums, search, share ------------------------------------------------------------------------------------
function album(b) {
  const clean = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, 60);
  const ids = Array.isArray(b.ids) ? b.ids.filter((x) => typeof x === "string").slice(0, 5000) : [];
  const a = db.albums.find((x) => x.id === b.id);
  if (b.action === "create") {
    const name = clean(b.name);
    if (!name) return { ok: false, error: "name it" };
    const n = { id: "a" + crypto.randomBytes(5).toString("hex"), name, created: Date.now(), items: [...new Set(ids.filter((i) => resolveId(i)))] };
    db.albums.push(n);
    saveDb();
    return { ok: true, album: n };
  }
  if (!a) return { ok: false, error: "no such album" };
  if (b.action === "rename") { const name = clean(b.name); if (!name) return { ok: false, error: "name it" }; a.name = name; }
  else if (b.action === "delete") db.albums = db.albums.filter((x) => x !== a);
  else if (b.action === "add") { for (const i of ids) if (!a.items.includes(i) && resolveId(i)) a.items.push(i); }
  else if (b.action === "remove") a.items = a.items.filter((i) => !ids.includes(i));
  else return { ok: false, error: "unknown action" };
  saveDb();
  return { ok: true, album: db.albums.find((x) => x === a) || null };
}

// Live Text already read (the cache shots.mjs ocrFile fills: when the owner opens Text on a picture here or in the
// Screenshots app, or a screenshot is taken). Nothing is read by a search.
const ocrLabel = (it) => (it.id.startsWith("Pictures/Screenshots/") ? path.basename(it.id) : it.id).replace(/[^\w.-]/g, "_");
// One readdir, the names indexed by their photo's label, then the hits read async (#133 item 3: it scanned every name
// for every photo and read each file with readFileSync).
async function ocrSearch(q, items) {
  q = q.toLowerCase();
  let names = [];
  try { names = await fsp.readdir(OCR_CACHE); } catch { return []; }
  const byLabel = new Map();
  for (const n of names) { const m = /^(o-.*)-\d+-\d+\.json$/.exec(n); if (m && !byLabel.has(m[1])) byLabel.set(m[1], n); }
  const cand = [];
  for (const it of items) {
    if (it.k !== "i" || hid.has(it.id)) continue;
    const hit = byLabel.get("o-" + ocrLabel(it));
    if (hit) cand.push([it.id, hit]);
  }
  const out = [];
  for (let i = 0; i < cand.length; i += 32) {
    const got = await Promise.all(cand.slice(i, i + 32).map(([id, hit]) => fsp.readFile(path.join(OCR_CACHE, hit), "utf8").then((t) => {
      const j = JSON.parse(t);
      return String(j.text || "").toLowerCase().includes(q) || (j.codes || []).some((c) => String(c.data).toLowerCase().includes(q)) ? id : null;
    }, () => null).catch(() => null)));
    for (const id of got) if (id) out.push(id);
  }
  return out;
}

// Trim a video with ffmpeg: stream copy (no quality loss, the start snaps back to the keyframe before it).
async function trimVideo(id, start, end, mode) {
  const f = resolveId(id);
  if (!f || isTrashId(id) || !VID_RE.test(f)) return { ok: false, error: "no such video" };
  const d = meta[id]?.d || 0;
  start = Math.max(0, +start || 0); end = +end || 0;
  if (!(end > start + 0.2) || (d && start >= d)) return { ok: false, error: "choose a longer part" };
  const dir = path.dirname(f), ext = path.extname(f), base = path.basename(f, ext).replace(/-trim(-\d+)?$/, "");
  let n = 0, name;
  do { name = base + "-trim" + (n ? "-" + n : "") + ext; n++; } while (fs.existsSync(path.join(dir, name)));
  const tmp = path.join(dir, "." + name + ".part" + ext);
  const r = await runCmd("nice", ["-n", "10", "ffmpeg", "-y", "-v", "error", "-ss", String(start), "-to", String(end), "-i", f, "-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-avoid_negative_ts", "make_zero", "-movflags", "+faststart", tmp], { timeout: 120000 });
  if (!r.ok || !fs.existsSync(tmp) || fs.statSync(tmp).size < 1000) { fs.rmSync(tmp, { force: true }); return { ok: false, error: "ffmpeg could not trim it" }; }
  const st = fs.statSync(f);
  let nid = idOf(path.join(dir, name));
  if (mode === "replace") {
    if (!db.originals[id]) {
      await fsp.mkdir(ORIGINALS, { recursive: true });
      const bak = crypto.createHash("sha1").update(id).digest("hex").slice(0, 16) + ext.toLowerCase();
      await fsp.copyFile(f, path.join(ORIGINALS, bak));
      db.originals[id] = bak;
    }
    await fsp.rename(tmp, f);
    nid = id;
    delete meta[id]; touchMeta();
  } else await fsp.rename(tmp, path.join(dir, name));
  try { await fsp.utimes(mode === "replace" ? f : path.join(dir, name), st.atime, st.mtime); } catch {}
  saveDb(); dirty(); broadcast({ type: "photos", rev });
  return { ok: true, id: nid };
}

const post = (p, body) => fetch(`http://127.0.0.1:${process.env.PORT || 7777}${p}`, { method: "POST", headers: apiHeaders({ "Content-Type": "application/json" }),
  body: JSON.stringify(body) }).then((r) => r.json()).catch(() => ({ ok: false, error: "the phone shell did not answer" }));

function toClipboard(f, type) {
  return new Promise((resolve) => {
    let fd;
    try { fd = fs.openSync(f, "r"); } catch { return resolve(false); }
    const c = spawn("wl-copy", ["--type", type], { env: ENV, detached: true, stdio: [fd, "ignore", "ignore"] });
    c.on("error", () => { fs.closeSync(fd); resolve(false); });
    c.on("spawn", () => { fs.closeSync(fd); resolve(true); });   // wl-copy serves the clipboard in the background
    c.unref();
  });
}

let pending = { id: null, at: 0, mode: null };
let prevWin = null;   // the window in front when Photos was opened as the editor (POST /api/photos/done focuses it)

// --- HTTP ----------------------------------------------------------------------------------------------------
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
async function readJSONBody(req) {
  const b = await readBody(req, 1 << 20);
  try { return b && b.length ? JSON.parse(b.toString("utf8")) : {}; } catch { return {}; }
}
const idList = (b) => (Array.isArray(b.ids) ? b.ids : b.id ? [b.id] : []).filter((x) => typeof x === "string").slice(0, 5000);

// Scans from the Camera (board #81, apps/camera/scan.js): POST /api/photos/scan?name=&kind=pdf|jpg with the file's bytes
// -> {ok, name, path}: saved as ~/Documents/Scans/<name>.<kind> (a number added when the name is taken; never replaced).
// Only a real PDF or JPEG of 80 MB at most; the name is cleaned to letters, digits, spaces and . , - ( ).
const SCANS = path.join(HOME, "Documents", "Scans");
export async function saveScan(buf, name, kind) {
  if (kind !== "pdf" && kind !== "jpg") return { ok: false, error: "kind is pdf or jpg" };
  if (!buf || buf.length < 8) return { ok: false, error: "no file" };
  const isPdf = buf.subarray(0, 5).toString("latin1") === "%PDF-", isJpg = buf[0] === 0xff && buf[1] === 0xd8;
  if ((kind === "pdf" && !isPdf) || (kind === "jpg" && !isJpg)) return { ok: false, error: "not a " + kind.toUpperCase() };
  const base = String(name || "Scan").replace(/[^\w .,()-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "Scan";
  await fsp.mkdir(SCANS, { recursive: true });
  let file = base + "." + kind;
  for (let n = 2; fs.existsSync(path.join(SCANS, file)) && n < 1000; n++) file = base + " " + n + "." + kind;
  const out = path.join(SCANS, file);
  await fsp.writeFile(out + ".part", buf, { flag: "wx" });
  await fsp.rename(out + ".part", out);
  console.log("photos: scan saved " + out + " (" + Math.round(buf.length / 1024) + " KB)");
  return { ok: true, name: file, path: out };
}

// Routes under /api/photos. Returns true when it answered.
export async function serve(req, res, url) {
  const p = url.pathname, q = url.searchParams;
  if (req.method === "GET") {
    if (p === "/api/photos/library") { json(res, { ok: true, rev, items: await library() }); return true; }
    if (p === "/api/photos/state") {
      const have = new Set((await library()).map((i) => i.id));
      const left = (t) => Math.max(0, Math.ceil((t.at + KEEP_DAYS * 86400000 - Date.now()) / 86400000));
      json(res, { ok: true, rev,
        favorites: [...favs].filter((i) => have.has(i)),
        hidden: [...hid].filter((i) => have.has(i)),
        albums: db.albums.map((a) => ({ id: a.id, name: a.name, created: a.created, items: a.items.filter((i) => have.has(i)) })),
        trash: Object.entries(db.trash).sort((a, b) => b[1].at - a[1].at).map(([tid, t]) => ({ id: "trash/" + tid, orig: t.orig, t: t.t, k: t.k, o: t.o, s: t.s, d: t.d, at: t.at, left: left(t) })),
        edited: Object.keys(db.originals) });
      return true;
    }
    if (p === "/api/photos/thumb") { await serveThumb(res, q.get("id"), +q.get("size") || 320); return true; }
    if (p === "/api/photos/file") { serveFile(req, res, q.get("id")); return true; }
    if (p === "/api/photos/info") { json(res, await info(q.get("id"))); return true; }
    if (p === "/api/photos/search") {
      const t = (q.get("q") || "").trim();
      json(res, { ok: true, ids: t.length >= 2 ? await ocrSearch(t, await library()) : [] });
      return true;
    }
    if (p === "/api/photos/pending") { json(res, { ok: true, ...(Date.now() - pending.at < 20000 ? pending : { id: null }), at: pending.at }); return true; }
    return false;
  }
  if (req.method !== "POST") return false;
  if (p === "/api/photos/save") { json(res, await saveEdit(req, q.get("id"), q.get("mode") === "replace" ? "replace" : q.get("mode") === "tmp" ? "tmp" : "copy")); return true; }
  if (p === "/api/photos/scan") { json(res, await saveScan(await readBody(req, 80 << 20), q.get("name"), q.get("kind") || "pdf").catch((e) => ({ ok: false, error: e.message }))); return true; }
  const b = await readJSONBody(req);
  if (p === "/api/photos/delete") { const moved = await trashIds(idList(b)); json(res, { ok: true, moved }); return true; }
  if (p === "/api/photos/restore") { json(res, { ok: true, restored: await restoreIds(idList(b)) }); return true; }
  if (p === "/api/photos/purge") {
    const ids = b.all === true ? Object.keys(db.trash).map((t) => "trash/" + t) : idList(b);
    json(res, { ok: true, removed: await purgeIds(ids) });
    return true;
  }
  if (p === "/api/photos/favorite") {
    for (const id of idList(b)) { if (!resolveId(id) || isTrashId(id)) continue; if (b.on === false) favs.delete(id); else favs.add(id); }
    saveDb(); rev++; broadcast({ type: "photos", rev });
    json(res, { ok: true });
    return true;
  }
  if (p === "/api/photos/album") { const r = album(b); if (r.ok) { rev++; broadcast({ type: "photos", rev }); } json(res, r); return true; }
  if (p === "/api/photos/hide") {
    for (const id of idList(b)) { if (!resolveId(id) || isTrashId(id)) continue; if (b.on === false) hid.delete(id); else hid.add(id); }
    saveDb(); rev++; broadcast({ type: "photos", rev });
    json(res, { ok: true });
    return true;
  }
  if (p === "/api/photos/ocr") {
    const f = resolveId(b.id);
    if (!f || !IMG_RE.test(f)) { json(res, { ok: false, error: "no such picture" }); return true; }
    json(res, await ocrFile(f, (b.id.startsWith("Pictures/Screenshots/") ? path.basename(b.id) : b.id)));
    return true;
  }
  if (p === "/api/photos/trim") { json(res, await trimVideo(b.id, b.start, b.end, b.mode === "replace" ? "replace" : "copy")); return true; }
  if (p === "/api/photos/done") {
    broadcast({ type: "app-close", app: "photos" });
    const w = prevWin;
    prevWin = null;
    if (w) {
      const c = await runCmd("hyprctl", ["-j", "clients"], { timeout: 3000 });
      let alive = false;
      try { alive = JSON.parse(c.out).some((x) => x.address === w); } catch {}
      if (alive) await runCmd(path.join(PHONE_DIR, "bin/hypr"), ["focuswindow", w], { timeout: 3000 });
    }
    json(res, { ok: true, back: !!w });
    return true;
  }
  if (p === "/api/photos/revert") { json(res, await revert(b.id)); return true; }
  if (p === "/api/photos/share") {
    const files = idList(b).map(resolveId).filter(Boolean);
    if (!files.length) { json(res, { ok: false, error: "nothing to share" }); return true; }
    const r = await post("/api/share/sheet", { files, from: "photos" });
    json(res, r);
    return true;
  }
  // Photos viewer > More > "Use as Wallpaper": a copy scaled to cover the panel (1080x2412) in the owner's own wallpaper
  // folder (~/.local/share/phone/wallpapers, listed first in Settings > Wallpaper), then set for the Home and Lock Screen
  // through POST /api/appearance. A 12 MP photo as it is would be a 48 MB texture behind every frame.
  if (p === "/api/photos/wallpaper") {
    const f = resolveId(b.id);
    if (!f || !/^image\//.test(mimeOf(f))) { json(res, { ok: false, error: "no such picture" }); return true; }
    const dir = path.join(STATE_DIR, "wallpapers");
    await fsp.mkdir(dir, { recursive: true });
    const name = "photo-" + crypto.createHash("sha1").update(f).digest("hex").slice(0, 12) + ".jpg";
    const out = path.join(dir, name), tmp = out + ".tmp.jpg";
    const r = await runCmd("ffmpeg", ["-v", "error", "-y", "-i", f, "-vf", "scale=if(gt(a\\,1080/2412)\\,-2\\,1080):if(gt(a\\,1080/2412)\\,2412\\,-2)",
      "-q:v", "3", "-frames:v", "1", tmp], { timeout: 20000 });
    if (!r.ok) { await fsp.rm(tmp, { force: true }); json(res, { ok: false, error: "could not make the wallpaper" }); return true; }
    await fsp.rename(tmp, out);
    const a = await post("/api/appearance", { wallpaper: { kind: "image", file: name } });
    json(res, a && a.ok !== false ? { ok: true, file: name } : { ok: false, error: (a && a.error) || "could not set the wallpaper" });
    return true;
  }
  if (p === "/api/photos/copy") {
    const f = resolveId(b.id);
    if (!f || !/^image\//.test(mimeOf(f))) { json(res, { ok: false, error: "no such picture" }); return true; }
    json(res, { ok: await toClipboard(f, mimeOf(f)) });
    return true;
  }
  if (p === "/api/photos/open") {
    const id = resolveAny(b);
    if (!id && (b.id || b.name || b.path)) { json(res, { ok: false, error: "no such photo" }, 404); return true; }
    dirty();   // a picture taken a second ago must be in the next library read
    const mode = ["text", "markup", "edit"].includes(b.mode) ? b.mode : null;
    pending = { id, at: Date.now(), mode };
    prevWin = null;
    if (mode === "edit") {      // the post-screenshot editor: Done goes back to the app that was in front
      const a = await runCmd("hyprctl", ["-j", "activewindow"], { timeout: 2000 });
      try { const w = JSON.parse(a.out); if (w.address && w.class !== "phone.shell") prevWin = w.address; } catch {}
    }
    broadcast({ type: "navigate", view: "app", app: "photos" });
    broadcast({ type: "photos-open", id, at: pending.at, mode });
    json(res, { ok: true, id });
    return true;
  }
  return false;
}
