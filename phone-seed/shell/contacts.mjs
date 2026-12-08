// The phone's address book (apps/phone Contacts tab, docs/CALLS.md "Contacts"). It is kept here, on the phone, in
// ~/.local/share/phone/contacts.json (written atomically) with the pictures in ~/.local/share/phone/contact-photos/.
// Contacts can sync with a CardDAV account (Settings > Accounts, shell/accounts.mjs; board #82): such a contact carries
// sync: {acct, book, href, etag, raw, dirty} and the hooks in `dav` below. evolution-data-server (the book GNOME Contacts used) is still installed, but it is no longer
// the source: its contacts with a phone number are imported once, the first time this module runs without a file
// (and again on request, POST /api/contacts/import {source:"eds"}, which only adds what is missing).
//
// A contact: {id, name, first, last, org, phones:[{number, type}], emails:[{email, type}], address, birthday
// (YYYY-MM-DD), note, favorite, photo ("" | "jpg" | "png"), created, updated}. `name` is the display name (first and
// last, else the organisation, else the first number).
//
//   GET  /api/contacts                        -> {ok, rev, items:[contact]}   (the whole book; a few hundred KB at most)
//   POST /api/contacts/save {contact}         -> {ok, contact}   creates when there is no id
//   POST /api/contacts/delete {id}|{ids}      -> {ok, removed}
//   POST /api/contacts/favorite {id, on}      -> {ok}
//   POST /api/contacts/photo {id, data}       -> {ok, contact}   data: base64 of a JPEG or PNG up to 400 KB; no data removes it
//   GET  /api/contacts/photo?id=ID            -> the picture (serve(), wired in server.mjs)
//   GET  /api/contacts/lookup?number=N        -> {ok, contact|null}
//   GET  /api/contacts/files                  -> {ok, files:[{name, size, mtime}]}: .vcf files in ~/Downloads
//   POST /api/contacts/import {file}|{vcf}|{source:"eds"} -> {ok, added, skipped, total}
//   POST /api/contacts/export {id?|ids?, tmp?} -> {ok, path, name, count}: a .vcf (3.0) in ~/Downloads (tmp: in ~/.cache/phone-contacts)
//   event {type:"contacts", rev}              something changed
// Calls use `nameFor`, `all` and `migrateFavorites` (shell/calls.mjs).

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { HOME, PHONE_DIR, STATE_DIR, readJSON, run, broadcast } from "./util.mjs";

const DB = path.join(STATE_DIR, "contacts.json");
const PHOTOS = path.join(STATE_DIR, "contact-photos");
const DOWNLOADS = path.join(HOME, "Downloads");
const TMP = path.join(HOME, ".cache/phone-contacts");
const MAX = 5000;
const PHONE_TYPES = new Set(["mobile", "home", "work", "main", "other", "fax"]);
const MAIL_TYPES = new Set(["home", "work", "other"]);
const log = (...a) => console.log("contacts:", ...a);

let db = readJSON(DB, null);
const fresh = !db || !Array.isArray(db.items);
if (fresh) db = { rev: 1, items: [] };
if (!Array.isArray(db.gone)) db.gone = [];      // contacts deleted here that the sync still deletes on their server
let byTail = new Map();          // last 10 digits -> contact
let rev = db.rev || 1;

export const tail = (n) => String(n || "").replace(/[^\d]/g, "").replace(/^1(?=\d{10}$)/, "").slice(-10);

function reindex() {
  byTail = new Map();
  for (const c of db.items) for (const p of c.phones) { const t = tail(p.number); if (t.length >= 7 && !byTail.has(t)) byTail.set(t, c); }
}
function persist() {
  db.rev = rev;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.writeFileSync(DB + ".tmp", JSON.stringify(db));
    fs.renameSync(DB + ".tmp", DB);
  } catch (e) { log("save", e.message); }
  reindex();
  broadcast({ type: "contacts", rev });
}
const changed = () => { rev++; persist(); };

const clip = (s, n) => String(s == null ? "" : s).replace(/[\u0000-\u0008\u000b-\u001f]/g, "").trim().slice(0, n);
function displayName(c) {
  return [c.first, c.last].filter(Boolean).join(" ") || c.org || (c.phones[0] && c.phones[0].number) || (c.emails[0] && c.emails[0].email) || "";
}
// Clean a contact from the page or a file into the stored shape. `old` keeps id, created, favorite and photo.
function clean(x, old) {
  const c = {
    id: old ? old.id : crypto.randomBytes(6).toString("hex"),
    first: clip(x.first, 80), last: clip(x.last, 80), org: clip(x.org, 100),
    phones: [], emails: [], address: clip(x.address, 300),
    birthday: /^\d{4}-\d{2}-\d{2}$/.test(String(x.birthday || "")) ? x.birthday : "",
    note: clip(x.note, 4000),
    favorite: x.favorite !== undefined ? !!x.favorite : old ? !!old.favorite : false,
    photo: old ? old.photo || "" : "",
    created: old ? old.created : Date.now(), updated: Date.now(),
  };
  if (old && old.uid) c.uid = old.uid;
  if (old && old.sync) c.sync = { ...old.sync, dirty: true };     // an account's contact: sent to its server at the next sync
  if (!c.first && !c.last && x.name) {                    // a bare name (favourites, imports): split on the last space
    const nm = clip(x.name, 160), i = nm.lastIndexOf(" ");
    if (i > 0) { c.first = nm.slice(0, i); c.last = nm.slice(i + 1); } else c.first = nm;
  }
  for (const p of Array.isArray(x.phones) ? x.phones.slice(0, 20) : []) {
    const number = clip(p && p.number, 40).replace(/[^\d+*#() .\-pw,;]/gi, "");
    if (/\d/.test(number)) c.phones.push({ number, type: PHONE_TYPES.has(p.type) ? p.type : "mobile" });
  }
  for (const m of Array.isArray(x.emails) ? x.emails.slice(0, 10) : []) {
    const email = clip(m && m.email, 200);
    if (/^[^\s@]+@[^\s@]+$/.test(email)) c.emails.push({ email, type: MAIL_TYPES.has(m.type) ? m.type : "other" });
  }
  c.name = displayName(c);
  return c;
}
const empty = (c) => !c.first && !c.last && !c.org && !c.phones.length && !c.emails.length;

// ---- exported helpers for the call framework ------------------------------------------------------------------------

export const all = () => db.items;
export function lookup(number) {
  const t = tail(number);
  return t.length >= 7 ? byTail.get(t) || null : null;
}
export const nameFor = (number) => { const c = lookup(number); return c ? c.name : ""; };
export const favorites = () => db.items.filter((c) => c.favorite && c.phones.length)
  .map((c) => ({ id: c.id, name: c.name, number: (c.phones.find((p) => p.type === "mobile") || c.phones[0]).number, photo: c.photo }));
// The old call-framework favourites ({name, number}) become contacts the first time (or a favourite flag on one).
export function migrateFavorites(list) {
  let n = 0;
  for (const f of Array.isArray(list) ? list : []) {
    const c = lookup(f.number);
    if (c) { if (!c.favorite) { c.favorite = true; n++; } continue; }
    if (db.items.length >= MAX) break;
    const nc = clean({ name: f.name && f.name !== f.number ? f.name : "", phones: [{ number: f.number, type: "mobile" }], favorite: true });
    db.items.push(nc); reindex(); n++;
  }
  if (n) changed();
  return n;
}
export function setFavorite(number, on, name) {
  const c = lookup(number);
  if (c) { if (c.favorite !== !!on) { c.favorite = !!on; c.updated = Date.now(); changed(); } return c; }
  if (!on) return null;
  const nc = clean({ name: name && name !== number ? name : "", phones: [{ number, type: "mobile" }], favorite: true });
  db.items.push(nc); changed();
  return nc;
}

// ---- vCard ---------------------------------------------------------------------------------------------------------

const vEsc = (s) => String(s || "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/,/g, "\\,").replace(/;/g, "\\;");
const vUnesc = (s) => String(s || "").replace(/\\n/gi, "\n").replace(/\\([,;\\:])/g, "$1");
// fold a line to 75 octets (continuation lines start with a space), never inside a character
function fold(l) {
  const out = [];
  let cur = "", n = 0;
  for (const ch of l) { const b = Buffer.byteLength(ch); if (n + b > (out.length ? 74 : 75)) { out.push(cur); cur = ""; n = 0; } cur += ch; n += b; }
  out.push(cur);
  return out.join("\r\n ");
}
const T_OUT = { mobile: "CELL", home: "HOME", work: "WORK", main: "VOICE", other: "OTHER", fax: "FAX" };
function toVcard(c) {
  const L = ["BEGIN:VCARD", "VERSION:3.0", `N:${vEsc(c.last)};${vEsc(c.first)};;;`, `FN:${vEsc(c.name)}`];
  if (c.org) L.push(`ORG:${vEsc(c.org)}`);
  for (const p of c.phones) L.push(`TEL;TYPE=${T_OUT[p.type] || "CELL"}:${p.number}`);
  for (const m of c.emails) L.push(`EMAIL;TYPE=${(m.type || "other").toUpperCase()}:${m.email}`);
  if (c.address) L.push(`ADR;TYPE=HOME:;;${vEsc(c.address)};;;;`);
  if (c.birthday) L.push(`BDAY:${c.birthday}`);
  if (c.note) L.push(`NOTE:${vEsc(c.note)}`);
  if (c.favorite) L.push("X-FAVORITE:1");
  if (c.photo) {
    try {
      const b64 = fs.readFileSync(path.join(PHOTOS, c.id + "." + c.photo)).toString("base64");
      L.push(`PHOTO;ENCODING=b;TYPE=${c.photo === "png" ? "PNG" : "JPEG"}:${b64}`);
    } catch { /* no picture */ }
  }
  L.push("END:VCARD");
  return L.map(fold).join("\r\n") + "\r\n";
}
function qp(v) { return v.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))); }
function parseVcards(text) {
  const raw = String(text).replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "");      // unfold
  const out = [];
  let cur = null;
  for (let line of raw.split("\n")) {
    if (/^BEGIN:VCARD/i.test(line)) { cur = { phones: [], emails: [] }; continue; }
    if (/^END:VCARD/i.test(line)) { if (cur) out.push(cur); cur = null; continue; }
    if (!cur) continue;
    const i = line.indexOf(":");
    if (i < 1) continue;
    const head = line.slice(0, i).split(";"), prop = head[0].replace(/^.*\./, "").toUpperCase();
    const params = head.slice(1).join(";").toUpperCase();
    let val = line.slice(i + 1);
    if (/ENCODING=QUOTED-PRINTABLE/.test(params)) val = qp(val);
    const type = /\bCELL\b|MOBILE/.test(params) ? "mobile" : /\bFAX\b/.test(params) ? "fax" : /\bWORK\b/.test(params) ? "work"
      : /\bHOME\b/.test(params) ? "home" : /\bVOICE\b/.test(params) ? "main" : "other";
    if (prop === "N") { const p = val.split(";"); cur.last = vUnesc(p[0]); cur.first = vUnesc(p[1]); }
    else if (prop === "FN") cur.fn = vUnesc(val);
    else if (prop === "ORG") cur.org = vUnesc(val.split(";")[0]);
    else if (prop === "TEL") cur.phones.push({ number: val.replace(/^tel:/i, ""), type });
    else if (prop === "EMAIL") cur.emails.push({ email: val.trim(), type: type === "mobile" ? "other" : type });
    else if (prop === "ADR") cur.address = vUnesc(val.split(";").filter(Boolean).join(", "));
    else if (prop === "BDAY") { const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(val); if (m) cur.birthday = `${m[1]}-${m[2]}-${m[3]}`; }
    else if (prop === "NOTE") cur.note = vUnesc(val);
    else if (prop === "X-FAVORITE") cur.favorite = val.trim() === "1";
    else if (prop === "PHOTO" && /ENCODING=(B|BASE64)/.test(params) && val.length < 600000) cur.photoB64 = val.replace(/\s/g, "");
  }
  return out;
}
function photoExt(buf) {
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  return "";
}
function writePhoto(c, buf) {
  const ext = photoExt(buf);
  if (!ext || buf.length > 400 * 1024) return false;
  dropPhoto(c);
  fs.mkdirSync(PHOTOS, { recursive: true });
  fs.writeFileSync(path.join(PHOTOS, c.id + "." + ext), buf);
  c.photo = ext;
  return true;
}
function dropPhoto(c) {
  if (c.photo) { try { fs.unlinkSync(path.join(PHOTOS, c.id + "." + c.photo)); } catch { /* gone */ } }
  c.photo = "";
}

function addAll(cards, { skipDup = true } = {}) {
  let added = 0, skipped = 0;
  for (const x of cards) {
    if (db.items.length >= MAX) break;
    if (!x.first && !x.last && x.fn) {
      const nm = x.fn, i = nm.lastIndexOf(" ");
      if (i > 0) { x.first = nm.slice(0, i); x.last = nm.slice(i + 1); } else x.first = nm;
    }
    const c = clean(x);
    if (empty(c)) { skipped++; continue; }
    if (skipDup && c.phones.some((p) => lookup(p.number))) { skipped++; continue; }
    if (x.photoB64) { try { writePhoto(c, Buffer.from(x.photoB64, "base64")); } catch { /* bad picture */ } }
    db.items.push(c);
    reindex();
    added++;
  }
  if (added) changed();
  return { added, skipped };
}
async function importEds() {
  const r = await run(path.join(PHONE_DIR, "bin/phone-contacts"), [], { timeout: 15000 });
  let list = [];
  try { list = JSON.parse(r.out); } catch { /* none */ }
  return addAll((Array.isArray(list) ? list : []).map((c) => ({ first: "", last: "", fn: c.name, phones: c.phones })));
}
if (fresh) {
  // First run: take what the old address book holds, then never look at it again unless asked.
  persist();
  importEds().then((r) => log(`first run: imported ${r.added} from evolution-data-server`)).catch(() => {});
}
reindex();

// ---- account sync (shell/accounts.mjs, CardDAV) ---------------------------------------------------------------------
// A synced contact: sync {acct, book, href, etag, raw, dirty}; raw is the server's vCard, so the phone writes back the
// properties it does not edit (titles, websites, nicknames, a photo by link...) as they were. A contact without sync
// goes to the account picked for new contacts at its next sync.
const touch = (c) => { if (c.sync) { c.sync.dirty = true; syncSoon(); } };
let accountsMod = null;
const accounts = () => accountsMod || (accountsMod = import("./accounts.mjs"));
const syncSoon = () => { accounts().then((a) => a.soon && a.soon("contacts")).catch(() => {}); };
// vCard properties the phone edits; everything else in the server's copy is kept
const MANAGED = new Set(["BEGIN", "END", "VERSION", "N", "FN", "ORG", "TEL", "EMAIL", "ADR", "BDAY", "NOTE", "X-FAVORITE", "UID", "REV", "PRODID"]);
function cardFor(c, raw) {
  const ours = toVcard(c).replace(/\r\n[ \t]/g, "").split("\r\n").filter((l) => l && l !== "END:VCARD");
  const uid = c.uid || (c.uid = crypto.randomUUID());
  const keep = [];
  if (raw) {
    const lines = String(raw).replace(/\r\n?/g, "\n").replace(/\n[ \t]/g, "").split("\n").filter(Boolean);
    const was = parseVcards(raw)[0] || {};
    const sameAdr = (was.address || "") === (c.address || "");
    for (const l of lines) {
      const name = (l.match(/^([\w.-]+)/) || ["", ""])[1].replace(/^.*\./, "").toUpperCase();
      if (name === "PHOTO") { if (!c.photo && !/ENCODING=(B|BASE64)|data:/i.test(l)) keep.push(l); continue; }   // a picture by link, not downloaded here
      if (name === "ADR" && sameAdr) { keep.push(l); continue; }            // the server's structured address, unchanged here
      if (!MANAGED.has(name)) keep.push(l);
    }
    if (sameAdr && keep.some((l) => /^([\w-]+\.)?ADR[;:]/i.test(l))) for (let i = ours.length - 1; i >= 0; i--) if (/^ADR[;:]/.test(ours[i])) ours.splice(i, 1);
  }
  const L = [...ours, "UID:" + uid, "REV:" + new Date().toISOString().replace(/\.\d+/, ""), ...keep, "END:VCARD"];
  return L.map(fold).join("\r\n") + "\r\n";
}
export const dav = {
  index(acct, book) { const m = new Map(); for (const c of db.items) if (c.sync && c.sync.acct === acct && c.sync.book === book && c.sync.href) m.set(c.sync.href, { etag: c.sync.etag, dirty: !!c.sync.dirty, id: c.id }); return m; },
  // the server's copy of one contact: replaces the phone's (same id when the phone had it, matched by href, else by UID)
  apply(acct, book, href, etag, raw) {
    const x = parseVcards(raw)[0];
    if (!x) return;
    const uidM = /^UID:(.+)$/im.exec(String(raw).replace(/\r/g, ""));
    const uid = uidM ? uidM[1].trim().slice(0, 200) : null;
    let old = db.items.find((c) => c.sync && c.sync.acct === acct && c.sync.href === href) || (uid ? db.items.find((c) => c.uid === uid && (!c.sync || c.sync.acct === acct)) : null);
    if (!x.first && !x.last && x.fn) { const i = x.fn.lastIndexOf(" "); if (i > 0) { x.first = x.fn.slice(0, i); x.last = x.fn.slice(i + 1); } else x.first = x.fn; }
    if (x.favorite === undefined && old) x.favorite = old.favorite;
    const c = clean(x, old);
    if (uid) c.uid = uid;
    c.sync = { acct, book, href, etag: etag || null, raw: String(raw).slice(0, 300000), dirty: false };
    if (x.photoB64) { try { writePhoto(c, Buffer.from(x.photoB64, "base64")); } catch { /* bad picture */ } }
    else if (old && old.photo) dropPhoto(c);
    if (old) db.items[db.items.indexOf(old)] = c; else if (db.items.length < MAX) db.items.push(c);
  },
  removeHref(acct, href) {
    const gone = db.items.filter((c) => c.sync && c.sync.acct === acct && c.sync.href === href);
    for (const c of gone) dropPhoto(c);
    db.items = db.items.filter((c) => !gone.includes(c));
  },
  dirty: (acct, book) => db.items.filter((c) => c.sync && c.sync.acct === acct && c.sync.book === book && c.sync.dirty),
  unsynced: () => db.items.filter((c) => !c.sync),
  card: (c) => cardFor(c, c.sync && c.sync.raw),
  // after a PUT: where it lives now and its ETag (null when the server gave none: the next sync reads it)
  done(id, acct, book, href, etag, body) {
    const c = db.items.find((x) => x.id === id);
    if (c) c.sync = { acct, book, href, etag: etag || null, raw: body, dirty: false };
  },
  tombs: (acct) => db.gone.filter((t) => t.acct === acct),
  forget(t) { db.gone = db.gone.filter((x) => x !== t); },
  // an account went away: its contacts stay on the phone as plain contacts (keep) or leave with it
  dropAccount(acct, keep) {
    if (keep) { for (const c of db.items) if (c.sync && c.sync.acct === acct) delete c.sync; }
    else { for (const c of db.items) if (c.sync && c.sync.acct === acct) dropPhoto(c); db.items = db.items.filter((c) => !(c.sync && c.sync.acct === acct)); }
    db.gone = db.gone.filter((t) => t.acct !== acct);
    changed();
  },
  commit() { changed(); },
  parse: parseVcards,
};
// the account module starts its timers once the server has settled
setTimeout(() => { accounts().then((a) => a.start && a.start()).catch((e) => log("accounts", e.message)); }, 8000).unref?.();

// ---- routes --------------------------------------------------------------------------------------------------------

const safeId = (id) => (/^[0-9a-f]{12}$/.test(String(id || "")) ? String(id) : "");
const find = (id) => db.items.find((c) => c.id === safeId(id));
const safeName = (s) => (String(s).replace(/[^\w .()\-]/g, "").trim().slice(0, 60) || "Contact");

function uniqueIn(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const ext = path.extname(name), base = name.slice(0, -ext.length);
  let f = name;
  for (let i = 1; fs.existsSync(path.join(dir, f)); i++) f = `${base} (${i})${ext}`;
  return f;
}

export async function handle(p, method, b, url) {
  // Settings > Accounts (shell/accounts.mjs): its routes come through here, server.mjs lists no module for them
  if (p === "/api/accounts" || p.startsWith("/api/accounts/")) return (await accounts()).handle(p, method, b, url);
  if (!p.startsWith("/api/contacts")) return undefined;
  const post = method === "POST";
  switch (p) {
    // without the server's vCard (sync.raw, up to 300 KB each with a picture): which account, and whether it waits to sync
    case "/api/contacts": return { ok: true, rev, items: db.items.map((c) => (c.sync ? { ...c, sync: { acct: c.sync.acct, dirty: !!c.sync.dirty } } : c)) };
    case "/api/contacts/lookup": return { ok: true, contact: lookup(url ? url.searchParams.get("number") : "") };
    case "/api/contacts/files": {
      let files = [];
      try {
        files = fs.readdirSync(DOWNLOADS).filter((n) => /\.vcf$/i.test(n) && !n.startsWith(".")).map((n) => {
          const s = fs.statSync(path.join(DOWNLOADS, n));
          return { name: n, size: s.size, mtime: s.mtimeMs };
        }).sort((a, b2) => b2.mtime - a.mtime).slice(0, 50);
      } catch { /* no Downloads */ }
      return { ok: true, files };
    }
    case "/api/contacts/save": {
      if (!post || !b.contact || typeof b.contact !== "object") return post ? { ok: false, error: "contact missing" } : undefined;
      const old = b.contact.id ? find(b.contact.id) : null;
      if (b.contact.id && !old) return { ok: false, error: "no such contact" };
      if (!old && db.items.length >= MAX) return { ok: false, error: "the address book is full" };
      const c = clean(b.contact, old);
      if (empty(c)) return { ok: false, error: "Add a name, a number or an email." };
      if (old) db.items[db.items.indexOf(old)] = c; else db.items.push(c);
      if (c.sync) syncSoon();
      changed();
      return { ok: true, contact: c };
    }
    case "/api/contacts/delete": {
      if (!post) return undefined;
      const ids = new Set((Array.isArray(b.ids) ? b.ids : [b.id]).map(safeId).filter(Boolean));
      const gone = db.items.filter((c) => ids.has(c.id));
      for (const c of gone) { dropPhoto(c); if (c.sync && c.sync.href) db.gone.push({ acct: c.sync.acct, href: c.sync.href, etag: c.sync.etag || null }); }
      if (gone.some((c) => c.sync)) syncSoon();
      db.items = db.items.filter((c) => !ids.has(c.id));
      if (gone.length) changed();
      return { ok: true, removed: gone.length };
    }
    case "/api/contacts/favorite": {
      if (!post) return undefined;
      const c = find(b.id);
      if (!c) return { ok: false, error: "no such contact" };
      c.favorite = !!b.on; c.updated = Date.now();
      touch(c);
      changed();
      return { ok: true };
    }
    case "/api/contacts/photo": {
      if (!post) return undefined;
      const c = find(b.id);
      if (!c) return { ok: false, error: "no such contact" };
      if (!b.data) dropPhoto(c);
      else {
        let buf; try { buf = Buffer.from(String(b.data).replace(/^data:[^,]*,/, ""), "base64"); } catch { buf = Buffer.alloc(0); }
        if (!writePhoto(c, buf)) return { ok: false, error: "that is not a JPEG or PNG under 400 KB" };
      }
      c.updated = Date.now();
      touch(c);
      changed();
      return { ok: true, contact: c };
    }
    case "/api/contacts/import": {
      if (!post) return undefined;
      let r;
      if (b.source === "eds") r = await importEds();
      else {
        let text = typeof b.vcf === "string" ? b.vcf.slice(0, 10e6) : "";
        if (!text && typeof b.file === "string") {
          const n = path.basename(b.file);
          if (n !== b.file || !/\.vcf$/i.test(n) || n.startsWith(".")) return { ok: false, error: "pick a .vcf file from Downloads" };
          try { text = fs.readFileSync(path.join(DOWNLOADS, n), "utf8").slice(0, 10e6); } catch { return { ok: false, error: "could not read " + n }; }
        }
        if (!/BEGIN:VCARD/i.test(text)) return { ok: false, error: "no contacts found in that file" };
        r = addAll(parseVcards(text));
      }
      return { ok: true, ...r, total: db.items.length };
    }
    case "/api/contacts/export": {
      if (!post) return undefined;
      const ids = Array.isArray(b.ids) ? b.ids : b.id ? [b.id] : null;
      const list = ids ? ids.map(find).filter(Boolean) : db.items;
      if (!list.length) return { ok: false, error: "nothing to export" };
      const dir = b.tmp ? TMP : DOWNLOADS;
      const base = list.length === 1 ? safeName(list[0].name) : "Contacts";
      const name = uniqueIn(dir, base + ".vcf");
      fs.writeFileSync(path.join(dir, name), list.map(toVcard).join(""));
      return { ok: true, path: path.join(dir, name), name, count: list.length };
    }
  }
  return undefined;
}

// GET /api/contacts/photo?id=ID (server.mjs hands it over)
export function serve(req, res, url) {
  if (url.pathname !== "/api/contacts/photo" || req.method !== "GET") return false;
  const c = find(url.searchParams.get("id"));
  if (!c || !c.photo) { res.writeHead(404); res.end(); return true; }
  fs.readFile(path.join(PHOTOS, c.id + "." + c.photo), (err, data) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": c.photo === "png" ? "image/png" : "image/jpeg", "Cache-Control": "max-age=3600" });
    res.end(data);
  });
  return true;
}
