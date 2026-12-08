// In-page apps on their own origins (passcode, #135; design: port/tmp/passcode/135/DESIGN.md). On by default since
// 2026-11-21 (the built-in apps walked in the shell); PHONE_APP_ORIGINS=0 turns it off: the port answers 404 and apps
// load from the shell's origin again.
//
// Every in-page app (apps/<id>/index.html in the home page's #appframe) loaded from http://127.0.0.1:7777, the shell's
// origin: it had the shell's token cookie, could script the shell page, and its requests passed the "shell only"
// gates (passwords, automations, messages), since they came from phone-shell's WebKit. Agents build apps now (#117).
// Here each app gets http://<id>.localhost:7778: another host (cookies ignore ports, so another port alone would still
// carry the 127.0.0.1 cookie), one origin per app (storage stays apart), one listener. *.localhost resolves to
// loopback locally on the phone (systemd-resolved's synthesized records, no DNS query).
//
// On 7778:
//   - only phone-shell's WebKit may connect (the same peer check as fromShell; no token, so it never reaches an app)
//   - Origin, when sent, must be the app's own origin, and Sec-Fetch-Site same-origin or none: every app shares one
//     WebKit process, so this is what keeps app A from posting to app B (or to the shell, see sameShellOrigin)
//   - files: /apps/<id>/... of that app only, and /theme/... (styles, app-kit, fonts)
//   - /api/<family>/...: the base families, and the ones the app's manifest lists in "api"; passed to the server on
//     7777 with the token and X-Phone-App: <id> (never as the shell). /api/events is filtered to what the app may see.
//   - the owner's mods for this app (#267): GET /mods/app/<own id>.css, and POST /api/mods/health with the app kit's
//     ready check, cut down to {page: "app:<own id>", v, ok, problems} (an app can't name another app)
//   - its script mods (#284): GET /mods/app/<own id>.js, the runtime /mods.js and the sandbox frame /mods-frame.html
//     (shell/ui's, framed by this app only), POST /api/mods/bridge with page forced to "app:<own id>" (mods.mjs then
//     refuses a mod that doesn't run in this app), and a script's fault {mod, error} to /api/mods/health, same page
//   - every answer: Content-Security-Policy frame-ancestors the shell only, nosniff, no referrer
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ROOT, apiToken, resolveAppDir } from "./util.mjs";
import { fromShell } from "./peer.mjs";
import * as access from "./app-access.mjs";

export const APP_PORT = Number(process.env.PHONE_APP_PORT) || 7778;
export const enabled = () => process.env.PHONE_APP_ORIGINS !== "0";
const SHELL_PORT = Number(process.env.PORT) || 7777;
const SHELL_ORIGIN = `http://127.0.0.1:${SHELL_PORT}`;
const APPS_DIR = path.join(ROOT, "apps");
const THEME_DIR = path.join(ROOT, "theme");
const ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
// Apps that stay on the shell's origin: the Agents app is the shell's own chat; Mods manages the shell's own look (it
// switches the stock look and hands off to the ask sheet, which an app on its own origin may not do).
const SHELL_APPS = new Set(["agents", "mods"]);
// Every app may use these. navigate and open are narrowed further below.
const BASE = new Set(["events", "haptic", "name", "appearance", "navigate", "open"]);
// Event types an app sees with each family it declares (the rest of the stream, the agent chat, notifications, the
// lock, is the shell's). reload and appearance go to every app.
const EVENTS_OF = {
  calendar: ["calendar"], photos: ["photos", "photos-pending"], notes: ["notes"], reminders: ["reminders"],
  alarms: ["alarm", "alarms", "timer"], messages: ["messages", "message"], calls: ["call", "calls"], recorder: ["recorder"],
  files: ["files"], storage: ["storage"], weather: ["weather"], maps: ["maps", "navigation"], camera: ["camera"],
  share: ["share"], contacts: ["contacts"], shots: ["shots"], location: ["location"], cellular: ["cellular"],
};
// Families an app may only read: cellular is the SIM and network state (no IDs: shell/cellular.mjs); changing it is
// Settings' job.
const READ_ONLY = new Set(["cellular"]);

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf",
  ".wasm": "application/wasm", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".txt": "text/plain; charset=utf-8" };
// no SVG served to apps from here: an SVG document runs script on this origin

export const originOf = (id) => `http://${id}.localhost:${APP_PORT}`;
// What an app kept in localStorage while it shared the shell's origin, for the one-time copy to its own (the shell reads
// these there and hands them over, theme/storage-in.js): "<id>.", the app kit's remembered tab, and the manifest's
// "storage" (more prefixes ending in "." or "/", or exact keys). The shell never hands over a key of its own.
export function storageOf(id) {
  const m = pageApp(id);
  if (!m) return [];
  const extra = Array.isArray(m.storage) ? m.storage.filter((k) => typeof k === "string" && /^[\w./-]{2,60}$/.test(k)) : [];
  return [...new Set([id + ".", `pk.tab./apps/${id}/`, ...extra])];
}

// The app a Host header names, if it is an in-page app that runs on its own origin
export function appOfHost(host) {
  const m = /^([a-z0-9][a-z0-9-]{0,62})\.localhost(?::(\d+))?$/i.exec(String(host || ""));
  if (!m || (m[2] && Number(m[2]) !== APP_PORT)) return null;
  const id = m[1].toLowerCase();
  return pageApp(id) ? id : null;
}
// manifest of an in-page app (not a native or a browser web app, not the shell's own), else null
export function pageApp(id) {
  if (!ID_RE.test(id) || SHELL_APPS.has(id)) return null;
  const loc = resolveAppDir(id, APPS_DIR);
  if (!loc) return null;
  let m;
  try { m = JSON.parse(fs.readFileSync(path.join(loc.dir, "manifest.json"), "utf8")); } catch { return null; }
  if (!m || typeof m !== "object" || typeof m.exec === "string" || m.type === "webapp" || m.kind === "shell") return null;
  if (!fs.existsSync(path.join(loc.dir, "index.html"))) return null;
  return m;
}
export function families(m) {
  const own = Array.isArray(m && m.api) ? m.api.filter((x) => typeof x === "string" && /^[a-z0-9-]{1,40}$/.test(x)) : [];
  return new Set([...BASE, ...own]);
}

// Origin and Sec-Fetch-Site of a request against the origin it must come from. Absent headers pass (a top-level
// load, a same-origin GET); present ones must match.
export function sameOrigin(req, want) {
  const o = req.headers.origin;
  if (o !== undefined && o !== want) return false;
  const s = req.headers["sec-fetch-site"];
  if (s !== undefined && s !== "same-origin" && s !== "none") return false;
  return true;
}
// For the shell's own port: a request that carries another origin (an app's page) is not the shell's
export const sameShellOrigin = (req) => sameOrigin(req, SHELL_ORIGIN);
// A page navigation from another site. An app on its own origin may navigate its frame (or, with allow-popups, open a
// window) onto a page of the shell's port, its own /apps/<id>/index.html say: that page would run in the shell's
// origin, same-origin with the shell's page. The shell's pages are only loaded by the shell itself (same-origin) or
// top-level (Sec-Fetch-Site none), so server.mjs refuses these, and they are never the shell.
export const crossSiteNav = (req) => {
  const m = req.headers["sec-fetch-mode"], s = req.headers["sec-fetch-site"];
  return (m === "navigate" || m === "nested-navigate") && (s === "cross-site" || s === "same-site");
};
// The app a request came from when this port passed it on, proven by a key only this process knows: X-Phone-App alone
// is any token holder's word (location-perm.mjs takes it as a label). An app that owns a "shell only" family (the
// Messages app and its conversations) keeps it on its own origin through this; nothing else does.
const APP_KEY = crypto.randomBytes(24).toString("hex");
const APP_KEY_BUF = Buffer.from(APP_KEY);
export function appCaller(req) {
  const k = req.headers["x-phone-app-key"], id = req.headers["x-phone-app"];
  if (typeof k !== "string" || typeof id !== "string" || !ID_RE.test(id)) return null;
  const b = Buffer.from(k);
  return b.length === APP_KEY_BUF.length && crypto.timingSafeEqual(b, APP_KEY_BUF) ? id : null;
}
// Who may use the "shell only" routes (passwords, automations, messages, mods): phone-shell's WebKit (peer, the socket
// owner check in peer.mjs), on the shell's origin, and not an app page. An app's request passed on by handle() below
// carries X-Phone-App; one sent straight to the shell's port from an app's origin carries that origin.
export const shellCaller = (req, peer) => !req.headers["x-phone-app"] && sameShellOrigin(req) && !crossSiteNav(req) && !!peer(req);

function send(res, code, body, type = "application/json") {
  res.writeHead(code, { "Content-Type": type, ...SEC_HEADERS });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}
const SEC_HEADERS = { "Content-Security-Policy": `frame-ancestors ${SHELL_ORIGIN}`, "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer", "Cache-Control": "no-cache" };

// The script mods runtime and its sandbox frame (#284), shell/ui's own files as they are (no app-bridge tag in the
// frame): the frame may be framed by this app, under the shell.
const UI_DIR = path.join(ROOT, "shell", "ui");
function serveRuntime(res, id, name) {
  let body;
  try { body = fs.readFileSync(path.join(UI_DIR, name)); } catch { return send(res, 404, { ok: false, error: "not found" }); }
  res.writeHead(200, { ...SEC_HEADERS, "Content-Type": name.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/html; charset=utf-8",
    ...(name.endsWith(".html") ? { "Content-Security-Policy": `frame-ancestors ${SHELL_ORIGIN} ${originOf(id)}` } : {}), "Content-Length": body.length });
  res.end(body);
}

// patched(rel): a patch mod's built copy of a file under ~/phone, or null (#272, mods.patched, from start's opts)
async function serveFile(res, base, rel, patched) {
  const file = path.resolve(base, "." + path.posix.normalize("/" + rel));
  if (!file.startsWith(base + path.sep)) return send(res, 404, { ok: false, error: "not found" });
  const type = MIME[path.extname(file).toLowerCase()];
  let st;
  try { st = fs.statSync(file); } catch { st = null; }
  if (!type || !st || !st.isFile()) return send(res, 404, { ok: false, error: "not found" });
  const pf = patched && file.startsWith(ROOT + path.sep) ? await patched(path.relative(ROOT, file).split(path.sep).join("/")).catch(() => null) : null;
  if (type.startsWith("text/html") && base !== THEME_DIR) {
    // the app side of the shell bridge (theme/app-bridge.js): the server adds it, apps change nothing; its tag
    // carries the shell's origin, the only one it answers
    let html;
    try { html = pf ? pf.body.toString("utf8") : fs.readFileSync(file, "utf8"); } catch { return send(res, 404, { ok: false, error: "not found" }); }
    const tag = `<script src="/theme/app-bridge.js" data-shell="${SHELL_ORIGIN}"></script>`;
    html = /<\/head>/i.test(html) ? html.replace(/<\/head>/i, tag + "</head>") : tag + html;
    const buf = Buffer.from(html, "utf8");
    res.writeHead(200, { "Content-Type": type, "Content-Length": buf.length, ...SEC_HEADERS });
    return res.end(buf);
  }
  if (pf) { res.writeHead(200, { "Content-Type": type, "Content-Length": pf.body.length, ...SEC_HEADERS }); return res.end(pf.body); }
  res.writeHead(200, { "Content-Type": type, "Content-Length": st.size, ...SEC_HEADERS });
  const s = fs.createReadStream(file);
  s.on("error", () => res.destroy());
  res.on("close", () => s.destroy());
  s.pipe(res);
}

// The families' narrower rules for the base set
async function readBody(req, max = 1 << 20) {
  const parts = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > max) throw new Error("too big"); parts.push(c); }
  return Buffer.concat(parts);
}
// navigate: home or back, or its own pages in Settings: Settings > Location (with app: its own id, that app's row open)
// and Settings > Notifications > its own page (app "phone-<id>"), the places an app sends the owner to change its
// permissions (Weather's "Use my current location", 2026-11-25; it only shows the page, the owner decides there).
// Hand-offs from one built-in app to another that carry nothing but a number (cellular, 2026-11-26): the Phone app's
// Message button opens Messages on that person's conversation (Phone never reads or sends a text itself). And the
// Settings pages an app may open besides its own Location and Notifications: Phone and Messages open Settings >
// Cellular to unlock a SIM.
const HANDOFF = { phone: { messages: /^to=(%2B)?\d{3,20}$/ } };
const SETTINGS_OF = { phone: ["mobile"], messages: ["mobile"] };
function baseRule(fam, method, p, body, id = "") {
  if (fam === "appearance" && method !== "GET") return "an app reads the appearance, it does not change it";
  if (fam === "navigate") {
    let b = {};
    try { b = JSON.parse(body.toString("utf8") || "{}"); } catch { /* bad JSON */ }
    const own = b.app === undefined || b.app === id || b.app === "phone-" + id;
    const settingsOk = b.view === "settings" && (["location", "notifications"].includes(b.section) && own || (SETTINGS_OF[id] || []).includes(b.section) && b.app === undefined);
    const hand = HANDOFF[id] && HANDOFF[id][b.app];
    const handOk = b.view === "app" && !!hand && typeof b.link === "string" && hand.test(b.link) && Object.keys(b).every((k) => ["view", "app", "link"].includes(k));
    if (!["home", "back"].includes(b.view) && !settingsOk && !handOk) return "an app may go home or back, or open its own Location or Notifications settings";
  }
  if (fam === "open") {
    let b = {};
    try { b = JSON.parse(body.toString("utf8") || "{}"); } catch { /* bad JSON */ }
    if (typeof b.url !== "string" || !/^https?:\/\//i.test(b.url)) return "an app opens http and https links only";
  }
  return null;
}

// /api/events for an app: the server's stream, only the events this app may see
export function filterEvent(ev, id, fams) {
  if (!ev || typeof ev.type !== "string") return false;
  if (ev.type === "reload") return typeof ev.path === "string" && (ev.path.startsWith(`apps/${id}/`) || ev.path === `apps/${id}` || ev.path.startsWith("theme/"));
  if (ev.type === "appearance") return true;
  for (const f of fams) if ((EVENTS_OF[f] || []).includes(ev.type)) return true;
  return false;
}

function forward(req, res, id, fams, body) {
  const headers = { "X-Phone-Token": apiToken(), "X-Phone-App": id, "X-Phone-App-Key": APP_KEY, Accept: req.headers.accept || "*/*" };
  if (req.headers["content-type"]) headers["Content-Type"] = req.headers["content-type"];
  if (req.headers.range) headers.Range = req.headers.range;
  if (body) headers["Content-Length"] = body.length;
  const events = req.url.split("?")[0] === "/api/events";
  const up = http.request({ host: "127.0.0.1", port: SHELL_PORT, method: req.method, path: req.url, headers }, (r) => {
    const h = { ...SEC_HEADERS };
    // content-encoding: the body is relayed as sent, so a gzipped answer (Maps vector tiles, #319) must keep its label
    for (const k of ["content-type", "content-length", "content-encoding", "content-range", "accept-ranges", "cache-control", "content-disposition", "etag"]) if (r.headers[k]) h[k] = r.headers[k];
    if (events) delete h["content-length"];
    res.writeHead(r.statusCode || 502, h);
    if (!events) { r.pipe(res); return; }
    // SSE: whole "data: ...\n\n" blocks; comments (pings) pass
    let buf = "";
    r.setEncoding("utf8");
    r.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i + 2);
        buf = buf.slice(i + 2);
        if (block.startsWith(":")) { res.write(block); continue; }
        const m = /^data: (.*)$/m.exec(block);
        let ev = null;
        try { ev = m ? JSON.parse(m[1]) : null; } catch { ev = null; }
        if (filterEvent(ev, id, fams)) res.write(block);
      }
    });
    r.on("end", () => res.end());
  });
  up.on("error", () => { if (!res.headersSent) send(res, 502, { ok: false, error: "the phone server did not answer" }); else res.destroy(); });
  res.on("close", () => up.destroy());
  up.end(body || undefined);
}

export async function handle(req, res, opts = {}) {
  const isShell = opts.fromShell || fromShell;
  const id = appOfHost(req.headers.host);
  if (!id) return send(res, 421, { ok: false, error: "unknown app host" });
  if (!isShell(req)) return send(res, 403, { ok: false, error: "app pages are for the phone's own screen" });
  const m = pageApp(id);
  let p;
  try { p = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch { return send(res, 400, { ok: false, error: "bad URL" }); }
  // The shell opening the app in its frame is a cross-site navigation (127.0.0.1 to <id>.localhost), so it is let in
  // as one: a GET of a page into an iframe, no Origin, never /api. frame-ancestors (SEC_HEADERS) keeps any parent
  // but the shell from framing it, and pages have no side effects. Everything else must be same-origin.
  const frameNav = req.method === "GET" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "iframe"
    && req.headers.origin === undefined && !p.startsWith("/api/");
  if (!frameNav && !sameOrigin(req, originOf(id))) return send(res, 403, { ok: false, error: "cross-origin request refused" });
  // mods for apps (#267): only this app's sheet, and only its own ready check, rebuilt here
  if (p === "/api/mods/health" && req.method === "POST") {
    let b = {};
    try { b = JSON.parse((await readBody(req, 8 << 10)).toString("utf8") || "{}"); } catch { return send(res, 400, { ok: false, error: "bad JSON" }); }
    const out = typeof b.mod === "string" && b.error != null
      ? { page: "app:" + id, mod: b.mod.slice(0, 48), error: String(b.error).slice(0, 300) }
      : { page: "app:" + id, v: typeof b.v === "string" ? b.v.slice(0, 40) : null, ok: b.ok !== false,
        problems: Array.isArray(b.problems) ? b.problems.slice(0, 5).map((x) => String(x).slice(0, 60)) : [] };
    return forward(req, res, id, new Set(), Buffer.from(JSON.stringify(out)));
  }
  if (p === "/api/mods/bridge") {
    if (req.method !== "POST") return send(res, 405, { ok: false, error: "use POST" });
    let b = {};
    try { b = JSON.parse((await readBody(req, 80 << 10)).toString("utf8") || "{}"); } catch { return send(res, 400, { ok: false, error: "bad JSON" }); }
    if (!b || typeof b !== "object" || Array.isArray(b)) return send(res, 400, { ok: false, error: "bad JSON" });
    return forward(req, res, id, new Set(), Buffer.from(JSON.stringify({ ...b, page: "app:" + id })));
  }
  if ((p === "/mods.js" || p === "/mods-frame.html") && (req.method === "GET" || req.method === "HEAD")) return serveRuntime(res, id, p.slice(1));
  if (p.startsWith("/mods/")) {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { ok: false, error: "method not allowed" });
    if (p !== `/mods/app/${id}.css` && p !== `/mods/app/${id}.js`) return send(res, 404, { ok: false, error: "not found" });
    return forward(req, res, id, new Set(), null);
  }
  if (p.startsWith("/api/")) {
    const fam = p.split("/")[2] || "";
    const fams = families(m);
    if (!fams.has(fam)) return send(res, 403, { ok: false, code: "app-api", error: `${id} does not use /api/${fam}` });
    if (READ_ONLY.has(fam) && req.method !== "GET" && req.method !== "HEAD") return send(res, 403, { ok: false, code: "app-api", error: `an app reads /api/${fam}, it does not change it` });
    let body = null;
    if (req.method !== "GET" && req.method !== "HEAD") {
      try { body = await readBody(req, fam === "photos" || fam === "shots" || fam === "notes" ? 80 << 20 : 1 << 20); }
      catch { return send(res, 413, { ok: false, error: "request body too large" }); }
    }
    if (BASE.has(fam)) { const no = baseRule(fam, req.method, p, body || Buffer.alloc(0), id); if (no) return send(res, 403, { ok: false, code: "app-api", error: no }); }
    // #309: an owner-made app (not a built-in) asks the owner once before it uses private data (app-access.mjs)
    const own = access.on() && !!resolveAppDir(id, APPS_DIR)?.userOwned;
    if (own && access.isSensitive(fam)) {
      const ok = await access.check(id, fam, { name: typeof m.name === "string" ? m.name : id, declared: [...fams] });
      if (!ok.allowed) return send(res, 403, { ok: false, code: "app-permission", error: ok.how === "deny" ? `you have not allowed ${id} to use this` : `${id} is waiting for your OK` });
    }
    // its events: only the families the owner has allowed so far (read on every event, so a change counts at once)
    const live = own ? { *[Symbol.iterator]() { for (const f of fams) if (access.allowedNow(id, f)) yield f; } } : fams;
    return forward(req, res, id, live, body);
  }
  if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, { ok: false, error: "method not allowed" });
  const appDir = resolveAppDir(id, APPS_DIR)?.dir || path.join(APPS_DIR, id);
  if (p === "/" || p === "") return serveFile(res, appDir, "index.html", opts.patched);
  if (p.startsWith(`/apps/${id}/`)) return serveFile(res, appDir, p.slice(`/apps/${id}/`.length), opts.patched);
  if (p.startsWith("/theme/")) return serveFile(res, THEME_DIR, p.slice("/theme/".length), opts.patched);
  return send(res, 404, { ok: false, error: "not found" });
}

let server = null;
// opts.fd: the port from systemd (phone-server.socket's second ListenStream), held across restarts. Off, that socket
// still gets an answer (404) so a stray request does not wait in the backlog.
export function start(opts = {}) {
  if (server) return null;
  const fd = Number.isInteger(opts.fd) ? opts.fd : null;
  if (!enabled() && fd === null) return null;
  server = http.createServer(enabled()
    ? (req, res) => { handle(req, res, opts).catch(() => { if (!res.headersSent) send(res, 500, { ok: false }); }); }
    : (req, res) => send(res, 404, { ok: false, error: "app origins are off" }));
  server.on("error", (e) => console.error(`app origins: ${e.message}`));
  const said = () => console.log(enabled() ? `app origins: in-page apps on http://<id>.localhost:${APP_PORT}${fd !== null ? " (socket from systemd)" : ""}` : "app origins: off (port held, answering 404)");
  if (fd !== null) server.listen({ fd }, said);
  else server.listen(APP_PORT, "127.0.0.1", said);
  return server;
}
