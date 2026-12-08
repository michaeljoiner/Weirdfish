// Accounts: contacts, calendars and reminders lists (CalDAV VTODO, issue #1028) kept in step with a server (ui lane, board #82; docs/ACCOUNTS.md). Two kinds:
//   "dav"     any CardDAV and CalDAV server (Nextcloud, Fastmail, iCloud with an app password, Radicale, mailbox.org ...)
//             signed in with a user name and password (an app password where the provider has them)
//   "google"  Google Contacts and Google Calendar over Google's CardDAV and CalDAV, signed in with OAuth (the browser shows
//             Google's own sign-in page; the phone keeps only the refresh token). Needs an OAuth client the owner makes
//             in Google Cloud ("Desktop app"), given once in Settings > Accounts > Google
// The WebDAV side is shell/dav.mjs; the phone's own books are shell/contacts.mjs (`dav` hooks) and shell/calendar.mjs (`dav`).
// How a sync goes, per collection (an address book or a calendar):
//   1. deletions made on the phone are deleted on the server (If-Match: a copy changed there meanwhile is kept)
//   2. what changed on the server: sync-collection with the last sync token, else every member's ETag; the changed
//      objects come in one multiget, and replace the phone's copy, even one edited here since: the server wins
//   3. what changed on the phone goes up with PUT (If-Match the ETag it was based on, If-None-Match * for new ones); a
//      412 means the server changed it first: its copy replaces the phone's (step 2 again for that one)
// It runs 8 s after a change on the phone, every 15 minutes, on Sync now, and backs off after failures (5 minutes,
// doubling, at most 2 hours). New contacts made on the phone go to the account picked under "New contacts" (else they
// stay on the phone only). Calendars an account lists become calendars in the Calendar app; new events go where the
// editor's Calendar row says.
// Secrets (a password, a Google refresh token) live in the Passwords vault (shell/passwords.mjs `secrets`, issue
// #1029): sealed under the vault key, one slot per account ("accounts/<id>"), read into memory when the vault opens (the
// first passcode after the server starts) and kept there until it stops. After a restart, sync waits for that first
// passcode. ~/.local/share/phone/accounts.json (mode 0600) holds the rest, and a secret only while the vault cannot take
// it: no passcode set (the vault never opens then), or the vault still closed when the secret arrived; the next open
// moves it in (set, read back and compare, then strip from the file; never strip first). Access tokens stay in memory.
// The API never shows a secret: an account's name, server host and state only.
// Routes (through shell/contacts.mjs, which hands /api/accounts* here; changes refused while the phone is locked):
//   GET  /api/accounts                          -> {ok, accounts:[pub], newContacts, google:{ready}}
//   POST /api/accounts/add {url, user, pass, name?, contacts?, calendars?}  -> {ok, account}  (signs in and finds the home sets first)
//   POST /api/accounts/update {id, name?, contacts?, calendars?, reminders?, pass?}  -> {ok, account}
//   POST /api/accounts/remove {id, keep?}       -> {ok}   keep: the account's contacts stay on the phone as its own
//   POST /api/accounts/new-contacts {id|null}   -> {ok}   where contacts made on the phone go
//   POST /api/accounts/sync {id?}               -> {ok, accounts}   now (waits for it)
//   POST /api/accounts/google/client {clientId, clientSecret}  -> {ok}
//   POST /api/accounts/google/start             -> {ok, url}  the sign-in page to open (a one-off listener on 127.0.0.1 takes the answer)
//   event {type:"accounts"}                     something changed (a sync ended, an account came or went)

import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { STATE_DIR, readJSON, broadcast } from "./util.mjs";
import { lockRefusal } from "./lockstate.mjs";
import { privateAddress } from "./safefetch.mjs";
import { client } from "./dav.mjs";
// passwords.mjs is the passcode lane's and may reach the phone after this module: without it, the file is the store
const passwords = await import("./passwords.mjs").catch(() => ({}));
import { PIN_FLAG } from "./lockpin.mjs";
import * as contacts from "./contacts.mjs";
import * as calendar from "./calendar.mjs";
import * as reminders from "./reminders.mjs";

const FILE = process.env.PHONE_ACCOUNTS_FILE || path.join(STATE_DIR, "accounts.json");
const log = (...a) => console.log("accounts:", ...a);
const EVERY = 15 * 60000, SOON = 8000;
// Google's endpoints; the tests point them at a local stand-in
const G = {
  auth: process.env.PHONE_GOOGLE_AUTH || "https://accounts.google.com/o/oauth2/v2/auth",
  token: process.env.PHONE_GOOGLE_TOKEN || "https://oauth2.googleapis.com/token",
  card: process.env.PHONE_GOOGLE_CARDDAV || "https://www.googleapis.com/.well-known/carddav",
  cal: process.env.PHONE_GOOGLE_CALDAV || "https://apidata.googleusercontent.com/caldav/v2/{email}/user",
  scope: "openid email https://www.googleapis.com/auth/carddav https://www.googleapis.com/auth/calendar",
};

// ---- storage ----
function load() {
  const d = readJSON(FILE, {});
  return { accounts: Array.isArray(d.accounts) ? d.accounts : [], newContacts: d.newContacts || null, google: d.google || null,
    vaultGone: Array.isArray(d.vaultGone) ? d.vaultGone : [] };
}
let db = load();
// what of a secret is kept: a password or a refresh token; an access token only lives in memory
const keepOf = (s) => (s && s.pass ? { pass: s.pass } : s && s.refresh ? { refresh: s.refresh } : null);
function save() {
  try {
    fs.mkdirSync(path.dirname(FILE), { recursive: true });
    const t = FILE + ".tmp";
    // an account whose secret is in the vault (a.vault) goes to the file without it
    const out = { ...db, accounts: db.accounts.map((a) => { const { secret, ...rest } = a; return a.vault || !keepOf(secret) ? rest : { ...rest, secret: keepOf(secret) }; }) };
    fs.writeFileSync(t, JSON.stringify(out, null, 1), { mode: 0o600 });
    fs.chmodSync(t, 0o600);
    const fd = fs.openSync(t, "r"); fs.fsyncSync(fd); fs.closeSync(fd);
    fs.renameSync(t, FILE);
  } catch (e) { log("save failed:", e.message); }
}

// ---- secrets in the vault ----
const vault = passwords.secrets || null;              // null until the passcode lane's #1029 API is in passwords.mjs
const pinFlag = process.env.PHONE_PIN_FLAG || PIN_FLAG;
const pinSet = () => fs.existsSync(pinFlag);        // with no passcode the vault never opens: the file stays the store
const slot = (id) => "accounts/" + id;
const same = (x, y) => JSON.stringify(x) === JSON.stringify(y);
// Put an account's secret where it belongs now. In the vault when it is open and a passcode is set (set, read back,
// compare, and only then a.vault, which strips it from the file at save()); else in the file until the vault opens.
function keepSecret(a) {
  const k = keepOf(a.secret);
  if (k && vault && pinSet() && vault.ready()) {
    try {
      vault.set(slot(a.id), k);
      if (same(vault.get(slot(a.id)), k)) { a.vault = true; save(); return; }
      log(a.name + ": the vault did not give the secret back, kept in the file");
    } catch (e) { log(a.name + ": vault: " + String(e.message || e).slice(0, 80)); }
  }
  a.vault = false;
  save();
}
// The vault opened: read the vault's secrets into memory, move the file's in, clear removed accounts' slots.
function onVaultOpen() {
  if (!vault || !vault.ready()) return;
  let moved = 0;
  for (const a of db.accounts) {
    if (a.vault) {
      let k = null;
      try { k = vault.get(slot(a.id)); } catch (e) { log(a.name + ": vault: " + String(e.message || e).slice(0, 80)); }
      if (k) a.secret = { ...k, ...(a.secret && a.secret.access && k.refresh === a.secret.refresh ? { access: a.secret.access, exp: a.secret.exp } : {}) };
      else { a.vault = false; a.signin = true; a.error = "Sign in again: the saved sign-in is gone"; }
    } else if (keepOf(a.secret) && pinSet()) { keepSecret(a); if (a.vault) moved++; }
  }
  for (const id of [...db.vaultGone]) {
    try { vault.set(slot(id), null); db.vaultGone = db.vaultGone.filter((x) => x !== id); } catch (e) { log("vault: " + String(e.message || e).slice(0, 80)); }
  }
  if (moved) log(moved + " sign-in(s) moved into the vault");
  changed();
  soon();
}
if (vault) vault.onOpen(onVaultOpen);
// The passcode was turned off: the vault will not open after the next restart, so its secrets come back to the file.
function vaultCheck() {
  if (!vault || pinSet() || !vault.ready()) return;
  for (const a of db.accounts) if (a.vault && keepOf(a.secret)) {
    a.vault = false; save();
    try { vault.set(slot(a.id), null); } catch { /* the slot stays, unread */ }
    log(a.name + ": no passcode any more, the sign-in is back in the file");
  }
}
// an account whose secret is in the vault, and the vault not open yet (after a restart, before the first passcode)
const waiting = (a) => !!a.vault && !keepOf(a.secret);
const changed = () => { save(); broadcast({ type: "accounts" }); };
const host = (u) => { try { return new URL(u).host; } catch { return ""; } };
// what the API shows: never a password or a token
function pub(a) {
  return { id: a.id, kind: a.kind, name: a.name, user: a.user || a.email || "", server: a.kind === "google" ? "Google" : host(a.url),
    contacts: !!a.contacts, calendars: !!a.calendars, books: (a.books || []).map((b) => ({ name: b.name, count: b.count ?? null })),
    calendarCount: calendar.dav.calendars(a.id).length, reminders: !!a.reminders && a.kind !== "google", listCount: reminders.dav.lists(a.id).length, lastSync: a.lastSync || null, error: a.error || null, signin: !!a.signin, waiting: waiting(a),
    syncing: running.has(a.id) };
}
const pubAll = () => db.accounts.map(pub);

// ---- which servers: https, or http on the home network only (a password over plain http across the internet, no) ----
function checkUrl(u) {
  let url;
  try { url = new URL(/^https?:\/\//i.test(u) ? u : "https://" + u); } catch { return { error: "That is not a server address" }; }
  if (!/^https?:$/.test(url.protocol)) return { error: "The address starts with https://" };
  const h = url.hostname.replace(/^\[|\]$/g, "");
  const loop = /^(localhost|127\.|::1$)/.test(h);
  if (loop && process.env.PHONE_ACCOUNTS_LOOPBACK !== "1") return { error: "That address is this phone itself" };
  const lan = loop || /\.(local|lan|home\.arpa|internal)$/i.test(h) || (/^[\d.]+$|:/.test(h) && privateAddress(h));
  if (url.protocol === "http:" && !lan) return { error: "Use https:// for a server on the internet (http only works on your home network)" };
  return { url: url.toString() };
}

// ---- Google sign-in tokens ----
async function googleToken(a) {
  const s = a.secret || {};
  if (s.access && s.exp > Date.now() + 60000) return s.access;
  const c = db.google;
  if (!c || !s.refresh) { a.signin = true; const e = new Error("Sign in to Google again"); e.code = "auth"; throw e; }
  const r = await fetch(G.token, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: s.refresh, client_id: c.clientId, client_secret: c.clientSecret || "" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) {
    if (j.error === "invalid_grant") { a.signin = true; const e = new Error("Google signed this phone out: sign in again"); e.code = "auth"; throw e; }
    throw new Error("Google did not answer (" + (j.error || r.status) + ")");
  }
  a.secret = { ...s, access: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  if (j.refresh_token && j.refresh_token !== s.refresh) { a.secret.refresh = j.refresh_token; keepSecret(a); }    // a rotated refresh token
  return j.access_token;
}
function davFor(a, kind) {
  if (a.kind === "google") return client({ url: kind === "card" ? G.card : G.cal.replace("{email}", encodeURIComponent(a.email)), auth: { bearer: () => googleToken(a) } });
  return client({ url: a.url, auth: { user: a.user, pass: (a.secret || {}).pass || "" } });
}

// ---- one collection, both directions ----
// adapter: index() Map href->{etag, dirty, id}, apply(href, etag, data), removeHref(href), dirty() [items],
//          body(item), done(item, href, etag, body), newHref(item), tombs() [{href, etag}], forget(t), commit()
// col: {href, syncToken, canSync, skip:{href: etag}}; skip holds the objects of a collection that are not this
// adapter's (a calendar that holds events and to-dos is both a calendar and a reminders list), so they are not
// fetched again each time.
async function syncOne(c, col, kind, ad, stats) {
  const type = kind !== "addressbook" ? "text/calendar; charset=utf-8" : "text/vcard; charset=utf-8";
  col.skip = col.skip && typeof col.skip === "object" ? col.skip : {};
  // 1. deletions from the phone
  for (const t of ad.tombs()) {
    try { await c.remove(t.href, t.etag); stats.up++; ad.forget(t); }
    catch (e) { if (e.code === "conflict" || (e.code === "http" && e.status < 500)) ad.forget(t); else throw e; }
  }
  // 2. the server's changes
  const local = ad.index();
  let changed = [], gone = [], token = col.syncToken;
  let incremental = false;
  if (col.canSync !== false) {
    // with the last token; a token the server forgot (RFC 6578: 403 valid-sync-token) means once more without one,
    // which lists everything and gives a new token; a server that refuses sync-collection itself gets PROPFIND from now on
    for (const tok of col.syncToken ? [col.syncToken, ""] : [""]) {
      try {
        const r = await c.syncCollection(col.href, tok);
        changed = r.changed; gone = r.gone; token = r.token || null; incremental = !!tok;
        if (!tok) { const there = new Set(r.changed.map((x) => x.href)); gone = [...local.keys()].filter((h) => !there.has(h)); for (const h of Object.keys(col.skip)) if (!there.has(h)) delete col.skip[h]; }
        break;
      } catch (e) {
        if (e.code === "auth") throw e;
        if (!tok && e.code === "http" && [400, 403, 405, 501].includes(e.status)) col.canSync = false;
        changed = null; token = null;
      }
    }
  }
  if (changed === null || col.canSync === false) {
    const m = await c.members(col.href);
    const there = new Set(m.map((x) => x.href));
    changed = m; gone = [...local.keys()].filter((h) => !there.has(h)); token = null;
    for (const h of Object.keys(col.skip)) if (!there.has(h)) delete col.skip[h];
  }
  const want = changed.filter((x) => { const l = local.get(x.href); return (!l || l.etag !== x.etag) && !(col.skip[x.href] && col.skip[x.href] === x.etag); }).map((x) => x.href);
  if (want.length) {
    const got = await c.fetch(col.href, want, kind);
    for (const g of got) {
      const l = local.get(g.href);
      if (ad.accepts && !ad.accepts(g.data)) {                // another kind of object: remembered, not fetched again
        col.skip[g.href] = g.etag;
        if (l) { ad.removeHref(g.href); stats.down++; }
        continue;
      }
      delete col.skip[g.href];
      if (l && l.dirty) stats.conflicts++;           // changed on both sides: the server's copy wins
      try { ad.apply(g.href, g.etag, g.data); stats.down++; } catch (e) { log("skipped", g.href, e.message); }
    }
  }
  for (const h of gone) { delete col.skip[h]; if (local.has(h)) { ad.removeHref(h); stats.down++; } }
  if (!incremental || token) col.syncToken = token;
  // 3. the phone's changes
  for (const it of ad.dirty()) {
    const body = ad.body(it);
    const isNew = !(it.sync && it.sync.href);
    const href = (it.sync && it.sync.href) || ad.newHref(it);
    try {
      const r = await c.put(href, body, type, isNew ? { create: true } : { etag: it.sync.etag || null });
      ad.done(it, r.href || href, r.etag, body); stats.up++;
    } catch (e) {
      if (e.code !== "conflict") throw e;
      stats.conflicts++;
      const got = await c.fetch(col.href, [href], kind);
      if (got[0] && (!ad.accepts || ad.accepts(got[0].data))) ad.apply(got[0].href, got[0].etag, got[0].data);
    }
  }
  ad.commit();
}

const uuid = () => crypto.randomUUID();
function contactsAdapter(a, book) {
  const C = contacts.dav;
  return {
    index: () => C.index(a.id, book.href),
    apply: (href, etag, data) => C.apply(a.id, book.href, href, etag, data),
    removeHref: (href) => C.removeHref(a.id, href),
    dirty: () => C.dirty(a.id, book.href),
    body: (c) => C.card(c),
    newHref: (c) => book.href.replace(/\/?$/, "/") + (c.uid || uuid()).replace(/[^\w.-]/g, "") + ".vcf",
    done: (c, href, etag, body) => C.done(c.id, a.id, book.href, href, etag, body),
    tombs: () => C.tombs(a.id).filter((t) => t.href.startsWith(book.href)),
    forget: (t) => C.forget(t),
    commit: () => C.commit(),
  };
}
function calendarAdapter(a, cal) {
  const D = calendar.dav;
  return {
    accepts: (data) => /^BEGIN:VEVENT\b/m.test(String(data)),
    index: () => D.index(cal.id),
    apply: (href, etag, data) => D.apply(cal.id, href, etag, data),
    removeHref: (href) => D.removeHref(cal.id, href),
    dirty: () => D.dirty(cal.id),
    body: (e) => D.toIcs(e),
    newHref: (e) => cal.href.replace(/\/?$/, "/") + uuid() + ".ics",
    done: (e, href, etag, body) => D.done(e.id, href, etag, body),
    tombs: () => D.tombs(a.id).filter((t) => t.cal === cal.id),
    forget: (t) => D.forget(t),
    commit: () => D.commit(),
  };
}

function remindersAdapter(a, list) {
  const R = reminders.dav;
  return {
    accepts: (data) => /^BEGIN:VTODO\b/m.test(String(data)),
    index: () => R.index(list.id),
    apply: (href, etag, data) => R.apply(list.id, href, etag, data),
    removeHref: (href) => R.removeHref(list.id, href),
    dirty: () => R.dirty(list.id),
    body: (it) => R.toTodo(it),
    newHref: () => list.href.replace(/\/?$/, "/") + uuid() + ".ics",
    done: (it, href, etag, body) => R.done(it.id, href, etag, body),
    tombs: () => R.tombs(a.id).filter((t) => t.list === list.id),
    forget: (t) => R.forget(t),
    commit: () => R.commit(),
  };
}
// the sync state of one collection, kept with the account: {syncToken, canSync, skip}
function colState(a, kind, href) {
  a.cols = a.cols && typeof a.cols === "object" ? a.cols : {};
  const k = kind + " " + href;
  return (a.cols[k] = a.cols[k] || { syncToken: null });
}
const syncCol = async (c, a, kind, href, ad, stats) => { const col = colState(a, kind, href); col.href = href; await syncOne(c, col, kind, ad, stats); delete col.href; };
const dropCols = (a, kind) => { for (const k of Object.keys(a.cols || {})) if (k.startsWith(kind + " ")) delete a.cols[k]; };

// ---- one account ----
const running = new Map();    // id -> promise
// A request while a sync runs (a change on the phone, Sync now) may come after that run read the phone's changes: one
// more run follows it, and the caller waits for that one.
const again = new Map();      // id -> promise of the run after the current one
async function syncAccount(a) {
  if (running.has(a.id)) {
    if (!again.has(a.id)) again.set(a.id, running.get(a.id).catch(() => {}).then(() => { again.delete(a.id); return syncAccount(a); }));
    return again.get(a.id);
  }
  if (waiting(a)) return { up: 0, down: 0, conflicts: 0, waiting: true };     // its sign-in is in the closed vault
  const p = (async () => {
    const stats = { up: 0, down: 0, conflicts: 0 };
    broadcast({ type: "accounts" });
    try {
      if (a.contacts) {
        const c = davFor(a, "card");
        if (!a.cardHome) { const d = await c.discover(); a.cardHome = d.addressbookHome; if (a.kind !== "google" && d.calendarHome) a.calHome = a.calHome || d.calendarHome; }
        if (!a.cardHome) throw Object.assign(new Error("This account has no address book"), { code: "discover" });
        const cols = await c.collections(a.cardHome, "addressbook");
        const old = a.books || [];
        a.books = cols.map((x) => ({ href: x.href, name: x.name, readonly: x.readonly }));
        // contacts made on the phone: into this account's first writable book, when it is the one picked for them
        const target = a.books.find((b) => !b.readonly);
        if (db.newContacts === a.id && target) for (const x of contacts.dav.unsynced()) x.sync = { acct: a.id, book: target.href, dirty: true };
        for (const b of a.books) await syncCol(c, a, "addressbook", b.href, contactsAdapter(a, b), stats);
        for (const b of a.books) b.count = contacts.dav.index(a.id, b.href).size;
      }
      const tasks = a.reminders && a.kind !== "google";        // Google's CalDAV has no to-dos (Google Tasks is another API)
      if (a.calendars || tasks) {
        const c = davFor(a, "cal");
        if (!a.calHome || a.kind === "google") { const d = await c.discover(); a.calHome = d.calendarHome; }
        if (!a.calHome) throw Object.assign(new Error("This account has no calendars"), { code: "discover" });
        if (a.calendars) {
          const cols = await c.collections(a.calHome, "calendar");
          const cals = calendar.dav.setCalendars(a.id, cols.map((x) => ({ ...x, account: a.name })));
          for (const cal of cals) await syncCol(c, a, "calendar", cal.href, calendarAdapter(a, cal), stats);
          calendar.dav.commit();
        }
        if (tasks) {
          const cols = await c.collections(a.calHome, "tasks");
          const lists = reminders.dav.setLists(a.id, cols.map((x) => ({ ...x, account: a.name })));
          for (const l of lists) await syncCol(c, a, "tasks", l.href, remindersAdapter(a, l), stats);
          reminders.dav.commit();
        }
      }
      delete a.calTokens; delete a.noSync;          // (the #82 shape of the calendar sync state, before cols)
      a.lastSync = Date.now(); a.error = null; a.fails = 0; a.signin = false; a.last = stats;
      if (stats.conflicts) log(a.name + ": " + stats.conflicts + " changed on both sides, kept the server's copy");
    } catch (e) {
      a.error = String(e.message || e).slice(0, 160); a.fails = Math.min(10, (a.fails || 0) + 1); a.lastTry = Date.now();
      if (e.code === "auth") a.signin = true;
      log(a.name + ": " + a.error);
    }
    return stats;
  })().finally(() => { running.delete(a.id); changed(); });
  running.set(a.id, p);
  return p;
}
const retryAt = (a) => (a.fails ? (a.lastTry || 0) + Math.min(2 * 3600000, 300000 * 2 ** (a.fails - 1)) : (a.lastSync || 0) + EVERY);
async function syncDue(force) {
  vaultCheck();
  for (const a of db.accounts) if (!a.signin && !waiting(a) && (force || Date.now() >= retryAt(a))) await syncAccount(a);
}

// a change on the phone: sync the accounts it belongs to a few seconds later (one sync for a burst of edits)
let soonTimer = null;
export function soon() {
  clearTimeout(soonTimer);
  soonTimer = setTimeout(() => { for (const a of db.accounts) if (!a.signin && !a.fails && !waiting(a)) syncAccount(a); }, SOON);
  soonTimer.unref?.();
}
let started = false;
export function start() {
  if (started) return;
  started = true;
  calendar.dav.onChange(() => soon());
  reminders.dav.onChange(() => soon());
  setTimeout(() => syncDue(false), 2000).unref?.();
  setInterval(() => syncDue(false), 60000).unref?.();
}

// ---- Google sign-in: authorization code with PKCE, the answer on a one-off listener at 127.0.0.1 ----
let pending = null;     // {server, state, verifier, redirect, timer}
function endPending() { if (pending) { clearTimeout(pending.timer); try { pending.server.close(); } catch { /* closed */ } pending = null; } }
const b64url = (b) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function page(res, code, title, text) {
  res.writeHead(code, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
  res.end(`<!doctype html><meta name="viewport" content="width=device-width"><title>${title}</title><body style="font:17px system-ui;padding:32px;background:#111;color:#eee"><h2>${title}</h2><p>${text}</p></body>`);
}
async function googleStart() {
  const c = db.google;
  if (!c || !c.clientId) return { ok: false, error: "Add the Google OAuth client first" };
  endPending();
  const verifier = b64url(crypto.randomBytes(48)), state = b64url(crypto.randomBytes(18));
  const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/" || !pending) { res.writeHead(404); return res.end(); }
    if (u.searchParams.get("state") !== pending.state) return page(res, 400, "Sign-in failed", "This answer does not belong to the sign-in this phone started.");
    if (u.searchParams.get("error")) { endPending(); return page(res, 200, "Not signed in", "Google said: " + String(u.searchParams.get("error")).replace(/[<>&]/g, "") + ". Nothing was added."); }
    const code = u.searchParams.get("code");
    if (!code) return page(res, 400, "Sign-in failed", "No code came back.");
    const { redirect, verifier: v } = pending;
    endPending();
    googleFinish(code, redirect, v).then((a) => page(res, 200, "Signed in", `${a.email} is on this phone now. Go back to Settings.`))
      .catch((e) => page(res, 200, "Sign-in failed", String(e.message || e).replace(/[<>&]/g, "")));
  });
  await new Promise((ok, no) => { server.once("error", no); server.listen(0, "127.0.0.1", ok); });
  const redirect = "http://127.0.0.1:" + server.address().port;
  pending = { server, state, verifier, redirect, timer: setTimeout(endPending, 10 * 60000) };
  const url = G.auth + "?" + new URLSearchParams({ client_id: c.clientId, redirect_uri: redirect, response_type: "code", scope: G.scope,
    code_challenge: challenge, code_challenge_method: "S256", state, access_type: "offline", prompt: "consent" });
  return { ok: true, url };
}
async function googleFinish(code, redirect, verifier) {
  const c = db.google;
  const r = await fetch(G.token, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(20000),
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier, client_id: c.clientId, client_secret: c.clientSecret || "" }) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token || !j.refresh_token) throw new Error("Google did not give this phone a sign-in (" + (j.error || r.status) + ")");
  let email = "";
  try { email = JSON.parse(Buffer.from(String(j.id_token).split(".")[1], "base64url").toString()).email || ""; } catch { /* no id token */ }
  if (!email) throw new Error("Google did not say which account this is");
  let a = db.accounts.find((x) => x.kind === "google" && x.email === email);
  if (!a) { a = { id: crypto.randomBytes(6).toString("hex"), kind: "google", name: "Google", email, contacts: true, calendars: true }; db.accounts.push(a); }
  a.secret = { refresh: j.refresh_token, access: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  a.signin = false; a.error = null; a.fails = 0;
  if (!db.newContacts) db.newContacts = a.id;
  keepSecret(a);
  changed();
  syncAccount(a);
  return a;
}

// ---- routes ----
const findAcct = (id) => db.accounts.find((a) => a.id === id);
export async function handle(p, method, b) {
  b = b || {};
  if (p === "/api/accounts" && method === "GET") return { ok: true, accounts: pubAll(), newContacts: db.newContacts, google: { ready: !!(db.google && db.google.clientId) } };
  if (method !== "POST") return undefined;
  { const no = lockRefusal(); if (no) return no; }
  if (p === "/api/accounts/add") {
    const u = checkUrl(String(b.url || "").trim());
    if (u.error) return { ok: false, error: u.error };
    const user = String(b.user || "").trim().slice(0, 200), pass = String(b.pass || "");
    if (!user || !pass) return { ok: false, error: "Enter the user name and password" };
    if (db.accounts.length >= 10) return { ok: false, error: "That is 10 accounts already" };
    const a = { id: crypto.randomBytes(6).toString("hex"), kind: "dav", name: String(b.name || "").trim().slice(0, 60) || host(u.url).replace(/^(www|dav|caldav|carddav)\./, ""),
      url: u.url, user, secret: { pass }, contacts: b.contacts !== false, calendars: b.calendars !== false, reminders: b.reminders !== false };
    // sign in and find the home sets before keeping it: a wrong password or address is said now, not at the first sync
    try {
      const d = await davFor(a, "card").discover();
      a.cardHome = d.addressbookHome; a.calHome = d.calendarHome;
      if (!a.cardHome) a.contacts = false;
      if (!a.calHome) { a.calendars = false; a.reminders = false; }
      if (!a.cardHome && !a.calHome) return { ok: false, error: "That server has no contacts or calendars for this user" };
    } catch (e) {
      return { ok: false, error: e.code === "auth" ? "The server did not take that user name and password" : e.code === "discover" ? e.message : "Could not reach the server: " + String(e.message || e).slice(0, 100) };
    }
    db.accounts.push(a);
    if (a.contacts && !db.newContacts) db.newContacts = a.id;
    keepSecret(a);
    changed();
    syncAccount(a);
    return { ok: true, account: pub(a) };
  }
  if (p === "/api/accounts/google/client") {
    const id = String(b.clientId || "").trim();
    if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(id) && process.env.PHONE_ACCOUNTS_LOOPBACK !== "1") return { ok: false, error: "That is not a Google OAuth client ID (it ends in .apps.googleusercontent.com)" };
    db.google = { clientId: id, clientSecret: String(b.clientSecret || "").trim().slice(0, 200) };
    changed();
    return { ok: true };
  }
  if (p === "/api/accounts/google/start") return googleStart();
  if (p === "/api/accounts/sync") {
    const list = b.id ? [findAcct(b.id)].filter(Boolean) : db.accounts;
    for (const a of list) { a.fails = 0; await syncAccount(a); }
    return { ok: true, accounts: pubAll() };
  }
  if (p === "/api/accounts/new-contacts") {
    if (b.id && !findAcct(b.id)) return { ok: false, error: "no such account" };
    db.newContacts = b.id || null;
    changed(); soon();
    return { ok: true };
  }
  const a = findAcct(b.id);
  if (!a) return { ok: false, error: "no such account" };
  if (p === "/api/accounts/update") {
    if (typeof b.name === "string" && b.name.trim()) a.name = b.name.trim().slice(0, 60);
    if (typeof b.pass === "string" && b.pass && a.kind === "dav") { a.secret = { pass: b.pass }; a.signin = false; a.fails = 0; keepSecret(a); }
    if (typeof b.contacts === "boolean" && b.contacts !== !!a.contacts) {
      a.contacts = b.contacts;
      if (!b.contacts) { contacts.dav.dropAccount(a.id, false); a.books = []; dropCols(a, "addressbook"); if (db.newContacts === a.id) db.newContacts = null; }
    }
    if (typeof b.calendars === "boolean" && b.calendars !== !!a.calendars) {
      a.calendars = b.calendars;
      if (!b.calendars) { calendar.dav.dropAccount(a.id); dropCols(a, "calendar"); }
    }
    if (typeof b.reminders === "boolean" && b.reminders !== !!a.reminders) {
      a.reminders = b.reminders;
      if (!b.reminders) { reminders.dav.dropAccount(a.id); dropCols(a, "tasks"); }
    }
    changed();
    if (a.contacts || a.calendars || a.reminders) syncAccount(a);
    return { ok: true, account: pub(a) };
  }
  if (p === "/api/accounts/remove") {
    // its vault slot: cleared now, or at the vault's next open (the slot's name needs the key)
    if (a.vault || (vault && pinSet())) {
      try { if (vault && vault.ready()) vault.set(slot(a.id), null); else db.vaultGone.push(a.id); } catch { db.vaultGone.push(a.id); }
    }
    contacts.dav.dropAccount(a.id, !!b.keep);
    calendar.dav.dropAccount(a.id);
    reminders.dav.dropAccount(a.id);
    db.accounts = db.accounts.filter((x) => x !== a);
    if (db.newContacts === a.id) db.newContacts = null;
    changed();
    return { ok: true };
  }
  return undefined;
}

export const _test = { checkUrl, syncAccount, db: () => db, G, reload: () => { db = load(); }, onVaultOpen, vaultCheck, file: FILE };
