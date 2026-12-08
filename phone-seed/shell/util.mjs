// Shared helpers for the phone shell server modules.

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { pipeline } from "node:stream";

export const HOME = os.homedir();
export const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
export const PHONE_DIR = fs.existsSync(path.join(HOME, "phone")) ? path.join(HOME, "phone") : ROOT;
export const STATE_DIR = path.join(HOME, ".local/share/phone");
fs.mkdirSync(STATE_DIR, { recursive: true });
// User-owned and agent-created apps live outside ~/phone so they survive OS updates, turn undos and adopt.
export const USER_APPS_DIR = process.env.PHONE_USER_APPS_DIR || path.join(STATE_DIR, "apps");
export const SETTINGS_FILE = path.join(STATE_DIR, "settings.json");

// Resolve an app folder by id: stock (stockRoot/<id>) wins over user-owned (USER_APPS_DIR/<id>), so a user app can
// never shadow a built-in app. Returns { id, dir, userOwned } or null.
export function resolveAppDir(id, stockRoot = path.join(ROOT, "apps")) {
  const safe = path.basename(String(id || ""));
  if (!safe || safe !== String(id || "") || !/^[a-z0-9][a-z0-9._-]{0,62}$/i.test(safe)) return null;
  const stock = path.join(stockRoot, safe);
  if (fs.existsSync(path.join(stock, "manifest.json"))) return { id: safe, dir: stock, userOwned: false };
  const user = path.join(USER_APPS_DIR, safe);
  if (fs.existsSync(path.join(user, "manifest.json"))) return { id: safe, dir: user, userOwned: true };
  return null;
}

// All app folders across stock and USER_APPS_DIR, deduplicated (stock wins) and sorted by id.
export function allAppDirs(stockRoot = path.join(ROOT, "apps")) {
  const seen = new Map();
  for (const [root, userOwned] of [[stockRoot, false], [USER_APPS_DIR, true]]) {
    let ids = [];
    try { ids = fs.readdirSync(root); } catch { continue; }
    for (const id of ids) {
      if (seen.has(id) || id.startsWith(".")) continue;
      const dir = path.join(root, id);
      if (fs.existsSync(path.join(dir, "manifest.json"))) seen.set(id, { id, dir, userOwned });
    }
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export const SHIM_DIR = "/usr/local/lib/phone-agent/bin";
export const OPEN_URL = "/usr/local/bin/phone-open-url";

// Environment for agents, helpers and login flows.
export const ENV = {
  ...process.env,
  PATH: `${SHIM_DIR}:${HOME}/.local/bin:/usr/local/bin:/usr/bin:/bin`,
  HOME,
  BROWSER: OPEN_URL,
  PHONE_API: "http://127.0.0.1:7777",
};

// Per-boot API token (2026-10-31): phone-server writes it at start to $XDG_RUNTIME_DIR/phone-api-token (tmpfs, mode 600,
// gone at a reboot; a server restart keeps it). Every caller sends it as the X-Phone-Token header (apiHeaders); the
// shell's own pages carry it as the phone_token cookie, which phone-shell.py and phone-locker.py put in their WebKit
// sessions. A sandboxed app (Flatpak) can reach 127.0.0.1:7777 but cannot read the file. docs/API.md "Token".
export const TOKEN_FILE = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`, "phone-api-token");
export function apiToken() {
  try { return fs.readFileSync(TOKEN_FILE, "utf8").trim(); } catch { return ""; }
}
// The same as a header line for curl -H @FILE, so the token never sits in a command line (/proc/PID/cmdline is
// readable by every user).
export const HEADER_FILE = path.join(path.dirname(TOKEN_FILE), "phone-api-header");
const writePrivate = (f, text) => {
  const tmp = `${f}.${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, f);
};
export function ensureApiToken() {
  let t = apiToken();
  if (!/^[0-9a-f]{64}$/.test(t)) { t = crypto.randomBytes(32).toString("hex"); writePrivate(TOKEN_FILE, t + "\n"); }
  let h = ""; try { h = fs.readFileSync(HEADER_FILE, "utf8"); } catch { /* none yet */ }
  if (h !== `X-Phone-Token: ${t}\n`) writePrivate(HEADER_FILE, `X-Phone-Token: ${t}\n`);
  return t;
}
export const apiHeaders = (h = {}) => { const t = apiToken(); return t ? { ...h, "X-Phone-Token": t } : h; };

export const readJSON = (f, dflt) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return dflt; } };
// Atomic (#132): a new file next to the old one, flushed to disk, then renamed over it, so a reset mid-write leaves the
// old file or the new one, never an empty or half-written one (the phone hard-resets; a plain writeFileSync truncates
// first). Keeps the old file's mode; a symlink's target is replaced, not the link. The temporary name ends in .tmp,
// which the server's live-reload watcher skips. Throws like writeFileSync.
export function writeFileAtomic(f, data, mode) {
  let target = f;
  try { target = fs.realpathSync(f); } catch { /* new file */ }
  if (mode == null) { try { mode = fs.statSync(target).mode & 0o777; } catch { mode = 0o644; } }
  const tmp = `${target}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, "w", mode);
    try { fs.writeFileSync(fd, data); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, target);
  } catch (e) { try { fs.unlinkSync(tmp); } catch { /* not made */ } throw e; }
}
export const writeJSON = (f, v) => writeFileAtomic(f, JSON.stringify(v, null, 1));
// A file as a response body (#132). stream.pipeline closes the file when the request is aborted (every video seek
// ends one) and turns a read error (the file removed between stat and open) into a closed response instead of an
// uncaught exception; .pipe() did neither. Headers are the caller's. Returns res, as .pipe(res) did.
export function sendFile(res, file, opts) {
  pipeline(fs.createReadStream(file, opts), res, () => { /* aborted or unreadable: the response is closed */ });
  return res;
}
export const readText = (f) => { try { return fs.readFileSync(f, "utf8").trim(); } catch { return null; } };
export const exists = (f) => { try { fs.accessSync(f); return true; } catch { return false; } };

// shell/idled.py dims the screen to a quarter for its last 8 s before the timeout and keeps the level it had in
// phone-idle-dim, restored on the next input. Brightness is that level while the file is there: read as the
// dimmed one, a script restored 19% for 76% (2026-10-22), and a level set meanwhile was lost at the undim.
export const RUN_DIR = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
const DIM_FILE = path.join(RUN_DIR, "phone-idle-dim");
export function dimmedFrom() {
  const t = readText(DIM_FILE);
  return t && /^\d+$/.test(t) ? Number(t) : null;
}
// A level set while dimmed becomes the one restored, and the activity it is ends the dim (idled undims at once).
export function setWhileDimmed(level) {
  if (dimmedFrom() == null) return false;
  try {
    fs.writeFileSync(DIM_FILE, `${level}\n`);
    fs.writeFileSync(path.join(RUN_DIR, "phone-activity"), String(Date.now()));
  } catch { return false; }
  return true;
}

// Settings shared by all modules (selected agent, appearance, sessions).
export const settings = readJSON(SETTINGS_FILE, { agent: "claude" });
// Atomic: a new file, flushed to disk, then renamed over the old one, so a reset mid-write never leaves a
// half-written or empty settings.json (it holds the Home Screen layout, agents, appearance).
export function saveSettings() {
  const tmp = SETTINGS_FILE + ".tmp";
  try {
    const fd = fs.openSync(tmp, "w");
    try { fs.writeSync(fd, JSON.stringify(settings, null, 1)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, SETTINGS_FILE);
  } catch (e) { console.error(`settings: ${e.message}`); }
}

// SSE broadcast. server.mjs registers the sender.
let sender = () => {};
export const setBroadcast = (fn) => { sender = fn; };
export const broadcast = (ev) => { if (startsMotion(ev)) refreshSoon(); sender(ev); };

// Events after which a page starts a motion with no finger on the screen: the shade, a banner, the volume or
// brightness HUD, the charging toast, the assistant's fade in and out. shell/idled.py raises the panel from its idle
// 60 Hz on phone-refresh-soon (refreshgov.Governor.soon), here 20 to 30 ms before the page asks for its first frame:
// the switch delays the next vblank by 9 to 27 ms, so the page's own hint made that frame later (issue #581).
const startsMotion = (ev) => ev.type === "tray" || ev.type === "hud" || (ev.type === "notification" && ev.banner) ||
  (ev.type === "charger" && ev.plugged) || (ev.type === "assistant" && (ev.state === "idle" || (ev.state === "listening" && ev.trigger)));
let soonAt = 0;
function refreshSoon() {
  const now = Date.now();
  if (now - soonAt < 300) return;          // the last hint (0.6 s) still covers it
  soonAt = now;
  try { fs.writeFileSync(path.join(RUN_DIR, "phone-refresh-soon"), "0.60"); } catch { /* no runtime dir */ }
}

// Async execFile that never throws: resolves {ok, out, err, code}.
// Error text comes from stderr only, so argv (which may hold secrets) is never echoed.
export function run(cmd, args = [], opts = {}) {
  const { timeout = 8000, env = ENV, input, cwd } = opts;
  return new Promise((resolve) => {
    const child = execFile(cmd, args, { env, timeout, cwd, maxBuffer: 4 << 20 }, (err, out, errOut) => {
      resolve({
        ok: !err,
        out: String(out || "").trim(),
        err: String(errOut || "").trim(),
        code: err ? (typeof err.code === "number" ? err.code : -1) : 0,
      });
    });
    if (input != null) child.stdin.end(input); 
  });
}

export function which(bin, pathVar = ENV.PATH) {
  return pathVar.split(":").some((d) => {
    try { fs.accessSync(path.join(d, bin), fs.constants.X_OK); return true; } catch { return false; }
  });
}

export const stripAnsi = (s) => s
  .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
  .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
  .replace(/\x1b[()][0-9A-Za-z]/g, "")
  .replace(/\x1b[=>78cMDEH]/g, "");
