// Storage overview: used and free space, and what fills the disk, by category. Sizes come from
// `du` on a few known paths, run only when asked (Settings > Storage, Refresh), at the lowest CPU
// and I/O priority, and cached in ~/.local/share/phone/storage.json. Clear caches removes only
// caches that rebuild themselves (browser caches only while that browser is closed) and old
// package files (paccache keeps the newest version of each installed package).
//   GET  /api/storage          -> {ok, total, used, free, measuredAt, categories:[{id, name, bytes}], snapshots, caches}
//   POST /api/storage/refresh  -> same, measured now (10 to 60 s)
//   POST /api/storage/clean    -> {ok, freed, cleaned:[name], skipped:[name]}
// Since board #79 (parity D20) the measurement also gives `apps` (what each app keeps: Flatpak apps with their data,
// Android, Steam, the browser, Notes, Voice Recorder) and `suggestions` (large files, old downloads, the Trash), and a
// low-storage notification comes when free space drops under 2 GB or 10% (once a day at most). Nothing is ever deleted
// without the owner's tap: a suggested file goes to the Trash only when asked (recoverable from Files), the Trash is
// emptied only when asked.
//   POST /api/storage/trash {path}   one file or folder of the last suggestions to ~/.local/share/Trash (freedesktop)
//   POST /api/storage/empty-trash    empties ~/.local/share/Trash
// du sizes are file sizes before btrfs compression (the disk uses zstd), so the categories can add
// up to more than "used"; the page says "about".

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { HOME, STATE_DIR, readJSON, writeJSON, run, which } from "./util.mjs";
import { notify } from "./notifications.mjs";
import { SUDO, core } from "./agentsroot.mjs";

const CACHE = path.join(STATE_DIR, "storage.json");
const h = (p) => path.join(HOME, p);

// Categories: paths are measured with `du -skx` one call each (overlapping paths in one du call
// would be counted once). "minus" paths are inside the first ones and belong to another category.
const CATS = [
  { id: "apps", name: "Apps and system", paths: ["/"], minus: ["/var/lib/waydroid", "/var/cache/pacman/pkg"], plus: [".local/share/flatpak"] },
  { id: "steam", name: "Steam", paths: [h(".local/share/Steam")] },
  { id: "android", name: "Android (Waydroid)", paths: ["/var/lib/waydroid", h(".local/share/waydroid")] },
  { id: "media", name: "Photos, videos and music", paths: [h("Pictures"), h("Videos"), h("Music"), h("DCIM")] },
  { id: "downloads", name: "Downloads", paths: [h("Downloads")] },
  { id: "caches", name: "Caches", paths: [h(".cache"), "/var/cache/pacman/pkg"] },
];
const HOME_KNOWN = [".local/share/Steam", ".local/share/waydroid", ".local/share/flatpak", "Pictures", "Videos", "Music", "DCIM", "Downloads", ".cache"];

// Safe caches: [label, dir, process that must not be running]
const SAFE = [
  ["Chromium", h(".cache/chromium"), "chromium"],
  ["Thumbnails", h(".cache/thumbnails"), null],
  ["Photo thumbnails", h(".cache/phone-photos/thumbs"), null],    // #133 item 7: the phone's own, made again on demand
  ["File previews", h(".cache/phone-files/thumbs"), null],
  ["File previews", h(".cache/phone-files/pdf"), null],
  ["Python packages", h(".cache/pip"), null],
  ["Python packages", h(".cache/python3"), null],
];

let measuring = null;

async function du(p) {
  if (!fs.existsSync(p)) return 0;
  // root: /var/lib/waydroid and parts of ~/.local/share/waydroid belong to root (phone-core du, #242).
  // nice and ionice keep the phone smooth while it walks the disk.
  const r = await run("nice", ["-n", "19", "ionice", "-c", "3", SUDO, ...core("du", p)], { timeout: 180000 });
  const n = Number((r.out.split("\n").pop() || "").split("\t")[0]);
  return Number.isFinite(n) ? n * 1024 : 0;
}

function disk() {
  try {
    const s = fs.statfsSync("/");
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize, used: (s.blocks - s.bfree) * s.bsize };
  } catch { return { total: null, free: null, used: null }; }
}

async function snapshots() {
  const r = await run(SUDO, core("snapshots", "root"), { timeout: 15000 });
  const r2 = await run(SUDO, core("snapshots", "home"), { timeout: 15000 });
  const count = (x) => (x.ok ? Math.max(0, x.out.split("\n").length - 2) : 0);   // header and snapshot 0
  return count(r) + count(r2);
}

function procRunning(name) {
  try {
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue;
      const c = fs.readFileSync(`/proc/${pid}/comm`, "utf8").trim();
      if (c === name || c.startsWith(name)) return true;
    }
  } catch { /* ignore */ }
  return false;
}

function cacheDirs() {
  const out = [];
  for (const [label, dir, proc, re] of SAFE) {
    if (re) {
      try { for (const n of fs.readdirSync(dir)) if (re.test(n)) out.push({ label, dir: path.join(dir, n), proc }); } catch { /* none */ }
    } else if (fs.existsSync(dir)) out.push({ label, dir, proc });
  }
  return out;
}

async function measure() {
  if (measuring) return measuring;
  measuring = (async () => {
    const sizes = {};
    const get = async (p) => (sizes[p] ??= await du(p));
    const cats = [];
    for (const c of CATS) {
      let bytes = 0;
      for (const p of c.paths) bytes += await get(p);
      for (const p of c.minus || []) bytes -= await get(p);
      for (const p of c.plus || []) bytes += await get(h(p));
      cats.push({ id: c.id, name: c.name, bytes: Math.max(0, bytes) });
    }
    const homeAll = await get(HOME);
    let known = 0;
    for (const p of HOME_KNOWN) known += await get(h(p));
    cats.push({ id: "files", name: "Other files", bytes: Math.max(0, homeAll - known) });
    let cleanable = 0;
    for (const c of cacheDirs()) cleanable += await get(c.dir);
    const pkgOld = which("paccache") ? (await run("paccache", ["-dk1"], { timeout: 30000 })).out.match(/disk space saved: ([\d.]+) (\w+)/) : null;
    const prev = readJSON(CACHE, {}) || {};
    const v = { measuredAt: Date.now(), categories: cats.sort((a, b) => b.bytes - a.bytes), snapshots: await snapshots(),
      cleanable: cleanable + (pkgOld ? toBytes(pkgOld[1], pkgOld[2]) : 0), apps: await appSizes(get, cats), suggestions: await suggestions(get),
      ...(prev.lowWarnedAt ? { lowWarnedAt: prev.lowWarnedAt } : {}) };
    writeJSON(CACHE, v);
    checkLow().catch(() => {});
    return v;
  })();
  try { return await measuring; } finally { measuring = null; }
}

// ---- per app (board #79) ----
function desktopName(id) {
  for (const dir of [h(".local/share/flatpak/exports/share/applications"), "/var/lib/flatpak/exports/share/applications"]) {
    try { const m = /^Name=(.+)$/m.exec(fs.readFileSync(path.join(dir, id + ".desktop"), "utf8")); if (m) return m[1].trim(); } catch { /* next */ }
  }
  return id.split(".").pop();
}
async function appSizes(get, cats) {
  const out = [];
  const cat = (id) => (cats.find((c) => c.id === id) || {}).bytes || 0;
  let flat = [];
  try { flat = fs.readdirSync(h(".local/share/flatpak/app")).filter((n) => /^[\w.-]+$/.test(n)); } catch { /* none */ }
  for (const id of flat.slice(0, 60)) out.push({ id: "flatpak:" + id, name: desktopName(id), kind: "Flatpak", bytes: (await get(h(".local/share/flatpak/app/" + id))) + (await get(h(".var/app/" + id))) });
  out.push({ id: "android", name: "Android apps", kind: "Waydroid", bytes: cat("android") });
  out.push({ id: "steam", name: "Steam", kind: "Games", bytes: cat("steam") });
  out.push({ id: "browser", name: "Browser", kind: "Chromium profile and cache", bytes: (await get(h(".config/chromium"))) + (await get(h(".cache/chromium"))) });
  out.push({ id: "notes", name: "Notes", kind: "~/Documents/Notes", bytes: await get(h("Documents/Notes")) });
  out.push({ id: "recorder", name: "Voice Recorder", kind: "~/Music/Recordings", bytes: await get(h("Music/Recordings")) });
  out.push({ id: "photos-deleted", name: "Photos, Recently Deleted", kind: "30 days, then gone", bytes: await get(path.join(STATE_DIR, "photos-trash")) });
  return out.filter((a) => a.bytes >= 1048576).sort((a, b) => b.bytes - a.bytes);
}

// ---- suggestions (board #79): lists for the owner to look through; nothing here deletes ----
const BIG = 100 * 1048576, OLD_DAYS = 90;
const TRASH = h(".local/share/Trash");
// Files of 100 MB or more under the home folder, outside hidden folders (app data lives there and has its own row).
function largeFiles(limit = 40) {
  const found = [];
  let seen = 0;
  const walk = (dir, depth) => {
    if (depth > 10 || seen > 200000) return;
    let ents;
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".") || ++seen > 200000) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile()) { try { const st = fs.statSync(p); if (st.size >= BIG) found.push({ path: p, name: e.name, bytes: st.size, mtime: st.mtimeMs }); } catch { /* gone */ } }
    }
  };
  walk(HOME, 0);
  return found.sort((a, b) => b.bytes - a.bytes).slice(0, limit);
}
// Downloads untouched for 90 days (the top level: files, and folders with their size).
async function oldDownloads(get, limit = 60) {
  const dir = h("Downloads"), out = [], cutoff = Date.now() - OLD_DAYS * 86400000;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    if (e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    let st; try { st = fs.statSync(p); } catch { continue; }
    if (Math.max(st.mtimeMs, st.atimeMs || 0) > cutoff) continue;
    out.push({ path: p, name: e.name, bytes: e.isDirectory() ? await get(p) : st.size, mtime: st.mtimeMs, folder: e.isDirectory() });
  }
  return out.sort((a, b) => b.bytes - a.bytes).slice(0, limit);
}
async function suggestions(get) {
  const big = largeFiles(), old = await oldDownloads(get), trash = await get(path.join(TRASH, "files"));
  const sum = (l) => l.reduce((a, x) => a + x.bytes, 0);
  return { large: { count: big.length, bytes: sum(big), items: big }, oldDownloads: { count: old.length, bytes: sum(old), items: old }, trash: { bytes: trash } };
}

// Move one suggested file or folder to the Trash (the freedesktop layout Files reads: files/ and info/*.trashinfo).
function toTrash(p) {
  const v = readJSON(CACHE, null), sg = v && v.suggestions;
  const listed = sg ? [...sg.large.items, ...sg.oldDownloads.items].some((x) => x.path === p) : false;
  if (!listed) return { ok: false, error: "only a file from the suggestions" };
  if (!fs.existsSync(p)) return { ok: false, error: "it is gone already" };
  fs.mkdirSync(path.join(TRASH, "files"), { recursive: true });
  fs.mkdirSync(path.join(TRASH, "info"), { recursive: true });
  let name = path.basename(p), n = 1;
  while (fs.existsSync(path.join(TRASH, "files", name)) || fs.existsSync(path.join(TRASH, "info", name + ".trashinfo"))) name = path.basename(p).replace(/(\.[^.]*)?$/, (ext) => "." + ++n + (ext || ""));
  const when = new Date(), pad = (x) => String(x).padStart(2, "0");
  const stamp = when.getFullYear() + "-" + pad(when.getMonth() + 1) + "-" + pad(when.getDate()) + "T" + pad(when.getHours()) + ":" + pad(when.getMinutes()) + ":" + pad(when.getSeconds());
  fs.writeFileSync(path.join(TRASH, "info", name + ".trashinfo"), "[Trash Info]\nPath=" + encodeURI(p) + "\nDeletionDate=" + stamp + "\n");
  try { fs.renameSync(p, path.join(TRASH, "files", name)); } catch (e) { fs.rmSync(path.join(TRASH, "info", name + ".trashinfo"), { force: true }); return { ok: false, error: "could not move it" }; }
  for (const k of ["large", "oldDownloads"]) { const l = v.suggestions[k]; l.items = l.items.filter((x) => x.path !== p); l.count = l.items.length; l.bytes = l.items.reduce((a, x) => a + x.bytes, 0); }
  writeJSON(CACHE, v);
  console.log("storage: moved to the Trash: " + p);
  return { ok: true, name };
}
// Deletes go through fs/promises (#133 item 4): a multi-GB Trash or cache removed with rmSync held the whole server
// (every request, the event stream) for seconds.
async function emptyTrash() {
  let freed = 0;
  for (const sub of ["files", "info"]) {
    const dir = path.join(TRASH, sub);
    let ents = [];
    try { ents = await fsp.readdir(dir); } catch { continue; }
    for (const n of ents) {
      const p = path.join(dir, n);
      try { if (sub === "files") { const st = await fsp.lstat(p); if (st.isFile()) freed += st.size; } await fsp.rm(p, { recursive: true, force: true }); } catch { /* leave it */ }
    }
  }
  const v = readJSON(CACHE, null);
  if (v && v.suggestions) { v.suggestions.trash.bytes = 0; writeJSON(CACHE, v); }
  console.log("storage: Trash emptied");
  return { ok: true, freed };
}

// ---- low storage (board #79) ----
const LOW = (d) => d.free != null && d.total && d.free < Math.max(2 * 1073741824, d.total * 0.1);
export async function checkLow(now = Date.now()) {
  const d = disk();
  if (!LOW(d)) return false;
  const v = readJSON(CACHE, {}) || {};
  if (v.lowWarnedAt && now - v.lowWarnedAt < 86400000) return false;
  writeJSON(CACHE, { ...v, lowWarnedAt: now });
  const gb = (d.free / 1073741824).toFixed(1);
  await notify({ app: "Storage", desktopEntry: "phone-storage", icon: "/theme/icons/files.png", title: "Storage is almost full",
    body: gb + " GB free. See what takes space in Settings, Storage.", navigate: { view: "settings", section: "storage" } }).catch(() => {});
  return true;
}
setTimeout(() => checkLow().catch(() => {}), 60000).unref?.();
setInterval(() => checkLow().catch(() => {}), 6 * 3600000).unref?.();

function toBytes(n, unit) {
  const k = { B: 1, KiB: 1024, MiB: 1048576, GiB: 1073741824 }[unit] || 1;
  return Math.round(Number(n) * k);
}

async function clean() {
  const cleaned = [], skipped = [];
  let freed = 0;
  for (const c of cacheDirs()) {
    if (c.proc && procRunning(c.proc)) { if (!skipped.includes(c.label)) skipped.push(c.label + " (open)"); continue; }
    const before = await du(c.dir);
    try {
      for (const n of await fsp.readdir(c.dir)) await fsp.rm(path.join(c.dir, n), { recursive: true, force: true });
      freed += before;
      if (!cleaned.includes(c.label)) cleaned.push(c.label);
    } catch { skipped.push(c.label); }
  }
  if (which("paccache")) {
    const before = disk().free;
    const a = await run(SUDO, core("paccache", "old"), { timeout: 120000 });
    const b = await run(SUDO, core("paccache", "uninstalled"), { timeout: 120000 });
    if (a.ok && b.ok) { cleaned.push("Old package files"); freed += Math.max(0, disk().free - before); }
    else skipped.push("Old package files");
  }
  const v = readJSON(CACHE, null);
  if (v) { v.cleanable = 0; writeJSON(CACHE, v); }
  return { ok: true, freed, cleaned, skipped };
}

export async function handle(p, method, b = {}) {
  if (p === "/api/storage") return method === "POST" ? undefined : { ok: true, ...disk(), ...readJSON(CACHE, { measuredAt: null, categories: [] }), measuring: !!measuring };
  if (method !== "POST") return undefined;
  if (p === "/api/storage/refresh") return { ok: true, ...disk(), ...(await measure()) };
  if (p === "/api/storage/clean") return clean();
  if (p === "/api/storage/trash") return toTrash(String((b && b.path) || ""));
  if (p === "/api/storage/empty-trash") return emptyTrash();
  return undefined;
}
export const _test = { LOW, largeFiles };
