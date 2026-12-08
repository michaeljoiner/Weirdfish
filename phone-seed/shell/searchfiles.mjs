// Files for the home screen search (shell/ui/search.js): names in ~/Pictures (one level of
// subfolders, so Screenshots and Camera count) and ~/Downloads. Read on demand only: the listing is
// kept for 20 s after a search, then dropped, so nothing runs or stays in memory while search is closed.
//   GET  /api/search/files?q=TEXT -> {ok, files: [{name, dir, path, mtime}]}  (newest first, at most 12)
//   POST /api/search/open {path}  -> opens one of those files with its default app (xdg-open)
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const HOME = os.homedir();
const ROOTS = [["Pictures", 1], ["Downloads", 0]];     // [folder in home, subfolder depth]
const MAX_FILES = 4000;
let cache = null, cacheAt = 0, dropTimer = null;

async function walk(dir, label, depth, out) {
  let ents;
  try { ents = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    if (out.length >= MAX_FILES || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (depth > 0) await walk(p, label + "/" + e.name, depth - 1, out); continue; }
    if (!e.isFile()) continue;
    out.push({ name: e.name, lower: e.name.toLowerCase(), dir: label, path: p, mtime: 0 });
  }
}

async function listing() {
  if (cache && Date.now() - cacheAt < 20000) return cache;
  const out = [];
  for (const [d, depth] of ROOTS) await walk(path.join(HOME, d), d, depth, out);
  cache = out;
  cacheAt = Date.now();
  clearTimeout(dropTimer);
  dropTimer = setTimeout(() => { cache = null; }, 21000);
  dropTimer.unref?.();
  return out;
}

async function find(q) {
  q = String(q || "").trim().toLowerCase();
  if (q.length < 2) return [];
  const parts = q.split(/\s+/);
  const hits = (await listing()).filter((f) => parts.every((p) => f.lower.includes(p)))
    .map((f) => ({ f, s: f.lower.startsWith(q) ? 2 : f.lower.split(/[\s\-_.]+/).some((w) => w.startsWith(parts[0])) ? 1 : 0 }));
  hits.sort((a, b) => b.s - a.s);
  const top = hits.slice(0, 40).map((h) => h.f);
  await Promise.all(top.map(async (f) => { if (!f.mtime) { try { f.mtime = (await fs.stat(f.path)).mtimeMs; } catch { f.mtime = 0; } } }));
  top.sort((a, b) => b.mtime - a.mtime);
  return top.slice(0, 12).map(({ name, dir, path: p, mtime }) => ({ name, dir, path: p, mtime: Math.round(mtime) }));
}

// Only a file inside one of the roots (after resolving links) may be opened.
async function allowed(p) {
  if (typeof p !== "string" || !p) return null;
  let real;
  try { real = await fs.realpath(p); } catch { return null; }
  for (const [d] of ROOTS) {
    let root;
    try { root = await fs.realpath(path.join(HOME, d)); } catch { continue; }
    if (real.startsWith(root + path.sep)) return real;
  }
  return null;
}

// h: { json(res, v, code), body(req), launch(cmd) } from server.mjs. Returns true when it answered.
export async function serve(req, res, url, h) {
  const p = url.pathname;
  if (p === "/api/search/files" && req.method === "GET") {
    h.json(res, { ok: true, files: await find(url.searchParams.get("q")) });
    return true;
  }
  if (p === "/api/search/open" && req.method === "POST") {
    const { path: want } = await h.body(req);
    const real = await allowed(want);
    if (!real) { h.json(res, { ok: false, error: "not a file in Pictures or Downloads" }, 400); return true; }
    h.launch("xdg-open '" + real.replace(/'/g, "'\\''") + "'");
    h.json(res, { ok: true });
    return true;
  }
  return false;
}
