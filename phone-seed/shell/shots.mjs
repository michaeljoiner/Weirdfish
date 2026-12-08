// Screenshots app back end (apps/screenshots): list, thumbnails, Live Text (on-device OCR with
// tesseract 5, QR and barcodes with zbarimg), save an edited copy, move to the trash.
// Nothing runs between requests: OCR and thumbnails are made on demand, niced, and cached on disk
// next to nothing else (~/.cache/phone/shots), keyed by file name and mtime.
//
//   GET  /api/shots                      -> {ok, dir, items:[{name, path, size, mtime}]} newest first
//   GET  /api/shots/img?name=X[&thumb=1] -> the image (thumb: 270 px wide JPEG)
//   POST /api/shots/ocr {name}           -> {ok, w, h, ms, cached, text, lines:[{text, x, y, w, h,
//                                           words:[{text, x, y, w, h}]}], codes:[{type, data}]}
//   (shell/photos.mjs reads any picture through ocrFile below: POST /api/photos/ocr)
//   POST /api/shots/copy {name}          -> {ok, chars}: OCR text to the Wayland clipboard
//   POST /api/shots/clip {text}          -> {ok}: any text to the clipboard (the page's fallback)
//   POST /api/shots/codes                body = a JPEG or PNG (a camera preview frame, 1 MB at most) -> {ok, codes:[{type,
//                                        data}], ms} | {ok:true, busy:true}: QR codes and barcodes in it (zbarimg), for the
//                                        Camera's live scanning (board #70). One frame at a time; frames go to tmpfs and away.
//   POST /api/shots/save?name=X          body = PNG bytes -> {ok, name, path}: saves "<X>-edited[-n].png";
//                                           &replace=1 writes over X (the editor's Done > Save);
//                                           &tmp=1 writes a copy under ~/.cache/phone/shots/share (Share)
//   POST /api/shots/delete {name}        -> {ok}: gio trash (recoverable from the Files trash)
//   POST /api/shots/open {name, mode?}   -> {ok}: opens the app on that screenshot (mode "text"
//                                           starts Live Text, "markup" or "edit" the editor; "edit" is the
//                                           thumbnail's editor, whose Done goes back to the app it came
//                                           from); GET /api/shots/pending reads it (20 s)
//   POST /api/shots/done                 -> {ok}: the editor is finished: closes the app and focuses
//                                           the window that was in front when the thumbnail was tapped
//   POST /api/shots/taken {name}         (bin/screenshot) -> event {type:"shot", name, path}: the thumbnail
//   POST /api/shots/thumb {hide:true}    -> event {type:"shot-hide"}
// Docs: docs/APPS.md (Screenshots), docs/API.md.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { HOME, ENV, PHONE_DIR, RUN_DIR, run, which, broadcast, sendFile as streamFile } from "./util.mjs";

const DIR = path.join(process.env.XDG_PICTURES_DIR || path.join(HOME, "Pictures"), "Screenshots");
const CACHE = path.join(HOME, ".cache/phone/shots");
const NAME_RE = /^[\w .,()+-]{1,160}\.(png|jpe?g|webp)$/i;
let pending = { name: null, mode: null, at: 0 };
let prevWin = null;      // the window in front when the thumbnail opened the editor (POST /api/shots/done focuses it)
const busy = new Map();   // name -> Promise of the OCR result, so two taps run tesseract once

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
  const b = await readBody(req, 64 << 10);
  try { return b && b.length ? JSON.parse(b.toString("utf8")) : {}; } catch { return {}; }
}
function file(name) {
  if (typeof name !== "string" || !NAME_RE.test(name) || name.includes("/")) return null;
  const f = path.join(DIR, name);
  try { return fs.statSync(f).isFile() ? f : null; } catch { return null; }
}
const key = (name, st) => name.replace(/[^\w.-]/g, "_") + "-" + Math.round(st.mtimeMs) + "-" + st.size;

async function list() {
  let names = [];
  try { names = await fsp.readdir(DIR); } catch { return { ok: true, dir: DIR, items: [] }; }
  const items = [];
  for (const name of names) {
    if (!NAME_RE.test(name)) continue;
    try {
      const st = await fsp.stat(path.join(DIR, name));
      if (st.isFile()) items.push({ name, path: path.join(DIR, name), size: st.size, mtime: Math.round(st.mtimeMs) });
    } catch {}
  }
  items.sort((a, b) => b.mtime - a.mtime);
  return { ok: true, dir: DIR, items: items.slice(0, 500) };
}

async function thumb(f, name) {
  const st = fs.statSync(f);
  const out = path.join(CACHE, "t-" + key(name, st) + ".jpg");
  if (fs.existsSync(out)) return out;
  fs.mkdirSync(CACHE, { recursive: true });
  const tmp = out + ".tmp.jpg";
  const r = await run("nice", ["-n", "10", "magick", f + "[0]", "-thumbnail", "270x", "-strip", "-quality", "78", tmp], { timeout: 15000 });
  if (!r.ok) return null;
  fs.renameSync(tmp, out);
  return out;
}

function sendFile(res, f) {
  const ext = path.extname(f).toLowerCase();
  const type = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : "image/jpeg";
  const st = fs.statSync(f);
  res.writeHead(200, { "Content-Type": type, "Content-Length": st.size, "Cache-Control": "private, max-age=86400" });
  streamFile(res, f);
}

// tesseract TSV: level page block par line word left top width height conf text
function parseTSV(tsv) {
  const lines = new Map();
  let w = 0, h = 0;
  for (const row of tsv.split("\n").slice(1)) {
    const c = row.split("\t");
    if (c.length < 12) continue;
    const level = +c[0];
    if (level === 1) { w = +c[8]; h = +c[9]; continue; }
    if (level !== 5) continue;
    const text = c.slice(11).join("\t").trim();
    if (!text || +c[10] < 30) continue;    // empty or very unsure words are noise (icons, lines)
    const id = c[2] + "." + c[3] + "." + c[4];
    if (!lines.has(id)) lines.set(id, []);
    lines.get(id).push({ text, x: +c[6], y: +c[7], w: +c[8], h: +c[9] });
  }
  const out = [];
  for (const words of lines.values()) {
    // A line made only of one or two stray symbols is usually an icon read as text.
    const joined = words.map((x) => x.text).join(" ");
    if (!/[\p{L}\p{N}]{2}/u.test(joined)) continue;
    const x = Math.min(...words.map((q) => q.x)), y = Math.min(...words.map((q) => q.y));
    const x2 = Math.max(...words.map((q) => q.x + q.w)), y2 = Math.max(...words.map((q) => q.y + q.h));
    out.push({ text: joined, x, y, w: x2 - x, h: y2 - y, words });
  }
  return { w, h, lines: out };
}

// One OCR job at a time (tesseract is heavy on this phone), the rest wait their turn.
let ocrChain = Promise.resolve();
const ocrQueued = (fn) => { const r = ocrChain.then(fn, fn); ocrChain = r.then(() => {}, () => {}); return r; };
const BIG_RE = /\.(jpe?g|heic|heif|avif|tiff?|bmp)$/i;

// Live Text and codes of any picture file. `label` names the cache entry (the file name for screenshots, so
// the cache is shared with the Screenshots app; the Photos id otherwise). Camera-sized pictures are turned
// upright and shrunk to 2400 px first: tesseract on 12 MP takes a minute and a lot of memory.
export async function ocrFile(f, label) {
  if (!which("tesseract")) return { ok: false, error: "tesseract is not installed (sudo pacman -S tesseract tesseract-data-eng)" };
  let st;
  try { st = fs.statSync(f); } catch { return { ok: false, error: "no such picture" }; }
  const out = path.join(CACHE, "o-" + key(label, st) + ".json");
  try { return { ...JSON.parse(fs.readFileSync(out, "utf8")), cached: true }; } catch {}
  if (busy.has(out)) return busy.get(out);
  const job = ocrQueued(async () => {
    const t0 = Date.now();
    let src = f, tmp = null;
    if (BIG_RE.test(f) || st.size > 3 << 20) {
      fs.mkdirSync(CACHE, { recursive: true });
      tmp = path.join(CACHE, "ocr-src-" + process.pid + "-" + Date.now() + ".png");
      const c = await run("nice", ["-n", "10", "magick", f + "[0]", "-auto-orient", "-resize", "2400x2400>", tmp], { timeout: 40000 });
      if (c.ok) src = tmp; else tmp = null;
    }
    try {
      // Two OpenMP threads: about as fast as four on this SoC for one page, and it leaves the
      // big cores to the UI. nice keeps the page smooth while it runs.
      const env = { ...ENV, OMP_THREAD_LIMIT: "2" };
      const [t, z] = await Promise.all([
        run("nice", ["-n", "5", "tesseract", src, "-", "--psm", "3", "-l", "eng", "tsv"], { timeout: 90000, env }),
        which("zbarimg") ? run("nice", ["-n", "5", "zbarimg", "-q", "--xml", src], { timeout: 30000 }) : Promise.resolve({ ok: false, out: "" }),
      ]);
      if (!t.ok) return { ok: false, error: (t.err || "tesseract failed").split("\n").pop() };
      const r = parseTSV(t.out);
      const codes = [];
      codes.push(...parseZbar(z.out));
      const res = { ok: true, w: r.w, h: r.h, ms: Date.now() - t0, text: r.lines.map((l) => l.text).join("\n"), lines: r.lines, codes };
      try { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(out, JSON.stringify(res)); } catch {}
      return { ...res, cached: false };
    } finally { if (tmp) fs.rmSync(tmp, { force: true }); }
  });
  busy.set(out, job);
  try { return await job; } finally { busy.delete(out); }
}
async function ocr(name) {
  const f = file(name);
  if (!f) return { ok: false, error: "no such screenshot" };
  return ocrFile(f, name);
}

// wl-copy forks and serves the clipboard until something else is copied; it must not hold our pipes.
function toClipboard(text) {
  return new Promise((resolve) => {
    const c = spawn("wl-copy", [], { env: ENV, detached: true, stdio: ["pipe", "ignore", "ignore"] });
    c.on("error", () => resolve(false));
    c.stdin.end(text, () => resolve(true));
    c.unref();
  });
}

async function save(req, name, how) {
  const f = file(name);
  if (!f) return { ok: false, error: "no such screenshot" };
  const buf = await readBody(req, 40 << 20);
  if (!buf || buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) return { ok: false, error: "not a PNG" };
  if (how === "replace" || how === "tmp") {
    const dir = how === "tmp" ? path.join(CACHE, "share") : DIR;
    const out = path.join(dir, how === "tmp" ? path.basename(name, path.extname(name)) + ".png" : name);
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(out + ".part", buf);
    await fsp.rename(out + ".part", out);
    return { ok: true, name: path.basename(out), path: out };
  }
  const base = path.basename(name, path.extname(name)).replace(/-edited(-\d+)?$/, "");
  let out, n = 0;
  do { out = base + "-edited" + (n ? "-" + n : "") + ".png"; n++; } while (fs.existsSync(path.join(DIR, out)));
  await fsp.writeFile(path.join(DIR, out), buf);
  return { ok: true, name: out, path: path.join(DIR, out) };
}

// Routes under /api/shots. Returns true when it answered.
// ---- live codes (Camera, board #70): one frame at a time; a frame that comes while one is read is dropped ----
let codesBusy = false, codesSeq = 0;
export function parseZbar(xml) {
  const codes = [];
  for (const m of String(xml || "").matchAll(/<symbol type='([^']+)'[^>]*>[\s\S]*?<data(?: format='(base64)')?><!\[CDATA\[([\s\S]*?)\]\]><\/data>/g))
    codes.push({ type: m[1], data: m[2] === "base64" ? Buffer.from(m[3], "base64").toString("utf8") : m[3] });
  return codes;
}
async function codes(req) {
  if (!which("zbarimg")) return { ok: false, error: "zbarimg is not installed (sudo pacman -S zbar)" };
  if (codesBusy) { req.resume(); return { ok: true, busy: true, codes: [] }; }
  codesBusy = true;
  const f = path.join(RUN_DIR, "phone-codes-" + process.pid + "-" + (++codesSeq % 4));
  try {
    const buf = await readBody(req, 1 << 20);
    if (!buf || buf.length < 8) return { ok: false, error: "a JPEG or PNG of 1 MB at most" };
    const jpeg = buf[0] === 0xff && buf[1] === 0xd8, png = buf.readUInt32BE(0) === 0x89504e47;
    if (!jpeg && !png) return { ok: false, error: "a JPEG or PNG of 1 MB at most" };
    const t0 = Date.now();
    await fsp.writeFile(f + (jpeg ? ".jpg" : ".png"), buf);
    const z = await run("nice", ["-n", "5", "zbarimg", "-q", "--xml", f + (jpeg ? ".jpg" : ".png")], { timeout: 4000 });
    return { ok: true, codes: parseZbar(z.out).slice(0, 4).map((c) => ({ type: c.type, data: c.data.slice(0, 4000) })), ms: Date.now() - t0 };
  } catch (e) { return { ok: false, error: e.message }; }
  finally { codesBusy = false; for (const x of [".jpg", ".png"]) fs.rmSync(f + x, { force: true }); }
}

export async function serve(req, res, url) {
  const p = url.pathname, q = url.searchParams;
  if (p === "/api/shots" && req.method === "GET") { json(res, await list()); return true; }
  if (p === "/api/shots/img") {
    const f = file(q.get("name"));
    if (!f) { json(res, { ok: false, error: "no such screenshot" }, 404); return true; }
    const t = q.get("thumb") ? await thumb(f, q.get("name")) : f;
    sendFile(res, t || f);
    return true;
  }
  if (p === "/api/shots/pending") {
    json(res, { ok: true, ...(Date.now() - pending.at < 20000 ? pending : { name: null }), at: pending.at });
    return true;
  }
  if (req.method !== "POST") return false;
  if (p === "/api/shots/save") { json(res, await save(req, q.get("name"), q.get("replace") ? "replace" : q.get("tmp") ? "tmp" : "")); return true; }
  if (p === "/api/shots/codes") { json(res, await codes(req)); return true; }
  const b = await readJSONBody(req);
  if (p === "/api/shots/ocr") { json(res, await ocr(b.name)); return true; }
  if (p === "/api/shots/copy") {
    const r = await ocr(b.name);
    if (!r.ok) { json(res, r); return true; }
    const text = r.text || r.codes.map((c) => c.data).join("\n");
    json(res, text ? { ok: await toClipboard(text), chars: text.length } : { ok: false, error: "no text found" });
    return true;
  }
  if (p === "/api/shots/clip") {   // fallback when the page cannot write the clipboard itself
    const t = typeof b.text === "string" ? b.text.slice(0, 100000) : "";
    json(res, t ? { ok: await toClipboard(t) } : { ok: false });
    return true;
  }
  if (p === "/api/shots/delete") {
    const f = file(b.name);
    if (!f) { json(res, { ok: false, error: "no such screenshot" }); return true; }
    const r = await run("gio", ["trash", f]);
    json(res, r.ok ? { ok: true } : { ok: false, error: r.err || "could not move it to the trash" });
    return true;
  }
  if (p === "/api/shots/taken") {
    const f = file(b.name);
    if (!f) { json(res, { ok: false, error: "no such screenshot" }); return true; }
    broadcast({ type: "shot", name: b.name, path: f });
    json(res, { ok: true });
    return true;
  }
  if (p === "/api/shots/thumb") {
    if (b.hide) broadcast({ type: "shot-hide" });
    json(res, { ok: true });
    return true;
  }
  if (p === "/api/shots/done") {
    broadcast({ type: "app-close", app: "screenshots" });
    const w = prevWin;
    prevWin = null;
    if (w) {
      const c = await run("hyprctl", ["-j", "clients"], { timeout: 3000 });
      let alive = false;
      try { alive = JSON.parse(c.out).some((x) => x.address === w); } catch {}
      if (alive) await run(path.join(PHONE_DIR, "bin/hypr"), ["focuswindow", w], { timeout: 3000 });
    }
    json(res, { ok: true, back: !!w });
    return true;
  }
  if (p === "/api/shots/open") {
    if (b.name && !file(b.name)) { json(res, { ok: false, error: "no such screenshot" }); return true; }
    pending = { name: b.name || null, mode: ["text", "markup", "edit"].includes(b.mode) ? b.mode : null, at: Date.now() };
    prevWin = null;
    if (pending.mode === "edit") {      // remember the app in front, Done goes back to it
      const a = await run("hyprctl", ["-j", "activewindow"], { timeout: 2000 });
      try { const w = JSON.parse(a.out); if (w.address && w.class !== "phone.shell") prevWin = w.address; } catch {}
    }
    broadcast({ type: "navigate", view: "app", app: "screenshots" });
    broadcast({ type: "shots-open", ...pending });
    json(res, { ok: true });
    return true;
  }
  return false;
}
