// The "Confirm it's you" sheet's server side (fingerprint lane, 2026-11-04; docs/SECURITY.md "Confirm it's you", C1 to
// C9). authconfirm.mjs keeps the requests, limits and tokens; this file shows the sheet and answers it:
//
// - open(req): writes $XDG_RUNTIME_DIR/phone-confirm.json {id} and starts phone-locker, which (confirm mode) takes the
//   session lock and loads confirm.html?id=ID. The sheet says "ready"; no ready within 5 s is "unavailable".
// - The sheet's fingerprint: one verify for the request (fprint.mjs); a match counts only when phone-pin's op
//   "confirm" consumes fpjvd's single-use ticket (root to root) and the policy allows a biometric. A miss is counted
//   by fpjvd; at 5 the sheet switches to the passcode.
// - The sheet's passcode: phone-pin op "confirm" {method:"passcode"}: the same counter and waits as the lock.
// - close(id): removes the file and tells the sheet; the locker gives the session lock back once GET /api/auth/current
//   no longer names the id and the phone is unlocked.
// - A lock while a sheet is up ends it as a no (onLock). A sheet that disappears (locker gone, held marker gone) is a no.
//
// Routes (server.mjs passes them here; all need the API token like every /api/* route):
//   GET  /api/auth/current                 the running request for the sheet and the locker
//   POST /api/auth/sheet {id, op}          the sheet: ready | cancel | passcode {pin} | allow (a tap request only, and
//                                          only from phone-locker's own WebKit, by the connection: the API token alone
//                                          cannot answer it, so an agent can't tap Allow on its own mod)
//   POST /api/auth/confirm {reason, timeoutMs, require?}   for apps and pages: who asks is taken from the connection,
//                                          never from the body; require "passcode" for passcode-only steps
//   POST /api/auth/consume {token, reason}       the route doing the sensitive thing burns the caller's token
// In process (the agent, app lock): confirm({reason, app, by, timeoutMs}) and active() from authconfirm.mjs.

import fs from "node:fs";
import { agentName } from "./name.mjs";      // the agent's name (#122)
import path from "node:path";
import * as auth from "./authconfirm.mjs";
import { parseTcp, fromLoopback } from "./peer.mjs";

let d = null;            // deps, see init()
let pending = null;      // {id, resolve, timer}: open() waiting for the sheet's "ready"
let shown = null;        // {id, watch, fp: bool}: the sheet on screen

// deps: {run (XDG_RUNTIME_DIR), isLocked(), lockpin {status(), ask()}, fprint {list(), verify(cb, kind), busy(), cancel(),
// testStop()}, haptic(pattern), broadcast(e), startLocker(), lockerActive() -> Promise<bool>, identify(req) -> Promise<{id, name, kind}>,
// fromLocker(req) -> bool (peer.mjs: the request came from phone-locker's WebKit), log(line), readyMs}
export function init(deps) {
  d = { run: process.env.XDG_RUNTIME_DIR || "/run/user/1000", readyMs: 5000, log: (l) => console.log(l), fromLocker: () => false, ...deps };
  auth.init({ isLocked: d.isLocked, pinStatus: () => d.lockpin.status(), log: d.log, sheet: { open, close }, ...(deps.now ? { now: deps.now } : {}),
    ...(deps.trust ? { trust: deps.trust } : {}) });   // agenttrust.mjs (board #86): the owner's agent trust
}
const FILE = () => path.join(d.run, "phone-confirm.json");
const HELD = () => path.join(d.run, "phone-confirm-held");
const say = (e) => d.broadcast({ type: "auth-confirm", ...e });

function open(req) {
  return new Promise((resolve) => {
    try { fs.writeFileSync(FILE(), JSON.stringify({ id: req.id }), { mode: 0o600 }); }
    catch (e) { d.log("auth: cannot write the confirm request: " + e.message); return resolve(false); }
    pending = { id: req.id, resolve, timer: setTimeout(() => { if (pending && pending.id === req.id) { pending = null; resolve(false); } }, d.readyMs) };
    d.startLocker();
  });
}

function close(id) {
  if (pending && pending.id === id) { clearTimeout(pending.timer); pending = null; }
  try { fs.rmSync(FILE(), { force: true }); } catch { /* gone */ }
  d.lockerStandby?.(4000);      // the confirm's locker leaves once it gives the lock back: the next standby (#172)
  if (shown && shown.id === id) {
    clearInterval(shown.watch);
    if (shown.fp && d.fprint.busy()) d.fprint.cancel();
    shown = null;
  }
  d.broadcast({ type: "auth-confirm-end", id });
}

// A lock while a sheet is up: the confirm is a no (the locker turns the same surface into the lock page).
export function onLock() {
  const c = auth.current();
  if (c) auth.finish(c.id, { confirmed: false, reason: "locked" });
}

async function methods() {
  const st = (await d.lockpin.status()) || {};
  const c = auth.current();
  if (c && c.tap) return { fingerprint: false, passcode: false, tap: true, strong: null, kind: st.kind || "digits", len: st.len || 0, retryMs: 0 };
  let prints = 0;
  try { const l = await d.fprint.list(); prints = l.available ? l.fingers.length : 0; } catch { /* no reader */ }
  return { fingerprint: prints > 0 && !st.strong && !(c && c.require === "passcode"), passcode: st.pinSet === true, strong: st.strong || null,
    kind: st.kind || "digits", len: st.len || 0, retryMs: st.retryMs || 0 };
}

function startFingerprint(id) {
  if (!shown || shown.id !== id) return;
  if (d.fprint.busy()) { d.fprint.testStop(); d.fprint.cancel(); }
  shown.fp = true;
  const r = d.fprint.verify(async (o) => {
    if (!shown || shown.id !== id) return;
    if (o.result === "verify-match") {
      const c = await d.lockpin.ask({ op: "confirm", method: "fingerprint" });
      if (c.ok && c.confirmed === true && c.method === "fingerprint") {
        d.haptic && d.haptic("success");
        say({ id, event: "match" });
        auth.finish(id, { confirmed: true, method: "fingerprint" });
      } else say({ id, event: "pin-required", reason: c.reason || c.code || "policy" });
      return;
    }
    if (o.result === "verify-no-match") {
      d.haptic && d.haptic("error");
      say({ id, event: "no-match" });
      const st = await d.lockpin.status();
      if (st.strong) { say({ id, event: "pin-required", reason: st.strong }); return; }
      setTimeout(() => startFingerprint(id), 50);
      return;
    }
    if (/retry|swipe/.test(o.result || "")) { say({ id, event: "retry" }); return; }
    if (o.done && shown && shown.id === id) say({ id, event: "fingerprint-idle" });   // an error: the next touch restarts
  }, "confirm");
  if (!r || !r.ok) setTimeout(() => { if (shown && shown.id === id && !d.fprint.busy()) startFingerprint(id); }, 150);
}
export function touchRestart() { if (shown && shown.fp && d && !d.fprint.busy()) startFingerprint(shown.id); }

async function sheetReady(id) {
  if (!pending || pending.id !== id) return [409, { ok: false, error: "no such request" }];
  clearTimeout(pending.timer);
  const resolve = pending.resolve;
  pending = null;
  shown = { id, fp: false, watch: 0, seenHeld: false };
  // The sheet must stay on the locker's surface: if the locker goes (crash, kill) the request is a no.
  shown.watch = setInterval(async () => {
    if (!shown || shown.id !== id) return;
    const held = fs.existsSync(HELD());
    if (held) shown.seenHeld = true;
    if ((shown.seenHeld && !held) || !(await d.lockerActive())) {
      d.log("auth: the confirm sheet is gone: the request is a no");
      auth.finish(id, { confirmed: false, reason: "sheet-gone" });
    }
  }, 1000);
  resolve(true);
  const m = await methods();
  if (m.fingerprint) startFingerprint(id);
  return [200, { ok: true, ...m }];
}

export async function route(p, method, b, req) {
  if (p === "/api/auth/current" && method === "GET") {
    const c = auth.current();
    if (!c) return [200, { ok: true, active: false }];
    const who = c.app === "agent" ? agentName() : c.app === "applock" ? "App lock" : c.app === "settings" ? "Settings" : c.by === "flatpak" || c.by === "process" ? c.app.replace(/^(flatpak|proc|unit)\./, "") : c.app;
    let mark = null;          // the owner's confirm mark (phone-pin op "mark-get"), only while a confirm runs
    try { const m = await d.lockpin.ask({ op: "mark-get" }); if (m && m.ok && typeof m.mark === "string" && m.mark) mark = m.mark; } catch { /* none */ }
    return [200, { ok: true, active: true, id: c.id, app: c.app, who, reason: c.reason, title: c.title || null, detail: c.detail || [], started: c.started, mark, ...(await methods()) }];
  }
  if (p === "/api/auth/sheet" && method === "POST") {
    const id = typeof b.id === "string" ? b.id : "";
    const c = auth.current();
    if (b.op === "ready") return sheetReady(id);
    if (!c || c.id !== id) return [409, { ok: false, error: "no such request" }];
    if (b.op === "cancel") { auth.finish(id, { confirmed: false, reason: "cancel" }); return [200, { ok: true }]; }
    if (b.op === "allow") {
      if (!c.tap) return [400, { ok: false, error: "this request needs the fingerprint or passcode" }];
      if (!shown || shown.id !== id) return [409, { ok: false, error: "the sheet is not up" }];
      if (!d.fromLocker(req)) { d.log("auth: an allow that did not come from the locker's sheet was refused"); return [403, { ok: false, error: "only the sheet on the lock surface answers this" }]; }
      d.haptic && d.haptic("success");
      auth.finish(id, { confirmed: true, method: "tap" });
      return [200, { ok: true }];
    }
    if (b.op === "fingerprint") { if ((await methods()).fingerprint && !d.fprint.busy()) startFingerprint(id); return [200, { ok: true }]; }
    if (b.op === "passcode") {
      const r = await d.lockpin.ask({ op: "confirm", method: "passcode", pin: typeof b.pin === "string" ? b.pin : "" });
      if (r.ok && r.confirmed === true) {
        try { if (d.onPasscode) d.onPasscode(b.pin); } catch { /* Passwords stays closed */ }   // #996: opens a closed vault, never logged
        auth.finish(id, { confirmed: true, method: "passcode" }); return [200, { ok: true }];
      }
      return [r.code === "wait" ? 429 : 403, { ok: false, code: r.code || "pin", retryMs: r.retryMs || 0, fails: r.fails || 0 }];
    }
    return [400, { ok: false, error: "op: ready, cancel, allow, fingerprint or passcode" }];
  }
  if (p === "/api/auth/confirm" && method === "POST") {
    const who = await d.identify(req);
    if (!who) return [403, { ok: false, error: "the caller could not be identified" }];
    const r = await auth.confirm({ reason: b.reason, app: who.id, by: who.kind, timeoutMs: Number(b.timeoutMs) || undefined,
      require: b.require === "passcode" ? "passcode" : undefined });
    return [200, { ok: true, ...r }];
  }
  if (p === "/api/auth/consume" && method === "POST") {
    const who = await d.identify(req);
    return [200, { ok: true, valid: !!who && auth.consume({ token: b.token, app: who.id, reason: b.reason }) }];
  }
  return null;
}

// ---- who is calling (C1, C5): the peer of a 127.0.0.1 connection, from /proc, never from the request body ----
// /proc/net/tcp: the socket whose local port is the client's port and whose remote port is the server's gives the
// inode; the process holding socket:[inode] gives the cgroup: a Flatpak app's scope names its app id, a systemd user
// unit its unit; else the executable's name. Returned ids match authconfirm's /^[a-z0-9][a-z0-9._-]{0,63}$/.
// parseTcp and the loopback check are peer.mjs's (bug audit 2026-11-18): this file had its own port-only match, so a
// process that connected from 127.0.0.2 with another caller's source port could be named as that caller.
export { parseTcp };
const clean = (s) => String(s).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").slice(0, 56);
export function appFromCgroup(text, exe) {
  const flat = /app-flatpak-([A-Za-z0-9._-]+?)-\d+\.scope/.exec(text);
  if (flat) return { id: "flatpak." + clean(flat[1]), name: flat[1], kind: "flatpak" };
  const unit = /\/(?:app-)?([A-Za-z0-9._@-]+?)(?:@[^/]*)?\.service\s*$/m.exec(text);
  if (unit && !/^(user|session)-?\d*$/.test(unit[1])) return { id: "unit." + clean(unit[1]), name: unit[1], kind: "process" };
  if (exe) return { id: "proc." + clean(path.basename(exe)), name: path.basename(exe), kind: "process" };
  return null;
}
export async function identifyFromProc(req, procRoot = "/proc") {
  if (!fromLoopback(req)) return null;     // both ends 127.0.0.1, as peer.mjs requires (review #68)
  try {
    const clientPort = req.socket.remotePort, serverPort = req.socket.localPort;
    const inode = parseTcp(fs.readFileSync(procRoot + "/net/tcp", "utf8"), clientPort, serverPort);
    if (!inode || inode === "0") return null;
    const want = `socket:[${inode}]`;
    for (const pid of fs.readdirSync(procRoot)) {
      if (!/^\d+$/.test(pid)) continue;
      let fds;
      try { fds = fs.readdirSync(`${procRoot}/${pid}/fd`); } catch { continue; }
      for (const fd of fds) {
        let link;
        try { link = fs.readlinkSync(`${procRoot}/${pid}/fd/${fd}`); } catch { continue; }
        if (link !== want) continue;
        let cg = "", exe = "";
        try { cg = fs.readFileSync(`${procRoot}/${pid}/cgroup`, "utf8"); } catch { /* gone */ }
        try { exe = fs.readlinkSync(`${procRoot}/${pid}/exe`); } catch { /* not ours */ }
        return appFromCgroup(cg, exe);
      }
    }
  } catch { /* fall through */ }
  return null;
}

// for tests
export function _state() { return { pending: pending && pending.id, shown: shown && shown.id }; }
