// "Confirm it's you": the system prompt any part of the phone asks for before a sensitive step (fingerprint lane,
// 2026-11-04). Threat model and design: docs/SECURITY.md "Confirm it's you" (C1 to C9, decisions 1 to 6).
//
// This file is the server's half: one request at a time, rate limits per caller, the outcome as a single-use token
// bound to the request, the caller and the reason. The sheet itself (confirm.html on the session lock surface, the
// fingerprint verify and phone-pin's "confirm" op) plugs in through init({sheet}); until it exists every confirm
// answers {confirmed:false, reason:"unavailable"}, so callers can be written against this API now.
//
// In process (the agent, other server code):
//   const r = await confirm({reason, app, by, timeoutMs, require})  -> {confirmed, method, reason?, token?}   never throws
//     require: "passcode" for steps the lock policy keeps to the passcode (security settings): no fingerprint offered
//     allowTap: "always" (the owner's tap on Allow is enough: a sandboxed mod's OK, MODS-V2) or "no-passcode" (the
//       tap when no passcode is set, else the fingerprint or passcode as usual). Only the sheet on the locker's surface
//       can answer a tap (confirmsheet.mjs op "allow", checked by the connection), never the API token alone.
//     title, detail: the sheet's heading (plain, 60) and up to 8 plain lines under the reason (what a mod reaches)
//     trust: "apps" | "messages" | "assistant": an in-process agent step the owner's agent trust setting may answer
//       without the sheet (agenttrust.mjs, board #86): method "trust", same token rules. Never over HTTP, never with
//       require or allowTap, never while locked or with no passcode set.
//   active()                                               -> true while a sheet is up (refuse injected input then)
//   consume({token, app, reason})                          -> true once, for the matching caller and reason
//   consumeMethod({token, app, reason})                    -> "fingerprint" | "passcode" | "tap" | null, same rules
// Over HTTP (server.mjs, token required): POST /api/auth/confirm and POST /api/auth/consume, same shapes.
// Nothing here can make a confirm succeed: only finish() from the sheet's path does, after phone-pin said yes.

import crypto from "node:crypto";

export const LIMITS = { perMinute: 3, perHour: 10, refusalsBeforeWait: 3, waitMs: 5 * 60 * 1000,
  timeoutMs: 60000, maxTimeoutMs: 120000, minTimeoutMs: 5000, tokenMs: 60000, reasonMax: 140, titleMax: 60, detailLines: 8 };

// deps (server.mjs sets them): isLocked(), pinStatus() -> phone-pin status, sheet: {open(req) -> Promise<bool>,
// close(id)} or null, log(line), now() (tests), trust: agenttrust.mjs ({check(q), granted(q, method)}) or null. Until init() runs nothing confirms, and the answer is "unavailable"
// (not "locked": the lock state is unknown then, and agent-use shows the owner the reason).
let deps = { isLocked: () => true, pinStatus: async () => ({}), sheet: null, log: (l) => console.log(l), now: () => Date.now(), trust: null };
let wired = false;
export function init(d) { deps = { ...deps, ...d }; wired = true; }

let cur = null;                      // the running request: {id, app, by, hash, reason, started, done(result), timer}
let opening = false;                 // between the checks and cur being set (the awaits in between)
const callers = new Map();           // app -> {starts: [ms], refusals: n, waitUntil: ms}
const tokens = new Map();            // token -> {id, app, hash, exp}

const hashOf = (s) => crypto.createHash("sha256").update(String(s)).digest("hex").slice(0, 16);
const APP_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const NO = (reason) => ({ confirmed: false, method: null, reason });

// Plain text only: no control or direction characters, collapsed spaces, at most 140 characters (C6).
export function cleanReason(r) {
  if (typeof r !== "string") return null;
  const s = r.replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, " ").replace(/\s+/g, " ").trim();
  return s && s.length <= LIMITS.reasonMax ? s : null;
}

export function active() { return !!cur || opening; }
export function current() {
  return cur ? { id: cur.id, app: cur.app, by: cur.by, reason: cur.reason, started: cur.started, require: cur.require, tap: cur.tap,
    title: cur.title, detail: cur.detail } : null;
}
const cleanTitle = (t) => { const s = cleanReason(t); return s && s.length <= LIMITS.titleMax ? s : null; };
const cleanDetail = (d) => (Array.isArray(d) ? d.map(cleanReason).filter(Boolean).slice(0, LIMITS.detailLines) : []);

function rate(app) {
  const t = deps.now(), c = callers.get(app) || { starts: [], refusals: 0, waitUntil: 0 };
  callers.set(app, c);
  c.starts = c.starts.filter((s) => t - s < 3600000);
  if (c.waitUntil > t) return "rate";
  if (c.starts.filter((s) => t - s < 60000).length >= LIMITS.perMinute || c.starts.length >= LIMITS.perHour) return "rate";
  c.starts.push(t);
  return null;
}
function outcome(app, confirmed) {
  const c = callers.get(app);
  if (!c) return;
  if (confirmed) c.refusals = 0;
  else if (++c.refusals >= LIMITS.refusalsBeforeWait) { c.refusals = 0; c.waitUntil = deps.now() + LIMITS.waitMs; }
}

export async function confirm({ reason, app, by, timeoutMs, require, allowTap, title, detail, trust } = {}) {
  const text = cleanReason(reason);
  const who = typeof app === "string" && APP_RE.test(app) ? app : null;
  const say = (r, extra = "") => deps.log(`auth: confirm app=${who || "?"} by=${typeof by === "string" ? by.slice(0, 16) : "-"} len=${text ? text.length : 0} hash=${text ? hashOf(text) : "-"} -> ${r}${extra}`);
  if (!text || !who || (require !== undefined && require !== "passcode") || (allowTap !== undefined && allowTap !== "always" && allowTap !== "no-passcode")
    || (require && allowTap)) { say("bad request"); return NO("bad-request"); }
  if (cur || opening) { say("busy"); return NO("busy"); }
  const trustQuery = { app: who, by: typeof by === "string" ? by.slice(0, 16) : null, trust, require, allowTap };
  opening = true;
  let req = null;
  try {
    if (!wired) { say("not wired (init never ran)"); return NO("unavailable"); }
    if (deps.isLocked()) { say("locked"); return NO("locked"); }
    const st = (await deps.pinStatus()) || {};
    const tap = allowTap === "always" || (allowTap === "no-passcode" && st.pinSet !== true);
    if (st.pinSet !== true && !tap) { say("no passcode"); return NO("no-passcode"); }
    // The owner's agent trust (agenttrust.mjs, board #86): an agent's step on the unlocked phone without the sheet.
    // Only with a passcode set (a trusted step stands in for a confirm the owner could give), never for require or
    // allowTap requests, and only for an in-process caller (the HTTP route never passes `trust`).
    if (trust !== undefined && st.pinSet === true && require === undefined && allowTap === undefined && deps.trust) {
      let how = null;
      try { how = deps.trust.check(trustQuery); } catch { how = null; }
      if (how === "unlocked" || how === "grace") {
        const token = crypto.randomBytes(24).toString("base64url");
        tokens.set(token, { id: "trust", app: who, hash: hashOf(text), method: "trust", exp: deps.now() + LIMITS.tokenMs });
        say("yes", ` (trust: ${how})`);
        return { confirmed: true, method: "trust", trusted: how, token };
      }
    }
    if (!deps.sheet) { say("no sheet yet"); return NO("unavailable"); }
    if (rate(who)) { say("rate limited"); return NO("rate"); }
    const ms = Math.min(LIMITS.maxTimeoutMs, Math.max(LIMITS.minTimeoutMs, Number.isFinite(timeoutMs) ? timeoutMs : LIMITS.timeoutMs));
    const id = crypto.randomBytes(12).toString("base64url");
    const res = await new Promise((resolve) => {
      req = cur = { id, app: who, by: typeof by === "string" ? by.slice(0, 16) : null, hash: hashOf(text), reason: text, require: require || null,
        tap, title: cleanTitle(title), detail: cleanDetail(detail), started: deps.now(), done: resolve, timer: setTimeout(() => resolve(NO("timeout")), ms) };
      opening = false;
      Promise.resolve().then(() => deps.sheet.open(current()))
        .then((ok) => { if (ok !== true) resolve(NO("unavailable")); }, () => resolve(NO("unavailable")));
    });
    outcome(who, res.confirmed);
    if (!res.confirmed) { say("no", " (" + res.reason + ")"); return NO(res.reason); }
    const token = crypto.randomBytes(24).toString("base64url");
    tokens.set(token, { id, app: who, hash: req.hash, method: res.method, exp: deps.now() + LIMITS.tokenMs });
    say("yes", " (" + res.method + ")");
    if (trust !== undefined && deps.trust) {
      try { if (deps.trust.granted(trustQuery, res.method)) say("grace", " (agent trust: 15 min or until the phone locks)"); } catch { /* no window */ }
    }
    return { confirmed: true, method: res.method, token };
  } catch (e) {
    say("error", " (" + String(e && e.message || e).slice(0, 60) + ")");
    return NO("error");
  } finally {
    opening = false;
    if (req) {
      clearTimeout(req.timer);
      if (cur === req) cur = null;
      try { deps.sheet && deps.sheet.close(req.id); } catch { /* the sheet is gone already */ }
    }
  }
}

// The sheet's path calls this once phone-pin has answered for request `id` (method "fingerprint" or "passcode"), for
// a tap request once the locker's sheet tapped Allow (method "tap"), or with confirmed:false on cancel. A stale or
// unknown id does nothing.
export function finish(id, { confirmed, method, reason } = {}) {
  if (!cur || typeof id !== "string" || cur.id !== id) return false;
  const ok = confirmed === true && (cur.tap ? method === "tap" : method === "passcode" || (method === "fingerprint" && cur.require !== "passcode"));
  cur.done(ok ? { confirmed: true, method } : NO(typeof reason === "string" && /^[a-z-]{1,20}$/.test(reason) ? reason : "cancel"));
  return true;
}

// The route that does the sensitive thing burns the token for its own caller and reason (C5). Any check that fails
// still burns it.
export function consumeMethod({ token, app, reason } = {}) {
  const t = typeof token === "string" ? tokens.get(token) : null;
  if (!t) return null;
  tokens.delete(token);
  const text = cleanReason(reason);
  return t.exp > deps.now() && t.app === app && !!text && t.hash === hashOf(text) ? t.method : null;
}
export function consume(q) { return consumeMethod(q) !== null; }

// for tests
export function _reset() { if (cur) clearTimeout(cur.timer); cur = null; opening = false; callers.clear(); tokens.clear(); }
