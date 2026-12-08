// First run (owner 2026-11-18: "some onboarding flow for first time users (simple, skippable)"; 2026-11-25: one flow,
// in place, nothing hands off to Settings or another app). The page side is ui/welcome.js; docs/ONBOARDING.md has the
// pages and the rules.
//   GET  /api/welcome               -> {ok, show, done, store, setup: {ran, step, done}, page, install}
//   POST /api/welcome {done: true, how}  -> {ok}  the flow ended (finished or Skip); it never shows by itself again
//   POST /api/welcome {page, setupStep?, setupDone?} -> {ok}  where the flow is, so a reload comes back on that page.
//                                            setupStep (an integer) only on a release image's first boot: it marks the
//                                            run as a first-boot one (setup.ran), so the reload resumes it as that
//   POST /api/welcome {warm: true}  -> {ok, started}  fill Bazaar's catalog cache in the background once (the page sends it
//                                            once Wi-Fi is up), so the store's first open shows apps instead of ~20 s of "Refreshing"
//   POST /api/welcome {online: true, check?} -> {ok, online}  is the internet reachable (check: true has NetworkManager check again)
//   POST /api/welcome {open: true, page?} -> {ok}  show it now (an agent); event {type: "welcome", open: true}; page "sites":
//                                            only the popular-sites picker, as a sheet ("Add sites")
//   GET  /api/welcome/apps          -> {ok, apps: [{id, name, blurb, glyph, installed, icon}], install}
//                                            the "Get apps" page: a short list of phone-ready Flathub apps (icon: a data:
//                                            URL from the local appstream cache, or null when it has none yet)
//   POST /api/welcome {install: [ids]} -> {ok, install}  installs those (only ids from that list) for the user in the
//                                            background, one after another, once the phone is online (it waits up to 30
//                                            minutes); events {type: "welcome-install", ...install} and a notification at the end
// State: settings.json "welcome" = {done, at, how, setup: {step, done}, page}. A phone that already has a Home Screen layout
// when this module first runs (the owner's, made before the welcome existed) counts as done ("existing").
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { settings, saveSettings, broadcast, run, which, ENV } from "./util.mjs";

// The app store, best first (docs/APP-STORE.md): Bazaar, then GNOME Software.
const STORES = [
  { desktop: "io.github.kolunmi.Bazaar", name: "Bazaar" },
  { desktop: "org.gnome.Software", name: "Software" },
];
export function store() {
  for (const s of STORES) if (fs.existsSync(`/usr/share/applications/${s.desktop}.desktop`)) return s;
  return null;
}

// bazaar-daemon --no-window-refresh syncs the remotes and quits (Bazaar docs/overview.md). Once per server run, and only
// while Bazaar has no cache yet. #342: Bazaar shows "Can't Reach Flathub" whenever the remote exists but its fetch of
// Flathub's lists failed, so the warm waits until NetworkManager reports full internet and the clock has synced (or a
// minute online has passed, for networks that block NTP), checking every 5 s for up to 10 minutes.
const SYNCED = "/run/systemd/timesync/synchronized";
let warmed = false, warming = false;
// Online: NetworkManager's connectivity "full". When NetworkManager has no connectivity check of its own ("unknown"),
// or says limited or portal, fetch GNOME's check page like wifiplus.mjs does; "none" means offline.
export async function online(check = false) {
  const r = check ? await run("nmcli", ["networking", "connectivity", "check"], { timeout: 6000 })
    : await run("nmcli", ["-t", "-f", "CONNECTIVITY", "general"], { timeout: 2000 });
  const c = r.ok ? r.out.split("\n")[0].trim() : "";
  if (c === "full") return true;
  if (c === "none") return false;
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 4000);
  try {
    const res = await fetch("http://nmcheck.gnome.org/check_network_status.txt", { redirect: "manual", signal: ctl.signal });
    return res.ok && (await res.text()).trim().startsWith("NetworkManager is online");
  } catch { return false; } finally { clearTimeout(t); }
}
function warm() {
  const s = store();
  if (warmed || warming || !s || s.name !== "Bazaar" || fs.existsSync(os.homedir() + "/.cache/io.github.kolunmi.Bazaar")) return false;
  warming = true;
  let tries = 0, onlineFor = 0;
  const tick = async () => {
    const up = await online(tries % 6 === 5).catch(() => false);
    onlineFor = up ? onlineFor + 1 : 0;
    if (up && (fs.existsSync(SYNCED) || onlineFor >= 12)) {
      warmed = true; warming = false;
      try { spawn("bazaar-daemon", ["--no-window-refresh"], { detached: true, stdio: "ignore" }).on("error", () => {}).unref(); } catch { /* none */ }
      return;
    }
    if (++tries < 120) setTimeout(tick, 5000); else warming = false;
  };
  tick();
  return true;
}

// ---- Get apps (owner 2026-11-25: the page opened Bazaar, which took the owner out of the flow) ----
// A short list of adaptive apps from Flathub (aarch64 builds checked on the phone, 2026-11-25), none of them doing what a
// built-in app does or one the owner removed (docs/AGENTS.md "Removed by the owner"). Installed as user Flatpaks like
// Bazaar does (user remote, no password prompt); they reach the Home screen through the desktop index (docs/APP-STORE.md).
// glyph: the page draws its own icon when the appstream cache has none yet (a fresh phone that has not been online).
export const CATALOG = [
  { id: "org.gnome.Fractal", name: "Fractal", blurb: "Chat on Matrix", glyph: "chat" },
  { id: "dev.geopjr.Tuba", name: "Tuba", blurb: "Mastodon and the fediverse", glyph: "social" },
  { id: "de.haeckerfelix.Shortwave", name: "Shortwave", blurb: "Thousands of internet radio stations", glyph: "radio" },
  { id: "com.github.geigi.cozy", name: "Cozy", blurb: "Listen to audiobooks", glyph: "book" },
  { id: "com.github.hugolabe.Wike", name: "Wike", blurb: "Read Wikipedia", glyph: "globe" },
  { id: "io.github.mrvladus.List", name: "Errands", blurb: "To-do lists", glyph: "check" },
  { id: "com.belmoussaoui.Authenticator", name: "Authenticator", blurb: "Two-factor sign-in codes", glyph: "key" },
  { id: "io.github.seadve.Mousai", name: "Mousai", blurb: "Find out what song is playing", glyph: "music" },
  { id: "org.gnome.Sudoku", name: "Sudoku", blurb: "The number puzzle", glyph: "grid" },
  { id: "org.gnome.Chess", name: "Chess", blurb: "Play the computer or a friend", glyph: "chess" },
];
const FLATPAK_USER = () => path.join(os.homedir(), ".local/share/flatpak");
const isInstalled = (id) => fs.existsSync(path.join(FLATPAK_USER(), "app", id)) || fs.existsSync(path.join("/var/lib/flatpak/app", id));
function appIcon(id) {
  for (const size of ["128x128", "64x64"]) {
    const f = path.join(FLATPAK_USER(), "appstream/flathub/aarch64/active/icons", size, id + ".png");
    try {
      const st = fs.statSync(f);
      if (st.size > 0 && st.size < 96 * 1024) return "data:image/png;base64," + fs.readFileSync(f).toString("base64");
    } catch { /* none */ }
  }
  return null;
}
const hasFlathub = () => !!which("flatpak") && (fs.existsSync(path.join(FLATPAK_USER(), "repo")) || fs.existsSync("/usr/share/phone/flathub.flatpakrepo"));

let job = null;   // {queue, current, done, failed, state: waiting|installing|finished, at}
const pubJob = () => job ? { state: job.state, queue: [...job.queue], current: job.current, done: [...job.done], failed: [...job.failed] } : null;
const tellJob = () => broadcast({ type: "welcome-install", ...pubJob() });
const nameOf = (id) => (CATALOG.find((a) => a.id === id) || {}).name || id;
// Test hook: what runs an install (the default spawns flatpak) and how online is checked.
export const deps = {
  online: () => online(true).catch(() => false),
  install: (id) => new Promise((resolve) => {
    let p;
    try {
      p = spawn("flatpak", ["install", "--user", "--noninteractive", "-y", "flathub", id], { env: ENV, stdio: "ignore" });
    } catch { resolve(false); return; }
    p.on("error", () => resolve(false));
    p.on("close", (code) => resolve(code === 0));
  }),
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};
async function runJob() {
  // Online first (a fresh phone may finish the flow before Wi-Fi is up): every 10 s for up to 30 minutes.
  for (let i = 0; i < 180 && !(await deps.online()); i++) await deps.wait(10000);
  job.state = "installing"; tellJob();
  while (job.queue.length) {
    job.current = job.queue.shift(); tellJob();
    const ok = await deps.install(job.current);
    (ok ? job.done : job.failed).push(job.current);
    job.current = null; tellJob();
  }
  job.state = "finished"; job.at = Date.now(); tellJob();
  if (job.done.length) broadcast({ type: "reload", path: "apps/" });
  if (!process.env.NODE_TEST_CONTEXT && (job.done.length || job.failed.length)) {
    try {
      const n = await import("./notifications.mjs");
      const names = job.done.map(nameOf).join(", ");
      n.notify(job.failed.length
        ? { app: "Apps", title: job.done.length ? "Some apps did not install" : "The apps did not install",
          body: (names ? names + " are on your Home screen. " : "") + job.failed.map(nameOf).join(", ") + " can be installed from the App Store." }
        : { app: "Apps", title: job.done.length === 1 ? names + " is ready" : "Your apps are ready", body: names + (job.done.length === 1 ? " is" : " are") + " on your Home screen." });
    } catch { /* no notification */ }
  }
}
export function install(ids) {
  const want = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === "string" && CATALOG.some((a) => a.id === id) && !isInstalled(id));
  if (!want.length) return { ok: true, install: pubJob() };
  if (!hasFlathub()) return { ok: false, error: "Flatpak is not set up on this phone" };
  if (job && job.state !== "finished") {
    for (const id of want) if (!job.queue.includes(id) && job.current !== id && !job.done.includes(id)) job.queue.push(id);
    tellJob();
    return { ok: true, install: pubJob() };
  }
  job = { queue: [...new Set(want)], current: null, done: [], failed: [], state: "waiting", at: Date.now() };
  tellJob();
  runJob().catch(() => { if (job) { job.state = "finished"; tellJob(); } });
  return { ok: true, install: pubJob() };
}

if (!settings.welcome || typeof settings.welcome !== "object") {
  const existing = Array.isArray(settings.appsPages) || (Array.isArray(settings.appsOrder) && settings.appsOrder.length > 0);
  settings.welcome = existing ? { done: true, at: Date.now(), how: "existing" } : { done: false };
  saveSettings();
}

const PAGE_RE = /^[a-z]{2,16}$/;
export async function handle(p, method, b) {
  if (p === "/api/welcome/apps" && method === "GET") {
    const ok = hasFlathub();
    return { ok: true, apps: ok ? CATALOG.map((a) => ({ ...a, installed: isInstalled(a.id), icon: appIcon(a.id) })) : [], install: pubJob() };
  }
  if (p !== "/api/welcome") return undefined;
  const w = settings.welcome;
  // setup: a release image's first boot (the password flag, shell/setup.mjs) runs the whole flow, setup pages first.
  // {ran, step, done}: the page saves where it is, so a reload resumes there (owner, 8.1: a reload mid-setup dropped
  // setup's later pages, and the welcome then asked Wi-Fi and the passcode again).
  const su = w.setup || {};
  const setup = { ran: Number.isInteger(su.step), step: Number.isInteger(su.step) ? su.step : null, done: !!su.done };
  if (method === "GET") return { ok: true, show: !w.done, done: !!w.done, store: store(), setup, page: PAGE_RE.test(w.page || "") ? w.page : null, install: pubJob() };
  if (method !== "POST") return undefined;
  if (b && (Number.isInteger(b.setupStep) || b.setupDone === true || typeof b.page === "string")) {
    const next = { ...su };
    if (Number.isInteger(b.setupStep) && b.setupStep >= 0 && b.setupStep < 64) next.step = b.setupStep;
    if (b.setupDone === true) { next.done = true; if (!Number.isInteger(next.step)) next.step = 0; }
    const upd = { ...settings.welcome };
    if (Number.isInteger(next.step) || next.done) upd.setup = next;
    if (typeof b.page === "string" && PAGE_RE.test(b.page) && !upd.done) upd.page = b.page;
    settings.welcome = upd; saveSettings();
    return { ok: true };
  }
  if (b && Array.isArray(b.install)) return install(b.install);
  if (b && b.warm === true) return { ok: true, started: warm() };
  if (b && b.online === true) return { ok: true, online: await online(b.check === true).catch(() => false) };
  if (b && b.open === true) { broadcast({ type: "welcome", open: true, ...(b.page === "sites" ? { page: "sites" } : {}) }); return { ok: true }; }
  if (b && b.done === true) {
    if (!w.done) {
      settings.welcome = { ...(w.setup ? { setup: w.setup } : {}), done: true, at: Date.now(), how: b.how === "skip" ? "skip" : "finished" };
      saveSettings();
    }
    return { ok: true };
  }
  return { ok: false, error: "send {done: true}, {page}, {install}, {warm: true} or {open: true}" };
}
