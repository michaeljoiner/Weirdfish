// Passwords (passcode lane, board #62, issue #983, 2026-11-06): the server's half of the system password manager.
// Threat model and decisions: docs/SECURITY.md "Passwords". The store and the crypto are in vault.mjs.
//
// Who gets what (ctx.from, set by server.mjs from shell/peer.mjs, never from the request):
//   "shell"   the shell's own page (the Passwords app): a session after "Confirm it's you", then list, reveal, edit
//   "browser" the phone's Chromium through its extension: suggest user names, fill, save, passkeys; one confirm each,
//             the site's origin as Chromium reports it (bg.js uses the sender's URL, never the page's word)
//   anything else (agents, curl with the token): status and the generator only. No route gives a secret to it.
// The vault key lives in this process only, from the first passcode the owner types after the server starts (an
// unlock with the passcode, or a confirm answered with it) until the process ends; a fingerprint alone cannot open it.
// Nothing here logs a password, a user name, a site or a code: log lines carry the route, the caller kind and the
// outcome.
//
//   GET  /api/passwords/status                       -> {ok, exists, unlocked}
//   POST /api/passwords/generate                     -> {ok, password}
//   shell:   POST /api/passwords/session {}          -> {ok, session} after a confirm, or {ok:false, code}
//            GET  /api/passwords/items?session=      -> {ok, items: [summary], audit}
//            POST /api/passwords/reveal {session,id} -> {ok, item: {username, password, notes, code, left}}
//            POST /api/passwords/save {session,item} -> {ok, id}
//            POST /api/passwords/delete {session,id} -> {ok}
//            POST /api/passwords/import {session,csv}-> {ok, added, skipped}
//            POST /api/passwords/recovery {session}  -> {ok, code} (shown once; a new one replaces the old)
//            POST /api/passwords/end {session}       -> {ok}
//   browser: POST /api/passwords/suggest {origin}    -> {ok, accounts: [{id, username, title}]}
//            POST /api/passwords/fill {origin,id}    -> {ok, username, password, code?} after a confirm
//            POST /api/passwords/offer {origin,username,password} -> {ok, saved} after a confirm ("Save password?")
//            POST /api/passwords/passkey/create {origin, rpId, rpName, user, challenge, exclude} -> {ok, credential}
//            POST /api/passwords/passkey/get {origin, rpId, challenge, allow, id?} -> {ok, choose} or {ok, credential}

import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import * as V from "./vault.mjs";

export const LIMITS = { sessionIdleMs: 5 * 60e3, sessionMaxMs: 15 * 60e3, suggestPerMin: 30, importMax: 2e6 };
const FILE = path.join(process.env.HOME || os.homedir(), ".local/share/phone/vault.json");

// deps (server.mjs): auth (authconfirm.mjs), kekFor(passcode, salt) -> Promise<Buffer|null> (phone-pin "vault-kek" as
// root: scrypt of the passcode, then HMAC with the root-only pepper; null if the passcode is wrong), isLocked(),
// unlockedAt() (ms of the last unlock: a session from before it is over, so every lock ends the app's session), log(line),
// now(), file.
let deps = { auth: null, kekFor: async () => null, isLocked: () => true, unlockedAt: () => Infinity, log: (l) => console.log(l), now: () => Date.now(), file: FILE };
let doc = null, key = null, needsRewrap = false;    // needsRewrap: opened with the recovery code; the next passcode rewraps
const sessions = new Map();          // token -> {start, last}
let suggestTimes = [];
const openers = new Set();           // secrets.onOpen callbacks
// each callback on its own, after the open returned: onPasscode never waits for them and never fails because of them
const runOpener = (fn) => queueMicrotask(() => { try { const r = fn(); if (r && r.catch) r.catch((e) => log("onOpen: " + String(e.message || e).slice(0, 60))); } catch (e) { log("onOpen: " + String(e.message || e).slice(0, 60)); } });
const opened = () => { for (const fn of openers) runOpener(fn); };

export function init(d) { deps = { ...deps, ...d }; load(); }
export function _reset() { doc = null; key = null; sessions.clear(); suggestTimes = []; openers.clear(); }
const log = (l) => { try { deps.log("passwords: " + l); } catch { /* no log */ } };

function load() {
  try {
    doc = JSON.parse(fs.readFileSync(deps.file, "utf8")); if (!doc || doc.v !== V.VERSION || !Array.isArray(doc.items)) throw new Error("bad vault");
    // other modules' secrets (#1029) are optional; a broken map is dropped, never the vault with it
    if (doc.secrets !== undefined && (!doc.secrets || typeof doc.secrets !== "object" || Array.isArray(doc.secrets))) { log("module secrets unreadable, ignored"); delete doc.secrets; }
  }
  catch (e) { if (e.code !== "ENOENT") log("vault unreadable, kept aside: " + (e.message || e).slice(0, 60)); if (e.code !== "ENOENT") try { fs.renameSync(deps.file, deps.file + ".bad-" + deps.now()); } catch { /* none */ } doc = null; }
}
function save() {
  fs.mkdirSync(path.dirname(deps.file), { recursive: true });
  const tmp = deps.file + ".tmp-" + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(doc), { mode: 0o600 });
  const fd = fs.openSync(tmp, "r"); fs.fsyncSync(fd); fs.closeSync(fd);
  fs.renameSync(tmp, deps.file);
}

// ---------- the key ----------
// The owner typed the passcode and phone-pin accepted it (server.mjs calls this after POST /api/seen with a PIN, or a
// confirm answered with the passcode). Opens the vault, or makes a new one the first time.
export async function onPasscode(passcode) {
  if (typeof passcode !== "string" || !passcode) return !!key;
  if (key) { if (needsRewrap && await onPasscodeChanged(passcode)) { needsRewrap = false; log("passcode wrap renewed after recovery"); } return true; }
  try {
    if (!doc) {
      const salt = crypto.randomBytes(16);
      const kek = await deps.kekFor(passcode, salt);
      if (!kek) return false;
      const v = V.newVault(deps.now());
      V.addWrap(v.doc, "passcode", v.key, kek, salt);
      doc = v.doc; key = v.key; save();
      log("vault created");
      opened();
      return true;
    }
    const salt = V.wrapSalt(doc, "passcode");
    const kek = salt && await deps.kekFor(passcode, salt);
    const k = kek && V.unwrap(doc, "passcode", kek);
    if (!k) { log("passcode did not open the vault"); return false; }
    key = k;
    log("vault open");
    opened();
    return true;
  } catch (e) { log("open failed: " + String(e.message || e).slice(0, 60)); return false; }
}
// The passcode changed (POST /api/security/pin succeeded): wrap the key under the new one. Needs the vault open (the
// change itself asked for the old passcode, which opened it).
export async function onPasscodeChanged(passcode) {
  if (!doc || !key) return false;
  const salt = crypto.randomBytes(16);
  const kek = await deps.kekFor(passcode, salt);
  if (!kek) return false;
  V.addWrap(doc, "passcode", key, kek, salt);
  save();
  log("passcode wrap renewed");
  return true;
}
// Recovery: the owner types the code from the day they set it up; opens the vault (then the next passcode rewraps).
export function openWithRecovery(code) {
  if (!doc) return false;
  const salt = V.wrapSalt(doc, "recovery");
  const k = salt && V.unwrap(doc, "recovery", V.recoveryKek(code, salt));
  if (k) { const was = !!key; key = k; needsRewrap = true; log("vault opened with the recovery code"); if (!was) opened(); }
  return !!k;
}
export function lock() { key = null; needsRewrap = false; sessions.clear(); }
export const state = () => ({ exists: !!doc, unlocked: !!key });

// Secrets of other server modules (ui lane, issue #1029: account passwords and tokens, shell/accounts.mjs), sealed
// under the vault key in doc.secrets (vault.mjs sealSecret), outside the items: no route here lists, reveals or exports
// them. Readable while the key is in this process (from the first passcode after the server starts); set() saves.
//   secrets.ready() -> bool      secrets.get(name) -> value|null      secrets.set(name, value|null)
//   secrets.onOpen(fn)  fn runs (in a microtask) when the key arrives, the first open after the server starts; at
//                       once (also a microtask) when it is already here. set(name, null) needs the key too.
export const secrets = {
  ready: () => !!(doc && key),
  get(name) { if (!doc || !key) throw Object.assign(new Error("the vault is closed"), { code: "locked" }); return V.openSecret(doc, key, name); },
  set(name, value) { if (!doc || !key) throw Object.assign(new Error("the vault is closed"), { code: "locked" }); V.sealSecret(doc, key, name, value); save(); },
  onOpen(fn) { openers.add(fn); if (doc && key) runOpener(fn); return () => openers.delete(fn); },
};

// ---------- confirm ----------
async function confirmed(app, reason) {
  if (!deps.auth) return { ok: false, code: "unavailable" };
  const r = await deps.auth.confirm({ reason, app, by: "passwords" });
  if (!r.confirmed) return { ok: false, code: r.reason || "not-confirmed" };
  if (r.token && !deps.auth.consume({ token: r.token, app, reason })) return { ok: false, code: "token" };
  return { ok: true, method: r.method };
}
const host = (o) => { try { return new URL(o).hostname.replace(/^www\./, ""); } catch { return "this site"; } };

// ---------- sessions (the Passwords app) ----------
function session(tok) {
  const s = typeof tok === "string" && sessions.get(tok);
  const now = deps.now();
  if (!s) return null;
  if (now - s.last > LIMITS.sessionIdleMs || now - s.start > LIMITS.sessionMaxMs || !key || deps.isLocked() || s.start < deps.unlockedAt()) { sessions.delete(tok); return null; }
  s.last = now;
  return s;
}
const items = () => (doc && key ? V.allItems(doc, key) : []);
// After a confirm (an await) the vault may have closed or the item changed: read it again (review #68).
const touch = (id) => { if (!doc || !key) return; const it = V.getItem(doc, key, id); if (!it) return; it.used = deps.now(); it.uses = (it.uses || 0) + 1; V.putItem(doc, key, it, it.updated); save(); };
const savedFor = (it) => host((it.origins || [])[0] || "");

// ---------- routes ----------
const NO = (code, error) => ({ ok: false, code, error });
// A sheet the owner cancelled or let time out is WebAuthn's NotAllowedError. authconfirm.mjs says "cancel" (the sheet's
// Cancel) and "timeout"; this file used to look for "cancelled", which nothing sends (bug audit 2026-11-18).
const webauthnCode = (code) => (["cancel", "cancelled", "timeout"].includes(code) ? "NotAllowedError" : code);
export async function handle(p, method, b = {}, url = null, ctx = {}) {
  if (!p.startsWith("/api/passwords")) return undefined;
  const from = ctx.from || "other";
  if (p === "/api/passwords/status") return { ok: true, ...state() };
  if (method !== "POST" && p !== "/api/passwords/items") return NO("method", "POST only");
  if (p === "/api/passwords/generate") return { ok: true, password: V.generatePassword() };
  if (deps.isLocked()) return NO("locked", "the phone is locked");

  if (["/api/passwords/session", "/api/passwords/items", "/api/passwords/reveal", "/api/passwords/save", "/api/passwords/delete",
    "/api/passwords/import", "/api/passwords/recovery", "/api/passwords/end", "/api/passwords/recover"].includes(p)) {
    if (from !== "shell") { log(p + " refused for " + from); return NO("caller", "only the Passwords app can do this"); }
    return shellRoute(p, b, url);
  }
  if (["/api/passwords/suggest", "/api/passwords/fill", "/api/passwords/offer", "/api/passwords/passkey/create", "/api/passwords/passkey/get"].includes(p)) {
    if (from !== "browser") { log(p + " refused for " + from); return NO("caller", "only the browser can do this"); }
    return browserRoute(p, b);
  }
  return NO("unknown", "no such route");
}

async function shellRoute(p, b, url) {
  // A forgotten passcode (or a vault restored onto a reset phone): the recovery code opens it after a confirm, and the
  // next passcode the owner types wraps it again. Wrong codes are slowed by the confirm's own limits.
  if (p === "/api/passwords/recover") {
    if (!doc) return NO("empty", "no vault");
    if (key) return { ok: true, open: true };
    const c = await confirmed("passwords", "Open Passwords with your recovery code");
    if (!c.ok) return NO(c.code, "not confirmed");
    if (!openWithRecovery(String(b.code || ""))) { log("recovery code refused"); return NO("code", "that recovery code does not open this vault"); }
    return { ok: true, open: true };
  }
  if (p === "/api/passwords/session") {
    if (!doc || !key) return NO(doc ? "passcode" : "empty", doc ? "Unlock the phone with your passcode once after a restart, then try again." : "Passwords starts after the next unlock with your passcode.");
    const c = await confirmed("passwords", "Show your saved passwords");
    log("session " + (c.ok ? "opened (" + c.method + ")" : "refused: " + c.code));
    if (!c.ok) return NO(c.code, "not confirmed");
    const tok = crypto.randomBytes(24).toString("base64url");
    sessions.set(tok, { start: deps.now(), last: deps.now() });
    return { ok: true, session: tok, idleMs: LIMITS.sessionIdleMs };
  }
  const tok = b.session || (url && url.searchParams && url.searchParams.get("session"));
  if (p === "/api/passwords/end") { sessions.delete(tok); return { ok: true }; }
  if (!session(tok)) return NO("session", "open Passwords again");
  const all = items();
  if (p === "/api/passwords/items") {
    const list = all.map(V.summary).sort((a, b2) => a.title.localeCompare(b2.title, undefined, { sensitivity: "base" }));
    const a = V.audit(all);
    return { ok: true, items: list, audit: { reused: a.reused.length, weak: a.weak.length, reusedIds: a.reused.flat(), weakIds: a.weak }, recovery: !!(doc.wraps && doc.wraps.recovery) };
  }
  if (p === "/api/passwords/reveal") {
    const it = all.find((x) => x.id === b.id);
    if (!it) return NO("missing", "no such item");
    const out = { username: it.username || "", password: it.password || "", notes: it.notes || "" };
    if (it.totp) { const t = V.totp(it.totp, deps.now()); if (t) { out.code = t.code; out.left = t.left; } }
    log("reveal");
    return { ok: true, item: out };
  }
  if (p === "/api/passwords/save") {
    if (!b.item || typeof b.item !== "object") return NO("invalid", "no item");
    const prev = b.item && b.item.id ? all.find((x) => x.id === b.item.id) : null;
    if (b.item && b.item.id && !prev) return NO("missing", "no such item");
    if (prev && prev.passkey) b.item.passkey = prev.passkey;           // a passkey's key is never written from outside
    else delete b.item.passkey;
    try { const id = V.putItem(doc, key, { ...(prev || {}), ...b.item, created: prev ? prev.created : undefined }, deps.now()); save(); log(prev ? "updated" : "added"); return { ok: true, id }; }
    catch (e) { return NO("invalid", String(e.message || e)); }
  }
  if (p === "/api/passwords/delete") {
    const ok = V.removeItem(doc, b.id);
    if (ok) { save(); log("deleted"); }
    return ok ? { ok: true } : NO("missing", "no such item");
  }
  if (p === "/api/passwords/import") {
    if (typeof b.csv !== "string" || b.csv.length > LIMITS.importMax) return NO("invalid", "csv missing or too big");
    let r;
    try { r = V.importCsv(b.csv); } catch (e) { return NO("invalid", String(e.message || e)); }
    let added = 0, same = 0;
    for (const it of r.items) {
      const dup = all.find((x) => x.kind === "login" && (x.username || "") === (it.username || "") && x.password === it.password && (x.origins || []).join() === it.origins.join());
      if (dup) { same++; continue; }
      try { V.putItem(doc, key, it, deps.now()); all.push({ ...it, kind: "login" }); added++; } catch { r.skipped++; }
    }
    save();
    log("import: " + added + " added, " + same + " already there, " + r.skipped + " skipped");
    return { ok: true, added, same, skipped: r.skipped };
  }
  if (p === "/api/passwords/recovery") {
    const code = V.recoveryCode(), salt = crypto.randomBytes(16);
    V.addWrap(doc, "recovery", key, V.recoveryKek(code, salt), salt);
    save();
    log("recovery code made");
    return { ok: true, code };
  }
  return NO("unknown", "no such route");
}

async function browserRoute(p, b) {
  const origin = V.normOrigin(b.origin);
  if (!origin) return NO("origin", "https sites only");
  if (!key) return NO(doc ? "passcode" : "empty", "Passwords is not open yet");
  const all = items();
  if (p === "/api/passwords/suggest") {
    const now = deps.now();
    suggestTimes = suggestTimes.filter((t) => now - t < 60e3);
    if (suggestTimes.length >= LIMITS.suggestPerMin) return NO("rate", "too many");
    suggestTimes.push(now);
    return { ok: true, accounts: V.matchesFor(all, origin).map((it) => ({ id: it.id, username: it.username || "", title: it.title || host(origin) })) };
  }
  if (p === "/api/passwords/fill") {
    const it = V.matchesFor(all, origin).find((x) => x.id === b.id);
    if (!it) return NO("missing", "no saved password for this site");
    const where = host(origin), saved = savedFor(it);
    const c = await confirmed("browser", "Fill your password for " + where + (saved && saved !== where ? " (saved for " + saved + ")" : "") + (it.username ? ", " + it.username.slice(0, 40) : ""));
    log("fill " + (c.ok ? "confirmed" : "refused: " + c.code));
    if (!c.ok) return NO(c.code, "not confirmed");
    if (!key) return NO("passcode", "Passwords closed");
    // the item as it is now: it may have been changed or deleted while the sheet was up (bug audit 2026-11-18)
    const cur = V.getItem(doc, key, it.id);
    if (!cur || !V.matchesFor([cur], origin).length) return NO("missing", "no saved password for this site");
    touch(cur.id);
    const out = { ok: true, username: cur.username || "", password: cur.password || "" };
    if (cur.totp) { const t = V.totp(cur.totp, deps.now()); if (t) out.code = t.code; }
    return out;
  }
  if (p === "/api/passwords/offer") {
    if (typeof b.password !== "string" || !b.password || b.password.length > 4096) return NO("invalid", "no password");
    const username = typeof b.username === "string" ? b.username.slice(0, 256) : "";
    // Only an item saved for this exact site is updated; a subdomain's offer is saved as its own item (review #68).
    const same = all.find((x) => x.kind === "login" && (x.origins || []).includes(origin) && (x.username || "") === username);
    if (same && same.password === b.password) return { ok: true, saved: false, same: true };
    const c = await confirmed("browser", (same ? "Update your saved password for " : "Save your password for ") + host(origin) + (username ? " (" + username.slice(0, 40) + ")" : ""));
    log("offer " + (c.ok ? "saved" : "refused: " + c.code));
    if (!c.ok) return NO(c.code, "not saved");
    if (!key) return NO("passcode", "Passwords closed");
    const fresh = same && V.getItem(doc, key, same.id);
    V.putItem(doc, key, fresh ? { ...fresh, password: b.password } : { kind: "login", origins: [origin], username, password: b.password }, deps.now());
    save();
    return { ok: true, saved: true, updated: !!same };
  }
  if (p === "/api/passwords/passkey/create") {
    const user = b.user || {};
    const uid = typeof user.id === "string" ? V.unb64url(user.id) : null;
    const challenge = typeof b.challenge === "string" ? V.unb64url(b.challenge) : null;
    if (!uid || !uid.length || uid.length > 64 || !challenge || challenge.length < 16) return NO("invalid", "bad user id or challenge");
    if (!V.rpIdAllowed(b.rpId, origin)) return NO("SecurityError", "rpId not allowed");
    const name = String(user.name || "").slice(0, 64);
    const c = await confirmed("browser", "Create a passkey for " + b.rpId + (name ? " (" + name + ")" : ""));
    log("passkey create " + (c.ok ? "confirmed" : "refused: " + c.code));
    if (!c.ok) return NO(webauthnCode(c.code), "not confirmed");
    if (!key) return NO("passcode", "Passwords closed");   // the vault closed while the sheet was up (bug audit 2026-11-18)
    const now = items();                                     // and its items may have changed
    try {
      const r = V.makeCredential({ rpId: b.rpId, rpName: b.rpName, origin, challenge, user: { id: uid, name, displayName: String(user.displayName || "").slice(0, 64) },
        existing: now.filter((x) => x.passkey).map((x) => x.passkey), excludeCredentialIds: (b.exclude || []).filter((x) => typeof x === "string").map(V.unb64url), now: deps.now() });
      // One passkey per site and account: a new one for the same user handle replaces the old.
      const old = now.find((x) => x.passkey && x.passkey.rpId === b.rpId && x.passkey.userHandle === r.passkey.userHandle);
      V.putItem(doc, key, { id: old ? old.id : undefined, kind: "passkey", title: b.rpName || b.rpId, origins: [origin], username: name, passkey: r.passkey }, deps.now());
      save();
      return { ok: true, credential: r.response };
    } catch (e) { return NO(e.code || "error", String(e.message || e)); }
  }
  if (p === "/api/passwords/passkey/get") {
    const challenge = typeof b.challenge === "string" ? V.unb64url(b.challenge) : null;
    if (!challenge || challenge.length < 16) return NO("invalid", "bad challenge");
    if (!V.rpIdAllowed(b.rpId, origin)) return NO("SecurityError", "rpId not allowed");
    const keys = V.passkeysFor(all, b.rpId, Array.isArray(b.allow) ? b.allow.filter((x) => typeof x === "string") : []);
    if (!keys.length) return NO("NotAllowedError", "no passkey for this site");
    const pick = keys.length === 1 ? keys[0] : keys.find((x) => x.id === b.id);
    if (!pick) return { ok: true, choose: keys.map((x) => ({ id: x.id, username: x.passkey.userName || x.username || "" })) };
    const c = await confirmed("browser", "Sign in to " + b.rpId + " with your passkey" + (pick.passkey.userName ? " (" + pick.passkey.userName.slice(0, 40) + ")" : ""));
    log("passkey get " + (c.ok ? "confirmed" : "refused: " + c.code));
    if (!c.ok) return NO(webauthnCode(c.code), "not confirmed");
    if (!key) return NO("passcode", "Passwords closed");
    const cur = V.getItem(doc, key, pick.id);                // deleted while the sheet was up: no sign-in with it
    if (!cur || !cur.passkey) return NO("NotAllowedError", "no passkey for this site");
    try { const cred = V.getAssertion({ passkey: cur.passkey, origin, challenge }); touch(cur.id); return { ok: true, credential: cred }; }
    catch (e) { return NO(e.code || "error", String(e.message || e)); }
  }
  return NO("unknown", "no such route");
}
