// App icons and .desktop discovery.
//
// GET /api/appicon?app=<app id> | ?class=<window class or app id> | ?name=<freedesktop icon name>
//     [&mono=1] [&size=<px>]  ->  image bytes, 404 when there is none (docs/APPS.md, "Icons").
// The contract with the other agents is scratchpad SHARED.md: stock icons are theme/icons/<id>.png
// (full colour, full bleed) and <id>-mono.png (white symbol on transparent). Apps that ship their
// own icon (Chromium, Firefox, GNOME Web, anything installed) show THAT icon, found through the
// .desktop files and the system icon themes. Nothing here invents an icon.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ROOT, HOME, readJSON, sendFile, resolveAppDir, allAppDirs } from "./util.mjs";
import { plated, PLATE_DIR } from "./iconplate.mjs";
import { tinted, norm as normTint } from "./icontint.mjs";

const TYPES = { ".png": "image/png", ".svg": "image/svg+xml", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".xpm": null };
const APP_DIRS = ["/usr/share/applications", "/usr/local/share/applications", path.join(HOME, ".local/share/applications"),
  "/var/lib/flatpak/exports/share/applications", path.join(HOME, ".local/share/flatpak/exports/share/applications")];
const ICON_BASES = ["/usr/share/icons", path.join(HOME, ".local/share/icons"), "/usr/local/share/icons",
  "/var/lib/flatpak/exports/share/icons", path.join(HOME, ".local/share/flatpak/exports/share/icons")];
const THEMES = ["hicolor", "Adwaita", "breeze", "Papirus", "gnome"];
// Files an icon route may serve (real paths). Icons named by absolute path in a .desktop file
// must sit under one of these.
const FILE_ROOTS = ["/usr/share", "/usr/local/share", "/var/lib/flatpak", "/opt", path.join(HOME, ".local/share"),
  path.join(HOME, ".cache"), ROOT, "/tmp"];

export const STOCK_DIR = path.join(ROOT, "theme/icons");

// ---- .desktop files ------------------------------------------------------------

// Parse the [Desktop Entry] group. Localised keys (Name[de]) are ignored.
export function parseDesktop(text) {
  const out = {};
  let inMain = false;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line[0] === "#") continue;
    if (line[0] === "[") { inMain = line === "[Desktop Entry]"; continue; }
    if (!inMain) continue;
    const i = line.indexOf("=");
    if (i < 1) continue;
    const k = line.slice(0, i).trim();
    if (k.includes("[")) continue;
    out[k] = line.slice(i + 1).trim();
  }
  return out;
}

// Split an Exec= line into argv-ish words, drop the field codes (%u %F ...), keep quoting.
export function cleanExec(exec) {
  return String(exec || "").replace(/%%/g, "\u0000").replace(/\s*%[fFuUdDnNickvm]/g, "").replace(/\u0000/g, "%").trim();
}

let index = null, indexAt = 0;
// The index is kept until a watch on one of the application folders sees a change (#133 item 10: it re-read every
// .desktop file each 20 s), 10 minutes at most in case a watch missed one. A folder that did not exist yet (a first
// Flatpak) gets its watch at the next rebuild.
const appWatches = new Map();
function watchAppDirs() {
  for (const dir of APP_DIRS) {
    if (appWatches.has(dir)) continue;
    try {
      const w = fs.watch(dir, () => { index = null; });
      w.on("error", () => { w.close(); appWatches.delete(dir); index = null; });
      w.unref?.();
      appWatches.set(dir, w);
    } catch { /* not there yet */ }
  }
}
// All launchable .desktop entries, newest source first wins on a duplicate id.
export function desktopIndex(force = false) {
  if (!force && index && Date.now() - indexAt < 600000) return index;
  watchAppDirs();
  const byId = new Map();
  // system dirs first, the home dirs last, so a user's override (e.g. NoDisplay=true in ~/.local) wins; the old
  // .reverse() put /usr/share last, so a copy in ~/.local/share/applications never took effect (2026-10-29)
  for (const dir of [...APP_DIRS.filter((d) => !d.startsWith(HOME)), ...APP_DIRS.filter((d) => d.startsWith(HOME))]) {
    let files = [];
    try { files = fs.readdirSync(dir); } catch { continue; }
    for (const f of files) {
      if (!f.endsWith(".desktop")) continue;
      const file = path.join(dir, f);
      let d;
      try { d = parseDesktop(fs.readFileSync(file, "utf8")); } catch { continue; }
      if (d.Type !== "Application" || !d.Name || !d.Exec) continue;
      const id = f.slice(0, -8);
      byId.set(id, {
        id, file, userOwned: file.startsWith(path.join(HOME, ".local/share/applications") + "/"),
        name: d.Name, comment: d.Comment || "", exec: d.Exec, icon: d.Icon || "", wmClass: d.StartupWMClass || "",
        hidden: d.NoDisplay === "true" || d.Hidden === "true" || d.Terminal === "true",
        onlyShowIn: d.OnlyShowIn || "", categories: (d.Categories || "").split(";").filter(Boolean),
        phoneWebapp: d["X-Phone-WebApp"] || "",
        dbus: d.DBusActivatable === "true",   // its Wayland app id is its desktop id (the Desktop Entry spec)
      });
    }
  }
  index = [...byId.values()];
  indexAt = Date.now();
  return index;
}

const norm = (s) => String(s || "").toLowerCase().replace(/\.desktop$/, "");
const execBin = (exec) => path.basename(cleanExec(exec).split(/\s+/)[0] || "").toLowerCase();

// The desktop entry that belongs to a window class / app id, or null.
export function desktopForClass(cls) {
  const c = norm(cls);
  if (!c) return null;
  const all = desktopIndex();
  return all.find((d) => d.wmClass && norm(d.wmClass) === c)
    || all.find((d) => norm(d.id) === c)
    || all.find((d) => norm(d.id).endsWith("." + c))                 // class "firefox" vs org.mozilla.firefox
    || all.find((d) => execBin(d.exec) === c)
    || all.find((d) => norm(d.name) === c)
    || null;
}

// ---- icon theme lookup ---------------------------------------------------------

const cache = new Map();
const dirSizes = ["scalable", "512x512", "256x256", "192x192", "128x128", "96x96", "64x64", "48x48", "32x32"];

// Find a freedesktop icon by name. `want` is the wanted pixel size: a png at least that large
// (nearest) wins over an svg only when the svg is missing; svg is preferred otherwise because
// it is sharp at any size and the app's own.
export function findIcon(name, want = 128) {
  if (!name) return null;
  if (path.isAbsolute(name)) return fs.existsSync(name) ? name : null;
  if (!/^[\w.+-]+$/.test(name)) return null;
  const key = name + "@" + want;
  if (cache.has(key)) return cache.get(key);
  let svg = null, best = null, bestSize = 0;
  for (const base of ICON_BASES) for (const theme of THEMES) {
    for (const sd of dirSizes) {
      const px = sd === "scalable" ? 0 : parseInt(sd, 10);
      for (const cat of ["apps"]) {
        const dir = path.join(base, theme, sd, cat);
        if (px === 0) {
          const f = path.join(dir, name + ".svg");
          if (!svg && fs.existsSync(f)) svg = f;
        } else {
          const f = path.join(dir, name + ".png");
          if (fs.existsSync(f)) {
            // nearest size at or above `want`; else the largest below
            const better = !best || (px >= want && (bestSize < want || px < bestSize)) || (bestSize < want && px > bestSize);
            if (better) { best = f; bestSize = px; }
          }
        }
      }
    }
  }
  let found = null;
  if (best && bestSize >= want) found = best;
  else found = svg || best;
  if (!found) for (const ext of [".png", ".svg", ".xpm"]) {
    const f = path.join("/usr/share/pixmaps", name + ext);
    if (ext !== ".xpm" && fs.existsSync(f)) { found = f; break; }
  }
  if (!found) {   // flatpak and user app dirs sometimes keep icons in sized dirs directly
    for (const base of ICON_BASES) for (const sd of dirSizes) {
      const f = path.join(base, "hicolor", sd, "apps", name + (sd === "scalable" ? ".svg" : ".png"));
      if (fs.existsSync(f)) { found = f; break; }
    }
  }
  cache.set(key, found);
  if (cache.size > 400) cache.delete(cache.keys().next().value);
  return found;
}

// ---- resolving a request -------------------------------------------------------

function stockFile(id, mono) {
  if (!/^[\w-]+$/.test(id)) return null;
  const f = path.join(STOCK_DIR, id + (mono ? "-mono" : "") + ".png");
  return fs.existsSync(f) ? f : null;
}

// Manifest for an app id: apps/<id>/manifest.json, or the owner's own app in ~/.local/share/phone/apps/<id> (web apps
// added from the Browser live there; before #354 their icons were never found and Home drew a letter).
function manifestOf(id) {
  if (!/^[\w-]+$/.test(id)) return null;
  const a = resolveAppDir(id);
  return a ? readJSON(path.join(a.dir, "manifest.json"), null) : null;
}

// Icon of an app manifest: its own image, a stock id, or a freedesktop name.
export function manifestIcon(id, m, mono, want) {
  const dir = resolveAppDir(id)?.dir || path.join(ROOT, "apps", id);
  const ic = typeof m.icon === "string" ? m.icon : "";
  if (ic.startsWith("stock:")) return stockFile(ic.slice(6), mono);
  if (mono) {
    if (m.iconMono && !m.iconMono.includes("..")) { const f = path.join(dir, m.iconMono); if (fs.existsSync(f)) return f; }
    return null;
  }
  if (/\.(png|webp|jpe?g|gif|ico|svg)$/i.test(ic) && !ic.includes("..") && !path.isAbsolute(ic)) {
    const f = path.join(dir, ic);
    if (fs.existsSync(f)) return f;
  }
  if (m.iconName) { const f = findIcon(m.iconName, want); if (f) return f; }
  if (m.class) { const f = iconForClass(m.class, want); if (f) return f; }
  return null;
}

export function iconForClass(cls, want = 128) {
  if (!cls) return null;
  const d = desktopForClass(cls);
  if (d && d.icon) { const f = findIcon(d.icon, want); if (f) return f; }
  for (const n of [cls, String(cls).toLowerCase(), String(cls).toLowerCase().split(".").pop()]) {
    const f = findIcon(n, want);
    if (f) return f;
  }
  return null;
}

function resolve(q) {
  const mono = q.get("mono") === "1";
  const want = Math.min(512, Math.max(16, Number(q.get("size")) || 128));
  const app = q.get("app"), cls = q.get("class"), name = q.get("name");
  if (app) {
    if (app.startsWith("stock:")) return stockFile(app.slice(6), mono);
    if (app.startsWith("desktop:")) {
      if (mono) return null;
      const d = desktopIndex().find((x) => x.id === app.slice(8));
      return d ? findIcon(d.icon, want) : null;
    }
    const m = manifestOf(app);
    return m ? manifestIcon(app, m, mono, want) : null;
  }
  if (mono) return null;                         // third-party mono is made from the colour file (see pick)
  if (cls) {
    // Windows of our own web apps (class phone-webapp-<id>) carry the app's manifest icon.
    const wa = /^phone-webapp-([\w-]+)$/.exec(cls);
    if (wa) { const m = manifestOf(wa[1]); if (m) return manifestIcon(wa[1], m, false, want); }
    if (cls === "foot" || cls === "footclient") return stockFile("terminal", false);
    const hit = iconForClass(cls, want);
    if (hit) return hit;
    // #167: a notification from one of our web apps names the app ("Gmail"), not a window class: its manifest icon
    const id = String(cls).toLowerCase().replace(/\s+/g, "-"), m = manifestOf(id);
    return m ? manifestIcon(id, m, false, want) : null;
  }
  if (name) return findIcon(name, want);
  return null;
}

const isStock = (f) => f.startsWith(STOCK_DIR + "/");

// Stock files and an app's own mono file are served as they are. Everything else (third-party,
// own web app images, SVG) goes through iconplate.mjs once and is served from the cache. A mono
// request for a third-party icon is the white silhouette of its artwork (none for icons that are
// full squares already).
async function pick(q) {
  const mono = q.get("mono") === "1";
  const v = !mono && normTint(q.get("style"), q.get("tone"), q.get("tint"));
  const direct = resolve(q);
  const safe = (f) => { try { const r = fs.realpathSync(f); return FILE_ROOTS.some((x) => r.startsWith(x + "/")) ? r : null; } catch { return null; } };
  if (direct) {
    if (mono) return direct;
    let base = direct;
    if (!isStock(direct)) {
      const r = safe(direct);
      base = r && ((await plated(r, "color")) || direct);        // unreadable image: serve it as it is
    }
    if (v && base) { warmStyle(v); return (await tinted(base, v.style, v.tone, v.tint)) || base; }
    return base;
  }
  if (!mono) return null;
  const p = new URLSearchParams(q); p.delete("mono");
  const base = resolve(p);
  const r = base && !isStock(base) && safe(base);
  return r ? plated(r, "mono") : null;
}

export async function icon(res, url) {
  try {
    const file = await pick(url.searchParams);
    if (!file) throw new Error("none");
    const real = fs.realpathSync(file);
    const type = TYPES[path.extname(real).toLowerCase()];
    const st = fs.statSync(real);
    if (!type || st.size > 4 << 20 || !FILE_ROOTS.some((r) => real.startsWith(r + "/"))) throw new Error("refused");
    const etag = '"' + crypto.createHash("md5").update(real + st.mtimeMs + st.size).digest("hex").slice(0, 16) + '"';
    // no-cache = WebKit asks again with the ETag (a 304, once per page load: it keeps validated urls for the
    // document). max-age=86400 kept a broken copy for a day after Waydroid rewrote an icon mid-read (2026-11-01).
    const headers = { "Content-Type": type, "Cache-Control": "no-cache", ETag: etag };
    if (url._ifNoneMatch === etag) { res.writeHead(304, headers); return res.end(); }
    res.writeHead(200, { ...headers, "Content-Length": st.size });
    sendFile(res, real);
  } catch {
    // Not cached (#354): an app added a moment later under the same id (a web app from the Browser) has its icon then,
    // and a cached 404 kept its tile a letter for five minutes. A miss is a few file lookups.
    res.writeHead(404, { "Cache-Control": "no-cache" });
    res.end("no icon");
  }
}

// Every icon file the shell can show: stock icons, apps/<id>, visible .desktop icons.
export const isStockFile = isStock;
export function allIconSources() {
  const seen = new Set(), out = [];
  const add = (f) => { if (!f || seen.has(f)) return; try { f = fs.realpathSync(f); } catch { return; } if (!seen.has(f)) { seen.add(f); out.push(f); } };
  try { for (const f of fs.readdirSync(STOCK_DIR)) if (f.endsWith(".png") && !f.endsWith("-mono.png")) add(path.join(STOCK_DIR, f)); } catch {}
  try { for (const d of desktopIndex()) if (!d.hidden && d.icon) add(findIcon(d.icon, 256)); } catch {}
  try {
    for (const { id } of allAppDirs()) { const m = manifestOf(id); if (m) add(manifestIcon(id, m, false, 256)); }
  } catch {}
  return out;
}

// Make the cached plates once, a little after the server starts, so the first Apps page paint
// finds them. Later icons (new apps) are made on their first request.
export async function prewarm() {
  try {
    for (const f of allIconSources()) {
      if (isStock(f)) continue;
      await plated(f, "color");
      await plated(f, "mono");
    }
  } catch {}
}
setTimeout(prewarm, 20000).unref();

// The first request of a style/tone/tint combination renders the rest of the icons for it in the
// background (one at a time, niced), so the home grid finds them all ready. Once per combination.
const warmed = new Set();
export function warmStyle(v) {
  const k = v.style + v.tone + v.tint;
  if (warmed.has(k)) return;
  warmed.add(k);
  setTimeout(async () => {
    try {
      for (const f of allIconSources()) {
        const base = isStock(f) ? f : ((await plated(f, "color")) || null);
        if (base) await tinted(base, v.style, v.tone, v.tint);
      }
    } catch {}
  }, 300).unref();
}
