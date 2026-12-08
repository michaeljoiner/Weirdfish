// Software update: list pending package updates (checkupdates from pacman-contrib, which syncs a private copy of the
// databases in ~/.local/share/phone/checkup-db, so nothing changes until install) and install them with a snapper
// snapshot first. The install runs pacman through the phone-sudo guard in the user unit phone-update (systemd-run), so
// a phone-server restart in the middle (nodejs itself may be upgraded) does not stop it. Never reboots; says when a
// restart is needed.
// Before the snapshot, a dry run (`pacman -Sup` against the private copy, as the phone user, no root, no lock) checks that the
// transaction resolves; when it does not (2026-11-18: aquamarine 0.16 and hyprgraphics 0.6 broke our held Hyprland
// 0.56), nothing is snapshotted or installed and the answer says why in plain words. Packages the port builds itself
// are held with IgnorePkg in /etc/pacman.conf (docs/SOFTWARE.md "Updates"). Keyrings go first in their own step.
// When openssl moves to a new major version, openssl-<old major> is installed in the same transaction: port binaries
// that pacman does not know about (fpjv-backend) link the old libcrypto.
// Checks happen when asked (Settings > Software update) and once a day by themselves ("Check automatically", on by
// default, board #55, #684): one timer to 20 h after the last check, looked at again after every wake (timers do not run
// in suspend; $XDG_RUNTIME_DIR/phone-screen changes at each wake). New updates bring one notification ("3 updates
// available", a tap opens Software update); the same list never notifies twice. Nothing installs by itself. The
// progress timer runs only while an install is in progress.
//   GET  /api/updates          -> {ok, available, checkedAt, updates:[{name, from, to, ignored}], held,
//                                  running, phase, done, total, pkg, result, log}
//   POST /api/updates/check    -> same, after a fresh check (needs the network, up to 2 min)
//   POST /api/updates/install {packages?} -> {ok, snapshot} at once; progress through GET and `updates` events.
//                                  packages: only these (each must be pending, and none may pull in another upgrade)
//   POST /api/updates/auto {on} -> {ok, auto}: the daily check (GET has `auto` and `nextCheck`)
//   POST /api/updates/undo {snapshot, force?} -> {ok, reverted, backup} | {ok:false, error, conflicts?}: revert one update
//                                  on / (phone-core undo-update: file level, pre..post, a backup snapshot first; #40)
//   POST /api/updates/hold {name, on} -> {ok, holds}: keep a package at its installed version (GET has `holds`)
// Install and auto are refused while the phone is locked (shell/lockstate.mjs).

import fs from "node:fs";
import path from "node:path";
import { STATE_DIR, RUN_DIR, ENV, readJSON, writeJSON, run, which, broadcast, settings, saveSettings } from "./util.mjs";
import { notify } from "./notifications.mjs";
import { lockRefusal } from "./lockstate.mjs";
import { SUDO as REAL_SUDO, core } from "./agentsroot.mjs";
import { modsResult, laterCheck } from "./modscheck.mjs";

const CACHE = path.join(STATE_DIR, "updates.json");
const LOG = path.join(STATE_DIR, "update.log");
const CHECK_DB = path.join(STATE_DIR, "checkup-db");     // checkupdates' private copy of the sync databases
const UNIT = "phone-update";
const SUDO = `${REAL_SUDO} ${core().join(" ")}`;          // root's phone-core, which checks the words and goes on to the phone-sudo guard (#242)
const MIN_FREE_FULL = 4 * 2 ** 30, MIN_FREE_FEW = 1 * 2 ** 30;   // free space on / before an install
// An install needs the charger or 30% (#132). On battery the phone suspends 5 s after the screen goes off, so the unit
// also holds a "sleep" inhibitor for as long as pacman runs (idled waits for it): a suspend, then a freeze or a flat
// battery, in the middle of a transaction leaves half-installed packages. Not "idle": the screen may still go off.
const MIN_BATTERY = 30;
const PS = process.env.PHONE_POWER_SUPPLY || "/sys/class/power_supply";
const readPs = (f) => { try { return fs.readFileSync(path.join(PS, f), "utf8").trim(); } catch { return null; } };
export function powerOk() {
  const capText = readPs("qcom-battmgr-bat/capacity"), status = readPs("qcom-battmgr-bat/status");
  const plugged = readPs("qcom-battmgr-usb/online") === "1" || status === "Charging" || status === "Full";
  const cap = capText === null ? NaN : Number(capText);
  if (plugged || !Number.isFinite(cap) || cap >= MIN_BATTERY) return { ok: true };   // no battery reading: not refused
  return { ok: false, error: `The battery is at ${cap}%. Plug in the phone, or charge it to ${MIN_BATTERY}%, to install updates.` };
}
export function diskOk(min, root = "/") {
  let free;
  try { const s = fs.statfsSync(root); free = s.bavail * s.bsize; } catch { return { ok: true }; }
  if (free >= min) return { ok: true };
  const gb = (n) => (n / 2 ** 30).toFixed(1).replace(/\.0$/, "");
  return { ok: false, error: `Only ${gb(free)} GB is free. Updates need ${gb(min)} GB: free some space in Settings > Storage first.` };
}
// After these the running system is a mix of old and new: restart the phone. The kernel is not
// a pacman package here (it is built and flashed separately), so it never shows up.
const REBOOT_RE = /^(linux-firmware.*|systemd|systemd-libs|systemd-sysvcompat|glibc|openssl|mesa|vulkan-freedreno|libdrm|hyprland|aquamarine|hyprutils|hyprgraphics|wayland|dbus|dbus-broker.*|pipewire.*|wireplumber|webkitgtk-6\.0|gtk4|nodejs|python|bluez.*|networkmanager|iio-sensor-proxy|greetd.*)$/;
const NAME_RE = /^[a-z0-9@._+-]+$/;
const HOLDS = process.env.PHONE_HOLDS || "/etc/pacman.d/phone-holds.conf";   // the owner's holds (phone-core hold)
export function readHolds(file = HOLDS) {
  try {
    return fs.readFileSync(file, "utf8").split("\n").map((l) => l.match(/^\s*IgnorePkg\s*=\s*(.*)$/)).filter(Boolean)
      .flatMap((m) => m[1].split(/\s+/)).filter((n) => NAME_RE.test(n));
  } catch { return []; }
}

let cache = readJSON(CACHE, { checkedAt: null, updates: [] });
let job = null;      // {phase, done, total, pkg, snapshot, startedAt, only}
let starting = false;   // an install is between its first check and the unit start (single flight)
let result = cache.result || null;
let timer = 0;
let checking = null;

const sc = (...a) => run("systemctl", ["--user", ...a], { timeout: 8000 });

export function parse(out) {
  return out.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = l.match(/^(\S+)\s+(\S+)\s+->\s+(\S+)(\s+\[ignored\])?/);
    return m ? { name: m[1], from: m[2], to: m[3], ignored: !!m[4] } : null;
  }).filter(Boolean);
}

async function check() {
  if (checking) return checking;
  checking = (async () => {
    if (!which("checkupdates")) return { ok: false, error: "checkupdates is missing (sudo pacman -S pacman-contrib)" };
    // exit 0: updates, 2: none, 1: error (no network, mirror down)
    const r = await run("checkupdates", [], { timeout: 120000, env: { ...ENV, CHECKUPDATES_DB: CHECK_DB } });
    if (r.code !== 0 && r.code !== 2) return { ok: false, error: (r.err || "check failed").split("\n").pop().slice(0, 200) };
    // checkupdates leaves held packages out (grep -v '[...]'); pacman -Qu on its fresh copy lists them with [ignored]
    const q = await run("pacman", ["-Qu", "--dbpath", CHECK_DB], { timeout: 30000, env: { ...ENV, LANG: "C", LC_ALL: "C" } });
    const all = parse(q.out);
    cache = { ...cache, checkedAt: Date.now(), updates: all.length >= parse(r.out).length ? all : parse(r.out) };
    writeJSON(CACHE, cache);
    return { ok: true };
  })();
  try { return await checking; } finally { checking = null; }
}

// The pending list after pacman ran outside a clean finish (a failed or lost-track run, a reboot in between): drop what is
// now installed at the new version or not installed at all. Local and offline, unlike check(). Holds stay listed.
export function stillPending(updates, qOut) {
  const have = new Map(qOut.split("\n").map((l) => l.trim().split(/\s+/)).filter((x) => x.length >= 2));
  return (updates || []).filter((u) => u.ignored || (have.has(u.name) && have.get(u.name) !== u.to));
}

async function prune() {
  if (!(cache.updates || []).some((u) => !u.ignored)) return;
  const q = await run("pacman", ["-Q"], { timeout: 30000, env: { ...ENV, LANG: "C", LC_ALL: "C" } });
  if (q.code !== 0 || !q.out.trim()) return;
  const left = stillPending(cache.updates, q.out);
  if (left.length === cache.updates.length) return;
  cache = { ...cache, updates: left };
  writeJSON(CACHE, cache);
  broadcast({ type: "updates", running: !!job });
}

function tail(n = 12) {
  try {
    const s = fs.readFileSync(LOG, "utf8");
    return s.split("\n").filter((l) => l.trim() && !/^phone-update-/.test(l)).slice(-n).join("\n");
  } catch { return ""; }
}

// Plain words for pacman's errors (the owner saw only "Update failed" on 2026-11-18). text: pacman's output.
const pkgOf = (s) => s.replace(/\s*\(.*$/, "");
export function explain(text, { done = 0, total = 0, snapshot = null, held = null } = {}) {
  const t = String(text || "");
  const undo = snapshot ? ` Snapshot #${snapshot} has the phone as it was before.` : "";
  const nothing = done ? `The update stopped after ${done} of ${total || "?"} packages.${undo}` : "Nothing was installed.";
  let m;
  const breaks = [...t.matchAll(/installing (\S+) \(([^)]+)\) breaks dependency '([^']+)' required by (\S+)/g)];
  if (breaks.length) {
    const news = [...new Set(breaks.map((b) => b[1] + " " + b[2]))].join(" and ");
    const needs = [...new Set(breaks.map((b) => b[4]))].join(" and ");
    const heldOnes = held ? breaks.map((b) => b[4]).filter((n) => held.has(n)) : breaks.map((b) => b[4]);
    if (heldOnes.length) return `${nothing} The new ${news} would break ${needs}, which this phone keeps at its own build. Those packages need to be held too, or ${needs} rebuilt.`;
    return `${nothing} The new ${news} would break ${needs}, which is not part of this update. Install all updates instead.`;
  }
  if ((m = t.match(/(\S+): \/(\S+) exists in filesystem(?: \(owned by (\S+)\))?/))) return `${nothing} ${m[1]} wants to write /${m[2]}${m[3] ? ", which belongs to " + m[3] : ", which is already there"}.`;
  if ((m = t.match(/(\S+) and (\S+) are in conflict/))) return `${nothing} ${pkgOf(m[1])} and ${pkgOf(m[2])} can't be installed together.`;
  if ((m = t.match(/unable to satisfy dependency '([^']+)' required by (\S+)/))) return `${nothing} ${m[2]} needs ${m[1]}, which the repositories don't have yet. Try again later.`;
  if ((m = t.match(/target not found: (\S+)/))) return `${nothing} ${m[1]} is not in the repositories any more. Check again.`;
  if (/could not satisfy dependencies/.test(t)) return `${nothing} Some packages need versions that aren't available yet. Try again later.`;
  if (/(signature|PGP).*(invalid|unknown trust|corrupted)|invalid or corrupted package \(PGP/i.test(t)) return `${nothing} A package signature didn't check out, so pacman stopped. The keyring may be out of date.`;
  if (/unable to lock database/.test(t)) return "Another install is running right now. Try again when it ends.";
  if (/not enough free disk space/.test(t)) return `${nothing} There isn't enough free space.`;
  if (/failed retrieving file|failed to synchronize|Could not resolve host|download library error/i.test(t)) return `${nothing} The packages could not be downloaded. Check the connection and try again.`;
  if ((m = t.match(/phone-sudo: refused: ([^\n]+)/))) return `${nothing} The phone's safety guard refused it: ${m[1].slice(0, 160)}`;
  const last = t.split("\n").map((l) => l.trim()).filter((l) => l && !/^phone-update-/.test(l));
  const err = last.filter((l) => /^error:/.test(l)).pop() || last.pop() || "the update stopped";
  return `${nothing} pacman said: ${err.replace(/^error:\s*/, "").slice(0, 200)}`;
}

// Read pacman's plain (non-tty) output: ":: phase" lines, "Packages (N)", one " name downloading..." line per file and
// one "upgrading name..." line per package (without a tty there is no "(i/n)" prefix on these). The unit writes
// "phone-update-step NAME" before each pacman run (keyring, upgrade), and the counters start again there.
export function progressOf(s) {
  const p = { phase: "Starting", done: 0, total: 0, got: 0, pkg: "", upgraded: [], exit: null, nothing: false, step: "" };
  let fetching = false;
  for (const line of s.split("\n")) {
    const l = line.trim();
    let m;
    if ((m = l.match(/^phone-update-exit (\d+)/))) p.exit = Number(m[1]);
    else if ((m = l.match(/^phone-update-step (\S+)/))) { p.step = m[1]; p.done = 0; p.total = 0; p.got = 0; p.nothing = false; fetching = false; }
    else if (/^:: Synchronizing/.test(l)) p.phase = "Checking";
    else if (/^:: Retrieving packages/.test(l)) { p.phase = "Downloading"; fetching = true; }
    else if (/^:: Processing package changes/.test(l) || /checking package integrity/.test(l)) { p.phase = "Preparing"; fetching = false; }
    else if (/^:: Running post-transaction hooks/.test(l)) { p.phase = "Finishing"; p.pkg = ""; }
    else if (/there is nothing to do/.test(l)) p.nothing = true;
    else if ((m = l.match(/^Packages \((\d+)\)/))) p.total = Number(m[1]);
    else if (fetching && (m = l.match(/^(\S+) downloading\.\.\.$/))) { p.got++; p.pkg = m[1]; }
    else if ((m = l.match(/^(?:\(\d+\/\d+\) )?(upgrading|installing|reinstalling|downgrading|removing) (\S+?)(\.\.\.)?$/))) {
      p.phase = "Installing";
      p.done++; p.pkg = m[2];
      if (m[1] !== "removing") p.upgraded.push(m[2]);
    }
  }
  if (p.phase === "Downloading") { p.done = Math.min(p.got, p.total || p.got); }
  return p;
}
function progress() {
  try { return progressOf(fs.readFileSync(LOG, "utf8")); } catch { return null; }
}

function finish(p) {
  if (!job) return;   // a second overlapping poll: the first already finished and kept the snapshot
  clearInterval(timer); timer = 0;
  const ok = p && p.exit === 0;
  const upgraded = p ? [...new Set(p.upgraded)] : [];
  let log = "";
  try { log = fs.readFileSync(LOG, "utf8"); } catch { /* gone */ }
  result = {
    ok, at: Date.now(), snapshot: job.snapshot, upgraded, only: job.only || null,
    reboot: upgraded.some((n) => REBOOT_RE.test(n)),
    nothing: !!(p && p.nothing && !upgraded.length),
    error: ok ? null : explain(log, { done: upgraded.length, total: p && p.total, snapshot: job.snapshot,
      held: new Set((cache.updates || []).filter((u) => u.ignored).map((u) => u.name)) }),
    detail: ok ? "" : tail(20),
  };
  job = null;
  if (ok) {
    const got = new Set(upgraded);
    // a full run leaves only what pacman skipped (held); a run of a few drops just those
    cache.updates = result.only ? cache.updates.filter((u) => !got.has(u.name)) : cache.updates.filter((u) => u.ignored);
  }
  cache.result = result;
  writeJSON(CACHE, cache);
  broadcast({ type: "updates", running: false, result });
  if (upgraded.length) modsCheck(result);
  if (!ok) prune().catch(() => {});   // #262: a run that lost track still installed what it installed
}

// The mods check after an install, also a partial one, and after an undo (#276, #278, shell/mods.mjs afterUpdate): now,
// or at the next start when the phone needs a restart (then GET picks it up, modsLater). Its answer goes into
// result.mods (shell/modscheck.mjs: {line, checked, suspended}), the line Settings > Software update shows.
let modsP = Promise.resolve();
function modsCheck(r, kind = "packages") {
  modsP = import("./mods.mjs").then((m) => m.afterUpdate({ kind, restart: !!r.reboot })).then((c) => {
    const mods = modsResult(c);
    if (!mods || result !== r) return;
    result = { ...r, mods };
    cache.result = result;
    writeJSON(CACHE, cache);
    broadcast({ type: "updates", running: false, result });
  }).catch((e) => console.error(`updates: mods check: ${e.message}`));
}
// After a restart the check ran at the server's start (mods/pending-check.json): its answer joins the result here.
async function modsLater() {
  if (!result || result.mods || job) return;
  try {
    const m = await import("./mods.mjs");
    const mods = laterCheck(result, m.lastUpdateCheck(), ["packages", "undo"]);
    if (!mods) return;
    result = { ...result, mods };
    cache.result = result;
    writeJSON(CACHE, cache);
  } catch (e) { console.error(`updates: mods check: ${e.message}`); }
}
// tests (shell/test/updatesmods.test.mjs): finish a faked install without systemd or pacman
export const testing = { view: () => view(), finish: (p, j) => { job = { snapshot: null, ...j }; finish(p); return modsP.then(() => result); }, modsSettled: () => modsP };

const GONE_POLLS = 15;   // poll() runs once a second
const PACMAN_LOCK = process.env.PHONE_PACMAN_LOCK || "/var/lib/pacman/db.lck";   // the env is for tests
function logSize() { try { return fs.statSync(LOG).size; } catch { return -1; } }
function pacmanBusy() { return fs.existsSync(PACMAN_LOCK); }
// polls in a row that the unit has looked gone: a growing log or a held pacman lock starts the count again
export function goneCount(gone, prevSize, size, busy) { return size !== prevSize || busy ? 0 : (gone || 0) + 1; }

async function poll() {
  const p = progress();
  if (job && p) Object.assign(job, { phase: p.phase, done: p.done, total: p.total, pkg: p.pkg });
  const active = (await sc("is-active", UNIT)).out.trim();
  if (!job) return;   // an overlapping poll already finished the job
  if (p && p.exit != null) return finish(p);
  if (active === "active" || active === "activating") job.gone = 0;
  else {
    // The unit can end between reading the log and asking systemd: read the log once more.
    const q = progress();
    if (q && q.exit != null) return finish(q);
    // No exit line yet. An upgrade of systemd itself reexecutes the user manager, and while it does, is-active can
    // answer something else although the unit and its pacman go on (#288: "stopped after 61 of 242" on 2026-11-21,
    // and pacman finished all 242). Only call it stopped after GONE_POLLS polls in a row with the unit not active,
    // the log not growing and pacman's lock free; a stop with no exit line still counts as a failure then.
    const size = logSize();
    job.gone = goneCount(job.gone, job.logSize, size, pacmanBusy());
    job.logSize = size;
    if (job.gone >= GONE_POLLS) return finish(progress() || { exit: 1, upgraded: [] });
  }
  broadcast({ type: "updates", running: true, phase: job.phase, done: job.done, total: job.total, pkg: job.pkg, pacmanBusy: pacmanBusy() });
}

const C = { env: { ...ENV, LANG: "C", LC_ALL: "C" } };
const installed = async (name) => (await run("pacman", ["-Q", name], { timeout: 10000 })).ok;
const inRepo = async (name) => (await run("pacman", ["-Si", "--dbpath", CHECK_DB, name], { timeout: 10000 })).ok;

// What to run: [{step, args}], from the pending list. Throws an {error} answer when the request is wrong.
async function plan(only) {
  const pending = (cache.updates || []).filter((u) => !u.ignored);
  if (only) {
    const names = [...new Set(only)];
    const bad = names.filter((n) => typeof n !== "string" || !NAME_RE.test(n) || !pending.some((u) => u.name === n));
    if (bad.length) throw { ok: false, error: "Not in the update list: " + bad.join(", ").slice(0, 120) + ". Check again first." };
    return { steps: [{ step: "upgrade", args: ["-Sy", "--needed", "--noconfirm", ...names] }], names, full: false };
  }
  const steps = [];
  const keyrings = pending.map((u) => u.name).filter((n) => /-keyring$/.test(n) && NAME_RE.test(n));
  const extra = [];
  const ssl = pending.find((u) => u.name === "openssl");
  if (ssl) {
    const a = parseInt(ssl.from.replace(/^\d+:/, ""), 10), b = parseInt(ssl.to.replace(/^\d+:/, ""), 10);
    const compat = "openssl-" + a;
    if (a && b && a !== b && !(await installed(compat)) && (await inRepo(compat))) extra.push(compat);
  }
  if (keyrings.length) steps.push({ step: "keyring", args: ["-Sy", "--needed", "--noconfirm", ...keyrings] });
  steps.push({ step: "upgrade", args: [keyrings.length ? "-Su" : "-Syu", "--noconfirm", ...extra] });
  return { steps, extra, full: true };
}

// The dry run on checkupdates' copy: same answer as the real run would give at its "resolving dependencies" step.
async function dryRun(pl) {
  if (!fs.existsSync(path.join(CHECK_DB, "sync"))) return { ok: true };   // no copy yet (first run): pacman checks itself
  const args = pl.full ? ["-Sup", ...pl.extra] : ["-Sp", "--needed", ...pl.names];
  const r = await run("pacman", [...args, "--print-format", "%n", "--dbpath", CHECK_DB], { timeout: 60000, ...C });
  const held = new Set((cache.updates || []).filter((u) => u.ignored).map((u) => u.name));
  if (!r.ok) return { ok: false, error: explain(r.err + "\n" + r.out, { held }), detail: (r.err || r.out).split("\n").slice(-12).join("\n") };
  if (!pl.full) {
    const want = new Set(pl.names);
    const more = r.out.split("\n").map((l) => l.trim()).filter((l) => l && !/^(warning|::)/.test(l) && !want.has(l));
    if (more.length) return { ok: false, error: `Those need ${more.slice(0, 6).join(", ")}${more.length > 6 ? " and more" : ""} as well. Install all updates instead.` };
  }
  return { ok: true };
}

function refuse(error, detail = "") {
  result = { ok: false, at: Date.now(), snapshot: null, upgraded: [], nothing: false, reboot: false, error, detail };
  cache.result = result;
  writeJSON(CACHE, cache);
  broadcast({ type: "updates", running: false, result });
  return { ok: false, error };
}

async function install(only) {
  const locked = lockRefusal();
  if (locked) return locked;
  if (job || starting) return { ok: false, error: "An update is already running" };
  starting = true;     // set before the first await: a second tap or request waits for nothing and is refused
  try {
    if ((await sc("is-active", UNIT)).out.trim() === "active") return { ok: false, error: "An update is already running" };
    const power = powerOk();
    if (!power.ok) return power;
    const disk = diskOk(only ? MIN_FREE_FEW : MIN_FREE_FULL);
    if (!disk.ok) return disk;
    // the dry run needs checkupdates' copy of the databases (it moved to CHECK_DB on 2026-11-18)
    if (!fs.existsSync(path.join(CHECK_DB, "sync"))) { const c = await check(); if (!c.ok) return { ok: false, error: "Could not check for updates: " + c.error }; }
    let pl;
    try { pl = await plan(only); } catch (e) { return e && e.error ? e : { ok: false, error: String(e) }; }
    job = { phase: "Checking", done: 0, total: 0, pkg: "", snapshot: null, startedAt: Date.now(), only: only ? pl.names : null };
    broadcast({ type: "updates", running: true, phase: job.phase });
    const dry = await dryRun(pl);
    if (!dry.ok) { job = null; return refuse(dry.error, dry.detail); }
    job.phase = "Snapshot";
    broadcast({ type: "updates", running: true, phase: job.phase });
    const s = await run(REAL_SUDO, core("snapshot-update"), { timeout: 60000 });
    const snap = Number(s.out.trim());
    if (!s.ok || !Number.isFinite(snap)) {
      job = null;
      return refuse("Could not take the snapshot, so nothing was installed: " + (s.err || "snapper failed").slice(0, 200));
    }
    job.snapshot = snap;
    try { fs.writeFileSync(LOG, ""); } catch { /* the unit truncates it anyway */ }
    await sc("reset-failed", UNIT);
    // every step's args are fixed words or checked package names (NAME_RE): safe inside sh -c
    const body = pl.steps.map((st) => `{ echo "phone-update-step ${st.step}"; ${SUDO} pacman ${st.args.join(" ")}; }`).join(" && ");
    // the after-update snapshot (paired with snap) is what "Undo this update" reverts to; taken in the unit, so a
    // server restart mid-install still gets it, and after a failed run too (a partial update can be undone)
    const r = await run("systemd-run", ["--user", "--quiet", "--collect", `--unit=${UNIT}`, "-p", `StandardOutput=truncate:${LOG}`,
      "-p", "StandardError=inherit", "-p", "Nice=10", "-E", "LANG=C", "-E", "LC_ALL=C",
      "systemd-inhibit", "--what=sleep", "--who=Software update", "--why=Installing updates", "--mode=block",
      "sh", "-c", `echo "phone-update-snapshot ${snap}"; ${body}; rc=$?; ${SUDO} snapshot-update-done ${snap} >/dev/null 2>&1 || echo "phone-update-nopost"; echo "phone-update-exit $rc"`], { timeout: 15000 });
    if (!r.ok) {
      job = null;
      return refuse("Could not start the install: " + (r.err || "systemd-run failed").slice(0, 200));
    }
    timer = setInterval(() => { poll().catch(() => {}); }, 1000);
    return { ok: true, snapshot: snap };
  } finally { starting = false; }
}

// Undo one update (board #40): only the last result's snapshot or one the server took, never while an install runs.
// phone-snap answers JSON on stdout; exit 3 = later changes touched the same files (the UI asks, then sends force).
async function undo(snap, force) {
  if (!Number.isInteger(snap) || snap <= 0) return { ok: false, error: "No update to undo" };
  if (job || starting) return { ok: false, error: "An update is running" };
  if (!result || result.snapshot !== snap) return { ok: false, error: "Only the last update can be undone here" };
  if (result.undone) return { ok: false, error: "That update was already undone" };
  const r = await run(REAL_SUDO, core("undo-update", String(snap), ...(force ? ["--force"] : [])), { timeout: 600000 });
  let j = null;
  try { j = JSON.parse(r.out.trim().split("\n").pop()); } catch { /* not JSON */ }
  if (!j) return { ok: false, error: "Could not undo the update: " + (r.err || "phone-snap failed").trim().slice(0, 200) };
  if (j.ok) {
    const { mods: _installCheck, ...was } = result;   // the install's mods line no longer holds: the undo's check replaces it
    result = { ...was, undone: { at: Date.now(), backup: j.backup, reverted: j.reverted }, reboot: true };
    modsCheck(result, "undo");     // with the old packages after the restart
    cache.result = result;
    cache.checkedAt = null;     // the old versions are back: the next check lists them again
    writeJSON(CACHE, cache);
    broadcast({ type: "updates", ...view() });
  }
  return j;
}

function view() {
  return {
    ok: true,
    available: !!which("checkupdates"),
    checkedAt: cache.checkedAt,
    updates: cache.updates,
    held: (cache.updates || []).filter((u) => u.ignored).map((u) => u.name),
    holds: readHolds(),
    running: !!job,
    // pacman's lock is held: an install is going on (ours, or one this server lost track of), Settings says "Still
    // installing. Don't restart the phone" (#288)
    pacmanBusy: pacmanBusy(),
    ...(job ? { phase: job.phase, done: job.done, total: job.total, pkg: job.pkg, snapshot: job.snapshot } : {}),
    checking: !!checking,
    auto: autoOn(),
    nextCheck: autoOn() ? nextAuto : null,
    result,
    log: job ? tail(6) : "",
  };
}

// ---- the daily check ----
const DAY_CHECK_MS = 20 * 3600000, RETRY_MS = 3 * 3600000;
const autoOn = () => settings.updatesAuto !== false;
let autoTimer = 0, nextAuto = null;
function scheduleAuto(ms) {
  clearTimeout(autoTimer); autoTimer = 0; nextAuto = null;
  if (!autoOn()) return;
  nextAuto = Date.now() + ms;
  autoTimer = setTimeout(() => autoCheck().catch(() => {}), Math.min(Math.max(ms, 60000), 0x7fffffff));
}
async function autoCheck() {
  if (!autoOn()) return;
  if (job || checking) { scheduleAuto(RETRY_MS); return; }
  const due = (cache.checkedAt || 0) + DAY_CHECK_MS - Date.now();
  if (due > 0) { scheduleAuto(due); return; }
  const r = await check();
  if (!r.ok) { console.log("updates: daily check failed (" + (r.error || "?") + "), again in 3 h"); scheduleAuto(RETRY_MS); return; }
  const pending = (cache.updates || []).filter((x) => !x.ignored);
  const sig = pending.map((x) => x.name + " " + x.to).sort().join(",");
  console.log("updates: daily check, " + pending.length + " pending");
  if (pending.length && sig !== cache.notified) {
    cache.notified = sig;
    writeJSON(CACHE, cache);
    await notify({ app: "Software update", desktopEntry: "phone-updates", title: pending.length === 1 ? "1 update available" : pending.length + " updates available",
      body: "Tap to see them in Settings. Nothing installs until you say so.", urgency: "low", tag: "phone-updates",
      navigate: { view: "settings", section: "updates" } }).catch(() => {});
  }
  broadcast({ type: "updates", ...view() });
  scheduleAuto(DAY_CHECK_MS);
}
setTimeout(() => autoCheck().catch(() => {}), 5 * 60000);      // a few minutes after start: not in the boot rush
try {
  let wT = 0;
  fs.watch(RUN_DIR, (ev, f) => { if (f === "phone-screen") { clearTimeout(wT); wT = setTimeout(() => autoCheck().catch(() => {}), 20000); } });
} catch { /* no runtime dir (the Mac) */ }

export async function handle(p, method, b) {
  if (p === "/api/updates") { if (method === "POST") return undefined; await modsLater(); return view(); }
  if (method !== "POST") return undefined;
  if (p === "/api/updates/auto") {
    const locked = lockRefusal();
    if (locked) return locked;
    settings.updatesAuto = !!(b && b.on);
    saveSettings();
    if (autoOn()) scheduleAuto(Math.max(60000, (cache.checkedAt || 0) + DAY_CHECK_MS - Date.now())); else scheduleAuto(0);
    return { ok: true, auto: autoOn(), nextCheck: nextAuto };
  }
  if (p === "/api/updates/check") {
    if (job) return view();
    const r = await check();
    return r.ok ? view() : { ...view(), ok: false, error: r.error };
  }
  if (p === "/api/updates/undo") {
    const locked = lockRefusal();
    if (locked) return locked;
    return undo(b && b.snapshot, !!(b && b.force));
  }
  if (p === "/api/updates/hold") {
    const locked = lockRefusal();
    if (locked) return locked;
    const name = b && b.name;
    if (typeof name !== "string" || !NAME_RE.test(name) || name.length > 128 || name.startsWith("-")) return { ok: false, error: "Not a package name" };
    const r = await run(REAL_SUDO, core("hold", name, b.on ? "on" : "off"), { timeout: 15000 });
    if (!r.ok) return { ok: false, error: "Could not change the hold: " + (r.err || "phone-core failed").trim().slice(0, 200) };
    return { ok: true, holds: readHolds() };
  }
  if (p === "/api/updates/install") {
    const only = b && b.packages;
    if (only !== undefined && (!Array.isArray(only) || !only.length || only.length > 50)) return { ok: false, error: "packages: a list of 1 to 50 names" };
    return install(only);
  }
  return undefined;
}

// A server restart during an install: pick the unit up again (its log is still being written).
// Also when systemd does not call the unit active but pacman's lock is held and the log has no exit line yet (#288: the
// manager may be reexecuting after a systemd upgrade); poll() then waits for the exit line or the lock to clear.
setTimeout(async () => {
  let text = "";
  try { text = fs.readFileSync(LOG, "utf8"); } catch { /* none */ }
  const alive = (await sc("is-active", UNIT)).out.trim() === "active";
  if (!alive && !(pacmanBusy() && /^phone-update-snapshot /m.test(text) && !/^phone-update-exit /m.test(text))) {
    if (!job && !pacmanBusy()) prune().catch(() => {});   // after a restart or reboot the cached list may predate an install
    return;
  }
  if (job) return;
  let snapshot = null;
  const m = text.match(/^phone-update-snapshot (\d+)/m); if (m) snapshot = Number(m[1]);
  job = { phase: "Installing", done: 0, total: 0, pkg: "", snapshot, startedAt: Date.now() };
  timer = setInterval(() => { poll().catch(() => {}); }, 1000);
}, 2000);
