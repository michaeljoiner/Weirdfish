// Browsers, web apps on the home screen, and the Apps grid listing.
//
//   apps()                    manifests in apps/ plus launchable .desktop entries (the grid)
//   openBrowser(url?)         focus the one browser window, or start it (/api/open target browser|url)
//   openWebapp(id) / openDesktop(id) / openManifestApp(id)
//   handle(p, method, body)   /api/browser, /api/webapps/inspect, /api/webapps/add
//   removeApp(id)             /api/apps/remove
//
// Default browser: "phone", our own (docs/BROWSER.md): Chromium with one shared profile for the
// browser and every web app (one login for everything). Tabs are popup windows of the extension in
// config/chromium-webapp (no Chromium UI, real phone width); the phone's own bar, tab grid and
// menu are drawn by its native host bar.py (gtk4-layer-shell). Chosen with POST /api/browser {id}, which also sets the
// http, https and text/html handlers; with nothing chosen, the first installed of phone,
// chromium. Web apps run as Chromium --app windows of the same
// profile (manifest "shared": true); older manifests keep a profile of their own.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import { spawn, execFile, execFileSync } from "node:child_process";
import { ROOT, PHONE_DIR, HOME, STATE_DIR, USER_APPS_DIR, resolveAppDir, allAppDirs, ENV, readJSON, writeJSON, run as runCmd, settings, saveSettings, which, broadcast } from "./util.mjs";
import { desktopIndex, cleanExec } from "./icons.mjs";
import { noteLaunch } from "./background.mjs";
import { safeFetch } from "./safefetch.mjs";
import { ask as memdAsk } from "./memory.mjs";
import { chromiumScale, setDefaultZoom } from "./chromium-scale.mjs";

const HYPR = path.join(PHONE_DIR, "bin/hypr");
const APPS_DIR = path.join(ROOT, "apps");
const TMP_DIR = path.join(STATE_DIR, "webapp-tmp");
const PROFILES = path.join(STATE_DIR, "webapps");
const USER_APPS = path.join(HOME, ".local/share/applications");
// The installed Chromium's major version, read once at server start from pacman's local database (a directory read,
// no process): the user agent strings below name it, so after a pacman update the string and the client hints
// (which always tell the real build) agree. They disagreed for weeks with a hardcoded 150 and 153 while 156 ran,
// which gets "update your browser" notices and sign-in distrust (#151). The server restarts with every update push.
function chromiumMajor() {
  try {
    for (const d of fs.readdirSync("/var/lib/pacman/local")) {
      const m = /^chromium-(\d+)\.\d/.exec(d);
      if (m) return m[1];
    }
  } catch { /* not Arch */ }
  return "156";
}
const CHROME_MAJOR = chromiumMajor();
const MOBILE_UA = `Mozilla/5.0 (Linux; Android 14; OnePlus 10T) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROME_MAJOR}.0.0.0 Mobile Safari/537.36`;

// ---- browsers --------------------------------------------------------------------

// class: the Wayland app id of the main window (hyprctl clients). `url(u)` is the command for
// "open this address"; running instances reuse their window. `app(...)` is the standalone, chrome-less mode used for web apps.
export const BROWSERS = {
  chromium: { id: "chromium", name: "Chromium", bin: "chromium", class: "chromium", iconName: "chromium", desktop: "chromium.desktop",
    open: (u) => (u ? ["chromium", u] : ["chromium"]), openNew: (u) => ["chromium", "--new-window", u], appMode: true },
  // Ours: Chromium with the phone's own UI and one profile shared with every web app. Opening goes
  // through openPhoneBrowser(): the bar's socket when it runs, else a start through browserCommand().
  // class: the tab windows (popups of the extension, see BROWSER_CLASS). iconName: Chromium's own icon from the system theme (#345); the Chromium tile itself is hidden.
  phone: { id: "phone", name: "Browser", bin: "chromium", class: "chrome-oagpnekhgaaicffknadfoiebfffcegak-Default", iconName: "chromium",
    desktop: "phone-browser.desktop", appMode: true, own: true },
};
const ORDER = ["phone", "chromium"];
const installed = (b) => !!which(BROWSERS[b].bin) && (b !== "phone" || fs.existsSync(path.join(PHONE_DIR, "config/chromium-webapp/bar.py")));

export function defaultBrowser() {
  const want = settings.browser;
  if (want && BROWSERS[want] && installed(want)) return BROWSERS[want];
  return BROWSERS[ORDER.find(installed) || "chromium"];
}

// POSIX single quotes: the command line runs under sh -c (bin/hypr exec, bin/app-run), so nothing
// in an argument may expand. JSON.stringify gave double quotes, where $(...) and backticks still
// ran: a shared link like https://youtube.com/?$(cmd) executed cmd (security review 2026-10-16).
const quote = (argv) => argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : "'" + String(a).replace(/'/g, "'\\''") + "'")).join(" ");

// Open a native window detached from the server, on its own workspace (bin/hypr exec).
// `id` names the app's scope (app-<id>-<pid>.scope under app.slice, see bin/app-run).
function launchCmd(cmd, id) {
  noteLaunch();
  spawn(HYPR, ["exec", ...(id ? ["--id", id] : []), cmd], { env: ENV, detached: true, stdio: "ignore" }).unref();
}
// ---- start at the tap (task #29, media lane 2026-11-03) ----------------------------------
// The home page asks for a native app at the tap with the launch motion's delay (440 ms: the icon grows to the
// full screen first). Before, nothing started until the delay was over, so every cold open paid the grow and then
// the app's whole start. launchEarly starts the app at once on a new workspace in the background ("empty silent")
// and brings it in when the grow ends: a one-shot window.open hook in Hyprland notes the app's workspace when its
// window maps; at `at` the switch goes there (a cut under the layer, as for a running app), or the hook switches as
// soon as the window maps if it is later than that. shell/motion.py waits for that switch before the layer goes.
// A cancel before `at` (a home swipe, /api/open/cancel) closes the window when it maps and stops the app's new
// scope. Only for apps whose window class is known (the hook matches it), everything else starts as before.
// Lua goes through Hyprland's request socket ("eval", as phone-shell.py hypr_lua): no hyprctl or bin/hypr spawn.
const WS_OFF = 'hl.animation({ leaf = "workspaces", enabled = false })';
const WS_ANIM = 'hl.animation({ leaf = "workspaces", enabled = true, speed = 2.2, bezier = "phone", style = "fade" })';   // phone-shell.py WS_ANIM
const RUN_DIR = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
const luaStr = (s) => '"' + String(s).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";
const sleepUntil = async (at) => { const l = at - Date.now(); if (l > 0) await new Promise((r) => setTimeout(r, l)); };

function hyprSocket() {
  let sig = process.env.HYPRLAND_INSTANCE_SIGNATURE;
  const base = path.join(RUN_DIR, "hypr");
  if (!sig) {   // the newest instance, as bin/hypr does (the server can start before the session)
    try {
      sig = fs.readdirSync(base).map((d) => [d, fs.statSync(path.join(base, d)).mtimeMs]).sort((a, b) => b[1] - a[1])[0]?.[0];
    } catch { sig = null; }
  }
  return sig ? path.join(base, sig, ".socket.sock") : null;
}
// Hyprland's answer ("ok", or "error: ..."), "" when the socket is not there or does not answer in a second.
function hyprEval(code) {
  return new Promise((resolve) => {
    const p = hyprSocket();
    if (!p) return resolve("");
    let out = "", done = false;
    const end = () => { if (!done) { done = true; s.destroy(); resolve(out); } };
    const s = net.createConnection(p);
    s.setTimeout(1000, end);
    s.on("error", end);
    s.on("close", end);
    s.on("connect", () => s.write("eval " + code));
    s.on("data", (d) => { out += d; });
  });
}

// bin/app-run's scope name for --id ID, and its command files (app-NAME-PID.cmd) of that app
const scopeName = (id) => (String(id).replace(/[^A-Za-z0-9_.:-]/g, "-").slice(0, 60) || "app");
function appCmdFiles(id) {
  const pre = `app-${scopeName(id)}-`;
  try { return new Set(fs.readdirSync(path.join(RUN_DIR, "phone-apps")).filter((f) => f.startsWith(pre) && f.endsWith(".cmd"))); }
  catch { return new Set(); }
}
function stopNewScopes(id, before) {
  for (const f of appCmdFiles(id)) {
    if (before.has(f)) continue;
    const unit = f.slice(0, -4);
    spawn("systemctl", ["--user", "stop", unit + ".scope"], { env: ENV, detached: true, stdio: "ignore" }).unref();
    console.log(`launch: ${unit} stopped (its launch was taken back)`);
  }
}

let earlySeq = 0;
const earlyLive = new Map();   // key -> {id, before, state: "wait" | "in"}
export async function launchEarly(cmd, id, cls, at, check) {
  const key = "e" + (++earlySeq), K = luaStr(key);
  const want = String(cls).toLowerCase();
  const run = path.join(PHONE_DIR, "bin/app-run");
  const full = fs.existsSync(run) ? `${run} --id ${shq(id)} -c ${shq(cmd)}` : cmd;
  const cut = (ws) => `${WS_OFF} hl.dispatch(hl.dsp.focus({ workspace = ${ws} })) hl.timer(function() ${WS_ANIM} end, { timeout = 450, type = "oneshot" })`;
  const before = appCmdFiles(id);
  const r = await hyprEval(
    // a cancelled launch of the same app still waiting to close its window must not close this one's
    `(function() PHONE_EO = PHONE_EO or {} for _, o in pairs(PHONE_EO) do if o.cls == ${luaStr(want)} and o.kill then o.off() end end ` +
    `local e = { cls = ${luaStr(want)} } PHONE_EO[${K}] = e ` +
    `e.off = function() if e.sub then e.sub:remove() e.sub = nil end if e.timer then e.timer:set_enabled(false) e.timer = nil end PHONE_EO[${K}] = nil end ` +
    `e.sub = hl.on("window.open", function(w) ` +
      `if not (w and w.workspace and string.sub(string.lower(w.class or ""), 1, ${want.length}) == ${luaStr(want)}) then return end ` +
      `if e.kill then hl.dispatch(hl.dsp.window.close({ window = "address:" .. tostring(w.address) })) e.off() return end ` +
      `if e.go then e.shown = true ${cut("w.workspace.id")} e.off() elseif not e.ws then e.ws = w.workspace.id e.addr = w.address end end) ` +
    `e.timer = hl.timer(function() e.off() end, { timeout = 8000, type = "oneshot" }) ` +
    `hl.dispatch(hl.dsp.exec_cmd(${luaStr(full)}, { workspace = "empty silent" })) end)()`);
  if (!r.startsWith("ok")) {   // no socket or no such Lua: the old way, after the grow
    console.log(`launch: start at the tap failed for ${id} (${(r || "no answer").slice(0, 120)}), started after the grow`);
    await sleepUntil(at);
    check();
    launchCmd(cmd, id);
    return;
  }
  noteLaunch();
  const live = { id, before, state: "wait" };
  earlyLive.set(key, live);
  setTimeout(() => earlyLive.delete(key), 15000);
  await sleepUntil(at);
  try { check(); } catch (e) {
    earlyLive.delete(key);
    // its window closes now if it has mapped (and the hook goes), else when it maps (once; the hook's timer ends it)
    await hyprEval(`(function() local e = PHONE_EO and PHONE_EO[${K}] if not e then return end e.kill = true ` +
      `if e.addr then hl.dispatch(hl.dsp.window.close({ window = "address:" .. tostring(e.addr) })) e.off() end end)()`);
    stopNewScopes(id, before);
    setTimeout(() => stopNewScopes(id, before), 1500);   // an app-run that had not written its file yet
    throw e;
  }
  live.state = "in";
  await hyprEval(`(function() local e = PHONE_EO and PHONE_EO[${K}] if not e then return end ` +
    `if e.ws then e.shown = true ${cut("e.ws")} e.off() else e.go = true end end)()`);
}
// Cached apps (#88): Player closes into the hidden workspace special:cached instead of quitting (apps/player). An open
// moves its window back to a new workspace and follows it, as a cut under the launch motion (a warm open).
export const CACHED_WS = "special:cached";
export const isCached = (c) => String(c?.workspace?.name || "").startsWith(CACHED_WS);
// No "ok" from the eval (no socket, a 1 s timeout, a Lua error): the same move through bin/hypr (hyprctl dispatch),
// without the cut, so the app still comes in instead of the layer waiting out its deadline over a hidden window.
export async function uncacheWindow(addr) {
  const move = `hl.dsp.window.move({ workspace = "empty", window = ${luaStr("address:" + addr)}, follow = true })`;
  const r = await hyprEval(`(function() ${WS_OFF} hl.dispatch(${move}) ` +
    `hl.timer(function() ${WS_ANIM} end, { timeout = 450, type = "oneshot" }) end)()`);
  if (r.startsWith("ok")) return true;
  console.log(`uncache: eval failed for ${addr} (${(r || "no answer").slice(0, 120)}), plain move`);
  return new Promise((resolve) => execFile(HYPR, [move], { env: ENV, timeout: 3000 }, (e) => resolve(!e)));
}

// /api/open/cancel after the grow: an app whose window has not mapped yet has it closed when it does (one that is
// already in stays in the background, as before; the launches still waiting throw OpenCancelled in launchEarly).
export function cancelEarly() {
  for (const [key, l] of earlyLive) {
    if (l.state !== "in") continue;
    hyprEval(`(function() local e = PHONE_EO and PHONE_EO[${luaStr(key)}] if e and not e.shown then e.kill = true e.go = false end end)()`);
  }
}

// Start a program in an existing session without a new workspace (a second window of a running app).
function spawnDirect(argv) {
  noteLaunch();
  spawn(argv[0], argv.slice(1), { env: ENV, detached: true, stdio: "ignore" }).unref();
}

// focus(cls) is server.mjs focusClass: true when a window of that class was focused.
export async function openBrowser(focus, url, early = null) {
  if (url) {
    const hit = webappForUrl(url);
    if (hit) return openWebapp(focus, hit.id, hit.m, hit.url);
  }
  const b = defaultBrowser();
  if (b.id === "phone") {
    ensureBrowserFiles();
    await thawBrowser();
    if (early && !url) {
      if (await early.focusNow(b.class)) return { ok: true, browser: b.id, class: b.class };
      if (await barCommand({ front: true })) {
        await early.focusNow(b.class);
        return { ok: true, browser: b.id, class: b.class };
      }
      const start = "file://" + path.join(PHONE_DIR, "config/chromium-webapp/start.html") + "#";
      await early.start(quote(browserCommand([`--app=${start}`])), "phone-browser", b.class);
      return { ok: true, browser: b.id, class: b.class };
    }
    const running = await focus(b.class);
    if (url || !running) await openPhoneBrowser(url || "");
    return { ok: true, browser: b.id, class: b.class };
  }
  const running = await focus(b.class);
  if (url) {
    if (running) {
      spawnDirect(b.open(url));                     // single instance: opens a tab in the window
    }
    else launchCmd(quote(b.openNew(url)), b.class);
  } else if (!running) launchCmd(quote(b.open("")), b.class);
  return { ok: true, browser: b.id, class: b.class };
}

// ---- helpers ----------------------------------------------------------------------

const slug = (s) => String(s).toLowerCase().normalize("NFKD").replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 28) || "app";
const sha = (s) => crypto.createHash("sha1").update(s).digest("hex");
const inside = (base, f) => path.resolve(f).startsWith(path.resolve(base) + path.sep);

// Chromium --app windows: no tab strip, no toolbar, no URL bar, just the page (docs/BROWSER.md).
// The real binary, not /usr/bin/chromium: that launcher adds config/chromium-flags.conf, whose
// --force-device-scale-factor=0.68 is only there for the browser window (its toolbar does not fit
// in 360 px). An app window has no toolbar, so it runs at the output scale and pages get their
// phone layout at 360 CSS px. One profile per app (PROFILES/<id>/chromium): own logins, own
// process tree, own scope, so phone-memd freezes each app on its own.
const CHROMIUM_BIN = fs.existsSync("/usr/lib/chromium/chromium") ? "/usr/lib/chromium/chromium" : "chromium";
// The extension Chromium loads is a copy of config/chromium-webapp built here, because a profile
// keeps the extension's service worker it registered first: Chromium registers it again only when the
// manifest version changes, and registering the same script URL again keeps the old script (Service
// Worker spec, Register). So the copy names the worker after a hash of the files (bg-<hash>.js, which
// takes over at once: skipWaiting in bg.js) and takes its version from the same hash. Every change
// to the extension then reaches every profile at the next browser start. Native hosts and start.html
// stay in config/chromium-webapp. Falls back to the source folder if the copy cannot be written.
const EXT_SRC = path.join(PHONE_DIR, "config/chromium-webapp");
const EXT_DIR = path.join(STATE_DIR, "browser/extension");
const EXT_SKIP = new Set(["bar-host", "bar.py", "open-host", "migrate-logins", "start.html", "manifest.json", "bg.js"]);
function buildExtension() {
  try {
    const names = fs.readdirSync(EXT_SRC).filter((n) => !EXT_SKIP.has(n) && !n.startsWith(".") && fs.statSync(path.join(EXT_SRC, n)).isFile()).sort();
    const h = crypto.createHash("sha256");
    for (const n of [...names, "bg.js", "manifest.json"]) h.update(n + "\0").update(fs.readFileSync(path.join(EXT_SRC, n)));
    const hash = h.digest("hex");
    const stamp = path.join(EXT_DIR, ".source-hash");
    try { if (fs.readFileSync(stamp, "utf8") === hash) return EXT_DIR; } catch { /* first build or changed */ }
    const tmp = EXT_DIR + ".new";
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const n of names) fs.copyFileSync(path.join(EXT_SRC, n), path.join(tmp, n));
    const worker = `bg-${hash.slice(0, 12)}.js`;
    fs.copyFileSync(path.join(EXT_SRC, "bg.js"), path.join(tmp, worker));
    const m = JSON.parse(fs.readFileSync(path.join(EXT_SRC, "manifest.json"), "utf8"));
    const [major = "2", minor = "0"] = String(m.version || "2.0").split(".");
    m.version = `${major}.${minor}.${parseInt(hash.slice(0, 4), 16)}`;
    m.background = { ...(m.background || {}), service_worker: worker };
    fs.writeFileSync(path.join(tmp, "manifest.json"), JSON.stringify(m, null, 2) + "\n");
    fs.writeFileSync(path.join(tmp, ".source-hash"), hash);
    fs.rmSync(EXT_DIR, { recursive: true, force: true });
    fs.renameSync(tmp, EXT_DIR);
    return EXT_DIR;
  } catch (e) {
    console.error("browser extension copy:", e.message);
    return EXT_SRC;
  }
}
const EXT_LOAD = buildExtension();
const CHROME_UA = MOBILE_UA;      // what pages see; bg.js builds the desktop one ("Desktop site") the same way
// AcceleratedVideoDecoder: Chromium's V4L2 decoder on the iris codec (/dev/video-dec0), off by default in
// builds without VA-API; the codec powers off 3 s after the last video (docs/VIDEO.md, docs/BROWSER.md).
// GPU process sandbox (docs/BROWSER.md "Sandbox", issue #330): --gpu-sandbox-start-early starts it before Mesa creates
// its threads, and the preload shim lets Mesa and the V4L2 decoder work inside it. The flag only goes with the shim: without it
// the GPU process would fall back to software GL.
const GPU_SHIM = "/usr/local/lib/phone-gpu-preinit.so";
const GPU_SANDBOX = fs.existsSync(GPU_SHIM);
const GPU_ENV = GPU_SANDBOX ? [`LD_PRELOAD=${GPU_SHIM}`] : [];
// Chromium's stderr goes to the journal (`journalctl --user -t chromium`): launches are detached with their
// output dropped, so a crash left only an unsymbolized core and never its FATAL or Wayland error line
// (2026-10-27, issue #604). systemd-cat execs Chromium, so the pid and the app scope stay the same.
const CHROMIUM_LOG = fs.existsSync("/usr/bin/systemd-cat") ? ["systemd-cat", "-t", "chromium", "--level-prefix=false"] : [];
// Site isolation as Chrome on Android does it, not desktop Chromium's process per site: desktop gives every
// cross-site frame (each ad) its own renderer, so one ad-heavy page ran 44 to 84 renderers. Android isolates
// the sites you sign in to (password or OAuth) and pages that ask for it (COOP); every other frame shares its
// page's renderer. Measured 2026-10-27 (tools/browser/pagecost.mjs, six sites): renderers 114 to 13, PSS 4155 to
// 3153 MB, Drudge 1068 to 712 MB, weather.com 1461 to 870 MB, CPU the same (docs/BROWSER.md, issue #603).
const SITE_ISOLATION = ["--disable-site-isolation-trials"];
// Cameras: the CAMSS /dev/video nodes are raw sensor feeds that only libcamera can drive, so Chromium's V4L2 capture
// finds no camera (getUserMedia NotFoundError). WebRtcPipeWireCamera makes it ask the xdg camera portal and take
// the libcamera cameras WirePlumber offers through PipeWire (docs/BROWSER.md "Camera", issue #402).
const CHROMIUM_APP_FLAGS = [
  "--ozone-platform=wayland", "--enable-wayland-ime", "--wayland-text-input-version=3",
  // Touch-sized buttons and rows in Chromium's own dialogs, bubbles and menus (#70; the desktop launcher has had it
  // since the start, config/chromium-flags.conf).
  "--top-chrome-touch-ui=enabled",
  "--touch-events=enabled", "--enable-features=OverlayScrollbar,WaylandFractionalScaleV1,AcceleratedVideoDecoder,NetworkServiceSandbox,SiteIsolationForPasswordSites,SiteIsolationForOAuthSites,WebRtcPipeWireCamera,BackForwardCache,SmoothScrolling",
  ...SITE_ISOLATION,
  // No --force-dark-mode (#151): it kept pages and web apps dark on the light themes. Chromium follows the xdg portal's
  // color-scheme instead, which appearance.mjs sets with every theme change (gsettings color-scheme).
  "--ignore-gpu-blocklist", "--enable-gpu-rasterization",
  "--no-first-run", "--no-default-browser-check", "--password-store=basic",
  "--hide-crash-restore-bubble", "--noerrdialogs", `--user-agent=${CHROME_UA}`,
  `--load-extension=${EXT_LOAD}`,
  ...(GPU_SANDBOX ? ["--gpu-sandbox-start-early"] : []),
];
// The browser and the shared web apps: one profile, one process tree (docs/BROWSER.md). Every
// launch carries the same flags and CHROME_DESKTOP, because whichever starts first sets them for
// all (later launches are handed to the running process). CHROME_DESKTOP names the .desktop file
// Chromium reports for notifications (desktop-entry phone-browser) and gives the browser window
// its app id. Fake fullscreen (hypr rule "phone-browser", set by bar.py and hypr/hyprland.lua)
// hides Chromium's desktop toolbar; --app windows have none.
export const BROWSER_PROFILE = path.join(STATE_DIR, "browser/chromium");
const BROWSER_CLASS = "chrome-oagpnekhgaaicffknadfoiebfffcegak-Default";   // tab windows: popups of the extension
export const BROWSER_TAB_CLASS = BROWSER_CLASS;                                // server.mjs: one switcher card for all tabs
// OptimizationGuideOnDeviceModel off (2026-11-25): about 11 min after every start desktop Chromium launched its
// on-device model service (Gemini Nano's runner) to rate the hardware; here it fails ("Error loading backend" in the
// journal) and its utility process stayed, 22 MB PSS for nothing. Chrome on Android does not run it.
const BROWSER_FLAGS = [...CHROMIUM_APP_FLAGS, "--disable-features=MediaRouter,OptimizationGuideOnDeviceModel", "--pull-to-refresh=1"];
const BAR_SOCK = path.join(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid()}`, "phone-browser.sock");
// Room for Chromium's own 448 dip dialogs (#70, shell/chromium-scale.mjs, docs/BROWSER.md "Chromium's own dialogs"):
// a UI scale that leaves the window 456 dip, and the profile's default page zoom set so pages stay as they were.
// Read at each launch (the panel's logical width from Hyprland, the text factor from GTK, as Chromium reads them);
// kept for 15 s, since one tap can build several commands. Both go together: the switch here, the zoom in the profile.
// #80: the two reads were execFileSync (up to 1 s each, the whole server blocked) on every launch 15 s after the last.
// Now a stale value is served at once and refreshed in the background; the blocking read is left only for the first
// launch before the start-up read has answered and for the launch right after Display size or Text size changed.
let scaleAt = 0, scaleKey = "", scaleNow = chromiumScale(0, 0), scaleBusy = null;
const SCALE_OPTS = { env: ENV, timeout: 1000, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] };
const scaleSettingsKey = () => `${settings.displayScale ?? ""}|${settings.appearance?.text ?? ""}`;
function scaleFrom(monitorsJson, textOut) {
  let w = 1080 / Number(settings.displayScale || 2.4), text = Number(settings.appearance?.text ?? 1);
  try {
    const l = JSON.parse(monitorsJson);
    const m = l.find((x) => /^DSI/.test(x.name)) || l[0];
    if (m && m.scale > 0) w = Math.min(m.width, m.height) / m.scale;
  } catch { /* no compositor: the saved Display size */ }
  const t = Number(textOut);
  if (textOut != null && t > 0) text = t;
  return chromiumScale(w, text);
}
const execOut = (cmd, args) => new Promise((resolve) => {
  try { execFile(cmd, args, SCALE_OPTS, (err, out) => resolve(err ? null : out)); } catch { resolve(null); }
});
function refreshScale() {
  if (scaleBusy) return scaleBusy;
  const key = scaleSettingsKey();
  scaleBusy = Promise.all([execOut("hyprctl", ["-j", "monitors"]),
    execOut("gsettings", ["get", "org.gnome.desktop.interface", "text-scaling-factor"])])
    .then(([mon, text]) => {
      if (key !== scaleSettingsKey()) return;         // the settings moved meanwhile: the next launch reads again
      scaleNow = scaleFrom(mon, text); scaleAt = Date.now(); scaleKey = key;
    })
    .finally(() => { scaleBusy = null; });
  return scaleBusy;
}
export function uiScale() {
  if (scaleAt && scaleKey === scaleSettingsKey()) {
    if (Date.now() - scaleAt >= 15000) refreshScale().catch(() => {});
    return scaleNow;
  }
  const sync = (cmd, args) => { try { return execFileSync(cmd, args, SCALE_OPTS); } catch { return null; } };
  scaleNow = scaleFrom(sync("hyprctl", ["-j", "monitors"]), sync("gsettings", ["get", "org.gnome.desktop.interface", "text-scaling-factor"]));
  scaleAt = Date.now(); scaleKey = scaleSettingsKey();
  return scaleNow;
}
export const _refreshScale = refreshScale;     // tests
refreshScale().catch(() => {});                // so the first launch after a server start does not block
function scaleFlags(profile) {
  const s = uiScale();
  setDefaultZoom(profile, s.zoomLevel);
  return s.flags;
}
export function browserCommand(args) {
  return [...CHROMIUM_LOG, "env", "CHROME_DESKTOP=phone-browser.desktop", ...GPU_ENV, CHROMIUM_BIN, ...BROWSER_FLAGS, ...scaleFlags(BROWSER_PROFILE), `--user-data-dir=${BROWSER_PROFILE}`, ...args];
}
// One line to the bar (config/chromium-webapp/bar.py) while the browser runs; false if it is not there.
export function barCommand(cmd) {      // also shell/agentuse.mjs (the browser page snapshot)
  return new Promise((resolve) => {
    let done = false;
    const end = (v) => { if (!done) { done = true; resolve(v); try { c.destroy(); } catch { /* closed */ } } };
    const c = net.createConnection(BAR_SOCK, () => c.write(JSON.stringify(cmd) + "\n"));
    c.on("data", (d) => end(String(d).startsWith("ok")));
    c.on("error", () => end(false));
    c.setTimeout(1500, () => end(false));
  });
}
// The shared browser's process (or a per-app Chromium profile) when it runs (its SingletonLock names it), thawed.
// phone-memd freezes it when none of its windows is on screen; a frozen browser cannot take a new tab, app window,
// or D-Bus notification click, and Chromium's process singleton then kills it as hung (seen 2026-10-17: every tab
// lost). So every hand-off to a running browser thaws it first and waits for phone-memd's answer.
export async function thawBrowser(profileDir = BROWSER_PROFILE) {
  let pid = 0;
  try { pid = Number(fs.readlinkSync(path.join(profileDir, "SingletonLock")).split("-").pop()); } catch { return false; }
  let unit = "";
  try { unit = (fs.readFileSync(`/proc/${pid}/cgroup`, "utf8").match(/^0::(.*)$/m) || [])[1] || ""; } catch { return false; }
  if (!/^\/.*\/app-[^/]+\.scope$/.test(unit)) return true;          // running, not in an app scope (not frozen by memd)
  await memdAsk({ cmd: "thaw", target: unit.split("/").pop() }, 1500).catch(() => null);
  return true;
}
export async function thawWebapp(id) {
  const loc = resolveAppDir(id, APPS_DIR);
  const m = loc ? readJSON(path.join(loc.dir, "manifest.json"), null) : null;
  if (!m || m.type !== "webapp" || m.browser !== "chromium") return false;
  return thawBrowser(m.shared ? BROWSER_PROFILE : path.join(PROFILES, loc.id, "chromium"));
}
// Open url as a tab (or bring the browser to the front with ""): through the bar when the browser
// runs; else start it (or, running without its bar yet, hand it) the start page, which the
// extension turns into the first tab (config/chromium-webapp/start.html).
async function openPhoneBrowser(url) {
  ensureBrowserFiles();
  await thawBrowser();
  if (await barCommand(url ? { open: url } : { front: true })) return;
  const start = "file://" + path.join(PHONE_DIR, "config/chromium-webapp/start.html") + "#" + encodeURIComponent(url);
  launchCmd(quote(browserCommand([`--app=${start}`])), "phone-browser");
}
// The extension (config/chromium-webapp) talks to two native messaging hosts, registered per
// profile here (Chromium reads <user-data-dir>/NativeMessagingHosts/ on Linux): phone.open_url
// (open-host: links an app window opens, download notifications) and, in the shared profile,
// phone.browser (bar.py: the browser's bar, tab grid and menu).
const EXT_ID = "oagpnekhgaaicffknadfoiebfffcegak";            // from the "key" in its manifest.json
function ensureNativeHost(profileDir, withBar = false) {
  const dir = path.join(profileDir, "NativeMessagingHosts");
  const hosts = [["phone.open_url", "Open a link on the phone (phone-open-url)", "open-host"]];
  if (withBar) hosts.push(["phone.browser", "The phone browser's bar (bar.py)", "bar-host"]);
  for (const [name, description, exe] of hosts) {
    const file = path.join(dir, name + ".json");
    const want = JSON.stringify({ name, description, path: path.join(PHONE_DIR, "config/chromium-webapp", exe), type: "stdio",
      allowed_origins: [`chrome-extension://${EXT_ID}/`] }, null, 1) + "\n";
    try { if (fs.readFileSync(file, "utf8") === want) continue; } catch { /* new */ }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, want);
  }
}
// The shared profile's hosts and the hidden phone-browser.desktop: the default handler for links
// (bin/phone-browser posts them to /api/open), and the name and icon of the browser window in the

// One argument of a desktop entry's Exec key: quoted, with the characters the spec reserves inside quotes escaped,
// then the string-value escaping (a backslash doubles again) and field codes (% -> %%). A URL with a space, a quote,
// "$" or "`" stays one argument and runs nothing.
const execArg = (a) => ('"' + String(a).replace(/[\\"`$]/g, (c) => "\\" + c) + '"').replace(/\\/g, "\\\\").replace(/%/g, "%%");
// switcher (StartupWMClass). Cheap when nothing changed.
function ensureBrowserFiles() {
  buildExtension();                       // a pushed change to config/chromium-webapp, picked up at the next start
  ensureNativeHost(BROWSER_PROFILE, true);
  const desktop = [
    "[Desktop Entry]", "Type=Application", "Name=Browser", "Comment=Web browser",
    `Exec=${path.join(PHONE_DIR, "bin/phone-browser")} %u`, "NoDisplay=true", "Terminal=false",
    "MimeType=text/html;x-scheme-handler/http;x-scheme-handler/https;", `StartupWMClass=${BROWSER_CLASS}`,
    "Icon=chromium", "",
  ].join("\n");
  const cmdFile = path.join(path.dirname(BROWSER_PROFILE), "command");     // bin/phone-browser without the server
  const cmd = quote(browserCommand([])) + "\n";
  try { if (fs.readFileSync(cmdFile, "utf8") !== cmd) throw 0; } catch { fs.mkdirSync(path.dirname(cmdFile), { recursive: true }); fs.writeFileSync(cmdFile, cmd); }
  const file = path.join(USER_APPS, "phone-browser.desktop");
  const hideChromium = "[Desktop Entry]\nType=Application\nName=Chromium\nNoDisplay=true\n";
  const hideFile = path.join(USER_APPS, "chromium.desktop");
  let changed = false;
  fs.mkdirSync(USER_APPS, { recursive: true });
  try { if (fs.readFileSync(file, "utf8") !== desktop) throw 0; } catch { fs.writeFileSync(file, desktop); changed = true; }
  try { if (fs.readFileSync(hideFile, "utf8") !== hideChromium) throw 0; } catch { fs.writeFileSync(hideFile, hideChromium); changed = true; }
  if (changed) desktopIndex(true);
}
// The Wayland app id Chromium gives an --app=URL window: "chrome-" + host + "_" + path with "/"
// turned into "_", then "-" + the profile directory ("Default"). Seen on the phone:
// --app=https://m.youtube.com/ -> chrome-m.youtube.com__-Default.
export function chromeAppId(url) {
  try { const u = new URL(url); return `chrome-${u.hostname}_${u.pathname.replace(/\//g, "_")}-Default`; }
  catch { return "chromium"; }
}
export function webappHost(url) {
  try { return new URL(url).hostname.toLowerCase().replace(/^(www|m|mobile)\./, ""); }
  catch { return ""; }
}
// True when a Hyprland window class belongs to this Chromium web app (either its start URL class or a deep-link
// window opened on the same host/scope). Never matches browser tabs (chrome-<extId>-Default has no "_").
export function classMatchesWebapp(cls, m) {
  if (!cls || !m || cls === BROWSER_CLASS) return false;
  if (m.url && cls === chromeAppId(m.url)) return true;
  const hit = /^chrome-([^_]+)_(.+)-Default$/.exec(cls);
  if (!hit) return false;
  const ch = hit[1].toLowerCase().replace(/^(www|m|mobile)\./, "");
  if (typeof m.scope === "string" && /^https?:\/\//.test(m.scope)) {
    try {
      const s = new URL(m.scope);
      const sh = s.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");
      const sp = s.pathname.replace(/\//g, "_");
      return ch === sh && hit[2].startsWith(sp);
    } catch { /* fall through */ }
  }
  const base = webappHost(m.url);
  return Boolean(base) && ch === base;
}
async function findWebappClient(m) {
  if (!m || m.browser !== "chromium") return null;
  const r = await runCmd("hyprctl", ["-j", "clients"], { timeout: 3000 });
  let clients = [];
  try { clients = JSON.parse(r.out); } catch { return null; }
  const live = clients.filter((c) => c.class !== "phone.shell" && c.mapped !== false && !isCached(c));
  const exact = m.url && live.find((c) => c.class === chromeAppId(m.url));
  return exact || live.find((c) => classMatchesWebapp(c.class, m)) || null;
}

function webappClass(id, m) {
  const b = BROWSERS[m.browser];
  if (m.browser === "chromium") return chromeAppId(m.url);
  if (b) return b.class;
  return "phone-webapp-" + id;
}

function webappCommand(id, m) {
  const profile = path.join(PROFILES, id);
  if (m.browser === "chromium" && m.shared) return browserCommand([`--app=${m.url}`]);   // the browser's profile and process
  if (m.browser === "chromium") {
    // Own profile (older manifests): CHROME_DESKTOP names the .desktop file Chromium reports as the
    // notifications' desktop-entry hint: phone-webapp-<id> (ensureChromiumDesktop), so each app's
    // notifications group under it and get their own per-app settings.
    return [...CHROMIUM_LOG, "env", `CHROME_DESKTOP=phone-webapp-${id}.desktop`, ...GPU_ENV, CHROMIUM_BIN, ...CHROMIUM_APP_FLAGS, ...scaleFlags(path.join(profile, "chromium")),
      `--user-data-dir=${path.join(profile, "chromium")}`, `--app=${m.url}`];
  }
  return null;
}

// The browser's files exist as soon as the server runs, so links (phone-browser.desktop) and the
// saved command (bin/phone-browser) work before the browser was first opened from the shell.
try { if (installed("phone")) ensureBrowserFiles(); } catch (e) { console.error("browser files:", e.message); }
// Every Chromium web app's hidden .desktop file carries its current command. They were rewritten only
// when an app was opened from the grid, so after the move to the shared profile (2026-10-17) the
// entries of apps not opened since still started the old per-app profile, and every launch by desktop
// entry (switcher reopen, a notification tap with no window, /api/open {desktop}) used them.
setImmediate(() => {
  for (const { id, dir } of allAppDirs(APPS_DIR)) {
    const m = readJSON(path.join(dir, "manifest.json"), null);
    if (!m || m.type !== "webapp" || m.browser !== "chromium" || !m.url) continue;
    try { ensureChromiumDesktop(id, m, webappCommand(id, m), dir); } catch (e) { console.error("web app desktop", id, e.message); }
  }
});

// ---- the Apps grid ----------------------------------------------------------------

// Entries that are not apps for a touch phone (terminal helpers, services, other launchers,
// developer tools), and duplicates of stock tiles: Files opens Nautilus, Terminal is foot.
const HIDE_IDS = /^(foot|footclient|foot-server|nmtui|htop|btop|yazi|vim|nvim|neovim|lstopo|avahi-discover|bssh|bvnc|qv4l2|qvidcap|org\.freedesktop\.|org\.gnome\.Settings|gnome-initial-setup|nm-connection-editor|xdg-desktop-portal|squeekboard|phone-|mimeinfo|uuctl|cups|system-config|zenity|pavucontrol|blueman|polkit|org\.gnome\.SystemMonitor|org\.gnome\.Nautilus|org\.gnome\.Console|cmake|qtcreator|assistant|designer|linguist|qdbusviewer|org\.gnome\.Ptyxis|waydroid-|waydroid\.(app\.install|market|com\.android\.inputmethod)|Waydroid$|steam$|org\.gnome\.Snapshot$)/;
// Waydroid: per-app entries are waydroid.<package> (Exec: waydroid app launch <package>). Waydroid
// writes them with NoDisplay=true, so they are listed regardless (each Android app is a tile with
// its own icon). Hidden: the helper entries waydroid-*, the apk installer and market handler, the
// Android keyboard, and the plain "Waydroid" entry (the whole LineageOS UI in one window, which
// trapped the owner; Android settings is its own tile, waydroid.com.android.settings).
// steam$: the stock Steam entry is replaced by steam-bigpicture.desktop (bin/phone-steam, docs/STEAM.md).
// Where an entry came from, so the grid can badge it: flatpak, android (Waydroid) or "".
const sourceOf = (d) => (/\/flatpak\/exports\//.test(d.file) ? "flatpak" : /^waydroid\./.test(d.id) || d.categories.includes("X-WayDroid-App") ? "android" : "");

// Browsers (#303, 2026-11-21): every installed browser is listed in the App Library with its own name and icon
// (home: false, so none lands on the home screen) so the owner can see which are installed; Uninstall shows for
// a Flatpak one. The Browser tile still opens the default (Settings > Default apps switches it). phone-browser.desktop
// is our own plumbing and stays hidden (HIDE_IDS "phone-").
const BROWSER_DESKTOP_IDS = new Set(["org.kde.angelfish", "firefox", "org.gnome.Epiphany", "chromium", "chromium-browser",
  "google-chrome", "falkon", "org.kde.falkon", "phone-browser"]);
const BROWSER_BINS = new Set(["angelfish", "firefox", "epiphany", "chromium", "google-chrome-stable", "falkon"]);

// When an app came onto the phone (ms): the creation time of its folder or .desktop file, for the App
// Library's Recently Added (shell/ui/app.js). One stat per app.
function addedAt(file) {
  try { const st = fs.statSync(file); return Math.round(st.birthtimeMs || st.mtimeMs); } catch { return 0; }
}

export async function apps() {
  const out = [];
  // Last page colour of each web app window class (phone-shell.py keeps it, docs/BROWSER.md "Status bar colour"):
  // the launch ghost starts in it, so a dark app opens dark.
  const live = readJSON(path.join(STATE_DIR, "webcolors.json"), {}) || {};
  const known = { classes: new Set(), bins: new Set() };
  for (const { id, dir, userOwned } of allAppDirs(APPS_DIR)) {
    const m = readJSON(path.join(dir, "manifest.json"), null);
    if (!m) continue;
    if (typeof m.exec === "string" && BROWSER_BINS.has(path.basename(m.exec.split(/\s+/)[0]))) continue;   // e.g. apps/chromium
    const e = { id, ...m, ...(userOwned ? { userOwned: true, removable: m.removable !== false } : {}), added: addedAt(dir) };
    if (m.type === "webapp") {
      // two manifests for one URL on the shared profile are the same app: list the first only (#274, yt-music-2)
      const dup = m.shared === true && m.url && out.some((o) => o.type === "webapp" && o.shared === true && o.browser === m.browser && o.url === m.url);
      if (dup) continue;
      e.kind = "webapp";
      e.class = webappClass(id, m);
      if (/^#[0-9A-F]{6}$/i.test(live[e.class] || "")) e.liveColor = live[e.class];
      else if (/^#[0-9A-F]{6}$/i.test(m.background || "")) e.liveColor = m.background;   // the splash colour until the page reports its own
    } else if (typeof m.exec === "string") {
      e.kind = "native";
      if (m.class) known.classes.add(m.class.toLowerCase());
      known.bins.add(path.basename(m.exec.split(/\s+/)[0]));
    } else e.kind = "web";
    out.push(e);
  }
  // Installed apps with a .desktop file (GNOME/KDE adaptive apps, browsers, web apps installed
  // from inside a browser). Hidden: NoDisplay, Terminal apps, our own manifests, helper tools.
  const dflt = defaultBrowser();
  for (const d of desktopIndex()) {
    const android = /^waydroid\./.test(d.id);
    const isBrowser = BROWSER_DESKTOP_IDS.has(d.id) && d.id !== "phone-browser" && !/--app[= ]|--application-mode/.test(d.exec);
    if ((d.hidden && !android) || HIDE_IDS.test(d.id)) continue;
    // LineageOS's own apps duplicate the phone's (Calculator, Clock, Files ...): only its Settings
    // stays, as the "Android" tile; apps the owner installs (F-Droid, apks) are listed as usual.
    const androidStock = android && /^waydroid\.(com\.android\.|org\.lineageos\.)/.test(d.id);
    const androidHome = d.id === "waydroid.com.android.settings";
    if (androidStock && !androidHome) continue;
    if (d.onlyShowIn && !/GNOME|KDE|Phosh|Plasma|Unity/i.test(d.onlyShowIn) && !d.onlyShowIn.includes("Hyprland")) continue;
    if (d.phoneWebapp) continue;                                         // ours: listed from its manifest
    const bin = path.basename(cleanExec(d.exec).split(/\s+/)[0]);
    if (known.bins.has(bin) || (d.wmClass && known.classes.has(d.wmClass.toLowerCase()))) continue;
    if (bin === dflt.bin && !isBrowser) continue;                        // the Browser tile covers it
    const isWeb = /--app[= ]|--application-mode/.test(d.exec);
    out.push({
      id: "desktop:" + d.id, name: androidHome ? "Android" : d.name, kind: isWeb ? "webapp" : "native", desktop: true, iconName: d.icon,
      description: d.comment, class: d.wmClass || "", removable: d.userOwned, source: sourceOf(d), categories: d.categories,
      added: addedAt(d.file), ...(isBrowser ? { browser: true, home: false } : {}),
    });
  }
  return out;
}

// ---- launching ---------------------------------------------------------------------

// early: server.mjs /api/open's {focusNow, start} when the launch motion delays the open (start at the tap)
export async function openManifestApp(focus, id, early = null) {
  const loc = resolveAppDir(id, APPS_DIR);
  const m = loc ? readJSON(path.join(loc.dir, "manifest.json"), null) : null;
  if (!m) return { ok: false, error: "no app with that id", code: 404 };
  id = loc.id;
  if (m.type === "webapp") return openWebapp(focus, id, m, undefined, early);
  if (typeof m.exec !== "string") return { ok: false, error: "not a native app", code: 404 };
  if (early && m.class) {
    if (!(await early.focusNow(m.class))) await early.start(m.exec, m.class, m.class);
    return { ok: true };
  }
  if (!(m.class && await focus(m.class))) launchCmd(m.exec, m.class || id);
  return { ok: true };
}

// A link to a site that has a web app opens in that app (YouTube links in YouTube, not in the
// browser). Longest host wins, so music.youtube.com goes to YT Music and the rest of youtube.com to
// YouTube. youtu.be/ID becomes m.youtube.com/watch?v=ID.
// A manifest with a "scope" (from the site's web manifest, "Add to Home screen" in the browser)
// takes only URLs under it; the longest scope wins over a host match.
export function webappForUrl(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  let host = u.hostname.toLowerCase();
  if (host === "youtu.be") { u = new URL(`https://m.youtube.com/watch?v=${u.pathname.slice(1)}${u.search ? "&" + u.search.slice(1) : ""}`); host = "m.youtube.com"; }
  let best = null;
  for (const { id, dir } of allAppDirs(APPS_DIR)) {
    const m = readJSON(path.join(dir, "manifest.json"), null);
    if (!m || m.type !== "webapp" || m.browser !== "chromium" || !m.url) continue;
    let base, rank;
    try { base = new URL(m.url).hostname.toLowerCase().replace(/^(www|m|mobile)\./, ""); } catch { continue; }
    if (typeof m.scope === "string" && /^https?:\/\//.test(m.scope)) {
      let s;
      try { s = new URL(m.scope); } catch { continue; }
      const sh = s.hostname.toLowerCase().replace(/^(www|m|mobile)\./, "");
      if ((host === sh || host.endsWith("." + sh)) && u.pathname.startsWith(s.pathname)) rank = 1000 + s.pathname.length + sh.length;
      // the app's own start host counts too, whatever the scope: maps.google.com/?q= for Google Maps (scope
      // www.google.com/maps)
      else if (host.replace(/^(www|m|mobile)\./, "") === base) rank = base.length;
      else continue;
    } else if (host === base || host.endsWith("." + base)) rank = base.length;
    else continue;
    if (!best || rank > best.rank) best = { id, m, base, rank, url: u.href };
  }
  return best;
}

// `deep`: open this address in the app instead of its start page. If a shared Chromium web app is
// already open, navigate its existing window to `deep` and focus it (e.g. notification clicks and
// deep links) instead of spawning a duplicate window; otherwise launch it directly at `deep`.
async function openWebapp(focus, id, m, deep, early = null) {
  const cls = webappClass(id, m);
  if (deep) early = null;                 // a link into the app: the old way
  if (early && await early.focusNow(cls)) return { ok: true, class: cls };
  if (!early && !deep) {
    if (await focus(cls)) return { ok: true, class: cls };
    if (m.browser === "chromium") {
      const existing = await findWebappClient(m);
      if (existing && await focus(existing.class)) return { ok: true, class: existing.class, app: id };
    }
  }
  const base = m;
  if (deep && m.browser === "chromium" && m.shared) {
    ensureBrowserFiles();
    await thawBrowser();
    const existing = await findWebappClient(base);
    if (existing && await barCommand({ openApp: { url: deep, host: webappHost(base.url), scope: base.scope || "" } })) {
      if (!(await focus(existing.class))) await runCmd(HYPR, ["focuswindow", existing.address], { timeout: 5000 });
      return { ok: true, class: existing.class, app: id };
    }
  }
  if (deep) m = { ...m, url: deep };
  let cmd = BROWSERS[m.browser] && installed(m.browser) ? webappCommand(id, m) : null;
  if (!cmd) {                                                          // browser gone: any browser with an app mode
    const alt = ORDER.find((b) => BROWSERS[b].appMode && installed(b));
    if (alt) { m = { ...m, browser: alt }; cmd = webappCommand(id, m); }
  }
  if (!cmd) return openBrowser(focus, deep ? "" : m.url);              // last resort: a tab
  if (m.browser === "chromium") {
    ensureChromiumDesktop(id, base, webappCommand(id, base));
    if (m.shared) { ensureBrowserFiles(); await thawBrowser(); }
    else ensureNativeHost(path.join(PROFILES, id, "chromium"));
  }
  if (early && cls === webappClass(id, base)) await early.start(quote(cmd), cls, cls);
  else {
    // a fallback browser (another class): the old way, started after the grow (focus waits for it, no window)
    if (early && await focus(webappClass(id, base))) return { ok: true, class: webappClass(id, base), app: id };
    launchCmd(quote(cmd), webappClass(id, base));
  }
  return { ok: true, class: webappClass(id, base), app: id };
}

export async function openDesktop(focus, did, early = null) {
  const d = desktopIndex().find((x) => x.id === did);
  if (!d) return { ok: false, error: "no such app", code: 404 };
  const cls = d.wmClass || d.id;
  // Start at the tap (#88) only when the window's class is certain: a D-Bus activatable app's app id is its desktop id
  // (Software, Image Viewer, Nautilus). launchEarly's hook switches to the window it sees with that class; a guessed
  // class that did not match would leave the app on its silent workspace, so the other entries start after the grow.
  if (early && d.dbus) {
    if (!(await early.focusNow(cls))) await early.start(cleanExec(d.exec), d.id, cls);
    return { ok: true };
  }
  if (await focus(cls)) return { ok: true };
  if (d.wmClass === "" && (await focus(d.id.split(".").pop().toLowerCase()))) return { ok: true };
  launchCmd(cleanExec(d.exec), d.id);
  return { ok: true };
}

// ---- web app desktop files ----------------------------------------------------------

// .desktop values are one line: drop control characters and newlines from names.
const deskText = (s) => String(s ?? "").replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").trim();

// A hidden .desktop file for a Chromium web app, so the switcher and usage stats find the app's
// name and icon from its window class (icons.mjs desktopForClass matches StartupWMClass). The
// phone- prefix keeps it out of the grid (HIDE_IDS); X-Phone-WebApp marks it as ours.
function ensureChromiumDesktop(id, m, cmd, appDir) {
  const baseDir = appDir || resolveAppDir(id, APPS_DIR)?.dir || path.join(APPS_DIR, id);
  const iconFile = m.icon && !m.icon.startsWith("stock:") ? path.join(baseDir, m.icon) : "";
  const desktop = [
    "[Desktop Entry]", "Type=Application", "Name=" + deskText(m.name), "Comment=" + deskText(m.name),
    "Exec=" + quote(cmd).replace(/%/g, "%%"), "NoDisplay=true", "Terminal=false",
    "StartupWMClass=" + chromeAppId(m.url), iconFile ? "Icon=" + iconFile : "", "X-Phone-WebApp=" + id, "",
  ].filter((x) => x !== "").join("\n") + "\n";
  const file = path.join(USER_APPS, `phone-webapp-${id}.desktop`);
  try {
    if (fs.readFileSync(file, "utf8") === desktop) return;
  } catch { /* new */ }
  fs.mkdirSync(USER_APPS, { recursive: true });
  fs.writeFileSync(file, desktop);
  desktopIndex(true);
}

// ---- removing ------------------------------------------------------------------------

// Run a program to completion (no shell), resolve its exit code; kill it after `ms`.
function run(argv, ms) {
  return new Promise((resolve) => {
    let done = false;
    const p = spawn(argv[0], argv.slice(1), { env: ENV, stdio: "ignore" });
    const t = setTimeout(() => { if (!done) { done = true; p.kill("SIGKILL"); resolve(-1); } }, ms);
    p.on("error", () => { if (!done) { done = true; clearTimeout(t); resolve(-1); } });
    p.on("exit", (code) => { if (!done) { done = true; clearTimeout(t); resolve(code ?? -1); } });
  });
}

export async function removeApp(id) {
  if (typeof id !== "string") return { ok: false, error: "bad app id", code: 400 };
  if (id.startsWith("desktop:")) {
    const d = desktopIndex(true).find((x) => x.id === id.slice(8));
    if (!d || !d.userOwned) return { ok: false, error: "only apps installed for this user can be removed here", code: 403 };
    // Android (Waydroid) app: uninstall the package, not just the launcher, or Waydroid writes
    // the launcher again at the next session. The session must be up for `waydroid app remove`.
    const android = /^waydroid\.([\w.]+)$/.exec(d.id);
    if (android && sourceOf(d) === "android") {
      await run([path.join(PHONE_DIR, "bin/phone-waydroid"), "start"], 90000);
      const rc = await run(["waydroid", "app", "remove", android[1]], 60000);
      if (rc !== 0) return { ok: false, error: "Android could not uninstall " + android[1], code: 500 };
    }
    fs.rmSync(d.file, { force: true });
    desktopIndex(true);
    broadcast({ type: "reload", path: "apps/" + id });
    return { ok: true };
  }
  if (!/^[\w-]+$/.test(id)) return { ok: false, error: "bad app id", code: 400 };
  const loc = resolveAppDir(id, APPS_DIR);
  const dir = loc ? loc.dir : path.join(APPS_DIR, id);
  const m = readJSON(path.join(dir, "manifest.json"), null);
  if (!m) return { ok: false, error: "no such app", code: 404 };
  if (m.type === "webapp") {
    // A shared web app's site data and login live in the browser's profile and stay there (like
    // removing a home screen web app on a phone). An own profile (older apps) goes with the app;
    // one kept from before the move to the shared profile ("oldProfile") is left alone.
    if (!m.shared && !m.oldProfile) fs.rmSync(path.join(PROFILES, id), { recursive: true, force: true });
    fs.rmSync(path.join(USER_APPS, `phone-webapp-${id}.desktop`), { force: true });
  }
  await fsp.rm(dir, { recursive: true, force: true });
  desktopIndex(true);
  broadcast({ type: "reload", path: `apps/${id}` });
  return { ok: true };
}

// ---- inspecting a site: title, theme colour, best icon --------------------------------

const attr = (tag, name) => {
  const m = new RegExp("\\b" + name + "\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s>]+))", "i").exec(tag);
  return m ? (m[1] ?? m[2] ?? m[3] ?? "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'") : "";
};
const decodeText = (s) => s.replace(/&nbsp;/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Math.min(0x10ffff, Number(n))))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Math.min(0x10ffff, parseInt(n, 16)))).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();

// Through safeFetch (#132): the page, its manifest and icons come from the internet only (not the phone itself or the
// home network, checked at every redirect and every address a name resolves to), and a body stops at max while it
// streams in instead of after it was all buffered.
export const _test = { privateOk: null };          // test/webapps-inspect.test.mjs: let a local test server through
async function get(url, { max = 2 << 20, accept = "*/*", truncate = false } = {}) {
  const r = await safeFetch(url, { maxBytes: max, timeout: 9000, accept, truncate, ...(_test.privateOk ? { privateOk: _test.privateOk } : {}), headers: { "User-Agent": MOBILE_UA, "Accept-Language": "en" } });
  if (r.status < 200 || r.status >= 300) throw new Error("HTTP " + r.status);
  return { buf: r.buf, type: String(r.headers["content-type"] || "").split(";")[0].trim().toLowerCase(), url: r.url };
}

// Image type and pixel size from the bytes (png, jpeg, webp, gif, ico, svg); null if unknown.
export function sniff(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { ext: ".png", w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const mk = b[i + 1];
      if (mk >= 0xc0 && mk <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(mk)) return { ext: ".jpg", h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
      i += 2 + b.readUInt16BE(i + 2);
    }
    return { ext: ".jpg", w: 0, h: 0 };
  }
  if (b.length > 30 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") {
    const k = b.toString("ascii", 12, 16);
    if (k === "VP8X") return { ext: ".webp", w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
    if (k === "VP8L") { const v = b.readUInt32LE(21); return { ext: ".webp", w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 }; }
    if (k === "VP8 ") return { ext: ".webp", w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    return { ext: ".webp", w: 0, h: 0 };
  }
  if (b.length > 10 && b.toString("ascii", 0, 3) === "GIF") return { ext: ".gif", w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
  if (b.length > 22 && b.readUInt16LE(0) === 0 && b.readUInt16LE(2) === 1) {
    let w = 0;
    for (let i = 0; i < b.readUInt16LE(4) && 6 + i * 16 + 2 <= b.length; i++) w = Math.max(w, b[6 + i * 16] || 256);
    return { ext: ".ico", w, h: w };
  }
  if (/<svg[\s>]/i.test(b.subarray(0, 2048).toString("utf8"))) return { ext: ".svg", w: 0, h: 0, svg: true };
  return null;
}

function cssColor(c) {
  c = String(c || "").trim();
  if (/^#[0-9a-f]{3}$/i.test(c)) return "#" + [...c.slice(1)].map((x) => x + x).join("").toLowerCase();
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.toLowerCase();
  const m = /^rgb\((\d+)[ ,]+(\d+)[ ,]+(\d+)/i.exec(c);
  return m ? "#" + [m[1], m[2], m[3]].map((n) => Math.min(255, Number(n)).toString(16).padStart(2, "0")).join("") : null;
}

// Rank a candidate icon: square raster, the largest there is up to 512 px (a 60 px tile at 2.4x scale needs about 144). Maskable icons are fine (we show them on a tile of the app's own shape).
function score(c, px) {
  if (px && px.w && px.h && Math.abs(px.w - px.h) > 2) return -1;       // not square
  const w = px ? px.w : c.size;
  let s = 0;
  if (!w) s = 5;                                                      // unknown size, last among rasters
  else if (w >= 144) s = 100 + (Math.min(w, 512) - 144) / 46;        // the largest wins (#354), 512 and up the same (108)
  else s = w / 2;
  if (c.src === "manifest") s += 4; else if (c.src === "apple") s += 3;
  if (px && px.svg) s = 1;
  if (px && px.ext === ".ico") s = Math.min(s, 20);
  return s;
}

// A site with no icon at all: a generated one, the name's first letter on the site's colour (theme_color, else
// background_color, else a colour from the host), Geist, white or near-black text by luminance. 512 px PNG; the shell
// plates it like any icon. Drawn as SVG by rsvg-convert (librsvg), else ImageMagick; null with neither.
const PALETTE = ["#1f6feb", "#8250df", "#bf3989", "#cf222e", "#bc4c00", "#1a7f37", "#0a7ea4", "#57606a"];
const GEIST = "/usr/share/fonts/geist/Geist-Variable.woff2";
function letterIcon(name, host, color, out) {
  return new Promise((resolve) => {
    const bg = cssColor(color) || PALETTE[parseInt(sha(host || name).slice(0, 6), 16) % PALETTE.length];
    const n = parseInt(bg.slice(1), 16), lum = (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
    const ch = ([...String(name || host || "?").trim()].find((c) => /[\p{L}\p{N}]/u.test(c)) || "?").toUpperCase();
    const fg = lum > 0.6 ? "#111111" : "#ffffff";
    if (which("rsvg-convert")) {
      const esc = ch.replace(/[&<>"']/g, (x) => "&#" + x.charCodeAt(0) + ";");
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512"><rect width="512" height="512" fill="${bg}"/>` +
        `<text x="256" y="256" dy="0.35em" text-anchor="middle" font-family="Geist, sans-serif" font-weight="600" font-size="290" fill="${fg}">${esc}</text></svg>`;
      const p = execFile("rsvg-convert", ["-w", "512", "-h", "512", "-o", out], { timeout: 8000 }, (e) => resolve(e ? null : out));
      p.stdin.end(svg);
      return;
    }
    if (!which("magick")) { resolve(null); return; }
    const bin = "magick";
    const args = ["-size", "512x512", "xc:" + bg, ...(fs.existsSync(GEIST) ? ["-font", GEIST] : []), "-pointsize", "300",
      "-fill", fg, "-gravity", "center", "-annotate", "+0+0", ch, "-depth", "8", "png:" + out];
    execFile(bin, args, { timeout: 8000 }, (e) => resolve(e ? null : out));
  });
}

// An .ico's largest frame when it is a PNG (Windows Vista+ icons and most big favicons); null for BMP frames, which
// iconplate.mjs reads with ImageMagick as they are.
export function icoPng(b) {
  if (b.length < 6 || b.readUInt16LE(0) !== 0 || b.readUInt16LE(2) !== 1) return null;
  let best = null;
  for (let i = 0; i < b.readUInt16LE(4) && 6 + i * 16 + 16 <= b.length; i++) {
    const e = 6 + i * 16, w = b[e] || 256, len = b.readUInt32LE(e + 8), off = b.readUInt32LE(e + 12);
    if (off + len > b.length || len < 24 || b.readUInt32BE(off) !== 0x89504e47) continue;
    const png = b.subarray(off, off + len), pw = png.readUInt32BE(16);
    if (!best || Math.max(pw, w) > best.w) best = { w: Math.max(pw, w), png };
  }
  return best ? Buffer.from(best.png) : null;
}

// An .ico of BMP frames (Discord, Amazon): its largest frame as PNG through ImageMagick; null without it.
function icoBmpPng(b) {
  return new Promise((resolve) => {
    if (!which("magick")) { resolve(null); return; }
    let idx = 0, big = 0;
    for (let i = 0; i < b.readUInt16LE(4) && 6 + i * 16 + 16 <= b.length; i++) { const w = b[6 + i * 16] || 256; if (w >= big) { big = w; idx = i; } }
    const p = execFile("magick", ["ico:-[" + idx + "]", "png:-"], { encoding: "buffer", timeout: 8000, maxBuffer: 8 << 20 },
      (e, so) => resolve(e || !so?.length ? null : so));
    p.stdin.on("error", () => {});
    p.stdin.end(b);
  });
}

// An SVG icon as a 512 px PNG (rsvg-convert reads it from stdin, so it can load nothing beside it); null without it.
function svgPng(buf) {
  return new Promise((resolve) => {
    if (!which("rsvg-convert")) { resolve(null); return; }
    const p = execFile("rsvg-convert", ["-w", "512", "-h", "512", "-a"], { encoding: "buffer", timeout: 8000, maxBuffer: 8 << 20 },
      (e, so) => resolve(e || !so?.length ? null : so));
    p.stdin.on("error", () => {});
    p.stdin.end(buf);
  });
}

// extra: icons the page itself listed (bg.js pageInfo: its manifest, read signed in, and its link tags), measured with
// the ones found here. colors: the manifest's theme and background colour, for a generated icon.
export async function inspect(rawUrl, extra = [], colors = {}) {
  let u = String(rawUrl || "").trim();
  if (!u) return { ok: false, error: "Enter a web address" };
  if (!/^https?:\/\//i.test(u)) u = "https://" + u;
  try { new URL(u); } catch { return { ok: false, error: "Not a web address" }; }
  // A page that refuses us (claude.ai answers 403 to anything but a signed-in browser) still gets an icon: the ones
  // the browser read from the page (extra), /apple-touch-icon.png and /favicon.ico.
  let page = null, loadError = null;
  // Only the head is read (below), so a huge page (news.google.com is over 3 MB) is cut, not refused: refusing it left
  // Google News with no icon at all on the first run's Popular sites (owner, 8.2 walk).
  try { page = await get(u, { max: 3 << 20, accept: "text/html,*/*", truncate: true }); }
  catch (e) { loadError = e; }
  const base = page ? page.url : u;
  const html = page ? page.buf.toString("utf8") : "";
  const head = html.slice(0, 400000);
  const metas = head.match(/<meta\b[^>]*>/gi) || [];
  const links = head.match(/<link\b[^>]*>/gi) || [];
  const meta = (n) => { const t = metas.find((x) => attr(x, "name").toLowerCase() === n || attr(x, "property").toLowerCase() === n); return t ? decodeText(attr(t, "content")) : ""; };
  const abs = (h) => { try { return new URL(h, base).href; } catch { return null; } };

  let name = meta("og:site_name") || meta("application-name") || meta("apple-mobile-web-app-title");
  if (!name) { const t = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head); name = t ? decodeText(t[1]) : ""; }
  if (name.length > 40) name = name.split(/\s[-|:\u2013\u2014]\s/)[0] || name.slice(0, 40);
  let themeColor = cssColor(meta("theme-color"));
  const cands = [];

  const mf = links.find((x) => /\bmanifest\b/i.test(attr(x, "rel")));
  if (mf && abs(attr(mf, "href"))) {
    try {
      const murl = abs(attr(mf, "href"));
      const j = JSON.parse((await get(murl, { max: 1 << 20 })).buf.toString("utf8"));
      if (j.short_name || j.name) name = name && !j.name ? name : (j.short_name || j.name);
      themeColor = themeColor || cssColor(j.theme_color) || cssColor(j.background_color);
      for (const ic of j.icons || []) {
        const sizes = String(ic.sizes || "").split(/\s+/).map((s) => parseInt(s, 10)).filter(Boolean);
        try { cands.push({ url: new URL(ic.src, murl).href, size: Math.max(0, ...sizes), src: "manifest" }); } catch { /* bad url */ }
      }
    } catch { /* manifest is optional */ }
  }
  for (const l of links) {
    const rel = attr(l, "rel").toLowerCase();
    if (!/\bicon\b/.test(rel) || !abs(attr(l, "href"))) continue;       // icon, shortcut icon, apple-touch-icon
    const sizes = attr(l, "sizes").split(/\s+/).map((s) => parseInt(s, 10)).filter(Boolean);
    cands.push({ url: abs(attr(l, "href")), size: Math.max(0, ...sizes), src: rel.includes("apple") ? "apple" : "icon" });
  }
  for (const c of Array.isArray(extra) ? extra.slice(0, 24) : []) {
    if (!c || typeof c.url !== "string" || !/^https?:\/\//i.test(c.url)) continue;
    cands.push({ url: c.url, size: Math.max(0, Math.min(4096, Number(c.size) || 0)), src: ["manifest", "apple"].includes(c.src) ? c.src : "icon" });
  }
  cands.push({ url: new URL("/apple-touch-icon.png", base).href, size: 180, src: "apple" });
  cands.push({ url: new URL("/favicon.ico", base).href, size: 0, src: "icon" });

  // Download the most promising few, measure real sizes, keep the best.
  const seen = new Set();
  const list = cands.filter((c) => c.url && !seen.has(c.url) && seen.add(c.url))
    .sort((a, b) => (b.size || 1) - (a.size || 1) || 0).slice(0, 10);
  let best = null;
  for (const c of list) {
    try {
      const r = await get(c.url, { max: 2 << 20, accept: "image/*,*/*" });
      let buf = r.buf, px = sniff(buf);
      if (!px) continue;
      if (px.ext === ".ico") { const p = icoPng(buf) || await icoBmpPng(buf); if (p && sniff(p)?.ext === ".png") { buf = p; px = sniff(p); } }
      const s = score(c, px);
      if (s > 0 && (!best || s > best.s)) best = { s, buf, px, url: c.url };
      if (best && best.s >= 108) break;
    } catch { /* next */ }
  }
  // Neither the page nor any icon answered: a wrong address or no network, not a site that only refuses robots.
  if (!page && !best) return { ok: false, error: "Could not load " + u + " (" + (loadError?.message || "no answer") + ")" };
  let preview = null, token = null, generated = false;
  fs.mkdirSync(TMP_DIR, { recursive: true });
  for (const f of fs.readdirSync(TMP_DIR)) { try { if (Date.now() - fs.statSync(path.join(TMP_DIR, f)).mtimeMs > 3600e3) fs.rmSync(path.join(TMP_DIR, f)); } catch { /* gone */ } }
  const siteName = name || new URL(base).hostname.replace(/^www\./, "");
  if (best && best.px.svg) {                            // stored as a raster: the shell's tiles and the Library read PNG
    const p = await svgPng(best.buf);
    if (p) best = { ...best, buf: p, px: sniff(p) || { ext: ".png", w: 512, h: 512 } };
  }
  // A small icon stays (the shell plates it, docs/ICONS.md "Small sources"): the site's own mark beats a letter.
  if (!best) {
    const t = crypto.randomBytes(8).toString("hex");
    const out = await letterIcon(siteName, new URL(base).hostname.replace(/^www\./, ""),
      cssColor(colors.themeColor) || themeColor || cssColor(colors.background), path.join(TMP_DIR, t + ".png"));
    if (out) { best = { buf: fs.readFileSync(out), px: { ext: ".png", w: 512, h: 512 } }; generated = true; fs.rmSync(out, { force: true }); }
  }
  if (best) {
    token = crypto.randomBytes(8).toString("hex");
    fs.writeFileSync(path.join(TMP_DIR, token + best.px.ext), best.buf);
    const mime = { ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".ico": "image/x-icon", ".svg": "image/svg+xml" }[best.px.ext];
    preview = `data:${mime};base64,${best.buf.toString("base64")}`;
  }
  return { ok: true, url: base, name: siteName, themeColor, icon: preview, iconToken: token,
    iconSize: best ? best.px.w : 0, iconGenerated: generated, browser: webappBrowser().id };
}

// The browser that runs new web apps: Chromium's --app mode when installed (no browser bars at
// all, phone layout at the real scale, docs/BROWSER.md). Else the default browser if it has an
// app mode, else the first that does.
export function webappBrowser() {
  if (installed("chromium")) return BROWSERS.chromium;
  const d = defaultBrowser();
  if (d.appMode && installed(d.id)) return d;
  return BROWSERS[ORDER.find((b) => BROWSERS[b].appMode && installed(b)) || "chromium"];
}

export async function add({ url, name, themeColor, iconToken, scope, background, shared: wantShared }) {
  let u;
  try { u = new URL(String(url)); if (!/^https?:$/.test(u.protocol)) throw 0; } catch { return { ok: false, error: "Not a web address", code: 400 }; }
  name = deskText(name || u.hostname).slice(0, 40) || u.hostname;
  let id = slug(name), n = 2;
  while (fs.existsSync(path.join(APPS_DIR, id)) || fs.existsSync(path.join(USER_APPS_DIR, id))) id = slug(name) + "-" + n++;
  const dir = path.join(USER_APPS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  let icon;
  if (typeof iconToken === "string" && /^[0-9a-f]{16}$/.test(iconToken)) {
    let f = null;
    try { f = fs.readdirSync(TMP_DIR).find((x) => x.startsWith(iconToken)); } catch { /* no inspect ran yet: no icon */ }
    if (f) { icon = "icon" + path.extname(f); fs.copyFileSync(path.join(TMP_DIR, f), path.join(dir, icon)); fs.rmSync(path.join(TMP_DIR, f), { force: true }); }
  }
  const b = webappBrowser();
  // Chromium web apps share the browser's profile (one login) when the phone browser is installed.
  const shared = b.id === "chromium" && wantShared !== false && installed("phone");
  let sc = null;
  try { sc = scope && new URL(String(scope)); } catch { sc = null; }
  const m = { type: "webapp", name, url: u.href, browser: b.id, appKey: sha(id + u.href).slice(0, 16),
    themeColor: cssColor(themeColor) || null, color: cssColor(themeColor) || undefined,
    ...(cssColor(background) ? { background: cssColor(background) } : {}),
    description: "Web app for " + u.hostname, ...(icon ? { icon } : {}), ...(shared ? { shared: true } : {}),
    ...(sc && /^https?:$/.test(sc.protocol) && sc.origin === u.origin ? { scope: sc.href } : {}) };
  writeJSON(path.join(dir, "manifest.json"), m);
  if (b.id === "chromium") ensureChromiumDesktop(id, m, webappCommand(id, m), dir);
  desktopIndex(true);
  return { ok: true, id, class: webappClass(id, m), browser: b.id };
}

// Popular sites (owner 2026-11-25): a fresh image preinstalls no web apps. ROOT/sites/catalog.json lists a few hundred
// popular sites (all unticked in the first run's picker, ui/welcome.js "sites", and its "phone-sites" sheet); six have a
// bundled folder there (manifest + icon) and install offline as they are. Icons for the rest are never bundled: the
// picker draws a letter tile, and while online asks POST /api/webapps/sites/icons for the rows it shows, which fetches
// each site's own icon (inspect: manifest, apple-touch-icon, favicon) once and keeps it in STATE_DIR/site-icons (served
// at /site-icons/, server.mjs). Installing one uses that icon, or fetches it then, or (offline, or a site with no icon)
// a generated letter icon; the theme colour is the catalog's, else the site's.
//   GET  /api/webapps/sites        -> {ok, categories, popular, sites: [{id, name, url, cat, kw, scope, themeColor, icon, installed}]}
//   POST /api/webapps/sites {ids}  -> {ok, results: [{id, ok, already?, icon: "bundled"|"site"|"letter"|null}]}
//   POST /api/webapps/sites/icons {ids} -> {ok, icons: {id: url}}   at most 24 ids a call, about 12 s at most
const SITES_DIR = path.join(ROOT, "sites");
const SITE_ICONS = path.join(STATE_DIR, "site-icons");
const SITE_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
let siteCat = null;
export function siteCatalog() {
  let at = 0;
  try { at = fs.statSync(path.join(SITES_DIR, "catalog.json")).mtimeMs; } catch { /* none */ }
  if (siteCat && siteCat.at === at) return siteCat;
  const j = readJSON(path.join(SITES_DIR, "catalog.json"), null) || {};
  const list = (Array.isArray(j.sites) ? j.sites : []).filter((s) => s && SITE_ID.test(s.id) && typeof s.name === "string" && /^https:\/\/[^\s]+$/.test(s.url || ""));
  // A bundled folder the catalog does not list (an older index.json) still shows.
  const order = (readJSON(path.join(SITES_DIR, "index.json"), {}) || {}).order;
  for (const id of Array.isArray(order) ? order : []) {
    if (!SITE_ID.test(id) || list.some((s) => s.id === id)) continue;
    const m = readJSON(path.join(SITES_DIR, id, "manifest.json"), null);
    if (m && m.url) list.push({ id, name: m.name || id, url: m.url, cat: "social", ...(m.scope ? { scope: m.scope } : {}) });
  }
  siteCat = { at, categories: Array.isArray(j.categories) ? j.categories : [], popular: Array.isArray(j.popular) ? j.popular : [], sites: list };
  return siteCat;
}
const siteBundled = (id) => SITE_ID.test(id) && fs.existsSync(path.join(SITES_DIR, id, "manifest.json"));
const siteHost = (u) => { try { return new URL(u).hostname.toLowerCase().replace(/^(www|m|mobile)\./, ""); } catch { return ""; } };
const siteScope = (s) => { try { return siteHost(s) + new URL(s).pathname.replace(/\/+$/, ""); } catch { return ""; } };
// What is installed already, read once per call: app ids, and each web app's host (or host and scope path).
function siteInstalledSet() {
  const ids = new Set(), keys = new Set();
  for (const { id, dir } of allAppDirs(APPS_DIR)) {
    ids.add(id);
    const m = readJSON(path.join(dir, "manifest.json"), null);
    if (m && m.type === "webapp" && m.url) keys.add(m.scope ? siteScope(m.scope) : siteHost(m.url));
  }
  return { ids, keys };
}
const siteIsInstalled = (s, set) => set.ids.has(s.id) || set.keys.has(s.scope ? siteScope(s.scope) : siteHost(s.url));
function siteIconFile(id) {
  for (const e of [".png", ".webp", ".jpg", ".gif", ".ico"]) { const f = path.join(SITE_ICONS, id + e); if (fs.existsSync(f)) return f; }
  return null;
}
function siteIconUrl(id) {
  if (siteBundled(id)) { const m = readJSON(path.join(SITES_DIR, id, "manifest.json"), {}) || {}; if (m.icon) return `/sites/${id}/${m.icon}`; }
  const f = siteIconFile(id);
  if (!f) return null;
  let v = 0;
  try { v = Math.round(fs.statSync(f).mtimeMs); } catch { /* none */ }
  return `/site-icons/${path.basename(f)}?v=${v}`;
}
export function sites() {
  const c = siteCatalog(), set = siteInstalledSet();
  return {
    categories: c.categories, popular: c.popular,
    sites: c.sites.map((s) => ({ id: s.id, name: s.name, url: s.url, cat: s.cat || "", kw: s.kw || "", ...(s.scope ? { scope: s.scope } : {}),
      themeColor: cssColor(s.themeColor) || null, icon: siteIconUrl(s.id), installed: siteIsInstalled(s, set) })),
  };
}
// Test hooks: what reads a site (inspect) and how long one icon may take.
export const siteDeps = { inspect: (u) => inspect(u), budget: 12000 };
// The site's own icon into the cache: once per site; a site that answered with no icon is not asked again for a week,
// one that did not answer (offline) is asked again next time.
const siteBusy = new Map();
function fetchSiteIcon(s) {
  if (siteBusy.has(s.id)) return siteBusy.get(s.id);
  const p = (async () => {
    const none = path.join(SITE_ICONS, s.id + ".none");
    try { if (Date.now() - fs.statSync(none).mtimeMs < 7 * 864e5) return { file: null }; } catch { /* not marked */ }
    const r = await Promise.race([siteDeps.inspect(s.url).catch(() => null), new Promise((res) => setTimeout(() => res(null), siteDeps.budget))]);
    if (!r || !r.ok) return { file: null, offline: true };
    fs.mkdirSync(SITE_ICONS, { recursive: true });
    let tmp = null;
    try { tmp = r.iconToken ? fs.readdirSync(TMP_DIR).find((x) => x.startsWith(r.iconToken)) : null; } catch { /* none */ }
    if (!tmp || r.iconGenerated) {
      if (tmp) fs.rmSync(path.join(TMP_DIR, tmp), { force: true });
      fs.writeFileSync(none, "");
      return { file: null, themeColor: r.themeColor || null };
    }
    const file = path.join(SITE_ICONS, s.id + path.extname(tmp));
    fs.copyFileSync(path.join(TMP_DIR, tmp), file);
    fs.rmSync(path.join(TMP_DIR, tmp), { force: true });
    return { file, themeColor: r.themeColor || null };
  })().finally(() => siteBusy.delete(s.id));
  siteBusy.set(s.id, p);
  return p;
}
export async function siteIcons(ids) {
  const c = siteCatalog();
  const want = [...new Set(Array.isArray(ids) ? ids : [])].filter((id) => typeof id === "string" && SITE_ID.test(id)).slice(0, 24);
  const icons = {};
  const todo = [];
  for (const id of want) {
    const u = siteIconUrl(id);
    if (u) icons[id] = u;
    else { const s = c.sites.find((x) => x.id === id); if (s) todo.push(s); }
  }
  for (let i = 0; i < todo.length; i += 4) {               // four at a time
    await Promise.all(todo.slice(i, i + 4).map(async (s) => { const r = await fetchSiteIcon(s); if (r.file) icons[s.id] = siteIconUrl(s.id); }));
  }
  return { ok: true, icons };
}
export async function addSite(id) {
  const s = siteCatalog().sites.find((x) => x.id === id);
  if (!s) return { ok: false, error: "unknown site", code: 404 };
  if (siteIsInstalled(s, siteInstalledSet())) return { ok: true, id, already: true };
  const dir = path.join(USER_APPS_DIR, id);
  const b = webappBrowser();
  const shared = b.id === "chromium" && installed("phone");
  let out, how;
  if (siteBundled(id)) {
    const m = readJSON(path.join(SITES_DIR, id, "manifest.json"), null);
    if (!m || !m.url) return { ok: false, error: "bad site manifest", code: 500 };
    fs.mkdirSync(dir, { recursive: true });
    if (m.icon) fs.copyFileSync(path.join(SITES_DIR, id, m.icon), path.join(dir, path.basename(m.icon)));
    out = { ...m, browser: b.id, appKey: sha(id + m.url).slice(0, 16), ...(m.icon ? { icon: path.basename(m.icon) } : {}), ...(shared ? { shared: true } : {}) };
    how = m.icon ? "bundled" : null;
  } else {
    let file = siteIconFile(id), themeColor = cssColor(s.themeColor);
    if (!file) { const r = await fetchSiteIcon(s); file = r.file; themeColor = themeColor || cssColor(r.themeColor); }
    fs.mkdirSync(dir, { recursive: true });
    let icon = null;
    if (file) { icon = "icon" + path.extname(file); fs.copyFileSync(file, path.join(dir, icon)); how = "site"; }
    else {
      const cat = siteCatalog().categories.find((x) => x.id === s.cat);
      if (await letterIcon(s.name, siteHost(s.url), themeColor || (cat && cat.color), path.join(dir, "icon.png"))) { icon = "icon.png"; how = "letter"; }
      else how = null;
    }
    const host = new URL(s.url).hostname;
    out = { type: "webapp", name: s.name, url: s.url, browser: b.id, appKey: sha(id + s.url).slice(0, 16),
      themeColor: themeColor || null, ...(themeColor ? { color: themeColor } : {}), description: "Web app for " + host,
      ...(icon ? { icon } : {}), ...(shared ? { shared: true } : {}), ...(s.scope ? { scope: s.scope } : {}) };
  }
  writeJSON(path.join(dir, "manifest.json"), out);
  if (b.id === "chromium") ensureChromiumDesktop(id, out, webappCommand(id, out), dir);
  desktopIndex(true);
  return { ok: true, id, icon: how };
}

// Links opened by other apps (xdg-open) go to the chosen browser too.
function setMimeDefaults(b) {
  if (!b?.desktop || !which("xdg-mime")) return;
  if (b.id === "phone") ensureBrowserFiles();
  // one call for all three: parallel xdg-mime runs race on mimeapps.list and lose writes
  spawn("xdg-mime", ["default", b.desktop, "x-scheme-handler/http", "x-scheme-handler/https", "text/html"],
    { env: ENV, stdio: "ignore" });
}

// ---- the Browser's new tab page ------------------------------------------------------------
// What a new tab shows, and the Browser when it has no tab to bring back: settings.browserHome {kind, url}.
// Owner 2026-11-25: google.com itself by default (Google's own page, its logo and Doodles drawn by Google; nothing of
// Google's is bundled), or the built-in page (config/chromium-webapp/newtab.html: works offline, a plain search bar
// that names the search engine), DuckDuckGo, Bing, a blank page, or any address. Chosen in the Browser's menu (bar.py,
// "New tab page") or Settings > Default apps; both POST /api/browser {home: {kind, url?}}. bar.py reads it when it
// starts (GET /api/browser) and is told of a change on its socket ({home}); it hands it to the extension, which opens
// new tabs with it at once and shows the built-in page instead when the address cannot be reached (bg.js "new tab page").
const HOME_PAGES = [
  { id: "google", name: "Google", url: "https://www.google.com/" },
  { id: "builtin", name: "Built-in page", url: "", note: "Works offline" },
  { id: "duckduckgo", name: "DuckDuckGo", url: "https://duckduckgo.com/" },
  { id: "bing", name: "Bing", url: "https://www.bing.com/" },
  { id: "blank", name: "Blank page", url: "about:blank" },
  { id: "custom", name: "Custom address", url: "" },
];
// A custom address as typed -> the address to open, or null: http or https only (https when no scheme was typed), a
// host with a dot (or localhost, or an IP address), no spaces, no user:password, at most 2000 characters.
export function homeAddress(text) {
  let s = String(text || "").trim();
  if (!s || s.length > 2000 || /\s/.test(s)) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(javascript|data|file|about|chrome|blob|view-source):/i.test(s)) return null;
    s = "https://" + s;
  }
  let u;
  try { u = new URL(s); } catch { return null; }
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null;
  const h = u.hostname;
  if (!(h === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || /^\[[0-9a-f:.]+\]$/i.test(h) || /^[^.\s]+(\.[^.\s]+)+$/.test(h))) return null;
  return u.href;
}
// The name of Chromium's default search engine, for the built-in page's search bar ("Search with ..."). Chromium keeps
// it in the profile's Preferences only once it was changed in its settings; until then it is Google. Read at most
// once in 30 s (the file is rewritten often while the browser runs).
let engineSeen = { at: 0, name: "Google" };
function searchEngine() {
  if (Date.now() - engineSeen.at < 30000) return engineSeen.name;
  let name = "Google";
  try {
    const d = JSON.parse(fs.readFileSync(path.join(BROWSER_PROFILE, "Default/Preferences"), "utf8")).default_search_provider_data;
    const t = d && (d.template_url_data || d.mirrored_template_url_data);
    if (t && typeof t.short_name === "string" && t.short_name.trim()) name = t.short_name.trim().slice(0, 40);
  } catch { /* no profile yet, or not JSON while it is being written */ }
  engineSeen = { at: Date.now(), name };
  return name;
}
export function browserHome() {
  const h = settings.browserHome && typeof settings.browserHome === "object" ? settings.browserHome : {};
  const custom = homeAddress(h.url) || "";
  let kind = HOME_PAGES.some((x) => x.id === h.kind) ? h.kind : "google";
  if (kind === "custom" && !custom) kind = "google";
  return { kind, url: kind === "custom" ? custom : HOME_PAGES.find((x) => x.id === kind).url, custom, engine: searchEngine(),
    choices: HOME_PAGES.map(({ id, name, url, note }) => ({ id, name, url: id === "custom" ? custom : url, ...(note ? { note } : {}) })) };
}
function setBrowserHome(h) {
  const kind = String((h && h.kind) || "");
  if (!HOME_PAGES.some((x) => x.id === kind)) return { ok: false, error: "unknown page" };
  const cur = settings.browserHome && typeof settings.browserHome === "object" ? settings.browserHome : {};
  let url = h.url === "" ? "" : homeAddress(cur.url) || "";      // a custom address stays when another page is picked (url "" forgets it)
  if (kind === "custom") {
    url = homeAddress(h.url !== undefined ? h.url : cur.url);
    if (!url) return { ok: false, error: "That is not a web address. Try one like example.com or https://example.com/page" };
  }
  settings.browserHome = { kind, ...(url ? { url } : {}) };
  saveSettings();
  const home = browserHome();
  barCommand({ home }).catch(() => {});                  // the running browser: its next new tab uses it
  return { ok: true, home };
}

// ---- routes ----------------------------------------------------------------------------

export async function handle(p, method, body) {
  if (p === "/api/browser") {
    if (method === "POST" && body && body.home !== undefined) {         // the new tab page (above)
      const r = setBrowserHome(body.home);
      if (!r.ok) return r;
    } else if (method === "POST") {
      if (!BROWSERS[body.id]) return { ok: false, error: "unknown browser" };
      settings.browser = body.id; saveSettings();
      setMimeDefaults(BROWSERS[body.id]);
      broadcast({ type: "reload", path: "apps/browser" });
    }
    const d = defaultBrowser();
    return { ok: true, id: d.id, name: d.name, class: d.class, iconName: d.iconName, installed: ORDER.filter(installed), available: ORDER,
      webappBrowser: webappBrowser().id, home: browserHome() };
  }
  if (p === "/api/webapps/inspect" && method === "POST") return inspect(body.url, body.icons, { themeColor: body.themeColor, background: body.background });
  // Which web app takes this link, if any: {app: id|null, name, url}. For the browser's hosts
  // (open-host, bar.py: "Open in app" and links from app windows).
  if (p === "/api/webapps/route" && method === "POST") {
    const hit = typeof body.url === "string" ? webappForUrl(body.url) : null;
    return hit ? { app: hit.id, name: hit.m.name, url: hit.url } : { app: null };
  }
  if (p === "/api/webapps/add" && method === "POST") return add(body);
  // Popular sites (the catalog, see "Popular sites" above): GET lists them, POST {ids} installs, /icons fetches icons.
  if (p === "/api/webapps/sites" && method === "GET") return { ok: true, ...sites() };
  if (p === "/api/webapps/sites/icons" && method === "POST") return siteIcons(body && body.ids);
  if (p === "/api/webapps/sites" && method === "POST") {
    const ids = [...new Set(Array.isArray(body && body.ids) ? body.ids.filter((x) => typeof x === "string") : [])].slice(0, 64);
    const known = new Set(siteCatalog().sites.map((s) => s.id));
    if (!ids.some((id) => known.has(id))) return { ok: false, error: "unknown site", results: ids.map((id) => ({ id, ok: false, error: "unknown site" })) };
    const work = async () => {
      const results = [];
      for (let i = 0; i < ids.length; i += 4) {             // four at a time: an icon fetch each, at most ~12 s
        results.push(...await Promise.all(ids.slice(i, i + 4).map(async (id) => {
          try { return { id, ...(await addSite(id)) }; } catch (e) { return { id, ok: false, error: String(e.message || e) }; }
        })));
        if (body.background && results.some((r) => r.ok && !r.already)) broadcast({ type: "reload", path: "apps/" });
      }
      if (results.some((r) => r.ok && !r.already)) broadcast({ type: "reload", path: "apps/" });   // as modsbackup's restore
      return { ok: results.every((r) => r.ok), results };
    };
    // background: the first run goes on at once; the Home grid fills in as each batch lands.
    if (body.background === true) { work().catch(() => {}); return { ok: true, started: ids.length }; }
    return work();
  }
  return undefined;
}
