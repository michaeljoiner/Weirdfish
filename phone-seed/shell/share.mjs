// Nearby sharing routes (Quick Share, LocalSend, browser drop page). The protocols run in its own on-demand user unit, phone-share
// (share/daemon.mjs); this module starts it when needed and forwards to its unix socket. While
// sharing is off the daemon is not running and these routes only answer from a cache.
//   GET  /api/share                       -> {ok, running, name, visible, until, scanning, devices, transfers}
//   POST /api/share/visible {on, minutes?}   visible to everyone nearby for minutes (default 10)
//   POST /api/share/scan {on, seconds?}      look for nearby receivers (default 60 s)
//   POST /api/share/send {device, files:[abs path]} | {device, url}
//   POST /api/share/respond {id, accept}     answer an incoming request
//   POST /api/share/cancel {id}
//   POST /api/share/files {dir: pictures|downloads|videos|documents} -> {ok, dir, files:[{name, path, size, mtime}]}
//   POST /api/share/offer {files, clear?}    offer files on the browser drop page (turns sharing on)
//   GET  /api/share/qr                       -> {ok, url, svg}: drop page link and QR code
//   POST /api/share/sheet {files|text|url, title?, from?}   the system share sheet (overlay page,
//                                            shell/ui/capture.js) over whatever is on screen -> {ok, id}
//   GET  /api/share/sheet/current            -> what the sheet shows (last 2 min)
//   GET  /api/share/targets?id=ID            -> {ok, targets:[{id, label, icon, kind}]}
//   POST /api/share/do {id, target}          runs one target (copy, save, open in an app, agent, ...)
//   POST /api/share/nearby {files}           the Quick Share app with these files selected
//   GET  /api/share/sheet                    -> {files, at} handed to the Share app in the last 20 s
//   GET  /api/share/history                  -> {ok, items:[{id, dir: in|out, via, peer, state, error, files:[{name,size}], saved:[{path,exists}], text, total, at}], recent:[{peer, via, at}]}
//   POST /api/share/history/clear {id?}      forget one entry or all
//   POST /api/share/open {path}              show a received file (Photos for pictures and videos, else Files)
//   POST /api/share/event                    (from the daemon) -> broadcast {type:"share", ...state}
//   POST /api/clipboard/copied {preview?, sensitive?}   (from phone-osk, #197) a copy was made while the keyboard was
//                                            hidden -> broadcast {type:"clipboard", preview, sensitive}; the overlay's
//                                            Copied chip (shell/ui/copied.js) shows it; none while the agent pastes (#1438)
// Docs: docs/SHARE.md.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { HOME, PHONE_DIR, STATE_DIR, ENV, run, which, broadcast, readJSON, apiHeaders, RUN_DIR } from "./util.mjs";

const RUN = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`;
const SOCK = path.join(RUN, "phone-share.sock");
const OFF = { ok: true, running: false, visible: false, until: null, scanning: false, devices: [], transfers: [] };
let last = { ...OFF };
let sheet = { files: [], at: 0 };

// ---------- history (what was received and sent) ----------
// The daemon exits a few seconds after the last transfer, so the record lives here: ~/.local/share/phone/share-history.json.
// Entries come from the daemon's state events when a transfer reaches a final state.
const HIST = path.join(STATE_DIR, "share-history.json");
const hist = readJSON(HIST, { items: [] });
if (!Array.isArray(hist.items)) hist.items = [];
const FINAL = new Set(["done", "declined", "failed", "cancelled"]);
function saveHist() {
  try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(HIST + ".tmp", JSON.stringify(hist)); fs.renameSync(HIST + ".tmp", HIST); } catch (e) { console.log("share history:", e.message); }
}
function record(st) {
  let n = 0;
  for (const t of (st && st.transfers) || []) {
    if (!FINAL.has(t.state)) continue;
    const id = `${t.id}@${t.started}`;
    if (hist.items.some((h) => h.id === id)) continue;
    hist.items.unshift({ id, dir: t.dir === "out" ? "out" : "in", via: t.via || "quickshare", peer: String(t.peer || "").slice(0, 80), state: t.state,
      error: t.error || null, files: (t.files || []).slice(0, 20).map((f) => ({ name: String(f.name || "").slice(0, 200), size: f.size || 0 })),
      saved: (t.saved || []).slice(0, 50), text: t.text || null, total: t.total || 0, at: Date.now() });
    n++;
  }
  if (n) { hist.items.length = Math.min(hist.items.length, 100); saveHist(); broadcast({ type: "share-history" }); }
}
const recentPeers = () => {
  const seen = new Set(), out = [];
  for (const h of hist.items) if (h.dir === "out" && h.state === "done" && h.peer && !seen.has(h.peer)) { seen.add(h.peer); out.push({ peer: h.peer, via: h.via, at: h.at }); }
  return out.slice(0, 4);
};
const okRoot = (f) => { const r = path.resolve(f); return ["Pictures", "Videos", "Downloads", "Documents"].some((d) => r.startsWith(path.join(HOME, d) + "/")); };
async function openReceived(f) {
  if (typeof f !== "string" || !path.isAbsolute(f) || !okRoot(f) || !fs.existsSync(f)) return { ok: false, error: "that file is gone" };
  if (/\.(jpe?g|png|webp|gif|heic|avif|mp4|mov|webm|mkv)$/i.test(f) && !f.startsWith(path.join(HOME, "Downloads") + "/")) return api("/api/photos/open", { path: f });
  return api("/api/files/show", { path: f });
}

function call(method, p, body) {
  return new Promise((resolve) => {
    const data = body ? JSON.stringify(body) : "";
    const req = http.request({ socketPath: SOCK, path: p, method, headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }, timeout: 8000 }, (res) => {
      let out = "";
      res.on("data", (d) => { out += d; });
      res.on("end", () => { try { resolve(JSON.parse(out)); } catch { resolve(null); } });
    });
    req.on("error", () => resolve(null));
    req.on("timeout", () => { req.destroy(); resolve(null); });
    req.end(data);
  });
}

async function ensure() {
  if (await call("GET", "/state")) return true;
  await run("systemctl", ["--user", "start", "phone-share"], { timeout: 10000 });
  for (let i = 0; i < 30; i++) {
    if (await call("GET", "/state")) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function forward(p, b, start) {
  if (start && !(await ensure())) return { ok: false, error: "phone-share did not start (journalctl --user -u phone-share)" };
  const out = await call("POST", p, b);
  if (!out) return start ? { ok: false, error: "phone-share did not answer" } : { ...OFF };
  if (out.visible !== undefined) last = { ...out, running: true };
  return out;
}

const DIRS = { pictures: "Pictures", downloads: "Downloads", videos: "Videos", documents: "Documents" };
function listFiles(dir) {
  const base = path.join(HOME, DIRS[dir] || "Pictures");
  let names = [];
  try { names = fs.readdirSync(base); } catch { return { ok: true, dir: base, files: [] }; }
  const files = [];
  for (const name of names) {
    if (name.startsWith(".")) continue;
    try {
      const s = fs.statSync(path.join(base, name));
      if (s.isFile()) files.push({ name, path: path.join(base, name), size: s.size, mtime: s.mtimeMs });
    } catch { /* vanished */ }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return { ok: true, dir: base, files: files.slice(0, 300) };
}

// ---------- the system share sheet (docs/SHARE.md "System share sheet") ----------
// State lives only here and in the overlay page while the sheet is up; nothing runs between calls.
let cur = null;      // {id, files:[{path, name, mime, size}], text, url, title, from, at}
const PICS = path.join(HOME, "Pictures"), VIDS = path.join(HOME, "Videos"), DOWNLOADS = path.join(HOME, "Downloads");
const MIME = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", heic: "image/heic",
  mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime", mkv: "video/x-matroska", mp3: "audio/mpeg", m4a: "audio/mp4",
  ogg: "audio/ogg", opus: "audio/ogg", flac: "audio/flac", wav: "audio/x-wav", pdf: "application/pdf", txt: "text/plain",
  md: "text/markdown", html: "text/html", json: "application/json", phonemod: "application/x-phone-mod", zip: "application/zip", csv: "text/csv" };
async function mimeOf(f) {
  const ext = path.extname(f).slice(1).toLowerCase();
  if (MIME[ext]) return MIME[ext];
  const r = await run("file", ["--mime-type", "-b", "--", f], { timeout: 3000 });
  return r.ok && /^[\w.+-]+\/[\w.+-]+$/.test(r.out) ? r.out : "application/octet-stream";
}
const isMedia = (m) => m.startsWith("image/") || m.startsWith("video/");
const inside = (f, dir) => f.startsWith(dir + "/");
// The same web apps iOS and Android offer for text and links, through their public share links.
const WEB_TARGETS = [
  { id: "web:x", label: "X", u: (t) => "https://x.com/intent/post?text=" + encodeURIComponent(t) },
  { id: "web:whatsapp", label: "WhatsApp", u: (t) => "https://wa.me/?text=" + encodeURIComponent(t) },
  { id: "web:telegram", label: "Telegram", u: (t, url) => url ? "https://t.me/share/url?url=" + encodeURIComponent(url) + (t !== url ? "&text=" + encodeURIComponent(t.replace(url, "").trim()) : "") : "https://t.me/share/url?url=&text=" + encodeURIComponent(t) },
  { id: "web:reddit", label: "Reddit", only: "url", u: (t, url, title) => "https://www.reddit.com/submit?url=" + encodeURIComponent(url) + (title ? "&title=" + encodeURIComponent(title) : "") },
  { id: "web:mail", label: "Email", u: (t, url, title) => "mailto:?subject=" + encodeURIComponent(title || "") + "&body=" + encodeURIComponent(t) },
];
const shareText = (c) => c.url ? (c.text ? c.text + "\n" + c.url : c.url) : c.text || "";

async function openSheet(b) {
  const files = [];
  for (const f0 of (Array.isArray(b.files) ? b.files : []).slice(0, 50)) {
    // "~/" is the phone user's home: a page cannot know the account name (apps/camera shares "~/Pictures/NAME").
    const f = typeof f0 === "string" && f0.startsWith("~/") ? path.join(HOME, f0.slice(2)) : f0;
    if (typeof f !== "string" || !path.isAbsolute(f)) continue;
    let st; try { st = fs.statSync(f); } catch { continue; }
    if (st.isFile()) files.push({ path: f, name: path.basename(f), mime: await mimeOf(f), size: st.size });
  }
  const text = typeof b.text === "string" ? b.text.slice(0, 100000) : "";
  const url = typeof b.url === "string" && /^(https?|mailto|tel|geo):/i.test(b.url) && b.url.length < 8000 ? b.url : "";
  if (!files.length && !text.trim() && !url) return { ok: false, error: "nothing to share: give files (absolute paths that exist), text or an http(s) url" };
  const title = typeof b.title === "string" ? b.title.slice(0, 200) : "";
  cur = { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), files, text, url, title,
    from: typeof b.from === "string" ? b.from.slice(0, 60) : "", at: Date.now() };
  console.log(`share sheet: ${files.length} files, text ${text.length}, url ${url ? "yes" : "no"}${cur.from ? ", from " + cur.from : ""}`);
  broadcast({ type: "sharesheet", ...cur });
  return { ok: true, id: cur.id };
}

// Apps registered for a type: `gio mime TYPE` (the default first), names from the .desktop files.
const APP_DIRS = [path.join(HOME, ".local/share/applications"), "/usr/local/share/applications", "/usr/share/applications",
  path.join(HOME, ".local/share/flatpak/exports/share/applications"), "/var/lib/flatpak/exports/share/applications"];
export function desktopFile(id) {
  if (!/^[\w.-]+\.desktop$/.test(id)) return null;
  for (const d of APP_DIRS) { const f = path.join(d, id); if (fs.existsSync(f)) return f; }
  return null;
}
// NoDisplay keeps an entry out of the app grid, not out of "Open with": the type's default app counts even when it is
// NoDisplay (phone-mods.desktop for .phonemod files, #282; without this Files opened mods files in Firefox). Other
// NoDisplay entries stay out, so helper entries don't fill the share sheet. Hidden=true means deleted, always out.
function desktopInfo(f, isDefault = false) {
  try {
    const t = fs.readFileSync(f, "utf8").split(/\n\[/)[0];
    if ((!isDefault && /^NoDisplay=true/m.test(t)) || /^Hidden=true/m.test(t)) return null;
    const m = /^Name=(.+)$/m.exec(t), ic = /^Icon=(.+)$/m.exec(t);
    return m ? { name: m[1].trim(), icon: ic ? ic[1].trim() : "" } : null;
  } catch { return null; }
}
export async function appsFor(mime) {
  const r = await run("gio", ["mime", mime], { timeout: 4000 });
  if (!r.ok) return [];
  const def = /Default application for .*: (\S+\.desktop)/.exec(r.out);
  const ids = [];
  if (def) ids.push(def[1]);
  const reg = r.out.split(/Registered applications:/)[1] || "";
  for (const m of reg.split(/Recommended applications:/)[0].matchAll(/^\s+(\S+\.desktop)$/gm)) if (!ids.includes(m[1])) ids.push(m[1]);
  const out = [];
  for (const id of ids) {
    if (id === "phone-share.desktop") continue;
    const f = desktopFile(id), d = f && desktopInfo(f, def && id === def[1]);
    if (d && !out.some((x) => x.label === d.name)) out.push({ id: "app:" + id, label: d.name, icon: "app", iconName: d.icon, kind: "app" });
    if (out.length >= 4) break;
  }
  return out;
}

async function targets(c) {
  const t = [];
  const files = c.files, media = files.length && files.every((f) => isMedia(f.mime));
  if (files.length) t.push({ id: "nearby", label: "Quick Share", icon: "nearby", kind: "system" });
  // Devices this phone sent to before: one tap sends (scans for it first, up to 15 s).
  if (files.length) for (const r of recentPeers()) t.push({ id: "dev:" + r.peer, label: r.peer, icon: "device", kind: "device" });
  t.push({ id: "copy", label: "Copy", icon: "copy", kind: "system" });
  if (media && !files.every((f) => inside(f.path, PICS) || inside(f.path, VIDS))) t.push({ id: "photos", label: "Save to Photos", icon: "photos", kind: "system" });
  if (!files.length || !files.every((f) => inside(f.path, DOWNLOADS))) t.push({ id: "files", label: "Save to Files", icon: "files", kind: "system" });
  t.push({ id: "agent", label: "Ask agent", icon: "agent", kind: "system" });
  if (files.length) {
    const mimes = [...new Set(files.map((f) => f.mime))];
    if (mimes.length === 1) t.push(...(await appsFor(mimes[0])));
  } else if (c.url && /^https?:/i.test(c.url)) t.push({ id: "browser", label: "Browser", icon: "browser", kind: "app" });
  if (!files.length) for (const w of WEB_TARGETS) if (!w.only || (w.only === "url" && c.url)) t.push({ id: w.id, label: w.label, icon: w.id.slice(4), kind: "web" });
  return t;
}

// wl-copy forks and serves the clipboard until something else is copied; it must not hold our pipes.
function clip(args, input) {
  return new Promise((resolve) => {
    const fd = input && input.file ? fs.openSync(input.file, "r") : null;
    const c = spawn("wl-copy", args, { env: ENV, detached: true, stdio: [fd ?? "pipe", "ignore", "ignore"] });
    c.on("error", () => resolve(false));
    c.on("spawn", () => {
      if (fd != null) { fs.closeSync(fd); resolve(true); } else c.stdin.end(input.text, () => resolve(true));
    });
    c.unref();
  });
}
function freeName(dir, name) {
  const ext = path.extname(name), base = path.basename(name, ext);
  let out = name;
  for (let i = 1; fs.existsSync(path.join(dir, out)); i++) out = `${base} (${i})${ext}`;
  return path.join(dir, out);
}
const stamp = () => new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", ".");
const api = (p, body) => fetch(`http://127.0.0.1:${process.env.PORT || 7777}${p}`, { method: "POST", headers: apiHeaders({ "Content-Type": "application/json" }),
  body: JSON.stringify(body) }).then((r) => r.json()).catch(() => ({ ok: false }));
const sq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

async function doTarget(c, target) {
  const files = c.files.filter((f) => fs.existsSync(f.path)), text = shareText(c);
  if (c.files.length && !files.length) return { ok: false, error: "the file is gone" };
  if (target === "nearby") return nearby(files.map((f) => f.path));
  if (target.startsWith("dev:")) {
    const name = target.slice(4);
    if (!files.length) return { ok: false, error: "only files can be sent to a device" };
    const sc = await forward("/scan", { on: true, seconds: 40 }, true);
    if (sc && sc.ok === false) return { ok: false, error: sc.error || "could not look for devices" };
    let dev = null;
    for (let i = 0; i < 22 && !dev; i++) {
      const st = await call("GET", "/state");
      dev = st && (st.devices || []).find((d) => d.name === name);
      if (!dev) await new Promise((r) => setTimeout(r, 700));
    }
    if (!dev) return { ok: false, error: `${name} was not found. Open Quick Share (Android) or LocalSend on it and try again.` };
    const r = await forward("/send", { device: dev.id, files: files.map((f) => f.path) }, true);
    forward("/scan", { on: false }, false);
    return r && r.ok === false ? r : { ok: true, message: `Sending to ${name}` };
  }
  if (target === "copy") {
    if (files.length === 1 && files[0].mime.startsWith("image/")) return { ok: await clip(["--type", files[0].mime], { file: files[0].path }), message: "Image copied" };
    if (files.length) return { ok: await clip(["--type", "text/uri-list"], { text: files.map((f) => "file://" + encodeURI(f.path)).join("\r\n") + "\r\n" }), message: files.length > 1 ? "Files copied" : "File copied" };
    return { ok: await clip([], { text }), message: c.url && !c.text ? "Link copied" : "Copied" };
  }
  if (target === "photos" || target === "files") {
    const saved = [];
    if (!files.length) {
      fs.mkdirSync(DOWNLOADS, { recursive: true });
      const f = freeName(DOWNLOADS, `Shared ${c.url && !c.text ? "link" : "text"} ${stamp()}.txt`);
      fs.writeFileSync(f, text + "\n");
      return { ok: true, message: "Saved to Downloads", paths: [f] };
    }
    for (const f of files) {
      const dir = target === "files" ? DOWNLOADS : f.mime.startsWith("video/") ? VIDS : PICS;
      fs.mkdirSync(dir, { recursive: true });
      const to = freeName(dir, f.name);
      await fs.promises.copyFile(f.path, to);
      saved.push(to);
    }
    // Save to Files leads to the Files app, on the saved file (not when the sheet came from Files itself).
    if (target === "files" && c.from !== "files") api("/api/files/show", { path: saved[0] }).catch(() => {});
    return { ok: true, message: target === "files" ? "Saved to Downloads" : "Saved to Photos", paths: saved };
  }
  if (target === "agent") {
    const body = files.length ? (files.length > 1 ? "Shared files:\n" : "Shared file: ") + files.map((f) => f.path).join("\n") + "\n" : text + "\n";
    // the Agents page ("agents" since the wave 4 pager; older servers call it "home")
    let nav = await api("/api/navigate", { view: "agents" });
    if (nav.ok === false && nav.code !== "locked") nav = await api("/api/navigate", { view: "home" });
    if (nav.ok === false) return { ok: false, error: nav.error || "could not show the home screen" };
    broadcast({ type: "compose", text: body });
    return { ok: true };
  }
  if (target === "browser") return api("/api/open", { url: c.url });
  if (target.startsWith("web:")) {
    const w = WEB_TARGETS.find((x) => x.id === target);
    if (!w) return { ok: false, error: "no such target" };
    const u = w.u(text, c.url, c.title);
    if (u.startsWith("mailto:")) {     // the default mail handler, else the browser's own handler
      const r = await run("xdg-open", [u], { timeout: 5000 });
      return r.ok ? { ok: true } : api("/api/open", { url: "https://mail.google.com/mail/?view=cm&su=" + encodeURIComponent(c.title || "") + "&body=" + encodeURIComponent(text) });
    }
    return api("/api/open", { url: u });
  }
  if (target.startsWith("app:")) {
    const id = target.slice(4), f = desktopFile(id);
    if (!f || !files.length) return { ok: false, error: "no such app" };
    // gio launch runs the entry's Exec with the files; through bin/hypr exec so it lands in its own app scope.
    const cmd = "gio launch " + sq(f) + " " + files.map((x) => sq(x.path)).join(" ");
    spawn(path.join(PHONE_DIR, "bin/hypr"), ["exec", "--id", id.replace(/\.desktop$/, ""), cmd], { env: ENV, detached: true, stdio: "ignore" }).unref();
    return { ok: true };
  }
  return { ok: false, error: "no such target" };
}

function nearby(files) {
  files = (Array.isArray(files) ? files : []).map(String).filter((f) => path.isAbsolute(f) && fs.existsSync(f));
  if (!files.length) return { ok: false, error: "no existing files (absolute paths)" };
  sheet = { files, at: Date.now() };
  broadcast({ type: "share-sheet", files });
  // Through the server's own route, which also brings the home screen to the front.
  api("/api/navigate", { view: "app", app: "share" });
  return { ok: true, files };
}

// #1438: the agent types by paste (shell/agentd.py paste()) and touches this file before its copy and after it puts the
// owner's clipboard back. While it is fresh, no Copied chip: neither the agent's text nor the owner's clipboard shows up
// on screen during a run.
const PASTE_MARK = path.join(RUN_DIR, "phone-agent-paste");
export const PASTE_QUIET_MS = 2500;
export function agentPasting(now = Date.now(), file = PASTE_MARK) {
  try { return now - fs.statSync(file).mtimeMs < PASTE_QUIET_MS; } catch { return false; }
}

export function copiedNotice(b) {
  const sensitive = !!(b && b.sensitive);
  const raw = !sensitive && b && typeof b.preview === "string" ? b.preview : "";
  const preview = raw.replace(/\s+/g, " ").trim().slice(0, 80);
  return { type: "clipboard", preview, sensitive };
}

export async function handle(p, method, b) {
  if (p === "/api/clipboard/copied" && method === "POST") {
    if (agentPasting()) return { ok: true, quiet: true };
    broadcast(copiedNotice(b));
    return { ok: true };
  }
  if (!p.startsWith("/api/share")) return undefined;
  if (p === "/api/share/sheet/current" && method === "GET") {
    return cur && Date.now() - cur.at < 120000 ? { ok: true, ...cur } : { ok: false, error: "no share sheet open" };
  }
  if (p.startsWith("/api/share/targets") && method === "GET") {
    if (!cur) return { ok: false, error: "no share sheet open" };
    return { ok: true, id: cur.id, targets: await targets(cur) };
  }
  if (p === "/api/share" && method === "GET") {
    const s = await call("GET", "/state");
    last = s ? { ...s, running: true } : { ...OFF, name: last.name };
    return last;
  }
  if (p === "/api/share/history" && method === "GET") {
    return { ok: true, recent: recentPeers(), items: hist.items.map((h) => ({ ...h, saved: h.saved.map((f) => ({ path: f, exists: fs.existsSync(f) })) })) };
  }
  if (p === "/api/share/history/clear" && method === "POST") {
    hist.items = b && b.id ? hist.items.filter((h) => h.id !== b.id) : [];
    saveHist();
    return { ok: true };
  }
  if (p === "/api/share/open" && method === "POST") return openReceived(b && b.path);
  if (p === "/api/share/files") return listFiles((b && b.dir) || "pictures");
  if (p === "/api/share/qr" && method === "GET") {
    const out = await call("GET", "/qr");
    return out || { ok: false, error: "sharing is off" };
  }
  if (p === "/api/share/sheet" && method === "GET") {
    // Kept for 20 s (the app may load twice: the event and the navigate); `at` lets it skip a repeat.
    return { ok: true, files: Date.now() - sheet.at < 20000 ? sheet.files : [], at: sheet.at };
  }
  if (method !== "POST") return undefined;
  if (p === "/api/share/event") {
    last = { ...b, running: b.running !== false };
    record(b);
    broadcast({ type: "share", ...last });
    return { ok: true };
  }
  if (p === "/api/share/visible") return forward("/visible", { on: !!b.on, minutes: b.minutes }, !!b.on);
  if (p === "/api/share/scan") return forward("/scan", { on: b.on !== false, seconds: b.seconds }, b.on !== false);
  if (p === "/api/share/send") return forward("/send", b, true);
  if (p === "/api/share/respond") return forward("/respond", b, false);
  if (p === "/api/share/cancel") return forward("/cancel", b, false);
  if (p === "/api/share/offer") return forward("/offer", b, true);
  if (p === "/api/share/sheet") return openSheet(b || {});
  if (p === "/api/share/nearby") return nearby(b && b.files);
  if (p === "/api/share/do") {
    if (!cur || (b.id && b.id !== cur.id)) return { ok: false, error: "that share sheet is closed" };
    try {
      const r = await doTarget(cur, String(b.target || ""));
      console.log(`share sheet: ${b.target} -> ${r.ok ? "ok" : r.error || "failed"}`);
      return r;
    } catch (e) { return { ok: false, error: e.message }; }
  }
  return undefined;
}
