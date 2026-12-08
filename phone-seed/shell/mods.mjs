// Mods: the owner's own tweaks to the phone's screens, kept apart from the stock OS (docs/MODS.md, docs/MODS-V2.md).
//
// A mod lives in ~/.local/share/phone/mods/<id>/ (never inside ~/phone, which is the OS we ship). v2 (#264): a mod is
// a bundle of parts, each of a kind from KINDS below; only css is built so far. manifest.json (format 2):
//   {format:2, id, name, description, parts:[{kind:"css", targets:[pages]}], enabled, created, updated, osVersion,
//    createdBy?:{turn, prompt, agent}, updatedBy?, approved?:{hash, at, method}, options?, suspended?:{at, reason, by},
//    history?, kind:"css", targets}
// (kind and targets at the top are copies for a v1 reader, so an OS rolled back still sees its css mods). A v1
// manifest {kind:"css", targets} is read as one css part and written as format 2 on its next save. Files: mod.css,
// and assets/ (pictures, fonts, sounds; 5 MB a mod) served token free at /mods/<id>/assets/<file>.
// Each shell page that loads theme.css also loads /mods/<page>.css (one combined sheet of the enabled mods for that
// page, served by this module) and swaps it live on the `mods` event, no reload.
// "Use stock look" (state.json stock:true) turns every mod off without deleting any. Safe mode: after a mod is
// enabled or changed the server watches for a few minutes; a page whose ready check fails (shell/ui/mods.js), a home
// web process that ends, or a phone-shell restart turns the changed mods off and says so in a notification. Only the
// mods it can name go off; the stock look comes on only when the fault can't be pinned on any mod. A STOCK file in the
// mods folder (or PHONE_MODS=off) starts the server in stock.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { STATE_DIR, PHONE_DIR, ROOT, HOME, HEADER_FILE, USER_APPS_DIR, resolveAppDir, readJSON, writeFileAtomic, broadcast, run } from "./util.mjs";
import { statusSheet, themeVars, STATUS_PARTS } from "./modsstatus.mjs";
import * as MP from "./modpatch.mjs";
import * as SV from "./modservice.mjs";
import * as MO from "./modsoptions.mjs";
import * as MB from "./modsbackup.mjs";

export const DIR = process.env.PHONE_MODS_DIR || path.join(STATE_DIR, "mods");
const STATE_FILE = path.join(DIR, "state.json");
const STOCK_FILE = path.join(DIR, "STOCK");
export const PAGES = ["home", "overlay", "lock"];           // shell/ui/index.html, overlay.html, lock.html
const PAGE_NAMES = { home: "Home screen, status bar, dock, search and Settings", overlay: "Notification shade, control center and banners", lock: "Lock screen and always-on display" };
// docs/MODS-V2.md "Limits". total: the css of every mod together (the pages parse it all); folder: everything on disk.
export const LIMITS = { css: 256 * 1024, script: 128 * 1024, total: 1024 * 1024, mods: 200, name: 60, description: 300, prompt: 500,
  assets: 5 * 1024 * 1024, asset: 2 * 1024 * 1024, assetFiles: 64, folder: 64 * 1024 * 1024 };
const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const WATCH_MS = 3 * 60 * 1000;      // safe-mode watch after a change
const POLL_MS = Number(process.env.PHONE_MODS_WATCH_POLL_MS) || 10 * 1000;

// ---- validation ------------------------------------------------------------------------------------------

// The CSS without comments and strings (for the checks below); throws on an unclosed one.
function skeleton(css) {
  let out = "", i = 0;
  while (i < css.length) {
    const c = css[i];
    if (c === "/" && css[i + 1] === "*") {
      const j = css.indexOf("*/", i + 2);
      if (j < 0) throw new Error("a comment is never closed (/* without */)");
      out += " "; i = j + 2; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c) { if (css[j] === "\\") j++; if (css[j] === "\n") throw new Error("a string runs past the end of its line"); j++; }
      if (j >= css.length) throw new Error("a string is never closed");
      out += '""'; i = j + 1; continue;
    }
    out += c; i++;
  }
  return out;
}

// url(...) targets in the raw CSS (quoted or not).
const urlsOf = (css) => [...css.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)].map((m) => m[2].trim());

// Returns an error string, or null when the CSS is fine to serve. id: the mod's own id, so its url() may reach its own
// assets (/mods/<id>/assets/...) and no other mod's.
export function checkCss(css, id) {
  if (typeof css !== "string") return "css must be text";
  if (Buffer.byteLength(css) > LIMITS.css) return `css is over ${LIMITS.css / 1024} KB`;
  if (/<\/?\s*(style|script)|<!--|-->/i.test(css)) return "css must not contain </style>, <script> or HTML comments";
  if (/[\u0000-\u0008\u000b\u000e-\u001f]/.test(css)) return "css has control characters";
  let sk;
  try { sk = skeleton(css); } catch (e) { return "css is malformed: " + e.message; }
  let depth = 0;
  for (const c of sk) {
    if (c === "{") depth++;
    else if (c === "}" && --depth < 0) return "css has a } without its {";
  }
  if (depth) return "css has a { that is never closed";
  if (/@import\b/i.test(sk)) return "@import is not allowed (put the rules in the mod itself)";
  if (/@namespace\b/i.test(sk)) return "@namespace is not allowed";
  if (/expression\s*\(|javascript:|behavior\s*:|-moz-binding/i.test(css)) return "css has a script construct";
  for (const u of urlsOf(css)) {
    // Same server only: /theme/..., /api/wallpaper..., relative paths, or a small inline picture. No other hosts.
    if (/^data:/i.test(u)) { if (!/^data:image\/(png|jpeg|webp|gif|svg\+xml)[;,]/i.test(u)) return "url(data:...) must be an image"; continue; }
    if (/^[a-z][a-z0-9+.-]*:/i.test(u) || u.startsWith("//") || u.startsWith("\\")) return `url(${u.slice(0, 40)}) points off the phone; use files on the phone (/theme/...) or a data: image`;
    const own = /^\/mods\/([^/]*)\/assets\//.exec(u);
    if (own && id && own[1] !== id) return `url(${u.slice(0, 40)}) is another mod's file; put it in this mod's own assets (/mods/${id}/assets/...)`;
  }
  if (/image-set\(|src\(/i.test(sk) && /https?:|\/\//i.test(css.replace(/url\([^)]*\)/gi, ""))) return "remote images are not allowed";
  return null;
}

const clean = (s, max) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

// Targets: the shell pages (home, overlay, lock; "all" is the three), "status" (the native GTK bar over apps, css
// translated, #268), "apps" (every app built on theme/app-kit.js) and "app:<id>" (one web app in apps/<id>, #267).
// Sorted: pages, status, apps, then app:<id> by id.
const APP_TARGET = /^app:([a-z0-9][a-z0-9._-]{0,40})$/;
export const APPS_DIR = process.env.PHONE_MODS_APPS_DIR || path.join(PHONE_DIR, "apps");
const appDirOf = (id) => resolveAppDir(id, APPS_DIR)?.dir || path.join(APPS_DIR, id);
const isWebApp = (id) => fs.existsSync(path.join(appDirOf(id), "index.html"));
const isAppTarget = (t) => t === "apps" || t === "status" || APP_TARGET.test(t);
const sortTargets = (set) => [...PAGES.filter((p) => set.has(p)), ...["status", "apps"].filter((x) => set.has(x)), ...[...set].filter((x) => APP_TARGET.test(x)).sort()];
// the targets a page name stands for: "app:<id>" is reached by "apps" too
const reaches = (targets, page) => targets.includes(page) || (APP_TARGET.test(page) && targets.includes("apps"));
export function checkTargets(t) {
  if (t == null) return { ok: true, value: ["home"] };
  const list = Array.isArray(t) ? t : [t];
  if (!list.length) return { ok: false, error: "targets is empty" };
  const out = new Set();
  for (const x of list) {
    if (x === "all") PAGES.forEach((p) => out.add(p));
    else if (PAGES.includes(x) || x === "apps" || x === "status") out.add(x);
    else if (APP_TARGET.test(x)) {
      if (!isWebApp(x.slice(4))) return { ok: false, error: `no web app ${JSON.stringify(x.slice(4))} on this phone (apps/<id>/index.html)` };
      out.add(x);
    }
    else return { ok: false, error: `unknown target ${JSON.stringify(String(x).slice(0, 30))}: use ${PAGES.join(", ")}, all, status, apps or app:<id>` };
  }
  return { ok: true, value: sortTargets(out) };
}

// ---- part kinds ----------------------------------------------------------------------------------------
//
// Each kind says how its part is read from a manifest, which file holds its code, and how that code is checked. Only
// css is built (step 1 of docs/MODS-V2.md "Plan"); a mod with a part of another kind is still listed, switched off, as
// made for a newer OS. The fields code parts carry (access, apiVersion, permissions) are read here already, so a
// manifest keeps them across a save.
const ACCESS = ["sandbox", "page"];
function codeFields(p) {
  const out = {};
  out.access = ACCESS.includes(p.access) ? p.access : "sandbox";
  out.apiVersion = Number.isInteger(p.apiVersion) && p.apiVersion > 0 ? p.apiVersion : 1;
  out.permissions = Array.isArray(p.permissions) ? [...new Set(p.permissions.filter((x) => typeof x === "string" && /^[a-z]+:[a-z0-9.-]{1,40}$/.test(x)))].slice(0, 32) : [];
  return out;
}
export const KINDS = {
  css: { built: true, file: "mod.css", limit: () => LIMITS.css, check: (code, id) => checkCss(code, id), pages: true },
  script: { built: true, file: "mod.js", limit: () => LIMITS.script, check: (code) => checkScriptText(code), pages: true, fields: codeFields },
  patch: { built: true, file: "patch/patch.diff" },
  service: { built: true, file: "service", fields: (p) => serviceFields(p) },
};

// A script part's text, the quick checks (node --check runs in save: checkScriptSyntax). "" when fine.
function checkScriptText(code) {
  if (typeof code !== "string" || !code.trim()) return "script is empty";
  if (Buffer.byteLength(code) > LIMITS.script) return `script is over ${LIMITS.script / 1024} KB`;
  if (code.includes("\0")) return "script has a NUL byte";
  return "";
}
// An ES module that parses (node --check on a copy named .mjs, so import and export are allowed). "" when it does.
async function checkScriptSyntax(code) {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "modjs-"));
  const f = path.join(tmp, "mod.mjs");
  try {
    fs.writeFileSync(f, code, { mode: 0o600 });
    const r = await run(process.execPath, ["--check", f], { timeout: 8000 });
    if (r.ok) return "";
    const msg = String(r.err || r.out || "").split("\n").map((l) => l.trim()).find((l) => /Error/.test(l)) || "it does not parse";
    const at = /mod\.mjs:(\d+)/.exec(String(r.err || r.out || ""));
    return `script does not parse${at ? " (line " + at[1] + ")" : ""}: ${msg.slice(0, 160)}`;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

// One manifest part, cleaned: {kind, targets?, ...fields}, or {error}.
function readPart(p) {
  if (!p || typeof p !== "object") return { error: "a part is not an object" };
  const k = KINDS[p.kind];
  if (!k) return { error: `unknown part kind ${JSON.stringify(String(p.kind).slice(0, 20))}` };
  const out = { kind: p.kind };
  if (k.pages) { const t = checkTargets(p.targets); if (!t.ok) return { error: t.error }; out.targets = t.value; }
  if (k.fields) Object.assign(out, k.fields(p));
  return out;
}

// The parts of a manifest of either format: v1 {kind:"css", targets} is one css part.
function partsOfManifest(m) {
  if (m.format === 2) {
    if (!Array.isArray(m.parts) || !m.parts.length) return { error: "no parts" };
    const out = [];
    for (const p of m.parts.slice(0, 8)) { const r = readPart(p); if (r.error) return r; out.push(r); }
    return { parts: out };
  }
  if (m.kind !== "css") return { error: "not a css mod" };
  const r = readPart({ kind: "css", targets: m.targets });
  return r.error ? r : { parts: [r] };
}

const cssPart = (m) => m.bundle.find((p) => p.kind === "css");
const scriptPart = (m) => m.bundle.find((p) => p.kind === "script");
const targetsOf = (m) => sortTargets(new Set(m.bundle.flatMap((p) => p.targets || [])));
const patchPart = (m) => m.bundle.find((p) => p.kind === "patch");
// A patch part runs when every file it changes is a page file (level A, #272), one of the server's own modules
// (level B, #274: shell/mods-loader.mjs loads them at the server's next start), or a native file of a program that
// bin/phone-launch starts (level C, #275, shell/modpatch.mjs LAUNCHED); a patch with any other native file is listed
// and never applied yet.
const patchRuns = (m) => { const r = MP.readPart(path.join(DIR, m.id)); return !!r && Object.keys(r.files).every((f) => { const l = MP.checkPath(f).level; return l === "A" || l === "B" || (l === "C" && !!MP.launchedBy(f)); }); };
const unbuilt = (m) => [...new Set(m.bundle.filter((p) => !KINDS[p.kind].built || (p.kind === "patch" && !patchRuns(m))).map((p) => p.kind))];

// ---- storage -------------------------------------------------------------------------------------------

// id -> {id, name, description, enabled, created, updated, osVersion, createdBy?, updatedBy?, approved?, options?,
// suspended?, history?, bundle:[parts], css}. `bundle` is the manifest's `parts`: the API keeps `parts` for the
// data-part hooks a mod's css selects (the Mods app reads those), so the kinds go out as `bundle` and `kinds`.
const mods = new Map();
let state = { stock: false, suspended: null };
let forced = false;           // STOCK file or PHONE_MODS=off at start
let version = Date.now().toString(36);
const sheets = new Map();     // page -> combined css

function ensureDir() { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); }

// Fields kept from the manifest as they are (later steps fill them; a save must not drop them).
const KEEP = ["approved", "options", "optionDefs", "history", "suspended", "createdBy", "updatedBy", "osVersion", "hooksGone", "fitted"];
// A mod's update history for the Mods app (#281): {at, what: "kept"|"fitted"|"absorbed"|"off", update?, reason?, by?},
// the last 12. `update` is the kind of update whose check wrote it (packages, shell, undo, turn).
const HISTORY_MAX = 12;
let updating = "";            // the kind of update whose check is running
function addHistory(m, e) {
  m.history = [...(Array.isArray(m.history) ? m.history : []), { at: new Date().toISOString(), ...(updating ? { update: updating } : {}), ...e }].slice(-HISTORY_MAX);
}

export function load() {
  mods.clear();
  hashes.clear();
  state = { stock: false, suspended: null, ...readJSON(STATE_FILE, {}) };
  forced = process.env.PHONE_MODS === "off" || fs.existsSync(STOCK_FILE);
  let names = [];
  try { names = fs.readdirSync(DIR); } catch { /* none yet */ }
  for (const id of names) {
    if (!ID_RE.test(id)) continue;
    const m = readJSON(path.join(DIR, id, "manifest.json"), null);
    if (!m || m.id !== id) continue;
    const r = partsOfManifest(m);
    if (r.error) { console.error(`mods: ${id} skipped: ${r.error}`); continue; }
    let css = "";
    if (r.parts.some((p) => p.kind === "css")) {
      try { css = fs.readFileSync(path.join(DIR, id, "mod.css"), "utf8"); } catch { console.error(`mods: ${id} skipped: no mod.css`); continue; }
      const bad = checkCss(css, id);
      if (bad) { console.error(`mods: ${id} skipped: ${bad}`); continue; }
    }
    let script;
    if (r.parts.some((p) => p.kind === "script")) {
      try { script = fs.readFileSync(path.join(DIR, id, "mod.js"), "utf8"); } catch { console.error(`mods: ${id} skipped: no mod.js`); continue; }
      const bad = checkScriptText(script);
      if (bad) { console.error(`mods: ${id} skipped: ${bad}`); continue; }
    }
    const mod = { id, name: clean(m.name, LIMITS.name) || id, description: clean(m.description, LIMITS.description), enabled: m.enabled === true,
      created: m.created, updated: m.updated, bundle: r.parts, css, ...(script != null ? { script } : {}) };
    for (const k of KEEP) if (m[k] != null) mod[k] = m[k];
    if (unbuilt(mod).length) mod.enabled = false;     // made for a newer OS: listed, never applied
    if (mod.enabled && needsOk(mod)) mod.enabled = false;   // code without the owner's OK for it (#269)
    mods.set(id, mod);
  }
  rebuild(false);
  startPending();
  serverGuard();
  launchGuard();
}

function manifestOf(m) {
  const { css, script, bundle, ...rest } = m;
  const man = { format: 2, ...rest, parts: bundle };
  // copies for a v1 reader (an OS rolled back to before #264), only while the mod is css alone
  if (bundle.length === 1 && bundle[0].kind === "css") { man.kind = "css"; man.targets = bundle[0].targets; }
  return man;
}

function saveMod(m) {
  ensureDir();
  const dir = path.join(DIR, m.id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (cssPart(m)) writeFileAtomic(path.join(dir, "mod.css"), m.css);
  else fs.rmSync(path.join(dir, "mod.css"), { force: true });
  if (scriptPart(m)) writeFileAtomic(path.join(dir, "mod.js"), m.script);
  else fs.rmSync(path.join(dir, "mod.js"), { force: true });
  writeFileAtomic(path.join(dir, "manifest.json"), JSON.stringify(manifestOf(m), null, 1) + "\n");
}
function saveState() { ensureDir(); writeFileAtomic(STATE_FILE, JSON.stringify(state, null, 1) + "\n"); }

export const isStock = () => forced || state.stock === true;
const ordered = () => [...mods.values()].sort((a, b) => String(a.created).localeCompare(String(b.created)) || a.id.localeCompare(b.id));

// The combined sheet per page: enabled mods with a css part for it, oldest first, each in a marked block. A mod with
// options (#284) starts its block with its values as variables (:root { --mod-<id>-<k>: v }), and a script mod with
// options and no css gets a block of the variables alone, so its part styles can use var(--mod-<id>-<k>) too.
const sheetHas = (m, page) => (cssPart(m) && reaches(cssPart(m).targets, page)) || (!!m.optionDefs?.length && !!scriptPart(m) && reaches(scriptPart(m).targets, page));
const block = (m) => `/* mod: ${m.id} */\n${MO.rootBlock(m.id, m.optionDefs, m.options)}${cssPart(m) ? m.css.trim() + "\n" : ""}/* end mod: ${m.id} */`;
export const optionsOf = (m) => (m.optionDefs?.length ? MO.effectiveOptions(m.optionDefs, m.options) : {});
function rebuild(announce = true) {
  version = Date.now().toString(36) + crypto.randomBytes(2).toString("hex");
  sheets.clear();
  for (const p of PAGES) {
    if (isStock()) { sheets.set(p, "/* stock look: mods are off */\n"); continue; }
    const parts = ordered().filter((m) => m.enabled && sheetHas(m, p)).map(block);
    sheets.set(p, parts.length ? parts.join("\n\n") + "\n" : "/* no mods */\n");
  }
  writeStatus();
  if (announce) broadcast({ type: "mods", v: version, stock: isStock() });
  wantPatches();
  syncServices();
}

export const sheet = (page) => sheets.get(page) ?? "";

// ---- the native status bar over apps (#268, shell/modsstatus.mjs) ----
// One GTK sheet in $XDG_RUNTIME_DIR/phone-mods-status.css, from the enabled css mods with the target "status";
// phone-shell.py loads it at user priority and reloads it when it changes, and reports a GTK parse error or a bar
// taller than its zone to /api/mods/health {page: "status", v} (v from the sheet's first line). Written again when
// the theme changes (its variables).
export const STATUS_FILE = process.env.PHONE_MODS_STATUS_FILE || (process.env.XDG_RUNTIME_DIR ? path.join(process.env.XDG_RUNTIME_DIR, "phone-mods-status.css") : null);
const THEME_CSS = process.env.PHONE_MODS_THEME_CSS || path.join(PHONE_DIR, "theme", "theme.css");
let statusInfo = {};          // id -> {dropped, parts}: what of a mod the bar can't draw
let statusBody = null, statusV = "";
export function statusCss() {
  const on = isStock() ? [] : ordered().filter((m) => m.enabled && cssPart(m)?.targets.includes("status"));
  let theme = "";
  try { theme = fs.readFileSync(THEME_CSS, "utf8"); } catch { /* no theme: the fallbacks in var() */ }
  const r = statusSheet(on.map((m) => ({ id: m.id, css: m.css, options: MO.cssOptions(m.optionDefs, m.options) })), { vars: themeVars(theme), version });
  statusInfo = r.byMod;
  return r.css;
}
function writeStatus() {
  const css = statusCss();
  // the version line changes on every rebuild: the file (and the bar) changes only when a rule did
  const body = css.replace(/^\/\* v: [^*]*\*\/\n/, "");
  if (body === statusBody) return;
  statusBody = body;
  statusV = version;
  if (!STATUS_FILE) return;
  try { writeFileAtomic(STATUS_FILE, css); } catch (e) { console.log("mods: status sheet:", e.message); }
  watchTheme();
}
let themeWatched = false;
function watchTheme() {
  if (themeWatched) return;
  themeWatched = true;
  fs.watchFile(THEME_CSS, { interval: 3000, persistent: false }, () => writeStatus());
}
export const statusVersion = () => statusV;
export const statusNote = (m) => (cssPart(m)?.targets.includes("status") && statusInfo[m.id]?.dropped.length
  ? { text: "Part of this mod does not show on the status bar over apps", left: statusInfo[m.id].dropped.slice(0, 8) } : null);

// GET /mods/<page>.css and /mods/<id>/assets/<file> (token free like /theme/: cosmetic, no data). Returns true when it
// answered.
export function serveCss(req, res, p) {
  if (/^\/mods\/[a-z0-9-]+\/assets\//.test(p)) return serveAsset(req, res, p);
  if (/^\/mods\/[a-z]+\.js$/.test(p) || /^\/mods\/app\/[a-z0-9][a-z0-9._-]{0,40}\.js$/.test(p)) return serveScripts(req, res, p);
  const am = /^\/mods\/app\/([a-z0-9][a-z0-9._-]{0,40})\.css$/.exec(p);
  if (am) return serveAppSheet(req, res, am[1]);
  const m = /^\/mods\/([a-z]+)\.css$/.exec(p);
  if (!m || !PAGES.includes(m[1])) return false;
  const etag = `"${version}"`;
  const head = { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-cache", ETag: etag };
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, head); res.end(); return true; }
  const body = Buffer.from(sheet(m[1]));
  res.writeHead(200, { ...head, "Content-Length": body.length });
  res.end(body);
  return true;
}

// GET /mods/app/<id>.css (#267): the enabled css mods for app <id> (targets "apps" or "app:<id>"), oldest first, one
// sheet. theme/app-kit.js loads it last in the app's <head>; shell/appport.mjs serves the same sheet on an app's own
// origin (only that app's).
export function appSheet(id) {
  if (isStock()) return "/* stock look: mods are off */\n";
  const page = "app:" + id;
  const parts = ordered().filter((m) => m.enabled && sheetHas(m, page)).map(block);
  return parts.length ? parts.join("\n\n") + "\n" : "/* no mods */\n";
}
export const modsVersion = () => version;
export function serveAppSheet(req, res, id, extraHeaders = {}) {
  const etag = `"${version}"`;
  const head = { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-cache", ETag: etag, ...extraHeaders };
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, head); res.end(); return true; }
  const body = Buffer.from(appSheet(id));
  res.writeHead(200, { ...head, "Content-Length": body.length });
  res.end(body);
  return true;
}

// GET /mods/<page>.js?level=sandbox|page (#271): the enabled script mods for that page that have the owner's OK for
// their current code, as JSON {v, page, level, mods: [{id, name, access, permissions, apiVersion, code}]}, oldest
// first. The page's runtime (shell/ui/mods.js, #273) loads sandboxed ones in a closed frame and page ones in the page.
// Token free like the css and the page code itself: code, no data (options and the store are not in it). Nothing in
// the stock look, and never a page-access script for the lock page. Apps (#284): page "app:<id>", at
// /mods/app/<id>.js, has the mods that target "apps" or "app:<id>"; theme/app-kit.js starts the same runtime there.
export function scripts(page, level) {
  if ((!PAGES.includes(page) && !APP_TARGET.test(page)) || !ACCESS.includes(level)) return null;
  const out = isStock() || (level === "page" && page === "lock") ? [] : ordered().filter((m) => {
    const sp = m.enabled && scriptPart(m);
    return sp && sp.access === level && reaches(sp.targets, page) && !needsOk(m) && !unbuilt(m).length;
  }).map((m) => { const sp = scriptPart(m); return { id: m.id, name: m.name, access: sp.access, permissions: sp.permissions, apiVersion: sp.apiVersion, code: m.script }; });
  return { v: version, page, level, mods: out };
}
function serveScripts(req, res, p) {
  const am = /^\/mods\/app\/([a-z0-9][a-z0-9._-]{0,40})\.js$/.exec(p);
  const page = am ? "app:" + am[1] : /^\/mods\/([a-z]+)\.js$/.exec(p)[1];
  let level = "sandbox";
  try { level = new URL(req.url, "http://localhost").searchParams.get("level") || "sandbox"; } catch { /* default */ }
  const r = scripts(page, level);
  if (!r) return false;
  const etag = `"${version}-${level}"`;
  const head = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-cache", ETag: etag, "X-Content-Type-Options": "nosniff" };
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, head); res.end(); return true; }
  const body = Buffer.from(JSON.stringify(r));
  res.writeHead(200, { ...head, "Content-Length": body.length });
  res.end(body);
  return true;
}

// ---- assets --------------------------------------------------------------------------------------------
//
// A mod's own pictures, fonts and sounds in <id>/assets/, one folder deep at most. Uploaded as base64 through
// POST /api/mods/<id>/assets, served at /mods/<id>/assets/<file> with a sandboxing CSP (an SVG opened on its own runs
// nothing).
const ASSET_TYPES = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".woff": "font/woff", ".ttf": "font/ttf", ".otf": "font/otf",
  ".ogg": "audio/ogg", ".oga": "audio/ogg", ".mp3": "audio/mpeg", ".wav": "audio/wav" };
const SEG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// "dir/name.ext" -> the cleaned relative path, or null.
function assetRel(rel) {
  const segs = String(rel ?? "").split("/");
  if (!segs.length || segs.length > 2 || !segs.every((s) => SEG_RE.test(s) && !s.includes(".."))) return null;
  return ASSET_TYPES[path.extname(segs.at(-1)).toLowerCase()] ? segs.join("/") : null;
}
const assetDir = (id) => path.join(DIR, id, "assets");

// [{path, bytes, type}] of one mod's assets.
export function assets(id) {
  const out = [];
  const walk = (dir, pre, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const rel = pre ? pre + "/" + e.name : e.name;
      if (e.isDirectory() && depth < 1) walk(path.join(dir, e.name), rel, depth + 1);
      else if (e.isFile() && assetRel(rel)) out.push({ path: rel, bytes: fs.statSync(path.join(dir, e.name)).size, type: ASSET_TYPES[path.extname(e.name).toLowerCase()] });
    }
  };
  walk(assetDir(id), "", 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function folderBytes() {
  let n = 0;
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (e.isFile()) { try { n += fs.statSync(f).size; } catch { /* gone */ } }
    }
  };
  walk(DIR);
  return n;
}

// An SVG that would run something if opened on its own is refused (the CSP stops it too; this says why).
const badSvg = (buf) => /<script|<foreignObject|\son[a-z]+\s*=|javascript:|<!ENTITY/i.test(buf.toString("utf8"));

// {path, data (base64)} adds or replaces a file; {path, delete:true} removes one.
export function putAsset(id, b) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, code: 404, error: "no such mod" };
  const rel = assetRel(b?.path);
  if (!rel) return { ok: false, error: `path must be a file name (or folder/name) ending in ${Object.keys(ASSET_TYPES).join(" ")}` };
  const file = path.join(assetDir(m.id), rel);
  if (b.delete === true) {
    try { fs.rmSync(file); } catch { return { ok: false, code: 404, error: "no such asset" }; }
    try { fs.rmdirSync(path.dirname(file)); } catch { /* not empty or the assets folder itself */ }
    return { ok: true, id: m.id, assets: assets(m.id) };
  }
  if (typeof b.data !== "string" || !b.data) return { ok: false, error: "data (base64) is required" };
  const buf = Buffer.from(b.data.replace(/^data:[^,]*,/, ""), "base64");
  if (!buf.length) return { ok: false, error: "data is empty or not base64" };
  if (buf.length > LIMITS.asset) return { ok: false, error: `one asset is limited to ${LIMITS.asset / 1048576} MB` };
  if (rel.endsWith(".svg") && badSvg(buf)) return { ok: false, error: "the svg has scripts or event handlers" };
  const have = assets(m.id);
  const prev = have.find((a) => a.path === rel);
  if (!prev && have.length >= LIMITS.assetFiles) return { ok: false, error: `at most ${LIMITS.assetFiles} assets per mod` };
  const mine = have.reduce((n, a) => n + a.bytes, 0) - (prev ? prev.bytes : 0) + buf.length;
  if (mine > LIMITS.assets) return { ok: false, error: `a mod's assets are limited to ${LIMITS.assets / 1048576} MB` };
  if (folderBytes() - (prev ? prev.bytes : 0) + buf.length > LIMITS.folder) return { ok: false, error: `all mods together are limited to ${LIMITS.folder / 1048576} MB` };
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, buf);
  return { ok: true, id: m.id, path: rel, url: `/mods/${m.id}/assets/${rel}`, assets: assets(m.id) };
}

function serveAsset(req, res, p) {
  const m = /^\/mods\/([a-z0-9-]+)\/assets\/(.+)$/.exec(p);
  const rel = m && mods.has(m[1]) ? assetRel(m[2]) : null;
  const file = rel && path.join(assetDir(m[1]), rel);
  let st = null;
  try { st = file && fs.lstatSync(file); } catch { /* none */ }
  if (!st || !st.isFile()) { res.writeHead(404); res.end("not found"); return true; }
  const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
  const head = { "Content-Type": ASSET_TYPES[path.extname(file).toLowerCase()], "Cache-Control": "no-cache", ETag: etag,
    "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; sandbox" };
  if (req.headers["if-none-match"] === etag) { res.writeHead(304, head); res.end(); return true; }
  let body;
  try { body = fs.readFileSync(file); } catch { res.writeHead(404); res.end("not found"); return true; }
  res.writeHead(200, { ...head, "Content-Length": body.length });
  res.end(body);
  return true;
}

// ---- the public view -----------------------------------------------------------------------------------

// parts: the data-part hooks the CSS selects, in the order they first appear (the Mods app says what a mod changes
// in plain words from these, apps/mods). Ten at most.
const partsOf = (css) => [...new Set([...String(css).matchAll(/data-part\s*[~|^$*]?=\s*["']?([a-z][a-z-]{0,40})/g)].map((x) => x[1]))].slice(0, 10);
// The v1 fields the Mods app and mod_list read (kind, targets) stay, from the bundle.
const view = (m) => {
  const { css, script, bundle, ...rest } = m;
  const nb = unbuilt(m);
  return { ...rest, kind: bundle[0].kind, targets: targetsOf(m), kinds: [...new Set(bundle.map((p) => p.kind))], bundle,
    ...(m.optionDefs?.length ? { optionValues: optionsOf(m) } : {}), ...(nb.length ? { unsupported: nb } : {}) };
};
const brief = (m) => {
  const a = assets(m.id);
  const lv = okLevel(m);
  const sn = statusNote(m);
  // parts: the hooks its css and script use; files: what a patch changes, in plain words (the Mods app's "reaches")
  const pp = patchPart(m) ? MP.readPart(path.join(DIR, m.id)) : null;
  return { ...view(m), bytes: Buffer.byteLength(m.css) + (m.script ? Buffer.byteLength(m.script) : 0), parts: [...new Set([...partsOf(m.css), ...scriptPartsOf(m.script)])].slice(0, 10),
    ...(pp ? { files: Object.keys(pp.files).map((f) => ({ path: f, name: MP.plainName(f), level: MP.checkPath(f).level })) } : {}), ...(sn ? { statusNote: sn } : {}), ...(lv ? { okLevel: lv, needsOk: needsOk(m), ...(waiting.has(m.id) ? { okWaiting: true } : {}) } : {}), ...(a.length ? { assets: { count: a.length, bytes: a.reduce((n, x) => n + x.bytes, 0) } } : {}) };
};
// The last check after an update, for the line on top of the Mods app's list.
const updateLine = (c) => ({ at: c.at, kind: c.kind, line: c.line, checked: c.checked, rebased: c.rebased || 0, absorbed: c.absorbed || 0,
  suspended: (c.suspended || []).map((x) => ({ id: x.id, name: x.name })), watch: c.watch });
export function list() {
  return { ok: true, stock: isStock(), stockSwitch: state.stock === true, forced, suspended: state.suspended || null, v: version,
    pages: PAGE_NAMES, mods: ordered().map(brief), server: serverPatches(), ...(state.lastCheck ? { update: updateLine(state.lastCheck) } : {}) };
}

// ---- the hook registry (#265) --------------------------------------------------------------------------
//
// shell/mods-hooks.json: the data-part names per page, slots, script events, reads, actions, permissions, apiVersion
// and removed hooks. GET /api/mods/hooks[?page=home|overlay|lock] serves it (whole, or what one page has).
const HOOKS_FILE = process.env.PHONE_MODS_HOOKS_FILE || new URL("./mods-hooks.json", import.meta.url);   // the env: tests
let hooksCache = null;
export function hooks(page) {
  if (!hooksCache) { try { hooksCache = JSON.parse(fs.readFileSync(HOOKS_FILE, "utf8")); } catch (e) { return { ok: false, error: "the hook registry could not be read: " + e.message }; } }
  const { about, ...R } = hooksCache;
  if (page == null || page === "") return { ok: true, ...R };
  // one app (#267): the app kit's parts ("apps") and the parts its manifest lists ("parts": {name: about})
  if (APP_TARGET.test(page)) {
    const id = page.slice(4);
    if (!isWebApp(id)) return { ok: false, error: `no web app ${JSON.stringify(id)} on this phone` };
    const kit = Object.fromEntries(Object.entries(R.parts).filter(([, v]) => v.pages.includes("apps")));
    return { ok: true, ...R, page, pages: { [page]: { name: `The ${id} app`, sources: [`apps/${id}/`] } }, parts: { ...kit, ...appParts(id) }, slots: {}, removed: [] };
  }
  if (!R.pages[page]) return { ok: false, error: `unknown page ${JSON.stringify(String(page).slice(0, 20))}: use ${Object.keys(R.pages).join(", ")}` };
  const on = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v.pages.includes(page)));
  return { ok: true, ...R, page, pages: { [page]: R.pages[page] }, parts: on(R.parts), slots: on(R.slots), removed: R.removed.filter((r) => !r.pages || r.pages.includes(page)) };
}

// An app's own parts from its manifest: {"parts": {"note-card": "A note in the list"}}, names like the registry's.
export function appParts(id) {
  let man = null;
  try { man = JSON.parse(fs.readFileSync(path.join(appDirOf(id), "manifest.json"), "utf8")); } catch { return {}; }
  const out = {};
  const ps = man && man.parts && typeof man.parts === "object" && !Array.isArray(man.parts) ? man.parts : {};
  for (const [k, v] of Object.entries(ps).slice(0, 40)) {
    if (!/^[a-z][a-z0-9-]{0,40}$/.test(k) || typeof v !== "string") continue;
    out[k] = { name: k.replace(/-/g, " "), pages: ["app:" + id], about: clean(v, 120) };
  }
  return out;
}

// ---- turns and the OS version (set by server.mjs) ----------------------------------------------------

let turnSource = () => null;
export function setTurnSource(fn) { if (typeof fn === "function") turnSource = fn; }
let osVer = null, osVerAt = 0;
async function osVersion() {
  if (osVer && Date.now() - osVerAt < 60000) return osVer;
  const r = await run("git", ["-C", PHONE_DIR, "-c", "safe.directory=" + PHONE_DIR, "log", "-1", "--format=%h %cs"], { timeout: 3000 });
  osVer = r.ok && r.out.trim() ? "shell " + r.out.trim() : "unknown";
  osVerAt = Date.now();
  return osVer;
}

// /api/mods/<these> are routes, so no mod may take the name
const RESERVED = new Set(["stock", "health", "export", "import", "backup", "suspend", "hooks", "bridge", "service", "service-event", "after-update", "update-check", "patch"]);
function newId(name) {
  const base = clean(name, 40).toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36) || "mod";
  let id = base.replace(/^[^a-z0-9]+/, "") || "mod";
  if (!mods.has(id) && !RESERVED.has(id) && ID_RE.test(id)) return id;
  for (let i = 0; i < 20; i++) { id = `${base.slice(0, 40)}-${crypto.randomBytes(2).toString("hex")}`; if (!mods.has(id)) return id; }
  return "mod-" + crypto.randomBytes(4).toString("hex");
}

const totalBytes = (skip) => [...mods.values()].reduce((n, m) => n + (m.id === skip ? 0 : Buffer.byteLength(m.css)), 0);

// The script part's fields from a save (b) over the old part: access, permissions and apiVersion checked against the
// hook registry (shell/mods-hooks.json). {fields} or {error}.
function scriptFields(b, oldPart, targets) {
  const reg = hooks();
  const access = b.access ?? oldPart?.access ?? "sandbox";
  if (!ACCESS.includes(access)) return { error: `access is ${ACCESS.join(" or ")}` };
  const apiVersion = b.apiVersion ?? oldPart?.apiVersion ?? reg.apiVersion;
  if (!Number.isInteger(apiVersion) || apiVersion < 1 || apiVersion > reg.apiVersion) return { error: `apiVersion ${JSON.stringify(apiVersion)}: this phone has mods API ${reg.apiVersion}` };
  const perms = b.permissions ?? oldPart?.permissions ?? [];
  if (!Array.isArray(perms) || perms.length > 32) return { error: "permissions is a list (32 at most)" };
  const known = reg.permissions || {};
  for (const x of perms) if (typeof x !== "string" || !Object.hasOwn(known, x)) return { error: `unknown permission ${JSON.stringify(String(x).slice(0, 40))}: use ${Object.keys(known).join(", ")}` };
  // docs/MODS-V2.md "Script mods": the lock screen takes css, sandboxed scripts and slots only
  // apps take scripts too (#284: theme/app-kit.js runs them); the native status bar over apps is GTK and takes css only
  if (targets.includes("status")) return { error: "the status bar over apps takes css only; a script mod runs on home, overlay, lock, apps or app:<id>" };
  if (access === "page" && targets.includes("lock")) return { error: "a page-access script can't run on the lock screen: use access sandbox, or leave lock out of targets" };
  return { fields: { access, apiVersion, permissions: [...new Set(perms)].sort() } };
}

// Create, or update when b.id names an existing mod. Fields: name, description, css, script, targets, enabled,
// createdBy, and for the script: access (sandbox|page), permissions, apiVersion. A mod is a css part, a script part
// (mod.js, an ES module), or both, on the same targets. css "" or script "" drops that part. A mod with a script is
// saved switched off until the owner's OK for this version (#269). Patch and service parts come with their own steps.
// opts.id: the id for a new mod, picked by the caller (duplicate and import rewrite asset urls to it first).
export async function save(b, opts = {}) {
  if (!b || typeof b !== "object") return { ok: false, error: "send a JSON object" };
  const old = b.id != null ? mods.get(String(b.id)) : null;
  if (b.id != null && !old) return { ok: false, error: "no mod with that id (leave id out to make a new one)" };
  if (old && unbuilt(old).length) return { ok: false, error: `this mod has ${unbuilt(old).join(", ")} parts, which this version of the phone can't change` };
  if (old && patchPart(old)) return { ok: false, error: "a patch mod is changed with phone-mod make patch --id (or POST /api/mods/patch with its id), not saved here" };
  const oldCss = old && cssPart(old) ? old.css : null, oldScript = old && scriptPart(old) ? old.script : null;
  const css = b.css !== undefined ? (b.css == null ? "" : String(b.css)) : oldCss ?? "";
  const script = b.script !== undefined ? (b.script == null ? "" : String(b.script)) : oldScript ?? "";
  const hasCss = !!css.trim(), hasScript = !!script.trim();
  const oldService = old ? servicePart(old) : null;   // a background part is kept; phone-mod make service changes it (#280)
  if (!hasCss && !hasScript && !oldService) return { ok: false, error: "css or script is required" };
  const name = clean(b.name ?? old?.name, LIMITS.name);
  if (!name) return { ok: false, error: "name is required" };
  const id = old ? old.id : opts.id && ID_RE.test(opts.id) && !mods.has(opts.id) && !RESERVED.has(opts.id) ? opts.id : newId(name);
  if (hasCss) {
    const bad = KINDS.css.check(css, id);
    if (bad) return { ok: false, error: bad };
    if (totalBytes(old?.id) + Buffer.byteLength(css) > LIMITS.total) return { ok: false, error: `all mods together are limited to ${LIMITS.total / 1024} KB of css` };
  }
  const t = checkTargets(b.targets ?? (old ? targetsOf(old) : null));
  if (!t.ok) return { ok: false, error: t.error };
  // a new mod on the status parts with no targets given goes on the bar over apps too (#268: an orange clock is
  // orange everywhere). Not with a script, which doesn't run there.
  if (b.targets == null && !old && hasCss && !hasScript && partsOf(css).some((x) => STATUS_PARTS.includes(x))) t.value = sortTargets(new Set([...t.value, "status"]));
  const bundle = [];
  if (hasCss) bundle.push({ kind: "css", targets: t.value });
  if (hasScript) {
    const bad = KINDS.script.check(script);
    if (bad) return { ok: false, error: bad };
    const f = scriptFields(b, old && scriptPart(old), t.value);
    if (f.error) return { ok: false, error: f.error };
    if (script !== oldScript) { const syn = await checkScriptSyntax(script); if (syn) return { ok: false, error: syn }; }
    bundle.push({ kind: "script", targets: t.value, ...f.fields });
  }
  if (oldService) bundle.push(oldService);
  // options (#284): a list of definitions in `options` (the owner's values are set apart, POST /api/mods/<id>/options)
  const od = MO.checkOptionDefs(Array.isArray(b.options) ? b.options : b.options === null ? [] : old?.optionDefs ?? null);
  if (!od.ok) return { ok: false, error: od.error };
  // dryRun (phone-mod check): every check above, nothing written
  if (b.dryRun === true) return { ok: true, dryRun: true, id: old ? old.id : null, kinds: bundle.map((x) => x.kind), targets: t.value,
    needsOk: bundle.some((x) => x.kind !== "css") };
  if (!old && mods.size >= LIMITS.mods) return { ok: false, error: `at most ${LIMITS.mods} mods; delete some first` };
  const now = new Date().toISOString();
  // Who asked: the agent turn running now (or what the caller sends). An update in a later turn keeps the first request
  // and records the latest one as updatedBy.
  const by = (cb) => (cb && (cb.turn || cb.prompt) ? { ...(cb.turn ? { turn: clean(cb.turn, 60) } : {}), ...(cb.prompt ? { prompt: clean(cb.prompt, LIMITS.prompt) } : {}), ...(cb.agent ? { agent: clean(cb.agent, 30) } : {}) } : null);
  // asked: what a caller outside a turn sends (phone-mod --asked, $PHONE_AGENT); the running turn wins over it
  const asked = by(b.createdBy && typeof b.createdBy === "object" ? b.createdBy : turnSource() || (b.asked && typeof b.asked === "object" ? b.asked : null));
  let createdBy = old?.createdBy || null, updatedBy = old?.updatedBy || null;
  if (!createdBy) createdBy = asked;
  else if (asked && asked.turn !== createdBy.turn) updatedBy = asked;
  const keep = {};
  for (const k of ["approved", "options", "history", "suspended"]) if (old && old[k] != null) keep[k] = old[k];
  if (od.value.length) keep.optionDefs = od.value;
  const m = {
    id, name, description: clean(b.description ?? old?.description ?? "", LIMITS.description),
    enabled: b.enabled != null ? b.enabled === true : old ? old.enabled : true,
    created: old?.created || now, updated: now, ...(createdBy ? { createdBy } : {}), ...(updatedBy ? { updatedBy } : {}), osVersion: await osVersion(),
    ...keep, bundle, css: hasCss ? css : "", ...(hasScript ? { script } : {}),
  };
  if (m.enabled) { delete m.suspended; }
  hashes.delete(m.id);
  const wanted = m.enabled;
  if (m.enabled && needsOk(m)) m.enabled = false;    // changed code: off until the owner's OK for this version (#269)
  saveMod(m);
  mods.set(m.id, m);
  hashes.delete(m.id);
  if (m.enabled) { unsuspended(m.id); arm([m.id]); }
  rebuild();
  const ok = okLevel(m) && needsOk(m) ? { needsOk: true, okLevel: okLevel(m),
    ...(wanted ? { note: "it runs code, so it is saved switched off: switch it on (mod_toggle) and the owner sees the OK sheet on the phone" } : {}) } : {};
  return { ok: true, mod: { ...view(m), css: m.css, ...(m.script != null ? { script: m.script } : {}) }, stock: isStock(), ...ok };
}

// One mod with its css and its asset list.
export function get(id) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, code: 404, error: "no such mod" };
  const lv = okLevel(m);
  const watching = !!(watch && watch.until > Date.now() && watch.ids.includes(m.id));
  const pp = patchPart(m) ? MP.readPart(path.join(DIR, m.id)) : null;
  return { ok: true, mod: { ...view(m), css: m.css, ...(m.script != null ? { script: m.script } : {}), assets: assets(m.id),
    ...(pp ? { files: Object.keys(pp.files).map((f) => ({ path: f, name: MP.plainName(f), level: MP.checkPath(f).level })) } : {}),
    ...(lv ? { okLevel: lv, needsOk: needsOk(m), ...(waiting.has(m.id) ? { okWaiting: true } : {}), ...(lastNo.has(m.id) ? { okRefusedAt: lastNo.get(m.id) } : {}) } : {}),
    ...(watching ? { watching: true } : {}), ...(statusNote(m) ? { statusNote: statusNote(m) } : {}) } };
}

// The last safe-mode stop forgets a mod that is back on or gone.
function unsuspended(id) {
  const s = state.suspended;
  if (!s || !Array.isArray(s.ids) || !s.ids.includes(id)) return;
  const i = s.ids.indexOf(id);
  s.ids = s.ids.filter((_, j) => j !== i);
  if (Array.isArray(s.names)) s.names = s.names.filter((_, j) => j !== i);
  if (!s.ids.length && !s.stock) state.suspended = null;
  saveState();
}

export function setEnabled(id, on) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, error: "no such mod" };
  if (on === true && unbuilt(m).length) return { ok: false, error: `this mod has ${unbuilt(m).join(", ")} parts, which this version of the phone can't run` };
  if (on === true && needsOk(m)) {
    // the sheet opens on the phone now (or when it is unlocked); the caller tells the owner and does not wait here
    requestOk(m.id, { from: "agent" }).catch(() => {});
    return { ok: false, code: "needs-ok", needsOk: true, level: okLevel(m), mod: brief(m),
      error: `"${m.name}" runs code, so it needs the owner's OK on the screen before it can be on` };
  }
  m.enabled = on === true;
  if (m.enabled) { delete m.suspended; unsuspended(m.id); }
  m.updated = new Date().toISOString();
  saveMod(m);
  if (m.enabled) arm([m.id]);
  rebuild();
  return { ok: true, mod: brief(m), stock: isStock() };
}

// The owner's option values (#284, the Mods app): checked against the mod's list, kept apart from its code (no new OK,
// a value is never code), and live: the sheets are built again (their :root variables), the status bar's too, and the
// pages' runtimes read the new values on the mods event and send scripts the `options` event.
export function setOptions(id, b) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, code: 404, error: "no such mod" };
  const r = MO.setValues(m.optionDefs, m.options, b);
  if (!r.ok) return r;
  if (Object.keys(r.value).length) m.options = r.value; else delete m.options;
  saveMod(m);
  rebuild();
  return { ok: true, id: m.id, options: m.options || {}, values: optionsOf(m) };
}

export function remove(id) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, error: "no such mod" };
  fs.rmSync(path.join(DIR, m.id), { recursive: true, force: true });
  mods.delete(m.id);
  hashes.delete(m.id); asks.delete(m.id); refused.delete(m.id); waiting.delete(m.id); lastNo.delete(m.id); faults.delete(m.id); buckets.delete(m.id);
  unsuspended(m.id);
  rebuild();
  return { ok: true, id: m.id };
}

// A switched-off copy, assets too (its css still points at the original's /mods/<id>/assets/, so those urls are
// moved to the copy's own).
export async function duplicate(id) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, error: "no such mod" };
  if (unbuilt(m).length || patchPart(m) || servicePart(m)) return { ok: false, error: `this mod has ${unbuilt(m).length ? unbuilt(m).join(", ") : patchPart(m) ? "patch" : "service"} parts, which this version of the phone can't copy` };
  const name = (m.name + " copy").slice(0, LIMITS.name);
  const nid = newId(name);
  const css = m.css.split(`/mods/${m.id}/assets/`).join(`/mods/${nid}/assets/`);
  const sp = scriptPart(m);
  const script = sp && typeof m.script === "string" ? m.script.split(`/mods/${m.id}/assets/`).join(`/mods/${nid}/assets/`) : m.script;
  const r = await save({ name, description: m.description, css, targets: targetsOf(m), enabled: false,
    ...(sp ? { script, access: sp.access, permissions: sp.permissions, apiVersion: sp.apiVersion } : {}),
    ...(m.optionDefs?.length ? { options: m.optionDefs } : {}), createdBy: m.createdBy || { prompt: "Copy of " + m.name } }, { id: nid });
  if (r.ok && fs.existsSync(assetDir(m.id))) fs.cpSync(assetDir(m.id), assetDir(r.mod.id), { recursive: true });
  return r;
}

export function setStock(on) {
  state.stock = on === true;
  if (!state.stock) { state.suspended = null; arm(ordered().filter((m) => m.enabled).map((m) => m.id)); }
  saveState();
  rebuild();
  return list();
}

// ---- sharing and importing (#282, docs/MODS-V2.md "Sharing and importing") ----------------------------------
//
// Export format weirdfish-mods version 2, one JSON file up to 8 MB: {format, version: 2, exported, os, mods: [{id, name,
// description, kinds, targets, created, osVersion, css?, script?: {code, access, permissions, apiVersion}, patch?:
// {files: [{path, base, changed}]}, service?: {files: {rel: base64}, memoryMB, cpuPercent, permissions}, assets?:
// {rel: base64}, createdBy?}]}. The owner's request text and turn ids (createdBy) only with withRequest; option values,
// approvals, history and the on/off state are never exported. Version 1 (css only) still imports.
export const SHARE_MAX = 8 * 1024 * 1024;
const b64 = (f) => fs.readFileSync(f).toString("base64");
function serviceFilesOf(id) {
  const root = path.join(DIR, id, "service"), out = {};
  const walk = (rel, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const r = rel ? rel + "/" + e.name : e.name;
      if (e.isDirectory() && depth < 3) walk(r, depth + 1);
      else if (e.isFile() && SERVICE_FILE.test(r)) out[r] = b64(path.join(root, r));
    }
  };
  walk("", 0);
  return out;
}
function exportOne(m, withRequest) {
  const e = { id: m.id, name: m.name, description: m.description, kinds: [...new Set(m.bundle.map((p) => p.kind))], targets: targetsOf(m),
    created: m.created, osVersion: m.osVersion };
  if (cssPart(m)) e.css = m.css;
  if (m.optionDefs?.length) e.options = m.optionDefs;   // the list with its defaults; the owner's values stay here
  const sp = scriptPart(m);
  if (sp) e.script = { code: m.script, access: sp.access, permissions: sp.permissions || [], apiVersion: sp.apiVersion };
  if (patchPart(m)) {
    const r = MP.readPart(path.join(DIR, m.id));
    e.patch = { files: Object.entries((r && r.files) || {}).map(([f, x]) => ({ path: f, base: x.base, changed: x.changed })) };
  }
  const sv = servicePart(m);
  if (sv) e.service = { files: serviceFilesOf(m.id), memoryMB: sv.memoryMB, cpuPercent: sv.cpuPercent, permissions: sv.permissions || [] };
  const a = assets(m.id);
  if (a.length) e.assets = Object.fromEntries(a.map((x) => [x.path, b64(path.join(assetDir(m.id), x.path))]));
  if (withRequest && m.createdBy) e.createdBy = m.createdBy;
  return e;
}
// {format, version: 2, ...} or {ok: false, error} past 8 MB. opts.withRequest keeps the request text and turn ids.
export function exportBlob(ids, opts = {}) {
  const pick = (ids && ids.length ? ordered().filter((m) => ids.includes(m.id)) : ordered()).filter((m) => !unbuilt(m).length);
  const blob = { format: "weirdfish-mods", version: 2, exported: new Date().toISOString(), ...(osVer ? { os: osVer } : {}),
    mods: pick.map((m) => exportOne(m, opts.withRequest === true)) };
  const bytes = Buffer.byteLength(JSON.stringify(blob));
  if (bytes > SHARE_MAX) return { ok: false, code: "too-big", error: `the export would be ${(bytes / 1048576).toFixed(1)} MB; a mods file is ${SHARE_MAX / 1048576} MB at most` };
  return blob;
}

// Saved in the owner's Downloads (weirdfish-mod-<id>-<date>.phonemod, or weirdfish-mods-all-<date>.phonemod: JSON with its own
// type, application/x-phone-mod, so Files and the share sheet offer Mods for it and not for every .json), for sharing from
// Files. Returns the path.
export function exportFile(ids, opts = {}) {
  const blob = exportBlob(ids, opts);
  if (!blob.format) return blob;
  const dir = path.join(HOME, "Downloads");
  fs.mkdirSync(dir, { recursive: true });
  const day = new Date().toISOString().slice(0, 10);
  const f = path.join(dir, blob.mods.length === 1 ? `weirdfish-mod-${blob.mods[0].id}-${day}.phonemod` : `weirdfish-mods-all-${day}.phonemod`);
  writeFileAtomic(f, JSON.stringify(blob, null, 1) + "\n");
  return { ok: true, path: f, count: blob.mods.length };
}

// The blob from {blob: object | text}, {path} (a .phonemod or .json file in the owner's home: Open with Mods, the share sheet, Quick
// Share's Downloads, the Mods app's file picker) or the blob itself; null with why.
function fileText(p) {
  let f;
  try { f = fs.realpathSync(path.resolve(HOME, String(p))); } catch { return { error: "no such file" }; }
  let home = HOME;
  try { home = fs.realpathSync(HOME); } catch { /* as is */ }
  if (!f.startsWith(home + path.sep) || !/\.(phonemod|json)$/i.test(f)) return { error: "a mods file is a .phonemod or .json file in your files" };
  const st = fs.statSync(f);
  if (!st.isFile()) return { error: "no such file" };
  if (st.size > SHARE_MAX) return { error: `a mods file is ${SHARE_MAX / 1048576} MB at most` };
  return { text: fs.readFileSync(f, "utf8") };
}
function blobOf(b) {
  if (b && typeof b.path === "string" && b.blob == null) { const t = fileText(b.path); if (t.error) return t; b = { ...b, blob: t.text }; }
  let blob = b && b.format ? b : b && b.blob != null ? b.blob : null;
  if (typeof blob === "string") {
    if (blob.length > SHARE_MAX * 1.5) return { error: `a mods file is ${SHARE_MAX / 1048576} MB at most` };
    try { blob = JSON.parse(blob); } catch { return { error: "not a mods export (format weirdfish-mods)" }; }
  }
  if (!blob || blob.format !== "weirdfish-mods" || !Array.isArray(blob.mods)) return { error: "not a mods export (format weirdfish-mods)" };
  if (blob.version != null && blob.version !== 1 && blob.version !== 2) return { error: `mods file version ${String(blob.version).slice(0, 8)}: this phone reads versions 1 and 2` };
  if (!blob.mods.length) return { error: "the export holds no mods" };
  if (blob.mods.length > LIMITS.mods) return { error: `at most ${LIMITS.mods} mods` };
  return { blob, b };
}

// One v2 mod checked and laid on this phone without writing anything: {ok, ...what it would make} or {ok: false, error}.
// A patch part is merged onto this phone's stock from the base it carries (the same merge as after an update); no clean
// merge refuses it with the reason. The trial build is makePatch's dry run (paths, syntax, limits, overlap with the
// patch mods that are on); css and script go through save's dry run.
async function planOne(e) {
  if (!e || typeof e !== "object") return { ok: false, error: "not a mod" };
  const name = clean(e.name, LIMITS.name);
  if (!name) return { ok: false, error: "name is required" };
  const p = { ok: true, name, description: clean(e.description || "", LIMITS.description), madeOn: typeof e.osVersion === "string" ? e.osVersion.slice(0, 60) : "" };
  const css = typeof e.css === "string" ? e.css : "";
  const sc = e.script && typeof e.script === "object" && typeof e.script.code === "string" ? e.script : null;
  const pt = e.patch && Array.isArray(e.patch.files) ? e.patch : null;
  const sv = e.service && e.service.files && typeof e.service.files === "object" ? e.service : null;
  p.kinds = [...(css.trim() ? ["css"] : []), ...(sc ? ["script"] : []), ...(pt ? ["patch"] : []), ...(sv ? ["service"] : [])];
  if (!p.kinds.length) return { ...p, ok: false, error: "it has no parts this phone knows (css, script, patch or service)" };
  if (pt && p.kinds.length > 1) return { ...p, ok: false, error: "a patch mod holds a patch alone" };
  const fail = (error, more = {}) => ({ ...p, ...more, ok: false, error });
  // assets
  p.assets = [];
  if (e.assets && typeof e.assets === "object") {
    let total = 0;
    for (const [rel, data] of Object.entries(e.assets)) {
      const r = assetRel(rel);
      if (!r || typeof data !== "string") return fail(`asset ${String(rel).slice(0, 60)}: not an image or font file name`);
      const buf = Buffer.from(data, "base64");
      if (!buf.length || buf.length > LIMITS.asset) return fail(`asset ${r}: empty or over ${LIMITS.asset / 1048576} MB`);
      if (r.endsWith(".svg") && badSvg(buf)) return fail(`asset ${r}: the svg has scripts or event handlers`);
      total += buf.length;
      p.assets.push({ path: r, data });
    }
    if (p.assets.length > LIMITS.assetFiles || total > LIMITS.assets) return fail(`its assets are over ${LIMITS.assetFiles} files or ${LIMITS.assets / 1048576} MB`);
  }
  if (pt) {
    if (!pt.files.length || pt.files.length > MP.LIMITS.files) return fail(`a patch changes 1 to ${MP.LIMITS.files} files`);
    const files = [], rebased = [];
    for (const f of pt.files) {
      if (!f || typeof f.path !== "string" || typeof f.base !== "string" || typeof f.changed !== "string") return fail("patch files are [{path, base, changed}]");
      const c = patchPathCheck(f.path);
      if (!c.ok) return fail(c.error);
      const now = fs.readFileSync(path.join(STOCK_DIR, c.path), "utf8");
      const m = await MP.merge3(now, f.base, f.changed);
      if (!m.ok) return fail(`its change to ${MP.plainName(c.path)} doesn't fit this phone's version of it`, { code: "rebase", files: [{ path: c.path, name: MP.plainName(c.path), level: c.level }] });
      if (now !== f.base) rebased.push(c.path);
      if (m.text === now) return fail(`this phone already has its change to ${MP.plainName(c.path)}`, { code: "absorbed" });
      files.push({ path: c.path, name: MP.plainName(c.path), level: c.level, stock: now, changed: m.text });
    }
    const t = await makePatch({ name, files: files.map((f) => ({ path: f.path, changed: f.changed })), dryRun: true });
    if (!t.ok) return fail(t.error, { code: t.code });
    return { ...p, rebased, files, permissions: [], restart: !!t.restart };
  }
  if (sv) {
    const L = SV.SERVICE_LIMITS, files = {};
    let total = 0;
    const ents = Object.entries(sv.files);
    if (!ents.length || ents.length > L.files) return fail(`a background program has 1 to ${L.files} files`);
    for (const [rel, data] of ents) {
      if (!SERVICE_FILE.test(rel) || typeof data !== "string") return fail(`not a plain file name: ${String(rel).slice(0, 60)}`);
      const buf = Buffer.from(data, "base64");
      total += buf.length;
      if (total > L.bytes) return fail(`a background program is ${L.bytes / 1048576} MB at most`);
      if (/\.(m?js|py|json)$/.test(rel)) { const bad = await MP.syntaxCheck(rel, buf.toString("utf8")); if (bad) return fail(`${rel} does not parse: ${bad}`); }
      files[rel] = { base64: data };
    }
    if (!["main.mjs", "main.js", "main.py", "main"].some((x) => x in files)) return fail("its program has no main.mjs, main.js, main.py or main");
    p.service = { files, memoryMB: sv.memoryMB, cpuPercent: sv.cpuPercent, permissions: Array.isArray(sv.permissions) ? sv.permissions : [] };
  }
  // the id it would get here; a url to its own assets follows it
  p.nid = newId(name);
  const rewriteAssets = (s, fromId, toId) => (typeof fromId === "string" && fromId && fromId !== toId ? s.split(`/mods/${fromId}/assets/`).join(`/mods/${toId}/assets/`) : s);
  p.css = rewriteAssets(css, e.id, p.nid);
  const scCode = sc ? rewriteAssets(sc.code, e.id, p.nid) : undefined;
  if (css.trim() || sc) {
    const t = await save({ name, css: p.css, script: scCode, targets: e.targets, access: sc?.access, permissions: sc?.permissions, apiVersion: sc?.apiVersion,
      ...(Array.isArray(e.options) ? { options: e.options } : {}), dryRun: true }, { id: p.nid });
    if (!t.ok) return fail(t.error);
    p.targets = t.targets;
    if (Array.isArray(e.options) && e.options.length) p.options = MO.checkOptionDefs(e.options).value;
  }
  if (sc) p.script = { code: scCode, access: sc.access || "sandbox", permissions: Array.isArray(sc.permissions) ? sc.permissions : [], apiVersion: sc.apiVersion };
  p.permissions = [...new Set([...(p.script ? p.script.permissions : []), ...(p.service ? p.service.permissions : [])])];
  return p;
}
const v1Plan = (e) => ({ ok: true, name: clean(e?.name, LIMITS.name), description: clean(e?.description || "", LIMITS.description), kinds: ["css"], css: e?.css, targets: e?.targets,
  madeOn: typeof e?.osVersion === "string" ? e.osVersion.slice(0, 60) : "", assets: [], permissions: [] });
function v1Check(e) {
  if (!e || e.kind !== "css") return "only css mods can be imported";
  return checkCss(e.css, typeof e.id === "string" ? e.id : undefined) || (!clean(e.name, LIMITS.name) && "name is required") || (!checkTargets(e.targets).ok && "bad targets") || "";
}

// POST /api/mods/import/preview {blob}: what an import would make, nothing saved. Each mod: {i, ok, error?, name,
// description, kinds, targets, parts, files: [{path, name, level}], permissions, css, script, changes: [{path, name,
// level, diff, added, removed}], service: {files, memoryMB, cpuPercent}, assets, madeOn, rebased, needsOk}.
export async function previewBlob(b) {
  const { blob, error } = blobOf(b);
  if (!blob) return { ok: false, error };
  const yours = await osVersion();
  const out = [];
  for (const [i, e] of blob.mods.entries()) {
    const v1 = blob.version !== 2;
    const bad = v1 ? v1Check(e) : "";
    const p = v1 ? (bad ? { ok: false, error: bad, name: clean(e?.name, LIMITS.name) } : v1Plan(e)) : await planOne(e);
    const x = { i, ok: p.ok, ...(p.error ? { error: p.error } : {}), ...(p.code ? { code: p.code } : {}), name: p.name || `Mod ${i + 1}`, description: p.description || "",
      kinds: p.kinds || [], targets: p.targets || e?.targets || [], madeOn: p.madeOn || "", permissions: p.permissions || [],
      parts: [...new Set([...partsOf(p.css || ""), ...scriptPartsOf(p.script?.code)])].slice(0, 10), css: p.css || "", ...(p.script ? { script: p.script.code, access: p.script.access } : {}),
      assets: (p.assets || []).length, rebased: p.rebased || [], needsOk: (p.kinds || []).some((k) => k !== "css") };
    if (p.files) {
      x.files = p.files.map((f) => ({ path: f.path, name: f.name, level: f.level }));
      if (p.ok) {
        x.changes = [];
        for (const f of p.files) {
          const diff = await MP.diffOf({ [f.path]: { base: f.stock, changed: f.changed } });
          const lines = diff.split("\n");
          x.changes.push({ path: f.path, name: f.name, level: f.level, diff: diff.length > 64 * 1024 ? diff.slice(0, 64 * 1024) + "\n..." : diff,
            added: lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length, removed: lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length });
        }
      }
      if (p.restart) x.restart = true;
    }
    if (p.service) x.service = { files: Object.keys(p.service.files), memoryMB: p.service.memoryMB, cpuPercent: p.service.cpuPercent };
    out.push(x);
  }
  return { ok: true, version: blob.version === 2 ? 2 : 1, exported: blob.exported || null, made: blob.os || null, yours, count: out.length, mods: out };
}

// POST /api/mods/import {blob, only?: [index], enable?}: every mod comes in as new (a fresh id when its id is taken)
// and switched off; a mod with code needs the owner's OK like a new one, and the OK sheet says "From a file".
// Version 2: one bad mod refuses that mod alone ({refused: [{i, name, error}]}). Version 1 (css only): all or nothing,
// and enable:true keeps a css mod on, as before.
export async function importBlob(b) {
  const { blob, error } = blobOf(b);
  if (!blob) return { ok: false, error };
  const only = Array.isArray(b?.only) ? new Set(b.only.filter(Number.isInteger)) : null;
  const want = blob.mods.map((e, i) => [i, e]).filter(([i]) => !only || only.has(i));
  if (!want.length) return { ok: false, error: "none of those mods are in the file" };
  if (mods.size + want.length > LIMITS.mods) return { ok: false, error: `at most ${LIMITS.mods} mods` };
  const made = [];
  if (blob.version !== 2) {
    for (const [i, e] of want) { const bad = v1Check(e); if (bad) return { ok: false, error: `mod ${i + 1} (${clean(e?.name, 40) || "no name"}): ${bad}` }; }
    for (const [, e] of want) {
      const nid = newId(e.name);
      const css = typeof e.id === "string" ? e.css.split(`/mods/${e.id}/assets/`).join(`/mods/${nid}/assets/`) : e.css;
      const r = await save({ name: e.name, description: e.description, css, targets: e.targets, enabled: b.enable === true && e.enabled === true,
        createdBy: { prompt: "Imported" } }, { id: nid });
      if (!r.ok) return { ok: false, error: r.error, imported: made };
      made.push(r.mod.id);
    }
    return { ok: true, imported: made };
  }
  const refused = [], rebased = {};
  for (const [i, e] of want) {
    const p = await planOne(e);
    if (!p.ok) { refused.push({ i, name: p.name || `Mod ${i + 1}`, error: p.error, ...(p.code ? { code: p.code } : {}) }); continue; }
    let r;
    if (p.files) r = await makePatch({ name: p.name, description: p.description, files: p.files.map((f) => ({ path: f.path, changed: f.changed })), enabled: false });
    else {
      if (p.css || p.script) {
        const nid = mods.has(p.nid) ? newId(p.name) : p.nid;
        const css = nid === p.nid ? p.css : p.css.split(`/mods/${p.nid}/assets/`).join(`/mods/${nid}/assets/`);
        const scCode = p.script ? (nid === p.nid ? p.script.code : p.script.code.split(`/mods/${p.nid}/assets/`).join(`/mods/${nid}/assets/`)) : undefined;
        r = await save({ name: p.name, description: p.description, css, ...(p.script ? { script: scCode, access: p.script.access, permissions: p.script.permissions, apiVersion: p.script.apiVersion } : {}),
          ...(p.options ? { options: p.options } : {}), targets: p.targets, enabled: false, createdBy: { prompt: "Imported" } }, { id: nid });
        if (r.ok && p.service) r = await makeService({ id: r.mod.id, ...p.service, enabled: false });
      } else r = await makeService({ name: p.name, description: p.description, ...p.service, enabled: false });
    }
    if (!r || !r.ok) { refused.push({ i, name: p.name, error: (r && r.error) || "it could not be saved" }); continue; }
    const id = r.mod.id, m = mods.get(id);
    for (const a of p.assets) { const ar = putAsset(id, { path: a.path, data: a.data }); if (!ar.ok) console.error(`mods: import ${id} asset ${a.path}: ${ar.error}`); }
    // From a file: the request that made it stays with the sender
    if (m) { m.createdBy = { prompt: "Imported" }; delete m.updatedBy; if (m.enabled) { m.enabled = false; } saveMod(m); }
    if (p.rebased && p.rebased.length) rebased[id] = p.rebased;
    made.push(id);
  }
  if (made.length) rebuild();
  return { ok: made.length > 0, imported: made, ...(refused.length ? { refused } : {}), ...(Object.keys(rebased).length ? { rebased } : {}),
    ...(!made.length ? { error: refused.map((x) => `${x.name}: ${x.error}`).join("; ") } : {}) };
}

// ---- the owner's OK (#269, docs/MODS-V2.md "Permissions and the owner's OK") -------------------------------
//
// A mod with a script, patch or service part is never on without the owner's OK for its current content: approved
// {hash, at, method} must match contentHash (every part's kind, targets, access, permissions and code, the css too).
// A new name or description keeps the OK. Level 1 (sandboxed scripts only): a tap on Allow. Level 2 (a page script,
// patch or service part): "Confirm it's you" (fingerprint or passcode), or the tap when no passcode is set. The sheet
// is authconfirm's, on the locker's lock surface: injected input is refused while it is up (auth.active()) and only
// the locker's own connection can tap Allow (confirmsheet.mjs), so an agent can't approve its own mod.
// Who may ask: switching such a mod on (any caller, agents too) asks; POST /api/mods/<id>/ok asks only for the phone's
// own pages (the Mods app's button). 3 asks per mod per hour; after Don't allow the same turn may not ask again. A
// locked phone: the ask waits (a notification says so) and opens when the phone is unlocked, for up to 30 minutes.
export const OK_LIMITS = { perHour: 3, waitMs: 30 * 60 * 1000, pollMs: 5000, sheetMs: 120000 };
let okDeps = { confirm: null, isLocked: () => false, now: () => Date.now(), notify: null };
export function init(d) { okDeps = { ...okDeps, ...(d || {}) }; }

const hashes = new Map();       // id -> contentHash, worked out on load and save (the code files are read then)
const asks = new Map();         // id -> [ms of each ask in the last hour]
const refused = new Map();      // id -> the turn that got Don't allow
const waiting = new Map();      // id -> {since, from}: asked while locked
const lastNo = new Map();       // id -> ms of the owner's last Don't allow (phone-mod wait)
let waitTimer = null;

const codeParts = (m) => m.bundle.filter((p) => p.kind !== "css");
// 0: no OK needed (css only); 1: sandboxed scripts only; 2: anything that runs as the page, the OS or a service
export function okLevel(m) {
  const c = codeParts(m);
  if (!c.length) return 0;
  return c.some((p) => p.kind !== "script" || p.access === "page") ? 2 : 1;
}

// The files a part's code is in: one file, or every file under a folder (service/), in a fixed order.
function codeFiles(dir, rel) {
  const f = path.join(dir, rel);
  let st = null;
  try { st = fs.lstatSync(f); } catch { return []; }
  if (st.isFile()) return [rel];
  if (!st.isDirectory()) return [];
  return fs.readdirSync(f).sort().flatMap((n) => codeFiles(dir, rel + "/" + n));
}
export function contentHash(m) {
  const h = crypto.createHash("sha256");
  const canon = m.bundle.map((p) => ({ kind: p.kind, targets: p.targets || null, access: p.access || null, apiVersion: p.apiVersion || null,
    permissions: p.permissions ? [...p.permissions].sort() : null, ...(p.kind === "service" ? { limits: [p.memoryMB, p.cpuPercent] } : {}) }));
  h.update(JSON.stringify(canon));
  h.update("\0css\0" + (m.css || ""));
  const dir = path.join(DIR, m.id);
  for (const kind of [...new Set(codeParts(m).map((p) => p.kind))].sort()) {
    if (kind === "script" && typeof m.script === "string") { h.update("\0mod.js\0"); h.update(Buffer.from(m.script)); continue; }
    for (const rel of [...codeFiles(dir, KINDS[kind].file), ...(kind === "patch" ? codeFiles(dir, "patch/changed") : [])]) {
      h.update("\0" + rel + "\0");
      try { h.update(fs.readFileSync(path.join(dir, rel))); } catch { /* gone */ }
    }
  }
  return "sha256:" + h.digest("hex");
}
const hashOf = (m) => { if (!hashes.has(m.id)) hashes.set(m.id, contentHash(m)); return hashes.get(m.id); };
export const needsOk = (m) => okLevel(m) > 0 && !(m.approved && typeof m.approved.hash === "string" && m.approved.hash === hashOf(m));

// What the sheet says under "Allow the mod X": who made it, what it reaches, its permissions, the level 2 warning.
function okDetail(m) {
  const out = [];
  const cb = m.createdBy;
  if (cb && cb.prompt && /^Imported/.test(cb.prompt)) out.push("From a file");
  else if (cb && cb.prompt) out.push(`Made by ${cb.agent ? cb.agent.charAt(0).toUpperCase() + cb.agent.slice(1) : "your agent"} when you asked: ${cb.prompt}`.slice(0, 140));
  const R = hooks();
  const pageNames = (t) => (t || []).map((x) => ({ home: "the home screen", overlay: "the notification shade", lock: "the lock screen" }[x] || x)).join(", ");
  for (const p of codeParts(m)) {
    if (p.kind === "script" && p.access === "page") out.push(`Runs code in ${pageNames(p.targets)} with full access to it`);
    else if (p.kind === "script") out.push(`Adds to ${pageNames(p.targets)} through the mod hooks`);
    else if (p.kind === "patch") out.push("Changes the code of the phone's own programs");
    else if (p.kind === "service") out.push("Runs in the background and can do what an agent can");
    for (const perm of p.permissions || []) out.push((R.ok && R.permissions[perm]) || perm);
  }
  if (okLevel(m) === 2) out.push("This mod is as powerful as an agent. Allow it only if you asked for it or trust where it came from.");
  return [...new Set(out)].slice(0, 8);
}

function waitForUnlock() {
  if (waitTimer) return;
  waitTimer = setInterval(() => {
    const now = okDeps.now();
    for (const [id, w] of waiting) if (now - w.since > OK_LIMITS.waitMs || !mods.has(id)) waiting.delete(id);
    if (!waiting.size) { clearInterval(waitTimer); waitTimer = null; return; }
    if (okDeps.isLocked()) return;
    const [id, w] = waiting.entries().next().value;
    waiting.delete(id);
    requestOk(id, { from: w.from, waited: true }).catch(() => {});
  }, OK_LIMITS.pollMs);
  if (waitTimer.unref) waitTimer.unref();
}

// Ask the owner. {ok, approved?, enabled?} or {ok:false, code: refused|rate|locked|busy|timeout|unavailable|..., error}.
export async function requestOk(id, { from = "agent", waited = false } = {}) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, code: 404, error: "no such mod" };
  const level = okLevel(m);
  if (!level) return { ok: false, code: "no-ok-needed", error: "this mod has only css, which needs no OK" };
  if (!needsOk(m)) return { ok: true, approved: m.approved, enabled: m.enabled };
  const turn = (turnSource() || {}).turn || null;
  if (from !== "shell" && turn && refused.get(m.id) === turn)
    return { ok: false, code: "refused", error: "the owner said Don't allow to this mod in this turn; don't ask again now" };
  const now = okDeps.now();
  const recent = (asks.get(m.id) || []).filter((t) => now - t < 3600000);
  asks.set(m.id, recent);
  if (recent.length >= OK_LIMITS.perHour) return { ok: false, code: "rate", error: `at most ${OK_LIMITS.perHour} asks per mod an hour` };
  if (typeof okDeps.confirm !== "function") return { ok: false, code: "unavailable", error: "the OK sheet is not available" };
  const wait = () => {
    if (!waiting.has(m.id)) {
      waiting.set(m.id, { since: now, from });
      import("./notifications.mjs").then((n) => n.notify({ app: "Mods", desktopEntry: "phone-mods", icon: "/apps/mods/icon.png", title: "A mod is waiting for your OK",
        body: `"${m.name}" needs your OK before it can be switched on. Unlock the phone to see it.`, urgency: "normal",
        navigate: { view: "app", app: "mods", link: "mod=" + m.id } })).catch(() => {});
    }
    waitForUnlock();
    return { ok: false, code: "locked", waiting: true, error: "the phone is locked: the OK sheet opens when it is unlocked" };
  };
  if (okDeps.isLocked()) return wait();
  recent.push(now);
  const hash = hashOf(m);
  const r = await okDeps.confirm({ reason: `Allow the mod "${m.name}"`.slice(0, 140), app: "mods", by: from === "shell" ? "owner" : "agent",
    title: "Allow this mod?", detail: okDetail(m), allowTap: level === 1 ? "always" : "no-passcode", timeoutMs: OK_LIMITS.sheetMs });
  if (!r || r.confirmed !== true) {
    const why = (r && r.reason) || "error";
    if (why === "locked" && !waited) return wait();
    if (why === "cancel") { refused.set(m.id, turn || "-"); lastNo.set(m.id, okDeps.now()); }
    return { ok: false, code: why === "cancel" ? "refused" : why, error: why === "cancel" ? "the owner said Don't allow" : "no OK: " + why };
  }
  // the mod changed while the sheet was up: that is not what the owner saw
  if (!mods.has(m.id) || mods.get(m.id) !== m || hashOf(m) !== hash) return { ok: false, code: "changed", error: "the mod changed while the sheet was up; ask again" };
  m.approved = { hash, at: new Date(okDeps.now()).toISOString(), method: r.method };
  refused.delete(m.id);
  const runs = !unbuilt(m).length;
  if (runs) { m.enabled = true; delete m.suspended; unsuspended(m.id); }
  m.updated = new Date(okDeps.now()).toISOString();
  saveMod(m);
  if (runs) arm([m.id]);
  rebuild();
  return { ok: true, approved: m.approved, enabled: m.enabled, ...(runs ? {} : { note: `allowed, but this phone can't run ${unbuilt(m).join(", ")} parts yet` }) };
}

// ---- the bridge (#271): reads and actions for sandboxed scripts ---------------------------------------------
//
// A sandboxed script can't call the API. Its `mod.get(what)` and `mod.do(action, args)` go by message to the page's
// runtime (shell/ui/mods.js), which posts POST /api/mods/bridge {mod, page, get} or {mod, page, do, args}. Here: the mod
// must be on, have the OK for its current code and target that page; the read or action must be in the hook registry,
// and its permission in the mod's approved permissions. Rate: 120 messages a second per mod (bursts to 240), and
// tighter caps for actions the owner would notice (BRIDGE_CAPS per minute). The server does the work through
// bridgeDeps (server.mjs: the same in-process calls automations use, with the same lock rules); the frame never sees a
// route or the token.
export const BRIDGE_LIMITS = { perSecond: 120, burst: 240 };
export const BRIDGE_CAPS = { notify: 10, ask: 3, toggle: 30, "open-app": 30, navigate: 30, haptic: 120 };
const NAV_VIEWS = ["home", "apps", "settings", "switcher"];
const TOGGLES = ["wifi", "bluetooth", "flashlight", "dnd"];
let bridgeDeps = { read: null, act: null };
export function initBridge(d) { bridgeDeps = { ...bridgeDeps, ...(d || {}) }; }
const buckets = new Map();      // id -> {tokens, at}
const capped = new Map();       // id + "/" + action -> [ms in the last minute]
function takeToken(id, now) {
  const b = buckets.get(id) || { tokens: BRIDGE_LIMITS.burst, at: now };
  b.tokens = Math.min(BRIDGE_LIMITS.burst, b.tokens + ((now - b.at) / 1000) * BRIDGE_LIMITS.perSecond);
  b.at = now;
  buckets.set(id, b);
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}
// The arguments an action takes, cleaned; {error} when they don't fit.
function actionArgs(action, a) {
  a = a && typeof a === "object" ? a : {};
  switch (action) {
    case "open-app": return typeof a.app === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(a.app) ? { app: a.app } : { error: "open-app needs {app}" };
    case "navigate": return NAV_VIEWS.includes(a.view) ? { view: a.view, ...(typeof a.section === "string" && /^[a-z0-9-]{1,40}$/.test(a.section) ? { section: a.section } : {}) } : { error: `navigate needs {view}: ${NAV_VIEWS.join(", ")}` };
    case "haptic": return typeof a.pattern === "string" && /^[a-z-]{1,20}$/.test(a.pattern) ? { pattern: a.pattern } : { pattern: "click" };
    case "toggle": return TOGGLES.includes(a.control) && typeof a.on === "boolean" ? { control: a.control, on: a.on } : { error: `toggle needs {control: ${TOGGLES.join("|")}, on}` };
    case "notify": { const title = clean(a.title, 80), body = clean(a.body, 240); return title || body ? { title, body } : { error: "notify needs {title} or {body}" }; }
    case "ask": { const text = clean(a.text, 300); return text ? { text } : { error: "ask needs {text}" }; }
    default: return {};
  }
}
export async function bridge(b) {
  b = b && typeof b === "object" ? b : {};
  const m = mods.get(String(b.mod || ""));
  if (!m) return { ok: false, code: "no-mod", error: "no such mod" };
  const sp = scriptPart(m);
  if (!sp) return { ok: false, code: "no-script", error: "this mod has no script" };
  if (!m.enabled || isStock()) return { ok: false, code: "off", error: "the mod is off" };
  if (needsOk(m)) return { ok: false, code: "needs-ok", error: "the mod has no OK for this version" };
  if (b.page != null && !reaches(sp.targets, String(b.page))) return { ok: false, code: "page", error: "the mod doesn't run on that page" };
  const now = okDeps.now();
  if (!takeToken(m.id, now)) return { ok: false, code: "rate", error: `at most ${BRIDGE_LIMITS.perSecond} messages a second` };
  if (b.store != null) return storeOp(m, b.store, b.key, b.value);
  if (b.options === true) return { ok: true, value: optionsOf(m) };
  const reg = hooks();
  const isRead = typeof b.get === "string", what = isRead ? b.get : b.do;
  const table = isRead ? reg.reads : reg.actions;
  if (typeof what !== "string" || !table || !Object.hasOwn(table, what)) return { ok: false, code: "unknown", error: `unknown ${isRead ? "read" : "action"} ${JSON.stringify(String(what).slice(0, 30))}` };
  const need = table[what].permission;
  if (need && !sp.permissions.includes(need)) return { ok: false, code: "permission", permission: need, error: `the mod has no ${need} permission` };
  if (isRead) {
    if (what === "time") return { ok: true, value: { iso: new Date(now).toISOString(), ms: now } };
    if (typeof bridgeDeps.read !== "function") return { ok: false, code: "unavailable", error: "reads are not available" };
    const v = await bridgeDeps.read(what, m);
    return v && v.unavailable ? { ok: false, code: "unavailable", error: `${what} can't be read on this phone yet` } : { ok: true, value: v ?? null };
  }
  const args = actionArgs(what, b.args);
  if (args.error) return { ok: false, code: "args", error: args.error };
  const cap = BRIDGE_CAPS[what];
  if (cap) {
    const k = m.id + "/" + what;
    const recent = (capped.get(k) || []).filter((t) => now - t < 60000);
    if (recent.length >= cap) { capped.set(k, recent); return { ok: false, code: "rate", error: `at most ${cap} ${what} a minute` }; }
    recent.push(now);
    capped.set(k, recent);
  }
  if (what === "call-service") return callService(m, b.args && typeof b.args === "object" ? b.args : {});
  if (typeof bridgeDeps.act !== "function") return { ok: false, code: "unavailable", error: "actions are not available" };
  const r = await bridgeDeps.act(what, args, m);
  if (r && r.unavailable) return { ok: false, code: "unavailable", error: `${what} isn't available on this phone yet` };
  return r && r.ok === false ? { ok: false, code: r.code || "failed", error: r.error || "it didn't work" } : { ok: true };
}

// `mod.store` (#273): a mod's own small key-value store, <id>/store.json, at most STORE_LIMIT bytes as JSON, kept
// across restarts and switching off (removed with the mod). {store: "get", key?} (no key: the whole store),
// {store: "set", key, value} (value null or undefined deletes the key).
export const STORE_LIMIT = 64 * 1024;
const storeFile = (id) => path.join(DIR, id, "store.json");
function storeOp(m, op, key, value) {
  let data = {};
  try { const t = fs.readFileSync(storeFile(m.id), "utf8"); const v = JSON.parse(t); if (v && typeof v === "object" && !Array.isArray(v)) data = v; } catch { /* none yet */ }
  if (op === "get") return { ok: true, value: key == null ? data : Object.hasOwn(data, String(key)) ? data[String(key)] : null };
  if (op !== "set") return { ok: false, code: "args", error: "store is get or set" };
  if (typeof key !== "string" || !key || key.length > 100) return { ok: false, code: "args", error: "store.set needs a key (a short string)" };
  if (value === undefined || value === null) delete data[key];
  else data[key] = value;
  const text = JSON.stringify(data);
  if (Buffer.byteLength(text) > STORE_LIMIT) return { ok: false, code: "full", error: `the store holds at most ${STORE_LIMIT / 1024} KB` };
  fs.mkdirSync(path.join(DIR, m.id), { recursive: true, mode: 0o700 });
  writeFileAtomic(storeFile(m.id), text);
  return { ok: true };
}

// ---- faults a mod names (#271): {mod, error} from the page's runtime ------------------------------------------
//
// docs/MODS-V2.md "Faults": a thrown error or an unhandled rejection in a script names its mod. Three inside the watch
// window after that mod changed, or ten in an hour, switch off that mod alone, with its last error as the reason.
export const FAULT_LIMITS = { watch: 3, hour: 10 };
const faults = new Map();       // id -> [ms]
function modFault(b) {
  const m = mods.get(String(b.mod || ""));
  if (!m || !m.enabled || !scriptPart(m)) return { ok: true, counted: false };
  if (b.page != null && !reaches(scriptPart(m).targets, String(b.page))) return { ok: true, counted: false };   // an app can't blame a mod it doesn't run
  const now = okDeps.now();
  const err = clean(b.error, 120) || "an error";
  const list = (faults.get(m.id) || []).filter((t) => now - t < 3600e3);
  list.push(now);
  faults.set(m.id, list);
  console.log(`mods: ${m.id} error${b.page ? " on " + b.page : ""}: ${err}`);
  const w = watch && watch.until > Date.now() && watch.ids.includes(m.id) ? watch : null;
  const inWatch = w ? list.filter((t) => t >= w.at).length : 0;
  if (inWatch >= FAULT_LIMITS.watch || list.length >= FAULT_LIMITS.hour) {
    faults.delete(m.id);
    suspend([m.id], `it kept failing with: ${err}`, { only: true });
    return { ok: true, counted: true, suspended: true };
  }
  return { ok: true, counted: true, count: list.length };
}

// ---- patch mods: built page files (#272, shell/modpatch.mjs) --------------------------------------------
// The enabled patch mods are built onto stock into mods/.built/<path> (and kept in memory), and the file handlers on
// 7777 and the app port serve a built file in place of stock for shell/ui/**, apps/** and theme/** (level A): never in
// the stock look, never for a protected path. ~/phone is never written. Each serve compares the stock file's size and
// mtime with what the build saw and builds again when they differ, so a stale built file is never served over changed
// stock (an OS update, phone-push, an agent's stock edit). A build that changes a file sends the live-reload event for
// it, so the pages that load it reload. Mods that no longer fit are switched off with their reason; a clean rebase is
// kept (and keeps the owner's OK: the change is the same one).
export const STOCK_DIR = process.env.PHONE_MODS_STOCK_DIR || ROOT;   // what the file handlers serve (~/phone on the phone)
const BUILT_DIR = path.join(DIR, ".built");
let built = new Map();          // path -> {body: Buffer, etag, size, mtimeMs, ids}
let builtKey = "", patchV = "";
let building = null, buildAgain = false;
const statOr = (f) => { try { return fs.statSync(f); } catch { return null; } };

function patchMods() { return isStock() ? [] : ordered().filter((m) => m.enabled && patchPart(m) && !unbuilt(m).length); }
// Starts a build when the enabled patch mods changed since the last one; one at a time, a change meanwhile runs one more.
function wantPatches() {
  const key = JSON.stringify(patchMods().map((m) => [m.id, m.updated]));
  if (key === builtKey && !building) return;
  if (building) { buildAgain = true; return; }
  building = buildPatches().catch((e) => console.error(`mods: patch build failed: ${e.message}`)).finally(() => {
    building = null;
    if (buildAgain) { buildAgain = false; wantPatches(); }
  });
}
export const patchesBuilt = async () => { while (building) await building; };

async function buildPatches() {
  const list = patchMods();
  builtKey = JSON.stringify(list.map((m) => [m.id, m.updated]));
  const parts = list.map((m) => ({ id: m.id, name: m.name, ...MP.readPart(path.join(DIR, m.id)) })).filter((x) => x.files);
  // stat before reading: stock that changes during the build then shows as stale at the next serve
  const pre = new Map(parts.flatMap((x) => Object.keys(x.files)).map((f) => [f, statOr(path.join(STOCK_DIR, f))]));
  const r = parts.length ? await MP.build(parts, MP.stockFrom(STOCK_DIR)) : { files: {}, results: {} };
  const off = [];
  for (const [id, res] of Object.entries(r.results)) {
    const m = mods.get(id);
    if (!m) continue;
    if (buildLog && !(res.state === "kept" && buildLog.has(id))) buildLog.set(id, { state: res.state, reason: res.reason });   // a later build keeps what a first one did
    if (res.state === "rebased") {
      const before = hashOf(m), wasOk = m.approved && m.approved.hash === before;
      await MP.commitRebase(path.join(DIR, id), res.files);
      hashes.delete(id);
      m.fitted = { at: new Date().toISOString(), ...(res.restored ? { restored: true } : {}) };
      addHistory(m, { what: "fitted", ...(res.restored ? { restored: true } : {}) });
      if (wasOk) m.approved = { ...m.approved, hash: hashOf(m) };
      saveMod(m);
      console.log(`mods: ${id} fitted to the stock files as they are now${res.restored ? " (its earlier change)" : ""}`);
    } else if (res.state === "absorbed" || res.state === "suspended") off.push([id, res.reason, res.state]);
  }
  // the new set: in memory for serving, on disk for #274/#275 (written to a fresh folder, then swapped in)
  const next = new Map();
  const v = Date.now().toString(36) + crypto.randomBytes(2).toString("hex");
  const stage = BUILT_DIR + ".new";
  fs.rmSync(stage, { recursive: true, force: true });
  for (const [rel, text] of Object.entries(r.files)) {
    const st = pre.get(rel);
    if (!st) continue;
    const body = Buffer.from(text);
    const ids = parts.filter((x) => x.files[rel] && r.results[x.id] && ["kept", "rebased"].includes(r.results[x.id].state)).map((x) => x.id);
    next.set(rel, { body, etag: `"p-${crypto.createHash("sha256").update(body).digest("hex").slice(0, 12)}-${v}"`, size: st.size, mtimeMs: st.mtimeMs, ids });
    fs.mkdirSync(path.dirname(path.join(stage, rel)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(stage, rel), body);
  }
  // what shell/mods-loader.mjs reads at the server's start: each file's stock size and mtime at the build, its mods
  if (next.size) writeFileAtomic(path.join(stage, ".manifest.json"), JSON.stringify({ v, files: Object.fromEntries([...next].map(([rel, e]) =>
    [rel, { size: e.size, mtimeMs: e.mtimeMs, ids: e.ids, sha: crypto.createHash("sha256").update(e.body).digest("hex") }])) }) + "\n");
  const before = readJSON(path.join(BUILT_DIR, ".manifest.json"), null);
  fs.rmSync(BUILT_DIR, { recursive: true, force: true });
  if (next.size) fs.renameSync(stage, BUILT_DIR); else fs.rmSync(stage, { recursive: true, force: true });
  const changed = [...new Set([...built.keys(), ...next.keys()])].filter((p) => !built.get(p) || !next.get(p) || !built.get(p).body.equals(next.get(p).body));
  built = next;
  patchV = v;
  for (const p of changed) if (MP.checkPath(p).level === "A") broadcast({ type: "reload", path: p, mods: true });
  serverPatchCheck();
  launchedCheck(before && before.files || {}, next);
  for (const [id, reason, why] of off) {
    if (why === "absorbed") {
      const m = mods.get(id);
      if (m && m.enabled) { m.enabled = false; m.suspended = { at: new Date().toISOString(), reason, by: "update", absorbed: true }; addHistory(m, { what: "absorbed" }); saveMod(m); console.log(`mods: ${id} absorbed: ${reason}`); rebuild(); }
    } else if (mods.get(id)?.enabled) suspend([id], reason, { only: true, by: "update", quiet: !!buildLog });   // an off one: no stock look
  }
}

// ---- patch mods for the server (#274) ----
// The server's own modules (level B) are not served: shell/mods-loader.mjs lays the built ones over stock when
// phone-server starts. So after a build whose server files differ from what this process loaded (a server patch
// switched on, changed, off, fitted to new stock, or the stock look), phone-server is restarted once things are quiet
// (AGENTS.md rule 8: at the end of the turn; the turn's own scope survives it). The start guard's verdict comes back
// through the loader: the mods it left out are switched off here and the owner is told.
const RESTART_MS = Number(process.env.PHONE_MODS_RESTART_MS) || 15000;
export const serverDeps = { restart: null };   // tests: a function instead of systemctl
let restartT = null, restartWhy = null;
const loader = () => globalThis.__phoneModsLoader || null;
function serverWanted() {
  const out = {};
  for (const [rel, e] of built) if (MP.checkPath(rel).level === "B") out[rel] = crypto.createHash("sha256").update(e.body).digest("hex");
  return out;
}
function serverPatchCheck() {
  const want = serverWanted(), have = (loader() && loader().loaded) || {};
  const same = Object.keys(want).length === Object.keys(have).length && Object.entries(want).every(([k, v]) => have[k] === v);
  if (same) { if (restartT) { clearTimeout(restartT); restartT = null; restartWhy = null; } return; }
  const ids = [...new Set([...built].filter(([rel]) => rel in want).flatMap(([, e]) => e.ids))];
  restartWhy = ids.length ? `server patches from ${ids.join(", ")}` : "server patches off";
  clearTimeout(restartT);
  restartT = setTimeout(restartServer, RESTART_MS);
  restartT.unref?.();
}
function restartServer() {
  restartT = null;
  const why = restartWhy;
  if (serverDeps.restart) return serverDeps.restart(why);
  if (!process.env.INVOCATION_ID) { console.log(`mods: restart phone-server to load ${why} (not under systemd here)`); return; }
  console.log(`mods: restarting phone-server for ${why}`);
  run("systemctl", ["--user", "restart", "phone-server.service"], { timeout: 30000 }).catch(() => {});
}
// GET /api/mods: what the server runs now and whether a restart is coming
export function serverPatches() {
  const l = loader();
  return { loaded: l ? Object.keys(l.loaded || {}) : [], ids: l ? l.ids || [] : [], restart: restartT ? restartWhy : null, ...(launchT.size ? { launchRestart: launchPending() } : {}), ...(l && l.why ? { why: l.why } : {}) };
}
function serverGuard() {
  const l = loader(), fb = l && l.fallback;
  if (!fb || !Array.isArray(fb.ids) || l.guardDone) return;
  l.guardDone = true;
  const ids = fb.ids.filter((id) => mods.get(id)?.enabled);
  if (ids.length) suspend(ids, fb.reason || "the phone's server did not start with it", { only: true, by: "start guard" });
  else console.log(`mods: the start guard left out ${fb.ids.join(", ")}, already off`);
  try { const b = path.join(DIR, "boot.json"), j = readJSON(b, {}); if (j.fallback) { delete j.fallback; writeFileAtomic(b, JSON.stringify(j) + "\n"); } } catch { /* next start */ }
}

// ---- patch mods for launched programs (#275) ----
// Level C files run through bin/phone-launch, which reads the built files when the program starts. A build that
// changes what a launched program would run (compared with the last manifest on disk, so a server start restarts
// nothing) restarts its unit once things are quiet. The launcher's start guard writes mods/boot-c/<path>.json with a
// fallback after two failed starts; launchGuard() switches those mods off, as serverGuard() does for the server.
export const launchDeps = { restart: null };   // tests: a function (unit, why) instead of systemctl
const launchT = new Map();
function launchedCheck(old, next) {
  const units = new Map();   // unit (or "hyprctl" for the compositor's config) -> {name, reload, ids}
  for (const rel of new Set([...Object.keys(old), ...next.keys()])) {
    if (MP.checkPath(rel).level !== "C") continue;
    const all = MP.launchedAll(rel);   // a module can be imported by several programs (#287)
    if (!all.length) continue;
    const a = old[rel] && old[rel].sha, n = next.get(rel), b = n ? crypto.createHash("sha256").update(n.body).digest("hex") : undefined;
    if (a === b) continue;
    for (const by of all) {
      const k = by.unit || by.reload;
      const u = units.get(k) || { name: by.name, reload: by.reload, ids: new Set() };
      for (const id of [...(n ? n.ids : []), ...((old[rel] && old[rel].ids) || [])]) u.ids.add(id);
      units.set(k, u);
    }
  }
  for (const [unit, u] of units) {
    clearTimeout(launchT.get(unit));
    const why = `${u.name}: patches from ${[...u.ids].join(", ") || "none"} changed`;
    const t = setTimeout(() => {
      launchT.delete(unit);
      if (launchDeps.restart) return launchDeps.restart(unit, why);
      if (!process.env.INVOCATION_ID) { console.log(`mods: restart ${unit} for ${why} (not under systemd here)`); return; }
      // the compositor's config is read again in place (#287): a restart would end the owner's session
      if (u.reload === "hyprctl") { console.log(`mods: hyprctl reload for ${why}`); run("hyprctl", ["reload"], { timeout: 15000 }).catch(() => {}); return; }
      console.log(`mods: restarting ${unit} for ${why}`);
      run("systemctl", ["--user", "restart", unit], { timeout: 30000 }).catch(() => {});
    }, RESTART_MS);
    t.unref?.();
    launchT.set(unit, t);
  }
}
// pending restarts of launched programs, for GET /api/mods
export const launchPending = () => [...launchT.keys()];
let launchWatch = null;
export function launchGuard() {
  const dir = path.join(DIR, "boot-c");
  try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return; }
  if (!launchWatch) {
    try {
      let t = null;
      launchWatch = fs.watch(dir, () => { clearTimeout(t); t = setTimeout(launchGuard, 300); t.unref?.(); });
      launchWatch.unref?.();
    } catch { /* checked at the next start */ }
  }
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return; }
  for (const f of names) {
    const file = path.join(dir, f), j = readJSON(file, null), fb = j && j.fallback;
    if (!fb || !Array.isArray(fb.ids)) continue;
    delete j.fallback;
    try { writeFileAtomic(file, JSON.stringify(j) + "\n"); } catch { /* the next look */ }
    const by = MP.launchedBy(String(fb.path || "")), name = by ? by.name : String(fb.path || "a program");
    const ids = fb.ids.filter((id) => mods.get(id)?.enabled);
    if (ids.length) suspend(ids, `${name} did not ${by && by.reload ? "load" : "start"} with it`, { only: true, by: "start guard", program: name });
    else console.log(`mods: the start guard of ${fb.path} left out ${fb.ids.join(", ")}, already off`);
  }
}

// The built file for a path under ~/phone ("shell/ui/app.js"), or null for stock. Waits for a build that is running;
// builds again first when the stock file changed since the build.
export async function patched(rel) {
  if (pendingRun) await pendingRun;        // the check after an update that restarted the server comes first (#276)
  if (!built.size && !building) return null;
  const c = MP.checkPath(String(rel || ""));
  if (!c.ok || c.level !== "A") return null;
  await patchesBuilt();
  for (let i = 0; i < 2; i++) {
    if (isStock() || fs.existsSync(STOCK_FILE)) return null;
    const e = built.get(rel);
    if (!e) return null;
    const st = statOr(path.join(STOCK_DIR, rel));
    if (st && st.size === e.size && st.mtimeMs === e.mtimeMs) return { body: e.body, etag: e.etag, ids: e.ids };
    builtKey = "";                         // stock changed under it: build again before anything is served
    wantPatches();
    await patchesBuilt();
  }
  return null;
}
export const patchVersion = () => patchV;
// The patch mods on a page's files, for safe mode: the page's own files and theme/ (every page loads the theme).
function patchIdsFor(page) {
  const own = page === "overlay" ? /^shell\/ui\/overlay/ : page === "lock" ? /^shell\/ui\/lock/ : APP_TARGET.test(page) ? new RegExp(`^apps/${page.slice(4).replace(/\./g, "\\.")}/`)
    : /^shell\/ui\/(?!overlay|lock)/;
  const ids = new Set();
  for (const m of patchMods()) {
    const r = MP.readPart(path.join(DIR, m.id));
    if (r && Object.keys(r.files).some((f) => own.test(f) || f.startsWith("theme/"))) ids.add(m.id);
  }
  return [...ids];
}

// ---- service mods: a background program per mod (#280, shell/modservice.mjs) -----------------------------------
// A service part runs as the user unit phone-mod-<id> while the mod is on, has the owner's OK for this version and the
// stock look is off; it is stopped otherwise. A crash loop or a memory kill switches that mod off with its reason.
const servicePart = (m) => m.bundle.find((p) => p.kind === "service");
const SERVICE_BACKEND = process.env.PHONE_MODS_SERVICE_BACKEND || (process.platform === "linux" ? "systemd" : "spawn");
const RUN_DIR = process.env.PHONE_MODS_RUN_DIR || process.env.XDG_RUNTIME_DIR || path.join(STATE_DIR, "run");
let svc = null, screenWatch = null;
function services() {
  if (svc) return svc;
  svc = SV.createManager({
    backend: SERVICE_BACKEND === "systemd" ? SV.systemdBackend() : SV.spawnBackend({ restartMs: Number(process.env.PHONE_MODS_SERVICE_RESTART_MS) || undefined }),
    runDir: RUN_DIR, api: process.env.PHONE_API || "http://127.0.0.1:7777", headerFile: HEADER_FILE,
    dataDir: (id) => path.join(DIR, id, "data"), pollMs: Number(process.env.PHONE_MODS_SERVICE_POLL_MS) || undefined,
    onFault: (id, reason) => { console.log(`mods: ${id} background part: ${reason}`); suspend([id], reason, { only: true }); },
  });
  // services without run:background are frozen while the screen is off (or on the always-on display)
  const screenFile = path.join(RUN_DIR, "phone-screen");
  const read = () => { let s = "on"; try { s = fs.readFileSync(screenFile, "utf8").trim(); } catch { /* no file: on */ } svc.screen(s === "on" ? "on" : "off"); };
  if (fs.existsSync(screenFile)) { read(); try { screenWatch = fs.watch(RUN_DIR, (_e, f) => { if (f === "phone-screen") setTimeout(read, 150); }); screenWatch.unref?.(); } catch { /* no watch */ } }
  return svc;
}
function wantedServices() {
  if (isStock()) return [];
  return ordered().filter((m) => m.enabled && servicePart(m) && !needsOk(m)).map((m) => {
    const sp = servicePart(m);
    return { id: m.id, dir: path.join(DIR, m.id, "service"), memoryMB: sp.memoryMB, cpuPercent: sp.cpuPercent,
      background: (sp.permissions || []).includes("run:background"), key: hashOf(m) };
  });
}
function syncServices() {
  const want = wantedServices();
  if (!want.length && !svc && SERVICE_BACKEND !== "systemd") return;   // on the phone the first sync also sweeps leftover units
  services().sync(want).catch((e) => console.error(`mods: services: ${e.message}`));
}
// For tests and the phone's shutdown: wait for the starts and stops asked so far; the fault check now; the screen.
export const servicesSettled = () => (svc ? svc.sync(wantedServices()) : Promise.resolve());
export const serviceCheck = () => (svc ? svc.check() : Promise.resolve());
export const serviceScreen = (state) => services().screen(state);
export const serviceStatus = (id) => (svc ? svc.status(id) : { running: false });
export const stopServices = () => (svc ? svc.stopAll() : Promise.resolve());

function serviceFields(p) {
  const L = SV.SERVICE_LIMITS;
  const int = (v, lo, hi, d) => (Number.isInteger(v) && v >= lo && v <= hi ? v : d);
  return { memoryMB: int(p.memoryMB, L.minMemoryMB, L.maxMemoryMB, L.memoryMB), cpuPercent: int(p.cpuPercent, L.minCpuPercent, L.maxCpuPercent, L.cpuPercent),
    permissions: Array.isArray(p.permissions) ? [...new Set(p.permissions.filter((x) => typeof x === "string" && /^[a-z]+:[a-z0-9.-]{1,40}$/.test(x)))].slice(0, 32) : [] };
}

// POST /api/mods/service (phone-mod make service): {id?, name, description?, files: {rel: text | {base64}}, memoryMB?,
// cpuPercent?, permissions?, enabled?}. Makes a service mod, or replaces the program of one. It runs code as the
// owner's user, so it is saved off until the owner's level 2 OK for this version.
const SERVICE_FILE = /^(?!\.)[A-Za-z0-9._-]{1,80}(?:\/(?!\.)[A-Za-z0-9._-]{1,80}){0,3}$/;
export async function makeService(b) {
  if (!b || typeof b !== "object") return { ok: false, error: "send a JSON object" };
  const old = b.id != null ? mods.get(String(b.id)) : null;
  if (b.id != null && !old) return { ok: false, error: "no mod with that id (leave id out to make a new one)" };
  if (old && (patchPart(old) || unbuilt(old).length)) return { ok: false, error: "a background part can't be added to this mod" };
  const L = SV.SERVICE_LIMITS;
  const entries = b.files && typeof b.files === "object" ? Object.entries(b.files) : [];
  if (!entries.length) return { ok: false, error: "files is required: {\"main.mjs\": \"...\"}" };
  if (entries.length > L.files) return { ok: false, error: `a service has ${L.files} files at most` };
  const files = [];
  let total = 0;
  for (const [rel, v] of entries) {
    if (!SERVICE_FILE.test(rel) || rel.split("/").some((x) => x === "." || x === "..")) return { ok: false, error: `not a plain file name: ${rel.slice(0, 60)}` };
    const buf = typeof v === "string" ? Buffer.from(v) : v && typeof v.base64 === "string" ? Buffer.from(v.base64, "base64") : null;
    if (!buf) return { ok: false, error: `${rel}: give text or {base64}` };
    total += buf.length;
    if (total > L.bytes) return { ok: false, error: `a service is ${L.bytes / 1024 / 1024} MB at most` };
    files.push([rel, buf]);
  }
  const main = files.find(([r]) => ["main.mjs", "main.js", "main.py", "main"].includes(r));
  if (!main) return { ok: false, error: "the program is service/main.mjs, main.js, main.py or an executable main" };
  for (const [rel, buf] of files) {
    if (!/\.(m?js|py|json)$/.test(rel) && rel !== "main") continue;
    const bad = await MP.syntaxCheck(rel, buf.toString("utf8"));
    if (bad) return { ok: false, error: `${rel} does not parse: ${bad}` };
  }
  const name = clean(b.name ?? old?.name, LIMITS.name);
  if (!name) return { ok: false, error: "name is required" };
  if (!old && mods.size >= LIMITS.mods) return { ok: false, error: `at most ${LIMITS.mods} mods; delete some first` };
  const id = old ? old.id : newId(name);
  const now = new Date().toISOString();
  const cb = turnSource() || (b.asked && typeof b.asked === "object" ? b.asked : null);
  const by = cb && (cb.turn || cb.prompt) ? { ...(cb.turn ? { turn: clean(cb.turn, 60) } : {}), ...(cb.prompt ? { prompt: clean(cb.prompt, LIMITS.prompt) } : {}), ...(cb.agent ? { agent: clean(cb.agent, 30) } : {}) } : null;
  const keep = {};
  for (const k of ["approved", "options", "optionDefs", "history", "createdBy", "script"]) if (old && old[k] != null) keep[k] = old[k];
  // the mod's css and script parts stay as they are: a mod can have a look, a script and a background part
  const others = old ? old.bundle.filter((p) => p.kind !== "service") : [];
  const m = { id, name, description: clean(b.description ?? old?.description ?? "", LIMITS.description), enabled: false,
    created: old?.created || now, updated: now, osVersion: await osVersion(), ...keep,
    ...(!keep.createdBy && by ? { createdBy: by } : old && by ? { updatedBy: by } : {}),
    bundle: [...others, { kind: "service", ...serviceFields({ ...(old && servicePart(old) ? servicePart(old) : {}), ...b }) }], css: old && cssPart(old) ? old.css : "" };
  const dir = path.join(DIR, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.rmSync(path.join(dir, "service"), { recursive: true, force: true });
  for (const [rel, buf] of files) {
    const f = path.join(dir, "service", rel);
    fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 });
    fs.writeFileSync(f, buf, { mode: rel === "main" ? 0o700 : 0o600 });
  }
  mods.set(id, m);
  hashes.delete(id);
  const wanted = b.enabled !== false;
  if (wanted && !needsOk(m)) { m.enabled = true; arm([id]); }
  saveMod(m);
  rebuild();
  return { ok: true, mod: view(m), ...(needsOk(m) ? { needsOk: true, okLevel: okLevel(m),
    ...(wanted ? { note: "it runs code, so it is saved switched off: switch it on (mod_toggle) and the owner sees the OK sheet on the phone" } : {}) } : {}) };
}

// ---- making patch mods (#277) ----
// POST /api/mods/patch (phone-mod make patch, mod_save with files or diff): {id?, name, description?, files: [{path,
// changed}] or {path: changed}, or diff: a unified diff, enabled?, dryRun?}. The base of each file is the stock file as
// it is now (STOCK_DIR), so the change is laid on what the phone runs; the paths are checked (shell/modpatch.mjs ALLOW,
// DENY), each changed file is syntax checked, and a trial build with the enabled patch mods finds an overlap before
// anything is saved. A patch is level 2: it is saved switched off until the owner's OK for this version, and a changed
// patch needs the OK again. Page and server files (levels A and B), and native files that bin/phone-launch starts
// (level C, shell/modpatch.mjs LAUNCHED, #275); other native programs' files need a stock change.
// A dry run takes files[].base when given. {checkPaths: [path]} only answers which paths could be patched: [{path, ok, level?, error?}].
const RUNS_LEVELS = ["A", "B"];
function patchPathCheck(p) {
  const c = MP.checkPath(p);
  if (!c.ok) return { path: String(p), ok: false, error: c.error };
  if (!RUNS_LEVELS.includes(c.level) && !(c.level === "C" && MP.launchedBy(c.path))) return { path: c.path, ok: false, level: c.level, error: `${c.path} is a native program's file that this OS doesn't start through its launcher yet` };
  if (!fs.existsSync(path.join(STOCK_DIR, c.path))) return { path: c.path, ok: false, error: `${c.path} is not in the OS: a new file` };
  return { path: c.path, ok: true, level: c.level };
}
const NEEDS_STOCK = "this needs a stock change";
export async function makePatch(b) {
  if (!b || typeof b !== "object") return { ok: false, error: "send a JSON object" };
  if (Array.isArray(b.checkPaths)) return { ok: true, paths: b.checkPaths.slice(0, 200).map((x) => patchPathCheck(String(x))) };
  const old = b.id != null ? mods.get(String(b.id)) : null;
  if (b.id != null && !old) return { ok: false, code: 404, error: "no mod with that id (leave id out to make a new one)" };
  if (old && (!patchPart(old) || old.bundle.length > 1)) return { ok: false, error: "this mod has other parts: a patch mod holds a patch alone" };
  let changed, given = {};
  if (b.diff != null) {
    const r = await MP.applyDiff(String(b.diff), MP.stockFrom(STOCK_DIR));
    if (!r.ok) return r;
    changed = r.files;
  } else if (Array.isArray(b.files)) {
    changed = {};
    for (const f of b.files) { if (!f || typeof f.path !== "string" || typeof f.changed !== "string") return { ok: false, error: "files is [{path, changed}]" }; changed[f.path] = f.changed; if (typeof f.base === "string") given[f.path] = f.base; }
  } else if (b.files && typeof b.files === "object") changed = { ...b.files };
  else return { ok: false, error: "files ([{path, changed}]) or diff is required" };
  const paths = Object.keys(changed);
  if (!paths.length) return { ok: false, error: "a patch needs at least one file" };
  const refused = paths.map(patchPathCheck).filter((x) => !x.ok);
  if (refused.length) return { ok: false, code: "refused-paths", refused, error: refused.map((x) => x.error).join("; ") + "; " + NEEDS_STOCK };
  const pairs = {};
  for (const p of paths) {
    if (typeof changed[p] !== "string") return { ok: false, error: `${p}: changed must be text` };
    // a dry run may name the base (phone-mod make patch --dry-run: the edit is still in the stock file); a save never
    const base = b.dryRun === true && p in given ? given[p] : fs.readFileSync(path.join(STOCK_DIR, p), "utf8");
    if (base === changed[p]) return { ok: false, error: `${p} is the same as stock: nothing to patch` };
    const bad = await MP.syntaxCheck(p, changed[p]);
    if (bad) return { ok: false, error: `${p} does not parse: ${bad}` };
    pairs[p] = { base, changed: changed[p] };
  }
  const name = clean(b.name ?? old?.name, LIMITS.name);
  if (!name) return { ok: false, error: "name is required" };
  // the limits (writePart) and the trial build with the enabled patch mods, in a scratch folder
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "modpatch-new-"));
  try {
    const w = await MP.writePart(scratch, pairs);
    if (!w.ok) return w;
    const others = patchMods().filter((m) => m.id !== old?.id).map((m) => ({ id: m.id, name: m.name, ...MP.readPart(path.join(DIR, m.id)) })).filter((x) => x.files);
    const why = await MP.checkNew({ id: old?.id || "(new)", name, files: pairs }, others, MP.stockFrom(STOCK_DIR));
    if (why) return { ok: false, code: "overlap", error: why };
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  const levels = Object.fromEntries(paths.map((p) => [p, MP.checkPath(p).level]));
  if (b.dryRun === true) return { ok: true, dryRun: true, id: old ? old.id : null, files: paths.sort(), levels, needsOk: true,
    ...(Object.values(levels).includes("B") ? { restart: true } : {}) };
  if (!old && mods.size >= LIMITS.mods) return { ok: false, error: `at most ${LIMITS.mods} mods; delete some first` };
  const id = old ? old.id : newId(name);
  const now = new Date().toISOString();
  const cb = turnSource() || (b.asked && typeof b.asked === "object" ? b.asked : null);
  const by = cb && (cb.turn || cb.prompt) ? { ...(cb.turn ? { turn: clean(cb.turn, 60) } : {}), ...(cb.prompt ? { prompt: clean(cb.prompt, LIMITS.prompt) } : {}), ...(cb.agent ? { agent: clean(cb.agent, 30) } : {}) } : null;
  const keep = {};
  for (const k of ["approved", "options", "optionDefs", "history", "createdBy"]) if (old && old[k] != null) keep[k] = old[k];
  const m = { id, name, description: clean(b.description ?? old?.description ?? "", LIMITS.description), enabled: false,
    created: old?.created || now, updated: now, osVersion: await osVersion(), ...keep,
    ...(!keep.createdBy && by ? { createdBy: by } : old && by ? { updatedBy: by } : {}),
    bundle: [{ kind: "patch" }], css: "" };
  const dir = path.join(DIR, id);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const w = await MP.writePart(dir, pairs);
  if (!w.ok) return w;
  mods.set(id, m);
  hashes.delete(id);
  const wanted = b.enabled !== false;
  if (wanted && !needsOk(m)) { m.enabled = true; unsuspended(id); arm([id]); }
  saveMod(m);
  rebuild();
  return { ok: true, mod: view(m), files: w.files, levels, ...(needsOk(m) ? { needsOk: true, okLevel: okLevel(m),
    ...(wanted ? { note: "it changes the OS's code, so it is saved switched off: switch it on (mod_toggle, phone-mod enable) and the owner sees the OK sheet on the phone" } : {}) } : {}) };
}

// GET /api/mods/<id>/changes (the Mods app, #281): a patch mod's changes file by file, each as a unified diff from the
// stock it was made on (or last fitted to), with its plain name and level.
export async function changesOf(id) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, code: 404, error: "no such mod" };
  const r = patchPart(m) ? MP.readPart(path.join(DIR, m.id)) : null;
  if (!r) return { ok: true, id: m.id, files: [] };
  const files = [];
  for (const [f, x] of Object.entries(r.files).sort(([a], [b]) => a.localeCompare(b))) {
    const diff = await MP.diffOf({ [f]: x });
    const lines = diff.split("\n");
    files.push({ path: f, name: MP.plainName(f), level: MP.checkPath(f).level, diff: diff.length > 64 * 1024 ? diff.slice(0, 64 * 1024) + "\n..." : diff,
      added: lines.filter((l) => l.startsWith("+") && !l.startsWith("+++")).length, removed: lines.filter((l) => l.startsWith("-") && !l.startsWith("---")).length });
  }
  return { ok: true, id: m.id, files };
}

// GET /api/mods/<id>/rebase (phone-mod rebase): a patch mod against stock as it is now, file by file, for repair:
// {state, reason?, files: [{path, plain, base, changed, stock, merged, conflict, fits}]}. merged has git's conflict
// markers where the OS and the mod changed the same lines. Nothing is written.
export async function rebaseInfo(id) {
  const m = mods.get(String(id || ""));
  if (!m) return { ok: false, code: 404, error: "no such mod" };
  if (!patchPart(m)) return { ok: false, error: `${m.id} has no patch part` };
  const part = MP.readPart(path.join(DIR, m.id));
  if (!part) return { ok: false, error: `${m.id} has no patch files` };
  const stock = MP.stockFrom(STOCK_DIR);
  const r = await MP.rebase(part, stock);
  const files = [];
  for (const [p, f] of Object.entries(part.files)) {
    const now = stock(p);
    const ms = now == null ? null : await MP.mergeShow(now, f.base, f.changed);
    files.push({ path: p, plain: MP.plainName(p), base: f.base, changed: f.changed, stock: now, merged: ms ? ms.text : null, conflict: !!(ms && ms.conflict), fits: now === f.base });
  }
  return { ok: true, id: m.id, name: m.name, enabled: m.enabled, state: r.state, ...(r.reason ? { reason: r.reason } : {}),
    ...(m.suspended ? { suspended: m.suspended } : {}), files };
}

// /api/mod/<id>/<rest>: to the mod's service, on its socket. Not the phone's token: the service has its own.
export async function serviceProxy(req, res, p, url) {
  const send = (code, o) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); };
  const mm = /^\/api\/mod\/([a-z0-9][a-z0-9-]{0,47})(\/.*)?$/.exec(p);
  if (!mm) return send(404, { ok: false, error: "not found" });
  const [, id, rest = "/"] = mm;
  const m = mods.get(id);
  if (!m || !servicePart(m)) return send(404, { ok: false, code: "no-service", error: "no mod with a background part by that id" });
  const sock = svc && svc.socket(id);
  if (!sock || !(await SV.waitSocket(sock))) return send(503, { ok: false, code: "not-running", error: `${m.name}'s background part is not running` });
  const parts = [];
  let n = 0;
  for await (const c of req) { n += c.length; if (n > 1 << 20) return send(413, { ok: false, error: "request body too large" }); parts.push(c); }
  try {
    const r = await SV.request(sock, { method: req.method, path: rest + (url && url.search ? url.search : ""), headers: SV.forwardHeaders(req.headers), body: parts.length ? Buffer.concat(parts) : null });
    const h = {};
    for (const k of ["content-type", "cache-control", "etag", "last-modified"]) if (r.headers[k]) h[k] = r.headers[k];
    res.writeHead(r.status || 502, { "Cache-Control": "no-store", ...h, "Content-Length": r.body.length });
    res.end(r.body);
  } catch (e) { send(502, { ok: false, code: "service", error: `${m.name}'s background part did not answer: ${e.message}` }); }
}

// `mod.do("call-service", {path, method?, body?})` from the mod's own script part: one call to its service.
async function callService(m, a) {
  const sock = svc && svc.socket(m.id);
  if (!servicePart(m)) return { ok: false, code: "no-service", error: "this mod has no background part" };
  if (!sock || !(await SV.waitSocket(sock, 1000))) return { ok: false, code: "not-running", error: "the background part is not running" };
  const pth = typeof a.path === "string" && /^\/[\x21-\x7e]{0,200}$/.test(a.path) ? a.path : "/";
  const method = ["GET", "POST", "PUT", "DELETE"].includes(a.method) ? a.method : a.body !== undefined ? "POST" : "GET";
  const body = a.body !== undefined ? JSON.stringify(a.body) : null;
  if (body && body.length > 64 * 1024) return { ok: false, code: "args", error: "the body is over 64 KB" };
  try {
    const r = await SV.request(sock, { method, path: pth, headers: body ? { "Content-Type": "application/json" } : {}, body, timeoutMs: 8000 });
    const text = r.body.toString("utf8").slice(0, 64 * 1024);
    let value = text;
    try { value = JSON.parse(text); } catch { /* text */ }
    return r.status >= 400 ? { ok: false, code: "service", status: r.status, error: typeof value === "object" && value && value.error ? String(value.error).slice(0, 200) : `the service answered ${r.status}` } : { ok: true, value };
  } catch (e) { return { ok: false, code: "service", error: e.message }; }
}

// ---- the mods check after an update (#276, docs/MODS-V2.md "What happens at update time") ----------------------
// afterUpdate({kind: "packages"|"shell"|"undo"|"turn", from, to, restart}) after an install, an undo, or a turn that
// changed a file under a patch mod: 1) every enabled mod is checked again against the rules and the hook registry
// (hooks the registry no longer has are marked, hooksGone); 2) every patch part is rebuilt on the new stock and the
// ones that don't fit go off with their reason; 3) the update watch runs over every enabled mod (ten minutes of
// screen-on time, or one good ready check per page and a steady run per service), and a failure switches off one
// stage at a time: patches, then page scripts and services, then sandboxed scripts, then css; 4) with restart: true it
// only writes mods/pending-check.json, and load() runs the check at the next start before a patched file is served;
// 5) the result {checked, kept, rebased, absorbed, suspended: [{id, name, reason}], line}, and one notification
// when anything went off.
const PENDING_FILE = path.join(DIR, "pending-check.json");
const UPDATE_KINDS = ["packages", "shell", "undo", "turn"];
export const UPDATE_LIMITS = { screenMs: Number(process.env.PHONE_MODS_UPDATE_SCREEN_MS) || 10 * 60 * 1000, maxMs: 24 * 3600 * 1000 };
export const STAGES = ["patches", "page scripts and services", "sandboxed scripts", "css"];
let pendingRun = null, buildLog = null;

export async function afterUpdate(o = {}) {
  o = o && typeof o === "object" ? o : {};
  const info = { kind: UPDATE_KINDS.includes(o.kind) ? o.kind : "packages", from: clean(o.from ?? "", 80), to: clean(o.to ?? "", 80) };
  if (o.restart === true) {
    // written before phone-server (or the phone) restarts: the next start runs the check before serving patches
    ensureDir();
    writeFileAtomic(PENDING_FILE, JSON.stringify({ ...info, at: new Date().toISOString() }) + "\n");
    return { ok: true, pending: true, kind: info.kind };
  }
  if (pendingRun) await pendingRun;
  return runCheck(info);
}
// The check load() started from pending-check.json (tests and server start wait on it).
export const updateChecked = () => pendingRun || Promise.resolve(null);
export const lastUpdateCheck = () => state.lastCheck || null;
// Runs a check that pending-check.json still asks for (shell-update.mjs, when the tool restarted no server): the result, or null.
export function runPending() { if (!pendingRun) startPending(); return updateChecked(); }
function startPending() {
  const pend = readJSON(PENDING_FILE, null);
  if (!pend || typeof pend !== "object") return;
  console.log(`mods: running the check after the ${pend.kind || "update"} that restarted the server`);
  pendingRun = runCheck({ kind: UPDATE_KINDS.includes(pend.kind) ? pend.kind : "packages", from: clean(pend.from ?? "", 80), to: clean(pend.to ?? "", 80), afterRestart: true })
    .then((r) => { fs.rmSync(PENDING_FILE, { force: true }); return r; })
    .catch((e) => { console.error(`mods: the check after the update failed: ${e.message}`); return null; })
    .finally(() => { pendingRun = null; });
}

const scriptPartsOf = (code) => [...new Set([...String(code || "").matchAll(/\bpart\(\s*["'`]([a-z][a-z0-9-]{0,40})["'`]/g)].map((x) => x[1]))].slice(0, 40);
const sentence = (s) => (/[.!?]$/.test(s) ? s : s + ".");
// One mod against the rules and registry as they are now: {reason} to switch it off, else {gone: [hook names]}.
function staticCheck(m, reg) {
  const cp = cssPart(m), sp = scriptPart(m), sv = servicePart(m);
  const t = cp || sp ? checkTargets(targetsOf(m)) : { ok: true };   // patch and service parts have no pages
  if (!t.ok) return { reason: `The update removed a page it changes (${t.error}).` };
  if (cp) { const bad = checkCss(m.css, m.id); if (bad) return { reason: sentence(`It no longer passes the phone's checks after the update: ${bad}`) }; }
  if (sp) {
    const bad = checkScriptText(m.script);
    if (bad) return { reason: sentence(`Its script no longer passes the phone's checks after the update: ${bad}`) };
    if (sp.apiVersion > reg.apiVersion) return { reason: `It was made for mods API ${sp.apiVersion} and the phone now has ${reg.apiVersion}.` };
    const lost = (sp.permissions || []).filter((x) => !Object.hasOwn(reg.permissions || {}, x));
    if (lost.length) return { reason: `The update removed what it uses (${lost.join(", ")}).` };
  }
  if (sv && !SV.programOf(path.join(DIR, m.id, "service"))) return { reason: SV.REASONS.start };
  const targets = targetsOf(m), removed = Array.isArray(reg.removed) ? reg.removed : [];
  const known = (n) => Object.hasOwn(reg.parts || {}, n) || targets.some((x) => APP_TARGET.test(x) && Object.hasOwn(appParts(x.slice(4)), n));
  const gone = [...new Set([...partsOf(m.css), ...scriptPartsOf(m.script)])].filter((n) => removed.some((r) => r && (r.part === n || r.name === n)) || !known(n));
  return { gone };
}

async function runCheck(info) {
  hooksCache = null;                       // a shell update brings a new registry
  const reg = hooks();
  const at = new Date().toISOString();
  const res = { ok: true, kind: info.kind, at, checked: 0, kept: 0, rebased: 0, absorbed: 0, suspended: [], marked: [] };
  updating = info.kind;
  try { return await checkWith(info, reg, at, res); } finally { updating = ""; }
}
async function checkWith(info, reg, at, res) {
  const on = isStock() ? [] : ordered().filter((m) => m.enabled);
  res.checked = on.length;
  const offed = new Map();                 // id -> reason
  // 1) static
  for (const m of on) {
    const r = reg.ok === false ? { gone: [] } : staticCheck(m, reg);
    if (r.reason) { offed.set(m.id, r.reason); continue; }
    if (r.gone.length) { m.hooksGone = r.gone; res.marked.push({ id: m.id, name: m.name, hooks: r.gone }); saveMod(m); }
    else if (m.hooksGone) { delete m.hooksGone; saveMod(m); }
  }
  for (const [id, reason] of offed) suspend([id], reason, { only: true, by: "update", quiet: true });
  // 2) rebase: every patch part on the stock files as they are now, before any is served
  buildLog = new Map();
  builtKey = "";
  wantPatches();
  await patchesBuilt();
  const log = buildLog;
  buildLog = null;
  for (const [id, r] of log) {
    if (r.state === "rebased" && mods.get(id)?.enabled) res.rebased++;
    else if (r.state === "absorbed") res.absorbed++;
    else if (r.state === "suspended") offed.set(id, r.reason);
  }
  for (const m of on) if (m.enabled && !(log.get(m.id) && log.get(m.id).state === "rebased")) { res.kept++; addHistory(m, { what: "kept" }); saveMod(m); }
  res.suspended = [...offed].map(([id, reason]) => ({ id, name: mods.get(id)?.name || id, reason }));
  res.line = lineOf(res);
  state.lastCheck = { ...res, ...(info.from ? { from: info.from } : {}), ...(info.to ? { to: info.to } : {}), ...(info.afterRestart ? { afterRestart: true } : {}), watch: "running" };
  saveState();
  console.log(`mods: after the ${info.kind} update: ${res.line}${res.rebased ? `, ${res.rebased} fitted` : ""}${res.absorbed ? `, ${res.absorbed} now in the OS` : ""}`);
  // 3) the update watch over what is still on
  armUpdate(ordered().filter((m) => m.enabled).map((m) => m.id));
  if (!watch || !watch.update) { state.lastCheck.watch = "none"; saveState(); }
  // 5) one notification for the whole check
  if (res.suspended.length) {
    const n = res.suspended.length;
    postNote({ title: n > 1 ? `${n} mods were turned off after the update` : "A mod was turned off after the update",
      body: res.suspended.slice(0, 4).map((s) => `"${s.name}": ${s.reason}`).join(" ").slice(0, 400) + (n > 4 ? ` And ${n - 4} more.` : "") });
  }
  return res;
}
function lineOf(r) {
  const n = r.suspended.length;
  if (n) return `${n} mod${n > 1 ? "s were" : " was"} turned off: ${r.suspended.map((s) => s.name).join(", ")}. Open Mods`;
  if (!r.checked) return "No mods are on";
  return r.checked === 1 ? "Your mod still works" : `All ${r.checked} mods still work`;
}
const postNote = (o) => {
  const n = { app: "Mods", desktopEntry: "phone-mods", icon: "/apps/mods/icon.png", urgency: "normal", navigate: { view: "app", app: "mods" }, ...o };
  if (typeof okDeps.notify === "function") { try { okDeps.notify(n); } catch { /* the test's */ } return; }
  // loaded when needed: importing notifications.mjs connects to phone-notifyd (and the unit tests have none)
  import("./notifications.mjs").then((x) => x.notify(n)).catch(() => {});
};

// The stage a mod goes off in when the update watch sees a failure: the parts most able to break things first.
export function stageOf(m) {
  if (patchPart(m)) return 0;
  const sp = scriptPart(m);
  if ((sp && sp.access === "page") || servicePart(m)) return 1;
  return sp ? 2 : 3;
}
function screenOn() {
  try { return fs.readFileSync(path.join(RUN_DIR, "phone-screen"), "utf8").trim() === "on"; } catch { return true; }
}
function armUpdate(ids) {
  if (watch) clearTimeout(watch.timer);
  watch = null;
  if (!ids.length || isStock()) return;
  const now = Date.now();
  const pages = new Set(), services = new Set();
  for (const id of ids) {
    const m = mods.get(id);
    for (const t of targetsOf(m)) if (PAGES.includes(t) || APP_TARGET.test(t) || t === "status") pages.add(t);
    if (patchPart(m)) for (const p of PAGES) if (patchIdsFor(p).includes(id)) pages.add(p);
    if (servicePart(m)) services.add(id);
  }
  watch = { ids: [...new Set(ids)], at: now, until: now + UPDATE_LIMITS.maxMs, pid: null, boots: {}, timer: 0,
    update: { screenMs: 0, last: now, pages, good: new Set(), services, steady: new Set(), stage: -1 } };
  shellPid().then((p) => { if (watch && !watch.pid) watch.pid = p; });
  watch.timer = setTimeout(poll, POLL_MS);
}
// A page or program reported healthy in the update watch; the watch ends when all have, or on screen-on time.
function updateGood(page) {
  const w = watch;
  if (!w || !w.update) return;
  w.update.good.add(page);
  updateDone(w);
}
function updateDone(w) {
  const u = w.update;
  const all = (u.pages.size || u.services.size) && [...u.pages].every((p) => u.good.has(p)) && [...u.services].every((id) => u.steady.has(id) || !mods.get(id)?.enabled);
  if (!all && u.screenMs < UPDATE_LIMITS.screenMs) return false;
  clearTimeout(w.timer);
  if (watch === w) watch = null;
  if (state.lastCheck && state.lastCheck.watch === "running") { state.lastCheck.watch = "passed"; saveState(); }
  console.log(`mods: the update watch passed (${all ? "every page and program reported" : "ten minutes of screen time"})`);
  return true;
}
function updateTick(w) {
  const u = w.update, t = Date.now();
  if (screenOn()) u.screenMs += t - u.last;
  u.last = t;
  for (const id of u.services) { const s = serviceStatus(id); if (s.running && !s.restarts && t - Date.parse(s.since) >= POLL_MS) u.steady.add(id); }
  return updateDone(w);
}
// A failure in the update watch: the watched mods that could cause it (cands) go off one stage at a time, and the
// watch goes on over the rest, so the next failure takes the next stage.
function stagedOff(w, cands, reason) {
  const on = [...new Set(cands)].map((id) => mods.get(id)).filter((m) => m && m.enabled && w.ids.includes(m.id));
  if (!on.length) return null;
  const first = Math.min(...on.map(stageOf));
  const hit = on.filter((m) => stageOf(m) === first).map((m) => m.id);
  w.update.stage = first;
  w.update.good.clear();
  w.boots = {};
  w.at = Date.now();                       // the journal is read again from here
  const why = sentence(reason[0].toUpperCase() + reason.slice(1) + " after the update");
  console.log(`mods: update watch: turning off the ${STAGES[first]} first (${hit.join(", ")})`);
  if (state.lastCheck) {
    state.lastCheck.suspended = [...(state.lastCheck.suspended || []), ...hit.map((id) => ({ id, name: mods.get(id).name, reason: why, stage: STAGES[first] }))];
    state.lastCheck.line = lineOf({ ...state.lastCheck, suspended: state.lastCheck.suspended });
  }
  return suspend(hit, why, { only: true, by: "update" });
}
const pageMods = (w, page) => w.ids.filter((id) => { const m = mods.get(id); return m && (targetsOf(m).includes(page) || (patchPart(m) && patchIdsFor(page).includes(id))); });

// ---- safe mode -----------------------------------------------------------------------------------------

let watch = null;   // {ids, at, until, pid, boots, timer}
let patchBoots = { at: 0, boots: {} };   // unclean page starts with patch mods on and no watch running

async function shellPid() {
  const r = await run("systemctl", ["--user", "show", "-p", "MainPID", "--value", "phone-shell"], { timeout: 3000 });
  return r.ok ? r.out.trim() : "";
}

function arm(ids) {
  if (!ids.length || isStock()) return;
  const now = Date.now();
  const prev = watch && watch.until > now ? watch : null;
  // a change during the update watch joins it (its stages cover the new mod too)
  if (prev && prev.update) { prev.ids = [...new Set([...prev.ids, ...ids])]; return; }
  if (prev) clearTimeout(prev.timer);
  // the newest change is the suspect: it replaces the ids of one still being watched (the window starts again)
  watch = { ids: [...new Set(ids)], at: prev ? prev.at : now, until: now + WATCH_MS, pid: prev ? prev.pid : null, boots: {}, timer: 0 };
  shellPid().then((p) => { if (watch && !watch.pid) watch.pid = p; });
  watch.timer = setTimeout(poll, POLL_MS);
}

function reschedule(w) { if (watch === w) { clearTimeout(w.timer); w.timer = setTimeout(poll, POLL_MS); } }
// Tests: one watch round now ({update: {...}} while an update watch runs).
export async function watchTick() { if (watch) { clearTimeout(watch.timer); await poll(); } return watchInfo(); }
export function watchInfo() {
  const w = watch && watch.until > Date.now() ? watch : null;
  if (!w) return null;
  return { ids: [...w.ids], ...(w.update ? { update: { screenMs: w.update.screenMs, pages: [...w.update.pages], good: [...w.update.good], stage: w.update.stage } } : {}) };
}

async function poll() {
  const w = watch;
  if (!w) return;
  if (isStock()) { watch = null; return; }
  const pid = await shellPid();
  if (w.pid && pid && pid !== w.pid && pid !== "0") {
    if (w.update) { w.pid = pid; stagedOff(w, w.ids, "the home screen restarted"); return reschedule(w); }
    return suspend(w.ids, "the home screen restarted right after it changed");
  }
  const since = "@" + Math.floor(w.at / 1000);
  const r = await run("journalctl", ["--user", "-u", "phone-shell", "--since", since, "-q", "-o", "cat", "--no-pager",
    "-g", "web process ended|watchdog: hang|page scripts did not start"], { timeout: 5000 });
  if (r.ok && r.out.trim()) {
    const line = r.out.trim().split("\n")[0].slice(0, 80);
    if (w.update) { stagedOff(w, w.ids, `the home screen stopped responding (${line})`); return reschedule(w); }
    return suspend(w.ids, "the home screen stopped responding right after it changed (" + line + ")");
  }
  if (watch !== w) return;
  if (w.update) { if (!updateTick(w)) w.timer = setTimeout(poll, POLL_MS); return; }
  if (Date.now() < w.until) w.timer = setTimeout(poll, POLL_MS);
  else watch = null;
}

// An app's ready check (theme/app-kit.js, #267): {page: "app:<id>", v, ok, problems}. The app's body, header and tab
// bar were shown with its mods sheet off and gone with it on: the css mods for that app go off (only those: the
// shell pages and other apps keep theirs), the ones changed in the watch window first when there are any.
// The status bar over apps (#268, phone-shell.py) reports the same way with page "status": a GTK parse error in its
// sheet or a bar taller than its zone; v is the sheet's version line.
function appHealth(b) {
  if (isStock()) return { ok: true, stock: true };
  const page = b.page, name = page === "status" ? "the status bar over apps" : `the ${page.slice(4)} app`;
  if (b.ok !== false || (b.v && b.v !== (page === "status" ? statusV : version))) {
    if (b.ok === true && watch && watch.update) updateGood(page);
    return { ok: true, v: version };
  }
  if (watch && watch.update && stagedOff(watch, pageMods(watch, page), page === "status" ? "the status bar over apps could not draw it" : `parts of ${name} disappeared`)) return { ok: true, v: version };
  const pp = page === "status" ? [] : patchIdsFor(page);   // patch mods on the app's files go first (#272)
  const on = pp.length ? pp : ordered().filter((m) => m.enabled && cssPart(m) && reaches(cssPart(m).targets, page)).map((m) => m.id);
  const w = watch && watch.until > Date.now() ? watch : null;
  const recent = w && !pp.length ? on.filter((id) => w.ids.includes(id)) : [];
  const ids = recent.length ? recent : on;
  if (!ids.length) return { ok: true, v: version };
  const probs = Array.isArray(b.problems) ? b.problems.slice(0, 5).map((x) => clean(x, 60)).join(", ") : "";
  if (probs) console.log(`mods: ${page} ready check failed: ${probs}`);
  suspend(ids, page === "status" ? "the status bar over apps could not draw it" : `parts of ${name} disappeared`, { only: true });
  return { ok: true, suspended: ids };
}

// A page's report (shell/ui/mods.js): {page, boot:true} when it starts, {page, ok, v, problems} after a sheet loads.
export function health(b) {
  if (b && typeof b.mod === "string" && b.error != null) return isStock() ? { ok: true, stock: true } : modFault(b);
  if (typeof b?.page === "string" && (APP_TARGET.test(b.page) || b.page === "status")) return appHealth(b);
  const page = PAGES.includes(b?.page) ? b.page : null;
  if (!page) return { ok: false, error: "bad page" };
  if (isStock()) return { ok: true, stock: true };
  const w = watch && watch.until > Date.now() ? watch : null;
  if (b.boot === true) {
    // only a start after a page that went without pagehide (a crash, not a reload on purpose: mods.js `unclean`)
    if (b.unclean === true && (w || patchIdsFor(page).length)) {
      const k = w || (patchBoots.at > Date.now() - WATCH_MS ? patchBoots : (patchBoots = { at: Date.now(), boots: {} }));
      k.boots[page] = (k.boots[page] || 0) + 1;
      const pp = patchIdsFor(page);
      if (k.boots[page] >= 2 && w && w.update && stagedOff(w, pageMods(w, page), `the ${page === "home" ? "home screen" : page === "lock" ? "lock screen" : "notification shade"} kept restarting`)) return { ok: true, v: version };
      if (k.boots[page] >= 2) { k.boots[page] = 0; suspend(pp.length ? pp : w.ids, `the ${page === "home" ? "home screen" : page === "lock" ? "lock screen" : "notification shade"} kept restarting`, pp.length ? { only: true } : {}); }
    }
    return { ok: true, v: version };
  }
  if (b.ok === true && b.v === version && w && w.update) updateGood(page);
  if (b.ok === false && (!b.v || b.v === version) && w && w.update && stagedOff(w, pageMods(w, page), `parts of the ${page === "home" ? "home screen" : page === "lock" ? "lock screen" : "notification shade"} disappeared`)) return { ok: true, v: version };
  if (b.ok === false && (!b.v || b.v === version)) {
    const probs = Array.isArray(b.problems) ? b.problems.slice(0, 5).map((x) => clean(x, 60)).join(", ") : "";
    // the mods changed in the watch window; with none, every mod on that page (css is the only stage there is yet:
    // docs/MODS-V2.md "Safe mode in v2" goes patch, page scripts, sandboxed scripts, then css)
    const pp = patchIdsFor(page);     // patch mods on the page's files go first (#272)
    const ids = pp.length ? pp : w ? w.ids : ordered().filter((m) => m.enabled && targetsOf(m).includes(page)).map((m) => m.id);
    if (probs) console.log(`mods: ${page} ready check failed: ${probs}`);
    suspend(ids, `parts of the ${page === "home" ? "home screen" : page === "lock" ? "lock screen" : "notification shade"} disappeared`, pp.length ? { only: true } : {});
  }
  return { ok: true, v: version };
}

// Switches off the named mods and only those; the others stay on. The stock look comes on only when no mod could be
// named (opts.stock forces it). state.suspended keeps the last stop for the Mods app: {at, reason, ids, names, stock}.
export function suspend(ids, reason, opts = {}) {
  // a fault one mod named (opts.only) leaves the watch on the others running
  if (watch && opts.only && watch.ids.some((x) => !ids.includes(x))) watch.ids = watch.ids.filter((x) => !ids.includes(x));
  else if (watch) { clearTimeout(watch.timer); watch = null; }
  const hit = [...new Set(ids)].map((id) => mods.get(id)).filter((m) => m && m.enabled);
  const at = new Date().toISOString();
  const by = opts.by || "safe mode";
  for (const m of hit) { m.enabled = false; m.suspended = { at, reason, by, ...(opts.program ? { program: opts.program } : {}) }; addHistory(m, { what: "off", reason, by }); saveMod(m); }
  const stock = opts.stock === true || !hit.length;
  if (stock) state.stock = true;
  state.suspended = { at, reason, ids: hit.map((m) => m.id), names: hit.map((m) => m.name), stock };
  saveState();
  rebuild();
  const names = hit.map((m) => `"${m.name}"`).join(", ");
  console.log(`mods: safe mode: ${hit.map((m) => m.id).join(",") || "(none)"} off${stock ? ", stock look on" : ""}: ${reason}`);
  const body = !hit.length ? `The phone went back to the stock look: ${reason}.`
    : `${names} ${hit.length > 1 ? "were" : "was"} switched off${stock ? " and the phone went back to the stock look" : ""}: ${reason}.${stock || ordered().every((m) => !m.enabled) ? "" : " Your other mods are still on."}`;
  if (!opts.quiet) postNote({ title: hit.length > 1 ? "Mods turned off" : hit.length ? "Mod turned off" : "Mods paused", body });
  return { ok: true, suspended: state.suspended, stock: isStock() };
}

// ---- routes --------------------------------------------------------------------------------------------

//   GET  /api/mods                       list (no css), stock switch, last safe-mode stop
//   GET  /api/mods/<id>                  one mod with its css
//   POST /api/mods                       create, or update with id: {id?, name, description?, css, targets?, enabled?, createdBy?}
//   POST /api/mods/<id>/enable           {enabled: true|false}
//   POST /api/mods/<id>/delete
//   POST /api/mods/<id>/duplicate        a switched-off copy
//   GET  /api/mods/export[?id=a,b][&request=1]  one JSON blob (format 2, #282); POST /api/mods/export {ids?, save:true,
//                                        withRequest?} writes it to ~/Downloads. request: keep the owner's request text
//   POST /api/mods/import                the blob (or {blob, only?: [index], enable?}); v2 refuses a bad mod alone
//   POST /api/mods/import/preview        {blob}: what an import would make, nothing saved
//   POST /api/mods/stock                 {on: true|false}: "Use stock look"
//   POST /api/mods/health                page reports (shell/ui/mods.js); {mod, error, page?}: a script's fault
//   POST /api/mods/bridge                {mod, page, get} or {mod, page, do, args}: a sandboxed script's read or action;
//                                        {mod, store: "get"|"set", key, value}: its store; {mod, options: true}
//   GET  /mods/<page>.js?level=sandbox|page   the approved, enabled script mods for a page (token free, serveCss)
//   POST /api/mods/suspend               {ids?, reason?, stock?}: safe mode by hand (tests, an agent that sees a broken screen)
//   POST /api/mods/<id>/ok                ask the owner's OK for a mod that runs code: the phone's own pages only
//                                        (ctx.from "shell", server.mjs); an agent switches the mod on instead
//   GET  /api/mods/hooks[?page=P]        the hook registry (shell/mods-hooks.json), whole or for one page
//   POST /api/mods/patch                a patch mod: {id?, name, files: [{path, changed}] | diff, enabled?, dryRun?} or {checkPaths}
//   GET  /api/mods/<id>/rebase           a patch mod against stock now, with conflict markers, for repair
//   GET  /api/mods/<id>/changes          a patch mod's changes per file as diffs (the Mods app)
//   GET  /api/mods/<id>/assets           its asset files; POST {path, data (base64)} adds one, {path, delete:true} removes it
//   POST /api/mods/<id>/options          {values: {option: value}} (null resets one) or {reset: true}: the owner's values (#284)
export async function handle(p, method, body, url, ctx = {}) {
  if (p !== "/api/mods" && !p.startsWith("/api/mods/")) return undefined;
  const b = body || {};
  if (p === "/api/mods") return method === "POST" ? save(b) : list();
  if (p === "/api/mods/stock") return method === "POST" ? setStock(b.on === true) : { ok: true, stock: isStock(), forced };
  if (p === "/api/mods/health" && method === "POST") return health(b);
  if (p === "/api/mods/hooks") return hooks(url?.searchParams.get("page"));
  if (p === "/api/mods/bridge") return method === "POST" ? bridge(b) : { ok: false, error: "use POST" };
  if (p === "/api/mods/export") {
    const ids = method === "POST" ? (Array.isArray(b.ids) ? b.ids.map(String) : null) : (url?.searchParams.get("id") || "").split(",").filter(Boolean);
    const o = { withRequest: method === "POST" ? b.withRequest === true : url?.searchParams.get("request") === "1" };
    return method === "POST" && b.save ? exportFile(ids, o) : exportBlob(ids, o);
  }
  if (p === "/api/mods/import" && method === "POST") return importBlob(b);
  if (p === "/api/mods/import/preview" && method === "POST") return previewBlob(b);
  if (p === "/api/mods/backup" && method === "POST") {
    return MB.createBackup({ modsDir: DIR, appsDir: USER_APPS_DIR, outPath: typeof b.path === "string" ? b.path : undefined,
      includeApps: b.includeApps !== false, osVersion: await osVersion() });
  }
  if (p === "/api/mods/backup/inspect" && method === "POST") return MB.inspectBackup(b.path);
  if (p === "/api/mods/backup/restore" && method === "POST") {
    const info = await MB.inspectBackup(b.path);
    if (!info.ok) return info;
    if (typeof okDeps.confirm === "function") {
      if (okDeps.isLocked()) return { ok: false, code: "locked", error: "unlock the phone to restore a backup" };
      const c = await okDeps.confirm({ reason: `Restore ${info.mods.length} mod${info.mods.length === 1 ? "" : "s"} and ${info.apps.length} app${info.apps.length === 1 ? "" : "s"} from backup`, level: 2 });
      if (!c || c.confirmed !== true) return { ok: false, code: "refused", error: "the owner did not confirm restoring the backup" };
    }
    return MB.restoreBackup(b.path, { modsDir: DIR, appsDir: USER_APPS_DIR, stockAppsDir: APPS_DIR,
      restoreMods: b.mods !== false, restoreApps: b.apps !== false, reloadMods: load, afterUpdate });
  }
  if (p === "/api/mods/service" && method === "POST") return makeService(b);
  if (p === "/api/mods/patch" && method === "POST") return makePatch(b);
  if (p === "/api/mods/after-update" && method === "POST") return afterUpdate(b);
  if (p === "/api/mods/update-check") return { ok: true, check: lastUpdateCheck(), watch: watchInfo() };
  if (p === "/api/mods/service-event" && method === "POST") {
    // a service's message to its own script part (mod.on("service", fn)): {mod, data}
    const sm = mods.get(String(b.mod || ""));
    if (!sm || !servicePart(sm) || !sm.enabled || isStock()) return { ok: false, code: "off", error: "no running service mod by that id" };
    const data = b.data === undefined ? null : b.data;
    if (JSON.stringify(data).length > 16 * 1024) return { ok: false, error: "data is over 16 KB" };
    broadcast({ type: "mod-service", id: sm.id, data });
    return { ok: true };
  }
  if (p === "/api/mods/suspend" && method === "POST") {
    const ids = Array.isArray(b.ids) ? b.ids.map(String) : ordered().filter((m) => m.enabled).map((m) => m.id);
    return suspend(ids, clean(b.reason, 120) || "turned off by hand", { stock: b.stock === true, by: "hand" });
  }
  const m = /^\/api\/mods\/([a-z0-9-]+)(?:\/(enable|delete|duplicate|assets|ok|service|rebase|changes|options))?$/.exec(p);
  if (!m) return { ok: false, error: "unknown mods route" };
  const [, id, act] = m;
  if (!act) return method === "POST" ? save({ ...b, id }) : get(id);
  if (act === "ok") {
    if (method !== "POST") return { ok: false, error: "use POST" };
    if (ctx.from !== "shell") return { ok: false, code: "shell-only", error: "only the phone's own screens ask for a mod's OK; switch the mod on and the owner sees the sheet" };
    return requestOk(id, { from: "shell" });
  }
  if (act === "rebase") return rebaseInfo(id);
  if (act === "changes") return changesOf(id);
  if (act === "service") return mods.has(id) ? { ok: true, id, service: serviceStatus(id) } : { ok: false, code: 404, error: "no such mod" };
  if (act === "assets") return method === "POST" ? putAsset(id, b) : mods.has(id) ? { ok: true, id, assets: assets(id) } : { ok: false, code: 404, error: "no such mod" };
  if (method !== "POST") return { ok: false, error: "use POST" };
  if (act === "enable") return setEnabled(id, b.enabled !== false);
  if (act === "options") return setOptions(id, b);
  if (act === "delete") return remove(id);
  return duplicate(id);
}

try { load(); } catch (e) { console.error(`mods: ${e.message}`); }
if (forced) console.log("mods: starting in the stock look (STOCK file or PHONE_MODS=off)");
