// Settings > Privacy > Diagnostics (passcode, #120): the phone's crash list and the one-tap bug report. Local only.
// Records (format v1, tmp/passcode/diag120/FORMAT.md) are written by root: reboots by Agent 30's collector (#119) in
// /var/lib/phone-crash/<YYYYmmdd-HHMMSS>-<boot8>/record.json, app and service crashes by phone-crashd in
// /var/lib/phone-crash/app/*.json. Both are world-readable; this module only reads them.
//   GET  /api/diagnostics                 -> {ok, items:[record + {id}], cleared}  newest first, 60 at most
//   GET  /api/diagnostics/item?id=<id>    -> {ok, item, tail}  tail: a reboot's journal-tail.txt through bin/bugreport's
//                                            privacy filter (or null); the page shows it only behind "Details"
//   POST /api/diagnostics/bugreport       -> {ok, path, bytes, removed} | {ok:false, error}  one at a time
//                                            (/usr/lib/ovaltine/phone-bugreport through root's phone-core, about 3 s)
//   POST /api/diagnostics/clear           -> {ok}  hides the app records before now (the reboot records are #119's)
// "Clear" needs no root: it keeps the time in the owner's state and hides app records that ended before it.
import fs from "node:fs";
import path from "node:path";
import { run, STATE_DIR } from "./util.mjs";
import { SUDO, core } from "./agentsroot.mjs";

// the bug report tool is root's (rootfs overlay), so root's phone-core runs it as a system program
const BUGREPORT = "/usr/lib/ovaltine/phone-bugreport";
const BASE = process.env.PHONE_CRASH_DIR || "/var/lib/phone-crash";
const STATE = path.join(STATE_DIR, "diagnostics.json");
const MAX = 60;
const BOOT_DIR = /^\d{8}-\d{6}-[0-9a-f]{8}$/;
const APP_FILE = /^[\w.:+-]{1,120}\.json$/;
const KINDS = new Set(["reboot", "app", "service", "renderer"]);

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
const clearedAt = () => { const s = readJson(STATE); return s && typeof s.cleared === "number" ? s.cleared : 0; };
const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };

// Only the fields the page shows, with their types checked (a record is root's, but the page should never trust shape).
// A reboot record may have no "ended" (the frozen boot's journal lost its end; the first real one, 18:33 11/08, had null):
// then the collector's "found", then the time in the folder name (YYYYmmdd-HHMMSS, local).
const folderTime = (id) => { const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)-/.exec(id || ""); return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).toISOString() : null; };
const okTime = (v) => typeof v === "string" && !isNaN(Date.parse(v));
function clean(r, id) {
  if (r && r.kind === "reboot" && !okTime(r.ended)) r = { ...r, ended: okTime(r.found) ? r.found : folderTime(id), endedGuess: true };
  if (!r || r.v !== 1 || !KINDS.has(r.kind) || !okTime(r.ended)) return null;
  const s = (v, n = 200) => (typeof v === "string" ? v.slice(0, n) : null);
  const num = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  const out = { id, kind: r.kind, ended: r.ended, t: Date.parse(r.ended), name: s(r.name, 80), unit: s(r.unit, 120), exe: s(r.exe),
    signal: s(r.signal, 16), exit: num(r.exit) ?? s(r.exit, 16), cause: s(r.cause, 40), count: num(r.count) || 1, core: s(String(r.core ?? ""), 16) || null };
  if (r.kind === "reboot") {
    Object.assign(out, { class: s(r.class, 16), reason: s(r.reason, 600), battery: num(r.battery), env_age_s: num(r.env_age_s),
      temps: r.temps && typeof r.temps === "object" ? { cpu: num(r.temps.cpu), gpu: num(r.temps.gpu), batt: num(r.temps.batt) } : null,
      running: Array.isArray(r.running) ? r.running.filter((x) => typeof x === "string").slice(0, 8) : [],
      hasTail: Array.isArray(r.files) && r.files.includes("journal-tail.txt"), endedGuess: !!r.endedGuess });
  }
  return out;
}

export function list() {
  const items = [], cut = clearedAt();
  for (const d of ls(BASE)) {
    if (!BOOT_DIR.test(d)) continue;
    const r = clean(readJson(path.join(BASE, d, "record.json")), d);
    if (r) items.push(r);
  }
  for (const f of ls(path.join(BASE, "app"))) {
    if (!APP_FILE.test(f)) continue;
    const r = clean(readJson(path.join(BASE, "app", f)), "app/" + f);
    if (r && r.t > cut) items.push(r);
  }
  items.sort((a, b) => b.t - a.t);
  return items.slice(0, MAX);
}

function find(id) {
  if (typeof id !== "string") return null;
  if (BOOT_DIR.test(id)) return { dir: path.join(BASE, id), file: path.join(BASE, id, "record.json") };
  const m = /^app\/(.+)$/.exec(id);
  if (m && APP_FILE.test(m[1])) return { dir: null, file: path.join(BASE, "app", m[1]) };
  return null;
}

let reporting = null;
async function bugreport() {
  if (reporting) return { ok: false, error: "A bug report is already being made" };
  reporting = run(SUDO, core("bugreport", "--json"), { timeout: 180000 });
  try {
    const r = await reporting;
    let j = null;
    try { j = JSON.parse(r.out.split("\n").pop()); } catch { /* not JSON */ }
    if (r.ok && j && j.ok) return { ok: true, path: j.path, bytes: j.bytes, removed: j.removed };
    console.error("diagnostics: bugreport failed (" + r.code + "): " + (r.err || r.out).split("\n").pop().slice(0, 200));
    return { ok: false, error: r.code === 3 ? "Stopped: the privacy check found a secret, nothing was saved" : "The bug report could not be made" };
  } finally { reporting = null; }
}

export async function handle(p, method, body, url) {
  if (p === "/api/diagnostics" && method === "GET") return { ok: true, items: list(), cleared: clearedAt() || null };
  if (p === "/api/diagnostics/item" && method === "GET") {
    const id = url && url.searchParams ? url.searchParams.get("id") : null;
    const f = find(id);
    const item = f ? clean(readJson(f.file), id) : null;
    if (!item) return { ok: false, error: "not found" };
    let tail = null;
    if (f.dir && item.hasTail) {
      // the last 300 journal lines of that boot, everything in them (Agent 30): only through the privacy filter
      const r = await run("python3", ["-I", BUGREPORT, "--filter", path.join(f.dir, "journal-tail.txt")], { timeout: 10000 });
      tail = r.ok ? r.out.slice(-200000) : null;
    }
    return { ok: true, item, tail };
  }
  if (p === "/api/diagnostics/bugreport" && method === "POST") return bugreport();
  if (p === "/api/diagnostics/clear" && method === "POST") {
    try { fs.mkdirSync(STATE_DIR, { recursive: true }); fs.writeFileSync(STATE, JSON.stringify({ cleared: Date.now() }) + "\n"); } catch { return { ok: false }; }
    return { ok: true };
  }
  return undefined;
}
