// Shell update (board task #24): bring ~/phone up to date from the publisher's git remote, with bin/phone-shell-update.
// Off unless the image configures it (/etc/phone/shell-update.conf with REMOTE=, and the allowed signing keys in
// /etc/phone/shell-update-signers). Installs only a fast-forward to a commit signed by one of those keys, never a merge,
// and keeps the commit before it so the update can be undone. Install and undo run in the user unit
// phone-shell-update, because they may restart phone-server itself; their key=value output goes to a log that the
// next GET reads. Nothing runs while idle: checks happen when asked (Settings > Software update > Shell).
//   GET  /api/updates/shell          -> {ok, configured, state, current, latest, incoming, log, checkedAt, running, result, canUndo}
//   POST /api/updates/shell/check    -> the same after a git fetch (needs the network)
//   POST /api/updates/shell/install  -> {ok} at once; then GET until running is false
//   POST /api/updates/shell/undo     -> {ok} at once; the same
// Adopting local changes (#286): a shell that is dirty or diverged blocks updates; bin/phone-mod adopt turns those changes
// into patch mods and sets ~/phone back to the publisher's commit (docs/MODS.md "Adopting local changes").
//   POST /api/updates/shell/adopt-plan -> phone-mod adopt --json: {ok, mods, left, apps, skipped, ahead, dirty, ...}
//   POST /api/updates/shell/adopt {leaveOut} -> {ok} at once; phone-mod adopt --apply asks the owner to confirm it's
//        them, in the user unit phone-mod-adopt (it may restart phone-server); GET shows adopt: {running, result, error}

import fs from "node:fs";
import path from "node:path";
import { PHONE_DIR, STATE_DIR, run, apiToken } from "./util.mjs";
import { modsResult, laterCheck } from "./modscheck.mjs";

const TOOL = path.join(PHONE_DIR, "bin/phone-shell-update");
const CONF = "/etc/phone/shell-update.conf";
const UNIT = "phone-shell-update";
const LOG = path.join(STATE_DIR, "shell-update.log");
const PREV = path.join(STATE_DIR, "shell-update.prev");
const STARTED = path.join(STATE_DIR, "shell-update.started");   // when the last install or undo started (ms), for the mods check
const MOD_TOOL = path.join(PHONE_DIR, "bin/phone-mod");
const ADOPT_UNIT = "phone-mod-adopt";
const ADOPT_OUT = path.join(STATE_DIR, "shell-adopt.json");
const ADOPT_ERR = path.join(STATE_DIR, "shell-adopt.err");
const startedAt = () => { try { return Number(fs.readFileSync(STARTED, "utf8")) || 0; } catch { return 0; } };
let last = { checkedAt: null };   // the last check's fields
let checking = null;

const sc = (...a) => run("systemctl", ["--user", ...a], { timeout: 8000 });
function parse(out) {
  const o = { log: [] };
  for (const line of String(out || "").split("\n")) {
    const i = line.indexOf("=");
    if (i < 1) continue;
    const k = line.slice(0, i), v = line.slice(i + 1);
    if (k === "log") o.log.push(v); else o[k] = v;
  }
  for (const k of ["incoming", "ahead", "dirty", "signed", "reboot"]) if (o[k] != null) o[k] = Number(o[k]);
  return o;
}
function configured() {
  try { return /^REMOTE=\S/m.test(fs.readFileSync(CONF, "utf8")); } catch { return false; }
}
function readLog() {
  try { return fs.readFileSync(LOG, "utf8"); } catch { return ""; }
}

async function view() {
  const active = (await sc("is-active", UNIT)).out.trim();
  const running = active === "active" || active === "activating";
  const r = parse(readLog());
  // the mods check (#276, #278): start() left mods/pending-check.json; a server restart by the tool ran it at the next
  // start, and an update that restarted only the pages runs it here, once the tool is done. result.mods is
  // shell/modscheck.mjs modsResult: {line, checked, suspended}; an older check (before this update started) is not it.
  let mods = null;
  if (!running && r.state) {
    try {
      const m = await import("./mods.mjs");
      const c = await m.runPending();
      mods = c ? modsResult(c) : laterCheck({ at: startedAt() }, m.lastUpdateCheck(), ["shell", "undo"]);
    } catch { /* no mods */ }
  }
  return {
    ok: true,
    configured: configured(),
    adopt: await adoptView(),
    ...last,
    checking: !!checking,
    running,
    result: running || !r.state ? null : { state: r.state, error: r.error || null, from: r.from || null, to: r.to || null, reboot: !!r.reboot, ...(mods ? { mods } : {}) },
    canUndo: fs.existsSync(PREV),
  };
}

async function check() {
  if (!configured()) return { ...(await view()), ok: false, error: "Shell updates are not set up on this phone" };
  checking ??= run(TOOL, ["check"], { timeout: 90000 }).finally(() => { checking = null; });
  const r = await checking;
  last = { ...parse(r.out), checkedAt: Date.now() };
  return { ...(await view()), ok: r.ok || last.state !== "error", error: last.error || null };
}

async function start(cmd) {
  if (!configured()) return { ok: false, error: "Shell updates are not set up on this phone" };
  const active = (await sc("is-active", UNIT)).out.trim();
  if (active === "active" || active === "activating") return { ok: false, error: "a shell update is already running" };
  try { fs.writeFileSync(LOG, ""); } catch { /* the unit truncates it anyway */ }
  try { fs.writeFileSync(STARTED, String(Date.now())); } catch { /* the mods line then waits for a check of its own */ }
  await sc("reset-failed", UNIT);
  // the mods check runs after it (at the next server start, or at the first look once the tool is done)
  try { await (await import("./mods.mjs")).afterUpdate({ kind: cmd === "undo" ? "undo" : "shell", restart: true }); } catch { /* no mods */ }
  const r = await run("systemd-run", ["--user", "--quiet", "--collect", `--unit=${UNIT}`, "-p", `StandardOutput=truncate:${LOG}`,
    "-p", "StandardError=journal", "-E", `PHONE_DIR=${PHONE_DIR}`, TOOL, cmd], { timeout: 15000 });
  if (!r.ok) return { ok: false, error: (r.err || "could not start the shell update").slice(0, 200) };
  last = { checkedAt: last.checkedAt };   // the old check no longer says what is installed
  return { ok: true };
}

// ---- adopt (#286) ----
async function adoptView() {
  const active = (await sc("is-active", ADOPT_UNIT)).out.trim();
  if (active === "active" || active === "activating") return { running: true };
  let out = "", err = "";
  try { out = fs.readFileSync(ADOPT_OUT, "utf8").trim(); } catch { /* never ran */ }
  try { err = fs.readFileSync(ADOPT_ERR, "utf8"); } catch { /* none */ }
  if (!out && !err) return { running: false };
  let result = null;
  try { result = out ? JSON.parse(out) : null; } catch { /* cut short */ }
  const e = /phone-mod: (.*)/.exec(err);
  return { running: false, result: result && result.applied ? { made: result.made || [], failed: result.failed || [], backup: result.backup || null, left: (result.left || []).length + (result.apps || []).length } : null,
    error: result && result.applied ? null : (e ? e[1].slice(0, 200) : result ? null : "it stopped before it finished") };
}
async function adoptPlan() {
  const r = await run(MOD_TOOL, ["adopt", "--json"], { timeout: 90000, env: { ...process.env, PHONE_API_TOKEN: apiToken() } });
  let d = null;
  try { d = JSON.parse(r.out); } catch { /* an error */ }
  if (!d) return { ok: false, error: (/phone-mod: (.*)/.exec(r.err)?.[1] || "could not look at the shell's changes").slice(0, 200) };
  return { ok: true, publisher: d.publisher, base: d.base, ahead: d.ahead, dirty: d.dirty, behind: d.behind,
    mods: (d.mods || []).map((m) => ({ name: m.name, files: m.files })), left: d.left || [], apps: d.apps || [], skipped: (d.skipped || []).length };
}
async function adoptStart(body) {
  const active = (await sc("is-active", ADOPT_UNIT)).out.trim();
  if (active === "active" || active === "activating") return { ok: false, error: "already turning the changes into mods" };
  const upd = (await sc("is-active", UNIT)).out.trim();
  if (upd === "active" || upd === "activating") return { ok: false, error: "a shell update is running" };
  for (const f of [ADOPT_OUT, ADOPT_ERR]) fs.rmSync(f, { force: true });
  await sc("reset-failed", ADOPT_UNIT);
  const args = ["adopt", "--apply", "--json", ...(body && body.leaveOut === true ? ["--leave-out"] : [])];
  // the token comes from the runtime header file in the unit, never its command line or environment
  const r = await run("systemd-run", ["--user", "--quiet", "--collect", `--unit=${ADOPT_UNIT}`, "-p", `StandardOutput=truncate:${ADOPT_OUT}`,
    "-p", `StandardError=truncate:${ADOPT_ERR}`, "-E", `PHONE_DIR=${PHONE_DIR}`, MOD_TOOL, ...args], { timeout: 15000 });
  if (!r.ok) return { ok: false, error: (r.err || "could not start").slice(0, 200) };
  return { ok: true };
}

export async function handle(p, method, body) {
  if (p === "/api/updates/shell") return method === "POST" ? undefined : view();
  if (method !== "POST") return undefined;
  if (p === "/api/updates/shell/check") return check();
  if (p === "/api/updates/shell/install") return start("install");
  if (p === "/api/updates/shell/undo") return start("undo");
  if (p === "/api/updates/shell/adopt-plan") return adoptPlan();
  if (p === "/api/updates/shell/adopt") return adoptStart(body);
  return undefined;
}
